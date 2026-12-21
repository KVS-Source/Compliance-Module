import { Router, type Request, type Response } from "express";
import {
  asyncHandler,
  permit,
  validate,
} from "../../common/middleware/http.js";
import { created, ok } from "../../common/responses/envelope.js";
import type { EvidenceService } from "../evidence/service.js";
import {
  evidenceLinkListSchema,
  type EvidenceLinkListQuery,
} from "../evidence/validators.js";
import type { KpiActualRevisionService } from "./actual-revision-service.js";
import type { KpiActualService } from "./actual-service.js";
import {
  approveKpiActualSchema,
  createKpiActualSchema,
  kpiActualIdParamsSchema,
  kpiActualListSchema,
  kpiActualRevisionListSchema,
  proposeKpiActualRevisionSchema,
  rejectKpiActualSchema,
  resubmitKpiActualSchema,
  type KpiActualListQuery,
  type KpiActualRevisionListQuery,
} from "./actual-validators.js";

const auditContext = (req: Request) => {
  const userAgent = req.get("user-agent");
  return {
    ...(req.ip ? { ip: req.ip } : {}),
    ...(userAgent ? { userAgent } : {}),
  };
};

export const kpiActualRoutes = (
  service: KpiActualService,
  evidenceService: EvidenceService,
  revisions: KpiActualRevisionService,
) => {
  const router = Router();
  // Reads use kpis:read, matching every other KPI read route. Seeing submitted
  // performance data and being allowed to decide on it are separate concerns:
  // gating the list on kpi-actual:approve would hide a KPI owner's own
  // submissions from them.
  router.get(
    "/",
    permit("kpis:read"),
    validate(kpiActualListSchema, "query"),
    asyncHandler(async (req: Request, res: Response) => {
      const result = await service.listActuals(
        req.auth!.tenantId,
        req.auth!.userId,
        req.query as unknown as KpiActualListQuery,
      );
      return ok(res, result.data, result.meta);
    }),
  );
  router.get(
    "/:id/evidence-links",
    permit("evidence:read"),
    validate(kpiActualIdParamsSchema, "params"),
    validate(evidenceLinkListSchema, "query"),
    asyncHandler(async (req: Request, res: Response) => {
      const result = await evidenceService.listEvidenceLinksForKpiActual(
        req.auth!.tenantId,
        String(req.params.id),
        req.query as unknown as EvidenceLinkListQuery,
      );
      return ok(res, result.data, result.meta);
    }),
  );
  // Corrections to an approved actual (review finding F04). The history is
  // readable to anyone who can read KPIs; proposing needs the submit
  // permission and deciding happens on /kpi-actual-revisions.
  router.get(
    "/:id/revisions",
    permit("kpis:read"),
    validate(kpiActualIdParamsSchema, "params"),
    asyncHandler(async (req: Request, res: Response) =>
      ok(
        res,
        await revisions.listForActual(
          req.auth!.tenantId,
          String(req.params.id),
        ),
      ),
    ),
  );
  router.post(
    "/:id/revisions",
    permit("kpi-actual:write"),
    validate(kpiActualIdParamsSchema, "params"),
    validate(proposeKpiActualRevisionSchema),
    asyncHandler(async (req: Request, res: Response) =>
      created(
        res,
        await revisions.propose(
          req.auth!.tenantId,
          String(req.params.id),
          req.auth!.userId,
          req.body,
          auditContext(req),
        ),
      ),
    ),
  );
  router.get(
    "/:id",
    permit("kpis:read"),
    validate(kpiActualIdParamsSchema, "params"),
    asyncHandler(async (req: Request, res: Response) =>
      ok(
        res,
        await service.getActual(req.auth!.tenantId, String(req.params.id)),
      ),
    ),
  );
  router.post(
    "/",
    permit("kpi-actual:write"),
    validate(createKpiActualSchema),
    asyncHandler(async (req: Request, res: Response) =>
      created(
        res,
        await service.submitActual(
          req.auth!.tenantId,
          req.auth!.userId,
          req.body,
          auditContext(req),
        ),
      ),
    ),
  );
  router.post(
    "/:id/approve",
    permit("kpi-actual:approve"),
    validate(kpiActualIdParamsSchema, "params"),
    validate(approveKpiActualSchema),
    asyncHandler(async (req: Request, res: Response) =>
      ok(
        res,
        await service.approveActual(
          req.auth!.tenantId,
          String(req.params.id),
          req.auth!.userId,
          req.body.comments ?? null,
          auditContext(req),
        ),
      ),
    ),
  );
  router.post(
    "/:id/reject",
    permit("kpi-actual:approve"),
    validate(kpiActualIdParamsSchema, "params"),
    validate(rejectKpiActualSchema),
    asyncHandler(async (req: Request, res: Response) =>
      ok(
        res,
        await service.rejectActual(
          req.auth!.tenantId,
          String(req.params.id),
          req.auth!.userId,
          req.body.reason,
          auditContext(req),
        ),
      ),
    ),
  );
  router.post(
    "/:id/resubmit",
    permit("kpi-actual:write"),
    validate(kpiActualIdParamsSchema, "params"),
    validate(resubmitKpiActualSchema),
    asyncHandler(async (req: Request, res: Response) =>
      ok(
        res,
        await service.resubmitActual(
          req.auth!.tenantId,
          String(req.params.id),
          req.auth!.userId,
          req.body.comments ?? null,
          auditContext(req),
        ),
      ),
    ),
  );
  return router;
};

/** Review queue and decisions for KPI actual corrections. */
export const kpiActualRevisionRoutes = (revisions: KpiActualRevisionService) => {
  const router = Router();
  router.get(
    "/",
    permit("kpis:read"),
    validate(kpiActualRevisionListSchema, "query"),
    asyncHandler(async (req: Request, res: Response) => {
      const result = await revisions.list(
        req.auth!.tenantId,
        req.query as unknown as KpiActualRevisionListQuery,
      );
      return ok(res, result.data, result.meta);
    }),
  );
  router.post(
    "/:id/approve",
    permit("kpi-actual:approve"),
    validate(kpiActualIdParamsSchema, "params"),
    validate(approveKpiActualSchema),
    asyncHandler(async (req: Request, res: Response) =>
      ok(
        res,
        await revisions.approve(
          req.auth!.tenantId,
          String(req.params.id),
          req.auth!.userId,
          req.body.comments ?? null,
          auditContext(req),
        ),
      ),
    ),
  );
  router.post(
    "/:id/reject",
    permit("kpi-actual:approve"),
    validate(kpiActualIdParamsSchema, "params"),
    validate(rejectKpiActualSchema),
    asyncHandler(async (req: Request, res: Response) =>
      ok(
        res,
        await revisions.reject(
          req.auth!.tenantId,
          String(req.params.id),
          req.auth!.userId,
          req.body.reason,
          auditContext(req),
        ),
      ),
    ),
  );
  router.post(
    "/:id/withdraw",
    permit("kpi-actual:write"),
    validate(kpiActualIdParamsSchema, "params"),
    asyncHandler(async (req: Request, res: Response) =>
      ok(
        res,
        await revisions.withdraw(
          req.auth!.tenantId,
          String(req.params.id),
          req.auth!.userId,
          auditContext(req),
        ),
      ),
    ),
  );
  return router;
};
