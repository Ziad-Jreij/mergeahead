// The cross-worktree guard: is another agent changing the code this edit touches?
//
// Agent mode only (`ahead up`). Each worktree's connector mirrors, locally, which
// files every other worktree has uncommitted changes in and at which lines. The
// pre-edit hook asks this module about one Edit/Write and gets back one of:
//
//   null   - nobody else is in this file. Silent (the common case).
//   soft   - another agent has changes in this file, elsewhere. A short note to
//            the agent, once per session per file, so it reads their change
//            before depending on code that is being rewritten.
//   hard   - this edit changes lines git would report as a conflict with another
//            agent's change (or writes a file this tree does not have yet). The
//            hook returns permissionDecision "ask": the HUMAN decides, because
//            both edits landing means a merge conflict later.
//
// Pure apart from reading the file being edited, which is how an edit is turned
// into line numbers, and resolving symlinks in its path. Nothing here writes to
// a repository.

import { readFileSync } from "fs";
import { relative, sep, isAbsolute } from "path";
import { baseSpan, collide, hasBase, toBaseRange } from "../server/hunks.js";
import { canonicalPath } from "../connector/worktrees.js";

const MARGIN = 1; // git conflicts on adjacent lines too, not only shared ones
const EXCERPT_LINES = 14;

// Which worktree does this absolute path belong to? Longest prefix wins,
// because Claude Code nests worktrees inside the main checkout.
export function ownerOf(absPath, worktrees = {}) {
  let best = null;
  for (const [name, root] of Object.entries(worktrees)) {
    if (!root) continue;
    if (absPath === root || absPath.startsWith(root.endsWith(sep) ? root : root + sep)) {
      if (!best || root.length > best.root.length) best = { name, root };
    }
  }
  return best;
}

// Beyond this many cells the exact diff is skipped and everything between the
// first and last changed line counts as changed: still exact for an edit in
// one place. At the limit (2000 changed lines against 2000) the diff takes
// ~16 MB and ~20 ms; one change in a 50,000-line file, ~5 ms.
const MAX_DIFF_CELLS = 4_000_000;

// The lines of `before` that `after` changes, as git's diff would report
// them: [{ start, end }] for changed or deleted lines, and
// { start: p, end: p, insertion: true } for lines inserted after line p
// (p = 0: at the top). Common lines at both ends are skipped first, so an
// edit in one place is a single exact block whatever the file's size.
export function lineChanges(before, after) {
  const a = String(before).split("\n");
  const b = String(after).split("\n");
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const A = a.slice(pre, a.length - suf);
  const B = b.slice(pre, b.length - suf);
  if (!A.length && !B.length) return [];
  const blocks =
    A.length && B.length && A.length * B.length <= MAX_DIFF_CELLS ? lcsBlocks(A, B) : [{ at: 0, count: A.length }];
  return blocks.map(({ at, count }) =>
    count ? { start: pre + at + 1, end: pre + at + count } : { start: pre + at, end: pre + at, insertion: true },
  );
}

// Longest common subsequence of two line lists; the runs between matches are
// the changed blocks, as { at: index in A, count: lines of A replaced }.
function lcsBlocks(A, B) {
  const n = A.length;
  const m = B.length;
  const W = m + 1;
  const L = new Uint32Array((n + 1) * W);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      L[i * W + j] = A[i] === B[j] ? L[(i + 1) * W + j + 1] + 1 : Math.max(L[(i + 1) * W + j], L[i * W + j + 1]);
    }
  }
  const blocks = [];
  let open = null;
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && A[i] === B[j] && L[i * W + j] === L[(i + 1) * W + j + 1] + 1) {
      if (open) blocks.push(open);
      open = null;
      i++;
      j++;
    } else if (i < n && (j === m || L[(i + 1) * W + j] >= L[i * W + j + 1])) {
      open ||= { at: i, count: 0 };
      open.count++;
      i++;
    } else {
      open ||= { at: i, count: 0 };
      j++;
    }
  }
  if (open) blocks.push(open);
  return blocks;
}

// The lines an edit changes in the CURRENT file, or:
//   { whole: true }  - the file is new to this tree, or a notebook
//   null             - unknown (old_string no longer found); treated as soft
//
// The edit is applied to the current text and the result diffed against it,
// so only lines that actually change count. An Edit's old_string usually
// carries unchanged context lines, and some agents (Grok Build) report every
// targeted edit as a Write of the whole file; neither should look like a
// change to lines it leaves as they are. `parts` keeps separate changes
// apart: edits at lines 5 and 80 touch those lines, not everything between.
export function editRange(toolName, input = {}, currentText = null) {
  if (toolName === "NotebookEdit") return { whole: true };
  if (toolName === "Write") {
    if (currentText == null || typeof input.content !== "string") return { whole: true };
    return rangeOf(lineChanges(currentText, input.content));
  }
  const edits =
    toolName === "MultiEdit" && Array.isArray(input.edits)
      ? input.edits
      : toolName === "Edit"
      ? [input]
      : [];
  if (!edits.length || currentText == null) return null;

  let text = currentText;
  let applied = 0;
  for (const e of edits) {
    const old = String(e.old_string || "");
    if (!old || !text.includes(old)) continue;
    const replacement = String(e.new_string ?? "");
    text = e.replace_all ? text.split(old).join(replacement) : text.replace(old, () => replacement);
    applied++;
  }
  if (!applied) return null;
  return rangeOf(lineChanges(currentText, text));
}

function rangeOf(parts) {
  if (!parts.length) return null;
  return {
    start: Math.min(...parts.map((p) => p.start)),
    end: Math.max(...parts.map((p) => p.end)),
    parts,
  };
}

// Lines inserted after my line p, in the committed file. Between two lines I
// have not changed, it is git's insertion span [p, p+1]; next to my own
// pending change it takes that change's whole footprint.
function insertionSpan(p, myHunks) {
  const at = toBaseRange(p, p, myHunks);
  const next = toBaseRange(p + 1, p + 1, myHunks);
  const plain = (s) => !s.insertion && s.start === s.end;
  if (plain(at) && plain(next) && next.start === at.start + 1) return { start: at.start, end: at.start + 1, insertion: true };
  return { start: Math.min(at.start, next.start), end: Math.max(at.end, next.end), insertion: false };
}

// Does my edit (lines of MY tree) touch their change?
//
// In the committed file's coordinates when the hunks carry them - both trees'
// own edits shift their line numbers - using git's own rules for what
// conflicts (server/hunks.js collide). Else in raw lines with a one-line
// margin, since git also conflicts on adjacent changes.
export function overlapsHunks(range, hunks = [], myHunks = [], { binary = false } = {}) {
  if (!range) return false;
  // Git cannot merge a binary file: any change to it collides with theirs.
  if (binary) return true;
  // Writing a file this tree does not have collides with any change of theirs to it.
  if (range.whole) return hunks.length > 0;
  const parts = range.parts || [range];
  return parts.some((p) =>
    hunks.some((h) =>
      hasBase(h)
        ? collide(p.insertion ? insertionSpan(p.start, myHunks) : toBaseRange(p.start, p.end, myHunks), baseSpan(h))
        : p.start <= h.end + MARGIN && h.start - MARGIN <= p.end,
    ),
  );
}

export function spanOf(hunks) {
  if (!hunks.length) return "";
  const s = Math.min(...hunks.map((h) => h.start));
  const e = Math.max(...hunks.map((h) => h.end));
  return s === e ? `line ${s}` : `lines ${s}–${e}`;
}

// The whole decision for one tool call.
//
//   state   - the local mirror (connector/mirror.js project())
//   payload - the PreToolUse input
//   read    - injectable file reader, for tests
//   canon   - injectable symlink resolver, for tests
export function findOverlap(
  state,
  payload,
  { read = (p) => readFileSync(p, "utf8"), canon = canonicalPath } = {},
) {
  if (!state || state.mode !== "agents" || !Array.isArray(state.files)) return null;
  const toolName = payload.tool_name || "";
  const input = payload.tool_input || {};
  const abs = String(input.file_path || input.notebook_path || "");
  if (!abs || !isAbsolute(abs)) return null;

  // Worktree roots are stored with symlinks resolved; the path Claude Code sends
  // may not be (macOS /tmp -> /private/tmp, a symlinked projects folder).
  let where = abs;
  let owner = ownerOf(abs, state.worktrees);
  if (!owner) {
    where = canon(abs);
    owner = where === abs ? null : ownerOf(where, state.worktrees);
  }
  if (!owner) return null; // not inside any worktree Merge Ahead is watching
  const file = relative(owner.root, where).split(sep).join("/");

  const others = state.files.filter((f) => f.file === file && f.username !== owner.name);
  if (!others.length) return null;

  let current = null;
  try {
    current = read(abs);
  } catch {
    current = null; // a new file in this tree
  }
  const range =
    current == null && toolName !== "Write" ? null : editRange(toolName, input, current);

  const mine = state.files.find((f) => f.file === file && f.username === owner.name)?.hunks || [];
  const rows = others.map((o) => ({ ...o, hard: overlapsHunks(range, o.hunks, mine, { binary: o.binary }) }));
  return {
    file,
    me: owner.name,
    range,
    others: rows,
    hard: rows.some((r) => r.hard),
  };
}

export function excerptOf(row) {
  if (!row.excerpt) return null;
  const lines = row.excerpt
    .split("\n")
    .filter((l) => !/^(diff --git|index |--- |\+\+\+ |new file mode|deleted file mode)/.test(l));
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  const cut = lines.slice(0, EXCERPT_LINES);
  if (lines.length > EXCERPT_LINES) cut.push("…");
  return cut.join("\n");
}

// Text for the agent (additionalContext) and, when hard, a one-line reason
// for the human's permission prompt.
export function renderOverlap(ov) {
  const parts = [];
  for (const o of ov.others) {
    const span = spanOf(o.hunks || []);
    const where = o.untracked
      ? "is creating this file too"
      : o.binary
      ? "has changed this binary file"
      : span
      ? `has changes in progress at ${span}`
      : "has changes in progress in it";
    const branch = o.branch ? ` (branch \`${o.branch}\`)` : "";
    let line = `- Agent \`${o.username}\`${branch} ${where}`;
    line += o.hard
      ? ", and your edit overlaps those lines."
      : ". Your edit is in a different part of the file.";
    const ex = excerptOf(o);
    if (ex) line += `\n  Their change so far:\n\`\`\`diff\n${ex}\n\`\`\``;
    else if (o.excerpt === null) line += " (their diff is not shared: private file or sharing off)";
    parts.push(line);
  }

  const advice = ov.hard
    ? "Both edits landing means a merge conflict when these worktrees are merged. " +
      "Keep out of their lines if you can (build on their version of this code, or put your change elsewhere), " +
      "and tell the user about the overlap before continuing."
    : "Git can probably merge both changes, but read theirs before you depend on code they are rewriting.";

  const context =
    `Merge Ahead: another agent is working in \`${ov.file}\` right now.\n\n${parts.join("\n")}\n\n${advice}\n` +
    `Merge Ahead is read-only and has changed nothing.`;

  let reason = null;
  if (ov.hard) {
    const who = ov.others.filter((o) => o.hard);
    const quoted = who.map((o) => `"${o.username}"`);
    const names = quoted.length > 1 ? `${quoted.slice(0, -1).join(", ")} and ${quoted.at(-1)}` : quoted[0];
    // A binary change (or one with no line ranges) has no "at lines ...".
    const span = who.length === 1 && !who[0].untracked ? spanOf(who[0].hunks || []) : "";
    const at = span ? ` at ${span}` : "";
    reason =
      `Merge Ahead: ${who.length > 1 ? "agents" : "agent"} ${names} ${who.length > 1 ? "have" : "has"} changes in progress in ${ov.file}${at}, and this edit overlaps them. ` +
      `If both land, git will report a merge conflict.`;
  }
  return { context, reason };
}
