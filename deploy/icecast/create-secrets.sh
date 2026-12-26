#!/usr/bin/env bash
set -euo pipefail

OUTPUT="${1:-/etc/multi-source-radio/stack.env}"
command -v openssl >/dev/null 2>&1 || { echo "openssl is required to generate random secrets" >&2; exit 2; }
bind_address="${ICECAST_BIND_ADDRESS:-127.0.0.1}"
lan_bind_address="${ICECAST_LAN_BIND_ADDRESS:-}"
icecast_port="${ICECAST_PORT:-8000}"
icecast_hostname="${ICECAST_HOSTNAME:-localhost}"
base_dir="${ICECAST_BASE_DIR:-/usr/share/icecast2}"
web_root="${ICECAST_WEB_ROOT:-$base_dir/web}"
admin_root="${ICECAST_ADMIN_ROOT:-$base_dir/admin}"
log_dir="${ICECAST_LOG_DIR:-/var/log/icecast2}"
[[ "$icecast_port" =~ ^[0-9]+$ ]] && (( icecast_port >= 1 && icecast_port <= 65535 )) || { echo "ICECAST_PORT must be an integer between 1 and 65535" >&2; exit 2; }
for value in "$bind_address" "$lan_bind_address" "$icecast_hostname" "$base_dir" "$web_root" "$admin_root" "$log_dir"; do
  [[ "$value" != *$'\n'* && "$value" != *$'\r'* ]] || { echo "Icecast settings must not contain newlines" >&2; exit 2; }
done
if [[ -e "$OUTPUT" ]]; then
  echo "Refusing to overwrite existing secrets file: $OUTPUT" >&2
  exit 2
fi
mkdir -p "$(dirname "$OUTPUT")"
source_password="$(openssl rand -hex 32)"
admin_password="$(openssl rand -hex 32)"
relay_password="$(openssl rand -hex 32)"
admin_token="$(openssl rand -hex 32)"
umask 077
cat > "$OUTPUT" <<EOF
ICECAST_SOURCE_PASSWORD=$source_password
ICECAST_ADMIN_PASSWORD=$admin_password
ICECAST_RELAY_PASSWORD=$relay_password
ICECAST_ADMIN_USER=admin
ICECAST_BIND_ADDRESS=$bind_address
ICECAST_LAN_BIND_ADDRESS=$lan_bind_address
ICECAST_PORT=$icecast_port
ICECAST_HOSTNAME=$icecast_hostname
ICECAST_BASE_DIR=$base_dir
ICECAST_WEB_ROOT=$web_root
ICECAST_ADMIN_ROOT=$admin_root
ICECAST_LOG_DIR=$log_dir
AUDIO_ADMIN_TOKEN=$admin_token
EOF
chmod 0600 "$OUTPUT"
if command -v getent >/dev/null 2>&1 && getent group radio >/dev/null 2>&1; then
  chgrp radio "$OUTPUT"
  chmod 0640 "$OUTPUT"
fi
printf 'Created private secret file at %s (values not printed).\n' "$OUTPUT"
