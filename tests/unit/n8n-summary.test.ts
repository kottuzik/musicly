import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Milestone 14: the n8n workflow that turns the numbers the app sends into a summary e-mail.
type Node = { name: string; type: string; parameters: Record<string, unknown>; credentials?: unknown; retryOnFail?: boolean };
type Workflow = { nodes: Node[]; connections: Record<string, unknown>; settings: Record<string, unknown> };

const raw = readFileSync("n8n/admin-summary.json", "utf8");
const wf = JSON.parse(raw) as Workflow;
const node = (type: string) => wf.nodes.find((n) => n.type === type)!;

type Email = { from: string; to: string; subject: string; html: string; text: string; idempotency_key: string };

// Runs the Code node as n8n would: $('Webhook') holds the request, $('Settings') the settings.
function build(body: Record<string, unknown>, settings = { APP_URL: "http://localhost:3000/", FROM: "school@example.com" }): Email {
  const code = node("n8n-nodes-base.code").parameters.jsCode as string;
  const $ = (name: string) => ({ first: () => ({ json: name === "Webhook" ? { body } : settings }) });
  const run = new Function("$", code) as (s: typeof $) => { json: Email }[];
  return run($)[0].json;
}

const counts = {
  held: 84, unreported: 3, cancelled: 7, total: 94, cancel_rate: 7, attention: 2,
  cancellations_by_teacher: [{ name: "דנה כהן", count: 4 }, { name: "יואב <b>לוי</b>", count: 3 }],
  open_requests: { availability: 1, changes: 2, booking: 0 },
};
const body = (over: Record<string, unknown> = {}) => ({
  to: "admin@example.com",
  kind: "weekly",
  period: { kind: "week", from: "2026-11-29", to: "2026-12-05", label: "29/11–05/12" },
  counts,
  app_path: "/admin/requests",
  idempotency_key: "weekly:2026-11-29:abc",
  ...over,
});

describe("n8n summary workflow (Milestone 14)", () => {
  it("only accepts calls that carry the shared secret, and answers after the e-mail is sent", () => {
    const webhook = node("n8n-nodes-base.webhook");
    expect(webhook.parameters).toMatchObject({ httpMethod: "POST", authentication: "headerAuth", responseMode: "lastNode" });
    expect(Object.keys(wf.connections)).toEqual(["Webhook", "Settings", "Build email"]);
  });

  it("sends through Resend with an idempotency key, retrying a failure", () => {
    const send = node("n8n-nodes-base.httpRequest");
    expect(send.parameters.url).toBe("https://api.resend.com/emails");
    expect(send.parameters.authentication).toBe("genericCredentialType");
    expect(JSON.stringify(send.parameters.headerParameters)).toContain("Idempotency-Key");
    expect(send.retryOnFail).toBe(true);
  });

  it("keeps no secrets, real addresses or saved successful runs in the repository", () => {
    expect(raw).not.toMatch(/re_[A-Za-z0-9_]{16,}/); // Resend key
    expect(raw).not.toMatch(/Bearer\s+\S{10,}/);
    expect(raw).toContain("REPLACE_WITH_EMAIL_FROM");
    expect(wf.nodes.every((n) => n.credentials === undefined)).toBe(true);
    expect(wf.settings.saveDataSuccessExecution).toBe("none");
  });

  it("builds a right-to-left Hebrew e-mail with the numbers, per kind of summary", () => {
    const weekly = build(body());
    expect(weekly).toMatchObject({ to: "admin@example.com", from: "school@example.com", idempotency_key: "weekly:2026-11-29:abc" });
    expect(weekly.subject).toBe("הסיכום השבועי של בית הספר · 29/11–05/12");
    expect(weekly.html).toContain('dir="rtl"');
    expect(weekly.html).toContain('lang="he"');
    expect(weekly.html).toContain("max-width:600px");
    for (const s of ["84", "7 (7%)", "ממתינים לדיווח נוכחות", "דנה כהן", "שינוי וביטול שיעורים"]) expect(weekly.html).toContain(s);
    expect(weekly.html).toContain('href="http://localhost:3000/admin/requests"');
    expect(weekly.text).toContain("שיעורים שהתקיימו: 84");

    const monthly = build(body({ kind: "monthly", period: { kind: "month", from: "2026-11-01", to: "2026-11-30", label: "נובמבר 2026" } }));
    expect(monthly.subject).toBe("הסיכום החודשי של בית הספר · נובמבר 2026");
    expect(monthly.html).toContain("בחודש נובמבר 2026");

    const nowMonth = build(body({ kind: "on_demand", period: { kind: "month", label: "נובמבר 2026" } }));
    expect(nowMonth.subject).toBe("סיכום בית הספר · נובמבר 2026");
    const nowDays = build(body({ kind: "on_demand", period: { kind: "days", label: "10/11–09/12" } }));
    expect(nowDays.subject).toBe("סיכום בית הספר · 10/11–09/12");
    expect(nowDays.html).toContain("בתקופה 10/11–09/12");
  });

  it("escapes names, and an empty period still gives a valid e-mail", () => {
    expect(build(body()).html).toContain("יואב &lt;b&gt;לוי&lt;/b&gt;");
    const empty = build(body({
      counts: { held: 0, unreported: 0, cancelled: 0, total: 0, cancel_rate: null, attention: 0, cancellations_by_teacher: [], open_requests: {} },
    }));
    expect(empty.html).toContain("לא היו ביטולים בתקופה הזו.");
    expect(empty.html).toContain("0 (—)");
    expect(empty.html).not.toContain("ממתינים לדיווח");
    expect(empty.text).toContain("לא היו ביטולים בתקופה הזו.");
  });
});
