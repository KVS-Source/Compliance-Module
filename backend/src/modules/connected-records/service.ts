import type { PrismaClient } from "@prisma/client";
import { forbidden, notFound } from "../../common/errors/app-error.js";
import { permissionAllowed } from "../../common/middleware/http.js";
import { FrameworkAdoptionRepository } from "../frameworks/adoption.js";
import { parseFrameworkMapping } from "../kpis/framework-mapping.js";
import {
  AUDIT_SCHEDULE_REGISTER_CODE,
  loadAuditSchedule,
  type AuditScheduleItem,
} from "../registers/audit-schedule.js";
import type {
  ConnectedRecordBadgeTone,
  ConnectedRecordEntityType,
  ConnectedRecordNode,
  ConnectedRecordNodeType,
  ConnectedRecordsQueryOptions,
  ConnectedRecordsRedactedBranch,
  ConnectedRecordsResponse,
  ConnectedRecordVersionOption,
} from "./types.js";

const ROOT_PERMISSION: Record<ConnectedRecordEntityType, string> = {
  KPI_DEFINITION: "kpis:read",
  KPI_CONFIGURATION: "kpis:read",
  KPI_TARGET: "kpis:read",
  KPI_ACTUAL: "kpis:read",
  FRAMEWORK: "frameworks:read",
  FRAMEWORK_RULE: "frameworks:read",
  POLICY: "policies:read",
  POLICY_VERSION: "policies:read",
  CONTROL: "controls:read",
  CHECKPOINT: "checkpoints:read",
  EVIDENCE: "evidence:read",
  RISK: "risk:read",
  GAP: "gaps:read",
  CAPA: "capa:read",
};

const COUNTED_ENTITY_TYPES = new Set<ConnectedRecordNodeType>([
  "FRAMEWORK",
  "FRAMEWORK_RULE",
  "POLICY",
  "POLICY_VERSION",
  "CONTROL",
  "CHECKPOINT",
  "KPI_DEFINITION",
  "KPI_CONFIGURATION",
  "KPI_TARGET",
  "KPI_ACTUAL",
  "EVIDENCE",
  "RISK",
  "GAP",
  "CAPA",
  "TASK",
  "AUDIT_SCHEDULE",
  "IMPORT_PROVENANCE",
]);

const toneForStatus = (
  status: string | null | undefined,
): ConnectedRecordBadgeTone => {
  const upper = (status ?? "").toUpperCase();
  if (
    [
      "APPROVED",
      "ACTIVE",
      "GREEN",
      "PASS",
      "IMPLEMENTED",
      "CLOSED",
      "COMPLETED",
    ].includes(upper)
  ) {
    return "green";
  }
  if (
    [
      "AMBER",
      "PARTIAL",
      "PARTIALLY_IMPLEMENTED",
      "PENDING_APPROVAL",
      "SUBMITTED",
      "IN_PROGRESS",
      "UNDER_REVIEW",
      "MEDIUM",
      "MINOR",
      "DECLARED_NOT_MAPPED",
    ].includes(upper)
  ) {
    return "amber";
  }
  if (
    [
      "RED",
      "FAIL",
      "REJECTED",
      "CRITICAL",
      "HIGH",
      "MAJOR",
      "OVERDUE",
      "OPEN",
    ].includes(upper)
  ) {
    return "red";
  }
  if (["TREATED", "DRAFT", "SCHEDULED", "UPCOMING"].includes(upper)) {
    return "blue";
  }
  return "grey";
};

const formatDate = (value: Date | null | undefined): string | null =>
  value ? value.toISOString().slice(0, 10) : null;

const kpiMappingRoute = (definitionId: string, period?: string | null) =>
  period
    ? `/kpi/mapping?kpi=${encodeURIComponent(definitionId)}&period=${encodeURIComponent(period)}`
    : `/kpi/mapping?kpi=${encodeURIComponent(definitionId)}`;

const groupNode = (
  key: string,
  title: string,
  children: ConnectedRecordNode[],
  options: {
    defaultExpanded?: boolean;
    emptyMessage?: string;
    subtitle?: string | null;
    count?: number;
    restricted?: boolean;
  } = {},
): ConnectedRecordNode => ({
  key,
  entityType: "GROUP",
  entityId: null,
  code: null,
  title,
  subtitle: options.subtitle ?? null,
  status: null,
  badgeTone: "grey",
  relationship: null,
  route: null,
  defaultExpanded: options.defaultExpanded ?? children.length > 0,
  count: options.count ?? children.length,
  emptyMessage: options.emptyMessage ?? null,
  ...(options.restricted !== undefined
    ? { restricted: options.restricted }
    : {}),
  children,
});

const restrictedGroup = (
  key: string,
  title: string,
  branch: string,
  requiredPermission: string,
  redacted: ConnectedRecordsRedactedBranch[],
): ConnectedRecordNode => {
  if (!redacted.some((item) => item.branch === branch)) {
    redacted.push({ branch, requiredPermission });
  }
  return groupNode(key, title, [], {
    defaultExpanded: false,
    count: 0,
    restricted: true,
    emptyMessage: `Restricted by role permission (${requiredPermission}).`,
  });
};

/**
 * Pure graph finaliser: deduplicates counts across sibling branches, marks
 * repeated entities with `sharedRef: true`, and stops any ancestor cycle with
 * `cycleRef: true`.
 */
export const finalizeConnectedTree = (
  root: ConnectedRecordNode,
  redactedBranches: ConnectedRecordsRedactedBranch[],
): ConnectedRecordsResponse["summary"] => {
  const seenPerType = new Map<string, Set<string>>();
  const occurrences = new Map<string, number>();
  let declaredUnmappedCount = 0;

  const walk = (node: ConnectedRecordNode, ancestors: Set<string>): void => {
    const idKey =
      node.entityId && COUNTED_ENTITY_TYPES.has(node.entityType)
        ? `${node.entityType}:${node.entityId}`
        : null;

    if (node.entityType === "DECLARED_FRAMEWORK") {
      declaredUnmappedCount += 1;
    }

    if (idKey) {
      if (ancestors.has(idKey)) {
        node.cycleRef = true;
        node.children = [];
        return;
      }
      const prev = occurrences.get(idKey) ?? 0;
      occurrences.set(idKey, prev + 1);
      if (prev > 0) {
        node.sharedRef = true;
      }
      let bucket = seenPerType.get(node.entityType);
      if (!bucket) {
        bucket = new Set<string>();
        seenPerType.set(node.entityType, bucket);
      }
      bucket.add(node.entityId!);
    }

    const nextAncestors = idKey ? new Set(ancestors).add(idKey) : ancestors;
    for (const child of node.children) {
      walk(child, nextAncestors);
    }
  };

  // Start without counting the root itself as a shared reference, while still
  // placing it in ancestors so cycles back to the root stop immediately.
  const rootAncestors = new Set<string>();
  if (root.entityId && COUNTED_ENTITY_TYPES.has(root.entityType)) {
    rootAncestors.add(`${root.entityType}:${root.entityId}`);
  }
  for (const child of root.children) {
    walk(child, rootAncestors);
  }

  // Propagate sharedRef to every occurrence (including the first) or keep
  // indicator on repeated nodes — mark all occurrences when count > 1 so any
  // branch shows "Shared" consistently while totals count each unique ID once.
  const markShared = (node: ConnectedRecordNode): void => {
    if (node.entityId && COUNTED_ENTITY_TYPES.has(node.entityType)) {
      const idKey = `${node.entityType}:${node.entityId}`;
      if ((occurrences.get(idKey) ?? 0) > 1) {
        node.sharedRef = true;
      }
    }
    for (const child of node.children) {
      markShared(child);
    }
  };
  for (const child of root.children) {
    markShared(child);
  }

  const uniqueCounts: Record<string, number | null> = {};
  for (const [type, ids] of seenPerType.entries()) {
    uniqueCounts[type] = ids.size;
  }
  for (const redacted of redactedBranches) {
    if (!(redacted.branch in uniqueCounts)) {
      uniqueCounts[redacted.branch] = null;
    }
  }

  let sharedRecordCount = 0;
  for (const count of occurrences.values()) {
    if (count > 1) sharedRecordCount += 1;
  }

  return {
    uniqueCounts,
    sharedRecordCount,
    declaredUnmappedCount,
  };
};

export class ConnectedRecordsService {
  private readonly frameworkAdoption: FrameworkAdoptionRepository;

  constructor(private readonly db: PrismaClient) {
    this.frameworkAdoption = new FrameworkAdoptionRepository(db);
  }

  async getTree(
    tenantId: string,
    permissions: string[],
    entityType: ConnectedRecordEntityType,
    entityId: string,
    options: ConnectedRecordsQueryOptions = {},
  ): Promise<ConnectedRecordsResponse> {
    const required = ROOT_PERMISSION[entityType];
    if (!permissionAllowed(permissions, required)) {
      throw forbidden(`Missing required permission: ${required}`);
    }

    const can = (permission: string) =>
      permissionAllowed(permissions, permission);

    switch (entityType) {
      case "KPI_DEFINITION":
        return this.kpiDefinitionTree(tenantId, can, entityId, options);
      case "KPI_CONFIGURATION": {
        const config = await this.db.kpiConfiguration.findFirst({
          where: { tenantId, id: entityId, deletedAt: null },
          select: { kpiDefinitionId: true },
        });
        if (!config) throw notFound("KPI configuration not found");
        return this.kpiDefinitionTree(
          tenantId,
          can,
          config.kpiDefinitionId,
          options,
        );
      }
      case "KPI_TARGET": {
        const target = await this.db.kpiTarget.findFirst({
          where: { tenantId, id: entityId, deletedAt: null },
          select: {
            period: true,
            configuration: { select: { kpiDefinitionId: true } },
          },
        });
        if (!target) throw notFound("KPI target not found");
        return this.kpiDefinitionTree(
          tenantId,
          can,
          target.configuration.kpiDefinitionId,
          { ...options, period: options.period ?? target.period },
        );
      }
      case "KPI_ACTUAL": {
        const actual = await this.db.kpiActual.findFirst({
          where: { tenantId, id: entityId, deletedAt: null },
          select: {
            period: true,
            configuration: { select: { kpiDefinitionId: true } },
          },
        });
        if (!actual) throw notFound("KPI actual not found");
        return this.kpiDefinitionTree(
          tenantId,
          can,
          actual.configuration.kpiDefinitionId,
          { ...options, period: options.period ?? actual.period },
        );
      }
      case "FRAMEWORK":
        return this.frameworkTree(tenantId, can, entityId);
      case "FRAMEWORK_RULE":
        return this.frameworkRuleTree(tenantId, can, entityId);
      case "POLICY":
        return this.policyTree(tenantId, can, entityId, options);
      case "POLICY_VERSION": {
        const version = await this.db.policyVersion.findFirst({
          where: { tenantId, id: entityId },
          select: { policyId: true, id: true },
        });
        if (!version) throw notFound("Policy version not found");
        return this.policyTree(tenantId, can, version.policyId, {
          ...options,
          policyVersionId: version.id,
        });
      }
      case "CONTROL":
        return this.controlTree(tenantId, can, entityId);
      case "CHECKPOINT":
        return this.checkpointTree(tenantId, can, entityId);
      case "EVIDENCE":
        return this.evidenceTree(tenantId, can, entityId);
      case "GAP":
        return this.gapTree(tenantId, can, entityId);
      case "CAPA":
        return this.capaTree(tenantId, can, entityId);
      case "RISK":
        return this.riskTree(tenantId, can, entityId);
    }
  }

  private async loadImportProvenance(
    tenantId: string,
    destinationTables: string[],
    recordIds: string[],
  ): Promise<ConnectedRecordNode[]> {
    if (recordIds.length === 0) return [];
    const rows = await this.db.importBatchRow.findMany({
      where: {
        tenantId,
        destinationTable: { in: destinationTables },
        destinationRecordId: { in: recordIds },
      },
      orderBy: [{ createdAt: "desc" }],
      take: 10,
      select: {
        id: true,
        batchId: true,
        sheet: true,
        rowNumber: true,
        importResult: true,
        outcomeNote: true,
        batch: {
          select: {
            id: true,
            originalFilename: true,
            status: true,
            createdAt: true,
          },
        },
      },
    });
    return rows.map((row) => ({
      key: `provenance:${row.id}`,
      entityType: "IMPORT_PROVENANCE",
      entityId: row.batch.id,
      code: row.sheet,
      title: `${row.batch.originalFilename} (row ${row.rowNumber})`,
      subtitle:
        row.outcomeNote ?? `Imported ${formatDate(row.batch.createdAt)}`,
      status: row.importResult,
      badgeTone: toneForStatus(row.importResult),
      relationship: "imported from batch",
      route: `/data/import-history/${row.batch.id}`,
      children: [],
    }));
  }

  private async loadTasksFor(
    tenantId: string,
    linkedEntityType: "GAP" | "CAPA" | "RISK",
    linkedEntityIds: string[],
  ): Promise<ConnectedRecordNode[]> {
    if (linkedEntityIds.length === 0) return [];
    const tasks = await this.db.task.findMany({
      where: {
        tenantId,
        linkedEntityType,
        linkedEntityId: { in: linkedEntityIds },
      },
      orderBy: [{ dueDate: "asc" }, { createdAt: "desc" }],
      take: 25,
      select: {
        id: true,
        title: true,
        status: true,
        dueDate: true,
        owner: { select: { fullName: true } },
      },
    });
    return tasks.map((task) => ({
      key: `task:${task.id}`,
      entityType: "TASK",
      entityId: task.id,
      code: null,
      title: task.title,
      subtitle: [
        task.owner?.fullName ?? "Unassigned",
        task.dueDate ? `Due ${formatDate(task.dueDate)}` : null,
      ]
        .filter(Boolean)
        .join(" · "),
      status: task.status,
      badgeTone: toneForStatus(task.status),
      relationship: "linked task",
      route: "/tasks",
      children: [],
    }));
  }

  private async kpiDefinitionTree(
    tenantId: string,
    can: (permission: string) => boolean,
    definitionId: string,
    options: ConnectedRecordsQueryOptions,
  ): Promise<ConnectedRecordsResponse> {
    const definition = await this.db.kpiDefinition.findUnique({
      where: { id: definitionId },
      select: {
        id: true,
        code: true,
        name: true,
        unit: true,
        frequency: true,
        direction: true,
        status: true,
        frameworkMapping: true,
      },
    });
    if (!definition) throw notFound("KPI definition not found");

    const redacted: ConnectedRecordsRedactedBranch[] = [];

    const configurations = await this.db.kpiConfiguration.findMany({
      where: { tenantId, kpiDefinitionId: definition.id, deletedAt: null },
      orderBy: [{ enabled: "desc" }, { createdAt: "asc" }],
      select: {
        id: true,
        enabled: true,
        status: true,
        reviewFrequency: true,
        productService: true,
        requiresEvidence: true,
        requiresApproval: true,
        owner: { select: { fullName: true } },
        department: { select: { code: true, name: true } },
        orgUnit: { select: { name: true } },
        orgLocation: { select: { name: true } },
      },
    });

    const configIds = configurations.map((c) => c.id);

    const [allTargets, allActualPeriods] =
      configIds.length === 0
        ? [[], []]
        : await Promise.all([
            this.db.kpiTarget.findMany({
              where: {
                tenantId,
                kpiConfigurationId: { in: configIds },
                deletedAt: null,
              },
              orderBy: [
                { periodEnd: "desc" },
                { period: "desc" },
                { version: "desc" },
              ],
              select: {
                id: true,
                code: true,
                kpiConfigurationId: true,
                period: true,
                periodStart: true,
                periodEnd: true,
                targetValue: true,
                version: true,
                approvalStatus: true,
                approvalBasis: true,
                status: true,
              },
            }),
            this.db.kpiActual.findMany({
              where: {
                tenantId,
                kpiConfigurationId: { in: configIds },
                deletedAt: null,
              },
              orderBy: [
                { periodEnd: "desc" },
                { period: "desc" },
                { submittedAt: "desc" },
              ],
              select: {
                period: true,
                periodEnd: true,
              },
            }),
          ]);

    const periodOrder = new Map<string, number>();
    for (const row of allActualPeriods) {
      const ts = row.periodEnd.getTime();
      periodOrder.set(
        row.period,
        Math.max(periodOrder.get(row.period) ?? 0, ts),
      );
    }
    for (const row of allTargets) {
      const ts = row.periodEnd.getTime();
      periodOrder.set(
        row.period,
        Math.max(periodOrder.get(row.period) ?? 0, ts),
      );
    }

    const availablePeriods = [...periodOrder.entries()]
      .sort((a, b) => b[1] - a[1] || b[0].localeCompare(a[0]))
      .map(([period]) => period);

    const latestActualPeriod = allActualPeriods[0]?.period ?? null;
    const requestedPeriod = options.period?.trim() || null;
    const selectedPeriod =
      requestedPeriod ?? latestActualPeriod ?? availablePeriods[0] ?? null;

    const periodTargets = selectedPeriod
      ? allTargets.filter((t) => t.period === selectedPeriod)
      : [];

    const periodActuals =
      configIds.length > 0 && selectedPeriod
        ? await this.db.kpiActual.findMany({
            where: {
              tenantId,
              kpiConfigurationId: { in: configIds },
              period: selectedPeriod,
              deletedAt: null,
            },
            orderBy: [{ submittedAt: "desc" }, { id: "asc" }],
            select: {
              id: true,
              code: true,
              kpiConfigurationId: true,
              kpiTargetId: true,
              period: true,
              actualValue: true,
              targetValueSnapshot: true,
              variance: true,
              variancePercentage: true,
              ragStatus: true,
              targetMet: true,
              approvalStatus: true,
              approvalBasis: true,
              submittedAt: true,
              approvedAt: true,
              submittedBy: { select: { fullName: true } },
              approvedBy: { select: { fullName: true } },
              approvals: {
                orderBy: { decidedAt: "desc" },
                select: {
                  id: true,
                  decision: true,
                  comments: true,
                  decidedAt: true,
                  reviewer: { select: { fullName: true } },
                },
              },
              revisions: {
                orderBy: { revisionNumber: "desc" },
                select: {
                  id: true,
                  revisionNumber: true,
                  status: true,
                  source: true,
                  reason: true,
                  previousActualValue: true,
                  proposedActualValue: true,
                  submittedAt: true,
                  decidedAt: true,
                  submittedBy: { select: { fullName: true } },
                  decidedBy: { select: { fullName: true } },
                },
              },
            },
          })
        : [];

    const actualIds = periodActuals.map((a) => a.id);

    // Bridge-aware RBAC: Frameworks connected via Evidence -> Control/Checkpoint
    // require reading Evidence, Controls, and Frameworks. If Evidence is
    // restricted, never traverse through it to leak hidden links.
    const canReadFrameworks = can("frameworks:read");
    const canReadEvidence = can("evidence:read");
    const canReadControls = can("controls:read");
    const canReadCheckpoints = can("checkpoints:read");
    const canReadRisks = can("risk:read");
    const canReadImports = can("imports:read");
    const canReadTasks = can("registers:read");

    const activeFrameworks = canReadFrameworks
      ? await this.db.framework.findMany({
          where: { status: "ACTIVE" },
          orderBy: [{ code: "asc" }, { version: "asc" }],
          select: {
            id: true,
            code: true,
            name: true,
            version: true,
            status: true,
          },
        })
      : [];

    const adoptionMap = canReadFrameworks
      ? await this.frameworkAdoption.mapForTenant(tenantId)
      : new Map();

    // Fetch governed evidence links for the selected period actuals when permitted
    const evidenceLinks =
      canReadEvidence && actualIds.length > 0
        ? await this.db.evidenceKpiActualLink.findMany({
            where: {
              tenantId,
              kpiActualId: { in: actualIds },
              isActive: true,
              evidence: { lifecycleStatus: { not: "ARCHIVED" } },
            },
            orderBy: { createdAt: "desc" },
            select: {
              id: true,
              kpiActualId: true,
              linkReason: true,
              evidence: {
                select: {
                  id: true,
                  code: true,
                  title: true,
                  lifecycleStatus: true,
                  originalFileName: true,
                  storageKey: true,
                  expiresAt: true,
                  reviewDecisions: {
                    orderBy: { decidedAt: "desc" },
                    take: 5,
                    select: {
                      id: true,
                      decision: true,
                      reason: true,
                      decidedAt: true,
                      actedBy: { select: { fullName: true } },
                    },
                  },
                  controlLinks: {
                    ...(canReadControls ? {} : { take: 0 }),
                    where: {
                      tenantId,
                      isActive: true,
                      control: { lifecycleStatus: { not: "ARCHIVED" } },
                    },
                    select: {
                      id: true,
                      linkReason: true,
                      control: {
                        select: {
                          id: true,
                          code: true,
                          title: true,
                          implementationStatus: true,
                          lifecycleStatus: true,
                          frameworkMappings: {
                            ...(canReadFrameworks ? {} : { take: 0 }),
                            where: {
                              tenantId,
                              isActive: true,
                              framework: { status: "ACTIVE" },
                            },
                            select: {
                              id: true,
                              framework: {
                                select: {
                                  id: true,
                                  code: true,
                                  name: true,
                                  version: true,
                                  status: true,
                                },
                              },
                              ruleControls: {
                                where: {
                                  tenantId,
                                  isActive: true,
                                  frameworkRule: {
                                    status: "ACTIVE",
                                    isSample: false,
                                  },
                                },
                                select: {
                                  id: true,
                                  frameworkRule: {
                                    select: {
                                      id: true,
                                      code: true,
                                      title: true,
                                      clauseRef: true,
                                      criticality: true,
                                    },
                                  },
                                },
                              },
                            },
                          },
                        },
                      },
                    },
                  },
                  checkpointLinks: {
                    ...(canReadCheckpoints && canReadControls
                      ? {}
                      : { take: 0 }),
                    where: {
                      tenantId,
                      isActive: true,
                      checkpoint: { lifecycleStatus: { not: "ARCHIVED" } },
                    },
                    select: {
                      id: true,
                      linkReason: true,
                      checkpoint: {
                        select: {
                          id: true,
                          code: true,
                          title: true,
                          lifecycleStatus: true,
                          control: {
                            select: {
                              id: true,
                              code: true,
                              title: true,
                              implementationStatus: true,
                              lifecycleStatus: true,
                              frameworkMappings: {
                                ...(canReadFrameworks ? {} : { take: 0 }),
                                where: {
                                  tenantId,
                                  isActive: true,
                                  framework: { status: "ACTIVE" },
                                },
                                select: {
                                  id: true,
                                  framework: {
                                    select: {
                                      id: true,
                                      code: true,
                                      name: true,
                                      version: true,
                                      status: true,
                                    },
                                  },
                                  ruleControls: {
                                    where: {
                                      tenantId,
                                      isActive: true,
                                      frameworkRule: {
                                        status: "ACTIVE",
                                        isSample: false,
                                      },
                                    },
                                    select: {
                                      id: true,
                                      frameworkRule: {
                                        select: {
                                          id: true,
                                          code: true,
                                          title: true,
                                          clauseRef: true,
                                          criticality: true,
                                        },
                                      },
                                    },
                                  },
                                },
                              },
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          })
        : [];

    // Build exact per-framework branches from real backend edges:
    // Framework -> Control (with via-checkpoint detail when applicable) ->
    //   Rule(s) specific to that Framework + Supporting Evidence
    type BranchEvidence = {
      id: string;
      code: string;
      title: string;
      status: string;
      fileName: string | null;
      viaCheckpoint: { id: string; code: string; title: string } | null;
    };
    type BranchControl = {
      id: string;
      code: string;
      title: string;
      implementationStatus: string;
      rules: Map<
        string,
        {
          id: string;
          code: string;
          title: string;
          clauseRef: string | null;
          criticality: string | null;
        }
      >;
      evidences: Map<string, BranchEvidence>;
    };
    type BranchFramework = {
      id: string;
      code: string;
      name: string;
      version: string;
      isAdopted: boolean;
      controls: Map<string, BranchControl>;
    };

    const frameworkBranches = new Map<string, BranchFramework>();

    const attachControlToFrameworks = (
      control: {
        id: string;
        code: string;
        title: string;
        implementationStatus: string;
        frameworkMappings?: Array<{
          framework: {
            id: string;
            code: string;
            name: string;
            version: string;
          };
          ruleControls: Array<{
            frameworkRule: {
              id: string;
              code: string;
              title: string;
              clauseRef: string | null;
              criticality: string | null;
            };
          }>;
        }>;
      },
      evidence: {
        id: string;
        code: string;
        title: string;
        lifecycleStatus: string;
        originalFileName: string | null;
      },
      viaCheckpoint: { id: string; code: string; title: string } | null,
    ) => {
      for (const mapping of control.frameworkMappings ?? []) {
        const fw = mapping.framework;
        let fwBucket = frameworkBranches.get(fw.id);
        if (!fwBucket) {
          const adoption = adoptionMap.get(fw.id);
          fwBucket = {
            id: fw.id,
            code: fw.code,
            name: fw.name,
            version: fw.version,
            isAdopted: adoption ? adoption.isActive : true,
            controls: new Map(),
          };
          frameworkBranches.set(fw.id, fwBucket);
        }
        let ctrlBucket = fwBucket.controls.get(control.id);
        if (!ctrlBucket) {
          ctrlBucket = {
            id: control.id,
            code: control.code,
            title: control.title,
            implementationStatus: control.implementationStatus,
            rules: new Map(),
            evidences: new Map(),
          };
          fwBucket.controls.set(control.id, ctrlBucket);
        }
        for (const rc of mapping.ruleControls) {
          ctrlBucket.rules.set(rc.frameworkRule.id, rc.frameworkRule);
        }
        const evKey = viaCheckpoint
          ? `${evidence.id}:chk:${viaCheckpoint.id}`
          : evidence.id;
        ctrlBucket.evidences.set(evKey, {
          id: evidence.id,
          code: evidence.code,
          title: evidence.title,
          status: evidence.lifecycleStatus,
          fileName: evidence.originalFileName,
          viaCheckpoint,
        });
      }
    };

    for (const link of evidenceLinks) {
      const ev = link.evidence;
      const directControlLinks = Array.isArray(ev.controlLinks)
        ? ev.controlLinks
        : [];
      for (const cl of directControlLinks) {
        attachControlToFrameworks(
          cl.control as Parameters<typeof attachControlToFrameworks>[0],
          ev,
          null,
        );
      }
      const checkpointLinks = Array.isArray(ev.checkpointLinks)
        ? ev.checkpointLinks
        : [];
      for (const chl of checkpointLinks) {
        if (chl.checkpoint.control.lifecycleStatus === "ARCHIVED") continue;
        attachControlToFrameworks(
          chl.checkpoint.control as Parameters<
            typeof attachControlToFrameworks
          >[0],
          ev,
          {
            id: chl.checkpoint.id,
            code: chl.checkpoint.code,
            title: chl.checkpoint.title,
          },
        );
      }
    }

    // Build Framework tree nodes (mapped first, then workbook-only "Declared, not mapped")
    let frameworksBranchNode: ConnectedRecordNode;
    if (!canReadFrameworks) {
      frameworksBranchNode = restrictedGroup(
        "kpi:frameworks",
        "Frameworks",
        "FRAMEWORK",
        "frameworks:read",
        redacted,
      );
    } else {
      const frameworkNodes: ConnectedRecordNode[] = [];
      const sortedMappedFrameworks = [...frameworkBranches.values()].sort(
        (a, b) =>
          `${a.code} ${a.version}`.localeCompare(`${b.code} ${b.version}`),
      );

      for (const fw of sortedMappedFrameworks) {
        const controlNodes: ConnectedRecordNode[] = [];
        const sortedControls = [...fw.controls.values()].sort((a, b) =>
          a.code.localeCompare(b.code),
        );
        for (const ctrl of sortedControls) {
          const ruleNodes: ConnectedRecordNode[] = [...ctrl.rules.values()]
            .sort((a, b) => a.code.localeCompare(b.code))
            .map((rule) => ({
              key: `kpi:fw:${fw.id}:ctrl:${ctrl.id}:rule:${rule.id}`,
              entityType: "FRAMEWORK_RULE",
              entityId: rule.id,
              code: rule.clauseRef ?? rule.code,
              title: rule.title,
              subtitle: rule.criticality
                ? `Criticality: ${rule.criticality}`
                : null,
              status: "Mapped",
              badgeTone: "blue",
              relationship: `rule mapped to ${ctrl.code}`,
              route: `/master/frameworks/${fw.id}/rules?rule=${rule.id}`,
              children: [],
            }));

          const evidenceChildNodes: ConnectedRecordNode[] = [
            ...ctrl.evidences.values(),
          ].map((ev) => ({
            key: `kpi:fw:${fw.id}:ctrl:${ctrl.id}:ev:${ev.id}${ev.viaCheckpoint ? `:${ev.viaCheckpoint.id}` : ""}`,
            entityType: "EVIDENCE",
            entityId: ev.id,
            code: ev.code,
            title: ev.title,
            subtitle: ev.fileName ?? "Metadata record",
            status: ev.status,
            badgeTone: toneForStatus(ev.status),
            relationship: ev.viaCheckpoint
              ? `supported by evidence via Checkpoint ${ev.viaCheckpoint.code}`
              : "supported by evidence",
            route: `/evidence/${ev.id}`,
            children: [],
          }));

          const controlChildren: ConnectedRecordNode[] = [
            ...ruleNodes,
            ...evidenceChildNodes,
          ];

          controlNodes.push({
            key: `kpi:fw:${fw.id}:ctrl:${ctrl.id}`,
            entityType: "CONTROL",
            entityId: ctrl.id,
            code: ctrl.code,
            title: ctrl.title,
            subtitle:
              ruleNodes.length > 0
                ? `${ruleNodes.length} rule${ruleNodes.length === 1 ? "" : "s"} · ${evidenceChildNodes.length} evidence`
                : `Mapped at framework level (no rule-level links) · ${evidenceChildNodes.length} evidence`,
            status: ctrl.implementationStatus,
            badgeTone: toneForStatus(ctrl.implementationStatus),
            relationship: `mapped through Control ${ctrl.code}`,
            route: `/compliance/controls/${ctrl.id}`,
            defaultExpanded: true,
            children: controlChildren,
          });
        }

        const totalRulesInBranch = new Set(
          sortedControls.flatMap((c) => [...c.rules.keys()]),
        ).size;
        const controlCodes = sortedControls.map((c) => c.code).join(", ");
        frameworkNodes.push({
          key: `kpi:fw:${fw.id}`,
          entityType: "FRAMEWORK",
          entityId: fw.id,
          code: fw.code,
          title: `${fw.name} (${fw.version})`,
          subtitle: `${sortedControls.length} control${sortedControls.length === 1 ? "" : "s"} · ${totalRulesInBranch} mapped rule${totalRulesInBranch === 1 ? "" : "s"}`,
          status: fw.isAdopted ? "Active" : "Not in scope",
          badgeTone: fw.isAdopted ? "green" : "grey",
          relationship: `mapped through Control ${controlCodes}`,
          route: `/master/frameworks/${fw.id}/rules`,
          defaultExpanded: false,
          children: controlNodes,
        });
      }

      // Append workbook-only declarations not backed by a governed edge
      const declaredSegments = parseFrameworkMapping(
        definition.frameworkMapping,
        activeFrameworks,
      );
      for (let i = 0; i < declaredSegments.length; i += 1) {
        const seg = declaredSegments[i]!;
        if (seg.frameworkId && frameworkBranches.has(seg.frameworkId)) {
          continue;
        }
        frameworkNodes.push({
          key: `kpi:declared-fw:${i}:${seg.frameworkId ?? seg.label}`,
          entityType: "DECLARED_FRAMEWORK",
          entityId: seg.frameworkId,
          code: seg.clauses ? seg.label : null,
          title: seg.clauses ? seg.clauses : seg.label,
          subtitle:
            seg.scope === "all"
              ? "Broad workbook declaration — no specific framework/control link"
              : "Workbook reference without a mapped control and evidence chain",
          status: "Declared, not mapped",
          badgeTone: "amber",
          relationship: "Declared, not mapped",
          route: seg.frameworkId
            ? `/master/frameworks/${seg.frameworkId}/rules`
            : null,
          children: [],
        });
      }

      const restrictedNotice =
        !canReadEvidence || !canReadControls
          ? `Governed control/evidence mappings require ${[
              !canReadEvidence ? "evidence:read" : null,
              !canReadControls ? "controls:read" : null,
            ]
              .filter(Boolean)
              .join(" and ")}.`
          : null;

      if (!canReadEvidence) {
        redacted.push({
          branch: "EVIDENCE",
          requiredPermission: "evidence:read",
        });
      }
      if (!canReadControls) {
        redacted.push({
          branch: "CONTROL",
          requiredPermission: "controls:read",
        });
      }

      frameworksBranchNode = groupNode(
        "kpi:frameworks",
        "Frameworks",
        frameworkNodes,
        {
          defaultExpanded: true,
          subtitle: restrictedNotice,
          emptyMessage:
            restrictedNotice ??
            "No frameworks are mapped or declared for this KPI and reporting period.",
        },
      );
    }

    // Branch 2: KPI Configuration
    const configNodes: ConnectedRecordNode[] = configurations.map((cfg) => ({
      key: `kpi:config:${cfg.id}`,
      entityType: "KPI_CONFIGURATION",
      entityId: cfg.id,
      code: definition.code,
      title: [
        cfg.department?.name ?? "Company-wide",
        cfg.orgUnit?.name ?? null,
        cfg.orgLocation?.name ?? null,
        cfg.productService ?? null,
      ]
        .filter(Boolean)
        .join(" · "),
      subtitle: `Owner: ${cfg.owner.fullName} · ${cfg.reviewFrequency} · Evidence ${cfg.requiresEvidence ? "required" : "optional"}`,
      status: cfg.enabled ? cfg.status : "DISABLED",
      badgeTone: cfg.enabled ? toneForStatus(cfg.status) : "grey",
      relationship: "company configuration",
      route: `/kpi/configuration/${cfg.id}/targets`,
      children: [],
    }));
    const configBranchNode = groupNode(
      "kpi:configurations",
      "KPI Configuration",
      configNodes,
      {
        defaultExpanded: false,
        emptyMessage: "This KPI is not yet configured for the active Company.",
      },
    );

    // Branch 3: Target vs Actual for selected period
    const targetActualChildren: ConnectedRecordNode[] = [];
    for (const target of periodTargets) {
      targetActualChildren.push({
        key: `kpi:target:${target.id}`,
        entityType: "KPI_TARGET",
        entityId: target.id,
        code: target.code,
        title: `Target v${target.version}: ${String(target.targetValue)} ${definition.unit}`,
        subtitle: `${target.period} (${formatDate(target.periodStart)} to ${formatDate(target.periodEnd)})`,
        status: target.approvalStatus,
        badgeTone: toneForStatus(target.approvalStatus),
        relationship: "period target",
        route: `/kpi/configuration/${target.kpiConfigurationId}/targets`,
        children: [],
      });
    }
    for (const actual of periodActuals) {
      targetActualChildren.push({
        key: `kpi:actual:${actual.id}`,
        entityType: "KPI_ACTUAL",
        entityId: actual.id,
        code: actual.code,
        title: `Actual: ${String(actual.actualValue)} ${definition.unit} vs Target ${String(actual.targetValueSnapshot)} ${definition.unit}`,
        subtitle: [
          `Variance ${String(actual.variance)}`,
          actual.variancePercentage !== null
            ? `(${String(actual.variancePercentage)}%)`
            : null,
          actual.targetMet ? "Target met" : "Target missed",
          `Submitted by ${actual.submittedBy.fullName}`,
        ]
          .filter(Boolean)
          .join(" · "),
        status: actual.ragStatus ?? actual.approvalStatus,
        badgeTone: toneForStatus(actual.ragStatus ?? actual.approvalStatus),
        relationship: "period actual",
        route: "/kpi/approval",
        children: [],
      });
    }
    const targetActualBranchNode = groupNode(
      "kpi:target-actual",
      selectedPeriod
        ? `Target vs. Actual (${selectedPeriod})`
        : "Target vs. Actual",
      targetActualChildren,
      {
        defaultExpanded: true,
        emptyMessage: selectedPeriod
          ? `No target or actual recorded for ${selectedPeriod}.`
          : "No reporting periods have targets or actuals yet.",
      },
    );

    // Branch 4: Approval History for selected actual(s)
    const approvalChildren: ConnectedRecordNode[] = [];
    for (const actual of periodActuals) {
      for (const ap of actual.approvals) {
        approvalChildren.push({
          key: `kpi:approval:${ap.id}`,
          entityType: "APPROVAL",
          entityId: ap.id,
          code: actual.code,
          title: `${ap.decision} by ${ap.reviewer?.fullName ?? "Automatic policy"}`,
          subtitle: [formatDate(ap.decidedAt), ap.comments ? ap.comments : null]
            .filter(Boolean)
            .join(" · "),
          status: ap.decision,
          badgeTone: toneForStatus(ap.decision),
          relationship: `approval for ${actual.code}`,
          route: "/kpi/approval",
          children: [],
        });
      }
      for (const rev of actual.revisions) {
        approvalChildren.push({
          key: `kpi:revision:${rev.id}`,
          entityType: "REVISION",
          entityId: rev.id,
          code: `${actual.code} rev ${rev.revisionNumber}`,
          title: `Revision ${rev.revisionNumber}: ${String(rev.previousActualValue)} → ${String(rev.proposedActualValue)}`,
          subtitle: `${rev.reason} · by ${rev.submittedBy.fullName}${rev.decidedBy ? ` · decided by ${rev.decidedBy.fullName}` : ""}`,
          status: rev.status,
          badgeTone: toneForStatus(rev.status),
          relationship: "post-approval revision",
          route: "/kpi/approval",
          children: [],
        });
      }
    }
    const approvalsBranchNode = groupNode(
      "kpi:approvals",
      "Approval History",
      approvalChildren,
      {
        defaultExpanded: false,
        emptyMessage:
          periodActuals.length === 0
            ? "No actual submitted for this period."
            : "No approval decisions recorded yet.",
      },
    );

    // Branch 5: Supporting Evidence
    let evidenceBranchNode: ConnectedRecordNode;
    if (!canReadEvidence) {
      evidenceBranchNode = restrictedGroup(
        "kpi:evidence",
        "Supporting Evidence",
        "EVIDENCE",
        "evidence:read",
        redacted,
      );
    } else {
      const seenEv = new Set<string>();
      const evNodes: ConnectedRecordNode[] = [];
      for (const link of evidenceLinks) {
        const ev = link.evidence;
        if (seenEv.has(ev.id)) continue;
        seenEv.add(ev.id);
        const reviewNodes: ConnectedRecordNode[] = ev.reviewDecisions.map(
          (dec) => ({
            key: `kpi:ev:${ev.id}:rev:${dec.id}`,
            entityType: "REVIEW",
            entityId: dec.id,
            code: null,
            title: `${dec.decision} by ${dec.actedBy.fullName}`,
            subtitle: [formatDate(dec.decidedAt), dec.reason]
              .filter(Boolean)
              .join(" · "),
            status: dec.decision,
            badgeTone: toneForStatus(dec.decision),
            relationship: "evidence review",
            route: `/evidence/${ev.id}`,
            children: [],
          }),
        );
        evNodes.push({
          key: `kpi:ev:${ev.id}`,
          entityType: "EVIDENCE",
          entityId: ev.id,
          code: ev.code,
          title: ev.title,
          subtitle: [
            ev.originalFileName ?? "No file uploaded",
            ev.expiresAt ? `Expires ${formatDate(ev.expiresAt)}` : null,
          ]
            .filter(Boolean)
            .join(" · "),
          status: ev.lifecycleStatus,
          badgeTone: toneForStatus(ev.lifecycleStatus),
          relationship: link.linkReason
            ? `supported by evidence (${link.linkReason})`
            : "supported by evidence",
          route: `/evidence/${ev.id}`,
          defaultExpanded: false,
          children: reviewNodes,
        });
      }
      evidenceBranchNode = groupNode(
        "kpi:evidence",
        "Supporting Evidence",
        evNodes,
        {
          defaultExpanded: false,
          emptyMessage:
            "No supporting evidence linked to this reporting period.",
        },
      );
    }

    // Branch 6: Risk raised from this actual
    let riskBranchNode: ConnectedRecordNode;
    const riskIdsForTasks: string[] = [];
    if (!canReadRisks) {
      riskBranchNode = restrictedGroup(
        "kpi:risks",
        "Risk",
        "RISK",
        "risk:read",
        redacted,
      );
    } else {
      const risks =
        actualIds.length > 0
          ? await this.db.risk.findMany({
              where: {
                tenantId,
                kpiActualId: { in: actualIds },
                deletedAt: null,
              },
              orderBy: { createdAt: "desc" },
              select: {
                id: true,
                code: true,
                title: true,
                status: true,
                kpiRiskClass: true,
                generalLevel: true,
                kpiActualId: true,
                owner: { select: { fullName: true } },
                reviews: {
                  orderBy: { reviewedAt: "desc" },
                  take: 5,
                  select: {
                    id: true,
                    comments: true,
                    likelihoodAtReview: true,
                    impactAtReview: true,
                    reviewedAt: true,
                    reviewer: { select: { fullName: true } },
                  },
                },
                treatments: {
                  orderBy: { recordedAt: "desc" },
                  take: 5,
                  select: {
                    id: true,
                    strategy: true,
                    status: true,
                    plan: true,
                    dueDate: true,
                  },
                },
              },
            })
          : [];

      const riskNodes: ConnectedRecordNode[] = risks.map((risk) => {
        riskIdsForTasks.push(risk.id);
        const children: ConnectedRecordNode[] = [
          ...risk.reviews.map((rev) => ({
            key: `kpi:risk:${risk.id}:rev:${rev.id}`,
            entityType: "REVIEW" as const,
            entityId: rev.id,
            code: null,
            title: `Risk review by ${rev.reviewer?.fullName ?? "Reviewer"}`,
            subtitle: [
              rev.likelihoodAtReview != null && rev.impactAtReview != null
                ? `Score ${rev.likelihoodAtReview * rev.impactAtReview}`
                : null,
              formatDate(rev.reviewedAt),
              rev.comments,
            ]
              .filter(Boolean)
              .join(" · "),
            status: "REVIEWED",
            badgeTone: "blue" as const,
            relationship: "risk review",
            route: `/compliance/risks/${risk.id}`,
            children: [],
          })),
          ...risk.treatments.map((tr) => ({
            key: `kpi:risk:${risk.id}:tr:${tr.id}`,
            entityType: "TREATMENT" as const,
            entityId: tr.id,
            code: tr.strategy,
            title: tr.plan,
            subtitle: tr.dueDate ? `Due ${formatDate(tr.dueDate)}` : null,
            status: tr.status,
            badgeTone: toneForStatus(tr.status),
            relationship: "risk treatment",
            route: `/compliance/risks/${risk.id}`,
            children: [],
          })),
        ];

        return {
          key: `kpi:risk:${risk.id}`,
          entityType: "RISK",
          entityId: risk.id,
          code: risk.code,
          title: risk.title,
          subtitle: [
            risk.kpiRiskClass ? `KPI Risk: ${risk.kpiRiskClass}` : null,
            risk.generalLevel ? `Enterprise: ${risk.generalLevel}` : null,
            risk.owner ? `Owner: ${risk.owner.fullName}` : null,
          ]
            .filter(Boolean)
            .join(" · "),
          status: risk.status,
          badgeTone: toneForStatus(risk.kpiRiskClass ?? risk.status),
          relationship: "raised from actual",
          route: `/compliance/risks/${risk.id}`,
          defaultExpanded: false,
          children,
        };
      });

      riskBranchNode = groupNode("kpi:risks", "Risk", riskNodes, {
        defaultExpanded: true,
        emptyMessage: "No risk raised",
      });
    }

    // Optional stored-only Tasks & Import Provenance branch
    const extraChildren: ConnectedRecordNode[] = [];
    if (canReadTasks && riskIdsForTasks.length > 0) {
      extraChildren.push(
        ...(await this.loadTasksFor(tenantId, "RISK", riskIdsForTasks)),
      );
    }
    if (canReadImports) {
      const ids = [
        ...configIds,
        ...periodTargets.map((t) => t.id),
        ...actualIds,
      ];
      extraChildren.push(
        ...(await this.loadImportProvenance(
          tenantId,
          ["kpi_configurations", "kpi_targets", "kpi_actuals"],
          ids,
        )),
      );
    }

    const primaryActual = periodActuals[0];
    const primaryTarget = periodTargets[0];
    const rootSubtitle = [
      selectedPeriod ?? "No period yet",
      primaryActual
        ? `Actual ${String(primaryActual.actualValue)} vs Target ${String(primaryActual.targetValueSnapshot)} ${definition.unit}`
        : primaryTarget
          ? `Target ${String(primaryTarget.targetValue)} ${definition.unit} (no actual)`
          : `${definition.unit} · ${definition.frequency}`,
    ].join(" · ");

    const rootChildren: ConnectedRecordNode[] = [
      frameworksBranchNode,
      configBranchNode,
      targetActualBranchNode,
      approvalsBranchNode,
      evidenceBranchNode,
      riskBranchNode,
    ];
    if (extraChildren.length > 0) {
      rootChildren.push(
        groupNode("kpi:provenance", "Tasks & Provenance", extraChildren, {
          defaultExpanded: false,
        }),
      );
    }

    const root: ConnectedRecordNode = {
      key: `root:KPI_DEFINITION:${definition.id}`,
      entityType: "KPI_DEFINITION",
      entityId: definition.id,
      code: definition.code,
      title: definition.name,
      subtitle: rootSubtitle,
      status:
        primaryActual?.ragStatus ??
        (configurations.some((c) => c.enabled) ? "ACTIVE" : "NOT CONFIGURED"),
      badgeTone: toneForStatus(
        primaryActual?.ragStatus ??
          (configurations.some((c) => c.enabled) ? "ACTIVE" : "GREY"),
      ),
      relationship: null,
      route: `/kpi/definitions/${definition.id}`,
      defaultExpanded: true,
      children: rootChildren,
    };

    const summary = finalizeConnectedTree(root, redacted);

    return {
      root,
      availablePeriods,
      selectedPeriod,
      availableVersions: [],
      selectedVersionId: null,
      summary,
      meta: { redactedBranches: redacted },
    };
  }

  private async frameworkTree(
    tenantId: string,
    can: (permission: string) => boolean,
    frameworkId: string,
  ): Promise<ConnectedRecordsResponse> {
    const framework = await this.db.framework.findUnique({
      where: { id: frameworkId },
      select: {
        id: true,
        code: true,
        name: true,
        version: true,
        status: true,
        description: true,
      },
    });
    if (!framework) throw notFound("Framework not found");

    const redacted: ConnectedRecordsRedactedBranch[] = [];
    const adoptionMap = await this.frameworkAdoption.mapForTenant(tenantId);
    const adoption = adoptionMap.get(framework.id);
    const isAdopted = adoption?.isActive ?? true;

    const rootChildren: ConnectedRecordNode[] = [];

    // Branch 1: Rules & mapped controls
    if (!can("controls:read")) {
      rootChildren.push(
        restrictedGroup(
          "fw:controls",
          "Rules & Controls",
          "CONTROL",
          "controls:read",
          redacted,
        ),
      );
    } else {
      const [controlMappings, ruleMappings] = await Promise.all([
        this.db.controlFramework.findMany({
          where: {
            tenantId,
            frameworkId: framework.id,
            isActive: true,
            control: { lifecycleStatus: { not: "ARCHIVED" } },
          },
          orderBy: { control: { code: "asc" } },
          select: {
            id: true,
            control: {
              select: {
                id: true,
                code: true,
                title: true,
                implementationStatus: true,
              },
            },
          },
        }),
        this.db.ruleControl.findMany({
          where: {
            tenantId,
            frameworkId: framework.id,
            isActive: true,
            controlFramework: { isActive: true },
            frameworkRule: { status: "ACTIVE", isSample: false },
          },
          orderBy: [{ frameworkRule: { code: "asc" } }],
          select: {
            id: true,
            frameworkRule: {
              select: {
                id: true,
                code: true,
                clauseRef: true,
                title: true,
                criticality: true,
              },
            },
            controlFramework: {
              select: {
                control: {
                  select: {
                    id: true,
                    code: true,
                    title: true,
                    implementationStatus: true,
                    lifecycleStatus: true,
                  },
                },
              },
            },
          },
        }),
      ]);

      const rulesMap = new Map<
        string,
        {
          rule: {
            id: string;
            code: string;
            clauseRef: string | null;
            title: string;
            criticality: string | null;
          };
          controls: ConnectedRecordNode[];
        }
      >();
      const controlsCoveredByRules = new Set<string>();
      for (const rm of ruleMappings) {
        if (rm.controlFramework.control.lifecycleStatus === "ARCHIVED")
          continue;
        const ctrl = rm.controlFramework.control;
        controlsCoveredByRules.add(ctrl.id);
        let bucket = rulesMap.get(rm.frameworkRule.id);
        if (!bucket) {
          bucket = { rule: rm.frameworkRule, controls: [] };
          rulesMap.set(rm.frameworkRule.id, bucket);
        }
        bucket.controls.push({
          key: `fw:rule:${rm.frameworkRule.id}:ctrl:${ctrl.id}`,
          entityType: "CONTROL",
          entityId: ctrl.id,
          code: ctrl.code,
          title: ctrl.title,
          subtitle: null,
          status: ctrl.implementationStatus,
          badgeTone: toneForStatus(ctrl.implementationStatus),
          relationship: "implements rule",
          route: `/compliance/controls/${ctrl.id}`,
          children: [],
        });
      }

      const ruleAndControlNodes: ConnectedRecordNode[] = [
        ...[...rulesMap.values()].map(({ rule, controls }) => ({
          key: `fw:rule:${rule.id}`,
          entityType: "FRAMEWORK_RULE" as const,
          entityId: rule.id,
          code: rule.clauseRef ?? rule.code,
          title: rule.title,
          subtitle: `${controls.length} mapped control${controls.length === 1 ? "" : "s"}`,
          status: rule.criticality ?? "Mapped",
          badgeTone: toneForStatus(rule.criticality ?? "ACTIVE"),
          relationship: "mapped rule",
          route: `/master/frameworks/${framework.id}/rules?rule=${rule.id}`,
          defaultExpanded: false,
          children: controls,
        })),
        ...controlMappings
          .filter((cm) => !controlsCoveredByRules.has(cm.control.id))
          .map((cm) => ({
            key: `fw:ctrl-direct:${cm.control.id}`,
            entityType: "CONTROL" as const,
            entityId: cm.control.id,
            code: cm.control.code,
            title: cm.control.title,
            subtitle: "Mapped at framework level (no rule-level links)",
            status: cm.control.implementationStatus,
            badgeTone: toneForStatus(cm.control.implementationStatus),
            relationship: "mapped directly to framework",
            route: `/compliance/controls/${cm.control.id}`,
            children: [],
          })),
      ];

      rootChildren.push(
        groupNode(
          "fw:controls",
          "Rules & Mapped Controls",
          ruleAndControlNodes,
          {
            defaultExpanded: true,
            emptyMessage: "No controls mapped to this framework yet.",
          },
        ),
      );
    }

    // Branch 2: Policy Versions
    if (!can("policies:read")) {
      rootChildren.push(
        restrictedGroup(
          "fw:policies",
          "Policy Versions",
          "POLICY_VERSION",
          "policies:read",
          redacted,
        ),
      );
    } else {
      const policyMappings = await this.db.policyFramework.findMany({
        where: {
          tenantId,
          frameworkId: framework.id,
          isActive: true,
          version: { policy: { lifecycleStatus: { not: "ARCHIVED" } } },
        },
        orderBy: [
          { version: { policy: { code: "asc" } } },
          { version: { sequence: "desc" } },
        ],
        select: {
          id: true,
          version: {
            select: {
              id: true,
              versionMajor: true,
              versionMinor: true,
              status: true,
              policy: { select: { id: true, code: true, title: true } },
            },
          },
        },
      });
      const policyNodes: ConnectedRecordNode[] = policyMappings.map((pm) => ({
        key: `fw:pv:${pm.version.id}`,
        entityType: "POLICY_VERSION",
        entityId: pm.version.id,
        code: `${pm.version.policy.code} v${pm.version.versionMajor}.${pm.version.versionMinor}`,
        title: pm.version.policy.title,
        subtitle: null,
        status: pm.version.status,
        badgeTone: toneForStatus(pm.version.status),
        relationship: "governs framework",
        route: `/compliance/policies/${pm.version.policy.id}`,
        children: [],
      }));
      rootChildren.push(
        groupNode("fw:policies", "Mapped Policy Versions", policyNodes, {
          defaultExpanded: false,
          emptyMessage: "No policy versions mapped to this framework.",
        }),
      );
    }

    // Branch 3: Gaps & CAPAs
    if (!can("gaps:read")) {
      rootChildren.push(
        restrictedGroup(
          "fw:gaps",
          "Gaps & CAPAs",
          "GAP",
          "gaps:read",
          redacted,
        ),
      );
    } else {
      const gaps = await this.db.gap.findMany({
        where: { tenantId, frameworkId: framework.id, deletedAt: null },
        orderBy: { createdAt: "desc" },
        take: 25,
        select: {
          id: true,
          code: true,
          title: true,
          severity: true,
          status: true,
          capas: {
            ...(can("capa:read") ? {} : { take: 0 }),
            where: { tenantId, deletedAt: null },
            select: {
              id: true,
              code: true,
              title: true,
              status: true,
              priority: true,
            },
          },
        },
      });
      const gapNodes: ConnectedRecordNode[] = gaps.map((gap) => ({
        key: `fw:gap:${gap.id}`,
        entityType: "GAP",
        entityId: gap.id,
        code: gap.code,
        title: gap.title,
        subtitle: `Severity: ${gap.severity}`,
        status: gap.status,
        badgeTone: toneForStatus(gap.status),
        relationship: "framework gap",
        route: `/compliance/gaps/${gap.id}`,
        children: (Array.isArray(gap.capas) ? gap.capas : []).map((capa) => ({
          key: `fw:gap:${gap.id}:capa:${capa.id}`,
          entityType: "CAPA",
          entityId: capa.id,
          code: capa.code,
          title: capa.title,
          subtitle: `Priority: ${capa.priority}`,
          status: capa.status,
          badgeTone: toneForStatus(capa.status),
          relationship: "remediation CAPA",
          route: `/compliance/capa/${capa.id}`,
          children: [],
        })),
      }));
      rootChildren.push(
        groupNode("fw:gaps", "Gaps & CAPAs", gapNodes, {
          defaultExpanded: false,
          emptyMessage: "No gaps linked to this framework.",
        }),
      );
    }

    // Branch 4: Stored Audit Schedule references (only when configured & permitted)
    if (can("registers:read")) {
      const schedule = await loadAuditSchedule(this.db, tenantId, new Date());
      const matchingAudits = schedule.items.filter(
        (item) => item.frameworkId === framework.id,
      );
      if (schedule.configured && matchingAudits.length > 0) {
        const auditNodes: ConnectedRecordNode[] = matchingAudits.map(
          (audit: AuditScheduleItem) => ({
            key: `fw:audit:${audit.id}`,
            entityType: "AUDIT_SCHEDULE",
            entityId: audit.id,
            code: audit.code,
            title: audit.title,
            subtitle: [
              audit.auditType,
              audit.leadAuditor,
              audit.plannedEnd ? `Planned end ${audit.plannedEnd}` : null,
            ]
              .filter(Boolean)
              .join(" · "),
            status: audit.state,
            badgeTone: toneForStatus(audit.state),
            relationship: "scheduled audit",
            route: `/compliance/operational-registers/${AUDIT_SCHEDULE_REGISTER_CODE}`,
            children: [],
          }),
        );
        rootChildren.push(
          groupNode("fw:audits", "Scheduled Audits", auditNodes, {
            defaultExpanded: false,
          }),
        );
      }
    }

    const root: ConnectedRecordNode = {
      key: `root:FRAMEWORK:${framework.id}`,
      entityType: "FRAMEWORK",
      entityId: framework.id,
      code: framework.code,
      title: `${framework.name} (${framework.version})`,
      subtitle: framework.description ?? "Shared compliance framework",
      status: isAdopted ? "Active in Company" : "Not in scope",
      badgeTone: isAdopted ? "green" : "grey",
      relationship: null,
      route: `/master/frameworks/${framework.id}/rules`,
      defaultExpanded: true,
      children: rootChildren,
    };

    return {
      root,
      availablePeriods: [],
      selectedPeriod: null,
      availableVersions: [],
      selectedVersionId: null,
      summary: finalizeConnectedTree(root, redacted),
      meta: { redactedBranches: redacted },
    };
  }

  private async frameworkRuleTree(
    tenantId: string,
    can: (permission: string) => boolean,
    ruleId: string,
  ): Promise<ConnectedRecordsResponse> {
    const rule = await this.db.frameworkRule.findUnique({
      where: { id: ruleId },
      select: {
        id: true,
        code: true,
        clauseRef: true,
        title: true,
        criticality: true,
        frequency: true,
        status: true,
        framework: {
          select: {
            id: true,
            code: true,
            name: true,
            version: true,
            status: true,
          },
        },
      },
    });
    if (!rule) throw notFound("Framework rule not found");

    const redacted: ConnectedRecordsRedactedBranch[] = [];
    const rootChildren: ConnectedRecordNode[] = [
      groupNode("rule:framework", "Parent Framework", [
        {
          key: `rule:fw:${rule.framework.id}`,
          entityType: "FRAMEWORK",
          entityId: rule.framework.id,
          code: rule.framework.code,
          title: `${rule.framework.name} (${rule.framework.version})`,
          subtitle: null,
          status: rule.framework.status,
          badgeTone: toneForStatus(rule.framework.status),
          relationship: "belongs to framework",
          route: `/master/frameworks/${rule.framework.id}/rules`,
          children: [],
        },
      ]),
    ];

    if (!can("controls:read")) {
      rootChildren.push(
        restrictedGroup(
          "rule:controls",
          "Mapped Controls",
          "CONTROL",
          "controls:read",
          redacted,
        ),
      );
    } else {
      const ruleControls = await this.db.ruleControl.findMany({
        where: {
          tenantId,
          frameworkRuleId: rule.id,
          isActive: true,
          controlFramework: { isActive: true },
        },
        select: {
          controlFramework: {
            select: {
              control: {
                select: {
                  id: true,
                  code: true,
                  title: true,
                  implementationStatus: true,
                  lifecycleStatus: true,
                  checkpoints: {
                    ...(can("checkpoints:read") ? {} : { take: 0 }),
                    where: { tenantId, lifecycleStatus: { not: "ARCHIVED" } },
                    select: {
                      id: true,
                      code: true,
                      title: true,
                      lifecycleStatus: true,
                    },
                  },
                  evidenceLinks: {
                    ...(can("evidence:read") ? {} : { take: 0 }),
                    where: {
                      tenantId,
                      isActive: true,
                      evidence: { lifecycleStatus: { not: "ARCHIVED" } },
                    },
                    select: {
                      evidence: {
                        select: {
                          id: true,
                          code: true,
                          title: true,
                          lifecycleStatus: true,
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      });
      const controlNodes: ConnectedRecordNode[] = ruleControls
        .filter(
          (rc) => rc.controlFramework.control.lifecycleStatus !== "ARCHIVED",
        )
        .map((rc) => {
          const c = rc.controlFramework.control;
          const children: ConnectedRecordNode[] = [
            ...(Array.isArray(c.checkpoints) ? c.checkpoints : []).map(
              (chk) => ({
                key: `rule:ctrl:${c.id}:chk:${chk.id}`,
                entityType: "CHECKPOINT" as const,
                entityId: chk.id,
                code: chk.code,
                title: chk.title,
                subtitle: null,
                status: chk.lifecycleStatus,
                badgeTone: toneForStatus(chk.lifecycleStatus),
                relationship: "control checkpoint",
                route: `/compliance/checkpoints/${chk.id}`,
                children: [],
              }),
            ),
            ...(Array.isArray(c.evidenceLinks) ? c.evidenceLinks : []).map(
              (el) => ({
                key: `rule:ctrl:${c.id}:ev:${el.evidence.id}`,
                entityType: "EVIDENCE" as const,
                entityId: el.evidence.id,
                code: el.evidence.code,
                title: el.evidence.title,
                subtitle: null,
                status: el.evidence.lifecycleStatus,
                badgeTone: toneForStatus(el.evidence.lifecycleStatus),
                relationship: "supported by evidence",
                route: `/evidence/${el.evidence.id}`,
                children: [],
              }),
            ),
          ];
          return {
            key: `rule:ctrl:${c.id}`,
            entityType: "CONTROL",
            entityId: c.id,
            code: c.code,
            title: c.title,
            subtitle: null,
            status: c.implementationStatus,
            badgeTone: toneForStatus(c.implementationStatus),
            relationship: "implements rule",
            route: `/compliance/controls/${c.id}`,
            defaultExpanded: false,
            children,
          };
        });
      rootChildren.push(
        groupNode("rule:controls", "Mapped Controls", controlNodes, {
          defaultExpanded: true,
          emptyMessage: "No controls are mapped to this rule.",
        }),
      );
    }

    if (!can("gaps:read")) {
      rootChildren.push(
        restrictedGroup(
          "rule:gaps",
          "Linked Gaps",
          "GAP",
          "gaps:read",
          redacted,
        ),
      );
    } else {
      const gaps = await this.db.gap.findMany({
        where: { tenantId, frameworkRuleId: rule.id, deletedAt: null },
        select: {
          id: true,
          code: true,
          title: true,
          severity: true,
          status: true,
        },
      });
      rootChildren.push(
        groupNode(
          "rule:gaps",
          "Linked Gaps",
          gaps.map((g) => ({
            key: `rule:gap:${g.id}`,
            entityType: "GAP",
            entityId: g.id,
            code: g.code,
            title: g.title,
            subtitle: `Severity: ${g.severity}`,
            status: g.status,
            badgeTone: toneForStatus(g.status),
            relationship: "gap against rule",
            route: `/compliance/gaps/${g.id}`,
            children: [],
          })),
          {
            defaultExpanded: false,
            emptyMessage: "No gaps linked to this rule.",
          },
        ),
      );
    }

    const root: ConnectedRecordNode = {
      key: `root:FRAMEWORK_RULE:${rule.id}`,
      entityType: "FRAMEWORK_RULE",
      entityId: rule.id,
      code: rule.clauseRef ?? rule.code,
      title: rule.title,
      subtitle: `${rule.framework.code} (${rule.framework.version})`,
      status: rule.criticality ?? rule.status,
      badgeTone: toneForStatus(rule.criticality ?? rule.status),
      relationship: null,
      route: `/master/frameworks/${rule.framework.id}/rules?rule=${rule.id}`,
      defaultExpanded: true,
      children: rootChildren,
    };

    return {
      root,
      availablePeriods: [],
      selectedPeriod: null,
      availableVersions: [],
      selectedVersionId: null,
      summary: finalizeConnectedTree(root, redacted),
      meta: { redactedBranches: redacted },
    };
  }

  private async policyTree(
    tenantId: string,
    can: (permission: string) => boolean,
    policyId: string,
    options: ConnectedRecordsQueryOptions,
  ): Promise<ConnectedRecordsResponse> {
    const policy = await this.db.policy.findFirst({
      where: { tenantId, id: policyId },
      select: {
        id: true,
        code: true,
        title: true,
        lifecycleStatus: true,
        currentApprovedVersionId: true,
        versions: {
          orderBy: { sequence: "desc" },
          select: {
            id: true,
            sequence: true,
            versionMajor: true,
            versionMinor: true,
            status: true,
            effectiveDate: true,
            reviewDate: true,
          },
        },
      },
    });
    if (!policy) throw notFound("Policy not found");

    const availableVersions: ConnectedRecordVersionOption[] =
      policy.versions.map((v) => ({
        id: v.id,
        label: `v${v.versionMajor}.${v.versionMinor} (${v.status})`,
        status: v.status,
        isCurrentApproved: v.id === policy.currentApprovedVersionId,
      }));

    const focusVersion =
      (options.policyVersionId
        ? policy.versions.find((v) => v.id === options.policyVersionId)
        : undefined) ??
      policy.versions.find((v) => v.id === policy.currentApprovedVersionId) ??
      policy.versions[0] ??
      null;

    const redacted: ConnectedRecordsRedactedBranch[] = [];
    const rootChildren: ConnectedRecordNode[] = [];

    if (focusVersion) {
      // Frameworks mapped to this exact policy version
      if (!can("frameworks:read")) {
        rootChildren.push(
          restrictedGroup(
            "pol:frameworks",
            "Frameworks",
            "FRAMEWORK",
            "frameworks:read",
            redacted,
          ),
        );
      } else {
        const fwLinks = await this.db.policyFramework.findMany({
          where: { tenantId, policyVersionId: focusVersion.id, isActive: true },
          select: {
            framework: {
              select: {
                id: true,
                code: true,
                name: true,
                version: true,
                status: true,
              },
            },
          },
        });
        rootChildren.push(
          groupNode(
            "pol:frameworks",
            "Frameworks",
            fwLinks.map((fl) => ({
              key: `pol:pv:${focusVersion.id}:fw:${fl.framework.id}`,
              entityType: "FRAMEWORK",
              entityId: fl.framework.id,
              code: fl.framework.code,
              title: `${fl.framework.name} (${fl.framework.version})`,
              subtitle: null,
              status: fl.framework.status,
              badgeTone: toneForStatus(fl.framework.status),
              relationship: `mapped to v${focusVersion.versionMajor}.${focusVersion.versionMinor}`,
              route: `/master/frameworks/${fl.framework.id}/rules`,
              children: [],
            })),
            {
              defaultExpanded: true,
              emptyMessage: "No frameworks mapped to this policy version.",
            },
          ),
        );
      }

      // Controls mapped to this exact policy version
      if (!can("controls:read")) {
        rootChildren.push(
          restrictedGroup(
            "pol:controls",
            "Controls",
            "CONTROL",
            "controls:read",
            redacted,
          ),
        );
      } else {
        const ctrlLinks = await this.db.controlPolicyVersion.findMany({
          where: {
            tenantId,
            policyVersionId: focusVersion.id,
            isActive: true,
            control: { lifecycleStatus: { not: "ARCHIVED" } },
          },
          select: {
            control: {
              select: {
                id: true,
                code: true,
                title: true,
                implementationStatus: true,
                checkpoints: {
                  ...(can("checkpoints:read") ? {} : { take: 0 }),
                  where: { tenantId, lifecycleStatus: { not: "ARCHIVED" } },
                  select: {
                    id: true,
                    code: true,
                    title: true,
                    lifecycleStatus: true,
                  },
                },
                evidenceLinks: {
                  ...(can("evidence:read") ? {} : { take: 0 }),
                  where: {
                    tenantId,
                    isActive: true,
                    evidence: { lifecycleStatus: { not: "ARCHIVED" } },
                  },
                  select: {
                    evidence: {
                      select: {
                        id: true,
                        code: true,
                        title: true,
                        lifecycleStatus: true,
                      },
                    },
                  },
                },
              },
            },
          },
        });
        rootChildren.push(
          groupNode(
            "pol:controls",
            "Controls",
            ctrlLinks.map((cl) => ({
              key: `pol:pv:${focusVersion.id}:ctrl:${cl.control.id}`,
              entityType: "CONTROL",
              entityId: cl.control.id,
              code: cl.control.code,
              title: cl.control.title,
              subtitle: null,
              status: cl.control.implementationStatus,
              badgeTone: toneForStatus(cl.control.implementationStatus),
              relationship: `enforces v${focusVersion.versionMajor}.${focusVersion.versionMinor}`,
              route: `/compliance/controls/${cl.control.id}`,
              defaultExpanded: false,
              children: [
                ...(Array.isArray(cl.control.checkpoints)
                  ? cl.control.checkpoints
                  : []
                ).map((chk) => ({
                  key: `pol:ctrl:${cl.control.id}:chk:${chk.id}`,
                  entityType: "CHECKPOINT" as const,
                  entityId: chk.id,
                  code: chk.code,
                  title: chk.title,
                  subtitle: null,
                  status: chk.lifecycleStatus,
                  badgeTone: toneForStatus(chk.lifecycleStatus),
                  relationship: "control checkpoint",
                  route: `/compliance/checkpoints/${chk.id}`,
                  children: [],
                })),
                ...(Array.isArray(cl.control.evidenceLinks)
                  ? cl.control.evidenceLinks
                  : []
                ).map((el) => ({
                  key: `pol:ctrl:${cl.control.id}:ev:${el.evidence.id}`,
                  entityType: "EVIDENCE" as const,
                  entityId: el.evidence.id,
                  code: el.evidence.code,
                  title: el.evidence.title,
                  subtitle: null,
                  status: el.evidence.lifecycleStatus,
                  badgeTone: toneForStatus(el.evidence.lifecycleStatus),
                  relationship: "supported by evidence",
                  route: `/evidence/${el.evidence.id}`,
                  children: [],
                })),
              ],
            })),
            {
              defaultExpanded: true,
              emptyMessage: "No controls mapped to this policy version.",
            },
          ),
        );
      }

      // Policy Approval History
      const approvals = await this.db.policyApproval.findMany({
        where: { tenantId, policyVersionId: focusVersion.id },
        orderBy: { decidedAt: "desc" },
        select: {
          id: true,
          decision: true,
          comments: true,
          decidedAt: true,
          actedBy: { select: { fullName: true } },
        },
      });
      rootChildren.push(
        groupNode(
          "pol:approvals",
          "Approval History",
          approvals.map((ap) => ({
            key: `pol:ap:${ap.id}`,
            entityType: "APPROVAL",
            entityId: ap.id,
            code: `v${focusVersion.versionMajor}.${focusVersion.versionMinor}`,
            title: `${ap.decision} by ${ap.actedBy.fullName}`,
            subtitle: [formatDate(ap.decidedAt), ap.comments]
              .filter(Boolean)
              .join(" · "),
            status: ap.decision,
            badgeTone: toneForStatus(ap.decision),
            relationship: "policy version decision",
            route: `/compliance/policies/${policy.id}`,
            children: [],
          })),
          {
            defaultExpanded: false,
            emptyMessage: "No approval decisions recorded for this version.",
          },
        ),
      );
    }

    if (can("imports:read")) {
      const prov = await this.loadImportProvenance(
        tenantId,
        ["policies"],
        [policy.id],
      );
      if (prov.length > 0) {
        rootChildren.push(
          groupNode("pol:provenance", "Import Provenance", prov, {
            defaultExpanded: false,
          }),
        );
      }
    }

    const root: ConnectedRecordNode = {
      key: `root:POLICY:${policy.id}`,
      entityType: "POLICY",
      entityId: policy.id,
      code: policy.code,
      title: policy.title,
      subtitle: focusVersion
        ? `Version v${focusVersion.versionMajor}.${focusVersion.versionMinor} (${focusVersion.status})`
        : "No versions yet",
      status: policy.lifecycleStatus,
      badgeTone: toneForStatus(policy.lifecycleStatus),
      relationship: null,
      route: `/compliance/policies/${policy.id}`,
      defaultExpanded: true,
      children: rootChildren,
    };

    return {
      root,
      availablePeriods: [],
      selectedPeriod: null,
      availableVersions,
      selectedVersionId: focusVersion?.id ?? null,
      summary: finalizeConnectedTree(root, redacted),
      meta: { redactedBranches: redacted },
    };
  }

  private async controlTree(
    tenantId: string,
    can: (permission: string) => boolean,
    controlId: string,
  ): Promise<ConnectedRecordsResponse> {
    const control = await this.db.control.findFirst({
      where: { tenantId, id: controlId },
      select: {
        id: true,
        code: true,
        title: true,
        controlType: true,
        implementationStatus: true,
        lifecycleStatus: true,
      },
    });
    if (!control) throw notFound("Control not found");

    const redacted: ConnectedRecordsRedactedBranch[] = [];
    const rootChildren: ConnectedRecordNode[] = [];

    // 1. Frameworks & Rules
    if (!can("frameworks:read")) {
      rootChildren.push(
        restrictedGroup(
          "ctrl:frameworks",
          "Frameworks & Rules",
          "FRAMEWORK",
          "frameworks:read",
          redacted,
        ),
      );
    } else {
      const fwMappings = await this.db.controlFramework.findMany({
        where: { tenantId, controlId: control.id, isActive: true },
        orderBy: { framework: { code: "asc" } },
        select: {
          framework: {
            select: {
              id: true,
              code: true,
              name: true,
              version: true,
              status: true,
            },
          },
          ruleControls: {
            where: {
              tenantId,
              isActive: true,
              frameworkRule: { status: "ACTIVE", isSample: false },
            },
            orderBy: { frameworkRule: { code: "asc" } },
            select: {
              frameworkRule: {
                select: {
                  id: true,
                  code: true,
                  clauseRef: true,
                  title: true,
                  criticality: true,
                },
              },
            },
          },
        },
      });
      rootChildren.push(
        groupNode(
          "ctrl:frameworks",
          "Frameworks & Rules",
          fwMappings.map((fm) => ({
            key: `ctrl:fw:${fm.framework.id}`,
            entityType: "FRAMEWORK",
            entityId: fm.framework.id,
            code: fm.framework.code,
            title: `${fm.framework.name} (${fm.framework.version})`,
            subtitle:
              fm.ruleControls.length > 0
                ? `${fm.ruleControls.length} mapped rule${fm.ruleControls.length === 1 ? "" : "s"}`
                : "Mapped at framework level (no rule-level links)",
            status: fm.framework.status,
            badgeTone: toneForStatus(fm.framework.status),
            relationship: "mapped framework",
            route: `/master/frameworks/${fm.framework.id}/rules`,
            defaultExpanded: false,
            children: fm.ruleControls.map((rc) => ({
              key: `ctrl:fw:${fm.framework.id}:rule:${rc.frameworkRule.id}`,
              entityType: "FRAMEWORK_RULE",
              entityId: rc.frameworkRule.id,
              code: rc.frameworkRule.clauseRef ?? rc.frameworkRule.code,
              title: rc.frameworkRule.title,
              subtitle: rc.frameworkRule.criticality
                ? `Criticality: ${rc.frameworkRule.criticality}`
                : null,
              status: "Mapped",
              badgeTone: "blue",
              relationship: "mapped rule",
              route: `/master/frameworks/${fm.framework.id}/rules?rule=${rc.frameworkRule.id}`,
              children: [],
            })),
          })),
          {
            defaultExpanded: true,
            emptyMessage: "No frameworks mapped to this control.",
          },
        ),
      );
    }

    // 2. Policy Versions
    if (!can("policies:read")) {
      rootChildren.push(
        restrictedGroup(
          "ctrl:policies",
          "Policy Versions",
          "POLICY_VERSION",
          "policies:read",
          redacted,
        ),
      );
    } else {
      const pvLinks = await this.db.controlPolicyVersion.findMany({
        where: { tenantId, controlId: control.id, isActive: true },
        select: {
          policyVersion: {
            select: {
              id: true,
              versionMajor: true,
              versionMinor: true,
              status: true,
              policy: { select: { id: true, code: true, title: true } },
            },
          },
        },
      });
      rootChildren.push(
        groupNode(
          "ctrl:policies",
          "Policy Versions",
          pvLinks.map((pv) => ({
            key: `ctrl:pv:${pv.policyVersion.id}`,
            entityType: "POLICY_VERSION",
            entityId: pv.policyVersion.id,
            code: `${pv.policyVersion.policy.code} v${pv.policyVersion.versionMajor}.${pv.policyVersion.versionMinor}`,
            title: pv.policyVersion.policy.title,
            subtitle: null,
            status: pv.policyVersion.status,
            badgeTone: toneForStatus(pv.policyVersion.status),
            relationship: "enforces policy version",
            route: `/compliance/policies/${pv.policyVersion.policy.id}`,
            children: [],
          })),
          {
            defaultExpanded: false,
            emptyMessage: "No policy versions mapped to this control.",
          },
        ),
      );
    }

    // 3. Checkpoints -> Reviews & Checkpoint Gaps
    if (!can("checkpoints:read")) {
      rootChildren.push(
        restrictedGroup(
          "ctrl:checkpoints",
          "Checkpoints",
          "CHECKPOINT",
          "checkpoints:read",
          redacted,
        ),
      );
    } else {
      const checkpoints = await this.db.checkpoint.findMany({
        where: {
          tenantId,
          controlId: control.id,
          lifecycleStatus: { not: "ARCHIVED" },
        },
        orderBy: { code: "asc" },
        select: {
          id: true,
          code: true,
          title: true,
          lifecycleStatus: true,
          reviews: {
            orderBy: { reviewDate: "desc" },
            take: 5,
            select: {
              id: true,
              reviewPeriod: true,
              outcome: true,
              reviewDate: true,
              reviewer: { select: { fullName: true } },
            },
          },
          evidenceLinks: {
            ...(can("evidence:read") ? {} : { take: 0 }),
            where: {
              tenantId,
              isActive: true,
              evidence: { lifecycleStatus: { not: "ARCHIVED" } },
            },
            select: {
              evidence: {
                select: {
                  id: true,
                  code: true,
                  title: true,
                  lifecycleStatus: true,
                },
              },
            },
          },
          gaps: {
            ...(can("gaps:read") ? {} : { take: 0 }),
            where: { tenantId, deletedAt: null },
            select: {
              id: true,
              code: true,
              title: true,
              severity: true,
              status: true,
              capas: {
                ...(can("capa:read") ? {} : { take: 0 }),
                where: { tenantId, deletedAt: null },
                select: {
                  id: true,
                  code: true,
                  title: true,
                  status: true,
                  priority: true,
                },
              },
            },
          },
        },
      });
      rootChildren.push(
        groupNode(
          "ctrl:checkpoints",
          "Checkpoints & Reviews",
          checkpoints.map((chk) => ({
            key: `ctrl:chk:${chk.id}`,
            entityType: "CHECKPOINT",
            entityId: chk.id,
            code: chk.code,
            title: chk.title,
            subtitle: `${chk.reviews.length} review${chk.reviews.length === 1 ? "" : "s"}`,
            status: chk.reviews[0]?.outcome ?? chk.lifecycleStatus,
            badgeTone: toneForStatus(
              chk.reviews[0]?.outcome ?? chk.lifecycleStatus,
            ),
            relationship: "control checkpoint",
            route: `/compliance/checkpoints/${chk.id}`,
            defaultExpanded: true,
            children: [
              ...chk.reviews.map((rev) => ({
                key: `ctrl:chk:${chk.id}:rev:${rev.id}`,
                entityType: "REVIEW" as const,
                entityId: rev.id,
                code: rev.reviewPeriod,
                title: `${rev.outcome} by ${rev.reviewer.fullName}`,
                subtitle: formatDate(rev.reviewDate),
                status: rev.outcome,
                badgeTone: toneForStatus(rev.outcome),
                relationship: "checkpoint review",
                route: `/compliance/checkpoints/${chk.id}`,
                children: [],
              })),
              ...(Array.isArray(chk.evidenceLinks)
                ? chk.evidenceLinks
                : []
              ).map((el) => ({
                key: `ctrl:chk:${chk.id}:ev:${el.evidence.id}`,
                entityType: "EVIDENCE" as const,
                entityId: el.evidence.id,
                code: el.evidence.code,
                title: el.evidence.title,
                subtitle: null,
                status: el.evidence.lifecycleStatus,
                badgeTone: toneForStatus(el.evidence.lifecycleStatus),
                relationship: "supported by evidence",
                route: `/evidence/${el.evidence.id}`,
                children: [],
              })),
              ...(Array.isArray(chk.gaps) ? chk.gaps : []).map((gap) => ({
                key: `ctrl:chk:${chk.id}:gap:${gap.id}`,
                entityType: "GAP" as const,
                entityId: gap.id,
                code: gap.code,
                title: gap.title,
                subtitle: `Severity: ${gap.severity}`,
                status: gap.status,
                badgeTone: toneForStatus(gap.status),
                relationship: "raised from checkpoint",
                route: `/compliance/gaps/${gap.id}`,
                defaultExpanded: true,
                children: (Array.isArray(gap.capas) ? gap.capas : []).map(
                  (capa) => ({
                    key: `ctrl:chk:${chk.id}:gap:${gap.id}:capa:${capa.id}`,
                    entityType: "CAPA" as const,
                    entityId: capa.id,
                    code: capa.code,
                    title: capa.title,
                    subtitle: `Priority: ${capa.priority}`,
                    status: capa.status,
                    badgeTone: toneForStatus(capa.status),
                    relationship: "remediation CAPA",
                    route: `/compliance/capa/${capa.id}`,
                    children: [],
                  }),
                ),
              })),
            ],
          })),
          {
            defaultExpanded: true,
            emptyMessage: "No checkpoints configured for this control.",
          },
        ),
      );
    }

    // 4. Linked Evidence (and reverse KPI Actuals through Evidence)
    if (!can("evidence:read")) {
      rootChildren.push(
        restrictedGroup(
          "ctrl:evidence",
          "Evidence",
          "EVIDENCE",
          "evidence:read",
          redacted,
        ),
      );
    } else {
      const evLinks = await this.db.evidenceControlLink.findMany({
        where: {
          tenantId,
          controlId: control.id,
          isActive: true,
          evidence: { lifecycleStatus: { not: "ARCHIVED" } },
        },
        select: {
          linkReason: true,
          evidence: {
            select: {
              id: true,
              code: true,
              title: true,
              lifecycleStatus: true,
              kpiActualLinks: {
                ...(can("kpis:read") ? {} : { take: 0 }),
                where: {
                  tenantId,
                  isActive: true,
                  kpiActual: { deletedAt: null },
                },
                select: {
                  kpiActual: {
                    select: {
                      id: true,
                      code: true,
                      period: true,
                      ragStatus: true,
                      configuration: {
                        select: {
                          definition: {
                            select: { id: true, code: true, name: true },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      });
      rootChildren.push(
        groupNode(
          "ctrl:evidence",
          "Supporting Evidence",
          evLinks.map((el) => ({
            key: `ctrl:ev:${el.evidence.id}`,
            entityType: "EVIDENCE",
            entityId: el.evidence.id,
            code: el.evidence.code,
            title: el.evidence.title,
            subtitle: el.linkReason,
            status: el.evidence.lifecycleStatus,
            badgeTone: toneForStatus(el.evidence.lifecycleStatus),
            relationship: "supported by evidence",
            route: `/evidence/${el.evidence.id}`,
            defaultExpanded: false,
            children: (Array.isArray(el.evidence.kpiActualLinks)
              ? el.evidence.kpiActualLinks
              : []
            ).map((kl) => ({
              key: `ctrl:ev:${el.evidence.id}:kpi:${kl.kpiActual.id}`,
              entityType: "KPI_ACTUAL",
              entityId: kl.kpiActual.id,
              code: kl.kpiActual.configuration.definition.code,
              title: `${kl.kpiActual.configuration.definition.name} (${kl.kpiActual.period})`,
              subtitle: kl.kpiActual.code,
              status: kl.kpiActual.ragStatus ?? "RECORDED",
              badgeTone: toneForStatus(kl.kpiActual.ragStatus),
              relationship: "supports KPI actual",
              route: kpiMappingRoute(
                kl.kpiActual.configuration.definition.id,
                kl.kpiActual.period,
              ),
              children: [],
            })),
          })),
          {
            defaultExpanded: false,
            emptyMessage: "No evidence linked directly to this control.",
          },
        ),
      );
    }

    // 5. Direct Control Gaps -> CAPAs
    if (!can("gaps:read")) {
      rootChildren.push(
        restrictedGroup(
          "ctrl:gaps",
          "Gaps & CAPAs",
          "GAP",
          "gaps:read",
          redacted,
        ),
      );
    } else {
      const gaps = await this.db.gap.findMany({
        where: { tenantId, controlId: control.id, deletedAt: null },
        select: {
          id: true,
          code: true,
          title: true,
          severity: true,
          status: true,
          capas: {
            ...(can("capa:read") ? {} : { take: 0 }),
            where: { tenantId, deletedAt: null },
            select: {
              id: true,
              code: true,
              title: true,
              status: true,
              priority: true,
            },
          },
        },
      });
      rootChildren.push(
        groupNode(
          "ctrl:gaps",
          "Gaps & CAPAs",
          gaps.map((gap) => ({
            key: `ctrl:gap:${gap.id}`,
            entityType: "GAP",
            entityId: gap.id,
            code: gap.code,
            title: gap.title,
            subtitle: `Severity: ${gap.severity}`,
            status: gap.status,
            badgeTone: toneForStatus(gap.status),
            relationship: "control gap",
            route: `/compliance/gaps/${gap.id}`,
            defaultExpanded: true,
            children: (Array.isArray(gap.capas) ? gap.capas : []).map(
              (capa) => ({
                key: `ctrl:gap:${gap.id}:capa:${capa.id}`,
                entityType: "CAPA",
                entityId: capa.id,
                code: capa.code,
                title: capa.title,
                subtitle: `Priority: ${capa.priority}`,
                status: capa.status,
                badgeTone: toneForStatus(capa.status),
                relationship: "remediation CAPA",
                route: `/compliance/capa/${capa.id}`,
                children: [],
              }),
            ),
          })),
          {
            defaultExpanded: gaps.length > 0,
            emptyMessage: "No gaps linked to this control.",
          },
        ),
      );
    }

    const root: ConnectedRecordNode = {
      key: `root:CONTROL:${control.id}`,
      entityType: "CONTROL",
      entityId: control.id,
      code: control.code,
      title: control.title,
      subtitle: `${control.controlType} · ${control.implementationStatus}`,
      status: control.lifecycleStatus,
      badgeTone: toneForStatus(control.implementationStatus),
      relationship: null,
      route: `/compliance/controls/${control.id}`,
      defaultExpanded: true,
      children: rootChildren,
    };

    return {
      root,
      availablePeriods: [],
      selectedPeriod: null,
      availableVersions: [],
      selectedVersionId: null,
      summary: finalizeConnectedTree(root, redacted),
      meta: { redactedBranches: redacted },
    };
  }

  private async checkpointTree(
    tenantId: string,
    can: (permission: string) => boolean,
    checkpointId: string,
  ): Promise<ConnectedRecordsResponse> {
    const checkpoint = await this.db.checkpoint.findFirst({
      where: { tenantId, id: checkpointId },
      select: {
        id: true,
        code: true,
        title: true,
        lifecycleStatus: true,
        controlId: true,
        control: {
          select: {
            id: true,
            code: true,
            title: true,
            implementationStatus: true,
          },
        },
        reviews: {
          orderBy: { reviewDate: "desc" },
          take: 10,
          select: {
            id: true,
            reviewPeriod: true,
            outcome: true,
            reviewDate: true,
            reviewer: { select: { fullName: true } },
          },
        },
      },
    });
    if (!checkpoint) throw notFound("Checkpoint not found");

    const redacted: ConnectedRecordsRedactedBranch[] = [];
    const rootChildren: ConnectedRecordNode[] = [];

    if (!can("controls:read")) {
      rootChildren.push(
        restrictedGroup(
          "chk:control",
          "Parent Control",
          "CONTROL",
          "controls:read",
          redacted,
        ),
      );
    } else {
      rootChildren.push(
        groupNode("chk:control", "Parent Control", [
          {
            key: `chk:ctrl:${checkpoint.control.id}`,
            entityType: "CONTROL",
            entityId: checkpoint.control.id,
            code: checkpoint.control.code,
            title: checkpoint.control.title,
            subtitle: null,
            status: checkpoint.control.implementationStatus,
            badgeTone: toneForStatus(checkpoint.control.implementationStatus),
            relationship: "parent control",
            route: `/compliance/controls/${checkpoint.control.id}`,
            children: [],
          },
        ]),
      );
    }

    rootChildren.push(
      groupNode(
        "chk:reviews",
        "Reviews",
        checkpoint.reviews.map((rev) => ({
          key: `chk:rev:${rev.id}`,
          entityType: "REVIEW",
          entityId: rev.id,
          code: rev.reviewPeriod,
          title: `${rev.outcome} by ${rev.reviewer.fullName}`,
          subtitle: formatDate(rev.reviewDate),
          status: rev.outcome,
          badgeTone: toneForStatus(rev.outcome),
          relationship: "checkpoint review",
          route: `/compliance/checkpoints/${checkpoint.id}`,
          children: [],
        })),
        { defaultExpanded: true, emptyMessage: "No reviews recorded yet." },
      ),
    );

    if (!can("evidence:read")) {
      rootChildren.push(
        restrictedGroup(
          "chk:evidence",
          "Supporting Evidence",
          "EVIDENCE",
          "evidence:read",
          redacted,
        ),
      );
    } else {
      const links = await this.db.evidenceCheckpointLink.findMany({
        where: {
          tenantId,
          checkpointId: checkpoint.id,
          isActive: true,
          evidence: { lifecycleStatus: { not: "ARCHIVED" } },
        },
        select: {
          linkReason: true,
          evidence: {
            select: {
              id: true,
              code: true,
              title: true,
              lifecycleStatus: true,
            },
          },
        },
      });
      rootChildren.push(
        groupNode(
          "chk:evidence",
          "Supporting Evidence",
          links.map((l) => ({
            key: `chk:ev:${l.evidence.id}`,
            entityType: "EVIDENCE",
            entityId: l.evidence.id,
            code: l.evidence.code,
            title: l.evidence.title,
            subtitle: l.linkReason,
            status: l.evidence.lifecycleStatus,
            badgeTone: toneForStatus(l.evidence.lifecycleStatus),
            relationship: "supported by evidence",
            route: `/evidence/${l.evidence.id}`,
            children: [],
          })),
          {
            defaultExpanded: true,
            emptyMessage: "No evidence linked to this checkpoint.",
          },
        ),
      );
    }

    if (!can("gaps:read")) {
      rootChildren.push(
        restrictedGroup(
          "chk:gaps",
          "Gaps & CAPAs",
          "GAP",
          "gaps:read",
          redacted,
        ),
      );
    } else {
      const gaps = await this.db.gap.findMany({
        where: { tenantId, checkpointId: checkpoint.id, deletedAt: null },
        select: {
          id: true,
          code: true,
          title: true,
          severity: true,
          status: true,
          capas: {
            ...(can("capa:read") ? {} : { take: 0 }),
            where: { tenantId, deletedAt: null },
            select: {
              id: true,
              code: true,
              title: true,
              status: true,
              priority: true,
            },
          },
        },
      });
      rootChildren.push(
        groupNode(
          "chk:gaps",
          "Gaps & CAPAs",
          gaps.map((gap) => ({
            key: `chk:gap:${gap.id}`,
            entityType: "GAP",
            entityId: gap.id,
            code: gap.code,
            title: gap.title,
            subtitle: `Severity: ${gap.severity}`,
            status: gap.status,
            badgeTone: toneForStatus(gap.status),
            relationship: "raised from checkpoint",
            route: `/compliance/gaps/${gap.id}`,
            defaultExpanded: true,
            children: (Array.isArray(gap.capas) ? gap.capas : []).map(
              (capa) => ({
                key: `chk:gap:${gap.id}:capa:${capa.id}`,
                entityType: "CAPA",
                entityId: capa.id,
                code: capa.code,
                title: capa.title,
                subtitle: `Priority: ${capa.priority}`,
                status: capa.status,
                badgeTone: toneForStatus(capa.status),
                relationship: "remediation CAPA",
                route: `/compliance/capa/${capa.id}`,
                children: [],
              }),
            ),
          })),
          {
            defaultExpanded: gaps.length > 0,
            emptyMessage: "No gaps linked to this checkpoint.",
          },
        ),
      );
    }

    const root: ConnectedRecordNode = {
      key: `root:CHECKPOINT:${checkpoint.id}`,
      entityType: "CHECKPOINT",
      entityId: checkpoint.id,
      code: checkpoint.code,
      title: checkpoint.title,
      subtitle: `Control ${checkpoint.control.code}`,
      status: checkpoint.lifecycleStatus,
      badgeTone: toneForStatus(checkpoint.lifecycleStatus),
      relationship: null,
      route: `/compliance/checkpoints/${checkpoint.id}`,
      defaultExpanded: true,
      children: rootChildren,
    };

    return {
      root,
      availablePeriods: [],
      selectedPeriod: null,
      availableVersions: [],
      selectedVersionId: null,
      summary: finalizeConnectedTree(root, redacted),
      meta: { redactedBranches: redacted },
    };
  }

  private async evidenceTree(
    tenantId: string,
    can: (permission: string) => boolean,
    evidenceId: string,
  ): Promise<ConnectedRecordsResponse> {
    const ev = await this.db.evidence.findFirst({
      where: { tenantId, id: evidenceId },
      select: {
        id: true,
        code: true,
        title: true,
        lifecycleStatus: true,
        originalFileName: true,
        expiresAt: true,
        reviewDecisions: {
          orderBy: { decidedAt: "desc" },
          take: 10,
          select: {
            id: true,
            decision: true,
            reason: true,
            decidedAt: true,
            actedBy: { select: { fullName: true } },
          },
        },
      },
    });
    if (!ev) throw notFound("Evidence not found");

    const redacted: ConnectedRecordsRedactedBranch[] = [];
    const rootChildren: ConnectedRecordNode[] = [];

    // Controls -> Frameworks
    if (!can("controls:read")) {
      rootChildren.push(
        restrictedGroup(
          "ev:controls",
          "Linked Controls",
          "CONTROL",
          "controls:read",
          redacted,
        ),
      );
    } else {
      const links = await this.db.evidenceControlLink.findMany({
        where: {
          tenantId,
          evidenceId: ev.id,
          isActive: true,
          control: { lifecycleStatus: { not: "ARCHIVED" } },
        },
        select: {
          linkReason: true,
          control: {
            select: {
              id: true,
              code: true,
              title: true,
              implementationStatus: true,
              frameworkMappings: {
                ...(can("frameworks:read") ? {} : { take: 0 }),
                where: {
                  tenantId,
                  isActive: true,
                  framework: { status: "ACTIVE" },
                },
                select: {
                  framework: {
                    select: {
                      id: true,
                      code: true,
                      name: true,
                      version: true,
                      status: true,
                    },
                  },
                },
              },
            },
          },
        },
      });
      rootChildren.push(
        groupNode(
          "ev:controls",
          "Linked Controls",
          links.map((l) => ({
            key: `ev:ctrl:${l.control.id}`,
            entityType: "CONTROL",
            entityId: l.control.id,
            code: l.control.code,
            title: l.control.title,
            subtitle: l.linkReason,
            status: l.control.implementationStatus,
            badgeTone: toneForStatus(l.control.implementationStatus),
            relationship: "supports control",
            route: `/compliance/controls/${l.control.id}`,
            defaultExpanded: false,
            children: (Array.isArray(l.control.frameworkMappings)
              ? l.control.frameworkMappings
              : []
            ).map((fm) => ({
              key: `ev:ctrl:${l.control.id}:fw:${fm.framework.id}`,
              entityType: "FRAMEWORK",
              entityId: fm.framework.id,
              code: fm.framework.code,
              title: `${fm.framework.name} (${fm.framework.version})`,
              subtitle: null,
              status: fm.framework.status,
              badgeTone: toneForStatus(fm.framework.status),
              relationship: "mapped framework",
              route: `/master/frameworks/${fm.framework.id}/rules`,
              children: [],
            })),
          })),
          {
            defaultExpanded: true,
            emptyMessage: "No controls linked to this evidence.",
          },
        ),
      );
    }

    // Checkpoints
    if (!can("checkpoints:read")) {
      rootChildren.push(
        restrictedGroup(
          "ev:checkpoints",
          "Linked Checkpoints",
          "CHECKPOINT",
          "checkpoints:read",
          redacted,
        ),
      );
    } else {
      const links = await this.db.evidenceCheckpointLink.findMany({
        where: {
          tenantId,
          evidenceId: ev.id,
          isActive: true,
          checkpoint: { lifecycleStatus: { not: "ARCHIVED" } },
        },
        select: {
          linkReason: true,
          checkpoint: {
            select: {
              id: true,
              code: true,
              title: true,
              lifecycleStatus: true,
              control: { select: { id: true, code: true, title: true } },
            },
          },
        },
      });
      rootChildren.push(
        groupNode(
          "ev:checkpoints",
          "Linked Checkpoints",
          links.map((l) => ({
            key: `ev:chk:${l.checkpoint.id}`,
            entityType: "CHECKPOINT",
            entityId: l.checkpoint.id,
            code: l.checkpoint.code,
            title: l.checkpoint.title,
            subtitle: `Control ${l.checkpoint.control.code}`,
            status: l.checkpoint.lifecycleStatus,
            badgeTone: toneForStatus(l.checkpoint.lifecycleStatus),
            relationship: "supports checkpoint",
            route: `/compliance/checkpoints/${l.checkpoint.id}`,
            children: [],
          })),
          {
            defaultExpanded: false,
            emptyMessage: "No checkpoints linked to this evidence.",
          },
        ),
      );
    }

    // KPI Actuals (reverse navigation straight to /kpi/mapping?kpi=...&period=...)
    if (!can("kpis:read")) {
      rootChildren.push(
        restrictedGroup(
          "ev:kpis",
          "Linked KPI Actuals",
          "KPI_ACTUAL",
          "kpis:read",
          redacted,
        ),
      );
    } else {
      const links = await this.db.evidenceKpiActualLink.findMany({
        where: {
          tenantId,
          evidenceId: ev.id,
          isActive: true,
          kpiActual: { deletedAt: null },
        },
        select: {
          linkReason: true,
          kpiActual: {
            select: {
              id: true,
              code: true,
              period: true,
              ragStatus: true,
              actualValue: true,
              targetValueSnapshot: true,
              configuration: {
                select: {
                  definition: {
                    select: { id: true, code: true, name: true, unit: true },
                  },
                },
              },
            },
          },
        },
      });
      rootChildren.push(
        groupNode(
          "ev:kpis",
          "Linked KPI Actuals",
          links.map((l) => {
            const def = l.kpiActual.configuration.definition;
            return {
              key: `ev:kpi:${l.kpiActual.id}`,
              entityType: "KPI_ACTUAL",
              entityId: l.kpiActual.id,
              code: def.code,
              title: `${def.name} (${l.kpiActual.period})`,
              subtitle: `${l.kpiActual.code} · Actual ${String(l.kpiActual.actualValue)} vs Target ${String(l.kpiActual.targetValueSnapshot)} ${def.unit}`,
              status: l.kpiActual.ragStatus ?? "RECORDED",
              badgeTone: toneForStatus(l.kpiActual.ragStatus),
              relationship: "supports KPI actual",
              route: kpiMappingRoute(def.id, l.kpiActual.period),
              children: [],
            };
          }),
          {
            defaultExpanded: true,
            emptyMessage: "No KPI actuals linked to this evidence.",
          },
        ),
      );
    }

    // Gaps & CAPAs
    if (!can("gaps:read")) {
      rootChildren.push(
        restrictedGroup("ev:gaps", "Linked Gaps", "GAP", "gaps:read", redacted),
      );
    } else {
      const links = await this.db.gapEvidenceLink.findMany({
        where: {
          tenantId,
          evidenceId: ev.id,
          isActive: true,
          gap: { deletedAt: null },
        },
        select: {
          gap: {
            select: {
              id: true,
              code: true,
              title: true,
              severity: true,
              status: true,
            },
          },
        },
      });
      rootChildren.push(
        groupNode(
          "ev:gaps",
          "Linked Gaps",
          links.map((l) => ({
            key: `ev:gap:${l.gap.id}`,
            entityType: "GAP",
            entityId: l.gap.id,
            code: l.gap.code,
            title: l.gap.title,
            subtitle: `Severity: ${l.gap.severity}`,
            status: l.gap.status,
            badgeTone: toneForStatus(l.gap.status),
            relationship: "supports gap closure",
            route: `/compliance/gaps/${l.gap.id}`,
            children: [],
          })),
          {
            defaultExpanded: false,
            emptyMessage: "No gaps linked to this evidence.",
          },
        ),
      );
    }

    if (!can("capa:read")) {
      rootChildren.push(
        restrictedGroup(
          "ev:capas",
          "Linked CAPAs",
          "CAPA",
          "capa:read",
          redacted,
        ),
      );
    } else {
      const links = await this.db.capaEvidenceLink.findMany({
        where: {
          tenantId,
          evidenceId: ev.id,
          isActive: true,
          capa: { deletedAt: null },
        },
        select: {
          capa: {
            select: {
              id: true,
              code: true,
              title: true,
              priority: true,
              status: true,
            },
          },
        },
      });
      rootChildren.push(
        groupNode(
          "ev:capas",
          "Linked CAPAs",
          links.map((l) => ({
            key: `ev:capa:${l.capa.id}`,
            entityType: "CAPA",
            entityId: l.capa.id,
            code: l.capa.code,
            title: l.capa.title,
            subtitle: `Priority: ${l.capa.priority}`,
            status: l.capa.status,
            badgeTone: toneForStatus(l.capa.status),
            relationship: "supports CAPA closure",
            route: `/compliance/capa/${l.capa.id}`,
            children: [],
          })),
          {
            defaultExpanded: false,
            emptyMessage: "No CAPAs linked to this evidence.",
          },
        ),
      );
    }

    if (ev.reviewDecisions.length > 0) {
      rootChildren.push(
        groupNode(
          "ev:reviews",
          "Review Decisions",
          ev.reviewDecisions.map((d) => ({
            key: `ev:rev:${d.id}`,
            entityType: "REVIEW",
            entityId: d.id,
            code: null,
            title: `${d.decision} by ${d.actedBy.fullName}`,
            subtitle: [formatDate(d.decidedAt), d.reason]
              .filter(Boolean)
              .join(" · "),
            status: d.decision,
            badgeTone: toneForStatus(d.decision),
            relationship: "evidence review",
            route: `/evidence/${ev.id}`,
            children: [],
          })),
          { defaultExpanded: false },
        ),
      );
    }

    const root: ConnectedRecordNode = {
      key: `root:EVIDENCE:${ev.id}`,
      entityType: "EVIDENCE",
      entityId: ev.id,
      code: ev.code,
      title: ev.title,
      subtitle: [
        ev.originalFileName ?? "No file uploaded",
        ev.expiresAt ? `Expires ${formatDate(ev.expiresAt)}` : null,
      ]
        .filter(Boolean)
        .join(" · "),
      status: ev.lifecycleStatus,
      badgeTone: toneForStatus(ev.lifecycleStatus),
      relationship: null,
      route: `/evidence/${ev.id}`,
      defaultExpanded: true,
      children: rootChildren,
    };

    return {
      root,
      availablePeriods: [],
      selectedPeriod: null,
      availableVersions: [],
      selectedVersionId: null,
      summary: finalizeConnectedTree(root, redacted),
      meta: { redactedBranches: redacted },
    };
  }

  private async gapTree(
    tenantId: string,
    can: (permission: string) => boolean,
    gapId: string,
  ): Promise<ConnectedRecordsResponse> {
    const gap = await this.db.gap.findFirst({
      where: { tenantId, id: gapId, deletedAt: null },
      select: {
        id: true,
        code: true,
        title: true,
        severity: true,
        status: true,
        closureEvidenceId: true,
        importBatchId: true,
        sourceSheet: true,
        sourceRow: true,
        framework: {
          select: {
            id: true,
            code: true,
            name: true,
            version: true,
            status: true,
          },
        },
        frameworkRule: {
          select: { id: true, code: true, clauseRef: true, title: true },
        },
        control: {
          select: {
            id: true,
            code: true,
            title: true,
            implementationStatus: true,
          },
        },
        checkpoint: {
          select: { id: true, code: true, title: true, lifecycleStatus: true },
        },
        importBatch: {
          select: {
            id: true,
            originalFilename: true,
            status: true,
            createdAt: true,
          },
        },
      },
    });
    if (!gap) throw notFound("Gap not found");

    const redacted: ConnectedRecordsRedactedBranch[] = [];
    const rootChildren: ConnectedRecordNode[] = [];

    // Context links (Framework, Rule, Control, Checkpoint)
    const contextNodes: ConnectedRecordNode[] = [];
    if (gap.framework) {
      if (can("frameworks:read")) {
        contextNodes.push({
          key: `gap:fw:${gap.framework.id}`,
          entityType: "FRAMEWORK",
          entityId: gap.framework.id,
          code: gap.framework.code,
          title: `${gap.framework.name} (${gap.framework.version})`,
          subtitle: null,
          status: gap.framework.status,
          badgeTone: toneForStatus(gap.framework.status),
          relationship: "framework context",
          route: `/master/frameworks/${gap.framework.id}/rules`,
          children: gap.frameworkRule
            ? [
                {
                  key: `gap:rule:${gap.frameworkRule.id}`,
                  entityType: "FRAMEWORK_RULE",
                  entityId: gap.frameworkRule.id,
                  code: gap.frameworkRule.clauseRef ?? gap.frameworkRule.code,
                  title: gap.frameworkRule.title,
                  subtitle: null,
                  status: "Linked",
                  badgeTone: "blue",
                  relationship: "rule context",
                  route: `/master/frameworks/${gap.framework.id}/rules?rule=${gap.frameworkRule.id}`,
                  children: [],
                },
              ]
            : [],
        });
      } else {
        redacted.push({
          branch: "FRAMEWORK",
          requiredPermission: "frameworks:read",
        });
      }
    }
    if (gap.control) {
      if (can("controls:read")) {
        contextNodes.push({
          key: `gap:ctrl:${gap.control.id}`,
          entityType: "CONTROL",
          entityId: gap.control.id,
          code: gap.control.code,
          title: gap.control.title,
          subtitle: null,
          status: gap.control.implementationStatus,
          badgeTone: toneForStatus(gap.control.implementationStatus),
          relationship: "linked control",
          route: `/compliance/controls/${gap.control.id}`,
          children: [],
        });
      } else {
        redacted.push({
          branch: "CONTROL",
          requiredPermission: "controls:read",
        });
      }
    }
    if (gap.checkpoint) {
      if (can("checkpoints:read")) {
        contextNodes.push({
          key: `gap:chk:${gap.checkpoint.id}`,
          entityType: "CHECKPOINT",
          entityId: gap.checkpoint.id,
          code: gap.checkpoint.code,
          title: gap.checkpoint.title,
          subtitle: null,
          status: gap.checkpoint.lifecycleStatus,
          badgeTone: toneForStatus(gap.checkpoint.lifecycleStatus),
          relationship: "linked checkpoint",
          route: `/compliance/checkpoints/${gap.checkpoint.id}`,
          children: [],
        });
      } else {
        redacted.push({
          branch: "CHECKPOINT",
          requiredPermission: "checkpoints:read",
        });
      }
    }
    if (contextNodes.length > 0) {
      rootChildren.push(
        groupNode("gap:context", "Source Context", contextNodes, {
          defaultExpanded: true,
        }),
      );
    }

    // Linked CAPAs -> CAPA closure/linked Evidence
    if (!can("capa:read")) {
      rootChildren.push(
        restrictedGroup(
          "gap:capas",
          "Linked CAPAs",
          "CAPA",
          "capa:read",
          redacted,
        ),
      );
    } else {
      const capas = await this.db.capa.findMany({
        where: { tenantId, gapId: gap.id, deletedAt: null },
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          code: true,
          title: true,
          priority: true,
          status: true,
          closureEvidenceId: true,
          evidenceLinks: {
            ...(can("evidence:read") ? {} : { take: 0 }),
            where: {
              tenantId,
              isActive: true,
              evidence: { lifecycleStatus: { not: "ARCHIVED" } },
            },
            select: {
              evidence: {
                select: {
                  id: true,
                  code: true,
                  title: true,
                  lifecycleStatus: true,
                },
              },
            },
          },
        },
      });
      rootChildren.push(
        groupNode(
          "gap:capas",
          "Linked CAPAs",
          capas.map((capa) => ({
            key: `gap:capa:${capa.id}`,
            entityType: "CAPA",
            entityId: capa.id,
            code: capa.code,
            title: capa.title,
            subtitle: `Priority: ${capa.priority}`,
            status: capa.status,
            badgeTone: toneForStatus(capa.status),
            relationship: "remediation CAPA",
            route: `/compliance/capa/${capa.id}`,
            defaultExpanded: true,
            children: (Array.isArray(capa.evidenceLinks)
              ? capa.evidenceLinks
              : []
            ).map((el) => ({
              key: `gap:capa:${capa.id}:ev:${el.evidence.id}`,
              entityType: "EVIDENCE",
              entityId: el.evidence.id,
              code: el.evidence.code,
              title: el.evidence.title,
              subtitle: null,
              status: el.evidence.lifecycleStatus,
              badgeTone: toneForStatus(el.evidence.lifecycleStatus),
              relationship:
                capa.closureEvidenceId === el.evidence.id
                  ? "accepted closure evidence"
                  : "CAPA evidence",
              route: `/evidence/${el.evidence.id}`,
              children: [],
            })),
          })),
          {
            defaultExpanded: true,
            emptyMessage: "No CAPAs linked to this gap.",
          },
        ),
      );
    }

    // Gap Evidence
    if (!can("evidence:read")) {
      rootChildren.push(
        restrictedGroup(
          "gap:evidence",
          "Closure & Supporting Evidence",
          "EVIDENCE",
          "evidence:read",
          redacted,
        ),
      );
    } else {
      const evLinks = await this.db.gapEvidenceLink.findMany({
        where: {
          tenantId,
          gapId: gap.id,
          isActive: true,
          evidence: { lifecycleStatus: { not: "ARCHIVED" } },
        },
        select: {
          evidence: {
            select: {
              id: true,
              code: true,
              title: true,
              lifecycleStatus: true,
            },
          },
        },
      });
      rootChildren.push(
        groupNode(
          "gap:evidence",
          "Closure & Supporting Evidence",
          evLinks.map((el) => ({
            key: `gap:ev:${el.evidence.id}`,
            entityType: "EVIDENCE",
            entityId: el.evidence.id,
            code: el.evidence.code,
            title: el.evidence.title,
            subtitle: null,
            status: el.evidence.lifecycleStatus,
            badgeTone: toneForStatus(el.evidence.lifecycleStatus),
            relationship:
              gap.closureEvidenceId === el.evidence.id
                ? "accepted closure evidence"
                : "supported by evidence",
            route: `/evidence/${el.evidence.id}`,
            children: [],
          })),
          {
            defaultExpanded: true,
            emptyMessage: "No evidence linked to this gap.",
          },
        ),
      );
    }

    // Stored Tasks & Import Provenance
    const extra: ConnectedRecordNode[] = [];
    if (can("registers:read")) {
      extra.push(...(await this.loadTasksFor(tenantId, "GAP", [gap.id])));
    }
    if (can("imports:read") && gap.importBatch) {
      extra.push({
        key: `gap:import:${gap.importBatch.id}`,
        entityType: "IMPORT_PROVENANCE",
        entityId: gap.importBatch.id,
        code: gap.sourceSheet ?? "IMPORT",
        title: `${gap.importBatch.originalFilename}${gap.sourceRow ? ` (row ${gap.sourceRow})` : ""}`,
        subtitle: `Imported ${formatDate(gap.importBatch.createdAt)}`,
        status: gap.importBatch.status,
        badgeTone: toneForStatus(gap.importBatch.status),
        relationship: "imported from batch",
        route: `/data/import-history/${gap.importBatch.id}`,
        children: [],
      });
    }
    if (extra.length > 0) {
      rootChildren.push(
        groupNode("gap:provenance", "Tasks & Provenance", extra, {
          defaultExpanded: false,
        }),
      );
    }

    const root: ConnectedRecordNode = {
      key: `root:GAP:${gap.id}`,
      entityType: "GAP",
      entityId: gap.id,
      code: gap.code,
      title: gap.title,
      subtitle: `Severity: ${gap.severity}`,
      status: gap.status,
      badgeTone: toneForStatus(gap.status),
      relationship: null,
      route: `/compliance/gaps/${gap.id}`,
      defaultExpanded: true,
      children: rootChildren,
    };

    return {
      root,
      availablePeriods: [],
      selectedPeriod: null,
      availableVersions: [],
      selectedVersionId: null,
      summary: finalizeConnectedTree(root, redacted),
      meta: { redactedBranches: redacted },
    };
  }

  private async capaTree(
    tenantId: string,
    can: (permission: string) => boolean,
    capaId: string,
  ): Promise<ConnectedRecordsResponse> {
    const capa = await this.db.capa.findFirst({
      where: { tenantId, id: capaId, deletedAt: null },
      select: {
        id: true,
        code: true,
        title: true,
        priority: true,
        status: true,
        closureEvidenceId: true,
        sourceSheet: true,
        sourceRow: true,
        framework: {
          select: {
            id: true,
            code: true,
            name: true,
            version: true,
            status: true,
          },
        },
        gap: {
          select: {
            id: true,
            code: true,
            title: true,
            severity: true,
            status: true,
            control: {
              select: {
                id: true,
                code: true,
                title: true,
                implementationStatus: true,
              },
            },
            checkpoint: {
              select: {
                id: true,
                code: true,
                title: true,
                lifecycleStatus: true,
              },
            },
          },
        },
        importBatch: {
          select: {
            id: true,
            originalFilename: true,
            status: true,
            createdAt: true,
          },
        },
      },
    });
    if (!capa) throw notFound("CAPA not found");

    const redacted: ConnectedRecordsRedactedBranch[] = [];
    const rootChildren: ConnectedRecordNode[] = [];

    if (capa.gap) {
      if (!can("gaps:read")) {
        rootChildren.push(
          restrictedGroup(
            "capa:gap",
            "Parent Gap",
            "GAP",
            "gaps:read",
            redacted,
          ),
        );
      } else {
        const gapChildren: ConnectedRecordNode[] = [];
        if (capa.gap.control && can("controls:read")) {
          gapChildren.push({
            key: `capa:gap:ctrl:${capa.gap.control.id}`,
            entityType: "CONTROL",
            entityId: capa.gap.control.id,
            code: capa.gap.control.code,
            title: capa.gap.control.title,
            subtitle: null,
            status: capa.gap.control.implementationStatus,
            badgeTone: toneForStatus(capa.gap.control.implementationStatus),
            relationship: "gap control",
            route: `/compliance/controls/${capa.gap.control.id}`,
            children: [],
          });
        }
        if (capa.gap.checkpoint && can("checkpoints:read")) {
          gapChildren.push({
            key: `capa:gap:chk:${capa.gap.checkpoint.id}`,
            entityType: "CHECKPOINT",
            entityId: capa.gap.checkpoint.id,
            code: capa.gap.checkpoint.code,
            title: capa.gap.checkpoint.title,
            subtitle: null,
            status: capa.gap.checkpoint.lifecycleStatus,
            badgeTone: toneForStatus(capa.gap.checkpoint.lifecycleStatus),
            relationship: "gap checkpoint",
            route: `/compliance/checkpoints/${capa.gap.checkpoint.id}`,
            children: [],
          });
        }
        rootChildren.push(
          groupNode("capa:gap", "Parent Gap", [
            {
              key: `capa:gap:${capa.gap.id}`,
              entityType: "GAP",
              entityId: capa.gap.id,
              code: capa.gap.code,
              title: capa.gap.title,
              subtitle: `Severity: ${capa.gap.severity}`,
              status: capa.gap.status,
              badgeTone: toneForStatus(capa.gap.status),
              relationship: "remediates gap",
              route: `/compliance/gaps/${capa.gap.id}`,
              defaultExpanded: true,
              children: gapChildren,
            },
          ]),
        );
      }
    }

    if (capa.framework) {
      if (!can("frameworks:read")) {
        rootChildren.push(
          restrictedGroup(
            "capa:fw",
            "Framework",
            "FRAMEWORK",
            "frameworks:read",
            redacted,
          ),
        );
      } else {
        rootChildren.push(
          groupNode("capa:fw", "Framework", [
            {
              key: `capa:fw:${capa.framework.id}`,
              entityType: "FRAMEWORK",
              entityId: capa.framework.id,
              code: capa.framework.code,
              title: `${capa.framework.name} (${capa.framework.version})`,
              subtitle: null,
              status: capa.framework.status,
              badgeTone: toneForStatus(capa.framework.status),
              relationship: "framework context",
              route: `/master/frameworks/${capa.framework.id}/rules`,
              children: [],
            },
          ]),
        );
      }
    }

    if (!can("evidence:read")) {
      rootChildren.push(
        restrictedGroup(
          "capa:evidence",
          "Closure & Supporting Evidence",
          "EVIDENCE",
          "evidence:read",
          redacted,
        ),
      );
    } else {
      const evLinks = await this.db.capaEvidenceLink.findMany({
        where: {
          tenantId,
          capaId: capa.id,
          isActive: true,
          evidence: { lifecycleStatus: { not: "ARCHIVED" } },
        },
        select: {
          evidence: {
            select: {
              id: true,
              code: true,
              title: true,
              lifecycleStatus: true,
            },
          },
        },
      });
      rootChildren.push(
        groupNode(
          "capa:evidence",
          "Closure & Supporting Evidence",
          evLinks.map((el) => ({
            key: `capa:ev:${el.evidence.id}`,
            entityType: "EVIDENCE",
            entityId: el.evidence.id,
            code: el.evidence.code,
            title: el.evidence.title,
            subtitle: null,
            status: el.evidence.lifecycleStatus,
            badgeTone: toneForStatus(el.evidence.lifecycleStatus),
            relationship:
              capa.closureEvidenceId === el.evidence.id
                ? "accepted closure evidence"
                : "supported by evidence",
            route: `/evidence/${el.evidence.id}`,
            children: [],
          })),
          {
            defaultExpanded: true,
            emptyMessage: "No evidence linked to this CAPA.",
          },
        ),
      );
    }

    const extra: ConnectedRecordNode[] = [];
    if (can("registers:read")) {
      extra.push(...(await this.loadTasksFor(tenantId, "CAPA", [capa.id])));
    }
    if (can("imports:read") && capa.importBatch) {
      extra.push({
        key: `capa:import:${capa.importBatch.id}`,
        entityType: "IMPORT_PROVENANCE",
        entityId: capa.importBatch.id,
        code: capa.sourceSheet ?? "IMPORT",
        title: `${capa.importBatch.originalFilename}${capa.sourceRow ? ` (row ${capa.sourceRow})` : ""}`,
        subtitle: `Imported ${formatDate(capa.importBatch.createdAt)}`,
        status: capa.importBatch.status,
        badgeTone: toneForStatus(capa.importBatch.status),
        relationship: "imported from batch",
        route: `/data/import-history/${capa.importBatch.id}`,
        children: [],
      });
    }
    if (extra.length > 0) {
      rootChildren.push(
        groupNode("capa:provenance", "Tasks & Provenance", extra, {
          defaultExpanded: false,
        }),
      );
    }

    const root: ConnectedRecordNode = {
      key: `root:CAPA:${capa.id}`,
      entityType: "CAPA",
      entityId: capa.id,
      code: capa.code,
      title: capa.title,
      subtitle: `Priority: ${capa.priority}`,
      status: capa.status,
      badgeTone: toneForStatus(capa.status),
      relationship: null,
      route: `/compliance/capa/${capa.id}`,
      defaultExpanded: true,
      children: rootChildren,
    };

    return {
      root,
      availablePeriods: [],
      selectedPeriod: null,
      availableVersions: [],
      selectedVersionId: null,
      summary: finalizeConnectedTree(root, redacted),
      meta: { redactedBranches: redacted },
    };
  }

  private async riskTree(
    tenantId: string,
    can: (permission: string) => boolean,
    riskId: string,
  ): Promise<ConnectedRecordsResponse> {
    const risk = await this.db.risk.findFirst({
      where: { tenantId, id: riskId, deletedAt: null },
      select: {
        id: true,
        code: true,
        title: true,
        status: true,
        kpiRiskClass: true,
        generalLevel: true,
        kpiActual: {
          select: {
            id: true,
            code: true,
            period: true,
            actualValue: true,
            targetValueSnapshot: true,
            ragStatus: true,
            configuration: {
              select: {
                id: true,
                definition: {
                  select: { id: true, code: true, name: true, unit: true },
                },
              },
            },
          },
        },
        reviews: {
          orderBy: { reviewedAt: "desc" },
          take: 10,
          select: {
            id: true,
            comments: true,
            likelihoodAtReview: true,
            impactAtReview: true,
            reviewedAt: true,
            reviewer: { select: { fullName: true } },
          },
        },
        treatments: {
          orderBy: { recordedAt: "desc" },
          take: 10,
          select: {
            id: true,
            strategy: true,
            status: true,
            plan: true,
            dueDate: true,
          },
        },
      },
    });
    if (!risk) throw notFound("Risk not found");

    const redacted: ConnectedRecordsRedactedBranch[] = [];
    const rootChildren: ConnectedRecordNode[] = [];

    if (risk.kpiActual) {
      if (!can("kpis:read")) {
        rootChildren.push(
          restrictedGroup(
            "risk:kpi",
            "Source KPI Actual",
            "KPI_ACTUAL",
            "kpis:read",
            redacted,
          ),
        );
      } else {
        const def = risk.kpiActual.configuration.definition;
        rootChildren.push(
          groupNode("risk:kpi", "Source KPI Actual", [
            {
              key: `risk:kpi:${risk.kpiActual.id}`,
              entityType: "KPI_ACTUAL",
              entityId: risk.kpiActual.id,
              code: def.code,
              title: `${def.name} (${risk.kpiActual.period})`,
              subtitle: `${risk.kpiActual.code} · Actual ${String(risk.kpiActual.actualValue)} vs Target ${String(risk.kpiActual.targetValueSnapshot)} ${def.unit}`,
              status: risk.kpiActual.ragStatus ?? "RECORDED",
              badgeTone: toneForStatus(risk.kpiActual.ragStatus),
              relationship: "raised from actual",
              route: kpiMappingRoute(def.id, risk.kpiActual.period),
              children: [],
            },
          ]),
        );
      }
    }

    rootChildren.push(
      groupNode(
        "risk:reviews",
        "Risk Reviews",
        risk.reviews.map((rev) => ({
          key: `risk:rev:${rev.id}`,
          entityType: "REVIEW",
          entityId: rev.id,
          code: null,
          title: `Reviewed by ${rev.reviewer?.fullName ?? "Reviewer"}`,
          subtitle: [
            rev.likelihoodAtReview != null && rev.impactAtReview != null
              ? `Score ${rev.likelihoodAtReview * rev.impactAtReview}`
              : null,
            formatDate(rev.reviewedAt),
            rev.comments,
          ]
            .filter(Boolean)
            .join(" · "),
          status: "REVIEWED",
          badgeTone: "blue" as const,
          relationship: "risk review",
          route: `/compliance/risks/${risk.id}`,
          children: [],
        })),
        {
          defaultExpanded: false,
          emptyMessage: "No risk reviews recorded yet.",
        },
      ),
    );

    rootChildren.push(
      groupNode(
        "risk:treatments",
        "Treatments",
        risk.treatments.map((tr) => ({
          key: `risk:tr:${tr.id}`,
          entityType: "TREATMENT",
          entityId: tr.id,
          code: tr.strategy,
          title: tr.plan,
          subtitle: tr.dueDate ? `Due ${formatDate(tr.dueDate)}` : null,
          status: tr.status,
          badgeTone: toneForStatus(tr.status),
          relationship: "risk treatment",
          route: `/compliance/risks/${risk.id}`,
          children: [],
        })),
        {
          defaultExpanded: true,
          emptyMessage: "No treatment plans recorded yet.",
        },
      ),
    );

    if (can("registers:read")) {
      const tasks = await this.loadTasksFor(tenantId, "RISK", [risk.id]);
      if (tasks.length > 0) {
        rootChildren.push(
          groupNode("risk:tasks", "Linked Tasks", tasks, {
            defaultExpanded: false,
          }),
        );
      }
    }

    const root: ConnectedRecordNode = {
      key: `root:RISK:${risk.id}`,
      entityType: "RISK",
      entityId: risk.id,
      code: risk.code,
      title: risk.title,
      subtitle: [
        risk.kpiRiskClass ? `KPI Risk: ${risk.kpiRiskClass}` : "Manual risk",
        risk.generalLevel ? `Enterprise: ${risk.generalLevel}` : null,
      ]
        .filter(Boolean)
        .join(" · "),
      status: risk.status,
      badgeTone: toneForStatus(risk.kpiRiskClass ?? risk.status),
      relationship: null,
      route: `/compliance/risks/${risk.id}`,
      defaultExpanded: true,
      children: rootChildren,
    };

    return {
      root,
      availablePeriods: [],
      selectedPeriod: null,
      availableVersions: [],
      selectedVersionId: null,
      summary: finalizeConnectedTree(root, redacted),
      meta: { redactedBranches: redacted },
    };
  }
}
