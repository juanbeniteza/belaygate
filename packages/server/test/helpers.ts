import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProxmoxAdapter, type FetchLike } from "@belaygate/adapter-proxmox";
import { createFakePve, TEST_TOKEN_ID, TEST_TOKEN_SECRET } from "@belaygate/fake-pve";
import { generateAgentToken } from "../src/auth.js";
import { parseConfig } from "../src/config.js";
import { DEV_POLICY } from "../src/dev.js";
import { type RunningGateway, startGateway } from "../src/runtime.js";

const dirs: string[] = [];
const running: RunningGateway[] = [];

export async function cleanup(): Promise<void> {
  for (const r of running.splice(0)) await r.close();
  for (const d of dirs.splice(0)) {
    chmodSync(d, 0o700);
    rmSync(d, { recursive: true, force: true });
  }
}

export function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "belaygate-test-"));
  dirs.push(d);
  return d;
}

export interface HarnessOptions {
  policy?: string;
  extraConfig?: string;
  listen?: boolean;
  fetch?: typeof fetch;
  now?: () => number;
  /** Runs after the policy is written and before the gateway starts. */
  prepare?: (dir: string) => void;
}

/** A full gateway (no network listeners) over an in-process fake cluster. */
export async function harness(options: HarnessOptions = {}) {
  const dir = tempDir();
  writeFileSync(join(dir, "policy.yaml"), options.policy ?? DEV_POLICY, { mode: 0o644 });
  const a = generateAgentToken();
  const b = generateAgentToken();
  const configText = `listen: { host: 127.0.0.1, port: 0 }
policy: policy.yaml
state_dir: state
agents:
  - { name: agent-a, token_sha256: "${a.sha256}" }
  - { name: agent-b, token_sha256: "${b.sha256}" }
proxmox:
  url: https://pve.example.invalid:8006
  token_file: unused
${options.extraConfig ?? ""}`;
  options.prepare?.(dir);
  const fake = createFakePve({ taskDurationMs: 0 });
  const fetch: FetchLike = (url, init) =>
    fake.app.request(url, init as unknown as RequestInit) as Promise<Response>;
  const adapter = createProxmoxAdapter({
    baseUrl: "http://fake-pve.invalid:8006",
    allowInsecureHttp: true,
    tokenId: TEST_TOKEN_ID,
    tokenSecret: TEST_TOKEN_SECRET,
    fetch,
    taskPollMs: 1,
  });
  const gw = await startGateway({
    loaded: parseConfig(configText, join(dir, "belaygate.yaml")),
    adapters: [adapter],
    listen: options.listen ?? false,
    log: () => undefined,
    ...(options.fetch && { fetch: options.fetch }),
    ...(options.now && { now: options.now }),
  });
  running.push(gw);
  const guest = (vmid: number) => {
    const g = fake.cluster.guests.find((x) => x.vmid === vmid);
    if (!g) throw new Error(`no guest ${vmid}`);
    return g;
  };
  return {
    dir,
    stateDir: join(dir, "state"),
    gw,
    fake,
    guest,
    tokens: { a: a.token, b: b.token },
    call: (name: string, args: unknown, agent = "agent-a") =>
      // biome-ignore lint/suspicious/noExplicitAny: tests inspect heterogeneous results.
      gw.gateway.call(agent, name, args) as Promise<any>,
    /** Records after startup (gateway_started and policy_loaded). */
    audit: () => gw.recent.records.slice(2),
  };
}
