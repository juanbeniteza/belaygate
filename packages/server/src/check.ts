import { readFileSync } from "node:fs";
import {
  createTools,
  guestTarget,
  listGuests,
  PveClient,
  type PveClientOptions,
  type SnapshotReportRow,
  snapshotReport,
} from "@belaygate/adapter-proxmox";
import { BelaygateError, Policy } from "@belaygate/core";
import {
  checkPolicyPermissions,
  type LoadedConfig,
  parsePveToken,
  readSecretFile,
} from "./config.js";

/** Proxmox connection options from the gateway config. Reads the token file. */
export function proxmoxOptions(loaded: LoadedConfig): PveClientOptions {
  const { config, resolvePath } = loaded;
  const pve = config.proxmox;
  const { tokenId, tokenSecret } = parsePveToken(
    readSecretFile(resolvePath(pve.token_file), "Proxmox token file"),
  );
  return {
    baseUrl: pve.url,
    tokenId,
    tokenSecret,
    tls: {
      ...(pve.fingerprint !== undefined && { fingerprint: pve.fingerprint }),
      ...(pve.ca_file !== undefined && { ca: readFileSync(resolvePath(pve.ca_file), "utf8") }),
      ...(pve.insecure_skip_verify && { insecureSkipVerify: true }),
    },
  };
}

export interface ClusterReport {
  version: string;
  nodes: number;
  guests: SnapshotReportRow[];
}

/** Connects with the given client and checks every guest for snapshot support. */
export async function clusterReport(client: PveClient): Promise<ClusterReport> {
  const [version, nodes, guests] = await Promise.all([
    client.get<{ version: string }>("/version"),
    client.get<unknown[]>("/nodes"),
    listGuests(client),
  ]);
  return {
    version: version.version,
    nodes: nodes.length,
    guests: await snapshotReport(client, guests),
  };
}

export interface SnapshotBlock {
  tool: string;
  rule: string | undefined;
  vmids: number[];
}

/**
 * Tools that the policy lets agents use on a guest but only with a snapshot first, for
 * guests that cannot be snapshotted. The gateway refuses those calls.
 */
export async function snapshotBlocks(
  client: PveClient,
  policy: Policy,
  agents: readonly string[],
): Promise<SnapshotBlock[]> {
  const guests = await listGuests(client);
  const report = await snapshotReport(client, guests);
  const unsupported = new Set(report.filter((r) => !r.snapshot).map((r) => r.vmid));
  const tools = createTools(client).filter((t) => t.risk !== "read");
  const blocks = new Map<string, SnapshotBlock>();
  for (const g of guests) {
    if (!unsupported.has(g.vmid)) continue;
    for (const tool of tools) {
      for (const agent of agents) {
        const ev = policy.evaluate({
          agent,
          tool: tool.name,
          risk: tool.risk,
          targets: [guestTarget(g)],
        });
        if (ev.snapshotTargets.length === 0) continue;
        const b = blocks.get(tool.name) ?? { tool: tool.name, rule: ev.rule, vmids: [] };
        if (!b.vmids.includes(g.vmid)) b.vmids.push(g.vmid);
        blocks.set(tool.name, b);
      }
    }
  }
  return [...blocks.values()];
}

export interface CheckResult {
  policy: { rules: number; defaultDecision: string };
  cluster: ClusterReport;
  blocks: SnapshotBlock[];
}

/**
 * Checks a gateway config end to end without starting the gateway: the policy file, the
 * Proxmox connection and token, and which guests can be snapshotted. Throws on the first
 * problem that would stop the gateway.
 */
export async function runCheck(
  loaded: LoadedConfig,
  options: { client?: PveClient } = {},
): Promise<CheckResult> {
  const policyPath = loaded.resolvePath(loaded.config.policy);
  checkPolicyPermissions(policyPath);
  let policy: Policy;
  try {
    policy = Policy.fromYaml(readFileSync(policyPath, "utf8"));
  } catch (err) {
    throw new BelaygateError("POLICY_INVALID", `policy ${policyPath}: ${(err as Error).message}`);
  }
  const client = options.client ?? new PveClient(proxmoxOptions(loaded));
  const cluster = await clusterReport(client);
  const blocks = await snapshotBlocks(
    client,
    policy,
    loaded.config.agents.map((a) => a.name),
  );
  return {
    policy: {
      rules: policy.document.rules.length,
      defaultDecision: policy.document.defaults.decision,
    },
    cluster,
    blocks,
  };
}

/** Plain-text snapshot section shared by `check` and `init`. */
export function formatSnapshotReport(rows: readonly SnapshotReportRow[]): string {
  const bad = rows.filter((r) => !r.snapshot);
  const head = `Snapshots: ${rows.length - bad.length} of ${rows.length} guest(s) can be snapshotted.`;
  if (bad.length === 0) return head;
  const lines = bad.map(
    (r) => `  ${String(r.vmid).padEnd(6)} ${clip(r.name, 20).padEnd(20)} ${r.reason ?? ""}`,
  );
  return [head, "These cannot:", ...lines].join("\n");
}

export function formatBlocks(blocks: readonly SnapshotBlock[]): string {
  if (blocks.length === 0) return "";
  return [
    "Your policy requires a snapshot first for these, so the gateway refuses them on the guests above:",
    ...blocks.map(
      (b) =>
        `  ${b.tool}${b.rule ? ` (rule ${b.rule})` : ""}: ${b.vmids.sort((x, y) => x - y).join(", ")}`,
    ),
  ].join("\n");
}

function clip(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}
