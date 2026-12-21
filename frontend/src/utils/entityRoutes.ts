/**
 * Where a record lives in the application.
 *
 * Reports and the audit trail identify a record by type and id, never by
 * route. This is the one place that knows which of those types has a page, so a
 * row can become a link without each screen restating the route table.
 *
 * A type with no page of its own returns `null` and the caller renders plain
 * text. That is deliberate: a link to a register that cannot show the record is
 * a dead end, and "no page" is an honest answer.
 *
 * These are the active, API-backed routes declared in `app/router.tsx`. The
 * destination is still permission-gated by its own boundary; a viewer without
 * access to it sees the access-denied page, which is why callers that can check
 * should hide the link instead (see `entityRoutePermission`).
 */

const ROUTES: Record<string, (id: string) => string> = {
  CONTROL: (id) => `/compliance/controls/${id}`,
  CHECKPOINT: (id) => `/compliance/checkpoints/${id}`,
  POLICY: (id) => `/compliance/policies/${id}`,
  RISK: (id) => `/compliance/risks/${id}`,
  GAP: (id) => `/compliance/gaps/${id}`,
  CAPA: (id) => `/compliance/capa/${id}`,
  EVIDENCE: (id) => `/evidence/${id}`,
  FRAMEWORK: (id) => `/master/frameworks/${id}/rules`,
  KPI_DEFINITION: (id) => `/kpi/definitions/${id}`,
  // The configuration's targets page is its only dedicated screen.
  KPI_CONFIGURATION: (id) => `/kpi/configuration/${id}/targets`,
  IMPORT_BATCH: (id) => `/data/import-history/${id}`,
};

/** The permission a viewer needs to open the page `entityRoute` returns. */
const PERMISSIONS: Record<string, string> = {
  CONTROL: "controls:read",
  CHECKPOINT: "checkpoints:read",
  POLICY: "policies:read",
  RISK: "risk:read",
  GAP: "gaps:read",
  CAPA: "capa:read",
  EVIDENCE: "evidence:read",
  FRAMEWORK: "frameworks:read",
  KPI_DEFINITION: "kpis:read",
  KPI_CONFIGURATION: "kpis:read",
  IMPORT_BATCH: "imports:read",
};

const normalise = (entityType: string) =>
  entityType.trim().toUpperCase().replaceAll(" ", "_");

/** The page for a record, or `null` when the platform has none for that type. */
export const entityRoute = (
  entityType: string | null | undefined,
  entityId: string | null | undefined,
): string | null => {
  if (!entityType || !entityId) return null;
  const build = ROUTES[normalise(entityType)];
  return build ? build(encodeURIComponent(entityId)) : null;
};

/** The permission needed to open that page, or `null` for an unrouted type. */
export const entityRoutePermission = (
  entityType: string | null | undefined,
): string | null =>
  entityType ? (PERMISSIONS[normalise(entityType)] ?? null) : null;

/** Whether the viewer holds a permission; supplied by the caller's auth context. */
type CanOpen = (permission: string) => boolean;

/**
 * A record's page, withheld when the viewer lacks the permission that page
 * needs. Without a `can` check the route is returned unguarded.
 */
const guardedRoute = (
  entityType: string | null,
  entityId: string | null,
  can?: CanOpen,
): string | null => {
  const to = entityRoute(entityType, entityId);
  if (!to) return null;
  const permission = entityRoutePermission(entityType);
  return can && permission && !can(permission) ? null : to;
};

/**
 * The link for one row of a report, or `null` when the row has none.
 *
 * Report rows carry an `id` that is not a report column (it never reaches a CSV
 * or PDF), or — for the audit report — an entity type and id pair. The KPI
 * variance report has no per-record id: its row is a reporting period, so it
 * opens KPI Analytics narrowed to that period.
 *
 * Pass `can` to withhold a link the viewer's permissions would not let them
 * follow. A report's own permission does not imply the destination's: an audit
 * reader can see a CONTROL event without being able to open Controls.
 */
export const reportRowRoute = (
  reportKey: string,
  row: Record<string, unknown>,
  can?: CanOpen,
): string | null => {
  const text = (value: unknown) =>
    typeof value === "string" && value.length > 0 ? value : null;
  switch (reportKey) {
    case "kpi-variance": {
      const period = text(row.period);
      if (!period || can?.("kpis:read") === false) return null;
      return `/kpi/analytics?period=${encodeURIComponent(period)}`;
    }
    case "kpi-target-actual":
      return guardedRoute("KPI_DEFINITION", text(row.kpiDefinitionId), can);
    case "framework-compliance":
      return guardedRoute("FRAMEWORK", text(row.id), can);
    case "evidence-status":
      return guardedRoute("EVIDENCE", text(row.id), can);
    case "risks":
      return guardedRoute("RISK", text(row.id), can);
    case "gaps":
      return guardedRoute("GAP", text(row.id), can);
    case "capa-aging":
      return guardedRoute("CAPA", text(row.id), can);
    case "policy-review":
      return guardedRoute("POLICY", text(row.id), can);
    case "audit-activity":
      return guardedRoute(text(row.entityType), text(row.entityId), can);
    case "operational-registers": {
      // The row is a register type; its code is the register's route segment.
      const code = text(row.code);
      if (!code || can?.("registers:read") === false) return null;
      return `/compliance/operational-registers/${encodeURIComponent(code)}`;
    }
    default:
      return null;
  }
};

/**
 * Which column of a report carries the row's link. Most reports link their
 * first column (a code or a period); these do not read naturally that way.
 */
export const REPORT_LINK_COLUMN: Record<string, string> = {
  // The first column is an actual's code, which has no page of its own.
  "kpi-target-actual": "kpiCode",
  // The first column is a timestamp; the record type is what you open.
  "audit-activity": "entityType",
};

/**
 * The same guarded route for an audit event, for pages that show one event
 * rather than a report row.
 */
export const auditEventRoute = (
  entityType: string | null | undefined,
  entityId: string | null | undefined,
  can?: CanOpen,
): string | null => guardedRoute(entityType ?? null, entityId ?? null, can);
