import { apiRequest } from "./apiClient";

export type ConnectedRecordEntityType =
  | "KPI_DEFINITION"
  | "KPI_CONFIGURATION"
  | "KPI_TARGET"
  | "KPI_ACTUAL"
  | "FRAMEWORK"
  | "FRAMEWORK_RULE"
  | "POLICY"
  | "POLICY_VERSION"
  | "CONTROL"
  | "CHECKPOINT"
  | "EVIDENCE"
  | "RISK"
  | "GAP"
  | "CAPA";

export type ConnectedRecordNodeType =
  | ConnectedRecordEntityType
  | "GROUP"
  | "DECLARED_FRAMEWORK"
  | "APPROVAL"
  | "REVISION"
  | "REVIEW"
  | "TREATMENT"
  | "TASK"
  | "IMPORT_PROVENANCE"
  | "AUDIT_SCHEDULE";

export type ConnectedRecordBadgeTone =
  | "green"
  | "amber"
  | "red"
  | "blue"
  | "purple"
  | "grey";

export interface ConnectedRecordNode {
  key: string;
  entityType: ConnectedRecordNodeType;
  entityId: string | null;
  code: string | null;
  title: string;
  subtitle: string | null;
  status: string | null;
  badgeTone: ConnectedRecordBadgeTone;
  relationship: string | null;
  route: string | null;
  sharedRef?: boolean;
  cycleRef?: boolean;
  defaultExpanded?: boolean;
  count?: number;
  emptyMessage?: string | null;
  restricted?: boolean;
  children: ConnectedRecordNode[];
}

export interface ConnectedRecordVersionOption {
  id: string;
  label: string;
  status: string;
  isCurrentApproved: boolean;
}

export interface ConnectedRecordsRedactedBranch {
  branch: string;
  requiredPermission: string;
}

export interface ConnectedRecordsResponse {
  root: ConnectedRecordNode;
  availablePeriods: string[];
  selectedPeriod: string | null;
  availableVersions: ConnectedRecordVersionOption[];
  selectedVersionId: string | null;
  summary: {
    uniqueCounts: Record<string, number | null>;
    sharedRecordCount: number;
    declaredUnmappedCount: number;
  };
  meta: {
    redactedBranches: ConnectedRecordsRedactedBranch[];
  };
}

export interface ConnectedRecordsQueryOptions {
  period?: string;
  policyVersionId?: string;
  includeInactive?: boolean;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isNode = (value: unknown): value is ConnectedRecordNode =>
  isObject(value) &&
  typeof value.key === "string" &&
  typeof value.title === "string" &&
  Array.isArray(value.children) &&
  value.children.every(isNode);

/**
 * Detail pages render this panel beside the record itself, so an unexpected
 * response must fail as a load error, which the panel can hide, rather than
 * throw while rendering and take the whole page down.
 */
const isConnectedRecordsResponse = (
  value: unknown,
): value is ConnectedRecordsResponse =>
  isObject(value) &&
  isNode(value.root) &&
  Array.isArray(value.availablePeriods) &&
  Array.isArray(value.availableVersions) &&
  isObject(value.summary) &&
  isObject(value.summary.uniqueCounts) &&
  typeof value.summary.sharedRecordCount === "number" &&
  typeof value.summary.declaredUnmappedCount === "number" &&
  isObject(value.meta) &&
  Array.isArray(value.meta.redactedBranches);

export const connectedRecordsApi = {
  async get(
    entityType: ConnectedRecordEntityType,
    entityId: string,
    options: ConnectedRecordsQueryOptions = {},
  ): Promise<ConnectedRecordsResponse> {
    const params = new URLSearchParams();
    if (options.period) params.set("period", options.period);
    if (options.policyVersionId) {
      params.set("policyVersionId", options.policyVersionId);
    }
    if (options.includeInactive) params.set("includeInactive", "true");
    const qs = params.toString();
    const response = await apiRequest<unknown>(
      `/connected-records/${encodeURIComponent(entityType)}/${encodeURIComponent(entityId)}${qs ? `?${qs}` : ""}`,
    );
    if (!isConnectedRecordsResponse(response.data)) {
      throw new Error("Connected records could not be loaded.");
    }
    return response.data;
  },
};
