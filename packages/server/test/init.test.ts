import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { type FetchLike, PveClient, type PveClientOptions } from "@belaygate/adapter-proxmox";
import { sha256Hex } from "@belaygate/core";
import { createFakePve, TEST_TOKEN_ID, TEST_TOKEN_SECRET } from "@belaygate/fake-pve";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { formatBlocks, formatSnapshotReport, runCheck } from "../src/check.js";
import { loadConfig } from "../src/config.js";
import {
  type CertProbe,
  examplePolicy,
  initInstance,
  lookupUser,
  normalizeProxmoxUrl,
  type Prompter,
  probeCertificate,
  runInit,
} from "../src/init.js";
import { cleanup, tempDir } from "./helpers.js";

afterEach(cleanup);

const FP = "AB:".repeat(31) + "AB";

/** Answers prompts in order and records what was shown. */
function scripted(answers: string[]) {
  const out: string[] = [];
  const asked: string[] = [];
  const next = (q: string) => {
    asked.push(q);
    const a = answers.shift();
    if (a === undefined) throw new Error(`no scripted answer for: ${q}`);
    return Promise.resolve(a);
  };
  const prompter: Prompter = {
    ask: (q, fallback) => next(q).then((a) => (a === "" && fallback !== undefined ? fallback : a)),
    secret: next,
    say: (t) => out.push(t),
  };
  return { prompter, out, asked };
}

function fakeClient() {
  const fake = createFakePve();
  const fetch: FetchLike = (url, init) =>
    fake.app.request(url, init as unknown as RequestInit) as Promise<Response>;
  const seen: PveClientOptions[] = [];
  const client = (o: PveClientOptions) => {
    seen.push(o);
    return new PveClient({
      ...o,
      baseUrl: "http://fake-pve.invalid:8006",
      allowInsecureHttp: true,
      fetch,
      taskPollMs: 1,
    });
  };
  return { fake, client, seen };
}

const selfSigned = async (): Promise<CertProbe> => ({
  fingerprint: FP,
  subject: "pve1",
  trusted: false,
});

// address, confirm fingerprint, token id, secret, listen, port, agent
const answers = (overrides: Partial<Record<string, string>> = {}) => [
  overrides.url ?? "192.0.2.10",
  overrides.confirm ?? "yes",
  overrides.id ?? TEST_TOKEN_ID,
  overrides.secret ?? TEST_TOKEN_SECRET,
  overrides.host ?? "",
  overrides.port ?? "",
  overrides.agent ?? "",
];

async function init(
  dir: string,
  script: string[],
  extra: Partial<Parameters<typeof runInit>[0]> = {},
) {
  const s = scripted(script);
  const { client, seen } = fakeClient();
  const result = await runInit({
    dir,
    prompter: s.prompter,
    policyTemplate: examplePolicy(),
    probe: selfSigned,
    client,
    addresses: ["192.0.2.50"],
    ...extra,
  });
  return { result, ...s, seen };
}

describe("normalizeProxmoxUrl", () => {
  it.each([
    ["192.0.2.10", "https://192.0.2.10:8006/"],
    ["pve.example.internal", "https://pve.example.internal:8006/"],
    ["pve.example.internal:9443", "https://pve.example.internal:9443/"],
    ["https://pve.example.internal:8006/#v1:0:18", "https://pve.example.internal:8006/"],
    ["https://[2001:db8::1]", "https://[2001:db8::1]:8006/"],
  ])("%s", (input, want) => {
    expect(normalizeProxmoxUrl(input).href).toBe(want);
  });

  it("rejects http and empty input", () => {
    expect(() => normalizeProxmoxUrl("http://192.0.2.10")).toThrow(/https/);
    expect(() => normalizeProxmoxUrl("  ")).toThrow(/address/);
  });
});

describe("belaygate init", () => {
  it("writes a config the gateway accepts, with the pinned fingerprint and a 0600 token file", async () => {
    const dir = tempDir();
    const { result, seen } = await init(dir, answers());

    expect(seen[0]).toMatchObject({
      baseUrl: "https://192.0.2.10:8006",
      tokenId: TEST_TOKEN_ID,
      tls: { fingerprint: FP },
    });
    const loaded = loadConfig(result.configPath);
    expect(loaded.config.listen).toEqual({ host: "192.0.2.50", port: 8787 });
    expect(loaded.config.proxmox).toMatchObject({
      url: "https://192.0.2.10:8006",
      fingerprint: FP,
      token_file: join(dir, "pve.token"),
    });
    expect(loaded.config.agents).toEqual([
      { name: "claude", token_sha256: sha256Hex(result.agentToken) },
    ]);
    expect(loaded.config.state_dir).toBe("state");
    expect(result.mcpUrl).toBe("http://192.0.2.50:8787/mcp");

    const token = join(dir, "pve.token");
    expect(readFileSync(token, "utf8")).toBe(`${TEST_TOKEN_ID}=${TEST_TOKEN_SECRET}\n`);
    expect(statSync(token).mode & 0o777).toBe(0o600);
    expect(statSync(result.configPath).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "policy.yaml")).mode & 0o777).toBe(0o644);
    expect(readFileSync(join(dir, "policy.yaml"), "utf8")).not.toMatch(/yaml-language-server/);
    expect(result.wrotePolicy).toBe(true);
    expect(result.report.guests).toHaveLength(9);
  });

  it("in a container, listens on all interfaces and asks for the Docker host's address", async () => {
    const dir = tempDir();
    const script = answers({ host: "not a host!" });
    script.splice(5, 0, "gateway.example.internal"); // the retry after the invalid answer
    const { result, asked } = await init(dir, script, { container: true });
    expect(asked.some((q) => q.startsWith("Listen address"))).toBe(false);
    expect(asked.filter((q) => q.startsWith("Address of the Docker host"))).toHaveLength(2);
    const loaded = loadConfig(result.configPath);
    expect(loaded.config.listen.host).toBe("0.0.0.0");
    expect(loaded.config.state_dir).toBe("/var/lib/belaygate");
    expect(result.mcpUrl).toBe("http://gateway.example.internal:8787/mcp");
  });

  it("never shows the token secret", async () => {
    const { out } = await init(tempDir(), answers());
    expect(out.join("\n")).not.toContain(TEST_TOKEN_SECRET);
  });

  it("does not pin a certificate the system already trusts", async () => {
    const dir = tempDir();
    const script = answers();
    script.splice(1, 1); // no fingerprint question
    const { result, seen } = await init(dir, script, {
      probe: async () => ({ fingerprint: FP, subject: "pve.example.internal", trusted: true }),
    });
    expect(seen[0]?.tls).toEqual({});
    expect(loadConfig(result.configPath).config.proxmox.fingerprint).toBeUndefined();
  });

  it("writes nothing when the fingerprint is not confirmed", async () => {
    const dir = tempDir();
    await expect(init(dir, answers({ confirm: "no" }))).rejects.toMatchObject({
      code: "INIT_ABORTED",
    });
    expect(existsSync(join(dir, "belaygate.yaml"))).toBe(false);
    expect(existsSync(join(dir, "pve.token"))).toBe(false);
  });

  it("writes nothing when Proxmox rejects the token", async () => {
    const dir = tempDir();
    await expect(init(dir, answers({ secret: "wrong-secret" }))).rejects.toMatchObject({
      code: "INIT_PROXMOX",
    });
    expect(existsSync(join(dir, "pve.token"))).toBe(false);
  });

  it("asks again after invalid answers", async () => {
    const script = answers();
    script.splice(0, 0, "http://192.0.2.10"); // first address is refused
    script.splice(5, 0, "not-an-ip"); // first listen address is refused
    const { result, out } = await init(tempDir(), script);
    expect(out.join("\n")).toMatch(/https/);
    expect(out.join("\n")).toMatch(/enter an IP address/);
    expect(result.mcpUrl).toBe("http://192.0.2.50:8787/mcp");
  });

  it("refuses to overwrite a real config, replaces the installer's placeholder, and keeps a backup with --force", async () => {
    const dir = tempDir();
    const example = readFileSync(
      new URL("../../../examples/belaygate.yaml", import.meta.url),
      "utf8",
    );
    writeFileSync(join(dir, "belaygate.yaml"), example, { mode: 0o640 });
    writeFileSync(join(dir, "policy.yaml"), "version: 1\n", { mode: 0o644 });
    const first = await init(dir, answers());
    expect(first.result.wrotePolicy).toBe(false);
    expect(readFileSync(join(dir, "policy.yaml"), "utf8")).toBe("version: 1\n");

    await expect(init(dir, answers())).rejects.toMatchObject({ code: "INIT_EXISTS" });

    const before = readFileSync(join(dir, "belaygate.yaml"), "utf8");
    await init(dir, answers({ agent: "codex" }), { force: true });
    expect(readFileSync(join(dir, "belaygate.yaml.bak"), "utf8")).toBe(before);
    expect(loadConfig(join(dir, "belaygate.yaml")).config.agents[0]?.name).toBe("codex");
  });
});

describe("belaygate check", () => {
  it("finds no blocked tools with the starter policy", async () => {
    const dir = tempDir();
    const { result } = await init(dir, answers());
    const { client } = fakeClient();
    const r = await runCheck(loadConfig(result.configPath), {
      client: client({
        baseUrl: "https://x",
        tokenId: TEST_TOKEN_ID,
        tokenSecret: TEST_TOKEN_SECRET,
      }),
    });
    expect(r.blocks).toEqual([]);
    expect(formatBlocks(r.blocks)).toBe("");
  });

  it("reports snapshot support and the policy rules it blocks", async () => {
    const dir = tempDir();
    const { result } = await init(dir, answers());
    // The starter policy needs no snapshots; a policy that does shows which guests it blocks.
    writeFileSync(
      join(dir, "policy.yaml"),
      `version: 1
defaults: { decision: deny }
rules:
  - { id: reads, match: { risk: read }, decision: allow }
  - id: config-with-snapshot
    match: { tool: pve_guest_config_set }
    decision: ask
    snapshot: before
`,
      { mode: 0o644 },
    );
    const { client } = fakeClient();
    const r = await runCheck(loadConfig(result.configPath), {
      client: client({
        baseUrl: "https://x",
        tokenId: TEST_TOKEN_ID,
        tokenSecret: TEST_TOKEN_SECRET,
      }),
    });
    expect(r.policy).toEqual({ rules: 2, defaultDecision: "deny" });
    expect(r.cluster.version).toBe("9.3.1");
    expect(r.cluster.guests.filter((g) => g.snapshot).map((g) => g.vmid)).toEqual([
      100, 101, 102, 104, 105,
    ]);
    const block = r.blocks.find((b) => b.tool === "pve_guest_config_set");
    expect(block?.rule).toBe("config-with-snapshot");
    expect(block?.vmids.sort()).toEqual([103, 106, 107, 9000]);

    const text = formatSnapshotReport(r.cluster.guests);
    expect(text).toMatch(/^Snapshots: 5 of 9 guest\(s\) can be snapshotted\./);
    expect(text).toMatch(/107\s+media\s+mp0 is a bind mount \(\/tank\/media\)/);
    expect(formatBlocks(r.blocks)).toMatch(
      /pve_guest_config_set \(rule config-with-snapshot\): 103, 106, 107, 9000/,
    );
  });
});

describe("initInstance", () => {
  it("uses the default service for /etc/belaygate", () => {
    expect(initInstance("/etc/belaygate", { serviceUser: true, dirGiven: false })).toEqual({
      name: "belaygate",
      start: ["systemctl enable --now belaygate"],
      configFlag: "",
    });
  });

  it("gives a second gateway its own service, state directory and MCP name", () => {
    const i = initInstance("/etc/belaygate-dev", { serviceUser: true, dirGiven: true });
    expect(i.name).toBe("belaygate-dev");
    expect(i.stateDir).toBe("/var/lib/belaygate-dev");
    expect(i.configFlag).toBe(" --config /etc/belaygate-dev/belaygate.yaml");
    expect(i.start[0]).toContain("StateDirectory=belaygate-dev");
    expect(i.start[0]).toContain("> /etc/systemd/system/belaygate-dev.service");
    expect(i.start[1]).toBe("systemctl daemon-reload && systemctl enable --now belaygate-dev");
    expect(initInstance("/etc/office", { serviceUser: true, dirGiven: true }).name).toBe(
      "belaygate-office",
    );
  });

  it("runs from the directory without a service user", () => {
    expect(initInstance("/home/u/pve", { serviceUser: false, dirGiven: false })).toEqual({
      name: "belaygate",
      start: ["belaygate serve --config /home/u/pve/belaygate.yaml"],
      configFlag: " --config /home/u/pve/belaygate.yaml",
    });
    expect(initInstance("/home/u/lab", { serviceUser: false, dirGiven: true }).name).toBe(
      "belaygate-lab",
    );
  });
});

describe("lookupUser", () => {
  it("reads uid and gid from a passwd file", () => {
    const dir = tempDir();
    const passwd = join(dir, "passwd");
    writeFileSync(
      passwd,
      "root:x:0:0::/root:/bin/sh\nbelaygate:x:998:997::/var/lib/belaygate:/usr/sbin/nologin\n",
    );
    expect(lookupUser("belaygate", passwd)).toEqual({ uid: 998, gid: 997 });
    expect(lookupUser("nobody", passwd)).toBeUndefined();
    expect(lookupUser("belaygate", join(dir, "missing"))).toBeUndefined();
  });
});

let opensslAvailable = true;
try {
  execFileSync("openssl", ["version"], { stdio: "ignore" });
} catch {
  opensslAvailable = false;
}

describe.runIf(opensslAvailable)("probeCertificate", () => {
  let server: Server;
  let url: URL;
  let fingerprint: string;

  beforeAll(async () => {
    const dir = tempDir();
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:P-256",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=fake-pve",
        "-keyout",
        join(dir, "key.pem"),
        "-out",
        join(dir, "cert.pem"),
      ],
      { stdio: "ignore" },
    );
    const cert = readFileSync(join(dir, "cert.pem"));
    fingerprint = new X509Certificate(cert).fingerprint256;
    server = createServer({ key: readFileSync(join(dir, "key.pem")), cert }, (_req, res) =>
      res.end(),
    );
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = new URL(`https://127.0.0.1:${(server.address() as AddressInfo).port}`);
  });

  afterAll(() => {
    server?.close();
  });

  it("reads the fingerprint of a self-signed certificate without trusting it", async () => {
    await expect(probeCertificate(url)).resolves.toEqual({
      fingerprint,
      subject: "fake-pve",
      trusted: false,
    });
  });

  it("fails clearly when nothing listens", async () => {
    await expect(probeCertificate(new URL("https://127.0.0.1:1"), 2_000)).rejects.toMatchObject({
      code: "PVE_UNREACHABLE",
    });
  });
});
