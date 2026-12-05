import { chmodSync, existsSync, lstatSync, unlinkSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AuditRecord } from "@belaygate/core";
import { BelaygateError } from "@belaygate/core";
import { getRequestListener } from "@hono/node-server";
import { Hono } from "hono";
import type { Gateway } from "./gateway.js";

export interface AdminOptions {
  gateway: Gateway;
  recentAudit: () => readonly AuditRecord[];
  reload: () => Promise<{ ok: true } | { ok: false; error: string }>;
  prune: () => Promise<unknown>;
}

/**
 * Operator API on a unix socket inside the state directory. Whoever can open the socket
 * is the operator, so the socket is mode 0600 in a 0700 directory. This is the `cli`
 * approval channel: an agent that runs as another user cannot reach it.
 */
export function createAdminApp(options: AdminOptions): Hono {
  const app = new Hono();

  app.get("/pending", async (c) => c.json(await options.gateway.listPending()));

  app.post("/approvals/:id/:decision", async (c) => {
    const { id, decision } = c.req.param();
    if (decision !== "approve" && decision !== "deny")
      return c.json({ error: "unknown decision" }, 400);
    const body = (await c.req.json().catch(() => ({}))) as { by?: unknown };
    const by =
      typeof body.by === "string" && /^[\w.@-]{1,64}$/.test(body.by) ? `cli:${body.by}` : "cli";
    try {
      const req = await options.gateway.resolveApproval(id, decision, by, "cli");
      return c.json(req);
    } catch (err) {
      return c.json({ error: err instanceof BelaygateError ? err.message : "failed" }, 409);
    }
  });

  app.get("/audit", (c) => {
    const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 20) || 20, 1), 1000);
    return c.json(options.recentAudit().slice(-limit));
  });

  app.post("/reload", async (c) => {
    const r = await options.reload();
    return c.json(r, r.ok ? 200 : 422);
  });

  app.post("/prune", async (c) => c.json(await options.prune()));

  app.onError((err, c) => c.json({ error: err.message }, 500));
  return app;
}

/** Longest unix socket path Linux accepts (sun_path is 108 bytes including the NUL). */
const MAX_SOCKET_PATH = 107;

export async function listenAdmin(app: Hono, socketPath: string): Promise<Server> {
  if (Buffer.byteLength(socketPath) > MAX_SOCKET_PATH) {
    throw new BelaygateError(
      "ADMIN_SOCKET",
      `admin socket path ${socketPath} is longer than ${MAX_SOCKET_PATH} bytes, the limit for unix sockets; set admin_socket in the config to a shorter path`,
    );
  }
  if (existsSync(socketPath)) {
    if (!lstatSync(socketPath).isSocket()) {
      throw new BelaygateError("ADMIN_SOCKET", `${socketPath} exists and is not a socket`);
    }
    unlinkSync(socketPath); // stale socket from a previous run
  }
  const server = createServer(getRequestListener(app.fetch));
  // Create the socket owner-only from the start, not just after the chmod below.
  const umask = process.umask(0o177);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => {
        server.off("error", reject);
        resolve();
      });
    });
  } finally {
    process.umask(umask);
  }
  chmodSync(socketPath, 0o600);
  return server;
}

/** Client side, for the CLI. */
export function adminRequest(
  socketPath: string,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<{ status: number; data: unknown }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = request(
      {
        socketPath,
        method,
        path,
        headers: payload
          ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) }
          : {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let data: unknown = text;
          try {
            data = JSON.parse(text);
          } catch {
            // plain text
          }
          resolve({ status: res.statusCode ?? 0, data });
        });
      },
    );
    req.on("error", (err) =>
      reject(
        new BelaygateError(
          "ADMIN_UNREACHABLE",
          `cannot reach the gateway admin socket ${socketPath}: ${err.message}. Is belaygate running, and are you its user?`,
        ),
      ),
    );
    if (payload) req.write(payload);
    req.end();
  });
}
