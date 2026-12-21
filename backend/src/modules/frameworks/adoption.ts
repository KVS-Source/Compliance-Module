import type { Prisma, PrismaClient, TenantFramework } from "@prisma/client";
import { z } from "zod";
import { notFound } from "../../common/errors/app-error.js";

/**
 * Company-scoped framework adoption.
 *
 * `frameworks` is a global shared master with no `tenant_id`, so a Company
 * cannot switch a framework out of scope by writing to the shared row. The
 * decision is recorded in `tenant_frameworks` instead, one row per
 * Company × Framework.
 *
 * ABSENCE OF A ROW MEANS ADOPTED AND ACTIVE. `resolve` below is the single
 * place that default lives, so a framework added to the shared master after a
 * Company was provisioned is in scope for that Company until an administrator
 * says otherwise — and introducing this table narrowed no existing Company.
 */

export const frameworkAdoptionSchema = z.object({
  isActive: z.boolean(),
  notes: z.string().trim().max(2000).optional(),
});

export type FrameworkAdoptionInput = z.infer<typeof frameworkAdoptionSchema>;

export interface FrameworkAdoptionState {
  isActive: boolean;
  /** False when no row exists and the active default was applied. */
  isRecorded: boolean;
  notes: string | null;
  activatedAt: Date | null;
  deactivatedAt: Date | null;
  decidedAt: Date | null;
  decidedByName: string | null;
}

type AdoptionRow = TenantFramework & {
  updatedBy?: { fullName: string } | null;
};

/** The active default for a Company × Framework with no recorded decision. */
export const resolve = (row: AdoptionRow | undefined): FrameworkAdoptionState =>
  row
    ? {
        isActive: row.isActive,
        isRecorded: true,
        notes: row.notes,
        activatedAt: row.activatedAt,
        deactivatedAt: row.deactivatedAt,
        decidedAt: row.updatedAt,
        decidedByName: row.updatedBy?.fullName ?? null,
      }
    : {
        isActive: true,
        isRecorded: false,
        notes: null,
        activatedAt: null,
        deactivatedAt: null,
        decidedAt: null,
        decidedByName: null,
      };

export class FrameworkAdoptionRepository {
  constructor(private readonly db: PrismaClient) {}

  /** Every recorded decision for one Company, keyed by framework id. */
  async mapForTenant(tenantId: string): Promise<Map<string, AdoptionRow>> {
    const rows = await this.db.tenantFramework.findMany({
      where: { tenantId },
      include: { updatedBy: { select: { fullName: true } } },
    });
    return new Map(rows.map((row) => [row.frameworkId, row]));
  }

  /**
   * The framework ids a Company counts as in scope: those not explicitly
   * switched off. Expressed as "not in the deactivated set" rather than "in
   * the activated set" so the active default holds for a framework with no
   * recorded decision.
   */
  async deactivatedFrameworkIds(tenantId: string): Promise<string[]> {
    const rows = await this.db.tenantFramework.findMany({
      where: { tenantId, isActive: false },
      select: { frameworkId: true },
    });
    return rows.map((row) => row.frameworkId);
  }
}

export class FrameworkAdoptionService {
  constructor(
    private readonly db: PrismaClient,
    private readonly repository: FrameworkAdoptionRepository,
  ) {}

  mapForTenant(tenantId: string) {
    return this.repository.mapForTenant(tenantId);
  }

  /**
   * Record a Company's decision on one framework.
   *
   * Upsert rather than update: a Company that has never decided has no row, and
   * the first decision must create one. The timestamps are kept consistent with
   * `tenant_frameworks_state_stamp_consistent`, which rejects an active row
   * carrying a deactivation stamp.
   */
  async set(
    tenantId: string,
    frameworkId: string,
    actorUserId: string,
    body: FrameworkAdoptionInput,
    context: { ip?: string; userAgent?: string } = {},
  ) {
    const framework = await this.db.framework.findUnique({
      where: { id: frameworkId },
      select: { id: true, code: true, name: true, version: true },
    });
    if (!framework) throw notFound("Framework not found");

    const now = new Date();
    const notes = body.notes?.length ? body.notes : null;
    const stamps = body.isActive
      ? { activatedAt: now, deactivatedAt: null }
      : { deactivatedAt: now };

    return this.db.$transaction(async (tx) => {
      const previous = await tx.tenantFramework.findUnique({
        where: { tenantId_frameworkId: { tenantId, frameworkId } },
        select: { isActive: true },
      });
      const row = await tx.tenantFramework.upsert({
        where: { tenantId_frameworkId: { tenantId, frameworkId } },
        create: {
          tenantId,
          frameworkId,
          isActive: body.isActive,
          notes,
          updatedById: actorUserId,
          ...stamps,
        },
        update: {
          isActive: body.isActive,
          notes,
          updatedById: actorUserId,
          ...stamps,
        },
        include: { updatedBy: { select: { fullName: true } } },
      });
      await tx.auditEvent.create({
        data: {
          tenantId,
          userId: actorUserId,
          action: body.isActive
            ? "FRAMEWORK_ACTIVATED"
            : "FRAMEWORK_DEACTIVATED",
          entityType: "FRAMEWORK",
          entityId: frameworkId,
          metadata: {
            frameworkCode: framework.code,
            frameworkName: framework.name,
            frameworkVersion: framework.version,
            // `null` when this is the Company's first recorded decision and the
            // active default was in force until now.
            previousIsActive: previous?.isActive ?? null,
            isActive: body.isActive,
            ...(notes ? { notes } : {}),
          } as Prisma.InputJsonValue,
          ...(context.ip ? { ipAddress: context.ip } : {}),
          ...(context.userAgent ? { userAgent: context.userAgent } : {}),
        },
      });
      return { framework, adoption: resolve(row) };
    });
  }
}
