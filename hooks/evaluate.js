// Merge Ahead: every check for one edit, as data (docs/design/integration.md).
//
// The pre-edit hook used to find, word and act on each finding in one pass.
// This module only finds and words them. What has side effects stays with the
// caller (hooks/pre-edit.js): reading AHEAD_GUARD, saying a soft note once per
// session (seen.json), and the event log. That way a later `ahead check` or a
// library gives the same answer the hooks give.
//
// It reads the edited file (to see which lines really change) and resolves
// symlinks in its path, through the `read` and `canon` it is given or, when
// they are left out, the checks' own defaults (readFileSync, realpath). It
// reads no environment and writes nothing.
//
// Read-only by construction: an action is "none", "note" or "ask". There is no
// value for deny or allow, so no caller can be handed one.

import { findOverlap, renderOverlap } from "./overlap.js";
import { findUses, renderUses } from "./crossfile.js";
import { findDrift, renderDrift } from "./drift.js";
import { fromEntries, match } from "../server/registry.js";

const MAX_SHOWN = 3;

// AHEAD_GUARD values: "ask" asks the human on a hard overlap; "warn" only
// tells the agent; "off" turns off the checks between worktrees.
export const GUARD_MODES = ["ask", "warn", "off"];

// What is this edit about to put into the file?
//
// Write gives whole content; Edit gives the replacement. We look at the NEW text
// specifically: the question is what the agent is about to depend on, not what
// was there before.
export function textOf(toolName, input) {
  if (!input) return "";
  if (toolName === "Write") return String(input.content || "");
  if (toolName === "Edit") {
    return [input.new_string, input.old_string].filter(Boolean).map(String).join("\n");
  }
  if (toolName === "MultiEdit" && Array.isArray(input.edits)) {
    return input.edits.flatMap((e) => [e?.new_string, e?.old_string]).filter(Boolean).map(String).join("\n");
  }
  if (toolName === "NotebookEdit") return String(input.new_source || "");
  // An edit an adapter could not place on lines (Cursor's code_edit) still
  // carries its new text: check that for contracts in flight.
  return String(input.new_string || input.content || "");
}

// Only what the edit WRITES. Replacing an old call to login() with something
// else is moving away from it, not depending on it.
function newTextOf(toolName, input) {
  if (!input) return "";
  if (toolName === "Write") return String(input.content || "");
  if (toolName === "MultiEdit" && Array.isArray(input.edits)) {
    return input.edits.map((e) => e?.new_string).filter(Boolean).map(String).join("\n");
  }
  if (toolName === "NotebookEdit") return String(input.new_source || "");
  return String(input.new_string || input.content || "");
}

function renderContracts(hits) {
  const lines = [];

  for (const h of hits.slice(0, MAX_SHOWN)) {
    const what =
      h.kind === "removed"
        ? "is being REMOVED"
        : h.kind === "added"
        ? "was ADDED"
        : `is changing (${h.kind})`;
    let line = `- \`${h.symbol}\` ${what} on \`${h.branch}\` by ${h.username} (${h.durability}).`;
    if (h.replacement) line += ` Replaced by \`${h.replacement}\`.`;
    if (h.note) line += `\n  ${h.note}`;
    if (h.intent) line += `\n  Branch intent: ${h.intent}`;
    lines.push(line);
  }

  return `Merge Ahead: contracts in flight on other branches that this edit depends on:

${lines.join("\n")}

Write against the new shape rather than the one currently in this working tree.
This is advisory: Merge Ahead has read-only access and has changed nothing.`;
}

const names = (rows) => [...new Set(rows.map((r) => r.username).filter(Boolean))];

// The verdict for one edit.
//
//   state - the local mirror (connector/mirror.js project())
//   edit  - one edit in Claude Code's shape, as hooks/agents.js normalizePreEdit
//           returns it: { tool_name, tool_input, session_id?, cwd? }
//   guard - "ask", "warn" or "off" (see GUARD_MODES), any case; anything else is "ask"
//   read, canon - file reader and symlink resolver, passed to the checks
//
// Returns { action, findings, messages }. Each finding has kind, severity,
// file (relative to its worktree where known, else the path as given), with
// (other participants), message (the note for the agent), question (for the
// human, when it is hard) and the raw result under a kind-specific name
// (hits, overlap, drift, uses) for callers that log or deduplicate.
// Findings come in a fixed order: contract, overlap, drift, crossfile.
export function evaluateEdit(state, edit, { guard = "ask", read, canon } = {}) {
  const g = String(guard).toLowerCase();
  const mode = GUARD_MODES.includes(g) ? g : "ask";
  const findings = [];
  if (!state || !edit) return verdict(findings, mode);
  const toolName = edit.tool_name || "";
  const input = edit.tool_input || {};
  const path = String(input.file_path || input.notebook_path || "");

  // 1. Contracts in flight on other branches (team mode's catch). Never a
  // question, and never turned off by the guard mode, which is about worktrees.
  const text = textOf(toolName, input);
  if (text && state.contracts && state.contracts.length) {
    const registry = fromEntries(state.contracts);
    const hits = match(registry, text, { excludeDev: state.me || undefined, limit: MAX_SHOWN });
    if (hits.length) {
      findings.push({
        kind: "contract", severity: "soft", file: path, with: names(hits),
        message: renderContracts(hits), question: null, hits, text,
      });
    }
  }

  if (mode === "off") return verdict(findings, mode);

  // 2. Another agent in this file right now (agent mode's guard).
  const overlap = findOverlap(state, edit, { read, canon });
  if (overlap) {
    const { context, reason } = renderOverlap(overlap);
    findings.push({
      kind: "overlap", severity: overlap.hard ? "hard" : "soft", file: overlap.file,
      with: names(overlap.others), message: context, question: overlap.hard ? reason : null, overlap,
    });
  }

  // 2b. The main branch moved under this worktree (agent mode): this file has
  // changed there since the branch started. Same rules as another agent's lines.
  const drift = findDrift(state, edit, { read, canon });
  if (drift) {
    const { context, reason } = renderDrift(drift);
    findings.push({
      kind: "drift", severity: drift.hard ? "hard" : "soft", file: drift.file,
      with: [], message: context, question: drift.hard ? reason : null, drift,
    });
  }

  // 3. Code another agent is changing in a different file (agent mode): a
  // call to login(email, password) while they make it login(token). A note,
  // never a question.
  const uses = findUses(state, edit, newTextOf(toolName, input), { canon });
  if (uses.length) {
    findings.push({
      kind: "crossfile", severity: "soft", file: path, with: names(uses),
      message: renderUses(uses), question: null, uses,
    });
  }

  return verdict(findings, mode);
}

// "ask" only when the guard asks and a finding is hard; the first question
// wins (an overlap with another agent before the main branch moving).
function verdict(findings, mode) {
  const question = mode === "ask" ? findings.find((f) => f.question)?.question || null : null;
  return {
    action: question ? "ask" : findings.length ? "note" : "none",
    findings,
    messages: { agent: findings.map((f) => f.message).join("\n\n"), user: question },
  };
}
