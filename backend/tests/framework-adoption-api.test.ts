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
 * Company-scoped framework adoption.
 *
 * `frameworks` is a shared master with no tenant column, so a Company switching
 * a framework off must never touch that row: the decision lives in
 * `tenant_frameworks`. These tests hold the three promises that design makes —
 * absence of a decision means active, a decision narrows only the deciding
 * Company, and every decision is permissioned and audited.
 */
describe("framework adoption", () => {
  let app: Express;
  let prisma: PrismaClient;
  const unique = randomUUID().slice(0, 8);
  const codeA = `ADOPT-A-${unique}`;
  const codeB = `ADOPT-B-${unique}`;
  let frameworkA: { id: string };
  let frameworkB: { id: string };
  let companyOne: string;
  let companyTwo: string;

  beforeAll(async () => {
    ({ app } = await import("../src/app.js"));
    ({ prisma } = await import("../src/config/prisma.js"));
    // Both are "Certified": the dashboard and the framework report count only
    // frameworks the workbook's vocabulary puts in scope.
    const make = (code: string) =>
      prisma.framework.create({
        data: {
          code,
          name: `${code} framework`,
          version: "1",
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
    companyTwo = (
      await prisma.tenant.findUniqueOrThrow({ where: { code: "COM-002" } })
    ).id;
  });

  afterAll(async () => prisma.$disconnect());

  const login = async (email: string, password: string) => {
    const response = await request(app)
      .post("/api/v1/auth/login")
      .send({ email, password })
      .expect(200);
    return response.body.data as {
      accessToken: string;
      user: { companies: Array<{ id: string; code: string }> };
    };
  };
  const admin = () => login("admin001@example.test", "Admin001!Secure");
  const reader = () => login("user001@example.test", "User001!Secure");

  const switchCompany = async (token: string, companyId: string) =>
    (
      await request(app)
        .post("/api/v1/auth/tenant-context")
        .set("Authorization", `Bearer ${token}`)
        .send({ companyId })
        .expect(200)
    ).body.data.accessToken as string;

  const adopt = (
    token: string,
    id: string,
    body: Record<string, unknown>,
  ) =>
    request(app)
      .put(`/api/v1/frameworks/${id}/adoption`)
      .set("Authorization", `Bearer ${token}`)
      .send(body);

  const listFrameworks = async (token: string) =>
    (
      await request(app)
        .get("/api/v1/frameworks")
        .query({ pageSize: 100 })
        .set("Authorization", `Bearer ${token}`)
        .expect(200)
    ).body.data as Array<{
      id: string;
      code: string;
      adoption: {
        isActive: boolean;
        isRecorded: boolean;
        notes: string | null;
        activatedAt: string | null;
        deactivatedAt: string | null;
      };
    }>;

  const dashboardCodes = async (token: string): Promise<string[]> =>
    (
      await request(app)
        .get("/api/v1/dashboard/summary")
        .set("Authorization", `Bearer ${token}`)
        .expect(200)
    ).body.data.analytics.frameworkCompliance.map(
      (row: { code: string }) => row.code,
    );

  const reportCodes = async (token: string): Promise<string[]> =>
    (
      await request(app)
        .get("/api/v1/reports/framework-compliance")
        .set("Authorization", `Bearer ${token}`)
        .expect(200)
    ).body.data.rows.map((row: { code: string }) => row.code);

  it("requires authentication", async () => {
    await request(app)
      .put(`/api/v1/frameworks/${frameworkA.id}/adoption`)
      .send({ isActive: false })
      .expect(401);
  });

  it("reports a framework with no recorded decision as active, and says it is a default", async () => {
    const { accessToken } = await admin();
    const row = (await listFrameworks(accessToken)).find(
      (entry) => entry.code === codeA,
    );
    expect(row?.adoption).toMatchObject({
      isActive: true,
      // Not recorded: nobody has decided, so the platform is applying its
      // default rather than reporting a choice someone made.
      isRecorded: false,
      notes: null,
      deactivatedAt: null,
    });
    expect(await dashboardCodes(accessToken)).toContain(codeA);
    expect(await reportCodes(accessToken)).toContain(codeA);
  });

  it("forbids a caller without frameworks:adopt and records nothing", async () => {
    const { accessToken } = await reader();
    await adopt(accessToken, frameworkA.id, { isActive: false }).expect(403);
    expect(
      await prisma.tenantFramework.count({
        where: { frameworkId: frameworkA.id },
      }),
    ).toBe(0);
  });

  it("rejects malformed requests before touching the database", async () => {
    const { accessToken } = await admin();
    await adopt(accessToken, frameworkA.id, {}).expect(400);
    await adopt(accessToken, frameworkA.id, { isActive: "no" }).expect(400);
    await adopt(accessToken, frameworkA.id, {
      isActive: false,
      notes: "x".repeat(2001),
    }).expect(400);
    await adopt(accessToken, "not-a-uuid", { isActive: false }).expect(400);
    await adopt(accessToken, randomUUID(), { isActive: false }).expect(404);
    expect(
      await prisma.tenantFramework.count({
        where: { frameworkId: frameworkA.id },
      }),
    ).toBe(0);
  });

  it("deactivates for the acting Company only: dashboard and report drop it, the shared master is untouched", async () => {
    const { accessToken } = await admin();
    const masterBefore = await prisma.framework.findUniqueOrThrow({
      where: { id: frameworkA.id },
    });

    const response = await adopt(accessToken, frameworkA.id, {
      isActive: false,
      notes: "  Not applicable to this site  ",
    }).expect(200);
    expect(response.body.data.adoption).toMatchObject({
      isActive: false,
      isRecorded: true,
      // Trimmed server-side, never stored with the user's padding.
      notes: "Not applicable to this site",
    });
    expect(response.body.data.adoption.deactivatedAt).toEqual(
      expect.any(String),
    );

    // The framework leaves this Company's scope everywhere it is measured…
    expect(await dashboardCodes(accessToken)).not.toContain(codeA);
    expect(await dashboardCodes(accessToken)).toContain(codeB);
    expect(await reportCodes(accessToken)).not.toContain(codeA);
    // …but stays listed, flagged, so it can be switched back on.
    const listed = (await listFrameworks(accessToken)).find(
      (entry) => entry.code === codeA,
    );
    expect(listed?.adoption).toMatchObject({ isActive: false, isRecorded: true });

    // The shared master row is byte-for-byte what it was.
    expect(
      await prisma.framework.findUniqueOrThrow({ where: { id: frameworkA.id } }),
    ).toEqual(masterBefore);
  });

  it("leaves every other Company's scope exactly as it was", async () => {
    const { accessToken, user } = await admin();
    const companyTwoMembership = user.companies.find(
      ({ code }) => code === "COM-002",
    );
    if (!companyTwoMembership) throw new Error("COM-002 fixture is unavailable");
    const otherToken = await switchCompany(accessToken, companyTwoMembership.id);

    const row = (await listFrameworks(otherToken)).find(
      (entry) => entry.code === codeA,
    );
    expect(row?.adoption).toMatchObject({ isActive: true, isRecorded: false });
    expect(await dashboardCodes(otherToken)).toContain(codeA);
    expect(await reportCodes(otherToken)).toContain(codeA);
    expect(
      await prisma.tenantFramework.count({ where: { tenantId: companyTwo } }),
    ).toBe(0);
    // And the decision is recorded against the deciding Company alone.
    expect(
      await prisma.tenantFramework.count({
        where: { tenantId: companyOne, frameworkId: frameworkA.id },
      }),
    ).toBe(1);
  });

  it("writes an append-only audit event naming the change, its author and what it replaced", async () => {
    const events = await prisma.auditEvent.findMany({
      where: {
        tenantId: companyOne,
        entityType: "FRAMEWORK",
        entityId: frameworkA.id,
        action: "FRAMEWORK_DEACTIVATED",
      },
    });
    expect(events).toHaveLength(1);
    expect(events[0]?.userId).toEqual(expect.any(String));
    expect(events[0]?.metadata).toMatchObject({
      frameworkCode: codeA,
      isActive: false,
      // First decision: the default had been in force until now.
      previousIsActive: null,
      notes: "Not applicable to this site",
    });
    // Nothing is written to any other Company's trail.
    expect(
      await prisma.auditEvent.count({
        where: { tenantId: companyTwo, entityId: frameworkA.id },
      }),
    ).toBe(0);
  });

  it("reactivates, clears the deactivation stamp and audits the reversal", async () => {
    const { accessToken } = await admin();
    const response = await adopt(accessToken, frameworkA.id, {
      isActive: true,
    }).expect(200);
    expect(response.body.data.adoption).toMatchObject({
      isActive: true,
      isRecorded: true,
      deactivatedAt: null,
    });
    expect(response.body.data.adoption.activatedAt).toEqual(expect.any(String));
    expect(await dashboardCodes(accessToken)).toContain(codeA);
    expect(await reportCodes(accessToken)).toContain(codeA);

    const reversal = await prisma.auditEvent.findFirstOrThrow({
      where: {
        tenantId: companyOne,
        entityId: frameworkA.id,
        action: "FRAMEWORK_ACTIVATED",
      },
    });
    expect(reversal.metadata).toMatchObject({
      isActive: true,
      previousIsActive: false,
    });
  });

  it("keeps one decision per Company and framework however often it changes", async () => {
    const { accessToken } = await admin();
    await adopt(accessToken, frameworkB.id, { isActive: false }).expect(200);
    await adopt(accessToken, frameworkB.id, { isActive: true }).expect(200);
    await adopt(accessToken, frameworkB.id, { isActive: false }).expect(200);
    expect(
      await prisma.tenantFramework.count({
        where: { tenantId: companyOne, frameworkId: frameworkB.id },
      }),
    ).toBe(1);
    await adopt(accessToken, frameworkB.id, { isActive: true }).expect(200);
  });

  it("is refused by the database when the author is not a member of the Company", async () => {
    // `user001` belongs to COM-001 only. Attributing a COM-002 decision to them
    // would be a forged author; the trigger is the backstop behind the API.
    const outsider = await prisma.user.findUniqueOrThrow({
      where: { email: "user001@example.test" },
      select: { id: true },
    });
    await expect(
      prisma.tenantFramework.create({
        data: {
          tenantId: companyTwo,
          frameworkId: frameworkB.id,
          updatedById: outsider.id,
        },
      }),
    ).rejects.toThrow(/member of tenant_id/);
  });

  it("is refused by the database when an active decision carries a deactivation stamp", async () => {
    const insider = await prisma.user.findUniqueOrThrow({
      where: { email: "admin001@example.test" },
      select: { id: true },
    });
    await expect(
      prisma.tenantFramework.create({
        data: {
          tenantId: companyTwo,
          frameworkId: frameworkA.id,
          isActive: true,
          deactivatedAt: new Date(),
          updatedById: insider.id,
        },
      }),
    ).rejects.toThrow(/state_stamp_consistent/);
  });
});
