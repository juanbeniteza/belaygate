# Policy reference (schema version 1)

The policy is a YAML file that decides, for every tool call, whether it is **allowed**,
needs human approval (**ask**), or is **denied**. The gateway reads it from a path the
agent cannot write, and no tool can change it.

## Concepts

Every call the gateway evaluates has:

| Field     | Example                                                                       | Notes                                                             |
| --------- | ----------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `agent`   | `claude-ops`                                                                  | Name bound to the bearer token that made the call.                |
| `tool`    | `pve_guest_stop`                                                              | MCP tool name.                                                    |
| `risk`    | `mutate`                                                                      | Declared by the adapter for each tool, not by the agent.          |
| `targets` | `[{provider: pve, kind: lxc, id: "120", name: web, node: pve1, tags: [dev]}]` | Resolved from live provider data, not from the agent's arguments. |

Risk classes:

| Risk           | Meaning                                                       |
| -------------- | ------------------------------------------------------------- |
| `read`         | No side effects.                                              |
| `mutate`       | Changes state that can be undone (power, config).             |
| `destructive`  | Loses data unless a snapshot exists (rollback, disk changes). |
| `irreversible` | Cannot be undone by the gateway (deleting a guest).           |

## File layout

```yaml
version: 1

defaults:
  decision: deny # allow | ask | deny, for calls no rule matches. Default: deny
  approval:
    expires: 15m # default approval lifetime. Default: 15m
    channels: [cli] # channels that may resolve approvals. Default: [cli]

protected:
  decision: deny # deny | ask. Default: deny
  targets: # list of target selectors
    - { provider: pve, id: [100, 103] }
    - { tags: [critical] }

rules:
  - id: power-ask # optional, unique; shown in audit and approvals
    description: ... # optional
    match: # every listed field must match; {} matches everything
      tool: [pve_guest_stop, "pve_guest_re*"]
      agent: claude-*
      risk: [mutate, destructive]
      target: { kind: lxc, tags: [dev] }
    decision: ask
    snapshot: before # before | none. Default: none
    approval: # only for decision: ask
      expires: 10m
      channels: [ntfy]
```

### Patterns

`tool`, `agent` and the string fields of a target selector take one pattern or a list.
A list matches if any entry matches. `*` matches any run of characters and `?` exactly one;
every other character is literal. Matching is case-sensitive.

### Target selectors

| Field      | Matches                                                                       |
| ---------- | ----------------------------------------------------------------------------- |
| `provider` | Adapter id, e.g. `pve`.                                                       |
| `kind`     | e.g. `qemu`, `lxc`, `node`, `storage`.                                        |
| `id`       | Provider id. Numbers are compared as strings, so `100` and `"100"` are equal. |
| `name`     | Guest name. Does not match targets without a name.                            |
| `node`     | Cluster node.                                                                 |
| `tags`     | The target must carry **all** listed tags.                                    |

A rule with a `target` selector never matches a call that has no targets (such as
`pve_list_guests`).

### Durations

`500ms`, `30s`, `15m`, `2h`, `7d`, or combinations such as `1h30m`.

## Evaluation order

For each target of the call:

1. **Protected list.** If the call is not a `read` and the target matches a protected
   selector, the result is `deny` (or `ask` with `protected.decision: ask`). No rule can
   override this. Protected asks can only be approved through an out-of-band channel.
2. **Explicit deny.** If any matching rule says `deny`, the result is `deny`.
3. **Most specific rule.** Among matching `allow` and `ask` rules, the most specific wins.
   Specificity is the number of constrained fields: `agent`, `risk` and each target
   field count 1; `tool` counts 2 for an exact name and 1 for a glob. Ties go to the
   stricter decision, then to the rule that comes first in the file.
4. **Default.** If no rule matches, `defaults.decision` applies.
5. **Risk floor.** An `irreversible` call is never allowed without approval: `allow`
   becomes `ask`.

A call with several targets gets the strictest per-target result. If it needs approval,
the allowed channels are those that every matched rule permits; if none are shared, the
call is denied.

Approvals for `destructive` and `irreversible` calls, and for protected targets, must come
from an **out-of-band** channel, one the agent cannot reach (the CLI on the gateway host,
or a push notification to your phone). In-band prompts such as MCP elicitation can be
auto-accepted by a client, so they never count for these.

Snapshots are taken only when the final decision is `allow` or `ask`, the call is not a
`read`, and the winning rule says `snapshot: before`.

## Testing a policy

Write golden cases next to the policy and check them in CI:

```yaml
# cases.yaml
cases:
  - name: protected guest cannot be stopped
    call:
      agent: claude
      tool: pve_guest_stop
      risk: mutate
      targets: [{ provider: pve, kind: lxc, id: 103, tags: [critical] }]
    expect: { decision: deny, reason: protected }

  - name: reads are fine
    call: { agent: claude, tool: pve_list_guests, risk: read }
    expect: allow
```

`expect` can check `decision`, `reason` (`protected`, `rule`, `default`, `risk_floor`,
`approval_channel_conflict`), `rule`, `snapshot`, `out_of_band_only` and `channels`.
Run them with:

```sh
belaygate policy check policy.yaml
belaygate policy test policy.yaml cases.yaml
```

## Channels

`cli` (always available; approve with `belaygate approve <id>` on the gateway host) and
`ntfy` (when `approvals.ntfy` is set in the gateway config) are both out of band. The
gateway refuses to start, or to reload, a policy that names a channel it does not have.

## Proxmox tools

Match these names in `match.tool`, or match their risk with `match.risk`. Every tool that
names a guest takes its `vmid`.

| Tool                    | Risk        | What it does                                                         |
| ----------------------- | ----------- | -------------------------------------------------------------------- |
| `pve_list_nodes`        | read        | Nodes with status, CPU, memory and uptime                            |
| `pve_list_guests`       | read        | VMs and containers, with node, status and tags                       |
| `pve_guest_status`      | read        | One guest's state, uptime, CPU and memory                            |
| `pve_guest_config_get`  | read        | One guest's configuration                                            |
| `pve_list_storage`      | read        | Storage on each node, with type and usage                            |
| `pve_list_tasks`        | read        | Recent Proxmox tasks                                                 |
| `pve_snapshot_list`     | read        | A guest's snapshots                                                  |
| `pve_snapshot_support`  | read        | Which guests Proxmox can snapshot, and why not                       |
| `pve_guest_start`       | mutate      | Start a guest                                                        |
| `pve_guest_shutdown`    | mutate      | Clean shutdown (`timeout` in seconds, default 120)                   |
| `pve_guest_stop`        | mutate      | Hard stop, like pulling the plug                                     |
| `pve_guest_reboot`      | mutate      | Reboot                                                               |
| `pve_guest_config_set`  | mutate      | Set `memory` (MiB), `cores`, `onboot` or `description`; never tags   |
| `pve_snapshot_create`   | mutate      | Take a snapshot                                                      |
| `pve_snapshot_rollback` | destructive | Roll a guest back to a snapshot: disk and config, later changes lost |
| `pve_snapshot_delete`   | destructive | Delete a snapshot                                                    |

Agents cannot create or delete guests, or change disks, networks, firewall rules or nodes.

## Gateway tools

Besides the provider tools, the gateway adds its own:

| Tool                 | Risk        | Policy                                                       |
| -------------------- | ----------- | ------------------------------------------------------------ |
| `gate_plan`          | read        | Evaluated as a read of the planned call's targets.           |
| `gate_await`         | read        | Not evaluated. Waits for an approval and returns the result. |
| `gate_audit_query`   | read        | Not evaluated. The calling agent's own recent records.       |
| `gate_rollback_last` | destructive | Evaluated like any tool, against the guest's live tags.      |

So an agent that may not read a guest cannot plan calls on it either, and refusals name
targets only by id (`pve/lxc/100`), never by name or tag.

Match `gate_rollback_last` in a rule (for example together with `pve_snapshot_rollback`)
if agents should be able to undo gateway changes.
