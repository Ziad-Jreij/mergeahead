# Ahead hooks

How the contract registry reaches a developer's coding agent. This is the
delivery layer; the intelligence is server-side and agent-agnostic on purpose
(`ROADMAP.md` R1 — own the registry, not the integration).

## Install

Add to `.claude/settings.json` in the repo you work in:

```json
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "/path/to/ahead/hooks/session-start.sh",
            "args": ["${CLAUDE_PROJECT_DIR}"],
            "timeout": 5
          }
        ]
      }
    ],
    "PreToolUse": [
      {
        "matcher": "Edit|Write|NotebookEdit",
        "hooks": [
          {
            "type": "command",
            "command": "/path/to/ahead/hooks/pre-edit.sh",
            "args": ["${CLAUDE_PROJECT_DIR}"],
            "timeout": 5,
            "statusMessage": "Checking team contracts…"
          }
        ]
      }
    ]
  }
}
```

Two hooks, two jobs:

| Hook | Fires | Job |
|---|---|---|
| `SessionStart` | once per session | the **everyday** value — your agent starts knowing what the team is reshaping |
| `PreToolUse` | before every edit | the **catch** — warns when this specific edit depends on something in flight |

The briefing matters more than it looks. Catches are occasional, and a tool that
only pays off occasionally gets uninstalled before it ever does
(`ROADMAP.md` R4). The briefing makes Ahead useful on days when nothing
collides, so it is still installed on the day something does.

Requires the connector daemon running for that repo — it is what writes the
local mirror the hook reads.

**Uninstall is deleting that block.** Documented as prominently as install, per
`ROADMAP.md` R3: a tool you cannot remove in one step is a tool people avoid
installing.

## What it does

Before every `Edit`/`Write`, it asks: *is this code about to depend on something
a teammate is changing on another branch?*

Almost always the answer is no and the hook is silent. When it is yes, it
injects `additionalContext` — the symbol, the branch, the replacement to use
instead, and the branch's intent.

```
Ahead — contracts in flight on other branches that this edit depends on:

- `Session.user` is being REMOVED on `alice/sso` by alice (pushed).
  Replaced by `Session.user_id`.
  Session.user replaced by user_id: str.
  Branch intent: Migrating auth to SSO.

Write against the new shape rather than the one currently in this working tree.
This is advisory: Ahead has read-only access and has changed nothing.
```

## It never blocks

No `permissionDecision`, no exit 2, on any path. Ahead reports; the developer's
own agent decides. Every failure mode — no connector, no mirror, corrupt mirror,
malformed input, Node missing, a crash in the slow path — exits 0 silently.

A coordination tool that can stop you editing your own file gets uninstalled the
first time it is wrong, and it would break the read-only boundary that makes it
safe to install at all.

## Two stages, and why

Measured on a normal dev machine:

| | |
|---|---|
| `node -e ''` | **43 ms** — startup alone |
| `node` + import the registry | **53 ms** — over the 50 ms budget before any work |
| `grep -F -f` against 500 symbols | **6 ms** |

A hook that boots Node on every edit cannot meet the budget however fast its
matching is. So:

| Stage | What | Cost | How often |
|---|---|---|---|
| 1 | `pre-edit.sh` greps `symbols.txt`, exits | ~18 ms end to end | almost every edit |
| 2 | `pre-edit.js` ranks and explains | ~92 ms end to end | only when something matched |

Stage 1 does not parse the JSON. The symbols would have to appear somewhere in
the raw payload for any match to be possible, so grepping raw stdin is a sound
conservative gate — and avoids a `jq` dependency and a class of quoting bugs.

## The gate must be a superset of the matcher

The one invariant worth stating loudly, because breaking it is silent.

The gate greps fixed strings; `mentions()` applies qualified-name rules. If the
gate is ever *stricter*, real warnings disappear with no error anywhere.

That happened twice while building this:

1. The gate was case-sensitive, so registry `Session.user` never fired on
   `session.user.email` — the exact case the product exists for. It only looked
   like it worked because the test content also contained `login`.
2. `mentions()` could match on owner and member appearing separately, which the
   gate had no term for.

Fixes: the gate greps `-i`, and `gateTerms()` now lives in `server/registry.js`
directly beneath `mentions()` — the drift happened while they lived in separate
modules. `mentions()`'s owner+member path now requires both halves to be
non-generic, which is what makes the superset property provable: either half
alone opens the gate.

`test-e2e.js` asserts it as a property over sample symbol/code pairs.

**Asymmetry to keep in mind when changing either function:** a gate false
positive costs one wasted 92 ms slow path. A gate false negative costs a missed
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
| `stale` | it still depends on at least one — ignored, or not fixed yet |
| `absent` | the file isn't on disk — the write was rejected, or deleted |

`heeded` is evidence, not proof — the code may have changed for another reason.
What it never does is overclaim the other way: a file that still names the stale
symbol is never counted as a catch.

The log stays on the developer's machine, next to the local mirror in the user
cache directory. It is not in the repository and it is never sent to the server.

## Known limits

- A symbol reached only through an alias (`s = get_session()` then `s.user`) is
  not matched — the owner name never appears. Matching is textual by necessity:
  the hook receives a fragment, not a compilable file.
- Generic member names (`user`, `id`, `name`) disable the split-reference path,
  so `Session.user` matches `session.user` but not `s = Session(); s.user`. The
  alternative was matching any text containing "session" and "user", which is
  most auth code ever written.
