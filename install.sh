#!/bin/sh
# Install or upgrade the belaygate gateway on Linux, as a systemd service:
#
#   curl -fsSL https://raw.githubusercontent.com/juanbeniteza/belaygate/main/install.sh | sudo sh
#   curl -fsSL https://raw.githubusercontent.com/juanbeniteza/belaygate/main/install.sh | sudo sh -s -- 0.1.0
#
# What it does, and nothing else:
#   - uses Node.js from PATH if it is 22.12 or newer; otherwise downloads the official Node.js
#     24 build from nodejs.org, checks it against the release's SHASUMS256.txt and unpacks it
#     into /opt/belaygate/node (private to belaygate; the system's Node is not touched)
#   - installs the belaygate npm package into /opt/belaygate/app (install scripts disabled)
#     and writes /usr/local/bin/belaygate (linked from /usr/bin/belaygate)
#   - creates the system user `belaygate` and /etc/belaygate, and copies the example policy
#     there if there is none yet (existing files are never changed); `belaygate init` then
#     writes the config
#   - installs /etc/systemd/system/belaygate.service; it does not enable or start it on a
#     first install, because the config needs your Proxmox details first. On an upgrade, a
#     running service is restarted.
#
# Settings: BELAYGATE_VERSION (or the first argument; default: the latest release),
# BELAYGATE_PREFIX (default /opt/belaygate), BELAYGATE_NPM_REGISTRY and BELAYGATE_NODE_MIRROR
# for mirrors, BELAYGATE_PACKAGE to install another npm spec (a tarball or folder).
#
# Uninstall: systemctl disable --now belaygate; rm -rf /opt/belaygate /usr/local/bin/belaygate
#   /usr/bin/belaygate /etc/systemd/system/belaygate.service. /etc/belaygate and /var/lib/belaygate (your config,
#   audit log and state) are left for you to remove.
set -eu

prefix="${BELAYGATE_PREFIX:-/opt/belaygate}"
prefix="${prefix%/}"
registry="${BELAYGATE_NPM_REGISTRY:-https://registry.npmjs.org}"
registry="${registry%/}"
node_mirror="${BELAYGATE_NODE_MIRROR:-https://nodejs.org/dist}"
node_mirror="${node_mirror%/}"
version="${1:-${BELAYGATE_VERSION:-}}"
version="${version#v}"
config_dir=/etc/belaygate
unit=/etc/systemd/system/belaygate.service

say() { printf 'belaygate install: %s\n' "$*"; }
fail() {
  printf 'belaygate install: %s\n' "$*" >&2
  exit 1
}

fetch() {
  if command -v curl >/dev/null 2>&1; then
    curl --fail --silent --show-error --location --retry 3 --output "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then
    wget --quiet --tries=3 --output-document="$2" "$1"
  else
    fail "curl or wget is needed."
  fi
}

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d ' ' -f 1
  else
    fail "sha256sum is needed to check the Node.js download."
  fi
}

# --- checks -------------------------------------------------------------------------------

[ "$(uname -s)" = Linux ] || fail "this script installs on Linux. Elsewhere, see docs/install.md (Docker)."
[ "$(id -u)" = 0 ] || fail "run it as root, e.g.: curl -fsSL .../install.sh | sudo sh"
case "$(uname -m)" in
  x86_64 | amd64) arch=x64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) fail "no Node.js build for $(uname -m); install Node.js 22.12+ yourself and run this again." ;;
esac
case "$prefix" in
  /*) ;;
  *) fail "BELAYGATE_PREFIX must be an absolute path." ;;
esac

temporary="$(mktemp -d "${TMPDIR:-/tmp}/belaygate-install.XXXXXX")"
trap 'rm -rf "$temporary"' EXIT INT TERM

# --- version ------------------------------------------------------------------------------

if [ -n "${BELAYGATE_PACKAGE:-}" ]; then
  spec="$BELAYGATE_PACKAGE"
else
  if [ -z "$version" ]; then
    fetch "$registry/-/package/belaygate/dist-tags" "$temporary/tags.json" ||
      fail "could not read the current release from $registry."
    version="$(sed -n 's/.*"latest":"\([^"]*\)".*/\1/p' "$temporary/tags.json")"
    [ -n "$version" ] || fail "$registry lists no belaygate release."
  fi
  printf '%s' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$' ||
    fail "not a version: $version"
  spec="belaygate@$version"
fi

# --- Node.js ------------------------------------------------------------------------------

node_ok() {
  "$1" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=12)?0:1)' \
    >/dev/null 2>&1
}

node=""
if [ -x "$prefix/node/bin/node" ] && node_ok "$prefix/node/bin/node"; then
  node="$prefix/node/bin/node"
elif command -v node >/dev/null 2>&1 && node_ok "$(command -v node)"; then
  node="$(command -v node)"
fi

if [ -z "$node" ]; then
  if [ -f /etc/alpine-release ] || ldd --version 2>&1 | grep -qi musl; then
    fail "the official Node.js builds need glibc. Install Node.js 22.12+ with your package manager (apk add nodejs npm) and run this again."
  fi
  say "downloading Node.js 24 from $node_mirror"
  fetch "$node_mirror/latest-v24.x/SHASUMS256.txt" "$temporary/SHASUMS256.txt" ||
    fail "could not read $node_mirror/latest-v24.x/SHASUMS256.txt"
  file="$(sed -n "s|^[0-9a-f]\{64\}  \(node-v24\.[0-9.]*-linux-$arch\.tar\.gz\)\$|\1|p" "$temporary/SHASUMS256.txt" | head -n 1)"
  [ -n "$file" ] || fail "no Node.js 24 build for linux-$arch on $node_mirror."
  expected="$(sed -n "s|^\([0-9a-f]\{64\}\)  $file\$|\1|p" "$temporary/SHASUMS256.txt")"
  fetch "$node_mirror/latest-v24.x/$file" "$temporary/$file" || fail "could not download $file"
  [ "$(sha256 "$temporary/$file")" = "$expected" ] ||
    fail "$file does not match its SHA-256 in SHASUMS256.txt; not installing it."
  mkdir -p "$temporary/node"
  tar -xzf "$temporary/$file" -C "$temporary/node" --strip-components=1
  mkdir -p "$prefix"
  rm -rf "$prefix/node.old"
  [ -d "$prefix/node" ] && mv "$prefix/node" "$prefix/node.old"
  mv "$temporary/node" "$prefix/node"
  rm -rf "$prefix/node.old"
  node="$prefix/node/bin/node"
fi
npm_cli="$(dirname "$node")/npm"
[ -x "$npm_cli" ] || npm_cli="$(command -v npm || true)"
[ -n "$npm_cli" ] || fail "npm was not found next to $node; install npm and run this again."
say "using Node.js $("$node" -v) at $node"

# --- belaygate ----------------------------------------------------------------------------

say "installing $spec"
mkdir -p "$prefix"
rm -rf "$prefix/app.new"
mkdir -p "$prefix/app.new"
printf '{"private":true}\n' >"$prefix/app.new/package.json"
PATH="$(dirname "$node"):$PATH" "$npm_cli" install --prefix "$prefix/app.new" \
  --registry "$registry" --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error \
  "$spec" >/dev/null || fail "npm could not install $spec."
pkg="$prefix/app.new/node_modules/belaygate"
[ -f "$pkg/dist/cli.js" ] || fail "$spec does not look like the belaygate package."
rm -rf "$prefix/app.old"
[ -d "$prefix/app" ] && mv "$prefix/app" "$prefix/app.old"
mv "$prefix/app.new" "$prefix/app"
rm -rf "$prefix/app.old"
pkg="$prefix/app/node_modules/belaygate"

cat >"$temporary/belaygate" <<EOF
#!/bin/sh
# Written by the belaygate installer.
exec "$node" "$pkg/dist/cli.js" "\$@"
EOF
install -m 0755 "$temporary/belaygate" /usr/local/bin/belaygate
# Some shells start without /usr/local/bin on PATH, such as `pct exec` from the Proxmox host
# and cron. Link the command into /usr/bin too, unless something else is already there.
if [ ! -e /usr/bin/belaygate ] || [ "$(readlink /usr/bin/belaygate 2>/dev/null)" = /usr/local/bin/belaygate ]; then
  ln -sf /usr/local/bin/belaygate /usr/bin/belaygate
fi
installed="$(/usr/local/bin/belaygate --version 2>/dev/null || true)"

# --- user, config, service ----------------------------------------------------------------

if ! id belaygate >/dev/null 2>&1; then
  say "creating system user belaygate"
  if command -v useradd >/dev/null 2>&1; then
    useradd --system --home-dir /var/lib/belaygate --no-create-home --shell /usr/sbin/nologin belaygate
  else
    adduser -S -D -H -h /var/lib/belaygate -s /sbin/nologin belaygate
  fi
fi

mkdir -p "$config_dir"
chown root:belaygate "$config_dir"
chmod 0750 "$config_dir"
if [ ! -e "$config_dir/policy.yaml" ]; then
  sed '/^# yaml-language-server:/d' "$pkg/share/policy.example.yaml" >"$temporary/policy.yaml"
  install -m 0644 -o root -g root "$temporary/policy.yaml" "$config_dir/policy.yaml"
fi
configured=no
if [ -e "$config_dir/belaygate.yaml" ] && ! grep -Eq 'token_sha256: *"?0{64}' "$config_dir/belaygate.yaml"; then
  configured=yes
fi
# Reference copies of the current examples, for comparing after an upgrade.
install -m 0644 "$pkg/share/policy.example.yaml" "$config_dir/policy.example.yaml"
install -m 0644 "$pkg/share/belaygate.example.yaml" "$config_dir/belaygate.example.yaml"

if [ -d /run/systemd/system ]; then
  install -m 0644 "$pkg/share/belaygate.service" "$unit"
  systemctl daemon-reload
  if systemctl is-active --quiet belaygate; then
    say "restarting the running service"
    systemctl restart belaygate
  fi
else
  say "systemd is not running here; start it yourself with: belaygate serve --config $config_dir/belaygate.yaml"
fi

say "installed ${installed:-belaygate} to $prefix"
if [ "$configured" = no ]; then
  cat <<EOF

Next:
  1. belaygate init                        connects to Proxmox and writes the config
  2. systemctl enable --now belaygate      starts it (journalctl -u belaygate -f for logs)

Details: https://github.com/juanbeniteza/belaygate#set-up
EOF
fi
