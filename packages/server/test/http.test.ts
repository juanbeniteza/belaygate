import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { approvalLinks } from "../src/channels.js";
import { cleanup, harness } from "./helpers.js";

afterEach(cleanup);

const NTFY_POLICY = `version: 1
defaults:
  decision: deny
  approval: { expires: 10m, channels: [cli, ntfy] }
rules:
  - id: reads
    match: { risk: read }
    decision: allow
  - id: stop-ask
    match: { tool: pve_guest_stop }
    decision: ask
`;

function rpc(token: string | undefined, body: unknown) {
  return {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token && { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(body),
  };
}

describe("MCP endpoint", () => {
  it("requires a valid bearer token", async () => {
    const h = await harness();
    const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    expect((await h.gw.app.request("/mcp", rpc(undefined, list))).status).toBe(401);
    expect((await h.gw.app.request("/mcp", rpc("bgt_wrong", list))).status).toBe(401);
    expect((await h.gw.app.request("/mcp", rpc(h.tokens.a, list))).status).toBe(200);
  });

  it("initializes, lists tools and calls them as the token's agent", async () => {
    const h = await harness();
    const init = await h.gw.app.request(
      "/mcp",
      rpc(h.tokens.b, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "t", version: "1" },
        },
      }),
    );
    const initBody = (await init.json()) as {
      result: { serverInfo: { name: string }; instructions: string };
    };
    expect(initBody.result.serverInfo.name).toBe("belaygate");
    expect(initBody.result.instructions).toContain("gate_await");

    const list = await h.gw.app.request(
      "/mcp",
      rpc(h.tokens.b, { jsonrpc: "2.0", id: 2, method: "tools/list" }),
    );
    const tools = (
      (await list.json()) as { result: { tools: { name: string; annotations: object }[] } }
    ).result.tools;
    expect(tools.find((t) => t.name === "pve_snapshot_rollback")?.annotations).toMatchObject({
      destructiveHint: true,
      readOnlyHint: false,
    });
    expect(tools.find((t) => t.name === "pve_list_guests")?.annotations).toMatchObject({
      readOnlyHint: true,
    });

    const call = await h.gw.app.request(
      "/mcp",
      rpc(h.tokens.b, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "pve_guest_stop", arguments: { vmid: 100 } },
      }),
    );
    const res = (await call.json()) as {
      result: { isError: boolean; content: { text: string }[] };
    };
    expect(res.result.isError).toBe(true);
    expect(JSON.parse(res.result.content[0]?.text ?? "{}")).toMatchObject({ error: "DENIED" });
    expect(h.gw.recent.records.at(-1)).toMatchObject({ agent: "agent-b", result: "denied" });
  });

  it("rejects oversized requests", async () => {
    const h = await harness();
    const big = await h.gw.app.request("/mcp", {
      ...rpc(h.tokens.a, { pad: "x".repeat(2 * 1024 * 1024) }),
    });
    expect(big.status).toBe(413);
  });
});

describe("ntfy channel and signed links", () => {
  async function setup() {
    const sent: { url: string; headers: Record<string, string>; body: string }[] = [];
    const fakeFetch = (async (url: string, init: RequestInit) => {
      sent.push({ url, headers: init.headers as Record<string, string>, body: String(init.body) });
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const h = await harness({
      policy: NTFY_POLICY,
      fetch: fakeFetch,
      extraConfig: `public_url: https://gw.example.invalid
approvals:
  ntfy: { url: https://ntfy.example.invalid, topic: belaygate-test-topic }
`,
    });
    const key = Buffer.from(readFileSync(join(h.stateDir, "link.key"), "utf8").trim(), "hex");
    return { h, sent, key };
  }

  it("sends a notification with approve and deny actions", async () => {
    const { h, sent } = await setup();
    const r = await h.call("pve_guest_stop", { vmid: 101 });
    expect(r.data.notified).toEqual(["ntfy"]);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe("https://ntfy.example.invalid/belaygate-test-topic");
    expect(sent[0]?.headers.Actions).toContain(
      `https://gw.example.invalid/approvals/${r.data.approval_id}/approve?`,
    );
    expect(sent[0]?.body).toContain("Stop VM 101 (web-1)");
  });

  it("keeps the request pending when the notification fails", async () => {
    const failing = (async () => new Response("no", { status: 500 })) as unknown as typeof fetch;
    const h = await harness({
      policy: NTFY_POLICY,
      fetch: failing,
      extraConfig: "approvals:\n  ntfy: { topic: t }\n",
    });
    const r = await h.call("pve_guest_stop", { vmid: 101 });
    expect(r.data).toMatchObject({ status: "pending_approval", notified: [] });
    expect(h.gw.recent.records.at(-1)).toMatchObject({
      event: "approval_created",
      result: "error",
    });
  });

  it("shows a confirm page on GET, acts only on POST, and escapes untrusted names", async () => {
    const { h, key } = await setup();
    h.guest(101).config.name = "<img src=x onerror=alert(1)>";
    const r = await h.call("pve_guest_stop", { vmid: 101 });
    const req = (await h.gw.gateway.listPending())[0];
    if (!req) throw new Error("no pending request");
    const links = approvalLinks("https://gw.example.invalid", req, key);
    const path = links.approve.replace("https://gw.example.invalid", "");

    const page = await h.gw.app.request(path);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('method="post"');
    expect(html).not.toContain("<img");
    expect(html).toContain("&#60;img");
    expect((await h.gw.gateway.listPending()).length).toBe(1);

    const post = await h.gw.app.request(path, { method: "POST" });
    expect(post.status).toBe(200);
    const done = await h.call("gate_await", { approval_id: r.data.approval_id });
    expect(done.ok).toBe(true);
    expect(h.guest(101).status).toBe("stopped");
    expect(h.gw.recent.records.find((x) => x.event === "approval_resolved")).toMatchObject({
      detail: { via: "ntfy", decision: "approve" },
    });
  });

  it("rejects tampered, swapped and expired links", async () => {
    const { h, key } = await setup();
    await h.call("pve_guest_stop", { vmid: 101 });
    const req = (await h.gw.gateway.listPending())[0];
    if (!req) throw new Error("no pending request");
    const links = approvalLinks("https://gw.example.invalid", req, key);
    const approve = links.approve.replace("https://gw.example.invalid", "");
    const deny = links.deny.replace("https://gw.example.invalid", "");

    const tampered = approve.replace(/sig=./, (m) => (m.endsWith("A") ? "sig=B" : "sig=A"));
    expect((await h.gw.app.request(tampered, { method: "POST" })).status).toBe(400);
    // A deny signature does not approve.
    const swapped = approve.replace(/sig=.*/, deny.match(/sig=.*/)?.[0] ?? "");
    expect((await h.gw.app.request(swapped, { method: "POST" })).status).toBe(400);
    // Pushing the expiry forward breaks the signature.
    const later = approve.replace(/exp=\d+/, `exp=${req.expiresAt + 60_000}`);
    expect((await h.gw.app.request(later, { method: "POST" })).status).toBe(400);
    expect((await h.gw.gateway.listPending()).length).toBe(1);
  });

  it("does not accept link approvals for requests limited to the CLI", async () => {
    const { h, key } = await setup();
    // DEV-style rule: only cli is allowed for this request.
    const policy = `${NTFY_POLICY}  - id: cli-only\n    match: { tool: pve_guest_reboot }\n    decision: ask\n    approval: { channels: [cli] }\n`;
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(h.dir, "policy.yaml"), policy);
    expect((await h.gw.reload()).ok).toBe(true);
    await h.call("pve_guest_reboot", { vmid: 101 });
    const req = (await h.gw.gateway.listPending())[0];
    if (!req) throw new Error("no pending request");
    const path = approvalLinks("https://gw.example.invalid", req, key).approve.replace(
      "https://gw.example.invalid",
      "",
    );
    expect((await h.gw.app.request(path, { method: "POST" })).status).toBe(409);
    expect((await h.gw.gateway.listPending())[0]?.status).toBe("pending");
  });
});
