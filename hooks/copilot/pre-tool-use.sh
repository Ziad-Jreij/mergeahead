#!/usr/bin/env bash
# GitHub Copilot `preToolUse` -> the shared pre-edit gate, told that Copilot is
# calling so hooks/agents.js reads and writes Copilot's format. Installed by
# `ahead init --agent copilot` (Copilot CLI and the VS Code Agents window).
#
# Unlike Claude Code and Cursor, Copilot DENIES the tool call when a preToolUse
# hook exits non-zero. So this never execs and never fails: whatever the gate
# does, the exit status is 0, and the worst case is saying nothing.
export AHEAD_AGENT=copilot
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." 2> /dev/null && pwd) || exit 0
bash "$HERE/pre-edit.sh" 2> /dev/null
exit 0
