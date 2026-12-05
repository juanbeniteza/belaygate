# A least-privilege Proxmox API token for belaygate

> **Status: draft, not yet checked on a real cluster.**

belaygate should hold a token that can do exactly what your policy might allow, and nothing
more. Even if the gateway is compromised, the token limits the damage.

## 1. Create a role

Start with the privileges the v0.1 tools need:

| Privilege                                                | Used by                                  |
| -------------------------------------------------------- | ---------------------------------------- |
| `Sys.Audit`                                              | node and cluster status, task lists      |
| `Datastore.Audit`                                        | storage list, snapshot capability checks |
| `VM.Audit`                                               | guest lists, status, config reads        |
| `VM.PowerMgmt`                                           | start, shutdown, stop, reboot            |
| `VM.Snapshot`                                            | create and delete snapshots              |
| `VM.Snapshot.Rollback`                                   | rollback                                 |
| `VM.Config.Memory`, `VM.Config.CPU`, `VM.Config.Options` | `pve.guest_config_set`                   |

Leave out any you will never allow in the policy. Do **not** grant `VM.Allocate` (create and
delete guests), `Sys.Modify`, `Permissions.Modify` or `Datastore.Allocate`.

```sh
pveum role add BelaygateOperator --privs "Sys.Audit Datastore.Audit VM.Audit VM.PowerMgmt VM.Snapshot VM.Snapshot.Rollback VM.Config.Memory VM.Config.CPU VM.Config.Options"
```

## 2. Create a user and a privilege-separated token

```sh
pveum user add belaygate@pve --comment "belaygate MCP gateway"
pveum user token add belaygate@pve gateway --privsep 1
```

Save the token secret it prints. Proxmox shows it only once.

With `--privsep 1`, the token's permissions are the intersection of the user's and its own
ACLs, so grant the role to both:

```sh
pveum acl modify / --users belaygate@pve --roles BelaygateOperator
pveum acl modify / --tokens 'belaygate@pve!gateway' --roles BelaygateOperator
```

To limit belaygate to some guests, grant on a pool (`/pool/<name>`) or on individual guests
(`/vms/<vmid>`) instead of `/`. The status and storage reads need `/nodes` and `/storage`
paths too.

## 3. Give the token to belaygate

Store the secret in a file only the belaygate service user can read (mode `0600`), or as a
systemd credential. Never put it in the policy file, an MCP client config, or anywhere the
agent can read.

## 4. Check

```sh
pveum user token permissions belaygate@pve gateway
```
