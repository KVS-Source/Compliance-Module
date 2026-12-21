import { apiBlobRequest, apiRequest } from "./apiClient";
import type {
  AccessProfileResponse,
  KpiAnalytics,
  KpiCatalogueEntry,
  KpiDefinitionDetail,
  KpiFrequencyEntry,
  KpiTraceability,
  PrivilegeAccessReview,
  ReportCatalogueEntry,
  ReportResult,
} from "../types/api";

/**
 * Read-only submission modules: Role & Access, Frequency Master, the KPI
 * Catalogue, KPI Analytics and the Report Hub.
 *
 * None of these carry a Company identifier: the API derives scope from the
 * signed token, so the client cannot ask for another Company's rows.
 */
const query = (filters: Record<string, string | undefined>) => {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value) params.set(key, value);
  }
  const search = params.toString();
  return search ? `?${search}` : "";
};

export const accessApi = {
  async profiles() {
    return (await apiRequest<AccessProfileResponse>("/access/profiles")).data;
  },
  async privilegeReview() {
    return (await apiRequest<PrivilegeAccessReview>("/access/privilege-review"))
      .data;
  },
};

export const kpiCatalogueApi = {
  async catalogue() {
    return (await apiRequest<KpiCatalogueEntry[]>("/kpis/catalogue")).data;
  },
  /** One KPI definition with this Company's measured performance for it. */
  async definition(definitionId: string) {
    return (
      await apiRequest<KpiDefinitionDetail>(
        `/kpis/catalogue/${encodeURIComponent(definitionId)}`,
      )
    ).data;
  },
  async frequencies() {
    return (await apiRequest<KpiFrequencyEntry[]>("/kpis/frequencies")).data;
  },
  async traceability() {
    return (await apiRequest<KpiTraceability>("/kpis/traceability")).data;
  },
  async analytics(filters: {
    frequency?: string;
    ownerId?: string;
    departmentId?: string;
    period?: string;
  }) {
    return (
      await apiRequest<KpiAnalytics>(`/kpis/analytics${query(filters)}`)
    ).data;
  },
};

export const reportApi = {
  async catalogue() {
    return (await apiRequest<ReportCatalogueEntry[]>("/reports")).data;
  },
  async run(key: string, filters: Record<string, string | undefined>) {
    return (
      await apiRequest<ReportResult>(
        `/reports/${encodeURIComponent(key)}${query(filters)}`,
      )
    ).data;
  },
  downloadCsv(key: string, filters: Record<string, string | undefined>) {
    return apiBlobRequest(
      `/reports/${encodeURIComponent(key)}/export.csv${query(filters)}`,
      `report-${key}.csv`,
    );
  },
  /** PDF board pack — same rows as the table/CSV; requires exports:read. */
  downloadPdf(key: string, filters: Record<string, string | undefined>) {
    return apiBlobRequest(
      `/reports/${encodeURIComponent(key)}/export.pdf${query(filters)}`,
      `report-${key}.pdf`,
    );
  },
};
