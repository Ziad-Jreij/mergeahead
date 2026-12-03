// The cross-file warning: this edit uses a function or class that another
// agent is removing, renaming or re-signing in a different file.
//
// Agent mode only. The same-file case is the overlap guard's (overlap.js);
// this one is what git cannot see: both files merge cleanly and the code
// breaks when it runs. Always a note for the agent, never a question for the
// human: whether the call is wrong depends on which change lands, and the
// agent is better placed to check than a permission prompt.
//
// Pure apart from resolving symlinks in the edited path.

import { relative, sep, isAbsolute } from "path";
import { usesSymbol } from "../server/symbols.js";
import { ownerOf } from "./overlap.js";
import { canonicalPath } from "../connector/worktrees.js";

const MAX_SHOWN = 3;

// state   - the local mirror (connector/mirror.js project(): `symbols`)
// payload - PreToolUse input in Claude Code's shape (hooks/agents.js)
// text    - what the edit writes and replaces (pre-edit.js textOf)
export function findUses(state, payload, text, { canon = canonicalPath } = {}) {
  if (!state || state.mode !== "agents" || !text) return [];
  const symbols = Array.isArray(state.symbols) ? state.symbols : [];
  if (!symbols.length) return [];

  // Which worktree and file is being edited: an agent is never warned about
  // its own changes, and the file another agent is changing is the overlap
  // guard's business.
  const abs = String(payload.tool_input?.file_path || payload.tool_input?.notebook_path || "");
  let me = state.me;
  let file = null;
  if (abs && isAbsolute(abs)) {
    let where = abs;
    let owner = ownerOf(abs, state.worktrees || {});
    if (!owner) {
      where = canon(abs);
      owner = ownerOf(where, state.worktrees || {});
    }
    if (owner) {
      me = owner.name;
      file = relative(owner.root, where).split(sep).join("/");
    }
  }

  const seen = new Set();
  return symbols.filter((s) => {
    const key = `${s.username}|${s.file}|${s.name}`;
    if (s.username === me || s.file === file || seen.has(key) || !usesSymbol(text, s)) return false;
    seen.add(key);
    return true;
  });
}

export function renderUses(hits) {
  const lines = hits.slice(0, MAX_SHOWN).map((s) => {
    const what = s.field ? `\`.${s.name}\`` : `\`${s.name}\``;
    const did = s.kind === "removed" ? "removed it" : s.kind === "renamed" ? "renamed it" : s.field ? "changed its type" : "changed its signature";
    const change = s.after
      ? `    before: ${s.before}\n    after:  ${s.after}`
      : `    was: ${s.before}`;
    // Landed: merged into the main branch after this branch started, so this
    // worktree still has the old version and its code will break on rebase.
    if (s.landed) {
      const landedDid = s.kind === "removed" ? "was removed" : s.kind === "renamed" ? "was renamed" : s.field ? "changed type" : "changed signature";
      return `- ${what} in \`${s.file}\` ${landedDid} on the main branch after this branch started; this worktree still has the old version.\n${change}`;
    }
    const who = `agent \`${s.username}\`${s.branch ? ` (branch \`${s.branch}\`)` : ""}`;
    return `- ${what} in \`${s.file}\`: ${who} ${did}, not merged yet.\n${change}`;
  });
  if (hits.length > MAX_SHOWN) lines.push(`- and ${hits.length - MAX_SHOWN} more.`);
  return (
    `Merge Ahead: this edit uses code that another agent is changing in a different file.\n\n` +
    `${lines.join("\n")}\n\n` +
    `Git will merge both files without a conflict, so a mismatch would only show when the code runs. ` +
    `Write against the version that will be merged, or ask the user which change should win.\n` +
    `Merge Ahead is read-only and has changed nothing.`
  );
}
