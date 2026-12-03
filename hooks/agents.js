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

export const AGENTS = ["claude", "cursor"];

export function agentFrom(env = process.env) {
  const a = String(env.AHEAD_AGENT || "claude").toLowerCase();
  return AGENTS.includes(a) ? a : "claude";
}

const first = (...xs) => xs.find((x) => x !== undefined && x !== null);

function parseMaybe(x) {
  if (typeof x !== "string") return x;
  try { return JSON.parse(x); } catch { return {}; }
}

// ------------------------------------------------------------------ Cursor
//
// Cursor's `preToolUse` runs before its agent's tools; file changes come
// through its "Write" tool. Its input fields are not all documented, and have
// changed between versions, so this reads every spelling seen in the wild and
// decides what kind of edit it is from what is present:
//
//   old_string/new_string   a targeted replacement   -> like Claude's Edit
//   edits[]                 several replacements     -> like MultiEdit
//   content/contents        the whole file           -> like Write
//   anything else           an edit we cannot place  -> a note, never "ask"
//
// To see exactly what your Cursor sends: `ahead debug on`, make an edit, then
// read ~/.cache/ahead/hook-debug.jsonl.
function cursorPreEdit(p) {
  // preToolUse also fires for Read, Shell, Grep...: only edits are our business.
  if (p.tool_name && !/write|edit|replace|patch/i.test(String(p.tool_name))) return null;
  const input = parseMaybe(first(p.tool_input, p.toolInput, p.input, p.arguments)) || {};
  const roots = Array.isArray(p.workspace_roots) ? p.workspace_roots : [];
  const base = first(p.cwd, roots[0], process.cwd());
  let file = first(input.file_path, input.filePath, input.path, input.target_file, input.targetFile, p.file_path);
  if (typeof file === "string" && file && !isAbsolute(file)) file = resolve(base, file);

  const oldS = first(input.old_string, input.oldString, input.old_str);
  const newS = first(input.new_string, input.newString, input.new_str);
  const edits = Array.isArray(input.edits)
    ? input.edits.map((e) => ({ old_string: first(e?.old_string, e?.oldString), new_string: first(e?.new_string, e?.newString) }))
    : null;
  const content = first(input.content, input.contents, input.file_text, input.text);

  let tool_name = "Unknown";
  const tool_input = { file_path: file };
  if (edits) { tool_name = "MultiEdit"; tool_input.edits = edits; }
  else if (oldS !== undefined) { tool_name = "Edit"; Object.assign(tool_input, { old_string: oldS, new_string: newS ?? "" }); }
  else if (content !== undefined) { tool_name = "Write"; tool_input.content = String(content); }
  // A rewrite we cannot place still carries the new text, for the contract check.
  else if (input.code_edit !== undefined) tool_input.new_string = String(input.code_edit);

  return {
    hook_event_name: "PreToolUse",
    tool_name,
    tool_input,
    session_id: first(p.conversation_id, p.session_id, ""),
    cwd: base,
  };
}

// ------------------------------------------------------------------ in

// Any agent's pre-edit hook input, as Claude Code's PreToolUse payload, or
// null when the call is not a file edit.
export function normalizePreEdit(agent, payload = {}) {
  if (agent === "cursor") return cursorPreEdit(payload);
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

// ------------------------------------------------------------------ out

// The pre-edit verdict in the agent's own format. `context` is for the agent,
// `ask` (a reason) when a human should decide. Returns a string, or null for
// nothing to say.
export function renderPreEdit(agent, { context, ask } = {}) {
  if (!context && !ask) return null;
  if (agent === "cursor") {
    // Cursor reads permission + agent_message (for the model) + user_message
    // (for the person). "ask" is in its schema; where a Cursor version does not
    // enforce it yet, the edit proceeds and both messages still say why.
    return JSON.stringify({
      permission: ask ? "ask" : "allow",
      agent_message: context || ask,
      ...(ask ? { user_message: ask } : {}),
    });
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
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context } });
}
