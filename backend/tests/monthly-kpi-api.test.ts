import { it, expect, afterAll } from "vitest";
import request from "supertest";
import { prisma } from "../src/config/prisma.js";
import { app } from "../src/app.js";
import { signAccessToken } from "../src/common/security/tokens.js";

if (
  process.env.INTEGRATION_TEST_RUNNER !== "isolated-postgres" ||
  !process.env.DATABASE_URL_TEST ||
  process.env.DATABASE_URL !== process.env.DATABASE_URL_TEST ||
  process.env.NODE_ENV !== "test"
)
  throw Error("Run via isolated database runner");
afterAll(async () => prisma.$disconnect());
it("isolates collection, checks write permission and keeps one audited value per month", async () => {
  const actor = await prisma.user.findUniqueOrThrow({
    where: { email: "admin001@example.test" },
  });
  const first = await prisma.tenant.findUniqueOrThrow({
    where: { code: "COM-001" },
  });
  const second = await prisma.tenant.findUniqueOrThrow({
    where: { code: "COM-002" },
  });
  const framework = await prisma.framework.findFirstOrThrow();
  const config = await prisma.kpiConfiguration.findFirstOrThrow({
    where: { tenantId: first.id },
  });
  const other = await prisma.kpiConfiguration.findFirstOrThrow({
    where: { tenantId: second.id },
  });
  for (const row of [config, other]) {
    await prisma.kpiMonthlyCatalogue.create({
      data: {
        tenantId: row.tenantId,
        source: "Fixture",
        frameworkId: framework.id,
        sourceIndex: [],
        specifications: {
          [row.id]: {
            reference: "Ref 001",
            collector: "",
            details: "",
            numerator: "A",
            denominator: "B",
            formula: "PERCENT",
            review: "",
          },
        },
      },
    });
  }
  const token = (tenantId: string, write = true) =>
    "Bearer " +
    signAccessToken({
      sub: actor.id,
      tenantId,
      permissions: write ? ["kpis:read", "kpi-actual:write"] : ["kpis:read"],
    });
  const url = "/api/v1/kpi-monthly";
  const month = "2026-10";
  const row = {
    configurationId: config.id,
    numerator: "5",
    denominator: "25",
    version: 0,
  };
  const put = (auth: string, body: unknown) =>
    request(app)
      .put(url)
      .set("Authorization", auth)
      .send(body as object);
  const get = (id: string, m = month) =>
    request(app)
      .get(url + "?month=" + m)
      .set("Authorization", token(id))
      .expect(200);
  const auth = token(first.id);
  await request(app).get(url).expect(401);
  await put(auth, { month: "2026-13", rows: [row] }).expect(400);
  await put(auth, { month, rows: [row, row] }).expect(400);
  await put(auth, { month, rows: [{ ...row, denominator: "0" }] }).expect(400);
  await put(auth, { month, tenantId: second.id, rows: [row] }).expect(400);
  await put(token(first.id, false), { month, rows: [row] }).expect(403);
  await put(token(second.id), { month, rows: [row] }).expect(404);
  await put(auth, {
    month,
    rows: [row, { ...row, configurationId: other.id }],
  }).expect(404);
  expect((await get(first.id)).body.data.rows[0].saved).toBeNull();
  await put(auth, { month, rows: [row] }).expect(200);
  await put(auth, { month, rows: [row] }).expect(409);
  expect((await get(first.id)).body.data.rows[0].saved.result).toBe("20");
  expect((await get(second.id)).body.data.rows[0].saved).toBeNull();
  expect((await get(first.id, "2026-11")).body.data.rows[0].saved).toBeNull();
  const edit = { ...row, version: 1, numerator: "0" };
  await put(auth, { month, rows: [edit] }).expect(200);
  await put(auth, { month, rows: [edit] }).expect(409);
  expect((await get(first.id)).body.data.rows[0].saved).toMatchObject({
    version: 2,
    result: "0",
    numerator: "0",
    denominator: "25",
  });
  expect(
    await prisma.auditEvent.count({
      where: { tenantId: first.id, action: "KPI_MONTHLY_SAVED" },
    }),
  ).toBe(2);
});
