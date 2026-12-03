// The main checkout has moved under this worktree: the file being edited has
// changed on the main branch since this branch started.
//
// Agent mode only. Both sides are diffs from the same branch point
// (connector/gitDiff.js), so the line rules are the same as between agents:
// an edit on the lines that changed on the main branch will conflict when
// this branch is merged (a question for the human, as for another agent's
// lines); an edit elsewhere in such a file is a note, once per session.
// Rebasing now keeps the conflict small; Merge Ahead only says so.
//
// Pure apart from reading the edited file and resolving symlinks in its path.

import { readFileSync } from "fs";
import { relative, sep, isAbsolute } from "path";
import { ownerOf, editRange, overlapsHunks, spanOf, excerptOf } from "./overlap.js";
import { canonicalPath } from "../connector/worktrees.js";

export function findDrift(state, payload, { read = (p) => readFileSync(p, "utf8"), canon = canonicalPath } = {}) {
  if (!state || state.mode !== "agents" || !Array.isArray(state.drift) || !state.drift.length) return null;
  const input = payload.tool_input || {};
  const abs = String(input.file_path || input.notebook_path || "");
  if (!abs || !isAbsolute(abs)) return null;

  let where = abs;
  let owner = ownerOf(abs, state.worktrees || {});
  if (!owner) {
    where = canon(abs);
    owner = ownerOf(where, state.worktrees || {});
  }
  // Only for the worktree this mirror belongs to: drift is per branch.
  if (!owner || (state.me && owner.name !== state.me)) return null;
  const file = relative(owner.root, where).split(sep).join("/");
  const d = state.drift.find((x) => x.file === file);
  if (!d) return null;

  let current = null;
  try { current = read(abs); } catch { current = null; }
  const toolName = payload.tool_name || "";
  const range = current == null && toolName !== "Write" ? null : editRange(toolName, input, current);
  const mine = (state.files || []).find((f) => f.file === file && f.username === owner.name)?.hunks || [];
  return { file, me: owner.name, ...d, hard: overlapsHunks(range, d.hunks, mine, { binary: d.binary }) };
}

export function renderDrift(dr) {
  const landed = dr.commits ? `${dr.commits} commit${dr.commits === 1 ? "" : "s"} on the main branch` : "the main branch";
  const span = spanOf(dr.hunks || []);
  const at = span ? ` at ${span}` : "";
  const ex = excerptOf(dr);
  const context =
    `Merge Ahead: \`${dr.file}\` has changed on the main branch since this branch started ` +
    `(${landed}${at}).` +
    (dr.hard ? " This edit is on those lines." : " This edit is in a different part of the file.") +
    (ex ? `\n\nWhat changed on the main branch:\n\`\`\`diff\n${ex}\n\`\`\`` : "") +
    `\n\n${dr.hard
      ? "Merging this branch as it is will conflict here. Tell the user, and consider rebasing onto the main branch first so you build on the current code."
      : "Read what changed before you depend on this code; rebasing onto the main branch soon keeps the eventual merge small."}\n` +
    `Merge Ahead is read-only and has changed nothing.`;
  const reason = dr.hard
    ? `Merge Ahead: the main branch changed ${dr.file}${at} after this branch started, and this edit overlaps those lines. ` +
      `Rebasing first avoids a merge conflict.`
    : null;
  return { context, reason };
}
