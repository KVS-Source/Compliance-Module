import {
  Archive,
  CircleGauge,
  Download,
  ExternalLink,
  GitMerge,
  ShieldAlert,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { MetricCard } from "../../components/charts/MetricCard";
import { ErrorState, LoadingState } from "../../components/feedback/AsyncState";
import { PageHeader } from "../../components/feedback/PageHeader";
import { ConnectedRecordsTree } from "../../components/traceability/ConnectedRecordsTree";
import { useAuth } from "../../context/AuthContext";
import { useTenant } from "../../context/TenantContext";
import { useApiResource } from "../../hooks/useApiResource";
import {
  connectedRecordsApi,
  type ConnectedRecordsResponse,
} from "../../services/connectedRecordsApi";
import { kpiCatalogueApi } from "../../services/submissionApi";

const csvCell = (value: string | number) =>
  `"${String(value).replaceAll('"', '""')}"`;

export function KpiTraceabilityPage() {
  const { user } = useAuth();
  const { contextVersion } = useTenant();
  const [searchParams, setSearchParams] = useSearchParams();
  const [search, setSearch] = useState("");
  const [tree, setTree] = useState<ConnectedRecordsResponse | null>(null);
  const [treeLoading, setTreeLoading] = useState(false);
  const [treeError, setTreeError] = useState<Error | null>(null);
  const resolvedFetchKeyRef = useRef("");

  const kpiParam = searchParams.get("kpi") ?? "";
  const periodParam = searchParams.get("period") ?? "";
  const companyId = user?.activeCompany.id;

  const catalogueResource = useApiResource(kpiCatalogueApi.catalogue, [
    contextVersion,
    companyId,
  ]);
  const summaryResource = useApiResource(kpiCatalogueApi.traceability, [
    contextVersion,
    companyId,
  ]);

  const data = summaryResource.data;

  // Build full KPI options from the catalogue (not limited to latest 100 actuals)
  // and fall back to traceability rows if catalogue is empty/mocked.
  const allKpis = useMemo(() => {
    const catalogue = catalogueResource.data ?? [];
    if (catalogue.length > 0) {
      return catalogue.map((entry) => ({
        id: entry.id,
        code: entry.code,
        name: entry.name,
        framework: entry.framework ?? "",
        configurationStatus: entry.configurationStatus,
      }));
    }
    const seen = new Map<
      string,
      {
        id: string;
        code: string;
        name: string;
        framework: string;
        configurationStatus: string;
      }
    >();
    for (const row of data?.rows ?? []) {
      if (!seen.has(row.kpi.id)) {
        seen.set(row.kpi.id, {
          id: row.kpi.id,
          code: row.kpi.code,
          name: row.kpi.name,
          framework: row.kpi.frameworkMapping ?? "",
          configurationStatus: "ACTIVE",
        });
      }
    }
    return [...seen.values()];
  }, [catalogueResource.data, data?.rows]);

  const filteredKpis = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (!query) return allKpis;
    return allKpis.filter((item) =>
      `${item.code} ${item.name} ${item.framework}`
        .toLowerCase()
        .includes(query),
    );
  }, [allKpis, search]);

  // Preselect exact URL ?kpi=<id> even if outside recent 100 actuals; otherwise
  // default to the first KPI with a traceability row or the first catalogue KPI.
  const selectedKpiId = useMemo(() => {
    if (kpiParam) return kpiParam;
    const firstWithActual = data?.rows[0]?.kpi.id;
    if (firstWithActual) return firstWithActual;
    return filteredKpis[0]?.id ?? allKpis[0]?.id ?? "";
  }, [kpiParam, data?.rows, filteredKpis, allKpis]);

  // Ensure the selected KPI stays visible in the selector even while searching
  const selectorOptions = useMemo(() => {
    if (!selectedKpiId) return filteredKpis;
    if (filteredKpis.some((k) => k.id === selectedKpiId)) return filteredKpis;
    const exact = allKpis.find((k) => k.id === selectedKpiId);
    return exact ? [exact, ...filteredKpis] : filteredKpis;
  }, [filteredKpis, allKpis, selectedKpiId]);

  useEffect(() => {
    if (!selectedKpiId) {
      resolvedFetchKeyRef.current = "";
      setTree(null);
      setTreeError(null);
      setTreeLoading(false);
      return;
    }
    const requestKey = `${companyId ?? ""}|${contextVersion}|${selectedKpiId}|${periodParam}`;
    if (resolvedFetchKeyRef.current === requestKey) {
      return;
    }
    let active = true;
    setTreeLoading(true);
    setTreeError(null);
    connectedRecordsApi
      .get("KPI_DEFINITION", selectedKpiId, {
        ...(periodParam ? { period: periodParam } : {}),
      })
      .then((result) => {
        if (!active) return;
        const resolvedPeriod = periodParam || result.selectedPeriod || "";
        resolvedFetchKeyRef.current = `${companyId ?? ""}|${contextVersion}|${selectedKpiId}|${resolvedPeriod}`;
        setTree(result);
        setTreeLoading(false);

        // Keep URL synchronized with selected KPI and defaulted period using
        // replace: true so Back navigation returns cleanly to the previous page.
        setSearchParams(
          (prev) => {
            const currentKpi = prev.get("kpi") ?? "";
            const currentPeriod = prev.get("period") ?? "";
            const nextKpi = currentKpi || selectedKpiId;
            const nextPeriod = currentPeriod || result.selectedPeriod || "";
            if (nextKpi === currentKpi && nextPeriod === currentPeriod) {
              return prev;
            }
            const nextParams = new URLSearchParams(prev);
            if (nextKpi) nextParams.set("kpi", nextKpi);
            if (nextPeriod) nextParams.set("period", nextPeriod);
            else nextParams.delete("period");
            return nextParams;
          },
          { replace: true },
        );
      })
      .catch((err: unknown) => {
        if (!active) return;
        setTree(null);
        setTreeError(
          err instanceof Error
            ? err
            : new Error("Connected records could not be loaded."),
        );
        setTreeLoading(false);
      });
    return () => {
      active = false;
    };
  }, [selectedKpiId, periodParam, contextVersion, companyId, setSearchParams]);

  const handleKpiChange = (nextId: string) => {
    const nextParams = new URLSearchParams();
    if (nextId) nextParams.set("kpi", nextId);
    // Clear period so the newly selected KPI defaults to its latest period
    setSearchParams(nextParams);
  };

  const handlePeriodChange = (nextPeriod: string) => {
    const nextParams = new URLSearchParams();
    if (selectedKpiId) nextParams.set("kpi", selectedKpiId);
    if (nextPeriod) nextParams.set("period", nextPeriod);
    setSearchParams(nextParams);
  };

  const exportCsv = () => {
    if (!data) return;
    const headers = [
      "KPI",
      "Period",
      "Policy",
      "Framework",
      "Rule",
      "Evidence",
      "Control",
      "Target",
      "Actual",
      "RAG",
      "Risk",
      "Declared Framework Mapping",
      "Mapped Nodes",
    ];
    const lines = data.rows.map((row) =>
      [
        `${row.kpi.code} · ${row.kpi.name}`,
        row.targetActual.period,
        row.policies.map((item) => item.code).join(" | "),
        row.frameworks.map((item) => item.code).join(" | "),
        row.rules.map((item) => item.code).join(" | "),
        row.evidence.map((item) => item.code).join(" | "),
        row.controls.map((item) => item.code).join(" | "),
        row.targetActual.targetValue,
        row.targetActual.actualValue,
        row.targetActual.ragStatus ?? "",
        row.risks.map((item) => item.code).join(" | "),
        row.kpi.frameworkMapping ?? "",
        `${row.completeness.mappedNodes}/${row.completeness.totalNodes}`,
      ]
        .map(csvCell)
        .join(","),
    );
    const blob = new Blob(
      [[headers.map(csvCell).join(","), ...lines].join("\n")],
      { type: "text/csv;charset=utf-8" },
    );
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "kpi-compliance-traceability.csv";
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const availablePeriods = tree?.availablePeriods ?? [];
  const activePeriod = tree?.selectedPeriod ?? periodParam;
  const pageLoading =
    catalogueResource.loading &&
    summaryResource.loading &&
    !kpiParam &&
    !tree;

  return (
    <div
      className="page kpi-traceability-page"
      data-testid="kpi-traceability-page"
    >
      <PageHeader
        title="KPI Mapping & Compliance Traceability"
        section="KPI Management"
        description="Explore every framework, rule, control, approval, evidence item, and risk connected to a KPI."
        connected
        actions={
          <>
            {selectedKpiId ? (
              <Link
                className="btn btn-secondary"
                to={`/kpi/definitions/${selectedKpiId}`}
              >
                <ExternalLink size={15} /> KPI Detail
              </Link>
            ) : null}
            <button
              className="btn btn-secondary"
              type="button"
              onClick={exportCsv}
              disabled={!data?.rows.length}
            >
              <Download size={15} /> Export CSV
            </button>
            <Link className="btn btn-primary" to="/evidence">
              <GitMerge size={15} /> Manage Source Links
            </Link>
          </>
        }
      />

      {pageLoading ? (
        <LoadingState label="Loading KPI compliance traceability…" />
      ) : (
        <>
          {data ? (
            <div
              className="cards kpi-trace-summary"
              data-testid="kpi-trace-summary"
            >
              <MetricCard
                label="KPI Actuals"
                value={data.summary.actuals}
                note="latest 100 in Company scope"
                icon={CircleGauge}
                tone="blue"
                to="/kpi/analytics"
              />
              <MetricCard
                label="Complete Chains"
                value={data.summary.completeChains}
                note="all eight nodes linked"
                icon={GitMerge}
                tone="green"
              />
              <MetricCard
                label="Missing Evidence"
                value={data.summary.missingEvidence}
                note="actuals without an active Evidence link"
                icon={Archive}
                tone="amber"
                to="/evidence"
              />
              <MetricCard
                label="Risk Linked"
                value={data.summary.riskLinked}
                note="actuals with a linked Risk"
                icon={ShieldAlert}
                tone="red"
                to="/compliance/risks"
              />
              <MetricCard
                label="Unlinked References"
                value={data.summary.declaredWithoutChain}
                note="workbook reference without a Control mapping"
                icon={GitMerge}
                tone="amber"
              />
            </div>
          ) : null}

          <div className="toolbar kpi-trace-toolbar">
            <label className="filter-search">
              <span className="sr-only">Filter KPI list</span>
              <input
                className="control"
                type="search"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Filter KPI catalogue by code, name or framework…"
                aria-label="Filter KPI catalogue"
              />
            </label>
            <label className="toolbar-select kpi-trace-select">
              <span className="sr-only">Selected KPI</span>
              <select
                className="control"
                value={selectedKpiId}
                onChange={(event) => handleKpiChange(event.target.value)}
                aria-label="Selected KPI"
                data-testid="kpi-mapping-kpi-select"
              >
                {selectorOptions.length === 0 ? (
                  <option value="">No KPIs available</option>
                ) : (
                  selectorOptions.map((item) => (
                    <option value={item.id} key={item.id}>
                      {item.code} · {item.name}
                    </option>
                  ))
                )}
              </select>
            </label>
            <label className="toolbar-select">
              <span className="sr-only">Reporting period</span>
              <select
                className="control"
                value={activePeriod}
                onChange={(event) => handlePeriodChange(event.target.value)}
                aria-label="Reporting period"
                data-testid="kpi-mapping-period-select"
                disabled={availablePeriods.length === 0}
              >
                {availablePeriods.length === 0 ? (
                  <option value="">No reporting periods</option>
                ) : (
                  availablePeriods.map((period) => (
                    <option value={period} key={period}>
                      Period: {period}
                    </option>
                  ))
                )}
              </select>
            </label>
            <span className="filter-meta">
              {allKpis.length} KPI{allKpis.length === 1 ? "" : "s"} in catalogue
            </span>
          </div>

          {treeLoading && !tree ? (
            <LoadingState label="Loading connected records tree…" />
          ) : treeError ? (
            <ErrorState error={treeError} />
          ) : tree ? (
            <ConnectedRecordsTree
              data={tree}
              title="Connected Records Tree"
              description="Frameworks appear first, followed by KPI configuration, period target vs. actual, approvals, supporting evidence, and linked risks."
              testId="kpi-traceability-chain"
            />
          ) : (
            <section
              className="card empty-state"
              data-testid="kpi-traceability-empty"
            >
              <GitMerge size={32} />
              <strong>No KPI selected</strong>
              <span>
                Choose a KPI from the selector above or click any KPI in the{" "}
                <Link to="/kpi/catalogue">KPI Catalogue</Link>.
              </span>
            </section>
          )}
        </>
      )}
    </div>
  );
}
