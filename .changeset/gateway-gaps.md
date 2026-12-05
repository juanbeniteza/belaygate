---

"belaygate": minor
"@belaygate/adapter-proxmox": minor
---

Close gaps found after the first live run: `gate_plan` is now checked by the policy as a
read of the planned call's targets; refusals name targets by id only; pending approvals,
their calls and results are saved in `approvals.json` and survive restarts; reads write a
single audit record and withhold the result if it cannot be written; `pve_snapshot_delete`
refuses gateway (`belay-*`) snapshots.
