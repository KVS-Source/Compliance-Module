import { describe, expect, it } from "vitest";
import {
  classifyAudit,
  compareAudits,
  summariseAuditSchedule,
  type AuditScheduleItem,
} from "../src/modules/registers/audit-schedule.js";

/** A fixed afternoon, so a time of day cannot move a calendar date. */
const now = new Date("2026-10-23T15:30:00.000Z");
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

describe("classifyAudit", () => {
  it("treats a closed or cancelled audit as history whatever its dates say", () => {
    for (const status of ["Closed", "closed", "CANCELLED", "Cancelled", "Completed"]) {
      expect(
        classifyAudit(
          { status, plannedStart: day("2026-01-01"), plannedEnd: day("2026-01-03") },
          now,
        ),
      ).toEqual({ state: "CLOSED", days: 0 });
    }
  });

  it("calls a still-planned audit overdue once its planned end has passed", () => {
    // The workbook's frozen `Days to Audit` would have said nothing; the dates
    // are what matter. Ended 6 days ago and never closed.
    expect(
      classifyAudit(
        { status: "Planned", plannedStart: day("2026-10-15"), plannedEnd: day("2026-10-17") },
        now,
      ),
    ).toEqual({ state: "OVERDUE", days: 6 });
  });

  it("does not call an audit overdue on the day it ends", () => {
    expect(
      classifyAudit(
        { status: "Scheduled", plannedStart: day("2026-10-21"), plannedEnd: day("2026-10-23") },
        now,
      ),
    ).toMatchObject({ state: "UPCOMING" });
  });

  it("calls it overdue the day after it ends", () => {
    expect(
      classifyAudit(
        { status: "Scheduled", plannedStart: day("2026-10-21"), plannedEnd: day("2026-10-22") },
        now,
      ),
    ).toEqual({ state: "OVERDUE", days: 1 });
  });

  it("keeps an in-progress audit in progress until it runs past its end", () => {
    expect(
      classifyAudit(
        { status: "In Progress", plannedStart: day("2026-10-20"), plannedEnd: day("2026-10-25") },
        now,
      ),
    ).toEqual({ state: "IN_PROGRESS", days: 0 });
    // Running late is still late.
    expect(
      classifyAudit(
        { status: "In Progress", plannedStart: day("2026-10-01"), plannedEnd: day("2026-10-10") },
        now,
      ),
    ).toEqual({ state: "OVERDUE", days: 13 });
  });

  it("counts days until an upcoming audit's planned start", () => {
    expect(
      classifyAudit(
        { status: "Planned", plannedStart: day("2026-11-20"), plannedEnd: day("2026-11-21") },
        now,
      ),
    ).toEqual({ state: "UPCOMING", days: 28 });
  });

  it("reports zero days, not a negative, for an audit that has started but not ended", () => {
    expect(
      classifyAudit(
        { status: "Planned", plannedStart: day("2026-10-20"), plannedEnd: day("2026-10-30") },
        now,
      ),
    ).toEqual({ state: "UPCOMING", days: 0 });
  });

  it("falls back to whichever planned date exists", () => {
    expect(
      classifyAudit({ status: "Planned", plannedStart: day("2026-09-01"), plannedEnd: null }, now),
    ).toMatchObject({ state: "OVERDUE" });
    expect(
      classifyAudit({ status: "Planned", plannedStart: null, plannedEnd: day("2026-12-01") }, now),
    ).toMatchObject({ state: "UPCOMING" });
  });

  it("keeps an undated open audit upcoming rather than inventing a due date", () => {
    expect(
      classifyAudit({ status: "Planned", plannedStart: null, plannedEnd: null }, now),
    ).toEqual({ state: "UPCOMING", days: 0 });
    expect(
      classifyAudit({ status: null, plannedStart: null, plannedEnd: null }, now),
    ).toEqual({ state: "UPCOMING", days: 0 });
  });

  it("is not moved by the time of day", () => {
    const earlyMorning = new Date("2026-10-23T00:00:01.000Z");
    const lateNight = new Date("2026-10-23T23:59:59.000Z");
    const audit = {
      status: "Planned",
      plannedStart: day("2026-10-22"),
      plannedEnd: day("2026-10-22"),
    };
    expect(classifyAudit(audit, earlyMorning)).toEqual(classifyAudit(audit, lateNight));
  });
});

const item = (overrides: Partial<AuditScheduleItem>): AuditScheduleItem => ({
  id: "id",
  code: "AUD-1",
  title: "Scope",
  auditType: null,
  framework: null,
  frameworkId: null,
  leadAuditor: null,
  plannedStart: null,
  plannedEnd: null,
  status: "Planned",
  state: "UPCOMING",
  days: 0,
  ...overrides,
});

describe("compareAudits", () => {
  it("reads most overdue first, then in progress, then soonest upcoming, then history", () => {
    const items = [
      item({ code: "H", state: "CLOSED", plannedEnd: "2026-04-23" }),
      item({ code: "U2", state: "UPCOMING", plannedStart: "2026-12-10" }),
      item({ code: "U1", state: "UPCOMING", plannedStart: "2026-11-20" }),
      item({ code: "P", state: "IN_PROGRESS", plannedStart: "2026-10-20" }),
      item({ code: "O2", state: "OVERDUE", plannedEnd: "2026-10-17" }),
      item({ code: "O1", state: "OVERDUE", plannedEnd: "2026-06-19" }),
      item({ code: "H2", state: "CLOSED", plannedEnd: "2026-09-01" }),
    ];
    expect([...items].sort(compareAudits).map((entry) => entry.code)).toEqual([
      "O1", // overdue longest
      "O2",
      "P",
      "U1",
      "U2",
      "H2", // newest history first
      "H",
    ]);
  });

  it("breaks ties by code so the order is stable between requests", () => {
    const a = item({ code: "AUD-2", state: "OVERDUE", plannedEnd: "2026-10-17" });
    const b = item({ code: "AUD-1", state: "OVERDUE", plannedEnd: "2026-10-17" });
    expect([a, b].sort(compareAudits).map((entry) => entry.code)).toEqual(["AUD-1", "AUD-2"]);
  });

  it("sorts an undated audit after dated ones in its group", () => {
    const dated = item({ code: "D", state: "UPCOMING", plannedStart: "2026-11-01" });
    const undated = item({ code: "A", state: "UPCOMING" });
    expect([undated, dated].sort(compareAudits).map((entry) => entry.code)).toEqual(["D", "A"]);
  });
});

describe("summariseAuditSchedule", () => {
  it("counts each state and treats everything not closed as open", () => {
    const counts = summariseAuditSchedule([
      item({ state: "OVERDUE" }),
      item({ state: "OVERDUE" }),
      item({ state: "IN_PROGRESS" }),
      item({ state: "UPCOMING" }),
      item({ state: "CLOSED" }),
    ]);
    expect(counts).toEqual({ open: 4, overdue: 2, inProgress: 1, upcoming: 1, closed: 1 });
  });

  it("is all zeros for an empty calendar", () => {
    expect(summariseAuditSchedule([])).toEqual({
      open: 0,
      overdue: 0,
      inProgress: 0,
      upcoming: 0,
      closed: 0,
    });
  });
});
