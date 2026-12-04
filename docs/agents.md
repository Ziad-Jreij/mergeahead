# Using Merge Ahead with Claude Code, Cursor (Grok Build), Copilot, Codex and MCP agents

Merge Ahead watches git worktrees, so the dashboard, the terminal feed and collision
detection work whatever agent is doing the editing. What differs between agents is how
much of that reaches the agent *before* it edits:

| | Briefing at session start | Check before every edit | Asks you on an overlap | MCP tools |
|---|:-:|:-:|:-:|:-:|
| [Claude Code](#claude-code) | ✅ hook | ✅ hook | ✅ | ✅ |
| [Cursor, now Grok Build](#cursor-now-grok-build) | ✅ hook | ✅ hook (the note arrives after the edit) | not enforced yet | ✅ |
| [GitHub Copilot](#github-copilot) (CLI, VS Code Agents window) | ✅ hook | ✅ hook (the note arrives after the edit) | ✅ | ✅ |
| [Codex](#codex) | ✅ hook | ✅ hook | a notice (Codex hooks cannot ask yet) | ✅ |
| [Devin Desktop (formerly Windsurf), Antigravity CLI, …](#other-agents) | | when told to | | ✅ |

In every agent the strongest thing Merge Ahead does is hand a decision to you. It never
blocks an edit.

## Claude Code

```bash
ahead init                 # user settings: every repository, every worktree
ahead init --project       # or only this repository (.claude/settings.local.json)
claude mcp add --scope user merge-ahead -- ahead mcp     # the MCP tools (optional)
```

- **PreToolUse** on Edit, Write and NotebookEdit (and MultiEdit, for older versions
  of Claude Code). Same file, other lines: a note with the other agent's diff, once per
  session. Overlapping lines: `permissionDecision: "ask"`, every time. A call in another file to a function another
  agent is re-signing: a note with the signature before and after.
- **SessionStart**: what the other agents are changing, including any functions whose
  signature they changed.

Undo: `ahead init --remove`.

## Cursor, now Grok Build

Cursor was renamed Grok Build in November 2026. The desktop app still reads
`~/.cursor`, so the setup is the same:

```bash
ahead init --agent cursor  # ~/.cursor/hooks.json and ~/.cursor/mcp.json
```

Restart Grok Build afterwards. This installs:

- a **preToolUse** hook on Cursor's `Write` tool (how its agent changes files), with the
  same checks as in Claude Code. An overlap returns `permission: "ask"`, with the reason
  for you (`user_message`) and for the agent (`agent_message`);
- a **postToolUse** hook on the same tool, which hands the agent its note (the other
  agent's diff, a note about the same file) right after the edit, as
  `additional_context`;
- a **sessionStart** hook with the briefing, as `additional_context`;
- the **MCP server** `merge-ahead`, started with `--cwd ${workspaceFolder}` so it knows
  the project.

Things to know:

- **"Ask".** Grok Build's hook schema has `permission: "ask"`, but its documentation says
  it is not enforced for preToolUse yet, and in Grok Build 3.32 an overlapping edit went
  ahead without a question. The agent still has the briefing and the MCP tools: in that
  test it checked the file, edited around the other agents' work and named them.
- **Notes arrive after the edit.** In a live test, Grok Build did not pass on a note
  sent before an edit it let through (`agent_message` is documented for edits it
  refuses, and Merge Ahead never refuses one). Its postToolUse hook is documented to
  add context after the tool result, so notes come from there.
- **Claude Code's hooks too.** Grok Build also runs the hooks in `~/.claude/settings.json`
  (Settings, Agents, Third-Party Imports, on by default). If you set up both with
  `ahead init` and `ahead init --agent cursor`, the Claude Code ones stay silent inside
  Grok Build, so nothing is said twice. With only `ahead init`, they answer in Cursor's
  format.
- **Whole-file writes.** Grok Build reports its agent's targeted edits (`StrReplace`) to
  hooks as a `Write` of the whole file. Merge Ahead compares that with the file on disk,
  so only the lines that actually change are checked.
- **Edit formats.** Cursor's hook input is less documented than Claude Code's and has
  changed between versions. The adapter (`hooks/agents.js`) reads every field name seen
  in the wild: `old_string`/`new_string` (a targeted edit), `edits[]`, `content` or
  `contents` (a whole file). An edit it cannot place on lines gets a note, never a
  question.
- **Worktrees.** Grok Build's parallel agents run in git worktrees, which `ahead up`
  finds like any other. Its hooks don't necessarily run inside the worktree, so the hook finds
  the right one from the path of the file being edited.

- **The Terminal UI.** This covers Grok Build's Agents Window and editor, which read
  `~/.cursor`. Its Terminal UI (`grok`) has its own configuration in `~/.grok` and
  isn't set up by `ahead init --agent cursor`. It can also load Claude Code's hooks,
  but Merge Ahead has not been tested there.

If something doesn't fire, run `ahead doctor` first, then [check what Grok Build sends](#checking-what-your-agent-sends).
Undo: `ahead init --agent cursor --remove`.

## GitHub Copilot

```bash
ahead init --agent copilot # ~/.copilot/hooks/, mcp-config.json, copilot-instructions.md
```

This covers the Copilot CLI and the Copilot agent in the
[VS Code Agents window](#the-vs-code-agents-window), which runs the same engine. It
installs (under `$COPILOT_HOME` when that is set):

- `~/.copilot/hooks/merge-ahead.json`, a hook file of its own. Copilot runs every file
  in that folder, so no one else's hooks are touched, and `--remove` deletes it;
- a **preToolUse** hook on the tools that write files (`apply_patch`, `edit`, `create`
  and their variants), with the same checks as in Claude Code. Copilot sends most edits
  as a patch; the adapter reads every file in it;
- a **postToolUse** hook on the same tools, and a **sessionStart** hook with the briefing;
- the **MCP server** `merge-ahead` in `~/.copilot/mcp-config.json`, and a short block in
  `~/.copilot/copilot-instructions.md` telling Copilot to call `check_files`.

Things to know:

- **Notes arrive after the edit.** Copilot's preToolUse hook can allow, deny, ask or
  change the tool's arguments, but it has no way to give the agent a note about an edit
  that goes ahead. So an overlap asks you before the edit, with the reason, and
  everything the agent should read (the other agent's diff, a note about the same file)
  is handed to it by the postToolUse hook right after the edit.
  It never answers "allow", which could skip an approval you would otherwise see.
- **Approvals turned off.** In autopilot mode and in the cloud agent, Copilot shows no
  prompt and treats "ask" as a refusal. When `COPILOT_ALLOW_ALL` is on (`true`, `1`,
  `yes`, `on` or `y`), Merge Ahead does not ask at all and only tells the agent. Merge
  Ahead cannot tell when `--allow-all` or autopilot is on, so in those setups start it
  with `ahead up --guard warn`.
- **Failing open.** Copilot refuses an edit when a preToolUse hook fails. Every hook
  Merge Ahead installs ends in `|| true` and its scripts exit 0 on every path, so an
  error, or an install that was deleted without `--remove`, never stops an edit.
- **Approving the MCP tools.** Copilot asks you before every Merge Ahead tool call,
  even though the tools say they only read. In the Copilot CLI you can allow the one the
  instructions use: `copilot --allow-tool='merge-ahead(check_files)'`.
- **Claude Code's hooks too.** Copilot also runs the Claude Code hooks it finds in a
  repository's `.claude/` settings. When Copilot has its own Merge Ahead hooks, those
  answer and the Claude Code ones stay silent; otherwise the Claude Code ones answer in
  Copilot's format.

Undo: `ahead init --agent copilot --remove`.

## The VS Code Agents window

The [Agents window](https://code.visualstudio.com/docs/agents/run/agents-window) runs
several agent sessions side by side. A session started with worktree isolation gets a
real git worktree (in our tests, `<repo>.worktrees/<task>` on a branch `agents/<task>`).
`ahead up` finds them like any other worktree and names each participant after its
folder.

What reaches each agent depends on its harness:

- **Copilot**: everything in [GitHub Copilot](#github-copilot), after
  `ahead init --agent copilot`.
- **Claude**: runs on the Claude Agent SDK, which reads Claude Code's hook settings.
  Set up with `ahead init`, as for Claude Code. This harness has not been tested with
  Merge Ahead yet; if its hooks don't fire, `ahead debug on` shows what it sends.
- **Codex**: as in [Codex](#codex), after `ahead init --agent codex`. Whether this
  harness runs Codex's hooks has not been tested yet.

When you clean up sessions
([Cleanup](https://code.visualstudio.com/docs/agents/run/worktrees)), VS Code commits
each session's uncommitted changes to its branch, removes the worktree folder and keeps
the branch, so `ahead up` stops showing that work. Unmerged work on those branches can
still collide with what the others are doing: check `git branch --no-merged` before
starting new sessions on the same code.

## Codex

```bash
ahead init --agent codex   # ~/.codex/hooks.json, config.toml and AGENTS.md
```

Then start Codex and run `/hooks` to trust the two new hooks: Codex runs a hook only
after you have reviewed it. Tested with Codex 0.174. This installs (under `$CODEX_HOME` when that is set):

- a **PreToolUse** hook on `apply_patch`, how Codex's agent edits files, with the same
  checks as in Claude Code. The note reaches the agent before the edit
  (`additionalContext`), so it can work around the other agent's lines;
- a **SessionStart** hook with the briefing;
- the **MCP server** `merge-ahead` in `config.toml`, and a short block in your personal
  `AGENTS.md` telling Codex to call `check_files` before editing.

Your own hooks in `hooks.json` are kept. Things to know:

- **No question yet.** Codex's hooks cannot hand a decision to you: its documentation
  says an "ask" is not supported yet, and the edit goes ahead. So an overlapping edit is
  told to the agent before it happens, with the other agent's diff, and shown to you as
  a notice (`systemMessage`). Merge Ahead never blocks the edit.
- **Trust.** Codex records your trust against each hook's exact definition. Running
  `ahead init --agent codex` again writes the same hooks, so they stay trusted; a new
  version of Merge Ahead that changes them asks for a new review.
- **Codex worktrees.** Codex's own worktrees have no branch until you create one
  (detached HEAD), so `ahead up` names them after their folder.

Undo: `ahead init --agent codex --remove` (our hooks and both blocks come out; files
that only held them are deleted).

## Other agents

Any agent that speaks MCP gets the tools. Register the server, with `--cwd` pointing at
the project when the agent starts MCP servers somewhere else:

**VS Code's chat.** With the Copilot harness, it reads Copilot's own MCP configuration,
which `ahead init --agent copilot` writes. The older Local harness, which VS Code has
deprecated and plans to remove in February 2027, reads `.vscode/mcp.json`:

```json
{
  "servers": {
    "merge-ahead": {
      "type": "stdio",
      "command": "ahead",
      "args": ["mcp", "--cwd", "${workspaceFolder}"]
    }
  }
}
```

**Devin Desktop** (formerly Windsurf), in `~/.config/devin/mcp_config.json` or a
project's `.devin/mcp_config.json`. **Antigravity CLI**, in
`~/.gemini/config/mcp_config.json` or a project's `.agents/mcp_config.json`.
**Gemini CLI** (free and Google AI Pro/Ultra accounts moved to Antigravity CLI in June
2026), in `~/.gemini/settings.json`:

```json
{
  "mcpServers": {
    "merge-ahead": {
      "command": "ahead",
      "args": ["mcp", "--cwd", "/path/to/your/project"]
    }
  }
}
```

These paths are from each agent's documentation. Merge Ahead has not been tested with
these agents yet. Devin Desktop also runs the Claude Code hooks in
`~/.claude/settings.json` by default, but its file tools have other names (`write`,
`edit`, `apply_patch`), and whether `ahead init`'s hooks fire there is not known yet.

**Anything else:** `ahead mcp [--cwd <project>]` over stdio (with `ahead` installed by
`npm install -g mergeahead`; if your client does not see your PATH, use the full path
that `which ahead` prints).

Then tell the agent to use it, in the repository's `AGENTS.md` or the agent's own
instructions (`~/.config/devin/AGENTS.md` for Devin Desktop, `~/.gemini/GEMINI.md` for
Antigravity CLI and Gemini CLI):

> When the `merge-ahead` MCP server is available, call its `check_files` tool with the
> files you plan to edit before you start a change. A file reported "in use" has
> changes in progress from another agent. You can still edit it: keep to other lines,
> and tell the user before changing theirs.

### The MCP tools

| Tool | What it answers |
|---|---|
| `check_files(files)` | For each file you plan to touch: "in use" (another agent has work in progress there: who, which lines, an excerpt of their diff), "check" (it changed on the main branch since your branch started, or it uses a function or field someone is changing: details included), or "clear" |
| `whos_editing(file)` | Who has changes in progress in one file |
| `current_conflicts` | Every collision in the room, plus cross-file uses and agents behind the main branch |
| `get_teammate_changes`, `my_open_tasks`, `claim_my_task` | Team mode (see [team-mode.md](team-mode.md)) |

Paths can be repo-relative, `./`-relative or absolute. An absolute path inside another
worktree is answered for that worktree's agent, so one MCP server can serve several
agents (as in Cursor, which starts one server for the window).

## Checking what your agent sends

```bash
ahead debug on       # copy every pre-edit hook input to ~/.cache/ahead/hook-debug.jsonl
# make one edit with the agent
ahead debug off
```

Each line holds the agent name, the hook's working directory, the names (not the values)
of the environment variables the hook saw, and the raw input. It
stays on your machine, but it does contain the code being edited: delete the file when
you're done. If an agent sends a shape the adapter doesn't read, an issue with one
(redacted) line from that file is the fastest way to get it supported.

## Adding an agent

1. **Adapter** in [`hooks/agents.js`](../hooks/agents.js): translate the agent's hook
   input into Claude Code's `PreToolUse` shape (`tool_name`, `tool_input.file_path`,
   `old_string`/`new_string`/`content`/`edits`), and the verdict back into what the
   agent reads. Never map anything to a deny, and never to an allow that could skip
   the user's own approval. If the agent cannot take context before an edit, say so in
   `contextBeforeEdit` and add a post-edit hook, as for Copilot.
2. **Wrappers** in `hooks/<agent>/` that set `AHEAD_AGENT` and call the shared
   `pre-edit.sh` / `session-start.sh` (and `post-edit.sh`). They must exit 0 whatever
   happens: some agents treat a failing hook as a refusal. If the agent cannot ask a
   person, say so in `canAsk`: the reason then goes to the agent, and to the person as
   a notice where the agent can show one (Codex's `systemMessage`). Edits sent as patch text
   can go through [`hooks/patch.js`](../hooks/patch.js).
3. **Installer** in [`bin/setup.js`](../bin/setup.js): a pure function from the
   agent's config to the new config, idempotent, with a removal that restores the
   original exactly; wire it into `ahead init --agent` in `bin/ahead.js`.
4. **Tests**: input/output shapes in `test/agents.js`, and a real hook run against
   `ahead up` in `test/agent-mode.js` (see the Cursor, Copilot and Codex checks there).
