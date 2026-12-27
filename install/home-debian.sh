#!/bin/bash
# Installs OSapi Home on Debian 12 or 13 as a service named osapi. Run it as root.
# It takes calls from your tunnel and sends each one to the right backend. A small
# guestbook comes with it, to try things out.
#
#   bash home-debian.sh TUNNEL_IP   lets in the machine that runs your tunnel
#   bash home-debian.sh             keeps the one from last time, or lets in nobody yet
#
# Run it again at any time to update, or to add or change the tunnel address. The secret
# stays the same. To get a new one, remove /etc/osapi/secret first.
set -euo pipefail

RAW=https://raw.githubusercontent.com/Chupp-Development-Works/OSapi-api-gateway/main
CONF=/etc/osapi/nginx.conf
SECRET=/etc/osapi/secret

fail() { echo "OSapi: $1" >&2; exit 1; }

# Removes only the files this script made, by name.
clean_up() {
  rm -f "$tmp/index.php" "$tmp/nginx.conf" "$tmp/guestbook.conf" "$tmp/osapi.service"
  rmdir "$tmp" 2>/dev/null || true
}

main() {
  local tunnel_ip=${1:-}
  # Without an address, keep the one from last time, so an update does not cut off the tunnel.
  if [ -z "$tunnel_ip" ] && [ -f "$CONF" ]; then
    tunnel_ip=$(sed -n -e 's/^ *allow \([0-9.]*\);$/\1/p' -e 's/^ *\([0-9.]*\) 1;$/\1/p' "$CONF" | grep -v '^127\.' | head -n 1 || true)
  fi
  [ -z "$tunnel_ip" ] || [[ $tunnel_ip =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || fail "$tunnel_ip is not an IPv4 address"
  [ "$(id -u)" = 0 ] || fail "run this as root"
  command -v apt-get >/dev/null || fail "this needs Debian"
  [ -d /run/systemd/system ] || fail "this machine does not use systemd, so it cannot run the service"

  local had_nginx=
  ! command -v nginx >/dev/null || had_nginx=yes
  echo "Installing nginx and PHP..."
  apt-get update -qq </dev/null
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ca-certificates curl nginx php-fpm php-sqlite3 </dev/null >/dev/null

  tmp=$(mktemp -d)
  trap clean_up EXIT
  curl -fsSL "$RAW/demo/home-api/index.php" -o "$tmp/index.php"
  curl -fsSL "$RAW/home/nginx.conf" -o "$tmp/nginx.conf"
  curl -fsSL "$RAW/home/guestbook.conf" -o "$tmp/guestbook.conf"
  curl -fsSL "$RAW/home/osapi.service" -o "$tmp/osapi.service"

  if [ -n "$tunnel_ip" ]; then
    sed -i -e 's/listen 127\.0\.0\.1:8080;/listen 8080;/' \
      -e "s/^\( *\)default 1; # ACCESS$/\1default 0;\n\1127.0.0.1 1;\n\1$tunnel_ip 1;/" "$tmp/nginx.conf"
    grep -q '^ *default 0;$' "$tmp/nginx.conf" || fail "could not lock it down, so nothing was changed"
  fi
  local php_fpm
  php_fpm=php$(php -r 'echo PHP_MAJOR_VERSION, ".", PHP_MINOR_VERSION;')-fpm
  sed -i "s/PHP_FPM/$php_fpm/" "$tmp/osapi.service"

  # The first version of this script ran inside the main nginx.
  if [ -L /etc/nginx/sites-enabled/osapi-home ]; then
    rm -f /etc/nginx/sites-enabled/osapi-home
    systemctl try-restart nginx || true
  fi
  # Only osapi is needed here. An nginx that was already in use is left alone.
  [ -n "$had_nginx" ] || systemctl disable --quiet --now nginx || true

  install -d /opt/osapi-home /etc/osapi "/etc/systemd/system/$php_fpm.service.d"
  install -d -o www-data -g www-data -m 750 /var/lib/osapi-home
  install -m 644 "$tmp/index.php" /opt/osapi-home/index.php
  install -m 644 "$tmp/nginx.conf" "$CONF"
  install -m 644 "$tmp/guestbook.conf" /etc/osapi/guestbook.conf
  # Only root can read the secret. Nginx reads it before it gives up root.
  [ -s "$SECRET" ] || (umask 077 && od -An -tx1 -N32 /dev/urandom | tr -d ' \n' >"$SECRET")
  (umask 077 && printf '"%s" 1;\n' "$(cat "$SECRET")" >/etc/osapi/secret.map)
  install -m 644 "$tmp/osapi.service" /etc/systemd/system/osapi.service
  printf '[Unit]\nStartLimitIntervalSec=0\n\n[Service]\nRestart=always\nRestartSec=2\n' \
    >"/etc/systemd/system/$php_fpm.service.d/osapi.conf"
  # The service makes this folder itself when it starts.
  install -d /run/osapi
  nginx -t -q -c "$CONF"

  systemctl daemon-reload
  systemctl enable --quiet "$php_fpm" osapi
  systemctl restart "$php_fpm" osapi

  # The secret goes in through a pipe, so it never shows up in a list of processes.
  printf 'header = "X-OSapi-Secret: %s"\n' "$(cat "$SECRET")" |
    curl -K - --noproxy '*' -fsS --retry 5 --retry-delay 1 --retry-connrefused http://127.0.0.1:8080/api/posts >/dev/null 2>&1 ||
    fail "it does not answer. Look at: journalctl -u osapi"

  echo
  echo "Done. OSapi Home is running, and starts by itself after a reboot or a crash."
  echo
  echo "  systemctl status osapi          is it running?"
  echo "  systemctl stop osapi            stop it until the next reboot"
  echo "  systemctl disable --now osapi   stop it for good"
  echo "  systemctl enable --now osapi    turn it back on"
  echo
  if [ -z "$tunnel_ip" ]; then
    echo "Only this machine can reach it now. To let your tunnel in, run this again with the IP"
    echo "of the machine or container that runs the tunnel at the end. Does it run right here?"
    echo "Then use $(hostname -I | awk '{print $1}')."
    return
  fi
  echo "Only this machine and $tunnel_ip can reach it."
  echo
  echo "In the manager, on the Backends tab, select Connect and enter these two:"
  echo
  echo "  Address  $(hostname -I | awk '{print $1}'):8080"
  echo "  Secret   $(cat "$SECRET")"
  echo
  echo "To see the secret again, run: cat $SECRET"
  echo
  echo "Next: \"2. Add it to your tunnel\" in the readme."
}

main "$@"
