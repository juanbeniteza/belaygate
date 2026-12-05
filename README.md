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
  terminal, or with a tap on your phone through [ntfy](https://ntfy.sh).
- **Snapshot before change**, and one call to roll the guest back to it (disk and config),
  on storage where Proxmox can take snapshots.
- **Tamper-evident audit log** of every request, decision and result.

```
agent ─► belaygate ─► policy ─┬─ deny ───────────────────────────► refused + audit
                              ├─ ask ─► you approve (CLI / phone) ─┐
                              └─ allow ────────────────────────────┴─► snapshot ─► Proxmox ─► audit
```

![Claude Code lists guests through belaygate, is refused on a critical guest, and changes memory after a human approves it](docs/demo.gif)

_Claude Code on a fake cluster (`npx belaygate dev`): a refusal on a `critical` guest, and a
change that waits for approval in the second terminal, then runs after a snapshot._

**What agents can do today:** read nodes, guests, storage, tasks and snapshots; start,
shut down, stop and reboot guests; change a guest's memory, CPU cores, start-on-boot and
notes; create, roll back and delete snapshots. They cannot create or delete guests, or
change disks, networks or the nodes themselves. [All tools](docs/policy.md#proxmox-tools).

> **Status: alpha.** It works and is tested against a real Proxmox VE 9 cluster (VE 8 is
> untested). Expect rough edges, and start with a test guest. Use it at your own risk: see
> the [disclaimer](#disclaimer).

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

It runs on any Linux machine that can reach your Proxmox API (port 8006) and that your agent
can reach. Best is a small VM or LXC container of its own: not on the Proxmox host, and not
on the machine where the agent runs, so the agent can never read the Proxmox token or edit
the policy. Pick one:

```sh
# Linux, as a systemd service. Installs Node.js if needed and puts the config in /etc/belaygate.
curl -fsSL https://raw.githubusercontent.com/juanbeniteza/belaygate/main/install.sh | sudo sh

# Anywhere with Node.js 22.12 or newer
npm install -g belaygate

# Docker
docker pull ghcr.io/juanbeniteza/belaygate
```

## Set up

**1. Make a Proxmox API token.** On a Proxmox node:

```sh
pveum user add belaygate@pve
pveum user token add belaygate@pve gateway --privsep 0   # copy the secret it prints
pveum acl modify / --users belaygate@pve --roles PVEAuditor
```

This token can **read everything and change nothing**. If you approve a change, Proxmox
refuses it (`403`). That is a safe way to start. When you want the agent to change guests,
[give the same user rights on a pool of guests](docs/proxmox-token.md#allow-changes).

**2. Protect what matters.** In the Proxmox UI, add the tag `critical` to guests the agent
must never change: DNS, VPN, password manager, the machine your agent runs on, and the one
belaygate runs on. belaygate refuses every change to them, whatever the rules say.

**3. Run the setup** on the belaygate machine (as root if you used the install script):

```sh
belaygate init
```

It asks for the Proxmox address, shows its certificate fingerprint (check that it matches
`pvenode cert info` on the node), asks for the token, and checks that Proxmox accepts it.
Then it writes `belaygate.yaml`, `pve.token` and `policy.yaml` (to `/etc/belaygate` as root,
otherwise to the current folder) and prints the command to connect your agent. It also
lists which of your guests Proxmox cannot snapshot, and why.

With Docker, run `init` in the image and it prints the `docker run` command; see
[Docker](docs/install.md#docker).

**4. Start it:**

```sh
systemctl enable --now belaygate   # if you used the install script
belaygate serve                    # otherwise
```

If something is wrong, belaygate refuses to start and says what to fix. `belaygate check`
tests the setup at any time.

**5. Connect your agent** with the command `init` printed. It looks like this:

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

Any MCP client that can send a bearer header works the same way. For
[Executor](https://executor.sh), use the [belaygate app](integrations/executor).
Now ask your agent to list your Proxmox guests.

**6. Approve changes.** The starter `policy.yaml` lets the agent read everything, start
guests and take snapshots on its own. It asks you before shutdown, stop, reboot (except
guests tagged `dev`), config changes and rollbacks, and refuses anything else. When the agent asks, approve on the belaygate machine as root:

```sh
belaygate pending
belaygate approve <id>    # or: belaygate deny <id>
```

With Docker, prefix them with `docker exec belaygate`. You can also approve from your phone
with [ntfy](docs/getting-started.md#9-optional-approve-from-your-phone). To change what needs
approval, edit `policy.yaml` ([policy reference](docs/policy.md)) and run `belaygate reload`.

## Documentation

| Read this                                                  | When                                                            |
| ---------------------------------------------------------- | --------------------------------------------------------------- |
| [Getting started](docs/getting-started.md)                 | You are new: concepts, the dev walkthrough, each step           |
| [Install in an LXC container](docs/install.md)             | Step-by-step install, by hand or with the installer, and Docker |
| [Proxmox token](docs/proxmox-token.md)                     | Creating a least-privilege token                                |
| [Policy reference](docs/policy.md)                         | Writing rules, tools and risk levels                            |
| [Running the gateway](docs/server.md)                      | Config, approvals, snapshots, operating it                      |
| [Troubleshooting](docs/getting-started.md#troubleshooting) | A call is refused, a `403`, the gateway will not start          |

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

## Disclaimer

belaygate is provided "as is", without warranty of any kind, and the authors are not liable
for any damage or data loss from using it (see sections 7 and 8 of the [license](LICENSE)).
It reduces what an AI agent can do to your cluster; it does not make an agent safe, and it
can have bugs. You decide what your policy allows, what you approve and what the Proxmox
token may do, and you are responsible for the results. Keep backups (snapshots are not
backups), start with a read-only token and a test guest, and read every approval request.

## License

[Apache-2.0](LICENSE)
