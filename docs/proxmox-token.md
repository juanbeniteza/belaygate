# A least-privilege Proxmox API token for belaygate

> Checked on Proxmox VE 9.3. Please report differences on other versions.

belaygate should hold a token that can do exactly what your policy might allow, and nothing
more. The policy is one line of defence; Proxmox permissions are the second. Even if the
gateway or the policy has a bug, the token limits the damage.

The setup below uses two roles:

- **read everywhere**, so the agent can see the whole cluster, and
- **change only guests in one pool**, so the agent can never change anything else, whatever
  the policy says.

Two ways to get there:

- **You made the read-only token from the README** (`--privsep 0`, `PVEAuditor` on `/`):
  keep it and follow [Allow changes](#allow-changes). belaygate needs no change.
- **Starting fresh:** follow steps 1 to 6 below.

## Allow changes

The README's token has `--privsep 0`, so it has exactly the rights of the user
`belaygate@pve`. To let it change some guests, give that user a change role on a pool and
put those guests in the pool. Run on a Proxmox node:

```sh
pveum role add BelaygateOperator --privs "VM.PowerMgmt VM.Snapshot VM.Snapshot.Rollback VM.Config.Memory VM.Config.CPU VM.Config.Options"
pveum pool add agent-managed --comment "Guests belaygate may change"
pveum pool modify agent-managed --vms 120,121,130   # the guests the agent may change
pveum acl modify /pool/agent-managed --users belaygate@pve --roles BelaygateOperator
```

It takes effect at once; restart nothing. The user still reads everything through
`PVEAuditor`, and Proxmox refuses changes to guests outside the pool (`403`), whatever the
policy says. Leave critical guests out of the pool. The privileges are explained in step 1.

## 1. Create the roles

```sh
pveum role add BelaygateReader --privs "Sys.Audit Datastore.Audit VM.Audit"
pveum role add BelaygateOperator --privs "VM.PowerMgmt VM.Snapshot VM.Snapshot.Rollback VM.Config.Memory VM.Config.CPU VM.Config.Options"
```

| Privilege                                                | Used by                               |
| -------------------------------------------------------- | ------------------------------------- |
| `Sys.Audit`                                              | node status, task lists               |
| `Datastore.Audit`                                        | storage list, snapshot support checks |
| `VM.Audit`                                               | guest lists, status, config reads     |
| `VM.PowerMgmt`                                           | start, shutdown, stop, reboot         |
| `VM.Snapshot`                                            | create and delete snapshots           |
| `VM.Snapshot.Rollback`                                   | rollback                              |
| `VM.Config.Memory`, `VM.Config.CPU`, `VM.Config.Options` | `pve_guest_config_set`                |

Leave out what you will never allow. Do **not** grant `VM.Allocate` (create and delete
guests), `Sys.Modify`, `Permissions.Modify` or `Datastore.Allocate`.

## 2. Put the guests the agent may change in a pool

```sh
pveum pool add agent-managed --comment "Guests belaygate may change"
pveum pool modify agent-managed --vms 120,121,130
```

Keep critical guests (DNS, VPN, password manager, the VM running your agent) **out** of the
pool. Then even a policy mistake cannot touch them.

## 3. Create a user and a privilege-separated token

```sh
pveum user add belaygate@pve --comment "belaygate MCP gateway"
pveum user token add belaygate@pve gateway --privsep 1
```

Save the secret it prints. Proxmox shows it only once.

With `--privsep 1` the token's permissions are the intersection of the user's and its own
ACLs, so grant both:

```sh
pveum acl modify / --users belaygate@pve --roles BelaygateReader
pveum acl modify / --tokens 'belaygate@pve!gateway' --roles BelaygateReader
pveum acl modify /pool/agent-managed --users belaygate@pve --roles BelaygateOperator
pveum acl modify /pool/agent-managed --tokens 'belaygate@pve!gateway' --roles BelaygateOperator
```

## 4. Check

```sh
pveum user token permissions belaygate@pve gateway
```

Pool permissions are checked when a call is made, so they appear under `/pool/agent-managed`,
not under each `/vms/<id>`. To confirm, a config change on a guest outside the pool must
fail with `403 Permission check failed`.

Note that Proxmox answers `403` (not `404`) for a VMID that does not exist, because the
permission check runs first.

## 5. Pin the certificate

Proxmox uses a self-signed certificate by default. Give belaygate its SHA-256 fingerprint so
it never sends the token to anything else:

```sh
pvenode cert info --output-format json | grep -A1 '"filename" : "pve-ssl.pem"'
```

## 6. Store the secret

Write `belaygate@pve!gateway=<secret>` to a file only the belaygate service user can read
(mode `0600`), or use a systemd credential. Never put it in the policy file, an MCP client
config, or anywhere the agent can read.

## What snapshots can and cannot protect

`snapshot: before` rules work only when Proxmox can snapshot every disk of the guest:

| Storage                        | VMs               | Containers |
| ------------------------------ | ----------------- | ---------- |
| LVM-thin, ZFS, Ceph RBD, Btrfs | yes               | yes        |
| Directory, NFS, CIFS           | qcow2 images only | no         |
| LVM (thick)                    | no                | no         |

Proxmox also refuses to snapshot a container that has **any bind mount or device mount**
(`mp0: /host/path,...`), even with `backup=0`. On ZFS, rollback only works to the most
recent snapshot. When a rule asks for a snapshot that cannot be taken, belaygate refuses
the call rather than running it unprotected.

`belaygate check` lists every guest that cannot be snapshotted and why, and which of your
policy rules that affects.
