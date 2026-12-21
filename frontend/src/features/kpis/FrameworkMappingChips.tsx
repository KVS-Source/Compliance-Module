import { Link } from "react-router-dom";
import { useAuth } from "../../context/AuthContext";
import type { FrameworkMappingSegment } from "../../types/api";

/**
 * A KPI's declared framework mapping as clickable chips.
 *
 * The mapping is the clause list the Company declared in the workbook, so each
 * chip says what was written (`ISO 9001:2015`, clauses `9.1.2`) and, where the
 * entry names exactly one shared framework, links to that framework's rules.
 * It does not claim a governed control mapping — see the KPI traceability view
 * for that.
 *
 * A chip links only when the viewer holds `frameworks:read`: the destination is
 * permission-gated, and a link that lands on "access denied" is worse than
 * plain text. An entry the API could not resolve to a single framework is also
 * plain text, never a guess.
 *
 * `fallback` is the raw declaration, shown when the API predates resolved
 * links; nothing is printed at all when the KPI declares no mapping.
 */
export function FrameworkMappingChips({
  links,
  fallback,
}: {
  links?: FrameworkMappingSegment[] | undefined;
  fallback?: string | null | undefined;
}) {
  const { hasPermission } = useAuth();
  const mayOpen = hasPermission("frameworks:read");

  if (!links || links.length === 0) {
    return fallback ? <span>{fallback}</span> : <span>—</span>;
  }

  return (
    <ul className="mapping-chips" aria-label="Declared framework mapping">
      {links.map((segment, index) => {
        const body = (
          <>
            <span className="mapping-chip-label">{segment.label}</span>
            {segment.clauses ? (
              <span className="mapping-chip-clauses">{segment.clauses}</span>
            ) : null}
          </>
        );
        const title = `${segment.text} — declared in the KPI workbook`;
        let target: string | null = null;
        if (mayOpen) {
          if (segment.scope === "framework" && segment.frameworkId) {
            target = `/master/frameworks/${segment.frameworkId}/rules`;
          } else if (segment.scope === "all") {
            target = "/master/frameworks";
          }
        }
        return (
          <li key={`${segment.text}-${index}`}>
            {target ? (
              <Link
                className="mapping-chip is-link"
                to={target}
                title={title}
                aria-label={
                  segment.scope === "all"
                    ? `${segment.text}. Open the framework register`
                    : `${segment.text}. Open ${segment.label} framework rules`
                }
              >
                {body}
              </Link>
            ) : (
              <span className="mapping-chip" title={title}>
                {body}
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}
