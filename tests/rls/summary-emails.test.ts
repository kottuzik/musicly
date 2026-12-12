import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database } from "@/types/database";
import { loadTestUsers, type TestUser } from "../test-users";

// Milestone 14: summary e-mails for admins. Nothing here sends: the tests call the pure parts
// (periods, recipients, counts, queueing) with the secret key, and test accounts end in ".test",
// which the real recipient list in Vault never contains, so the scheduled dispatcher cancels any
// row a test leaves behind before it could be posted.
const users = loadTestUsers();
const url = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!;
const PREFIX = `rls-sum-${Date.now()}`;
const TEST_LESSON_TYPE = "תחום בדיקה";

type Client = SupabaseClient<Database>;

function newClient(apiKey = key): Client {
  return createClient<Database>(url, apiKey, { auth: { autoRefreshToken: false, persistSession: false } });
}

async function signedIn(user: TestUser) {
  const client = newClient();
  const { error } = await client.auth.signInWithPassword({ email: user.email, password: user.password });
  if (error) throw error;
  return client;
}

const nullable = <T,>(v: T | null) => v as unknown as T;
const n = (v: unknown) => Number(v);

// An isolated week far in the past, so other Development data does not change the deltas.
const WEEK_FROM = "2021-02-07";
const WEEK_TO = "2021-02-13";

describe.skipIf(!users)("Summary e-mails (Development)", () => {
  let service: Client;
  let admin: Client;
  let admin2: Client;
  let teacher: Client;
  let teacherId = "";
  let teacher2Id = "";
  let lessonTypeId = "";
  const studentIds: string[] = [];
  const lessonIds: string[] = [];
  const testUserIds = () => [users!.admin.id, users!.admin2.id, users!.adminInactive.id, users!.teacher.id];

  const period = async (kind: string, today: string, days: number | null = null) => {
    const { data, error } = await service.rpc("summary_period", { p_kind: kind, p_today: today, p_days: nullable(days) });
    if (error) throw error;
    return data![0];
  };

  const due = async (at: string, allowed: string | null = users!.admin.email) => {
    const { data, error } = await service.rpc("scheduled_summary_due_admins", { p_now: at, p_allowed: nullable(allowed) });
    if (error) throw error;
    return (data ?? []).filter((r) => testUserIds().includes(r.user_id));
  };

  const savePrefs = (client: Client, p: { enabled?: boolean; frequency?: string; weekday?: number; monthDay?: number; hour?: number }) =>
    client.rpc("save_summary_preferences", {
      p_enabled: p.enabled ?? true, p_frequency: p.frequency ?? "weekly", p_weekday: p.weekday ?? 0,
      p_month_day: p.monthDay ?? 1, p_hour: p.hour ?? 8,
    });

  async function insertLesson(date: string, time: string, opts: { status?: "scheduled" | "cancelled" | "closed_day"; teacher?: string; attendance?: "held" | "student_absent" } = {}) {
    const start = new Date(`${date}T${time}:00+02:00`).toISOString();
    const { data, error } = await service
      .from("lessons")
      .insert({
        occurrence_date: date,
        student_id: studentIds[lessonIds.length % studentIds.length],
        lesson_type_id: lessonTypeId,
        teacher_id: opts.teacher ?? teacherId,
        start_at: start,
        end_at: new Date(new Date(start).getTime() + 45 * 60_000).toISOString(),
        location: "school",
        status: opts.status ?? "scheduled",
      })
      .select("id")
      .single();
    if (error) throw error;
    lessonIds.push(data.id);
    if (opts.attendance) {
      const { error: aError } = await service.from("attendance").insert({ lesson_id: data.id, status: opts.attendance });
      if (aError) throw aError;
    }
    return data.id;
  }

  beforeAll(async () => {
    service = newClient(process.env.SUPABASE_SECRET_KEY!);
    [admin, admin2, teacher] = await Promise.all([signedIn(users!.admin), signedIn(users!.admin2), signedIn(users!.teacher)]);
    teacherId = (await service.from("teachers").select("id").eq("profile_id", users!.teacher.id).single()).data!.id;
    teacher2Id = (await service.from("teachers").select("id").eq("profile_id", users!.teacher2.id).single()).data!.id;
    lessonTypeId = (await service.from("lesson_types").select("id").eq("name", TEST_LESSON_TYPE).single()).data!.id;
    for (const k of ["a", "b"]) {
      const { data, error } = await service.from("students").insert({ full_name: `${PREFIX} ${k}`, birth_date: "2010-01-01" }).select("id").single();
      if (error) throw error;
      studentIds.push(data.id);
    }
    await service.from("summary_sends").delete().in("user_id", testUserIds());
    await service.from("summary_preferences").delete().in("user_id", testUserIds());
  });

  afterAll(async () => {
    if (!service) return;
    await service.from("summary_sends").delete().in("user_id", testUserIds());
    await service.from("summary_preferences").delete().in("user_id", testUserIds());
    if (lessonIds.length) {
      await service.from("attendance").delete().in("lesson_id", lessonIds);
      await service.from("audit_events").delete().in("entity_id", lessonIds);
      await service.from("lessons").delete().in("id", lessonIds);
    }
    if (studentIds.length) await service.from("students").delete().in("id", studentIds);
  });

  describe("periods", () => {
    it("weekly covers the 7 full days before the send day", async () => {
      expect(await period("week", "2026-12-06")).toEqual({ period_start: "2026-11-29", period_end: "2026-12-05", label: "29/11–05/12" });
    });

    it("monthly is the whole previous calendar month, whatever the day, and crosses the year", async () => {
      expect(await period("month", "2026-12-15")).toEqual({ period_start: "2026-11-01", period_end: "2026-11-30", label: "נובמבר 2026" });
      expect(await period("month", "2027-01-01")).toEqual({ period_start: "2026-12-01", period_end: "2026-12-31", label: "דצמבר 2026" });
    });

    it("a number of days ends yesterday; 1 day is yesterday; out of range is refused", async () => {
      expect(await period("days", "2026-12-10", 30)).toMatchObject({ period_start: "2026-11-10", period_end: "2026-12-09" });
      expect(await period("days", "2026-12-10", 1)).toMatchObject({ period_start: "2026-12-09", period_end: "2026-12-09" });
      expect(await period("days", "2027-01-03", 10)).toMatchObject({ label: "24/12/2026–02/01/2027" });
      for (const days of [0, 366]) {
        const { error } = await service.rpc("summary_period", { p_kind: "days", p_today: "2026-12-10", p_days: days });
        expect(error?.message).toBe("invalid_input");
      }
    });
  });

  describe("allowed recipients", () => {
    it("is closed when not set, a list matches exactly (any case), and * allows everyone", async () => {
      const check = async (email: string, allowed: string | null) =>
        (await service.rpc("summary_recipient_allowed", { p_email: email, p_allowed: nullable(allowed) })).data;
      expect(await check("a@x.com", null)).toBe(false);
      expect(await check("a@x.com", "")).toBe(false);
      expect(await check("A@X.com", " b@x.com , a@x.com ")).toBe(true);
      expect(await check("c@x.com", "b@x.com,a@x.com")).toBe(false);
      expect(await check("anyone@x.com", "*")).toBe(true);
    });
  });

  describe("numbers", () => {
    it("lesson counts are the reports' counts: cancelled (even after 'held') and closed days are not held", async () => {
      const base = (await service.rpc("summary_counts", { p_from: WEEK_FROM, p_to: WEEK_TO })).data as Record<string, unknown>;
      await insertLesson("2021-02-07", "09:00", { attendance: "held" });
      await insertLesson("2021-02-07", "10:00", { attendance: "held" });
      await insertLesson("2021-02-08", "09:00", { attendance: "student_absent" });
      await insertLesson("2021-02-08", "10:00"); // ended, not reported
      await insertLesson("2021-02-09", "09:00", { status: "cancelled", attendance: "held" }); // cancelled after "held"
      await insertLesson("2021-02-09", "10:00", { status: "cancelled", teacher: teacher2Id });
      await insertLesson("2021-02-10", "09:00", { status: "cancelled", teacher: teacher2Id });
      await insertLesson("2021-02-10", "10:00", { status: "closed_day" });
      await insertLesson("2021-02-14", "09:00", { attendance: "held" }); // the day after the period

      const { data, error } = await service.rpc("summary_counts", { p_from: WEEK_FROM, p_to: WEEK_TO });
      expect(error).toBeNull();
      const c = data as Record<string, unknown>;
      expect(n(c.held) - n(base.held)).toBe(2);
      expect(n(c.unreported) - n(base.unreported)).toBe(1);
      expect(n(c.cancelled) - n(base.cancelled)).toBe(3);
      expect(n(c.total) - n(base.total)).toBe(7); // 4 not cancelled + 3 cancelled; the closed day is left out

      // Same numbers as the reports screen for the same period.
      const { data: report } = await admin.rpc("report_lessons_summary", {
        p_from: WEEK_FROM, p_to: WEEK_TO, p_teacher_id: nullable<string>(null), p_group: "total",
      });
      const t = report![0];
      expect(n(c.held)).toBe(n(t.held));
      expect(n(c.unreported)).toBe(n(t.unreported));
      expect(n(c.cancelled)).toBe(n(t.cancelled));
      expect(n(c.total)).toBe(n(t.scheduled_total) + n(t.cancelled));
      expect(c.cancel_rate).toBe(Math.round((100 * n(t.cancelled)) / (n(t.scheduled_total) + n(t.cancelled))));

      // Cancellations per teacher: only teachers with cancellations, highest first.
      const byTeacher = c.cancellations_by_teacher as { name: string; count: number }[];
      expect(byTeacher.every((r) => r.count > 0)).toBe(true);
      expect([...byTeacher].sort((a, b) => b.count - a.count)).toEqual(byTeacher);
      const { data: perTeacher } = await admin.rpc("report_lessons_summary", {
        p_from: WEEK_FROM, p_to: WEEK_TO, p_teacher_id: nullable<string>(null), p_group: "teacher",
      });
      for (const row of perTeacher!.filter((r) => n(r.cancelled) > 0)) {
        expect(byTeacher.find((r) => r.name === row.group_name)?.count).toBe(n(row.cancelled));
      }
    });

    it("open requests and lessons needing attention match a direct count", async () => {
      const { data } = await service.rpc("summary_counts", { p_from: WEEK_FROM, p_to: WEEK_TO });
      const c = data as { open_requests: Record<string, number>; attention: number };
      const count = async (table: "availability_requests" | "lesson_change_requests" | "exception_booking_requests") =>
        (await service.from(table).select("id", { count: "exact", head: true }).eq("status", "pending")).count;
      expect(c.open_requests.availability).toBe(await count("availability_requests"));
      expect(c.open_requests.changes).toBe(await count("lesson_change_requests"));
      expect(c.open_requests.booking).toBe(await count("exception_booking_requests"));
      const { count: attention } = await service
        .from("lessons")
        .select("id", { count: "exact", head: true })
        .eq("requires_attention", true)
        .eq("status", "scheduled")
        .gt("start_at", new Date().toISOString());
      expect(c.attention).toBe(attention);
    });

    it("a period without lessons gives zeros, no rate and an empty list", async () => {
      const { data, error } = await service.rpc("summary_counts", { p_from: "2000-01-01", p_to: "2000-01-07" });
      expect(error).toBeNull();
      expect(data).toMatchObject({ held: 0, unreported: 0, cancelled: 0, total: 0, cancel_rate: null, cancellations_by_teacher: [] });
    });
  });

  describe("who is due", () => {
    it("is off by default: an admin without a saved preference is never due", async () => {
      expect(await due("2026-12-06T08:30:00+02:00", "*")).toEqual([]);
    });

    it("weekly: due on the chosen day and hour only", async () => {
      expect((await savePrefs(admin, { frequency: "weekly", weekday: 0, hour: 8 })).error).toBeNull();
      expect(await due("2026-12-06T08:30:00+02:00")).toEqual([{ user_id: users!.admin.id, kind: "weekly" }]); // Sunday 08:30
      expect(await due("2026-12-06T09:30:00+02:00")).toEqual([]);
      expect(await due("2026-12-07T08:30:00+02:00")).toEqual([]); // Monday
    });

    it("monthly: the chosen day, or the month's last day when the month is shorter", async () => {
      expect((await savePrefs(admin, { frequency: "monthly", weekday: 0, monthDay: 31, hour: 8 })).error).toBeNull();
      expect(await due("2027-02-28T08:10:00+02:00")).toHaveLength(1);
      expect(await due("2028-02-28T08:10:00+02:00")).toEqual([]); // leap year: the 29th is the last day
      expect(await due("2028-02-29T08:10:00+02:00")).toEqual([{ user_id: users!.admin.id, kind: "monthly" }]);
      expect(await due("2027-04-30T08:10:00+03:00")).toHaveLength(1);
      expect(await due("2026-12-31T08:10:00+02:00")).toHaveLength(1);
      expect(await due("2026-12-30T08:10:00+02:00")).toEqual([]);
      // A monthly admin is not due on the weekday saved for the weekly choice (Sunday).
      expect(await due("2026-12-06T08:30:00+02:00")).toEqual([]);

      expect((await savePrefs(admin, { frequency: "monthly", monthDay: 15, hour: 8 })).error).toBeNull();
      expect(await due("2026-12-15T08:00:00+02:00")).toHaveLength(1);
      expect(await due("2026-12-16T08:00:00+02:00")).toEqual([]);
    });

    it("only active admins who turned it on and whose address is allowed", async () => {
      expect((await savePrefs(admin, { frequency: "weekly", weekday: 0, hour: 8 })).error).toBeNull();
      expect((await savePrefs(admin2, { enabled: false, frequency: "weekly", weekday: 0, hour: 8 })).error).toBeNull();
      // Rows the admins themselves could not save: an inactive admin and a teacher.
      await service.from("summary_preferences").upsert([
        { user_id: users!.adminInactive.id, enabled: true, frequency: "weekly", weekday: 0, hour: 8 },
        { user_id: users!.teacher.id, enabled: true, frequency: "weekly", weekday: 0, hour: 8 },
      ]);
      const sunday = "2026-12-06T08:30:00+02:00";
      const everyone = [users!.admin.email, users!.admin2.email, users!.adminInactive.email, users!.teacher.email].join(",");
      expect(await due(sunday, everyone)).toEqual([{ user_id: users!.admin.id, kind: "weekly" }]);
      expect(await due(sunday, users!.admin2.email)).toEqual([]); // admin's address is not on the list
      expect(await due(sunday, null)).toEqual([]); // not configured: nobody
    });
  });

  describe("queue", () => {
    it("queues one row per admin and period, however often it runs in that hour", async () => {
      expect((await savePrefs(admin, { frequency: "weekly", weekday: 0, hour: 8 })).error).toBeNull();
      const run = (at: string) => service.rpc("enqueue_due_summaries", { p_now: at, p_allowed: users!.admin.email });
      expect((await run("2026-12-06T08:05:00+02:00")).data).toBe(1);
      expect((await run("2026-12-06T08:35:00+02:00")).data).toBe(0);
      expect((await run("2026-12-06T10:05:00+02:00")).data).toBe(0); // not due at another hour
      const { data: rows } = await service.from("summary_sends").select("*").eq("user_id", users!.admin.id).eq("kind", "weekly");
      expect(rows).toHaveLength(1);
      expect(rows![0]).toMatchObject({ period_kind: "week", period_start: "2026-11-29", period_end: "2026-12-05", status: "pending" });
    });

    it("drops rows that must not go out: turned off, no longer an admin, or too late", async () => {
      await service.from("summary_sends").delete().in("user_id", testUserIds());
      const old = new Date(Date.now() - 13 * 3_600_000).toISOString();
      const now = new Date().toISOString();
      const { data: inserted, error } = await service
        .from("summary_sends")
        .insert([
          { user_id: users!.admin.id, kind: "weekly", period_kind: "week", period_start: "2026-01-01", period_end: "2026-01-07", due_at: old },
          { user_id: users!.admin2.id, kind: "weekly", period_kind: "week", period_start: "2026-01-01", period_end: "2026-01-07", due_at: now },
          { user_id: users!.teacher.id, kind: "on_demand", period_kind: "days", period_start: "2026-01-01", period_end: "2026-01-07", due_at: now },
          { user_id: users!.admin.id, kind: "on_demand", period_kind: "days", period_start: "2026-01-01", period_end: "2026-01-07", due_at: now },
        ])
        .select("id, user_id, kind");
      expect(error).toBeNull();
      // admin2 turned it off (previous test); the teacher is not an admin; admin's weekly row is 13 hours late.
      expect((await service.rpc("summary_housekeeping", { p_allowed: "*" })).error).toBeNull();
      const { data: rows } = await service.from("summary_sends").select("id, status").in("id", inserted!.map((r) => r.id));
      const status = (i: number) => rows!.find((r) => r.id === inserted![i].id)?.status;
      expect([status(0), status(1), status(2), status(3)]).toEqual(["expired", "cancelled", "cancelled", "pending"]);
    });
  });

  describe("send me a summary now", () => {
    it("checks the period, the hourly limit and the allowed address, and never queues a refused request", async () => {
      await service.from("summary_sends").delete().in("user_id", testUserIds());
      const ask = (client: Client, kind: string, days: number | null = null) =>
        client.rpc("request_summary_now", { p_period_kind: kind, p_days: nullable(days) });

      expect((await ask(teacher, "week")).error?.message).toBe("not_allowed");
      expect((await ask(admin, "days", 0)).error?.message).toBe("invalid_input");
      expect((await ask(admin, "days", 366)).error?.message).toBe("invalid_input");
      expect((await ask(admin, "year")).error?.message).toBe("invalid_input");

      // Test addresses (".test") are never on the Development list, so nothing is sent.
      const refused = (await ask(admin, "month")).error?.message;
      expect(["recipient_not_allowed", "not_configured"]).toContain(refused);
      expect((await service.from("summary_sends").select("id").eq("user_id", users!.admin.id)).data).toEqual([]);

      // After 20 in the last hour, another is refused before anything else.
      await service.from("summary_sends").insert(
        Array.from({ length: 20 }, () => ({
          user_id: users!.admin.id, kind: "on_demand", period_kind: "week", period_start: "2026-01-01", period_end: "2026-01-07", status: "sent",
        })),
      );
      expect((await ask(admin, "week")).error?.message).toBe("rate_limited");
    });
  });

  describe("permissions", () => {
    it("signed-in users cannot read the queue or run the internal functions", async () => {
      for (const client of [admin, teacher]) {
        expect((await client.from("summary_sends").select("id").limit(1)).data ?? []).toEqual([]);
        expect((await client.from("summary_sends").insert({
          user_id: users!.admin.id, kind: "on_demand", period_kind: "week", period_start: "2026-01-01", period_end: "2026-01-07",
        })).error).not.toBeNull();
        expect((await client.rpc("summary_counts", { p_from: WEEK_FROM, p_to: WEEK_TO })).error).not.toBeNull();
        expect((await client.rpc("scheduled_summary_due_admins", { p_now: new Date().toISOString(), p_allowed: "*" })).error).not.toBeNull();
        expect((await client.rpc("enqueue_due_summaries", { p_now: new Date().toISOString(), p_allowed: "*" })).error).not.toBeNull();
        expect((await client.rpc("summary_housekeeping", { p_allowed: "*" })).error).not.toBeNull();
        expect((await client.rpc("dispatch_scheduled_summaries")).error).not.toBeNull();
      }
      expect((await newClient().rpc("request_summary_now", { p_period_kind: "week", p_days: nullable<number>(null) })).error).not.toBeNull();
    });

    it("an admin saves and reads only their own preference; teachers cannot save; bad values are refused", async () => {
      expect((await savePrefs(admin, { frequency: "monthly", monthDay: 31, hour: 22 })).error).toBeNull();
      const { data: own } = await admin.from("summary_preferences").select("*");
      expect(own).toHaveLength(1);
      expect(own![0]).toMatchObject({ user_id: users!.admin.id, enabled: true, frequency: "monthly", month_day: 31, hour: 22 });
      expect((await admin.from("summary_preferences").update({ hour: 9 }).eq("user_id", users!.admin.id).select()).data ?? []).toEqual([]);
      expect((await admin.from("summary_preferences").insert({ user_id: users!.admin2.id })).error).not.toBeNull();

      expect((await savePrefs(teacher, {})).error?.message).toBe("not_allowed");
      for (const bad of [{ frequency: "daily" }, { weekday: 7 }, { monthDay: 0 }, { monthDay: 32 }, { hour: 5 }, { hour: 23 }]) {
        expect((await savePrefs(admin, bad)).error?.message).toBe("invalid_input");
      }
    });
  });
});
