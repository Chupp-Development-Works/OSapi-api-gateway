#!/bin/sh
# Makes the secret on the first start, and keeps it in the volume after that.
set -eu
umask 077
[ -s /secret/secret ] || od -An -tx1 -N32 /dev/urandom | tr -d ' \n' >/secret/secret
printf '"%s" 1;\n' "$(cat /secret/secret)" >/etc/osapi/secret.map
