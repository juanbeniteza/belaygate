---
"belaygate": patch
"@belaygate/adapter-proxmox": patch
---

Fixes from the first real install:

- Snapshot reasons name all of a guest's bind mounts (or passed-through disks) in one sentence, in order (mp0, mp1, mp10), instead of repeating the explanation for each.
- `belaygate init --dir` for a second gateway: gives it its own state directory, prints the commands for its own systemd service, and uses its own name in the agent connect commands. It also prints `--config` for `pending` and `check` when needed.
- The install script links `/usr/bin/belaygate`, so the command works in shells without `/usr/local/bin` on PATH, such as `pct exec`.
