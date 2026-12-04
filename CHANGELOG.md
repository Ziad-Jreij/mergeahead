# Changelog

## 0.2.1

Merge Ahead is now licensed under the Apache License 2.0. Versions up to 0.2.0 stay
under the MIT License. Nothing changes in what Merge Ahead does.

- Apache 2.0 adds an explicit patent licence from everyone who contributes, and makes
  the terms of each contribution clear without a separate agreement.
- A `NOTICE` file holds the copyright line, as Apache 2.0 expects.

## 0.2.0

Two more agents get hooks: GitHub Copilot, and Codex (which had only the MCP server).
Grok Build, formerly Cursor, now passes Merge Ahead's notes to its agent. After
upgrading, run `ahead init --agent <name>` again for each agent you set up.

### New

- **GitHub Copilot**, in the Copilot CLI and the VS Code Agents window:
  `ahead init --agent copilot` installs hooks before and after every edit and at
  session start, the MCP server and a line in Copilot's instructions. An edit on
  another agent's lines asks you first. Copilot's hooks cannot give the agent a note
  before an edit that goes ahead, so the other agent's diff and same-file notes reach it
  right after. Edits sent as patches (`apply_patch`) are read file by file. When
  `COPILOT_ALLOW_ALL` is on, nobody can answer a question, so an overlap is a note.
- **Codex hooks.** `ahead init --agent codex` now installs hooks before every
  `apply_patch` and at session start, in `~/.codex/hooks.json`, beside your own. The
  agent is told about another agent's work before it edits. Codex's hooks cannot ask
  you yet, so an overlap is shown to you as a notice instead of a question. Run
  `/hooks` in Codex once to trust them.
- **VS Code Agents window worktrees** (`<repo>.worktrees/<task>`) are named after their
  folder, like Claude Code's. A session that starts in a worktree created a moment
  before gets its briefing straight away, from another worktree of the same repository.
- The MCP tools that only read say so (`readOnlyHint`), for clients that skip the
  approval for read-only tools. `claim_my_task` is the one that does not.
- `ahead debug` also records the names (never the values) of the environment variables
  a hook sees, which show which program started it.

### Changed

- **Grok Build (formerly Cursor): notes now reach the agent.** In a live test, Grok
  Build dropped the note Merge Ahead sent with an edit it let through (another agent in
  the same file, a call to code someone is re-signing). `ahead init --agent cursor` now
  also installs a postToolUse hook that hands the note over right after the edit. An
  overlap still asks before it.
- **No more double checks in Grok Build and Copilot.** Both also run Claude Code's
  hooks, so with `ahead init` and `ahead init --agent cursor` (or `copilot`) every
  check ran twice. The Claude Code hooks now stay silent when the program has its own
  Merge Ahead hooks, and answer in its format when it does not.
- **Fewer false questions.** The pre-edit check now applies the edit and compares it
  with the file on disk, so only lines that actually change count. Before, an Edit's
  unchanged context lines counted, and a whole-file Write (how Grok Build reports every
  edit) counted as changing every line. Checked against `git merge-file` on 395 pairs
  of edits, for Edits and Writes.
- An "in use" file is no longer read as off limits. In a live test Codex refused to add
  a comment to a file another agent had touched elsewhere. The MCP answer and the line
  `ahead init --agent` adds to an agent's instructions now say it can still edit the
  file away from the other agent's lines. The overlap message now reads "If both land,
  git will report a merge conflict", which fits both a question and a notice.
- Codex's `config.toml`: `ahead init --agent codex` now writes and removes only the
  `[mcp_servers.merge-ahead]` table. Codex adds its own settings at the end of the
  file, so they ended up inside the block Merge Ahead used to write there, and
  `--remove` would have deleted them. Run `ahead init --agent codex` again to rewrite
  an existing install.
- An overlap with several agents reads "agents A, B and C have changes", not "agent A
  and B and C has changes".

### Docs

- Checked against each agent's current documentation. Cursor is now Grok Build (its
  Terminal UI is not covered by `--agent cursor`), Windsurf is now Devin Desktop, and
  Gemini CLI's free and Google AI Pro/Ultra users moved to Antigravity CLI;
  [docs/agents.md](docs/agents.md#other-agents) gives their MCP configuration paths.
  VS Code's Cleanup, not the end of a session, removes an Agents window worktree.
- The comparison table: Crystal is now Nimbalyst, and foremerge, which does flag
  cross-file conflicts that agents announce, has its own row. Timings re-measured.

## 0.1.1

No change to what Merge Ahead does. This release updates what npm shows and fixes one
reported version number.

- The MCP server reports the installed version to your agent. It said 0.1.0 whatever
  was installed.
- The package description and keywords now say what Merge Ahead is for: catching merge
  conflicts between parallel AI coding agents in git worktrees.
- The README opens with a plain description, compares Merge Ahead with other tools in a
  table, and answers more common questions: running several Claude Code agents at once,
  whether worktrees prevent conflicts, privacy, and the licence.

## 0.1.0

The first public release. Merge Ahead watches every git worktree of a repository and
tells your coding agents, before they edit, when another agent is changing the same
code.

### What it catches

- **Overlapping edits.** An agent about to edit lines another agent has changed is
  shown their diff, and your editor asks you before the edit goes ahead. The same file
  changed elsewhere is a note for the agent, once per session. What counts as a
  conflict follows git's own merge rules, checked against `git merge-file` on 395
  pairs of edits.
- **Breaks git cannot see.** When an agent writes a call to a function, or uses a
  field, that another agent is renaming, removing or re-signing in a different file,
  it is shown the definition before and after. Git would merge both files cleanly and
  the code would fail when it runs. Works from the diffs in Python, JavaScript,
  TypeScript, Go, Rust, Ruby, Java, Kotlin and C#.
- **Committed but not merged.** An agent that commits as it goes stays visible until
  its branch is merged into the main checkout, including after a squash merge.
- **The main branch moving.** After you merge one agent's work, any other agent still
  changing the same code is told before its next edit there, and is offered a prompt
  to rebase while the conflict is small.

### What you get

- `ahead up`: watches every worktree, picks up new ones, prints collisions as they
  appear, and serves a live dashboard (light and dark, keyboard friendly) with each
  agent's changes, the exact lines, side-by-side diffs and a ready-to-paste prompt for
  the agent that should adapt.
- `ahead status [--json]`: the same picture once, without anything running; exits 1
  when something will conflict, for scripts and CI.
- `ahead init` for Claude Code, `ahead init --agent cursor`, `ahead init --agent codex`:
  hooks and the MCP server, installed into each agent's own configuration with a
  backup, and removed exactly with `--remove`.
- An MCP server (`check_files`, `whos_editing`, `current_conflicts`) for any agent
  that speaks MCP: Copilot, Windsurf, Gemini CLI and others.
- `ahead demo`, `ahead doctor`, `ahead debug on|off`.

### Boundaries

- Read-only: Merge Ahead never edits a file, never runs a git command that writes,
  and never blocks an edit. The strongest thing it does is ask you.
- Local by default: the server listens on 127.0.0.1 and refuses other web origins.
  Nothing leaves your machine unless you set `ANTHROPIC_API_KEY`, which is optional.
- Secrets stay out of shared diffs: private paths share line ranges only, and known
  token formats are masked.

### Known limits

- macOS and Linux. On Windows, use WSL.
- Cursor's hook input is less documented than Claude Code's. If your Cursor version
  sends something the adapter does not read, `ahead debug on` records it; please open
  an issue with one line of it.
- Cursor may not yet enforce a hook's "ask" in every version. Where it does not, the
  edit goes ahead and both the agent and you are told why.
- The cross-file check matches definitions by name, so two different functions with
  the same name in different modules can produce a note that does not apply.
