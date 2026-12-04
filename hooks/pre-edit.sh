#!/usr/bin/env bash
# Merge Ahead — PreToolUse gate (docs/design/roadmap.md Phase 1.4)
#
# Runs before EVERY Edit/Write. Its job is to decide, as cheaply as possible,
# that there is nothing to say — which is the answer almost every time.
#
# WHY THIS IS SHELL AND NOT NODE. Measured on Linux with Node 24 (Dec 2026):
#
#   node -e ''                       18 ms   <- startup alone (43 ms when first measured)
#   node + import the registry       19 ms   <- no work done yet
#   grep -F -f against 500 symbols    4 ms
#
# Node's startup alone costs more than this whole gate, and every edit would
# pay it. So this script greps a precomputed symbol list and exits. Node is
# only started on the rare edit that mentions something (pre-edit.js), where
# ~46 ms is worth paying because there is genuinely something to report.
#
# WE DELIBERATELY DO NOT PARSE THE JSON HERE. The symbols would have to appear
# somewhere in the raw stdin for any match to be possible, so grepping the raw
# payload is a sound conservative gate: it can produce a false positive (handled
# properly by the slow path) but never a false negative. That avoids a jq
# dependency and an entire class of quoting bug.
#
# NEVER BLOCKS. Exit 0 on every path, including every error path. The most it
# does is ask: when another agent's uncommitted lines overlap this edit, the
# slow path returns permissionDecision "ask" and the HUMAN decides. A coordination tool
# that can stop you editing your own file gets uninstalled the first time it is
# wrong, and would break the read-only boundary that makes it safe to install.

set -u

# Which mirror? The session's own directory first ($PWD - for `claude -w name`
# that is the worktree), then ${CLAUDE_PROJECT_DIR} passed as $1, each also with
# symlinks resolved (`pwd -P`), because connectors key their mirror by the
# resolved worktree path (macOS /tmp is /private/tmp). mirrorDir() in
# connector/mirror.js must produce the same key.
if command -v sha256sum > /dev/null 2>&1; then
  hash() { printf '%s' "$1" | sha256sum | cut -c1-16; }
elif command -v shasum > /dev/null 2>&1; then
  hash() { printf '%s' "$1" | shasum -a 256 | cut -c1-16; }
else
  exit 0
fi

CACHE="${AHEAD_CACHE_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}}"
ARG1="${1:-}"

# `ahead debug on`: keep a copy of what the agent sent, to check an agent's
# real hook format (Cursor's is not fully documented). Off by default; the
# copy stays on this machine. It also lists the NAMES of the environment variables
# (not their values), which show which program started the hook.
# Node builds the line, so pretty-printed input or a quote in $PWD still makes
# exactly one valid JSON line. Debugging only: the normal path never starts Node.
if [ -e "$CACHE/ahead/debug" ]; then
  INPUT=$(cat)
  if command -v node > /dev/null 2>&1; then
    printf '%s' "$INPUT" | AHEAD_DEBUG_LOG="$CACHE/ahead/hook-debug.jsonl" node -e '
      let raw = ""; process.stdin.on("data", (d) => (raw += d)).on("end", () => {
        let input; try { input = JSON.parse(raw); } catch { input = raw; }
        // Variable NAMES only, never values: they show which program started
        // the hook (an editor that also runs Claude Code hooks, for example).
        const env = Object.keys(process.env).filter((k) => k !== "AHEAD_DEBUG_LOG").sort();
        const line = { at: new Date().toISOString(), agent: process.env.AHEAD_AGENT || "claude", pwd: process.cwd(), env, input };
        try { require("fs").appendFileSync(process.env.AHEAD_DEBUG_LOG, JSON.stringify(line) + "\n"); } catch {}
      });' 2> /dev/null
  fi
fi

# No connector running anywhere: the common case for an install whose
# `ahead up` isn't running. One glob, no process started.
set -- "$CACHE"/ahead/*/state.json
[ -e "$1" ] || exit 0

# Started by a program whose own Merge Ahead hooks answer for it (host.sh).
# Plain variable tests first, so the file is only read inside such a program.
if [ -z "${AHEAD_AGENT:-}" ] && [ -n "${CURSOR_VERSION:-}${COPILOT_CLI:-}" ]; then
  . "${BASH_SOURCE[0]%/*}/host.sh" 2> /dev/null && ahead_other_install_answers && exit 0
fi

REPO=""
DIR=""
use_mirror() {
  [ -n "$1" ] || return 1
  local d
  d="$CACHE/ahead/$(hash "$1")"
  [ -f "$d/state.json" ] || return 1
  REPO="$1"; DIR="$d"
}

[ -n "${INPUT+x}" ] || INPUT=$(cat)

# Which worktree is this edit in? The edited file's absolute path says so
# directly: use the watched worktree it starts with (longest wins, since
# worktrees nest). One file read and one hash, whatever directory the agent
# started the hook in (Cursor's hooks run from the workspace).
BEST=""
while IFS= read -r ROOT; do
  [ -n "$ROOT" ] || continue
  # Roots are stored resolved. On macOS /tmp and /var are links into /private,
  # and agents report the short form, so match that too.
  # A JSON string starts with a quote; a patch (Copilot, Codex: apply_patch)
  # names its files after "File: " or "Move to: ".
  for FORM in "$ROOT" "${ROOT#/private}"; do
    case "$INPUT" in
      *"\"$FORM/"* | *"File: $FORM/"* | *"to: $FORM/"*) [ ${#ROOT} -gt ${#BEST} ] && BEST="$ROOT" ;;
    esac
  done
done < <(cat "$CACHE"/ahead/*/root 2> /dev/null)
[ -n "$BEST" ] && use_mirror "$BEST"

# Otherwise (a relative path, or a path through a symlink the mirror stores
# resolved): the session's own directory, then ${CLAUDE_PROJECT_DIR} as $1,
# each also with symlinks resolved. Each distinct path is hashed once.
if [ -z "$DIR" ]; then
  TRIED=""
  for CAND in "$PWD" "$ARG1" "$(pwd -P 2> /dev/null)" "$( [ -n "$ARG1" ] && cd "$ARG1" 2> /dev/null && pwd -P)"; do
    [ -n "$CAND" ] || continue
    case "$TRIED" in *"|$CAND|"*) continue ;; esac
    TRIED="$TRIED|$CAND|"
    use_mirror "$CAND" && break
  done
fi

# No connector for this tree. Silence is correct.
[ -n "$DIR" ] || exit 0

SYMBOLS="$DIR/symbols.txt"
FILES="$DIR/files.txt"

# Nothing in flight anywhere: no contracts, no other agent's files.
[ -s "$SYMBOLS" ] || [ -s "$FILES" ] || exit 0

# The gates. Fixed-string so nothing is treated as a pattern.
#   symbols - CASE-INSENSITIVE, because code refers to `Session.user` as
#             `session.user` (registry.gateTerms() assumes this).
#   files   - repo-relative paths other agents are changing; tool_input.file_path
#             is absolute, so a relative path appears inside it as a substring.
HIT=""
if [ -s "$SYMBOLS" ] && printf '%s' "$INPUT" | grep -q -i -F -f "$SYMBOLS" 2>/dev/null; then HIT=1; fi
if [ -z "$HIT" ] && [ -s "$FILES" ] && printf '%s' "$INPUT" | grep -q -F -f "$FILES" 2>/dev/null; then HIT=1; fi
[ -n "$HIT" ] || exit 0

# Something is mentioned. Now it is worth starting Node to rank it, apply the
# qualified-name rules, and write the message.
command -v node > /dev/null 2>&1 || exit 0

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
printf '%s' "$INPUT" | node "$HERE/pre-edit.js" "$REPO" 2>/dev/null

# node's exit status is deliberately discarded: a crash in the slow path must
# not surface as a hook error on the developer's edit.
exit 0
