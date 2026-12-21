import { describe, expect, it } from "vitest";
import {
  CAPA_AGING_BUCKETS,
  achievementRate,
  capaAgingBucket,
  capaAgingBucketFilter,
  frameworkCompliancePercentage,
} from "../src/modules/dashboard/analytics-repository.js";
import { buildActionQueue } from "../src/modules/dashboard/summary-service.js";

const DAY = 86_400_000;
const now = new Date("2026-06-15T12:00:00.000Z");
const daysFromNow = (days: number) => new Date(now.getTime() + days * DAY);

describe("framework compliance percentage", () => {
  it("measures implemented controls against mapped controls", () => {
    expect(frameworkCompliancePercentage(8, 6)).toBe(75);
    expect(frameworkCompliancePercentage(3, 1)).toBe(33.3);
    expect(frameworkCompliancePercentage(4, 4)).toBe(100);
  });

  it("returns null rather than a percentage when no control is mapped", () => {
    // A framework nobody has implemented a control against has no honest
    // score. Returning 0 would read as "assessed and failing"; the dashboard
    // must say "not mapped" instead.
    expect(frameworkCompliancePercentage(0, 0)).toBeNull();
  });
});

describe("KPI achievement rate", () => {
  it("is the share of measured KPIs that met target", () => {
    expect(achievementRate(29, 9)).toBe(31);
    expect(achievementRate(4, 3)).toBe(75);
  });

  it("is null with nothing measured, never a flattering 100", () => {
    expect(achievementRate(0, 0)).toBeNull();
  });
});

describe("CAPA aging buckets", () => {
  it("covers every open CAPA exactly once", () => {
    const keys = CAPA_AGING_BUCKETS.map((bucket) => bucket.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("places a CAPA by how far past its due date it is", () => {
    expect(capaAgingBucket(daysFromNow(-120), now)).toBe("OVERDUE_90_PLUS");
    expect(capaAgingBucket(daysFromNow(-90), now)).toBe("OVERDUE_90_PLUS");
    expect(capaAgingBucket(daysFromNow(-75), now)).toBe("OVERDUE_61_90");
    expect(capaAgingBucket(daysFromNow(-45), now)).toBe("OVERDUE_31_60");
    expect(capaAgingBucket(daysFromNow(-10), now)).toBe("OVERDUE_1_30");
  });

  it("separates work that is merely upcoming from work that is late", () => {
    expect(capaAgingBucket(daysFromNow(0), now)).toBe("DUE_SOON");
    expect(capaAgingBucket(daysFromNow(20), now)).toBe("DUE_SOON");
    expect(capaAgingBucket(daysFromNow(200), now)).toBe("SCHEDULED");
  });

  it("does not invent a due date for a CAPA that has none", () => {
    expect(capaAgingBucket(null, now)).toBe("NO_DUE_DATE");
  });
});

describe("derived action queue", () => {
  const counts = {
    pendingEvidenceReview: 3,
    pendingKpiApprovals: 7,
    overdueCapas: 2,
    overdueGaps: 0,
    openGaps: 11,
    policiesOverdueForReview: 1,
  };

  it("drops empty buckets and orders the rest by size", () => {
    const queue = buildActionQueue(counts);
    expect(queue.map((item) => item.key)).toEqual([
      "gap-open",
      "kpi-approval",
      "evidence-review",
      "capa-overdue",
      "policy-review",
    ]);
    expect(queue.every((item) => item.count > 0)).toBe(true);
  });

  it("points every entry at a real register route", () => {
    for (const item of buildActionQueue(counts)) {
      expect(item.to.startsWith("/")).toBe(true);
      expect(item.description.length).toBeGreaterThan(0);
    }
  });

  it("treats a withheld section as absent rather than as zero work", () => {
    // `null` means the caller may not read that register. Counting it as 0
    // would assert "nothing to do", which is a claim the API never made.
    const queue = buildActionQueue({
      pendingEvidenceReview: null,
      pendingKpiApprovals: null,
      overdueCapas: null,
      overdueGaps: null,
      openGaps: null,
      policiesOverdueForReview: null,
    });
    expect(queue).toEqual([]);
  });
});


describe("CAPA aging drill-through windows", () => {
  /**
   * The CAPA register applies `dueFrom`/`dueTo` inclusively against a `date`
   * column, i.e. midnight UTC — mirrored here so the test exercises the same
   * comparison the database does.
   */
  const inWindow = (
    due: Date,
    window: { dueFrom?: string; dueTo?: string },
  ) =>
    (window.dueFrom === undefined ||
      due.getTime() >= Date.parse(`${window.dueFrom}T00:00:00.000Z`)) &&
    (window.dueTo === undefined ||
      due.getTime() <= Date.parse(`${window.dueTo}T00:00:00.000Z`));

  const dated = CAPA_AGING_BUCKETS.filter((bucket) => bucket.key !== "NO_DUE_DATE");

  for (const clock of [
    "2026-10-23T00:00:01.000Z",
    "2026-10-23T15:30:00.000Z",
    "2026-10-23T23:59:59.000Z",
  ]) {
    it(`opens exactly the CAPAs each band counted, at ${clock.slice(11, 19)}`, () => {
      const at = new Date(clock);
      const today = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate());
      // From 100 days overdue to 60 days away: every boundary between bands
      // (1, 31, 61, 90 overdue; today; 30 and 31 days out) is crossed.
      for (let offset = -60; offset <= 100; offset += 1) {
        const due = new Date(today - offset * DAY);
        const counted = capaAgingBucket(due, at);
        const opened = dated
          .filter((bucket) => inWindow(due, capaAgingBucketFilter(bucket.key, at)))
          .map((bucket) => bucket.key);
        // One band, and it is the band the bar counted. Two would double-count
        // a CAPA across drill-throughs; none would lose it.
        expect(opened, `${offset} days overdue`).toEqual([counted]);
      }
    });
  }

  it("expresses a band with no due date as its own flag, never a date window", () => {
    expect(capaAgingBucketFilter("NO_DUE_DATE", now)).toEqual({ noDueDate: true });
  });

  it("leaves the oldest band open-ended and the latest open-ended on the other side", () => {
    expect(capaAgingBucketFilter("OVERDUE_90_PLUS", now)).toEqual({ dueTo: "2026-03-17" });
    expect(capaAgingBucketFilter("SCHEDULED", now)).toEqual({ dueFrom: "2026-07-16" });
  });
});
