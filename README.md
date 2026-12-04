<h1 align="center">Merge Ahead</h1>

<p align="center">
  <b>Catch overlapping edits and cross-file breaks between parallel coding agents, before they commit.</b><br>
  A live, read-only radar for git worktrees. No locks, nothing for the agents to declare.<br>
  Works with Claude Code, Cursor (now Grok Build), GitHub Copilot, Codex and any MCP agent.
</p>

<p align="center">
  <a href="https://github.com/Ziad-Jreij/mergeahead/actions/workflows/test.yml"><img alt="tests" src="https://github.com/Ziad-Jreij/mergeahead/actions/workflows/test.yml/badge.svg"></a>
  <a href="https://www.npmjs.com/package/mergeahead"><img alt="npm" src="https://img.shields.io/npm/v/mergeahead.svg"></a>
  <a href="LICENSE"><img alt="Apache 2.0 license" src="https://img.shields.io/badge/license-Apache--2.0-blue.svg"></a>
  <img alt="Node 20+" src="https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg">
</p>

Merge Ahead is a free, open-source (Apache 2.0) command-line tool for developers who run several
AI coding agents at once. While Claude Code, Cursor, Copilot or Codex agents work in separate git
worktrees, it warns each agent when another is changing the same code, so merge conflicts
are caught before anything is committed.

![Three agents in separate worktrees. Two edit login() and the overlap is marked before either commits; one calls login() from another file and is warned; after one branch is merged, the other is shown to be behind main.](docs/images/demo.gif)

## Why

Giving each coding agent its own git worktree keeps their files apart, but not their
code. The agent adding single sign-on rewrites `login()`. The agent adding rate
limiting edits `login()` as well. Neither knows about the other, both finish
confidently, and you find the conflict at merge time, after both have spent their
tokens on work that now has to be untangled by hand.

Merge Ahead watches every worktree's work in progress, committed or not, until it is
merged. Before an agent edits
code that another agent is already changing, it shows that agent the other diff. When
the two edits would conflict, it asks you first.

## Features

- **A check before every edit.** If another agent has changed the same file, your agent
  receives their diff. If the edit would conflict with their lines, your editor asks
  you before it goes ahead.
- **A warning when the main branch moves.** After you merge one agent's work, any other
  agent changing the same code is told before its next edit there, and the dashboard
  offers it a prompt to rebase while the conflict is still small.
- **Breaks git cannot see.** When an agent writes a call to a function that another
  agent is renaming or re-signing in a different file, it is shown the new signature,
  and the dashboard flags the call. Git would merge both files without a conflict; the
  code would fail when it runs.
- **A briefing at the start of each session.** A new agent starts out knowing what the
  others are working on.
- **A live dashboard.** Every agent, every file in progress, the exact lines each one
  changed, and a ready-to-paste prompt for the agent that should adapt. It follows your
  system's light or dark theme.
- **An MCP tool for planning.** `check_files` lets an agent check its whole plan before
  it starts.
- **Read-only by design.** Merge Ahead never edits a file, never runs a git command that
  writes, and never controls an agent. It reports, and you decide.

## Quick start

You need Node 20 or later and git, on Linux or macOS (on Windows, use WSL).

```bash
npx mergeahead demo           # try it on a sample project, nothing installed
npm install -g mergeahead     # then install it
```

Then, once, connect your coding agent:

```bash
ahead init                    # Claude Code
ahead init --agent cursor     # Cursor, now Grok Build
ahead init --agent copilot    # GitHub Copilot (CLI and the VS Code Agents window)
ahead init --agent codex      # Codex (then /hooks in Codex to trust them)
```

In your project, start Merge Ahead and leave it running while your agents work:

```bash
cd ~/code/your-project
ahead up
ahead doctor      # in another terminal: checks the setup and says what is missing
```

For a one-off look without `ahead up` running, `ahead status` prints every collision,
cross-file use and agent behind main, and exits 1 when something will conflict, so it
also works in a script or a CI step (`ahead status --json` for the details).

Start your agents the way you normally do, each in its own worktree: `claude -w sso`
in Claude Code, parallel agents in Cursor or the VS Code Agents window, or
`git worktree add` with any agent.
`ahead up` finds every worktree of the repository, including ones created while it
runs, and prints the address of the dashboard.

The command is `ahead`; `mergeahead` works too. `ahead init --remove` undoes the
setup, with the same `--agent` you installed with.

## What your agents see

The output below comes from `ahead demo`. Three agents work on a small shop:
`sso` replaces password login with tokens, `ratelimit` throttles login attempts, and
`discounts` adds discount codes.

**The terminal running `ahead up`:**

```
Merge Ahead is watching 4 worktrees of acme-shop.
  Dashboard   http://localhost:4000/?repo=acme-shop
  Guard       asks you when an edit overlaps another agent's lines

● src/auth.py  ratelimit ↔ sso  overlapping lines
● src/api.py  discounts ↔ ratelimit  same file, different lines
```

**When `ratelimit` goes to edit `login()`, Claude Code pauses and asks you:**

> Merge Ahead: agent "sso" has changes in progress in src/auth.py at lines 5–13, and this
> edit overlaps them. If both land, git will report a merge conflict.

**At the same moment, the agent is shown what `sso` changed,** so it can adapt instead
of guessing:

````
Merge Ahead: another agent is working in `src/auth.py` right now.

- Agent `sso` (branch `worktree-sso`) has changes in progress at lines 5–13, and your edit overlaps those lines.
  Their change so far:
```diff
-def login(email: str, password: str) -> User | None:
-    user = users.find_by_email(email)
...
+def login(token: str) -> User | None:
+    """Log in with a single sign-on token instead of a password."""
+    claims = verify_sso_token(token)
```
````

**When `ratelimit` edits the call to `login()` in `api.py`, a different file,** it learns
that `sso` is changing that function:

```
Merge Ahead: this edit uses code that another agent is changing in a different file.

- `login` in `src/auth.py`: agent `sso` (branch `worktree-sso`) changed its signature, not merged yet.
    before: def login(email: str, password: str) -> User | None:
    after:  def login(token: str) -> User | None:
```

Click a file on the dashboard to compare every agent's changes to it:

![Both agents' changes to src/auth.py, with line numbers](docs/images/diff.png)

The complete walkthrough, with every output, is in [docs/example.md](docs/example.md).

## How it works

```
 worktree: main        worktree: sso         worktree: ratelimit
 ┌──────────────┐      ┌──────────────┐      ┌──────────────┐
 │ connector    │      │ connector    │      │ connector    │   git diff and new files,
 └──────┬───────┘      └──────┬───────┘      └──────┬───────┘   on every save
        └─────────────────────┼─────────────────────┘
                              ▼
                 ┌──────────────────────────┐
                 │ ahead up (127.0.0.1)     │──▶ dashboard and terminal feed
                 │ who is changing what     │
                 └────────────┬─────────────┘
                              ▼  a small mirror per worktree in ~/.cache/ahead
            each agent's hooks read it: no network, a few milliseconds per edit
```

1. **One connector per worktree** compares the worktree with the point where its branch
   left the main checkout, whenever files change or the agent commits, and reports which
   lines changed. Committed work stays visible until it is merged.
2. **The server** inside `ahead up` listens on `127.0.0.1` only. It works out which
   changes would conflict, using the same rules git uses when it merges, and keeps a
   small local file per worktree up to date.
3. **The hooks** read that file, so the check before an edit needs no network and, when
   no other agent is in the file, does not start Node. What counts as a conflict follows
   git's own merge rules, checked against `git merge-file` on 395 pairs of edits in the
   test suite.

Data shapes, socket events and design notes: [docs/how-it-works.md](docs/how-it-works.md).

## Supported agents

| Agent | Dashboard | Check before each edit | Asks you on a conflict | `check_files` tool | Setup |
|---|:-:|:-:|:-:|:-:|---|
| Claude Code | ✅ | ✅ | ✅ | ✅ | `ahead init` |
| Cursor, now Grok Build | ✅ | ✅ | not enforced yet by Grok Build | ✅ | `ahead init --agent cursor` |
| GitHub Copilot (CLI, VS Code Agents window) | ✅ | ✅ | ✅ | ✅ | `ahead init --agent copilot` |
| Codex | ✅ | ✅ | a notice (Codex hooks cannot ask yet) | ✅ | `ahead init --agent codex` |
| Devin Desktop (formerly Windsurf), Antigravity CLI, any MCP client | ✅ | through its instructions | | ✅ | [docs/agents.md](docs/agents.md#other-agents) |

Merge Ahead only reads git, so it works whatever created the worktrees: Claude Code,
Cursor, the VS Code Agents window, Conductor or plain `git worktree`. What each agent can and cannot do is
described in [docs/agents.md](docs/agents.md).

## How it compares

| Tool | How it works | Before an agent edits | Cross-file breaks |
|---|---|---|---|
| **Merge Ahead** | Reads every worktree's changes, committed or not, until they are merged | Compares lines: a note when another agent changed the same file, a question for you when the lines overlap, and the other agent's diff either way | Flagged |
| **Worktree managers** (Conductor, Claude Squad, Vibe Kanban, Nimbalyst) | Create and run agents in separate worktrees | No check; conflicts appear when you merge | Not flagged |
| **[clash](https://github.com/clash-sh/clash)** | Checks the other worktrees before each edit in Claude Code, and simulates merges of their committed branches | Asks whenever another worktree has uncommitted changes to the file | Not flagged |
| **[foremerge](https://github.com/naw103/foremerge)** | Agents announce what they are about to change through MCP, before they start | Depends on each agent announcing its work | Flagged when both agents announced the code they touch |
| **[mcp_agent_mail](https://github.com/Dicklesworthstone/mcp_agent_mail_rust)** | Agents reserve files through MCP before they edit them | Depends on each agent reserving its files | Not flagged |

Merge Ahead runs alongside any worktree manager. Like clash, it sees work that is
committed on a branch but not merged yet, and notices when the main branch has moved
under an agent. Unlike the MCP tools, it reads the changes agents actually make, so an
agent that skips a step is still covered.

## Configuration

| Setting | Default | Effect |
|---|---|---|
| `ahead up --port <n>` | `4000` | Port for the dashboard and connectors |
| `ahead up --guard ask\|warn\|off` | `ask` | `ask`: a conflicting edit asks you. `warn`: only tell the agent. `off`: no check before edits. Also `AHEAD_GUARD`. |
| `ahead up --verbose` | off | Show the server's and every connector's log |
| `.aheadignore` in the repository | built-in secret patterns | Extra paths, in gitignore syntax, whose content never leaves the connector |
| `AHEAD_SHARE_PATCH=0` | shared | Share line ranges only, never diff content |
| `ANTHROPIC_API_KEY` | unset | Optional. Lets the server judge overlaps at the function level and write better prompts. Everything works without it. |

Every setting is listed in [.env.example](.env.example).

## Privacy and security

- **Local by default.** The server listens on `127.0.0.1` only. It refuses requests from
  other web pages and DNS rebinding attempts, so a site you visit cannot read your code
  through `localhost`.
- **Nothing leaves your machine** unless you set `ANTHROPIC_API_KEY`. In that case the
  diffs of overlapping files, and committed branch diffs, are sent to the Anthropic API.
- **Secrets stay out of shared diffs.** Files such as `.env`, `*.pem`, `id_rsa*` and
  `secrets/`, plus anything in `.aheadignore`, share line ranges only. Known token
  formats (Anthropic, OpenAI, AWS, GitHub, Slack, Stripe keys and private key blocks)
  are masked everywhere else.
- **Your working tree is never written to.** State lives in `.git/ahead-state.json`,
  logs in `.git/ahead-logs/`, and the hooks' data in `~/.cache/ahead/`.

The threat model and how to report a vulnerability are in [SECURITY.md](SECURITY.md).

## FAQ

**How do I run several Claude Code agents in parallel without merge conflicts?**
Give each agent its own worktree (`claude -w <name>`) and run `ahead up` in the
repository. Each agent is warned before it edits code another agent is changing, and you
are asked when two edits would conflict.

**Do git worktrees prevent merge conflicts?**
No. Worktrees keep each agent's files apart while they work, but two branches that change
the same lines still conflict when you merge them. Merge Ahead shows that overlap while
the agents are still working.

**Git already reports conflicts. Why use this?**
Git reports them at merge time, after both agents have finished and spent their tokens.
Merge Ahead tells the agent while it can still choose a different approach. It also
catches what git never reports: one agent changing a function's signature while another
writes a call to it in a different file. Both files merge cleanly and the code breaks.

**Do my agents have to cooperate?**
No. Merge Ahead reads each worktree's real changes. Agents don't declare their plans or
take locks, so an agent that forgets a step is still covered.

**Will it slow my agents down?**
No. The check before each edit takes about 2 ms when Merge Ahead is not running and
about 10 ms when it is (measured on Linux), and needs no network.

**Will it block my agents?**
It never blocks an edit on its own. Changes elsewhere in the same file produce a note
for the agent, once per session. A conflicting edit asks you, and you decide.
`--guard warn` turns that question into a note.

**Does it work with Cursor, now Grok Build?**
Yes. `ahead init --agent cursor` installs its hooks and the MCP server; Grok Build still
reads `~/.cursor`. Grok Build does not enforce a hook's "ask" yet, so an overlapping
edit goes ahead, but the agent is briefed and can check files first
([docs/agents.md](docs/agents.md#cursor-now-grok-build)).

**Does it work with GitHub Copilot and the VS Code Agents window?**
Yes. `ahead up` sees the Agents window's worktrees like any others, and
`ahead init --agent copilot` installs Copilot's hooks and the MCP server. Copilot's
hooks cannot give the agent a note before an edit that goes ahead, so notes arrive
right after it; an overlap still asks you first
([docs/agents.md](docs/agents.md#github-copilot)).

**Does it work with Devin Desktop (formerly Windsurf) or Antigravity CLI?**
Through MCP, yes: register `ahead mcp` and tell the agent to call `check_files` before
it edits. The dashboard and the terminal feed see their worktrees like any others.
Merge Ahead does not install hooks for them yet, so there is no automatic check before
each edit ([docs/agents.md](docs/agents.md#other-agents)).

**Does Merge Ahead send my code anywhere?**
No. Everything runs on `127.0.0.1`. Diffs leave your machine only if you set
`ANTHROPIC_API_KEY`, and files that hold secrets never share their content.

**Is Merge Ahead free?**
Yes, it is open source under the Apache License 2.0. The optional AI layer uses your own
Anthropic API key.

**How do I remove it?**
Stop `ahead up` with Ctrl-C and run `ahead init --remove`, adding `--agent cursor`,
`--agent copilot` or `--agent codex` for those. Then `npm uninstall -g mergeahead`. Nothing else is installed.

## Team mode

Merge Ahead began as a tool for teams: each developer runs a connector against a shared
server, and an agent is warned before it writes code against a function, field or
endpoint that a teammate is changing on another branch. That mode is still available
and tested. See [docs/team-mode.md](docs/team-mode.md).

## Roadmap

Version 0.2 covers the check before edits, cross-file breaks, work that is committed
but not merged, the main branch moving under an agent, the dashboard, and hooks for
Claude Code, Grok Build (Cursor), GitHub Copilot and Codex. Next:

- **Task scopes**, which tell each agent which files it owns, and **session receipts**,
  which record what an agent changed and what it did not verify, so one person can
  supervise several agents without reading every line.

The longer-term direction is in [docs/design/plan.md](docs/design/plan.md).

## Contributing

Issues and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) explains the
setup; `npm test` runs every check offline. One rule is not negotiable: Merge Ahead
never acts on your code.

## License

[Apache License 2.0](LICENSE). Versions up to 0.2.0 were released under the MIT License.
