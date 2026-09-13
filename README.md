# Ahead

A live pre-push collaboration layer. See your teammates' *uncommitted* working-tree
changes and conflicts in real time — before anyone pushes, opens a PR, or says
"hey, are you touching auth.py right now?"

Plain git only makes changes visible after a commit + push. Ahead fills the gap
between the working tree (only you can see it) and GitHub (everyone sees it, but only
after push).

## Components

- **`server/`** — the sync + conflict service ("middle agent"). Holds live state per
  repo, streams it over WebSockets, detects conflicts, serves the dashboard.
  - `conflicts.js` — line-overlap heuristic, plus a semantic layer that asks Claude
    to judge overlap at the function/symbol level.
  - `advisor.js` — read-only advisor that turns a conflict into an owned task with a
    ready-to-paste prompt.
- **`connector/`** — a daemon each developer runs. Watches the git working tree,
  parses `git diff HEAD` into file + line-range hunks, streams them upstream, and
  detects pushes (which clear that dev's pending state).
- **`connector/mcp.js`** — an MCP server so a developer's *own* coding agent can
  read live team state. Read-only from Ahead's side.
- **`dashboard/`** — the live graph of who is touching which files, their diffs,
  the advisor's recommendations, and an alignment chat.

## Start and stop the whole system

Everything on one machine — sync server plus a connector per demo repo:

```bash
npm install        # first time only
npm start          # starts the server and every connector
```

It prints one dashboard URL per person:

```
http://localhost:4000/?repo=team-project&me=alice
http://localhost:4000/?repo=team-project&me=bob
http://localhost:4000/?repo=team-project&me=carol
```

To stop everything:

```bash
npm stop
```

`npm start` records each process id in `.ahead-pids`; `npm stop` reads that file
and stops only those processes, after confirming each pid still belongs to an
Ahead process (so a recycled pid is never killed). Logs land in `.ahead-logs/`
and survive a stop, which is where to look if something didn't come up.

If `npm start` says Ahead is already running but nothing is, the pid file is
stale — delete `.ahead-pids` and start again.

| Command | What it does |
|---|---|
| `npm start` | Server + all connectors, prints the dashboard URLs |
| `npm stop` | Stops everything `npm start` began |
| `npm run demo` | Recreates the throwaway demo repos in `/tmp/aheaddemo` |
| `npm run demo:contract` | **The contract guard end to end** — real git, real push, real hooks, ~1 minute |
| `npm test` | The offline end-to-end suite |
| `npm run loadtest -- 8 6` | Simulates 8 developers holding 6 files each |

`npm start` creates the demo repos automatically if they aren't there yet. To
point it at a different set: `bash scripts/start.sh /path/to/dir` — it starts one
connector per git repo it finds inside.

### Starting the pieces by hand

Useful when you want a connector on a real repo, or the server on another port:

```bash
npm run server                                                    # terminal 1
node connector/index.js /path/to/repo <your-name> <repoId>        # terminal 2
```

Stop either with Ctrl-C. Connector args: `<repoPath> <username> [repoId] [serverUrl]`
(defaults: cwd, `anon`, `default-repo`, `http://localhost:4000`).

Create a conflict to watch: `npm run demo` prints two `sed` commands that make
Alice and Bob edit `login()` and `check()` in the same file. Run them and the
conflict and its recommendation appear with no commit and no push.

## The advisor

When a conflict appears, the advisor emits a **task**: a title, who it's between, a
severity, and a prompt the assigned developer pastes into *their own* Claude Code.
Click **Claim** and the whole team sees "▸ alice is handling this."

The advisor is read-only by construction — `server/advisor.js` imports no git, no
fs-write, no `child_process`. It takes pipeline state in and returns a JSON object
of text. Ahead never edits files, runs git, or drives anyone's editor; the only
channel to a developer is a prompt a human chooses to copy.

Set `ANTHROPIC_API_KEY` (see `.env.example`) to enable semantic classification and
model-written tasks. Without a key everything still runs: conflicts fall back to the
line-overlap heuristic and tasks to a deterministic template, so the dashboard never
goes blank offline.

## The dashboard

A **people → files graph** on a white canvas. People on the left, the files
currently in flight on the right, and a line from each person to every file they
are touching. A file with two or more lines into it is a collision — neutral slate
when uncontested, amber on a soft overlap, red on a hard one.

- **Click a person** to isolate their work: their lines stay vivid, everyone else
  fades back. Click again to release.
- **Click a file** to see every toucher's actual diff, side by side.
- The repo (from its git remote) and the branches in play stay pinned in the header.
- Advisor recommendations dock along the bottom — conflicts first, then notes,
  oldest still-valid first. Filter with All / Mine / Conflicts / Notes, and drag
  the dock's top edge to resize it.

Designed for **3–10 developers**. Past that the graph gets dense; see
`SCENARIOS.md` §7 for measurements at 15 and 25 people.

## Test

```bash
npm test                      # the full suite
npm run loadtest -- 15 10     # 15 developers holding 10 files each
```

56 assertions, fully offline — the Anthropic call is stubbed by clearing the API
key. Covers conflict classification, the advisor task lifecycle (create → claim →
owner-only status → done), stable identity across reconnects, branch grouping and
merge-base horizons, shared-token auth, and the MCP tools driven over real stdio.

`SCENARIOS.md` is the checklist the whole system is built against — every layer,
with an honest status column (✅ asserted in the suite, 🟡 checked by hand,
⬜ known gap).

## Roadmap

1. ~~**Semantic conflicts (Claude API).**~~ **Done.** `detectAllSemantic()` in
   `server/conflicts.js` judges overlap at the symbol level and can promote a soft
   conflict to hard (you changed `login()`'s signature; your teammate renamed the
   function it calls) or clear it entirely. Cached by a hash of the two diffs and
   debounced, so keystrokes don't trigger requests. Falls back to the heuristic.

2. ~~**The Ahead advisor — recommendations as owned tasks.**~~ **Done.** See
   *The advisor* above. `server/advisor.js`, wired into the sync server with
   `claim_task` / `task_status`.

3. ~~**Agent-to-agent (MCP).**~~ **Done.** `connector/mcp.js` exposes the live team
   state to each developer's own coding agent, so it can check a teammate's
   in-progress work *before* generating code that collides with it, and pull its
   assigned task's prompt directly. Still read-only from Ahead's side: it reports
   state, never drives. See *Connect your own agent* below.

## Connect your own agent (roadmap 3)

The dashboard never reaches into anyone's editor — that boundary is the point.
The connection runs the other way: **your** agent pulls team state from **your**
machine's MCP server.

```bash
# once, from the repo you're working in
claude mcp add ahead -- node /path/to/ahead/connector/mcp.js <your-username> <repoId>
```

Your Claude Code then has five read-only tools: `get_teammate_changes`,
`whos_editing(file)`, `current_conflicts`, `my_open_tasks`, and `claim_my_task`
(the one write, and only the equivalent of you clicking Claim). Ask it
*"who else is editing auth.py?"* before it refactors, or *"pull my open Ahead
task"* to get the paste-ready prompt without touching the dashboard.

Each developer runs three things on their own machine, all identified by the same
username: the **connector** (pushes their diff up), the **MCP server** (pulls team
state down into their agent), and a **dashboard tab** (`?me=<username>`).

## Running it with a real team

`devId` is the username within a repo room, so pick distinct names. Then:

```bash
# on the machine hosting the server
export AHEAD_TOKEN=$(openssl rand -hex 16)   # required once it leaves localhost
export ANTHROPIC_API_KEY=sk-ant-...          # optional: semantic conflicts + written tasks
npm run server

# on each developer's machine
export AHEAD_TOKEN=<same token>
export AHEAD_SERVER=http://<host>:4000
node connector/index.js /path/to/their/clone <their-name> <repoId>
```

Everyone on the same `repoId` shares a room. The server groups them by branch and
says so on the dashboard, so "we're both on `main`" is visible rather than assumed.

Stopping a real deployment is per-machine: Ctrl-C each connector, and Ctrl-C the
server (or `npm stop` if you started it with `npm start`). Server state is in
memory, so stopping it clears every pending change, task and claim — developers'
own working trees are untouched, and connectors repopulate the picture within a
second of it coming back.

## Where this is going

`ROADMAP.md` is the product plan. Short version: the pre-push dashboard below is
being repositioned into an **agent coordination layer**. An agent can read your
repo; it cannot read your teammate's unmerged branch. Ahead closes that gap by
tracking which *contracts* are in flight across every branch and telling each
developer's agent before it writes code against a stale one.

The infrastructure here — server, connector, MCP, advisor, read-only boundary —
is what that product is built from. `ROADMAP.md` covers the phases, the risk
register (platform risk first), and the commercial plans.

## Running it on a server with your team

`DEPLOY.md` is the step-by-step runbook: provision a small VM, configure the
token and models, run the server under systemd, connect each developer's machine
and agent, and a scripted test session that exercises all four layers. Start
there for a real two-person test.

## Going to production

`PRODUCTION.md` is the gap analysis: what stands between this MVP and ten people
on one repo trusting it for a working day. It ranks the blockers (unbounded model
spend, state that evaporates on restart or a closed laptop, and an AI layer whose
failures are invisible), sequences them into four phases, and lists what is
deliberately out of scope so the read-only boundary survives the push to prod.

## Notes / limitations

- MVP holds state in memory; restart clears it (tasks included). Add Redis/SQLite.
- Auth is a single shared token (`AHEAD_TOKEN`), not per-user. Anyone with the
  token can claim as any username — fine for a trusted team, not for the public.
- Usernames are the identity. Two people picking the same name collide.
- The connector reads `git diff HEAD`, so it sees staged + unstaged tracked changes.
  Untracked new files aren't diffed yet (easy to add via `git status --porcelain`).