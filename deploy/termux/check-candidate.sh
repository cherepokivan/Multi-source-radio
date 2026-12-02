#!/usr/bin/env bash
set -euo pipefail

fail() {
  printf 'Termux candidate check: %s\n' "$1" >&2
  exit 1
}

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$repo_root"

home_root="${HOME%/}"
case "$repo_root" in
  "$home_root"/*) ;;
  *) fail "keep the checkout in Termux private HOME ($HOME), not shared /sdcard storage" ;;
esac

case "${PREFIX:-}" in
  */com.termux/files/usr) ;;
  *) fail 'run this script from a Termux shell; PREFIX does not identify Termux' ;;
esac

case "$(uname -m)" in
  aarch64|arm64) ;;
  *) fail "Android ARM64 required; uname -m reported $(uname -m)" ;;
esac

getprop_bin="$(command -v getprop || true)"
if [[ -z "$getprop_bin" && -x /system/bin/getprop ]]; then
  getprop_bin=/system/bin/getprop
fi
[[ -n "$getprop_bin" ]] || fail 'Android getprop was not found; refusing to treat Linux ARM64 as Termux'
sdk="$("$getprop_bin" ro.build.version.sdk 2>/dev/null || true)"
[[ "$sdk" =~ ^[0-9]+$ ]] || fail 'Android build properties are unavailable; refusing to run outside Android'

command -v node >/dev/null 2>&1 || fail 'Node.js >=22 is required'
node_version="$(node -p 'process.versions.node')"
node_arch="$(node -p 'process.arch')"
node_major="${node_version%%.*}"
[[ "$node_arch" == arm64 ]] || fail "Node.js must be arm64; process.arch reported $node_arch"
[[ "$node_major" =~ ^[0-9]+$ && "$node_major" -ge 22 ]] || fail "Node.js >=22 is required; found $node_version"

command -v pnpm >/dev/null 2>&1 || fail 'Termux pnpm >=12 is required; install it with pkg install pnpm'
# The repository pins pnpm 11.25.0, which the user's Termux installation cannot download
# as an Android binary. Use the Termux-provided pnpm for this isolated candidate run.
export pnpm_config_pm_on_fail=ignore
pnpm_version="$(pnpm --version)"
pnpm_major="${pnpm_version%%.*}"
[[ "$pnpm_major" =~ ^[0-9]+$ && "$pnpm_major" -ge 12 ]] || fail "Termux pnpm >=12 is required; found $pnpm_version"
[[ -f pnpm-lock.yaml ]] || fail 'run this script from a checkout of the server repository'

printf 'Android SDK: %s; Termux prefix: %s; Node.js: %s (%s); pnpm: %s\n' \
  "$sdk" "$PREFIX" "$node_version" "$node_arch" "$pnpm_version"
printf '%s\n' 'Installing locked dependencies with the Termux-provided pnpm...'
pnpm install --frozen-lockfile
printf '%s\n' 'Running the server repository test suite...'
pnpm test
printf '%s\n' 'Running TypeScript typecheck...'
pnpm typecheck
printf '%s\n' 'Candidate check passed: the current repository test suite runs in this Termux environment.'
printf '%s\n' 'This does not prove production-server readiness, browser interoperability, TURN/NAT reachability, endurance, or suitability for a particular phone load.'
