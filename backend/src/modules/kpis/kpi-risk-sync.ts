import type { Prisma } from "@prisma/client";
import {
  AUTOMATIC_KPI_RISK_FACTORS,
  formatRiskCode,
  generalLevelForScore,
} from "../risks/service.js";

export interface KpiRiskReconcileInput {
  readonly tenantId: string;
  readonly actorUserId: string;
  readonly actualId: string;
  readonly configurationId: string;
  readonly targetId: string;
  readonly period: string;
  readonly kpiCode: string;
  readonly kpiName: string;
  readonly targetValue: string;
  readonly actualValue: string;
  readonly variance: string;
  readonly ragStatus: "GREEN" | "AMBER" | "RED" | null;
  readonly riskClass: "MINOR" | "MAJOR" | null;
  /** Where the evaluated value came from, recorded on the risk text. */
  readonly origin: "WORKBOOK_IMPORT" | "APPROVED_REVISION";
}

export type KpiRiskReconcileResult =
  | { readonly action: "NONE"; readonly riskId: null }
  | {
      readonly action: "CREATED" | "UPDATED" | "CLOSED";
      readonly riskId: string;
    };

const ORIGIN_TEXT: Record<KpiRiskReconcileInput["origin"], string> = {
  WORKBOOK_IMPORT: "a workbook import",
  APPROVED_REVISION: "an approved KPI actual revision",
};

/**
 * Applies the platform's KPI risk rule to one evaluated actual.
 *
 * A met target shows No Risk and writes no risk record. A miss that evaluates
 * AMBER or RED keeps exactly one active linked risk, classified only as Minor
 * or Major — the enterprise `generalLevel` scale stays a separate field. An
 * existing active risk for the same actual is updated in place and a risk
 * whose KPI now meets its target is closed, so reprocessing a period never
 * accumulates duplicates. The `risks_one_active_per_kpi_actual` partial unique
 * index is the backstop.
 *
 * Shared by the workbook importer (first load of a period) and by revision
 * approval, so a corrected value reconciles its risk exactly once, and only
 * after a reviewer accepts it (review finding F04).
 */
export const reconcileKpiActualRisk = async (
  tx: Prisma.TransactionClient,
  input: KpiRiskReconcileInput,
): Promise<KpiRiskReconcileResult> => {
  const active = await tx.risk.findFirst({
    where: {
      tenantId: input.tenantId,
      kpiActualId: input.actualId,
      deletedAt: null,
      status: { notIn: ["CLOSED", "ARCHIVED"] },
    },
    select: { id: true },
  });
  const origin = ORIGIN_TEXT[input.origin];

  if (!input.riskClass || !input.ragStatus || input.ragStatus === "GREEN") {
    if (!active) return { action: "NONE", riskId: null };
    await tx.risk.update({
      where: { id: active.id },
      data: {
        status: "CLOSED",
        closedAt: new Date(),
        closureReason: `KPI now meets its target after ${origin}; no risk remains.`,
        updatedById: input.actorUserId,
      },
    });
    return { action: "CLOSED", riskId: active.id };
  }

  const factors = AUTOMATIC_KPI_RISK_FACTORS[input.riskClass];
  const inherentScore = factors.likelihood * factors.impact;
  const shared = {
    title: `KPI target missed: ${input.kpiCode} ${input.kpiName} (${input.period})`,
    description:
      `Raised from ${origin}. ` +
      `Target snapshot: ${input.targetValue}; ` +
      `actual value: ${input.actualValue}; ` +
      `variance: ${input.variance}; RAG: ${input.ragStatus}.`,
    inherentLikelihood: factors.likelihood,
    inherentImpact: factors.impact,
    inherentScore,
    kpiRiskClass: input.riskClass,
    generalLevel: generalLevelForScore(inherentScore),
    updatedById: input.actorUserId,
  };

  // The risk's target follows its actual through the
  // risks_tenant_actual_lineage_fkey ON UPDATE CASCADE, so it is not set here.
  if (active) {
    await tx.risk.update({ where: { id: active.id }, data: shared });
    return { action: "UPDATED", riskId: active.id };
  }

  const tenant = await tx.tenant.update({
    where: { id: input.tenantId },
    data: { nextRiskNumber: { increment: 1 } },
    select: { nextRiskNumber: true },
  });
  const risk = await tx.risk.create({
    data: {
      ...shared,
      tenantId: input.tenantId,
      code: formatRiskCode(tenant.nextRiskNumber - 1),
      kpiActualId: input.actualId,
      kpiConfigurationId: input.configurationId,
      kpiTargetId: input.targetId,
      status: "OPEN",
      createdById: input.actorUserId,
    },
    select: { id: true },
  });
  return { action: "CREATED", riskId: risk.id };
};
