---
"belaygate": patch
---

The starter policy no longer takes a snapshot before config changes (memory, cores, start-on-boot, notes); they still wait for approval. Those changes are undone by setting the old values back, which the result shows, while rolling back a snapshot also reverts the guest's disk. Guests Proxmox cannot snapshot, such as containers with bind mounts, could not get config changes at all under the old rule.
