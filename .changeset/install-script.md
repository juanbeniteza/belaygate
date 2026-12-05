---

## "belaygate": minor

Add `install.sh`, a one-line installer for Linux servers (Node.js from nodejs.org with a
checksum check if needed, belaygate in /opt/belaygate, user, example config, systemd unit;
re-run to upgrade). Add `belaygate --version`. The npm package now ships the example config,
policy and systemd unit in `share/`. The CLI falls back to /etc/belaygate/belaygate.yaml
when no config is given and there is none in the current folder.
