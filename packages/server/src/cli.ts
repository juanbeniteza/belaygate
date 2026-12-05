#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  type ApprovalRequest,
  type AuditRecord,
  formatTarget,
  Policy,
  parseGoldenCases,
  policyJsonSchema,
  runGoldenCases,
  verifyAuditLines,
} from "@belaygate/core";
import { adminRequest } from "./admin.js";
import { generateAgentToken } from "./auth.js";
import { formatBlocks, formatSnapshotReport, runCheck } from "./check.js";
import { loadConfig } from "./config.js";
import { startDev } from "./dev.js";
import {
  DEFAULT_CONFIG_DIR,
  examplePolicy,
  initInstance,
  lookupUser,
  runInit,
  TerminalPrompter,
} from "./init.js";
import { startGateway } from "./runtime.js";
import { VERSION } from "./version.js";

const HELP = `belaygate - policy gateway between AI agents and Proxmox

Usage:
  belaygate init [--dir DIR] [--force]       set up: connect to Proxmox and write the config
  belaygate check [--config FILE]            check the config, Proxmox token and snapshots
  belaygate serve [--config FILE]            run the gateway
  belaygate dev [--host H] [--port 8787]     run against a fake cluster (no real systems)
  belaygate agent-token [--name NAME]        create a bearer token for an agent
  belaygate policy check FILE                validate a policy file
  belaygate policy test POLICY CASES         run golden test cases against a policy
  belaygate policy schema                    print the policy JSON Schema
  belaygate pending                          list requests waiting for approval
  belaygate approve ID | deny ID             decide a pending request
  belaygate reload                           reload the policy (same as SIGHUP)
  belaygate prune                            delete expired gateway snapshots now
  belaygate audit tail [-n 20]               recent audit records
  belaygate audit verify FILE                check the audit log's hash chain

Options:
  --config FILE   gateway config (default: $BELAYGATE_CONFIG, ./belaygate.yaml, or
                  /etc/belaygate/belaygate.yaml)
  --socket PATH   admin socket (default: admin_socket, or <state_dir>/admin.sock)
  --json          print JSON
  --version       print the version
`;

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      config: { type: "string" },
      dir: { type: "string" },
      force: { type: "boolean" },
      socket: { type: "string" },
      port: { type: "string" },
      host: { type: "string" },
      name: { type: "string" },
      n: { type: "string", short: "n" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });
  const [cmd, sub, ...rest] = positionals;
  // --config, then $BELAYGATE_CONFIG, then ./belaygate.yaml, then the installer's location.
  const configPath = () =>
    values.config ??
    process.env.BELAYGATE_CONFIG ??
    (existsSync("belaygate.yaml") ? "belaygate.yaml" : "/etc/belaygate/belaygate.yaml");
  const socket = () => {
    if (values.socket) return values.socket;
    const loaded = loadConfig(configPath());
    const c = loaded.config;
    return c.admin_socket
      ? loaded.resolvePath(c.admin_socket)
      : join(loaded.resolvePath(c.state_dir), "admin.sock");
  };
  const out = (data: unknown, text: () => string) =>
    console.log(values.json ? JSON.stringify(data, null, 2) : text());

  if (values.version || cmd === "version") {
    console.log(`belaygate ${VERSION}`);
    return 0;
  }
  if (!cmd || values.help || cmd === "help") {
    console.log(HELP);
    return cmd ? 0 : 1;
  }

  switch (cmd) {
    case "init": {
      const root = process.getuid?.() === 0;
      // The Docker image sets BELAYGATE_CONTAINER=docker.
      const container = process.env.BELAYGATE_CONTAINER === "docker";
      const dir = values.dir ?? (root || container ? DEFAULT_CONFIG_DIR : process.cwd());
      const serviceUser = root && !container ? lookupUser("belaygate") : undefined;
      const instance = container
        ? { name: "belaygate", start: [], configFlag: "" }
        : initInstance(dir, {
            serviceUser: serviceUser !== undefined,
            dirGiven: values.dir !== undefined,
          });
      const prompter = new TerminalPrompter();
      let r: Awaited<ReturnType<typeof runInit>>;
      try {
        r = await runInit({
          dir,
          prompter,
          ...(values.force && { force: true }),
          policyTemplate: examplePolicy(),
          ...(serviceUser && { serviceUser }),
          ...("stateDir" in instance &&
            instance.stateDir !== undefined && { stateDir: instance.stateDir }),
          ...(container && { container: true }),
        });
      } finally {
        prompter.close();
      }
      const { name, configFlag } = instance;
      const port = new URL(r.mcpUrl).port;
      const start = container
        ? [
            `docker run -d --name belaygate --restart unless-stopped -p ${port}:${port} \\`,
            "    -v /etc/belaygate:/etc/belaygate:ro -v belaygate-state:/var/lib/belaygate \\",
            `    ghcr.io/juanbeniteza/belaygate:${VERSION}`,
            "(use the folder you mounted for init in place of the first /etc/belaygate, and add",
            " an address to -p, such as -p 192.0.2.10:8787:8787, to publish only on your LAN)",
          ]
        : instance.start;
      const self = container ? "docker exec belaygate belaygate" : "belaygate";
      const policyText = r.wrotePolicy
        ? "The starter policy lets the agent read everything, start guests and take snapshots. It asks\nyou before shutdown, stop, reboot (except guests tagged dev), config changes and rollbacks,\nand never changes guests tagged critical. Edit policy.yaml to change that."
        : "Kept your policy.yaml.";
      const env =
        name === "belaygate"
          ? "BELAYGATE_TOKEN"
          : `${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_TOKEN`;
      console.log(`
Done. Wrote ${r.configPath}, pve.token${r.wrotePolicy ? " and policy.yaml" : " (kept your policy.yaml)"} in ${r.dir}.
${policyText}

Start belaygate:
${start.map((c) => `  ${c}`).join("\n")}

Connect your agent. This token is shown only once:

  Claude Code:
    claude mcp add --transport http ${name} ${r.mcpUrl} --header "Authorization: Bearer ${r.agentToken}"

  Codex (~/.codex/config.toml, then export ${env}=${r.agentToken}):
    [mcp_servers.${name}]
    url = "${r.mcpUrl}"
    bearer_token_env_var = "${env}"

${formatSnapshotReport(r.report.guests)}

Approve requests with: ${self} pending${configFlag}
Check the setup again at any time: ${self} check${configFlag}`);
      return 0;
    }

    case "check": {
      const loaded = loadConfig(configPath());
      const r = await runCheck(loaded);
      const pinned = loaded.config.proxmox.fingerprint !== undefined ? ", certificate pinned" : "";
      console.log(`ok  config  ${loaded.path}
ok  policy  ${r.policy.rules} rule(s), default ${r.policy.defaultDecision}
ok  proxmox ${loaded.config.proxmox.url}: Proxmox VE ${r.cluster.version}, ${r.cluster.nodes} node(s), ${r.cluster.guests.length} guest(s) visible${pinned}

${formatSnapshotReport(r.cluster.guests)}`);
      const blocks = formatBlocks(r.blocks);
      if (blocks) console.log(`\n${blocks}`);
      return 0;
    }

    case "serve": {
      const running = await startGateway({ loaded: loadConfig(configPath()) });
      console.error(`belaygate listening on ${running.url}/mcp`);
      console.error(`admin socket: ${running.adminSocket}`);
      keepRunning(running);
      return -1;
    }

    case "dev": {
      const port = Number(values.port ?? 8787);
      const host = values.host ?? "127.0.0.1";
      if (!/^[A-Za-z0-9.:-]{1,253}$/.test(host)) {
        console.error(`invalid --host ${host}`);
        return 2;
      }
      const { running, token, dir } = await startDev(port, host);
      const url = (running.url ?? "").replace("//0.0.0.0:", "//127.0.0.1:");
      // Started with npx: print commands that work without a global install.
      const self = process.env.npm_command === "exec" ? "npx belaygate" : "belaygate";
      console.error(`belaygate dev gateway on ${url}/mcp (fake Proxmox cluster, nothing real is touched)
state and policy: ${dir}

Connect Claude Code:
  claude mcp add --transport http belaygate ${url}/mcp --header "Authorization: Bearer ${token}"

Approve requests from another terminal:
  ${self} pending --socket ${running.adminSocket}
  ${self} approve <id> --socket ${running.adminSocket}
`);
      keepRunning(running);
      return -1;
    }

    case "agent-token": {
      const name = values.name ?? "claude";
      const { token, sha256 } = generateAgentToken();
      console.log(`Token for agent "${name}" (shown once; give it to the agent's MCP client):

  ${token}

Add to the gateway config:

agents:
  - name: ${name}
    token_sha256: "${sha256}"
`);
      return 0;
    }

    case "policy": {
      if (sub === "schema") {
        console.log(JSON.stringify(policyJsonSchema(), null, 2));
        return 0;
      }
      if (sub === "check" && rest[0]) {
        const p = Policy.fromYaml(readFileSync(rest[0], "utf8"));
        console.log(
          `ok: ${p.document.rules.length} rule(s), default ${p.document.defaults.decision}`,
        );
        return 0;
      }
      if (sub === "test" && rest[0] && rest[1]) {
        const p = Policy.fromYaml(readFileSync(rest[0], "utf8"));
        const results = runGoldenCases(p, parseGoldenCases(readFileSync(rest[1], "utf8")));
        for (const r of results) {
          console.log(`${r.pass ? "pass" : "FAIL"}  ${r.name}`);
          for (const m of r.mismatches) console.log(`      ${m}`);
        }
        const failed = results.filter((r) => !r.pass).length;
        console.log(`\n${results.length - failed} passed, ${failed} failed`);
        return failed === 0 ? 0 : 1;
      }
      console.error(
        "usage: belaygate policy check FILE | policy test POLICY CASES | policy schema",
      );
      return 2;
    }

    case "pending": {
      const { data } = await adminRequest(socket(), "GET", "/pending");
      const list = data as ApprovalRequest[];
      out(list, () =>
        list.length === 0
          ? "No pending requests."
          : list
              .map(
                (r) =>
                  `${r.id}\n  ${r.summary}\n  agent ${r.agent}, ${r.tool} (${r.risk}), targets ${r.targets.map(formatTarget).join(", ")}\n  rule ${r.rule ?? "default"}, expires ${new Date(r.expiresAt).toISOString()}`,
              )
              .join("\n\n"),
      );
      return 0;
    }

    case "approve":
    case "deny": {
      if (!sub) {
        console.error(`usage: belaygate ${cmd} ID`);
        return 2;
      }
      const { status, data } = await adminRequest(
        socket(),
        "POST",
        `/approvals/${encodeURIComponent(sub)}/${cmd}`,
        {
          by: userInfo().username,
        },
      );
      if (status !== 200) {
        console.error(`failed: ${(data as { error?: string }).error ?? status}`);
        return 1;
      }
      const r = data as ApprovalRequest;
      out(r, () => `${cmd === "approve" ? "Approved" : "Denied"}: ${r.summary}`);
      return 0;
    }

    case "reload": {
      const { status, data } = await adminRequest(socket(), "POST", "/reload");
      out(data, () =>
        status === 200 ? "Policy reloaded." : `Rejected: ${(data as { error: string }).error}`,
      );
      return status === 200 ? 0 : 1;
    }

    case "prune": {
      const { data } = await adminRequest(socket(), "POST", "/prune");
      out(data, () => JSON.stringify(data, null, 2));
      return 0;
    }

    case "audit": {
      if (sub === "verify" && rest[0]) {
        const r = verifyAuditLines(readFileSync(rest[0], "utf8").split("\n"));
        if (r.ok) {
          console.log(`ok: ${r.count} record(s), head seq ${r.head.seq} ${r.head.hash}`);
          return 0;
        }
        console.error(`BROKEN at line ${r.line}: ${r.error}`);
        return 1;
      }
      if (sub === "tail") {
        const { data } = await adminRequest(
          socket(),
          "GET",
          `/audit?limit=${Number(values.n ?? 20)}`,
        );
        const recs = data as AuditRecord[];
        out(recs, () =>
          recs
            .map(
              (r) =>
                `${r.seq} ${r.ts} ${r.event} ${r.result}${r.agent ? ` agent=${r.agent}` : ""}${r.tool ? ` tool=${r.tool}` : ""}${r.rule ? ` rule=${r.rule}` : ""}${r.targets ? ` targets=${r.targets.map(formatTarget).join(",")}` : ""}${r.error ? ` error=${r.error.code}` : ""}`,
            )
            .join("\n"),
        );
        return 0;
      }
      console.error("usage: belaygate audit tail | audit verify FILE");
      return 2;
    }

    default:
      console.error(`unknown command ${cmd}\n\n${HELP}`);
      return 2;
  }
}

function keepRunning(running: { reload(): Promise<unknown>; close(): Promise<void> }): void {
  process.on("SIGHUP", () => void running.reload());
  const stop = () => {
    void running.close().then(() => process.exit(0));
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

main(process.argv.slice(2)).then(
  (code) => {
    if (code >= 0) process.exitCode = code;
  },
  (err: unknown) => {
    console.error(`belaygate: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  },
);
