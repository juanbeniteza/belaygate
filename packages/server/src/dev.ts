import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProxmoxAdapter, type FetchLike } from "@belaygate/adapter-proxmox";
import { createFakePve, TEST_TOKEN_ID, TEST_TOKEN_SECRET } from "@belaygate/fake-pve";
import { generateAgentToken } from "./auth.js";
import { parseConfig } from "./config.js";
import { type RunningGateway, startGateway } from "./runtime.js";

/** Policy for dev mode. It matches the fake cluster: guest 100 is tagged critical, 101 dev. */
export const DEV_POLICY = `# belaygate dev policy (fake cluster). Edit it and send SIGHUP to reload.
version: 1
defaults:
  decision: deny
  approval: { expires: 15m, channels: [cli] }
protected:
  decision: deny
  targets:
    - { provider: pve, tags: [critical] }
    - { provider: pve, kind: node }
rules:
  - id: reads
    match: { risk: read }
    decision: allow
  - id: snapshots
    match: { tool: pve_snapshot_create }
    decision: allow
  - id: start-anything
    match: { tool: pve_guest_start }
    decision: allow
  - id: power-ask
    match: { tool: [pve_guest_shutdown, pve_guest_stop, pve_guest_reboot] }
    decision: ask
  - id: power-dev
    match: { tool: [pve_guest_shutdown, pve_guest_reboot], target: { tags: [dev] } }
    decision: allow
  - id: config-with-snapshot
    match: { tool: pve_guest_config_set }
    decision: ask
    snapshot: before
  - id: rollback
    match: { tool: [pve_snapshot_rollback, gate_rollback_last] }
    decision: ask
  - id: no-irreversible
    match: { risk: irreversible }
    decision: deny
`;

/**
 * Runs a complete gateway against an in-process fake Proxmox cluster, with a throwaway
 * state directory and a fresh agent token. Nothing here touches a real system.
 */
export async function startDev(
  port: number,
  host = "127.0.0.1",
): Promise<{ running: RunningGateway; token: string; dir: string }> {
  const dir = mkdtempSync(join(tmpdir(), "belaygate-dev-"));
  const policyPath = join(dir, "policy.yaml");
  writeFileSync(policyPath, DEV_POLICY, { mode: 0o644 });
  const { token, sha256 } = generateAgentToken();
  const configText = `listen: { host: "${host}", port: ${port} }
policy: policy.yaml
state_dir: state
agents:
  - { name: dev-agent, token_sha256: "${sha256}" }
proxmox:
  url: http://fake-pve.invalid:8006
  token_file: unused
`;
  const configPath = join(dir, "belaygate.yaml");
  writeFileSync(configPath, configText, { mode: 0o600 });

  const fake = createFakePve({ taskDurationMs: 300 });
  const fetch: FetchLike = (url, init) =>
    fake.app.request(url, init as unknown as RequestInit) as Promise<Response>;
  const adapter = createProxmoxAdapter({
    baseUrl: "http://fake-pve.invalid:8006",
    allowInsecureHttp: true,
    tokenId: TEST_TOKEN_ID,
    tokenSecret: TEST_TOKEN_SECRET,
    fetch,
    taskPollMs: 50,
  });
  const running = await startGateway({
    loaded: parseConfig(configText, configPath),
    adapters: [adapter],
  });
  return { running, token, dir };
}
