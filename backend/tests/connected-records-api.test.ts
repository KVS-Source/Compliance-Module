import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import type { PrismaClient } from "@prisma/client";
import type {
  ConnectedRecordNode,
  ConnectedRecordsResponse,
} from "../src/modules/connected-records/types.js";

if (
  process.env.INTEGRATION_TEST_RUNNER !== "isolated-postgres" ||
  !process.env.DATABASE_URL_TEST ||
  process.env.DATABASE_URL !== process.env.DATABASE_URL_TEST ||
  process.env.NODE_ENV !== "test"
) {
  throw new Error(
    "Integration tests must run through the isolated test-database runner",
  );
}

const findNode = (
  node: ConnectedRecordNode,
  predicate: (n: ConnectedRecordNode) => boolean,
): ConnectedRecordNode | null => {
  if (predicate(node)) return node;
  for (const child of node.children) {
    const found = findNode(child, predicate);
    if (found) return found;
  }
  return null;
};

const collectNodes = (
  node: ConnectedRecordNode,
  predicate: (n: ConnectedRecordNode) => boolean,
  out: ConnectedRecordNode[] = [],
): ConnectedRecordNode[] => {
  if (predicate(node)) out.push(node);
  for (const child of node.children) {
    collectNodes(child, predicate, out);
  }
  return out;
};

describe("connected records tree API", () => {
  let app: Express;
  let prisma: PrismaClient;
  const tag = randomUUID().slice(0, 8).toUpperCase();

  let adminToken: string;
  let readerToken: string;
  let companyTwoAdminToken: string;
  let companyOneId: string;
  let adminUserId: string;

  // Synthetic Connected Records graph fixtures
  let fwA: { id: string; code: string };
  let fwB: { id: string; code: string };
  let fwDeclaredOnly: { id: string; code: string };
  let ruleA: { id: string; code: string };
  let ruleB: { id: string; code: string };
  let ctrlA: { id: string; code: string };
  let ctrlB: { id: string; code: string };
  let checkpointA: { id: string; code: string };
  let gapA: { id: string; code: string };
  let capaA: { id: string; code: string };
  let sharedEvidence: { id: string; code: string };
  let closureEvidence: { id: string; code: string };
  let policy: { id: string; code: string };
  let policyVersion1: { id: string };
  let policyVersion2: { id: string };
  let kpiMultiFw: { id: string; code: string };
  let kpiUnmapped: { id: string; code: string };
  let kpiOutsideRecent: { id: string; code: string };
  let riskId: string;

  const login = async (email: string, password: string) => {
    const response = await request(app)
      .post("/api/v1/auth/login")
      .send({ email, password })
      .expect(200);
    return response.body.data as {
      accessToken: string;
      user: { id: string; companies: Array<{ id: string; code: string }> };
    };
  };

  beforeAll(async () => {
    ({ app } = await import("../src/app.js"));
    ({ prisma } = await import("../src/config/prisma.js"));

    const admin = await login("admin001@example.test", "Admin001!Secure");
    adminToken = admin.accessToken;
    adminUserId = admin.user.id;
    companyOneId = (
      await prisma.tenant.findUniqueOrThrow({ where: { code: "COM-001" } })
    ).id;
    const companyTwoId = (
      await prisma.tenant.findUniqueOrThrow({ where: { code: "COM-002" } })
    ).id;

    companyTwoAdminToken = (
      await request(app)
        .post("/api/v1/auth/tenant-context")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ companyId: companyTwoId })
        .expect(200)
    ).body.data.accessToken as string;

    const reader = await login("user001@example.test", "User001!Secure");
    readerToken = reader.accessToken;
    const readerUserId = reader.user.id;

    // 1. Frameworks (2 mapped + 1 workbook-only declared)
    fwA = await prisma.framework.create({
      data: {
        code: `CR-FWA-${tag}`,
        name: `ISO Privacy ${tag}`,
        version: "2024",
        status: "ACTIVE",
        scopeStatus: "Certified",
      },
      select: { id: true, code: true },
    });
    fwB = await prisma.framework.create({
      data: {
        code: `CR-FWB-${tag}`,
        name: `SOC Security ${tag}`,
        version: "2024",
        status: "ACTIVE",
        scopeStatus: "Certified",
      },
      select: { id: true, code: true },
    });
    fwDeclaredOnly = await prisma.framework.create({
      data: {
        code: `CR-FWD-${tag}`,
        name: `NIST Declared Only ${tag}`,
        version: "2.0",
        status: "ACTIVE",
        scopeStatus: "Aligned",
      },
      select: { id: true, code: true },
    });

    ruleA = await prisma.frameworkRule.create({
      data: {
        frameworkId: fwA.id,
        code: `R-A1-${tag}`,
        title: "Access review clause",
        clauseRef: "A.5.15",
        status: "ACTIVE",
        isSample: false,
      },
      select: { id: true, code: true },
    });
    ruleB = await prisma.frameworkRule.create({
      data: {
        frameworkId: fwB.id,
        code: `R-B1-${tag}`,
        title: "Logical access monitoring",
        clauseRef: "CC6.1",
        status: "ACTIVE",
        isSample: false,
      },
      select: { id: true, code: true },
    });

    // 2. Policy with two versions (verify version boundary)
    policy = await prisma.policy.create({
      data: {
        tenantId: companyOneId,
        code: `POL-CR-${tag}`,
        title: "Connected Access Policy",
        ownerId: adminUserId,
        createdById: adminUserId,
        updatedById: adminUserId,
      },
      select: { id: true, code: true },
    });
    policyVersion1 = await prisma.policyVersion.create({
      data: {
        tenantId: companyOneId,
        policyId: policy.id,
        sequence: 1,
        versionMajor: 1,
        versionMinor: 0,
        content: "Version 1 content",
        status: "DRAFT",
        createdById: adminUserId,
        updatedById: adminUserId,
      },
      select: { id: true },
    });
    policyVersion2 = await prisma.policyVersion.create({
      data: {
        tenantId: companyOneId,
        policyId: policy.id,
        sequence: 2,
        versionMajor: 2,
        versionMinor: 0,
        content: "Version 2 content",
        status: "DRAFT",
        createdById: adminUserId,
        updatedById: adminUserId,
      },
      select: { id: true },
    });
    await prisma.policyFramework.create({
      data: {
        tenantId: companyOneId,
        policyId: policy.id,
        policyVersionId: policyVersion2.id,
        frameworkId: fwA.id,
        isActive: true,
        createdById: adminUserId,
        updatedById: adminUserId,
      },
    });

    // 3. Controls & framework/rule mappings
    ctrlA = await prisma.control.create({
      data: {
        tenantId: companyOneId,
        code: `CTRL-A-${tag}`,
        title: "Quarterly Privileged Access Review",
        objective: "Verify privileged access every quarter",
        controlType: "DETECTIVE",
        frequency: "QUARTERLY",
        verificationMethod: "Review logs",
        implementationStatus: "IMPLEMENTED",
        ownerId: adminUserId,
        createdById: adminUserId,
        updatedById: adminUserId,
      },
      select: { id: true, code: true },
    });
    ctrlB = await prisma.control.create({
      data: {
        tenantId: companyOneId,
        code: `CTRL-B-${tag}`,
        title: "MFA Enforcement Monitoring",
        objective: "Ensure MFA is active for all accounts",
        controlType: "PREVENTIVE",
        frequency: "MONTHLY",
        verificationMethod: "Automated audit",
        implementationStatus: "IMPLEMENTED",
        ownerId: adminUserId,
        createdById: adminUserId,
        updatedById: adminUserId,
      },
      select: { id: true, code: true },
    });

    await prisma.controlPolicyVersion.create({
      data: {
        tenantId: companyOneId,
        controlId: ctrlA.id,
        policyId: policy.id,
        policyVersionId: policyVersion2.id,
        isActive: true,
        createdById: adminUserId,
        updatedById: adminUserId,
      },
    });
    await prisma.controlFramework.create({
      data: {
        tenantId: companyOneId,
        controlId: ctrlA.id,
        frameworkId: fwA.id,
        isActive: true,
        createdById: adminUserId,
        updatedById: adminUserId,
      },
    });
    await prisma.ruleControl.create({
      data: {
        tenantId: companyOneId,
        controlId: ctrlA.id,
        frameworkId: fwA.id,
        frameworkRuleId: ruleA.id,
        isActive: true,
        createdById: adminUserId,
        updatedById: adminUserId,
      },
    });
    await prisma.controlFramework.create({
      data: {
        tenantId: companyOneId,
        controlId: ctrlB.id,
        frameworkId: fwB.id,
        isActive: true,
        createdById: adminUserId,
        updatedById: adminUserId,
      },
    });
    await prisma.ruleControl.create({
      data: {
        tenantId: companyOneId,
        controlId: ctrlB.id,
        frameworkId: fwB.id,
        frameworkRuleId: ruleB.id,
        isActive: true,
        createdById: adminUserId,
        updatedById: adminUserId,
      },
    });

    // 4. Checkpoint -> Gap -> CAPA -> Closure Evidence
    checkpointA = await prisma.checkpoint.create({
      data: {
        tenantId: companyOneId,
        controlId: ctrlA.id,
        code: `CHK-A-${tag}`,
        title: "Verify Q3 admin roster",
        verificationFrequency: "QUARTERLY",
        expectedResult: "Zero orphaned admin accounts",
        ownerId: adminUserId,
        createdById: adminUserId,
        updatedById: adminUserId,
      },
      select: { id: true, code: true },
    });
    gapA = await prisma.gap.create({
      data: {
        tenantId: companyOneId,
        code: `GAP-A-${tag}`,
        title: "Stale contractor admin account found",
        frameworkId: fwA.id,
        frameworkRuleId: ruleA.id,
        controlId: ctrlA.id,
        checkpointId: checkpointA.id,
        severity: "MAJOR",
        status: "IN_PROGRESS",
        ownerId: adminUserId,
        createdById: adminUserId,
        updatedById: adminUserId,
      },
      select: { id: true, code: true },
    });
    closureEvidence = await prisma.evidence.create({
      data: {
        tenantId: companyOneId,
        code: `EV-CLOSE-${tag}`,
        title: "Revocation confirmation ticket",
        lifecycleStatus: "APPROVED",
        ownerId: adminUserId,
        createdById: adminUserId,
        updatedById: adminUserId,
      },
      select: { id: true, code: true },
    });
    capaA = await prisma.capa.create({
      data: {
        tenantId: companyOneId,
        code: `CAPA-A-${tag}`,
        title: "Automate contractor offboarding revocation",
        gapId: gapA.id,
        frameworkId: fwA.id,
        priority: "HIGH",
        status: "IN_PROGRESS",
        closureEvidenceId: closureEvidence.id,
        ownerId: adminUserId,
        createdById: adminUserId,
        updatedById: adminUserId,
      },
      select: { id: true, code: true },
    });
    await prisma.capaEvidenceLink.create({
      data: {
        tenantId: companyOneId,
        capaId: capaA.id,
        evidenceId: closureEvidence.id,
        isActive: true,
        linkReason: "Closure verification",
        createdById: adminUserId,
        updatedById: adminUserId,
      },
    });

    // 5. Shared Evidence linked to BOTH ctrlA and ctrlB
    sharedEvidence = await prisma.evidence.create({
      data: {
        tenantId: companyOneId,
        code: `EV-SHARED-${tag}`,
        title: "Unified IAM Access Audit Export",
        lifecycleStatus: "APPROVED",
        originalFileName: "iam-audit-q4.pdf",
        ownerId: adminUserId,
        createdById: adminUserId,
        updatedById: adminUserId,
      },
      select: { id: true, code: true },
    });
    await prisma.evidenceControlLink.createMany({
      data: [
        {
          tenantId: companyOneId,
          evidenceId: sharedEvidence.id,
          controlId: ctrlA.id,
          isActive: true,
          linkReason: "Supports access review",
          createdById: adminUserId,
          updatedById: adminUserId,
        },
        {
          tenantId: companyOneId,
          evidenceId: sharedEvidence.id,
          controlId: ctrlB.id,
          isActive: true,
          linkReason: "Supports MFA audit",
          createdById: adminUserId,
          updatedById: adminUserId,
        },
      ],
    });

    // 6. KPI with 2 mapped frameworks + 1 workbook-only declared framework + 2 periods
    kpiMultiFw = await prisma.kpiDefinition.create({
      data: {
        code: `KPI-CR-${tag}`,
        name: "Privileged Access Compliance Rate",
        unit: "%",
        direction: "HIGHER_IS_BETTER",
        frequency: "QUARTERLY",
        status: "ACTIVE",
        frameworkMapping: `${fwA.code} A.5.15, ${fwDeclaredOnly.code} PR.AC-1`,
      },
      select: { id: true, code: true },
    });
    const configMulti = await prisma.kpiConfiguration.create({
      data: {
        tenantId: companyOneId,
        kpiDefinitionId: kpiMultiFw.id,
        reviewFrequency: "QUARTERLY",
        effectiveFrom: new Date("2025-01-01"),
        ownerId: adminUserId,
        createdById: adminUserId,
        updatedById: adminUserId,
      },
      select: { id: true },
    });
    const targetQ1 = await prisma.kpiTarget.create({
      data: {
        tenantId: companyOneId,
        kpiConfigurationId: configMulti.id,
        code: `TGT-Q1-${tag}`,
        period: "2026-Q1",
        periodStart: new Date("2026-01-01"),
        periodEnd: new Date("2026-03-31"),
        effectiveFrom: new Date("2026-01-01"),
        targetValue: 95,
        approvalStatus: "APPROVED",
        status: "ACTIVE",
        createdById: adminUserId,
        updatedById: adminUserId,
      },
      select: { id: true },
    });
    const targetQ2 = await prisma.kpiTarget.create({
      data: {
        tenantId: companyOneId,
        kpiConfigurationId: configMulti.id,
        code: `TGT-Q2-${tag}`,
        period: "2026-Q2",
        periodStart: new Date("2026-04-01"),
        periodEnd: new Date("2026-06-30"),
        effectiveFrom: new Date("2026-04-01"),
        targetValue: 98,
        approvalStatus: "APPROVED",
        status: "ACTIVE",
        createdById: adminUserId,
        updatedById: adminUserId,
      },
      select: { id: true },
    });
    const actualQ1 = await prisma.kpiActual.create({
      data: {
        tenantId: companyOneId,
        kpiConfigurationId: configMulti.id,
        kpiTargetId: targetQ1.id,
        code: `ACT-Q1-${tag}`,
        period: "2026-Q1",
        periodStart: new Date("2026-01-01"),
        periodEnd: new Date("2026-03-31"),
        actualValue: 82,
        targetValueSnapshot: 95,
        variance: -13,
        variancePercentage: -13.68,
        ragStatus: "RED",
        targetMet: false,
        approvalStatus: "APPROVED",
        approvalBasis: "REVIEWER",
        submittedById: readerUserId,
        submittedAt: new Date("2026-04-02T10:00:00Z"),
        approvedById: adminUserId,
        approvedAt: new Date("2026-04-03T10:00:00Z"),
        createdById: adminUserId,
        updatedById: adminUserId,
      },
      select: { id: true },
    });
    const actualQ2 = await prisma.kpiActual.create({
      data: {
        tenantId: companyOneId,
        kpiConfigurationId: configMulti.id,
        kpiTargetId: targetQ2.id,
        code: `ACT-Q2-${tag}`,
        period: "2026-Q2",
        periodStart: new Date("2026-04-01"),
        periodEnd: new Date("2026-06-30"),
        actualValue: 99,
        targetValueSnapshot: 98,
        variance: 1,
        variancePercentage: 1.02,
        ragStatus: "GREEN",
        targetMet: true,
        approvalStatus: "APPROVED",
        approvalBasis: "REVIEWER",
        submittedById: readerUserId,
        submittedAt: new Date("2026-07-02T10:00:00Z"),
        approvedById: adminUserId,
        approvedAt: new Date("2026-07-03T10:00:00Z"),
        createdById: adminUserId,
        updatedById: adminUserId,
      },
      select: { id: true },
    });

    // Link sharedEvidence ONLY to Q2 actual; raise Risk ONLY on Q1 actual
    await prisma.evidenceKpiActualLink.create({
      data: {
        tenantId: companyOneId,
        evidenceId: sharedEvidence.id,
        kpiActualId: actualQ2.id,
        isActive: true,
        linkReason: "Q2 audit proof",
        createdById: adminUserId,
        updatedById: adminUserId,
      },
    });
    const risk = await prisma.risk.create({
      data: {
        tenantId: companyOneId,
        code: `RSK-Q1-${tag}`,
        title: "Q1 Access Compliance Shortfall",
        kpiActualId: actualQ1.id,
        kpiConfigurationId: configMulti.id,
        kpiTargetId: targetQ1.id,
        inherentLikelihood: 4,
        inherentImpact: 4,
        inherentScore: 16,
        kpiRiskClass: "MAJOR",
        status: "OPEN",
        ownerId: adminUserId,
        createdById: adminUserId,
        updatedById: adminUserId,
      },
      select: { id: true },
    });
    riskId = risk.id;

    // 7. Unmapped KPI
    kpiUnmapped = await prisma.kpiDefinition.create({
      data: {
        code: `KPI-NONE-${tag}`,
        name: "Unmapped Operational Metric",
        unit: "count",
        direction: "HIGHER_IS_BETTER",
        frequency: "MONTHLY",
        status: "ACTIVE",
      },
      select: { id: true, code: true },
    });

    // 8. KPI outside the most recent 100 actuals
    kpiOutsideRecent = await prisma.kpiDefinition.create({
      data: {
        code: `KPI-OLD-${tag}`,
        name: "Historical Archive Metric",
        unit: "%",
        direction: "HIGHER_IS_BETTER",
        frequency: "ANNUAL",
        status: "ACTIVE",
      },
      select: { id: true, code: true },
    });
    const configOld = await prisma.kpiConfiguration.create({
      data: {
        tenantId: companyOneId,
        kpiDefinitionId: kpiOutsideRecent.id,
        reviewFrequency: "ANNUAL",
        effectiveFrom: new Date("2020-01-01"),
        ownerId: adminUserId,
        createdById: adminUserId,
        updatedById: adminUserId,
      },
      select: { id: true },
    });
    const targetOld = await prisma.kpiTarget.create({
      data: {
        tenantId: companyOneId,
        kpiConfigurationId: configOld.id,
        code: `TGT-OLD-${tag}`,
        period: "2020-FY",
        periodStart: new Date("2020-01-01"),
        periodEnd: new Date("2020-12-31"),
        effectiveFrom: new Date("2020-01-01"),
        targetValue: 90,
        approvalStatus: "APPROVED",
        status: "ACTIVE",
        createdById: adminUserId,
        updatedById: adminUserId,
      },
      select: { id: true },
    });
    await prisma.kpiActual.create({
      data: {
        tenantId: companyOneId,
        kpiConfigurationId: configOld.id,
        kpiTargetId: targetOld.id,
        code: `ACT-OLD-${tag}`,
        period: "2020-FY",
        periodStart: new Date("2020-01-01"),
        periodEnd: new Date("2020-12-31"),
        actualValue: 92,
        targetValueSnapshot: 90,
        variance: 2,
        variancePercentage: 2.22,
        ragStatus: "GREEN",
        targetMet: true,
        approvalStatus: "APPROVED",
        approvalBasis: "REVIEWER",
        submittedById: readerUserId,
        submittedAt: new Date("2020-12-31T10:00:00Z"),
        approvedById: adminUserId,
        approvedAt: new Date("2021-01-02T10:00:00Z"),
        createdById: adminUserId,
        updatedById: adminUserId,
      },
    });
  });

  afterAll(async () => prisma.$disconnect());

  it("returns Frameworks-first KPI tree with distinct framework branches, deduplicated shared evidence, and workbook-only declared framework", async () => {
    const res = await request(app)
      .get(`/api/v1/connected-records/KPI_DEFINITION/${kpiMultiFw.id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);

    const body = res.body.data as ConnectedRecordsResponse;
    expect(body.selectedPeriod).toBe("2026-Q2");
    expect(body.availablePeriods).toEqual(["2026-Q2", "2026-Q1"]);

    // Frameworks branch must be first and expanded
    const firstBranch = body.root.children[0]!;
    expect(firstBranch.title).toBe("Frameworks");
    expect(firstBranch.defaultExpanded).toBe(true);

    // Both mapped frameworks appear with their own controls and rules
    const fwANode = findNode(
      firstBranch,
      (n) => n.entityType === "FRAMEWORK" && n.entityId === fwA.id,
    );
    const fwBNode = findNode(
      firstBranch,
      (n) => n.entityType === "FRAMEWORK" && n.entityId === fwB.id,
    );
    expect(fwANode).not.toBeNull();
    expect(fwBNode).not.toBeNull();

    expect(findNode(fwANode!, (n) => n.entityId === ctrlA.id)).not.toBeNull();
    expect(findNode(fwANode!, (n) => n.entityId === ruleA.id)).not.toBeNull();
    expect(findNode(fwANode!, (n) => n.entityId === ruleB.id)).toBeNull();

    expect(findNode(fwBNode!, (n) => n.entityId === ctrlB.id)).not.toBeNull();
    expect(findNode(fwBNode!, (n) => n.entityId === ruleB.id)).not.toBeNull();
    expect(findNode(fwBNode!, (n) => n.entityId === ruleA.id)).toBeNull();

    // Workbook-only framework shows "Declared, not mapped"
    const declaredNode = findNode(
      firstBranch,
      (n) => n.entityType === "DECLARED_FRAMEWORK",
    );
    expect(declaredNode).not.toBeNull();
    expect(declaredNode!.status).toBe("Declared, not mapped");
    expect(body.summary.declaredUnmappedCount).toBe(1);

    // Shared evidence appears in both branches + Evidence group, but counted ONCE
    const evNodes = collectNodes(
      body.root,
      (n) => n.entityType === "EVIDENCE" && n.entityId === sharedEvidence.id,
    );
    expect(evNodes.length).toBeGreaterThanOrEqual(2);
    expect(evNodes.every((n) => n.sharedRef === true)).toBe(true);
    expect(body.summary.uniqueCounts.EVIDENCE).toBe(1);
    expect(body.summary.sharedRecordCount).toBeGreaterThanOrEqual(1);

    // Q2 met target so Risk branch shows "No risk raised"
    const riskBranch = body.root.children.find((c) => c.key === "kpi:risks")!;
    expect(riskBranch.children).toHaveLength(0);
    expect(riskBranch.emptyMessage).toContain("No risk raised");
  });

  it("preserves period boundaries when switching periods (Q1 shows raised Risk and no Q2 evidence)", async () => {
    const res = await request(app)
      .get(
        `/api/v1/connected-records/KPI_DEFINITION/${kpiMultiFw.id}?period=2026-Q1`,
      )
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);

    const body = res.body.data as ConnectedRecordsResponse;
    expect(body.selectedPeriod).toBe("2026-Q1");
    expect(
      findNode(
        body.root,
        (n) => n.entityType === "RISK" && n.entityId === riskId,
      ),
    ).not.toBeNull();
    expect(
      findNode(
        body.root,
        (n) => n.entityType === "EVIDENCE" && n.entityId === sharedEvidence.id,
      ),
    ).toBeNull();
  });

  it("handles unmapped KPIs and KPIs outside recent actuals cleanly", async () => {
    const unmappedRes = await request(app)
      .get(`/api/v1/connected-records/KPI_DEFINITION/${kpiUnmapped.id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    const unmapped = unmappedRes.body.data as ConnectedRecordsResponse;
    expect(unmapped.root.children[0]!.children).toHaveLength(0);
    expect(unmapped.summary.uniqueCounts.FRAMEWORK).toBeUndefined();

    const oldRes = await request(app)
      .get(`/api/v1/connected-records/KPI_DEFINITION/${kpiOutsideRecent.id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    const oldBody = oldRes.body.data as ConnectedRecordsResponse;
    expect(oldBody.selectedPeriod).toBe("2020-FY");
    expect(oldBody.availablePeriods).toEqual(["2020-FY"]);

    const traceRes = await request(app)
      .get(`/api/v1/kpis/traceability?definitionId=${kpiOutsideRecent.id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(traceRes.body.data.rows).toHaveLength(1);
    expect(traceRes.body.data.rows[0].targetActual.period).toBe("2020-FY");
  });

  it("exposes reverse navigation across Control -> Checkpoint -> Gap -> CAPA -> Closure Evidence and Policy version boundaries", async () => {
    const ctrlRes = await request(app)
      .get(`/api/v1/connected-records/CONTROL/${ctrlA.id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    const ctrlTree = ctrlRes.body.data as ConnectedRecordsResponse;
    expect(
      findNode(
        ctrlTree.root,
        (n) => n.entityType === "CHECKPOINT" && n.entityId === checkpointA.id,
      ),
    ).not.toBeNull();
    expect(
      findNode(
        ctrlTree.root,
        (n) => n.entityType === "GAP" && n.entityId === gapA.id,
      ),
    ).not.toBeNull();
    expect(
      findNode(
        ctrlTree.root,
        (n) => n.entityType === "CAPA" && n.entityId === capaA.id,
      ),
    ).not.toBeNull();
    expect(
      findNode(ctrlTree.root, (n) => n.entityType === "KPI_ACTUAL"),
    ).not.toBeNull();

    // Gap -> CAPA -> Closure Evidence
    const gapRes = await request(app)
      .get(`/api/v1/connected-records/GAP/${gapA.id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    const gapTree = gapRes.body.data as ConnectedRecordsResponse;
    const closureEvNode = findNode(
      gapTree.root,
      (n) => n.entityType === "EVIDENCE" && n.entityId === closureEvidence.id,
    );
    expect(closureEvNode).not.toBeNull();
    expect(closureEvNode!.relationship).toBe("accepted closure evidence");

    // Policy v1 (unmapped) vs v2 (mapped to fwA & ctrlA) keeps version boundaries intact
    const v1Res = await request(app)
      .get(
        `/api/v1/connected-records/POLICY/${policy.id}?policyVersionId=${policyVersion1.id}`,
      )
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(
      findNode(v1Res.body.data.root, (n) => n.entityId === ctrlA.id),
    ).toBeNull();

    const v2Res = await request(app)
      .get(
        `/api/v1/connected-records/POLICY/${policy.id}?policyVersionId=${policyVersion2.id}`,
      )
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(
      findNode(v2Res.body.data.root, (n) => n.entityId === ctrlA.id),
    ).not.toBeNull();
    expect(
      findNode(v2Res.body.data.root, (n) => n.entityId === fwA.id),
    ).not.toBeNull();
  });

  it("enforces tenant isolation (404 cross-tenant) and role-based redaction", async () => {
    // Company Two cannot read Company One's Control or Risk
    await request(app)
      .get(`/api/v1/connected-records/CONTROL/${ctrlA.id}`)
      .set("Authorization", `Bearer ${companyTwoAdminToken}`)
      .expect(404);
    await request(app)
      .get(`/api/v1/connected-records/RISK/${riskId}`)
      .set("Authorization", `Bearer ${companyTwoAdminToken}`)
      .expect(404);

    // Company Two viewing shared KPI definition sees none of Company One's configs/actuals/evidence
    const crossKpi = await request(app)
      .get(`/api/v1/connected-records/KPI_DEFINITION/${kpiMultiFw.id}`)
      .set("Authorization", `Bearer ${companyTwoAdminToken}`)
      .expect(200);
    expect(crossKpi.body.data.availablePeriods).toEqual([]);
    expect(
      findNode(
        crossKpi.body.data.root,
        (n) => n.entityId === sharedEvidence.id,
      ),
    ).toBeNull();

    // Create a custom role with ONLY kpis:read (no evidence:read, no frameworks:read, no risk:read)
    const limitedRole = await prisma.role.create({
      data: {
        tenantId: companyOneId,
        code: `KPI_ONLY_${tag}`,
        name: "KPI Only",
        status: "ACTIVE",
      },
      select: { id: true },
    });
    const kpiReadPerm = await prisma.permission.findUniqueOrThrow({
      where: { code: "kpis:read" },
      select: { id: true },
    });
    await prisma.rolePermission.create({
      data: { roleId: limitedRole.id, permissionId: kpiReadPerm.id },
    });
    const readerUser = await prisma.user.findUniqueOrThrow({
      where: { email: "user001@example.test" },
      select: { id: true },
    });
    const prevRoles = await prisma.userRole.findMany({
      where: { tenantId: companyOneId, userId: readerUser.id },
      select: { id: true, status: true },
    });
    await prisma.userRole.updateMany({
      where: { tenantId: companyOneId, userId: readerUser.id },
      data: { status: "DISABLED" },
    });
    await prisma.userRole.create({
      data: {
        tenantId: companyOneId,
        userId: readerUser.id,
        roleId: limitedRole.id,
        status: "ACTIVE",
      },
    });

    try {
      const restrictedLogin = await login(
        "user001@example.test",
        "User001!Secure",
      );
      // Direct access to restricted root type returns 403
      await request(app)
        .get(`/api/v1/connected-records/CONTROL/${ctrlA.id}`)
        .set("Authorization", `Bearer ${restrictedLogin.accessToken}`)
        .expect(403);

      // KPI tree redacts Frameworks, Evidence, and Risk without leaking any linked entity IDs
      const kpiTreeRes = await request(app)
        .get(
          `/api/v1/connected-records/KPI_DEFINITION/${kpiMultiFw.id}?period=2026-Q2`,
        )
        .set("Authorization", `Bearer ${restrictedLogin.accessToken}`)
        .expect(200);
      const restrictedTree = kpiTreeRes.body.data as ConnectedRecordsResponse;
      expect(restrictedTree.meta.redactedBranches.map((b) => b.branch)).toEqual(
        expect.arrayContaining(["FRAMEWORK", "EVIDENCE", "RISK"]),
      );
      expect(
        findNode(restrictedTree.root, (n) => n.entityId === sharedEvidence.id),
      ).toBeNull();
      expect(
        findNode(restrictedTree.root, (n) => n.entityId === fwA.id),
      ).toBeNull();
    } finally {
      // Restore reader roles
      await prisma.userRole.deleteMany({
        where: {
          tenantId: companyOneId,
          userId: readerUser.id,
          roleId: limitedRole.id,
        },
      });
      for (const prev of prevRoles) {
        await prisma.userRole.update({
          where: { id: prev.id },
          data: { status: prev.status },
        });
      }
      // Reader token remains usable
      expect(readerToken).toBeTruthy();
    }
  });
});
