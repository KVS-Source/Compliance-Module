import {
  Prisma,
  type PrismaClient,
  type KpiActualRevisionStatus,
} from "@prisma/client";
import { AppError, forbidden } from "../../common/errors/app-error.js";
import { pageMeta } from "../../common/responses/envelope.js";
import { utcDateString } from "../evidence/eligibility.js";
import type { EvidenceGateService } from "./evidence-gate-service.js";
import { reconcileKpiActualRisk } from "./kpi-risk-sync.js";
import type { AuditContext } from "./management-repository.js";
import { KpiPerformanceService } from "./performance-service.js";

/**
 * Corrections to an already-approved KPI actual (review findings F04, F23).
 *
 * An approved actual is the published result: a workbook re-import or a user
 * correction never overwrites it. A different value is staged as a
 * `kpi_actual_revisions` row carrying a full snapshot of what it would
 * replace. A reviewer who did not propose it — and who did not submit the
 * original actual — then approves or rejects it. Only approval publishes the
 * value, records the reviewer as the actual's approver, appends to the
 * `kpi_approvals` ledger and reconciles the KPI risk. The database refuses any
 * other change to an approved actual (`kpi_actuals_approved_immutable`).
 */

export type RevisionSource = "IMPORT" | "MANUAL";

export interface StageRevisionInput {
  readonly tenantId: string;
  readonly actorUserId: string;
  readonly actualId: string;
  readonly source: RevisionSource;
  readonly importBatchId?: string | null;
  readonly reason: string;
  readonly proposedActualValue: Prisma.Decimal;
  readonly proposedComments: string | null;
  readonly proposedTargetId: string;
  readonly context?: AuditContext;
}

export interface StageRevisionResult {
  /**
   * STAGED: a new revision now awaits review. UNCHANGED: nothing new to
   * review — the value matches the approved one or an identical correction is
   * already pending.
   */
  readonly outcome: "STAGED" | "UNCHANGED";
  readonly revisionId: string | null;
  readonly revisionNumber: number | null;
  readonly note: string;
}

const revisionNotFound = () =>
  new AppError(404, "KPI_ACTUAL_REVISION_NOT_FOUND", "Revision not found");

const actualNotFound = () =>
  new AppError(404, "KPI_ACTUAL_NOT_FOUND", "KPI actual not found");

const invalidRevisionState = (message: string) =>
  new AppError(409, "KPI_ACTUAL_REVISION_INVALID_STATE", message);

const auditNetwork = (context: AuditContext | undefined) => ({
  ...(context?.ip ? { ipAddress: context.ip } : {}),
  ...(context?.userAgent ? { userAgent: context.userAgent } : {}),
});

const decimalOrNull = (value: Prisma.Decimal | null) =>
  value === null ? null : value.toString();

const sameDecimal = (left: Prisma.Decimal, right: Prisma.Decimal) =>
  left.equals(right);

const lockActual = (
  tx: Prisma.TransactionClient,
  tenantId: string,
  actualId: string,
) =>
  tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM kpi_actuals
    WHERE tenant_id = ${tenantId}::uuid
      AND id = ${actualId}::uuid
      AND deleted_at IS NULL
    FOR UPDATE
  `;

const actualForRevision = (
  tx: Prisma.TransactionClient,
  tenantId: string,
  actualId: string,
) =>
  tx.kpiActual.findFirst({
    where: { tenantId, id: actualId, deletedAt: null },
    select: {
      id: true,
      code: true,
      period: true,
      approvalStatus: true,
      actualValue: true,
      comments: true,
      kpiTargetId: true,
      targetValueSnapshot: true,
      variance: true,
      variancePercentage: true,
      ragStatus: true,
      targetMet: true,
      approvedById: true,
      approvedAt: true,
      approvalBasis: true,
      submittedById: true,
      kpiConfigurationId: true,
    },
  });

/** Evaluates a proposed value with the same service every other path uses. */
const evaluateProposal = async (
  tx: Prisma.TransactionClient,
  tenantId: string,
  configurationId: string,
  targetId: string,
  actualValue: Prisma.Decimal,
) => {
  const target = await tx.kpiTarget.findFirst({
    where: {
      tenantId,
      id: targetId,
      kpiConfigurationId: configurationId,
      deletedAt: null,
    },
    select: {
      id: true,
      targetValue: true,
      minValue: true,
      maxValue: true,
      approvalStatus: true,
    },
  });
  if (!target) {
    throw new AppError(
      409,
      "KPI_TARGET_NOT_FOUND",
      "The proposed target does not belong to this KPI",
    );
  }
  const configuration = await tx.kpiConfiguration.findFirst({
    where: { tenantId, id: configurationId },
    select: {
      amberThresholdPct: true,
      redThresholdPct: true,
      definition: { select: { direction: true } },
      tenant: {
        select: { defaultAmberThresholdPct: true, defaultRedThresholdPct: true },
      },
    },
  });
  if (!configuration) {
    throw new AppError(
      404,
      "KPI_CONFIGURATION_NOT_FOUND",
      "KPI configuration not found",
    );
  }
  const evaluation = new KpiPerformanceService().calculate({
    direction: configuration.definition.direction,
    targetValue: target.targetValue,
    actualValue,
    minValue: target.minValue,
    maxValue: target.maxValue,
    amberThresholdPct:
      configuration.amberThresholdPct ??
      configuration.tenant.defaultAmberThresholdPct,
    redThresholdPct:
      configuration.redThresholdPct ??
      configuration.tenant.defaultRedThresholdPct,
  });
  return { target, evaluation };
};

const withdrawPending = async (
  tx: Prisma.TransactionClient,
  input: {
    tenantId: string;
    actorUserId: string;
    actualId: string;
    revisionId: string;
    revisionNumber: number;
    comment: string;
    context?: AuditContext | undefined;
  },
) => {
  await tx.kpiActualRevision.update({
    where: { id: input.revisionId },
    data: {
      status: "WITHDRAWN",
      decidedAt: new Date(),
      decisionComments: input.comment,
    },
  });
  await tx.auditEvent.create({
    data: {
      tenantId: input.tenantId,
      userId: input.actorUserId,
      action: "KPI_ACTUAL_REVISION_WITHDRAWN",
      entityType: "KPI_ACTUAL",
      entityId: input.actualId,
      metadata: {
        revisionId: input.revisionId,
        revisionNumber: input.revisionNumber,
        reason: input.comment,
      },
      ...auditNetwork(input.context),
    },
  });
};

/**
 * Stages a correction to an approved actual inside the caller's transaction.
 *
 * Idempotent: proposing the approved value again, or the correction already
 * pending, writes nothing. A different proposal replaces the pending one
 * (withdrawn, kept as history), so at most one correction waits per actual.
 */
export const stageKpiActualRevision = async (
  tx: Prisma.TransactionClient,
  input: StageRevisionInput,
): Promise<StageRevisionResult> => {
  if (!(await lockActual(tx, input.tenantId, input.actualId))[0]) {
    throw actualNotFound();
  }
  const actual = await actualForRevision(tx, input.tenantId, input.actualId);
  if (!actual) throw actualNotFound();
  if (actual.approvalStatus !== "APPROVED") {
    throw invalidRevisionState(
      "Only an approved KPI actual is corrected through a revision",
    );
  }

  const { target, evaluation } = await evaluateProposal(
    tx,
    input.tenantId,
    actual.kpiConfigurationId,
    input.proposedTargetId,
    input.proposedActualValue,
  );

  const matchesApproved =
    sameDecimal(actual.actualValue, input.proposedActualValue) &&
    actual.kpiTargetId === input.proposedTargetId &&
    (actual.comments ?? null) === (input.proposedComments ?? null);

  const pending = await tx.kpiActualRevision.findFirst({
    where: {
      tenantId: input.tenantId,
      kpiActualId: actual.id,
      status: "PENDING_APPROVAL",
    },
    select: {
      id: true,
      revisionNumber: true,
      proposedActualValue: true,
      proposedTargetId: true,
      proposedComments: true,
    },
  });

  if (matchesApproved) {
    if (pending) {
      await withdrawPending(tx, {
        tenantId: input.tenantId,
        actorUserId: input.actorUserId,
        actualId: actual.id,
        revisionId: pending.id,
        revisionNumber: pending.revisionNumber,
        comment:
          "Withdrawn: the source again matches the approved value, so the pending correction no longer applies.",
        context: input.context,
      });
      return {
        outcome: "UNCHANGED",
        revisionId: null,
        revisionNumber: null,
        note: `Matches the approved value; pending revision ${pending.revisionNumber} was withdrawn.`,
      };
    }
    return {
      outcome: "UNCHANGED",
      revisionId: null,
      revisionNumber: null,
      note: "Matches the approved value.",
    };
  }

  if (
    pending &&
    sameDecimal(pending.proposedActualValue, input.proposedActualValue) &&
    pending.proposedTargetId === input.proposedTargetId &&
    (pending.proposedComments ?? null) === (input.proposedComments ?? null)
  ) {
    return {
      outcome: "UNCHANGED",
      revisionId: pending.id,
      revisionNumber: pending.revisionNumber,
      note: `The same correction is already awaiting approval as revision ${pending.revisionNumber}.`,
    };
  }

  const latest = await tx.kpiActualRevision.aggregate({
    where: { tenantId: input.tenantId, kpiActualId: actual.id },
    _max: { revisionNumber: true },
  });
  const revisionNumber = (latest._max.revisionNumber ?? 0) + 1;

  if (pending) {
    await withdrawPending(tx, {
      tenantId: input.tenantId,
      actorUserId: input.actorUserId,
      actualId: actual.id,
      revisionId: pending.id,
      revisionNumber: pending.revisionNumber,
      comment: `Superseded by revision ${revisionNumber}.`,
      context: input.context,
    });
  }

  const revision = await tx.kpiActualRevision.create({
    data: {
      tenantId: input.tenantId,
      kpiActualId: actual.id,
      revisionNumber,
      status: "PENDING_APPROVAL",
      source: input.source,
      importBatchId: input.importBatchId ?? null,
      reason: input.reason,
      proposedActualValue: input.proposedActualValue,
      proposedComments: input.proposedComments,
      proposedTargetId: target.id,
      proposedTargetValue: target.targetValue,
      proposedVariance: evaluation.variance,
      proposedVariancePercentage: evaluation.variancePercentage,
      proposedRagStatus: evaluation.ragStatus,
      proposedTargetMet: evaluation.targetMet,
      previousActualValue: actual.actualValue,
      previousTargetId: actual.kpiTargetId,
      previousTargetValue: actual.targetValueSnapshot,
      previousVariance: actual.variance,
      previousVariancePercentage: actual.variancePercentage,
      previousRagStatus: actual.ragStatus,
      previousTargetMet: actual.targetMet,
      previousComments: actual.comments,
      previousApprovedById: actual.approvedById,
      previousApprovedAt: actual.approvedAt,
      previousApprovalBasis: actual.approvalBasis,
      submittedById: input.actorUserId,
    },
    select: { id: true },
  });

  await tx.auditEvent.create({
    data: {
      tenantId: input.tenantId,
      userId: input.actorUserId,
      action: "KPI_ACTUAL_REVISION_SUBMITTED",
      entityType: "KPI_ACTUAL",
      entityId: actual.id,
      metadata: {
        code: actual.code,
        revisionId: revision.id,
        revisionNumber,
        source: input.source,
        ...(input.importBatchId ? { importBatchId: input.importBatchId } : {}),
        previousActualValue: actual.actualValue.toString(),
        proposedActualValue: input.proposedActualValue.toString(),
        previousTargetId: actual.kpiTargetId,
        proposedTargetId: target.id,
        proposedRagStatus: evaluation.ragStatus,
        reason: input.reason,
      },
      ...auditNetwork(input.context),
    },
  });

  return {
    outcome: "STAGED",
    revisionId: revision.id,
    revisionNumber,
    note:
      `Approved value ${actual.actualValue.toString()} kept; ` +
      `${input.proposedActualValue.toString()} staged as revision ${revisionNumber} awaiting approval.`,
  };
};

const revisionSelect = {
  id: true,
  kpiActualId: true,
  revisionNumber: true,
  status: true,
  source: true,
  importBatchId: true,
  reason: true,
  proposedActualValue: true,
  proposedComments: true,
  proposedTargetId: true,
  proposedTargetValue: true,
  proposedVariance: true,
  proposedVariancePercentage: true,
  proposedRagStatus: true,
  proposedTargetMet: true,
  previousActualValue: true,
  previousTargetId: true,
  previousTargetValue: true,
  previousVariance: true,
  previousVariancePercentage: true,
  previousRagStatus: true,
  previousTargetMet: true,
  previousComments: true,
  previousApprovedAt: true,
  previousApprovalBasis: true,
  submittedAt: true,
  decidedAt: true,
  decisionComments: true,
  submittedBy: { select: { id: true, code: true, fullName: true } },
  decidedBy: { select: { id: true, code: true, fullName: true } },
  previousApprovedById: true,
  actual: {
    select: {
      code: true,
      period: true,
      approvalStatus: true,
      configuration: {
        select: {
          id: true,
          definition: { select: { id: true, code: true, name: true } },
        },
      },
    },
  },
} satisfies Prisma.KpiActualRevisionSelect;

type RevisionRecord = Prisma.KpiActualRevisionGetPayload<{
  select: typeof revisionSelect;
}>;

const personDto = (
  person: { id: string; code: string; fullName: string } | null,
) =>
  person ? { id: person.id, code: person.code, name: person.fullName } : null;

export const revisionDto = (record: RevisionRecord) => ({
  id: record.id,
  kpiActualId: record.kpiActualId,
  revisionNumber: record.revisionNumber,
  status: record.status,
  source: record.source,
  importBatchId: record.importBatchId,
  reason: record.reason,
  actual: {
    code: record.actual.code,
    period: record.actual.period,
    approvalStatus: record.actual.approvalStatus,
    kpiConfigurationId: record.actual.configuration.id,
    kpi: record.actual.configuration.definition,
  },
  proposed: {
    actualValue: record.proposedActualValue.toString(),
    comments: record.proposedComments,
    targetId: record.proposedTargetId,
    targetValue: record.proposedTargetValue.toString(),
    variance: record.proposedVariance.toString(),
    variancePercentage: decimalOrNull(record.proposedVariancePercentage),
    ragStatus: record.proposedRagStatus,
    targetMet: record.proposedTargetMet,
  },
  previous: {
    actualValue: record.previousActualValue.toString(),
    comments: record.previousComments,
    targetId: record.previousTargetId,
    targetValue: record.previousTargetValue.toString(),
    variance: record.previousVariance.toString(),
    variancePercentage: decimalOrNull(record.previousVariancePercentage),
    ragStatus: record.previousRagStatus,
    targetMet: record.previousTargetMet,
    approvedById: record.previousApprovedById,
    approvedAt: record.previousApprovedAt?.toISOString() ?? null,
    approvalBasis: record.previousApprovalBasis,
  },
  submittedBy: personDto(record.submittedBy),
  submittedAt: record.submittedAt.toISOString(),
  decidedBy: personDto(record.decidedBy),
  decidedAt: record.decidedAt?.toISOString() ?? null,
  decisionComments: record.decisionComments,
});

export class KpiActualRevisionService {
  constructor(
    private readonly db: PrismaClient,
    private readonly evidenceGate: EvidenceGateService,
    private readonly delegation?: {
      mayActAsApprover: (
        tenantId: string,
        configuredApproverId: string | null | undefined,
        actorUserId: string,
        at?: Date,
      ) => Promise<boolean>;
    },
  ) {}

  async listForActual(tenantId: string, actualId: string) {
    const actual = await this.db.kpiActual.findFirst({
      where: { tenantId, id: actualId, deletedAt: null },
      select: { id: true },
    });
    if (!actual) throw actualNotFound();
    const rows = await this.db.kpiActualRevision.findMany({
      where: { tenantId, kpiActualId: actualId },
      orderBy: { revisionNumber: "desc" },
      select: revisionSelect,
    });
    return rows.map(revisionDto);
  }

  async list(
    tenantId: string,
    query: {
      page: number;
      pageSize: number;
      status?: KpiActualRevisionStatus | undefined;
    },
  ) {
    const where = {
      tenantId,
      status: query.status ?? ("PENDING_APPROVAL" as const),
    };
    const [rows, total] = await this.db.$transaction([
      this.db.kpiActualRevision.findMany({
        where,
        orderBy: [{ submittedAt: "asc" }, { id: "asc" }],
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
        select: revisionSelect,
      }),
      this.db.kpiActualRevision.count({ where }),
    ]);
    return {
      data: rows.map(revisionDto),
      meta: pageMeta(query.page, query.pageSize, total),
    };
  }

  /** A user-proposed correction, measured against the current approved target. */
  async propose(
    tenantId: string,
    actualId: string,
    actorUserId: string,
    body: { actualValue: string; reason: string; comments?: string | null },
    context: AuditContext,
  ) {
    return this.db.$transaction(async (tx) => {
      const actual = await tx.kpiActual.findFirst({
        where: { tenantId, id: actualId, deletedAt: null },
        select: {
          id: true,
          kpiConfigurationId: true,
          period: true,
          kpiTargetId: true,
          comments: true,
        },
      });
      if (!actual) throw actualNotFound();
      const currentTarget = await tx.kpiTarget.findFirst({
        where: {
          tenantId,
          kpiConfigurationId: actual.kpiConfigurationId,
          period: actual.period,
          approvalStatus: "APPROVED",
          supersededById: null,
          deletedAt: null,
        },
        orderBy: { version: "desc" },
        select: { id: true },
      });
      const result = await stageKpiActualRevision(tx, {
        tenantId,
        actorUserId,
        actualId,
        source: "MANUAL",
        reason: body.reason,
        proposedActualValue: new Prisma.Decimal(body.actualValue),
        proposedComments:
          body.comments === undefined ? actual.comments : body.comments,
        proposedTargetId: currentTarget?.id ?? actual.kpiTargetId,
        context,
      });
      if (result.outcome === "UNCHANGED" && result.revisionId === null) {
        throw new AppError(
          409,
          "KPI_ACTUAL_REVISION_NO_CHANGE",
          "The proposed value matches the approved value",
        );
      }
      const revision = await tx.kpiActualRevision.findFirstOrThrow({
        where: { tenantId, id: result.revisionId! },
        select: revisionSelect,
      });
      return { outcome: result.outcome, revision: revisionDto(revision) };
    });
  }

  /**
   * Maker-checker for a correction. The proposer never decides it, and the
   * person who submitted the original actual cannot become its approver
   * (`kpi_actuals_no_self_approval`). A configured approver, or their live
   * delegate, is required when the KPI names one.
   */
  private async assertDecider(
    tenantId: string,
    actorUserId: string,
    revisionSubmitterId: string,
    actualSubmitterId: string,
    configuredApproverId: string | null,
  ) {
    if (revisionSubmitterId === actorUserId) {
      throw forbidden("A KPI actual revision cannot be decided by its proposer");
    }
    if (actualSubmitterId === actorUserId) {
      throw forbidden(
        "The submitter of a KPI actual cannot approve a correction to it",
      );
    }
    if (configuredApproverId && configuredApproverId !== revisionSubmitterId) {
      const allowed =
        configuredApproverId === actorUserId ||
        (this.delegation
          ? await this.delegation.mayActAsApprover(
              tenantId,
              configuredApproverId,
              actorUserId,
            )
          : false);
      if (!allowed) {
        throw forbidden(
          "Only the configured KPI actual approver (or their live delegate) may decide",
        );
      }
    }
  }

  private async loadForDecision(
    tx: Prisma.TransactionClient,
    tenantId: string,
    revisionId: string,
  ) {
    const located = await tx.kpiActualRevision.findFirst({
      where: { tenantId, id: revisionId },
      select: { kpiActualId: true },
    });
    if (!located) throw revisionNotFound();
    // Lock order matches KPI actual approval: actual, then configuration.
    if (!(await lockActual(tx, tenantId, located.kpiActualId))[0]) {
      throw actualNotFound();
    }
    const revision = await tx.kpiActualRevision.findFirst({
      where: { tenantId, id: revisionId },
      select: {
        id: true,
        revisionNumber: true,
        status: true,
        submittedById: true,
        proposedActualValue: true,
        proposedComments: true,
        proposedTargetId: true,
        proposedTargetValue: true,
        proposedVariance: true,
        proposedVariancePercentage: true,
        proposedRagStatus: true,
        proposedTargetMet: true,
        previousActualValue: true,
        previousTargetId: true,
      },
    });
    if (!revision) throw revisionNotFound();
    if (revision.status !== "PENDING_APPROVAL") {
      throw invalidRevisionState("Revision is not awaiting approval");
    }
    const actual = await actualForRevision(tx, tenantId, located.kpiActualId);
    if (!actual) throw actualNotFound();
    const configuration = await tx.$queryRaw<
      Array<{ id: string; requires_evidence: boolean; approver_id: string | null }>
    >`
      SELECT id, requires_evidence, approver_id
      FROM kpi_configurations
      WHERE tenant_id = ${tenantId}::uuid
        AND id = ${actual.kpiConfigurationId}::uuid
        AND deleted_at IS NULL
      FOR SHARE
    `;
    if (!configuration[0]) {
      throw new AppError(
        404,
        "KPI_CONFIGURATION_NOT_FOUND",
        "KPI configuration not found",
      );
    }
    return { revision, actual, configuration: configuration[0] };
  }

  async approve(
    tenantId: string,
    revisionId: string,
    actorUserId: string,
    comments: string | null,
    context: AuditContext,
  ) {
    return this.db.$transaction(async (tx) => {
      const { revision, actual, configuration } = await this.loadForDecision(
        tx,
        tenantId,
        revisionId,
      );
      await this.assertDecider(
        tenantId,
        actorUserId,
        revision.submittedById,
        actual.submittedById,
        configuration.approver_id,
      );
      // The snapshot must still describe the published value; otherwise the
      // reviewer would be approving a change against something else.
      if (
        actual.approvalStatus !== "APPROVED" ||
        !sameDecimal(actual.actualValue, revision.previousActualValue) ||
        actual.kpiTargetId !== revision.previousTargetId
      ) {
        throw invalidRevisionState(
          "The approved KPI actual changed after this revision was proposed",
        );
      }
      const target = await tx.kpiTarget.findFirst({
        where: { tenantId, id: revision.proposedTargetId, deletedAt: null },
        select: { approvalStatus: true },
      });
      if (target?.approvalStatus !== "APPROVED") {
        throw invalidRevisionState(
          "The revision is measured against a target that is not approved yet",
        );
      }
      const gate = await this.evidenceGate.assertKpiActualApprovalSatisfied({
        tenantId,
        kpiActualId: actual.id,
        requiresEvidence: configuration.requires_evidence,
        asOfDate: utcDateString(),
        tx,
      });

      const decidedAt = new Date();
      // Revision first: the actual's immutability trigger accepts the change
      // only because this approved revision now exists.
      await tx.kpiActualRevision.update({
        where: { id: revision.id },
        data: {
          status: "APPROVED",
          decidedById: actorUserId,
          decidedAt,
          decisionComments: comments,
        },
      });
      await tx.kpiActual.update({
        where: { id: actual.id },
        data: {
          actualValue: revision.proposedActualValue,
          comments: revision.proposedComments,
          kpiTargetId: revision.proposedTargetId,
          targetValueSnapshot: revision.proposedTargetValue,
          variance: revision.proposedVariance,
          variancePercentage: revision.proposedVariancePercentage,
          ragStatus: revision.proposedRagStatus,
          targetMet: revision.proposedTargetMet,
          approvedById: actorUserId,
          approvedAt: decidedAt,
          approvalBasis: "REVIEWER",
          updatedById: actorUserId,
        },
      });
      const approval = await tx.kpiApproval.create({
        data: {
          tenantId,
          kpiActualId: actual.id,
          reviewerId: actorUserId,
          decision: "APPROVED",
          comments:
            `Revision ${revision.revisionNumber}: ` +
            `${revision.previousActualValue.toString()} → ${revision.proposedActualValue.toString()}` +
            (comments ? `. ${comments}` : ""),
          decidedAt,
        },
        select: { id: true },
      });

      const definition = await tx.kpiConfiguration.findFirstOrThrow({
        where: { tenantId, id: actual.kpiConfigurationId },
        select: { definition: { select: { code: true, name: true } } },
      });
      const risk = await reconcileKpiActualRisk(tx, {
        tenantId,
        actorUserId,
        actualId: actual.id,
        configurationId: actual.kpiConfigurationId,
        targetId: revision.proposedTargetId,
        period: actual.period,
        kpiCode: definition.definition.code,
        kpiName: definition.definition.name,
        targetValue: revision.proposedTargetValue.toString(),
        actualValue: revision.proposedActualValue.toString(),
        variance: revision.proposedVariance.toString(),
        ragStatus: revision.proposedRagStatus,
        riskClass: riskClassFor(revision.proposedRagStatus),
        origin: "APPROVED_REVISION",
      });

      await tx.auditEvent.create({
        data: {
          tenantId,
          userId: actorUserId,
          action: "KPI_ACTUAL_REVISION_APPROVED",
          entityType: "KPI_ACTUAL",
          entityId: actual.id,
          metadata: {
            code: actual.code,
            revisionId: revision.id,
            revisionNumber: revision.revisionNumber,
            approvalId: approval.id,
            previousActualValue: revision.previousActualValue.toString(),
            approvedActualValue: revision.proposedActualValue.toString(),
            previousTargetId: revision.previousTargetId,
            approvedTargetId: revision.proposedTargetId,
            ragStatus: revision.proposedRagStatus,
            riskAction: risk.action,
            ...(risk.riskId ? { riskId: risk.riskId } : {}),
            ...(gate.lockedEvidenceId
              ? { evidenceId: gate.lockedEvidenceId }
              : {}),
            ...(comments ? { comments } : {}),
          },
          ...auditNetwork(context),
        },
      });

      const updated = await tx.kpiActualRevision.findFirstOrThrow({
        where: { tenantId, id: revision.id },
        select: revisionSelect,
      });
      return { ...revisionDto(updated), risk };
    });
  }

  async reject(
    tenantId: string,
    revisionId: string,
    actorUserId: string,
    reason: string,
    context: AuditContext,
  ) {
    return this.db.$transaction(async (tx) => {
      const { revision, actual, configuration } = await this.loadForDecision(
        tx,
        tenantId,
        revisionId,
      );
      await this.assertDecider(
        tenantId,
        actorUserId,
        revision.submittedById,
        actual.submittedById,
        configuration.approver_id,
      );
      const decidedAt = new Date();
      await tx.kpiActualRevision.update({
        where: { id: revision.id },
        data: {
          status: "REJECTED",
          decidedById: actorUserId,
          decidedAt,
          decisionComments: reason,
        },
      });
      await tx.auditEvent.create({
        data: {
          tenantId,
          userId: actorUserId,
          action: "KPI_ACTUAL_REVISION_REJECTED",
          entityType: "KPI_ACTUAL",
          entityId: actual.id,
          metadata: {
            code: actual.code,
            revisionId: revision.id,
            revisionNumber: revision.revisionNumber,
            keptActualValue: actual.actualValue.toString(),
            rejectedActualValue: revision.proposedActualValue.toString(),
            reason,
          },
          ...auditNetwork(context),
        },
      });
      const updated = await tx.kpiActualRevision.findFirstOrThrow({
        where: { tenantId, id: revision.id },
        select: revisionSelect,
      });
      return revisionDto(updated);
    });
  }

  /** The proposer may take back their own pending correction. */
  async withdraw(
    tenantId: string,
    revisionId: string,
    actorUserId: string,
    context: AuditContext,
  ) {
    return this.db.$transaction(async (tx) => {
      const { revision, actual } = await this.loadForDecision(
        tx,
        tenantId,
        revisionId,
      );
      if (revision.submittedById !== actorUserId) {
        throw forbidden("Only the proposer may withdraw a revision");
      }
      await withdrawPending(tx, {
        tenantId,
        actorUserId,
        actualId: actual.id,
        revisionId: revision.id,
        revisionNumber: revision.revisionNumber,
        comment: "Withdrawn by the proposer.",
        context,
      });
      const updated = await tx.kpiActualRevision.findFirstOrThrow({
        where: { tenantId, id: revision.id },
        select: revisionSelect,
      });
      return revisionDto(updated);
    });
  }
}

/**
 * The automatic KPI risk class for an evaluated RAG, matching
 * `KpiPerformanceService.recommendedRiskClass`: AMBER is Minor, RED is Major.
 */
const riskClassFor = (
  rag: "GREEN" | "AMBER" | "RED" | null,
): "MINOR" | "MAJOR" | null =>
  rag === "AMBER" ? "MINOR" : rag === "RED" ? "MAJOR" : null;
