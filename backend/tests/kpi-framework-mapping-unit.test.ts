import { describe, expect, it } from "vitest";
import {
  parseFrameworkMapping,
  type MappableFramework,
} from "../src/modules/kpis/framework-mapping.js";

/** The twelve shared frameworks the client workbook declares. */
const FRAMEWORKS: MappableFramework[] = [
  { id: "f-ada", code: "ADA / WCAG", version: "2.1 AA" },
  { id: "f-cmmi", code: "CMMI-SVC", version: "V2.0 L3" },
  { id: "f-dpdpa", code: "DPDPA", version: "2023/2025" },
  { id: "f-gdpr", code: "GDPR", version: "2016/679" },
  { id: "f-hipaa", code: "HIPAA", version: "2013 Omnibus" },
  { id: "f-14001", code: "ISO 14001", version: "2015" },
  { id: "f-22301", code: "ISO 22301", version: "2019" },
  { id: "f-27001", code: "ISO 27001", version: "2022" },
  { id: "f-45001", code: "ISO 45001", version: "2018" },
  { id: "f-9001", code: "ISO 9001", version: "2015" },
  { id: "f-sa8000", code: "SA 8000", version: "2014" },
  { id: "f-soc", code: "SOC 1 & SOC 2", version: "SSAE 18 / TSC 2017" },
];

const resolveOne = (mapping: string) => parseFrameworkMapping(mapping, FRAMEWORKS)[0]!;

describe("parseFrameworkMapping", () => {
  it("splits a multi-framework declaration and keeps each entry's clauses", () => {
    const segments = parseFrameworkMapping(
      "ISO 9001:2015 (9.1.2); CMMI-SVC L3 (EST, PLAN)",
      FRAMEWORKS,
    );

    expect(segments).toHaveLength(2);
    expect(segments[0]).toMatchObject({
      text: "ISO 9001:2015 (9.1.2)",
      label: "ISO 9001:2015",
      clauses: "9.1.2",
      scope: "framework",
      frameworkId: "f-9001",
    });
    expect(segments[1]).toMatchObject({
      label: "CMMI-SVC L3",
      clauses: "EST, PLAN",
      scope: "framework",
      frameworkId: "f-cmmi",
    });
  });

  it("resolves every form the workbook actually uses", () => {
    // Each of these appears in `14_KPI_Master` as written.
    expect(resolveOne("ISO 27001:2022 (A.5.1)").frameworkId).toBe("f-27001");
    expect(resolveOne("SA 8000:2014 (9.4)").frameworkId).toBe("f-sa8000");
    expect(resolveOne("ISO 45001:2018 (5.4)").frameworkId).toBe("f-45001");
    expect(resolveOne("ISO 22301:2019 (8.4)").frameworkId).toBe("f-22301");
    // A bare code, with no version and no clause list.
    expect(resolveOne("HIPAA").frameworkId).toBe("f-hipaa");
    expect(resolveOne("SA 8000").frameworkId).toBe("f-sa8000");
    // The workbook writes one half of a combined framework.
    expect(resolveOne("SOC 2").frameworkId).toBe("f-soc");
  });

  it("is insensitive to case and stray whitespace", () => {
    expect(resolveOne("  iso   9001:2015  (9.1.2) ").frameworkId).toBe("f-9001");
    expect(resolveOne("hipaa").frameworkId).toBe("f-hipaa");
  });

  it("keeps a clause citation that itself contains parentheses whole", () => {
    // HIPAA cites `§164.308(a)(3)`. Splitting at the last parenthesis group
    // would leave the label `HIPAA (§164.308(a)` and lose the link.
    const hipaa = resolveOne("HIPAA (§164.308(a)(3))");
    expect(hipaa).toMatchObject({
      label: "HIPAA",
      clauses: "§164.308(a)(3)",
      scope: "framework",
      frameworkId: "f-hipaa",
    });
  });

  it("reports a clause-less entry with null clauses, not an empty string", () => {
    expect(resolveOne("HIPAA").clauses).toBeNull();
    expect(resolveOne("HIPAA ()").clauses).toBeNull();
  });

  it("marks 'all frameworks' wording as company-wide rather than a framework", () => {
    for (const text of [
      "All frameworks",
      "ALL frameworks",
      "All active frameworks",
      "All frameworks with training req",
    ]) {
      expect(resolveOne(text)).toMatchObject({
        scope: "all",
        frameworkId: null,
      });
    }
  });

  it("never links a version the shared framework does not carry", () => {
    // `ISO 27001:2013` is a different standard from the 2022 row on file.
    // Linking it would assert a mapping nobody declared.
    const stale = resolveOne("ISO 27001:2013 (A.5.1)");
    expect(stale.scope).toBe("unresolved");
    expect(stale.frameworkId).toBeNull();
    expect(stale.label).toBe("ISO 27001:2013");
  });

  it("leaves an unknown framework unresolved but still readable", () => {
    const unknown = resolveOne("PCI DSS 4.0 (Req 3)");
    expect(unknown).toMatchObject({
      text: "PCI DSS 4.0 (Req 3)",
      label: "PCI DSS 4.0",
      clauses: "Req 3",
      scope: "unresolved",
      frameworkId: null,
    });
  });

  it("does not resolve an ambiguous entry to either candidate", () => {
    const twoVersions: MappableFramework[] = [
      { id: "a", code: "ISO 27001", version: "2013" },
      { id: "b", code: "ISO 27001", version: "2022" },
    ];
    const [segment] = parseFrameworkMapping("ISO 27001", twoVersions);
    expect(segment).toMatchObject({ scope: "unresolved", frameworkId: null });
    // …but an explicit version picks the right one.
    expect(
      parseFrameworkMapping("ISO 27001:2022", twoVersions)[0]?.frameworkId,
    ).toBe("b");
  });

  it("returns nothing for an empty or absent declaration", () => {
    expect(parseFrameworkMapping(null, FRAMEWORKS)).toEqual([]);
    expect(parseFrameworkMapping(undefined, FRAMEWORKS)).toEqual([]);
    expect(parseFrameworkMapping("  ; ; ", FRAMEWORKS)).toEqual([]);
  });

  it("accepts a newline as well as a semicolon between entries", () => {
    const segments = parseFrameworkMapping(
      "GDPR (Art. 5)\nDPDPA 2023 (S.8)",
      FRAMEWORKS,
    );
    expect(segments.map((segment) => segment.frameworkId)).toEqual([
      "f-gdpr",
      "f-dpdpa",
    ]);
  });
});
