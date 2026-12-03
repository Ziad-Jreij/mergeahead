#!/usr/bin/env bash
# Cursor `sessionStart` -> the shared briefing, in Cursor's format.
# Installed by `ahead init --agent cursor`.
export AHEAD_AGENT=cursor
exec "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/session-start.sh"
