# CLAUDE.md for Merge Ahead

Context for Claude Code working in this repository. Read it before changing anything.

## What Merge Ahead is

A live, read-only radar for uncommitted work across git working trees. It lets
coding agents (and the people running them) see each other's in-progress changes
*before* those changes become commits that collide.

Two modes share one codebase:

- **Agent mode** (`ahead up`, the v0.1 headline). One developer runs several coding
  agents in parallel git worktrees on one machine. Merge Ahead watches every worktree and,
  through each agent's hooks (Claude Code, Grok Build, Copilot, Codex), tells an agent
  when another agent is changing the code it is about to edit, and asks the human when
  the edit overlaps their lines (where the agent can ask).
- **Team mode** (`ahead server` + `ahead connect`). Several developers, each on their
  own machine, against a shared server. Adds the **contract guard**: warning an agent
  when it is about to write code against a function, field or endpoint a teammate is
  changing on another branch. See `docs/team-mode.md`.

User-facing docs: `README.md`, `docs/agents.md`, `docs/example.md`,
`docs/how-it-works.md`, `docs/team-mode.md`. Design
history (why things are the way they are): `docs/design/`.

## The read-only boundary (a hard rule)

Merge Ahead **never acts on anyone's code**. It never writes to a working tree, never runs
a git command that writes, never sends commands to an editor or agent, and never
auto-applies anything.

- The server-side advisor (`server/advisor.js`) and contract extraction
  (`server/contracts.js`) receive state and return text. They import no `fs`, no
  `child_process`, no git. CI fails the build if they do, and the same check covers
  `hooks/evaluate.js`, which decides what a hook says.
- Connectors only run reading git commands (`diff`, `ls-files`, `rev-parse`,
  `worktree list`, `merge-base`, `branch --merged`, `config --get`).
- Hooks may return context for the agent, and at most "ask" (`permissionDecision` in
  Claude Code and Copilot, `permission` in Cursor), which hands the decision to a human.
  Never "deny", in any agent's format; never exit 2. Every error path exits 0 silently
  (Copilot denies the edit on any non-zero exit). Never "allow" in Copilot's format: it
  could skip the user's own approval. A
  coordination tool must never be why someone can't edit a file.
- Merge Ahead writes only to its own places: `.git/ahead-*` (agent mode state and logs),
  `~/.cache/ahead/` (hook mirror), and an agent's own config via `ahead init [--agent]`
  (Claude Code settings, `~/.cursor`, `~/.codex` including its `hooks.json`, `~/.copilot`; with a backup, and `--remove`).

If a change gives Merge Ahead the ability to act, stop. That is the agent's job, driven by
a human who chose to.

## Map

```
bin/ahead.js            CLI: up, init, demo, status, doctor, mcp, debug, connect, server
bin/setup.js            what `ahead init --agent` writes into each agent's config (pure)
server/
  index.js              Express + Socket.IO; state per repo room; broadcasts snapshots
  access.js             who may connect: loopback Host, same-origin (pure)
  conflicts.js          overlap heuristic (pure) + optional semantic layer (Claude API)
  hunks.js              line-range helpers: committed-file coordinates (pure)
  symbols.js            definitions a diff removes, renames or re-signs (pure)
  advisor.js            conflict -> task with a paste-ready prompt; advisories (read-only)
  contracts.js          branch diff -> contract changes (read-only)
  registry.js           contracts in flight, gate terms for the hook (pure)
  model.js              model defaults and per-model request shapes
  aiStatus.js           is the AI layer working; estimated spend
  store.js              JSON persistence of tasks/chat/metadata
  env.js                .env loader (must be the first import in index.js)
connector/
  index.js              per-worktree daemon: watch, diff, privacy, report, write mirror
  gitDiff.js            git reads + diff parsing, untracked files (pure)
  privacy.js            private paths, secret masking (pure)
  worktrees.js          worktree discovery and naming (read-only git)
  mirror.js             local mirror for the hooks (~/.cache/ahead)
  eventlog.js           local log of what the hooks said
  mcp.js                stdio MCP server for an agent (read-only viewer)
hooks/
  pre-edit.sh / .js     PreToolUse: shell gate, Node slow path
  evaluate.js           every check for one edit, as a verdict: none, note or ask (pure apart from reading the edited file and resolving symlinks)
  host.sh               which program started a Claude Code hook; silent if its own hooks answer
  overlap.js            agent-mode guard logic (pure apart from reading the edited file)
  session-start.sh/.js  SessionStart briefing
  crossfile.js          agent mode: an edit using code another agent re-signs elsewhere
  drift.js              agent mode: an edit on code that has changed on the main checkout
  post-edit.sh / .js    PostToolUse: hands over notes held for agents that can't read them before the edit
  pending.js            notes held between pre- and post-edit (in the mirror dir)
  agents.js             per-agent input/output adapters (Claude Code, Cursor, Copilot, Codex; pure)
  patch.js              apply_patch text -> Claude-shaped edits (pure)
  cursor/, copilot/, codex/  wrappers: set AHEAD_AGENT, call the shared scripts, always exit 0
dashboard/index.html    single-file UI, no build step
test/e2e.js             team mode, server, contracts, hooks, MCP (offline)
test/agent-mode.js      agent mode end to end with real worktrees (offline)
test/edge-cases.js      collision rules checked against git merge-file; hostile input (offline)
test/agents.js          agent adapters, `ahead init --agent`, mirror liveness (offline)
test/dashboard.js       dashboard edge cases in headless Chrome (needs Chrome)
scripts/                demos (demo-agents.sh is the main one), backtests, load test
```

## Data shapes (server, connector, dashboard and tests all depend on these)

```js
// A change, from the connector. patch is absent for private paths.
{ file, hunks: [{ start, end, oldStart, oldCount, newCount }], summary,
  patch?, untracked?, private?, binary? }

// A conflict, from server/conflicts.js
{ file, level: "hard" | "soft", between: [a, b], reason, horizon? }

// A task, from server/advisor.js
{ id, kind, key, title, description, file, between, severity, prompt, promptFor,
  status: "open" | "claimed" | "resolving" | "done" | "stale", owner, ownerName, createdAt }
```

`start`/`end` are working-tree lines; `oldStart`/`oldCount` are committed-file lines.
Compare across trees in committed-file coordinates (`server/hunks.js`).

Snapshot fields, socket events and the mirror format are documented in
`docs/how-it-works.md`. Additive fields are fine. When you change or remove a field,
update the server, connector, hooks, dashboard and every test that uses it in the same change.

Identity is the participant's **name** within a room: worktree name in agent mode,
username in team mode. A connector, dashboard tab (`?me=`) and MCP server with the
same name are one participant.

## Commands

```bash
npm install
npm test                    # all four suites, offline (~2 min). Must pass before any commit.
npm run test:agents         # agent mode only (test/agent-mode.js)
npm run test:agent-integrations  # agent adapters, ahead init --agent (test/agents.js)
npm run test:dashboard      # dashboard edge cases in headless Chrome (run after any dashboard change)
npm run demo                # realistic agent-mode demo in /tmp/ahead-demo
node bin/ahead.js up        # in any git repo with worktrees
```

Tests clear `ANTHROPIC_API_KEY` and use isolated state files, ports 4100-4108 and a
temporary `AHEAD_CACHE_DIR`. Keep it that way. Tests must never touch the real
`~/.cache/ahead`, `~/.claude` or `.ahead-state.json`.

## Releases and upkeep

Merge Ahead is published on npm as `mergeahead`, with a GitHub release per version.
[RELEASING.md](RELEASING.md) has where everything lives (including the GitHub and npm
settings that are not in git), the release steps and how to verify them, and a
checklist for coming back to the project after a while. At the start of a session
after a long gap, run that checklist before new work. When a release step, a setting or
a workflow changes, update RELEASING.md in the same change.

## Model calls

Optional (`ANTHROPIC_API_KEY`); everything degrades to deterministic behaviour
without it. Defaults live in `server/model.js`: `claude-haiku-5-5` for
high-frequency classification and extraction, `claude-opus-5-5` for the advisor.
Request shapes go through `requestShape()`, because thinking/effort parameters are
not portable across models (a mismatch is a silent 400 and a silent fallback). Check
current model IDs and API usage against Anthropic's docs before changing these.

## Conventions

- ESM, Node 20+, two-space indent. No TypeScript, no bundler, no build step.
- Pure modules stay pure (`gitDiff`, `privacy`, `worktrees`, `conflicts`' heuristic,
  `hunks`, `symbols`, `access`, `registry`, `overlap`, `evaluate`, `crossfile`, `hooks/agents`, `hooks/patch`, `bin/setup`). Side effects
  live in the `index.js` files and `bin/ahead.js`.
- A new agent is an adapter, not a fork: see "Adding an agent" in `docs/agents.md`.
- The pre-edit hook's common path must stay in shell and exit in a few milliseconds.
  The gate files must stay a superset of what the slow path can match (see
  `hooks/README.md`).
- Comments explain *why*. Many reference `docs/design/*` sections; keep those links valid.
- Never commit secrets or personal data. Example names are alice, bob, carol, or
  agent names like sso and billing.
