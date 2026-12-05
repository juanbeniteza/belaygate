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

To approve, run the `pending` and `approve` commands it printed at startup in a second
terminal.

No Node? `docker run --rm -p 8787:8787 ghcr.io/juanbeniteza/belaygate dev --host 0.0.0.0`.

## Install

Run it on any machine that can reach your Proxmox API (port 8006) and that your agent can
reach. Pick one:

```sh
# Linux, as a systemd service. Installs Node.js if needed and puts the config in /etc/belaygate.
curl -fsSL https://raw.githubusercontent.com/juanbeniteza/belaygate/main/install.sh | sudo sh

# Anywhere with Node.js 22.12 or newer
npm install -g belaygate

# Docker
docker pull ghcr.io/juanbeniteza/belaygate
```

## Set up

**1. Create a Proxmox API token.** On a Proxmox node, this makes a read-only one to start:

```sh
pveum user add belaygate@pve
pveum user token add belaygate@pve gateway --privsep 0   # copy the secret it prints
pveum acl modify / --users belaygate@pve --roles PVEAuditor
```

Save it in a file as one line, `belaygate@pve!gateway=<secret>`, readable only by the user
that runs belaygate (`chmod 600`). To let the agent change guests later, see the
[token guide](docs/proxmox-token.md).

**2. Create a token for your agent:**

```sh
belaygate agent-token --name claude
```

It prints a secret `bgt_...` token for the agent and a `token_sha256` line for the config.

**3. Edit the config.** The installer put it at `/etc/belaygate/belaygate.yaml` (otherwise
copy [examples/belaygate.yaml](examples/belaygate.yaml) and
[examples/policy.yaml](examples/policy.yaml)). Fill in these parts:

```yaml
listen:
  host: 192.168.1.50 # an address of this machine that your agent can reach
  port: 8787
agents:
  - name: claude
    token_sha256: "..." # from step 2
proxmox:
  url: https://proxmox.lan:8006
  token_file: /etc/belaygate/pve.token # the file from step 1
  fingerprint: "..." # `pvenode cert info` on the node: the fingerprint of pve-ssl.pem
```

Without the install script, also set `state_dir` to a folder the user running belaygate can
write to.

The policy (`policy.yaml`) decides what the agent may do. The example lets it read
everything and asks you before any change. See the [policy reference](docs/policy.md).

**4. Start it:**

```sh
systemctl enable --now belaygate   # if you used the install script
belaygate serve                    # otherwise
```

With Docker, see [running the image](docs/install.md#docker). If something is wrong,
belaygate refuses to start and says what to fix.

**5. Connect your agent:**

```sh
# Claude Code
claude mcp add --transport http belaygate http://192.168.1.50:8787/mcp \
  --header "Authorization: Bearer bgt_..."
```

```toml
# Codex: add to ~/.codex/config.toml, and export BELAYGATE_TOKEN=bgt_...
[mcp_servers.belaygate]
url = "http://192.168.1.50:8787/mcp"
bearer_token_env_var = "BELAYGATE_TOKEN"
```

Now ask your agent to check your Proxmox.

**6. Approve changes.** When the agent asks for something that needs approval, it tells
you. On the belaygate machine:

```sh
belaygate pending
belaygate approve <id>    # or: belaygate deny <id>
```

You can also approve from your phone with
[ntfy](docs/getting-started.md#9-optional-approve-from-your-phone).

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
