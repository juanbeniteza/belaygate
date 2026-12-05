import { describe, expect, it } from "vitest";
import {
  ApprovalBroker,
  type CreateApprovalInput,
  MemoryApprovalStore,
  newApprovalId,
} from "../src/approvals/broker.js";
import { signLink, verifyLink } from "../src/approvals/links.js";
import { hashArgs } from "../src/canonical.js";

function setup() {
  let now = 1_000_000;
  const clock = {
    advance: (ms: number) => {
      now += ms;
    },
  };
  const broker = new ApprovalBroker(new MemoryApprovalStore(), { now: () => now });
  const input: CreateApprovalInput = {
    agent: "claude",
    tool: "pve_guest_stop",
    risk: "mutate",
    targets: [{ provider: "pve", kind: "lxc", id: "120", name: "web" }],
    argsHash: hashArgs({ vmid: 120 }),
    summary: "Stop LXC 120 (web) on pve1",
    rule: "power-ask",
    channels: ["cli", "ntfy", "elicitation"],
    outOfBandOnly: false,
    expiresMs: 60_000,
  };
  const approve = { decision: "approve", by: "root", via: "cli", viaOutOfBand: true } as const;
  return { broker, clock, input, approve };
}

const code = (c: string) => expect.objectContaining({ code: c });

describe("ApprovalBroker", () => {
  it("runs the happy path: pending -> approved -> consumed", async () => {
    const { broker, input, approve } = setup();
    const req = await broker.create(input);
    expect(req.status).toBe("pending");
    expect(await broker.listPending()).toHaveLength(1);

    const resolved = await broker.resolve(req.id, approve);
    expect(resolved).toMatchObject({ status: "approved", resolvedBy: "root", resolvedVia: "cli" });
    expect(await broker.listPending()).toHaveLength(0);

    const used = await broker.consume(req.id, { agent: "claude", argsHash: input.argsHash });
    expect(used.status).toBe("consumed");
  });

  it("is single use", async () => {
    const { broker, input, approve } = setup();
    const req = await broker.create(input);
    await broker.resolve(req.id, approve);
    const expectArgs = { agent: "claude", argsHash: input.argsHash };
    await broker.consume(req.id, expectArgs);
    await expect(broker.consume(req.id, expectArgs)).rejects.toThrow(code("APPROVAL_CONSUMED"));
  });

  it("allows only one of two concurrent consumes", async () => {
    const { broker, input, approve } = setup();
    const req = await broker.create(input);
    await broker.resolve(req.id, approve);
    const expectArgs = { agent: "claude", argsHash: input.argsHash };
    const results = await Promise.allSettled([
      broker.consume(req.id, expectArgs),
      broker.consume(req.id, expectArgs),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  });

  it("binds approval to the exact arguments and agent", async () => {
    const { broker, input, approve } = setup();
    const req = await broker.create(input);
    await broker.resolve(req.id, approve);
    await expect(
      broker.consume(req.id, { agent: "claude", argsHash: hashArgs({ vmid: 121 }) }),
    ).rejects.toThrow(code("APPROVAL_ARGS_MISMATCH"));
    await expect(
      broker.consume(req.id, { agent: "codex", argsHash: input.argsHash }),
    ).rejects.toThrow(code("APPROVAL_AGENT_MISMATCH"));
    // The failed attempts did not burn the approval.
    await broker.consume(req.id, { agent: "claude", argsHash: input.argsHash });
  });

  it("refuses to consume pending or denied approvals", async () => {
    const { broker, input, approve } = setup();
    const a = await broker.create(input);
    const expectArgs = { agent: "claude", argsHash: input.argsHash };
    await expect(broker.consume(a.id, expectArgs)).rejects.toThrow(code("APPROVAL_PENDING"));
    await broker.resolve(a.id, { ...approve, decision: "deny" });
    await expect(broker.consume(a.id, expectArgs)).rejects.toThrow(code("APPROVAL_DENIED"));
    await expect(broker.resolve(a.id, approve)).rejects.toThrow(code("APPROVAL_ALREADY_RESOLVED"));
  });

  it("expires pending and approved-but-unused requests", async () => {
    const { broker, clock, input, approve } = setup();
    const pending = await broker.create(input);
    const approved = await broker.create(input);
    await broker.resolve(approved.id, approve);
    clock.advance(60_000);
    await expect(broker.resolve(pending.id, approve)).rejects.toThrow(code("APPROVAL_EXPIRED"));
    await expect(
      broker.consume(approved.id, { agent: "claude", argsHash: input.argsHash }),
    ).rejects.toThrow(code("APPROVAL_EXPIRED"));
    expect((await broker.get(pending.id)).status).toBe("expired");
  });

  it("only accepts the request's channels", async () => {
    const { broker, input, approve } = setup();
    const req = await broker.create(input);
    await expect(broker.resolve(req.id, { ...approve, via: "telegram" })).rejects.toThrow(
      code("APPROVAL_CHANNEL_NOT_ALLOWED"),
    );
  });

  it("rejects in-band resolution when out-of-band is required", async () => {
    const { broker, input } = setup();
    const req = await broker.create({ ...input, outOfBandOnly: true });
    await expect(
      broker.resolve(req.id, {
        decision: "approve",
        by: "client",
        via: "elicitation",
        viaOutOfBand: false,
      }),
    ).rejects.toThrow(code("APPROVAL_OUT_OF_BAND_REQUIRED"));
    const ok = await broker.resolve(req.id, {
      decision: "approve",
      by: "phone",
      via: "ntfy",
      viaOutOfBand: true,
    });
    expect(ok.status).toBe("approved");
  });

  it("validates creation input and unknown ids", async () => {
    const { broker, input } = setup();
    await expect(broker.create({ ...input, channels: [] })).rejects.toThrow(
      code("APPROVAL_NO_CHANNEL"),
    );
    await expect(broker.create({ ...input, expiresMs: 0 })).rejects.toThrow(
      code("APPROVAL_BAD_EXPIRY"),
    );
    await expect(broker.get("nope")).rejects.toThrow(code("APPROVAL_NOT_FOUND"));
  });

  it("returns copies, so callers cannot mutate stored state", async () => {
    const { broker, input } = setup();
    const req = await broker.create(input);
    req.status = "approved";
    expect((await broker.get(req.id)).status).toBe("pending");
  });
});

describe("newApprovalId", () => {
  it("produces 26-character lowercase base32 ids", () => {
    const ids = new Set(Array.from({ length: 1000 }, newApprovalId));
    expect(ids.size).toBe(1000);
    for (const id of ids) expect(id).toMatch(/^[a-z2-7]{26}$/);
  });
});

describe("signed links", () => {
  const key = Buffer.alloc(32, 7);
  const claims = { id: "abc", decision: "approve", exp: 2_000 } as const;

  it("verifies a valid signature before expiry", () => {
    expect(verifyLink(claims, signLink(claims, key), key, 1_000)).toEqual({ ok: true });
  });

  it("rejects tampered claims, other keys, garbage and expired links", () => {
    const sig = signLink(claims, key);
    expect(verifyLink({ ...claims, decision: "deny" }, sig, key, 1_000).ok).toBe(false);
    expect(verifyLink({ ...claims, id: "abd" }, sig, key, 1_000).ok).toBe(false);
    expect(verifyLink({ ...claims, exp: 9_999 }, sig, key, 1_000).ok).toBe(false);
    expect(verifyLink(claims, sig, Buffer.alloc(32, 8), 1_000).ok).toBe(false);
    expect(verifyLink(claims, "x", key, 1_000)).toEqual({ ok: false, error: "bad_signature" });
    expect(verifyLink(claims, sig, key, 2_000)).toEqual({ ok: false, error: "expired" });
  });

  it("refuses short keys", () => {
    expect(() => signLink(claims, Buffer.alloc(16))).toThrow(/at least 32 bytes/);
  });
});
