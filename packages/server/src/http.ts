import { type ApprovalRequest, BelaygateError, formatTarget, verifyLink } from "@belaygate/core";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { type AgentEntry, authenticate } from "./auth.js";
import type { Gateway } from "./gateway.js";
import { handleMcpRequest } from "./mcp.js";

export interface HttpOptions {
  gateway: Gateway;
  agents: () => readonly AgentEntry[];
  /** Key for approval link signatures. */
  linkKey: Uint8Array;
  /** Hosts allowed in the Host header of MCP requests (DNS rebinding protection). */
  allowedHosts?: string[];
  now?: () => number;
}

/**
 * The network-facing app:
 *   /mcp                          MCP over streamable HTTP, bearer token per agent
 *   /approvals/:id/:decision      signed approve/deny links (GET shows a confirm page)
 *   /healthz                      liveness
 */
export function createHttpApp(options: HttpOptions): Hono {
  const app = new Hono();
  const now = options.now ?? Date.now;

  app.use("*", async (c, next) => {
    await next();
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
    c.header("Cache-Control", "no-store");
  });

  app.get("/healthz", (c) => c.json({ ok: true }));

  app.all(
    "/mcp",
    bodyLimit({
      maxSize: 1024 * 1024,
      onError: (c) => c.json({ error: "request too large" }, 413),
    }),
    async (c) => {
      const agent = authenticate(c.req.header("authorization"), options.agents());
      if (!agent) {
        return c.json({ error: "unauthorized" }, 401, {
          "WWW-Authenticate": 'Bearer realm="belaygate"',
        });
      }
      return handleMcpRequest(options.gateway, agent, c.req.raw, options.allowedHosts);
    },
  );

  const checkLink = (
    id: string,
    decision: string,
    exp: string | undefined,
    sig: string | undefined,
  ) => {
    if (decision !== "approve" && decision !== "deny") return "unknown decision";
    if (!/^[a-z2-7]{26}$/.test(id) || !exp || !/^\d{1,15}$/.test(exp) || !sig)
      return "malformed link";
    const v = verifyLink({ id, decision, exp: Number(exp) }, sig, options.linkKey, now());
    return v.ok ? undefined : v.error === "expired" ? "this link has expired" : "invalid signature";
  };

  // Link previewers and some notification apps fetch URLs with GET; only POST acts.
  app.get("/approvals/:id/:decision", async (c) => {
    const { id, decision } = c.req.param();
    const exp = c.req.query("exp");
    const sig = c.req.query("sig");
    const problem = checkLink(id, decision, exp, sig);
    if (problem) return c.html(page("Link not valid", `<p>${esc(problem)}</p>`), 400);
    let req: ApprovalRequest | undefined;
    try {
      req = (await options.gateway.listPending()).find((r) => r.id === id);
    } catch {
      req = undefined;
    }
    if (!req)
      return c.html(page("Nothing to decide", "<p>This request is no longer pending.</p>"), 410);
    const verb = decision === "approve" ? "Approve" : "Deny";
    return c.html(
      page(
        `${verb} this request?`,
        `${describe(req)}
<form method="post" action="/approvals/${esc(id)}/${esc(decision)}?exp=${esc(exp ?? "")}&amp;sig=${esc(sig ?? "")}">
<button type="submit">${verb}</button>
</form>`,
      ),
    );
  });

  app.post("/approvals/:id/:decision", async (c) => {
    const { id, decision } = c.req.param();
    const problem = checkLink(id, decision, c.req.query("exp"), c.req.query("sig"));
    if (problem) return c.text(problem, 400);
    try {
      const req = await options.gateway.resolveApproval(
        id,
        decision as "approve" | "deny",
        "signed-link",
        "ntfy",
      );
      const done = req.status === "approved" ? "Approved" : "Denied";
      if ((c.req.header("accept") ?? "").includes("text/html")) {
        return c.html(page(done, `${describe(req)}<p>${done}. You can close this page.</p>`));
      }
      return c.text(`${done}: ${req.summary}`);
    } catch (err) {
      const msg = err instanceof BelaygateError ? err.message : "could not resolve this request";
      return c.text(msg, 409);
    }
  });

  app.notFound((c) => c.json({ error: "not found" }, 404));
  app.onError((_err, c) => c.json({ error: "internal error" }, 500));
  return app;
}

function describe(req: ApprovalRequest): string {
  const rows: [string, string][] = [
    ["Action", req.summary],
    ["Agent", req.agent],
    ["Tool", `${req.tool} (${req.risk})`],
    ["Targets", req.targets.map(formatTarget).join(", ") || "none"],
    ["Rule", req.rule ?? "default"],
    ["Expires", new Date(req.expiresAt).toISOString()],
  ];
  return `<dl>${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("")}</dl>`;
}

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${esc(title)} - belaygate</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:2rem auto;padding:0 1rem}
dt{font-weight:600}dd{margin:0 0 .5rem;word-break:break-word}
button{font-size:1.1rem;padding:.6rem 1.4rem}</style></head>
<body><h1>${esc(title)}</h1>${body}</body></html>`;
}

/** Escapes text for HTML. Summaries and names come from managed systems and are untrusted. */
export function esc(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}
