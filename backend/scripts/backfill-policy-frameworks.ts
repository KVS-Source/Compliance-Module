import "dotenv/config";
import { PrismaClient, type Prisma } from "@prisma/client";
import { withTenantContext } from "../src/common/security/tenant-context.js";
import { FrameworkResolver } from "../src/modules/imports/framework-resolver.js";

/**
 * Restores the framework mappings the policy import used to drop.
 *
 * Until `FrameworkResolver.resolveAll`, the policy importer mapped a policy to
 * only the *first* framework in its `Framework` cell, so `DPDPA 2023; GDPR;
 * HIPAA` became a single mapping to DPDPA. Fixing the importer corrects future
 * imports, but a workbook that was already committed is skipped on replay, so
 * its policies keep the missing mappings. This script closes that gap from the
 * row payloads the import already stored — it needs no copy of the workbook.
 *
 *   npm run backfill:policy-frameworks -- --tenant GENBIOCA            # dry run
 *   npm run backfill:policy-frameworks -- --tenant GENBIOCA --commit   # write
 *
 * Properties that make it safe to run:
 *
 * - **Dry run by default.** Nothing is written without `--commit`.
 * - **Additive only.** It inserts mappings that do not exist. A mapping row that
 *   already exists — active or not — is left alone, so a framework someone
 *   deliberately removed from a policy after the import is never put back.
 * - **Respects approval.** The database makes a version's framework lineage
 *   immutable once it leaves DRAFT/REJECTED (`enforce_policy_framework_lineage`),
 *   because changing it would change what was approved. This script never works
 *   around that. A version past submission is *reported* — with the mappings the
 *   workbook declares for it — so an administrator can add them to a new
 *   version through the normal approval workflow.
 * - **Idempotent.** A second run finds nothing missing and writes nothing.
 * - **Attributed and audited.** Each row is created in the name of the user who
 *   committed the original import, and each policy version gets one audit event
 *   naming what was added and which import it came from.
 * - **Company-scoped.** It touches the one Company named, inside that Company's
 *   row-level-security context.
 */

const POLICY_SHEET = "20_Policy_Register";

interface Options {
  readonly tenant: string;
  readonly commit: boolean;
}

const parseOptions = (argv: readonly string[]): Options => {
  let tenant: string | undefined;
  let commit = false;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === "--commit") commit = true;
    else if (token === "--tenant") tenant = argv[(index += 1)];
    else if (token.startsWith("--tenant=")) tenant = token.slice("--tenant=".length);
    else throw new Error(`Unknown option ${token}`);
  }
  if (!tenant) throw new Error("Missing required option --tenant <company code>");
  return { tenant, commit };
};

interface PlannedMapping {
  readonly policyCode: string;
  readonly policyId: string;
  readonly versionId: string;
  /** The version's label, e.g. `2.1`, for the report. */
  readonly versionLabel: string;
  readonly versionStatus: string;
  readonly frameworkIds: string[];
  readonly actorId: string;
  readonly batchId: string;
}

/** Statuses in which the database still allows a version's frameworks to change. */
const EDITABLE_STATUSES = new Set(["DRAFT", "REJECTED"]);

const main = async () => {
  const options = parseOptions(process.argv.slice(2));
  const db = new PrismaClient();
  try {
    const tenant = await db.tenant.findUnique({
      where: { code: options.tenant },
      select: { id: true, code: true },
    });
    if (!tenant) throw new Error(`No Company with code ${options.tenant}`);

    const frameworks = await db.framework.findMany({
      where: { status: "ACTIVE" },
      select: { id: true, code: true },
    });
    const resolver = new FrameworkResolver();
    for (const framework of frameworks) resolver.register(framework.code, framework.id);
    const codeOf = new Map(frameworks.map((framework) => [framework.id, framework.code]));

    const plan = await withTenantContext(db, tenant.id, async (tx) => {
      // Newest row first: the latest import is the workbook's latest word on a
      // policy, so only the first row seen per policy is used.
      const rows = await tx.importBatchRow.findMany({
        where: {
          tenantId: tenant.id,
          sheet: POLICY_SHEET,
          destinationTable: "policies",
          importResult: { in: ["CREATED", "UPDATED"] },
          destinationRecordId: { not: null },
        },
        orderBy: { createdAt: "desc" },
        select: {
          destinationRecordId: true,
          normalizedPayload: true,
          batch: { select: { id: true, uploadedById: true } },
        },
      });
      const newest = new Map<string, (typeof rows)[number]>();
      for (const row of rows) {
        if (!newest.has(row.destinationRecordId!)) {
          newest.set(row.destinationRecordId!, row);
        }
      }

      const planned: PlannedMapping[] = [];
      const skipped: string[] = [];
      for (const [policyId, row] of newest) {
        const payload = row.normalizedPayload as {
          code?: string;
          frameworkReference?: string | null;
          versionMajor?: number;
          versionMinor?: number;
        };
        const wanted = resolver.resolveAll(payload.frameworkReference ?? null);
        if (wanted.length === 0) continue;
        const policyCode = payload.code ?? policyId;

        const version = await tx.policyVersion.findFirst({
          where: {
            tenantId: tenant.id,
            policyId,
            versionMajor: payload.versionMajor ?? 1,
            versionMinor: payload.versionMinor ?? 0,
          },
          select: { id: true, status: true, versionMajor: true, versionMinor: true },
        });
        if (!version) {
          skipped.push(`${policyCode}: the imported version no longer exists`);
          continue;
        }
        // Any existing row counts, active or not: an inactive one records a
        // deliberate removal that this script must not undo.
        const existing = await tx.policyFramework.findMany({
          where: { tenantId: tenant.id, policyVersionId: version.id },
          select: { frameworkId: true },
        });
        const present = new Set(existing.map((entry) => entry.frameworkId));
        const missing = wanted.filter((frameworkId) => !present.has(frameworkId));
        if (missing.length === 0) continue;

        const actorId = row.batch.uploadedById;
        if (!actorId) {
          skipped.push(`${policyCode}: the import has no recorded author to attribute to`);
          continue;
        }
        planned.push({
          policyCode,
          policyId,
          versionId: version.id,
          versionLabel: `${version.versionMajor}.${version.versionMinor}`,
          versionStatus: version.status,
          frameworkIds: missing,
          actorId,
          batchId: row.batch.id,
        });
      }
      return { planned, skipped, policiesChecked: newest.size };
    });

    const names = (ids: readonly string[]) =>
      ids.map((id) => codeOf.get(id) ?? id).join(", ");
    const writable = plan.planned.filter((entry) =>
      EDITABLE_STATUSES.has(entry.versionStatus),
    );
    const blocked = plan.planned.filter(
      (entry) => !EDITABLE_STATUSES.has(entry.versionStatus),
    );

    process.stdout.write(
      `${options.commit ? "COMMIT" : "DRY RUN"} · Company ${tenant.code} · ` +
        `${plan.policiesChecked} imported policies checked\n`,
    );
    for (const entry of writable) {
      process.stdout.write(
        `  ${entry.policyCode} v${entry.versionLabel} (${entry.versionStatus}): add ${names(entry.frameworkIds)}\n`,
      );
    }
    const total = writable.reduce((sum, entry) => sum + entry.frameworkIds.length, 0);
    process.stdout.write(
      `${total} mapping(s) across ${writable.length} editable policy version(s) ` +
        `${options.commit ? "to write" : "would be added"}.\n`,
    );
    if (blocked.length > 0) {
      process.stdout.write(
        `\n${blocked.length} policy version(s) cannot be changed in place — their ` +
          "framework lineage is immutable after submission. Add these to a new " +
          "version of the policy and approve it:\n",
      );
      for (const entry of blocked) {
        process.stdout.write(
          `  ${entry.policyCode} v${entry.versionLabel} (${entry.versionStatus}): ` +
            `workbook also declares ${names(entry.frameworkIds)}\n`,
        );
      }
    }
    for (const note of plan.skipped) process.stdout.write(`  skipped — ${note}\n`);

    if (!options.commit) {
      process.stdout.write("\nDry run only. Re-run with --commit to write the editable ones.\n");
      return;
    }

    for (const entry of writable) {
      await withTenantContext(db, tenant.id, async (tx) => {
        for (const frameworkId of entry.frameworkIds) {
          await tx.policyFramework.create({
            data: {
              tenantId: tenant.id,
              policyId: entry.policyId,
              policyVersionId: entry.versionId,
              frameworkId,
              createdById: entry.actorId,
              updatedById: entry.actorId,
            },
          });
        }
        await tx.auditEvent.create({
          data: {
            tenantId: tenant.id,
            userId: entry.actorId,
            action: "POLICY_FRAMEWORKS_BACKFILLED",
            entityType: "POLICY_VERSION",
            entityId: entry.versionId,
            metadata: {
              policyCode: entry.policyCode,
              added: entry.frameworkIds.map((id) => codeOf.get(id) ?? id),
              reason:
                "Framework mappings declared in the imported workbook that the original import dropped",
              importBatchId: entry.batchId,
            } as Prisma.InputJsonValue,
          },
        });
      });
    }
    process.stdout.write("Done.\n");
  } finally {
    await db.$disconnect();
  }
};

void main().catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? error.message : "Backfill failed"}\n`,
  );
  process.exitCode = 1;
});
