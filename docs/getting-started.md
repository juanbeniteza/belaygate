# Getting started with belaygate

This guide is for you if you run Proxmox and want an AI agent (Claude Code, Codex or any
other MCP client) to help operate it, without handing over the keys. It assumes no
previous knowledge of MCP. It takes about 15 minutes to try belaygate on a fake cluster,
and about an hour to set it up for real.

- [What belaygate is](#what-belaygate-is)
- [The mental model](#the-mental-model)
- [Try it on a fake cluster](#try-it-on-a-fake-cluster)
- [Set it up for real](#set-it-up-for-real)
- [Writing your policy](#writing-your-policy)
- [Day to day](#day-to-day)
- [Troubleshooting](#troubleshooting)

## What belaygate is

**MCP** (Model Context Protocol) is how AI agents get tools. An MCP server tells the agent
"here are the tools you can call and what arguments they take", and the agent calls them
while it works on your request.

You could give an agent your Proxmox root password or an SSH key, and it would do what you
ask, and also whatever a confused or tricked agent decides to do. Agents read text from
the systems they operate (guest names, logs, notes), and any of that text can contain
instructions written by someone else. That is called _prompt injection_, and it is why
belaygate treats the agent as **useful but untrusted**.

belaygate is an MCP server that sits between the agent and Proxmox:

```
  you ──ask──► agent ──tool call──► belaygate ──API call──► Proxmox
                                       │
                         policy, approvals, snapshots, audit
```

The agent never sees a Proxmox credential. It only gets a belaygate token and a set of
typed tools such as `pve_list_guests`, `pve_guest_reboot` or `pve_guest_config_set`.
Every call goes through a **policy**, a YAML file you write, that decides whether the call
is allowed, needs your approval, or is refused.

What it gives you:

| Feature                | What it means for you                                                      |
| ---------------------- | -------------------------------------------------------------------------- |
| Deny by default        | The agent can only do what your policy allows.                             |
| Protected guests       | Tag a guest `critical` and the agent cannot change it, whatever the rules. |
| Approval               | Risky calls wait for you to approve them, from the terminal or your phone. |
| Snapshot before change | belaygate can snapshot a guest before changing it, and undo the change.    |
| Audit log              | Every decision is written to a tamper-evident log.                         |

What it is not: a sandbox for the agent itself, a replacement for backups, or a way to give
an agent a root shell safely. It only covers what goes through its tools.

## The mental model

Every tool has a **risk class**:

- `read`: looks at something (list guests, read config).
- `mutate`: changes something you can easily change back (start, stop, set memory).
- `destructive`: loses state (roll back to a snapshot, delete a snapshot).
- `irreversible`: cannot be undone (deleting a guest). There are no such tools yet.

For each call, belaygate works out **which guests it touches**, from live Proxmox data and
not from what the agent claims. Then the policy decides, in this order:

1. **Protected?** If the guest is on your protected list and the call is not a read, refuse.
2. **A deny rule matches?** Refuse.
3. **The most specific matching rule** decides: `allow`, `ask` or `deny`.
4. **Nothing matches?** The default decides, which should be `deny`.

When the answer is **ask**, the agent gets back "pending approval" and an id. It tells you
what it asked for and waits. You approve or deny on a channel the agent cannot reach: the
`belaygate` command on the gateway host, or a push notification on your phone. Only then
does the call run, exactly as it was asked, once.

When a rule says `snapshot: before`, belaygate snapshots the guest first. If it cannot (some
storage types do not support snapshots), the call does not run.

## Try it on a fake cluster

You need Node.js 22.12 or newer:

```sh
npx belaygate dev
```

(Or install it once with `npm install -g belaygate` and run `belaygate dev`. In the
commands below, use `npx belaygate` if you did not install it.)

`dev` starts a gateway against a built-in **fake** Proxmox cluster. Nothing real is
touched. It prints something like:

```
belaygate dev gateway on http://127.0.0.1:8787/mcp (fake Proxmox cluster, nothing real is touched)

Connect Claude Code:
  claude mcp add --transport http belaygate http://127.0.0.1:8787/mcp --header "Authorization: Bearer bgt_..."

Approve requests from another terminal:
  belaygate pending --socket /tmp/belaygate-dev-.../state/admin.sock
  belaygate approve <id> --socket /tmp/belaygate-dev-.../state/admin.sock
```

Run the `claude mcp add` line, start Claude Code, and try:

1. _"List my Proxmox guests."_ This is a read, so it is allowed straight away. You will see
   guests such as `dns` (tagged `critical`) and `web-1` (tagged `dev`).
2. _"Stop the dns container."_ This is refused: `dns` is protected. The agent is told why.
3. _"Stop web-1."_ This needs approval. The agent tells you it is waiting. In a second
   terminal, run the `pending` command, then `approve` with the id. The agent gets the
   result.
4. _"Give web-1 4 GB of memory."_ This needs approval, and belaygate takes a snapshot first.
   Approve it, and the result lists the snapshot it took.
5. _"Undo that."_ The agent calls `gate_rollback_last`. Approve it, and the memory is back.
6. _"What did you do?"_ The agent can read its own entries in the audit log with
   `gate_audit_query`.

The dev policy is in the folder printed at startup. Edit it and run
`belaygate reload --socket ...` to see how the answers change.

## Set it up for real

This section explains each step. For copy-paste commands in a Debian LXC container with
systemd (or Docker), follow [Install in an LXC container](install.md).

### 1. Decide where it runs

Any Linux machine (or Docker host) works if it can reach the Proxmox API on port 8006 and
your agent can reach belaygate's port. It needs little: 1 CPU and 256 MB of memory are
plenty.

The safest place is **its own small LXC container or VM**: belaygate holds the Proxmox
token, so keep it off the Proxmox host and away from the machine the agent runs on. Then a
compromised agent cannot read the token or edit the policy. The
[install script](install.md#quick-install) sets it up as a service with its own user.

### 2. Create a Proxmox API token

Follow [proxmox-token.md](proxmox-token.md). In short: a token that can **read
everything**, but can **change only guests in one pool**. Keep critical guests out of that
pool. Then even a mistake in your policy cannot touch them, because Proxmox itself refuses.

Keep the token ID and secret at hand for step 4. To start read-only, the three commands in
the [README](../README.md#set-up) are enough: the agent can then look at everything but
change nothing, even if you approve. [Allow changes](proxmox-token.md#allow-changes) later.

### 3. Tag your guests

In the Proxmox UI, add the tag `critical` to guests the agent must never change: DNS, VPN,
the password manager, the machine the agent itself runs on. Add other tags if you want
rules to treat groups of guests differently, for example `dev`.

### 4. Run the setup

```sh
belaygate init
```

It asks for the Proxmox address, shows the certificate fingerprint (compare it with
`pvenode cert info` on the node, the line for `pve-ssl.pem`), asks for the token, and checks
that Proxmox accepts it. Then it asks which address to listen on (a LAN or VPN address
your agent can reach, **never a public one**) and a name for your agent.

It writes three files: `belaygate.yaml` (the config), `pve.token` (readable only by the
gateway) and `policy.yaml` (the example policy, if you have none). It creates a token for
the agent and prints it once, with the command to connect. Run as root it uses
`/etc/belaygate`; otherwise the current folder, or `--dir`.

### 5. Adjust the policy

The example policy lets agents read everything, start guests and take snapshots on their
own. It asks you before shutdown, stop, reboot (except guests tagged `dev`), config changes
and rollbacks, refuses everything else, and never
touches guests tagged `critical`. Read
[Writing your policy](#writing-your-policy) below to change it, then check it:

```sh
belaygate policy check /etc/belaygate/policy.yaml
```

The file must not be writable by the gateway user (`chmod 644`, owned by root), so that a
compromised gateway cannot loosen its own rules.

### 6. Check which guests can be snapshotted

```sh
belaygate check
```

It lists the guests Proxmox cannot snapshot and why, for example a container with a bind
mount, or a raw disk on directory storage. A rule with `snapshot: before` refuses changes
to those guests rather than making them without an undo point; `check` names the rules
that this affects.

### 7. Start it

```sh
systemctl enable --now belaygate   # installed with the install script
belaygate serve                    # otherwise
```

If something is wrong, for example a file with loose permissions, it refuses to start
and tells you what to fix.

### 8. Connect the agent

On the agent's machine:

```sh
claude mcp add --transport http belaygate http://GATEWAY-ADDRESS:8787/mcp \
  --header "Authorization: Bearer bgt_..."
```

Then ask it to list your guests.

### 9. Optional: approve from your phone

Install the [ntfy](https://ntfy.sh) app, subscribe to a topic with a long random name, and
add to the config:

```yaml
public_url: http://GATEWAY-ADDRESS:8787 # how your phone reaches the gateway
approvals:
  ntfy:
    url: https://ntfy.sh # or your own ntfy server
    topic: belaygate-k3v9w2q8x7...
```

Add `ntfy` to the channels in your policy (`defaults.approval.channels: [cli, ntfy]`).
Requests now arrive as notifications with Approve and Deny buttons. Anyone who knows the
topic name can read the requests and use the buttons, so keep the name secret, or use a
self-hosted ntfy server with access control and `token_file`. Your phone must be able to
reach `public_url`, for example over your VPN.

## Writing your policy

A policy has a default, a protected list and rules:

```yaml
version: 1

defaults:
  decision: deny # anything not matched below is refused
  approval:
    expires: 15m # how long a request waits for you
    channels: [cli] # where you can approve

protected:
  targets:
    - { provider: pve, tags: [critical] }

rules:
  - id: reads
    match: { risk: read }
    decision: allow

  - id: restart-dev
    description: Dev guests can be restarted freely.
    match:
      tool: [pve_guest_shutdown, pve_guest_reboot, pve_guest_start]
      target: { tags: [dev] }
    decision: allow

  - id: power-ask
    match: { tool: [pve_guest_shutdown, pve_guest_stop, pve_guest_reboot] }
    decision: ask

  - id: resize
    match: { tool: pve_guest_config_set }
    decision: ask

  - id: undo
    match: { tool: [gate_rollback_last, pve_snapshot_rollback] }
    decision: ask
```

Tips:

- **Start strict.** Allow reads, ask for everything else, then relax rules you find
  yourself approving every time.
- **The most specific rule wins.** Above, rebooting a `dev` guest matches both
  `restart-dev` and `power-ask`; `restart-dev` names a tag too, so it is more specific and
  wins.
- **Use tags, not ids.** Tags follow guests around and are visible in the Proxmox UI.
- **Use `snapshot: before` only where a whole-guest undo is worth it.** It snapshots the
  guest before the call, and `gate_rollback_last` rolls the guest back to it: disk and
  config, losing anything the guest wrote since. A guest Proxmox cannot snapshot (bind
  mounts, some storage) then gets no changes at all from that rule. Config changes don't
  need it: the result shows the old values, so you can set them back.
- **Test it.** Write cases for what must and must not happen, and run
  `belaygate policy test policy.yaml cases.yaml` after each edit. See the
  [policy reference](policy.md) for the format and every option.

After editing, run `belaygate reload`. If the new file is invalid, belaygate keeps the old
policy and says why.

## Day to day

| You want to                       | Run                                                     |
| --------------------------------- | ------------------------------------------------------- |
| See what is waiting for you       | `belaygate pending`                                     |
| Approve or deny                   | `belaygate approve ID`, `belaygate deny ID`             |
| See what happened                 | `belaygate audit tail -n 50`                            |
| Check nobody edited the audit log | `belaygate audit verify /var/lib/belaygate/audit.jsonl` |
| Apply a policy change             | `belaygate reload`                                      |

Run these on the gateway host as root (or as the user that runs the gateway). They find
`/etc/belaygate/belaygate.yaml` or `./belaygate.yaml` by themselves; otherwise pass
`--config`. With Docker, prefix them with `docker exec belaygate`.

Before you approve, read the request. It shows the guest by name and id, the operation, the
agent and the rule. Approve only what you would have done yourself.

Snapshots belaygate takes are named `belay-...`. It deletes them after `snapshots.ttl`
(default 7 days), keeping at most `snapshots.keep` per guest (default 3). It never touches
snapshots you made yourself.

## Troubleshooting

**The agent says a call was refused.** The message names the rule or says the guest is
protected. The agent can run `gate_plan` for the same call to see what the policy decides,
and `belaygate audit tail` on the gateway host shows every decision.

**`403 Permission check failed` from Proxmox.** The policy allowed it, but the Proxmox
token cannot do it. Usually the guest is not in the token's pool. This is the second
line of defence working; add the guest to the pool if it should be changeable.

**`SNAPSHOT_UNSUPPORTED`.** The rule asks for a snapshot, but the guest's storage cannot
take one (raw disks on directory storage, thick LVM), or a container has a bind mount.
belaygate does not run the change without the snapshot. Move the guest to LVM-thin, ZFS,
Ceph or qcow2 storage, or write a rule without `snapshot: before` for it.

**`APPROVAL_LOST`.** The gateway no longer knows the call behind an approval (for example
after the state directory was reset). Ask the agent to try again.

**`server certificate does not match the pinned fingerprint`.** The Proxmox node has a new
certificate, for example after a renewal or `pvecm updatecerts`. Check the new fingerprint
with `pvenode cert info` on the node, put it in `proxmox.fingerprint` in `belaygate.yaml`,
and restart the gateway.

**The gateway will not start.** Read the message: it names the file and the `chmod` to run
for permission problems. If it says the audit log failed verification, someone or
something changed the log. Look at it before moving it aside.

**The agent does not see the tools.** Check that the gateway's address is reachable from
the agent's machine (`curl http://GATEWAY:8787/healthz`) and that the token is right. A
wrong token gets `401`.

More: [Running the gateway](server.md), [Policy reference](policy.md),
[Proxmox token](proxmox-token.md).
