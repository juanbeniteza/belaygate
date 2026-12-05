import { chmodSync, cpSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { authenticate, generateAgentToken, hashToken } from "../src/auth.js";
import { parseConfig, parsePveToken, readSecretFile } from "../src/config.js";
import { cleanup, harness, tempDir } from "./helpers.js";

afterEach(cleanup);

describe("startup checks", () => {
  it("creates a private state directory, signing key and audit log", async () => {
    const h = await harness();
    expect(statSync(h.stateDir).mode & 0o777).toBe(0o700);
    expect(statSync(join(h.stateDir, "link.key")).mode & 0o777).toBe(0o600);
    expect(h.gw.recent.records.map((r) => r.event)).toEqual(["gateway_started", "policy_loaded"]);
  });

  it("refuses a policy others can write", async () => {
    await expect(
      harness({ prepare: (d) => chmodSync(join(d, "policy.yaml"), 0o666) }),
    ).rejects.toThrow(/writable by group or others/);
  });

  it("refuses a state directory others can read", async () => {
    await expect(
      harness({ prepare: (d) => mkdirSync(join(d, "state"), { mode: 0o755 }) }),
    ).rejects.toThrow(/chmod 700/);
  });

  it("refuses to continue a broken audit chain", async () => {
    const prepare = (d: string) => {
      mkdirSync(join(d, "state"), { mode: 0o700 });
      writeFileSync(join(d, "state", "audit.jsonl"), '{"v":1,"seq":1,"hash":"nope"}\n');
    };
    await expect(harness({ prepare })).rejects.toThrow(/failed verification/);
  });

  it("refuses a policy that uses a channel that is not configured", async () => {
    const policy =
      "version: 1\ndefaults: { decision: deny, approval: { channels: [ntfy] } }\nrules: []\n";
    await expect(harness({ policy })).rejects.toThrow(/not configured/);
  });

  it("continues an existing chain across restarts", async () => {
    const h = await harness();
    await h.call("pve_guest_status", { vmid: 101 });
    const seq = h.gw.audit.currentHead.seq;
    await h.gw.close();
    // Same directory, new process.
    const again = await harness({
      prepare: (d) => {
        mkdirSync(join(d, "state"), { mode: 0o700 });
        cpSync(join(h.stateDir, "audit.jsonl"), join(d, "state", "audit.jsonl"));
        cpSync(join(h.stateDir, "link.key"), join(d, "state", "link.key"));
      },
    });
    expect(again.gw.recent.records[0]?.seq).toBe(1);
    expect(again.gw.audit.currentHead.seq).toBe(seq + 2);
  });
});

describe("config", () => {
  const minimal = `policy: p.yaml
state_dir: s
agents: [{ name: a, token_sha256: ${"a".repeat(64)} }]
proxmox: { url: "https://pve.example.invalid:8006", token_file: t }
`;

  it("applies defaults and resolves paths next to the config file", () => {
    const c = parseConfig(minimal, "/etc/belaygate/belaygate.yaml");
    expect(c.config.listen).toEqual({ host: "127.0.0.1", port: 8787 });
    expect(c.config.snapshots).toEqual({ ttl: "7d", keep: 3 });
    expect(c.resolvePath("p.yaml")).toBe("/etc/belaygate/p.yaml");
    expect(c.resolvePath("/abs")).toBe("/abs");
  });

  it("rejects unknown keys, bad hashes and duplicate keys", () => {
    expect(() => parseConfig(`${minimal}extra: 1\n`, "c.yaml")).toThrow(/invalid config/);
    expect(() => parseConfig(minimal.replace("a".repeat(64), "abc"), "c.yaml")).toThrow(/SHA-256/);
    expect(() => parseConfig(`${minimal}policy: other\n`, "c.yaml")).toThrow(/not valid YAML/);
    // An all-digit hash parses as a YAML number; the error says to quote it.
    expect(() => parseConfig(minimal.replace("a".repeat(64), "1".repeat(64)), "c.yaml")).toThrow(
      /quoted string/,
    );
  });

  it("reads secret files only when private", () => {
    const d = tempDir();
    const f = join(d, "token");
    writeFileSync(f, "  belaygate@pve!x=00000000-0000-4000-8000-000000000009\n", { mode: 0o644 });
    expect(() => readSecretFile(f, "token")).toThrow(/chmod 600/);
    chmodSync(f, 0o600);
    expect(parsePveToken(readSecretFile(f, "token"))).toEqual({
      tokenId: "belaygate@pve!x",
      tokenSecret: "00000000-0000-4000-8000-000000000009",
    });
    expect(() => parsePveToken("no-equals")).toThrow(/user@realm/);
  });
});

describe("agent tokens", () => {
  it("authenticates by hash and names the agent", () => {
    const a = generateAgentToken();
    const b = generateAgentToken();
    expect(a.token).toMatch(/^bgt_[A-Za-z0-9_-]{43}$/);
    expect(a.sha256).toBe(hashToken(a.token));
    const agents = [
      { name: "one", token_sha256: a.sha256 },
      { name: "two", token_sha256: b.sha256 },
    ];
    expect(authenticate(`Bearer ${b.token}`, agents)).toBe("two");
    expect(authenticate(`bearer ${a.token}`, agents)).toBe("one");
    expect(authenticate(a.token, agents)).toBeUndefined();
    expect(authenticate("Bearer bgt_other", agents)).toBeUndefined();
    expect(authenticate(undefined, agents)).toBeUndefined();
  });
});
