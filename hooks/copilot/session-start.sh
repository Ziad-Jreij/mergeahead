#!/usr/bin/env bash
# GitHub Copilot `sessionStart` -> the shared briefing, in Copilot's format.
# Installed by `ahead init --agent copilot`. Exit 0 always.
export AHEAD_AGENT=copilot
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." 2> /dev/null && pwd) || exit 0
bash "$HERE/session-start.sh" 2> /dev/null
exit 0
