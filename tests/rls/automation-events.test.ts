import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database } from "@/types/database";
import { loadTestUsers, type TestUser } from "../test-users";

// Milestone 13: the Telegram alert queue (automation_events). Test accounts end in ".test", so
// their events are queued and then skipped by the dispatcher; nothing here reaches Telegram.
const users = loadTestUsers();
const url = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!;
const PREFIX = `rls-auto-${Date.now()}`;
const TEST_LESSON_TYPE = "תחום בדיקה";
const STUDENT_PHONE = "0507654321";
const SECRET_REASON = `${PREFIX} סיבה פרטית`;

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

const schoolDate = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jerusalem" }).format(d);
const minutesFromNow = (m: number) => new Date(Date.now() + m * 60_000);
const nullable = (v: string | null) => v as unknown as string;

describe.skipIf(!users)("Telegram alert queue (Development)", () => {
  let service: Client;
  let admin: Client;
  let teacher: Client;
  let teacherId = "";
  let lessonTypeId = "";
  let studentId = "";
  const studentName = `${PREFIX} תלמידה`;
  const lessonIds: string[] = [];
  const availabilityIds: string[] = [];
  const changeIds: string[] = [];
  const exceptionIds: string[] = [];
  const extraKeys: string[] = [];

  const eventsFor = async (dedupe: string) =>
    (await service.from("automation_events").select("*").like("dedupe_key", dedupe)).data ?? [];

  async function insertLesson(start: Date) {
    const { data, error } = await service
      .from("lessons")
      .insert({
        occurrence_date: schoolDate(start),
        student_id: studentId,
        lesson_type_id: lessonTypeId,
        teacher_id: teacherId,
        start_at: start.toISOString(),
        end_at: new Date(start.getTime() + 45 * 60_000).toISOString(),
        location: "school",
      })
      .select("id, version")
      .single();
    if (error) throw error;
    lessonIds.push(data.id);
    return data;
  }

  beforeAll(async () => {
    service = newClient(process.env.SUPABASE_SECRET_KEY!);
    [admin, teacher] = await Promise.all([signedIn(users!.admin), signedIn(users!.teacher)]);
    const { data: t, error } = await service.from("teachers").select("id").eq("profile_id", users!.teacher.id).single();
    if (error) throw error;
    teacherId = t.id;
    const { data: lt, error: ltError } = await service.from("lesson_types").select("id").eq("name", TEST_LESSON_TYPE).single();
    if (ltError) throw ltError;
    lessonTypeId = lt.id;
    const { data: s, error: sError } = await admin.rpc("save_student", {
      p_id: nullable(null), p_full_name: studentName, p_birth_date: "2010-01-01", p_phone: STUDENT_PHONE,
      p_email: "student-auto@example.test", p_parent_name: "", p_parent_phone: "", p_parent_email: "",
    });
    if (sError) throw sError;
    studentId = s;
  });

  afterAll(async () => {
    if (!service) return;
    const keys = [
      ...availabilityIds.map((id) => `tg:ar:${id}`),
      ...changeIds.map((id) => `tg:cr:${id}`),
      ...exceptionIds.map((id) => `tg:er:${id}`),
      ...extraKeys,
    ];
    if (keys.length) await service.from("automation_events").delete().in("dedupe_key", keys);
    for (const id of lessonIds) await service.from("automation_events").delete().like("dedupe_key", `tg:lc:${id}:%`);
    await service.from("lesson_change_requests").delete().in("id", changeIds);
    await service.from("availability_requests").delete().in("id", availabilityIds);
    await service.from("exception_booking_requests").delete().in("id", exceptionIds);
    await service.from("audit_events").delete().in("entity_id", [...lessonIds, studentId, ...changeIds, ...availabilityIds]);
    await service.from("notifications").delete().in("entity_id", [...lessonIds, ...changeIds, ...availabilityIds, ...exceptionIds]);
    await service.from("lessons").delete().in("id", lessonIds);
    await service.from("student_subjects").delete().eq("student_id", studentId);
    await service.from("students").delete().eq("id", studentId);
  });

  function expectNoPrivateData(payload: unknown) {
    const text = JSON.stringify(payload);
    expect(text).not.toContain(studentName);
    expect(text).not.toContain(STUDENT_PHONE);
    expect(text).not.toContain("@");
  }

  it("a new availability request queues exactly one event, without private data or its reason", async () => {
    const day = schoolDate(minutesFromNow(10 * 1440));
    const { data, error } = await service
      .from("availability_requests")
      .insert({ teacher_id: teacherId, kind: "absence", start_date: day, end_date: day, reason: SECRET_REASON, requested_by: users!.teacher.id })
      .select("id")
      .single();
    if (error) throw error;
    availabilityIds.push(data.id);
    // A later status change of the same request adds nothing.
    await service.from("availability_requests").update({ status: "rejected" }).eq("id", data.id);

    const events = await eventsFor(`tg:ar:${data.id}`);
    expect(events).toHaveLength(1);
    expect(events[0].kind).toBe("request_new");
    expect(events[0].is_test).toBe(true);
    const p = events[0].payload as Record<string, string>;
    expect(p.title).toBe("בקשה חדשה בתור הבקשות");
    expect(p.detail).toBe("היעדרות");
    expect(p.teacher).toBe("מורה בדיקה");
    expect(p.path).toBe("/admin/requests");
    expect(JSON.stringify(p)).not.toContain(SECRET_REASON);
    expectNoPrivateData(p);
  });

  it("a request created already decided queues nothing", async () => {
    const day = schoolDate(minutesFromNow(11 * 1440));
    const { data, error } = await service
      .from("availability_requests")
      .insert({ teacher_id: teacherId, kind: "absence", start_date: day, end_date: day, status: "approved", requested_by: users!.teacher.id })
      .select("id")
      .single();
    if (error) throw error;
    availabilityIds.push(data.id);
    expect(await eventsFor(`tg:ar:${data.id}`)).toHaveLength(0);
  });

  it("a teacher's request to cancel a lesson queues one event, with the typed reason", async () => {
    const lesson = await insertLesson(minutesFromNow(5 * 1440 + 60));
    const { data, error } = await service
      .from("lesson_change_requests")
      .insert({ lesson_id: lesson.id, teacher_id: teacherId, kind: "cancel", reason: SECRET_REASON, requested_by: users!.teacher.id })
      .select("id")
      .single();
    if (error) throw error;
    changeIds.push(data.id);

    const events = await eventsFor(`tg:cr:${data.id}`);
    expect(events).toHaveLength(1);
    const p = events[0].payload as Record<string, string>;
    expect(p.detail).toBe(`ביטול שיעור\nסיבה: ${SECRET_REASON}`);
    expect(p.path).toBe("/admin/requests?section=changes");
    expect(p.when).toMatch(/^יום .+, \d{2}\/\d{2}\/\d{4} · \d{2}:\d{2}$/);
    expectNoPrivateData(p);
  });

  it("an approval request closed as cannot_schedule queues one event", async () => {
    const start = minutesFromNow(7 * 1440);
    const { data, error } = await service
      .from("exception_booking_requests")
      .insert({
        kind: "single", student_id: studentId, lesson_type_id: lessonTypeId, teacher_id: teacherId, location: "school",
        start_date: schoolDate(start), start_time: "10:00", duration_minutes: 45, first_start_at: start.toISOString(),
        requested_by: users!.admin.id,
      })
      .select("id")
      .single();
    if (error) throw error;
    exceptionIds.push(data.id);
    expect(await eventsFor(`tg:er:${data.id}`)).toHaveLength(0);
    await service.from("exception_booking_requests").update({ status: "cannot_schedule" }).eq("id", data.id);
    await service.from("exception_booking_requests").update({ status: "expired" }).eq("id", data.id);

    const events = await eventsFor(`tg:er:${data.id}`);
    expect(events).toHaveLength(1);
    expect(events[0].kind).toBe("cannot_schedule");
    expect((events[0].payload as Record<string, string>).path).toBe("/admin/requests?section=booking&tab=handled");
    expectNoPrivateData(events[0].payload);
  });

  it("cancelling a lesson within 24 hours queues one event with the reason; later or past lessons do not", async () => {
    const soon = await insertLesson(minutesFromNow(3 * 60));
    const nextWeek = await insertLesson(minutesFromNow(30 * 60));
    for (const l of [soon, nextWeek]) {
      const { error } = await admin.rpc("cancel_lesson", { p_id: l.id, p_version: l.version, p_reason: SECRET_REASON });
      expect(error).toBeNull();
    }
    const events = await eventsFor(`tg:lc:${soon.id}:%`);
    expect(events).toHaveLength(1);
    expect(events[0].kind).toBe("lesson_cancelled_late");
    const p = events[0].payload as Record<string, string>;
    expect(p.title).toBe("שיעור בוטל ברגע האחרון");
    expect(p.detail).toBe(`בוטל בידי מנהל\nסיבה: ${SECRET_REASON}`);
    expect(p.path).toBe(`/admin/calendar?view=day&date=${schoolDate(minutesFromNow(3 * 60))}`);
    expectNoPrivateData(p);
    expect(await eventsFor(`tg:lc:${nextWeek.id}:%`)).toHaveLength(0);

    // Without a typed reason, only the fixed label is sent.
    const noReason = await insertLesson(minutesFromNow(4 * 60));
    expect((await admin.rpc("cancel_lesson", { p_id: noReason.id, p_version: noReason.version, p_reason: "  " })).error).toBeNull();
    const [plain] = await eventsFor(`tg:lc:${noReason.id}:%`);
    expect((plain.payload as Record<string, string>).detail).toBe("בוטל בידי מנהל");

    // A lesson that already started is not "last minute".
    const past = await insertLesson(minutesFromNow(-30));
    await service.from("lessons").update({ status: "cancelled", cancel_source: "admin", cancelled_at: new Date().toISOString() }).eq("id", past.id);
    expect(await eventsFor(`tg:lc:${past.id}:%`)).toHaveLength(0);
  });

  it("signed-in users cannot read, write or run the queue", async () => {
    for (const client of [admin, teacher]) {
      const read = await client.from("automation_events").select("id").limit(1);
      expect(read.error).not.toBeNull();
      const write = await client.from("automation_events").insert({ kind: "request_new", dedupe_key: `${PREFIX}-x` });
      expect(write.error).not.toBeNull();
      const run = await client.rpc("dispatch_automation_events");
      expect(run.error).not.toBeNull();
    }
  });

  it("the dispatcher skips test-account events and expires stale ones, sending nothing", async () => {
    const staleKey = `${PREFIX}-stale`;
    extraKeys.push(staleKey);
    const { error } = await service.from("automation_events").insert({
      kind: "request_new", dedupe_key: staleKey, payload: { title: "x" },
      created_at: new Date(Date.now() - 25 * 3_600_000).toISOString(),
    });
    if (error) throw error;

    const { error: runError } = await service.rpc("dispatch_automation_events");
    expect(runError).toBeNull();

    const [stale] = await eventsFor(staleKey);
    expect(stale.status).toBe("expired");
    expect(stale.request_id).toBeNull();
    const [mine] = await eventsFor(`tg:ar:${availabilityIds[0]}`);
    expect(mine.status).toBe("skipped_test");
    expect(mine.request_id).toBeNull();
  });
});
