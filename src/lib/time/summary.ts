// Summary e-mail periods (Milestone 14). Same rules as public.summary_period in the database, so
// the range shown on screen is the range that is sent. Dates are school dates ("YYYY-MM-DD").
import { WEEKDAY_LABELS, addDays } from "./weekdays";

export type SummaryPeriodKind = "week" | "month" | "days";
export type SummaryFrequency = "weekly" | "monthly";

export type SummaryPreferences = {
  enabled: boolean;
  frequency: SummaryFrequency;
  weekday: number;
  monthDay: number;
  hour: number;
};

export const SUMMARY_DEFAULTS: SummaryPreferences = { enabled: false, frequency: "weekly", weekday: 0, monthDay: 1, hour: 8 };

export const MONTH_LABELS = [
  "ינואר", "פברואר", "מרץ", "אפריל", "מאי", "יוני", "יולי", "אוגוסט", "ספטמבר", "אוקטובר", "נובמבר", "דצמבר",
] as const;

// Hours a summary may be sent at: 06:00–22:00.
export const SUMMARY_HOURS = Array.from({ length: 17 }, (_, i) => i + 6);
export const MAX_SUMMARY_DAYS = 365;

export const hourLabel = (hour: number) => `${String(hour).padStart(2, "0")}:00`;
const ddmm = (date: string) => `${date.slice(8, 10)}/${date.slice(5, 7)}`;
const ddmmyyyy = (date: string) => `${ddmm(date)}/${date.slice(0, 4)}`;

export function summaryPeriod(kind: SummaryPeriodKind, today: string, days = 7): { from: string; to: string; label: string } {
  if (kind === "month") {
    const [y, m] = today.split("-").map(Number);
    const prevYear = m === 1 ? y - 1 : y;
    const prevMonth = m === 1 ? 12 : m - 1;
    const from = `${prevYear}-${String(prevMonth).padStart(2, "0")}-01`;
    const to = addDays(`${today.slice(0, 7)}-01`, -1);
    return { from, to, label: `${MONTH_LABELS[prevMonth - 1]} ${prevYear}` };
  }
  const span = kind === "week" ? 7 : days;
  const from = addDays(today, -span);
  const to = addDays(today, -1);
  const label = from.slice(0, 4) === to.slice(0, 4) ? `${ddmm(from)}–${ddmm(to)}` : `${ddmmyyyy(from)}–${ddmmyyyy(to)}`;
  return { from, to, label };
}

// "כל יום ראשון ב־08:00: סיכום של 7 הימים שלפני" / "ב־1 בכל חודש ב־08:00: סיכום של החודש הקודם".
export function scheduleSentence(p: Pick<SummaryPreferences, "frequency" | "weekday" | "monthDay" | "hour">): string {
  const at = hourLabel(p.hour);
  return p.frequency === "weekly"
    ? `כל יום ${WEEKDAY_LABELS[p.weekday]} ב־${at}: סיכום של 7 הימים שלפני.`
    : `ב־${p.monthDay} בכל חודש ב־${at}: סיכום של החודש הקודם.`;
}
