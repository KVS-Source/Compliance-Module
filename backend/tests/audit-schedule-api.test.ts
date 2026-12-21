import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import type { PrismaClient } from "@prisma/client";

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
 * The audit calendar, read from a Company's `AUDIT_SCHEDULE` operational
 * register.
 *
 * The workbook's own "Days to Audit" column is a formula frozen at export, so
 * nothing here trusts a status word: an audit is late because its planned end
 * date has passed without closure. Records are planted relative to today so the
 * test stays true whenever it runs.
 */
describe("audit schedule", () => {
  let app: Express;
  let prisma: PrismaClient;
  const unique = randomUUID().slice(0, 8);
  const codeA = `AUDFW-A-${unique}`;
  const codeB = `AUDFW-B-${unique}`;
  let frameworkA: { id: string };
  let frameworkB: { id: string };
  let companyOne: string;
  let adminToken: string;
  let otherCompanyToken: string;

  const DAY = 86_400_000;
  const dayOffset = (days: number) => {
    const now = new Date();
    return new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) +
        days * DAY,
    );
  };
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

  const dashboardAudits = async (token: string) =>
    (
      await request(app)
        .get("/api/v1/dashboard/summary")
        .set(auth(token))
        .expect(200)
    ).body.data.analytics as {
      auditSchedule: {
        configured: boolean;
        registerCode: string;
        counts: Record<string, number>;
        items: Array<{
          code: string;
          state: string;
          days: number;
          status: string;
          frameworkId: string | null;
        }>;
      } | null;
      actionQueue: Array<{ key: string; count: number; to: string }>;
    };

  beforeAll(async () => {
    ({ app } = await import("../src/app.js"));
    ({ prisma } = await import("../src/config/prisma.js"));

    const make = (code: string) =>
      prisma.framework.create({
        data: {
          code,
          name: `${code} framework`,
          version: "2020",
          status: "ACTIVE",
          scopeStatus: "Certified",
        },
        select: { id: true },
      });
    frameworkA = await make(codeA);
    frameworkB = await make(codeB);
    companyOne = (
      await prisma.tenant.findUniqueOrThrow({ where: { code: "COM-001" } })
    ).id;

    const login = await request(app)
      .post("/api/v1/auth/login")
      .send({ email: "admin001@example.test", password: "Admin001!Secure" })
      .expect(200);
    adminToken = login.body.data.accessToken;
    const adminId = login.body.data.user.id as string;
    const companyTwo = login.body.data.user.companies.find(
      ({ code }: { code: string }) => code === "COM-002",
    );
    otherCompanyToken = (
      await request(app)
        .post("/api/v1/auth/tenant-context")
        .set(auth(adminToken))
        .send({ companyId: companyTwo.id })
        .expect(200)
    ).body.data.accessToken;

    const type = await prisma.operationalRegisterType.create({
      data: {
        tenantId: companyOne,
        code: "AUDIT_SCHEDULE",
        name: "Audit Schedule",
      },
      select: { id: true },
    });
    const record = (
      code: string,
      status: string,
      start: number,
      end: number,
      framework: string,
      extra: { deletedAt?: Date } = {},
    ) =>
      prisma.operationalRegisterRecord.create({
        data: {
          tenantId: companyOne,
          registerTypeId: type.id,
          businessRecordCode: code,
          title: `${code} scope`,
          status,
          recordDate: dayOffset(start),
          dueDate: dayOffset(end),
          payload: {
            Framework: framework,
            "Audit Type": "Internal Audit",
            "Lead Auditor": "Synthetic Lead",
          },
          createdById: adminId,
          updatedById: adminId,
          ...extra,
        },
      });
    await record("AUD-OVD", "Planned", -20, -15, `${codeA}:2020`);
    // Marked "Scheduled", yet its planned end is 58 days gone: late by date.
    await record("AUD-OVD2", "Scheduled", -60, -58, `${codeB}:2020`);
    await record("AUD-INP", "In Progress", -1, 3, `${codeA}:2020`);
    await record("AUD-UP1", "Planned", 20, 22, `${codeA}:2020`);
    await record("AUD-UP2", "Planned", 40, 41, `${codeB}:2020`);
    await record("AUD-CLS", "Closed", -100, -98, `${codeA}:2020`);
    await record("AUD-DEL", "Planned", -90, -88, `${codeA}:2020`, {
      deletedAt: new Date(),
    });
  });

  afterAll(async () => prisma.$disconnect());

  describe("dashboard", () => {
    it("counts each state from the dates, and ignores a deleted record", async () => {
      const { auditSchedule } = await dashboardAudits(adminToken);
      expect(auditSchedule).toMatchObject({
        configured: true,
        registerCode: "AUDIT_SCHEDULE",
        counts: { open: 5, overdue: 2, inProgress: 1, upcoming: 2, closed: 1 },
      });
    });

    it("lists the most overdue first, then audits under way, then the soonest upcoming — never history", async () => {
      const { auditSchedule } = await dashboardAudits(adminToken);
      expect(auditSchedule!.items.map((item) => item.code)).toEqual([
        "AUD-OVD2",
        "AUD-OVD",
        "AUD-INP",
        "AUD-UP1",
        "AUD-UP2",
      ]);
      expect(auditSchedule!.items.map((item) => item.state)).toEqual([
        "OVERDUE",
        "OVERDUE",
        "IN_PROGRESS",
        "UPCOMING",
        "UPCOMING",
      ]);
    });

    it("calls an audit overdue by its dates even when its status still says Scheduled", async () => {
      const { auditSchedule } = await dashboardAudits(adminToken);
      const late = auditSchedule!.items.find((item) => item.code === "AUD-OVD2")!;
      expect(late.status).toBe("Scheduled");
      expect(late.state).toBe("OVERDUE");
      expect(late.days).toBe(58);
    });

    it("counts days until an upcoming audit starts", async () => {
      const { auditSchedule } = await dashboardAudits(adminToken);
      expect(
        auditSchedule!.items.find((item) => item.code === "AUD-UP1")!.days,
      ).toBe(20);
    });

    it("resolves the framework an audit names, and only when it names exactly one", async () => {
      const { auditSchedule } = await dashboardAudits(adminToken);
      const frameworkOf = (code: string) =>
        auditSchedule!.items.find((item) => item.code === code)!.frameworkId;
      expect(frameworkOf("AUD-UP1")).toBe(frameworkA.id);
      expect(frameworkOf("AUD-UP2")).toBe(frameworkB.id);
    });

    it("puts overdue audits in the action queue, linking to the register", async () => {
      const { actionQueue } = await dashboardAudits(adminToken);
      const item = actionQueue.find(({ key }) => key === "audit-overdue");
      expect(item).toMatchObject({
        count: 2,
        to: "/compliance/operational-registers/AUDIT_SCHEDULE",
      });
    });

    it("shows another Company no audit schedule rather than this Company's", async () => {
      const { auditSchedule, actionQueue } = await dashboardAudits(
        otherCompanyToken,
      );
      expect(auditSchedule).toMatchObject({
        configured: false,
        counts: { open: 0, overdue: 0, inProgress: 0, upcoming: 0, closed: 0 },
        items: [],
      });
      expect(actionQueue.map(({ key }) => key)).not.toContain("audit-overdue");
    });

    it("treats an inactive register as not configured", async () => {
      await prisma.operationalRegisterType.updateMany({
        where: { tenantId: companyOne, code: "AUDIT_SCHEDULE" },
        data: { active: false },
      });
      try {
        const { auditSchedule } = await dashboardAudits(adminToken);
        expect(auditSchedule?.configured).toBe(false);
      } finally {
        await prisma.operationalRegisterType.updateMany({
          where: { tenantId: companyOne, code: "AUDIT_SCHEDULE" },
          data: { active: true },
        });
      }
    });
  });

  describe("framework audits", () => {
    const audits = (token: string, id: string) =>
      request(app).get(`/api/v1/frameworks/${id}/audits`).set(auth(token));

    it("requires authentication", async () => {
      await request(app)
        .get(`/api/v1/frameworks/${frameworkA.id}/audits`)
        .expect(401);
    });

    it("lists only the audits that resolve to that framework, in calendar order", async () => {
      const { body } = await audits(adminToken, frameworkA.id).expect(200);
      expect(body.data.configured).toBe(true);
      expect(
        body.data.items.map((item: { code: string }) => item.code),
      ).toEqual(["AUD-OVD", "AUD-INP", "AUD-UP1", "AUD-CLS"]);
      // Counts describe this framework alone, history included.
      expect(body.data.counts).toEqual({
        open: 3,
        overdue: 1,
        inProgress: 1,
        upcoming: 1,
        closed: 1,
      });
    });

    it("does not list one framework's audits under another", async () => {
      const { body } = await audits(adminToken, frameworkB.id).expect(200);
      expect(
        body.data.items.map((item: { code: string }) => item.code),
      ).toEqual(["AUD-OVD2", "AUD-UP2"]);
    });

    it("shows another Company no audits for the same framework", async () => {
      const { body } = await audits(otherCompanyToken, frameworkA.id).expect(200);
      expect(body.data).toMatchObject({ configured: false, items: [] });
    });

    it("answers 404 for an unknown framework and 400 for a malformed id", async () => {
      await audits(adminToken, randomUUID()).expect(404);
      await audits(adminToken, "not-a-uuid").expect(400);
    });
  });

  describe("permissions", () => {
    it("withholds the calendar from a caller who may not read registers", async () => {
      const role = await prisma.role.findUniqueOrThrow({
        where: { tenantId_code: { tenantId: companyOne, code: "COMPANY_USER" } },
        select: { id: true },
      });
      const permission = await prisma.permission.findUniqueOrThrow({
        where: { code: "registers:read" },
        select: { id: true },
      });
      const held = await prisma.rolePermission.findUniqueOrThrow({
        where: {
          roleId_permissionId: { roleId: role.id, permissionId: permission.id },
        },
      });
      await prisma.rolePermission.delete({ where: { id: held.id } });
      try {
        // A token carries the permissions it was issued with, so sign in again.
        const reader = (
          await request(app)
            .post("/api/v1/auth/login")
            .send({ email: "user001@example.test", password: "User001!Secure" })
            .expect(200)
        ).body.data.accessToken as string;

        // The dashboard says "restricted" (null), never "empty".
        expect((await dashboardAudits(reader)).auditSchedule).toBeNull();
        await request(app)
          .get(`/api/v1/frameworks/${frameworkA.id}/audits`)
          .set(auth(reader))
          .expect(403);
        // Framework access alone is still enough to read the framework.
        await request(app)
          .get(`/api/v1/frameworks/${frameworkA.id}`)
          .set(auth(reader))
          .expect(200);
      } finally {
        await prisma.rolePermission.create({
          data: { roleId: role.id, permissionId: permission.id },
        });
      }
    });
  });
});
