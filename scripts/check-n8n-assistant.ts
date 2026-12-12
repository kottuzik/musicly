// Checks that the n8n assistant webhook refuses calls without the shared secret and with a wrong
// one, so nobody who only knows the address can use the AI. Needs only N8N_ASSISTANT_URL in .env;
// the secret itself is never read here. The address is not printed.
import { randomBytes, randomUUID } from "node:crypto";
import { requireEnv } from "./env";

const url = requireEnv("N8N_ASSISTANT_URL");
// Even if a call were wrongly accepted, this ticket does not exist, so no data could be read.
const body = JSON.stringify({
  ticket: randomUUID(),
  today: "2026-01-01",
  system: "בדיקת אבטחה",
  messages: [{ role: "user", content: "בדיקת אבטחה — אסור שתיענה" }],
});

async function attempt(label: string, headers: Record<string, string>): Promise<boolean> {
  try {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body });
    const refused = res.status === 401 || res.status === 403;
    console.log(`${refused ? "OK  " : "FAIL"} ${label}: HTTP ${res.status}${refused ? " (refused)" : " — expected 401/403"}`);
    return refused;
  } catch {
    console.log(`FAIL ${label}: could not reach n8n (is the workflow active?)`);
    return false;
  }
}

async function main() {
  const results = [
    await attempt("no secret", {}),
    await attempt("wrong secret", { "X-Musicly-Secret": randomBytes(24).toString("hex") }),
  ];
  process.exit(results.every(Boolean) ? 0 : 1);
}

void main();
