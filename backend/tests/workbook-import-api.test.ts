import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import type { PrismaClient } from "@prisma/client";
import { WorkbookImportService } from "../src/modules/imports/service.js";
import { buildWorkbook, type SheetSpec } from "./support/xlsx-builder.js";

if (
  process.env.INTEGRATION_TEST_RUNNER !== "isolated-postgres" ||
  !process.env.DATABASE_URL_TEST ||
  process.env.DATABASE_URL !== process.env.DATABASE_URL_TEST ||
  process.env.NODE_ENV !== "test"
) {
  throw new Error(
    "Integration tests must run through the isolated test-database runner",
  );
}

/**
 * Import behaviour is exercised with synthetic, anonymised workbooks built in
 * memory. No client workbook is committed to the repository, and no real name
 * or business record appears in a fixture.
 */

/** Shared-string indexes are positional, so cells reference this table. */
const strings: string[] = [];
const s = (value: string) => {
  const existing = strings.indexOf(value);
  if (existing >= 0) return existing;
  strings.push(value);
  return strings.length - 1;
};

const cell = (ref: string, value: string | number) =>
  typeof value === "number"
    ? `<c r="${ref}"><v>${value}</v></c>`
    : `<c r="${ref}" t="s"><v>${s(value)}</v></c>`;

const row = (index: number, values: (string | number | null)[]) => {
  const columns = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");
  const cells = values
    .map((value, column) =>
      value === null ? "" : cell(`${columns[column]}${index}`, value),
    )
    .join("");
  return `<row r="${index}">${cells}</row>`;
};

const GAP_HEADERS = [
  "Gap ID",
  "Date Logged",
  "Framework",
  "Clause / Control",
  "Source",
  "Gap Description",
  "Recommended Corrective Action",
  "Severity",
  "Owner",
  "Due Date",
  "Status",
  "CAPA-ID",
];

/** Builds a `10_Gap_Analysis` sheet: banner, summary band, header at row 5. */
const gapSheet = (
  rows: {
    code: string;
    description: string;
    severity: string;
    status: string;
    due?: string;
  }[],
): SheetSpec => ({
  name: "10_Gap_Analysis",
  rowsXml:
    row(1, ["GAP ANALYSIS REGISTER"]) +
    row(2, ["Each row is one gap."]) +
    row(3, ["Total Gaps"]) +
    row(4, [String(rows.length)]) +
    row(5, GAP_HEADERS) +
    rows
      .map((gap, index) =>
        row(6 + index, [
          gap.code,
          "23-Apr-2026",
          "ISO 27001:2022",
          "A.5.15",
          "Internal Audit",
          gap.description,
          "Introduce the missing review step",
          gap.severity,
          "U-004",
          gap.due ?? "23-May-2026",
          gap.status,
          null,
        ]),
      )
      .join(""),
});

const frameworkSheet = (): SheetSpec => ({
  name: "05_Frameworks_Master",
  rowsXml:
    row(1, ["FRAMEWORKS MASTER"]) +
    row(2, ["Status drives the dashboard."]) +
    row(3, []) +
    row(4, [
      "#",
      "Framework",
      "Version",
      "Scope",
      "Clauses / Controls",
      "Status",
    ]) +
    row(5, [
      1,
      "ISO 27001",
      "2022",
      "Information Security",
      "Annex A",
      "Certified",
    ]),
});

/** The frameworks a multi-framework policy cell can name, as the master declares them. */
const multiFrameworkSheet = (): SheetSpec => ({
  name: "05_Frameworks_Master",
  rowsXml:
    row(1, ["FRAMEWORKS MASTER"]) +
    row(2, ["Status drives the dashboard."]) +
    row(3, []) +
    row(4, [
      "#",
      "Framework",
      "Version",
      "Scope",
      "Clauses / Controls",
      "Status",
    ]) +
    row(5, [
      1,
      "ISO 27001",
      "2022",
      "Information Security",
      "Annex A",
      "Certified",
    ]) +
    row(6, [
      2,
      "GDPR",
      "2016/679",
      "EU data protection",
      "99 Articles",
      "Active – In Scope",
    ]) +
    // One master row holds two reports; the workbook cites it as `SOC 2`.
    row(7, [
      3,
      "SOC 1 & SOC 2",
      "SSAE 18 / TSC 2017",
      "Service controls",
      "TSC",
      "Planning",
    ]),
});

const POLICY_HEADERS = [
  "Policy ID",
  "Title",
  "Version",
  "Effective Date",
  "Last Reviewed",
  "Next Review",
  "Owner",
  "Approver",
  "Framework",
  "Acknowl. %",
  "Status",
  "Storage Path / Link",
];

/** Builds a `20_Policy_Register` sheet: banner, summary band, header at row 5. */
const policySheet = (code: string, framework: string): SheetSpec => ({
  name: "20_Policy_Register",
  rowsXml:
    row(1, ["POLICY REGISTER"]) +
    row(2, ["Each policy has a version."]) +
    row(3, ["Total Policies"]) +
    row(4, ["1"]) +
    row(5, POLICY_HEADERS) +
    row(6, [
      code,
      "Synthetic multi-framework policy",
      "2.1",
      "18-Apr-2026",
      "18-Apr-2026",
      "18-Apr-2027",
      "U-006",
      "U-001",
      framework,
      0.95,
      "Active",
      "/policies/synthetic.pdf",
    ]),
});

const organisationSheet = (): SheetSpec => ({
  name: "03_Company_Setup",
  rowsXml:
    row(1, ["COMPANY SETUP"]) +
    row(29, [
      "#",
      "Business Unit",
      "Department / Function",
      "Leader",
      "Location",
    ]) +
    row(30, [
      1,
      "Synthetic Services",
      "Synthetic Assurance",
      null,
      "Test City (Testland)",
    ]),
});

const kpiMasterSheet = (code: string): SheetSpec => ({
  name: "14_KPI_Master",
  rowsXml:
    row(1, ["KPI MASTER"]) +
    row(4, [
      "KPI Code",
      "KPI Name",
      "Description",
      "Unit",
      "Direction",
      "Frequency",
      "Default Data Source",
      "Owner Suggestion",
      "Compliance Framework Mapping",
    ]) +
    row(5, [
      code,
      "Synthetic completion rate",
      "An anonymised import mapping fixture",
      "%",
      "Higher is Better",
      "Quarterly",
      "Manual Entry",
      "Assurance Lead",
      "ISO 27001:2022 (9.1)",
    ]),
});

const kpiConfigurationSheet = (code: string): SheetSpec => ({
  name: "15_KPI_Config_Targets",
  rowsXml:
    row(1, ["KPI CONFIGURATION & TARGETS"]) +
    row(4, [
      "KPI Code",
      "KPI Name (auto)",
      "Unit (auto)",
      "Direction (auto)",
      "Enabled?",
      "Target Value",
      "Period",
      "Review Frequency",
      "Owner (User ID)",
      "Business Unit",
      "Location",
      "Product / Service",
      "Notes",
    ]) +
    row(5, [
      code,
      "Synthetic completion rate",
      "%",
      "Higher is Better",
      "Yes",
      95,
      "FY26-27",
      "Quarterly",
      "U-003",
      "Synthetic Services",
      "Test City (Testland)",
      "Assurance",
      "Synthetic integration fixture",
    ]),
});

describe("workbook import", () => {
  let prisma: PrismaClient;
  let service: WorkbookImportService;
  let companyOne: string;
  let companyTwo: string;
  let actorOne: string;
  let actorTwo: string;

  beforeAll(async () => {
    ({ prisma } = await import("../src/config/prisma.js"));
    service = new WorkbookImportService(prisma);
    const one = await prisma.tenant.findUniqueOrThrow({
      where: { code: "COM-001" },
    });
    const two = await prisma.tenant.findUniqueOrThrow({
      where: { code: "COM-002" },
    });
    companyOne = one.id;
    companyTwo = two.id;
    const membershipOne = await prisma.userCompany.findFirstOrThrow({
      where: { tenantId: companyOne, status: "ACTIVE" },
      select: { userId: true },
    });
    const membershipTwo = await prisma.userCompany.findFirstOrThrow({
      where: { tenantId: companyTwo, status: "ACTIVE" },
      select: { userId: true },
    });
    actorOne = membershipOne.userId;
    actorTwo = membershipTwo.userId;
  });

  afterAll(async () => prisma.$disconnect());

  const uniqueCode = (suffix: string) => `GAP-TEST-${suffix}`;

  it("previews without writing any compliance record", async () => {
    const code = uniqueCode(`preview-${Date.now()}`);
    const workbook = buildWorkbook(
      [
        gapSheet([
          {
            code,
            description: "Preview must not persist this row",
            severity: "Major",
            status: "Open",
          },
        ]),
      ],
      strings,
    );
    const report = service.preview("preview.xlsx", workbook);
    const gapSummary = report.sheets.find((sheet) => sheet.key === "gaps");
    expect(gapSummary?.totalRows).toBe(1);
    expect(gapSummary?.errorRows).toBe(0);
    expect(report.workbook.checksum).toMatch(/^[a-f0-9]{64}$/);

    expect(
      await prisma.gap.count({ where: { tenantId: companyOne, code } }),
    ).toBe(0);
    expect(
      await prisma.importBatch.count({ where: { tenantId: companyOne } }),
    ).toBeGreaterThanOrEqual(0);
  });

  it("commits, then returns the recorded result for an identical workbook", async () => {
    const code = uniqueCode(`idem-${Date.now()}`);
    const workbook = buildWorkbook(
      [
        gapSheet([
          {
            code,
            description: "Rerunning must not duplicate this row",
            severity: "Minor",
            status: "Open",
          },
        ]),
      ],
      strings,
    );
    const first = await service.commit(
      companyOne,
      actorOne,
      "idempotent.xlsx",
      workbook,
    );
    expect(first.alreadyImported).toBe(false);
    expect(first.counts.created).toBeGreaterThanOrEqual(1);

    const second = await service.commit(
      companyOne,
      actorOne,
      "idempotent.xlsx",
      workbook,
    );
    expect(second.alreadyImported).toBe(true);
    expect(second.batchId).toBe(first.batchId);

    expect(
      await prisma.gap.count({ where: { tenantId: companyOne, code } }),
    ).toBe(1);
    expect(
      await prisma.importBatch.count({
        where: { tenantId: companyOne, fileChecksum: first.workbook.checksum },
      }),
    ).toBe(1);
  });

  it("upserts by business key when a revised workbook changes a row", async () => {
    const code = uniqueCode(`revise-${Date.now()}`);
    const original = buildWorkbook(
      [
        gapSheet([
          {
            code,
            description: "Original description",
            severity: "Minor",
            status: "Open",
          },
        ]),
      ],
      strings,
    );
    await service.commit(companyOne, actorOne, "v1.xlsx", original);

    const revised = buildWorkbook(
      [
        gapSheet([
          {
            code,
            description: "Revised description after re-audit",
            severity: "Critical",
            status: "In Progress",
          },
          {
            code: `${code}-NEW`,
            description: "A gap the revision added",
            severity: "Minor",
            status: "Open",
          },
        ]),
      ],
      strings,
    );
    const report = await service.commit(
      companyOne,
      actorOne,
      "v2.xlsx",
      revised,
    );
    expect(report.alreadyImported).toBe(false);

    const updated = await prisma.gap.findFirstOrThrow({
      where: { tenantId: companyOne, code },
    });
    expect(updated.severity).toBe("CRITICAL");
    expect(updated.status).toBe("IN_PROGRESS");
    expect(updated.description).toBe("Revised description after re-audit");
    // The revision updates in place and adds one, never duplicates.
    expect(
      await prisma.gap.count({ where: { tenantId: companyOne, code } }),
    ).toBe(1);
    expect(
      await prisma.gap.count({
        where: { tenantId: companyOne, code: `${code}-NEW` },
      }),
    ).toBe(1);
  });

  it("reports duplicate business keys instead of merging them", async () => {
    const code = uniqueCode(`dupe-${Date.now()}`);
    const workbook = buildWorkbook(
      [
        gapSheet([
          {
            code,
            description: "First row claiming this code",
            severity: "Minor",
            status: "Open",
          },
          {
            code,
            description: "Second row claiming the same code",
            severity: "Major",
            status: "Open",
          },
        ]),
      ],
      strings,
    );
    const report = service.preview("duplicates.xlsx", workbook);
    const gapSummary = report.sheets.find((sheet) => sheet.key === "gaps");
    expect(gapSummary?.errorRows).toBe(2);
    expect(
      report.issues.filter((issue) => issue.message.includes("Duplicate")),
    ).toHaveLength(2);

    // Neither row is written: picking a winner arbitrarily would be a silent
    // data loss, and a workbook with zero valid rows cannot be committed.
    await expect(
      service.commit(companyOne, actorOne, "duplicates.xlsx", workbook),
    ).rejects.toMatchObject({ status: 400, code: "IMPORT_NO_VALID_ROWS" });
    expect(
      await prisma.gap.count({ where: { tenantId: companyOne, code } }),
    ).toBe(0);
  });

  it("records an invalid row as FAILED without writing it in a mixed workbook", async () => {
    const validCode = uniqueCode(`valid-${Date.now()}`);
    const code = uniqueCode(`invalid-${Date.now()}`);
    const workbook = buildWorkbook(
      [
        gapSheet([
          {
            code: validCode,
            description: "Valid companion row in a mixed workbook",
            severity: "Minor",
            status: "Open",
            due: "23-May-2026",
          },
          {
            code,
            description: "Row with an unreadable due date",
            severity: "Minor",
            status: "Open",
            due: "not a date at all",
          },
        ]),
      ],
      strings,
    );
    const report = await service.commit(
      companyOne,
      actorOne,
      "invalid.xlsx",
      workbook,
    );
    expect(report.status).toBe("PARTIAL");
    expect(report.counts.created).toBe(1);
    expect(report.counts.errors).toBeGreaterThanOrEqual(1);
    expect(
      await prisma.gap.count({
        where: { tenantId: companyOne, code: validCode },
      }),
    ).toBe(1);
    expect(
      await prisma.gap.count({ where: { tenantId: companyOne, code } }),
    ).toBe(0);
    const failedRows = await prisma.importBatchRow.findMany({
      where: { batchId: report.batchId, importResult: "FAILED" },
      select: { sheet: true, rowNumber: true },
    });
    expect(failedRows.length).toBeGreaterThanOrEqual(1);
    expect(failedRows[0]?.sheet).toBe("10_Gap_Analysis");
  });

  it("keeps two companies importing the same workbook fully isolated", async () => {
    const code = uniqueCode(`isolation-${Date.now()}`);
    const workbook = buildWorkbook(
      [
        gapSheet([
          {
            code,
            description: "Both companies import this same code",
            severity: "Major",
            status: "Open",
          },
        ]),
      ],
      strings,
    );
    const first = await service.commit(
      companyOne,
      actorOne,
      "shared.xlsx",
      workbook,
    );
    const second = await service.commit(
      companyTwo,
      actorTwo,
      "shared.xlsx",
      workbook,
    );
    // Same checksum, different companies: each gets its own batch and record.
    expect(second.alreadyImported).toBe(false);
    expect(second.batchId).not.toBe(first.batchId);

    const gaps = await prisma.gap.findMany({
      where: { code },
      select: { tenantId: true },
    });
    expect(gaps).toHaveLength(2);
    expect(new Set(gaps.map((gap) => gap.tenantId))).toEqual(
      new Set([companyOne, companyTwo]),
    );

    const batchRows = await prisma.importBatchRow.findMany({
      where: { batchId: first.batchId },
      select: { tenantId: true },
    });
    expect(batchRows.every((entry) => entry.tenantId === companyOne)).toBe(
      true,
    );
  });

  it("writes an auditable commit event carrying no confidential row", async () => {
    const code = uniqueCode(`audit-${Date.now()}`);
    const workbook = buildWorkbook(
      [
        gapSheet([
          {
            code,
            description: "Commit must be auditable",
            severity: "Minor",
            status: "Open",
          },
        ]),
      ],
      strings,
    );
    const report = await service.commit(
      companyOne,
      actorOne,
      "audited.xlsx",
      workbook,
    );
    const event = await prisma.auditEvent.findFirstOrThrow({
      where: {
        tenantId: companyOne,
        action: "WORKBOOK_IMPORT_COMMITTED",
        entityId: report.batchId,
      },
      select: { metadata: true, source: true, userId: true },
    });
    expect(event.source).toBe("SYSTEM");
    expect(event.userId).toBe(actorOne);
    const metadata = event.metadata as Record<string, unknown>;
    expect(metadata.fileChecksum).toBe(report.workbook.checksum);
    // The event identifies the workbook, never reproduces its rows.
    expect(JSON.stringify(metadata)).not.toContain(code);
  });

  // Review finding F02: one Company's workbook must never change the shared
  // catalogue or another Company's framework status.
  it("records a framework's scope for the importing Company only", async () => {
    // A Company without catalogue:publish cannot add a framework.
    const refused = await service.commit(
      companyOne,
      actorOne,
      "frameworks-unpublished.xlsx",
      buildWorkbook([frameworkSheet()], strings),
    );
    expect(refused.counts.skipped).toBe(1);
    expect(
      await prisma.framework.count({
        where: { code: "ISO 27001", version: "2022" },
      }),
    ).toBe(0);

    // A catalogue steward's onboarding import adds it to the catalogue, and
    // records "Certified" as Company One's own scope.
    await service.commit(
      companyOne,
      actorOne,
      "frameworks.xlsx",
      buildWorkbook([frameworkSheet()], strings),
      // Same bytes as the refused attempt, so a fresh idempotency key.
      { mayPublishCatalogue: true, idempotencyKey: `frameworks-${Date.now()}` },
    );
    const framework = await prisma.framework.findFirstOrThrow({
      where: { code: "ISO 27001", version: "2022" },
      select: { id: true, status: true, scopeStatus: true },
    });
    expect(framework.status).toBe("ACTIVE");
    expect(framework.scopeStatus).toBeNull();
    expect(
      await prisma.tenantFramework.findUniqueOrThrow({
        where: {
          tenantId_frameworkId: {
            tenantId: companyOne,
            frameworkId: framework.id,
          },
        },
        select: { isActive: true, scopeStatus: true },
      }),
    ).toEqual({ isActive: true, scopeStatus: "Certified" });

    // Company Two parks the same framework. Only its own row changes.
    const parked: SheetSpec = {
      name: "05_Frameworks_Master",
      rowsXml:
        row(4, [
          "#",
          "Framework",
          "Version",
          "Scope",
          "Clauses / Controls",
          "Status",
        ]) +
        row(5, [
          1,
          "ISO 27001",
          "2022",
          "Information Security",
          "Annex A",
          "Not Applicable",
        ]),
    };
    const second = await service.commit(
      companyTwo,
      actorTwo,
      "frameworks-company-two.xlsx",
      buildWorkbook([parked], strings),
    );
    expect(second.counts.skipped).toBe(0);
    expect(
      await prisma.framework.findUniqueOrThrow({
        where: { id: framework.id },
        select: { status: true, scopeStatus: true },
      }),
    ).toEqual({ status: "ACTIVE", scopeStatus: null });
    const decisions = await prisma.tenantFramework.findMany({
      where: { frameworkId: framework.id },
      select: { tenantId: true, isActive: true, scopeStatus: true },
    });
    expect(decisions).toEqual(
      expect.arrayContaining([
        { tenantId: companyOne, isActive: true, scopeStatus: "Certified" },
        {
          tenantId: companyTwo,
          isActive: false,
          scopeStatus: "Not Applicable",
        },
      ]),
    );

    // Repeating Company Two's import changes nothing.
    const repeat = await service.commit(
      companyTwo,
      actorTwo,
      "frameworks-company-two.xlsx",
      buildWorkbook([parked], strings),
      { idempotencyKey: `frameworks-repeat-${Date.now()}` },
    );
    expect(repeat.counts.unchanged).toBe(1);
  });

  it("never lets a Company workbook redefine a shared KPI", async () => {
    const code = `KPI-SHARED-${Date.now()}`;
    await service.commit(
      companyOne,
      actorOne,
      "kpi-publish.xlsx",
      buildWorkbook([kpiMasterSheet(code)], strings),
      { mayPublishCatalogue: true },
    );
    const redefined: SheetSpec = {
      name: "14_KPI_Master",
      rowsXml:
        row(4, [
          "KPI Code",
          "KPI Name",
          "Description",
          "Unit",
          "Direction",
          "Frequency",
        ]) +
        row(5, [
          code,
          "Renamed by another Company",
          "Changed",
          "Count",
          "Lower is Better",
          "Monthly",
        ]),
    };
    const report = await service.commit(
      companyTwo,
      actorTwo,
      "kpi-redefine.xlsx",
      buildWorkbook([redefined], strings),
    );
    expect(report.status).toBe("PARTIAL");
    expect(report.counts.skipped).toBe(1);
    const definition = await prisma.kpiDefinition.findUniqueOrThrow({
      where: { code },
      select: { name: true, unit: true, direction: true },
    });
    expect(definition).toEqual({
      name: "Synthetic completion rate",
      unit: "%",
      direction: "HIGHER_IS_BETTER",
    });
    const skippedRow = await prisma.importBatchRow.findFirstOrThrow({
      where: { batchId: report.batchId, sheet: "14_KPI_Master" },
      select: { importResult: true, outcomeNote: true },
    });
    expect(skippedRow.importResult).toBe("SKIPPED");
    expect(skippedRow.outcomeNote).toMatch(/differs from the shared catalogue/);
  });

  it("maps a policy to every framework its row declares, not only the first", async () => {
    // `20_Policy_Register` writes `DPDPA 2023; GDPR; HIPAA`-style cells. The
    // importer used to keep the leading entry only, so a policy declared against
    // three frameworks silently held one mapping.
    const code = "POL-MF-001";
    const workbook = buildWorkbook(
      [multiFrameworkSheet(), policySheet(code, "ISO 27001:2022; GDPR; SOC 2")],
      strings,
    );
    const report = await service.commit(
      companyOne,
      actorOne,
      "policy-frameworks.xlsx",
      workbook,
      { mayPublishCatalogue: true },
    );
    expect(report.status).not.toBe("FAILED");

    const mapped = await prisma.policyFramework.findMany({
      where: {
        tenantId: companyOne,
        isActive: true,
        version: { policy: { code } },
      },
      select: { framework: { select: { code: true } } },
    });
    expect(mapped.map((entry) => entry.framework.code).sort()).toEqual([
      "GDPR",
      "ISO 27001",
      "SOC 1 & SOC 2",
    ]);

    // The mappings belong to the importing Company alone.
    expect(
      await prisma.policyFramework.count({
        where: { tenantId: companyTwo, version: { policy: { code } } },
      }),
    ).toBe(0);
  });

  it("resolves workbook KPI unit and location references without provisioning workbook users", async () => {
    const code = `KPI-MAP-${Date.now()}`;
    const workbook = buildWorkbook(
      [organisationSheet(), kpiMasterSheet(code), kpiConfigurationSheet(code)],
      strings,
    );
    await service.commit(
      companyOne,
      actorOne,
      "kpi-organisation-mapping.xlsx",
      workbook,
      { mayPublishCatalogue: true },
    );

    const configuration = await prisma.kpiConfiguration.findFirstOrThrow({
      where: {
        tenantId: companyOne,
        definition: { code },
        deletedAt: null,
      },
      select: {
        ownerId: true,
        sourceOwnerRef: true,
        orgUnit: { select: { name: true } },
        orgLocation: { select: { name: true, city: true, country: true } },
      },
    });

    expect(configuration).toEqual({
      ownerId: actorOne,
      sourceOwnerRef: "U-003",
      orgUnit: { name: "Synthetic Services" },
      orgLocation: {
        name: "Test City (Testland)",
        city: "Test City",
        country: "Testland",
      },
    });
    expect(await prisma.user.count({ where: { code: "U-003" } })).toBe(0);
  });

  // Review finding F06.
  it("never reports a sheet missing a required column as a completed import", async () => {
    const code = uniqueCode(`malformed-${Date.now()}`);
    const malformed: SheetSpec = {
      name: "10_Gap_Analysis",
      rowsXml:
        row(1, ["GAP ANALYSIS REGISTER"]) +
        // "Severity" is missing from the header row.
        row(5, ["Gap ID", "Gap Description", "Status"]) +
        row(6, [code, "A gap on a malformed sheet", "Open"]),
    };
    const workbook = buildWorkbook([malformed], strings);
    const preview = service.preview("malformed.xlsx", workbook);
    const summary = preview.sheets.find((sheet) => sheet.key === "gaps");
    expect(summary?.missingHeaders).toEqual(["severity"]);
    expect(summary?.errorRows).toBe(1);
    expect(preview.issues[0]?.message).toMatch(/missing required column/i);

    await expect(
      service.commit(companyOne, actorOne, "malformed.xlsx", workbook),
    ).rejects.toMatchObject({ status: 400, code: "IMPORT_NO_VALID_ROWS" });
    expect(
      await prisma.gap.count({ where: { tenantId: companyOne, code } }),
    ).toBe(0);

    // A malformed sheet with no rows at all is also refused with no records written.
    const empty = buildWorkbook(
      [
        {
          name: "10_Gap_Analysis",
          rowsXml: row(5, ["Gap ID", "Gap Description", "Status"]),
        },
      ],
      strings,
    );
    await expect(
      service.commit(companyOne, actorOne, "malformed-empty.xlsx", empty),
    ).rejects.toMatchObject({ status: 400, code: "IMPORT_NO_VALID_ROWS" });
  });

  it("imports a record below an interior blank row, flags it, and lists the appendix", async () => {
    const first = uniqueCode(`gap-a-${Date.now()}`);
    const later = `${first}9`;
    const sheet: SheetSpec = {
      name: "10_Gap_Analysis",
      rowsXml:
        row(5, GAP_HEADERS) +
        row(6, [
          first,
          "23-Apr-2026",
          "ISO 27001:2022",
          "A.5.15",
          "Audit",
          "First gap",
          "Fix",
          "Major",
          "U-004",
          "23-May-2026",
          "Open",
          null,
        ]) +
        row(8, [
          later,
          "23-Apr-2026",
          "ISO 27001:2022",
          "A.5.15",
          "Audit",
          "Gap below a blank row",
          "Fix",
          "Minor",
          "U-004",
          "23-May-2026",
          "Open",
          null,
        ]) +
        row(10, ["HEAT MAP"]),
    };
    // A record-shaped row with no Gap ID is an error, not a silent skip.
    const keyless: SheetSpec = {
      name: "10_Gap_Analysis",
      rowsXml:
        row(5, GAP_HEADERS) +
        row(6, [
          first,
          "23-Apr-2026",
          "ISO 27001:2022",
          "A.5.15",
          "Audit",
          "First gap",
          "Fix",
          "Major",
          "U-004",
          "23-May-2026",
          "Open",
          null,
        ]) +
        row(7, [
          null,
          "23-Apr-2026",
          "ISO 27001:2022",
          "A.5.15",
          "Audit",
          "No identifier",
          "Fix",
          "Major",
          "U-004",
          "23-May-2026",
          "Open",
          null,
        ]),
    };
    const preview = service.preview(
      "blank-row.xlsx",
      buildWorkbook([sheet], strings),
    );
    const summary = preview.sheets.find((item) => item.key === "gaps");
    expect(summary).toMatchObject({
      totalRows: 2,
      errorRows: 0,
      flaggedRows: 1,
    });
    expect(preview.ignoredRows).toEqual([
      expect.objectContaining({ sheet: "10_Gap_Analysis", rowNumber: 10 }),
    ]);

    const keylessPreview = service.preview(
      "keyless.xlsx",
      buildWorkbook([keyless], strings),
    );
    expect(keylessPreview.issues).toEqual([
      expect.objectContaining({ rowNumber: 7, field: "Gap ID" }),
    ]);

    const committed = await service.commit(
      companyOne,
      actorOne,
      "blank-row.xlsx",
      buildWorkbook([sheet], strings),
    );
    const imported = await prisma.gap.findFirstOrThrow({
      where: { tenantId: companyOne, code: later },
      select: { needsReview: true, reviewReason: true },
    });
    expect(imported.needsReview).toBe(true);
    expect(imported.reviewReason).toMatch(/blank row/);
    expect(committed.ignoredRows).toHaveLength(1);
  });

  it("refuses a file that is not a workbook", async () => {
    await expect(async () =>
      service.commit(
        companyOne,
        actorOne,
        "notes.txt",
        Buffer.from("this is not a spreadsheet"),
      ),
    ).rejects.toMatchObject({ code: "WORKBOOK_INVALID" });
  });

  it("refuses an empty file", () => {
    expect(() => service.preview("empty.xlsx", Buffer.alloc(0))).toThrow(
      /empty/i,
    );
  });

  it("blocks zero-valid CSV commits at the API while committing valid and mixed CSVs accurately", async () => {
    const { app } = (await import("../src/app.js")) as { app: Express };
    const login = await request(app)
      .post("/api/v1/auth/login")
      .send({ email: "admin001@example.test", password: "Admin001!Secure" })
      .expect(200);
    const token = login.body.data.accessToken as string;
    const auth = { Authorization: `Bearer ${token}` };

    const countBefore = await prisma.operationalRegisterRecord.count({
      where: { tenantId: companyOne },
    });

    // 1. All-invalid CSV: preview reports errors, commit is refused with 400 and creates 0 records.
    const allInvalidCsv = [
      "Action ID,Action Description,Status,Owner,Due Date,Priority",
      ",Missing action identifier,Open,U-001,2026-12-31,High",
    ].join("\n");
    const invalidPreview = await request(app)
      .post("/api/v1/imports/csv/preview?type=ACTION_ITEMS")
      .set(auth)
      .attach("file", Buffer.from(allInvalidCsv, "utf8"), "all-invalid.csv")
      .expect(200);
    expect(invalidPreview.body.data.preview.totals).toMatchObject({
      totalRows: 1,
      validRows: 0,
      errorRows: 1,
    });
    const invalidCommit = await request(app)
      .post(`/api/v1/imports/${invalidPreview.body.data.importId}/commit`)
      .set(auth)
      .send({})
      .expect(400);
    expect(invalidCommit.body.error.code).toBe("IMPORT_NO_VALID_ROWS");
    expect(
      await prisma.operationalRegisterRecord.count({
        where: { tenantId: companyOne },
      }),
    ).toBe(countBefore);

    // 2. Mixed CSV: valid row commits, invalid row does not, batch is PARTIAL with accurate history.
    const mixedCode = `ACT-MIX-${Date.now().toString().slice(-5)}`;
    const mixedCsv = [
      "Action ID,Action Description,Status,Owner,Due Date,Priority",
      `${mixedCode},Valid mixed row,Open,U-001,2026-12-31,Medium`,
      ",Invalid mixed row without id,Open,U-001,2026-12-31,Low",
    ].join("\n");
    const mixedPreview = await request(app)
      .post("/api/v1/imports/csv/preview?type=ACTION_ITEMS")
      .set(auth)
      .attach("file", Buffer.from(mixedCsv, "utf8"), "mixed.csv")
      .expect(200);
    expect(mixedPreview.body.data.preview.totals).toMatchObject({
      totalRows: 2,
      validRows: 1,
      errorRows: 1,
    });
    const mixedCommit = await request(app)
      .post(`/api/v1/imports/${mixedPreview.body.data.importId}/commit`)
      .set(auth)
      .send({})
      .expect(200);
    expect(mixedCommit.body.data).toMatchObject({
      status: "PARTIAL",
      counts: expect.objectContaining({ created: 1, errors: 1 }),
    });
    expect(
      await prisma.operationalRegisterRecord.count({
        where: { tenantId: companyOne, businessRecordCode: mixedCode },
      }),
    ).toBe(1);
    const historyErrors = await request(app)
      .get(`/api/v1/imports/${mixedPreview.body.data.importId}/errors`)
      .set(auth)
      .expect(200);
    expect(historyErrors.body.data).toHaveLength(1);

    // 3. All-valid CSV: commits cleanly as COMPLETED.
    const validCode = `ACT-VAL-${Date.now().toString().slice(-5)}`;
    const validCsv = [
      "Action ID,Action Description,Status,Owner,Due Date,Priority",
      `${validCode},Clean valid action row,Open,U-001,2026-12-31,High`,
    ].join("\n");
    const validPreview = await request(app)
      .post("/api/v1/imports/csv/preview?type=ACTION_ITEMS")
      .set(auth)
      .attach("file", Buffer.from(validCsv, "utf8"), "valid.csv")
      .expect(200);
    const validCommit = await request(app)
      .post(`/api/v1/imports/${validPreview.body.data.importId}/commit`)
      .set(auth)
      .send({})
      .expect(200);
    expect(validCommit.body.data).toMatchObject({
      status: "COMPLETED",
      counts: expect.objectContaining({ created: 1, errors: 0 }),
    });
    expect(
      await prisma.operationalRegisterRecord.count({
        where: { tenantId: companyOne, businessRecordCode: validCode },
      }),
    ).toBe(1);
  });
});
