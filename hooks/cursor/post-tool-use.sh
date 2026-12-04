#!/usr/bin/env bash
# Grok Build (Cursor) `postToolUse` -> the note held back from before the edit
# (hooks/post-edit.sh). Installed by `ahead init --agent cursor`. Exit 0 always.
export AHEAD_AGENT=cursor
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." 2> /dev/null && pwd) || exit 0
bash "$HERE/post-edit.sh" 2> /dev/null
exit 0
