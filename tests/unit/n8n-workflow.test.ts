import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

type Node = { name: string; type: string; parameters: Record<string, unknown>; credentials?: unknown };
type Workflow = { nodes: Node[]; connections: Record<string, unknown>; settings: Record<string, unknown> };

const raw = readFileSync("n8n/admin-telegram-alerts.json", "utf8");
const wf = JSON.parse(raw) as Workflow;
const node = (type: string) => wf.nodes.find((n) => n.type === type);

describe("n8n Telegram alerts workflow (Milestone 13)", () => {
  it("only accepts calls that carry the shared secret, and answers after Telegram", () => {
    const webhook = node("n8n-nodes-base.webhook");
    expect(webhook?.parameters.httpMethod).toBe("POST");
    expect(webhook?.parameters.authentication).toBe("headerAuth");
    expect(webhook?.parameters.responseMode).toBe("lastNode");
  });

  it("sends to the chat from the settings, without attribution", () => {
    const telegram = node("n8n-nodes-base.telegram");
    expect(telegram?.parameters.chatId).toBe("={{ $json.CHAT_ID }}");
    expect(telegram?.parameters.text).toContain("body.path");
    expect((telegram?.parameters.additionalFields as Record<string, unknown>).appendAttribution).toBe(false);
    expect(Object.keys(wf.connections)).toEqual(["Webhook", "Settings"]);
  });

  it("keeps no secrets, real chat ids or saved successful runs in the repository", () => {
    expect(raw).not.toMatch(/\d{6,}:[A-Za-z0-9_-]{30,}/); // Telegram bot token
    expect(raw).not.toMatch(/-100\d{6,}/); // real group chat id
    expect(raw).toContain("REPLACE_WITH_GROUP_CHAT_ID");
    expect(wf.nodes.every((n) => n.credentials === undefined)).toBe(true);
    expect(wf.settings.saveDataSuccessExecution).toBe("none");
  });
});
