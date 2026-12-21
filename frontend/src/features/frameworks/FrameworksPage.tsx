import { Database } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { ErrorState, LoadingState } from "../../components/feedback/AsyncState";
import { Badge } from "../../components/feedback/Badge";
import { PageHeader } from "../../components/feedback/PageHeader";
import { SearchToolbar } from "../../components/forms/SearchToolbar";
import { ToggleSwitch } from "../../components/forms/ToggleSwitch";
import { DataTable, type Column } from "../../components/tables/DataTable";
import { ConnectedRecordsTree } from "../../components/traceability/ConnectedRecordsTree";
import { useAuth } from "../../context/AuthContext";
import { useTenant } from "../../context/TenantContext";
import { useToast } from "../../context/ToastContext";
import { useApiResource } from "../../hooks/useApiResource";
import { frameworkApi } from "../../services/frameworkApi";
import type {
  AuditSchedule,
  Framework,
  FrameworkRule,
} from "../../types/api";
import {
  auditRecordRoute,
  auditStateLabel,
  auditStateTone,
  auditTimingText,
} from "./auditSchedule";

/** Scope filter values. Kept separate from the shared-master status filter. */
const SCOPE_FILTERS = [
  "All Company scopes",
  "Active in this Company",
  "Not in this Company's scope",
] as const;

export function FrameworksPage({
  mode = "frameworks",
}: {
  mode?: "frameworks" | "rules";
}) {
  const { user, hasPermission } = useAuth();
  const { contextVersion } = useTenant();
  const { showToast } = useToast();
  const navigate = useNavigate();
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("All Statuses");
  const [scope, setScope] = useState<string>(SCOPE_FILTERS[0]);
  const companyKey = `${user?.activeCompany.id ?? ""}:${contextVersion}`;
  const resource = useApiResource(frameworkApi.list, [companyKey]);
  // Adoption state the user has changed in this session, applied over the
  // fetched rows so the switch reflects the saved value without refetching the
  // whole register on every toggle. The overrides belong to the Company they
  // were saved in: they are stored with that Company's key and ignored (and
  // cleared) as soon as the context changes, so a decision made in Company A
  // is never painted over Company B's server state (F01).
  const [overrides, setOverrides] = useState<{
    companyKey: string;
    values: Record<string, boolean>;
  }>({ companyKey, values: {} });
  const [saving, setSaving] = useState<Record<string, boolean>>({});
  const [failure, setFailure] = useState<string | null>(null);
  const mayAdopt = hasPermission("frameworks:adopt");
  const currentCompanyKey = useRef(companyKey);
  useEffect(() => {
    currentCompanyKey.current = companyKey;
    setOverrides({ companyKey, values: {} });
    setSaving({});
    setFailure(null);
  }, [companyKey]);

  const isActiveFor = useCallback(
    (entry: Framework) => {
      const own =
        overrides.companyKey === companyKey ? overrides.values[entry.id] : undefined;
      return own ?? entry.adoption?.isActive ?? true;
    },
    [overrides, companyKey],
  );

  const toggleAdoption = useCallback(
    async (entry: Framework, next: boolean) => {
      const requestedFor = currentCompanyKey.current;
      setSaving((current) => ({ ...current, [entry.id]: true }));
      setFailure(null);
      try {
        const result = await frameworkApi.setAdoption(entry.id, next);
        // A reply that lands after the user switched Company describes the
        // previous Company; drop it rather than show it against this one.
        if (currentCompanyKey.current !== requestedFor) return;
        setOverrides((current) => ({
          companyKey: requestedFor,
          values: {
            ...(current.companyKey === requestedFor ? current.values : {}),
            [entry.id]: result.adoption.isActive,
          },
        }));
      } catch (error) {
        if (currentCompanyKey.current !== requestedFor) return;
        const message =
          error instanceof Error
            ? error.message
            : `${entry.code} could not be updated.`;
        setFailure(message);
        showToast("error", "Framework scope could not be updated", message);
      } finally {
        if (currentCompanyKey.current === requestedFor) {
          setSaving((current) => {
            const remaining = { ...current };
            delete remaining[entry.id];
            return remaining;
          });
        }
      }
    },
    [showToast],
  );

  const rows = useMemo(
    () =>
      (resource.data ?? []).filter((entry) => {
        const text =
          `${entry.code} ${entry.name} ${entry.version} ${entry.description ?? ""}`.toLowerCase();
        const active = isActiveFor(entry);
        return (
          (!search || text.includes(search.toLowerCase())) &&
          (status === "All Statuses" || entry.status === status) &&
          (scope === SCOPE_FILTERS[0] ||
            (scope === SCOPE_FILTERS[1] && active) ||
            (scope === SCOPE_FILTERS[2] && !active))
        );
      }),
    [resource.data, search, status, scope, isActiveFor],
  );

  const activeCount = (resource.data ?? []).filter(isActiveFor).length;
  const selectingRules = mode === "rules";

  const columns: Column<Framework>[] = [
    {
      key: "code",
      label: "Framework Code",
      render: (row) => <span className="mono link-text">{row.code}</span>,
    },
    {
      key: "name",
      label: "Framework Name",
      render: (row) => (
        <div className="cell-title">
          <strong>{row.name}</strong>
          <small>{row.description ?? "Shared compliance framework"}</small>
        </div>
      ),
    },
    { key: "version", label: "Version", render: (row) => row.version },
    {
      key: "scope",
      label: "Scope",
      render: () => <Badge tone="purple">Shared master</Badge>,
    },
    { key: "status", label: "Status", render: (row) => <Badge>{row.status}</Badge> },
    {
      key: "adoption",
      label: "Active in this Company",
      render: (row) => {
        const active = isActiveFor(row);
        // Without the adoption permission the switch would be a control the
        // user cannot operate, so the state is shown as a badge instead.
        if (!mayAdopt) {
          return (
            <Badge tone={active ? "green" : "grey"}>
              {active ? "Active" : "Not in scope"}
            </Badge>
          );
        }
        return (
          <ToggleSwitch
            checked={active}
            busy={Boolean(saving[row.id])}
            onChange={(next) => void toggleAdoption(row, next)}
            label={`${active ? "Deactivate" : "Activate"} ${row.code} ${row.version} for ${user?.activeCompany.name ?? "this Company"}`}
            onLabel="Active"
            offLabel="Not in scope"
          />
        );
      },
    },
  ];

  return (
    <div className="page">
      <PageHeader
        title={selectingRules ? "Framework Rules" : "Framework Master"}
        section="Frameworks & Rules"
        description={
          selectingRules
            ? "Framework requirements and rule details."
            : "Shared compliance frameworks and versions."
        }
        connected
      />
      <SearchToolbar
        value={search}
        onChange={setSearch}
        placeholder="Search frameworks or versions…"
        status={status}
        onStatusChange={setStatus}
      />
      {!selectingRules ? (
        <section className="card framework-scope-bar">
          <div>
            <strong>
              {activeCount} of {(resource.data ?? []).length} frameworks active
            </strong>
            <p>
              {mayAdopt
                ? "Switching a framework off removes it from this Company's dashboard and framework-compliance report. The shared framework and its rules are kept, and every other Company is unaffected."
                : "Framework scope is set by a Company Administrator or Compliance Manager."}
            </p>
          </div>
          <label className="field">
            <span>Company scope</span>
            <select
              className="control"
              value={scope}
              onChange={(event) => setScope(event.target.value)}
            >
              {SCOPE_FILTERS.map((entry) => (
                <option key={entry} value={entry}>
                  {entry}
                </option>
              ))}
            </select>
          </label>
        </section>
      ) : null}
      {failure ? (
        <div className="form-error" role="alert">
          {failure}
        </div>
      ) : null}
      {resource.loading ? (
        <LoadingState label="Loading shared frameworks…" />
      ) : resource.error ? (
        <ErrorState error={resource.error} />
      ) : (
        <DataTable
          rows={rows}
          columns={columns}
          caption={selectingRules ? "Frameworks with rules" : "Framework Master"}
          onView={(row) => navigate(`/master/frameworks/${row.id}/rules`)}
        />
      )}
    </div>
  );
}

interface RulesData {
  framework: Framework;
  rules: FrameworkRule[];
}

const COVERAGE_FILTERS = [
  "All rules",
  "Mapped to a Control",
  "Not mapped to a Control",
] as const;

/**
 * One framework's rules, as the workbook's checkpoint list: clause, theme,
 * criticality and frequency alongside the rule, and — when the viewer may read
 * Controls — how far this Company's Controls cover each rule.
 *
 * Criticality and frequency filters appear only when the framework actually
 * has more than one value for them; a select with a single option is noise. The
 * theme is searched rather than selected because a framework can carry hundreds
 * of distinct themes.
 */
export function FrameworkRulesPage() {
  const { frameworkId = "" } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const selectedRuleId = searchParams.get("rule") ?? "";
  const navigate = useNavigate();
  const { user, hasPermission } = useAuth();
  const { contextVersion } = useTenant();
  const { showToast } = useToast();
  const companyKey = `${user?.activeCompany.id ?? ""}:${contextVersion}`;
  const mayReadAudits = hasPermission("registers:read");
  const mayAdopt = hasPermission("frameworks:adopt");
  const [adoptionOverride, setAdoptionOverride] = useState<boolean | null>(
    null,
  );
  const [adoptionSaving, setAdoptionSaving] = useState(false);
  const [adoptionError, setAdoptionError] = useState<string | null>(null);
  useEffect(() => {
    setAdoptionOverride(null);
    setAdoptionSaving(false);
    setAdoptionError(null);
  }, [frameworkId, companyKey]);
  const [search, setSearch] = useState("");
  const [criticality, setCriticality] = useState("");
  const [frequency, setFrequency] = useState("");
  const [coverage, setCoverage] = useState<string>(COVERAGE_FILTERS[0]);
  const resource = useApiResource<RulesData>(async () => {
    const [framework, rules] = await Promise.all([
      frameworkApi.get(frameworkId),
      frameworkApi.listRules(frameworkId),
    ]);
    return { framework, rules };
    // Rule coverage is this Company's Control mapping, so the view reloads on
    // every Company switch, not only when the framework changes (F01).
  }, [frameworkId, companyKey]);

  // The framework's audits come from the Company's audit-schedule register, so
  // they are fetched only for a viewer who may read registers.
  const audits = useApiResource<AuditSchedule | null>(
    () => (mayReadAudits ? frameworkApi.audits(frameworkId) : Promise.resolve(null)),
    [frameworkId, mayReadAudits, companyKey],
  );

  const allRules = useMemo(() => resource.data?.rules ?? [], [resource.data]);
  const hasCoverage = allRules.some((rule) => rule.coverage !== undefined);
  const distinct = (pick: (rule: FrameworkRule) => string | null | undefined) =>
    [...new Set(allRules.map(pick).filter((value): value is string => Boolean(value)))].sort();
  const criticalities = distinct((rule) => rule.criticality);
  const frequencies = distinct((rule) => rule.frequency);

  const rules = useMemo(() => {
    const query = search.trim().toLowerCase();
    return allRules.filter((rule) => {
      const text =
        `${rule.code} ${rule.title} ${rule.clauseRef ?? ""} ${rule.theme ?? ""} ${rule.description ?? ""}`.toLowerCase();
      const mapped = (rule.coverage?.mappedControls ?? 0) > 0;
      return (
        (!query || text.includes(query)) &&
        (!criticality || rule.criticality === criticality) &&
        (!frequency || rule.frequency === frequency) &&
        (coverage === COVERAGE_FILTERS[0] ||
          (coverage === COVERAGE_FILTERS[1] && mapped) ||
          (coverage === COVERAGE_FILTERS[2] && !mapped))
      );
    });
  }, [allRules, search, criticality, frequency, coverage]);

  const mappedCount = allRules.filter(
    (rule) => (rule.coverage?.mappedControls ?? 0) > 0,
  ).length;

  const columns: Column<FrameworkRule>[] = [
    {
      key: "code",
      label: "Rule Code",
      render: (row) => (
        <button
          type="button"
          className="link-btn mono"
          onClick={() => {
            const next = new URLSearchParams(searchParams);
            next.set("rule", row.id);
            setSearchParams(next);
          }}
        >
          {row.code}
        </button>
      ),
    },
    {
      key: "clauseRef",
      label: "Clause",
      render: (row) =>
        row.clauseRef ? <span className="mono">{row.clauseRef}</span> : "—",
    },
    {
      key: "theme",
      label: "Theme",
      render: (row) => row.theme ?? "—",
    },
    { key: "title", label: "Rule Title", render: (row) => <strong>{row.title}</strong> },
    {
      key: "description",
      label: "Description",
      render: (row) => row.description ?? "—",
    },
    {
      key: "criticality",
      label: "Criticality",
      render: (row) =>
        row.criticality ? (
          <Badge tone={row.criticality === "Mandatory" ? "red" : "amber"}>
            {row.criticality}
          </Badge>
        ) : (
          "—"
        ),
    },
    {
      key: "frequency",
      label: "Frequency",
      render: (row) => row.frequency ?? "—",
    },
    ...(hasCoverage
      ? [
          {
            key: "coverage",
            label: "Company coverage",
            render: (row: FrameworkRule) => {
              const mapped = row.coverage?.mappedControls ?? 0;
              if (mapped === 0) return <Badge tone="grey">Not mapped</Badge>;
              const implemented = row.coverage?.implementedControls ?? 0;
              return (
                <span className="cell-title">
                  <Badge tone={implemented > 0 ? "green" : "amber"}>
                    {mapped} Control{mapped === 1 ? "" : "s"}
                  </Badge>
                  <small>{implemented} implemented</small>
                </span>
              );
            },
          } satisfies Column<FrameworkRule>,
        ]
      : []),
    { key: "status", label: "Status", render: (row) => <Badge>{row.status}</Badge> },
  ];

  return (
    <div className="page">
      <PageHeader
        title={
          resource.data ? `${resource.data.framework.name} Rules` : "Framework Rules"
        }
        section="Master Data Setup"
        description="Review shared-master requirements belonging to the selected framework."
        connected
        actions={
          <button
            className="btn btn-secondary"
            type="button"
            onClick={() => navigate("/master/frameworks")}
          >
            Back to Frameworks
          </button>
        }
      />
      {resource.loading ? (
        <LoadingState label="Loading framework rules…" />
      ) : resource.error ? (
        <ErrorState error={resource.error} />
      ) : resource.data ? (
        <>
          <section className="card framework-summary">
            <span className="feature-icon tone-blue">
              <Database size={20} />
            </span>
            <div>
              <span className="mono">
                {resource.data.framework.code} · Version{" "}
                {resource.data.framework.version}
              </span>
              <h2>{resource.data.framework.name}</h2>
              <p>
                {resource.data.framework.description ??
                  "Shared compliance framework"}
              </p>
              <p className="muted" data-testid="framework-rule-summary">
                {allRules.length} rule{allRules.length === 1 ? "" : "s"}
                {hasCoverage
                  ? ` · ${mappedCount} mapped to a Control · ${allRules.length - mappedCount} not mapped`
                  : ""}
              </p>
            </div>
            {resource.data.framework.adoption ? (
              mayAdopt ? (
                <ToggleSwitch
                  checked={
                    adoptionOverride ??
                    resource.data.framework.adoption.isActive
                  }
                  busy={adoptionSaving}
                  onChange={async (next) => {
                    setAdoptionSaving(true);
                    setAdoptionError(null);
                    try {
                      const saved = await frameworkApi.setAdoption(
                        resource.data!.framework.id,
                        next,
                      );
                      setAdoptionOverride(saved.adoption.isActive);
                      showToast(
                        "success",
                        saved.adoption.isActive
                          ? "Framework activated"
                          : "Framework deactivated",
                        `${resource.data!.framework.code} scope updated for ${user?.activeCompany.name ?? "this Company"}.`,
                      );
                    } catch (error) {
                      const message =
                        error instanceof Error
                          ? error.message
                          : "Framework scope could not be updated.";
                      setAdoptionError(message);
                      showToast(
                        "error",
                        "Framework scope could not be updated",
                        message,
                      );
                    } finally {
                      setAdoptionSaving(false);
                    }
                  }}
                  label={`${(adoptionOverride ?? resource.data.framework.adoption.isActive) ? "Deactivate" : "Activate"} ${resource.data.framework.code} ${resource.data.framework.version} for ${user?.activeCompany.name ?? "this Company"}`}
                  onLabel="Active in this Company"
                  offLabel="Not in scope"
                />
              ) : (
                <Badge
                  tone={
                    (adoptionOverride ??
                      resource.data.framework.adoption.isActive)
                      ? "green"
                      : "grey"
                  }
                >
                  {(adoptionOverride ??
                    resource.data.framework.adoption.isActive)
                    ? "Active in this Company"
                    : "Not in this Company's scope"}
                </Badge>
              )
            ) : null}
            <Badge>{resource.data.framework.status}</Badge>
          </section>
          {adoptionError ? (
            <div className="form-error" role="alert">
              {adoptionError}
            </div>
          ) : null}

          {mayReadAudits ? (
            <section className="card" data-testid="framework-audits">
              <header className="card-head">
                <div>
                  <h2>Audits</h2>
                  <p>
                    From this Company&apos;s audit schedule. Overdue means the
                    planned end date has passed without closure.
                  </p>
                </div>
                {audits.data ? (
                  <Link
                    className="btn btn-secondary"
                    to={`/compliance/operational-registers/${audits.data.registerCode}`}
                  >
                    Audit Schedule
                  </Link>
                ) : null}
              </header>
              {audits.loading && !audits.data ? (
                <LoadingState label="Loading audits…" />
              ) : audits.error ? (
                <ErrorState error={audits.error} />
              ) : !audits.data?.configured ? (
                <div className="card-pad">
                  <p>No audit schedule has been imported for this Company.</p>
                </div>
              ) : audits.data.items.length === 0 ? (
                <div className="card-pad">
                  <p data-testid="framework-audits-empty">
                    No audits are scheduled for this framework.
                  </p>
                </div>
              ) : (
                <div className="table-wrap">
                  <table className="data-table">
                    <caption className="sr-only">
                      Audits of {resource.data.framework.name}
                    </caption>
                    <thead>
                      <tr>
                        <th scope="col">Audit</th>
                        <th scope="col">Type</th>
                        <th scope="col">Planned</th>
                        <th scope="col">Lead auditor</th>
                        <th scope="col">Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {audits.data.items.map((audit) => (
                        <tr key={audit.id}>
                          <td>
                            <Link
                              className="mono link-text"
                              to={auditRecordRoute(audits.data!.registerCode, audit)}
                              aria-label={`Open audit ${audit.code}`}
                            >
                              {audit.code}
                            </Link>
                            <div>
                              <small>{audit.title}</small>
                            </div>
                          </td>
                          <td>{audit.auditType ?? "—"}</td>
                          <td>
                            <small>
                              {audit.plannedStart ?? "—"} to {audit.plannedEnd ?? "—"}
                            </small>
                          </td>
                          <td>{audit.leadAuditor ?? "—"}</td>
                          <td>
                            <Badge tone={auditStateTone(audit.state)}>
                              {auditStateLabel(audit.state)}
                            </Badge>
                            <div>
                              <small>{auditTimingText(audit)}</small>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          ) : null}

          <div className="toolbar" data-testid="framework-rule-filters">
            <label className="filter-search">
              <span className="sr-only">Search rules</span>
              <input
                className="control"
                type="search"
                value={search}
                placeholder="Search code, clause, theme or title…"
                aria-label="Search rules"
                maxLength={100}
                onChange={(event) => setSearch(event.target.value)}
              />
            </label>
            {criticalities.length > 1 ? (
              <label className="toolbar-select">
                <span className="sr-only">Criticality</span>
                <select
                  className="control"
                  value={criticality}
                  aria-label="Filter by criticality"
                  onChange={(event) => setCriticality(event.target.value)}
                >
                  <option value="">All criticalities</option>
                  {criticalities.map((value) => (
                    <option key={value} value={value}>
                      {value}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            {frequencies.length > 1 ? (
              <label className="toolbar-select">
                <span className="sr-only">Frequency</span>
                <select
                  className="control"
                  value={frequency}
                  aria-label="Filter by frequency"
                  onChange={(event) => setFrequency(event.target.value)}
                >
                  <option value="">All frequencies</option>
                  {frequencies.map((value) => (
                    <option key={value} value={value}>
                      {value}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            {hasCoverage ? (
              <label className="toolbar-select">
                <span className="sr-only">Company coverage</span>
                <select
                  className="control"
                  value={coverage}
                  aria-label="Filter by Company coverage"
                  onChange={(event) => setCoverage(event.target.value)}
                >
                  {COVERAGE_FILTERS.map((value) => (
                    <option key={value} value={value}>
                      {value}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
          </div>

          <DataTable
            rows={rules}
            columns={columns}
            caption={`${resource.data.framework.name} Framework Rules`}
            pageSize={25}
          />

          <ConnectedRecordsTree
            entityType={selectedRuleId ? "FRAMEWORK_RULE" : "FRAMEWORK"}
            entityId={selectedRuleId || frameworkId}
            title={
              selectedRuleId
                ? `Connected Records · Rule ${allRules.find((r) => r.id === selectedRuleId)?.code ?? ""}`
                : "Connected Records"
            }
            description={
              selectedRuleId
                ? "Controls, checkpoints, evidence, and gaps mapped to the selected framework rule."
                : "Rules, mapped controls, policy versions, gaps, and scheduled audits connected to this framework."
            }
            controls={
              selectedRuleId ? (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => {
                    const next = new URLSearchParams(searchParams);
                    next.delete("rule");
                    setSearchParams(next);
                  }}
                >
                  Show full framework
                </button>
              ) : null
            }
            quietOnError
          />
        </>
      ) : null}
    </div>
  );
}
