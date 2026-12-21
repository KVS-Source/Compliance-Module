import type { Prisma } from "@prisma/client";

/**
 * A Company's own view of the shared framework catalogue (review finding F02).
 *
 * `frameworks.scope_status` is the catalogue default. A Company's decision —
 * recorded by an administrator or by that Company's workbook import — lives on
 * its `tenant_frameworks` row and always wins, so one Company's "Certified"
 * never appears on another Company's dashboard or report. Absence of a row
 * keeps the adoption default (active) and the catalogue's scope status.
 */
export interface CompanyFrameworkScope {
  readonly isActive: boolean;
  readonly scopeStatus: string | null;
}

type TenantFrameworkReader = {
  tenantFramework: {
    findMany: (args: {
      where: Prisma.TenantFrameworkWhereInput;
      select: { frameworkId: true; isActive: true; scopeStatus: true };
    }) => Promise<
      { frameworkId: string; isActive: boolean; scopeStatus: string | null }[]
    >;
  };
};

export const loadCompanyFrameworkScopes = async (
  db: TenantFrameworkReader,
  tenantId: string,
): Promise<Map<string, CompanyFrameworkScope>> => {
  const rows = await db.tenantFramework.findMany({
    where: { tenantId },
    select: { frameworkId: true, isActive: true, scopeStatus: true },
  });
  return new Map(
    rows.map((row) => [
      row.frameworkId,
      { isActive: row.isActive, scopeStatus: row.scopeStatus },
    ]),
  );
};

/** The Company's scope status, else the catalogue default. */
export const companyScopeStatus = (
  scopes: ReadonlyMap<string, CompanyFrameworkScope>,
  frameworkId: string,
  catalogueScopeStatus: string | null,
) => scopes.get(frameworkId)?.scopeStatus ?? catalogueScopeStatus;

/** False only when the Company has explicitly switched the framework off. */
export const companyAdoptsFramework = (
  scopes: ReadonlyMap<string, CompanyFrameworkScope>,
  frameworkId: string,
) => scopes.get(frameworkId)?.isActive ?? true;
