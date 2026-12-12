import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { askN8n, assistantEngine, n8nConfig } from "@/lib/assistant/n8n";
import { AssistantError } from "@/lib/assistant/provider";

const SLOT = { date: "2026-12-20", weekday: "ראשון", start: "10:00", end: "10:45", teacher: "רות", student: "דנה", subject: "פסנתר" };

function fakeSupabase(opts: { ticket?: string | null; slots?: unknown } = {}) {
  const calls: string[] = [];
  const client = {
    rpc: vi.fn(async (name: string) => {
      calls.push(name);
      if (name === "assistant_issue_ticket") {
        return opts.ticket === null ? { data: null, error: { message: "not_allowed" } } : { data: opts.ticket ?? "t-1", error: null };
      }
      if (name === "assistant_ticket_slots") return { data: opts.slots ?? [], error: null };
      throw new Error(`unexpected rpc ${name}`);
    }),
  };
  return { client: client as never, calls };
}

const config = { url: "https://n8n.example/webhook/assistant", secret: "s3cret" };
const history = [{ role: "user" as const, content: "מי מלמד פסנתר?" }];

function run(fetchImpl: typeof fetch, supabase = fakeSupabase()) {
  return askN8n({ config, supabase: supabase.client, history, today: "2026-12-12", signal: new AbortController().signal, fetchImpl });
}

const reply = (status: number, body: unknown) =>
  vi.fn(async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status })) as unknown as typeof fetch;

describe("assistant engine choice (Milestone 16)", () => {
  it("is n8n unless ASSISTANT_ENGINE=beta", () => {
    expect(assistantEngine({})).toBe("n8n");
    expect(assistantEngine({ ASSISTANT_ENGINE: "n8n" })).toBe("n8n");
    expect(assistantEngine({ ASSISTANT_ENGINE: " Beta " })).toBe("beta");
  });

  it("needs both the n8n address and the secret", () => {
    expect(n8nConfig({})).toBeNull();
    expect(n8nConfig({ N8N_ASSISTANT_URL: config.url })).toBeNull();
    expect(n8nConfig({ N8N_ASSISTANT_URL: config.url, N8N_ASSISTANT_SECRET: config.secret })).toEqual(config);
  });
});

describe("askN8n", () => {
  it("sends the ticket, date, instructions and conversation with the secret, and returns the answer and slots", async () => {
    const fetchImpl = reply(200, { answer: " רות מלמדת פסנתר. " });
    const supabase = fakeSupabase({ ticket: "t-42", slots: [SLOT] });
    const result = await run(fetchImpl, supabase);

    expect(result).toEqual({ answer: "רות מלמדת פסנתר.", slots: [SLOT], tokensIn: 0, tokensOut: 0 });
    expect(supabase.calls).toEqual(["assistant_issue_ticket", "assistant_ticket_slots"]);
    const [url, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect(url).toBe(config.url);
    expect((init.headers as Record<string, string>)["X-Musicly-Secret"]).toBe("s3cret");
    const body = JSON.parse(init.body as string);
    expect(body).toMatchObject({ ticket: "t-42", today: "2026-12-12", messages: history });
    expect(body.system).toContain("לקריאה בלבד");
    expect(Object.keys(body).sort()).toEqual(["messages", "system", "ticket", "today"]);
  });

  it("passes token counts on when n8n gives them, and drops malformed slots", async () => {
    const result = await run(reply(200, { answer: "x", tokens_in: 30, tokens_out: 4 }), fakeSupabase({ slots: [{ date: 1 }] }));
    expect(result).toMatchObject({ slots: [], tokensIn: 30, tokensOut: 4 });
  });

  it.each([
    ["no ticket", reply(200, { answer: "x" }), fakeSupabase({ ticket: null }), "ai_unavailable"],
    ["n8n error", reply(500, { message: "boom" }), fakeSupabase(), "ai_unavailable"],
    ["wrong secret", reply(403, "Authorization data is wrong!"), fakeSupabase(), "ai_unavailable"],
    ["not JSON", reply(200, "<html>"), fakeSupabase(), "ai_bad_response"],
    ["empty answer", reply(200, { answer: "  " }), fakeSupabase(), "ai_bad_response"],
    ["unreachable", vi.fn(async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch, fakeSupabase(), "ai_unavailable"],
  ])("%s → %s", async (_label, fetchImpl, supabase, key) => {
    const error = await run(fetchImpl, supabase).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AssistantError);
    expect((error as AssistantError).key).toBe(key);
  });
});
