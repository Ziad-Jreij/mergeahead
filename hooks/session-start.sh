#!/usr/bin/env bash
# Merge Ahead — SessionStart briefing wrapper.
#
# Thin on purpose: the work is in session-start.js. This exists only so a
# missing node, or a crash, degrades to "no briefing" rather than to a hook
# error on the developer's screen every time they open a session.
#
# $1 is ${CLAUDE_PROJECT_DIR} from settings.json; falls back to cwd.

set -u
REPO="${1:-$PWD}"

command -v node > /dev/null 2>&1 || exit 0

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# Started by a program whose own Merge Ahead hooks answer for it (host.sh).
. "$HERE/host.sh" 2> /dev/null && ahead_other_install_answers && exit 0
node "$HERE/session-start.js" "$REPO" 2>/dev/null

exit 0
