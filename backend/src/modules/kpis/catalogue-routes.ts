import { Router, type Request, type Response } from "express";
import { z } from "zod";
import {
  asyncHandler,
  permit,
  validate,
} from "../../common/middleware/http.js";
import { ok } from "../../common/responses/envelope.js";
import type {
  KpiAnalyticsFilters,
  KpiCatalogueService,
} from "./catalogue-service.js";

/**
 * KPI Catalogue, Frequency Master and KPI Analytics.
 *
 * Company scope is never a query parameter: it comes from the authenticated
 * token, so a caller cannot ask for another Company's figures.
 */
const analyticsQuerySchema = z
  .object({
    frequency: z
      .enum([
        "DAILY",
        "WEEKLY",
        "MONTHLY",
        "QUARTERLY",
        "HALF_YEARLY",
        "ANNUAL",
        "CONTINUOUS",
        "PER_EVENT",
        "ONE_TIME",
      ])
      .optional(),
    ownerId: z.string().uuid().optional(),
    departmentId: z.string().uuid().optional(),
    period: z.string().trim().min(1).max(48).optional(),
  })
  .strict();

const definitionParamsSchema = z.object({ definitionId: z.string().uuid() });

const traceabilityQuerySchema = z
  .object({
    definitionId: z.string().uuid().optional(),
    period: z.string().trim().min(1).max(48).optional(),
  })
  .strict();

export const kpiCatalogueRoutes = (service: KpiCatalogueService) => {
  const router = Router();

  router.get(
    "/traceability",
    permit("kpis:read"),
    permit("evidence:read"),
    permit("controls:read"),
    permit("frameworks:read"),
    permit("policies:read"),
    permit("risk:read"),
    validate(traceabilityQuerySchema, "query"),
    asyncHandler(async (req: Request, res: Response) =>
      ok(
        res,
        await service.traceability(
          req.auth!.tenantId,
          req.query as { definitionId?: string; period?: string },
        ),
      ),
    ),
  );

  router.get(
    "/catalogue",
    permit("kpis:read"),
    asyncHandler(async (req: Request, res: Response) =>
      ok(res, await service.catalogue(req.auth!.tenantId)),
    ),
  );

  // One KPI for its detail page. A path segment under /catalogue, so it cannot
  // shadow /traceability, /frequencies or /analytics.
  router.get(
    "/catalogue/:definitionId",
    permit("kpis:read"),
    validate(definitionParamsSchema, "params"),
    asyncHandler(async (req: Request, res: Response) =>
      ok(
        res,
        await service.definitionDetail(
          req.auth!.tenantId,
          String(req.params.definitionId),
        ),
      ),
    ),
  );

  router.get(
    "/frequencies",
    permit("kpis:read"),
    asyncHandler(async (req: Request, res: Response) =>
      ok(res, await service.frequencies(req.auth!.tenantId)),
    ),
  );

  router.get(
    "/analytics",
    permit("kpis:read"),
    validate(analyticsQuerySchema, "query"),
    asyncHandler(async (req: Request, res: Response) =>
      ok(
        res,
        await service.analytics(
          req.auth!.tenantId,
          req.query as unknown as KpiAnalyticsFilters,
        ),
      ),
    ),
  );

  return router;
};
