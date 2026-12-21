import { describe, expect, it } from "vitest";
import { finalizeConnectedTree } from "../src/modules/connected-records/service.js";
import type {
  ConnectedRecordNode,
  ConnectedRecordsRedactedBranch,
} from "../src/modules/connected-records/types.js";

const leaf = (
  key: string,
  entityType: ConnectedRecordNode["entityType"],
  entityId: string | null,
  title: string,
  children: ConnectedRecordNode[] = [],
): ConnectedRecordNode => ({
  key,
  entityType,
  entityId,
  code: null,
  title,
  subtitle: null,
  status: "ACTIVE",
  badgeTone: "green",
  relationship: "linked",
  route: null,
  children,
});

describe("finalizeConnectedTree", () => {
  it("deduplicates shared records across sibling branches and marks sharedRef without double-counting", () => {
    const root: ConnectedRecordNode = {
      key: "root:KPI_DEFINITION:kpi-1",
      entityType: "KPI_DEFINITION",
      entityId: "kpi-1",
      code: "KPI-01",
      title: "Sample KPI",
      subtitle: null,
      status: "ACTIVE",
      badgeTone: "green",
      relationship: null,
      route: "/kpi/definitions/kpi-1",
      children: [
        leaf("grp:fw", "GROUP", null, "Frameworks", [
          leaf("fw:a", "FRAMEWORK", "fw-a", "ISO 27001", [
            leaf("ctrl:1", "CONTROL", "ctrl-1", "Control 1", [
              leaf("ev:a:shared", "EVIDENCE", "ev-shared", "Shared Evidence"),
            ]),
          ]),
          leaf("fw:b", "FRAMEWORK", "fw-b", "SOC 2", [
            leaf("ctrl:2", "CONTROL", "ctrl-2", "Control 2", [
              leaf("ev:b:shared", "EVIDENCE", "ev-shared", "Shared Evidence"),
            ]),
          ]),
          leaf("decl:c", "DECLARED_FRAMEWORK", null, "NIST CSF (declared)"),
        ]),
        leaf("grp:ev", "GROUP", null, "Supporting Evidence", [
          leaf("ev:top:shared", "EVIDENCE", "ev-shared", "Shared Evidence"),
        ]),
      ],
    };

    const summary = finalizeConnectedTree(root, []);

    expect(summary.uniqueCounts.FRAMEWORK).toBe(2);
    expect(summary.uniqueCounts.CONTROL).toBe(2);
    expect(summary.uniqueCounts.EVIDENCE).toBe(1);
    expect(summary.sharedRecordCount).toBe(1);
    expect(summary.declaredUnmappedCount).toBe(1);

    const fwAEv = root.children[0]!.children[0]!.children[0]!.children[0]!;
    const fwBEv = root.children[0]!.children[1]!.children[0]!.children[0]!;
    const topEv = root.children[1]!.children[0]!;
    expect(fwAEv.sharedRef).toBe(true);
    expect(fwBEv.sharedRef).toBe(true);
    expect(topEv.sharedRef).toBe(true);
  });

  it("halts ancestor cycles and marks cycleRef without infinite traversal", () => {
    const root: ConnectedRecordNode = leaf(
      "root:ctrl-1",
      "CONTROL",
      "ctrl-1",
      "Control 1",
      [
        leaf("chk:1", "CHECKPOINT", "chk-1", "Checkpoint 1", [
          leaf("loop:ctrl-1", "CONTROL", "ctrl-1", "Control 1 (loop)", [
            leaf("should-be-pruned", "EVIDENCE", "ev-99", "Unreachable"),
          ]),
        ]),
      ],
    );

    const summary = finalizeConnectedTree(root, []);
    const loopNode = root.children[0]!.children[0]!;
    expect(loopNode.cycleRef).toBe(true);
    expect(loopNode.children).toEqual([]);
    expect(summary.uniqueCounts.EVIDENCE).toBeUndefined();
  });

  it("marks redacted branches as null in uniqueCounts without leaking zeroes", () => {
    const root: ConnectedRecordNode = leaf(
      "root:kpi-2",
      "KPI_DEFINITION",
      "kpi-2",
      "KPI 2",
      [],
    );
    const redacted: ConnectedRecordsRedactedBranch[] = [
      { branch: "EVIDENCE", requiredPermission: "evidence:read" },
      { branch: "RISK", requiredPermission: "risk:read" },
    ];

    const summary = finalizeConnectedTree(root, redacted);
    expect(summary.uniqueCounts.EVIDENCE).toBeNull();
    expect(summary.uniqueCounts.RISK).toBeNull();
    expect(summary.sharedRecordCount).toBe(0);
    expect(summary.declaredUnmappedCount).toBe(0);
  });
});
