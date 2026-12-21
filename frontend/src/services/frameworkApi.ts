import { apiRequest, pageQuery } from "./apiClient";
import type {
  AuditSchedule,
  Framework,
  FrameworkAdoption,
  FrameworkRule,
} from "../types/api";

export const frameworkApi = {
  async list() {
    return (await apiRequest<Framework[]>(`/frameworks${pageQuery()}`)).data;
  },
  async get(id: string) {
    return (await apiRequest<Framework>(`/frameworks/${encodeURIComponent(id)}`)).data;
  },
  /**
   * Every rule of a framework. The API caps a page at 100 rows and ISO 27001
   * alone has 117, so reading only the first page silently hid the rest; this
   * follows `meta.totalPages` until the framework is complete.
   */
  async listRules(id: string) {
    const path = `/frameworks/${encodeURIComponent(id)}/rules`;
    const first = await apiRequest<FrameworkRule[]>(`${path}${pageQuery(1)}`);
    const totalPages = first.meta?.totalPages ?? 1;
    if (totalPages <= 1) return first.data;
    const rest = await Promise.all(
      Array.from({ length: totalPages - 1 }, (_, index) =>
        apiRequest<FrameworkRule[]>(`${path}${pageQuery(index + 2)}`),
      ),
    );
    return [first.data, ...rest.map((page) => page.data)].flat();
  },
  /** This Company's audits of one framework, from its audit-schedule register. */
  async audits(id: string) {
    return (
      await apiRequest<AuditSchedule>(
        `/frameworks/${encodeURIComponent(id)}/audits`,
      )
    ).data;
  },
  /**
   * Activate or deactivate a framework for the acting Company. The Company is
   * taken from the session on the server; it is never sent from here.
   */
  async setAdoption(id: string, isActive: boolean, notes?: string) {
    return (
      await apiRequest<{ framework: Framework; adoption: FrameworkAdoption }>(
        `/frameworks/${encodeURIComponent(id)}/adoption`,
        {
          method: "PUT",
          body: JSON.stringify({
            isActive,
            ...(notes?.trim() ? { notes: notes.trim() } : {}),
          }),
        },
      )
    ).data;
  },
};
