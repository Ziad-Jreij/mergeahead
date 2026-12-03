#!/usr/bin/env bash
# Start the whole local system: sync server + one connector per demo repo.
#
#   bash scripts/start.sh                  # uses /tmp/aheaddemo
#   bash scripts/start.sh /path/to/demodir
#
# Every process id is recorded in .ahead-pids so scripts/stop.sh can shut the
# system down again without guessing at process names.
#
# For a real team each developer starts their OWN connector on their OWN
# machine — see "Running it with a real team" in README.md. This script is for
# driving the whole thing on one box.

set -euo pipefail

cd "$(dirname "$0")/.."
ROOT="$(pwd)"
DIR="${1:-/tmp/aheaddemo}"
REPO_ID="${AHEAD_REPO:-team-project}"
PORT="${PORT:-4000}"
PIDFILE="$ROOT/.ahead-pids"
LOGDIR="$ROOT/.ahead-logs"

if [ -f "$PIDFILE" ]; then
  echo "Merge Ahead already looks started (.ahead-pids exists)."
  echo "Run 'bash scripts/stop.sh' first, or delete $PIDFILE if it is stale."
  exit 1
fi

if [ ! -d node_modules ]; then
  echo "Installing dependencies…"
  npm install
fi

if [ ! -d "$DIR" ]; then
  echo "No demo repos at $DIR — creating them."
  bash scripts/demo-setup.sh "$DIR"
fi

mkdir -p "$LOGDIR"
: > "$PIDFILE"

# --- sync server -------------------------------------------------------------
echo "Starting sync server on port $PORT…"
PORT="$PORT" nohup node server/index.js > "$LOGDIR/server.log" 2>&1 &
echo "server $!" >> "$PIDFILE"
sleep 2

if ! kill -0 "$(awk '/^server/{print $2}' "$PIDFILE")" 2>/dev/null; then
  echo "Server failed to start. Last lines of $LOGDIR/server.log:"
  tail -20 "$LOGDIR/server.log"
  rm -f "$PIDFILE"
  exit 1
fi

# --- one connector per repo in the demo directory ----------------------------
DEVS=()
for repo in "$DIR"/*/; do
  name="$(basename "$repo")"
  [ "$name" = "origin.git" ] && continue
  [ -d "$repo/.git" ] || continue
  echo "Starting connector for $name…"
  nohup node connector/index.js "$repo" "$name" "$REPO_ID" > "$LOGDIR/$name.log" 2>&1 &
  echo "connector:$name $!" >> "$PIDFILE"
  DEVS+=("$name")
done

sleep 2
echo
echo "Merge Ahead is running."
echo
echo "  Dashboard (one tab per person):"
for d in "${DEVS[@]}"; do
  echo "    http://localhost:$PORT/?repo=$REPO_ID&me=$d"
done
echo
echo "  Logs:  $LOGDIR/"
echo "  Stop:  bash scripts/stop.sh"
