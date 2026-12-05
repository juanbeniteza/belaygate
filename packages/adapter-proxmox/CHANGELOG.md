# @belaygate/adapter-proxmox

## 0.1.2

### Patch Changes

- @belaygate/core@0.1.2

## 0.1.1

### Patch Changes

- @belaygate/core@0.1.1

## 0.1.0

### Minor Changes

- 1e9c762: Close gaps found after the first live run: `gate_plan` is now checked by the policy as a
  read of the planned call's targets; refusals name targets by id only; pending approvals,
  their calls and results are saved in `approvals.json` and survive restarts; reads write a
  single audit record and withhold the result if it cannot be written; `pve_snapshot_delete`
  refuses gateway (`belay-*`) snapshots.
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
- e99937f: Add the Proxmox VE adapter: typed `pve_*` tools resolved against live cluster data, TLS
  certificate pinning, task waiting, and snapshot support checks per storage type. Core gains
  the `ProviderAdapter` interface and `capText` for untrusted text.

### Patch Changes

- Updated dependencies [3ef5fa4]
- Updated dependencies [add03c2]
- Updated dependencies [e99937f]
  - @belaygate/core@0.1.0
