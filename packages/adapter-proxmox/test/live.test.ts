/**
 * Live tests against a real Proxmox VE node. Skipped unless configured:
 *
 *   BELAYGATE_LIVE_PVE_URL          https://<host>:8006
 *   BELAYGATE_LIVE_PVE_TOKEN_FILE   file containing "user@realm!name=secret" (mode 0600)
 *   BELAYGATE_LIVE_PVE_FINGERPRINT  SHA-256 of the node certificate (pvenode cert info)
 *   BELAYGATE_LIVE_VMID             a throwaway guest tagged "belaygate-test"
 *
 * The tests change the test guest (power, config, snapshots, rollback) and refuse to run
 * mutations unless that guest carries the belaygate-test tag. Never run them in CI on
 * pull requests, and never point them at a guest you care about.
 */
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { createProxmoxAdapter, PveClient } from "../src/index.js";
import { runTool } from "./helpers.js";

const env = process.env;
const configured =
  !!env.BELAYGATE_LIVE_PVE_URL &&
  !!env.BELAYGATE_LIVE_PVE_TOKEN_FILE &&
  !!env.BELAYGATE_LIVE_PVE_FINGERPRINT &&
  !!env.BELAYGATE_LIVE_VMID;

const TEST_TAG = "belaygate-test";

describe.runIf(configured)("live Proxmox", { timeout: 300_000 }, () => {
  const raw = configured
    ? readFileSync(env.BELAYGATE_LIVE_PVE_TOKEN_FILE as string, "utf8").trim()
    : "";
  const sep = raw.indexOf("=");
  const conn = {
    baseUrl: env.BELAYGATE_LIVE_PVE_URL as string,
    tokenId: raw.slice(0, sep),
    tokenSecret: raw.slice(sep + 1),
    tls: { fingerprint: env.BELAYGATE_LIVE_PVE_FINGERPRINT as string },
  };
  const vmid = Number(env.BELAYGATE_LIVE_VMID);
  const adapter = configured ? createProxmoxAdapter(conn) : undefined;
  // biome-ignore lint/style/noNonNullAssertion: only used when configured.
  const run = (name: string, args: unknown) => runTool(adapter!, name, args);

  beforeAll(async () => {
    const { action } = await run("pve_guest_status", { vmid });
    if (!action.targets[0]?.tags?.includes(TEST_TAG)) {
      throw new Error(`refusing to run: guest ${vmid} is not tagged ${TEST_TAG}`);
    }
  });

  it("refuses a wrong certificate pin before sending the token", async () => {
    const bad = new PveClient({ ...conn, tls: { fingerprint: "00".repeat(32) } });
    await expect(bad.get("/nodes")).rejects.toThrow(/pinned fingerprint/);
  });

  it("reads nodes, guests, storage and tasks", async () => {
    const { result: nodes } = await run("pve_list_nodes", {});
    expect(nodes.length).toBeGreaterThan(0);
    const { result: guests } = await run("pve_list_guests", {});
    expect(guests.some((g: { vmid: number }) => g.vmid === vmid)).toBe(true);
    const { result: storage } = await run("pve_list_storage", {});
    expect(storage.length).toBeGreaterThan(0);
    await run("pve_list_tasks", { vmid, limit: 5 });
    const { result: cfg } = await run("pve_guest_config_get", { vmid });
    expect(cfg.config.digest).toBeUndefined();
  });

  it("knows the test guest can be snapshotted", async () => {
    const { action } = await run("pve_guest_status", { vmid });
    const t = action.targets[0];
    if (!t) throw new Error("no target");
    expect(await adapter?.snapshots?.support(t)).toEqual({ ok: true });
  });

  it("snapshots, changes config, rolls back and restores the running state", async () => {
    const name = `live${Date.now().toString(36)}`;
    const { result: before } = await run("pve_guest_status", { vmid });
    const { result: cfg0 } = await run("pve_guest_config_get", { vmid });
    const mem0 = Number(cfg0.config.memory);

    await run("pve_snapshot_create", { vmid, name, description: "belaygate live test" });
    try {
      await run("pve_guest_config_set", { vmid, memory: mem0 + 128 });
      const { result: cfg1 } = await run("pve_guest_config_get", { vmid });
      expect(Number(cfg1.config.memory)).toBe(mem0 + 128);

      await run("pve_snapshot_rollback", { vmid, name });
      const { result: cfg2 } = await run("pve_guest_config_get", { vmid });
      expect(Number(cfg2.config.memory)).toBe(mem0);
      const { result: after } = await run("pve_guest_status", { vmid });
      expect(after.status).toBe(before.status);
    } finally {
      await run("pve_snapshot_delete", { vmid, name });
    }
    const { result: list } = await run("pve_snapshot_list", { vmid });
    expect(list.snapshots.map((s: { name: string }) => s.name)).not.toContain(name);
  });

  it("shuts down and starts the guest", async () => {
    const { result: st } = await run("pve_guest_status", { vmid });
    if (st.status !== "running") await run("pve_guest_start", { vmid });
    const { result: down } = await run("pve_guest_shutdown", { vmid, timeout: 60 });
    expect(down.status).toBe("stopped");
    const { result: up } = await run("pve_guest_start", { vmid });
    expect(up.status).toBe("running");
  });
});
