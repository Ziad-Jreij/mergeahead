// What `ahead init` writes into each coding agent's configuration.
//
// Pure: every function takes a config (parsed JSON or text) and returns the new
// one. bin/ahead.js does the reading, backing up and writing. Each install is
// idempotent (old Merge Ahead entries are removed before new ones are added)
// and each has a matching removal that leaves everything else as it was.
//
// Only configuration is written, and only at the user's request. Nothing here
// touches a repository's code.

import { join } from "path";

export const AGENTS = {
  claude: "Claude Code: hooks before every edit and at session start (asks you on an overlap)",
  cursor: "Cursor (now Grok Build): hooks before every edit and at session start, plus the MCP tool",
  codex: "Codex: hooks before every edit and at session start, plus the MCP tool and a line in ~/.codex/AGENTS.md",
  copilot: "GitHub Copilot (CLI and the VS Code Agents window): hooks before and after every edit and at session start, plus the MCP tool",
};

// ------------------------------------------------------------------ Claude Code

const CLAUDE_HOOK_FILES = ["hooks/pre-edit.sh", "hooks/session-start.sh"];
const isClaudeHook = (root) => (h) =>
  h && typeof h.command === "string" && CLAUDE_HOOK_FILES.some((f) => h.command.endsWith(f)) &&
  (h.command.startsWith(root) || /ahead/i.test(h.command));

export function claudeSettings(settings = {}, root, { remove = false } = {}) {
  const out = structuredClone(settings);
  const hooks = out.hooks || {};
  for (const event of Object.keys(hooks)) {
    hooks[event] = (hooks[event] || [])
      .map((group) => ({ ...group, hooks: (group.hooks || []).filter((h) => !isClaudeHook(root)(h)) }))
      .filter((group) => group.hooks.length);
    if (!hooks[event].length) delete hooks[event];
  }
  if (!remove) {
    const hook = (file) => ({ type: "command", command: join(root, "hooks", file), args: ["${CLAUDE_PROJECT_DIR}"], timeout: 5 });
    (hooks.SessionStart ||= []).push({ hooks: [hook("session-start.sh")] });
    (hooks.PreToolUse ||= []).push({ matcher: "Edit|Write|MultiEdit|NotebookEdit", hooks: [hook("pre-edit.sh")] });
  }
  if (Object.keys(hooks).length) out.hooks = hooks;
  else delete out.hooks;
  return out;
}

// ------------------------------------------------------------------ Cursor
//
// ~/.cursor/hooks.json: { version: 1, hooks: { <event>: [{ command, matcher?, timeout? }] } }
// The wrappers in hooks/cursor/ tell the shared hook scripts that Cursor is
// calling (AHEAD_AGENT=cursor), which picks Cursor's input and output format.

const isCursorHook = (h) => h && typeof h.command === "string" && /hooks\/cursor\/(pre-tool-use|post-tool-use|session-start)\.sh$/.test(h.command);

export function cursorHooks(config = {}, root, { remove = false } = {}) {
  const out = structuredClone(config);
  out.version ??= 1;
  const hooks = out.hooks || {};
  for (const event of Object.keys(hooks)) {
    hooks[event] = (hooks[event] || []).filter((h) => !isCursorHook(h));
    if (!hooks[event].length) delete hooks[event];
  }
  if (!remove) {
    (hooks.preToolUse ||= []).push({ command: join(root, "hooks", "cursor", "pre-tool-use.sh"), matcher: "Write", timeout: 5 });
    // The note for the agent, after the edit (hooks/post-edit.sh).
    (hooks.postToolUse ||= []).push({ command: join(root, "hooks", "cursor", "post-tool-use.sh"), matcher: "Write", timeout: 5 });
    (hooks.sessionStart ||= []).push({ command: join(root, "hooks", "cursor", "session-start.sh"), timeout: 5 });
  }
  out.hooks = hooks;
  return out;
}

// ------------------------------------------------------------------ GitHub Copilot
//
// Copilot loads every *.json in ~/.copilot/hooks/ ($COPILOT_HOME/hooks/) and
// runs all of them, so Merge Ahead has a file of its own there: installing
// writes it whole, removing deletes it, and no one else's hooks are touched.
// Format: docs.github.com/en/copilot/reference/hooks-reference.
//
// Copilot DENIES an edit when a preToolUse hook exits non-zero, including
// "command not found". So every command ends in `|| true`: if this install is
// later removed without `ahead init --remove`, the hooks fail open, not shut.

export const COPILOT_HOOK_FILE = "merge-ahead.json";
// Copilot's tools that write files. A matcher must match the whole tool name.
export const COPILOT_EDIT_TOOLS = "apply_patch|edit|create|str_replace_editor|str_replace|write";

const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

export function copilotHooks(root) {
  const run = (file) => `${shq(join(root, "hooks", "copilot", file))} || true`;
  const hook = (file, extra = {}) => ({ type: "command", bash: run(file), timeoutSec: 5, ...extra });
  return {
    version: 1,
    hooks: {
      sessionStart: [hook("session-start.sh")],
      preToolUse: [hook("pre-tool-use.sh", { matcher: COPILOT_EDIT_TOOLS })],
      postToolUse: [hook("post-tool-use.sh", { matcher: COPILOT_EDIT_TOOLS })],
    },
  };
}

// ------------------------------------------------------------------ Codex
//
// ~/.codex/hooks.json ($CODEX_HOME/hooks.json): Claude Code's layout, with
// handlers { type, command, timeout } (learn.chatgpt.com/docs/hooks). It is
// the user's file, shared with their own hooks, so ours are merged in and
// taken out like Claude Code's. A PreToolUse matcher of apply_patch is how
// Codex's agent edits files.
//
// Codex runs a hook only once the user has trusted it (/hooks in Codex), and
// records that against the hook's hash: the same install writes the same
// commands, so reinstalling does not ask for a new review.

const isCodexHook = (h) => h && typeof h.command === "string" && /hooks\/codex\/(pre-tool-use|session-start)\.sh/.test(h.command);

export function codexHooks(config = {}, root, { remove = false } = {}) {
  const out = structuredClone(config);
  const hooks = out.hooks || {};
  for (const event of Object.keys(hooks)) {
    hooks[event] = (hooks[event] || [])
      .map((group) => ({ ...group, hooks: (group.hooks || []).filter((h) => !isCodexHook(h)) }))
      .filter((group) => group.hooks.length);
    if (!hooks[event].length) delete hooks[event];
  }
  if (!remove) {
    // `|| true`: an install deleted without --remove fails open, as for Copilot.
    const hook = (file) => ({ type: "command", command: `${shq(join(root, "hooks", "codex", file))} || true`, timeout: 5 });
    (hooks.SessionStart ||= []).push({ hooks: [hook("session-start.sh")] });
    (hooks.PreToolUse ||= []).push({ matcher: "apply_patch", hooks: [hook("pre-tool-use.sh")] });
  }
  if (Object.keys(hooks).length) out.hooks = hooks;
  else delete out.hooks;
  return out;
}

// ------------------------------------------------------------------ MCP, JSON style
//
// { mcpServers: { name: { command, args } } } - Cursor, Devin Desktop,
// Antigravity CLI, Gemini CLI and Claude Desktop all read this shape.

export const MCP_NAME = "merge-ahead";

// `extra`: fields one agent needs on top (Copilot: "type" and "tools").
export function mcpJson(config = {}, root, { remove = false, cwdArg = null, extra = {} } = {}) {
  const out = structuredClone(config);
  const servers = { ...(out.mcpServers || {}) };
  delete servers[MCP_NAME];
  if (!remove) {
    servers[MCP_NAME] = {
      ...extra,
      command: "node",
      args: [join(root, "bin", "ahead.js"), "mcp", ...(cwdArg ? ["--cwd", cwdArg] : [])],
    };
  }
  if (Object.keys(servers).length) out.mcpServers = servers;
  else delete out.mcpServers;
  return out;
}

// ------------------------------------------------------------------ text blocks
//
// For Markdown files (AGENTS.md): one block between marker lines, replaced or
// removed as a whole.

export function markedBlock(text = "", body, { remove = false, markdown = false } = {}) {
  // In Markdown a "#" line is a heading; an HTML comment is invisible.
  const begin = markdown ? "<!-- merge-ahead:begin -->" : "# merge-ahead:begin";
  const end = markdown ? "<!-- merge-ahead:end -->" : "# merge-ahead:end";
  const re = new RegExp(`\\n?${escape(begin)}[\\s\\S]*?${escape(end)}\\n?`, "g");
  let out = text.replace(re, "\n").replace(/\n{3,}/g, "\n\n").replace(/^\n+/, "").replace(/\n+$/, "");
  out = out ? out + "\n" : "";
  if (remove) return out;
  return `${out}${out ? "\n" : ""}${begin}\n${body.trim()}\n${end}\n`;
}
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function codexToml(root) {
  return [
    `[mcp_servers.${MCP_NAME}]`,
    `command = "node"`,
    `args = [${JSON.stringify(join(root, "bin", "ahead.js"))}, "mcp"]`,
  ].join("\n");
}

// Codex's config.toml: only our own table, never a marked block. Codex appends
// its tables at the end of the file ([tui], [hooks.state."..."] when you trust a
// hook in /hooks), so a block that ended the file soon held Codex's settings
// too, and removing it would have dropped them (seen with Codex 0.174). A table
// runs from its header to the next header or blank line. Marker lines left by
// earlier versions are dropped; whatever sits between them stays.
export function codexConfig(text = "", root, { remove = false } = {}) {
  const ours = new RegExp(`^\\s*\\[\\s*mcp_servers\\.("?)${escape(MCP_NAME)}\\1\\s*(\\.[^\\]]*)?\\]`);
  const kept = [];
  let skipping = false;
  for (const line of text.split("\n")) {
    if (/^\s*\[/.test(line)) skipping = ours.test(line);
    else if (!line.trim()) skipping = false;
    if (skipping || /^# merge-ahead:(begin|end)\s*$/.test(line)) continue;
    kept.push(line);
  }
  let out = kept.join("\n").replace(/\n{3,}/g, "\n\n").replace(/^\n+/, "").replace(/\s+$/, "");
  out = out ? out + "\n" : "";
  if (remove) return out;
  return `${out}${out ? "\n" : ""}${codexToml(root)}\n`;
}

export const AGENT_INSTRUCTIONS = `## Parallel agents (Merge Ahead)

When the \`merge-ahead\` MCP server is available, call its \`check_files\` tool with
the files you plan to edit before you start a change. A file reported "in use" has
changes in progress from another agent. You can still edit it: keep to other lines,
and tell the user before changing theirs, because both changes will have to be
merged.`;
