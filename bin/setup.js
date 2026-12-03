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
  cursor: "Cursor: hooks before every edit and at session start, plus the MCP tool",
  codex: "Codex CLI: the MCP tool, and a line in ~/.codex/AGENTS.md telling it to use it",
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

const isCursorHook = (h) => h && typeof h.command === "string" && /hooks\/cursor\/(pre-tool-use|session-start)\.sh$/.test(h.command);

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
    (hooks.sessionStart ||= []).push({ command: join(root, "hooks", "cursor", "session-start.sh"), timeout: 5 });
  }
  out.hooks = hooks;
  return out;
}

// ------------------------------------------------------------------ MCP, JSON style
//
// { mcpServers: { name: { command, args } } } - Cursor, Windsurf, Gemini CLI,
// Claude Desktop all read this shape.

export const MCP_NAME = "merge-ahead";

export function mcpJson(config = {}, root, { remove = false, cwdArg = null } = {}) {
  const out = structuredClone(config);
  const servers = { ...(out.mcpServers || {}) };
  delete servers[MCP_NAME];
  if (!remove) {
    servers[MCP_NAME] = {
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
// For files that are not JSON (Codex's config.toml, AGENTS.md): one block
// between marker lines, replaced or removed as a whole.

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

export const AGENT_INSTRUCTIONS = `## Parallel agents (Merge Ahead)

When the \`merge-ahead\` MCP server is available, call its \`check_files\` tool with
the files you plan to edit before you start a change. A file reported "in use" has
uncommitted changes from another agent: avoid their lines, or tell the user before
changing them, because both changes will have to be merged.`;
