// Line-range helpers shared by the server's conflict heuristic and the
// pre-edit hook. Pure, dependency-free, cheap to import.
//
// Every hunk carries two coordinate systems (connector/gitDiff.js):
//
//   start/end                      lines in that developer's working tree
//   oldStart/oldCount/newCount     where the change sits in the committed file
//
// Working-tree lines are NOT comparable across trees: each tree's own edits
// shift everything below them. The committed file is the one coordinate system
// two worktrees branched from the same commit share, so comparisons happen there.

// A hunk's footprint in the committed file. An insertion (oldCount 0) sits
// between oldStart and oldStart + 1.
export function baseRange(h) {
  if (h.oldStart === undefined) return { start: h.start, end: h.end };
  if (h.oldCount === 0) return { start: h.oldStart, end: h.oldStart + 1 };
  return { start: h.oldStart, end: h.oldStart + h.oldCount - 1 };
}

export function hasBase(h) {
  return h && h.oldStart !== undefined;
}

// Map a line of MY working tree back to the committed file, through my own
// pending hunks for that file. A line inside one of my own changed hunks maps
// to where that hunk sits in the committed file.
export function toBase(line, myHunks = []) {
  let offset = 0;
  const sorted = [...myHunks].filter(hasBase).sort((a, b) => a.start - b.start);
  for (const h of sorted) {
    const newCount = h.newCount ?? h.end - h.start + 1;
    if (line < h.start) break;
    if (newCount > 0 && line < h.start + newCount) return h.oldStart;
    offset += newCount - h.oldCount;
  }
  return line - offset;
}

export function overlaps(a, b) {
  return a.start <= b.end && b.start <= a.end;
}
