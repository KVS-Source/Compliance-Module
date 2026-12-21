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
 * The KPI catalogue's declared framework mapping and the single-KPI detail.
 *
 * A KPI definition is shared master data; everything Company-specific about it
 * — configuration, owners, measured performance — is read through the token's
 * Company. These tests hold that boundary, and hold the catalogue to showing
 * the mapping the workbook declared instead of the "—" it used to print.
 */
describe("KPI catalogue mapping and KPI detail", () => {
  let app: Express;
  let prisma: PrismaClient;
  const unique = randomUUID().slice(0, 8);
  const frameworkCode = `KPIFW-${unique}`;
  let framework: { id: string };
  let definition: { id: string; code: string };
  let adminToken: string;
  let adminId: string;
  let otherCompanyToken: string;

  const get = (token: string, path: string) =>
    request(app).get(`/api/v1${path}`).set("Authorization", `Bearer ${token}`);

  beforeAll(async () => {
    ({ app } = await import("../src/app.js"));
    ({ prisma } = await import("../src/config/prisma.js"));

    framework = await prisma.framework.create({
      data: {
        code: frameworkCode,
        name: `${frameworkCode} framework`,
        version: "2020",
        status: "ACTIVE",
        scopeStatus: "Certified",
      },
      select: { id: true },
    });
    // The mapping text mixes every kind of entry the workbook writes: a
    // framework with a version and clause, one nobody has loaded, a company-wide
    // statement, and a citation that itself contains parentheses.
    definition = await prisma.kpiDefinition.create({
      data: {
        code: `KPI-DETAIL-${unique}`,
        name: `Synthetic detail KPI ${unique}`,
        unit: "Count",
        direction: "HIGHER_IS_BETTER",
        frequency: "QUARTERLY",
        status: "ACTIVE",
        frameworkMapping: `${frameworkCode}:2020 (4.1, 4.2); UNLOADED-${unique} (9.9); All frameworks; ${frameworkCode} (§1(a)(2))`,
        defaultDataSource: "Manual Entry",
        ownerSuggestion: "Assurance Lead",
      },
      select: { id: true, code: true },
    });

    const login = await request(app)
      .post("/api/v1/auth/login")
      .send({ email: "admin001@example.test", password: "Admin001!Secure" })
      .expect(200);
    adminToken = login.body.data.accessToken;
    adminId = login.body.data.user.id;
    const companyTwo = login.body.data.user.companies.find(
      ({ code }: { code: string }) => code === "COM-002",
    );
    otherCompanyToken = (
      await request(app)
        .post("/api/v1/auth/tenant-context")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ companyId: companyTwo.id })
        .expect(200)
    ).body.data.accessToken;

    // Configure the KPI in COM-001 only, with two measured quarters: one that
    // meets its target and one that misses it.
    const configuration = await request(app)
      .post("/api/v1/kpi-configurations")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        kpiDefinitionId: definition.id,
        ownerId: adminId,
        productService: `Detail ${unique}`,
        reviewFrequency: "QUARTERLY",
        effectiveFrom: "2026-04-01",
        enabled: true,
        requiresEvidence: false,
        requiresApproval: false,
      })
      .expect(201);
    const configurationId = configuration.body.data.id as string;
    for (const [period, start, end, actual] of [
      ["FY26-27 Q1", "2026-04-01", "2026-06-30", "120"],
      ["FY26-27 Q2", "2026-07-01", "2026-09-30", "50"],
    ] as const) {
      const target = await request(app)
        .post("/api/v1/kpi-targets")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          kpiConfigurationId: configurationId,
          code: `KTG-DETAIL-${unique}-${period.slice(-2)}`,
          period,
          periodStart: start,
          periodEnd: end,
          targetValue: "100.0000",
          effectiveFrom: start,
          effectiveTo: end,
        })
        .expect(201);
      await request(app)
        .post(`/api/v1/kpi-targets/${target.body.data.id}/submit`)
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(200);
      await request(app)
        .post("/api/v1/kpi-actuals")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ kpiConfigurationId: configurationId, period, actualValue: actual })
        .expect(201);
    }
  });

  afterAll(async () => prisma.$disconnect());

  describe("catalogue", () => {
    it("shows the declared framework mapping rather than a dash", async () => {
      const entries = (await get(adminToken, "/kpis/catalogue").expect(200)).body
        .data as Array<{ id: string; framework: string | null }>;
      const entry = entries.find(({ id }) => id === definition.id);
      expect(entry?.framework).toContain(`${frameworkCode}:2020 (4.1, 4.2)`);
    });

    it("resolves each entry to a framework only when it names exactly one", async () => {
      const entries = (await get(adminToken, "/kpis/catalogue").expect(200)).body
        .data as Array<{
        id: string;
        frameworkLinks: Array<{
          label: string;
          clauses: string | null;
          scope: string;
          frameworkId: string | null;
        }>;
      }>;
      const links = entries.find(({ id }) => id === definition.id)!.frameworkLinks;
      expect(links).toHaveLength(4);
      expect(links[0]).toMatchObject({
        label: `${frameworkCode}:2020`,
        clauses: "4.1, 4.2",
        scope: "framework",
        frameworkId: framework.id,
      });
      // A framework nobody has loaded stays readable text, never a guess.
      expect(links[1]).toMatchObject({
        scope: "unresolved",
        frameworkId: null,
        clauses: "9.9",
      });
      expect(links[2]).toMatchObject({ scope: "all", frameworkId: null });
      // A citation with its own parentheses is kept whole and still resolves.
      expect(links[3]).toMatchObject({
        clauses: "§1(a)(2)",
        scope: "framework",
        frameworkId: framework.id,
      });
    });

    it("carries the workbook's suggested owner role and data source, labelled as such", async () => {
      const entries = (await get(adminToken, "/kpis/catalogue").expect(200)).body
        .data as Array<{
        id: string;
        ownerSuggestion: string | null;
        defaultDataSource: string | null;
        owners: string[];
      }>;
      const entry = entries.find(({ id }) => id === definition.id)!;
      expect(entry.ownerSuggestion).toBe("Assurance Lead");
      expect(entry.defaultDataSource).toBe("Manual Entry");
      // The suggestion is advisory: the binding owner is the configuration's.
      expect(entry.owners).not.toContain("Assurance Lead");
    });
  });

  describe("detail", () => {
    it("requires authentication", async () => {
      await request(app)
        .get(`/api/v1/kpis/catalogue/${definition.id}`)
        .expect(401);
    });

    it("returns the entry with this Company's measured performance", async () => {
      const { body } = await get(
        adminToken,
        `/kpis/catalogue/${definition.id}`,
      ).expect(200);
      const kpi = body.data;
      expect(kpi).toMatchObject({
        id: definition.id,
        code: definition.code,
        unit: "Count",
        frequency: "QUARTERLY",
        configurationStatus: "ACTIVE",
        configurationCount: 1,
        activeConfigurationCount: 1,
      });
      expect(kpi.frameworkLinks).toHaveLength(4);
      expect(kpi.summary).toMatchObject({
        measured: 2,
        meetingTarget: 1,
        missingTarget: 1,
        achievementRate: 50,
      });
      // Newest period first: the Q2 miss is the latest actual.
      expect(kpi.summary.latest).toMatchObject({
        period: "FY26-27 Q2",
        actualValue: 50,
        targetValue: 100,
        targetMet: false,
      });
    });

    it("reports the same figures the KPI analytics page does for this KPI", async () => {
      const detail = (
        await get(adminToken, `/kpis/catalogue/${definition.id}`).expect(200)
      ).body.data.summary;
      const analytics = (await get(adminToken, "/kpis/analytics").expect(200))
        .body.data;
      // The detail's total is a slice of the analytics total, never larger, and
      // its missed actuals are the ones analytics lists for this KPI.
      expect(detail.measured).toBeLessThanOrEqual(analytics.summary.measured);
      const missed = analytics.missedKpis.filter(
        (row: { definitionCode: string }) =>
          row.definitionCode === definition.code,
      );
      expect(missed).toHaveLength(detail.missingTarget);
      // Each missed row links back to this definition.
      for (const row of missed) expect(row.definitionId).toBe(definition.id);
    });

    it("shows another Company the same KPI as unconfigured, with none of the first Company's figures", async () => {
      const kpi = (
        await get(otherCompanyToken, `/kpis/catalogue/${definition.id}`).expect(
          200,
        )
      ).body.data;
      expect(kpi).toMatchObject({
        id: definition.id,
        configurationStatus: "NOT_CONFIGURED",
        configurationCount: 0,
        owners: [],
        departments: [],
      });
      expect(kpi.summary).toMatchObject({
        measured: 0,
        meetingTarget: 0,
        achievementRate: null,
        latest: null,
      });
      // The shared definition itself is identical for both Companies.
      expect(kpi.framework).toContain(frameworkCode);
    });

    it("excludes a disabled configuration from measured totals but keeps the KPI visible", async () => {
      const configuration = await prisma.kpiConfiguration.findFirstOrThrow({
        where: { kpiDefinitionId: definition.id, deletedAt: null },
        select: { id: true },
      });
      await request(app)
        .patch(`/api/v1/kpi-configurations/${configuration.id}`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ enabled: false })
        .expect(200);
      try {
        const kpi = (
          await get(adminToken, `/kpis/catalogue/${definition.id}`).expect(200)
        ).body.data;
        expect(kpi.configurationStatus).toBe("CONFIGURED_INACTIVE");
        expect(kpi.activeConfigurationCount).toBe(0);
        // Switched off means no longer measured — the same rule the dashboard
        // applies — while its recorded actuals remain in the database.
        expect(kpi.summary.measured).toBe(0);
        expect(
          await prisma.kpiActual.count({
            where: { kpiConfigurationId: configuration.id, deletedAt: null },
          }),
        ).toBe(2);
      } finally {
        await request(app)
          .patch(`/api/v1/kpi-configurations/${configuration.id}`)
          .set("Authorization", `Bearer ${adminToken}`)
          .send({ enabled: true })
          .expect(200);
      }
    });

    it("answers 404 for an unknown definition and 400 for a malformed id", async () => {
      await get(adminToken, `/kpis/catalogue/${randomUUID()}`).expect(404);
      await get(adminToken, "/kpis/catalogue/not-a-uuid").expect(400);
    });

    it("does not let the new route shadow the static catalogue routes", async () => {
      await get(adminToken, "/kpis/catalogue").expect(200);
      await get(adminToken, "/kpis/frequencies").expect(200);
      await get(adminToken, "/kpis/analytics").expect(200);
    });
  });
});
