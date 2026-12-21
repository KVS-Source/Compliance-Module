import { expect, test, type Page, type Route } from "@playwright/test";

const KPI_MULTI_ID = "90000000-0000-4000-8000-000000000001";
const KPI_UNMAPPED_ID = "90000000-0000-4000-8000-000000000002";
const CTRL_A_ID = "91000000-0000-4000-8000-000000000001";
const CTRL_B_ID = "91000000-0000-4000-8000-000000000002";
const FW_A_ID = "92000000-0000-4000-8000-000000000001";
const FW_B_ID = "92000000-0000-4000-8000-000000000002";
const EV_SHARED_ID = "93000000-0000-4000-8000-000000000001";

const success = (data: unknown) => ({ success: true, data });

async function installConnectedRecordsMock(
  page: Page,
  options: { restricted?: boolean } = {},
) {
  const company = {
    id: "10000000-0000-4000-8000-000000000001",
    code: "COM-001",
    name: "GenBioCa Pharma",
  };
  const identity = {
    id: "20000000-0000-4000-8000-000000000001",
    code: "ADM-001",
    email: "admin001@example.test",
    fullName: "System Admin",
    role: options.restricted ? "KPI_ONLY" : "ADMIN",
    permissions: options.restricted ? ["kpis:read"] : ["*"],
    activeCompany: company,
    companies: [company],
  };

  await page.route("**/api/v1/**", async (route: Route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;

    if (path === "/api/v1/auth/refresh") {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(
          success({ accessToken: "mock-token", user: identity }),
        ),
      });
    }
    if (path === "/api/v1/notifications") {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(success({ items: [], unreadCount: 0 })),
      });
    }
    if (path === "/api/v1/kpis/catalogue") {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(
          success([
            {
              id: KPI_MULTI_ID,
              code: "KPI-IAM-01",
              name: "Privileged Access Compliance",
              description: "Quarterly privileged review rate.",
              unit: "%",
              direction: "HIGHER_IS_BETTER",
              frequency: "QUARTERLY",
              status: "ACTIVE",
              perspective: null,
              framework: "ISO-27001 A.5.15, NIST-CSF PR.AC-1",
              frameworkLinks: [],
              defaultDataSource: "IAM Audit",
              ownerSuggestion: "Security Lead",
              configurationCount: 1,
              activeConfigurationCount: 1,
              configurationStatus: "ACTIVE",
              owners: ["System Admin"],
              departments: ["Security"],
            },
            {
              id: KPI_UNMAPPED_ID,
              code: "KPI-OLD-99",
              name: "Legacy Operational Metric",
              description: "Outside recent 100 actuals.",
              unit: "%",
              direction: "HIGHER_IS_BETTER",
              frequency: "ANNUAL",
              status: "ACTIVE",
              perspective: null,
              framework: null,
              frameworkLinks: [],
              defaultDataSource: null,
              ownerSuggestion: null,
              configurationCount: 0,
              activeConfigurationCount: 0,
              configurationStatus: "NOT_CONFIGURED",
              owners: [],
              departments: [],
            },
          ]),
        ),
      });
    }
    if (path === "/api/v1/kpis/traceability") {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(
          success({
            generatedAt: "2026-12-15T00:00:00Z",
            summary: {
              actuals: 1,
              completeChains: 1,
              missingEvidence: 0,
              riskLinked: 0,
              declaredWithoutChain: 0,
            },
            rows: [],
          }),
        ),
      });
    }
    if (path === `/api/v1/connected-records/KPI_DEFINITION/${KPI_MULTI_ID}`) {
      const period = url.searchParams.get("period") ?? "2026-Q2";
      if (options.restricted) {
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(
            success({
              root: {
                key: `root:KPI_DEFINITION:${KPI_MULTI_ID}`,
                entityType: "KPI_DEFINITION",
                entityId: KPI_MULTI_ID,
                code: "KPI-IAM-01",
                title: "Privileged Access Compliance",
                subtitle: "QUARTERLY · %",
                status: "ACTIVE",
                badgeTone: "green",
                relationship: null,
                route: `/kpi/definitions/${KPI_MULTI_ID}`,
                defaultExpanded: true,
                children: [
                  {
                    key: "kpi:frameworks",
                    entityType: "GROUP",
                    entityId: null,
                    code: null,
                    title: "Frameworks",
                    subtitle: null,
                    status: null,
                    badgeTone: "grey",
                    relationship: null,
                    route: null,
                    defaultExpanded: true,
                    count: 0,
                    restricted: true,
                    emptyMessage:
                      "Restricted by role permission (frameworks:read).",
                    children: [],
                  },
                ],
              },
              availablePeriods: ["2026-Q2", "2026-Q1"],
              selectedPeriod: period,
              availableVersions: [],
              selectedVersionId: null,
              summary: {
                uniqueCounts: { FRAMEWORK: null, EVIDENCE: null },
                sharedRecordCount: 0,
                declaredUnmappedCount: 0,
              },
              meta: {
                redactedBranches: [
                  { branch: "FRAMEWORK", requiredPermission: "frameworks:read" },
                ],
              },
            }),
          ),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(
          success({
            root: {
              key: `root:KPI_DEFINITION:${KPI_MULTI_ID}`,
              entityType: "KPI_DEFINITION",
              entityId: KPI_MULTI_ID,
              code: "KPI-IAM-01",
              title: "Privileged Access Compliance",
              subtitle: `Period ${period}`,
              status: "ACTIVE",
              badgeTone: "green",
              relationship: null,
              route: `/kpi/definitions/${KPI_MULTI_ID}`,
              defaultExpanded: true,
              children: [
                {
                  key: "kpi:frameworks",
                  entityType: "GROUP",
                  entityId: null,
                  code: null,
                  title: "Frameworks",
                  subtitle: null,
                  status: null,
                  badgeTone: "grey",
                  relationship: null,
                  route: null,
                  defaultExpanded: true,
                  count: period === "2026-Q2" ? 3 : 1,
                  emptyMessage: "No frameworks mapped.",
                  children:
                    period === "2026-Q2"
                      ? [
                          {
                            key: `kpi:fw:${FW_A_ID}`,
                            entityType: "FRAMEWORK",
                            entityId: FW_A_ID,
                            code: "ISO-27001",
                            title: "ISO/IEC 27001 (2022)",
                            subtitle: "1 control · 1 mapped rule",
                            status: "Active",
                            badgeTone: "green",
                            relationship: "mapped through Control CTRL-A",
                            route: `/master/frameworks/${FW_A_ID}/rules`,
                            defaultExpanded: false,
                            children: [
                              {
                                key: `kpi:fw:${FW_A_ID}:ctrl:${CTRL_A_ID}`,
                                entityType: "CONTROL",
                                entityId: CTRL_A_ID,
                                code: "CTRL-A",
                                title: "Quarterly Access Review",
                                subtitle: null,
                                status: "IMPLEMENTED",
                                badgeTone: "green",
                                relationship: "mapped control",
                                route: `/compliance/controls/${CTRL_A_ID}`,
                                defaultExpanded: true,
                                children: [
                                  {
                                    key: `kpi:fw:${FW_A_ID}:ev:${EV_SHARED_ID}`,
                                    entityType: "EVIDENCE",
                                    entityId: EV_SHARED_ID,
                                    code: "EV-SHARED",
                                    title: "Unified IAM Audit Export",
                                    subtitle: "iam-audit.pdf",
                                    status: "APPROVED",
                                    badgeTone: "green",
                                    relationship: "supported by evidence",
                                    route: `/evidence/${EV_SHARED_ID}`,
                                    sharedRef: true,
                                    children: [],
                                  },
                                ],
                              },
                            ],
                          },
                          {
                            key: `kpi:fw:${FW_B_ID}`,
                            entityType: "FRAMEWORK",
                            entityId: FW_B_ID,
                            code: "SOC2",
                            title: "SOC 2 Type II (2024)",
                            subtitle: "1 control · 1 mapped rule",
                            status: "Active",
                            badgeTone: "green",
                            relationship: "mapped through Control CTRL-B",
                            route: `/master/frameworks/${FW_B_ID}/rules`,
                            defaultExpanded: false,
                            children: [
                              {
                                key: `kpi:fw:${FW_B_ID}:ctrl:${CTRL_B_ID}`,
                                entityType: "CONTROL",
                                entityId: CTRL_B_ID,
                                code: "CTRL-B",
                                title: "MFA Monitoring",
                                subtitle: null,
                                status: "IMPLEMENTED",
                                badgeTone: "green",
                                relationship: "mapped control",
                                route: `/compliance/controls/${CTRL_B_ID}`,
                                defaultExpanded: true,
                                children: [
                                  {
                                    key: `kpi:fw:${FW_B_ID}:ev:${EV_SHARED_ID}`,
                                    entityType: "EVIDENCE",
                                    entityId: EV_SHARED_ID,
                                    code: "EV-SHARED",
                                    title: "Unified IAM Audit Export",
                                    subtitle: "iam-audit.pdf",
                                    status: "APPROVED",
                                    badgeTone: "green",
                                    relationship: "supported by evidence",
                                    route: `/evidence/${EV_SHARED_ID}`,
                                    sharedRef: true,
                                    children: [],
                                  },
                                ],
                              },
                            ],
                          },
                          {
                            key: "kpi:decl:nist",
                            entityType: "DECLARED_FRAMEWORK",
                            entityId: null,
                            code: "NIST-CSF",
                            title: "NIST-CSF PR.AC-1",
                            subtitle: "Workbook declaration only",
                            status: "Declared, not mapped",
                            badgeTone: "amber",
                            relationship: "workbook declaration",
                            route: null,
                            children: [],
                          },
                        ]
                      : [
                          {
                            key: "kpi:decl:nist-q1",
                            entityType: "DECLARED_FRAMEWORK",
                            entityId: null,
                            code: "NIST-CSF",
                            title: "NIST-CSF PR.AC-1",
                            subtitle: "Workbook declaration only",
                            status: "Declared, not mapped",
                            badgeTone: "amber",
                            relationship: "workbook declaration",
                            route: null,
                            children: [],
                          },
                        ],
                },
                {
                  key: "kpi:risks",
                  entityType: "GROUP",
                  entityId: null,
                  code: null,
                  title: "Risks",
                  subtitle: null,
                  status: null,
                  badgeTone: "grey",
                  relationship: null,
                  route: null,
                  defaultExpanded: true,
                  count: period === "2026-Q1" ? 1 : 0,
                  emptyMessage:
                    period === "2026-Q1"
                      ? null
                      : "No risk raised for 2026-Q2.",
                  children:
                    period === "2026-Q1"
                      ? [
                          {
                            key: "kpi:risk:q1",
                            entityType: "RISK",
                            entityId: "risk-q1",
                            code: "RSK-Q1",
                            title: "Q1 Access Shortfall",
                            subtitle: "MAJOR",
                            status: "OPEN",
                            badgeTone: "red",
                            relationship: "raised from actual",
                            route: "/compliance/risks/risk-q1",
                            children: [],
                          },
                        ]
                      : [],
                },
              ],
            },
            availablePeriods: ["2026-Q2", "2026-Q1"],
            selectedPeriod: period,
            availableVersions: [],
            selectedVersionId: null,
            summary: {
              uniqueCounts:
                period === "2026-Q2"
                  ? { FRAMEWORK: 2, CONTROL: 2, EVIDENCE: 1 }
                  : { RISK: 1 },
              sharedRecordCount: period === "2026-Q2" ? 1 : 0,
              declaredUnmappedCount: 1,
            },
            meta: { redactedBranches: [] },
          }),
        ),
      });
    }
    if (path === `/api/v1/controls/${CTRL_A_ID}`) {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(
          success({
            id: CTRL_A_ID,
            code: "CTRL-A",
            title: "Quarterly Access Review",
            description: "Review privileged accounts.",
            objective: "Prevent stale access.",
            controlType: "DETECTIVE",
            frequency: "QUARTERLY",
            verificationMethod: "Audit log",
            requiresEvidence: false,
            lifecycleStatus: "ACTIVE",
            implementationStatus: "IMPLEMENTED",
            implementationNotes: null,
            owner: null,
            department: null,
            lastReviewDate: null,
            nextReviewDate: null,
            archivedAt: null,
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
            activePolicyVersionMappingCount: 0,
            activeFrameworkMappingCount: 1,
            activeRuleMappingCount: 1,
          }),
        ),
      });
    }
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(success({ data: [], meta: { total: 0, page: 1, pageSize: 20 } })),
    });
  });
}

test("KPI Catalogue links into /kpi/mapping with URL-synced KPI and period, expandable branches, shared dedup, and Back/reload persistence", async ({
  page,
}) => {
  await installConnectedRecordsMock(page);
  await page.goto("/kpi/catalogue");

  // Click KPI name link in catalogue
  await page.getByRole("link", { name: "Privileged Access Compliance", exact: true }).click();
  await expect(page).toHaveURL(
    new RegExp(`/kpi/mapping\\?kpi=${KPI_MULTI_ID}&period=2026-Q2`),
  );

  // Frameworks appear first and show both mapped frameworks + declared-only
  const tree = page.getByTestId("kpi-traceability-chain");
  await expect(tree).toBeVisible();
  await expect(tree.getByRole("link", { name: "ISO/IEC 27001 (2022)" })).toBeVisible();
  await expect(tree.getByRole("link", { name: "SOC 2 Type II (2024)" })).toBeVisible();
  await expect(tree.getByText("Declared, not mapped", { exact: true })).toBeVisible();
  await expect(tree.getByText("1 shared (counted once)")).toBeVisible();

  // Expand both framework branches in place and open linked Control
  await tree.getByRole("button", { name: "Expand ISO/IEC 27001 (2022)" }).click();
  await tree.getByRole("button", { name: "Expand SOC 2 Type II (2024)" }).click();
  await expect(tree.getByRole("link", { name: "Quarterly Access Review" })).toBeVisible();
  await expect(tree.getByRole("link", { name: "MFA Monitoring" })).toBeVisible();
  await expect(tree.getByText("Shared", { exact: true }).first()).toBeVisible();

  // Navigate to linked Control detail and go Back preserving KPI + period
  await tree.getByRole("link", { name: "Quarterly Access Review" }).click();
  await expect(page).toHaveURL(`/compliance/controls/${CTRL_A_ID}`);
  await page.goBack();
  await expect(page).toHaveURL(
    new RegExp(`/kpi/mapping\\?kpi=${KPI_MULTI_ID}&period=2026-Q2`),
  );

  // Switch reporting period and verify URL + tree update + reload persistence
  await page.getByTestId("kpi-mapping-period-select").selectOption("2026-Q1");
  await expect(page).toHaveURL(
    new RegExp(`/kpi/mapping\\?kpi=${KPI_MULTI_ID}&period=2026-Q1`),
  );
  await expect(tree.getByRole("link", { name: "Q1 Access Shortfall" })).toBeVisible();

  await page.reload();
  await expect(page).toHaveURL(
    new RegExp(`/kpi/mapping\\?kpi=${KPI_MULTI_ID}&period=2026-Q1`),
  );
  await expect(tree.getByRole("link", { name: "Q1 Access Shortfall" })).toBeVisible();
});

test("Connected Records tree renders restricted-branch indicator when role lacks permissions", async ({
  page,
}) => {
  await installConnectedRecordsMock(page, { restricted: true });
  await page.goto(`/kpi/mapping?kpi=${KPI_MULTI_ID}`);
  const tree = page.getByTestId("kpi-traceability-chain");
  await expect(tree.getByText(/1 restricted branch/i)).toBeVisible();
  await expect(tree.getByText(/Restricted by role permission/i)).toBeVisible();
  await expect(tree.getByRole("link", { name: "ISO/IEC 27001 (2022)" })).toHaveCount(0);
});
