import { statSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { adminRequest } from "../src/admin.js";
import { cleanup, harness } from "./helpers.js";

afterEach(cleanup);

describe("admin socket", () => {
  it("lists and approves requests, tails the audit log and reloads", async () => {
    const h = await harness({ listen: true });
    const sock = h.gw.adminSocket;
    expect(statSync(sock).mode & 0o777).toBe(0o600);
    expect(h.gw.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    const r = await h.call("pve_guest_stop", { vmid: 101 });
    const pending = await adminRequest(sock, "GET", "/pending");
    expect((pending.data as { id: string }[]).map((p) => p.id)).toEqual([r.data.approval_id]);

    const ok = await adminRequest(sock, "POST", `/approvals/${r.data.approval_id}/approve`, {
      by: "alice",
    });
    expect(ok.status).toBe(200);
    expect(ok.data).toMatchObject({
      status: "approved",
      resolvedBy: "cli:alice",
      resolvedVia: "cli",
    });
    const twice = await adminRequest(sock, "POST", `/approvals/${r.data.approval_id}/deny`, {});
    expect(twice.status).toBe(409);

    const tail = await adminRequest(sock, "GET", "/audit?limit=2");
    expect((tail.data as unknown[]).length).toBe(2);

    expect((await adminRequest(sock, "POST", "/reload")).status).toBe(200);

    const health = await fetch(`${h.gw.url}/healthz`);
    expect(await health.json()).toEqual({ ok: true });
  });

  it("refuses socket paths longer than unix sockets allow", async () => {
    await expect(
      harness({ listen: true, extraConfig: `admin_socket: /tmp/${"x".repeat(120)}.sock\n` }),
    ).rejects.toThrow(/set admin_socket/);
  });

  it("explains when the gateway is not running", async () => {
    await expect(adminRequest("/nonexistent/belaygate.sock", "GET", "/pending")).rejects.toThrow(
      /Is belaygate running/,
    );
  });
});
