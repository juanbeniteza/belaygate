import {
  chmodSync,
  chownSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { basename, join, resolve } from "node:path";
import { connect } from "node:tls";
import { normalizeFingerprint, PveClient, type PveClientOptions } from "@belaygate/adapter-proxmox";
import { BelaygateError } from "@belaygate/core";
import { generateAgentToken } from "./auth.js";
import { type ClusterReport, clusterReport } from "./check.js";
import { parseConfig } from "./config.js";

/** Asks the person running `belaygate init`. A test passes a scripted one. */
export interface Prompter {
  ask(question: string, fallback?: string): Promise<string>;
  /** Like ask, but the answer is not echoed. */
  secret(question: string): Promise<string>;
  say(text: string): void;
}

export interface CertProbe {
  /** SHA-256 fingerprint of the server certificate, colon-separated upper case. */
  fingerprint: string;
  subject: string;
  /** The system's CAs trust the certificate for this host name. */
  trusted: boolean;
}

export interface InitOptions {
  /** Folder for belaygate.yaml, pve.token and policy.yaml. */
  dir: string;
  prompter: Prompter;
  /** Replace an existing belaygate.yaml (kept as belaygate.yaml.bak). */
  force?: boolean;
  /** Policy written when the folder has none. */
  policyTemplate: string;
  /** Owner of the token file and group of the config, when run as root for a service user. */
  serviceUser?: { uid: number; gid: number };
  /** state_dir to write into the config. Default /var/lib/belaygate with a service user, else ./state. */
  stateDir?: string;
  /** Addresses offered as the listen address. Default: this machine's IPv4 addresses. */
  addresses?: string[];
  /**
   * Running in the Docker image: listen on all of the container's interfaces (Docker's `-p`
   * decides who can reach it), keep state in the image's volume, and ask for the Docker
   * host's address for the connect commands instead.
   */
  container?: boolean;
  probe?: (url: URL) => Promise<CertProbe>;
  client?: (options: PveClientOptions) => PveClient;
}

export interface InitResult {
  dir: string;
  configPath: string;
  /** The agent's bearer token. Shown once; only its hash is stored. */
  agentToken: string;
  agentName: string;
  mcpUrl: string;
  report: ClusterReport;
  wrotePolicy: boolean;
}

const TOKEN_ID = /^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+![A-Za-z][A-Za-z0-9._-]*$/;
const AGENT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const HOST_NAME =
  /^(?=.{1,253}$)[A-Za-z0-9]([A-Za-z0-9-]{0,62}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,62}[A-Za-z0-9])?)*$/;

function askListenAddress(p: Prompter, addresses: readonly string[]): Promise<string> {
  p.say(
    "\nbelaygate listens on an address of this machine. Your agent connects to it, so pick one\nit can reach (LAN or VPN, never a public address).",
  );
  if (addresses.length > 0) p.say(`This machine has: ${addresses.join(", ")}`);
  return askUntil(
    p,
    () => p.ask("Listen address", addresses[0] ?? "127.0.0.1"),
    (a) => {
      const h = a.trim();
      if (isIP(h) === 0) throw new BelaygateError("INIT_INPUT", "enter an IP address");
      return h;
    },
  );
}
const PLACEHOLDER_HASH = /token_sha256:\s*"?0{64}"?/;

/** Accepts `10.0.0.5`, `pve.lan`, `pve.lan:8006` or a full https URL; defaults to port 8006. */
export function normalizeProxmoxUrl(input: string): URL {
  const text = input.trim();
  if (text === "") throw new BelaygateError("INIT_INPUT", "enter the Proxmox address");
  let url: URL;
  try {
    url = new URL(/^[a-z]+:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    throw new BelaygateError("INIT_INPUT", `not an address: ${text}`);
  }
  if (url.protocol !== "https:") {
    throw new BelaygateError("INIT_INPUT", "the Proxmox API uses https");
  }
  if (url.port === "") url.port = "8006";
  url.pathname = "/";
  url.search = "";
  url.hash = "";
  return url;
}

/** Reads the server certificate without trusting it, so the person can compare fingerprints. */
export function probeCertificate(url: URL, timeoutMs = 10_000): Promise<CertProbe> {
  return new Promise((resolvePromise, reject) => {
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const socket = connect({
      host,
      port: Number(url.port || 443),
      rejectUnauthorized: false,
      ...(isIP(host) === 0 && { servername: host }),
    });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new BelaygateError("PVE_UNREACHABLE", `no answer from ${url.host}`));
    }, timeoutMs);
    socket.once("secureConnect", () => {
      clearTimeout(timer);
      const cert = socket.getPeerCertificate();
      const trusted = socket.authorized;
      socket.end();
      if (!cert?.fingerprint256) {
        reject(new BelaygateError("PVE_UNREACHABLE", `${url.host} sent no certificate`));
        return;
      }
      const cn = cert.subject?.CN;
      resolvePromise({
        fingerprint: cert.fingerprint256.toUpperCase(),
        subject: Array.isArray(cn) ? cn.join(", ") : (cn ?? ""),
        trusted,
      });
    });
    socket.once("error", (err) => {
      clearTimeout(timer);
      reject(
        new BelaygateError("PVE_UNREACHABLE", `cannot connect to ${url.host}: ${err.message}`),
      );
    });
  });
}

/** Non-internal IPv4 addresses of this machine, for the listen address prompt. */
export function localAddresses(): string[] {
  return Object.values(networkInterfaces())
    .flat()
    .filter((a) => a && a.family === "IPv4" && !a.internal)
    .map((a) => (a as { address: string }).address);
}

async function askUntil<T>(
  prompter: Prompter,
  ask: () => Promise<string>,
  parse: (answer: string) => T,
): Promise<T> {
  for (let i = 0; ; i++) {
    const answer = await ask();
    try {
      return parse(answer);
    } catch (err) {
      // Scripted or piped input gets no second chance: fail instead of looping.
      if (i >= 4) throw err;
      prompter.say(`  ${(err as Error).message}`);
    }
  }
}

/**
 * Interactive setup: checks the Proxmox certificate and token, then writes belaygate.yaml,
 * pve.token and (if missing) policy.yaml. Nothing is written until the connection works.
 */
export async function runInit(options: InitOptions): Promise<InitResult> {
  const { prompter: p } = options;
  const dir = resolve(options.dir);
  const configPath = join(dir, "belaygate.yaml");
  if (existsSync(configPath) && !options.force) {
    if (!PLACEHOLDER_HASH.test(readFileSync(configPath, "utf8"))) {
      throw new BelaygateError(
        "INIT_EXISTS",
        `${configPath} is already set up. To replace it, run again with --force (the old file is kept as belaygate.yaml.bak).`,
      );
    }
  }

  p.say(`belaygate setup. Files go to ${dir}. Nothing is written until Proxmox answers.\n`);

  // 1. Proxmox address and certificate.
  const url = await askUntil(
    p,
    () => p.ask("Proxmox address (IP, host name or https://host:8006)"),
    normalizeProxmoxUrl,
  );
  const cert = await (options.probe ?? probeCertificate)(url);
  let fingerprint: string | undefined;
  if (cert.trusted) {
    p.say(`The certificate of ${url.hostname} is trusted by this system.\n`);
  } else {
    fingerprint = normalizeFingerprint(cert.fingerprint);
    p.say(
      `\n${url.host} uses a self-signed certificate${cert.subject ? ` (${cert.subject})` : ""}:\n  ${fingerprint}\n\nOn the Proxmox node, run \`pvenode cert info\`. The fingerprint of pve-ssl.pem must be the same.\nbelaygate will accept only this certificate, so no one in between can read the token.\n`,
    );
    const same = await p.ask("Is it the same? (yes/no)", "no");
    if (!/^y(es)?$/i.test(same.trim())) {
      throw new BelaygateError("INIT_ABORTED", "Certificate not confirmed. Nothing was written.");
    }
  }

  // 2. Proxmox API token.
  p.say(`
belaygate needs a Proxmox API token. To make a read-only one, run on a Proxmox node:
  pveum user add belaygate@pve
  pveum user token add belaygate@pve gateway --privsep 0
  pveum acl modify / --users belaygate@pve --roles PVEAuditor
To let the agent change guests later, see docs/proxmox-token.md.
`);
  const tokenId = await askUntil(
    p,
    () => p.ask("Token ID", "belaygate@pve!gateway"),
    (a) => {
      const id = a.trim();
      if (!TOKEN_ID.test(id)) {
        throw new BelaygateError("INIT_INPUT", "a token ID looks like user@realm!name");
      }
      return id;
    },
  );
  const tokenSecret = await askUntil(
    p,
    () => p.secret("Token secret (the value pveum printed; hidden)"),
    (a) => {
      const s = a.trim();
      if (s === "" || /\s/.test(s)) {
        throw new BelaygateError("INIT_INPUT", "paste the secret, one line without spaces");
      }
      return s;
    },
  );

  const clientOptions: PveClientOptions = {
    baseUrl: url.origin,
    tokenId,
    tokenSecret,
    tls: fingerprint ? { fingerprint } : {},
    timeoutMs: 15_000,
  };
  let report: ClusterReport;
  try {
    const client = options.client ? options.client(clientOptions) : new PveClient(clientOptions);
    report = await clusterReport(client);
  } catch (err) {
    throw new BelaygateError(
      "INIT_PROXMOX",
      `Proxmox did not accept the connection: ${(err as Error).message}. Nothing was written.`,
    );
  }
  p.say(
    `\nConnected: Proxmox VE ${report.version}, ${report.nodes} node(s), ${report.guests.length} guest(s) visible.`,
  );
  if (report.guests.length === 0) {
    p.say("The token sees no guests. Give it the PVEAuditor role on / (see above).");
  }

  // 3. Where agents connect, and the agent's name.
  let host: string;
  let publicHost: string;
  if (options.container) {
    host = "0.0.0.0";
    p.say(
      "\nIn the container, belaygate listens on all interfaces; `docker run -p` decides who can\nreach it. Publish the port only on a LAN or VPN address, never a public one.",
    );
    publicHost = await askUntil(
      p,
      () => p.ask("Address of the Docker host, for the agent to connect to"),
      (a) => {
        const h = a.trim().replace(/^\[|\]$/g, "");
        if (isIP(h) === 0 && !HOST_NAME.test(h)) {
          throw new BelaygateError("INIT_INPUT", "enter an IP address or host name");
        }
        return h;
      },
    );
  } else {
    host = await askListenAddress(p, options.addresses ?? localAddresses());
    publicHost = host;
  }

  const port = await askUntil(
    p,
    () => p.ask("Port", "8787"),
    (a) => {
      const n = Number(a.trim());
      if (!Number.isInteger(n) || n < 1 || n > 65535) {
        throw new BelaygateError("INIT_INPUT", "enter a port between 1 and 65535");
      }
      return n;
    },
  );
  const agentName = await askUntil(
    p,
    () => p.ask("Name for your agent (shows in approvals and the audit log)", "claude"),
    (a) => {
      const n = a.trim();
      if (!AGENT_NAME.test(n)) {
        throw new BelaygateError("INIT_INPUT", "letters, digits, dot, dash or underscore");
      }
      return n;
    },
  );

  // 4. Write the files.
  const user = options.serviceUser;
  const stateDir = options.stateDir ?? (user || options.container ? "/var/lib/belaygate" : "state");
  const tokenPath = join(dir, "pve.token");
  const policyPath = join(dir, "policy.yaml");
  const agent = generateAgentToken();
  const configText = renderConfig({
    host,
    port,
    agentName,
    tokenSha256: agent.sha256,
    url: url.origin,
    fingerprint,
    tokenPath,
    stateDir,
  });
  parseConfig(configText, configPath); // never write a config the gateway would reject

  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o750 });
    if (user) chownSync(dir, 0, user.gid);
  }
  writeSecret(tokenPath, `${tokenId}=${tokenSecret}\n`, user);
  const wrotePolicy = !existsSync(policyPath);
  if (wrotePolicy) {
    writeFileSync(policyPath, options.policyTemplate, { mode: 0o644 });
    chmodSync(policyPath, 0o644);
  }
  if (existsSync(configPath)) renameSync(configPath, `${configPath}.bak`);
  writeFileSync(configPath, configText, { mode: user ? 0o640 : 0o600 });
  if (user) chownSync(configPath, 0, user.gid);

  return {
    dir,
    configPath,
    agentToken: agent.token,
    agentName,
    mcpUrl: `http://${isIP(publicHost) === 6 ? `[${publicHost}]` : publicHost}:${port}/mcp`,
    report,
    wrotePolicy,
  };
}

function writeSecret(path: string, content: string, user?: { uid: number; gid: number }) {
  writeFileSync(path, content, { mode: 0o600 });
  chmodSync(path, 0o600);
  if (user) chownSync(path, user.uid, user.gid);
}

function renderConfig(c: {
  host: string;
  port: number;
  agentName: string;
  tokenSha256: string;
  url: string;
  fingerprint: string | undefined;
  tokenPath: string;
  stateDir: string;
}): string {
  const q = (s: string) => JSON.stringify(s);
  return `# belaygate gateway config, written by \`belaygate init\`. Reference: docs/server.md
listen:
  host: ${q(c.host)}
  port: ${c.port}

policy: policy.yaml
state_dir: ${q(c.stateDir)}

# One entry per agent. Add more with: belaygate agent-token --name NAME
agents:
  - name: ${q(c.agentName)}
    token_sha256: ${q(c.tokenSha256)}

proxmox:
  url: ${q(c.url)}
  token_file: ${q(c.tokenPath)}
${c.fingerprint ? `  fingerprint: ${q(c.fingerprint)}\n` : ""}
# Approve from your phone: see docs/getting-started.md (ntfy).
# approvals:
#   ntfy:
#     url: https://ntfy.sh
#     topic: belaygate-change-this-to-something-random

snapshots:
  ttl: 7d
  keep: 3
`;
}

/** The uid and gid of a local user, from /etc/passwd. */
export function lookupUser(
  name: string,
  passwd = "/etc/passwd",
): { uid: number; gid: number } | undefined {
  let text: string;
  try {
    text = readFileSync(passwd, "utf8");
  } catch {
    return undefined;
  }
  for (const line of text.split("\n")) {
    const [user, , uid, gid] = line.split(":");
    if (user === name && uid && gid) return { uid: Number(uid), gid: Number(gid) };
  }
  return undefined;
}

/** The example policy shipped with the package, without the editor schema hint. */
export function examplePolicy(): string {
  for (const rel of ["../share/policy.example.yaml", "../../../examples/policy.yaml"]) {
    const file = new URL(rel, import.meta.url);
    if (existsSync(file)) {
      return readFileSync(file, "utf8").replace(/^# yaml-language-server:.*\n/, "");
    }
  }
  throw new BelaygateError("INIT_POLICY", "the example policy is missing from this install");
}

/** Prompts on a terminal; the secret is read with echo off. Piped input works line by line. */
export const DEFAULT_CONFIG_DIR = "/etc/belaygate";

export interface InitInstance {
  /** Name for the MCP server entry and, for a second systemd instance, its service. */
  name: string;
  /** state_dir for the config; undefined keeps runInit's default. */
  stateDir?: string;
  /** Commands that start the gateway. */
  start: string[];
  /** ` --config FILE` when the CLI would not find the config by itself, else "". */
  configFlag: string;
}

/**
 * How a gateway set up in `dir` is named and started. One gateway talks to one Proxmox
 * cluster, so a second cluster gets a second config directory (`init --dir`). With a service
 * user, that second gateway needs its own systemd service and state directory, so the two
 * do not share an audit log or admin socket.
 */
export function initInstance(dir: string, options: { serviceUser: boolean; dirGiven: boolean }) {
  const abs = resolve(dir);
  const configPath = join(abs, "belaygate.yaml");
  const base = basename(abs);
  const isDefault = options.serviceUser && abs === DEFAULT_CONFIG_DIR;
  let name = "belaygate";
  if (options.dirGiven && !isDefault && /^[a-z0-9][a-z0-9_.-]{0,40}$/.test(base)) {
    name = base.startsWith("belaygate") ? base : `belaygate-${base}`;
  }
  const configFlag = isDefault ? "" : ` --config ${configPath}`;
  if (!options.serviceUser) {
    return { name, start: [`belaygate serve${configFlag}`], configFlag } satisfies InitInstance;
  }
  if (isDefault || name === "belaygate") {
    return { name, start: ["systemctl enable --now belaygate"], configFlag } satisfies InitInstance;
  }
  const unit = `/etc/systemd/system/${name}.service`;
  return {
    name,
    stateDir: `/var/lib/${name}`,
    start: [
      `sed -e 's#${DEFAULT_CONFIG_DIR}/belaygate.yaml#${configPath}#' -e 's#^StateDirectory=belaygate$#StateDirectory=${name}#' /etc/systemd/system/belaygate.service > ${unit}`,
      `systemctl daemon-reload && systemctl enable --now ${name}`,
    ],
    configFlag,
  } satisfies InitInstance;
}

export class TerminalPrompter implements Prompter {
  private buffer = "";
  private waiting: ((line: string | undefined) => void) | undefined;
  private hidden = false;
  private ended = false;
  private readonly onData = (chunk: string) => this.feed(chunk);
  private readonly onEnd = () => {
    this.ended = true;
    this.flush();
  };

  private readonly input: NodeJS.ReadStream;
  private readonly output: NodeJS.WriteStream;

  constructor(
    input: NodeJS.ReadStream = process.stdin,
    output: NodeJS.WriteStream = process.stdout,
  ) {
    this.input = input;
    this.output = output;
    input.setEncoding("utf8");
    input.on("data", this.onData);
    input.on("end", this.onEnd);
  }

  say(text: string): void {
    this.output.write(`${text}\n`);
  }

  ask(question: string, fallback?: string): Promise<string> {
    this.output.write(`${question}${fallback !== undefined ? ` [${fallback}]` : ""}: `);
    return this.line().then((l) => {
      // A terminal echoes the answer and the Enter key; piped input does not.
      if (this.input.isTTY !== true) this.output.write("\n");
      const answer = (l ?? "").trim();
      return answer === "" && fallback !== undefined ? fallback : answer;
    });
  }

  async secret(question: string): Promise<string> {
    this.output.write(`${question}: `);
    const tty = this.input.isTTY === true;
    if (tty) {
      this.input.setRawMode(true);
      this.hidden = true;
    }
    try {
      return (await this.line()) ?? "";
    } finally {
      if (tty) {
        this.input.setRawMode(false);
        this.hidden = false;
      }
      this.output.write("\n");
    }
  }

  close(): void {
    this.input.off("data", this.onData);
    this.input.off("end", this.onEnd);
    this.input.pause();
  }

  private line(): Promise<string | undefined> {
    this.input.resume();
    return new Promise((r) => {
      this.waiting = r;
      this.flush();
    });
  }

  private feed(chunk: string) {
    for (const ch of chunk) {
      if (this.hidden && ch === "\u0003") {
        this.input.setRawMode(false);
        this.output.write("\n");
        process.exit(130);
      }
      if (this.hidden && (ch === "\u007f" || ch === "\b")) {
        this.buffer = this.buffer.slice(0, -1);
        continue;
      }
      this.buffer += this.hidden && ch === "\r" ? "\n" : ch;
    }
    this.flush();
  }

  private flush() {
    if (!this.waiting) return;
    const nl = this.buffer.indexOf("\n");
    if (nl === -1 && !this.ended) return;
    const line = nl === -1 ? this.buffer : this.buffer.slice(0, nl);
    this.buffer = nl === -1 ? "" : this.buffer.slice(nl + 1);
    const w = this.waiting;
    this.waiting = undefined;
    this.input.pause();
    w(nl === -1 && line === "" ? undefined : line.replace(/\r$/, ""));
  }
}
