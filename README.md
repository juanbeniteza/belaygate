# belaygate

[![npm](https://img.shields.io/npm/v/belaygate?logo=npm)](https://www.npmjs.com/package/belaygate)
[![Docker image](https://img.shields.io/badge/docker-ghcr.io%2Fjuanbeniteza%2Fbelaygate-2496ED?logo=docker&logoColor=white)](https://github.com/juanbeniteza/belaygate/pkgs/container/belaygate)
[![CI](https://github.com/juanbeniteza/belaygate/actions/workflows/ci.yml/badge.svg)](https://github.com/juanbeniteza/belaygate/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

**Let AI agents operate your Proxmox cluster, with a rope attached.**

belaygate is an [MCP](https://modelcontextprotocol.io) server that sits between an AI agent
(Claude Code, Codex, any MCP client) and your Proxmox VE cluster. You add it to your agent
like any other MCP server. The agent gets typed tools ("list guests", "reboot web-1",
"give it 4 GB") instead of a root shell, and every call goes through a policy you write:

- **Read-only by default.** Anything the policy does not allow is refused.
- **Protected guests.** Guests you tag `critical` (DNS, VPN, password manager) cannot be
  touched, whatever the rules say.
- **Human approval the agent cannot fake.** Risky calls wait until you approve them in a
  terminal or with a tap on your phone.
- **Snapshot before change**, and one call to undo the last change.
- **Tamper-evident audit log** of every request, decision and result.

```
agent ─► belaygate ─► policy ─┬─ deny ───────────────────────────► refused + audit
                              ├─ ask ─► you approve (CLI / phone) ─┐
                              └─ allow ────────────────────────────┴─► snapshot ─► Proxmox ─► audit
```

> **Status: alpha.** It works and is tested, including against a real Proxmox VE 9
> cluster. Expect rough edges, and start with a test guest.

## Try it in two minutes (no Proxmox needed)

You need [Node.js](https://nodejs.org) 22.12 or newer.

```sh
npx belaygate dev
```

This starts belaygate against a **built-in fake cluster**. Nothing real is touched. It
prints a command to connect Claude Code, like:

```sh
claude mcp add --transport http belaygate http://127.0.0.1:8787/mcp \
  --header "Authorization: Bearer bgt_..."
```

Run it, start `claude`, and ask:

| Ask the agent               | What happens                                            |
| --------------------------- | ------------------------------------------------------- |
| "List my Proxmox guests"    | Allowed: reads are free.                                |
| "Stop the dns container"    | Refused: `dns` is tagged `critical`.                    |
| "Stop web-1"                | Waits for you. Approve it in a second terminal (below). |
| "Give web-1 4 GB of memory" | Waits for you, then snapshots before changing.          |
| "Undo that"                 | Rolls back to the snapshot (after you approve).         |

To approve, run the `pending` and `approve` commands printed at startup in a second
terminal, prefixed with `npx`: `npx belaygate pending --socket ...`, then
`npx belaygate approve <id> --socket ...`.

No Node? `docker run --rm -p 8787:8787 ghcr.io/juanbeniteza/belaygate dev --host 0.0.0.0`.

## Install it for real

belaygate runs as a small always-on service, in **its own LXC container or VM** (not on the
Proxmox host, not on your laptop). Your agent connects to it over the network. Allow about
20 minutes.

**1. Create a Proxmox API token** that can read everything but change only guests in one
pool. On a Proxmox node:

```sh
pveum role add BelaygateReader --privs "Sys.Audit Datastore.Audit VM.Audit"
pveum role add BelaygateOperator --privs "VM.PowerMgmt VM.Snapshot VM.Snapshot.Rollback VM.Config.Memory VM.Config.CPU VM.Config.Options"
pveum pool add agent-managed --comment "Guests belaygate may change"
pveum pool modify agent-managed --vms 120,121          # the guests the agent may change
pveum user add belaygate@pve
pveum user token add belaygate@pve gateway --privsep 1 # save the secret it prints
pveum acl modify / --users belaygate@pve --roles BelaygateReader
pveum acl modify / --tokens 'belaygate@pve!gateway' --roles BelaygateReader
pveum acl modify /pool/agent-managed --users belaygate@pve --roles BelaygateOperator
pveum acl modify /pool/agent-managed --tokens 'belaygate@pve!gateway' --roles BelaygateOperator
pvenode cert info    # note the "fingerprint" of pve-ssl.pem
```

Also tag guests the agent must never touch as `critical` in the Proxmox UI. Details and
reasons: [Proxmox token guide](docs/proxmox-token.md).

**2. Install belaygate** in a fresh Debian or Ubuntu container, as root:

```sh
curl -fsSL https://raw.githubusercontent.com/juanbeniteza/belaygate/main/install.sh -o install.sh
less install.sh    # read it first
sh install.sh
```

It installs Node.js if needed, belaygate, a `belaygate` system user, a systemd service, and
example config files in `/etc/belaygate`.

**3. Configure it:**

```sh
# The Proxmox token from step 1, as one line: belaygate@pve!gateway=<secret>
install -m 0600 -o belaygate -g belaygate /dev/null /etc/belaygate/pve.token
nano /etc/belaygate/pve.token

# A token for your agent. Keep the bgt_... value for step 5.
belaygate agent-token --name claude

# Set listen.host, the agent's token_sha256, proxmox.url and proxmox.fingerprint
nano /etc/belaygate/belaygate.yaml
# Decide what the agent may do (the example is a safe start)
nano /etc/belaygate/policy.yaml
belaygate policy check /etc/belaygate/policy.yaml
```

**4. Start it:**

```sh
systemctl enable --now belaygate
journalctl -u belaygate -f     # it explains what to fix if it refuses to start
```

**5. Connect your agent**, from the machine where it runs:

```sh
# Claude Code
claude mcp add --transport http belaygate http://BELAYGATE-IP:8787/mcp \
  --header "Authorization: Bearer bgt_..."
```

```toml
# Codex: ~/.codex/config.toml, then export BELAYGATE_TOKEN=bgt_...
[mcp_servers.belaygate]
url = "http://BELAYGATE-IP:8787/mcp"
bearer_token_env_var = "BELAYGATE_TOKEN"
```

Then ask it to check your Proxmox. When it needs approval, it tells you; approve on the
belaygate container:

```sh
alias bg='runuser -u belaygate -- env BELAYGATE_CONFIG=/etc/belaygate/belaygate.yaml belaygate'
bg pending
bg approve <id>
bg audit tail
```

For approvals on your phone, see [ntfy approvals](docs/getting-started.md#9-optional-approve-from-your-phone).
Prefer Docker over systemd? See [Docker](docs/install.md#docker).

## Documentation

| Read this                                      | When                                                            |
| ---------------------------------------------- | --------------------------------------------------------------- |
| [Getting started](docs/getting-started.md)     | You are new: concepts, the dev walkthrough, each step           |
| [Install in an LXC container](docs/install.md) | Step-by-step install, by hand or with the installer, and Docker |
| [Proxmox token](docs/proxmox-token.md)         | Creating a least-privilege token                                |
| [Policy reference](docs/policy.md)             | Writing rules, tools and risk levels                            |
| [Running the gateway](docs/server.md)          | Config, approvals, snapshots, operating it                      |

## A policy

```yaml
version: 1
defaults:
  decision: deny # anything not allowed below is refused
protected:
  targets:
    - { provider: pve, tags: [critical] } # never touched, whatever the rules say
rules:
  - id: reads
    match: { risk: read }
    decision: allow
  - id: power
    match: { tool: [pve_guest_stop, pve_guest_reboot] }
    decision: ask # a human approves each one
  - id: config
    match: { tool: pve_guest_config_set }
    decision: ask
    snapshot: before
```

A fuller one: [examples/policy.yaml](examples/policy.yaml).

## What is on npm

You install one package, `belaygate`. It is the server and CLI, and it pulls in the others:

| Package                                                                                  | What it is                                                         |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| [`belaygate`](https://www.npmjs.com/package/belaygate)                                   | The gateway and the `belaygate` command. Install this.             |
| [`@belaygate/core`](https://www.npmjs.com/package/@belaygate/core)                       | Policy engine, approvals and audit log. No network or disk access. |
| [`@belaygate/adapter-proxmox`](https://www.npmjs.com/package/@belaygate/adapter-proxmox) | The Proxmox tools and API client.                                  |
| [`@belaygate/fake-pve`](https://www.npmjs.com/package/@belaygate/fake-pve)               | The fake cluster behind `belaygate dev` and the tests.             |

They are separate so the security-critical core stays small and free of I/O, and so other
platforms can be added as new adapters.

## Design principles

- **The agent is useful but untrusted.** It may be prompt-injected. It holds only a
  gateway token, never Proxmox credentials or SSH keys.
- **Fail closed.** If the policy cannot load, the snapshot fails or the audit line cannot be
  written, the action does not run.
- **Run it next to, not on, the hypervisor**, with a least-privilege Proxmox API token.
- **Two locks.** The policy decides what the agent may ask for; the Proxmox token limits
  what belaygate can do even if the policy has a mistake.

## Development

Requires Node.js 22.12 or newer and pnpm.

```sh
pnpm install
pnpm check      # format, lint, typecheck, tests
```

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[Apache-2.0](LICENSE)
