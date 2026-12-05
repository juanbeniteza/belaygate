---

"belaygate": minor
"@belaygate/core": minor
"@belaygate/adapter-proxmox": minor
"@belaygate/fake-pve": minor
---

Packaging for the first release: Docker image, hardened systemd unit, LXC install guide,
`belaygate policy schema` and `docs/policy.schema.json` for editor completion,
`belaygate dev --host`, publish metadata and licenses in every package. Example config and
policy now work as copied (quoted token hash, `cli` approvals only), and an unquoted
`token_sha256` gets a clear error.
