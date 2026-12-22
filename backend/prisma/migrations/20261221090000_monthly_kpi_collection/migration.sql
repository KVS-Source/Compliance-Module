BEGIN;
CREATE TABLE "kpi_monthly_catalogues" (
    "tenant_id" UUID PRIMARY KEY REFERENCES "tenants"("id") ON DELETE RESTRICT,
    "framework_id" UUID NOT NULL REFERENCES "frameworks"("id") ON DELETE RESTRICT,
    "source" TEXT NOT NULL,
    "specifications" JSONB NOT NULL,
    "source_index" JSONB NOT NULL
);
CREATE TABLE "kpi_monthly_entries" (
    "tenant_id" UUID NOT NULL,
    "configuration_id" UUID NOT NULL,
    "month" TEXT NOT NULL CHECK ("month" ~ '^[1-9][0-9]{3}-(0[1-9]|1[0-2])$'),
    "numerator" DECIMAL(18,4) NOT NULL CHECK ("numerator" >= 0),
    "denominator" DECIMAL(18,4) CHECK ("denominator" > 0),
    "result" DECIMAL(26,6) NOT NULL CHECK ("result" >= 0),
    "version" INTEGER NOT NULL DEFAULT 1,
    "updated_by_id" UUID NOT NULL REFERENCES "users"("id") ON DELETE RESTRICT,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY ("tenant_id","month","configuration_id"),
    FOREIGN KEY ("tenant_id","configuration_id") REFERENCES "kpi_configurations"("tenant_id","id") ON DELETE RESTRICT
);
ALTER TABLE "kpi_monthly_catalogues" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "kpi_monthly_catalogues" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "kpi_monthly_catalogues"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
ALTER TABLE "kpi_monthly_entries" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "kpi_monthly_entries" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "kpi_monthly_entries"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
COMMIT;
