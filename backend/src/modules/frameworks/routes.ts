import { Router, type Request, type Response } from "express";
import { z } from "zod";
import type { PrismaClient } from "@prisma/client";
import {
  asyncHandler,
  authenticate,
  permit,
  validate,
} from "../../common/middleware/http.js";
import { notFound } from "../../common/errors/app-error.js";
import { ok, pageMeta } from "../../common/responses/envelope.js";
import {
  paginationSchema,
  type Pagination,
} from "../../common/responses/pagination.js";
import type { SharedMasterProvider } from "../../providers/shared-master/provider.js";
import {
  AUDIT_SCHEDULE_REGISTER_CODE,
  loadAuditSchedule,
  summariseAuditSchedule,
} from "../registers/audit-schedule.js";
import {
  frameworkAdoptionSchema,
  resolve as resolveAdoption,
  type FrameworkAdoptionInput,
  type FrameworkAdoptionService,
} from "./adoption.js";

const paramsSchema = z.object({ id: z.string().uuid() });

const may = (permissions: readonly string[], permission: string) =>
  permissions.includes("*") || permissions.includes(permission);

export interface RuleCoverage {
  readonly mappedControls: number;
  readonly implementedControls: number;
}

export class FrameworksRepository {
  constructor(private readonly db: PrismaClient) {}
  get(id: string) {
    return this.db.framework.findUnique({ where: { id } });
  }

  /**
   * This Company's audits of one framework, from its audit-schedule register.
   * An audit is attributed to the framework its `Framework` cell resolves to; an
   * audit whose text names no single framework belongs to none, so it is left
   * out rather than guessed onto one.
   */
  async audits(tenantId: string, frameworkId: string, now: Date) {
    const { configured, items } = await loadAuditSchedule(
      this.db,
      tenantId,
      now,
    );
    const own = items.filter((item) => item.frameworkId === frameworkId);
    return {
      configured,
      registerCode: AUDIT_SCHEDULE_REGISTER_CODE,
      counts: summariseAuditSchedule(own),
      items: own,
    };
  }

  /**
   * How many of a Company's Controls cover each rule, keyed by rule id.
   *
   * A rule is covered by a Control through an active rule mapping whose
   * Control-to-framework mapping is also active and whose Control is live
   * (neither archived nor inactive) — the same notion of "live mapping" the
   * dashboard's framework coverage uses, so a rule's coverage and its
   * framework's percentage cannot disagree. A rule no Control covers is absent
   * from the map; callers read that as zero.
   */
  async ruleCoverage(
    tenantId: string,
    ruleIds: readonly string[],
  ): Promise<Map<string, RuleCoverage>> {
    if (ruleIds.length === 0) return new Map();
    const live = { archivedAt: null, lifecycleStatus: "ACTIVE" as const };
    const where = {
      tenantId,
      isActive: true,
      frameworkRuleId: { in: [...ruleIds] },
      controlFramework: { isActive: true, control: live },
    };
    const [mapped, implemented] = await Promise.all([
      this.db.ruleControl.groupBy({
        by: ["frameworkRuleId"],
        where,
        _count: { _all: true },
      }),
      this.db.ruleControl.groupBy({
        by: ["frameworkRuleId"],
        where: {
          ...where,
          controlFramework: {
            isActive: true,
            control: { ...live, implementationStatus: "IMPLEMENTED" as const },
          },
        },
        _count: { _all: true },
      }),
    ]);
    const implementedBy = new Map(
      implemented.map((row) => [row.frameworkRuleId, row._count._all]),
    );
    return new Map(
      mapped.map((row) => [
        row.frameworkRuleId,
        {
          mappedControls: row._count._all,
          implementedControls: implementedBy.get(row.frameworkRuleId) ?? 0,
        },
      ]),
    );
  }
}

export class FrameworksService {
  constructor(
    private readonly provider: SharedMasterProvider,
    private readonly repository: FrameworksRepository,
    private readonly adoption?: FrameworkAdoptionService,
  ) {}
  /**
   * The shared framework master, each row carrying the acting Company's
   * adoption state. The framework rows themselves stay global and unmodified;
   * only the `adoption` envelope is Company-scoped. A framework with no
   * recorded decision resolves to active, so this list reports the same scope
   * it did before adoption existed.
   */
  async list(pagination: Pagination, tenantId?: string) {
    const [result, adoptions] = await Promise.all([
      this.provider.listFrameworks(pagination),
      tenantId && this.adoption
        ? this.adoption.mapForTenant(tenantId)
        : Promise.resolve(undefined),
    ]);
    return {
      data: result.items.map((framework) => ({
        ...framework,
        adoption: resolveAdoption(adoptions?.get(framework.id)),
      })),
      meta: pageMeta(pagination.page, pagination.pageSize, result.total),
    };
  }
  async audits(id: string, tenantId: string) {
    await this.get(id);
    return this.repository.audits(tenantId, id, new Date());
  }
  async get(id: string, tenantId?: string) {
    const framework = await this.repository.get(id);
    if (!framework) throw notFound("Framework not found");
    if (!tenantId || !this.adoption) return framework;
    const adoptions = await this.adoption.mapForTenant(tenantId);
    return { ...framework, adoption: resolveAdoption(adoptions.get(id)) };
  }
  /**
   * A framework's rules. When the caller may read Controls, each rule also
   * carries this Company's `coverage`; a caller who may not gets the rules
   * alone, so the field's absence means "not permitted", never "zero".
   */
  async rules(
    id: string,
    pagination: Pagination,
    scope?: { tenantId: string; permissions: readonly string[] },
  ) {
    await this.get(id);
    const result = await this.provider.getFrameworkRules(id, pagination);
    const coverage =
      scope && may(scope.permissions, "controls:read")
        ? await this.repository.ruleCoverage(
            scope.tenantId,
            result.items.map((rule) => rule.id),
          )
        : null;
    return {
      data: coverage
        ? result.items.map((rule) => ({
            ...rule,
            coverage: coverage.get(rule.id) ?? {
              mappedControls: 0,
              implementedControls: 0,
            },
          }))
        : result.items,
      meta: pageMeta(pagination.page, pagination.pageSize, result.total),
    };
  }
}

export class FrameworksController {
  constructor(
    private readonly service: FrameworksService,
    private readonly adoption?: FrameworkAdoptionService,
  ) {}
  list = async (req: Request, res: Response) => {
    const result = await this.service.list(
      req.query as unknown as Pagination,
      req.auth!.tenantId,
    );
    return ok(res, result.data, result.meta);
  };
  get = async (req: Request, res: Response) =>
    ok(res, await this.service.get(String(req.params.id), req.auth!.tenantId));
  /**
   * Record this Company's adoption decision for one framework. The tenant
   * always comes from the authenticated context, never from the request.
   */
  setAdoption = async (req: Request, res: Response) =>
    ok(
      res,
      await this.adoption!.set(
        req.auth!.tenantId,
        String(req.params.id),
        req.auth!.userId,
        req.body as FrameworkAdoptionInput,
        {
          ...(req.ip ? { ip: req.ip } : {}),
          ...(req.get("user-agent")
            ? { userAgent: req.get("user-agent") as string }
            : {}),
        },
      ),
    );
  audits = async (req: Request, res: Response) =>
    ok(
      res,
      await this.service.audits(String(req.params.id), req.auth!.tenantId),
    );
  rules = async (req: Request, res: Response) => {
    const result = await this.service.rules(
      String(req.params.id),
      req.query as unknown as Pagination,
      { tenantId: req.auth!.tenantId, permissions: req.auth!.permissions },
    );
    return ok(res, result.data, result.meta);
  };
}

export const frameworksRoutes = (
  provider: SharedMasterProvider,
  repository: FrameworksRepository,
  adoption?: FrameworkAdoptionService,
) => {
  const router = Router();
  const controller = new FrameworksController(
    new FrameworksService(provider, repository, adoption),
    adoption,
  );
  router.use(authenticate, permit("frameworks:read"));
  router.get(
    "/",
    validate(paginationSchema, "query"),
    asyncHandler(controller.list),
  );
  router.get(
    "/:id",
    validate(paramsSchema, "params"),
    asyncHandler(controller.get),
  );
  // Audits come from the Company's audit-schedule register, so reading them
  // needs that register's permission as well as framework access.
  router.get(
    "/:id/audits",
    permit("registers:read"),
    validate(paramsSchema, "params"),
    asyncHandler(controller.audits),
  );
  router.get(
    "/:id/rules",
    validate(paramsSchema, "params"),
    validate(paginationSchema, "query"),
    asyncHandler(controller.rules),
  );
  if (adoption) {
    router.put(
      "/:id/adoption",
      permit("frameworks:adopt"),
      validate(paramsSchema, "params"),
      validate(frameworkAdoptionSchema, "body"),
      asyncHandler(controller.setAdoption),
    );
  }
  return router;
};
