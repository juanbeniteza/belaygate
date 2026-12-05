# @belaygate/fake-pve

## 0.2.2

No changes in this release.

## 0.2.1

No changes in this release.

## 0.2.0

### Minor Changes

- 8e8caa6: New `belaygate init` sets up the gateway interactively: it checks the Proxmox certificate and
  token, then writes the config, the token file and the example policy with safe permissions,
  and prints the command to connect an agent. New `belaygate check` tests a setup and lists
  the guests Proxmox cannot snapshot, with the reason and the policy rules this affects.
  
  The adapter has a new read tool, `pve_snapshot_support`, so agents can see which guests can
  be snapshotted. Snapshot refusals now explain every disk that blocks a snapshot (bind
  mounts, passthrough disks, raw images on file storage, storage without snapshots). The
  install script no longer copies a placeholder config; run `belaygate init` instead. The
  fake cluster gains a container with a bind mount.

## 0.1.2

No changes in this release.

## 0.1.1

No changes in this release.

## 0.1.0

### Minor Changes

- 3ef5fa4: Add the `belaygate` MCP server: streamable HTTP endpoint with per-agent bearer tokens,
  the policy pipeline (deny, ask with CLI or ntfy approval, snapshot before change),
  `gate_plan`, `gate_await`, `gate_rollback_last` and `gate_audit_query`, a hash-chained
  JSONL audit log, snapshot pruning, an admin socket, policy hot reload, and the CLI
  (`serve`, `dev`, `agent-token`, `policy check|test`, `approve`, `deny`, `audit`).
  Adapters can now re-read a target from live data with `resolveTarget`.
- add03c2: Packaging for the first release: Docker image, hardened systemd unit, LXC install guide,
  `belaygate policy schema` and `docs/policy.schema.json` for editor completion,
  `belaygate dev --host`, publish metadata and licenses in every package. Example config and
  policy now work as copied (quoted token hash, `cli` approvals only), and an unquoted
  `token_sha256` gets a clear error.
