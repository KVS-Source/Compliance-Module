import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import type { PrismaClient } from "@prisma/client";
import { WorkbookImportService } from "../src/modules/imports/service.js";
import { buildWorkbook, type SheetSpec } from "./support/xlsx-builder.js";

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

/**
 * Review finding F04: re-importing a workbook that changes an approved KPI
 * actual from 88 to 50 must keep 88 as the published value, stage 50 for a
 * second person, refuse self-approval, reconcile exactly one risk only after
 * acceptance, and be idempotent when repeated. Synthetic, anonymised data only.
 */

const strings: string[] = [];
const s = (value: string) => {
  const existing = strings.indexOf(value);
  if (existing >= 0) return existing;
  strings.push(value);
  return strings.length - 1;
};
const cell = (ref: string, value: string | number) =>
  typeof value === "number"
    ? `<c r="${ref}"><v>${value}</v></c>`
    : `<c r="${ref}" t="s"><v>${s(value)}</v></c>`;
const row = (index: number, values: (string | number | null)[]) => {
  const columns = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");
  return `<row r="${index}">${values
    .map((value, column) =>
      value === null ? "" : cell(`${columns[column]}${index}`, value),
    )
    .join("")}</row>`;
};

const kpiMaster = (code: string): SheetSpec => ({
  name: "14_KPI_Master",
  rowsXml:
    row(1, ["KPI MASTER"]) +
    row(4, [
      "KPI Code",
      "KPI Name",
      "Description",
      "Unit",
      "Direction",
      "Frequency",
    ]) +
    row(5, [
      code,
      "Synthetic revision KPI",
      "Anonymised revision fixture",
      "%",
      "Higher is Better",
      "Quarterly",
    ]),
});

const kpiConfig = (code: string, target: number): SheetSpec => ({
  name: "15_KPI_Config_Targets",
  rowsXml:
    row(1, ["KPI CONFIGURATION & TARGETS"]) +
    row(4, ["KPI Code", "Enabled?", "Target Value", "Period"]) +
    row(5, [code, "Yes", target, "FY26-27"]),
});

const kpiActuals = (code: string, actual: number): SheetSpec => ({
  name: "16_KPI_Actuals_Entry",
  rowsXml:
    row(1, ["KPI ACTUALS ENTRY"]) +
    row(4, ["KPI Code", "Period", "Actual", "Comments"]) +
    row(5, [code, "FY26-27 Q1", actual, "Synthetic quarter"]),
});

const workbook = (code: string, target: number, actual: number) =>
  buildWorkbook(
    [kpiMaster(code), kpiConfig(code, target), kpiActuals(code, actual)],
    strings,
  );

describe("KPI actual revisions (F04)", () => {
  let app: Express;
  let prisma: PrismaClient;
  let service: WorkbookImportService;
  let companyOne: string;
  let companyTwo: string;

  beforeAll(async () => {
    ({ app } = await import("../src/app.js"));
    ({ prisma } = await import("../src/config/prisma.js"));
    service = new WorkbookImportService(prisma);
    companyOne = (
      await prisma.tenant.findUniqueOrThrow({ where: { code: "COM-001" } })
    ).id;
    companyTwo = (
      await prisma.tenant.findUniqueOrThrow({ where: { code: "COM-002" } })
    ).id;
  });

  afterAll(async () => prisma.$disconnect());

  const loginAs = async (email: string, password: string) => {
    const response = await request(app)
      .post("/api/v1/auth/login")
      .send({ email, password })
      .expect(200);
    return response.body.data as {
      accessToken: string;
      user: { id: string; activeCompany: { id: string } };
    };
  };

  const switchCompany = async (token: string, companyId: string) => {
    const response = await request(app)
      .post("/api/v1/auth/tenant-context")
      .set("Authorization", `Bearer ${token}`)
      .send({ companyId })
      .expect(200);
    return response.body.data.accessToken as string;
  };

  const grantApprovalToCompanyUser = async () => {
    const role = await prisma.role.findUniqueOrThrow({
      where: {
        tenantId_code: { tenantId: companyOne, code: "COMPANY_USER" },
      },
    });
    const permission = await prisma.permission.findUniqueOrThrow({
      where: { code: "kpi-actual:approve" },
    });
    const existing = await prisma.rolePermission.findUnique({
      where: {
        roleId_permissionId: { roleId: role.id, permissionId: permission.id },
      },
    });
    if (existing) return async () => {};
    const assignment = await prisma.rolePermission.create({
      data: { roleId: role.id, permissionId: permission.id },
    });
    return async () => {
      await prisma.rolePermission.delete({ where: { id: assignment.id } });
    };
  };

  const actualFor = (code: string) =>
    prisma.kpiActual.findFirstOrThrow({
      where: {
        tenantId: companyOne,
        configuration: { definition: { code } },
        period: "FY26-27 Q1",
      },
    });

  const activeRisks = (actualId: string) =>
    prisma.risk.findMany({
      where: {
        tenantId: companyOne,
        kpiActualId: actualId,
        deletedAt: null,
        status: { notIn: ["CLOSED", "ARCHIVED"] },
      },
    });

  it("keeps 88, stages 50, refuses self-approval and reconciles one risk on acceptance", async () => {
    const removeGrant = await grantApprovalToCompanyUser();
    try {
      const admin = await loginAs("admin001@example.test", "Admin001!Secure");
      const reviewer = await loginAs("user001@example.test", "User001!Secure");
      const code = `KPI-REV-${Date.now()}`;

      // First load: the client attested 88 before export.
      const first = await service.commit(
        companyOne,
        admin.user.id,
        "revision-v1.xlsx",
        workbook(code, 88, 88),
        { mayPublishCatalogue: true },
      );
      expect(first.counts.staged).toBe(0);
      const loaded = await actualFor(code);
      expect(loaded.actualValue.toString()).toBe("88");
      expect(loaded.approvalStatus).toBe("APPROVED");
      expect(loaded.approvalBasis).toBe("EXTERNAL_ATTESTATION");
      expect(loaded.approvedById).toBeNull();
      const target = await prisma.kpiTarget.findFirstOrThrow({
        where: { id: loaded.kpiTargetId },
      });
      expect(target.approvalBasis).toBe("EXTERNAL_ATTESTATION");
      // 88 meets its target of 88: no risk.
      expect(await activeRisks(loaded.id)).toHaveLength(0);

      // Revised workbook says 50.
      const second = await service.commit(
        companyOne,
        admin.user.id,
        "revision-v2.xlsx",
        workbook(code, 88, 50),
        { mayPublishCatalogue: true },
      );
      expect(second.counts.staged).toBe(1);
      const stagedRow = await prisma.importBatchRow.findFirstOrThrow({
        where: {
          tenantId: companyOne,
          batchId: second.batchId,
          sheet: "16_KPI_Actuals_Entry",
        },
      });
      expect(stagedRow.importResult).toBe("STAGED");
      expect(stagedRow.outcomeNote).toMatch(/88.*kept.*50.*staged/i);

      const afterStage = await actualFor(code);
      expect(afterStage.actualValue.toString()).toBe("88");
      expect(afterStage.approvedAt?.toISOString()).toBe(
        loaded.approvedAt?.toISOString(),
      );
      // Nothing about the risk moves until a reviewer accepts the change.
      expect(await activeRisks(loaded.id)).toHaveLength(0);

      const history = await request(app)
        .get(`/api/v1/kpi-actuals/${loaded.id}/revisions`)
        .set("Authorization", `Bearer ${reviewer.accessToken}`)
        .expect(200);
      expect(history.body.data).toHaveLength(1);
      expect(history.body.data[0]).toMatchObject({
        status: "PENDING_APPROVAL",
        source: "IMPORT",
        importBatchId: second.batchId,
        previous: {
          actualValue: "88",
          approvalBasis: "EXTERNAL_ATTESTATION",
        },
        proposed: { actualValue: "50", ragStatus: "RED" },
      });
      const revisionId = history.body.data[0].id as string;

      // Repeating the revised import changes nothing and stages nothing new.
      const repeat = await service.commit(
        companyOne,
        admin.user.id,
        "revision-v2.xlsx",
        workbook(code, 88, 50),
        { idempotencyKey: `repeat-${code}`, mayPublishCatalogue: true },
      );
      expect(repeat.alreadyImported).toBe(false);
      expect(repeat.counts.staged).toBe(0);
      expect(
        await prisma.kpiActualRevision.count({
          where: { tenantId: companyOne, kpiActualId: loaded.id },
        }),
      ).toBe(1);

      // The importer proposed it and also submitted the original: refused.
      await request(app)
        .post(`/api/v1/kpi-actual-revisions/${revisionId}/approve`)
        .set("Authorization", `Bearer ${admin.accessToken}`)
        .send({})
        .expect(403);

      // Another Company cannot see or decide it.
      const otherCompanyToken = await switchCompany(
        admin.accessToken,
        companyTwo,
      );
      await request(app)
        .post(`/api/v1/kpi-actual-revisions/${revisionId}/approve`)
        .set("Authorization", `Bearer ${otherCompanyToken}`)
        .send({})
        .expect(404);
      await request(app)
        .get(`/api/v1/kpi-actuals/${loaded.id}/revisions`)
        .set("Authorization", `Bearer ${otherCompanyToken}`)
        .expect(404);
      const otherQueue = await request(app)
        .get(`/api/v1/kpi-actual-revisions`)
        .set("Authorization", `Bearer ${otherCompanyToken}`)
        .expect(200);
      expect(
        (otherQueue.body.data as { id: string }[]).some(
          (item) => item.id === revisionId,
        ),
      ).toBe(false);

      // A direct write cannot bypass review either.
      await expect(
        prisma.kpiActual.update({
          where: { id: loaded.id },
          data: { actualValue: "50" },
        }),
      ).rejects.toThrow(/approved revision/);

      const queue = await request(app)
        .get(`/api/v1/kpi-actual-revisions`)
        .set("Authorization", `Bearer ${reviewer.accessToken}`)
        .expect(200);
      expect(
        (queue.body.data as { id: string }[]).map((item) => item.id),
      ).toContain(revisionId);

      const approved = await request(app)
        .post(`/api/v1/kpi-actual-revisions/${revisionId}/approve`)
        .set("Authorization", `Bearer ${reviewer.accessToken}`)
        .send({ comments: "Verified against the source system" })
        .expect(200);
      expect(approved.body.data).toMatchObject({
        status: "APPROVED",
        decidedBy: { id: reviewer.user.id },
        risk: { action: "CREATED" },
      });

      const published = await actualFor(code);
      expect(published.actualValue.toString()).toBe("50");
      expect(published.approvedById).toBe(reviewer.user.id);
      expect(published.approvalBasis).toBe("REVIEWER");
      expect(published.ragStatus).toBe("RED");
      const risks = await activeRisks(loaded.id);
      expect(risks).toHaveLength(1);
      expect(risks[0]?.kpiRiskClass).toBe("MAJOR");

      // History still shows 88 as what the approval replaced.
      const decided = await prisma.kpiActualRevision.findUniqueOrThrow({
        where: { id: revisionId },
      });
      expect(decided.previousActualValue.toString()).toBe("88");
      expect(decided.decidedById).toBe(reviewer.user.id);
      await expect(
        prisma.kpiActualRevision.update({
          where: { id: revisionId },
          data: { decisionComments: "edited later" },
        }),
      ).rejects.toThrow(/immutable/);
      const ledger = await prisma.kpiApproval.findMany({
        where: { tenantId: companyOne, kpiActualId: loaded.id },
      });
      expect(ledger).toHaveLength(1);
      expect(ledger[0]).toMatchObject({
        reviewerId: reviewer.user.id,
        decision: "APPROVED",
      });
      expect(
        await prisma.auditEvent.count({
          where: {
            tenantId: companyOne,
            entityId: loaded.id,
            action: {
              in: [
                "KPI_ACTUAL_REVISION_SUBMITTED",
                "KPI_ACTUAL_REVISION_APPROVED",
              ],
            },
          },
        }),
      ).toBe(2);

      // The same workbook again now matches the published value.
      const settled = await service.commit(
        companyOne,
        admin.user.id,
        "revision-v2.xlsx",
        workbook(code, 88, 50),
        { idempotencyKey: `settled-${code}`, mayPublishCatalogue: true },
      );
      expect(settled.counts.staged).toBe(0);
      expect(await activeRisks(loaded.id)).toHaveLength(1);
    } finally {
      await removeGrant();
    }
  });

  it("stages a changed approved target as a pending version and keeps the approved one", async () => {
    const admin = await loginAs("admin001@example.test", "Admin001!Secure");
    const code = `KPI-TGT-${Date.now()}`;
    await service.commit(
      companyOne,
      admin.user.id,
      "target-v1.xlsx",
      workbook(code, 90, 88),
      { mayPublishCatalogue: true },
    );
    const second = await service.commit(
      companyOne,
      admin.user.id,
      "target-v2.xlsx",
      workbook(code, 80, 88),
      { mayPublishCatalogue: true },
    );
    expect(second.counts.staged).toBeGreaterThanOrEqual(1);
    const targets = await prisma.kpiTarget.findMany({
      where: {
        tenantId: companyOne,
        configuration: { definition: { code } },
        period: "FY26-27",
      },
      orderBy: { version: "asc" },
    });
    expect(
      targets.map((target) => [
        target.version,
        target.targetValue.toString(),
        target.approvalStatus,
        target.supersededById,
      ]),
    ).toEqual([
      [1, "90", "APPROVED", null],
      [2, "80", "PENDING_APPROVAL", null],
    ]);
    // The actual is still measured against the approved target.
    const actual = await actualFor(code);
    expect(actual.actualValue.toString()).toBe("88");

    // Repeat: idempotent, no third version.
    await service.commit(
      companyOne,
      admin.user.id,
      "target-v2.xlsx",
      workbook(code, 80, 88),
      { idempotencyKey: `target-repeat-${code}`, mayPublishCatalogue: true },
    );
    expect(
      await prisma.kpiTarget.count({
        where: {
          tenantId: companyOne,
          configuration: { definition: { code } },
          period: "FY26-27",
        },
      }),
    ).toBe(2);
  });

  it("lets a proposer withdraw but never decide their own manual correction", async () => {
    const removeGrant = await grantApprovalToCompanyUser();
    try {
      const admin = await loginAs("admin001@example.test", "Admin001!Secure");
      const reviewer = await loginAs("user001@example.test", "User001!Secure");
      const code = `KPI-MAN-${Date.now()}`;
      await service.commit(
        companyOne,
        admin.user.id,
        "manual-v1.xlsx",
        workbook(code, 90, 88),
        { mayPublishCatalogue: true },
      );
      const actual = await actualFor(code);

      await request(app)
        .post(`/api/v1/kpi-actuals/${actual.id}/revisions`)
        .set("Authorization", `Bearer ${admin.accessToken}`)
        .send({ actualValue: "88", reason: "No change" })
        .expect(409);

      const proposed = await request(app)
        .post(`/api/v1/kpi-actuals/${actual.id}/revisions`)
        .set("Authorization", `Bearer ${admin.accessToken}`)
        .send({ actualValue: "91", reason: "Late evidence received" })
        .expect(201);
      const revisionId = proposed.body.data.revision.id as string;
      expect(proposed.body.data.revision.source).toBe("MANUAL");

      // The proposer can never decide their own correction.
      await request(app)
        .post(`/api/v1/kpi-actual-revisions/${revisionId}/approve`)
        .set("Authorization", `Bearer ${admin.accessToken}`)
        .send({})
        .expect(403);
      await request(app)
        .post(`/api/v1/kpi-actual-revisions/${revisionId}/reject`)
        .set("Authorization", `Bearer ${admin.accessToken}`)
        .send({ reason: "Self review" })
        .expect(403);
      // Withdrawing needs the submit permission and is the proposer's alone.
      await request(app)
        .post(`/api/v1/kpi-actual-revisions/${revisionId}/withdraw`)
        .set("Authorization", `Bearer ${reviewer.accessToken}`)
        .expect(403);
      await request(app)
        .post(`/api/v1/kpi-actual-revisions/${revisionId}/withdraw`)
        .set("Authorization", `Bearer ${admin.accessToken}`)
        .expect(200);
      await request(app)
        .post(`/api/v1/kpi-actual-revisions/${revisionId}/approve`)
        .set("Authorization", `Bearer ${reviewer.accessToken}`)
        .send({})
        .expect(409);
      expect((await actualFor(code)).actualValue.toString()).toBe("88");
    } finally {
      await removeGrant();
    }
  });
});
