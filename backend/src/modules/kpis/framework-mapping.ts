/**
 * Resolves the framework mapping a Company declared for a KPI in the client
 * workbook (`14_KPI_Master!Compliance Framework Mapping`) into navigable links.
 *
 * The text is kept verbatim on `kpi_definitions.framework_mapping`, for example
 * `ISO 9001:2015 (9.1.2); CMMI-SVC L3 (SD)`. It is a *declared* intent rather
 * than a governed control mapping — `KpiCatalogueService.traceability` keeps the
 * two apart on purpose — so this module only makes the declaration readable and
 * clickable. It never creates, implies or counts a governed mapping.
 *
 * Resolution is deliberately conservative: an entry is linked only when it
 * names exactly one shared framework. A wrong link that claims
 * `ISO 27001:2013` is `ISO 27001:2022` would be worse than no link, so an
 * entry whose version qualifier contradicts the framework stays unresolved and
 * is shown as plain text.
 */

export interface MappableFramework {
  readonly id: string;
  readonly code: string;
  readonly version: string;
}

export type FrameworkMappingScope = "framework" | "all" | "unresolved";

export interface FrameworkMappingSegment {
  /** The entry exactly as written, for example `ISO 9001:2015 (9.1.2)`. */
  readonly text: string;
  /** The name before any clause list, for example `ISO 9001:2015`. */
  readonly label: string;
  /** The clause list inside the parentheses, for example `9.1.2, 10.2`. */
  readonly clauses: string | null;
  readonly scope: FrameworkMappingScope;
  /** The resolved shared framework; null unless `scope` is `framework`. */
  readonly frameworkId: string | null;
}

const normalise = (value: string) => value.replace(/\s+/g, " ").trim().toLowerCase();

/** Entries are separated by `;` — or a newline, which a workbook cell may hold. */
const ENTRY_SEPARATOR = /[;\n]+/;

/** "All frameworks", "ALL frameworks", "All active frameworks with …". */
const ALL_FRAMEWORKS = /^all\b/;

/**
 * Whether `label` names `framework`.
 *
 * A bare code matches (`HIPAA`). A code followed by `:` or a space matches only
 * when the trailing qualifier is consistent with the framework's version, so
 * `CMMI-SVC L3` matches version `V2.0 L3` while `ISO 27001:2013` does not match
 * version `2022`. A code made of several parts joined by `&` — `SOC 1 & SOC 2`
 * — is also matched by any single part, since the workbook writes `SOC 2`.
 */
const names = (label: string, framework: MappableFramework): boolean => {
  const code = normalise(framework.code);
  const version = normalise(framework.version);
  if (label === code) return true;

  for (const separator of [":", " "]) {
    const prefix = `${code}${separator}`;
    if (label.startsWith(prefix)) {
      const qualifier = label.slice(prefix.length).trim();
      return qualifier.length > 0 && version.includes(qualifier);
    }
  }

  return code
    .split("&")
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && part !== code)
    .includes(label);
};

/**
 * Splits `Name (clauses)` at the *first* parenthesis.
 *
 * The clause list may itself contain parentheses — HIPAA cites
 * `§164.308(a)(3)` — so the name is everything before the first `(` and the
 * clauses are everything between it and the entry's final `)`. Splitting at the
 * last group instead would cut such a citation in half and leave a label no
 * framework matches.
 */
const splitEntry = (text: string): { label: string; clauses: string | null } => {
  const open = text.indexOf("(");
  if (open === -1) return { label: text.trim(), clauses: null };
  const close = text.lastIndexOf(")");
  const inner = (close > open ? text.slice(open + 1, close) : text.slice(open + 1)).trim();
  return {
    label: text.slice(0, open).trim(),
    clauses: inner.length > 0 ? inner : null,
  };
};

export const parseFrameworkMapping = (
  mapping: string | null | undefined,
  frameworks: readonly MappableFramework[],
): FrameworkMappingSegment[] =>
  (mapping ?? "")
    .split(ENTRY_SEPARATOR)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((text): FrameworkMappingSegment => {
      const { label, clauses } = splitEntry(text);
      const key = normalise(label);

      if (ALL_FRAMEWORKS.test(key)) {
        return { text, label, clauses, scope: "all", frameworkId: null };
      }
      const matches = frameworks.filter((framework) => names(key, framework));
      // Exactly one: two matches mean the entry is ambiguous, and an ambiguous
      // link is a guess.
      return matches.length === 1
        ? { text, label, clauses, scope: "framework", frameworkId: matches[0]!.id }
        : { text, label, clauses, scope: "unresolved", frameworkId: null };
    });
