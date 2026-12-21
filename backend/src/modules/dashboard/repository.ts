import {
  companyAdoptsFramework,
  companyScopeStatus,
  loadCompanyFrameworkScopes,
} from "../frameworks/company-scope.js";
import type { Prisma, PrismaClient } from "@prisma/client";
import { isFrameworkActiveInScope } from "./framework-scope.js";

export class DashboardRepository {
  constructor(private readonly db: PrismaClient) {}

  async kpis(tenantId: string) {
    const [
      activeConfigurations,
      meetingTarget,
      amberActuals,
      redActuals,
      pendingApprovals,
    ] = await this.db.$transaction([
      this.db.kpiConfiguration.count({
        where: {
          tenantId,
          enabled: true,
          status: "ACTIVE",
          deletedAt: null,
        },
      }),
      this.db.kpiActual.count({
        where: {
          tenantId,
          targetMet: true,
          deletedAt: null,
          configuration: {
            definition: { direction: { not: "INFORMATIONAL" } },
          },
        },
      }),
      this.db.kpiActual.count({
        where: { tenantId, ragStatus: "AMBER", deletedAt: null },
      }),
      this.db.kpiActual.count({
        where: { tenantId, ragStatus: "RED", deletedAt: null },
      }),
      this.db.kpiActual.count({
        where: {
          tenantId,
          approvalStatus: { in: ["SUBMITTED", "PENDING_APPROVAL"] },
          deletedAt: null,
        },
      }),
    ]);
    return {
      activeConfigurations,
      meetingTarget,
      amberActuals,
      redActuals,
      pendingApprovals,
    };
  }

  async risks(tenantId: string) {
    const active: Prisma.RiskWhereInput = {
      tenantId,
      deletedAt: null,
      status: { notIn: ["CLOSED", "ARCHIVED"] },
    };
    const [
      openRisks,
      minorRisks,
      majorRisks,
      risksUnderTreatment,
      closedRisks,
    ] = await this.db.$transaction([
      this.db.risk.count({
        where: { tenantId, status: "OPEN", deletedAt: null },
      }),
      this.db.risk.count({
        where: { ...active, kpiRiskClass: "MINOR" },
      }),
      this.db.risk.count({
        where: { ...active, kpiRiskClass: "MAJOR" },
      }),
      this.db.risk.count({
        where: { tenantId, status: "TREATED", deletedAt: null },
      }),
      this.db.risk.count({
        where: { tenantId, status: "CLOSED", deletedAt: null },
      }),
    ]);
    return {
      openRisks,
      minorRisks,
      majorRisks,
      risksUnderTreatment,
      closedRisks,
    };
  }

  async organisation(tenantId: string) {
    const [departments, locations, organisationUnits] =
      await this.db.$transaction([
        this.db.orgDepartment.count({
          where: { tenantId, status: "ACTIVE" },
        }),
        this.db.orgLocation.count({
          where: { tenantId, status: "ACTIVE" },
        }),
        this.db.orgUnit.count({
          where: { tenantId, status: "ACTIVE" },
        }),
      ]);
    return { departments, locations, organisationUnits };
  }

  /** In-scope frameworks counted with this Company's own decisions (F02). */
  async frameworks(tenantId: string) {
    const [frameworks, scopes] = await Promise.all([
      this.db.framework.findMany({
        select: { id: true, scopeStatus: true },
      }),
      loadCompanyFrameworkScopes(this.db, tenantId),
    ]);
    return {
      activeFrameworks: frameworks.filter(
        (framework) =>
          companyAdoptsFramework(scopes, framework.id) &&
          isFrameworkActiveInScope(
            companyScopeStatus(scopes, framework.id, framework.scopeStatus),
          ),
      ).length,
    };
  }
}
