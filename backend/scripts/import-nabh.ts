/** One-time import of reviewed departmental rows and the separate reference index.
 * Supply private normalized JSON. Never run at application startup. */
import { readFileSync } from "node:fs";
import { z } from "zod";
import { prisma } from "../src/config/prisma.js";
import { specification, sourceIndex } from "../src/modules/kpis/monthly.js";

const documentSchema = z
  .object({
    rows: z
      .array(
        specification.extend({
          name: z.string().min(1),
          department: z.string().min(1),
          unit: z.string().min(1),
        }),
      )
      .length(74),
    index: sourceIndex.length(65),
  })
  .strict();

async function main() {
  const [file, companyCode, adminCode] = process.argv.slice(2);
  if (!file || !companyCode || !adminCode)
    throw Error("Provide JSON file, company code and admin code.");
  const { rows, index } = documentSchema.parse(
    JSON.parse(readFileSync(file, "utf8")),
  );
  const departments = [...new Set(rows.map((r) => r.department))];
  if (departments.length !== 18 || index.some((r, i) => r.number !== i + 1))
    throw Error("Incomplete source");
  const source = "CQI Indicators with formulas.doc";
  const summary = await prisma.$transaction(
    async (tx) => {
      const tenant = await tx.tenant.findUniqueOrThrow({
        where: { code: companyCode, status: "ACTIVE" },
      });
      const tenantId = tenant.id;
      const admin = await tx.userRole.findFirstOrThrow({
        where: {
          tenantId,
          status: "ACTIVE",
          role: {
            tenantId,
            code: "CLIENT_COMPANY_ADMINISTRATOR",
            status: "ACTIVE",
          },
          user: {
            code: adminCode,
            status: "ACTIVE",
            memberships: { some: { tenantId, status: "ACTIVE" } },
          },
        },
      });
      const ownerId = admin.userId;
      if (
        (await tx.framework.count()) ||
        (await tx.kpiDefinition.count()) ||
        (await tx.tenant.count()) !== 1
      )
        throw Error("Requires an empty, single-company catalogue.");
      const framework = await tx.framework.create({
        data: {
          code: "NABH",
          name: "NABH Hospital Accreditation",
          version: "6",
          description:
            "Hospital CQI workspace. Source references await Edition 6 verification.",
        },
      });
      await tx.tenantFramework.create({
        data: {
          tenantId,
          frameworkId: framework.id,
          updatedById: ownerId,
          activatedAt: new Date(),
          scopeStatement:
            "Hospital quality indicators. Original CQI references retained pending validation.",
        },
      });
      const ids = new Map<string, string>();
      for (const [i, name] of departments.entries()) {
        const department = await tx.orgDepartment.create({
          data: {
            tenantId,
            code: "CQI-D" + String(i + 1).padStart(2, "0"),
            name,
          },
        });
        ids.set(name, department.id);
      }
      const specs: Record<string, z.infer<typeof specification>> = {};
      for (const [i, { name, department, unit, ...spec }] of rows.entries()) {
        const code = "CQI-" + String(i + 1).padStart(3, "0");
        const definition = await tx.kpiDefinition.create({
          data: {
            name,
            unit,
            code,
            frequency: "MONTHLY",
            direction: "INFORMATIONAL",
            frameworkMapping:
              "NABH Ed 6 · source " + spec.reference + " (unverified)",
            defaultDataSource: source,
            ownerSuggestion: spec.collector || department,
            description: [
              department,
              spec.details,
              "A — " + spec.numerator,
              spec.denominator && "B — " + spec.denominator,
              spec.review,
            ]
              .filter(Boolean)
              .join("\n"),
          },
        });
        const config = await tx.kpiConfiguration.create({
          data: {
            tenantId,
            departmentId: ids.get(department)!,
            ownerId,
            kpiDefinitionId: definition.id,
            reviewFrequency: "MONTHLY",
            createdById: ownerId,
            updatedById: ownerId,
            effectiveFrom: new Date(
              new Date().toISOString().slice(0, 7) + "-01T00:00:00Z",
            ),
          },
        });
        specs[config.id] = spec;
      }
      await tx.kpiMonthlyCatalogue.create({
        data: {
          tenantId,
          frameworkId: framework.id,
          source,
          specifications: specs,
          sourceIndex: index,
        },
      });
      const counts = {
        departments: ids.size,
        indicators: rows.length,
        index: index.length,
      };
      await tx.auditEvent.create({
        data: {
          tenantId,
          userId: ownerId,
          entityType: "FRAMEWORK",
          entityId: framework.id,
          action: "MONTHLY_CATALOGUE_IMPORTED",
          metadata: { source, ...counts },
        },
      });
      return counts;
    },
    { timeout: 30000 },
  );
  console.log(summary);
}
main()
  .catch((e) => {
    console.error(
      "Import aborted",
      e.name,
      e.code ?? "Check input and empty workspace",
    );
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
