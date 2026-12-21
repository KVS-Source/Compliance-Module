# Framework scope, KPI detail, audit calendar and drill-through

Verification date: 23 October 2026.

## Changes

### Framework activation (per Company)

- `frameworks` is a shared master with no tenant column, so a Company cannot
  switch a framework off by writing to it. The decision is recorded in the new
  tenant-owned `tenant_frameworks` table (migration
  `20260823120000_tenant_framework_adoption`): one row per Company × framework,
  protected by row-level security, a membership trigger on the deciding user and a
  check that keeps the activation and deactivation stamps consistent.
- **A missing row means active.** Reads resolve an absent row to active, so adding
  the table narrowed no existing Company. The migration also backfills an explicit
  active row per existing Company × active framework.
- `PUT /frameworks/:id/adoption` needs the new `frameworks:adopt` permission
  (Company Administrator and Compliance Manager profiles; deliberately absent from
  the read-only profile). It validates the body, takes the Company from the token
  and writes a `FRAMEWORK_ACTIVATED` / `FRAMEWORK_DEACTIVATED` audit event naming
  the previous state. `GET /frameworks` carries each framework's adoption state.
- A deactivated framework leaves that Company's dashboard framework compliance and
  its framework-compliance report. The framework itself, its rules and every other
  Company are untouched.
- Framework Master has an activation switch (a badge for users without the
  permission), a count of active frameworks and a Company-scope filter.

### Frameworks, rules and audits

- The Rules page now shows each rule's clause, theme, criticality and frequency
  (all present in the workbook and the database but previously hidden), this
  Company's Control coverage per rule (mapped and implemented Controls, shown only
  to callers who may read Controls) and filters. **It also fixes a defect:** the page
  read one page of 100 rules, so the 17 ISO 27001 rules beyond the first 100 were
  invisible. It now reads every page.
- A framework's page lists its audits and the dashboard has an audit schedule panel
  (overdue, in progress, upcoming), both read from the Company's `AUDIT_SCHEDULE`
  register. An audit is overdue when its planned end date has passed without
  closure; the workbook's "Days to Audit" column is a frozen formula and is not
  trusted. Overdue audits also appear in the action queue.
- Dashboard framework coverage and the framework-compliance report now count only
  **active** control-to-framework and policy-to-framework mappings. Removing a
  framework from a Control deactivates the mapping row rather than deleting it, and
  those retired rows were still being counted.

### KPIs

- The KPI Catalogue and KPI Master showed "—" in the Framework column for every
  KPI because the service hard-coded `framework: null`, although 91 of 100 KPI
  definitions carry the clause list declared in `14_KPI_Master`. It now shows that
  declaration as chips; each entry that names exactly one shared framework links to
  its rules. Entries that name no single framework (`All frameworks`, or a version
  the platform does not hold) stay plain text rather than being guessed.
- New KPI detail page (`/kpi/definitions/:definitionId`, `GET
  /kpis/catalogue/:definitionId`): definition, owner (with the workbook's
  suggested role labelled as a suggestion), Company configuration with an
  enable/disable switch, targets, actuals, declared framework mapping and linked
  risks. A KPI the Company has not configured still opens.
- KPI configurations can be enabled or disabled from the register in one click.
  Disabled configurations leave measured totals, as they always did.
- KPI rows now open the detail page from the Catalogue, KPI Master, Target Master,
  KPI Configuration, KPI Approval, KPI Analytics, KPI Mapping and target-versus-actual
  report. The Frequency Master links each frequency to the Catalogue filtered by it.

### Clickable everywhere

- Dashboard: each KPI card already linked; the risk heat-map cells, CAPA aging
  bars, framework bars, evidence legend and KPI trend columns now do too. Each opens
  the register filtered to exactly what was counted. The CAPA band windows are
  computed by the API from the same function that assigns bands, so the two cannot
  drift. Only populated cells and bands link.
- Reports: every record-based row links to its record (framework, evidence, risk,
  gap, CAPA, policy, KPI, operational register; the audit report links the record
  types that have a page). The record id is not a report column and never reaches a
  CSV or PDF export.
- Audit Trail: the record and detail drawer open the record behind an event. Links
  are hidden when the viewer lacks the destination's permission.
- Policy Register names each framework a policy maps to, linking to its rules.
- A sweep of about 40 register, master and report screens found every populated
  table row actionable. Before this change the KPI Catalogue, KPI Master, KPI
  Approval, KPI Analytics, Frequency Master and all report tables had no row action.

### Import fidelity

- The policy importer mapped a policy to only the first framework in its
  `Framework` cell (`DPDPA 2023; GDPR; HIPAA` became DPDPA). It now maps every
  declared framework, and `SOC 2` resolves to the combined `SOC 1 & SOC 2` master
  row.
- `npm run backfill:policy-frameworks` reports, and where the database allows
  repairs, the mappings an earlier import dropped. See
  [operations](../release/operations.md).

### Tooling

- `npm run test:integration -- <file>` runs only the named integration files, each
  on a fresh schema and seed; an unregistered name is an error.

## Decisions and boundaries

- **Route count 62 → 63.** The KPI detail page is a new protected LIVE child route.
  `scripts/check-live-routes.mjs` and the README were updated together. No deferred
  `IN_DEVELOPMENT` route was promoted: Notifications, Gap Review, CAPA Review,
  Tenant Settings, Integration Settings, KPI Dashboard and Upload Errors remain
  hidden status pages.
- **Approved policy versions cannot be amended.** Framework lineage is immutable
  once a version is submitted (`enforce_policy_framework_lineage`). In the GenBioCa
  workspace all 18 versions are approved, so six declared mappings across five
  policies (POL-003, 004, 010, 013, 014) cannot be added in place; the backfill
  reports them. They need a new version through the normal approval.
- `scopeStatus` and the "Not Applicable → DISABLED" rule from the workbook are still
  written to the **shared** framework row by the framework-master import, so one
  Company's import can change the shared master. This predates this change and is
  the documented approved-import design; Company-level scope now has its own table
  and should be preferred.
- KPI category/perspective remains empty: the schema has no such field and deriving
  it from the code prefix would be an unsupported claim.
- Policy owners and approvers in the workbook are opaque `U-###` references (the
  workbook's `04_Users_Roles` names are blank) and are not carried onto policies.
- Manual verification toggled a few frameworks and a KPI in the `GENBIOCA`
  workspace and restored each. The audit events remain because the audit trail is
  append-only.

## Verification

- `npm run lint`, `npm run typecheck` and `npm run build` exited 0. The existing
  frontend chunk-size advisory remains. `npm run guard` passed all four guards,
  reporting 63 protected LIVE patterns.
- `npm run test:unit --prefix backend`: 415 passed across 30 files.
- `npm run test:integration --prefix backend`: 460 passed across all 49 files, each
  prepared with a fresh migrated and seeded fixture on a disposable PostgreSQL 16
  container (Docker `postgres_test`, port 5433).
- `npm run verify:catalogue` against the development database: PASS (26
  migrations with matching checksums, 56 models, 33 enums).
- New tests were each checked against a deliberate regression and failed as they
  should: dropping the `frameworks:adopt` gate, ignoring deactivations in the
  dashboard, removing the tenant filter from the KPI detail and from the audit
  register lookup, counting retired mappings again, ignoring the CAPA `lifecycle`
  filter, and restoring the "first framework only" policy import.
- Checked by hand in the in-app browser against the GenBioCa workspace: the
  framework switch, the KPI switch, every dashboard drill-through, each report's
  row links, the audit trail, the KPI detail page, and the Rules page with all 117
  ISO 27001 rules. Fifteen changed pages produced no console errors, and none of
  the changed pages scrolls sideways at 375px.
- Not run: the Playwright suites (`npm run test:e2e`, `npm run test:e2e:real-stack`).
  Chromium is not installed and its download was declined. Existing specs that touch
  changed screens (`milestone1`, `dashboard-deadline`, `final-client-completion`,
  `report-filters`, `policy-register`) were read for conflicts and none was found,
  but that is a reading, not a run. No new browser specs were written because they
  could not be executed.
