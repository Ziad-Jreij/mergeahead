# How Merge Ahead works

Merge Ahead has one job: make every working tree's **work in progress** visible to the
other agents and people working on the same repository, early enough to change
course. It does that with four small pieces and one hard rule.

## The rule: Merge Ahead never acts

Merge Ahead reads git and reports. It never edits a file, never runs a git command that
writes, never sends a command to an editor or an agent. The only things that act are
the agents themselves and the person running them.

The most Merge Ahead ever does is **ask**. When an edit overlaps another agent's lines, the
pre-edit hook returns `permissionDecision: "ask"`, and the agent (Claude Code, Copilot)
hands the decision to the human. Where an agent cannot ask, the agent and the person
are told instead ([agents.md](agents.md)). That rule is enforced in code review and in CI. The workflow fails if
the advisor or contract modules import `fs` or `child_process`.

## The pieces

```
 one connector per working tree            the server                     consumers
┌──────────────────────────────┐     ┌──────────────────────────┐    ┌───────────────────┐
│ connector/index.js           │     │ server/index.js          │    │ dashboard/        │
│  watch files (chokidar)      │────▶│  state per repo room     │───▶│ ahead up terminal │
│  git diff <base> + new files │ ws  │  overlaps (conflicts.js) │ ws │ MCP (mcp.js)      │
│  privacy filter              │◀────│  advisor tasks           │    └───────────────────┘
│  writes the local mirror     │     │  contract registry       │
└──────────────┬───────────────┘     └──────────────────────────┘
               ▼
   ~/.cache/ahead/<hash of worktree path>/
     state.json  files.txt  symbols.txt
               ▲
┌──────────────┴───────────────┐
│ hooks/ (every agent)          │   no network, no server needed at edit time
│  session-start  pre-edit      │
│  post-edit                    │
└──────────────────────────────┘
```

### Connector (`connector/`)

One per working tree. On every file change (debounced 400 ms), and when the git poll
sees a commit or a moved branch point, it runs `git diff <base> --unified=0`, lists
untracked files, and sends a list of changes. `<base>` is `HEAD` in team mode (the
uncommitted work; committed work goes to the contract registry). In agent mode it is
the commit where the branch left the main checkout (`git merge-base HEAD <main
checkout's HEAD>`), so an agent that commits as it goes stays visible until its branch
is merged, and every agent is compared from the same branch point.

```js
{ file: "src/auth.py",
  hunks: [{ start: 8, end: 11, oldStart: 7, oldCount: 5, newCount: 4 }],
  summary: "3 hunk(s) changed",
  patch: "@@ -7,5 +8,4 @@ …",     // capped at 6000 chars; absent for private files
  untracked: false,                // true for a brand-new file
  private: false,                  // true when only line ranges were shared
  binary: false }                  // true for a binary file (no hunks; any two changes collide)
```

`start`/`end` are lines in this working tree. `oldStart`/`oldCount` place the change
in the committed file. That is the coordinate system worktrees share, so overlaps are
compared there. Otherwise each tree's own edits shift its line numbers and edits far
apart look adjacent.

Before anything is sent, [`connector/privacy.js`](../connector/privacy.js) strips the
patch from private paths (built-in secret patterns plus `.aheadignore`) and masks
known token formats in everything else.

The connector also polls git every few seconds for branch switches, commits and
pushes, none of which fire a file event. On a commit it reports the branch diff for
the contract registry (team mode).

`connector/gitDiff.js`, `connector/privacy.js` and `connector/worktrees.js` are pure,
side-effect-free helpers. Only `index.js` orchestrates.

### Server (`server/`)

Holds one room per repository. On every report it:

1. recomputes overlaps with the line heuristic (`server/conflicts.js`): `hard` when git
   would report a merge conflict, `soft` for the same file elsewhere. "Would conflict"
   follows git's own rules (`collide` in `server/hunks.js`): changes to the same or
   adjacent lines, an insertion next to a changed line, two insertions at one spot,
   any two changes to a binary file. `test/edge-cases.js` checks this against
   `git merge-file` on every pair of a few hundred edits;
2. broadcasts the full state immediately;
3. after a quiet period (6 s, at most every 20 s; at once without an API key), optionally asks Claude to judge the
   overlap at the function level and to write the advisor's task. This only happens
   with `ANTHROPIC_API_KEY` set; without a key it uses deterministic templates.

It binds `127.0.0.1` unless `AHEAD_HOST` says otherwise, and
[`server/access.js`](../server/access.js) refuses browser requests from other origins
and requests whose `Host` isn't a loopback name (DNS rebinding), over both HTTP and
WebSocket.

### The local mirror and the hooks (`hooks/`)

Every connector writes what its worktree needs to know into
`~/.cache/ahead/<hash>/`:

| File | Contents | Read by |
|---|---|---|
| `files.txt` | paths other agents are changing | the pre-edit shell gate |
| `symbols.txt` | contract symbols in flight (team mode) | the pre-edit shell gate |
| `state.json` | everything else: who, which lines, diff excerpts, the definitions other agents are re-signing (`symbols`), and the connector's pid | the slow path, the briefing |
| `root` | the worktree this mirror belongs to | the gate, for hooks not run inside it (Cursor, Copilot) |
| `seen.json`, `events.jsonl` | which notes were already given; a local log | the hooks |
| `pending.json` | notes held until after the edit, for agents whose pre-edit hook cannot pass a note (Copilot, Grok Build); each taken once, kept 10 minutes at most | the post-edit hook |

A connector removes `state.json` and the gate files when it stops, and the hooks
ignore a `state.json` whose connector process is gone (killed, crashed). Stale data
never produces a warning, let alone a question.

**`hooks/pre-edit.sh`** runs before every Edit/Write. It exits at once when no
connector is running anywhere, finds this worktree's mirror (from its working
directory, or else from the path of the file being edited), greps the raw tool input
against the two gate files and exits in a few milliseconds when nothing matches,
which is nearly always. Only on a match does it start Node (`pre-edit.js`):

- [`hooks/overlap.js`](../hooks/overlap.js) works out which worktree the edit belongs
  to (the deepest one containing `tool_input.file_path`), applies the edit to the
  file's current text and diffs the two, so only the lines that actually change count
  (an Edit's unchanged context lines don't, and neither do the unchanged lines of a
  whole-file Write). It maps those lines back to the committed file through this
  tree's own pending changes, and compares with the other agents' hunks.
- Same file, different lines → `additionalContext` for the agent, once per session.
- Lines git would report as a conflict, or a `Write` of a file this tree doesn't have
  yet while another agent is changing it →
  `permissionDecision: "ask"` plus the context. Never deduplicated, so a refused
  edit that is retried asks again.
- Contract hits (team mode) are added as advisory context.
- A file that has changed on the main checkout since this branch started
  ([`drift.js`](../hooks/drift.js)): an edit on the lines that changed there asks, like
  another agent's lines; elsewhere in the file it is a note, once per session. The
  connector reports what landed (`upstream`), and the server compares it with the
  agent's own changes from the same branch point (`mainMoved` in `server/conflicts.js`).
- A use of a function or class that another agent is removing, renaming or re-signing
  in a different file (agent mode; [`server/symbols.js`](../server/symbols.js) reads it
  from their diff) is a note with the definition before and after, once per session.

**`hooks/session-start.sh`** injects a briefing of what the other agents are changing.

**Other agents** call the same scripts through wrappers (`hooks/cursor/`,
`hooks/copilot/`, `hooks/codex/`) that set `AHEAD_AGENT`.
[`hooks/agents.js`](../hooks/agents.js) translates that agent's input into the shape
above and the verdict back into its format: for Cursor (Grok Build), `permission:
"ask"` with `agent_message` and `user_message` before the edit and the note after it
(`hooks/post-edit.sh`); for Copilot, `permissionDecision` before the edit and the note
after it; for Codex, `additionalContext` and a `systemMessage`. See [agents.md](agents.md).

Every hook exits 0 on every path, including errors. A coordination tool must never be
the reason someone can't edit their own file.

### `ahead up` (`bin/ahead.js`)

Agent mode in one process:

1. `git worktree list --porcelain` → one connector child process per worktree, named
   by [`connector/worktrees.js`](../connector/worktrees.js). Worktrees nested inside
   another (Claude Code's `.claude/worktrees/`) are excluded from the outer one's watch.
2. Starts the server in-process with `AHEAD_MODE=agents`, state in
   `.git/ahead-state.json`, logs in `.git/ahead-logs/`.
3. Re-lists worktrees every 3 s: new ones get a connector, removed ones are stopped.
4. Joins as a viewer and prints collisions as they appear and clear.

In agent mode the server skips "you're on a different branch" advice (every agent is
on its own branch by design), and the mirror carries per-file state for the guard.
In team mode the mirror deliberately leaves file overlap out. Between people on
separate branches it was the noisy signal ([design notes](design/roadmap.md)).

### MCP server (`connector/mcp.js`)

A stdio MCP server that joins the room as a read-only viewer. Started with no
arguments (`ahead mcp`), it detects its worktree from its working directory (or from
`--cwd <dir>`, for editors that start MCP servers elsewhere) and uses the same name
`ahead up` gave it. An absolute path in a tool call that lies in another watched
worktree is answered for that worktree's agent. Tools:

| Tool | Returns |
|---|---|
| `check_files(files[])` | for each file: `in use` (who else is in it, at which lines, with a diff excerpt), `check` (`changedOnMain`, or `usesChangedCode`: a function or field it uses that someone is changing), or `clear` |
| `whos_editing(file)` | everyone with changes in progress in one file |
| `get_teammate_changes()` | every other participant's pending files |
| `current_conflicts()` | all detected overlaps and the ones involving you, plus cross-file uses (`crossFile`) and agents behind the main branch (`behindMain`) |
| `my_open_tasks()` | advisor tasks for you, with paste-ready prompts |
| `claim_my_task(taskId)` | the same as clicking Claim on the dashboard |

## Socket events

The contract between processes. Everything is Socket.IO on the server's port.

Client → server:

| Event | Payload | Sent by |
|---|---|---|
| `join` | `{ repoId, username, asConnector, token?, branch?, remote?, head?, base?, worktree? }` | everyone; `worktree` only in agent mode |
| `changes` | `{ changes: [...], branch?, head?, base?, upstream? }` | connector, on every change; `upstream` (agent mode) is what landed on the main checkout since the branch started: `{ head, base, commits, changes }` |
| `branch_contracts` | `{ branch, head, base, durability, merged, changes }` | connector, on commit/push/checkout |
| `pushed` | `{ head, branch?, base? }` | connector, team mode only; clears that participant's pending work (in agent mode work counts until it is merged, and a pushed branch is not merged) |
| `leave` | none | connector in agent mode, when `ahead up` stops it because its worktree was removed; the server forgets that agent at once instead of keeping it as offline |
| `claim_task` / `task_status` | `{ taskId }` / `{ taskId, status }` | dashboard, MCP (owner-only status) |
| `chat` | `{ username, text }` | dashboard |

Server → client: `state` (the full snapshot, on every change) and `rejected` (bad
`AHEAD_TOKEN`). A single client message may be up to 16 MB (Socket.IO's default is
1 MB, which one agent touching a few hundred files exceeds).

The snapshot:

```js
{
  repoId: "acme-shop",
  mode: "agents" | "team",
  devs: [{ devId, username, branch, worktree, online, lastSeen, changes: [...] }],
  trees: { "worktree-sso": ["sso"], ... },          // grouped by branch
  conflicts: [{ file, level: "hard" | "soft", between: [a, b], reason, horizon }],
  symbols: [{ username, file, name, kind, before, after }],     // agent mode: definitions being removed, renamed, re-signed
  crossfile: [{ username, file, name, owner, definedIn, ... }], // agent mode: new code elsewhere that uses one of them
  drift: [{ username, file, level, commits, hunks, excerpt }],  // agent mode: their changes vs what landed on main since they started
  tasks: [{ id, title, file, between, severity, prompt, promptFor, status, owner, ... }],
  registry: [...],                                   // contract changes (team mode)
  chat: [{ id, username, text, ts }],                 // last 100
  aiNotice: null | "why the AI layer is degraded"
}
```

## Identity

A participant's identity is its **name** within a room: the worktree name in agent
mode, the username you pass in team mode. A connector, a dashboard tab
(`?me=<name>`) and an MCP server with the same name are the same participant. Two
participants with the same name merge into one, so `ahead up` makes names unique.

## Where things are written

| What | Where |
|---|---|
| Server state (tasks, chat) | `.git/ahead-state.json` in agent mode; `.ahead-state.json` next to the server in team mode |
| `ahead up` logs | `.git/ahead-logs/<worktree>.log` |
| Hook mirror and local log | `~/.cache/ahead/` (`AHEAD_CACHE_DIR` / `XDG_CACHE_HOME` respected) |
| Hooks and MCP config | each agent's own config, only via `ahead init [--agent …]` (backup kept as `*.ahead-backup`): `~/.claude/settings.json`, `~/.cursor/hooks.json` + `mcp.json`, `~/.copilot/hooks/merge-ahead.json` + `mcp-config.json` + `copilot-instructions.md`, `~/.codex/hooks.json` + `config.toml` + `AGENTS.md` |
| Your working tree | nothing, ever |
