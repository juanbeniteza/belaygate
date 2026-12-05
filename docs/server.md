# Running the gateway

## Try it without a cluster

```sh
npx belaygate dev
```

This starts a complete gateway against an in-process fake Proxmox cluster, with a
throwaway state directory and a fresh agent token. It prints the command to connect
Claude Code and the commands to approve requests. Nothing real is touched.

## Set up for real

1. **Create a Proxmox API token** with the least privilege you need:
   [proxmox-token.md](proxmox-token.md).
2. **Run `belaygate init`.** It asks for the Proxmox address and token, shows the
   certificate fingerprint for you to confirm, checks that the token works, and writes
   `belaygate.yaml`, `pve.token` (mode 0600) and, if there is none, the example
   `policy.yaml`. Nothing is written until Proxmox answers. Run as root, it writes to
   `/etc/belaygate` and makes the token file readable only by the `belaygate` user;
   otherwise it writes to the current folder (`--dir` to choose). It refuses to replace a
   config that is already set up unless you pass `--force`, which keeps the old file as
   `belaygate.yaml.bak`.
3. **Adjust the policy** if you want. See the [policy reference](policy.md). It must not be
   writable by group or others (`chmod 644`).
4. **Run** `belaygate serve` (or the systemd unit).

To set up by hand instead, start from [examples/belaygate.yaml](../examples/belaygate.yaml),
create the agent token with `belaygate agent-token --name claude`, and put the token in a
file as one line, `user@realm!tokenid=secret`, with `chmod 600`.

`belaygate check` reads the config, checks the policy, connects to Proxmox with the token,
and lists the guests Proxmox cannot snapshot, with the reason. It also names the policy
rules that need a snapshot and would therefore refuse calls on those guests.

Run the gateway in its own small VM or LXC container, as its own user, not on the
hypervisor and not where the agent runs. The agent should be able to reach the gateway's
port and nothing else of the cluster's API.

### More than one cluster

One gateway talks to one Proxmox cluster. For another cluster (or a standalone node), run a
second gateway on the same machine, set up in its own directory and on its own port:

```sh
belaygate init --dir /etc/belaygate-dev     # answer 8788 for the port
```

When it is run as root after the install script, `init` gives the second gateway its own state
directory (`/var/lib/belaygate-dev`), so the two never share an audit log or admin socket.
It also prints the commands that create and start a `belaygate-dev` service, and names the MCP
server `belaygate-dev` in the connect commands. Use `--config /etc/belaygate-dev/belaygate.yaml`
with `pending`, `approve`, `check` and the other commands for that gateway.

## Connect an agent

Claude Code:

```sh
claude mcp add --transport http belaygate http://GATEWAY:8787/mcp \
  --header "Authorization: Bearer bgt_..."
```

Any MCP client that supports streamable HTTP and a bearer header works the same way.

## Approving requests

When a call needs approval, the agent gets an `approval_id` and waits with `gate_await`.
You decide on the gateway host:

```sh
belaygate pending
belaygate approve <id>      # or: belaygate deny <id>
```

With `approvals.ntfy` configured, you also get a push notification. If `public_url` is
set, it has Approve and Deny buttons; the links are signed, expire with the request, and
work only for the decision they name. Opening a link in a browser shows a confirmation
page; only the button press acts.

An approval is valid once, only for the exact arguments that were asked, and only for the
agent that asked. Before running an approved call, the gateway re-reads the guest and
evaluates the policy again; if the guest is now protected or the policy changed, the call
does not run.

Pending approvals are saved in the state directory, so they survive a restart: the agent
can call `gate_await` again and you can still approve.

## Operating

| Command                         | What it does                         |
| ------------------------------- | ------------------------------------ |
| `belaygate pending`             | Requests waiting for a decision      |
| `belaygate approve ID` / `deny` | Decide one                           |
| `belaygate reload`              | Reload the policy (or send `SIGHUP`) |
| `belaygate audit tail -n 50`    | Recent audit records                 |
| `belaygate audit verify FILE`   | Check the audit log's hash chain     |
| `belaygate prune`               | Delete expired gateway snapshots now |

These talk to the gateway through `admin.sock` in the state directory. Only the gateway's
user and root can open it. Pass
`--config` or `--socket` if the defaults do not fit. Unix socket paths are limited to 107
bytes; if the state directory path is long, set `admin_socket` in the config to a shorter path.

A policy reload that fails to parse, or names a channel that is not configured, is
rejected: the gateway keeps the previous policy and records `policy_rejected`.

### Agent tokens

Each agent has its own token and name, so approvals and the audit log show who asked. To add
one, run `belaygate agent-token --name NAME`, add the two lines it prints under `agents:` in
`belaygate.yaml`, and restart the gateway (`systemctl restart belaygate`). Only the token's
hash is stored, so a lost token cannot be shown again: make a new one.

To revoke a token, delete its entry from `agents:` and restart. To replace one, do both.

### Proxmox certificate changes

With a pinned fingerprint, belaygate refuses to talk to Proxmox after the node's certificate
changes (`server certificate does not match the pinned fingerprint`). Check the new one with
`pvenode cert info` on the node, put it in `proxmox.fingerprint` and restart. A certificate
from a CA the system trusts (for example ACME) is not pinned and needs nothing.

## What the gateway refuses to start with

- A policy that is invalid, or writable by group or others.
- A token or key file readable by group or others.
- A state directory accessible by group or others.
- An audit log whose hash chain does not verify. Investigate, then move the file aside to
  start a new chain.
- A policy that uses an approval channel that is not configured.

## Snapshots

When a rule says `snapshot: before`, the gateway snapshots each target before the call and
records it in `snapshots.json` in the state directory. Gateway snapshots are named
`belay-<timestamp>-<random>`; agents cannot create or delete snapshots with that prefix,
so an agent cannot remove the undo point for its own change. If a target
cannot be snapshotted (for example a raw disk on directory storage, or a container with a
bind mount), the call does not run.

To see which guests can be snapshotted, run `belaygate check`. Agents can ask the same with
the `pve_snapshot_support` tool, and `gate_plan` says it for a planned call.

Gateway snapshots older than `snapshots.ttl`, or beyond `snapshots.keep` per guest, are
deleted hourly. Snapshots made by people or other tools are never touched.

`gate_rollback_last` rolls a guest back to the most recent gateway snapshot. It is a
`destructive` call, so the policy decides whether it is allowed, needs approval, or is
denied.

## Files in the state directory

| File             | Contents                                                      |
| ---------------- | ------------------------------------------------------------- |
| `audit.jsonl`    | Append-only, hash-chained audit log (arguments are redacted)  |
| `snapshots.json` | Snapshots the gateway took                                    |
| `approvals.json` | Pending approvals and recent results (kept for 24 hours)      |
| `link.key`       | Key that signs approval links. Delete it to invalidate links. |
| `admin.sock`     | Operator socket                                               |
