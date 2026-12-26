#!/usr/bin/env bash
set -euo pipefail

MSR_TERMUX_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MSR_REPO_ROOT="$(cd "$MSR_TERMUX_DIR/../.." && pwd)"
MSR_CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}/multi-source-radio"
MSR_STATE_HOME="${XDG_STATE_HOME:-$HOME/.local/state}/multi-source-radio"
MSR_ENV_FILE="$MSR_CONFIG_HOME/stack.env"
MSR_AUDIO_CONFIG="$MSR_CONFIG_HOME/audio-server.json"
MSR_ICECAST_CONFIG="$MSR_CONFIG_HOME/icecast.xml"
MSR_ICECAST_PID_FILE="$MSR_STATE_HOME/icecast.pid"
MSR_AUDIO_PID_FILE="$MSR_STATE_HOME/audio-backend.pid"
MSR_ICECAST_LOG="$MSR_STATE_HOME/icecast-stdout.log"
MSR_AUDIO_LOG="$MSR_STATE_HOME/audio-backend.log"

msr_fail() {
  printf 'Termux radio: %s\n' "$*" >&2
  return 1
}

msr_require_termux() {
  case "${PREFIX:-}" in
    */com.termux/files/usr) ;;
    *) msr_fail 'run this command inside Termux; PREFIX is not a Termux prefix' ;;
  esac
  case "$(uname -m)" in
    aarch64|arm64) ;;
    *) msr_fail "Android ARM64 is required; uname -m returned $(uname -m)" ;;
  esac
  local getprop_bin="$(command -v getprop || true)"
  if [[ -z "$getprop_bin" && -x /system/bin/getprop ]]; then
    getprop_bin=/system/bin/getprop
  fi
  [[ -n "$getprop_bin" ]] || msr_fail 'Android getprop was not found; refusing to run outside Android'
  local sdk
  sdk="$("$getprop_bin" ro.build.version.sdk 2>/dev/null || true)"
  [[ "$sdk" =~ ^[0-9]+$ ]] || msr_fail 'Android build properties are unavailable'
  case "$MSR_REPO_ROOT" in
    "${HOME%/}"/*) ;;
    *) msr_fail "keep the checkout inside Termux private HOME ($HOME), not shared storage" ;;
  esac
}

msr_source_env() {
  [[ -f "$MSR_ENV_FILE" ]] || msr_fail "configuration is missing; run bash deploy/termux/install.sh first"
  local line key value
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ -z "$line" || "$line" == \#* ]] && continue
    [[ "$line" == *=* ]] || msr_fail "invalid environment entry in $MSR_ENV_FILE"
    key="${line%%=*}"
    value="${line#*=}"
    case "$key" in
      ICECAST_SOURCE_PASSWORD|ICECAST_ADMIN_PASSWORD|ICECAST_RELAY_PASSWORD|ICECAST_ADMIN_USER|ICECAST_BIND_ADDRESS|ICECAST_LAN_BIND_ADDRESS|ICECAST_PORT|ICECAST_HOSTNAME|ICECAST_BASE_DIR|ICECAST_WEB_ROOT|ICECAST_ADMIN_ROOT|ICECAST_LOG_DIR|ICECAST_MAX_CLIENTS|ICECAST_MAX_SOURCES|ICECAST_LOCATION|ICECAST_ADMIN_EMAIL|AUDIO_ADMIN_TOKEN) ;;
      *) msr_fail "unsupported environment key '$key' in $MSR_ENV_FILE" ;;
    esac
    printf -v "$key" '%s' "$value"
    export "$key"
  done < "$MSR_ENV_FILE"
}

msr_lan_ipv4() {
  command -v python3 >/dev/null 2>&1 || msr_fail 'python is missing; run the Termux installer first'
  python3 - <<'PY'
import fcntl
import ipaddress
import socket
import struct
import sys

excluded = ("lo", "rmnet", "ccmni", "pdp", "tun", "wg", "dummy", "sit")
found = []
sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
try:
    for _, name in socket.if_nameindex():
        low = name.lower()
        if low.startswith(excluded):
            continue
        try:
            request = struct.pack("256s", name[:15].encode())
            raw = fcntl.ioctl(sock.fileno(), 0x8915, request)[20:24]
            address = ipaddress.IPv4Address(socket.inet_ntoa(raw))
        except OSError:
            continue
        if not address.is_private or address.is_loopback or address.is_link_local:
            continue
        if low.startswith("wlan"):
            rank = 0
        elif low.startswith(("eth", "en")):
            rank = 1
        else:
            rank = 2
        found.append((rank, name, str(address)))
finally:
    sock.close()

if not found:
    print("No active private LAN IPv4 address found. Connect this phone to Wi-Fi and retry.", file=sys.stderr)
    raise SystemExit(1)
found.sort()
print(found[0][2])
PY
}

msr_icecast_bin() {
  if command -v icecast >/dev/null 2>&1; then
    command -v icecast
  elif command -v icecast2 >/dev/null 2>&1; then
    command -v icecast2
  else
    msr_fail 'Icecast executable is missing; run the Termux installer first'
  fi
}
