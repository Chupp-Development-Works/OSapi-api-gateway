#!/bin/sh
# Downloads OSapi into ./OSapi and gets it ready to run. Linux and macOS.
# On Debian and Ubuntu it offers to install Node.js if that is missing or too old.
# Set OSAPI_YES=1 to accept that without being asked. Nothing else outside the folder changes.
set -eu

REPO=https://github.com/Chupp-Development-Works/OSapi-api-gateway
DIR=${1:-OSapi}

fail() { echo "OSapi: $1" >&2; exit 1; }

node_ok() {
  command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1 &&
    node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 19) ? 0 : 1)'
}

install_node() {
  have=$(node -v 2>/dev/null || echo none)
  need="Node.js 22.19 or newer is needed, and you have $have."
  [ "$(uname)" != Darwin ] || fail "$need Install it with: brew install node"
  [ -f /etc/debian_version ] || fail "$need Get it from https://nodejs.org"

  if [ "${OSAPI_YES:-}" != 1 ]; then
    # The script itself arrives on stdin, so the answer has to come from the terminal.
    # A subshell, because sh exits on the spot when this fails in the main shell.
    (: </dev/tty) 2>/dev/null || fail "$need Run this again with OSAPI_YES=1 to install it."
    echo "$need"
    [ "$have" = none ] || echo "Installing it replaces $have for everything on this machine."
    printf 'Install Node.js 24 from NodeSource now? [Y/n] '
    read -r answer </dev/tty
    case $answer in '' | [Yy]*) ;; *) fail "stopped. Nothing was changed." ;; esac
  fi

  sudo=
  if [ "$(id -u)" != 0 ]; then
    command -v sudo >/dev/null 2>&1 || fail "installing Node.js needs root. Run this as root, or install sudo."
    sudo=sudo
  fi
  echo "Installing Node.js 24..."
  curl -fsSL https://deb.nodesource.com/setup_24.x -o "$tmp/node.sh" || fail "could not download the Node.js setup"
  if ! $sudo bash "$tmp/node.sh" >"$tmp/node.log" 2>&1 </dev/null ||
    ! $sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y nodejs >>"$tmp/node.log" 2>&1 </dev/null; then
    tail -n 20 "$tmp/node.log" >&2
    fail "installing Node.js failed. The last lines are above."
  fi
  hash -r
  node_ok || fail "Node.js 24 is installed, but $(command -v node) is still $(node -v). Remove that one and run this again."
  echo "Node.js $(node -v) is ready."
}

# Removes only the files this script made, by name.
clean_up() {
  rm -f "$tmp/osapi.tar.gz" "$tmp/node.sh" "$tmp/node.log"
  rmdir "$tmp" 2>/dev/null || true
}

# Wrapped in a function so a download that is cut off cannot run half a script.
main() {
  for tool in curl tar; do
    command -v "$tool" >/dev/null 2>&1 || fail "$tool is missing. Install it and run this again."
  done
  [ ! -e "$DIR" ] || fail "$DIR already exists. Move it away, or pass another folder name."

  tmp=$(mktemp -d)
  trap clean_up EXIT
  node_ok || install_node

  echo "Downloading OSapi..."
  curl -fsSL "$REPO/archive/refs/heads/main.tar.gz" -o "$tmp/osapi.tar.gz" || fail "the download failed"
  mkdir "$DIR"
  tar -xzf "$tmp/osapi.tar.gz" -C "$DIR" --strip-components=1

  cd "$DIR"
  npm ci --no-fund --no-audit </dev/null

  cat <<EOF

OSapi is ready in $DIR. To try it on this machine, until you close it:

  cd $DIR
  npm run dev          the gateway, at http://localhost:8787
  npm run dev:manage   the manager, at http://localhost:8788

Those two are for testing only. To keep it running for real, deploy it to Cloudflare:
follow "Install" in README.md.
EOF
}

main
