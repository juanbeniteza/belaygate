import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import type { Server } from "node:http";
import { join } from "node:path";
import { createProxmoxAdapter } from "@belaygate/adapter-proxmox";
import {
  ApprovalBroker,
  AuditLog,
  BelaygateError,
  Policy,
  type ProviderAdapter,
  parseDuration,
  sha256Hex,
} from "@belaygate/core";
import { serve } from "@hono/node-server";
import type { Hono } from "hono";
import { createAdminApp, listenAdmin } from "./admin.js";
import { ApprovalState } from "./approval-state.js";
import { type ApprovalChannel, cliChannel, ntfyChannel } from "./channels.js";
import {
  checkPolicyPermissions,
  type LoadedConfig,
  parsePveToken,
  readSecretFile,
} from "./config.js";
import { Gateway } from "./gateway.js";
import { createHttpApp } from "./http.js";
import { pruneSnapshots } from "./prune.js";
import {
  JsonlAuditSink,
  loadAuditHead,
  RecentAuditSink,
  SnapshotLedger,
  writeFileAtomic,
} from "./storage.js";

export interface StartOptions {
  loaded: LoadedConfig;
  /** Replaces the adapters built from the config (dev mode and tests). */
  adapters?: ProviderAdapter[];
  /** For ntfy requests (tests). */
  fetch?: typeof fetch;
  /** Start the HTTP listener and admin socket. Default true. */
  listen?: boolean;
  log?: (message: string) => void;
  now?: () => number;
}

export interface RunningGateway {
  gateway: Gateway;
  app: Hono;
  audit: AuditLog;
  ledger: SnapshotLedger;
  recent: RecentAuditSink;
  adminSocket: string;
  /** Address the HTTP server listens on, when listening. */
  url?: string;
  reload(): Promise<{ ok: true } | { ok: false; error: string }>;
  prune(): Promise<unknown>;
  close(): Promise<void>;
}

const HOUR = 3_600_000;

/**
 * Builds and starts a gateway from a loaded config. Any problem with the policy, secrets,
 * state directory or audit chain stops startup: the gateway never runs half-configured.
 */
export async function startGateway(options: StartOptions): Promise<RunningGateway> {
  const { config, resolvePath } = options.loaded;
  const log = options.log ?? ((m: string) => console.error(m));
  const now = options.now ?? Date.now;

  // State directory: owner only, because it holds the signing key and the admin socket.
  const stateDir = resolvePath(config.state_dir);
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const stateMode = statSync(stateDir).mode & 0o777;
  if ((stateMode & 0o077) !== 0) {
    throw new BelaygateError(
      "STATE_DIR_PERMISSIONS",
      `state directory ${stateDir} is accessible by group or others (mode ${stateMode.toString(8)}); run: chmod 700 ${stateDir}`,
    );
  }

  const policyPath = resolvePath(config.policy);
  const readPolicy = (): { policy: Policy; hash: string } => {
    checkPolicyPermissions(policyPath);
    const text = readFileSync(policyPath, "utf8");
    return { policy: Policy.fromYaml(text), hash: sha256Hex(text) };
  };
  let current = readPolicy();

  const keyPath = join(stateDir, "link.key");
  if (!existsSync(keyPath)) writeFileAtomic(keyPath, `${randomBytes(32).toString("hex")}\n`);
  const linkKey = Buffer.from(readSecretFile(keyPath, "link signing key"), "hex");
  if (linkKey.length < 32)
    throw new BelaygateError("LINK_KEY", `${keyPath} must hold at least 32 bytes of hex`);

  const auditPath = join(stateDir, "audit.jsonl");
  const { head, records } = loadAuditHead(auditPath);
  const recent = new RecentAuditSink();
  recent.records.push(...records);
  const audit = new AuditLog([new JsonlAuditSink(auditPath), recent], { head });

  const ledger = new SnapshotLedger(join(stateDir, "snapshots.json"));

  const adapters = options.adapters ?? [buildProxmoxAdapter(options.loaded)];

  const channels: ApprovalChannel[] = [cliChannel];
  if (config.approvals.ntfy) {
    const n = config.approvals.ntfy;
    channels.push(
      ntfyChannel({
        url: n.url,
        topic: n.topic,
        linkKey,
        ...(n.token_file && { token: readSecretFile(resolvePath(n.token_file), "ntfy token") }),
        ...(config.public_url && { publicUrl: config.public_url }),
        ...(options.fetch && { fetch: options.fetch }),
      }),
    );
  }

  // Pending approvals survive restarts.
  const approvalState = new ApprovalState(join(stateDir, "approvals.json"), now);
  const broker = new ApprovalBroker(approvalState, { now });
  const gateway = new Gateway({
    adapters,
    policy: () => current.policy,
    audit,
    recentAudit: () => recent.records,
    broker,
    channels,
    ledger,
    state: approvalState,
    now,
  });

  await audit.append({
    event: "gateway_started",
    result: "ok",
    detail: { tools: gateway.listTools().length, channels: channels.map((c) => c.id) },
  });
  await audit.append({
    event: "policy_loaded",
    result: "ok",
    detail: { path: policyPath, sha256: current.hash },
  });

  const reload = async (): Promise<{ ok: true } | { ok: false; error: string }> => {
    try {
      const next = readPolicy();
      gateway.checkPolicyChannels(next.policy);
      current = next;
      await audit.append({
        event: "policy_loaded",
        result: "ok",
        detail: { path: policyPath, sha256: next.hash },
      });
      log(`policy reloaded (${next.hash.slice(0, 12)})`);
      return { ok: true };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      await audit
        .append({
          event: "policy_rejected",
          result: "error",
          error: { code: "POLICY_RELOAD", message: error },
        })
        .catch(() => undefined);
      log(`policy reload rejected, keeping the previous policy: ${error}`);
      return { ok: false, error };
    }
  };

  const ttlMs = parseDuration(config.snapshots.ttl);
  const prune = () =>
    pruneSnapshots(gateway, ledger, adapters, audit, { ttlMs, keep: config.snapshots.keep, now });

  const app = createHttpApp({ gateway, agents: () => config.agents, linkKey, now });
  const adminSocket = config.admin_socket
    ? resolvePath(config.admin_socket)
    : join(stateDir, "admin.sock");

  let httpServer: ReturnType<typeof serve> | undefined;
  let adminServer: Server | undefined;
  let timer: NodeJS.Timeout | undefined;
  let url: string | undefined;

  if (options.listen !== false) {
    adminServer = await listenAdmin(
      createAdminApp({ gateway, recentAudit: () => recent.records, reload, prune }),
      adminSocket,
    );
    url = await new Promise<string>((resolve, reject) => {
      const s = serve(
        { fetch: app.fetch, hostname: config.listen.host, port: config.listen.port },
        (info) => resolve(`http://${config.listen.host}:${info.port}`),
      );
      s.once("error", reject);
      httpServer = s;
    });
    const tick = () => {
      prune()
        .then((r) => {
          if (r.deleted.length > 0) log(`pruned ${r.deleted.length} gateway snapshot(s)`);
          for (const f of r.failed) log(`could not prune ${f.name} on ${f.target}: ${f.error}`);
        })
        .catch((err: unknown) => log(`snapshot pruning failed: ${(err as Error).message}`));
    };
    tick();
    timer = setInterval(tick, HOUR);
    timer.unref();
  }

  return {
    gateway,
    app,
    audit,
    ledger,
    recent,
    adminSocket,
    ...(url !== undefined && { url }),
    reload,
    prune,
    async close() {
      if (timer) clearInterval(timer);
      await Promise.all([
        new Promise<void>((r) => (httpServer ? httpServer.close(() => r()) : r())),
        new Promise<void>((r) => (adminServer ? adminServer.close(() => r()) : r())),
      ]);
    },
  };
}

function buildProxmoxAdapter(loaded: LoadedConfig): ProviderAdapter {
  const { config, resolvePath } = loaded;
  const pve = config.proxmox;
  const { tokenId, tokenSecret } = parsePveToken(
    readSecretFile(resolvePath(pve.token_file), "Proxmox token file"),
  );
  if (pve.insecure_skip_verify) {
    console.error(
      "warning: proxmox.insecure_skip_verify is set; anyone on the network path can steal the API token",
    );
  }
  return createProxmoxAdapter({
    baseUrl: pve.url,
    tokenId,
    tokenSecret,
    tls: {
      ...(pve.fingerprint !== undefined && { fingerprint: pve.fingerprint }),
      ...(pve.ca_file !== undefined && { ca: readFileSync(resolvePath(pve.ca_file), "utf8") }),
      ...(pve.insecure_skip_verify && { insecureSkipVerify: true }),
    },
  });
}
