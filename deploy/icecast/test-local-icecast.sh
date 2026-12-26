#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
if [[ -z "${ICECAST_BIN:-}" ]]; then
  if command -v icecast2 >/dev/null 2>&1; then
    ICECAST_BIN=icecast2
  elif command -v icecast >/dev/null 2>&1; then
    ICECAST_BIN=icecast
  else
    echo "Icecast binary not found (looked for icecast2 and icecast)" >&2
    exit 2
  fi
fi
command -v "$ICECAST_BIN" >/dev/null 2>&1 || { echo "Icecast binary not found: $ICECAST_BIN" >&2; exit 2; }
command -v python3 >/dev/null 2>&1 || { echo "python3 is required" >&2; exit 2; }

TEST_DIR="$(mktemp -d)"
chmod 700 "$TEST_DIR"
ICECAST_PID=""
AUDIO_PID=""
cleanup() {
  if [[ -n "$AUDIO_PID" ]] && kill -0 "$AUDIO_PID" 2>/dev/null; then
    kill -TERM "$AUDIO_PID" 2>/dev/null || true
    wait "$AUDIO_PID" 2>/dev/null || true
  fi
  if [[ -n "$ICECAST_PID" ]] && kill -0 "$ICECAST_PID" 2>/dev/null; then
    kill -TERM "$ICECAST_PID" 2>/dev/null || true
    wait "$ICECAST_PID" 2>/dev/null || true
  fi
  rm -rf "$TEST_DIR"
}
trap cleanup EXIT INT TERM

export ICECAST_SOURCE_PASSWORD="$(python3 -c 'import secrets; print(secrets.token_urlsafe(36))')"
export ICECAST_ADMIN_PASSWORD="$(python3 -c 'import secrets; print(secrets.token_urlsafe(36))')"
export ICECAST_RELAY_PASSWORD="$(python3 -c 'import secrets; print(secrets.token_urlsafe(36))')"
export ICECAST_BIND_ADDRESS=127.0.0.1
export ICECAST_LAN_BIND_ADDRESS="${ICECAST_LAN_BIND_ADDRESS:-}"
export ICECAST_HOSTNAME=localhost
export ICECAST_PORT="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"
export ICECAST_LOG_DIR="$TEST_DIR/logs"
export ICECAST_BASE_DIR="$TEST_DIR/icecast-base"
export ICECAST_WEB_ROOT="$ICECAST_BASE_DIR/web"
export ICECAST_ADMIN_ROOT="$ICECAST_BASE_DIR/admin"
mkdir -m 700 -p "$ICECAST_LOG_DIR" "$ICECAST_WEB_ROOT" "$ICECAST_ADMIN_ROOT"
python3 "$ROOT_DIR/deploy/icecast/render-config.py" "$TEST_DIR/icecast.xml"

"$ICECAST_BIN" -c "$TEST_DIR/icecast.xml" >"$TEST_DIR/icecast.stdout.log" 2>&1 &
ICECAST_PID=$!
if ! python3 - "$ICECAST_PORT" "$ICECAST_PID" "$ICECAST_LAN_BIND_ADDRESS" <<'PY'
import os
import socket
import sys
import time
port, pid, lan_address = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3]
hosts = ["127.0.0.1"] + ([lan_address] if lan_address else [])
deadline = time.monotonic() + 15
pending = set(hosts)
while time.monotonic() < deadline:
    for host in list(pending):
        try:
            with socket.create_connection((host, port), timeout=0.25):
                pending.remove(host)
        except OSError:
            pass
    if not pending:
        raise SystemExit(0)
    try:
        os.kill(pid, 0)
    except OSError:
        break
    time.sleep(0.1)
print("Icecast failed to listen on: " + ", ".join(sorted(pending)), file=sys.stderr)
raise SystemExit(1)
PY
then
  echo "Icecast failed to become ready. Logs:" >&2
  cat "$TEST_DIR/icecast.stdout.log" >&2
  cat "$ICECAST_LOG_DIR/error.log" >&2 2>/dev/null || true
  exit 1
fi

# Smoke-test the actual production entrypoint with a separate mount before running the two-source e2e scenario.
export AUDIO_ADMIN_TOKEN="$(python3 -c 'import secrets; print(secrets.token_urlsafe(36))')"
API_PORT="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"
python3 - "$TEST_DIR/audio-server.json" "$ICECAST_PORT" "$API_PORT" <<'PY'
import json
import sys
config_path, icecast_port, api_port = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
config = {
    "api": {"host": "127.0.0.1", "port": api_port, "allowedOrigins": []},
    "icecast": {"host": "127.0.0.1", "port": icecast_port, "tls": False},
    "channels": [{"channelId": "entrypoint-smoke", "mountpoint": "/entrypoint-smoke.opus", "bitrate": 96_000, "maxSources": 4}],
}
with open(config_path, "w", encoding="utf-8") as output:
    json.dump(config, output)
PY
export MSR_AUDIO_CONFIG_FILE="$TEST_DIR/audio-server.json"
"$ROOT_DIR/services/audio/node_modules/.bin/tsx" "$ROOT_DIR/services/audio/src/server-main.ts" >"$TEST_DIR/audio-backend.log" 2>&1 &
AUDIO_PID=$!
if ! python3 - "$API_PORT" "$AUDIO_PID" <<'PY'
import json
import os
import sys
import time
import urllib.request
port, pid = int(sys.argv[1]), int(sys.argv[2])
deadline = time.monotonic() + 15
while time.monotonic() < deadline:
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/v1/health", timeout=0.5) as response:
            data = json.load(response)
            if response.status == 200 and data.get("status") == "ok" and data.get("channels") == 1:
                raise SystemExit(0)
    except Exception:
        pass
    try:
        os.kill(pid, 0)
    except OSError:
        break
    time.sleep(0.1)
raise SystemExit(1)
PY
then
  echo "Audio backend entrypoint failed to become ready. Logs:" >&2
  cat "$TEST_DIR/audio-backend.log" >&2
  exit 1
fi
LISTENER_HOST="${ICECAST_LAN_BIND_ADDRESS:-127.0.0.1}"
python3 - "$ICECAST_PORT" "$LISTENER_HOST" <<'PY'
import sys
import time
import urllib.request
port, host = int(sys.argv[1]), sys.argv[2]
deadline = time.monotonic() + 10
while time.monotonic() < deadline:
    try:
        response = urllib.request.urlopen(f"http://{host}:{port}/entrypoint-smoke.opus", timeout=2)
        if response.status != 200 or response.read(4) != b"OggS":
            raise SystemExit("Entry point listener did not return an Ogg stream")
        response.close()
        print(f"Production backend entrypoint published an Ogg stream, readable through Icecast listener {host}:{port}.")
        raise SystemExit(0)
    except Exception:
        time.sleep(0.1)
raise SystemExit("Production backend entrypoint did not publish a listener stream")
PY
kill -TERM "$AUDIO_PID"
wait "$AUDIO_PID"
AUDIO_PID=""
echo "Production backend entrypoint shut down cleanly."

export ICECAST_TEST_HOST=127.0.0.1
export ICECAST_TEST_PORT="$ICECAST_PORT"
export ICECAST_TEST_SOURCE_PASSWORD="$ICECAST_SOURCE_PASSWORD"
export ICECAST_TEST_ADMIN_USER=admin
export ICECAST_TEST_ADMIN_PASSWORD="$ICECAST_ADMIN_PASSWORD"
export ICECAST_TEST_MOUNTPOINT=/msr-self-hosted-mix.opus

echo "Running two-source server→mixer→Icecast→listener test against local Icecast 2 on 127.0.0.1:$ICECAST_PORT"
cd "$ROOT_DIR"
pnpm --filter @multi-source-radio/audio-service test:icecast:live
