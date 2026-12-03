#!/usr/bin/env bash
# Creates two throwaway git repos that share a common origin, so you can watch
# Merge Ahead detect a conflict between them with no second machine.
#
#   bash scripts/demo-setup.sh /tmp/aheaddemo
#
# Produces:
#   <dir>/origin.git   bare remote
#   <dir>/alice        clone
#   <dir>/bob          clone
#
# Then follow the printed instructions to start the server + two connectors.

set -euo pipefail

DIR="${1:-/tmp/aheaddemo}"

if [ -e "$DIR" ]; then
  echo "Removing existing $DIR"
  rm -rf "$DIR"
fi

mkdir -p "$DIR"
cd "$DIR"

echo "Creating demo repos in $DIR"

# --- shared origin, seeded with a file both devs will edit ---
# -b main so clones check out cleanly instead of landing on a dangling HEAD.
git init -q --bare -b main origin.git

git init -q -b main seed
cd seed
git config user.email "demo@ahead.local"
git config user.name "Merge Ahead Demo"

mkdir -p src
cat > src/auth.py <<'PY'
"""Authentication helpers."""


def login(username, password):
    """Log a user in and return a session token."""
    user = lookup(username)
    if user is None:
        return None
    if not check(user, password):
        return None
    return issue_token(user)


def check(user, password):
    """Verify a password against the stored hash."""
    return hash_password(password) == user.password_hash


def issue_token(user):
    """Mint a session token for a user."""
    return f"token-for-{user.name}"


def lookup(username):
    """Find a user by name."""
    return USERS.get(username)


def hash_password(password):
    """Hash a plaintext password."""
    return "sha256:" + password


USERS = {}
PY

cat > src/util.py <<'PY'
"""Small shared helpers."""


def now():
    """Current unix timestamp."""
    import time
    return int(time.time())
PY

# A few more files so the dashboard shows one person holding several files at
# once (the "many files, no conflict" scenario in docs/design/scenarios.md).
cat > src/api.py <<'PY'
"""HTTP surface."""


def routes():
    return {"/login": "auth.login", "/health": "api.health"}


def health():
    return {"ok": True}
PY

cat > src/db.py <<'PY'
"""Storage layer."""


def connect(dsn):
    return {"dsn": dsn, "open": True}


def query(conn, sql):
    return []
PY

cat > src/cli.py <<'PY'
"""Command line entry point."""


def main(argv):
    print("ahead demo")
    return 0
PY

git add -A
git commit -q -m "Initial auth module"
git branch -M main
git remote add origin ../origin.git
git push -q origin main
cd ..
rm -rf seed

# --- two clones ---
for dev in alice bob carol; do
  git clone -q origin.git "$dev"
  (cd "$dev" && git config user.email "$dev@ahead.local" && git config user.name "$dev")
done

cat <<EOF

Demo repos ready.

  $DIR/alice
  $DIR/bob
  $DIR/carol

Next, in three terminals:

  1) npm run server
  2) node connector/index.js $DIR/alice alice team-project
  3) node connector/index.js $DIR/bob   bob   team-project
  4) node connector/index.js $DIR/carol carol team-project   # optional 3rd dev

Open one dashboard tab per person:

  http://localhost:4000/?repo=team-project&me=alice
  http://localhost:4000/?repo=team-project&me=bob
  http://localhost:4000/?repo=team-project&me=carol

Let each developer's own Claude Code read the live team state (roadmap 3):

  claude mcp add ahead -- node $PWD/connector/mcp.js alice team-project

Then create a conflict — both devs edit login() in the same file:

  # alice adds a strict flag to login()
  sed -i 's/def login(username, password):/def login(username, password, strict=False):/' $DIR/alice/src/auth.py

  # bob renames check() to verify(), touching login() too
  sed -i 's/\bcheck(/verify(/g; s/def check/def verify/' $DIR/bob/src/auth.py

Both edits land in src/auth.py on overlapping lines -> a hard conflict appears
on the dashboard within about half a second, with no commit and no push.
EOF
