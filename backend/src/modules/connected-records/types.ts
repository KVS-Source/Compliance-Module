export const CONNECTED_RECORD_ENTITY_TYPES = [
  "KPI_DEFINITION",
  "KPI_CONFIGURATION",
  "KPI_TARGET",
  "KPI_ACTUAL",
  "FRAMEWORK",
  "FRAMEWORK_RULE",
  "POLICY",
  "POLICY_VERSION",
  "CONTROL",
  "CHECKPOINT",
  "EVIDENCE",
  "RISK",
  "GAP",
  "CAPA",
] as const;

export type ConnectedRecordEntityType =
  (typeof CONNECTED_RECORD_ENTITY_TYPES)[number];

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
  "green" | "amber" | "red" | "blue" | "purple" | "grey";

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
