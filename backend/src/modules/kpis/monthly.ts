import { Prisma, type PrismaClient } from "@prisma/client";
import { Router } from "express";
import { z } from "zod";
import { AppError, notFound } from "../../common/errors/app-error.js";
import {
  asyncHandler,
  permit,
  validate,
} from "../../common/middleware/http.js";
import { ok } from "../../common/responses/envelope.js";

export const specification = z
  .object({
    reference: z.string().min(1),
    collector: z.string(),
    details: z.string(),
    numerator: z.string().min(1),
    denominator: z.string(),
    formula: z.enum(["PERCENT", "PER_1000", "AVERAGE", "COUNT"]),
    review: z.string(),
  })
  .strict();
export const sourceIndex = z.array(
  z
    .object({
      number: z.number().int().positive(),
      category: z.string(),
      topic: z.string(),
      name: z.string(),
    })
    .strict(),
);
const period = z
  .object({ month: z.string().regex(/^[1-9]\d{3}-(0[1-9]|1[0-2])$/) })
  .strict();
const value = z.string().regex(/^\d{1,12}(\.\d{1,4})?$/);
const submission = period.extend({
  rows: z
    .array(
      z
        .object({
          configurationId: z.string().uuid(),
          version: z.number().int().nonnegative().max(2147483646),
          numerator: value,
          denominator: value.nullable(),
        })
        .strict(),
    )
    .min(1)
    .max(100)
    .refine(
      (rows) =>
        new Set(rows.map((r) => r.configurationId)).size === rows.length,
    ),
});

export function calculateMonthly(
  formula: z.infer<typeof specification>["formula"],
  a: string,
  b: string | null,
) {
  const numerator = new Prisma.Decimal(value.parse(a));
  if (formula === "COUNT") {
    if (b !== null || !numerator.isInteger())
      throw new AppError(
        400,
        "COUNT_REQUIRED",
        "Enter a whole count without a denominator.",
      );
    return numerator;
  }
  if (
    b === null ||
    !new Prisma.Decimal(value.parse(b)).isPositive() ||
    new Prisma.Decimal(b).isZero()
  )
    throw new AppError(
      400,
      "DENOMINATOR_REQUIRED",
      "The denominator must be greater than zero.",
    );
  return numerator
    .times(formula === "PER_1000" ? 1000 : formula === "PERCENT" ? 100 : 1)
    .dividedBy(b)
    .toDecimalPlaces(6);
}

async function catalogue(tx: Prisma.TransactionClient, tenantId: string) {
  const sheet = await tx.kpiMonthlyCatalogue.findUnique({
    where: { tenantId },
    include: {
      framework: { select: { name: true, version: true, status: true } },
    },
  });
  if (!sheet || sheet.framework.status !== "ACTIVE")
    throw notFound("No monthly indicators configured.");
  const adoption = await tx.tenantFramework.findUnique({
    where: {
      tenantId_frameworkId: { tenantId, frameworkId: sheet.frameworkId },
    },
  });
  if (adoption?.isActive === false)
    throw new AppError(
      409,
      "FRAMEWORK_DISABLED",
      "Activate the framework in Frameworks to resume monthly entry.",
    );
  const specs = z
    .record(z.string().uuid(), specification)
    .parse(sheet.specifications);
  const configs = await tx.kpiConfiguration.findMany({
    where: {
      tenantId,
      id: { in: Object.keys(specs) },
      deletedAt: null,
      status: "ACTIVE",
      enabled: true,
      definition: { status: "ACTIVE" },
    },
    select: {
      id: true,
      definition: { select: { name: true, code: true, unit: true } },
      department: { select: { name: true } },
      owner: { select: { fullName: true } },
    },
    orderBy: { definition: { code: "asc" } },
  });
  return { sheet, specs, configs };
}

export const monthlyRoutes = (db: PrismaClient) => {
  const router = Router();
  router.use(permit("kpis:read"));
  router.get(
    "/",
    validate(period, "query"),
    asyncHandler(async (req, res) => {
      const { tenantId } = req.auth!;
      const { month } = period.parse(req.query);
      const { sheet, configs, specs } = await catalogue(db, tenantId);
      const saved = await db.kpiMonthlyEntry.findMany({
        where: { tenantId, month },
        select: {
          configurationId: true,
          numerator: true,
          denominator: true,
          result: true,
          version: true,
          updatedAt: true,
          updatedBy: { select: { fullName: true } },
        },
      });
      const byConfig = new Map(saved.map((row) => [row.configurationId, row]));
      const periods = await db.kpiMonthlyEntry.groupBy({
        by: ["month"],
        where: { tenantId },
        orderBy: { month: "desc" },
      });
      return ok(res, {
        month,
        months: periods.map((row) => row.month),
        source: sheet.source,
        framework: sheet.framework,
        index: sourceIndex.parse(sheet.sourceIndex),
        rows: configs.map((c) => ({
          id: c.id,
          ...c.definition,
          owner: c.owner.fullName,
          department: c.department?.name ?? "Unassigned",
          ...specs[c.id],
          saved: byConfig.get(c.id) ?? null,
        })),
      });
    }),
  );
  router.put(
    "/",
    permit("kpi-actual:write"),
    validate(submission),
    asyncHandler(async (req, res) => {
      const { tenantId, userId } = req.auth!;
      const { month, rows } = submission.parse(req.body);
      const result = await db.$transaction(
        async (tx) => {
          const { configs, specs } = await catalogue(tx, tenantId);
          const allowed = new Map(configs.map((c) => [c.id, c]));
          const changes = [];
          for (const {
            configurationId,
            version,
            numerator,
            denominator,
          } of rows.sort((a, b) =>
            a.configurationId.localeCompare(b.configurationId),
          )) {
            const spec = specs[configurationId],
              config = allowed.get(configurationId);
            if (!spec || !config)
              throw notFound("Monthly indicator unavailable for this company.");
            const calculated = calculateMonthly(
              spec.formula,
              numerator,
              denominator,
            );
            const key = { tenantId, month, configurationId };
            const data = {
              numerator,
              denominator,
              result: calculated,
              updatedById: userId,
            };
            if (version === 0) {
              const inserted = await tx.kpiMonthlyEntry.createMany({
                data: [{ ...key, ...data }],
                skipDuplicates: true,
              });
              if (!inserted.count) throw conflict();
            } else {
              const changed = await tx.kpiMonthlyEntry.updateMany({
                where: { ...key, version },
                data: { ...data, version: { increment: 1 } },
              });
              if (!changed.count) throw conflict();
            }
            changes.push({
              configurationId,
              code: config.definition.code,
              month,
              version: version + 1,
              numerator,
              denominator,
              formula: spec.formula,
              result: calculated.toString(),
            });
          }
          await tx.auditEvent.createMany({
            data: changes.map((change) => ({
              tenantId,
              userId,
              action: "KPI_MONTHLY_SAVED",
              entityType: "KPI_CONFIGURATION",
              entityId: change.configurationId,
              metadata: change,
            })),
          });
          return changes;
        },
        { timeout: 15000 },
      );
      return ok(res, result);
    }),
  );
  return router;
};
const conflict = () =>
  new AppError(
    409,
    "STALE_VERSION",
    "Another person saved this month. Copy your edits, reload and review the latest values.",
  );
