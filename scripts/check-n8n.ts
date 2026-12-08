// Checks that the n8n Telegram webhook refuses calls without the shared secret and with a wrong
// one, so nothing reaches Telegram. Needs only N8N_EVENTS_URL in .env; the secret itself is never
// read here. The address is not printed.
import { randomBytes } from "node:crypto";
import { requireEnv } from "./env";

const url = requireEnv("N8N_EVENTS_URL");
const body = JSON.stringify({ title: "בדיקת אבטחה — אסור שתגיע", detail: "", teacher: "", when: "", path: "/" });

async function attempt(label: string, headers: Record<string, string>): Promise<boolean> {
  try {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body });
    const refused = res.status === 401 || res.status === 403;
    console.log(`${refused ? "OK  " : "FAIL"} ${label}: HTTP ${res.status}${refused ? " (refused)" : " — expected 401/403"}`);
    // n8n explains a 404 (for example a workflow that is not active); its message holds no secret.
    if (!refused) {
      const message = ((await res.json().catch(() => ({}))) as { message?: string }).message;
      if (message) console.log(`     n8n says: ${message.slice(0, 200)}`);
    }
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
