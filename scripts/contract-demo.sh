#!/usr/bin/env bash
# Merge Ahead — the contract guard, end to end, on real git.
#
#   npm run demo:contract            # run it (stops everything when done)
#   bash scripts/contract-demo.sh --keep   # leave server + connectors running
#   bash scripts/contract-demo.sh --stop   # stop a --keep run
#
# Stages the one scenario the product exists for, with nothing faked: real
# repositories, a real push, real extraction, the real hooks.
#
#   1. alice reshapes a contract on her own branch and pushes
#   2. bob opens a session            -> SessionStart briefing
#   3. bob's agent is about to write  -> PreToolUse warning, before generation
#   4. if bob had ignored it          -> git merges both cleanly, the code breaks
#   5. alice's branch lands           -> warnings stop on their own
#
# Cost with an API key: roughly a cent (two extraction calls and the boot
# check). Without a key it still runs, on the heuristic, which cannot see the
# Session.user field change — the demo says so rather than hiding it.

set -uo pipefail

cd "$(dirname "$0")/.."
ROOT=$(pwd)
DIR="${AHEAD_DEMO_DIR:-/tmp/ahead-contract-demo}"
PORT="${AHEAD_DEMO_PORT:-4600}"
URL="http://localhost:$PORT"
ROOM="contract-demo"
PIDFILE="$ROOT/.ahead-contract-pids"
LOGDIR="$DIR/logs"

# Isolated from anything real on this machine: its own mirror directory, its
# own state file, and no token (a token in .env would reject the connectors,
# which do not read .env).
export AHEAD_CACHE_DIR="$DIR/cache"
export AHEAD_STATE_FILE="$DIR/state.json"
export AHEAD_TOKEN=""

stop() {
  [ -f "$PIDFILE" ] || return 0
  while read -r pid; do kill "$pid" 2>/dev/null; done < "$PIDFILE"
  rm -f "$PIDFILE"
}

case "${1:-}" in
  --stop) stop; echo "Contract demo stopped."; exit 0 ;;
  --keep) KEEP=1 ;;
  *) KEEP=0 ;;
esac

say()  { printf '\n\033[1m▸ %s\033[0m\n' "$1"; }
note() { printf '   %s\n' "$1"; }

# wait_for <seconds> <command...> — poll until the command succeeds.
wait_for() {
  local secs=$1; shift
  local i
  for ((i = 0; i < secs * 2; i++)); do "$@" && return 0; sleep 0.5; done
  return 1
}

# Print a hook's additionalContext, indented, or "(silent)".
show_hook() {
  node -e '
    let s = "";
    process.stdin.on("data", (d) => (s += d)).on("end", () => {
      if (!s.trim()) return console.log("   (silent)");
      const text = JSON.parse(s).hookSpecificOutput?.additionalContext || "";
      console.log(text.split("\n").map((l) => "   | " + l).join("\n"));
    });'
}

fail() {
  echo; echo "   ✗ $1"
  [ -n "${2:-}" ] && tail -15 "$2" | sed 's/^/     /'
  stop; exit 1
}

stop                                   # leftovers from an earlier run
[ -d node_modules ] || npm install --silent
[ "$KEEP" = 1 ] || trap stop EXIT

# ---------------------------------------------------------------------------
say "Setting up a shared origin and two clones"

rm -rf "$DIR"; mkdir -p "$DIR" "$LOGDIR"
git init -q --bare -b main "$DIR/origin.git"

SEED="$DIR/seed"
git init -q -b main "$SEED"
(
  cd "$SEED"
  git config user.email seed@ahead.local
  git config user.name seed
  mkdir -p auth api
  cat > auth/session.py <<'PY'
"""Session handling."""


class Session:
    user: object
    token: str


def login(username, password):
    """Log a user in and return a session."""
    return Session()
PY
  cat > api/__init__.py <<'PY'
PY
  git add -A
  git commit -q -m "Initial auth module"
  git remote add origin ../origin.git
  git push -q origin main
)
rm -rf "$SEED"

for dev in alice bob; do
  git clone -q "$DIR/origin.git" "$DIR/$dev"
  git -C "$DIR/$dev" config user.email "$dev@ahead.local"
  git -C "$DIR/$dev" config user.name "$dev"
done
note "$DIR/alice   $DIR/bob"

# ---------------------------------------------------------------------------
say "Starting the sync server and one connector per developer"

: > "$PIDFILE"
PORT=$PORT nohup node server/index.js > "$LOGDIR/server.log" 2>&1 &
echo $! >> "$PIDFILE"
wait_for 20 grep -q "Merge Ahead sync server" "$LOGDIR/server.log" || fail "server did not start" "$LOGDIR/server.log"
wait_for 20 grep -qE "reachable|FAILED|no ANTHROPIC_API_KEY" "$LOGDIR/server.log"

if grep -q "reachable" "$LOGDIR/server.log"; then
  note "Anthropic API reachable — model extraction ON"
else
  note "No working API key — extraction falls back to the heuristic."
  note "It will catch login() being removed, but NOT the Session.user field change."
fi

for dev in alice bob; do
  nohup node connector/index.js "$DIR/$dev" "$dev" "$ROOM" "$URL" > "$LOGDIR/$dev.log" 2>&1 &
  echo $! >> "$PIDFILE"
done
wait_for 20 grep -q "connected to" "$LOGDIR/alice.log" || fail "alice's connector did not connect" "$LOGDIR/alice.log"
wait_for 20 grep -q "connected to" "$LOGDIR/bob.log"   || fail "bob's connector did not connect" "$LOGDIR/bob.log"
note "alice and bob connected to room '$ROOM'"

BOB_KEY=$(printf '%s' "$DIR/bob" | sha256sum | cut -c1-16)
BOB_GATE="$AHEAD_CACHE_DIR/ahead/$BOB_KEY/symbols.txt"

# ---------------------------------------------------------------------------
say "1. Alice migrates auth to SSO on her own branch, and pushes"
note "login() becomes authenticate(); Session.user becomes Session.user_id."

(
  cd "$DIR/alice"
  git checkout -q -b alice/sso
  cat > auth/session.py <<'PY'
"""Session handling."""


class Session:
    user_id: str
    token: str


def authenticate(credentials):
    """Authenticate via SSO and return a session."""
    return Session()
PY
  git commit -q -am "Migrate auth to SSO"
  git push -q -u origin alice/sso
)

note "Waiting for the push to reach the registry (the connector polls git every 5s)…"
wait_for 90 grep -q "registry: alice@alice/sso" "$LOGDIR/server.log" \
  || fail "alice's contracts never reached the registry" "$LOGDIR/server.log"
note "$(grep "registry: alice@alice/sso" "$LOGDIR/server.log" | tail -1 | sed 's/^\[ahead\] //')"
wait_for 20 test -s "$BOB_GATE" || fail "bob's local mirror was never written" "$LOGDIR/bob.log"

# ---------------------------------------------------------------------------
say "2. Bob opens a Claude Code session — SessionStart briefing"
note "Bob sees nothing. His agent starts the session already knowing this:"
echo

printf '{"hook_event_name":"SessionStart","cwd":"%s"}' "$DIR/bob" \
  | bash hooks/session-start.sh "$DIR/bob" | show_hook

# ---------------------------------------------------------------------------
say "3. Bob's agent is about to write api/admin.py — PreToolUse"
note "Asked for a 'recent logins' admin endpoint, it writes the obvious version"
note "against the code it can see. Before the file is written, the hook fires:"
echo

PAYLOAD=$(cat <<JSON
{"hook_event_name":"PreToolUse","cwd":"$DIR/bob","tool_name":"Write","tool_input":{"file_path":"$DIR/bob/api/admin.py","content":"from auth.session import login\n\n\ndef recent_logins(session):\n    return {\"email\": session.user.email}\n"}}
JSON
)
printf '%s' "$PAYLOAD" | bash hooks/pre-edit.sh "$DIR/bob" | show_hook

echo
note "And an unrelated edit, to show the default is silence:"
UNRELATED=$(cat <<JSON
{"hook_event_name":"PreToolUse","cwd":"$DIR/bob","tool_name":"Write","tool_input":{"file_path":"$DIR/bob/api/health.py","content":"def healthz():\n    return {\"ok\": True}\n"}}
JSON
)
printf '%s' "$UNRELATED" | bash hooks/pre-edit.sh "$DIR/bob" | show_hook

# ---------------------------------------------------------------------------
say "4. Suppose Bob had ignored it — what every other tool would have said"

(
  cd "$DIR/bob"
  git checkout -q -b bob/admin-audit
  cat > api/admin.py <<'PY'
from auth.session import login


def recent_logins(session):
    return {"email": session.user.email}
PY
  git add -A
  git commit -q -m "Add recent logins admin endpoint"
  git push -q -u origin bob/admin-audit
  git fetch -q origin
)

A_FILES=$(git -C "$DIR/bob" diff --name-only origin/main origin/alice/sso | tr '\n' ' ')
B_FILES=$(git -C "$DIR/bob" diff --name-only origin/main origin/bob/admin-audit | tr '\n' ' ')
OVERLAP=$(comm -12 \
  <(git -C "$DIR/bob" diff --name-only origin/main origin/alice/sso | sort) \
  <(git -C "$DIR/bob" diff --name-only origin/main origin/bob/admin-audit | sort) | wc -l)

note "alice/sso changes:        $A_FILES"
note "bob/admin-audit changes:  $B_FILES"
note "files in common:          $OVERLAP"

PROOF="$DIR/merged-main"
git clone -q "$DIR/origin.git" "$PROOF"
git -C "$PROOF" config user.email demo@ahead.local
git -C "$PROOF" config user.name demo
if git -C "$PROOF" merge -q --no-edit origin/alice/sso \
   && git -C "$PROOF" merge -q --no-edit origin/bob/admin-audit; then
  note "git merge of both branches: CLEAN — no conflicts, nothing to review"
else
  note "git merge of both branches: conflicted (unexpected for this scenario)"
fi

if command -v python3 > /dev/null 2>&1; then
  ERR=$(cd "$PROOF" && python3 -c "import api.admin" 2>&1 | tail -1)
  note "then, on the merged code:  python3 -c 'import api.admin'"
  note "  -> ${ERR:-imported fine}"
fi

# ---------------------------------------------------------------------------
say "5. Alice's branch lands — warnings stop on their own"

(
  cd "$DIR/alice"
  git checkout -q main
  git merge -q --no-edit alice/sso
  git push -q origin main
)
note "Waiting for bob's mirror to drop alice's contracts…"
if wait_for 90 test ! -s "$BOB_GATE"; then
  note "Registry cleared. The same edit as step 3 now:"
  echo
  printf '%s' "$PAYLOAD" | bash hooks/pre-edit.sh "$DIR/bob" | show_hook
  note "Correct: the change is in main now. Bob's next pull shows it — git's job, not Merge Ahead's."
else
  note "✗ bob's mirror still lists contracts after the merge:"
  sed 's/^/     /' "$BOB_GATE"
fi

# ---------------------------------------------------------------------------
say "Done"
note "Logs:   $LOGDIR/"
if [ "$KEEP" = 1 ]; then
  note "Still running on $URL — stop with: bash scripts/contract-demo.sh --stop"
else
  note "Server and connectors stopped."
fi
