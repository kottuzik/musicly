import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import type { Database } from "@/types/database";
import { AssistantError } from "./provider";
import { systemPrompt, type AssistantResult, type ChatTurn } from "./run";

// The assistant through n8n (Milestone 16, ADR-25). The app has already checked the admin and the
// rate limit. It issues a ticket for this one question and sends n8n the conversation. n8n runs the
// model and the read-only tools (database function assistant_tool, with the ticket) and answers.
// Suggested slots come back from the database, kept with the ticket, never from the model's wording.

export type AssistantEngine = "n8n" | "beta";
type Env = Record<string, string | undefined>;

// n8n unless ASSISTANT_ENGINE=beta, which brings back the in-app assistant of Milestone 10.
export function assistantEngine(env: Env = process.env): AssistantEngine {
  return env.ASSISTANT_ENGINE?.trim().toLowerCase() === "beta" ? "beta" : "n8n";
}

export type N8nConfig = { url: string; secret: string };

export function n8nConfig(env: Env = process.env): N8nConfig | null {
  const url = env.N8N_ASSISTANT_URL?.trim();
  const secret = env.N8N_ASSISTANT_SECRET?.trim();
  return url && secret ? { url, secret } : null;
}

export const N8N_TIMEOUT_MS = 45_000;

const answerSchema = z.object({
  answer: z.string(),
  tokens_in: z.number().int().nonnegative().optional(),
  tokens_out: z.number().int().nonnegative().optional(),
});

const slotsSchema = z.array(
  z.object({
    date: z.string(),
    weekday: z.string(),
    start: z.string(),
    end: z.string(),
    teacher: z.string(),
    student: z.string(),
    subject: z.string(),
  }),
);

export async function askN8n(opts: {
  config: N8nConfig;
  supabase: SupabaseClient<Database>;
  history: ChatTurn[];
  today: string;
  signal: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<AssistantResult> {
  const { config, supabase, history, today, signal, fetchImpl = fetch } = opts;

  const { data: ticket, error } = await supabase.rpc("assistant_issue_ticket");
  if (error || !ticket) throw new AssistantError("ai_unavailable");

  let response: Response;
  try {
    response = await fetchImpl(config.url, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Musicly-Secret": config.secret },
      body: JSON.stringify({ ticket, today, system: systemPrompt(today), messages: history }),
      signal,
      cache: "no-store",
    });
  } catch (err) {
    if (signal.aborted) throw err;
    throw new AssistantError("ai_unavailable");
  }
  if (!response.ok) {
    console.error(`assistant: n8n answered HTTP ${response.status}`);
    throw new AssistantError("ai_unavailable");
  }

  const parsed = answerSchema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) throw new AssistantError("ai_bad_response");
  const answer = parsed.data.answer.trim();
  if (!answer) throw new AssistantError("ai_bad_response");

  // Also ends the ticket, so n8n cannot use it any more.
  const { data: rawSlots } = await supabase.rpc("assistant_ticket_slots", { p_ticket: ticket });
  const slots = slotsSchema.safeParse(rawSlots ?? []);

  return {
    answer,
    slots: slots.success ? slots.data : [],
    tokensIn: parsed.data.tokens_in ?? 0,
    tokensOut: parsed.data.tokens_out ?? 0,
  };
}
