import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertMigrationsApplied,
  MigrationPreflightError,
  type MigrationQueryClient,
} from "../src/config/migration-preflight.js";

describe("migration preflight check", () => {
  const tempDirs: string[] = [];

  const createTempMigrations = (names: string[]) => {
    const dir = mkdtempSync(join(tmpdir(), "genbioca-migrations-"));
    tempDirs.push(dir);
    for (const name of names) {
      const folder = join(dir, name);
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "migration.sql"), "-- test migration\n");
    }
    return dir;
  };

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("passes when every on-disk migration is applied and finished", async () => {
    const dir = createTempMigrations([
      "20260823120000_tenant_framework_adoption",
      "20261213090000_review_p0_integrity",
    ]);
    const db: MigrationQueryClient = {
      $queryRawUnsafe: vi.fn().mockResolvedValue([
        {
          migration_name: "20260823120000_tenant_framework_adoption",
          finished_at: new Date(),
          rolled_back_at: null,
        },
        {
          migration_name: "20261213090000_review_p0_integrity",
          finished_at: new Date(),
          rolled_back_at: null,
        },
      ]),
    };

    const result = await assertMigrationsApplied(db, dir);
    expect(result.pending).toEqual([]);
    expect(result.unfinished).toEqual([]);
    expect(result.applied).toHaveLength(2);
  });

  it("fails fast with pending migration names and migrate command when behind", async () => {
    const dir = createTempMigrations([
      "20260823120000_tenant_framework_adoption",
      "20261213090000_review_p0_integrity",
    ]);
    const db: MigrationQueryClient = {
      $queryRawUnsafe: vi.fn().mockResolvedValue([
        {
          migration_name: "20260823120000_tenant_framework_adoption",
          finished_at: new Date(),
          rolled_back_at: null,
        },
      ]),
    };

    await expect(assertMigrationsApplied(db, dir)).rejects.toThrowError(
      MigrationPreflightError,
    );
    await expect(assertMigrationsApplied(db, dir)).rejects.toThrow(
      /20261213090000_review_p0_integrity.*npm run prisma:migrate --prefix backend/,
    );
  });

  it("ignores rolled-back attempts when a later attempt finished, and rejects unfinished rows", async () => {
    const dir = createTempMigrations(["20261213090000_review_p0_integrity"]);
    const dbUnfinished: MigrationQueryClient = {
      $queryRawUnsafe: vi.fn().mockResolvedValue([
        {
          migration_name: "20261213090000_review_p0_integrity",
          finished_at: null,
          rolled_back_at: null,
        },
      ]),
    };

    await expect(assertMigrationsApplied(dbUnfinished, dir)).rejects.toThrow(
      /unfinished\/failed migrations \(1\): 20261213090000_review_p0_integrity/,
    );

    const dbRecovered: MigrationQueryClient = {
      $queryRawUnsafe: vi.fn().mockResolvedValue([
        {
          migration_name: "20261213090000_review_p0_integrity",
          finished_at: null,
          rolled_back_at: new Date(),
        },
        {
          migration_name: "20261213090000_review_p0_integrity",
          finished_at: new Date(),
          rolled_back_at: null,
        },
      ]),
    };

    const result = await assertMigrationsApplied(dbRecovered, dir);
    expect(result.pending).toEqual([]);
    expect(result.unfinished).toEqual([]);
  });

  it("fails with an actionable uninitialized message when _prisma_migrations table is absent", async () => {
    const dir = createTempMigrations(["20261213090000_review_p0_integrity"]);
    const db: MigrationQueryClient = {
      $queryRawUnsafe: vi.fn().mockRejectedValue({
        code: "P2010",
        meta: {
          code: "42P01",
          message: 'relation "_prisma_migrations" does not exist',
        },
      }),
    };

    await expect(assertMigrationsApplied(db, dir)).rejects.toThrow(
      /Database schema is uninitialized.*npm run prisma:migrate --prefix backend/,
    );
  });
});
