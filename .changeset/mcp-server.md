---

"belaygate": minor
"@belaygate/core": minor
"@belaygate/adapter-proxmox": minor
"@belaygate/fake-pve": minor
---

Add the `belaygate` MCP server: streamable HTTP endpoint with per-agent bearer tokens,
the policy pipeline (deny, ask with CLI or ntfy approval, snapshot before change),
`gate_plan`, `gate_await`, `gate_rollback_last` and `gate_audit_query`, a hash-chained
JSONL audit log, snapshot pruning, an admin socket, policy hot reload, and the CLI
(`serve`, `dev`, `agent-token`, `policy check|test`, `approve`, `deny`, `audit`).
Adapters can now re-read a target from live data with `resolveTarget`.
