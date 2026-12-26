#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=common.sh
. "$SCRIPT_DIR/common.sh"
msr_require_termux

ACTION="${1:-status}"
mkdir -p "$MSR_STATE_HOME"
chmod 700 "$MSR_STATE_HOME"

pid_from_file() {
  local file="$1" value=""
  [[ -f "$file" ]] || return 1
  value="$(cat "$file" 2>/dev/null || true)"
  [[ "$value" =~ ^[0-9]+$ ]] || return 1
  printf '%s\n' "$value"
}

pid_alive() {
  local file="$1" pid
  pid="$(pid_from_file "$file" || true)"
  [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null
}

pid_commandline() {
  local pid="$1"
  [[ -r "/proc/$pid/cmdline" ]] || return 1
  tr '\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null || true
}

stop_one() {
  local file="$1" expected="$2" label="$3" pid cmd
  pid="$(pid_from_file "$file" || true)"
  if [[ -z "$pid" ]]; then
    rm -f "$file"
    return 0
  fi
  if ! kill -0 "$pid" 2>/dev/null; then
    rm -f "$file"
    return 0
  fi
  cmd="$(pid_commandline "$pid" || true)"
  if [[ -z "$cmd" || "$cmd" != *"$expected"* ]]; then
    printf 'Not stopping PID %s: it no longer matches the saved %s command. Removing stale PID file.\n' "$pid" "$label" >&2
    rm -f "$file"
    return 0
  fi
  kill -TERM "$pid" 2>/dev/null || true
  for ((i=0; i<100; i++)); do
    if ! kill -0 "$pid" 2>/dev/null; then
      rm -f "$file"
      printf 'Stopped %s.\n' "$label"
      return 0
    fi
    sleep 0.1
  done
  cmd="$(pid_commandline "$pid" || true)"
  if [[ "$cmd" == *"$expected"* ]]; then
    kill -KILL "$pid" 2>/dev/null || true
  fi
  rm -f "$file"
  printf 'Stopped %s (forced after timeout).\n' "$label"
}

stop_server() {
  stop_one "$MSR_AUDIO_PID_FILE" "$MSR_REPO_ROOT/services/audio/src/server-main.ts" 'audio backend'
  stop_one "$MSR_ICECAST_PID_FILE" "$MSR_ICECAST_CONFIG" 'Icecast'
}

read_api_port() {
  python3 - "$MSR_AUDIO_CONFIG" "$1" <<'PY'
import json
import sys
with open(sys.argv[1], encoding="utf-8") as source:
    config = json.load(source)
api = config.get("api", {})
icecast = config.get("icecast", {})
if api.get("host") != "127.0.0.1":
    raise SystemExit("Refusing to expose the backend API: api.host must remain 127.0.0.1")
if icecast.get("host") != "127.0.0.1":
    raise SystemExit("The backend must connect to Icecast through 127.0.0.1")
if icecast.get("port", 8000) != int(sys.argv[2]):
    raise SystemExit("ICECAST_PORT and audio-server.json icecast.port must match")
port = api.get("port", 8787)
if not isinstance(port, int) or not 1 <= port <= 65535:
    raise SystemExit("audio-server.json has an invalid api.port")
channels = config.get("channels")
if not isinstance(channels, list) or not channels:
    raise SystemExit("audio-server.json must define at least one channel")
print(port)
PY
}

update_lan_bind() {
  local address="$1"
  python3 - "$MSR_ENV_FILE" "$address" <<'PY'
import os
import pathlib
import sys
import tempfile

path = pathlib.Path(sys.argv[1])
address = sys.argv[2]
if any(c in address for c in "\r\n\x00="):
    raise SystemExit("Invalid LAN bind address")
lines = path.read_text(encoding="utf-8").splitlines()
indices = [i for i, line in enumerate(lines) if line.startswith("ICECAST_LAN_BIND_ADDRESS=")]
if len(indices) > 1:
    raise SystemExit("Duplicate ICECAST_LAN_BIND_ADDRESS entries in stack.env")
entry = f"ICECAST_LAN_BIND_ADDRESS={address}"
if indices:
    lines[indices[0]] = entry
else:
    lines.append(entry)
fd, temporary = tempfile.mkstemp(prefix=".stack.env.", dir=str(path.parent))
try:
    os.fchmod(fd, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as output:
        output.write("\n".join(lines) + "\n")
    os.replace(temporary, path)
    os.chmod(path, 0o600)
finally:
    if os.path.exists(temporary):
        os.unlink(temporary)
PY
}

check_ports_free() {
  local lan="$1" icecast_port="$2" api_port="$3"
  python3 - "$lan" "$icecast_port" "$api_port" <<'PY'
import socket
import sys
checks = [("127.0.0.1", int(sys.argv[2])), (sys.argv[1], int(sys.argv[2])), ("127.0.0.1", int(sys.argv[3]))]
seen = set()
for host, port in checks:
    if (host, port) in seen:
        continue
    seen.add((host, port))
    with socket.socket() as client:
        client.settimeout(0.3)
        if client.connect_ex((host, port)) == 0:
            print(f"TCP port is already accepting connections at {host}:{port}", file=sys.stderr)
            raise SystemExit(1)
PY
}

wait_tcp() {
  local host="$1" port="$2" pid="$3" label="$4"
  python3 - "$host" "$port" "$pid" "$label" <<'PY'
import os
import socket
import sys
import time
host, port, pid, label = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), sys.argv[4]
deadline = time.monotonic() + 20
while time.monotonic() < deadline:
    try:
        with socket.create_connection((host, port), timeout=0.4):
            raise SystemExit(0)
    except OSError:
        pass
    try:
        os.kill(int(pid), 0)
    except OSError:
        break
    time.sleep(0.15)
print(f"Timed out waiting for {label} at {host}:{port}", file=sys.stderr)
raise SystemExit(1)
PY
}

wait_api() {
  local port="$1" pid="$2"
  python3 - "$port" "$pid" <<'PY'
import json
import os
import sys
import time
import urllib.request
port, pid = int(sys.argv[1]), int(sys.argv[2])
deadline = time.monotonic() + 25
while time.monotonic() < deadline:
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/v1/health", timeout=0.8) as response:
            data = json.load(response)
            if response.status == 200 and data.get("status") == "ok":
                raise SystemExit(0)
    except Exception:
        pass
    try:
        os.kill(pid, 0)
    except OSError:
        break
    time.sleep(0.2)
print("Audio backend health endpoint did not become ready", file=sys.stderr)
raise SystemExit(1)
PY
}

wait_ogg_mounts() {
  local port="$1"
  python3 - "$MSR_AUDIO_CONFIG" "$port" <<'PY'
import json
import sys
import time
import urllib.parse
import urllib.request
with open(sys.argv[1], encoding="utf-8") as source:
    config = json.load(source)
port = int(sys.argv[2])
mounts = [channel["mountpoint"] for channel in config["channels"]]
deadline = time.monotonic() + 20
pending = set(mounts)
while time.monotonic() < deadline and pending:
    for mount in list(pending):
        url = f"http://127.0.0.1:{port}{urllib.parse.quote(mount, safe='/')}"
        try:
            with urllib.request.urlopen(url, timeout=1.5) as response:
                if response.status == 200 and response.read(4) == b"OggS":
                    pending.remove(mount)
        except Exception:
            pass
    if pending:
        time.sleep(0.25)
if pending:
    print("Icecast did not publish Ogg streams for: " + ", ".join(sorted(pending)), file=sys.stderr)
    raise SystemExit(1)
PY
}

show_urls() {
  local address port
  [[ -f "$MSR_AUDIO_CONFIG" ]] || msr_fail "audio config not found at $MSR_AUDIO_CONFIG; run installer first"
  address="$(msr_lan_ipv4)"
  python3 - "$MSR_AUDIO_CONFIG" "$address" <<'PY'
import json
import sys
import urllib.parse
with open(sys.argv[1], encoding="utf-8") as source:
    config = json.load(source)
address = sys.argv[2]
port = config["icecast"]["port"]
for channel in config["channels"]:
    mount = urllib.parse.quote(channel["mountpoint"], safe="/")
    print(f"{channel['channelId']}: http://{address}:{port}{mount}")
PY
}

start_server() {
  [[ -f "$MSR_AUDIO_CONFIG" ]] || msr_fail 'audio-server.json is missing; run installer first'
  msr_source_env
  local lan_ip
  lan_ip="$(msr_lan_ipv4)"
  local icecast_port="${ICECAST_PORT:-8000}"
  [[ "$icecast_port" =~ ^[0-9]+$ ]] && (( icecast_port >= 1 && icecast_port <= 65535 )) || msr_fail 'ICECAST_PORT is invalid'
  local api_port
  api_port="$(read_api_port "$icecast_port")"

  if pid_alive "$MSR_AUDIO_PID_FILE" || pid_alive "$MSR_ICECAST_PID_FILE"; then
    local current_lan="${ICECAST_LAN_BIND_ADDRESS:-}"
    if [[ "$current_lan" == "$lan_ip" ]] && pid_alive "$MSR_AUDIO_PID_FILE" && pid_alive "$MSR_ICECAST_PID_FILE"; then
      printf 'Radio server is already running.\n'
      show_urls
      return 0
    fi
    printf 'Restarting the saved server for the current LAN address %s.\n' "$lan_ip"
    stop_server
  fi

  update_lan_bind "$lan_ip"
  msr_source_env
  mkdir -p "$MSR_STATE_HOME/icecast-logs"
  chmod 700 "$MSR_STATE_HOME" "$MSR_STATE_HOME/icecast-logs"
  python3 "$MSR_REPO_ROOT/deploy/icecast/render-config.py" --env-file "$MSR_ENV_FILE" "$MSR_ICECAST_CONFIG"
  chmod 600 "$MSR_ENV_FILE" "$MSR_ICECAST_CONFIG" "$MSR_AUDIO_CONFIG"

  check_ports_free "$lan_ip" "$icecast_port" "$api_port" || msr_fail 'free the indicated TCP port(s), then retry'
  local icecast_bin
  icecast_bin="$(msr_icecast_bin)"
  printf 'Starting Icecast on loopback and Wi-Fi address %s:%s...\n' "$lan_ip" "$icecast_port"
  nohup "$icecast_bin" -c "$MSR_ICECAST_CONFIG" >>"$MSR_ICECAST_LOG" 2>&1 </dev/null &
  local icecast_pid=$!
  printf '%s\n' "$icecast_pid" >"$MSR_ICECAST_PID_FILE"
  chmod 600 "$MSR_ICECAST_PID_FILE"
  if ! wait_tcp 127.0.0.1 "$icecast_port" "$icecast_pid" 'Icecast loopback listener' || ! wait_tcp "$lan_ip" "$icecast_port" "$icecast_pid" 'Icecast LAN listener'; then
    printf 'Icecast startup failed. Recent log:\n' >&2
    tail -n 60 "$MSR_ICECAST_LOG" 2>/dev/null || true
    stop_server
    return 1
  fi

  printf 'Starting audio backend (API remains on 127.0.0.1:%s)...\n' "$api_port"
  (
    cd "$MSR_REPO_ROOT"
    msr_source_env
    export MSR_AUDIO_CONFIG_FILE="$MSR_AUDIO_CONFIG"
    unset ICECAST_ADMIN_PASSWORD ICECAST_RELAY_PASSWORD
    exec "$MSR_REPO_ROOT/services/audio/node_modules/.bin/tsx" "$MSR_REPO_ROOT/services/audio/src/server-main.ts"
  ) >>"$MSR_AUDIO_LOG" 2>&1 </dev/null &
  local audio_pid=$!
  printf '%s\n' "$audio_pid" >"$MSR_AUDIO_PID_FILE"
  chmod 600 "$MSR_AUDIO_PID_FILE"

  if ! wait_api "$api_port" "$audio_pid" || ! wait_ogg_mounts "$icecast_port"; then
    printf 'Audio backend or Icecast stream startup failed. Recent logs:\n' >&2
    tail -n 80 "$MSR_AUDIO_LOG" 2>/dev/null || true
    tail -n 60 "$MSR_ICECAST_LOG" 2>/dev/null || true
    stop_server
    return 1
  fi

  printf '\nRadio server is ready. Open the URL below from a client on the same Wi-Fi/LAN:\n'
  show_urls
  printf 'Icecast listener port: %s/TCP (LAN); backend API: 127.0.0.1:%s (loopback only).\n' "$icecast_port" "$api_port"
  printf 'No router port-forwarding is configured or needed for same-LAN listening.\n'
}

show_status() {
  local icecast_state=stopped audio_state=stopped
  pid_alive "$MSR_ICECAST_PID_FILE" && icecast_state=running
  pid_alive "$MSR_AUDIO_PID_FILE" && audio_state=running
  printf 'Icecast: %s; audio backend: %s\n' "$icecast_state" "$audio_state"
  if [[ "$icecast_state" == running && "$audio_state" == running ]]; then
    show_urls
  fi
}

show_logs() {
  local follow=""
  [[ "${2:-}" == "--follow" || "${2:-}" == "-f" ]] && follow="-f"
  local files=()
  [[ -f "$MSR_ICECAST_LOG" ]] && files+=("$MSR_ICECAST_LOG")
  [[ -f "$MSR_STATE_HOME/icecast-logs/error.log" ]] && files+=("$MSR_STATE_HOME/icecast-logs/error.log")
  [[ -f "$MSR_AUDIO_LOG" ]] && files+=("$MSR_AUDIO_LOG")
  ((${#files[@]} > 0)) || msr_fail 'no logs found; run installer or start the server first'
  if [[ -n "$follow" ]]; then
    tail -n 80 -f "${files[@]}"
  else
    for file in "${files[@]}"; do
      printf '\n--- %s ---\n' "$file"
      tail -n 80 "$file"
    done
  fi
}

case "$ACTION" in
  start) start_server ;;
  stop) stop_server ;;
  restart) stop_server; start_server ;;
  status) show_status ;;
  url) show_urls ;;
  logs) show_logs "$@" ;;
  *)
    printf 'Usage: bash deploy/termux/server.sh {start|stop|restart|status|url|logs [--follow]}\n' >&2
    exit 2
    ;;
esac
