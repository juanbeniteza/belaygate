---
"belaygate": minor
"@belaygate/adapter-proxmox": minor
"@belaygate/fake-pve": minor
---

New `belaygate init` sets up the gateway interactively: it checks the Proxmox certificate and
token, then writes the config, the token file and the example policy with safe permissions,
and prints the command to connect an agent. New `belaygate check` tests a setup and lists
the guests Proxmox cannot snapshot, with the reason and the policy rules this affects.

The adapter has a new read tool, `pve_snapshot_support`, so agents can see which guests can
be snapshotted. Snapshot refusals now explain every disk that blocks a snapshot (bind
mounts, passthrough disks, raw images on file storage, storage without snapshots). The
install script no longer copies a placeholder config; run `belaygate init` instead. The
fake cluster gains a container with a bind mount.
