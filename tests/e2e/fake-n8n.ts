import { createServer, type Server } from "node:http";

// A stand-in for the n8n assistant workflow used by the e2e suite (the app is started with
// N8N_ASSISTANT_URL pointing here). Like the real workflow it checks the shared secret and reads
// school data only through assistant_tool with the app's ticket and the publishable key, against
// Development; it answers without any AI service.
export const FAKE_N8N_PORT = 4011;
export const FAKE_N8N_SECRET = "e2e-n8n-secret";

type Body = { ticket?: string; system?: string; messages?: { role: string; content: string }[] };

async function assistantTool(ticket: string, tool: string, args: unknown) {
  const res = await fetch(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/rest/v1/rpc/assistant_tool`, {
    method: "POST",
    headers: { "content-type": "application/json", apikey: process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY! },
    body: JSON.stringify({ p_ticket: ticket, p_tool: tool, p_args: args }),
  });
  return { ok: res.ok, data: (await res.json().catch(() => null)) as Record<string, unknown> | null };
}

export function startFakeN8n(): Promise<Server> {
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", async () => {
      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (req.headers["x-musicly-secret"] !== FAKE_N8N_SECRET) return send(403, { message: "Authorization data is wrong!" });
      const body = JSON.parse(raw || "{}") as Body;
      const question = body.messages?.at(-1)?.content ?? "";
      if (!body.ticket || !body.system) return send(400, { error: "invalid request" });
      if (question.includes("שגיאה")) return send(502, { error: "assistant_failed" });
      if (question.includes("ריקה")) return send(200, { answer: "" });

      const lookup = await assistantTool(body.ticket, "find_people", { kind: "teacher", query: "" });
      if (!lookup.ok || !Array.isArray(lookup.data?.people)) return send(502, { error: "assistant_failed" });
      return send(200, { answer: `תשובת בדיקה מהעוזר (דרך n8n, ${lookup.data.people.length} מורים)` });
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(FAKE_N8N_PORT, "127.0.0.1", () => resolve(server));
  });
}
