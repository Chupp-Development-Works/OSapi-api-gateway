#!/bin/bash
# Installs the demo API in its own Debian 12 or 13 container or VM, with nginx and PHP-FPM.
# Usage, as root:  bash home-debian.sh TUNNEL_IP
#   TUNNEL_IP  address of the machine running cloudflared, or 127.0.0.1 when it is this one
set -euo pipefail

RAW=https://raw.githubusercontent.com/Chupp-Development-Works/OSapi-api-gateway/main
SITE=/etc/nginx/sites-available/osapi-home

fail() { echo "OSapi: $1" >&2; exit 1; }

main() {
  local tunnel_ip=${1:-}
  [ -n "$tunnel_ip" ] || fail "give the IP of your cloudflared container, for example: bash home-debian.sh 192.168.1.20"
  [[ $tunnel_ip =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || fail "$tunnel_ip is not an IPv4 address"
  [ "$(id -u)" = 0 ] || fail "run this as root"
  command -v apt-get >/dev/null || fail "this needs Debian"

  local had_nginx=
  ! command -v nginx >/dev/null || had_nginx=yes
  apt-get update
  DEBIAN_FRONTEND=noninteractive apt-get install -y ca-certificates curl nginx php-fpm php-sqlite3

  tmp=$(mktemp -d)
  # Removes only the files this script made, by name.
  trap 'rm -f "$tmp/index.php" "$tmp/site.conf"; rmdir "$tmp"' EXIT
  curl -fsSL "$RAW/demo/home-api/index.php" -o "$tmp/index.php"
  curl -fsSL "$RAW/demo/nginx/osapi-home.conf" -o "$tmp/site.conf"

  # Only this machine and the tunnel may call the API.
  sed -i "s/^\( *\)# ACCESS$/\1allow 127.0.0.1;\n\1allow $tunnel_ip;\n\1deny all;/" "$tmp/site.conf"
  grep -q 'deny all;' "$tmp/site.conf" || fail "could not lock the site down, so nothing was installed"

  install -d /opt/osapi-home
  install -d -o www-data -g www-data -m 750 /var/lib/osapi-home
  install -m 644 "$tmp/index.php" /opt/osapi-home/index.php
  install -m 644 "$tmp/site.conf" "$SITE"
  ln -sfn "$SITE" /etc/nginx/sites-enabled/osapi-home
  # The sample site opens port 80 for nothing, and stops nginx from starting without IPv6.
  [ -n "$had_nginx" ] || rm -f /etc/nginx/sites-enabled/default
  nginx -t
  systemctl reload-or-restart nginx

  curl -fsS --retry 5 --retry-connrefused http://127.0.0.1:8080/api/posts >/dev/null || fail "the API does not answer. See /var/log/nginx/error.log"
  cat <<EOF

The home API is running on port 8080. Only $tunnel_ip can reach it.

Next: protect the tunnel hostname in Cloudflare Access BEFORE adding its route.
See "Lock the tunnel" in the readme. The route then points to:

  http://$(hostname -I | awk '{print $1}'):8080
EOF
}

main "$@"
