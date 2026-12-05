import { chmodSync, cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, harness } from "./helpers.js";

afterEach(cleanup);

const pendingId = (r: { ok: boolean; data: { approval_id: string } }) => {
  expect(r.ok).toBe(true);
  return r.data.approval_id;
};

describe("Gateway pipeline", () => {
  it("lists adapter and gate tools with JSON schemas", async () => {
    const h = await harness();
    const tools = h.gw.gateway.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toContain("pve_guest_stop");
    expect(names).toEqual(
      expect.arrayContaining(["gate_plan", "gate_await", "gate_rollback_last", "gate_audit_query"]),
    );
    const stop = tools.find((t) => t.name === "pve_guest_stop");
    expect(stop?.inputSchema).toMatchObject({
      type: "object",
      properties: { vmid: { type: "integer" } },
    });
    expect(stop?.inputSchema).not.toHaveProperty("$schema");
  });

  it("runs allowed reads", async () => {
    const h = await harness();
    const r = await h.call("pve_guest_status", { vmid: 101 });
    expect(r.ok).toBe(true);
    expect(r.data.status).toBe("running");
    expect(h.audit().at(-1)).toMatchObject({
      event: "tool_call",
      result: "ok",
      tool: "pve_guest_status",
    });
  });

  it("rejects unknown tools and invalid arguments before anything else", async () => {
    const h = await harness();
    expect(await h.call("pve_nope", {})).toMatchObject({ ok: false, code: "UNKNOWN_TOOL" });
    expect(await h.call("pve_guest_stop", { vmid: "101; rm -rf /" })).toMatchObject({
      ok: false,
      code: "INVALID_ARGUMENTS",
    });
    expect(h.fake.requests.filter((r) => r.method !== "GET")).toHaveLength(0);
  });

  it("refuses protected guests, audits the refusal and never calls the API", async () => {
    const h = await harness();
    const r = await h.call("pve_guest_stop", { vmid: 100 });
    expect(r).toMatchObject({ ok: false, code: "DENIED" });
    expect(r.message).toContain("protected");
    expect(h.guest(100).status).toBe("running");
    expect(h.fake.requests.some((x) => x.method === "POST")).toBe(false);
    expect(h.audit().at(-1)).toMatchObject({
      event: "tool_call",
      result: "denied",
      tool: "pve_guest_stop",
    });
  });

  it("refuses by default when nothing matches", async () => {
    const h = await harness();
    const r = await h.call("pve_snapshot_delete", { vmid: 101, name: "pre-upgrade" });
    expect(r).toMatchObject({ ok: false, code: "DENIED" });
  });

  it("evaluates the live target, not the agent's claims", async () => {
    const h = await harness();
    // Re-tag 101 as critical on the "cluster": the next call must see it.
    h.guest(101).config.tags = "critical";
    const r = await h.call("pve_guest_reboot", { vmid: 101 });
    expect(r).toMatchObject({ ok: false, code: "DENIED" });
  });
});

describe("approvals", () => {
  it("asks, waits for a human, then runs once", async () => {
    const h = await harness();
    const id = pendingId(await h.call("pve_guest_stop", { vmid: 101 }));
    expect(h.guest(101).status).toBe("running");

    const waiting = await h.call("gate_await", { approval_id: id, wait_seconds: 0 });
    expect(waiting.data.status).toBe("pending_approval");

    await h.gw.gateway.resolveApproval(id, "approve", "cli:tester", "cli");
    const done = await h.call("gate_await", { approval_id: id });
    expect(done.ok).toBe(true);
    expect(h.guest(101).status).toBe("stopped");

    // Asking again returns the stored result; nothing runs twice.
    const posts = h.fake.requests.filter((r) => r.method === "POST").length;
    const again = await h.call("gate_await", { approval_id: id });
    expect(again).toEqual(done);
    expect(h.fake.requests.filter((r) => r.method === "POST").length).toBe(posts);
  });

  it("does not let another agent see or use an approval", async () => {
    const h = await harness();
    const id = pendingId(await h.call("pve_guest_stop", { vmid: 101 }));
    await h.gw.gateway.resolveApproval(id, "approve", "cli:tester", "cli");
    const other = await h.call("gate_await", { approval_id: id }, "agent-b");
    expect(other).toMatchObject({ ok: false, code: "APPROVAL_NOT_FOUND" });
    expect(h.guest(101).status).toBe("running");
  });

  it("reports a denial", async () => {
    const h = await harness();
    const id = pendingId(await h.call("pve_guest_stop", { vmid: 101 }));
    await h.gw.gateway.resolveApproval(id, "deny", "cli:tester", "cli");
    expect(await h.call("gate_await", { approval_id: id })).toMatchObject({
      ok: false,
      code: "APPROVAL_DENIED",
    });
    expect(h.guest(101).status).toBe("running");
  });

  it("re-checks policy against live state after approval", async () => {
    const h = await harness();
    const id = pendingId(await h.call("pve_guest_stop", { vmid: 101 }));
    h.guest(101).config.tags = "critical";
    await h.gw.gateway.resolveApproval(id, "approve", "cli:tester", "cli");
    const r = await h.call("gate_await", { approval_id: id });
    expect(r).toMatchObject({ ok: false, code: "DENIED" });
    expect(h.guest(101).status).toBe("running");
  });

  it("refuses approval through a channel the request does not allow", async () => {
    const h = await harness();
    const id = pendingId(await h.call("pve_guest_stop", { vmid: 101 }));
    await expect(h.gw.gateway.resolveApproval(id, "approve", "x", "ntfy")).rejects.toThrow();
  });

  it("shares one execution between concurrent waits", async () => {
    const h = await harness();
    const id = pendingId(await h.call("pve_guest_stop", { vmid: 101 }));
    await h.gw.gateway.resolveApproval(id, "approve", "cli:tester", "cli");
    const [x, y] = await Promise.all([
      h.call("gate_await", { approval_id: id }),
      h.call("gate_await", { approval_id: id }),
    ]);
    expect(x.ok).toBe(true);
    expect(y).toEqual(x);
    expect(
      h.fake.requests.filter((r) => r.method === "POST" && r.path.endsWith("/status/stop")),
    ).toHaveLength(1);
  });
});

describe("snapshot before change", () => {
  const approveAndRun = async (
    h: Awaited<ReturnType<typeof harness>>,
    tool: string,
    args: unknown,
  ) => {
    const first = await h.call(tool, args);
    if (first.data?.status !== "pending_approval") return first;
    await h.gw.gateway.resolveApproval(first.data.approval_id, "approve", "cli:tester", "cli");
    return h.call("gate_await", { approval_id: first.data.approval_id });
  };

  it("snapshots, then changes, then can roll back", async () => {
    const h = await harness();
    const r = await approveAndRun(h, "pve_guest_config_set", { vmid: 101, memory: 4096 });
    expect(r.ok).toBe(true);
    const snap = r.data.snapshots_taken[0].name as string;
    expect(snap).toMatch(/^belay-\d{14}-[0-9a-f]{4}$/);
    expect(h.guest(101).snapshots.map((s) => s.name)).toContain(snap);
    expect(h.guest(101).config.memory).toBe(4096);
    expect(h.gw.ledger.all()).toHaveLength(1);

    const undo = await approveAndRun(h, "gate_rollback_last", {});
    expect(undo).toMatchObject({ ok: true, data: { rolled_back_to: snap } });
    expect(h.guest(101).config.memory).toBe(2048);
    expect(h.guest(101).status).toBe("running");
    // Nothing left to undo.
    expect(await h.call("gate_rollback_last", {})).toMatchObject({
      ok: false,
      code: "NOTHING_TO_ROLL_BACK",
    });
  });

  it("does not run the change when the guest cannot be snapshotted", async () => {
    const h = await harness();
    // 103 has a raw disk on directory storage.
    const plan = await h.call("gate_plan", {
      tool: "pve_guest_config_set",
      arguments: { vmid: 103, memory: 8192 },
    });
    expect(plan.data).toMatchObject({ decision: "ask", would_run: false });
    const r = await approveAndRun(h, "pve_guest_config_set", { vmid: 103, memory: 8192 });
    expect(r).toMatchObject({ ok: false, code: "SNAPSHOT_UNSUPPORTED" });
    expect(h.guest(103).config.memory).toBe(4096);
    expect(h.fake.requests.some((x) => x.method === "PUT")).toBe(false);
  });

  it("prunes only its own snapshots, beyond the per-guest limit", async () => {
    let t = Date.parse("2026-01-01T00:00:00Z");
    const h = await harness({ extraConfig: "snapshots: { ttl: 1d, keep: 1 }\n", now: () => t });
    h.guest(101).snapshots.push({
      name: "manual",
      snaptime: 1,
      description: "",
      parent: undefined,
    } as never);
    for (const memory of [3072, 4096]) {
      expect((await approveAndRun(h, "pve_guest_config_set", { vmid: 101, memory })).ok).toBe(true);
      t += 60_000;
    }
    expect(h.gw.ledger.all()).toHaveLength(2);
    const r = (await h.gw.prune()) as { deleted: unknown[] };
    expect(r.deleted).toHaveLength(1);
    expect(h.gw.ledger.all()).toHaveLength(1);
    expect(h.guest(101).snapshots.map((s) => s.name)).toContain("manual");

    t += 2 * 86_400_000; // past the TTL
    await h.gw.prune();
    expect(h.gw.ledger.all()).toHaveLength(0);
    expect(h.guest(101).snapshots.map((s) => s.name)).toEqual(["manual"]);
  });
});

describe("fail closed", () => {
  it("does not act when the audit log cannot be written", async () => {
    const h = await harness();
    chmodSync(join(h.stateDir, "audit.jsonl"), 0o400);
    const r = await h.call("pve_guest_start", { vmid: 102 });
    expect(r.ok).toBe(false);
    expect(h.guest(102).status).toBe("stopped");
    expect(h.fake.requests.some((x) => x.method === "POST")).toBe(false);
  });

  it("keeps the old policy when a reload is invalid", async () => {
    const h = await harness();
    writeFileSync(join(h.dir, "policy.yaml"), "version: 1\nrules: [oops\n");
    const r = await h.gw.reload();
    expect(r.ok).toBe(false);
    expect(h.gw.recent.records.at(-1)).toMatchObject({ event: "policy_rejected" });
    expect((await h.call("pve_guest_stop", { vmid: 100 })).code).toBe("DENIED");
  });

  it("rejects a reload that names an unconfigured approval channel", async () => {
    const h = await harness();
    writeFileSync(
      join(h.dir, "policy.yaml"),
      "version: 1\ndefaults: { decision: deny, approval: { channels: [ntfy] } }\nrules: []\n",
    );
    const r = await h.gw.reload();
    expect(r).toMatchObject({ ok: false });
    expect(r.ok === false && r.error).toContain("ntfy");
  });

  it("applies a valid reload immediately", async () => {
    const h = await harness();
    writeFileSync(
      join(h.dir, "policy.yaml"),
      "version: 1\ndefaults: { decision: deny }\nrules: []\n",
    );
    expect((await h.gw.reload()).ok).toBe(true);
    expect((await h.call("pve_guest_status", { vmid: 101 })).code).toBe("DENIED");
  });
});

describe("gate_audit_query", () => {
  it("returns only the calling agent's records", async () => {
    const h = await harness();
    await h.call("pve_guest_status", { vmid: 101 });
    await h.call("pve_guest_status", { vmid: 102 }, "agent-b");
    const r = await h.call("gate_audit_query", { limit: 50 });
    expect(r.ok).toBe(true);
    expect(r.data.length).toBeGreaterThan(0);
    const all = h.gw.recent.records.filter((x) => x.agent === "agent-b");
    expect(all.length).toBeGreaterThan(0);
    for (const rec of r.data) expect(all.map((x) => x.seq)).not.toContain(rec.seq);
  });
});

describe("closing the gaps", () => {
  const READ_DEV_ONLY = `version: 1
defaults: { decision: deny, approval: { channels: [cli] } }
rules:
  - id: read-dev
    match: { risk: read, target: { tags: [dev] } }
    decision: allow
  - id: list
    match: { tool: pve_list_guests }
    decision: deny
`;

  it("checks gate_plan as a read of the planned call's targets", async () => {
    const h = await harness({ policy: READ_DEV_ONLY });
    const hidden = await h.call("gate_plan", { tool: "pve_guest_stop", arguments: { vmid: 100 } });
    expect(hidden).toMatchObject({ ok: false, code: "DENIED" });
    expect(hidden.message).not.toContain("dns");
    expect(hidden.message).not.toContain("critical");
    const seen = await h.call("gate_plan", { tool: "pve_guest_stop", arguments: { vmid: 101 } });
    expect(seen).toMatchObject({ ok: true, data: { summary: expect.stringContaining("web-1") } });
    expect(h.audit().filter((r) => r.tool === "gate_plan")).toHaveLength(2);
  });

  it("does not reveal names or tags in refusals", async () => {
    const h = await harness();
    const r = await h.call("pve_guest_stop", { vmid: 100 });
    expect(r.message).toContain("pve/lxc/100");
    expect(r.message).not.toContain("dns");
  });

  it("writes one audit record per read, and withholds the result if it cannot", async () => {
    const h = await harness();
    await h.call("pve_guest_status", { vmid: 101 });
    expect(h.audit()).toHaveLength(1);
    expect(h.audit()[0]).toMatchObject({ result: "ok", tool: "pve_guest_status" });

    chmodSync(join(h.stateDir, "audit.jsonl"), 0o400);
    const r = await h.call("pve_guest_status", { vmid: 101 });
    expect(r).toMatchObject({ ok: false });
    expect(r).not.toHaveProperty("data");
    expect(r.message).toContain("withheld");
  });

  it("keeps pending approvals across a restart", async () => {
    const h = await harness();
    const id = pendingId(await h.call("pve_guest_stop", { vmid: 101 }));
    await h.gw.close();
    const copy = (d: string) => {
      mkdirSync(join(d, "state"), { mode: 0o700 });
      for (const f of ["approvals.json", "audit.jsonl", "link.key"]) {
        cpSync(join(h.stateDir, f), join(d, "state", f));
      }
    };
    const again = await harness({ prepare: copy });
    expect((await again.gw.gateway.listPending()).map((p) => p.id)).toEqual([id]);
    await again.gw.gateway.resolveApproval(id, "approve", "cli:tester", "cli");
    const done = await again.call("gate_await", { approval_id: id });
    expect(done.ok).toBe(true);
    expect(again.guest(101).status).toBe("stopped");

    // The stored result survives too, and the approval cannot run twice.
    const third = await harness({
      prepare: (d) => {
        mkdirSync(join(d, "state"), { mode: 0o700 });
        for (const f of ["approvals.json", "audit.jsonl", "link.key"]) {
          cpSync(join(again.stateDir, f), join(d, "state", f));
        }
      },
    });
    expect(await third.call("gate_await", { approval_id: id })).toEqual(done);
    expect(third.fake.requests.some((r) => r.method === "POST")).toBe(false);
  });

  it("refuses to start with a corrupt approvals file", async () => {
    const prepare = (d: string) => {
      mkdirSync(join(d, "state"), { mode: 0o700 });
      writeFileSync(join(d, "state", "approvals.json"), "{not json");
    };
    await expect(harness({ prepare })).rejects.toThrow(/Move the file aside/);
  });

  it("does not create an approval it cannot save", async () => {
    const h = await harness();
    // A directory where the temp file would go makes the atomic write fail.
    chmodSync(h.stateDir, 0o500);
    const r = await h.call("pve_guest_stop", { vmid: 101 });
    chmodSync(h.stateDir, 0o700);
    expect(r).toMatchObject({ ok: false, code: "APPROVAL_STATE_WRITE" });
    expect(await h.gw.gateway.listPending()).toEqual([]);
  });
});
