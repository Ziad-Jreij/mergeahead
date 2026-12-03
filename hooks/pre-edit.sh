#!/usr/bin/env bash
# Merge Ahead — PreToolUse gate (docs/design/roadmap.md Phase 1.4)
#
# Runs before EVERY Edit/Write. Its job is to decide, as cheaply as possible,
# that there is nothing to say — which is the answer almost every time.
#
# WHY THIS IS SHELL AND NOT NODE. Measured on a normal dev machine:
#
#   node -e ''                       43 ms   <- startup alone
#   node + import the registry       53 ms   <- over the 50ms budget, no work done
#   grep -F -f against 500 symbols    6 ms
#
# A hook that boots Node on every edit cannot meet the budget however fast its
# matching is. So this script greps a precomputed symbol list and exits. Node is
# only started on the rare edit that mentions something (pre-edit.js), where
# ~75ms is worth paying because there is genuinely something to report.
#
# WE DELIBERATELY DO NOT PARSE THE JSON HERE. The symbols would have to appear
# somewhere in the raw stdin for any match to be possible, so grepping the raw
# payload is a sound conservative gate: it can produce a false positive (handled
# properly by the slow path) but never a false negative. That avoids a jq
# dependency and an entire class of quoting bug.
#
# NEVER BLOCKS. Exit 0 on every path, including every error path. The most it
# does is ask: when another agent's uncommitted lines overlap this edit, the
# slow path returns permissionDecision "ask" and the HUMAN decides. A coordination tool
# that can stop you editing your own file gets uninstalled the first time it is
# wrong, and would break the read-only boundary that makes it safe to install.

set -u

# Which mirror? The session's own directory first ($PWD - for `claude -w name`
# that is the worktree), then ${CLAUDE_PROJECT_DIR} passed as $1, each also with
# symlinks resolved (`pwd -P`), because connectors key their mirror by the
# resolved worktree path (macOS /tmp is /private/tmp). mirrorDir() in
# connector/mirror.js must produce the same key.
if command -v sha256sum > /dev/null 2>&1; then
  hash() { printf '%s' "$1" | sha256sum | cut -c1-16; }
elif command -v shasum > /dev/null 2>&1; then
  hash() { printf '%s' "$1" | shasum -a 256 | cut -c1-16; }
else
  exit 0
fi

CACHE="${AHEAD_CACHE_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}}"
REPO=""
DIR=""
use_mirror() {
  [ -n "$1" ] || return 1
  local d
  d="$CACHE/ahead/$(hash "$1")"
  [ -f "$d/state.json" ] || return 1
  REPO="$1"; DIR="$d"
}
use_mirror "$PWD" || use_mirror "${1:-}" \
  || use_mirror "$(pwd -P 2> /dev/null)" \
  || { [ -n "${1:-}" ] && use_mirror "$(cd "$1" 2> /dev/null && pwd -P)"; } || true

# No connector for this tree. Silence is correct.
[ -n "$DIR" ] || exit 0

SYMBOLS="$DIR/symbols.txt"
FILES="$DIR/files.txt"

# Nothing in flight anywhere: no contracts, no other agent's files.
[ -s "$SYMBOLS" ] || [ -s "$FILES" ] || exit 0

INPUT=$(cat)

# The gates. Fixed-string so nothing is treated as a pattern.
#   symbols - CASE-INSENSITIVE, because code refers to `Session.user` as
#             `session.user` (registry.gateTerms() assumes this).
#   files   - repo-relative paths other agents are changing; tool_input.file_path
#             is absolute, so a relative path appears inside it as a substring.
HIT=""
if [ -s "$SYMBOLS" ] && printf '%s' "$INPUT" | grep -q -i -F -f "$SYMBOLS" 2>/dev/null; then HIT=1; fi
if [ -z "$HIT" ] && [ -s "$FILES" ] && printf '%s' "$INPUT" | grep -q -F -f "$FILES" 2>/dev/null; then HIT=1; fi
[ -n "$HIT" ] || exit 0

# Something is mentioned. Now it is worth starting Node to rank it, apply the
# qualified-name rules, and write the message.
command -v node > /dev/null 2>&1 || exit 0

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
printf '%s' "$INPUT" | node "$HERE/pre-edit.js" "$REPO" 2>/dev/null

# node's exit status is deliberately discarded: a crash in the slow path must
# not surface as a hook error on the developer's edit.
exit 0
