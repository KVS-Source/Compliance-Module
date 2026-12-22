import { describe, it, expect } from "vitest";
import { calculateMonthly } from "../src/modules/kpis/monthly.js";
describe("Monthly source formulas", () => {
  it("distinguishes percent, per-thousand, average, and direct counts", () => {
    expect(calculateMonthly("PERCENT", "2", "8").toString()).toBe("25");
    expect(calculateMonthly("PER_1000", "3", "200").toString()).toBe("15");
    expect(calculateMonthly("AVERAGE", "27.5", "3").toString()).toBe(
      "9.166667",
    );
    expect(calculateMonthly("COUNT", "0", null).toString()).toBe("0");
  });
  it("rejects malformed values, zero divisors and fractional counts", () => {
    for (const input of [
      "0",
      "-3",
      "0.0000",
      "",
      "NaN",
      "1e4",
      "0.12345",
      null,
    ])
      expect(() => calculateMonthly("PERCENT", "3", input)).toThrow();
    expect(() => calculateMonthly("COUNT", "2.3", null)).toThrow();
    expect(() => calculateMonthly("COUNT", "3", "1")).toThrow();
  });
});
