# Changelog

## Unreleased

- **Grok Build (formerly Cursor): notes now reach the agent.** In a live test, Grok
  Build dropped the note Merge Ahead sent with an edit it let through (another agent in
  the same file, a call to code someone is re-signing). `ahead init --agent cursor` now
  also installs a postToolUse hook that hands the note over right after the edit. An
  overlap still asks before it. Run `ahead init --agent cursor` again to add it.
- A Copilot CLI or Grok Build started from an editor's terminal is no longer mistaken
  for Claude Code. IDE extensions set `CLAUDECODE` in their terminals, and Merge Ahead
  used it to recognise Claude Code, so with both `ahead init` and
  `ahead init --agent copilot` a check could run twice. Claude Code is now recognised
  by `CLAUDE_CODE_CHILD_SESSION` or `CLAUDE_CODE_SESSION_ID`, which it sets in the
  hooks it starts.
- Copilot: `COPILOT_ALLOW_ALL` now counts as on for every value Copilot accepts (`true`,
  `1`, `yes`, `on`, `y`, in any case). Before, only `true` did, so with
  `COPILOT_ALLOW_ALL=1` an overlap still asked, and Copilot turned the question into a
  refusal.
- Docs checked against each agent's current documentation: VS Code's Cleanup (not the
  end of a session) removes an Agents window worktree, after committing its changes;
  VS Code's chat now reads Copilot's MCP configuration; Grok Build's Terminal UI is not
  covered by `--agent cursor`; Crystal is now Nimbalyst; foremerge does flag cross-file
  conflicts that agents announce. Timings re-measured.
- Docs: Windsurf is now Devin Desktop, and Gemini CLI's free and Google AI Pro/Ultra
  users moved to Antigravity CLI. [docs/agents.md](docs/agents.md#other-agents) gives
  their MCP configuration paths. Neither has Merge Ahead hooks yet.

- **Codex hooks.** `ahead init --agent codex` now installs hooks before every
  `apply_patch` and at session start, in `~/.codex/hooks.json`, beside your own. The
  agent is told about another agent's work before it edits. Codex's hooks cannot ask
  you yet, so an overlap is shown to you as a notice instead of a question. Run
  `/hooks` in Codex once to trust them.
- Codex's `config.toml`: `ahead init --agent codex` now writes and removes only the
  `[mcp_servers.merge-ahead]` table. Codex adds its own settings at the end of the
  file (`[tui]`, and the trust of each hook when you use `/hooks`), so they ended up
  inside the block Merge Ahead used to write there, and `--remove` would have deleted
  them. Run `ahead init --agent codex` again to rewrite an existing install.
- An "in use" file is no longer read as off limits. In a live test Codex refused to add
  a comment to a file another agent had touched elsewhere. The MCP answer and the
  line `ahead init --agent` adds to an agent's instructions now say it can still edit
  the file away from the other agent's lines. The overlap message now reads "If both
  land, git will report a merge conflict", which fits both a question and a notice.
- **GitHub Copilot**, in the Copilot CLI and the VS Code Agents window:
  `ahead init --agent copilot` installs hooks before and after every edit and at
  session start, the MCP server and a line in Copilot's instructions. An edit on
  another agent's lines asks you first. Copilot's hooks cannot pass a note to the agent
  before an edit, so the other agent's diff and same-file notes reach it right after.
  Edits sent as patches (`apply_patch`) are read file by file.
- **VS Code Agents window worktrees** (`<repo>.worktrees/<task>`) are named after their
  folder, like Claude Code's.
- A session that starts in a worktree created a moment before (the Agents window makes
  one per session) gets its briefing straight away, from another worktree of the same
  repository, instead of nothing until `ahead up` notices the new worktree.
- The MCP tools that only read say so (`readOnlyHint`), for clients that skip the
  approval for read-only tools. `claim_my_task` is the one that does not. Copilot
  receives the hint but still asks.
- **Cursor is now Grok Build.** Grok Build also runs Claude Code's hooks from
  `~/.claude/settings.json`, so with both `ahead init` and `ahead init --agent cursor`
  every check ran twice. The Claude Code hooks now stay silent when Grok Build (or
  Copilot) has its own Merge Ahead hooks, and answer in its format when it does not.
- **Fewer false questions.** The pre-edit check now applies the edit and compares it
  with the file on disk, so only lines that actually change count. Before, an Edit's
  unchanged context lines counted, and a whole-file Write (how Grok Build reports every
  edit) counted as changing every line, so any edit to a file another agent was changing
  asked. Checked against `git merge-file` on 395 pairs of edits, for Edits and Writes.
- `ahead debug` also records the names (never the values) of the environment variables
  a hook sees, which show which program started it.
- An overlap with several agents reads "agents A, B and C have changes", not "agent A
  and B and C has changes".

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
