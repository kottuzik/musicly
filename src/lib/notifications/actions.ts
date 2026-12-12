"use server";

import { revalidatePath } from "next/cache";
import type { ActionState } from "@/lib/actions";
import { ADMIN_ROLES } from "@/lib/auth/roles";
import { requireProfile, requireRole, requireTeaching } from "@/lib/auth/session";
import { dbErrorMessage } from "@/lib/errors";
import { createClient } from "@/lib/supabase/server";
import { fieldErrors } from "@/lib/validation/auth";
import {
  channelSchema,
  lessonReminderSchema,
  notificationIdsSchema,
  summaryNowSchema,
  summaryPreferencesSchema,
} from "@/lib/validation/notifications";
import { loadLessonReminder, loadReminderSettings } from "./queries";
import { buildOffsets } from "./reminders";

// Notifications are only ever marked read or archived; nothing here deletes one. The database
// functions act on the signed-in user's own rows.

function revalidateNotifications() {
  revalidatePath("/", "layout");
}

export async function markNotificationsRead(ids: string[]): Promise<ActionState> {
  await requireProfile();
  const parsed = notificationIdsSchema.safeParse({ ids });
  if (!parsed.success) return { error: dbErrorMessage(null) };
  const supabase = await createClient();
  const { error } = await supabase.rpc("mark_notifications_read", { p_ids: parsed.data.ids });
  if (error) return { error: dbErrorMessage(error) };
  revalidateNotifications();
  return { ok: true };
}

export async function markAllNotificationsRead(): Promise<ActionState> {
  await requireProfile();
  const supabase = await createClient();
  const { error } = await supabase.rpc("mark_all_notifications_read");
  if (error) return { error: dbErrorMessage(error) };
  revalidateNotifications();
  return { ok: true };
}

export async function archiveNotifications(ids: string[]): Promise<ActionState> {
  await requireProfile();
  const parsed = notificationIdsSchema.safeParse({ ids });
  if (!parsed.success) return { error: dbErrorMessage(null) };
  const supabase = await createClient();
  const { error } = await supabase.rpc("archive_notifications", { p_ids: parsed.data.ids });
  if (error) return { error: dbErrorMessage(error) };
  revalidateNotifications();
  return { ok: true };
}

// Archives every waiting notification of one tab, on all pages (not only the one on screen).
export async function archiveAllNotifications(tab: "activity" | "system"): Promise<ActionState> {
  await requireProfile();
  if (tab !== "activity" && tab !== "system") return { error: dbErrorMessage(null) };
  const supabase = await createClient();
  const { error } = await supabase.rpc("archive_all_notifications", { p_tab: tab });
  if (error) return { error: dbErrorMessage(error) };
  revalidateNotifications();
  return { ok: true };
}

export async function unarchiveNotifications(ids: string[]): Promise<ActionState> {
  await requireProfile();
  const parsed = notificationIdsSchema.safeParse({ ids });
  if (!parsed.success) return { error: dbErrorMessage(null) };
  const supabase = await createClient();
  const { error } = await supabase.rpc("unarchive_notifications", { p_ids: parsed.data.ids });
  if (error) return { error: dbErrorMessage(error) };
  revalidateNotifications();
  return { ok: true };
}

export async function saveNotificationChannel(_prev: ActionState, formData: FormData): Promise<ActionState> {
  await requireProfile();
  const parsed = channelSchema.safeParse({ channel: String(formData.get("channel") ?? "") });
  if (!parsed.success) return { fieldErrors: fieldErrors(parsed.error) };
  const supabase = await createClient();
  const { error } = await supabase.rpc("set_notification_channel", { p_channel: parsed.data.channel });
  if (error) return { error: dbErrorMessage(error) };
  revalidatePath("/profile");
  return { ok: true, success: "ההעדפה נשמרה." };
}

function offsetsFrom(formData: FormData) {
  return buildOffsets(
    formData.getAll("preset").map(String),
    String(formData.get("customAmount") ?? ""),
    String(formData.get("customUnit") ?? "minutes"),
  );
}

export async function saveReminderPreferences(_prev: ActionState, formData: FormData): Promise<ActionState> {
  await requireTeaching();
  const enabled = formData.get("enabled") === "on";
  const { offsets, error: offsetsError } = offsetsFrom(formData);
  if (offsetsError) return { fieldErrors: { customAmount: offsetsError } };
  if (enabled && offsets.length === 0) {
    return { fieldErrors: { preset: "כדי להפעיל תזכורות יש לבחור לפחות מועד אחד." } };
  }

  const supabase = await createClient();
  const { error } = await supabase.rpc("save_reminder_preferences", { p_enabled: enabled, p_offsets: offsets });
  if (error) return { error: dbErrorMessage(error) };
  revalidatePath("/profile");
  return { ok: true, success: "העדפות התזכורות נשמרו." };
}

// What the lesson's reminder dialog shows: this lesson's own setting (if any) and the general one.
export async function getLessonReminder(lessonId: string) {
  await requireTeaching();
  const supabase = await createClient();
  const [override, general] = await Promise.all([loadLessonReminder(supabase, lessonId), loadReminderSettings(supabase)]);
  return { override, general };
}

export async function saveLessonReminder(_prev: ActionState, formData: FormData): Promise<ActionState> {
  await requireTeaching();
  const parsed = lessonReminderSchema.safeParse({
    lessonId: String(formData.get("lessonId") ?? ""),
    mode: String(formData.get("mode") ?? ""),
  });
  if (!parsed.success) return { fieldErrors: fieldErrors(parsed.error) };

  let offsets: number[] = [];
  if (parsed.data.mode === "custom") {
    const built = offsetsFrom(formData);
    if (built.error) return { fieldErrors: { customAmount: built.error } };
    if (built.offsets.length === 0) return { fieldErrors: { preset: "יש לבחור לפחות מועד אחד." } };
    offsets = built.offsets;
  }

  const supabase = await createClient();
  const { error } = await supabase.rpc("set_lesson_reminder", {
    p_lesson: parsed.data.lessonId,
    p_mode: parsed.data.mode,
    p_offsets: offsets,
  });
  if (error) return { error: dbErrorMessage(error) };
  revalidatePath("/teacher/calendar");
  return { ok: true, success: "התזכורת לשיעור נשמרה." };
}

// Summary e-mails (Milestone 14): the automatic summary preference, admins only.
export async function saveSummaryPreferences(_prev: ActionState, formData: FormData): Promise<ActionState> {
  await requireRole(ADMIN_ROLES);
  const parsed = summaryPreferencesSchema.safeParse({
    enabled: formData.get("enabled") === "on",
    frequency: String(formData.get("frequency") ?? ""),
    weekday: String(formData.get("weekday") ?? ""),
    monthDay: String(formData.get("monthDay") ?? ""),
    hour: String(formData.get("hour") ?? ""),
  });
  if (!parsed.success) return { fieldErrors: fieldErrors(parsed.error) };
  const p = parsed.data;
  const supabase = await createClient();
  const { error } = await supabase.rpc("save_summary_preferences", {
    p_enabled: p.enabled, p_frequency: p.frequency, p_weekday: p.weekday, p_month_day: p.monthDay, p_hour: p.hour,
  });
  if (error) return { error: dbErrorMessage(error) };
  revalidatePath("/profile");
  return {
    ok: true,
    success: p.enabled ? "ההעדפה נשמרה. הסיכום האוטומטי מופעל." : "ההעדפה נשמרה. הסיכום האוטומטי כבוי.",
  };
}

// "Send me a summary now": the database checks the role, the period, the hourly limit and the
// allowed address, and sends only to the signed-in admin.
export async function sendSummaryNow(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const profile = await requireRole(ADMIN_ROLES);
  const parsed = summaryNowSchema.safeParse({
    period: String(formData.get("period") ?? ""),
    days: String(formData.get("days") ?? ""),
  });
  if (!parsed.success) return { fieldErrors: fieldErrors(parsed.error) };
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("request_summary_now", {
    p_period_kind: parsed.data.period,
    p_days: parsed.data.days as unknown as number,
  });
  if (error) return { error: dbErrorMessage(error) };
  const label = (data as { label?: string } | null)?.label ?? "";
  // Dates and the address are left-to-right: isolate them so the Hebrew sentence keeps their order.
  const ltr = (text: string) => `\u2066${text}\u2069`;
  return { ok: true, success: `הסיכום (${ltr(label)}) נשלח לכתובת ${ltr(profile.email)} ויגיע תוך דקה או שתיים.` };
}
