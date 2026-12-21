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
 * Dashboard drill-through.
 *
 * A bar or heat-map cell that opens a register is only honest if the register
 * shows exactly the rows the figure counted. These tests hold that invariant
 * for every CAPA aging band and every risk heat-map cell, rather than pinning
 * particular numbers, and then check the filters that make it possible.
 */
describe("dashboard drill-through", () => {
  let app: Express;
  let prisma: PrismaClient;
  let adminToken: string;
  let adminId: string;
  let otherCompanyToken: string;
  const unique = randomUUID().slice(0, 8);

  const DAY = 86_400_000;
  const dayOffset = (days: number) =>
    new Date(Date.now() + days * DAY).toISOString().slice(0, 10);

  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const analytics = async (token: string) =>
    (
      await request(app)
        .get("/api/v1/dashboard/summary")
        .set(auth(token))
        .expect(200)
    ).body.data.analytics;

  /** One open CAPA per aging band, keyed by band, created with a known due date. */
  const capaByBand = new Map<string, { id: string; code: string }>();
  let noDueDateCapa: { id: string; code: string };
  let cancelledCapa: { id: string; code: string };

  const BAND_OFFSETS: Record<string, number> = {
    OVERDUE_90_PLUS: -120,
    OVERDUE_61_90: -70,
    OVERDUE_31_60: -40,
    OVERDUE_1_30: -10,
    DUE_SOON: 10,
    SCHEDULED: 60,
  };

  const createCapa = async (body: Record<string, unknown>) =>
    (
      await request(app)
        .post("/api/v1/capas")
        .set(auth(adminToken))
        .send({ priority: "MEDIUM", rootCause: "Synthetic root cause", ...body })
        .expect(201)
    ).body.data as { id: string; code: string };

  // Not `async`: callers chain `.expect(...)` on the supertest request itself.
  const listCapas = (token: string, query: Record<string, string>) =>
    request(app)
      .get("/api/v1/capas")
      .query({ pageSize: "100", ...query })
      .set(auth(token));

  const bandWindow = (filter: {
    dueFrom?: string;
    dueTo?: string;
    noDueDate?: true;
  }): Record<string, string> => ({
    lifecycle: "open",
    ...(filter.noDueDate ? { noDueDate: "true" } : {}),
    ...(filter.dueFrom ? { dueFrom: filter.dueFrom } : {}),
    ...(filter.dueTo ? { dueTo: filter.dueTo } : {}),
  });

  beforeAll(async () => {
    ({ app } = await import("../src/app.js"));
    ({ prisma } = await import("../src/config/prisma.js"));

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
        .set(auth(adminToken))
        .send({ companyId: companyTwo.id })
        .expect(200)
    ).body.data.accessToken;

    for (const [band, offset] of Object.entries(BAND_OFFSETS)) {
      capaByBand.set(
        band,
        await createCapa({
          title: `Drill ${band} ${unique}`,
          dueDate: dayOffset(offset),
        }),
      );
    }
    noDueDateCapa = await createCapa({ title: `Drill undated ${unique}` });
    cancelledCapa = await createCapa({
      title: `Drill cancelled ${unique}`,
      dueDate: dayOffset(-120),
    });
    await request(app)
      .patch(`/api/v1/capas/${cancelledCapa.id}`)
      .set(auth(adminToken))
      .send({ status: "CANCELLED" })
      .expect(200);
  });

  afterAll(async () => prisma.$disconnect());

  describe("CAPA aging", () => {
    it("opens exactly the CAPAs each aging band counted, for every band", async () => {
      const { capaAging } = await analytics(adminToken);
      expect(capaAging.length).toBeGreaterThan(0);
      for (const band of capaAging as Array<{
        key: string;
        count: number;
        filter: { dueFrom?: string; dueTo?: string; noDueDate?: true };
      }>) {
        const response = await listCapas(adminToken, bandWindow(band.filter));
        expect(response.status, band.key).toBe(200);
        // The register's total equals the bar's count, band by band.
        expect(response.body.meta.total, band.key).toBe(band.count);
      }
    });

    it("places each CAPA in exactly one band's drill-through", async () => {
      const { capaAging } = await analytics(adminToken);
      const lists = new Map<string, string[]>();
      for (const band of capaAging as Array<{
        key: string;
        filter: { dueFrom?: string; dueTo?: string; noDueDate?: true };
      }>) {
        const response = await listCapas(adminToken, bandWindow(band.filter));
        lists.set(
          band.key,
          response.body.data.map((row: { code: string }) => row.code),
        );
      }
      for (const [band, capa] of capaByBand) {
        for (const [key, codes] of lists) {
          // Present in its own band, absent from every other.
          expect(codes.includes(capa.code), `${capa.code} in ${key}`).toBe(
            key === band,
          );
        }
      }
      expect(lists.get("NO_DUE_DATE")).toContain(noDueDateCapa.code);
    });

    it("keeps a cancelled CAPA out of every open band", async () => {
      const { capaAging } = await analytics(adminToken);
      for (const band of capaAging as Array<{
        key: string;
        filter: { dueFrom?: string; dueTo?: string; noDueDate?: true };
      }>) {
        const response = await listCapas(adminToken, bandWindow(band.filter));
        expect(
          response.body.data.map((row: { code: string }) => row.code),
          band.key,
        ).not.toContain(cancelledCapa.code);
      }
    });

    it("filters by lifecycle: open, closed, and a specific status beating the lifecycle", async () => {
      const open = await listCapas(adminToken, { lifecycle: "open" });
      const codes = (response: request.Response) =>
        response.body.data.map((row: { code: string }) => row.code);
      expect(codes(open)).toContain(capaByBand.get("DUE_SOON")!.code);
      expect(codes(open)).not.toContain(cancelledCapa.code);

      const closed = await listCapas(adminToken, { lifecycle: "closed" });
      expect(codes(closed)).toContain(cancelledCapa.code);
      expect(codes(closed)).not.toContain(capaByBand.get("DUE_SOON")!.code);

      // A specific status is more precise than the coarse lifecycle, so it wins.
      const specific = await listCapas(adminToken, {
        lifecycle: "open",
        status: "CANCELLED",
      });
      expect(codes(specific)).toContain(cancelledCapa.code);
    });

    it("finds undated CAPAs with noDueDate and no dated CAPA", async () => {
      const response = await listCapas(adminToken, { noDueDate: "true" });
      const rows = response.body.data as Array<{
        code: string;
        dueDate: string | null;
      }>;
      expect(rows.map((row) => row.code)).toContain(noDueDateCapa.code);
      for (const row of rows) expect(row.dueDate).toBeNull();
    });

    it("does not show another Company any of these CAPAs", async () => {
      const response = await listCapas(otherCompanyToken, {});
      const codes: string[] = response.body.data.map(
        (row: { code: string }) => row.code,
      );
      for (const capa of [...capaByBand.values(), noDueDateCapa, cancelledCapa]) {
        expect(codes).not.toContain(capa.code);
      }
      // …and the other Company's own bands are built from its own rows.
      const theirs = await analytics(otherCompanyToken);
      for (const band of theirs.capaAging as Array<{
        key: string;
        count: number;
        filter: { dueFrom?: string; dueTo?: string; noDueDate?: true };
      }>) {
        const list = await listCapas(otherCompanyToken, bandWindow(band.filter));
        expect(list.body.meta.total, band.key).toBe(band.count);
      }
    });

    it("rejects a malformed drill-through query instead of ignoring it", async () => {
      await listCapas(adminToken, { lifecycle: "bogus" }).expect(400);
      await listCapas(adminToken, { noDueDate: "maybe" }).expect(400);
      await listCapas(adminToken, {
        dueFrom: "2026-12-31",
        dueTo: "2026-01-01",
      }).expect(400);
      await listCapas(adminToken, { dueFrom: "31/12/2026" }).expect(400);
    });
  });

  describe("risk heat map", () => {
    const createRisk = async (
      likelihood: number,
      impact: number,
      title: string,
    ) =>
      (
        await request(app)
          .post("/api/v1/risks")
          .set(auth(adminToken))
          .send({
            title,
            description: "Synthetic heat-map risk",
            category: "Operations",
            inherentLikelihood: likelihood,
            inherentImpact: impact,
            ownerId: adminId,
          })
          .expect(201)
      ).body.data as { id: string; code: string };

    const listRisks = (token: string, query: Record<string, string | number>) =>
      request(app)
        .get("/api/v1/risks")
        .query({ pageSize: "100", lifecycle: "active", ...query })
        .set(auth(token));

    let twoByThree: { id: string; code: string }[] = [];
    let fourByFive: { id: string; code: string };

    beforeAll(async () => {
      twoByThree = [
        await createRisk(2, 3, `Heat 2x3 first ${unique}`),
        await createRisk(2, 3, `Heat 2x3 second ${unique}`),
      ];
      fourByFive = await createRisk(4, 5, `Heat 4x5 ${unique}`);
    });

    it("opens exactly the risks each heat-map cell counted, for every cell", async () => {
      const { riskHeatMap } = await analytics(adminToken);
      expect(riskHeatMap.cells.length).toBeGreaterThan(0);
      for (const cell of riskHeatMap.cells as Array<{
        likelihood: number;
        impact: number;
        count: number;
      }>) {
        const response = await listRisks(adminToken, {
          inherentLikelihood: cell.likelihood,
          inherentImpact: cell.impact,
        });
        expect(response.status).toBe(200);
        expect(
          response.body.meta.total,
          `L${cell.likelihood}×I${cell.impact}`,
        ).toBe(cell.count);
      }
    });

    it("places each risk in its own cell and no other", async () => {
      const inCell = async (likelihood: number, impact: number) =>
        (
          await listRisks(adminToken, {
            inherentLikelihood: likelihood,
            inherentImpact: impact,
          })
        ).body.data.map((row: { code: string }) => row.code) as string[];
      const cell23 = await inCell(2, 3);
      for (const risk of twoByThree) expect(cell23).toContain(risk.code);
      expect(cell23).not.toContain(fourByFive.code);
      expect(await inCell(4, 5)).toContain(fourByFive.code);
    });

    it("lets either axis be used alone", async () => {
      const byLikelihood = await listRisks(adminToken, { inherentLikelihood: 2 });
      for (const row of byLikelihood.body.data as Array<{
        inherentLikelihood: number;
      }>) {
        expect(row.inherentLikelihood).toBe(2);
      }
      const byImpact = await listRisks(adminToken, { inherentImpact: 5 });
      for (const row of byImpact.body.data as Array<{ inherentImpact: number }>) {
        expect(row.inherentImpact).toBe(5);
      }
    });

    it("rejects a score outside the 1-5 assessment scale", async () => {
      await listRisks(adminToken, { inherentLikelihood: 0 }).expect(400);
      await listRisks(adminToken, { inherentImpact: 6 }).expect(400);
      await listRisks(adminToken, { inherentImpact: "high" }).expect(400);
    });

    it("never shows another Company this Company's risks", async () => {
      const response = await listRisks(otherCompanyToken, {
        inherentLikelihood: 4,
        inherentImpact: 5,
      });
      expect(
        response.body.data.map((row: { code: string }) => row.code),
      ).not.toContain(fourByFive.code);
    });
  });

  describe("report rows", () => {
    it("carries a record id on each record-based report row without exporting it", async () => {
      const gap = (
        await request(app)
          .post("/api/v1/gaps")
          .set(auth(adminToken))
          .send({
            title: `Drill gap ${unique}`,
            description: "Synthetic gap for report linking",
            severity: "MAJOR",
            source: "Internal Audit",
          })
          .expect(201)
      ).body.data as { id: string; code: string };

      const report = (
        await request(app).get("/api/v1/reports/gaps").set(auth(adminToken)).expect(200)
      ).body.data;
      const row = report.rows.find(
        (entry: { code: string }) => entry.code === gap.code,
      );
      // The row links to its record…
      expect(row.id).toBe(gap.id);
      // …but `id` is not a column, so it is not part of the report's shape.
      expect(
        report.columns.map((column: { key: string }) => column.key),
      ).not.toContain("id");

      const csv = (
        await request(app)
          .get("/api/v1/reports/gaps/export.csv")
          .set(auth(adminToken))
          .expect(200)
      ).text;
      // The record's UUID never reaches an export a client might circulate.
      expect(csv).not.toContain(gap.id);
      expect(csv).toContain(gap.code);
    });

    it("gives the framework report a framework id to link to", async () => {
      const report = (
        await request(app)
          .get("/api/v1/reports/framework-compliance")
          .set(auth(adminToken))
          .expect(200)
      ).body.data;
      for (const row of report.rows as Array<{ id?: string }>) {
        expect(row.id).toEqual(expect.any(String));
      }
    });

    it("keeps the id out of the CSV for every record-based report", async () => {
      for (const key of [
        "framework-compliance",
        "evidence-status",
        "risks",
        "gaps",
        "capa-aging",
        "policy-review",
        "kpi-target-actual",
      ]) {
        const csv = (
          await request(app)
            .get(`/api/v1/reports/${key}/export.csv`)
            .set(auth(adminToken))
            .expect(200)
        ).text;
        const header = csv.split("\n")[0]!.toLowerCase();
        expect(header, key).not.toMatch(/(^|,)"?(id|kpidefinitionid)"?(,|$)/);
      }
    });
  });
});
