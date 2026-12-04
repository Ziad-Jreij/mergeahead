# Merge Ahead hooks

How Merge Ahead reaches a coding agent. Two hooks read a local mirror that the
connector keeps current. They never touch the network, and they stay silent in any
repository where Merge Ahead isn't running. This page describes them in Claude Code;
Cursor (Grok Build), GitHub Copilot and Codex run the same scripts through
`hooks/cursor/`, `hooks/copilot/` and `hooks/codex/` (see
[docs/agents.md](../docs/agents.md) for every agent).

## Install

```bash
ahead init              # your user settings: works in every worktree
ahead init --project    # or: this repo's .claude/settings.local.json only
ahead init --remove     # uninstall (add --project if you installed it there)
```

`ahead init` merges two entries into the settings file and keeps everything else
(a backup is written next to it as `*.ahead-backup`). It refuses to touch a settings
file it can't parse. What it adds:

```json
{
  "hooks": {
    "SessionStart": [
      { "hooks": [{ "type": "command", "command": "/path/to/ahead/hooks/session-start.sh",
                    "args": ["${CLAUDE_PROJECT_DIR}"], "timeout": 5 }] }
    ],
    "PreToolUse": [
      { "matcher": "Edit|Write|MultiEdit|NotebookEdit",
        "hooks": [{ "type": "command", "command": "/path/to/ahead/hooks/pre-edit.sh",
                    "args": ["${CLAUDE_PROJECT_DIR}"], "timeout": 5 }] }
    ]
  }
}
```

| Hook | Fires | Job |
|---|---|---|
| `SessionStart` | once per session | the agent starts knowing what the other agents (or teammates) are changing |
| `PreToolUse` | before every edit | checks this edit against everyone else's work in flight |

Each hook finds its mirror from the session's own directory first, then from
`${CLAUDE_PROJECT_DIR}`, so it works in `claude -w` worktree sessions. A hook started
outside any watched worktree (Cursor's, Copilot's) finds it from the edited file's path
instead, including a path inside a patch (`*** Update File: <path>`).
When no connector is running at all, the gate exits before reading its input.

## What the pre-edit hook checks

All the checks live in [`evaluate.js`](evaluate.js), which returns a verdict for one
edit: its findings, the note for the agent, and an action of `none`, `note` or `ask`.
It writes nothing and reads no environment. `pre-edit.js` adds what has side effects:
`AHEAD_GUARD`, saying a soft note once per session (`seen.json`), and the event log.
See [docs/design/integration.md](../docs/design/integration.md).

**1. Another agent in this file (agent mode, `ahead up`).**
[`overlap.js`](overlap.js) works out which worktree the edit belongs to, applies the
edit to the file's current text and diffs the two (`lineChanges`), so only lines that
actually change count: not an Edit's unchanged context, nor the untouched lines of a
whole-file Write. It maps those lines to the committed file through this tree's own
pending changes, and compares with every other agent's hunks. `test/edge-cases.js`
checks the verdict for Writes and Edits against `git merge-file`.

| Situation | Response |
|---|---|
| Nobody else in the file | silent |
| Another agent changed other lines of this file | a note for the agent with their diff, once per session per file |
| This edit would make git report a merge conflict with their change (same or adjacent lines; see `collide` in `server/hunks.js`), or a `Write` creates a file they're changing too | `permissionDecision: "ask"`: Claude Code asks the human; the agent gets their diff too |

`ahead up --guard warn` (or `AHEAD_GUARD=warn` in the hook's environment) turns the
question into a note; `--guard off` disables this check.

**2. A contract in flight (team mode).** Is this code about to depend on a symbol
a teammate is changing on another branch? If so, the agent gets the symbol, the
branch, the replacement to use instead, and the branch's intent:

```
Merge Ahead: contracts in flight on other branches that this edit depends on:

- `Session.user` is being REMOVED on `alice/sso` by alice (pushed).
  Replaced by `Session.user_id`.
  Session.user replaced by user_id: str.
  Branch intent: Migrating auth to SSO.

Write against the new shape rather than the one currently in this working tree.
This is advisory: Merge Ahead has read-only access and has changed nothing.
```

**2b. The main branch moved (agent mode).** When something has been merged into the main
checkout since this branch started and it changed the file being edited,
[`drift.js`](drift.js) treats those landed lines like another agent's: overlapping them
asks, elsewhere in the file is a note once per session. This covers the first edit to
such a file too, before this branch has changed it. A file whose content already matches
the main checkout (a squash merge, a cherry-pick) counts as landed. Rebasing first keeps
the merge small; Merge Ahead only says so.

**3. Code another agent is changing in a different file (agent mode).** The same idea
as the contract guard, for work in progress. [`server/symbols.js`](../server/symbols.js)
reads each other agent's diff, and what landed on the main branch since this branch
started, for definitions removed, renamed or re-signed (including class methods,
parameters on later lines of a signature, and fields, matched as `.field`); the
names go into the gate's `symbols.txt`, and [`crossfile.js`](crossfile.js) reports any
that the edit uses in a different file, with the definition before and after. A note,
once per session per change, never a question: git would merge both files, and only
the agent can tell whether the call it is writing matches the version that will land.

## It never denies

No `"deny"`, no exit 2, on any path. Contract warnings are advisory. The one
escalation is `"ask"` on an overlapping edit, which hands the decision to a person,
and it is never deduplicated: if the agent retries an edit you refused, you're asked
again. Every failure mode (no connector, no mirror, corrupt mirror, malformed input,
Node missing, a crash in the slow path) exits 0 silently.

**Claude Code's hooks, started by another program.** Grok Build (formerly Cursor)
runs the hooks in `~/.claude/settings.json`, and Copilot those in a repository's
`.claude/` settings. [`host.sh`](host.sh) recognises them (`CURSOR_VERSION` or
`COPILOT_CLI`, without `CLAUDE_CODE_CHILD_SESSION` or `CLAUDE_CODE_SESSION_ID`, which
Claude Code sets in its own hooks): when that program has Merge Ahead's own hooks
installed, the Claude Code hook stays silent; otherwise `agentFrom()` answers in that
program's format. `CLAUDECODE` is not used for this, because IDE extensions also set
it in their integrated terminals.

Some agents (GitHub Copilot) refuse an edit when a hook exits non-zero or cannot be
found. Their wrappers in `hooks/<agent>/` never `exec`, end in `exit 0`, and the
installed command ends in `|| true`.

## When the agent cannot read a note before the edit

Copilot's preToolUse output is a permission decision and nothing else, and Grok Build
dropped a note sent with an edit it let through (`agent_message` is documented only
for edits it refuses). For agents like these, `contextBeforeEdit()` in [`agents.js`](agents.js) is false: `pre-edit.js`
still asks on an overlap, but stores the note in the mirror's `pending.json`, keyed by
the session and tool call. `post-edit.sh` (a one-glob gate, then
[`post-edit.js`](post-edit.js)) hands it to the agent after the edit and deletes it.
Entries expire after ten minutes.

A coordination tool that can stop you editing your own file gets uninstalled the
first time it is wrong, and it would break the read-only boundary that makes it
safe to install at all.

## Two stages, and why

Measured on Linux with Node 24 (December 2026; when the gate was designed, Node's
startup alone took 43 ms):

| | |
|---|---|
| `node -e ''` | **18 ms**, startup alone |
| `node` + import the registry | **19 ms**, before any work |
| `grep -F -f` against 500 symbols | **4 ms** |

Starting Node costs more than the whole shell gate before it has done anything, and
every edit would pay it. So:

| Stage | What | Cost | How often |
|---|---|---|---|
| 1 | `pre-edit.sh` greps `files.txt` and `symbols.txt`, exits | ~2 ms with no `ahead up` running, ~9 to 12 ms with one | almost every edit |
| 2 | `pre-edit.js` ranks and explains | ~46 ms end to end | only when something matched |

Stage 1 does not parse the JSON. The symbols (or another agent's file path; the
tool's `file_path` is absolute, so a repo-relative path appears inside it) would
have to appear somewhere in the raw payload for any match to be possible, so grepping raw stdin is a sound
conservative gate, and avoids a `jq` dependency and a class of quoting bugs.

## The gate must be a superset of the matcher

The one invariant worth stating loudly, because breaking it is silent.

The gate greps fixed strings; `mentions()` applies qualified-name rules. If the
gate is ever *stricter*, real warnings disappear with no error anywhere.

That happened twice while building this:

1. The gate was case-sensitive, so registry `Session.user` never fired on
   `session.user.email`: the exact case the product exists for. It only looked
   like it worked because the test content also contained `login`.
2. `mentions()` could match on owner and member appearing separately, which the
   gate had no term for.

Fixes: the gate greps `-i`, and `gateTerms()` now lives in `server/registry.js`
directly beneath `mentions()`. The drift happened while they lived in separate
modules. `mentions()`'s owner+member path now requires both halves to be
non-generic, which is what makes the superset property provable: either half
alone opens the gate.

`test/e2e.js` asserts it as a property over sample symbol/code pairs.

**Asymmetry to keep in mind when changing either function:** a gate false
positive costs one wasted slow path (~46 ms). A gate false negative costs a missed
contract break, which is the whole product.

## The prevented-break log

Whenever a hook actually says something, it records it: a warning with the file,
the symbols, the branch, and the few lines that touched the stale contract; or a
briefing with the symbols it named. The silent path records nothing and costs
nothing.

```bash
npm run prevented -- /path/to/repo        # last 7 days, or add a day count
```

The report checks each warned file **as it is on disk now**:

| | |
|---|---|
| `heeded` | the file no longer depends on any symbol it was warned about |
| `stale` | it still depends on at least one: ignored, or not fixed yet |
| `absent` | the file isn't on disk: the write was rejected, or deleted |

`heeded` is evidence, not proof: the code may have changed for another reason.
What it never does is overclaim the other way: a file that still names the stale
symbol is never counted as a catch.

The log stays on the developer's machine, next to the local mirror in the user
cache directory. It is not in the repository and it is never sent to the server.

## Known limits

- A symbol reached only through an alias (`s = get_session()` then `s.user`) is
  not matched: the owner name never appears. Matching is textual by necessity:
  the hook receives a fragment, not a compilable file.
- Generic member names (`user`, `id`, `name`) disable the split-reference path,
  so `Session.user` matches `session.user` but not `s = Session(); s.user`. The
  alternative was matching any text containing "session" and "user", which is
  most auth code ever written.
