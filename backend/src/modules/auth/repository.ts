import type { Prisma, PrismaClient } from "@prisma/client";

class RefreshTokenClaimError extends Error {}

interface RefreshTokenInput {
  tokenHash: string;
  userId: string;
  tenantId: string;
  familyId: string;
  expiresAt: Date;
  ipAddress?: string | null;
  userAgent?: string | null;
  lastUsedAt?: Date;
}

export class AuthRepository {
  constructor(private readonly db: PrismaClient) {}

  findUserByEmail(email: string) {
    return this.db.user.findUnique({
      where: { email },
      include: {
        memberships: {
          include: {
            tenant: {
              include: { monthlyCatalogue: { select: { tenantId: true } } },
            },
          },
        },
        roles: {
          include: {
            role: {
              include: { permissions: { include: { permission: true } } },
            },
          },
        },
      },
    });
  }

  findUserById(id: string) {
    return this.db.user.findUnique({
      where: { id },
      include: {
        memberships: {
          include: {
            tenant: {
              include: { monthlyCatalogue: { select: { tenantId: true } } },
            },
          },
        },
        roles: {
          include: {
            role: {
              include: { permissions: { include: { permission: true } } },
            },
          },
        },
      },
    });
  }

  updateLoginSuccess(id: string) {
    return this.db.user.update({
      where: { id },
      data: { failedLoginCount: 0, lockedUntil: null, lastLoginAt: new Date() },
    });
  }

  updateLoginFailure(id: string, failedLoginCount: number, lockedUntil?: Date) {
    return this.db.user.update({
      where: { id },
      data: { failedLoginCount, ...(lockedUntil ? { lockedUntil } : {}) },
    });
  }

  createRefresh(input: RefreshTokenInput) {
    return this.db.refreshToken.create({
      data: {
        tokenHash: input.tokenHash,
        userId: input.userId,
        tenantId: input.tenantId,
        familyId: input.familyId,
        expiresAt: input.expiresAt,
        lastUsedAt: input.lastUsedAt ?? new Date(),
        ...(input.ipAddress !== undefined
          ? { ipAddress: input.ipAddress }
          : {}),
        ...(input.userAgent !== undefined
          ? { userAgent: input.userAgent }
          : {}),
      },
    });
  }

  findRefresh(tokenHash: string) {
    return this.db.refreshToken.findUnique({ where: { tokenHash } });
  }

  async rotateRefresh(id: string, input: RefreshTokenInput) {
    try {
      return await this.db.$transaction(async (transaction) => {
        const previous = await transaction.refreshToken.findUnique({
          where: { id },
          select: { ipAddress: true, userAgent: true },
        });
        const replacement = await transaction.refreshToken.create({
          data: {
            tokenHash: input.tokenHash,
            userId: input.userId,
            tenantId: input.tenantId,
            familyId: input.familyId,
            expiresAt: input.expiresAt,
            lastUsedAt: input.lastUsedAt ?? new Date(),
            // Prefer the fresh request context; fall back to the prior tip so
            // a rotation without headers does not blank known client metadata.
            ipAddress:
              input.ipAddress !== undefined
                ? input.ipAddress
                : (previous?.ipAddress ?? null),
            userAgent:
              input.userAgent !== undefined
                ? input.userAgent
                : (previous?.userAgent ?? null),
          },
        });
        const claimed = await transaction.refreshToken.updateMany({
          where: { id, revokedAt: null },
          data: { revokedAt: new Date(), replacedBy: replacement.id },
        });
        if (claimed.count !== 1) throw new RefreshTokenClaimError();
        return replacement;
      });
    } catch (error) {
      if (error instanceof RefreshTokenClaimError) return null;
      throw error;
    }
  }

  revokeRefresh(tokenHash: string) {
    return this.db.refreshToken.updateMany({
      where: { tokenHash, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  revokeFamily(familyId: string) {
    return this.db.refreshToken.updateMany({
      where: { familyId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  revokeSessionByHash(
    tokenHash: string,
    context: { ip?: string; userAgent?: string },
  ) {
    return this.db.$transaction(async (transaction) => {
      const stored = await transaction.refreshToken.findUnique({
        where: { tokenHash },
      });
      if (!stored || stored.revokedAt) return false;

      const revoked = await transaction.refreshToken.updateMany({
        where: { familyId: stored.familyId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      if (revoked.count === 0) return false;

      await transaction.auditEvent.create({
        data: {
          tenantId: stored.tenantId,
          userId: stored.userId,
          action: "AUTH_LOGOUT",
          entityType: "AUTH",
          entityId: stored.id,
          metadata: { sessionFamilyRevoked: true },
          ...(context.ip ? { ipAddress: context.ip } : {}),
          ...(context.userAgent ? { userAgent: context.userAgent } : {}),
        },
      });
      return true;
    });
  }

  /**
   * Applies a self-service password change atomically: the new hash, revocation
   * of every live refresh token for that user (including the caller's own
   * session), and one audit event. Metadata carries no password material.
   */
  changePasswordAndRevokeSessions(input: {
    userId: string;
    tenantId: string;
    passwordHash: string;
    ipAddress?: string;
    userAgent?: string;
  }) {
    return this.db.$transaction(async (transaction) => {
      await transaction.user.update({
        where: { id: input.userId },
        data: { passwordHash: input.passwordHash },
      });
      const revoked = await transaction.refreshToken.updateMany({
        where: { userId: input.userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      await transaction.auditEvent.create({
        data: {
          tenantId: input.tenantId,
          userId: input.userId,
          action: "PASSWORD_CHANGED",
          entityType: "AUTH",
          entityId: input.userId,
          metadata: { sessionsRevoked: revoked.count, selfService: true },
          ...(input.ipAddress ? { ipAddress: input.ipAddress } : {}),
          ...(input.userAgent ? { userAgent: input.userAgent } : {}),
        },
      });
      return revoked.count;
    });
  }

  membership(userId: string, tenantId: string) {
    return this.db.userCompany.findUnique({
      where: { userId_tenantId: { userId, tenantId } },
      include: { tenant: true },
    });
  }

  audit(
    tenantId: string,
    userId: string | null,
    action: string,
    metadata: Record<string, unknown>,
    ipAddress?: string,
    userAgent?: string,
  ) {
    return this.db.auditEvent.create({
      data: {
        tenantId,
        userId,
        action,
        entityType: "AUTH",
        metadata: metadata as Prisma.InputJsonValue,
        ...(ipAddress ? { ipAddress } : {}),
        ...(userAgent ? { userAgent } : {}),
      },
    });
  }
}
