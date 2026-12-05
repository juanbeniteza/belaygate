# Running the gateway

## Try it without a cluster

```sh
npx belaygate dev   # before the npm release: node packages/server/dist/cli.js dev
```

This starts a complete gateway against an in-process fake Proxmox cluster, with a
throwaway state directory and a fresh agent token. It prints the command to connect
Claude Code and the commands to approve requests. Nothing real is touched.

## Set up for real

1. **Create a Proxmox API token** with the least privilege you need:
   [proxmox-token.md](proxmox-token.md). Save it as one line, `user@realm!tokenid=secret`,
   in a file only the gateway user can read (`chmod 600`).
2. **Write a policy.** Start from [examples/policy.yaml](../examples/policy.yaml) and the
   [policy reference](policy.md). Make it owned by root (or the gateway user) and not
   writable by others (`chmod 644`). Check it with `belaygate policy check policy.yaml`.
3. **Create an agent token** with `belaygate agent-token --name claude`. Put the printed
   `token_sha256` in the config; give the token itself to the agent's MCP client.
4. **Write the config.** Start from [examples/belaygate.yaml](../examples/belaygate.yaml).
5. **Run** `belaygate serve --config /etc/belaygate/belaygate.yaml`.

Run the gateway in its own small VM or LXC container, as its own user, not on the
hypervisor and not where the agent runs. The agent should be able to reach the gateway's
port and nothing else of the cluster's API.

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
user can open it; run them as that user (for example with `sudo -u belaygate`). Pass
`--config` or `--socket` if the defaults do not fit. Unix socket paths are limited to 107
bytes; if the state directory path is long, set `admin_socket` in the config to a shorter path.

A policy reload that fails to parse, or names a channel that is not configured, is
rejected: the gateway keeps the previous policy and records `policy_rejected`.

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
