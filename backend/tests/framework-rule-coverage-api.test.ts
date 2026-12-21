import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import type { PrismaClient } from "@prisma/client";
import {
  FrameworksRepository,
  FrameworksService,
} from "../src/modules/frameworks/routes.js";
import { LocalPostgresSharedMasterProvider } from "../src/providers/shared-master/local-postgres.js";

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
 * Per-rule Company coverage, and the "live mapping" rule it shares with the
 * dashboard and the framework report.
 *
 * Removing a framework from a Control soft-deactivates the mapping row instead
 * of deleting it. Coverage — a rule's, and a framework's percentage — must
 * count only live mappings, or a retired mapping would keep inflating the
 * numbers an auditor reads.
 */
describe("framework rule coverage", () => {
  let app: Express;
  let prisma: PrismaClient;
  const unique = randomUUID().slice(0, 8);
  const frameworkCode = `COVFW-${unique}`;
  let framework: { id: string };
  let covered: { id: string };
  let uncovered: { id: string };
  let adminToken: string;
  let otherCompanyToken: string;
  let implementedControlId: string;
  let plannedControlId: string;

  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

  const rules = async (token: string) =>
    (
      await request(app)
        .get(`/api/v1/frameworks/${framework.id}/rules`)
        .query({ pageSize: 100 })
        .set(auth(token))
        .expect(200)
    ).body.data as Array<{
      id: string;
      coverage?: { mappedControls: number; implementedControls: number };
    }>;

  const coverageOf = async (token: string, ruleId: string) =>
    (await rules(token)).find((rule) => rule.id === ruleId)?.coverage;

  const dashboardRow = async (token: string) =>
    (
      await request(app)
        .get("/api/v1/dashboard/summary")
        .set(auth(token))
        .expect(200)
    ).body.data.analytics.frameworkCompliance.find(
      (row: { code: string }) => row.code === frameworkCode,
    ) as { mappedControls: number; implementedControls: number } | undefined;

  const reportRow = async (token: string) =>
    (
      await request(app)
        .get("/api/v1/reports/framework-compliance")
        .set(auth(token))
        .expect(200)
    ).body.data.rows.find(
      (row: { code: string }) => row.code === frameworkCode,
    ) as { mappedControls: number; implementedControls: number } | undefined;

  const createControl = async (
    implementationStatus: "IMPLEMENTED" | "NOT_STARTED",
  ) => {
    const response = await request(app)
      .post("/api/v1/controls")
      .set(auth(adminToken))
      .send({
        title: `Coverage Control ${randomUUID()}`,
        objective: "Synthetic control for rule coverage",
        implementationStatus,
        controlType: "PREVENTIVE",
        frequency: "MONTHLY",
        verificationMethod: "Review synthetic evidence",
        frameworkIds: [framework.id],
        frameworkRuleIds: [covered.id],
      })
      .expect(201);
    return response.body.data.id as string;
  };

  beforeAll(async () => {
    ({ app } = await import("../src/app.js"));
    ({ prisma } = await import("../src/config/prisma.js"));

    framework = await prisma.framework.create({
      data: {
        code: frameworkCode,
        name: `${frameworkCode} framework`,
        version: "1",
        status: "ACTIVE",
        scopeStatus: "Certified",
      },
      select: { id: true },
    });
    covered = await prisma.frameworkRule.create({
      data: {
        frameworkId: framework.id,
        code: "R-COVERED",
        title: "A rule Controls cover",
        status: "ACTIVE",
      },
      select: { id: true },
    });
    uncovered = await prisma.frameworkRule.create({
      data: {
        frameworkId: framework.id,
        code: "R-UNCOVERED",
        title: "A rule no Control covers",
        status: "ACTIVE",
      },
      select: { id: true },
    });

    const login = await request(app)
      .post("/api/v1/auth/login")
      .send({ email: "admin001@example.test", password: "Admin001!Secure" })
      .expect(200);
    adminToken = login.body.data.accessToken;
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

    implementedControlId = await createControl("IMPLEMENTED");
    plannedControlId = await createControl("NOT_STARTED");
  });

  afterAll(async () => prisma.$disconnect());

  it("counts the Controls that cover a rule, and how many of them are implemented", async () => {
    expect(await coverageOf(adminToken, covered.id)).toEqual({
      mappedControls: 2,
      implementedControls: 1,
    });
  });

  it("reports an uncovered rule as zero covered, not as unknown", async () => {
    expect(await coverageOf(adminToken, uncovered.id)).toEqual({
      mappedControls: 0,
      implementedControls: 0,
    });
  });

  it("shows another Company none of the first Company's coverage", async () => {
    expect(await coverageOf(otherCompanyToken, covered.id)).toEqual({
      mappedControls: 0,
      implementedControls: 0,
    });
  });

  it("agrees with the framework percentage on the dashboard and in the report", async () => {
    // A rule's coverage and its framework's score are built from the same live
    // mappings, so they cannot tell different stories about the same Controls.
    expect(await dashboardRow(adminToken)).toMatchObject({
      mappedControls: 2,
      implementedControls: 1,
    });
    expect(await reportRow(adminToken)).toMatchObject({
      mappedControls: 2,
      implementedControls: 1,
    });
  });

  it("stops counting a mapping the moment it is retired, everywhere at once", async () => {
    // Removing the framework from a Control keeps its row but deactivates it.
    await request(app)
      .put(`/api/v1/controls/${plannedControlId}/framework-rules`)
      .set(auth(adminToken))
      .send({ frameworkRuleIds: [] })
      .expect(200);
    await request(app)
      .put(`/api/v1/controls/${plannedControlId}/frameworks`)
      .set(auth(adminToken))
      .send({ frameworkIds: [] })
      .expect(200);
    // The retired row is still in the database…
    expect(
      await prisma.controlFramework.count({
        where: { controlId: plannedControlId, isActive: false },
      }),
    ).toBe(1);
    // …and no longer counted.
    expect(await coverageOf(adminToken, covered.id)).toEqual({
      mappedControls: 1,
      implementedControls: 1,
    });
    expect(await dashboardRow(adminToken)).toMatchObject({
      mappedControls: 1,
      implementedControls: 1,
    });
    expect(await reportRow(adminToken)).toMatchObject({
      mappedControls: 1,
      implementedControls: 1,
    });
  });

  it("stops counting a Control that has itself been deactivated", async () => {
    await request(app)
      .post(`/api/v1/controls/${implementedControlId}/deactivate`)
      .set(auth(adminToken))
      .send({})
      .expect(200);
    expect(await coverageOf(adminToken, covered.id)).toEqual({
      mappedControls: 0,
      implementedControls: 0,
    });
    expect(await dashboardRow(adminToken)).toMatchObject({
      mappedControls: 0,
    });
  });

  it("omits coverage entirely when the caller may not read Controls", async () => {
    // The service is exercised directly: the field's absence must mean "not
    // permitted", so that no caller can mistake it for "zero covered".
    const service = new FrameworksService(
      new LocalPostgresSharedMasterProvider(prisma),
      new FrameworksRepository(prisma),
    );
    const company = await prisma.tenant.findUniqueOrThrow({
      where: { code: "COM-001" },
    });
    const withoutControls = await service.rules(
      framework.id,
      { page: 1, pageSize: 100 },
      { tenantId: company.id, permissions: ["frameworks:read"] },
    );
    for (const rule of withoutControls.data) {
      expect(rule).not.toHaveProperty("coverage");
    }
    const withControls = await service.rules(
      framework.id,
      { page: 1, pageSize: 100 },
      { tenantId: company.id, permissions: ["frameworks:read", "controls:read"] },
    );
    for (const rule of withControls.data) {
      expect(rule).toHaveProperty("coverage");
    }
  });
});
