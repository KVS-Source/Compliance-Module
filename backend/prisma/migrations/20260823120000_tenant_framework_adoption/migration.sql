-- Company-scoped framework adoption.
--
-- `frameworks` is a global shared master with no `tenant_id`. One Company
-- switching a framework out of scope must not mutate the shared row that every
-- other Company reads, so applicability lives in this tenant-owned table.
--
-- ABSENCE OF A ROW MEANS ADOPTED AND ACTIVE. Application reads resolve a
-- missing row to active, so this migration narrows no Company's existing
-- scope. The backfill at the end writes an explicit active row for every
-- existing Company × in-scope Framework so the register reports real recorded
-- state instead of an inferred default.

BEGIN;

CREATE TABLE "tenant_frameworks" (
  "id" UUID NOT NULL,
  "tenant_id" UUID NOT NULL,
  "framework_id" UUID NOT NULL,
  "is_active" BOOLEAN NOT NULL DEFAULT true,
  "notes" TEXT,
  "activated_at" TIMESTAMPTZ(6),
  "deactivated_at" TIMESTAMPTZ(6),
  "updated_by_id" UUID NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL,
  CONSTRAINT "tenant_frameworks_pkey" PRIMARY KEY ("id")
);

-- One adoption decision per Company per Framework.
CREATE UNIQUE INDEX "tenant_frameworks_tenant_id_framework_id_key"
  ON "tenant_frameworks" ("tenant_id", "framework_id");
-- Composite target so tenant-scoped relations can join on (tenant_id, id)
-- rather than on a bare id, matching every other tenant-owned table here.
CREATE UNIQUE INDEX "tenant_frameworks_tenant_id_id_key"
  ON "tenant_frameworks" ("tenant_id", "id");
CREATE INDEX "tenant_frameworks_tenant_id_is_active_idx"
  ON "tenant_frameworks" ("tenant_id", "is_active");
CREATE INDEX "tenant_frameworks_framework_id_idx"
  ON "tenant_frameworks" ("framework_id");

ALTER TABLE "tenant_frameworks"
  ADD CONSTRAINT "tenant_frameworks_tenant_id_fkey"
  FOREIGN KEY ("tenant_id") REFERENCES "tenants" ("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "tenant_frameworks"
  ADD CONSTRAINT "tenant_frameworks_framework_id_fkey"
  FOREIGN KEY ("framework_id") REFERENCES "frameworks" ("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "tenant_frameworks"
  ADD CONSTRAINT "tenant_frameworks_updated_by_id_fkey"
  FOREIGN KEY ("updated_by_id") REFERENCES "users" ("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- An active row must carry its activation stamp and no deactivation stamp, and
-- an inactive row the reverse. Without this a row could claim to be active
-- while reporting when it was switched off.
ALTER TABLE "tenant_frameworks"
  ADD CONSTRAINT "tenant_frameworks_state_stamp_consistent"
  CHECK (
    ("is_active" AND "deactivated_at" IS NULL)
    OR (NOT "is_active" AND "deactivated_at" IS NOT NULL)
  );

-- The author of an adoption decision must belong to the Company the decision
-- is recorded against. The application already enforces this from the JWT;
-- this is the database backstop, matching `enforce_risk_tenant_users()`.
CREATE OR REPLACE FUNCTION enforce_tenant_framework_tenant_users()
RETURNS TRIGGER AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM "user_companies" uc
    WHERE uc."user_id" = NEW."updated_by_id"
      AND uc."tenant_id" = NEW."tenant_id"
  ) THEN
    RAISE EXCEPTION
      'tenant_frameworks.updated_by_id must be a member of tenant_id';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER enforce_tenant_framework_tenant_users
BEFORE INSERT OR UPDATE ON "tenant_frameworks"
FOR EACH ROW EXECUTE FUNCTION enforce_tenant_framework_tenant_users();

-- Adopting or retiring a framework changes the Company's compliance scope, so
-- it is an administrative permission, not a read. It is deliberately absent
-- from the read-only profile derived in
-- `backend/src/production/access-profile.ts`.
INSERT INTO "permissions" ("id", "code", "name")
VALUES (
  '20000000-0000-4000-8000-000000000101',
  'frameworks:adopt',
  'Activate and deactivate Company frameworks'
)
ON CONFLICT ("code") DO UPDATE SET "name" = EXCLUDED."name";

INSERT INTO "role_permissions" ("id", "role_id", "permission_id")
SELECT
  md5(role."id"::text || permission."id"::text)::uuid,
  role."id",
  permission."id"
FROM "roles" AS role
CROSS JOIN "permissions" AS permission
-- Role codes as seeded by `PRODUCTION_ACCESS_PROFILES`. `COMPANY_ADMIN` is the
-- historical code used by the early KPI migrations and is included so an
-- older database that still carries it is granted the permission too.
WHERE role."code" IN (
    'CLIENT_COMPANY_ADMINISTRATOR',
    'COMPLIANCE_MANAGER',
    'COMPANY_ADMIN'
  )
  AND permission."code" = 'frameworks:adopt'
ON CONFLICT ("role_id", "permission_id") DO NOTHING;

-- Backfill: every existing Company × in-scope Framework becomes an explicit
-- active adoption, attributed to that Company's longest-standing member so the
-- row satisfies the membership trigger. A Company with no members gets no
-- rows and keeps the implicit "missing row means active" behaviour.
INSERT INTO "tenant_frameworks" (
  "id", "tenant_id", "framework_id", "is_active",
  "activated_at", "updated_by_id", "created_at", "updated_at"
)
SELECT
  md5(t."id"::text || f."id"::text)::uuid,
  t."id",
  f."id",
  true,
  CURRENT_TIMESTAMP,
  member."user_id",
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
FROM "tenants" AS t
CROSS JOIN "frameworks" AS f
CROSS JOIN LATERAL (
  SELECT uc."user_id"
  FROM "user_companies" uc
  WHERE uc."tenant_id" = t."id"
    AND uc."status" = 'ACTIVE'
  ORDER BY uc."created_at" ASC, uc."user_id" ASC
  LIMIT 1
) AS member
WHERE f."status" = 'ACTIVE'
ON CONFLICT ("tenant_id", "framework_id") DO NOTHING;

-- Re-apply the row-level-security backstop by walking the catalogue, exactly as
-- `20260811990000_row_level_security` does, so this newly added tenant-owned
-- table is covered. `tests/rls-tenant-isolation.test.ts` asserts no
-- tenant-owned table is left without the policy.
DO $$
DECLARE
  target RECORD;
BEGIN
  FOR target IN
    SELECT c.relname AS table_name
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid
    WHERE n.nspname = 'public'
      AND c.relkind = 'r'
      AND a.attname = 'tenant_id'
      AND a.attnum > 0
      AND NOT a.attisdropped
  LOOP
    EXECUTE format(
      'ALTER TABLE %I ENABLE ROW LEVEL SECURITY', target.table_name);
    EXECUTE format(
      'ALTER TABLE %I FORCE ROW LEVEL SECURITY', target.table_name);
    EXECUTE format(
      'DROP POLICY IF EXISTS tenant_isolation ON %I', target.table_name);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I '
      'USING (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid) '
      'WITH CHECK (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)',
      target.table_name);
  END LOOP;
END
$$;

GRANT SELECT, INSERT, UPDATE, DELETE ON "tenant_frameworks" TO genbioca_app;

COMMIT;
