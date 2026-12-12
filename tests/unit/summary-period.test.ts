import { describe, expect, it } from "vitest";
import { scheduleSentence, summaryPeriod } from "@/lib/time/summary";
import { summaryNowSchema, summaryPreferencesSchema } from "@/lib/validation/notifications";

// Same examples as the database test of public.summary_period, so the screen shows what is sent.
describe("summary periods (Milestone 14)", () => {
  it("week, month (across the year) and a number of days, ending yesterday", () => {
    expect(summaryPeriod("week", "2026-12-06")).toEqual({ from: "2026-11-29", to: "2026-12-05", label: "29/11–05/12" });
    expect(summaryPeriod("month", "2026-12-15")).toEqual({ from: "2026-11-01", to: "2026-11-30", label: "נובמבר 2026" });
    expect(summaryPeriod("month", "2027-01-01")).toEqual({ from: "2026-12-01", to: "2026-12-31", label: "דצמבר 2026" });
    expect(summaryPeriod("month", "2028-03-10")).toMatchObject({ from: "2028-02-01", to: "2028-02-29" });
    expect(summaryPeriod("days", "2026-12-10", 30)).toMatchObject({ from: "2026-11-10", to: "2026-12-09" });
    expect(summaryPeriod("days", "2026-12-10", 1)).toMatchObject({ from: "2026-12-09", to: "2026-12-09" });
    expect(summaryPeriod("days", "2027-01-03", 10).label).toBe("24/12/2026–02/01/2027");
  });

  it("describes the automatic schedule in one sentence", () => {
    expect(scheduleSentence({ frequency: "weekly", weekday: 0, monthDay: 1, hour: 8 })).toBe("כל יום ראשון ב־08:00: סיכום של 7 הימים שלפני.");
    expect(scheduleSentence({ frequency: "monthly", weekday: 0, monthDay: 31, hour: 22 })).toBe("ב־31 בכל חודש ב־22:00: סיכום של החודש הקודם.");
  });

  it("validates the forms", () => {
    const prefs = (over: Record<string, unknown>) =>
      summaryPreferencesSchema.safeParse({ enabled: true, frequency: "weekly", weekday: "0", monthDay: "1", hour: "8", ...over }).success;
    expect(prefs({})).toBe(true);
    for (const bad of [{ frequency: "daily" }, { weekday: "7" }, { monthDay: "0" }, { monthDay: "32" }, { hour: "5" }, { hour: "23" }]) {
      expect(prefs(bad)).toBe(false);
    }
    const now = (period: string, days = "") => summaryNowSchema.safeParse({ period, days });
    expect(now("month").data).toEqual({ period: "month", days: null });
    expect(now("days", "30").data).toEqual({ period: "days", days: 30 });
    for (const days of ["0", "366", "abc", "", "2.5"]) expect(now("days", days).success).toBe(false);
    expect(now("year").success).toBe(false);
  });
});
