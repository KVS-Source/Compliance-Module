import { useState, useEffect } from "react";
import { Link, useBlocker } from "react-router-dom";
import { BookOpen, Save, CheckCircle2 } from "lucide-react";
import { PageHeader } from "../../components/feedback/PageHeader";
import { ErrorState, LoadingState } from "../../components/feedback/AsyncState";
import { useAuth } from "../../context/AuthContext";
import { useApiResource } from "../../hooks/useApiResource";
import { ApiError, apiRequest } from "../../services/apiClient";
import "./monthly.css";

const formulas = {
  PERCENT: "A ÷ B × 100",
  PER_1000: "A ÷ B × 1,000",
  AVERAGE: "A ÷ B",
  COUNT: "Count (A)",
};
type Values = { numerator: string; denominator: string | null };
type Indicator = {
  id: string;
  name: string;
  code: string;
  owner: string;
  unit: string;
  reference: string;
  department: string;
  details: string;
  review: string;
  collector: string;
  numerator: string;
  denominator: string;
  formula: keyof typeof formulas;
  saved:
    | (Values & {
        version: number;
        result: string;
        updatedAt: string;
        updatedBy: { fullName: string };
      })
    | null;
};
type Sheet = {
  source: string;
  framework: { name: string; version: string };
  months: string[];
  rows: Indicator[];
  index: { number: number; category: string; topic: string; name: string }[];
};
const empty = (r: Indicator): Values => ({
  numerator: r.saved?.numerator ?? "",
  denominator: r.formula === "COUNT" ? null : (r.saved?.denominator ?? ""),
});
const numeric = /^\d{1,12}(\.\d{1,4})?$/;
function issue(r: Indicator, v: Values) {
  if (!numeric.test(v.numerator))
    return "Enter a non-negative numerator with up to four decimal places.";
  if (r.formula === "COUNT")
    return Number.isInteger(Number(v.numerator)) ? "" : "Enter a whole count.";
  if (
    !v.denominator ||
    !numeric.test(v.denominator) ||
    Number(v.denominator) <= 0
  )
    return "Enter a denominator greater than zero with up to four decimal places.";
  return "";
}
function preview(r: Indicator, v: Values) {
  if (issue(r, v)) return "—";
  const scale =
    r.formula === "PERCENT" ? 100 : r.formula === "PER_1000" ? 1000 : 1;
  return (
    (Number(v.numerator) * scale) /
    Number(v.denominator ?? 1)
  ).toLocaleString("en", { maximumFractionDigits: 6 });
}
const currentMonth = () => {
  const now = new Date();
  return (
    String(now.getFullYear()) +
    "-" +
    String(now.getMonth() + 1).padStart(2, "0")
  );
};

export function MonthlyEntry() {
  const { hasPermission } = useAuth();
  const canWrite = hasPermission("kpi-actual:write");
  const [month, setMonth] = useState(currentMonth);
  const [department, setDepartment] = useState("");
  const [search, setSearch] = useState("");
  const [index, setIndex] = useState(false);
  const [edits, setEdits] = useState<Record<string, Values>>({});
  const [revision, setRevision] = useState(0);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const changed = Object.keys(edits).length;
  const blocker = useBlocker(Boolean(changed));
  useEffect(() => {
    if (blocker.state === "blocked") {
      if (
        !saving &&
        window.confirm("Discard unsaved monthly values and leave?")
      )
        blocker.proceed();
      else blocker.reset();
    }
  }, [blocker, saving]);
  useEffect(() => {
    if (!changed) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = true;
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [changed]);
  const resource = useApiResource(
    async () => (await apiRequest<Sheet>("/kpi-monthly?month=" + month)).data,
    [month, revision],
  );
  if (
    resource.error instanceof ApiError &&
    resource.error.code === "FRAMEWORK_DISABLED"
  ) {
    return (
      <section className="state-panel" role="status">
        <div>
          <strong>Monthly KPI entry is inactive for this company</strong>
          <p>
            {hasPermission("frameworks:adopt")
              ? "Reactivate the framework in Framework Master to resume entry."
              : "Ask a company administrator to reactivate the framework."}
          </p>
          {hasPermission("frameworks:read") && (
            <Link className="btn btn-secondary" to="/master/frameworks">
              Open Framework Master
            </Link>
          )}
        </div>
      </section>
    );
  }
  if (resource.error) return <ErrorState error={resource.error} />;
  if (resource.loading || !resource.data)
    return <LoadingState label="Loading monthly indicators…" />;
  const data = resource.data;
  const departments = [...new Set(data.rows.map((r) => r.department))];
  const selected = department || departments[0] || "";
  const query = search.toLowerCase().trim();
  const rows = data.rows.filter(
    (r) =>
      (selected === "*" || r.department === selected) &&
      [r.code, r.name, r.reference, r.department, r.collector]
        .join(" ")
        .toLowerCase()
        .includes(query),
  );
  const dirty = data.rows.filter((row) => edits[row.id]);
  const invalid = dirty.find((r) => issue(r, edits[r.id]!));
  const completed = data.rows.filter((r) => r.saved).length;
  function edit(r: Indicator, field: keyof Values, text: string) {
    setMessage("");
    setError("");
    setEdits((previous) => {
      const initial = empty(r);
      const value = { ...(previous[r.id] ?? initial), [field]: text };
      const next = { ...previous, [r.id]: value };
      if (
        initial.numerator === value.numerator &&
        initial.denominator === value.denominator
      )
        delete next[r.id];
      return next;
    });
  }
  function changeMonth(value: string) {
    if (!/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(value) || value === month) return;
    if (
      changed &&
      !window.confirm("Discard unsaved entries for " + month + "?")
    )
      return;
    setEdits({});
    setMessage("");
    setError("");
    setMonth(value);
  }
  async function save() {
    if (!changed || saving || !canWrite) return;
    if (invalid) {
      setSearch("");
      setDepartment(invalid.department);
      setError(invalid.code + " · " + issue(invalid, edits[invalid.id]!));
      return;
    }
    setSaving(true);
    setError("");
    try {
      await apiRequest("/kpi-monthly", {
        method: "PUT",
        body: JSON.stringify({
          month,
          rows: dirty.map((r) => ({
            configurationId: r.id,
            version: r.saved?.version ?? 0,
            ...edits[r.id],
          })),
        }),
      });
      setMessage(
        "Saved " +
          changed +
          (changed === 1 ? " indicator" : " indicators") +
          " for " +
          month +
          ".",
      );
      setEdits({});
      setRevision((n) => n + 1);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save. Retry.");
    } finally {
      setSaving(false);
    }
  }
  return (
    <div className="page monthly">
      <PageHeader
        section="KPI Management"
        title="Monthly KPI entry"
        description="Choose a reporting month and department. Enter aggregate values, then save. Saved values remain available for review and correction. Submit approved-target actuals separately."
        actions={
          <>
            <button
              className="btn btn-secondary"
              onClick={() => {
                setSearch("");
                setIndex(!index);
              }}
            >
              <BookOpen size={16} />
              {index
                ? "Monthly entry"
                : "Source index (" + data.index.length + ")"}
            </button>
            <Link className="btn btn-secondary" to="?mode=targets">
              Target entry
            </Link>
          </>
        }
      />
      <section className="monthly-overview">
        <div>
          <strong>
            {data.framework.name} · Edition {data.framework.version}
          </strong>
          <p>
            {departments.length} departments · {data.rows.length} indicators ·
            Aggregate values only. Do not enter patient information.
          </p>
        </div>
        <div>
          <b>
            {completed} / {data.rows.length} saved
          </b>
          <progress value={completed} max={data.rows.length || 1} />
        </div>
      </section>
      <div className="monthly-note">
        Source references from {data.source} await Edition 6 verification.{" "}
        {index
          ? "This is the original summary list. Its scope differs from the departmental tables."
          : "Monthly collection does not submit an approved-target actual. Enter time totals in minutes unless shown in days."}
      </div>
      <div className="monthly-tools">
        {!index && (
          <>
            <label>
              Reporting month
              <input
                className="control"
                type="month"
                value={month}
                disabled={saving}
                onChange={(e) => changeMonth(e.target.value)}
              />
            </label>
            {data.months.length > 0 && (
              <label>
                Saved months
                <select
                  className="control"
                  disabled={saving}
                  value=""
                  onChange={(e) => changeMonth(e.target.value)}
                >
                  <option value="">Open month</option>
                  {data.months.map((m) => (
                    <option key={m}>{m}</option>
                  ))}
                </select>
              </label>
            )}
            <label>
              Department
              <select
                className="control"
                value={selected}
                onChange={(e) => {
                  setDepartment(e.target.value);
                  setSearch("");
                }}
              >
                <option value="*">All departments ({data.rows.length})</option>
                {departments.map((d) => (
                  <option key={d} value={d}>
                    {d} ({data.rows.filter((r) => r.department === d).length})
                  </option>
                ))}
              </select>
            </label>
          </>
        )}
        <label>
          Search
          <input
            type="search"
            className="control"
            placeholder={
              index ? "Search the source index" : "Name, code or CQI reference"
            }
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </label>
      </div>
      {index ? (
        <div className="monthly-list">
          {data.index
            .filter((item) =>
              [item.number, item.name, item.topic, item.category]
                .join(" ")
                .toLowerCase()
                .includes(query),
            )
            .map((item) => (
              <article key={item.number}>
                <small>
                  {item.category} · {item.topic}
                </small>
                <h3>
                  {item.number}. {item.name}
                </h3>
              </article>
            ))}
        </div>
      ) : (
        <>
          <div className="monthly-actions">
            <div>
              <strong>{rows.length} shown</strong> · {changed} unsaved across
              all departments
              {message && <div role="status">{message}</div>}
              {error && <div role="alert">{error}</div>}
            </div>
            {canWrite ? (
              <div className="button-row">
                {changed > 0 && (
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={saving}
                    onClick={() => {
                      if (window.confirm("Discard all unsaved changes?")) {
                        setEdits({});
                        setError("");
                      }
                    }}
                  >
                    Discard
                  </button>
                )}
                <button
                  className="btn btn-primary"
                  disabled={!changed || saving}
                  onClick={save}
                >
                  <Save size={16} />
                  {saving ? "Saving…" : "Save month"}
                </button>
              </div>
            ) : (
              <strong>Read only</strong>
            )}
          </div>
          <div className="monthly-list">
            {!rows.length && (
              <article>
                No indicators match. Try another department or search.
              </article>
            )}
            {rows.map((r) => {
              const v = edits[r.id] ?? empty(r);
              const warning = edits[r.id] ? issue(r, v) : "";
              return (
                <article key={r.id} className="monthly-row" data-code={r.code}>
                  <div className="monthly-heading">
                    <span>
                      {r.code} · {r.reference}
                    </span>
                    {edits[r.id] ? (
                      <b>Unsaved</b>
                    ) : r.saved ? (
                      <small>
                        <CheckCircle2 size={14} /> Saved by{" "}
                        {r.saved.updatedBy.fullName} ·{" "}
                        {new Date(r.saved.updatedAt).toLocaleString()}
                      </small>
                    ) : (
                      <small>Awaiting entry</small>
                    )}
                  </div>
                  <h3>{r.name}</h3>
                  <p>
                    {r.department} · Monthly · {r.unit} · Owner {r.owner}
                    {r.collector && " · Collected by " + r.collector}
                  </p>
                  {r.details && (
                    <details>
                      <summary>Collection details</summary>
                      <p>{r.details}</p>
                    </details>
                  )}
                  {r.review && (
                    <div className="monthly-review">
                      <strong>Check source</strong> · {r.review}
                    </div>
                  )}
                  <div className="monthly-inputs">
                    {(["numerator", "denominator"] as const).map((field, i) =>
                      r.formula === "COUNT" && i === 1 ? null : (
                        <label key={field}>
                          <strong>
                            {i === 0
                              ? r.formula === "COUNT"
                                ? "Count (A)"
                                : "Numerator (A)"
                              : "Denominator (B)"}
                          </strong>
                          <span>{r[field]}</span>
                          <input
                            aria-label={r.code + " " + field}
                            className="control"
                            disabled={!canWrite || saving}
                            inputMode="decimal"
                            maxLength={17}
                            value={v[field] ?? ""}
                            placeholder="Enter value"
                            onChange={(e) => edit(r, field, e.target.value)}
                          />
                        </label>
                      ),
                    )}
                    <div className="monthly-result">
                      <span>{formulas[r.formula]}</span>
                      <output>
                        {!edits[r.id] && r.saved
                          ? r.saved.result
                          : preview(r, v)}
                      </output>
                      <small>{r.unit}</small>
                    </div>
                  </div>
                  {warning && <div role="alert">{warning}</div>}
                </article>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
