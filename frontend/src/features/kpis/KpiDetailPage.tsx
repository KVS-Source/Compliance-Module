import {
  ArrowLeft,
  CircleGauge,
  RefreshCw,
  ShieldAlert,
  Target,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { ErrorState, LoadingState } from "../../components/feedback/AsyncState";
import { Badge } from "../../components/feedback/Badge";
import { PageHeader } from "../../components/feedback/PageHeader";
import { ToggleSwitch } from "../../components/forms/ToggleSwitch";
import { ConnectedRecordsTree } from "../../components/traceability/ConnectedRecordsTree";
import { useAuth } from "../../context/AuthContext";
import { useTenant } from "../../context/TenantContext";
import { useToast } from "../../context/ToastContext";
import { useApiResource } from "../../hooks/useApiResource";
import { ApiError } from "../../services/apiClient";
import { kpiApi } from "../../services/kpiApi";
import { kpiCatalogueApi } from "../../services/submissionApi";
import type { KpiConfiguration, KpiTarget } from "../../types/api";
import { FrameworkMappingChips } from "./FrameworkMappingChips";
import {
  approvalStatusLabel,
  directionDescription,
  directionLabel,
  enumLabel,
  formatDateTime,
  named,
  ragTone,
  scopeSummary,
} from "./kpiFormatting";

const CONFIGURATION_LABEL = {
  ACTIVE: "Configured",
  CONFIGURED_INACTIVE: "Configured (inactive)",
  NOT_CONFIGURED: "Not configured",
} as const;

const display = (value: string | null | undefined) =>
  value && value.trim().length > 0 ? value : "—";

/**
 * One KPI: what it is, how this Company has configured it, and how it has
 * performed.
 *
 * Every figure comes from an existing tenant-scoped endpoint — the definition
 * and its measured summary from `/kpis/catalogue/:id`, and the Company's
 * configurations, targets and actuals from the same lists the registers use —
 * so this page can never disagree with them. A KPI the Company has never
 * configured still opens, saying so, rather than 404ing.
 *
 * The business rule that a KPI always shows its code, name, unit, frequency,
 * owner and department is met in the first card: owner and department are the
 * Company's own (from its configuration), with the workbook's suggested owner
 * role shown separately and labelled as a suggestion, never as the owner.
 */
export function KpiDetailPage() {
  const { definitionId = "" } = useParams();
  const { user, hasPermission } = useAuth();
  const { contextVersion } = useTenant();
  const { showToast } = useToast();
  const canConfigure = hasPermission("kpi-config:write");
  const company = user?.activeCompany.id;

  const [version, setVersion] = useState(0);
  const [toggling, setToggling] = useState<Record<string, boolean>>({});
  const [enabledOverrides, setEnabledOverrides] = useState<
    Record<string, boolean>
  >({});
  const [toggleError, setToggleError] = useState<string | null>(null);

  const detail = useApiResource(
    () => kpiCatalogueApi.definition(definitionId),
    [definitionId, contextVersion, company, version],
  );
  const configurations = useApiResource(
    () =>
      kpiApi.listConfigurations({ kpiDefinitionId: definitionId, pageSize: 100 }),
    [definitionId, contextVersion, company, version],
  );
  const actuals = useApiResource(
    () => kpiApi.listActuals({ kpiDefinitionId: definitionId, pageSize: 24 }),
    [definitionId, contextVersion, company, version],
  );

  // Targets are listed per configuration. A KPI has a handful of
  // configurations at most, so one request each is cheaper than widening the
  // targets endpoint for a single page.
  const configurationIds = useMemo(
    () => (configurations.data?.data ?? []).map((item) => item.id),
    [configurations.data],
  );
  const targets = useApiResource<KpiTarget[]>(async () => {
    if (configurationIds.length === 0) return [];
    const pages = await Promise.all(
      configurationIds.map((id) =>
        kpiApi.listTargets({ kpiConfigurationId: id, pageSize: 100 }),
      ),
    );
    return pages
      .flatMap((page) => page.data)
      .sort((a, b) => b.periodStart.localeCompare(a.periodStart));
  }, [configurationIds.join(","), contextVersion, company, version]);

  useEffect(() => {
    setToggling({});
    setEnabledOverrides({});
    setToggleError(null);
  }, [contextVersion, company, definitionId, version]);

  const refresh = useCallback(() => setVersion((value) => value + 1), []);

  const toggleEnabled = async (
    configuration: KpiConfiguration,
    next: boolean,
  ) => {
    setToggling((current) => ({ ...current, [configuration.id]: true }));
    setToggleError(null);
    try {
      const saved = await kpiApi.updateConfiguration(configuration.id, {
        enabled: next,
      });
      setEnabledOverrides((current) => ({
        ...current,
        [configuration.id]: saved.enabled,
      }));
      showToast(
        "success",
        saved.enabled ? "KPI enabled" : "KPI disabled",
        saved.enabled
          ? `${configuration.kpi.code} will accept new actuals again.`
          : `${configuration.kpi.code} is switched off for this Company. Its targets and recorded actuals are kept.`,
      );
    } catch (error) {
      const message =
        error instanceof ApiError
          ? error.message
          : `${configuration.kpi.code} was not changed. Try again.`;
      setToggleError(message);
      showToast("error", "KPI could not be updated", message);
    } finally {
      setToggling((current) => {
        const nextState = { ...current };
        delete nextState[configuration.id];
        return nextState;
      });
    }
  };

  if (detail.loading && !detail.data) {
    return <LoadingState label="Loading KPI detail…" />;
  }

  if (detail.error && !detail.data) {
    const missing =
      detail.error instanceof ApiError && detail.error.status === 404;
    return (
      <div className="page">
        <PageHeader
          title="KPI detail"
          section="KPI Management"
          description="KPI definition and Company performance."
          connected
        />
        {missing ? (
          <section className="card state-panel state-error" role="alert">
            <ShieldAlert size={24} aria-hidden />
            <div>
              <strong>KPI not found</strong>
              <p>
                This KPI definition does not exist. It may have been removed
                from the shared KPI master.
              </p>
            </div>
            <Link className="btn btn-secondary" to="/kpi/catalogue">
              <ArrowLeft size={15} /> Back to catalogue
            </Link>
          </section>
        ) : (
          <ErrorState error={detail.error} />
        )}
      </div>
    );
  }

  const kpi = detail.data;
  if (!kpi) return <LoadingState label="Loading KPI detail…" />;

  const configurationRows = (configurations.data?.data ?? []).map((item) =>
    enabledOverrides[item.id] === undefined
      ? item
      : { ...item, enabled: enabledOverrides[item.id]! },
  );
  const effectiveConfigurationStatus =
    configurationRows.length === 0
      ? kpi.configurationStatus
      : configurationRows.some((item) => item.enabled && item.status === "ACTIVE")
        ? "ACTIVE"
        : "CONFIGURED_INACTIVE";
  const actualRows = actuals.data?.data ?? [];
  const targetRows = targets.data ?? [];
  const linkedRisks = [
    ...new Map(
      actualRows
        .filter((actual) => actual.risk !== null)
        .map((actual) => [actual.risk!.id, { risk: actual.risk!, actual }]),
    ).values(),
  ];
  const latest = kpi.summary.latest;
  const canSeeRisks = hasPermission("risk:read");

  return (
    <div className="page">
      <PageHeader
        title={kpi.name}
        section="KPI Management"
        description={`${kpi.code} · ${user?.activeCompany.name ?? "Active Company"}`}
        connected
        actions={
          <>
            <button
              className="btn btn-secondary"
              type="button"
              onClick={refresh}
              disabled={detail.loading}
            >
              <RefreshCw size={15} /> Refresh
            </button>
            {hasPermission("kpi-actual:write") ? (
              <Link className="btn btn-primary" to="/kpi/actual-entry">
                <CircleGauge size={15} /> Record actual
              </Link>
            ) : null}
            <Link className="btn btn-secondary" to="/kpi/catalogue">
              <ArrowLeft size={15} /> Back to catalogue
            </Link>
          </>
        }
      />

      <p className="sr-only">
        KPI code {kpi.code}. {CONFIGURATION_LABEL[effectiveConfigurationStatus]}.
      </p>

      {toggleError ? (
        <div
          className="banner warning"
          role="alert"
          data-testid="kpi-detail-toggle-error"
        >
          {toggleError}
        </div>
      ) : null}

      <div className="grid-2">
        <section className="card" data-testid="kpi-summary">
          <header className="card-head">
            <div>
              <h2>Definition</h2>
            </div>
            <Badge
              tone={
                effectiveConfigurationStatus === "ACTIVE"
                  ? "green"
                  : effectiveConfigurationStatus === "CONFIGURED_INACTIVE"
                    ? "amber"
                    : "grey"
              }
            >
              {CONFIGURATION_LABEL[effectiveConfigurationStatus]}
            </Badge>
          </header>
          <div className="card-pad">
            <dl className="detail-list">
              <div>
                <dt>Code</dt>
                <dd className="mono">{kpi.code}</dd>
              </div>
              <div>
                <dt>Name</dt>
                <dd>{kpi.name}</dd>
              </div>
              <div>
                <dt>Description</dt>
                <dd style={{ whiteSpace: "pre-wrap" }}>
                  {display(kpi.description)}
                </dd>
              </div>
              <div>
                <dt>Unit of measure</dt>
                <dd>{kpi.unit}</dd>
              </div>
              <div>
                <dt>Frequency</dt>
                <dd>{enumLabel(kpi.frequency)}</dd>
              </div>
              <div>
                <dt>Direction</dt>
                <dd>
                  {directionLabel(kpi.direction as KpiConfiguration["kpi"]["direction"])}
                  <br />
                  <small>
                    {directionDescription(
                      kpi.direction as KpiConfiguration["kpi"]["direction"],
                    )}
                  </small>
                </dd>
              </div>
              <div>
                <dt>Owner</dt>
                <dd>
                  {kpi.owners.length > 0 ? kpi.owners.join(", ") : "Not assigned"}
                  {kpi.ownerSuggestion ? (
                    <>
                      <br />
                      <small>Workbook suggests: {kpi.ownerSuggestion}</small>
                    </>
                  ) : null}
                </dd>
              </div>
              <div>
                <dt>Department</dt>
                <dd>
                  {kpi.departments.length > 0
                    ? kpi.departments.join(", ")
                    : "No department"}
                </dd>
              </div>
              <div>
                <dt>Default data source</dt>
                <dd>{display(kpi.defaultDataSource)}</dd>
              </div>
              <div>
                <dt>Record status</dt>
                <dd>{enumLabel(kpi.status)}</dd>
              </div>
            </dl>
          </div>
        </section>

        <div className="stack">
          <section className="card" data-testid="kpi-performance">
            <header className="card-head">
              <div>
                <h2>Performance</h2>
                <p>Measured actuals on enabled configurations.</p>
              </div>
              {latest?.ragStatus ? (
                <Badge tone={ragTone(latest.ragStatus)}>{latest.ragStatus}</Badge>
              ) : null}
            </header>
            <div className="card-pad">
              {kpi.summary.measured === 0 ? (
                <p data-testid="kpi-no-actuals">
                  No measured actuals yet for this KPI in{" "}
                  {user?.activeCompany.name ?? "this Company"}.
                </p>
              ) : (
                <dl className="detail-list">
                  <div>
                    <dt>Measured</dt>
                    <dd>{kpi.summary.measured}</dd>
                  </div>
                  <div>
                    <dt>Meeting target</dt>
                    <dd>
                      {kpi.summary.meetingTarget}
                      {kpi.summary.achievementRate !== null
                        ? ` (${kpi.summary.achievementRate}%)`
                        : ""}
                    </dd>
                  </div>
                  <div>
                    <dt>Missing target</dt>
                    <dd>{kpi.summary.missingTarget}</dd>
                  </div>
                  {latest ? (
                    <div>
                      <dt>Latest · {latest.period}</dt>
                      <dd>
                        <span className="mono">
                          {latest.actualValue ?? "—"} {kpi.unit}
                        </span>{" "}
                        against a target of{" "}
                        <span className="mono">{latest.targetValue ?? "—"}</span>
                        {latest.variancePercentage !== null
                          ? ` (${latest.variancePercentage}%)`
                          : ""}
                      </dd>
                    </div>
                  ) : null}
                </dl>
              )}
            </div>
          </section>

          <section className="card" data-testid="kpi-framework-mapping">
            <header className="card-head">
              <div>
                <h2>Framework mapping</h2>
                <p>Declared in the KPI workbook.</p>
              </div>
            </header>
            <div className="card-pad stack">
              <FrameworkMappingChips
                links={kpi.frameworkLinks}
                fallback={kpi.framework}
              />
              <p className="muted">
                This is the clause list the Company declared for the KPI. It is
                an intent; the governed Policy → Framework → Rule → Evidence →
                Control chain is shown in{" "}
                <Link to={`/kpi/mapping?kpi=${encodeURIComponent(kpi.id)}`}>
                  KPI Mapping
                </Link>
                .
              </p>
            </div>
          </section>
        </div>
      </div>

      <section className="card" data-testid="kpi-configurations">
        <header className="card-head">
          <div>
            <h2>Company configuration</h2>
            <p>How this Company measures the KPI, and who answers for it.</p>
          </div>
          {canConfigure ? (
            <Link className="btn btn-secondary" to="/kpi/configuration">
              Open KPI Configuration
            </Link>
          ) : null}
        </header>
        {configurations.loading && !configurations.data ? (
          <LoadingState label="Loading configurations…" />
        ) : configurations.error ? (
          <ErrorState error={configurations.error} />
        ) : configurationRows.length === 0 ? (
          <div className="card-pad">
            <p data-testid="kpi-not-configured">
              {user?.activeCompany.name ?? "This Company"} has not configured
              this KPI.{" "}
              {canConfigure ? (
                <Link to="/kpi/configuration">Configure it</Link>
              ) : (
                "A Compliance Manager can configure it."
              )}
            </p>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <caption className="sr-only">
                Configurations of {kpi.code} in this Company
              </caption>
              <thead>
                <tr>
                  <th scope="col">Scope</th>
                  <th scope="col">Owner</th>
                  <th scope="col">Approver</th>
                  <th scope="col">Review</th>
                  <th scope="col">Thresholds</th>
                  <th scope="col">Effective</th>
                  <th scope="col">Enabled</th>
                  <th scope="col">Targets</th>
                </tr>
              </thead>
              <tbody>
                {configurationRows.map((configuration) => (
                  <tr key={configuration.id}>
                    <td>
                      <small>{scopeSummary(configuration)}</small>
                    </td>
                    <td>{named(configuration.owner, "Not assigned")}</td>
                    <td>{named(configuration.approver, "Any approver")}</td>
                    <td>{enumLabel(configuration.reviewFrequency)}</td>
                    <td>
                      <small>
                        {configuration.amberThresholdPct == null &&
                        configuration.redThresholdPct == null
                          ? "Company default"
                          : `Amber ${configuration.amberThresholdPct ?? "default"} · Red ${configuration.redThresholdPct ?? "default"}`}
                      </small>
                    </td>
                    <td>
                      <small>
                        {configuration.effectiveFrom} to{" "}
                        {configuration.effectiveTo ?? "open"}
                      </small>
                    </td>
                    <td>
                      {canConfigure ? (
                        <ToggleSwitch
                          checked={configuration.enabled}
                          busy={Boolean(toggling[configuration.id])}
                          onChange={(next) =>
                            void toggleEnabled(configuration, next)
                          }
                          label={`${configuration.enabled ? "Disable" : "Enable"} ${configuration.kpi.code} (${scopeSummary(configuration)})`}
                          onLabel="Enabled"
                          offLabel="Disabled"
                        />
                      ) : (
                        <Badge tone={configuration.enabled ? "blue" : "grey"}>
                          {configuration.enabled ? "Enabled" : "Disabled"}
                        </Badge>
                      )}
                    </td>
                    <td>
                      <Link
                        className="tiny-btn"
                        to={`/kpi/configuration/${configuration.id}/targets`}
                        aria-label={`Manage targets for ${configuration.kpi.code}`}
                      >
                        <Target size={15} />
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card" data-testid="kpi-targets">
        <header className="card-head">
          <div>
            <h2>Targets</h2>
            <p>Every target version recorded against this KPI.</p>
          </div>
        </header>
        {targets.loading && !targets.data ? (
          <LoadingState label="Loading targets…" />
        ) : targets.error ? (
          <ErrorState error={targets.error} />
        ) : targetRows.length === 0 ? (
          <div className="card-pad">
            <p>No targets have been set for this KPI.</p>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <caption className="sr-only">Targets of {kpi.code}</caption>
              <thead>
                <tr>
                  <th scope="col">Period</th>
                  <th scope="col">Target</th>
                  <th scope="col">Range</th>
                  <th scope="col">Version</th>
                  <th scope="col">Approval</th>
                  <th scope="col">Status</th>
                </tr>
              </thead>
              <tbody>
                {targetRows.map((target) => (
                  <tr key={target.id}>
                    <td>{target.period}</td>
                    <td className="mono">{target.targetValue}</td>
                    <td>
                      <small>
                        {target.minValue ?? "—"} to {target.maxValue ?? "—"}
                      </small>
                    </td>
                    <td>v{target.version}</td>
                    <td>
                      <Badge>{approvalStatusLabel(target.approvalStatus)}</Badge>
                    </td>
                    <td>{target.status}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card" data-testid="kpi-actuals">
        <header className="card-head">
          <div>
            <h2>Actuals</h2>
            <p>Most recent {actualRows.length} reporting periods, newest first.</p>
          </div>
          {hasPermission("kpi-actual:approve") ? (
            <Link className="btn btn-secondary" to="/kpi/approval">
              KPI Approval Centre
            </Link>
          ) : null}
        </header>
        {actuals.loading && !actuals.data ? (
          <LoadingState label="Loading actuals…" />
        ) : actuals.error ? (
          <ErrorState error={actuals.error} />
        ) : actualRows.length === 0 ? (
          <div className="card-pad">
            <p>No actuals have been recorded for this KPI.</p>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <caption className="sr-only">Actuals of {kpi.code}</caption>
              <thead>
                <tr>
                  <th scope="col">Period</th>
                  <th scope="col">Target</th>
                  <th scope="col">Actual</th>
                  <th scope="col">Variance</th>
                  <th scope="col">RAG</th>
                  <th scope="col">Approval</th>
                  <th scope="col">Submitted</th>
                </tr>
              </thead>
              <tbody>
                {actualRows.map((actual) => (
                  <tr key={actual.id}>
                    <td>
                      {actual.period}
                      <div>
                        <small className="mono">{actual.code}</small>
                      </div>
                    </td>
                    <td className="mono">{actual.targetValueSnapshot}</td>
                    <td className="mono">{actual.actualValue}</td>
                    <td>
                      <span className="mono">{actual.variance}</span>
                      {actual.variancePercentage != null ? (
                        <div>
                          <small>{actual.variancePercentage}%</small>
                        </div>
                      ) : null}
                    </td>
                    <td>
                      {actual.ragStatus ? (
                        <Badge tone={ragTone(actual.ragStatus)}>
                          {actual.ragStatus}
                        </Badge>
                      ) : (
                        <span>Informational</span>
                      )}
                    </td>
                    <td>
                      <Badge>{approvalStatusLabel(actual.approvalStatus)}</Badge>
                    </td>
                    <td>
                      <small>{formatDateTime(actual.submittedAt)}</small>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <ConnectedRecordsTree
        entityType="KPI_DEFINITION"
        entityId={kpi.id}
        refreshKey={version}
        title="Connected Records"
        description="Frameworks, rules, controls, approvals, supporting evidence, and risks linked to this KPI."
        controls={
          <Link
            className="btn btn-secondary btn-sm"
            to={`/kpi/mapping?kpi=${encodeURIComponent(kpi.id)}`}
          >
            Open in KPI Mapping
          </Link>
        }
        quietOnError
      />

      {canSeeRisks ? (
        <section className="card" data-testid="kpi-risks">
          <header className="card-head">
            <div>
              <h2>Linked risks</h2>
              <p>Risks raised when an actual of this KPI missed its target.</p>
            </div>
            <Link className="btn btn-secondary" to="/compliance/risks">
              Risk Register
            </Link>
          </header>
          {linkedRisks.length === 0 ? (
            <div className="card-pad">
              <p data-testid="kpi-no-risks">
                No risk is linked to this KPI. A met target creates no risk.
              </p>
            </div>
          ) : (
            <div className="table-wrap">
              <table className="data-table">
                <caption className="sr-only">Risks linked to {kpi.code}</caption>
                <thead>
                  <tr>
                    <th scope="col">Risk</th>
                    <th scope="col">Raised from</th>
                    <th scope="col">KPI risk class</th>
                    <th scope="col">Level</th>
                    <th scope="col">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {linkedRisks.map(({ risk, actual }) => (
                    <tr key={risk.id}>
                      <td>
                        <Link
                          className="mono link-text"
                          to={`/compliance/risks/${risk.id}`}
                          aria-label={`Open risk ${risk.code}`}
                        >
                          {risk.code}
                        </Link>
                        <div>
                          <small>{risk.title}</small>
                        </div>
                      </td>
                      <td>{actual.period}</td>
                      <td>
                        {risk.kpiRiskClass ? (
                          <Badge tone={risk.kpiRiskClass === "MAJOR" ? "red" : "amber"}>
                            {risk.kpiRiskClass}
                          </Badge>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td>{display(risk.generalLevel)}</td>
                      <td>
                        <Badge>{risk.status}</Badge>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      ) : null}
    </div>
  );
}
