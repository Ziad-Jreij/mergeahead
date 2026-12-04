#!/usr/bin/env bash
# GitHub Copilot `postToolUse` -> the note held back from before the edit
# (hooks/post-edit.sh). Installed by `ahead init --agent copilot`. Exit 0 always.
export AHEAD_AGENT=copilot
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." 2> /dev/null && pwd) || exit 0
bash "$HERE/post-edit.sh" 2> /dev/null
exit 0
