import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { toolDefinitions } from "@/lib/assistant/tools";

type Node = { name: string; type: string; parameters: Record<string, unknown>; credentials?: unknown; onError?: string };
type Workflow = { nodes: Node[]; connections: Record<string, Record<string, { node: string }[][]>>; settings: Record<string, unknown> };

const raw = readFileSync("n8n/admin-assistant.json", "utf8");
const wf = JSON.parse(raw) as Workflow;
const byName = (name: string) => wf.nodes.find((n) => n.name === name);
const tools = wf.nodes.filter((n) => n.type === "n8n-nodes-base.httpRequestTool");

describe("n8n assistant workflow (Milestone 16)", () => {
  it("only accepts calls that carry the shared secret, and answers from a response node", () => {
    const webhook = byName("Webhook")!;
    expect(webhook.parameters.httpMethod).toBe("POST");
    expect(webhook.parameters.authentication).toBe("headerAuth");
    expect(webhook.parameters.responseMode).toBe("responseNode");
    expect(byName("Respond")?.parameters.responseBody).toContain("answer");
    // A failing agent answers with an error code instead of hanging.
    expect(byName("AI Agent")?.onError).toBe("continueErrorOutput");
    expect(wf.connections["AI Agent"].main[1][0].node).toBe("Respond error");
    expect((byName("Respond error")?.parameters.options as Record<string, unknown>).responseCode).toBe(500);
  });

  it("uses the app's instructions and has no memory of its own", () => {
    const agent = byName("AI Agent")!;
    expect((agent.parameters.options as Record<string, unknown>).systemMessage).toBe("={{ $json.system }}");
    expect(wf.nodes.some((n) => n.type.includes("memory"))).toBe(false);
  });

  it("offers exactly the in-app tools, with the same descriptions, all through assistant_tool with the ticket", () => {
    const inApp = toolDefinitions().map((t) => [t.function.name, t.function.description]);
    expect(tools.map((t) => [t.name, t.parameters.toolDescription])).toEqual(inApp);
    for (const t of tools) {
      expect(t.parameters.url).toBe("={{ $('Settings').first().json.SUPABASE_URL }}/rest/v1/rpc/assistant_tool");
      expect(t.parameters.method).toBe("POST");
      expect(t.parameters.jsonBody).toContain("p_ticket: $('Webhook').first().json.body.ticket");
      expect(t.parameters.jsonBody).toContain(`p_tool: '${t.name}'`);
      expect(wf.connections[t.name].ai_tool[0][0].node).toBe("AI Agent");
    }
  });

  it("keeps no secrets, real addresses or saved runs in the repository", () => {
    expect(raw).toContain("REPLACE_WITH_PROJECT_REF");
    expect(raw).toContain("REPLACE_WITH_PUBLISHABLE_KEY");
    expect(raw).not.toMatch(/sb_(publishable|secret)_[A-Za-z0-9_-]{10,}/);
    expect(raw).not.toMatch(/sk-[A-Za-z0-9_-]{20,}/);
    expect(raw).not.toMatch(/eyJ[A-Za-z0-9_-]{20,}/); // JWT
    expect(wf.nodes.every((n) => n.credentials === undefined)).toBe(true);
    expect(wf.settings.saveDataSuccessExecution).toBe("none");
    expect(wf.settings.saveDataErrorExecution).toBe("none");
  });
});
