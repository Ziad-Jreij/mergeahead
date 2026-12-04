# Using Merge Ahead with Claude Code, Cursor, Codex and MCP agents

Merge Ahead watches git worktrees, so the dashboard, the terminal feed and collision
detection work whatever agent is doing the editing. What differs between agents is how
much of that reaches the agent *before* it edits:

| | Briefing at session start | Check before every edit | Asks you on an overlap | MCP tools |
|---|:-:|:-:|:-:|:-:|
| [Claude Code](#claude-code) | ✅ hook | ✅ hook | ✅ | ✅ |
| [Cursor](#cursor) | ✅ hook | ✅ hook | see below | ✅ |
| [Codex CLI](#codex-cli) | | when told to (instructions) | | ✅ |
| [Copilot, Windsurf, Gemini CLI, …](#other-agents) | | when told to | | ✅ |

In every agent the strongest thing Merge Ahead does is hand a decision to you. It never
blocks an edit.

## Claude Code

```bash
ahead init                 # user settings: every repository, every worktree
ahead init --project       # or only this repository (.claude/settings.local.json)
claude mcp add --scope user merge-ahead -- ahead mcp     # the MCP tools (optional)
```

- **PreToolUse** on Edit, Write, MultiEdit and NotebookEdit. Same file, other lines: a
  note with the other agent's diff, once per session. Overlapping lines:
  `permissionDecision: "ask"`, every time. A call in another file to a function another
  agent is re-signing: a note with the signature before and after.
- **SessionStart**: what the other agents are changing, including any functions whose
  signature they changed.

Undo: `ahead init --remove`.

## Cursor

```bash
ahead init --agent cursor  # ~/.cursor/hooks.json and ~/.cursor/mcp.json
```

Restart Cursor afterwards. This installs:

- a **preToolUse** hook on Cursor's `Write` tool (how its agent changes files), with the
  same checks as in Claude Code. A note goes to the agent as `agent_message`; an overlap
  returns `permission: "ask"` with a `user_message` for you;
- a **sessionStart** hook with the briefing, as `additional_context`;
- the **MCP server** `merge-ahead`, started with `--cwd ${workspaceFolder}` so it knows
  the project.

Things to know:

- **"Ask".** Cursor's hook schema has `permission: "ask"`, but not every Cursor version
  enforces it. Where it doesn't, the edit goes ahead and both messages still explain the
  overlap, to the agent and to you.
- **Edit formats.** Cursor's hook input is less documented than Claude Code's and has
  changed between versions. The adapter (`hooks/agents.js`) reads every field name seen
  in the wild: `old_string`/`new_string` (a targeted edit), `edits[]`, `content` or
  `contents` (a whole file). An edit it cannot place on lines gets a note, never a
  question.
- **Worktrees.** Cursor's parallel agents run in git worktrees, which `ahead up` finds
  like any other. Its hooks don't necessarily run inside the worktree, so the hook finds
  the right one from the path of the file being edited.

If something doesn't fire, run `ahead doctor` first, then [check what Cursor sends](#checking-what-your-agent-sends).
Undo: `ahead init --agent cursor --remove`.

## Codex CLI

```bash
ahead init --agent codex   # ~/.codex/config.toml and ~/.codex/AGENTS.md
```

Adds the `merge-ahead` MCP server, and a short block to your personal `AGENTS.md`
telling Codex to call `check_files` on the files it plans to edit. Codex has hooks, but
Merge Ahead doesn't use them yet, so the check happens when Codex follows that
instruction rather than on every edit.

Undo: `ahead init --agent codex --remove` (both blocks come out; files that only held
them are deleted).

## Other agents

Any agent that speaks MCP gets the tools. Register the server, with `--cwd` pointing at
the project when the agent starts MCP servers somewhere else:

**VS Code and GitHub Copilot**, in `.vscode/mcp.json`:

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

**Windsurf**, in `~/.codeium/windsurf/mcp_config.json`, and **Gemini CLI**, in
`~/.gemini/settings.json`:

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

**Anything else:** `ahead mcp [--cwd <project>]` over stdio (with `ahead` installed by
`npm install -g mergeahead`; if your client does not see your PATH, use the full path
that `which ahead` prints).

Then tell the agent to use it, in the repository's `AGENTS.md` or the agent's own
instructions:

> When the `merge-ahead` MCP server is available, call its `check_files` tool with the
> files you plan to edit before you start a change. A file reported "in use" has
> changes in progress from another agent: avoid their lines, or tell the user before
> changing them.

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

Each line holds the agent name, the hook's working directory and the raw input. It
stays on your machine, but it does contain the code being edited: delete the file when
you're done. If an agent sends a shape the adapter doesn't read, an issue with one
(redacted) line from that file is the fastest way to get it supported.

## Adding an agent

1. **Adapter** in [`hooks/agents.js`](../hooks/agents.js): translate the agent's hook
   input into Claude Code's `PreToolUse` shape (`tool_name`, `tool_input.file_path`,
   `old_string`/`new_string`/`content`/`edits`), and the verdict back into what the
   agent reads. Never map anything to a deny.
2. **Wrappers** in `hooks/<agent>/` that set `AHEAD_AGENT` and call the shared
   `pre-edit.sh` / `session-start.sh`.
3. **Installer** in [`bin/setup.js`](../bin/setup.js): a pure function from the
   agent's config to the new config, idempotent, with a removal that restores the
   original exactly; wire it into `ahead init --agent` in `bin/ahead.js`.
4. **Tests**: input/output shapes in `test/agents.js`, and a real hook run against
   `ahead up` in `test/agent-mode.js` (see the Cursor checks there).
