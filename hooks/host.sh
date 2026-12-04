# Merge Ahead: which program started this hook? Sourced by the shell gates.
#
# A hook registered for Claude Code is also started by other programs:
#
#   Grok Build (formerly Cursor) runs the hooks in ~/.claude/settings.json and a
#   repository's .claude/ files, on by default ("Third-Party Imports").
#   GitHub Copilot runs the hooks in a repository's .claude/settings.json.
#
# When that program has Merge Ahead's own hooks installed as well, they answer
# and this one says nothing, or the agent hears everything twice (seen in Grok
# Build 3.32: both hooks ran for every edit, a few milliseconds apart). Without
# its own hooks, this one answers in that program's format (hooks/agents.js,
# agentFrom).
#
# The signals, seen in each program's hook environment: CURSOR_VERSION in Grok
# Build's, COPILOT_CLI in Copilot's. Claude Code sets CLAUDE_CODE_CHILD_SESSION
# and CLAUDE_CODE_SESSION_ID in the hooks it starts (code.claude.com/docs/en/env-vars),
# so either one means Claude Code is running this hook even if one of the other
# signals was inherited. CLAUDECODE is not enough: IDE extensions set it in
# their integrated terminals, so a Copilot CLI started from one inherits it.
# AHEAD_AGENT is set by our own wrappers in hooks/<agent>/. Only variable tests
# and, rarely, one small file read: this runs on the gate's fast path.

# True (0) when this run should stay silent.
ahead_other_install_answers() {
  [ -z "${AHEAD_AGENT:-}" ] || return 1
  [ -z "${CLAUDE_CODE_CHILD_SESSION:-}${CLAUDE_CODE_SESSION_ID:-}" ] || return 1
  if [ -n "${COPILOT_CLI:-}" ]; then
    # COPILOT_HOOK_FILE in bin/setup.js.
    [ -f "${COPILOT_HOME:-$HOME/.copilot}/hooks/merge-ahead.json" ] && return 0
  fi
  if [ -n "${CURSOR_VERSION:-}" ]; then
    grep -q -F "hooks/cursor/pre-tool-use.sh" "${AHEAD_CURSOR_HOME:-$HOME/.cursor}/hooks.json" 2> /dev/null && return 0
  fi
  return 1
}
