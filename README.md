<h1 align="center">Merge Ahead</h1>

<p align="center">
  <b>See collisions between your parallel coding agents before they're commits.</b><br>
  A live, read-only radar for git worktrees. Local, offline by default, MIT.
</p>

<p align="center">
  <a href="https://github.com/Ziad-Jreij/mergeahead/actions/workflows/test.yml"><img alt="tests" src="https://github.com/Ziad-Jreij/mergeahead/actions/workflows/test.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-blue.svg"></a>
  <img alt="Node 20+" src="https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg">
</p>

![Merge Ahead's dashboard: four agents, one hard collision on src/auth.py and one soft one on src/api.py](docs/images/dashboard.png)

You give three coding agents three tasks and put each in its own git worktree, so
they can't trip over each other's files. They can still trip over each other's
**code**. The agent adding SSO rewrites `login()`; the agent adding rate limiting
edits `login()` too. Each one is confident, neither knows the other exists, and you
find out at merge time — after both have spent their tokens on work that now has to
be untangled by hand.

**Merge Ahead closes that gap.** It watches the uncommitted work in every worktree and tells
an agent, *before* it edits, that another agent is already changing that code — and
asks you when the edit would overlap their lines.

- **Guard before every edit.** Another agent has changes in this file → your agent gets
  a short note with their diff. The edit overlaps their lines → the editor asks *you*
  (Claude Code; in Cursor, where the editor supports asking).
- **Briefing at session start.** A new agent starts knowing what the others are changing.
- **Live dashboard and terminal feed.** Which agent is changing which lines, every collision
  as it appears, and a ready-to-paste prompt for the agent that should adapt. Light and
  dark theme, usable from the keyboard.
- **An MCP tool** (`check_files`) so an agent can check its whole plan up front.

Merge Ahead never edits a file, never runs a git command that writes, and never drives an
agent. It reports; you and your agents decide.

## Quick start

Requirements: Node 20+ and git. The pre-edit guard runs in **Claude Code** and
**Cursor**; Codex and any other MCP-capable agent get the `check_files` tool; the
dashboard works with any agent. Details per agent: [docs/agents.md](docs/agents.md).

The command is `ahead` for short; `mergeahead` works too.

```bash
git clone https://github.com/Ziad-Jreij/mergeahead.git
cd mergeahead && npm install && npm link      # puts `ahead` on your PATH

cd ~/code/your-project
ahead init        # once, for Claude Code (undo: ahead init --remove)
ahead init --agent cursor   # or Cursor; --agent codex for Codex
ahead up          # leave this running
```

Then start your agents the usual way, one per worktree: `claude -w sso` in Claude
Code, parallel agents in Cursor, or `git worktree add` plus any agent.

```bash
claude -w sso          # each in its own terminal
claude -w ratelimit
claude -w discounts
```

`ahead up` finds every worktree of the repository — Claude Code's `.claude/worktrees/`,
Cursor's worktrees, sibling worktrees made with `git worktree add`, and the main
checkout — and picks up new ones as you create them. The dashboard is at the URL it prints.

**Try it without your own project:** `npm run demo` builds a small shop app with three
agents mid-task, two of them about to collide, and starts Merge Ahead on it.

## What it looks like

This is real output from `npm run demo`. Three agents are working on
[`acme-shop`](scripts/demo-agents.sh): `sso` is replacing password login with tokens,
`ratelimit` is throttling login attempts, `discounts` is adding discount codes.

**In the terminal running `ahead up`:**

```
+ main (main checkout)
+ discounts (.claude/worktrees/discounts)
+ ratelimit (.claude/worktrees/ratelimit)
+ sso (.claude/worktrees/sso)

Merge Ahead is watching 4 worktrees of acme-shop.
  Dashboard   http://localhost:4000/?repo=acme-shop
  Guard       asks you when an edit overlaps another agent's lines

● src/api.py  discounts ↔ ratelimit  same file, different lines
● src/auth.py  ratelimit ↔ sso  overlapping lines
```

**When `ratelimit` goes to edit `login()`,** Claude Code stops and asks you:

> Merge Ahead: agent "sso" has uncommitted changes in src/auth.py at lines 5–13, and this
> edit overlaps them. Allowing both means a merge conflict later.

**…and the agent itself is shown what `sso` did,** so it can adapt instead of guessing:

````
Merge Ahead — another agent is working in `src/auth.py` right now:

- Agent `sso` (branch `worktree-sso`) has uncommitted changes at lines 5–13 — and your edit overlaps those lines.
  Their change so far:
```diff
-def login(email: str, password: str) -> User | None:
-    user = users.find_by_email(email)
...
+def login(token: str) -> User | None:
+    """Log in with a single sign-on token instead of a password."""
+    claims = verify_sso_token(token)
```

Both edits landing means a merge conflict when these worktrees are merged. Keep out of
their lines if you can (build on their version of this code, or put your change
elsewhere), and tell the user about the overlap before continuing.
Merge Ahead is read-only and has changed nothing.
````

Click a file on the dashboard to see every agent's diff for it side by side:

![Both agents' diffs of src/auth.py side by side](docs/images/diff.png)

The full walkthrough, with every output, is in [docs/example.md](docs/example.md).

## How it works

```
 worktree: main        worktree: sso         worktree: ratelimit
 ┌──────────────┐      ┌──────────────┐      ┌──────────────┐
 │ connector    │      │ connector    │      │ connector    │   git diff + new files,
 └──────┬───────┘      └──────┬───────┘      └──────┬───────┘   on every save
        └─────────────────────┼─────────────────────┘
                              ▼
                 ┌──────────────────────────┐
                 │ ahead up (127.0.0.1)     │──▶ dashboard + terminal feed
                 │ who is changing what     │
                 └────────────┬─────────────┘
                              ▼  written to ~/.cache/ahead (one mirror per worktree)
        the agents' hooks read the mirror — no network, ~6 ms per edit
```

1. **One connector per worktree** runs `git diff HEAD` (plus untracked files) whenever
   files change, and reports file + line ranges.
2. **The server** (inside `ahead up`, bound to `127.0.0.1`) works out who overlaps whom
   and writes a small local mirror for each worktree.
3. **The hooks** read that mirror. The pre-edit check is a shell `grep` that exits in a
   few milliseconds when nobody else is in the file; Node starts only when there is
   something to say.

More detail, including the data shapes and socket events: [docs/how-it-works.md](docs/how-it-works.md).

## Works with

| | Dashboard + terminal | Session briefing + pre-edit guard | Asks you on an overlap | MCP `check_files` | Set up with |
|---|:-:|:-:|:-:|:-:|---|
| Claude Code | ✅ | ✅ | ✅ | ✅ | `ahead init` |
| Cursor | ✅ | ✅ | where Cursor enforces "ask"; otherwise both the agent and you are told | ✅ | `ahead init --agent cursor` |
| Codex CLI | ✅ | — (told to call `check_files`) | — | ✅ | `ahead init --agent codex` |
| Copilot, Windsurf, Gemini CLI, any MCP client | ✅ | — | — | ✅ | [docs/agents.md](docs/agents.md) |

Merge Ahead only reads git, so it doesn't care what created the worktrees (Claude Code,
Cursor, Conductor, plain `git worktree`). Each agent's setup, and what it can and can't
do there, is in [docs/agents.md](docs/agents.md).

## Configuration

| Setting | Default | What it does |
|---|---|---|
| `ahead up --port <n>` | `4000` | Port for the dashboard and connectors |
| `ahead up --guard ask\|warn\|off` | `ask` | `ask`: an overlapping edit asks you. `warn`: only tell the agent. `off`: no pre-edit guard. Also `AHEAD_GUARD`. |
| `ahead up --verbose` | off | Stream every connector's log to the terminal |
| `.aheadignore` (repo root) | built-in secret patterns | Extra gitignore-style paths whose content never leaves the connector (line ranges only) |
| `AHEAD_SHARE_PATCH=0` | shared | Share no diff content at all, for any file |
| `ANTHROPIC_API_KEY` | unset | Optional. Lets the server judge overlaps at the function level and write better advisor prompts. Everything works without it. |

The full list is in [.env.example](.env.example).

## Privacy and security

- **Agent mode is local.** The server listens on `127.0.0.1` only. It refuses requests
  from other web origins and DNS-rebinding attempts, so a web page you visit can't
  read your code from `localhost`.
- **Nothing leaves your machine** unless you set `ANTHROPIC_API_KEY`. Then two kinds of
  diff go to the Anthropic API: the diffs of *overlapping* files (to judge the overlap at
  the function level) and committed branch diffs (to spot changed functions and fields).
- **Secrets stay out of diffs.** Files like `.env`, `*.pem`, `id_rsa*` and `secrets/`
  (plus anything in `.aheadignore`) share line ranges only. Known token formats —
  Anthropic, OpenAI, AWS, GitHub, Slack, Stripe keys, private key blocks — are masked
  in everything else.
- **Nothing is written to your working tree.** State lives in `.git/ahead-state.json`,
  logs in `.git/ahead-logs/`, and the hooks' mirror in `~/.cache/ahead/`.

See [SECURITY.md](SECURITY.md) for the threat model and how to report a vulnerability.

## FAQ

**Git already tells me about conflicts. Why do I need this?**
Git tells you at merge time, after both agents have finished and spent their tokens.
Merge Ahead tells the agent while it can still choose a different approach — and often the
overlap isn't a textual conflict git would flag at all, just two agents rewriting the
same function in incompatible ways.

**Will it slow my agents down?**
The pre-edit hook is a shell `grep` over a small local file. When no other agent is in
the file being edited, it exits in a few milliseconds without starting Node.

**Will it block my agents?**
Never on its own. Same file, different lines → a note to the agent, once per session.
Overlapping lines → the editor asks you, and you decide. `--guard warn` turns the
question into a note. Merge Ahead never returns "deny" in any agent.

**Does it work with Cursor?**
Yes: `ahead init --agent cursor` installs Cursor hooks and the MCP server. Cursor's hook
format is less documented than Claude Code's, so the Cursor adapter reads every field
name seen in the wild; if your Cursor version behaves differently, `ahead debug on`
records exactly what it sends ([docs/agents.md](docs/agents.md#checking-what-your-agent-sends)).

**How do I remove it?**
Ctrl-C `ahead up`, and `ahead init --remove` (plus `--agent cursor` / `--agent codex`
if you set those up). Nothing else was installed.

## Team mode

Merge Ahead started as a tool for teams: each developer runs a connector on their own
machine against a shared server, and Merge Ahead warns an agent when it is about to write
code against a function, field or endpoint a teammate is changing on another branch
(the **contract guard**). It's all still here — see [docs/team-mode.md](docs/team-mode.md).

## Status and roadmap

v0.1 — agent mode is new; team mode is older and covered by the same test suite. The
direction is in [docs/design/plan.md](docs/design/plan.md): after the guard come
**task scopes** (each agent told which files it owns) and **session receipts** (what an
agent changed and what it didn't verify), so one person can supervise several agents
without reading every line.

## Contributing

Issues and pull requests are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md):
`npm test` runs every check offline, and there's one rule that is not negotiable —
**Merge Ahead never acts on your code.**

## License

[MIT](LICENSE)
