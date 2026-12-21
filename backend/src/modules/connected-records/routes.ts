import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { asyncHandler, validate } from "../../common/middleware/http.js";
import { ok } from "../../common/responses/envelope.js";
import type { ConnectedRecordsService } from "./service.js";
import {
  CONNECTED_RECORD_ENTITY_TYPES,
  type ConnectedRecordEntityType,
} from "./types.js";

const paramsSchema = z
  .object({
    entityType: z.enum(CONNECTED_RECORD_ENTITY_TYPES),
    entityId: z.string().uuid(),
  })
  .strict();

const querySchema = z
  .object({
    period: z.string().trim().min(1).max(48).optional(),
    policyVersionId: z.string().uuid().optional(),
    includeInactive: z
      .enum(["true", "false"])
      .transform((value) => value === "true")
      .optional(),
  })
  .strict();

/**
 * Connected Records Tree API.
 *
 * Tenant scope is always derived from req.auth!.tenantId. Branch-level
 * permissions are checked inside ConnectedRecordsService so callers with
 * partial read access still see the records they are permitted to view without
 * leaking restricted branches.
 */
export const connectedRecordsRoutes = (service: ConnectedRecordsService) => {
  const router = Router();

  router.get(
    "/:entityType/:entityId",
    validate(paramsSchema, "params"),
    validate(querySchema, "query"),
    asyncHandler(async (req: Request, res: Response) => {
      const entityType = req.params.entityType as ConnectedRecordEntityType;
      const entityId = String(req.params.entityId);
      const query = req.query as {
        period?: string;
        policyVersionId?: string;
        includeInactive?: boolean;
      };
      return ok(
        res,
        await service.getTree(
          req.auth!.tenantId,
          req.auth!.permissions,
          entityType,
          entityId,
          query,
        ),
      );
    }),
  );

  return router;
};
