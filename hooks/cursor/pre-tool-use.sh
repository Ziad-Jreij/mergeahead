#!/usr/bin/env bash
# Cursor `preToolUse` -> the shared pre-edit gate, told that Cursor is calling
# so hooks/agents.js reads and writes Cursor's format. Installed by
# `ahead init --agent cursor`. Exit 0 always, like the gate itself.
export AHEAD_AGENT=cursor
exec "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/pre-edit.sh"
