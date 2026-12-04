#!/usr/bin/env bash
# Merge Ahead — after an edit (postToolUse in GitHub Copilot and Grok Build).
#
# Their pre-edit hooks cannot pass a note to the model for an edit that goes
# ahead, so the note is held until the edit has run (hooks/pending.js). Almost always there
# is none: one glob, no process started. Exit 0 on every path.

set -u
CACHE="${AHEAD_CACHE_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}}"
set -- "$CACHE"/ahead/*/pending.json
[ -e "$1" ] || exit 0
command -v node > /dev/null 2>&1 || exit 0

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
node "$HERE/post-edit.js" 2> /dev/null
exit 0
