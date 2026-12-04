#!/usr/bin/env bash
# OpenAI Codex `SessionStart` -> the shared session-start gate, told that Codex is calling
# so hooks/agents.js reads and writes Codex's format. Installed in
# ~/.codex/hooks.json by `ahead init --agent codex`.
#
# Codex blocks the tool call on exit 2, and its documentation does not say
# what other failures do. So this never execs and never fails: whatever the
# gate does, the exit status is 0, and the worst case is saying nothing.
export AHEAD_AGENT=codex
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." 2> /dev/null && pwd) || exit 0
bash "$HERE/session-start.sh" 2> /dev/null
exit 0
