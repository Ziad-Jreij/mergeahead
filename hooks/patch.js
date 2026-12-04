// The `apply_patch` format, read into edits the guard can place on lines.
//
// GitHub Copilot (CLI and the VS Code Agents window) and OpenAI Codex write
// files with one tool, `apply_patch`, whose argument is a patch in this shape
// rather than structured fields:
//
//   *** Begin Patch
//   *** Update File: /abs/or/relative/path.py
//   *** Move to: new/path.py            (optional)
//   @@ def login(email, password):      (optional anchor line)
//    a context line
//   -a removed line
//   +an added line
//   *** End of File                     (optional)
//   *** Add File: path                  (every line starts with +)
//   *** Delete File: path
//   *** End Patch
//
// Each file becomes what the rest of the guard already understands, in Claude
// Code's terms: an update is a MultiEdit whose old_string/new_string pairs are
// each chunk's context-plus-removed and context-plus-added lines (so
// hooks/overlap.js finds them in the current file), an added file is a Write,
// and a deleted file is a Write of nothing (it collides with any change).
//
// Pure: no I/O. Tested in test/agents.js.

import { isAbsolute, resolve } from "path";

const FILE = /^\*\*\* (Update|Add|Delete) File: (.+)$/;
const MOVE = /^\*\*\* Move to: (.+)$/;

export function isPatch(text) {
  return typeof text === "string" && /^\*\*\* (Begin Patch|Update File: |Add File: |Delete File: )/m.test(text);
}

// -> [{ file, kind: "update" | "add" | "delete", chunks: [{ old, new }], content, moveTo }]
// Paths are made absolute against `base`. Anything unreadable is skipped:
// a patch we cannot understand produces no edits, never an error.
export function parsePatch(text, base = process.cwd()) {
  if (!isPatch(text)) return [];
  const abs = (p) => {
    const s = p.trim();
    return isAbsolute(s) ? s : resolve(base, s);
  };
  const files = [];
  let cur = null;
  let chunk = null;

  const closeChunk = () => {
    if (cur && chunk && (chunk.oldLines.length || chunk.newLines.length)) {
      // A chunk that only adds lines has no old text to find; its anchor line
      // (the "@@ def login(...)" header) says where it goes.
      const anchorOnly = !chunk.oldLines.length && chunk.anchor;
      const oldLines = anchorOnly ? [chunk.anchor] : chunk.oldLines;
      const newLines = anchorOnly ? [chunk.anchor, ...chunk.newLines] : chunk.newLines;
      cur.chunks.push({ old: oldLines.join("\n"), new: newLines.join("\n") });
    }
    chunk = null;
  };
  const closeFile = () => {
    closeChunk();
    if (cur) {
      if (cur.kind === "add") cur.content = cur.added.join("\n");
      delete cur.added;
      files.push(cur);
    }
    cur = null;
  };

  for (const line of String(text).split("\n")) {
    const f = line.match(FILE);
    if (f) {
      closeFile();
      cur = { file: abs(f[2]), kind: f[1].toLowerCase(), chunks: [], added: [], content: f[1] === "Delete" ? "" : undefined, moveTo: null };
      continue;
    }
    if (line.startsWith("*** End Patch")) { closeFile(); continue; }
    if (!cur || line.startsWith("*** Begin Patch") || line.startsWith("*** End of File")) continue;
    const m = line.match(MOVE);
    if (m) { cur.moveTo = abs(m[1]); continue; }

    if (cur.kind === "add") {
      if (line.startsWith("+")) cur.added.push(line.slice(1));
      continue;
    }
    if (cur.kind !== "update") continue;

    if (line.startsWith("@@")) {
      closeChunk();
      const anchor = line.replace(/^@@\s?/, "");
      chunk = { anchor: anchor.trim() ? anchor : "", oldLines: [], newLines: [] };
      continue;
    }
    chunk ||= { anchor: "", oldLines: [], newLines: [] };
    if (line.startsWith("+")) chunk.newLines.push(line.slice(1));
    else if (line.startsWith("-")) chunk.oldLines.push(line.slice(1));
    else {
      // Context: a leading space, or a bare empty line some models emit.
      const ctx = line.startsWith(" ") ? line.slice(1) : line;
      chunk.oldLines.push(ctx);
      chunk.newLines.push(ctx);
    }
  }
  closeFile();
  // A trailing empty context line from the final newline is not part of any edit.
  for (const f of files) {
    for (const c of f.chunks) {
      while (c.old.endsWith("\n") && c.new.endsWith("\n")) {
        c.old = c.old.slice(0, -1);
        c.new = c.new.slice(0, -1);
      }
    }
  }
  return files;
}

// Each patched file as a Claude Code-shaped edit: { tool_name, tool_input }.
export function patchEdits(text, base) {
  return parsePatch(text, base).map((f) => {
    if (f.kind === "add" || f.kind === "delete") {
      return { tool_name: "Write", tool_input: { file_path: f.file, content: f.content ?? "" } };
    }
    // A move rewrites the file at its old path: as heavy as replacing it.
    if (f.moveTo && !f.chunks.length) {
      return { tool_name: "Write", tool_input: { file_path: f.file, content: "" } };
    }
    const edits = f.chunks.map((c) => ({ old_string: c.old, new_string: c.new }));
    return edits.length === 1
      ? { tool_name: "Edit", tool_input: { file_path: f.file, ...edits[0] } }
      : { tool_name: "MultiEdit", tool_input: { file_path: f.file, edits } };
  });
}
