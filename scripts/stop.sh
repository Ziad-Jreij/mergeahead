#!/usr/bin/env bash
# Stop everything scripts/start.sh started.
#
#   bash scripts/stop.sh
#
# Reads .ahead-pids and stops only those processes, after checking each one is
# actually a Merge Ahead process — so a recycled pid belonging to something else is
# never killed.

set -uo pipefail

cd "$(dirname "$0")/.."
ROOT="$(pwd)"
PIDFILE="$ROOT/.ahead-pids"

if [ ! -f "$PIDFILE" ]; then
  echo "Nothing to stop — no .ahead-pids file."
  echo "If something is still running, find it with:  pgrep -af 'node (server|connector)/index.js'"
  exit 0
fi

# Confirm the pid still belongs to the Merge Ahead process we started before signalling.
# `ps -o command=` works on Linux and macOS alike (/proc is Linux-only).
is_ours() {
  local pid="$1"
  ps -p "$pid" -o command= 2>/dev/null | grep -qE 'server/index\.js|connector/index\.js|connector/mcp\.js'
}

stopped=0
skipped=0

while read -r label pid; do
  [ -z "${pid:-}" ] && continue
  if ! kill -0 "$pid" 2>/dev/null; then
    echo "  $label ($pid) — already gone"
    skipped=$((skipped + 1))
    continue
  fi
  if ! is_ours "$pid"; then
    echo "  $label ($pid) — pid reused by another process, leaving it alone"
    skipped=$((skipped + 1))
    continue
  fi
  kill "$pid" 2>/dev/null
  echo "  $label ($pid) — stopped"
  stopped=$((stopped + 1))
done < "$PIDFILE"

# Give them a moment, then insist for anything that ignored SIGTERM.
sleep 1
while read -r label pid; do
  [ -z "${pid:-}" ] && continue
  if kill -0 "$pid" 2>/dev/null && is_ours "$pid"; then
    kill -9 "$pid" 2>/dev/null
    echo "  $label ($pid) — forced"
  fi
done < "$PIDFILE"

rm -f "$PIDFILE"
echo
echo "Merge Ahead stopped ($stopped stopped, $skipped already gone). Logs kept in .ahead-logs/"
