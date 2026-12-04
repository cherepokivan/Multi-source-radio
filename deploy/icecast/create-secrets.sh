#!/usr/bin/env bash
set -euo pipefail

OUTPUT="${1:-/etc/multi-source-radio/stack.env}"
command -v openssl >/dev/null 2>&1 || { echo "openssl is required to generate random secrets" >&2; exit 2; }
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
ICECAST_BIND_ADDRESS=127.0.0.1
ICECAST_PORT=8000
ICECAST_HOSTNAME=localhost
ICECAST_BASE_DIR=/usr/share/icecast2
ICECAST_WEB_ROOT=/usr/share/icecast2/web
ICECAST_ADMIN_ROOT=/usr/share/icecast2/admin
ICECAST_LOG_DIR=/var/log/icecast2
AUDIO_ADMIN_TOKEN=$admin_token
EOF
chmod 0600 "$OUTPUT"
if getent group radio >/dev/null 2>&1; then
  chgrp radio "$OUTPUT"
  chmod 0640 "$OUTPUT"
fi
printf 'Created private secret file at %s (values not printed).\n' "$OUTPUT"
