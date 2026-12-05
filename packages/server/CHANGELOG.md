# belaygate

## 0.2.2

### Patch Changes

- 6caa032: The starter policy no longer takes a snapshot before config changes (memory, cores, start-on-boot, notes); they still wait for approval. Those changes are undone by setting the old values back, which the result shows, while rolling back a snapshot also reverts the guest's disk. Guests Proxmox cannot snapshot, such as containers with bind mounts, could not get config changes at all under the old rule.
- @belaygate/adapter-proxmox@0.2.2
  - @belaygate/core@0.2.2
  - @belaygate/fake-pve@0.2.2

## 0.2.1

### Patch Changes

- e93d9dd: - `belaygate init` works in the Docker image: it listens on all of the container's interfaces, keeps state in the image's volume, asks for the Docker host's address for the connect commands, and prints the `docker run` command. The image has a `belaygate` command, so `docker exec belaygate belaygate pending` works.
  - `belaygate init` describes the starter policy accurately (what runs without asking and what waits for approval).
- 73e2f55: Fixes from the first real install:
  
  - Snapshot reasons name all of a guest's bind mounts (or passed-through disks) in one sentence, in order (mp0, mp1, mp10), instead of repeating the explanation for each.
  - `belaygate init --dir` for a second gateway: gives it its own state directory, prints the commands for its own systemd service, and uses its own name in the agent connect commands. It also prints `--config` for `pending` and `check` when needed.
  - The install script links `/usr/bin/belaygate`, so the command works in shells without `/usr/local/bin` on PATH, such as `pct exec`.
- Updated dependencies [73e2f55]
  - @belaygate/adapter-proxmox@0.2.1
  - @belaygate/core@0.2.1
  - @belaygate/fake-pve@0.2.1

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

### Patch Changes

- Updated dependencies [8e8caa6]
  - @belaygate/adapter-proxmox@0.2.0
  - @belaygate/fake-pve@0.2.0
  - @belaygate/core@0.2.0

## 0.1.2

### Patch Changes

- 63959fd: `belaygate dev` started with `npx` prints approval commands that start with `npx belaygate`.
- @belaygate/adapter-proxmox@0.1.2
  - @belaygate/core@0.1.2
  - @belaygate/fake-pve@0.1.2

## 0.1.1

### Patch Changes

- 37b67c1: Packages are now published from CI with npm trusted publishing and carry provenance. The npm
  README links to the installer and the Docker image.
- @belaygate/adapter-proxmox@0.1.1
  - @belaygate/core@0.1.1
  - @belaygate/fake-pve@0.1.1

## 0.1.0

### Minor Changes

- 1e9c762: Close gaps found after the first live run: `gate_plan` is now checked by the policy as a
  read of the planned call's targets; refusals name targets by id only; pending approvals,
  their calls and results are saved in `approvals.json` and survive restarts; reads write a
  single audit record and withhold the result if it cannot be written; `pve_snapshot_delete`
  refuses gateway (`belay-*`) snapshots.
- e436d78: Add `install.sh`, a one-line installer for Linux servers (Node.js from nodejs.org with a
  checksum check if needed, belaygate in /opt/belaygate, user, example config, systemd unit;
  re-run to upgrade). Add `belaygate --version`. The npm package now ships the example config,
  policy and systemd unit in `share/`. The CLI falls back to /etc/belaygate/belaygate.yaml
  when no config is given and there is none in the current folder.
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

### Patch Changes

- 7e504dc: Add the `admin_socket` config option and explain, instead of failing with EINVAL, when the
  admin socket path is longer than unix sockets allow. The socket is now created owner-only.
- Updated dependencies [1e9c762]
- Updated dependencies [3ef5fa4]
- Updated dependencies [add03c2]
- Updated dependencies [e99937f]
  - @belaygate/adapter-proxmox@0.1.0
  - @belaygate/core@0.1.0
  - @belaygate/fake-pve@0.1.0
