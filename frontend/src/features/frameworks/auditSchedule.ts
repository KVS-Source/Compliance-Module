import type { AuditScheduleItem, AuditState } from "../../types/api";

/** Presentation of an audit's derived state, shared by the dashboard and framework pages. */

export const auditStateLabel = (state: AuditState) =>
  ({
    OVERDUE: "Overdue",
    IN_PROGRESS: "In progress",
    UPCOMING: "Upcoming",
    CLOSED: "Closed",
  })[state];

const TONES: Record<AuditState, "red" | "blue" | "green" | "grey"> = {
  OVERDUE: "red",
  IN_PROGRESS: "blue",
  UPCOMING: "green",
  CLOSED: "grey",
};

export const auditStateTone = (state: AuditState) => TONES[state];

const plural = (count: number, word: string) =>
  `${count} ${word}${count === 1 ? "" : "s"}`;

/** "126 days overdue", "in 28 days", "under way" — how far the audit is from today. */
export const auditTimingText = (item: AuditScheduleItem) => {
  switch (item.state) {
    case "OVERDUE":
      return `${plural(item.days, "day")} overdue`;
    case "IN_PROGRESS":
      return "Under way";
    case "UPCOMING":
      return item.days === 0 ? "Today or under way" : `In ${plural(item.days, "day")}`;
    default:
      return "Closed";
  }
};

/** The audit's record page in the operational registers. */
export const auditRecordRoute = (registerCode: string, item: AuditScheduleItem) =>
  `/compliance/operational-registers/${encodeURIComponent(registerCode)}/records/${encodeURIComponent(item.id)}`;
