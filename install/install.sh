#!/bin/sh
# Downloads OSapi into ./OSapi and gets it ready to run. Linux and macOS.
# Changes nothing outside that folder and does not need root.
set -eu

REPO=https://github.com/Chupp-Development-Works/OSapi-api-gateway
DIR=${1:-OSapi}

fail() { echo "OSapi: $1" >&2; exit 1; }

# Wrapped in a function so a download that is cut off cannot run half a script.
main() {
  for tool in curl tar node npm; do
    command -v "$tool" >/dev/null 2>&1 || fail "$tool is missing. Install it and run this again. Node.js: https://nodejs.org"
  done
  node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 19) ? 0 : 1)' ||
    fail "Node.js 22.19 or newer is needed, and you have $(node -v). Get it from https://nodejs.org"
  [ ! -e "$DIR" ] || fail "$DIR already exists. Move it away, or pass another folder name."

  # Unpacked in a temporary folder first, so a failed download leaves nothing behind.
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  echo "Downloading OSapi..."
  curl -fsSL "$REPO/archive/refs/heads/main.tar.gz" -o "$tmp/osapi.tar.gz" || fail "the download failed"
  mkdir "$tmp/osapi"
  tar -xzf "$tmp/osapi.tar.gz" -C "$tmp/osapi" --strip-components=1
  mv "$tmp/osapi" "$DIR"

  cd "$DIR"
  npm ci --no-fund --no-audit
  cp .dev.vars.example .dev.vars
  CI=1 npm run db:local

  cat <<EOF

OSapi is ready in $DIR

  cd $DIR
  npm run dev          the gateway, at http://localhost:8787
  npm run dev:manage   the manager, at http://localhost:8788

To put it online, follow "Deploy" in README.md.
EOF
}

main
