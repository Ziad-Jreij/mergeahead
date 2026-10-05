# CLAUDE.md — Ahead

This file is context for Claude Code. Read it fully before making changes.

> **Current direction (2026-10-05): read `PLAN.md` first.** It repositions Ahead
> as a "tech lead in the loop" (Plan → Scope → Guard → Receipt → Review) and
> sets the next build step. Parts of this file below are stale; PLAN.md §7 lists
> what.

## What this project is

Ahead is a **live pre-push collaboration layer** for git teams. It makes each
developer's *uncommitted* working-tree changes visible to teammates in real time —
before any commit, push, or pull request. It fills the gap between the working tree
(only you can see it) and GitHub (everyone sees it, but only after a push).

The point: two people on the same branch/pipeline can see "you're both editing
`auth.py` right now" the moment it happens, instead of discovering it at merge time.

## The Ahead advisor (the defining feature — read this carefully)

Ahead has an AI **advisor** that watches the whole pipeline and every developer's live
state. Its one job is to produce **recommendations as tasks** when it sees a change that
will collide with a teammate. It is an *advisor, not an actor*:

- It has a full read-only picture of the pipeline (all devs' changes + conflicts).
- When it detects a collision, it emits a task: a title, who it's between, a severity,
  and a **ready-to-paste prompt** the assigned developer can drop into their OWN Claude
  Code to do the fix.
- A developer clicks "Claim" on a task → the whole team sees "Alice is handling this."
- The fix happens **locally, in that developer's own Claude Code** — a separate process
  on their machine. Ahead never edits files, never runs git, never sends commands to
  anyone's editor. The human pastes the prompt if and when they choose to.

**This read-only boundary is a hard architectural rule, not a preference.** The
server-side advisor must be built so it *cannot* act: it receives pipeline state as
input and returns text (a task). It is given no file-writing or git tools. The only
thing that acts is the developer's own Claude Code, driven by a human who chose to paste
the prompt. That human-in-the-loop step is simultaneously the safety boundary and the
"someone owns this now" signal. Do not build an advisor that tries to resolve conflicts
itself, connects to developers' editors, or auto-applies anything.

## Architecture

Each developer runs their own processes, all identified by the same username. Note
the arrow directions: Ahead only ever receives from a machine, or is pulled from by
it. Nothing points from Ahead into an editor.

```
Dev A machine                          Dev B machine
┌───────────────────┐                  ┌───────────────────┐
│ connector daemon  │                  │ connector daemon  │
│ watches git tree  │                  │ watches git tree  │
│ parses git diff   │                  │ parses git diff   │
├───────────────────┤                  ├───────────────────┤
│ connector/mcp.js  │◄─ stdio ─ A's    │ connector/mcp.js  │◄─ B's own
│ (MCP, read-only)  │   own agent      │ (MCP, read-only)  │   agent pulls
└─────────┬─────────┘                  └─────────┬─────────┘
          │ socket.io (changes/pushed)           │
          └──────────────┬───────────────────────┘
                         ▼
              ┌────────────────────────┐
              │  sync server (server/) │  ← "the middle agent"
              │  live state per repo   │
              │  conflict detection    │
              │  serves dashboard      │
              └───────────┬────────────┘
                          │ socket.io (state) + static HTML
                          ▼
              ┌────────────────────────┐
              │ dashboard (browser)    │  ← one tab per person
              │ canvas · chips · dock  │
              └────────────────────────┘
```

- **`server/index.js`** — Express + Socket.IO server. Keeps `state` (a `Map` keyed by
  `repoId`) of each dev's pending changes, metadata, and chat. On every update it
  recomputes conflicts and broadcasts a full `snapshot` to the repo's room. Also serves
  the `dashboard/` folder as static files, so the dashboard and websocket share one
  origin (port 4000).
- **`server/conflicts.js`** — pure functions. `detectAll(pendingByDev)` produces all
  pairwise conflicts. `classifyPair()` is the **seam where the AI mediator goes** (see
  Roadmap). Current logic is heuristic: overlapping line ranges in the same file = hard,
  same file different ranges = soft, different files = none.
- **`connector/index.js`** — the per-developer daemon. Connects to the server as a
  connector, joins a repo room, watches the repo with chokidar, and on any file event
  (400ms debounced) runs the git parser and emits `changes`. Detects new HEAD + pushed
  state and emits `pushed`.
- **`connector/gitDiff.js`** — pure git helpers. `getPendingChanges(repoPath)` runs
  `git diff HEAD --unified=0` and parses hunk headers into `{file, hunks:[{start,end}]}`
  plus the `patch` text. `getHead()`, `getBranch()`, `getRemoteUrl()` and `isPushed()`
  support push detection and the same-tree check.
- **`connector/mcp.js`** — the developer's own agent's read-only window onto the team
  (roadmap 3). Standalone stdio MCP server; joins as a viewer under the same username.
- **`dashboard/index.html`** — single-file frontend (no build step). A white canvas of
  per-developer blocks, changed-file chips stacked above each (green / amber / red by
  conflict level), repo+branch pinned in the header, and the advisor's recommendations
  docked at the bottom, oldest still-valid first. Reads `?repo=`, `?me=`, `?token=`.
- **`test-e2e.js`** — headless test. Boots the server on ports 4100/4102/4103 and
  covers conflict classification, the task lifecycle, stable identity across
  reconnects, branch grouping, token auth, and the MCP tools over real stdio.

## Data shapes (keep these stable — server, connector, dashboard all depend on them)

```js
// A single file's pending change, produced by the connector.
// `patch` is the unified diff text (capped at 6000 chars); the semantic
// classifier and the advisor read it, the dashboard ignores it.
{ file: "src/auth.py", hunks: [{ start: 10, end: 20 }], summary: "1 hunk(s) changed",
  patch: "@@ -10,0 +10,2 @@\n+…" }

// A contract change, produced by server/contracts.js from a BRANCH diff
// (merge-base..HEAD with context), not from the working tree. This is the
// central data shape of the agent coordination layer - see ROADMAP.md.
{
  symbol: "Session.user",        // the name another file would reference
  kind: "removed",               // added | removed | renamed | signature_changed
                                 // | type_changed | behaviour_changed
  file: "auth/session.py",
  before: "user: User",          // null when newly added
  after: null,                   // null when removed
  replacement: "Session.user_id",// set when something took its place
  breaking: true,                // would existing callers now be wrong?
  confidence: "high",            // high | medium | low - heuristic is always low
  note: "Session.user replaced by user_id: str; look up the user by id."
}

// A conflict, produced by server/conflicts.js:
{ file: "src/auth.py", level: "hard" | "soft", between: [devIdA, devIdB], reason: "…" }

// A task, produced by the advisor (server/advisor.js) from a conflict:
{
  id: "task_abc123",
  title: "Reconcile login() change with Yara's edit",
  file: "src/auth.py",
  between: [devIdA, devIdB],
  severity: "hard" | "soft",
  prompt: "…ready-to-paste prompt for the owner's own Claude Code…",
  status: "open" | "claimed" | "resolving" | "done",
  owner: null,            // devId (= username) of the claimer, once claimed
  ownerName: null,        // username of the claimer, for display
  createdAt: 1712345678
}

// The snapshot broadcast to dashboards (server/index.js -> snapshot()):
{
  repoId: "team-project",
  devs: [ { devId, username, branch, remote, online, lastSeen, pushedHead,
            changes: [...] } ],
  trees: { "main": ["alice","bob"], "feature/api": ["carol"] },  // grouped by branch
  sameTree: true,          // false when the team has drifted onto several branches
  registry: [ ...contract change + { username, branch, durability } ],  // in flight
  conflicts: [ ...conflict ],
  tasks: [ ...task ],
  chat: [ { devId, username, text, ts } ]
}
```

Task lifecycle: the advisor creates a task `open` when a conflict appears. A dev claims
it → `claimed` + owner set. Owner marks it `resolving` when they start (optional). When
the underlying conflict disappears from the diff (they reconciled it), the server flips
the task to `done` and stops surfacing it. Don't create a duplicate task for a conflict
that already has an open/claimed task — key tasks by `file` + sorted `between` so one
conflict maps to at most one live task.

`devId` is the developer's **username** within a repo room — stable across
reconnects, and deliberately shared by that developer's three processes: the
connector daemon, their dashboard tab (`?me=<username>`), and their MCP server
(`connector/mcp.js`). That is what makes "my tasks" and task ownership meaningful.
It was the connector's socket id before; ownership is now compared by username.
Pick distinct usernames per team — a collision merges two people.

## Socket.IO events (the contract between processes)

Client → server:
- `join { repoId, username, asConnector, token?, branch?, remote? }` — join a repo
  room. `asConnector:true` registers a working tree; `false` is a read-only viewer
  (dashboard tab or MCP server). `username` becomes the `devId`. If the server has
  `AHEAD_TOKEN` set, a mismatched `token` gets a `rejected` event instead.
- `changes { changes: [...], branch? }` — connector reports its working-tree diff.
- `branch_contracts { branch, head, base, durability, merged, changes }` — the
  connector reports what its BRANCH changes about the public contract. Fires on
  commit, push, checkout and reconnect — never on a keystroke. `changes` is the
  merge-base..HEAD diff (durable work, unlike `changes` above), `durability` is
  `pushed` or `committed`, and `merged` lists that developer's branches already
  in the trunk so the server can drop their registry entries. This is the event
  the agent coordination layer runs on.
- `pushed { head, branch? }` — connector reports a push; clears that dev's pending.
- `chat { username, text }` — alignment message.
- `claim_task { taskId }` — a dashboard viewer claims a recommendation task. Server sets
  the task's owner to that socket's identity, status → `claimed`, and broadcasts.
- `task_status { taskId, status }` — owner updates their task (`resolving`/`done`).
  Only the owner may change it; server ignores the event otherwise.

Server → client:
- `state <snapshot>` — full state, sent on every change (not deltas — simple + fine
  for MVP scale).
- `rejected { reason }` — the join was refused (bad `AHEAD_TOKEN`).

Note: dashboard viewers need a stable identity to own tasks. For MVP, use the `?me=`
username from the dashboard URL as the owner label (`ownerName`), and the socket id as
`owner`. If a viewer reconnects, they can re-claim; don't over-engineer identity yet.

## How to run (verify it works before changing anything)

```bash
npm install
npm run server            # starts on http://localhost:4000

# In two more terminals, each pointed at a git repo (can be two clones of one repo):
node connector/index.js /path/to/repoA alice team-project
node connector/index.js /path/to/repoB bob   team-project

# Open one browser tab per person:
#   http://localhost:4000/?repo=team-project&me=alice
#   http://localhost:4000/?repo=team-project&me=bob
```

Connector args (positional): `<repoPath> <username> [repoId] [serverUrl]`.
Defaults: cwd, `anon`, `default-repo`, `http://localhost:4000`.

Smoke test end to end:
```bash
node test-e2e.js          # should print "✓ all cases passed"
```

To see it live with no second machine: `git init` two throwaway repos in /tmp, run a
connector on each, edit a file in one, watch it appear on the dashboard.

## Environment / requirements

- Node 18+ (developed on Node 22, ESM — note `"type": "module"` in package.json; use
  `import`, not `require`).
- `git` must be on PATH; connectors shell out to it via `child_process.execFile`.
- Dependencies: `express`, `socket.io`, `socket.io-client`, `chokidar`. All already in
  package.json — just `npm install`.
- No build step, no framework, no TypeScript. Keep it that way unless there's a reason.

## Known limitations (all are intended MVP cuts, not bugs)

1. **In-memory state** — server restart wipes everything. First persistence target:
   swap the `state` Map for SQLite (better-sqlite3) or Redis.
2. **Heuristic conflicts without an API key** — Roadmap 1 and 2 are now built, but
   both degrade to offline behaviour when `ANTHROPIC_API_KEY` is unset: conflicts
   fall back to line-overlap only, and tasks to a deterministic template.
3. **Untracked files not diffed** — `git diff HEAD` skips new untracked files. To
   include them, add `git status --porcelain` in `gitDiff.js` and synthesize a hunk
   covering the whole file.
4. **Single shared token** — set `AHEAD_TOKEN` on the server and every connector;
   a bad token gets a `rejected` event. It is one team-wide secret, not per-user
   auth: anyone holding it can join as any username.
5. **Full-snapshot broadcasts** — every change sends the whole state. Fine for a small
   team; move to deltas if rooms get large.

## Roadmap — the features that complete the vision

These are the reason the code is structured the way it is. Implement in this order.
Step 1 is the semantic layer; step 2 is the advisor that turns it into owned tasks (the
defining feature); step 3 is the agent-to-agent piece.

**Status: steps 1, 2 and 3 are all built.** The specs below are kept as the description of
what they must do — read them before changing either. Step 3 is still open.
Implementation notes for what shipped:
- Semantic classification lives in `detectAllSemantic()` in `server/conflicts.js`.
  `classifyPair()` / `detectAll()` were kept pure and synchronous as the always-
  available heuristic and fallback, and the server broadcasts their result
  immediately before the model pass refines it — the dashboard never waits on the API.
- The connector now ships an additional `patch` field per change (the unified diff
  text, capped at 6000 chars) because symbol-level judgement needs more than line
  numbers. The field is additive; the dashboard ignores it.
- Model calls use `claude-opus-5` with adaptive thinking and
  `output_config.format` JSON-schema structured output. Override with `AHEAD_MODEL`.

### 1. Semantic conflict detection via the Claude API
Replace the body of `classifyPair()` in `server/conflicts.js`. Instead of comparing raw
line ranges, send both devs' diffs for the shared file to the Anthropic API and ask it
to classify overlap at the function/symbol level and return a one-line reason. Keep the
return shape `{ file, level, reason, between }` identical so the dashboard needs no
changes. Notes:
- Use the `@anthropic-ai/sdk` npm package; read the key from `process.env.ANTHROPIC_API_KEY`.
- Debounce/cache: only call the model when the shared-file diffs actually change, and
  cache by a hash of the two diffs — otherwise every keystroke triggers a request.
- Fall back to the existing heuristic if the API call fails, so the dashboard never
  goes blank on a network error.
- **Before writing any Anthropic API code, check current model names, SDK usage, and
  pricing** — don't rely on memory for these; verify against current Anthropic docs.

### 2. The Ahead advisor — recommendations as owned tasks (defining feature)
New module `server/advisor.js`, wired into the sync server. This is the read-only
advisor described at the top of this file. Build it exactly to that boundary.

**Input → output.** `proposeTask(pipelineState, conflict)` receives the full current
pipeline picture (all devs' changes + this specific conflict) and returns a task object
(shape above): a human title, the two people involved, severity, and a **ready-to-paste
prompt** for the owner's own Claude Code. It returns *only data* — it has no tools, no
file access, no git access. It cannot act, by construction.

**The paste-ready prompt** is the product. It should be self-contained: name the file,
summarize both devs' changes, state what needs reconciling, and instruct the reader's
own Claude Code to make the fix locally and explain what it did. Example shape:
"You and Yara both edited `src/auth.py`. You changed `login()` to add a strict flag;
Yara renamed `check()` to `verify()`. Reconcile these in your working tree so both
intents survive, then summarize the merge." The developer pastes this into *their* Claude
Code — Ahead never sends it anywhere.

**Wiring & lifecycle** (in `server/index.js`):
- When `detectAll()` produces a conflict with no existing open/claimed task (keyed by
  `file` + sorted `between`), call the advisor and add the returned task to
  `repo.tasks`. Debounce/cache like step 1 — don't regenerate a task on every keystroke.
- Handle `claim_task` and `task_status` events (see contract above). Enforce that only
  the owner can change status.
- When a conflict disappears from `detectAll()`, flip its task to `done` and stop
  surfacing it.
- Advisor failure must be non-fatal: if the API call throws, fall back to a minimal
  task built from the heuristic conflict (title + generic prompt) so the flow still
  works offline. Never let a failed advisor call block the `state` broadcast.

**Hard constraints — do not cross these:**
- The advisor module imports no git, no fs-write, no child_process. Give it state in,
  get a task out. If you find yourself giving it the ability to act, stop — that's the
  developer's own Claude Code's job, not Ahead's.
- Ahead never connects to, drives, or sends commands to any developer's editor or agent.
  The only channel to a developer is the task + prompt shown on the dashboard, which a
  human chooses to use.

**Dashboard.** Add a Tasks column (or fold into Conflicts): each task renders as a card
with its title, the two names, severity, a "Claim" button, and a "Copy prompt" button.
Once claimed, show "▸ {ownerName} is handling this" and the status. This is the
"someone owns this now" signal for the whole team.

Update `test-e2e.js`: assert that a conflict produces a task, that `claim_task` sets the
owner and flips status, that a non-owner's `task_status` is ignored, and that clearing
the conflict marks the task done. Stub the Anthropic call in the test so it runs offline.

### 3. Connector as an MCP server (agent-to-agent) — BUILT
Shipped as `connector/mcp.js`, a standalone stdio MCP server rather than a port
opened by the daemon: Claude Code spawns MCP servers over stdio, so a separate
entry point is what an agent can actually register, and it avoids a port per
developer. It joins the same room as a viewer under the same username, so
`my_open_tasks()` means that developer's tasks. Tools: `get_teammate_changes`,
`whos_editing`, `current_conflicts`, `my_open_tasks`, plus `claim_my_task` — the
only mutating one, and only the equivalent of the human clicking Claim.

Original spec: Let each connector also expose an MCP server so the developer's own coding agent (Claude
Code, Cursor, etc.) can query live teammate state. Suggested tools:
- `get_teammate_changes()` → returns the current snapshot's `devs[]` minus self.
- `whos_editing(file)` → returns usernames with pending hunks in that file.
- `current_conflicts()` → returns the snapshot's `conflicts[]`.
- `my_open_tasks()` → returns tasks owned by this developer, so their agent can pull the
  paste-ready prompt directly instead of copy-paste.
The connector already holds (or can request) this state from the server, so these tools
are thin wrappers over the `state` event. Use the MCP TypeScript/JS SDK. This is what
lets an agent avoid generating code that collides with a teammate's in-progress work.
Note this is still read-only from Ahead's side: these tools *report* state to the
developer's agent; they never let Ahead drive that agent.

## Conventions

- ESM everywhere. Two-space indent. No TypeScript, no bundler.
- Keep `conflicts.js` and `gitDiff.js` as pure, side-effect-free modules — they're the
  testable core. Side effects (sockets, watchers, git shell-outs' orchestration) live in
  the `index.js` files.
- When you change a data shape, update all three consumers (server, connector,
  dashboard) and `test-e2e.js` in the same change.
- Run `node test-e2e.js` after any change to the server or conflict logic.