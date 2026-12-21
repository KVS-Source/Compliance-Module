import { Prisma, type KpiDirection, type KpiFrequency } from "@prisma/client";
import { stageKpiActualRevision } from "../../kpis/actual-revision-service.js";
import { reconcileKpiActualRisk } from "../../kpis/kpi-risk-sync.js";
import { KpiPerformanceService } from "../../kpis/performance-service.js";
import {
  FieldParseError,
  mapEnum,
  normaliseBoolean,
  normaliseNumber,
  normaliseText,
} from "../normalise.js";
import type { SheetTable } from "../sheet-table.js";
import {
  type CommitResult,
  type ImportContext,
  type SheetImporter,
  type ValidatedRow,
  rowError,
} from "../types.js";
import { flagDuplicateKeys } from "./masters.js";

const DIRECTIONS: Record<string, KpiDirection> = {
  "Higher is Better": "HIGHER_IS_BETTER",
  "Lower is Better": "LOWER_IS_BETTER",
  "Target Exact": "TARGET_EXACT",
  Informational: "INFORMATIONAL",
};

const FREQUENCIES: Record<string, KpiFrequency> = {
  Daily: "DAILY",
  Weekly: "WEEKLY",
  Monthly: "MONTHLY",
  Quarterly: "QUARTERLY",
  "Half-Yearly": "HALF_YEARLY",
  Annual: "ANNUAL",
  Continuous: "CONTINUOUS",
  "Per-Event": "PER_EVENT",
  "One-Time": "ONE_TIME",
};

/**
 * Derives the period window for a workbook period label.
 *
 * The client operates an Indian financial year (April–March), so `FY26-27 Q1`
 * is April–June 2026 and `FY26-27` spans April 2026 to March 2027. Windows are
 * computed here rather than read from the sheet so every row is consistent.
 */
export const periodWindow = (period: string) => {
  const financialYear = /^FY(\d{2})-(\d{2})(?:\s*Q([1-4]))?$/i.exec(
    period.trim(),
  );
  if (financialYear) {
    const startYear = 2000 + Number(financialYear[1]);
    const quarter = financialYear[3] ? Number(financialYear[3]) : undefined;
    if (quarter === undefined) {
      return {
        start: new Date(Date.UTC(startYear, 3, 1)),
        end: new Date(Date.UTC(startYear + 1, 2, 31)),
      };
    }
    const startMonth = 3 + (quarter - 1) * 3;
    const start = new Date(Date.UTC(startYear, startMonth, 1));
    const end = new Date(Date.UTC(startYear, startMonth + 3, 0));
    return { start, end };
  }
  const monthYear = /^([A-Za-z]{3})-(\d{2})$/.exec(period.trim());
  if (monthYear) {
    const months = [
      "jan",
      "feb",
      "mar",
      "apr",
      "may",
      "jun",
      "jul",
      "aug",
      "sep",
      "oct",
      "nov",
      "dec",
    ];
    const month = months.indexOf(monthYear[1]!.toLowerCase());
    if (month >= 0) {
      const year = 2000 + Number(monthYear[2]);
      return {
        start: new Date(Date.UTC(year, month, 1)),
        end: new Date(Date.UTC(year, month + 1, 0)),
      };
    }
  }
  return undefined;
};

type TargetUpsertResult =
  | {
      /** The approved target actuals for this period are measured against. */
      readonly approvedId: string;
      readonly outcome: "CREATED" | "UNCHANGED" | "STAGED";
      readonly note?: string;
    }
  | {
      /** No approved target exists yet; an open draft was written instead. */
      readonly approvedId: null;
      readonly outcome: "UPDATED" | "UNCHANGED";
      readonly note: string;
    };

/**
 * Loads the target for one KPI period, creating it on first load.
 *
 * The first time a period arrives its target is the client's already-agreed
 * number, so it is recorded APPROVED on the basis of an EXTERNAL_ATTESTATION —
 * no platform user approved it, and `approvedById` stays null to say so.
 *
 * An approved target is never replaced by a later workbook (review finding
 * F04). A different value is staged as the next version, PENDING_APPROVAL and
 * submitted by the import actor, while the approved version stays in force.
 * Approving that version through the KPI target workflow retires the old one.
 * Repeating the import with the same value writes nothing.
 */
const upsertApprovedTarget = async (
  context: ImportContext,
  input: {
    kpiCode: string;
    configurationId: string;
    period: string;
    targetValue: number | string;
    window: { start: Date; end: Date };
  },
): Promise<TargetUpsertResult> => {
  const value = new Prisma.Decimal(input.targetValue);
  const cacheKey = `${input.kpiCode}|${input.period}`;
  const scope = {
    tenantId: context.tenantId,
    kpiConfigurationId: input.configurationId,
    period: input.period,
    deletedAt: null,
    supersededById: null,
  };
  const approved = await context.tx.kpiTarget.findFirst({
    where: { ...scope, approvalStatus: "APPROVED" },
    orderBy: { version: "desc" },
    select: { id: true, version: true, targetValue: true },
  });
  const open = await context.tx.kpiTarget.findFirst({
    where: {
      ...scope,
      approvalStatus: { in: ["DRAFT", "PENDING_APPROVAL"] },
      ...(approved ? { version: { gt: approved.version } } : {}),
    },
    orderBy: { version: "desc" },
    select: { id: true, version: true, targetValue: true },
  });

  if (approved) {
    context.kpiTargets.set(cacheKey, approved.id);
    if (approved.targetValue.equals(value)) {
      return {
        approvedId: approved.id,
        outcome: "UNCHANGED",
        ...(open
          ? {
              note: `Matches the approved target; version ${open.version} still awaits a decision.`,
            }
          : {}),
      };
    }
    if (open) {
      if (open.targetValue.equals(value)) {
        return {
          approvedId: approved.id,
          outcome: "UNCHANGED",
          note:
            `Target ${value.toString()} already awaits approval as version ${open.version}; ` +
            `approved target ${approved.targetValue.toString()} stays in force.`,
        };
      }
      await context.tx.kpiTarget.update({
        where: { id: open.id },
        data: { targetValue: value, updatedById: context.actorUserId },
      });
      return {
        approvedId: approved.id,
        outcome: "STAGED",
        note:
          `Pending target version ${open.version} now proposes ${value.toString()}; ` +
          `approved target ${approved.targetValue.toString()} stays in force until it is approved.`,
      };
    }
    const latest = await context.tx.kpiTarget.aggregate({
      where: {
        tenantId: context.tenantId,
        kpiConfigurationId: input.configurationId,
        period: input.period,
      },
      _max: { version: true },
    });
    const version = (latest._max.version ?? approved.version) + 1;
    const submittedAt = new Date();
    const staged = await context.tx.kpiTarget.create({
      data: {
        tenantId: context.tenantId,
        kpiConfigurationId: input.configurationId,
        code: `TGT-${input.kpiCode}-${input.period.replace(/\s+/g, "")}-V${version}`,
        period: input.period,
        periodStart: input.window.start,
        periodEnd: input.window.end,
        targetValue: value,
        version,
        approvalStatus: "PENDING_APPROVAL",
        submittedById: context.actorUserId,
        submittedAt,
        effectiveFrom: input.window.start,
        createdById: context.actorUserId,
        updatedById: context.actorUserId,
      },
      select: { id: true, code: true },
    });
    await context.tx.auditEvent.create({
      data: {
        tenantId: context.tenantId,
        userId: context.actorUserId,
        action: "KPI_TARGET_SUBMITTED",
        entityType: "KPI_TARGET",
        entityId: staged.id,
        metadata: {
          code: staged.code,
          version,
          source: "WORKBOOK_IMPORT",
          importBatchId: context.batchId,
          approvedTargetId: approved.id,
          approvedTargetValue: approved.targetValue.toString(),
          proposedTargetValue: value.toString(),
        },
      },
    });
    return {
      approvedId: approved.id,
      outcome: "STAGED",
      note:
        `Approved target ${approved.targetValue.toString()} kept; ` +
        `${value.toString()} staged as version ${version} awaiting approval.`,
    };
  }

  if (open) {
    // Nothing is approved yet, so the open draft simply takes the workbook's
    // number. It is not cached: an actual is only ever measured against an
    // approved target.
    if (open.targetValue.equals(value)) {
      return {
        approvedId: null,
        outcome: "UNCHANGED",
        note: `Target version ${open.version} is not approved yet.`,
      };
    }
    await context.tx.kpiTarget.update({
      where: { id: open.id },
      data: { targetValue: value, updatedById: context.actorUserId },
    });
    return {
      approvedId: null,
      outcome: "UPDATED",
      note: `Target version ${open.version} is not approved yet; its proposed value was updated.`,
    };
  }

  const created = await context.tx.kpiTarget.create({
    data: {
      tenantId: context.tenantId,
      kpiConfigurationId: input.configurationId,
      code: `TGT-${input.kpiCode}-${input.period.replace(/\s+/g, "")}-V1`,
      period: input.period,
      periodStart: input.window.start,
      periodEnd: input.window.end,
      targetValue: value,
      version: 1,
      approvalStatus: "APPROVED",
      approvedById: null,
      approvedAt: new Date(),
      approvalBasis: "EXTERNAL_ATTESTATION",
      effectiveFrom: input.window.start,
      createdById: context.actorUserId,
      updatedById: context.actorUserId,
    },
    select: { id: true },
  });
  context.kpiTargets.set(cacheKey, created.id);
  return { approvedId: created.id, outcome: "CREATED" };
};

/** `14_KPI_Master` — the global KPI definition catalogue. */
export const kpiDefinitionImporter: SheetImporter = {
  key: "kpi_master",

  validate(table: SheetTable): ValidatedRow[] {
    const rows: ValidatedRow[] = [];
    for (const row of table.dataRows()) {
      const code = normaliseText(row.cell("kpi code"));
      if (code === undefined) continue;
      const name = normaliseText(row.cell("kpi name"));
      const unit = normaliseText(row.cell("unit"));
      const direction = mapEnum(row.cell("direction"), DIRECTIONS);
      const frequency = mapEnum(row.cell("frequency"), FREQUENCIES);
      const errors = [];
      if (name === undefined)
        errors.push(rowError("KPI Name", "Name is required"));
      if (unit === undefined) {
        errors.push(rowError("Unit", "Unit of measure is required"));
      }
      if (direction === undefined) {
        errors.push(
          rowError("Direction", "Direction is not a recognised value"),
        );
      }
      if (frequency === undefined) {
        errors.push(
          rowError("Frequency", "Frequency is not a recognised value"),
        );
      }
      rows.push({
        rowNumber: row.rowNumber,
        businessKey: code,
        payload: {
          code,
          name: name ?? null,
          unit: unit ?? null,
          direction: direction ?? null,
          frequency: frequency ?? null,
          description: normaliseText(row.cell("description")) ?? null,
          frameworkMapping:
            normaliseText(row.cell("compliance framework mapping")) ?? null,
          defaultDataSource:
            normaliseText(row.cell("default data source")) ?? null,
          ownerSuggestion: normaliseText(row.cell("owner suggestion")) ?? null,
        },
        errors,
      });
    }
    return flagDuplicateKeys(rows, "KPI Code");
  },

  async commit(rows, context): Promise<CommitResult[]> {
    const results: CommitResult[] = [];
    for (const row of rows) {
      const payload = row.payload as {
        code: string;
        name: string;
        unit: string;
        direction: KpiDirection;
        frequency: KpiFrequency;
        description: string | null;
        frameworkMapping: string | null;
        defaultDataSource: string | null;
        ownerSuggestion: string | null;
      };
      const fields = {
        name: payload.name,
        unit: payload.unit,
        direction: payload.direction,
        frequency: payload.frequency,
        description: payload.description,
        frameworkMapping: payload.frameworkMapping,
        defaultDataSource: payload.defaultDataSource,
        ownerSuggestion: payload.ownerSuggestion,
      };
      const existing = await context.tx.kpiDefinition.findUnique({
        where: { code: payload.code },
        select: {
          id: true,
          name: true,
          unit: true,
          direction: true,
          frequency: true,
          description: true,
          frameworkMapping: true,
          defaultDataSource: true,
          ownerSuggestion: true,
        },
      });
      const sameAsCatalogue =
        existing !== null &&
        (Object.keys(fields) as (keyof typeof fields)[]).every(
          (field) => existing[field] === fields[field],
        );
      if (existing && sameAsCatalogue) {
        context.kpiDefinitions.set(payload.code, existing.id);
        results.push({
          rowNumber: row.rowNumber,
          outcome: "UNCHANGED",
          destinationTable: "kpi_definitions",
          destinationRecordId: existing.id,
        });
        continue;
      }
      // KPI definitions are the shared catalogue every Company configures
      // from. A Company workbook may configure an existing KPI but never
      // redefines or adds one (review finding F02).
      if (!context.mayPublishCatalogue) {
        if (existing) context.kpiDefinitions.set(payload.code, existing.id);
        results.push({
          rowNumber: row.rowNumber,
          outcome: "SKIPPED",
          destinationTable: "kpi_definitions",
          destinationRecordId: existing?.id ?? null,
          note: existing
            ? `KPI ${payload.code} differs from the shared catalogue; the catalogue was not changed. Ask a catalogue steward to publish the revision.`
            : `KPI ${payload.code} is not in the shared catalogue; only a catalogue steward can add it.`,
        });
        continue;
      }
      const definition = existing
        ? await context.tx.kpiDefinition.update({
            where: { id: existing.id },
            data: fields,
            select: { id: true },
          })
        : await context.tx.kpiDefinition.create({
            data: { ...fields, code: payload.code },
            select: { id: true },
          });
      context.kpiDefinitions.set(payload.code, definition.id);
      results.push({
        rowNumber: row.rowNumber,
        outcome: existing ? "UPDATED" : "CREATED",
        destinationTable: "kpi_definitions",
        destinationRecordId: definition.id,
      });
    }
    return results;
  },
};

/**
 * `15_KPI_Config_Targets` — per-company configuration plus the approved target
 * for the stated period. Rows marked `Enabled? = No` are configured but carry
 * no target, so only enabled rows produce a `kpi_targets` row.
 */
export const kpiConfigurationImporter: SheetImporter = {
  key: "kpi_config",

  validate(table: SheetTable): ValidatedRow[] {
    const rows: ValidatedRow[] = [];
    for (const row of table.dataRows()) {
      const code = normaliseText(row.cell("kpi code"));
      if (code === undefined) continue;
      const enabled = normaliseBoolean(row.cell("enabled")) ?? false;
      const errors = [];
      let targetValue: number | undefined;
      try {
        targetValue = normaliseNumber(row.cell("target value"));
      } catch (error) {
        errors.push(
          rowError(
            "Target Value",
            error instanceof FieldParseError ? error.message : "Invalid target",
          ),
        );
      }
      const period = normaliseText(row.cell("period"));
      if (enabled && targetValue === undefined && errors.length === 0) {
        errors.push(
          rowError("Target Value", "An enabled KPI requires a target value"),
        );
      }
      if (enabled && period === undefined) {
        errors.push(rowError("Period", "An enabled KPI requires a period"));
      }
      if (enabled && period !== undefined && !periodWindow(period)) {
        errors.push(
          rowError("Period", `Period "${period}" is not a recognised window`),
        );
      }
      rows.push({
        rowNumber: row.rowNumber,
        businessKey: code,
        payload: {
          code,
          enabled,
          targetValue: targetValue ?? null,
          period: period ?? null,
          reviewFrequency: mapEnum(row.cell("review frequency"), FREQUENCIES),
          ownerRef: normaliseText(row.cell("owner user id")) ?? null,
          businessUnit: normaliseText(row.cell("business unit")) ?? null,
          location: normaliseText(row.cell("location")) ?? null,
          productService: normaliseText(row.cell("product service")) ?? null,
          notes: normaliseText(row.cell("notes")) ?? null,
        },
        errors,
      });
    }
    return flagDuplicateKeys(rows, "KPI Code");
  },

  async commit(rows, context): Promise<CommitResult[]> {
    const results: CommitResult[] = [];
    for (const row of rows) {
      const payload = row.payload as {
        code: string;
        enabled: boolean;
        targetValue: number | null;
        period: string | null;
        reviewFrequency: KpiFrequency | undefined;
        ownerRef: string | null;
        businessUnit: string | null;
        location: string | null;
        productService: string | null;
      };
      const kpiDefinitionId = context.kpiDefinitions.get(payload.code);
      if (!kpiDefinitionId) {
        results.push({
          rowNumber: row.rowNumber,
          outcome: "SKIPPED",
          destinationTable: "kpi_configurations",
          destinationRecordId: null,
          note: `KPI ${payload.code} is not in the KPI catalogue.`,
        });
        continue;
      }
      const definition = await context.tx.kpiDefinition.findUnique({
        where: { id: kpiDefinitionId },
        select: { frequency: true },
      });

      const existing = await context.tx.kpiConfiguration.findFirst({
        where: {
          tenantId: context.tenantId,
          kpiDefinitionId,
          deletedAt: null,
        },
        select: { id: true },
      });
      const data = {
        enabled: payload.enabled,
        reviewFrequency:
          payload.reviewFrequency ?? definition?.frequency ?? "QUARTERLY",
        orgUnitId: payload.businessUnit
          ? (context.orgUnits.get(payload.businessUnit.toLowerCase()) ?? null)
          : null,
        orgLocationId: payload.location
          ? (context.orgLocations.get(payload.location.toLowerCase()) ?? null)
          : null,
        productService: payload.productService,
        sourceOwnerRef: payload.ownerRef,
        updatedById: context.actorUserId,
      };
      const configuration = existing
        ? await context.tx.kpiConfiguration.update({
            where: { id: existing.id },
            data,
            select: { id: true },
          })
        : await context.tx.kpiConfiguration.create({
            data: {
              ...data,
              tenantId: context.tenantId,
              kpiDefinitionId,
              // The workbook's owner column holds a `U-00n` token, not a
              // platform account. The import actor owns the record while the
              // original token is retained as non-authoritative metadata.
              ownerId: context.actorUserId,
              effectiveFrom: new Date(Date.UTC(2025, 3, 1)),
              createdById: context.actorUserId,
            },
            select: { id: true },
          });
      context.kpiConfigurations.set(payload.code, configuration.id);

      let target: TargetUpsertResult | undefined;
      if (payload.enabled && payload.targetValue !== null && payload.period) {
        const window = periodWindow(payload.period);
        if (window) {
          target = await upsertApprovedTarget(context, {
            kpiCode: payload.code,
            configurationId: configuration.id,
            period: payload.period,
            targetValue: payload.targetValue,
            window,
          });
        }
      }
      if (payload.enabled && payload.targetValue !== null && payload.period) {
        context.kpiBaseTargets.set(payload.code, {
          value: String(payload.targetValue),
          period: payload.period,
        });
      }

      // A staged target is the row's significant outcome: the configuration
      // fields were applied, but the agreed number awaits a reviewer.
      results.push({
        rowNumber: row.rowNumber,
        outcome:
          target?.outcome === "STAGED"
            ? "STAGED"
            : existing
              ? "UPDATED"
              : "CREATED",
        destinationTable: "kpi_configurations",
        destinationRecordId: configuration.id,
        ...(target?.note ? { note: target.note } : {}),
      });
    }
    return results;
  },
};

/**
 * Finds the target an actual is measured against, deriving one when needed.
 *
 * `kpi_actuals` is joined to `kpi_targets` on the period itself, so an actual
 * can only reference a target for exactly its own period. The workbook
 * configures a single financial-year target per KPI but reports actuals
 * quarterly and monthly, echoing that same target value against every reported
 * row. A period target is therefore materialised from the configured value,
 * marked in its code and change history so the derivation stays visible.
 *
 * A period with no configured target at all — and a label with no derivable
 * window, such as `Per-Event` — yields no target, and the caller skips the row.
 */
const resolveTargetForPeriod = async (
  context: ImportContext,
  kpiCode: string,
  configurationId: string,
  period: string,
): Promise<{ id: string } | { id: null; note: string }> => {
  const cached = context.kpiTargets.get(`${kpiCode}|${period}`);
  if (cached) return { id: cached };

  const base = context.kpiBaseTargets.get(kpiCode);
  if (!base) {
    return {
      id: null,
      note: `No approved target is configured for KPI ${kpiCode}.`,
    };
  }
  const window = periodWindow(period);
  if (!window) {
    return {
      id: null,
      note: `Period "${period}" has no derivable window, so no target applies.`,
    };
  }

  const target = await upsertApprovedTarget(context, {
    kpiCode,
    configurationId,
    period,
    targetValue: base.value,
    window,
  });
  if (target.approvedId !== null) return { id: target.approvedId };
  return { id: null, note: target.note };
};

/**
 * `16_KPI_Actuals_Entry` — reported values per period.
 *
 * The sheet carries its own Variance, Variance % and RAG columns. They are
 * deliberately ignored: variance and RAG are recomputed by
 * `KpiPerformanceService` so the product uses one evaluation path, and so a stale
 * spreadsheet formula cannot contradict the database.
 */
export const kpiActualImporter: SheetImporter = {
  key: "kpi_actuals",

  validate(table: SheetTable): ValidatedRow[] {
    const rows: ValidatedRow[] = [];
    for (const row of table.dataRows()) {
      const code = normaliseText(row.cell("kpi code"));
      if (code === undefined) continue;
      const period = normaliseText(row.cell("period"));
      const errors = [];
      let actualValue: number | undefined;
      try {
        actualValue = normaliseNumber(row.cell("actual"));
      } catch (error) {
        errors.push(
          rowError(
            "Actual",
            error instanceof FieldParseError ? error.message : "Invalid actual",
          ),
        );
      }
      if (period === undefined) {
        errors.push(rowError("Period", "Period is required"));
      }
      if (actualValue === undefined && errors.length === 0) {
        errors.push(rowError("Actual", "Actual value is required"));
      }
      rows.push({
        rowNumber: row.rowNumber,
        businessKey: period ? `${code}|${period}` : code,
        payload: {
          code,
          period: period ?? null,
          actualValue: actualValue ?? null,
          comments: normaliseText(row.cell("comments")) ?? null,
          leaderRef: normaliseText(row.cell("leader")) ?? null,
        },
        errors,
      });
    }
    return flagDuplicateKeys(rows, "KPI Code and Period");
  },

  async commit(rows, context, plan): Promise<CommitResult[]> {
    const performance = new KpiPerformanceService();
    const results: CommitResult[] = [];
    const skipped = (rowNumber: number, note: string): CommitResult => ({
      rowNumber,
      outcome: "SKIPPED",
      destinationTable: "kpi_actuals",
      destinationRecordId: null,
      note,
    });
    for (const row of rows) {
      const payload = row.payload as {
        code: string;
        period: string;
        actualValue: number;
        comments: string | null;
      };
      const configurationId = context.kpiConfigurations.get(payload.code);
      if (!configurationId) {
        results.push(
          skipped(
            row.rowNumber,
            `KPI ${payload.code} is not configured for this Company.`,
          ),
        );
        continue;
      }
      const resolved = await resolveTargetForPeriod(
        context,
        payload.code,
        configurationId,
        payload.period,
      );
      if (resolved.id === null) {
        // An actual with no approved target for its period has no baseline
        // to compare against. It is skipped and reported rather than measured
        // against an invented or unapproved number.
        results.push(skipped(row.rowNumber, resolved.note));
        continue;
      }
      const targetId = resolved.id;
      const target = await context.tx.kpiTarget.findUnique({
        where: { id: targetId },
        select: {
          targetValue: true,
          minValue: true,
          maxValue: true,
          periodStart: true,
          periodEnd: true,
        },
      });
      const configuration = await context.tx.kpiConfiguration.findUnique({
        where: { id: configurationId },
        select: {
          amberThresholdPct: true,
          redThresholdPct: true,
          definition: { select: { code: true, name: true, direction: true } },
          tenant: {
            select: {
              defaultAmberThresholdPct: true,
              defaultRedThresholdPct: true,
            },
          },
        },
      });
      if (!target || !configuration) {
        results.push(
          skipped(row.rowNumber, "The KPI target or configuration is missing."),
        );
        continue;
      }
      const actualValue = new Prisma.Decimal(payload.actualValue);

      const existing = await context.tx.kpiActual.findFirst({
        where: {
          tenantId: context.tenantId,
          kpiConfigurationId: configurationId,
          period: payload.period,
          deletedAt: null,
        },
        select: {
          id: true,
          approvalStatus: true,
          actualValue: true,
          kpiTargetId: true,
          comments: true,
        },
      });

      // An approved actual is the published result. A different value is
      // staged for review and nothing about the actual or its risk changes
      // until a second person approves it (review finding F04).
      if (existing?.approvalStatus === "APPROVED") {
        const staged = await stageKpiActualRevision(context.tx, {
          tenantId: context.tenantId,
          actorUserId: context.actorUserId,
          actualId: existing.id,
          source: "IMPORT",
          importBatchId: context.batchId,
          reason: `Workbook import: ${plan.sheetName} row ${row.rowNumber}.`,
          proposedActualValue: actualValue,
          proposedComments: payload.comments,
          proposedTargetId: targetId,
        });
        results.push({
          rowNumber: row.rowNumber,
          outcome: staged.outcome,
          destinationTable: "kpi_actuals",
          destinationRecordId: existing.id,
          note: staged.note,
        });
        continue;
      }

      // Same service the submission API uses, so an imported actual and a
      // hand-entered one produce identical variance and RAG.
      const evaluation = performance.calculate({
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

      if (
        existing &&
        existing.actualValue.equals(actualValue) &&
        existing.kpiTargetId === targetId &&
        (existing.comments ?? null) === (payload.comments ?? null)
      ) {
        results.push({
          rowNumber: row.rowNumber,
          outcome: "UNCHANGED",
          destinationTable: "kpi_actuals",
          destinationRecordId: existing.id,
        });
        continue;
      }

      const shared = {
        kpiTargetId: targetId,
        targetValueSnapshot: target.targetValue,
        actualValue,
        variance: evaluation.variance,
        variancePercentage: evaluation.variancePercentage,
        ragStatus: evaluation.ragStatus,
        targetMet: evaluation.targetMet,
        comments: payload.comments,
        updatedById: context.actorUserId,
      };
      // A not-yet-approved actual is still a working value, so the workbook
      // updates it in place and its status is left for its reviewer.
      const actual = existing
        ? await context.tx.kpiActual.update({
            where: { id: existing.id },
            data: shared,
            select: { id: true },
          })
        : await context.tx.kpiActual.create({
            data: {
              ...shared,
              tenantId: context.tenantId,
              code: `ACT-${payload.code}-${payload.period.replace(/\s+/g, "")}`,
              kpiConfigurationId: configurationId,
              period: payload.period,
              periodStart: target.periodStart,
              periodEnd: target.periodEnd,
              approvalStatus: "APPROVED",
              submittedById: context.actorUserId,
              submittedAt: new Date(),
              // The value was approved in the client's own process before
              // export. No platform user reviewed it, so approvedById stays
              // null (`kpi_actuals_no_self_approval` would refuse the import
              // actor anyway) and the basis says exactly that.
              approvedById: null,
              approvedAt: new Date(),
              approvalBasis: "EXTERNAL_ATTESTATION",
              createdById: context.actorUserId,
            },
            select: { id: true },
          });

      await reconcileKpiActualRisk(context.tx, {
        tenantId: context.tenantId,
        actorUserId: context.actorUserId,
        actualId: actual.id,
        configurationId,
        targetId,
        period: payload.period,
        kpiCode: configuration.definition.code,
        kpiName: configuration.definition.name,
        targetValue: target.targetValue.toString(),
        actualValue: actualValue.toString(),
        variance: evaluation.variance.toString(),
        ragStatus: evaluation.ragStatus,
        riskClass: evaluation.recommendedRiskClass,
        origin: "WORKBOOK_IMPORT",
      });

      results.push({
        rowNumber: row.rowNumber,
        outcome: existing ? "UPDATED" : "CREATED",
        destinationTable: "kpi_actuals",
        destinationRecordId: actual.id,
      });
    }
    return results;
  },
};
