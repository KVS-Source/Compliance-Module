import type { Prisma, PrismaClient } from "@prisma/client";
import { parseFrameworkMapping } from "../kpis/framework-mapping.js";

/**
 * The audit calendar, read from the workbook's `12_Audit_Schedule`.
 *
 * Those rows are already imported into the `AUDIT_SCHEDULE` operational
 * register: a planned start and end, a status, and the framework audited. This
 * module adds no table and no importer. It reads that register and answers the
 * question a compliance dashboard exists to answer — which audits are late,
 * which are running, and which are coming.
 *
 * "Late" is derived from the dates, not from a status the workbook says. The
 * workbook's `Days to Audit` column is a spreadsheet formula frozen at export
 * time; an audit still marked `Planned` four months after its planned end is
 * overdue whatever that column claims, and the platform reports it as such.
 */

export const AUDIT_SCHEDULE_REGISTER_CODE = "AUDIT_SCHEDULE";

const DAY_MS = 86_400_000;

export type AuditState = "OVERDUE" | "IN_PROGRESS" | "UPCOMING" | "CLOSED";

export interface AuditScheduleItem {
  readonly id: string;
  readonly code: string;
  /** The audit's scope, as the register stores it as the record title. */
  readonly title: string;
  readonly auditType: string | null;
  /** The framework as the workbook wrote it, e.g. `ISO 27001:2022`. */
  readonly framework: string | null;
  /** The shared framework that text resolves to, or null if it is ambiguous. */
  readonly frameworkId: string | null;
  readonly leadAuditor: string | null;
  readonly plannedStart: string | null;
  readonly plannedEnd: string | null;
  readonly status: string;
  readonly state: AuditState;
  /**
   * Days overdue for an overdue audit, days until the planned start for an
   * upcoming one, and 0 otherwise.
   */
  readonly days: number;
}

/** Statuses after which an audit is no longer open. */
const TERMINAL_STATUSES = new Set(["closed", "cancelled", "canceled", "completed"]);

/** Midnight UTC of a date, as a number — the register stores calendar dates. */
const utcDay = (value: Date) =>
  Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate());

/**
 * Where an audit stands today.
 *
 * - A closed or cancelled audit is `CLOSED`.
 * - Otherwise, if its planned end (or, lacking one, its planned start) is
 *   before today it is `OVERDUE` — including an audit marked `In Progress`
 *   that has run past its end, since running late is still late.
 * - Otherwise an `In Progress` audit is `IN_PROGRESS`.
 * - Everything else open is `UPCOMING`.
 */
export const classifyAudit = (
  input: {
    status: string | null;
    plannedStart: Date | null;
    plannedEnd: Date | null;
  },
  now: Date,
): { state: AuditState; days: number } => {
  const today = utcDay(now);
  const status = (input.status ?? "").trim().toLowerCase();
  if (TERMINAL_STATUSES.has(status)) return { state: "CLOSED", days: 0 };

  const end = input.plannedEnd ?? input.plannedStart;
  if (end !== null && utcDay(end) < today) {
    return {
      state: "OVERDUE",
      days: Math.round((today - utcDay(end)) / DAY_MS),
    };
  }
  if (status === "in progress") return { state: "IN_PROGRESS", days: 0 };

  const start = input.plannedStart ?? input.plannedEnd;
  return {
    state: "UPCOMING",
    days:
      start === null ? 0 : Math.max(0, Math.round((utcDay(start) - today) / DAY_MS)),
  };
};

const STATE_RANK: Record<AuditState, number> = {
  OVERDUE: 0,
  IN_PROGRESS: 1,
  UPCOMING: 2,
  CLOSED: 3,
};

/**
 * The order an audit calendar reads in: the most overdue first, then audits
 * under way, then the soonest upcoming, then history newest first. The code is
 * the final tiebreak so the order is stable between requests.
 */
export const compareAudits = (a: AuditScheduleItem, b: AuditScheduleItem) => {
  if (a.state !== b.state) return STATE_RANK[a.state] - STATE_RANK[b.state];
  const byDate = (left: string | null, right: string | null, direction: 1 | -1) =>
    left === right ? 0 : left === null ? 1 : right === null ? -1 : direction * left.localeCompare(right);
  const ordered =
    a.state === "OVERDUE"
      ? byDate(a.plannedEnd ?? a.plannedStart, b.plannedEnd ?? b.plannedStart, 1)
      : a.state === "CLOSED"
        ? byDate(a.plannedEnd ?? a.plannedStart, b.plannedEnd ?? b.plannedStart, -1)
        : byDate(a.plannedStart ?? a.plannedEnd, b.plannedStart ?? b.plannedEnd, 1);
  return ordered !== 0 ? ordered : a.code.localeCompare(b.code);
};

export interface AuditScheduleCounts {
  readonly open: number;
  readonly overdue: number;
  readonly inProgress: number;
  readonly upcoming: number;
  readonly closed: number;
}

export const summariseAuditSchedule = (
  items: readonly AuditScheduleItem[],
): AuditScheduleCounts => {
  const count = (state: AuditState) =>
    items.filter((item) => item.state === state).length;
  const closed = count("CLOSED");
  return {
    open: items.length - closed,
    overdue: count("OVERDUE"),
    inProgress: count("IN_PROGRESS"),
    upcoming: count("UPCOMING"),
    closed,
  };
};

const dateOnly = (value: Date | null) =>
  value === null ? null : value.toISOString().slice(0, 10);

/** A string field of a register record's verbatim workbook payload. */
const payloadText = (payload: Prisma.JsonValue, key: string): string | null => {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }
  const value = (payload as Record<string, Prisma.JsonValue>)[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
};

/**
 * Every audit in this Company's `AUDIT_SCHEDULE` register, classified against
 * `now` and in calendar order.
 *
 * `configured` is false when the Company has no such register — a Company that
 * never imported the audit schedule — so a caller can say "no audit schedule"
 * rather than the misleading "no audits". The Company is always the token's;
 * nothing here accepts one from the request.
 */
export const loadAuditSchedule = async (
  db: PrismaClient,
  tenantId: string,
  now: Date,
): Promise<{ configured: boolean; items: AuditScheduleItem[] }> => {
  const type = await db.operationalRegisterType.findFirst({
    where: { tenantId, code: AUDIT_SCHEDULE_REGISTER_CODE, active: true },
    select: { id: true },
  });
  if (!type) return { configured: false, items: [] };

  const [records, frameworks] = await Promise.all([
    db.operationalRegisterRecord.findMany({
      where: { tenantId, registerTypeId: type.id, deletedAt: null },
      select: {
        id: true,
        businessRecordCode: true,
        title: true,
        status: true,
        recordDate: true,
        dueDate: true,
        payload: true,
      },
    }),
    db.framework.findMany({
      where: { status: "ACTIVE" },
      select: { id: true, code: true, version: true },
    }),
  ]);

  const items = records.map((record): AuditScheduleItem => {
    const framework = payloadText(record.payload, "Framework");
    const resolved = parseFrameworkMapping(framework, frameworks)[0];
    const { state, days } = classifyAudit(
      {
        status: record.status,
        plannedStart: record.recordDate,
        plannedEnd: record.dueDate,
      },
      now,
    );
    return {
      id: record.id,
      code: record.businessRecordCode,
      title: record.title,
      auditType: payloadText(record.payload, "Audit Type"),
      framework,
      frameworkId: resolved?.frameworkId ?? null,
      leadAuditor: payloadText(record.payload, "Lead Auditor"),
      plannedStart: dateOnly(record.recordDate),
      plannedEnd: dateOnly(record.dueDate),
      status: record.status ?? "Unknown",
      state,
      days,
    };
  });
  return { configured: true, items: items.sort(compareAudits) };
};
