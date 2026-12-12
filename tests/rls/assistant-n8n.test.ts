import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Database } from "@/types/database";
import { loadTestUsers, type TestUser } from "../test-users";

vi.mock("server-only", () => ({}));
const { runTool } = await import("@/lib/assistant/tools");

// Milestone 16: the read-only lookups n8n runs with a per-question ticket (ADR-25).
const users = loadTestUsers();
const url = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!;
const PREFIX = `rls-asst-${Date.now()}`;
const TEST_LESSON_TYPE = "תחום בדיקה";
const PHONE = "0507776655";

type Client = SupabaseClient<Database>;
type Hours = Database["public"]["Tables"]["operating_hours"]["Row"];
type Availability = Database["public"]["Tables"]["teacher_availability"]["Row"];

function newClient(apiKey = key): Client {
  return createClient<Database>(url, apiKey, { auth: { autoRefreshToken: false, persistSession: false } });
}

async function signedIn(user: TestUser) {
  const client = newClient();
  const { error } = await client.auth.signInWithPassword({ email: user.email, password: user.password });
  if (error) throw error;
  return client;
}

function localDay(offset: number) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jerusalem" }).format(new Date(Date.now() + offset * 86_400_000));
}

function utc(date: string, time: string) {
  for (const offset of ["+02:00", "+03:00"]) {
    const instant = new Date(`${date}T${time}:00${offset}`);
    const local = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", hour: "2-digit", minute: "2-digit" }).format(instant);
    if (local === time) return instant.toISOString();
  }
  throw new Error("bad time");
}
const nullable = <T,>(v: T | null) => v as unknown as T;
const dow = (date: string) => new Date(`${date}T12:00:00Z`).getUTCDay();
// Same JSON as the app sends to the model; the in-app list of subjects is unsorted, so order is ignored there.
const plain = (v: unknown) =>
  JSON.parse(JSON.stringify(v), (_k, value: unknown) =>
    typeof value === "string" && value.includes(". Subjects: ")
      ? value.replace(/Subjects: (.*)$/, (_m, list: string) => `Subjects: ${list.split(", ").sort().join(", ")}`)
      : value,
  ) as unknown;

describe.skipIf(!users)("Assistant through n8n: tickets and assistant_tool (Development)", () => {
  let service: Client;
  let admin: Client;
  let teacher: Client;
  let anon: Client;
  let lessonTypeId: string;
  let teacherId = "";
  let teacher2Id = "";
  const studentIds = { s1: "", s2: "" };
  let savedHours: Hours[] = [];
  let savedAvailability: Availability[] = [];
  const createdLessons: string[] = [];
  const date = localDay(3);

  async function insertLesson(student: string, day: string, time: string, opts: { teacher?: string; status?: "scheduled" | "cancelled" } = {}) {
    const start = utc(day, time);
    const { data, error } = await service
      .from("lessons")
      .insert({
        occurrence_date: day, student_id: student, lesson_type_id: lessonTypeId, teacher_id: opts.teacher ?? teacherId,
        start_at: start, end_at: new Date(new Date(start).getTime() + 45 * 60_000).toISOString(),
        location: "school", status: opts.status ?? "scheduled",
      })
      .select("id")
      .single();
    if (error) throw error;
    createdLessons.push(data.id);
    return data.id;
  }

  const ticket = async (c: Client = admin) => {
    const { data, error } = await c.rpc("assistant_issue_ticket");
    if (error) throw error;
    return data;
  };
  // n8n calls with the publishable key only, no signed-in user.
  const tool = async (t: string, name: string, args: unknown) => {
    const { data, error } = await anon.rpc("assistant_tool", { p_ticket: t, p_tool: name, p_args: args as never });
    return { data: data as Record<string, unknown> | null, error };
  };

  beforeAll(async () => {
    service = newClient(process.env.SUPABASE_SECRET_KEY!);
    anon = newClient();
    [admin, teacher] = await Promise.all([signedIn(users!.admin), signedIn(users!.teacher)]);
    teacherId = (await service.from("teachers").select("id").eq("profile_id", users!.teacher.id).single()).data!.id;
    teacher2Id = (await service.from("teachers").select("id").eq("profile_id", users!.teacher2.id).single()).data!.id;
    lessonTypeId = (await service.from("lesson_types").select("id").eq("name", TEST_LESSON_TYPE).single()).data!.id;

    savedHours = (await service.from("operating_hours").select("*")).data ?? [];
    const week = [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, open: "08:00", close: "20:00" }));
    expect((await admin.rpc("set_operating_hours", { p_days: week })).error).toBeNull();

    for (const k of ["s1", "s2"] as const) {
      const { data, error } = await admin.rpc("save_student", {
        p_id: nullable<string>(null), p_full_name: `${PREFIX} ${k}`, p_birth_date: "2010-01-01", p_phone: PHONE, p_email: `${PREFIX}-${k}@example.test`,
        p_parent_name: "", p_parent_phone: "", p_parent_email: "",
      });
      if (error) throw error;
      studentIds[k] = data;
      const { error: subjectError } = await admin.rpc("save_student_subject", {
        p_id: nullable<string>(null), p_student_id: data, p_lesson_type_id: lessonTypeId, p_teacher_id: teacherId,
        p_level: "beginner", p_background: "",
      });
      if (subjectError) throw subjectError;
    }

    savedAvailability = (await service.from("teacher_availability").select("*").eq("teacher_id", teacherId)).data ?? [];
    await service.from("teacher_availability").delete().eq("teacher_id", teacherId);
    const { error } = await service.from("teacher_availability").insert({
      teacher_id: teacherId, day_of_week: dow(date), start_time: "09:00", end_time: "12:00", valid_from: localDay(-30),
    });
    if (error) throw error;
    await insertLesson(studentIds.s2, date, "09:00"); // teacher busy 09:00-09:45
    await insertLesson(studentIds.s1, date, "10:00", { teacher: teacher2Id }); // student s1 busy 10:00-10:45
    await insertLesson(studentIds.s1, localDay(4), "09:00", { status: "cancelled" });
  });

  afterAll(async () => {
    if (!service) return;
    if (createdLessons.length) {
      await service.from("audit_events").delete().in("entity_id", createdLessons);
      await service.from("lessons").delete().in("id", createdLessons);
    }
    const students = Object.values(studentIds).filter(Boolean);
    await service.from("student_subjects").delete().in("student_id", students);
    await service.from("student_contacts").delete().in("student_id", students);
    await service.from("students").delete().in("id", students);
    await service.from("assistant_tickets").delete().in("user_id", [users!.admin.id, users!.teacher.id]);
    await service.from("teacher_availability").delete().eq("teacher_id", teacherId);
    if (savedAvailability.length) await service.from("teacher_availability").insert(savedAvailability);
    await service.from("operating_hours").delete().gte("day_of_week", 0);
    if (savedHours.length) await service.from("operating_hours").insert(savedHours);
  });

  describe("tickets", () => {
    it("only an active admin gets one", async () => {
      expect(await ticket()).toMatch(/^[0-9a-f-]{36}$/);
      expect((await teacher.rpc("assistant_issue_ticket")).error?.message).toBe("not_allowed");
      expect((await anon.rpc("assistant_issue_ticket")).error).not.toBeNull();
    });

    it("the ticket table cannot be read or written directly", async () => {
      expect((await admin.from("assistant_tickets").select("id")).data ?? []).toEqual([]);
      expect((await anon.from("assistant_tickets").select("id")).data ?? []).toEqual([]);
      expect((await admin.from("assistant_tickets").insert({ user_id: users!.admin.id })).error).not.toBeNull();
    });

    it("refuses an unknown, expired, used-up or no-longer-admin ticket", async () => {
      expect((await tool(crypto.randomUUID(), "find_people", { kind: "teacher", query: "" })).error?.message).toBe("ticket_invalid");

      const expired = await ticket();
      await service.from("assistant_tickets").update({ expires_at: new Date(Date.now() - 1000).toISOString() }).eq("id", expired);
      expect((await tool(expired, "find_people", { kind: "teacher", query: "" })).error?.message).toBe("ticket_invalid");

      const busy = await ticket();
      for (let i = 0; i < 16; i++) expect((await tool(busy, "nope", {})).error).toBeNull();
      expect((await tool(busy, "find_people", { kind: "teacher", query: "" })).error?.message).toBe("ticket_invalid");

      // A ticket of someone who is not an active admin (here: moved to a teacher) gives nothing.
      const moved = await ticket();
      await service.from("assistant_tickets").update({ user_id: users!.teacher.id }).eq("id", moved);
      expect((await tool(moved, "find_people", { kind: "teacher", query: "" })).error?.message).toBe("ticket_invalid");
      const inactive = await ticket();
      await service.from("assistant_tickets").update({ user_id: users!.adminInactive.id }).eq("id", inactive);
      expect((await tool(inactive, "find_people", { kind: "teacher", query: "" })).error?.message).toBe("ticket_invalid");
    });

    it("the read functions themselves stay closed to callers without a session", async () => {
      expect((await anon.rpc("ai_find_people", { p_kind: "student", p_query: "", p_lesson_type: nullable<string>(null) })).error).not.toBeNull();
    });
  });

  describe("each tool answers exactly like the in-app assistant", () => {
    const cases: [string, Record<string, unknown>][] = [
      ["find_people", { kind: "student", query: PREFIX }],
      ["find_people", { kind: "teacher", query: "", lesson_type: TEST_LESSON_TYPE }],
      ["find_available_teachers", { lesson_type: TEST_LESSON_TYPE, date, from_time: "09:00", to_time: "11:00" }],
      ["find_available_teachers", { lesson_type: "אין כזה תחום", date, from_time: "09:00", to_time: "11:00" }],
      ["find_lessons", { from: date, to: localDay(4), student_name: `${PREFIX} s1` }],
      ["find_lessons", { from: date, to: localDay(4), student_name: `${PREFIX} s1`, include_cancelled: true }],
      ["find_lessons", { from: date, to: localDay(4), student_name: PREFIX }],
      ["find_lessons", { from: localDay(1), to: localDay(60) }],
      ["suggest_alternative_slots", { student_name: `${PREFIX} s1`, lesson_type: TEST_LESSON_TYPE, from: date, to: date, duration_minutes: 45 }],
      ["suggest_alternative_slots", { student_name: `${PREFIX} s1`, lesson_type: TEST_LESSON_TYPE, from: localDay(1), to: localDay(30) }],
      ["school_summary", { from: localDay(-10), to: localDay(10) }],
      ["school_summary", { from: localDay(-10), to: localDay(10), teacher_name: "אין מורה כזה" }],
    ];

    it.each(cases)("%s %j", async (name, args) => {
      const t = await ticket();
      const viaN8n = await tool(t, name, args);
      expect(viaN8n.error).toBeNull();
      const inApp = await runTool(admin, name as never, args);
      expect(plain(viaN8n.data)).toEqual(plain(inApp.result));
      expect(JSON.stringify(viaN8n.data)).not.toContain(PHONE);
      expect(JSON.stringify(viaN8n.data)).not.toContain("example.test");
    });

    it("an empty optional field counts as not given", async () => {
      const t = await ticket();
      const withEmpty = await tool(t, "find_lessons", { from: date, to: localDay(4), teacher_name: "", student_name: `${PREFIX} s1`, lesson_type: " " });
      const without = await tool(t, "find_lessons", { from: date, to: localDay(4), student_name: `${PREFIX} s1` });
      expect(withEmpty.data).toEqual(without.data);
      expect((await tool(t, "find_available_teachers", { lesson_type: "", date, from_time: "09:00", to_time: "10:00" })).data?.error).toMatch(/lesson_type is required/);
    });

    it("bad arguments get a message, not a crash", async () => {
      const t = await ticket();
      expect((await tool(t, "find_lessons", { from: "tomorrow", to: date })).data?.error).toMatch(/^Invalid arguments/);
      expect((await tool(t, "find_people", { kind: "parent", query: "" })).data?.error).toMatch(/^Invalid arguments/);
      expect((await tool(t, "suggest_alternative_slots", { student_name: "x", lesson_type: TEST_LESSON_TYPE, from: date, to: date, duration_minutes: 1000 })).data?.error).toMatch(/^Invalid arguments/);
      expect((await tool(t, "drop_table", {})).data).toEqual({ error: "Unknown tool." });
    });
  });

  describe("suggested slots", () => {
    it("are kept for the admin who asked, read once, and end the ticket", async () => {
      const t = await ticket();
      const args = { student_name: `${PREFIX} s1`, lesson_type: TEST_LESSON_TYPE, from: date, to: date, duration_minutes: 45 };
      const first = await tool(t, "suggest_alternative_slots", args);
      await tool(t, "suggest_alternative_slots", args); // the same slots again are not doubled
      const slots = first.data!.slots as { start: string }[];
      expect(slots.map((s) => s.start)).toEqual(["10:45", "11:00", "11:15"]);

      expect((await teacher.rpc("assistant_ticket_slots", { p_ticket: t })).error?.message).toBe("not_allowed");
      const admin2 = await signedIn(users!.admin2);
      expect((await admin2.rpc("assistant_ticket_slots", { p_ticket: t })).data).toEqual([]);

      const { data, error } = await admin.rpc("assistant_ticket_slots", { p_ticket: t });
      expect(error).toBeNull();
      expect(data).toEqual(slots);
      expect((await tool(t, "find_people", { kind: "teacher", query: "" })).error?.message).toBe("ticket_invalid");
    });
  });

  it("never changes school data", async () => {
    const counts = async () => {
      const out: Record<string, number> = {};
      for (const table of ["lessons", "lesson_series", "attendance", "students", "teachers", "notifications", "audit_events"] as const) {
        out[table] = (await service.from(table).select("*", { count: "exact", head: true })).count ?? 0;
      }
      return out;
    };
    const before = await counts();
    const t = await ticket();
    await tool(t, "find_people", { kind: "teacher", query: "" });
    await tool(t, "find_available_teachers", { lesson_type: TEST_LESSON_TYPE, date, from_time: "09:00", to_time: "12:00" });
    await tool(t, "find_lessons", { from: date, to: localDay(5) });
    await tool(t, "suggest_alternative_slots", { student_name: `${PREFIX} s1`, lesson_type: TEST_LESSON_TYPE, from: date, to: localDay(5) });
    await tool(t, "school_summary", { from: localDay(-5), to: localDay(5) });
    expect(await counts()).toEqual(before);
  });
});
