import { describe, expect, it } from "vitest";
import { PolicyError } from "../src/errors.js";
import { Policy } from "../src/policy/evaluate.js";
import type { PolicyInput } from "../src/policy/schema.js";
import type { PolicyCall, Target } from "../src/types.js";

const lxc = (id: string, extra: Partial<Target> = {}): Target => ({
  provider: "pve",
  kind: "lxc",
  id,
  ...extra,
});

const call = (over: Partial<PolicyCall> = {}): PolicyCall => ({
  agent: "claude",
  tool: "pve.guest_stop",
  risk: "mutate",
  targets: [lxc("200")],
  ...over,
});

const policy = (input: Omit<PolicyInput, "version"> = {}) =>
  Policy.fromInput({ version: 1, ...input });

describe("policy validation", () => {
  const invalid = (input: unknown, message: RegExp) => {
    try {
      Policy.fromObject(input);
      expect.unreachable("policy should be rejected");
    } catch (err) {
      expect(err).toBeInstanceOf(PolicyError);
      expect((err as PolicyError).message).toMatch(message);
    }
  };

  it("applies defaults to a minimal policy", () => {
    const p = policy();
    expect(p.document.defaults).toEqual({
      decision: "deny",
      approval: { expires: "15m", channels: ["cli"] },
    });
    expect(p.document.protected).toEqual({ decision: "deny", targets: [] });
    expect(p.document.rules).toEqual([]);
  });

  it("rejects unknown versions and unknown keys", () => {
    invalid({ version: 2 }, /version/);
    invalid({ version: 1, rulez: [] }, /rulez/);
    invalid({ version: 1, rules: [{ match: { tol: "x" }, decision: "allow" }] }, /tol/);
  });

  it("rejects duplicate rule ids", () => {
    invalid(
      {
        version: 1,
        rules: [
          { id: "a", match: {}, decision: "allow" },
          { id: "a", match: {}, decision: "deny" },
        ],
      },
      /duplicate rule id "a"/,
    );
  });

  it("rejects settings that would silently do nothing", () => {
    invalid(
      { version: 1, rules: [{ match: {}, decision: "allow", approval: { expires: "1m" } }] },
      /only apply to rules with decision: ask/,
    );
    invalid(
      { version: 1, rules: [{ match: {}, decision: "deny", snapshot: "before" }] },
      /no effect/,
    );
  });

  it("rejects bad durations and empty selectors", () => {
    invalid({ version: 1, defaults: { approval: { expires: "soon" } } }, /duration/);
    invalid({ version: 1, defaults: { approval: { expires: "0m" } } }, /duration/);
    invalid({ version: 1, protected: { targets: [{}] } }, /at least one field/);
  });

  it("reports YAML syntax errors as POLICY_PARSE", () => {
    expect(() => Policy.fromYaml("version: 1\nrules: [")).toThrow(
      expect.objectContaining({ code: "POLICY_PARSE" }),
    );
    expect(() => Policy.fromYaml("version: 1\nversion: 1\n")).toThrow(
      expect.objectContaining({ code: "POLICY_PARSE" }),
    );
  });

  it("accepts numeric ids from YAML", () => {
    const p = Policy.fromYaml("version: 1\nprotected:\n  targets:\n    - { id: 100 }\n");
    expect(p.isProtected(lxc("100"))).toBe(true);
    expect(p.isProtected(lxc("1000"))).toBe(false);
  });
});

describe("evaluation order", () => {
  it("denies by default", () => {
    const ev = policy().evaluate(call());
    expect(ev).toMatchObject({ decision: "deny", reason: "default", rule: undefined });
  });

  it("honours an allow default", () => {
    expect(policy({ defaults: { decision: "allow" } }).evaluate(call()).decision).toBe("allow");
  });

  it("protected list overrides an explicit, specific allow", () => {
    const p = policy({
      protected: { targets: [{ id: "200" }] },
      rules: [
        {
          id: "allow-200",
          match: { tool: "pve.guest_stop", agent: "claude", target: { id: 200 } },
          decision: "allow",
        },
      ],
    });
    const ev = p.evaluate(call());
    expect(ev).toMatchObject({ decision: "deny", reason: "protected", rule: "allow-200" });
    expect(ev.explanation).toMatch(/protected/);
  });

  it("protected does not apply to reads", () => {
    const p = policy({
      protected: { targets: [{ id: "200" }] },
      rules: [{ match: { risk: "read" }, decision: "allow" }],
    });
    expect(p.evaluate(call({ risk: "read", tool: "pve.guest_status" })).decision).toBe("allow");
  });

  it("protected with decision ask forces out-of-band approval", () => {
    const p = policy({
      defaults: { approval: { channels: ["ntfy"] } },
      protected: { decision: "ask", targets: [{ tags: ["critical"] }] },
      rules: [{ match: { tool: "pve.*" }, decision: "allow" }],
    });
    const ev = p.evaluate(call({ targets: [lxc("200", { tags: ["critical", "dns"] })] }));
    expect(ev.decision).toBe("ask");
    expect(ev.reason).toBe("protected");
    expect(ev.approval).toEqual({
      expiresMs: 15 * 60_000,
      channels: ["ntfy"],
      outOfBandOnly: true,
    });
  });

  it("protected with decision ask still respects a deny rule", () => {
    const p = policy({
      protected: { decision: "ask", targets: [{ id: "200" }] },
      rules: [{ match: { tool: "pve.guest_stop" }, decision: "deny" }],
    });
    expect(p.evaluate(call())).toMatchObject({ decision: "deny", reason: "protected" });
  });

  it("any matching deny wins over a more specific allow", () => {
    const p = policy({
      rules: [
        { id: "broad-deny", match: { risk: "mutate" }, decision: "deny" },
        {
          id: "specific-allow",
          match: { tool: "pve.guest_stop", agent: "claude", target: { id: "200" } },
          decision: "allow",
        },
      ],
    });
    expect(p.evaluate(call())).toMatchObject({ decision: "deny", rule: "broad-deny" });
  });

  it("the most specific rule wins among allow and ask", () => {
    const p = policy({
      rules: [
        { id: "ask-all", match: { tool: "pve.*" }, decision: "ask" },
        { id: "allow-stop", match: { tool: "pve.guest_stop" }, decision: "allow" },
      ],
    });
    expect(p.evaluate(call())).toMatchObject({ decision: "allow", rule: "allow-stop" });
    expect(p.evaluate(call({ tool: "pve.guest_reboot" }))).toMatchObject({
      decision: "ask",
      rule: "ask-all",
    });
  });

  it("an exact tool name is more specific than a glob", () => {
    const p = policy({
      rules: [
        { id: "glob", match: { tool: "pve.guest_*" }, decision: "allow" },
        { id: "exact", match: { tool: "pve.guest_stop" }, decision: "ask" },
      ],
    });
    expect(p.evaluate(call()).rule).toBe("exact");
  });

  it("ties go to the stricter decision, then to file order", () => {
    const tie = policy({
      rules: [
        { id: "allow", match: { agent: "claude" }, decision: "allow" },
        { id: "ask", match: { risk: "mutate" }, decision: "ask" },
      ],
    });
    expect(tie.evaluate(call())).toMatchObject({ decision: "ask", rule: "ask" });

    const order = policy({
      rules: [
        { match: { agent: "claude" }, decision: "allow" },
        { match: { risk: "mutate" }, decision: "allow" },
      ],
    });
    expect(order.evaluate(call()).rule).toBe("rules[0]");
  });

  it("raises allow to ask for irreversible actions", () => {
    const p = policy({ rules: [{ id: "yolo", match: {}, decision: "allow" }] });
    const ev = p.evaluate(call({ tool: "pve.guest_delete", risk: "irreversible" }));
    expect(ev).toMatchObject({ decision: "ask", reason: "risk_floor", rule: "yolo" });
    expect(ev.approval?.outOfBandOnly).toBe(true);
  });

  it("requires out-of-band approval for destructive asks", () => {
    const p = policy({ rules: [{ match: {}, decision: "ask" }] });
    expect(p.evaluate(call({ risk: "destructive" })).approval?.outOfBandOnly).toBe(true);
    expect(p.evaluate(call({ risk: "mutate" })).approval?.outOfBandOnly).toBe(false);
  });
});

describe("matching", () => {
  const only = (match: object) =>
    policy({ rules: [{ id: "r", match: match as never, decision: "allow" }] });

  it("matches agents and tools by glob or list", () => {
    expect(only({ agent: "claude-*" }).evaluate(call({ agent: "claude-ops" })).decision).toBe(
      "allow",
    );
    expect(only({ agent: ["codex", "grok"] }).evaluate(call()).decision).toBe("deny");
    expect(only({ tool: ["pve.list_*", "pve.guest_?top"] }).evaluate(call()).decision).toBe(
      "allow",
    );
  });

  it("treats glob metacharacters other than * and ? literally", () => {
    expect(only({ tool: "pve.guest.stop" }).evaluate(call()).decision).toBe("deny");
    expect(only({ tool: "pve(guest_stop)" }).evaluate(call()).decision).toBe("deny");
  });

  it("matches targets by kind, id, name, node and all listed tags", () => {
    const t = lxc("200", { name: "web-1", node: "pve2", tags: ["web", "dev"] });
    const c = call({ targets: [t] });
    expect(only({ target: { kind: ["qemu", "lxc"] } }).evaluate(c).decision).toBe("allow");
    expect(only({ target: { id: [100, "200"] } }).evaluate(c).decision).toBe("allow");
    expect(only({ target: { name: "web-*" } }).evaluate(c).decision).toBe("allow");
    expect(only({ target: { node: "pve2" } }).evaluate(c).decision).toBe("allow");
    expect(only({ target: { tags: ["web", "dev"] } }).evaluate(c).decision).toBe("allow");
    expect(only({ target: { tags: ["web", "prod"] } }).evaluate(c).decision).toBe("deny");
    expect(only({ target: { name: "db-*" } }).evaluate(c).decision).toBe("deny");
    expect(only({ target: { provider: "docker" } }).evaluate(c).decision).toBe("deny");
  });

  it("a name selector does not match a target without a name", () => {
    expect(only({ target: { name: "*" } }).evaluate(call()).decision).toBe("deny");
  });

  it("rules with a target selector never match target-less calls", () => {
    const ev = only({ target: { kind: "*" } }).evaluate(call({ targets: [] }));
    expect(ev).toMatchObject({ decision: "deny", reason: "default" });
    expect(ev.targets).toHaveLength(1);
    expect(ev.targets[0]?.target).toBeUndefined();
  });
});

describe("multi-target calls", () => {
  it("takes the strictest decision across targets", () => {
    const p = policy({
      protected: { targets: [{ id: "201" }] },
      rules: [{ match: {}, decision: "allow" }],
    });
    const ev = p.evaluate(call({ targets: [lxc("200"), lxc("201")] }));
    expect(ev.decision).toBe("deny");
    expect(ev.reason).toBe("protected");
    expect(ev.targets.map((t) => t.decision)).toEqual(["allow", "deny"]);
    expect(ev.explanation).toContain("pve/lxc/201");
    expect(ev.snapshotTargets).toEqual([]);
  });

  it("intersects approval channels and takes the shortest expiry", () => {
    const p = policy({
      rules: [
        {
          match: { target: { id: "200" } },
          decision: "ask",
          approval: { channels: ["cli", "ntfy"], expires: "10m" },
        },
        {
          match: { target: { id: "201" } },
          decision: "ask",
          approval: { channels: ["ntfy", "telegram"], expires: "5m" },
        },
      ],
    });
    const ev = p.evaluate(call({ targets: [lxc("200"), lxc("201")] }));
    expect(ev.approval).toEqual({ expiresMs: 300_000, channels: ["ntfy"], outOfBandOnly: false });
  });

  it("denies when approval channels do not overlap", () => {
    const p = policy({
      rules: [
        { match: { target: { id: "200" } }, decision: "ask", approval: { channels: ["cli"] } },
        { match: { target: { id: "201" } }, decision: "ask", approval: { channels: ["ntfy"] } },
      ],
    });
    const ev = p.evaluate(call({ targets: [lxc("200"), lxc("201")] }));
    expect(ev).toMatchObject({ decision: "deny", reason: "approval_channel_conflict" });
    expect(ev.approval).toBeUndefined();
  });
});

describe("snapshots", () => {
  const p = policy({
    rules: [
      { id: "cfg", match: { tool: "pve.guest_config_set" }, decision: "ask", snapshot: "before" },
      { id: "read", match: { risk: "read" }, decision: "allow" },
    ],
  });

  it("lists targets that need a snapshot", () => {
    const t = lxc("200");
    const ev = p.evaluate(call({ tool: "pve.guest_config_set", targets: [t] }));
    expect(ev.snapshotTargets).toEqual([t]);
    expect(ev.targets[0]?.snapshot).toBe(true);
  });

  it("never snapshots for reads or denials", () => {
    expect(p.evaluate(call({ risk: "read", tool: "pve.guest_status" })).snapshotTargets).toEqual(
      [],
    );
    expect(p.evaluate(call({ tool: "pve.guest_delete" })).snapshotTargets).toEqual([]);
  });

  it("read rules cannot accidentally request snapshots", () => {
    const q = policy({ rules: [{ match: {}, decision: "allow", snapshot: "before" }] });
    expect(q.evaluate(call({ risk: "read" })).snapshotTargets).toEqual([]);
  });
});

describe("performance", () => {
  it("evaluates a 500-rule policy well under 10 ms per call", () => {
    const rules = Array.from({ length: 500 }, (_, i) => ({
      match: { tool: `pve.tool_${i}_*`, target: { tags: [`t${i}`] } },
      decision: "ask" as const,
    }));
    const p = policy({ rules, protected: { targets: [{ tags: ["critical"] }] } });
    const c = call({ targets: [lxc("200", { tags: ["t499"] })], tool: "pve.tool_499_x" });
    p.evaluate(c);
    const n = 200;
    const start = performance.now();
    for (let i = 0; i < n; i++) p.evaluate(c);
    expect((performance.now() - start) / n).toBeLessThan(10);
  });
});
