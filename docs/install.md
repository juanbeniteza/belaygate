# Install belaygate in an LXC container

This sets up belaygate as a systemd service in its own small Debian container on Proxmox.
It takes about 20 minutes. Do [the Proxmox token](proxmox-token.md) first; you will need
the token and the node's certificate fingerprint.

Why a container of its own: the gateway holds the Proxmox API token. Keep it off the
hypervisor and away from the machine the agent runs on, so a compromised agent host
cannot read the token or edit the policy.

Prefer Docker? See [Docker](#docker) at the end.

## Quick install

Inside the container (step 1 below), as root:

```sh
curl -fsSL https://raw.githubusercontent.com/juanbeniteza/belaygate/main/install.sh -o install.sh
less install.sh      # read it first
sh install.sh        # or: sh install.sh 0.1.0
```

It installs Node.js if needed (the official build, checked against its SHA-256), puts
belaygate in `/opt/belaygate`, creates the `belaygate` user, copies the example policy to
`/etc/belaygate` and installs the systemd unit. It does not start the service. Then:

```sh
belaygate init                     # connects to Proxmox and writes the config
systemctl enable --now belaygate
```

and connect your agent with the command `init` prints (step 6 below). Run the script
again to upgrade; your config is never overwritten.

The rest of this page does the same by hand.

## 1. Create the container

In the Proxmox UI or on a node shell. Use a Debian 13 template, unprivileged, with a small
footprint:

```sh
pveam update
pveam download local debian-13-standard_13.6-1_amd64.tar.zst   # check `pveam available` for the current name
pct create 250 local:vztmpl/debian-13-standard_13.6-1_amd64.tar.zst \
  --hostname belaygate --unprivileged 1 --features nesting=1 \
  --cores 1 --memory 512 --swap 0 --rootfs local-lvm:4 \
  --net0 name=eth0,bridge=vmbr0,ip=dhcp --onboot 1 \
  --tags critical
pct start 250
pct enter 250
```

Tag it `critical` (or put it in your policy's protected list) so no agent can stop the
gateway that guards it.

## 2. Install Node.js and belaygate

belaygate needs Node.js 22.12 or newer. Debian's own `nodejs` package is older, so use
the NodeSource repository (or any other Node 22/24 install you trust):

```sh
apt-get update && apt-get install -y curl ca-certificates
curl -fsSL https://deb.nodesource.com/setup_24.x -o /tmp/nodesource.sh
less /tmp/nodesource.sh          # read it before running it
bash /tmp/nodesource.sh && apt-get install -y nodejs
npm install -g belaygate
belaygate --help
```

## 3. Create the user and files

```sh
useradd --system --home-dir /var/lib/belaygate --shell /usr/sbin/nologin belaygate
install -d -m 0750 -o root -g belaygate /etc/belaygate
```

The Proxmox token, readable only by the gateway user:

```sh
install -m 0600 -o belaygate -g belaygate /dev/null /etc/belaygate/pve.token
nano /etc/belaygate/pve.token     # one line: belaygate@pve!gateway=xxxxxxxx-...
```

The policy, owned by root so that the gateway (and anything that takes it over) cannot
change its own rules:

```sh
curl -fsSL https://raw.githubusercontent.com/juanbeniteza/belaygate/main/examples/policy.yaml \
  -o /etc/belaygate/policy.yaml
chmod 0644 /etc/belaygate/policy.yaml
nano /etc/belaygate/policy.yaml
belaygate policy check /etc/belaygate/policy.yaml
```

A token for each agent:

```sh
belaygate agent-token --name claude
```

Keep the printed `bgt_...` token for step 6. The config gets only its hash.

## 4. Write the config

```sh
curl -fsSL https://raw.githubusercontent.com/juanbeniteza/belaygate/main/examples/belaygate.yaml \
  -o /etc/belaygate/belaygate.yaml
chown root:belaygate /etc/belaygate/belaygate.yaml
chmod 0640 /etc/belaygate/belaygate.yaml
nano /etc/belaygate/belaygate.yaml
```

Set at least:

- `listen.host`: the container's LAN or VPN address (`hostname -I`), or `0.0.0.0` if a
  firewall limits who can connect. Never expose the port to the internet.
- `state_dir: /var/lib/belaygate`
- `agents`: the name and `token_sha256` from step 3.
- `proxmox.url`, `proxmox.token_file: /etc/belaygate/pve.token`, `proxmox.fingerprint`.

## 5. Run it as a service

```sh
curl -fsSL https://raw.githubusercontent.com/juanbeniteza/belaygate/main/deploy/systemd/belaygate.service \
  -o /etc/systemd/system/belaygate.service
systemctl daemon-reload
systemctl enable --now belaygate
systemctl status belaygate
journalctl -u belaygate -f
```

The unit runs as `belaygate`, keeps state in `/var/lib/belaygate` (mode 0700), and is
sandboxed: read-only system, no privileges, no access to home directories.

If it does not start, the journal says why. It refuses to start with loose file
permissions and names the `chmod` to run.

## 6. Connect your agent

From the machine where the agent runs:

```sh
curl http://BELAYGATE-ADDRESS:8787/healthz       # {"ok":true}
claude mcp add --transport http belaygate http://BELAYGATE-ADDRESS:8787/mcp \
  --header "Authorization: Bearer bgt_..."
```

## 7. Approve and operate

On the gateway container, as root:

```sh
belaygate pending
belaygate approve <id>
belaygate audit tail -n 50
systemctl reload belaygate     # after editing the policy
```

For approvals on your phone, see the ntfy section of
[Getting started](getting-started.md#9-optional-approve-from-your-phone).

## Updating

If you used the quick install, run `install.sh` again (or `sh install.sh 0.2.0` for a given
version). It restarts a running service. If you installed with npm:

```sh
npm install -g belaygate@latest
systemctl restart belaygate
```

Pending approvals and the audit log are kept across restarts.

## Backups

Back up `/etc/belaygate` and `/var/lib/belaygate`. The audit log (`audit.jsonl`) is the
record of everything agents did; copy it somewhere the gateway cannot write if you want it
to survive a compromised gateway.

## Uninstall

```sh
systemctl disable --now belaygate
rm -rf /opt/belaygate /usr/local/bin/belaygate /usr/bin/belaygate /etc/systemd/system/belaygate.service
userdel belaygate
```

This leaves `/etc/belaygate` (config, token) and `/var/lib/belaygate` (audit log, state)
for you to keep or delete. Also delete the Proxmox token: `pveum user token remove
belaygate@pve gateway` on a node.

## Docker

Images for amd64 and arm64 are published to `ghcr.io/juanbeniteza/belaygate`, tagged with
the version and `latest`. The image runs as uid 1000, reads its config from
`/etc/belaygate` and keeps its state in a volume at `/var/lib/belaygate`.

Make a folder for the config that uid 1000 can write, and run the setup in the image:

```sh
mkdir -p /etc/belaygate && chown 1000:1000 /etc/belaygate
docker run --rm -it -v /etc/belaygate:/etc/belaygate ghcr.io/juanbeniteza/belaygate init
```

It asks the same questions as on a normal install, except the listen address: in the
container belaygate listens on all interfaces, and it asks for the Docker host's address
instead, for the connect command. At the end it prints the `docker run` command, pinned to
its version, for example:

```sh
docker run -d --name belaygate --restart unless-stopped -p 192.0.2.10:8787:8787 \
  -v /etc/belaygate:/etc/belaygate:ro -v belaygate-state:/var/lib/belaygate \
  ghcr.io/juanbeniteza/belaygate:VERSION
```

Put an address in `-p` (as above) so the port is published only on your LAN or VPN, never on
a public interface. Then use the CLI through `docker exec`:

```sh
docker exec belaygate belaygate pending
docker exec belaygate belaygate approve <id>
docker exec belaygate belaygate check
```

To update, pull the new image and run the same `docker run` command with the new tag. The
state volume keeps pending approvals and the audit log.

To try it without a cluster:
`docker run --rm -p 8787:8787 ghcr.io/juanbeniteza/belaygate dev --host 0.0.0.0`. It prints
the commands to approve; run them with `docker exec` and the container's name or id
(`docker ps` shows it).
