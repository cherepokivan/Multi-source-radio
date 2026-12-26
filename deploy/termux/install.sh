#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=common.sh
. "$SCRIPT_DIR/common.sh"
msr_require_termux
command -v pkg >/dev/null 2>&1 || msr_fail 'Termux pkg command was not found'

printf '%s\n' 'Updating Termux packages and installing the server runtime (Node.js, pnpm, Icecast, Python, OpenSSL)...'
pkg update -y
pkg install -y git nodejs-lts pnpm icecast python openssl
export pnpm_config_pm_on_fail=ignore

msr_icecast_bin >/dev/null
command -v node >/dev/null 2>&1 || msr_fail 'Node.js installation did not provide node'
command -v pnpm >/dev/null 2>&1 || msr_fail 'pnpm installation did not provide pnpm'
command -v python3 >/dev/null 2>&1 || msr_fail 'Python installation did not provide python3'
lan_ip="$(msr_lan_ipv4)"
printf 'Detected LAN address for the listener test: %s\n' "$lan_ip"

printf '\n%s\n' 'Installing locked dependencies, running the repository tests, and checking TypeScript...'
bash "$MSR_TERMUX_DIR/check-candidate.sh"

printf '\n%s\n' 'Starting a temporary real Icecast daemon and verifying backend→Icecast→listener, including the two-source mix test...'
ICECAST_LAN_BIND_ADDRESS="$lan_ip" ICECAST_BIN="$(msr_icecast_bin)" \
  bash "$MSR_REPO_ROOT/deploy/icecast/test-local-icecast.sh"

umask 077
mkdir -p "$MSR_CONFIG_HOME" "$MSR_STATE_HOME/icecast-logs"
chmod 700 "$MSR_CONFIG_HOME" "$MSR_STATE_HOME" "$MSR_STATE_HOME/icecast-logs"

requested_port="${MSR_ICECAST_PORT:-8000}"
[[ "$requested_port" =~ ^[0-9]+$ ]] && (( requested_port >= 1 && requested_port <= 65535 )) || msr_fail 'MSR_ICECAST_PORT must be between 1 and 65535'

if [[ ! -e "$MSR_ENV_FILE" ]]; then
  ICECAST_BIND_ADDRESS=127.0.0.1 \
  ICECAST_LAN_BIND_ADDRESS= \
  ICECAST_PORT="$requested_port" \
  ICECAST_HOSTNAME=localhost \
  ICECAST_BASE_DIR="$PREFIX/share/icecast" \
  ICECAST_WEB_ROOT="$PREFIX/share/icecast/web" \
  ICECAST_ADMIN_ROOT="$PREFIX/share/icecast/admin" \
  ICECAST_LOG_DIR="$MSR_STATE_HOME/icecast-logs" \
    bash "$MSR_REPO_ROOT/deploy/icecast/create-secrets.sh" "$MSR_ENV_FILE"
fi

# Keep existing random secrets and any selected port, but normalize package resource/log paths for Termux.
python3 - "$MSR_ENV_FILE" "$PREFIX" "$MSR_STATE_HOME/icecast-logs" <<'PY'
import os
import pathlib
import sys
import tempfile

path = pathlib.Path(sys.argv[1])
prefix = sys.argv[2]
log_dir = sys.argv[3]
values = {}
lines = path.read_text(encoding="utf-8").splitlines()
for number, line in enumerate(lines, 1):
    stripped = line.strip()
    if not stripped or stripped.startswith("#"):
        continue
    if "=" not in line:
        raise SystemExit(f"Invalid environment entry at {path}:{number}")
    key, value = line.split("=", 1)
    key = key.strip()
    if key in values:
        raise SystemExit(f"Duplicate environment setting {key} in {path}")
    values[key] = value

updates = {
    "ICECAST_BIND_ADDRESS": values.get("ICECAST_BIND_ADDRESS", "127.0.0.1"),
    "ICECAST_LAN_BIND_ADDRESS": "",
    "ICECAST_BASE_DIR": f"{prefix}/share/icecast",
    "ICECAST_WEB_ROOT": f"{prefix}/share/icecast/web",
    "ICECAST_ADMIN_ROOT": f"{prefix}/share/icecast/admin",
    "ICECAST_LOG_DIR": log_dir,
}
for key, value in updates.items():
    if "\n" in value or "\r" in value:
        raise SystemExit(f"Invalid newline in {key}")
    found = [i for i, line in enumerate(lines) if line.startswith(key + "=")]
    if len(found) > 1:
        raise SystemExit(f"Duplicate {key} in {path}")
    entry = f"{key}={value}"
    if found:
        lines[found[0]] = entry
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

port="$(python3 - "$MSR_ENV_FILE" <<'PY'
import sys
for line in open(sys.argv[1], encoding="utf-8"):
    if line.startswith("ICECAST_PORT="):
        print(line.split("=", 1)[1].strip())
        break
else:
    raise SystemExit("ICECAST_PORT is missing from stack.env")
PY
)"
if [[ ! -e "$MSR_AUDIO_CONFIG" ]]; then
  python3 - "$MSR_REPO_ROOT/deploy/icecast/audio-server.example.json" "$MSR_AUDIO_CONFIG" "$port" <<'PY'
import json
import os
import pathlib
import sys
example, destination, port = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2]), int(sys.argv[3])
config = json.loads(example.read_text(encoding="utf-8"))
config["icecast"]["port"] = port
fd = os.open(destination, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
with os.fdopen(fd, "w", encoding="utf-8") as output:
    json.dump(config, output, indent=2)
    output.write("\n")
os.chmod(destination, 0o600)
PY
fi
chmod 600 "$MSR_ENV_FILE" "$MSR_AUDIO_CONFIG"

printf '\n%s\n' 'Starting the configured radio server and checking the LAN listener...'
bash "$MSR_TERMUX_DIR/server.sh" start
printf '\n%s\n' 'Termux setup and startup completed. Use server.sh status|url|logs|stop|restart to manage it.'
