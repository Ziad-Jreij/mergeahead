#!/usr/bin/env bash
# Ahead — PreToolUse gate (ROADMAP.md Phase 1.4)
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
# NEVER BLOCKS. Exit 0 on every path, including every error path. Ahead is
# advisory: it reports, the developer's own agent decides. A coordination tool
# that can stop you editing your own file gets uninstalled the first time it is
# wrong, and would break the read-only boundary that makes it safe to install.

set -u

# $1 is ${CLAUDE_PROJECT_DIR}, passed from settings.json. Fall back to cwd.
REPO="${1:-$PWD}"

# Must match mirrorDir() in connector/mirror.js exactly.
if command -v sha256sum > /dev/null 2>&1; then
  KEY=$(printf '%s' "$REPO" | sha256sum | cut -c1-16)
elif command -v shasum > /dev/null 2>&1; then
  KEY=$(printf '%s' "$REPO" | shasum -a 256 | cut -c1-16)
else
  exit 0
fi

CACHE="${AHEAD_CACHE_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}}"
DIR="$CACHE/ahead/$KEY"
SYMBOLS="$DIR/symbols.txt"

# No connector running, or nothing in flight anywhere. Silence is correct.
[ -s "$SYMBOLS" ] || exit 0

INPUT=$(cat)

# The gate. Fixed-string so nothing in the file is treated as a pattern, and
# CASE-INSENSITIVE because code refers to `Session.user` as `session.user`.
# registry.gateTerms() generates the terms on that assumption.
printf '%s' "$INPUT" | grep -q -i -F -f "$SYMBOLS" 2>/dev/null || exit 0

# Something is mentioned. Now it is worth starting Node to rank it, apply the
# qualified-name rules, and write the message.
command -v node > /dev/null 2>&1 || exit 0

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
printf '%s' "$INPUT" | node "$HERE/pre-edit.js" "$REPO" 2>/dev/null

# node's exit status is deliberately discarded: a crash in the slow path must
# not surface as a hook error on the developer's edit.
exit 0
