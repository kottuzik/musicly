import { z } from "zod";

export const channelSchema = z.object({
  channel: z.enum(["in_app", "in_app_email"], { error: "יש לבחור ערוץ התראות" }),
});

export const notificationIdsSchema = z.object({
  ids: z.array(z.uuid()).min(1).max(100),
});

export const lessonReminderSchema = z.object({
  lessonId: z.uuid(),
  mode: z.enum(["default", "off", "custom"], { error: "יש לבחור אפשרות" }),
});

// Summary e-mails (Milestone 14). Form values arrive as strings.
const int = (min: number, max: number, message: string) =>
  z.coerce.number({ error: message }).int({ error: message }).min(min, { error: message }).max(max, { error: message });

export const summaryPreferencesSchema = z.object({
  enabled: z.boolean(),
  frequency: z.enum(["weekly", "monthly"], { error: "יש לבחור תדירות" }),
  weekday: int(0, 6, "יש לבחור יום בשבוע"),
  monthDay: int(1, 31, "יש לבחור יום בחודש"),
  hour: int(6, 22, "יש לבחור שעה"),
});

export const summaryNowSchema = z
  .object({
    period: z.enum(["week", "month", "days"], { error: "יש לבחור תקופה" }),
    days: z.string(),
  })
  .transform((v, ctx) => {
    if (v.period !== "days") return { period: v.period, days: null };
    const days = Number(v.days);
    if (!/^\d+$/.test(v.days.trim()) || days < 1 || days > 365) {
      ctx.addIssue({ code: "custom", path: ["days"], message: "יש להזין מספר ימים בין 1 ל־365" });
      return z.NEVER;
    }
    return { period: v.period, days };
  });
