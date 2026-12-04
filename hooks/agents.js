// One guard, several coding agents.
//
// The hook logic (pre-edit.js, overlap.js, session-start.js) speaks Claude
// Code's hook format. Each other agent gets a small adapter here: its hook input
// translated into that shape, and the result translated back into what that
// agent reads. The hook scripts learn which agent called them from
// AHEAD_AGENT, set by the per-agent wrappers in hooks/<agent>/.
//
// Pure: no I/O. Tested in test/agents.js.
//
// The boundary does not change with the agent: the strongest answer is "ask",
// which hands the decision to the human. Never "deny".

import { isAbsolute, resolve } from "path";
import { createHash } from "crypto";
import { isPatch, patchEdits } from "./patch.js";

export const AGENTS = ["claude", "cursor", "copilot", "codex"];

// AHEAD_AGENT is set by the wrappers in hooks/<agent>/. Without it, a hook
// started by another program is still answered in that program's format:
// GitHub Copilot runs the Claude-format hooks in a repository's
// .claude/settings.json, and Grok Build (formerly Cursor) those in
// ~/.claude/settings.json too. COPILOT_CLI is set in Copilot's hook processes,
// CURSOR_VERSION in Grok Build's (both seen in live runs, neither documented).
// Claude Code sets CLAUDE_CODE_CHILD_SESSION and CLAUDE_CODE_SESSION_ID in the
// hooks it starts, which wins over an inherited COPILOT_CLI or CURSOR_VERSION.
// CLAUDECODE does not decide: IDE extensions also set it in their integrated
// terminals, so a Copilot CLI started from one has it too. When the program
// has its own Merge Ahead hooks, the gates stay silent instead (hooks/host.sh).
const startedByClaudeCode = (env) => Boolean(env.CLAUDE_CODE_CHILD_SESSION || env.CLAUDE_CODE_SESSION_ID);

export function agentFrom(env = process.env) {
  const a = String(env.AHEAD_AGENT || "").toLowerCase();
  if (AGENTS.includes(a)) return a;
  if (env.COPILOT_CLI && !startedByClaudeCode(env)) return "copilot";
  if (env.CURSOR_VERSION && !startedByClaudeCode(env)) return "cursor";
  return "claude";
}

const first = (...xs) => xs.find((x) => x !== undefined && x !== null);

function parseMaybe(x) {
  if (typeof x !== "string") return x;
  try { return JSON.parse(x); } catch { return {}; }
}

// An edit described by named fields, whatever an agent calls them, as a
// Claude Code tool call. Decided from what is present:
//
//   old_string/new_string   a targeted replacement   -> like Claude's Edit
//   edits[]                 several replacements     -> like MultiEdit
//   content/contents        the whole file           -> like Write
//   anything else           an edit we cannot place  -> a note, never "ask"
function fromFields(input, base, fallbackFile) {
  let file = first(input.file_path, input.filePath, input.path, input.target_file, input.targetFile, fallbackFile);
  if (typeof file !== "string" || !file) return null;
  if (!isAbsolute(file)) file = resolve(base, file);

  const oldS = first(input.old_string, input.oldString, input.old_str);
  const newS = first(input.new_string, input.newString, input.new_str);
  const edits = Array.isArray(input.edits)
    ? input.edits.map((e) => ({ old_string: first(e?.old_string, e?.oldString, e?.old_str), new_string: first(e?.new_string, e?.newString, e?.new_str) }))
    : null;
  const content = first(input.content, input.contents, input.file_text, input.text);

  let tool_name = "Unknown";
  const tool_input = { file_path: file };
  if (edits) { tool_name = "MultiEdit"; tool_input.edits = edits; }
  else if (oldS !== undefined) { tool_name = "Edit"; Object.assign(tool_input, { old_string: oldS, new_string: newS ?? "" }); }
  else if (content !== undefined) { tool_name = "Write"; tool_input.content = String(content); }
  // A rewrite we cannot place (Cursor's code_edit, an insert at a line number)
  // still carries its new text, for the contract and cross-file checks.
  else if (input.code_edit !== undefined) tool_input.new_string = String(input.code_edit);
  else if (newS !== undefined) tool_input.new_string = String(newS);
  return { tool_name, tool_input };
}

// ------------------------------------------------------------------ Cursor
//
// Cursor's `preToolUse` runs before its agent's tools; file changes come
// through its "Write" tool. Its input fields are not all documented, and have
// changed between versions, so this reads every spelling seen in the wild
// (fromFields above).
//
// To see exactly what your Cursor sends: `ahead debug on`, make an edit, then
// read ~/.cache/ahead/hook-debug.jsonl.
function cursorPreEdit(p) {
  // preToolUse also fires for Read, Shell, Grep...: only edits are our business.
  if (p.tool_name && !/write|edit|replace|patch/i.test(String(p.tool_name))) return null;
  const input = parseMaybe(first(p.tool_input, p.toolInput, p.input, p.arguments)) || {};
  const roots = Array.isArray(p.workspace_roots) ? p.workspace_roots : [];
  const base = first(p.cwd, roots[0], process.cwd());
  const edit = fromFields(input, base, p.file_path) || { tool_name: "Unknown", tool_input: { file_path: undefined } };
  return {
    hook_event_name: "PreToolUse",
    ...edit,
    session_id: first(p.conversation_id, p.session_id, ""),
    cwd: base,
  };
}

// ------------------------------------------------------------------ GitHub Copilot
//
// Copilot's hooks (Copilot CLI and the VS Code Agents window; see
// docs.github.com/en/copilot/reference/hooks-reference) send
//   { sessionId, cwd, toolName, toolArgs }            from its own hook files, or
//   { session_id, cwd, tool_name, tool_input }        from a repository's
//                                                     .claude/settings.json.
// Files are usually written with `apply_patch`, whose argument is patch text
// (hooks/patch.js), even when the Claude-format input calls the tool "Edit".
// `edit` and `create` carry named fields instead. toolArgs may arrive as a JSON
// string or an object. One patch can touch several files: each becomes its own
// edit to check.
const COPILOT_EDIT = /patch|edit|write|create|replace/i;

function copilotPreEdit(p) {
  const tool = String(first(p.toolName, p.tool_name, ""));
  if (!COPILOT_EDIT.test(tool)) return null;
  const raw = first(p.toolArgs, p.tool_input);
  const base = first(p.cwd, process.cwd());
  const common = { hook_event_name: "PreToolUse", session_id: String(first(p.sessionId, p.session_id, "")), cwd: base };

  if (isPatch(raw) || isPatch(raw?.input) || isPatch(raw?.patch)) {
    const text = isPatch(raw) ? raw : isPatch(raw.input) ? raw.input : raw.patch;
    const edits = patchEdits(text, base);
    return edits.length ? edits.map((e) => ({ ...common, ...e })) : null;
  }
  const input = parseMaybe(raw);
  if (!input || typeof input !== "object") return null;
  const edit = fromFields(input, base);
  return edit ? { ...common, ...edit } : null;
}

// OpenAI Codex: Claude Code's hook shape (session_id, cwd, tool_name,
// tool_input), but its agent edits files with apply_patch, whose patch text is
// in tool_input.command (learn.chatgpt.com/docs/hooks). Paths in the patch may
// be relative to the session's directory. Bash and every other tool: not an edit.
function codexPreEdit(p) {
  const tool = String(p.tool_name || "");
  const input = p.tool_input;
  const base = first(p.cwd, process.cwd());
  const common = { hook_event_name: "PreToolUse", session_id: String(p.session_id || ""), cwd: base };
  const text = typeof input === "string" ? input : first(input?.command, input?.patch, input?.input);
  if (/^(apply_patch|Edit|Write)$/.test(tool) && isPatch(text)) {
    const edits = patchEdits(text, base);
    return edits.length ? edits.map((e) => ({ ...common, ...e })) : null;
  }
  if (!/^(Edit|Write|MultiEdit)$/.test(tool) || !input || typeof input !== "object") return null;
  const edit = fromFields(input, base);
  return edit ? { ...common, ...edit } : null;
}

// ------------------------------------------------------------------ in

// Any agent's pre-edit hook input, as Claude Code's PreToolUse payload: one
// payload, a list of them (a patch over several files), or null when the call
// is not a file edit.
export function normalizePreEdit(agent, payload = {}) {
  if (agent === "cursor") return cursorPreEdit(payload);
  if (agent === "copilot") return copilotPreEdit(payload);
  if (agent === "codex") return codexPreEdit(payload);
  return payload;
}

// The session's directory, from any agent's session-start input.
export function sessionDir(agent, payload = {}) {
  if (agent === "cursor") {
    const roots = Array.isArray(payload.workspace_roots) ? payload.workspace_roots : [];
    return first(payload.cwd, roots[0]);
  }
  return payload.cwd;
}

// Can this agent pass context to the model BEFORE the edit? Copilot's
// preToolUse output has only a permission decision and its reason. Grok Build
// (Cursor) documents agent_message only for refused actions, and in a live
// test (Grok Build, December 2026) a note sent with "allow" never reached the
// agent; with "ask" it did. For both, context for the model goes out after
// the edit, from postToolUse (hooks/pending.js).
export function contextBeforeEdit(agent) {
  return agent !== "copilot" && agent !== "cursor";
}

// Is there a person to answer an "ask"? Copilot turns an "ask" into a denial
// when nobody can answer it (autopilot, the cloud agent), and Merge Ahead never
// denies. COPILOT_ALLOW_ALL turns Copilot's prompts off (the same as
// --allow-all), so then the overlap is a note instead of a question. Copilot
// reads true, 1, yes, on or y as on, in any case, ignoring surrounding spaces
// (its CLI command reference). Codex does not support "ask" in a hook yet: it
// marks the hook failed and runs the tool, so the overlap is told to the
// agent, and shown to the person as a notice.
const COPILOT_ON = new Set(["true", "1", "yes", "on", "y"]);

export function canAsk(agent, env = process.env) {
  if (agent === "copilot") return !COPILOT_ON.has(String(env.COPILOT_ALLOW_ALL || "").trim().toLowerCase());
  if (agent === "codex") return false;
  return true;
}

// Identifies one tool call, the same before and after it runs, so the note
// held back before a Copilot edit reaches the model after it.
export function callKey(payload = {}) {
  const session = String(first(payload.sessionId, payload.session_id, payload.conversation_id, ""));
  const id = first(payload.toolCallId, payload.tool_use_id, payload.tool_call_id);
  if (id) return `${session}|${id}`;
  const args = first(payload.toolArgs, payload.tool_input, "");
  const text = typeof args === "string" ? args : JSON.stringify(args);
  return `${session}|${createHash("sha256").update(String(first(payload.toolName, payload.tool_name, ""))).update("\0").update(text).digest("hex").slice(0, 24)}`;
}

// ------------------------------------------------------------------ out

// The pre-edit verdict in the agent's own format. `context` is for the agent,
// `ask` (a reason) when a human should decide, `notice` the same reason when
// the agent cannot ask (canAsk): shown to the person where the agent has a way
// to show it. Returns a string, or null for nothing to say.
export function renderPreEdit(agent, { context, ask, notice } = {}) {
  if (agent === "codex") {
    // additionalContext reaches the model before the edit; systemMessage is
    // shown to the person. Never a permissionDecision: Codex has no "ask" yet,
    // and Merge Ahead never denies.
    if (!context && !notice) return null;
    return JSON.stringify({
      ...(notice ? { systemMessage: notice } : {}),
      hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: context || notice },
    });
  }
  if (!context && !ask) return null;
  if (agent === "copilot") {
    // Only the question goes out here; the context waits for postToolUse.
    // Never "allow": that could skip the user's own approval of the edit.
    return ask ? JSON.stringify({ permissionDecision: "ask", permissionDecisionReason: ask }) : null;
  }
  if (agent === "cursor") {
    // Grok Build (Cursor) reads permission + agent_message (for the model) +
    // user_message (for the person). A note alone waits for postToolUse
    // (contextBeforeEdit), so nothing is said here. "ask" is in its schema but
    // not enforced for preToolUse yet: the edit proceeds, and agent_message
    // still reaches the agent with an "ask". Never "allow" or "deny".
    return ask ? JSON.stringify({ permission: "ask", user_message: ask, agent_message: ask }) : null;
  }
  const out = { hookEventName: "PreToolUse", additionalContext: context || ask };
  if (ask) {
    out.permissionDecision = "ask";
    out.permissionDecisionReason = ask;
  }
  // The context has to live INSIDE hookSpecificOutput - at the top level
  // Claude Code ignores it, which is how every warning used to be dropped.
  return JSON.stringify({ hookSpecificOutput: out });
}

// The session-start briefing in the agent's own format.
export function renderSessionStart(agent, context) {
  if (!context) return null;
  if (agent === "cursor") return JSON.stringify({ additional_context: context });
  if (agent === "copilot") return JSON.stringify({ additionalContext: context });
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context } });
}

// After the edit (postToolUse in Copilot and Grok Build): the note held back
// before it.
export function renderPostEdit(agent, context) {
  if (!context) return null;
  if (agent === "cursor") return JSON.stringify({ additional_context: context });
  return JSON.stringify({ additionalContext: context });
}
