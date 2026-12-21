import { existsSync, readdirSync } from "node:fs";
import { resolve } from "node:path";

export interface MigrationQueryClient {
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
}

export interface MigrationPreflightResult {
  migrationsDir: string;
  expected: string[];
  applied: string[];
  pending: string[];
  unfinished: string[];
}

export class MigrationPreflightError extends Error {
  readonly code = "SCHEMA_MIGRATION_REQUIRED";
  readonly pending: string[];
  readonly unfinished: string[];

  constructor(
    message: string,
    details: { pending?: string[]; unfinished?: string[] } = {},
  ) {
    super(message);
    this.name = "MigrationPreflightError";
    this.pending = details.pending ?? [];
    this.unfinished = details.unfinished ?? [];
  }
}

export const resolveMigrationsDir = (explicitDir?: string): string => {
  if (explicitDir) return resolve(explicitDir);
  const candidates = [
    resolve(__dirname, "../../prisma/migrations"),
    resolve(__dirname, "../../../prisma/migrations"),
    resolve(process.cwd(), "prisma/migrations"),
    resolve(process.cwd(), "backend/prisma/migrations"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new MigrationPreflightError(
    "Prisma migrations directory could not be located. Ensure backend/prisma/migrations is present before starting the API.",
  );
};

export const listExpectedMigrations = (migrationsDir: string): string[] =>
  readdirSync(migrationsDir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        existsSync(resolve(migrationsDir, entry.name, "migration.sql")),
    )
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

const isMissingMigrationsTableError = (error: unknown): boolean => {
  if (!error || typeof error !== "object") return false;
  const record = error as {
    code?: string;
    message?: string;
    meta?: { code?: string; message?: string };
  };
  const pgCode = record.meta?.code ?? record.code;
  const message = `${record.message ?? ""} ${record.meta?.message ?? ""}`;
  return (
    pgCode === "42P01" ||
    /relation\s+"?_prisma_migrations"?\s+does not exist/i.test(message)
  );
};

interface MigrationRow {
  migration_name: string;
  finished_at: Date | string | null;
  rolled_back_at: Date | string | null;
}

export const checkMigrationsApplied = async (
  db: MigrationQueryClient,
  explicitDir?: string,
): Promise<MigrationPreflightResult> => {
  const migrationsDir = resolveMigrationsDir(explicitDir);
  const expected = listExpectedMigrations(migrationsDir);

  let rows: MigrationRow[];
  try {
    rows = await db.$queryRawUnsafe<MigrationRow[]>(
      'SELECT "migration_name", "finished_at", "rolled_back_at" FROM "_prisma_migrations" ORDER BY "migration_name" ASC',
    );
  } catch (error) {
    if (isMissingMigrationsTableError(error)) {
      throw new MigrationPreflightError(
        `Database schema is uninitialized (_prisma_migrations table is missing; ${expected.length} migrations pending). Verify DATABASE_URL points to the intended database and run: npm run prisma:migrate --prefix backend`,
        { pending: expected },
      );
    }
    throw error;
  }

  const appliedSet = new Set<string>();
  const unfinishedSet = new Set<string>();
  for (const row of rows) {
    if (row.rolled_back_at !== null) continue;
    if (row.finished_at !== null) {
      appliedSet.add(row.migration_name);
    } else {
      unfinishedSet.add(row.migration_name);
    }
  }

  const pending = expected.filter((name) => !appliedSet.has(name));
  const unfinished = [...unfinishedSet].sort((a, b) => a.localeCompare(b));

  return {
    migrationsDir,
    expected,
    applied: [...appliedSet].sort((a, b) => a.localeCompare(b)),
    pending,
    unfinished,
  };
};

export const assertMigrationsApplied = async (
  db: MigrationQueryClient,
  explicitDir?: string,
): Promise<MigrationPreflightResult> => {
  const result = await checkMigrationsApplied(db, explicitDir);
  if (result.unfinished.length > 0 || result.pending.length > 0) {
    const parts: string[] = [];
    if (result.unfinished.length > 0) {
      parts.push(
        `unfinished/failed migrations (${result.unfinished.length}): ${result.unfinished.join(", ")}`,
      );
    }
    if (result.pending.length > 0) {
      parts.push(
        `pending migrations (${result.pending.length}): ${result.pending.join(", ")}`,
      );
    }
    throw new MigrationPreflightError(
      `Database schema is incompatible with this API build (${parts.join("; ")}). Verify DATABASE_URL points to the intended database, back it up, and run: npm run prisma:migrate --prefix backend`,
      { pending: result.pending, unfinished: result.unfinished },
    );
  }
  return result;
};
