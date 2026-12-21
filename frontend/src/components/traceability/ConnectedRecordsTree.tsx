import {
  AlertTriangle,
  Archive,
  BookOpenCheck,
  CalendarClock,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleGauge,
  ClipboardCheck,
  FileSpreadsheet,
  GitBranch,
  Landmark,
  ListChecks,
  Lock,
  Shield,
  ShieldAlert,
  Target,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { Badge } from "../feedback/Badge";
import { useTenant } from "../../context/TenantContext";
import { useAuth } from "../../context/AuthContext";
import {
  connectedRecordsApi,
  type ConnectedRecordEntityType,
  type ConnectedRecordNode,
  type ConnectedRecordNodeType,
  type ConnectedRecordsQueryOptions,
  type ConnectedRecordsResponse,
} from "../../services/connectedRecordsApi";

const ENTITY_META: Record<
  ConnectedRecordNodeType,
  { label: string; icon: LucideIcon }
> = {
  GROUP: { label: "Branch", icon: GitBranch },
  KPI_DEFINITION: { label: "KPI", icon: CircleGauge },
  KPI_CONFIGURATION: { label: "Configuration", icon: CircleGauge },
  KPI_TARGET: { label: "Target", icon: Target },
  KPI_ACTUAL: { label: "Actual", icon: Target },
  FRAMEWORK: { label: "Framework", icon: Landmark },
  FRAMEWORK_RULE: { label: "Rule", icon: ListChecks },
  DECLARED_FRAMEWORK: { label: "Declared", icon: Landmark },
  POLICY: { label: "Policy", icon: BookOpenCheck },
  POLICY_VERSION: { label: "Policy Version", icon: BookOpenCheck },
  CONTROL: { label: "Control", icon: Shield },
  CHECKPOINT: { label: "Checkpoint", icon: ClipboardCheck },
  EVIDENCE: { label: "Evidence", icon: Archive },
  RISK: { label: "Risk", icon: ShieldAlert },
  GAP: { label: "Gap", icon: AlertTriangle },
  CAPA: { label: "CAPA", icon: Wrench },
  APPROVAL: { label: "Approval", icon: CheckCircle2 },
  REVISION: { label: "Revision", icon: CheckCircle2 },
  REVIEW: { label: "Review", icon: CheckCircle2 },
  TREATMENT: { label: "Treatment", icon: Wrench },
  TASK: { label: "Task", icon: ClipboardCheck },
  IMPORT_PROVENANCE: { label: "Import", icon: FileSpreadsheet },
  AUDIT_SCHEDULE: { label: "Audit", icon: CalendarClock },
};

const SUMMARY_LABELS: Array<{ key: string; label: string }> = [
  { key: "FRAMEWORK", label: "Frameworks" },
  { key: "FRAMEWORK_RULE", label: "Rules" },
  { key: "POLICY", label: "Policies" },
  { key: "CONTROL", label: "Controls" },
  { key: "CHECKPOINT", label: "Checkpoints" },
  { key: "EVIDENCE", label: "Evidence" },
  { key: "KPI_ACTUAL", label: "KPI Actuals" },
  { key: "RISK", label: "Risks" },
  { key: "GAP", label: "Gaps" },
  { key: "CAPA", label: "CAPAs" },
];

const collectDefaultExpanded = (
  node: ConnectedRecordNode,
  out: Set<string>,
  depth = 0,
) => {
  if (depth === 0 || node.defaultExpanded) {
    out.add(node.key);
  }
  for (const child of node.children) {
    collectDefaultExpanded(child, out, depth + 1);
  }
};

const collectExpandableKeys = (node: ConnectedRecordNode, out: Set<string>) => {
  if (node.children.length > 0 || node.emptyMessage) {
    out.add(node.key);
  }
  for (const child of node.children) {
    collectExpandableKeys(child, out);
  }
};

export interface ConnectedRecordsTreeProps {
  /** Preloaded tree (used by KPI Mapping page which also manages period URL state). */
  data?: ConnectedRecordsResponse | null;
  /** Or fetch directly inside the panel when mounted on a detail page. */
  entityType?: ConnectedRecordEntityType;
  entityId?: string;
  queryOptions?: ConnectedRecordsQueryOptions;
  /** Heading for the section card. */
  title?: string;
  description?: string;
  /** Optional header controls (e.g., period or version selectors). */
  controls?: React.ReactNode;
  /** Optional reload counter from parent. */
  refreshKey?: number;
  /** When mounted on detail pages, gracefully hide/render fallback on error so mocked views stay clean. */
  quietOnError?: boolean;
  /** Optional test ID override (defaults to `connected-records-tree`). */
  testId?: string;
}

export function ConnectedRecordsTree({
  data: preloadedData,
  entityType,
  entityId,
  queryOptions,
  title = "Connected Records",
  description = "Governed relationships traced directly from persisted records.",
  controls,
  refreshKey = 0,
  quietOnError = false,
  testId = "connected-records-tree",
}: ConnectedRecordsTreeProps) {
  const { user } = useAuth();
  const { contextVersion } = useTenant();
  const [fetchedData, setFetchedData] =
    useState<ConnectedRecordsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const period = queryOptions?.period;
  const policyVersionId = queryOptions?.policyVersionId;
  const includeInactive = queryOptions?.includeInactive;

  useEffect(() => {
    if (preloadedData !== undefined) return;
    if (!entityType || !entityId) return;
    let active = true;
    setLoading(true);
    setError(null);
    connectedRecordsApi
      .get(entityType, entityId, { period, policyVersionId, includeInactive })
      .then((result) => {
        if (!active) return;
        setFetchedData(result);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (!active) return;
        setFetchedData(null);
        setError(
          err instanceof Error
            ? err.message
            : "Connected records could not be loaded.",
        );
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [
    preloadedData,
    entityType,
    entityId,
    period,
    policyVersionId,
    includeInactive,
    contextVersion,
    user?.activeCompany.id,
    refreshKey,
  ]);

  const tree = preloadedData !== undefined ? preloadedData : fetchedData;
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    if (!tree) return;
    const next = new Set<string>();
    collectDefaultExpanded(tree.root, next);
    setExpanded(next);
  }, [tree]);

  const toggleKey = useCallback((key: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const expandAll = useCallback(() => {
    if (!tree) return;
    const all = new Set<string>();
    collectExpandableKeys(tree.root, all);
    setExpanded(all);
  }, [tree]);

  const collapseAll = useCallback(() => {
    if (!tree) return;
    setExpanded(new Set([tree.root.key]));
  }, [tree]);

  const summaryChips = useMemo(() => {
    if (!tree) return [];
    return SUMMARY_LABELS.filter(
      ({ key }) =>
        tree.summary.uniqueCounts[key] !== undefined &&
        tree.summary.uniqueCounts[key] !== null &&
        (tree.summary.uniqueCounts[key] ?? 0) > 0,
    ).map(({ key, label }) => ({
      key,
      label,
      count: tree.summary.uniqueCounts[key] as number,
    }));
  }, [tree]);

  if (loading && !tree) {
    return (
      <section className="card connected-tree-card" data-testid={testId}>
        <header className="card-head">
          <div>
            <h2>{title}</h2>
            <p>{description}</p>
          </div>
        </header>
        <div className="card-pad">
          <p className="muted">Loading connected records…</p>
        </div>
      </section>
    );
  }

  if (error && !tree) {
    if (quietOnError) return null;
    return (
      <section className="card connected-tree-card" data-testid={testId}>
        <header className="card-head">
          <div>
            <h2>{title}</h2>
            <p>{description}</p>
          </div>
        </header>
        <div className="card-pad">
          <div className="banner warning" role="alert">
            {error}
          </div>
        </div>
      </section>
    );
  }

  if (!tree) return null;

  return (
    <section className="card connected-tree-card" data-testid={testId}>
      <header className="card-head connected-tree-head">
        <div>
          <h2>{title}</h2>
          <p>{description}</p>
        </div>
        <div className="connected-tree-actions">
          {controls}
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={expandAll}
          >
            Expand all
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={collapseAll}
          >
            Collapse all
          </button>
        </div>
      </header>

      <div className="connected-tree-summary" data-testid={`${testId}-summary`}>
        {summaryChips.map((chip) => (
          <span className="connected-summary-pill" key={chip.key}>
            <strong>{chip.count}</strong> {chip.label}
          </span>
        ))}
        {tree.summary.sharedRecordCount > 0 ? (
          <span
            className="connected-summary-pill tone-blue"
            title="Shared records appear under every branch they support and are counted once in totals."
          >
            <strong>{tree.summary.sharedRecordCount}</strong> shared (counted once)
          </span>
        ) : null}
        {tree.summary.declaredUnmappedCount > 0 ? (
          <span className="connected-summary-pill tone-amber">
            <strong>{tree.summary.declaredUnmappedCount}</strong> declared, not mapped
          </span>
        ) : null}
        {tree.meta.redactedBranches.length > 0 ? (
          <span className="connected-summary-pill tone-grey">
            <Lock size={12} aria-hidden /> {tree.meta.redactedBranches.length}{" "}
            restricted branch
            {tree.meta.redactedBranches.length === 1 ? "" : "es"}
          </span>
        ) : null}
      </div>

      <div className="connected-tree-body">
        <div className="connected-tree-root-banner">
          <div className="connected-tree-root-copy">
            <span className="connected-node-kind">
              {ENTITY_META[tree.root.entityType]?.label ?? tree.root.entityType}
            </span>
            {tree.root.code ? (
              <span className="mono connected-node-code">{tree.root.code}</span>
            ) : null}
            <strong>{tree.root.title}</strong>
            {tree.root.subtitle ? (
              <span className="connected-node-sub">{tree.root.subtitle}</span>
            ) : null}
          </div>
          {tree.root.status ? (
            <Badge tone={tree.root.badgeTone}>{tree.root.status}</Badge>
          ) : null}
        </div>

        <ul
          className="connected-tree-list connected-tree-root-list"
          role="tree"
          aria-label={`${title} for ${tree.root.title}`}
        >
          {tree.root.children.map((branch) => (
            <TreeItem
              key={branch.key}
              node={branch}
              depth={1}
              expanded={expanded}
              onToggle={toggleKey}
            />
          ))}
        </ul>
      </div>
    </section>
  );
}

function TreeItem({
  node,
  depth,
  expanded,
  onToggle,
}: {
  node: ConnectedRecordNode;
  depth: number;
  expanded: Set<string>;
  onToggle: (key: string) => void;
}) {
  const hasChildren = node.children.length > 0;
  const hasExpandableBody = hasChildren || Boolean(node.emptyMessage);
  const isExpanded = expanded.has(node.key);
  const meta = ENTITY_META[node.entityType] ?? {
    label: node.entityType,
    icon: GitBranch,
  };
  const Icon = node.restricted ? Lock : meta.icon;
  const isGroup = node.entityType === "GROUP";

  return (
    <li
      className={`connected-tree-item${isGroup ? " is-group" : ""}${node.restricted ? " is-restricted" : ""}`}
      role="treeitem"
      aria-expanded={hasExpandableBody ? isExpanded : undefined}
      aria-level={depth}
      data-node-key={node.key}
      data-entity-type={node.entityType}
    >
      <div className="connected-tree-row">
        {hasExpandableBody ? (
          <button
            type="button"
            className="connected-tree-chevron"
            aria-label={`${isExpanded ? "Collapse" : "Expand"} ${node.title}`}
            aria-expanded={isExpanded}
            onClick={() => onToggle(node.key)}
          >
            {isExpanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
          </button>
        ) : (
          <span className="connected-tree-chevron-spacer" aria-hidden />
        )}

        <span
          className={`connected-node-icon tone-${node.restricted ? "grey" : node.badgeTone}`}
          aria-hidden
        >
          <Icon size={14} />
        </span>

        <div className="connected-node-main">
          <div className="connected-node-line">
            {node.relationship ? (
              <span className="connected-edge-label">{node.relationship}</span>
            ) : null}

            {!isGroup ? (
              <span className="connected-node-kind">{meta.label}</span>
            ) : null}

            {node.code ? (
              <span className="mono connected-node-code">{node.code}</span>
            ) : null}

            {node.route ? (
              <Link className="connected-node-link" to={node.route}>
                {node.title}
              </Link>
            ) : (
              <span className={isGroup ? "connected-group-title" : "connected-node-title"}>
                {node.title}
              </span>
            )}

            {isGroup && typeof node.count === "number" ? (
              <span className="connected-count-pill">{node.count}</span>
            ) : null}

            {node.status ? (
              <Badge tone={node.badgeTone}>{node.status}</Badge>
            ) : null}

            {node.sharedRef ? (
              <Badge tone="blue">Shared</Badge>
            ) : null}

            {node.cycleRef ? (
              <Badge tone="grey">Cycle ref</Badge>
            ) : null}
          </div>

          {node.subtitle ? (
            <div className="connected-node-sub">{node.subtitle}</div>
          ) : null}
        </div>
      </div>

      {hasExpandableBody && isExpanded ? (
        hasChildren ? (
          <ul className="connected-tree-list" role="group">
            {node.children.map((child) => (
              <TreeItem
                key={child.key}
                node={child}
                depth={depth + 1}
                expanded={expanded}
                onToggle={onToggle}
              />
            ))}
          </ul>
        ) : node.emptyMessage ? (
          <p className="connected-tree-empty">{node.emptyMessage}</p>
        ) : null
      ) : null}
    </li>
  );
}
