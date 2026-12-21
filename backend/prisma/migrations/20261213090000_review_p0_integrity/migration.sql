-- Product review 12 December 2026: P0 integrity remediation.
--
-- F02  Company workbook scope decisions move off the shared framework row.
-- F04  Approved KPI actuals are corrected through an immutable revision ledger,
--      and every approval records how it came about.
-- F05  Gap and CAPA keep the source workbook's unverified status claim and the
--      Evidence the closure gate accepted.
-- F06  Import rows record why they ended as they did.
-- F03  Demonstration rules are marked so client totals can exclude them.

BEGIN;

-- ---------------------------------------------------------------- F04 ------
CREATE TYPE "ApprovalBasis" AS ENUM ('REVIEWER', 'AUTOMATIC', 'EXTERNAL_ATTESTATION');
CREATE TYPE "KpiActualRevisionStatus" AS ENUM (
  'PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'WITHDRAWN');

ALTER TABLE "kpi_actuals" ADD COLUMN "approval_basis" "ApprovalBasis";
ALTER TABLE "kpi_targets" ADD COLUMN "approval_basis" "ApprovalBasis";

-- Backfill from what the rows already prove. A platform reviewer is recorded
-- on approved_by_id. An automatic approval wrote a kpi_approvals row with no
-- reviewer. An approved row with neither was loaded from a client workbook,
-- where the client attested it before export.
UPDATE "kpi_actuals" a SET "approval_basis" = CASE
    WHEN a."approved_by_id" IS NOT NULL THEN 'REVIEWER'::"ApprovalBasis"
    WHEN EXISTS (
      SELECT 1 FROM "kpi_approvals" ap
      WHERE ap."tenant_id" = a."tenant_id" AND ap."kpi_actual_id" = a."id"
        AND ap."decision" = 'APPROVED' AND ap."reviewer_id" IS NULL
    ) THEN 'AUTOMATIC'::"ApprovalBasis"
    ELSE 'EXTERNAL_ATTESTATION'::"ApprovalBasis"
  END
WHERE a."approval_status" = 'APPROVED';

-- Approved targets are immutable: kpi_targets_approved_immutable compares
-- whole rows, so it already freezes approval_basis from here on. It is paused
-- only for this one-off backfill of the new column.
ALTER TABLE "kpi_targets" DISABLE TRIGGER "kpi_targets_approved_immutable";
UPDATE "kpi_targets" SET "approval_basis" = CASE
    WHEN "approved_by_id" IS NOT NULL THEN 'REVIEWER'::"ApprovalBasis"
    ELSE 'EXTERNAL_ATTESTATION'::"ApprovalBasis"
  END
WHERE "approval_status" = 'APPROVED';
ALTER TABLE "kpi_targets" ENABLE TRIGGER "kpi_targets_approved_immutable";

CREATE TABLE "kpi_actual_revisions" (
  "id" UUID NOT NULL,
  "tenant_id" UUID NOT NULL,
  "kpi_actual_id" UUID NOT NULL,
  "revision_number" INTEGER NOT NULL,
  "status" "KpiActualRevisionStatus" NOT NULL DEFAULT 'PENDING_APPROVAL',
  "source" TEXT NOT NULL,
  "import_batch_id" UUID,
  "reason" TEXT NOT NULL,
  "proposed_actual_value" DECIMAL(18,4) NOT NULL,
  "proposed_comments" TEXT,
  "proposed_target_id" UUID NOT NULL,
  "proposed_target_value" DECIMAL(18,4) NOT NULL,
  "proposed_variance" DECIMAL(18,4) NOT NULL,
  "proposed_variance_percentage" DECIMAL(18,4),
  "proposed_rag_status" "RagStatus",
  "proposed_target_met" BOOLEAN NOT NULL,
  "previous_actual_value" DECIMAL(18,4) NOT NULL,
  "previous_target_id" UUID NOT NULL,
  "previous_target_value" DECIMAL(18,4) NOT NULL,
  "previous_variance" DECIMAL(18,4) NOT NULL,
  "previous_variance_percentage" DECIMAL(18,4),
  "previous_rag_status" "RagStatus",
  "previous_target_met" BOOLEAN NOT NULL,
  "previous_comments" TEXT,
  "previous_approved_by_id" UUID,
  "previous_approved_at" TIMESTAMPTZ(6),
  "previous_approval_basis" "ApprovalBasis",
  "submitted_by_id" UUID NOT NULL,
  "submitted_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "decided_by_id" UUID,
  "decided_at" TIMESTAMPTZ(6),
  "decision_comments" TEXT,
  CONSTRAINT "kpi_actual_revisions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "kpi_actual_revisions_source_check"
    CHECK ("source" IN ('IMPORT', 'MANUAL')),
  CONSTRAINT "kpi_actual_revisions_reason_present"
    CHECK (length(btrim("reason")) > 0),
  -- Maker-checker: whoever proposed a correction never decides it.
  CONSTRAINT "kpi_actual_revisions_no_self_decision"
    CHECK ("decided_by_id" IS NULL OR "decided_by_id" <> "submitted_by_id"),
  -- A decided revision names its decider and time; a pending one names neither.
  CONSTRAINT "kpi_actual_revisions_decision_consistent"
    CHECK (
      ("status" = 'PENDING_APPROVAL' AND "decided_at" IS NULL AND "decided_by_id" IS NULL)
      OR ("status" = 'WITHDRAWN' AND "decided_at" IS NOT NULL)
      OR ("status" IN ('APPROVED', 'REJECTED') AND "decided_at" IS NOT NULL AND "decided_by_id" IS NOT NULL)
    )
);

CREATE UNIQUE INDEX "kpi_actual_revisions_tenant_id_id_key"
  ON "kpi_actual_revisions" ("tenant_id", "id");
CREATE UNIQUE INDEX "kpi_actual_revisions_tenant_id_kpi_actual_id_revision_number_key"
  ON "kpi_actual_revisions" ("tenant_id", "kpi_actual_id", "revision_number");
CREATE INDEX "kpi_actual_revisions_tenant_id_status_submitted_at_idx"
  ON "kpi_actual_revisions" ("tenant_id", "status", "submitted_at");
CREATE INDEX "kpi_actual_revisions_tenant_id_kpi_actual_id_idx"
  ON "kpi_actual_revisions" ("tenant_id", "kpi_actual_id");
-- At most one correction waits per actual, so a reviewer never has to choose
-- between two competing pending values.
CREATE UNIQUE INDEX "kpi_actual_revisions_one_pending_per_actual"
  ON "kpi_actual_revisions" ("tenant_id", "kpi_actual_id")
  WHERE "status" = 'PENDING_APPROVAL';

ALTER TABLE "kpi_actual_revisions"
  ADD CONSTRAINT "kpi_actual_revisions_tenant_id_fkey"
  FOREIGN KEY ("tenant_id") REFERENCES "tenants" ("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "kpi_actual_revisions"
  ADD CONSTRAINT "kpi_actual_revisions_tenant_id_kpi_actual_id_fkey"
  FOREIGN KEY ("tenant_id", "kpi_actual_id") REFERENCES "kpi_actuals" ("tenant_id", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "kpi_actual_revisions"
  ADD CONSTRAINT "kpi_actual_revisions_submitted_by_id_fkey"
  FOREIGN KEY ("submitted_by_id") REFERENCES "users" ("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "kpi_actual_revisions"
  ADD CONSTRAINT "kpi_actual_revisions_decided_by_id_fkey"
  FOREIGN KEY ("decided_by_id") REFERENCES "users" ("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- Submitter and decider must belong to the Company the revision is recorded
-- against; the application derives both from the token, this is the backstop.
CREATE OR REPLACE FUNCTION enforce_kpi_actual_revision_tenant_users()
RETURNS TRIGGER AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM "user_companies" uc
    WHERE uc."user_id" = NEW."submitted_by_id" AND uc."tenant_id" = NEW."tenant_id"
  ) THEN
    RAISE EXCEPTION 'kpi_actual_revisions.submitted_by_id must be a member of tenant_id';
  END IF;
  IF NEW."decided_by_id" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "user_companies" uc
    WHERE uc."user_id" = NEW."decided_by_id" AND uc."tenant_id" = NEW."tenant_id"
  ) THEN
    RAISE EXCEPTION 'kpi_actual_revisions.decided_by_id must be a member of tenant_id';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "kpi_actual_revisions_tenant_users"
BEFORE INSERT OR UPDATE ON "kpi_actual_revisions"
FOR EACH ROW EXECUTE FUNCTION enforce_kpi_actual_revision_tenant_users();

-- A decided revision is history. It can never change again and is never
-- deleted, so the value an approval replaced always remains reproducible.
CREATE OR REPLACE FUNCTION prevent_decided_kpi_actual_revision_mutation()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'kpi_actual_revisions are append-only';
  END IF;
  IF OLD."status" <> 'PENDING_APPROVAL' THEN
    RAISE EXCEPTION 'a decided kpi_actual_revision is immutable';
  END IF;
  IF NEW."previous_actual_value" IS DISTINCT FROM OLD."previous_actual_value"
     OR NEW."proposed_actual_value" IS DISTINCT FROM OLD."proposed_actual_value"
     OR NEW."kpi_actual_id" IS DISTINCT FROM OLD."kpi_actual_id"
     OR NEW."submitted_by_id" IS DISTINCT FROM OLD."submitted_by_id" THEN
    RAISE EXCEPTION 'only the decision of a pending kpi_actual_revision may be recorded';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "kpi_actual_revisions_decided_immutable"
BEFORE UPDATE OR DELETE ON "kpi_actual_revisions"
FOR EACH ROW EXECUTE FUNCTION prevent_decided_kpi_actual_revision_mutation();

-- An approved actual is the published result. Its value, target, evaluation
-- and approval can change only by publishing an APPROVED revision decided in
-- the same instant by the recorded approver; any other edit is refused, so a
-- workbook or a direct write can never silently replace an approved number.
CREATE OR REPLACE FUNCTION prevent_approved_kpi_actual_mutation()
RETURNS TRIGGER AS $$
BEGIN
  IF OLD."approval_status" <> 'APPROVED' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'approved KPI actuals are immutable';
  END IF;
  IF (NEW."actual_value", NEW."target_value_snapshot", NEW."kpi_target_id",
      NEW."variance", NEW."variance_percentage", NEW."rag_status",
      NEW."target_met", NEW."approval_status", NEW."approved_by_id",
      NEW."approved_at", NEW."approval_basis", NEW."comments", NEW."period",
      NEW."kpi_configuration_id", NEW."submitted_by_id")
     IS DISTINCT FROM
     (OLD."actual_value", OLD."target_value_snapshot", OLD."kpi_target_id",
      OLD."variance", OLD."variance_percentage", OLD."rag_status",
      OLD."target_met", OLD."approval_status", OLD."approved_by_id",
      OLD."approved_at", OLD."approval_basis", OLD."comments", OLD."period",
      OLD."kpi_configuration_id", OLD."submitted_by_id")
  THEN
    IF NEW."approval_status" <> 'APPROVED'
       OR NEW."submitted_by_id" IS DISTINCT FROM OLD."submitted_by_id"
       OR NEW."kpi_configuration_id" IS DISTINCT FROM OLD."kpi_configuration_id"
       OR NEW."period" IS DISTINCT FROM OLD."period"
       OR NOT EXISTS (
         SELECT 1 FROM "kpi_actual_revisions" r
         WHERE r."tenant_id" = NEW."tenant_id"
           AND r."kpi_actual_id" = NEW."id"
           AND r."status" = 'APPROVED'
           AND r."decided_at" = NEW."approved_at"
           AND r."decided_by_id" = NEW."approved_by_id"
           AND r."proposed_actual_value" = NEW."actual_value"
           AND r."proposed_target_id" = NEW."kpi_target_id"
       )
    THEN
      RAISE EXCEPTION 'an approved KPI actual changes only through an approved revision';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "kpi_actuals_approved_immutable"
BEFORE UPDATE OR DELETE ON "kpi_actuals"
FOR EACH ROW EXECUTE FUNCTION prevent_approved_kpi_actual_mutation();

-- Row-level security, matching 20260811990000_row_level_security. That
-- migration only walks tables that existed when it ran, so every later
-- tenant-owned table must add its own policy (tests/rls-tenant-isolation.test.ts
-- fails otherwise).
ALTER TABLE "kpi_actual_revisions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "kpi_actual_revisions" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "kpi_actual_revisions"
  USING ("tenant_id" = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'genbioca_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON "kpi_actual_revisions" TO genbioca_app;
  END IF;
END
$$;

-- ------------------------------------------------------------- F04/F06 -----
-- Postgres 12+ allows ADD VALUE inside a transaction; the value is not used
-- until a later transaction.
ALTER TYPE "ImportRowResult" ADD VALUE IF NOT EXISTS 'STAGED';
ALTER TABLE "import_batch_rows" ADD COLUMN "outcome_note" TEXT;

-- ---------------------------------------------------------------- F02 ------
ALTER TABLE "tenant_frameworks" ADD COLUMN "scope_status" TEXT;
ALTER TABLE "tenant_frameworks" ADD COLUMN "scope_statement" TEXT;

-- Until now a Company's workbook wrote its scope status and scope statement
-- onto the shared framework row, which every Company then read. Carry that
-- value onto each existing Company decision so nothing any Company currently
-- sees changes; from here on each Company's import writes only its own row.
UPDATE "tenant_frameworks" tf
SET "scope_status" = f."scope_status"
FROM "frameworks" f
WHERE f."id" = tf."framework_id" AND tf."scope_status" IS NULL;

-- Publishing to the shared framework and KPI catalogue is a platform
-- stewardship duty, not a Company permission. It is seeded here and granted to
-- no Company profile; see backend/src/production/access-profile.ts.
INSERT INTO "permissions" ("id", "code", "name")
VALUES (
  '20000000-0000-4000-8000-000000000102',
  'catalogue:publish',
  'Publish shared framework, rule and KPI catalogue versions'
)
ON CONFLICT ("code") DO UPDATE SET "name" = EXCLUDED."name";

-- ---------------------------------------------------------------- F05 ------
ALTER TABLE "gaps" ADD COLUMN "source_status" TEXT;
ALTER TABLE "gaps" ADD COLUMN "closure_evidence_id" UUID;
ALTER TABLE "capas" ADD COLUMN "source_status" TEXT;
ALTER TABLE "capas" ADD COLUMN "closure_evidence_id" UUID;
ALTER TABLE "gaps"
  ADD CONSTRAINT "gaps_closure_evidence_fkey"
  FOREIGN KEY ("tenant_id", "closure_evidence_id") REFERENCES "evidence" ("tenant_id", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "capas"
  ADD CONSTRAINT "capas_closure_evidence_fkey"
  FOREIGN KEY ("tenant_id", "closure_evidence_id") REFERENCES "evidence" ("tenant_id", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------- F03 ------
ALTER TABLE "framework_rules" ADD COLUMN "is_sample" BOOLEAN NOT NULL DEFAULT false;
-- backend/prisma/sample-seed.ts seeds one SMP-R<n> demonstration rule per
-- framework. No client workbook uses that prefix.
UPDATE "framework_rules" SET "is_sample" = true WHERE "code" LIKE 'SMP-%';

COMMIT;
