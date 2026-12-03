#!/usr/bin/env bash
# A rich, presentable demo state — every kind of thing Merge Ahead can tell you,
# live on one screen. Built for showing someone what the product does.
#
#   npm start                      # server + connectors must already be running
#   bash scripts/demo-scenario.sh  # then watch the dashboard
#
# Adds a fourth developer (dave) on first run, then stages six situations that
# each exercise a different part of the system. Re-runnable: it resets the demo
# repos to a clean tree first.

set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$(pwd)"
DIR="${1:-/tmp/aheaddemo}"
REPO_ID="${AHEAD_REPO:-team-project}"
PORT="${PORT:-4000}"
PIDFILE="$ROOT/.ahead-pids"
LOGDIR="$ROOT/.ahead-logs"

if ! curl -s "http://localhost:$PORT/healthz" > /dev/null 2>&1; then
  echo "The Merge Ahead server isn't running on port $PORT. Start it with 'npm start' first."
  exit 1
fi

say() { printf '\n\033[1m▸ %s\033[0m\n' "$1"; }
note() { printf '   %s\n' "$1"; }

# --- a fourth developer, so the team is big enough to be interesting ---------
if [ ! -d "$DIR/dave" ]; then
  say "Adding a fourth developer (dave)"
  git clone -q "$DIR/origin.git" "$DIR/dave"
  (cd "$DIR/dave" && git config user.email "dave@ahead.local" && git config user.name "dave")
  mkdir -p "$LOGDIR"
  nohup node connector/index.js "$DIR/dave" dave "$REPO_ID" > "$LOGDIR/dave.log" 2>&1 &
  echo "connector:dave $!" >> "$PIDFILE"
  sleep 2
fi

# --- reset to a clean tree so the script is re-runnable ----------------------
for dev in alice bob carol dave; do
  [ -d "$DIR/$dev" ] || continue
  (cd "$DIR/$dev" && git checkout -q -- . && git checkout -q main 2>/dev/null || true)
done
sleep 3

# ============================================================================
say "1. A hard conflict — the headline case"
note "alice and bob both rewrite login()'s signature, on the same line."
note "Neither has committed. Plain git would not surface this until a push."
sed -i 's/def login(username, password):/def login(username, password, strict=False):/' "$DIR/alice/src/auth.py"
sed -i 's/def login(username, password):/def login(user_name, password):/' "$DIR/bob/src/auth.py"
sleep 3

# ============================================================================
say "2. A soft conflict — same file, different territory"
note "dave edits query() in db.py; bob edits connect() in the same file."
note "Both changes survive a merge, but each should know about the other."
sed -i 's/def query(conn, sql):/def query(conn, sql, timeout=30):/' "$DIR/dave/src/db.py"
sed -i 's/def connect(dsn):/def connect(dsn, pool_size=5):/' "$DIR/bob/src/db.py"
sleep 3

# ============================================================================
say "3. A third person joins a contested file"
note "carol also edits auth.py. Three people, three pairwise conflicts —"
note "but ONE task card, because the work is per-file, not per-pair."
sed -i 's/    return issue_token(user)/    return issue_token(user)  # carol: audit trail/' "$DIR/carol/src/auth.py"
sleep 3

# ============================================================================
say "4. Someone moves to a feature branch — same conflict, different clock"
note "carol switches to feature/tokens without touching a file."
note "Her conflicts stay 'hard' but the horizon flips from ON PUSH to AT MERGE."
(cd "$DIR/carol" && git checkout -q -B feature/tokens)   # -B: create or reset, so re-runs work
sleep 7   # the connector polls git state every 5s

# ============================================================================
say "5. Someone lands a commit — everyone else is now behind"
note "bob commits and pushes to main. Nobody else can pull it: they are all"
note "holding uncommitted work, and git will not rebase over a dirty tree."
note "Their diffs are now measured against different code, so the same line"
note "number means different things. Merge Ahead marks those overlaps APPROXIMATE"
note "rather than pretending to be precise, and says who is behind."
(cd "$DIR/bob" && git stash -q && \
  printf '\n\ndef audit(event):\n    """Record a security event."""\n    return True\n' >> src/auth.py && \
  git commit -q -am "Add audit hook" && git push -q origin main && git stash pop -q) 2>/dev/null || true
# Deliberately left to fail: alice's tree is dirty, so this is what actually
# happens to a developer mid-change when a teammate pushes.
(cd "$DIR/alice" && git pull -q --rebase origin main) 2>/dev/null || true
sleep 7

# ============================================================================
say "6. One person holding a wide surface"
note "alice now has five files open at once — a large merge surface for"
note "everyone else to work around, and a candidate for splitting up."
for f in src/api.py src/cli.py src/util.py src/db.py; do
  sed -i '1s/^/# alice: refactor in progress\n/' "$DIR/alice/$f"
done
sleep 4

# ============================================================================
printf '\n\033[1m%s\033[0m\n' "Demo state ready."
curl -s "http://localhost:$PORT/healthz" | python3 -c "
import json,sys
d = json.load(sys.stdin)
r = d['rooms'][0] if d['rooms'] else {}
print(f\"  {r.get('devs',0)} developers · {r.get('conflicts',0)} conflicts · {r.get('liveTasks',0)} recommendations\")
if d['ai']['banner']: print(f\"  note: {d['ai']['banner']}\")
"
cat <<EOF

  Dashboards:
    http://localhost:$PORT/?repo=$REPO_ID&me=alice
    http://localhost:$PORT/?repo=$REPO_ID&me=bob
    http://localhost:$PORT/?repo=$REPO_ID&me=carol
    http://localhost:$PORT/?repo=$REPO_ID&me=dave

  Worth clicking:
    · a file node  -> every toucher's actual diff, side by side
    · a person     -> isolates their work, everyone else fades
    · Claim        -> all four tabs instantly show who owns it

  Reset:  bash scripts/demo-scenario.sh
  Stop:   npm stop
EOF
