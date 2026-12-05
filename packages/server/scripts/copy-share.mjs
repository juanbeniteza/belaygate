// Copies the example config, example policy and systemd unit into share/ so they ship in
// the npm package (install.sh copies them into /etc/belaygate).
import { copyFileSync, mkdirSync } from "node:fs";

const root = new URL("../../../", import.meta.url);
const share = new URL("../share/", import.meta.url);
mkdirSync(share, { recursive: true });
for (const [from, to] of [
  ["examples/policy.yaml", "policy.example.yaml"],
  ["examples/belaygate.yaml", "belaygate.example.yaml"],
  ["deploy/systemd/belaygate.service", "belaygate.service"],
]) {
  copyFileSync(new URL(from, root), new URL(to, share));
}
