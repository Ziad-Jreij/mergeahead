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

// baseRange plus whether the hunk only inserts lines, which `collide` needs.
export function baseSpan(h) {
  return { ...baseRange(h), insertion: hasBase(h) && h.oldCount === 0 };
}

// Would git report a merge conflict between these two changes? Each is a span
// in the committed file: { start, end, insertion }. The rules are git's, as
// measured with `git merge-file` (test/agent-mode.js checks them against it):
//
//   two changes to existing lines   conflict on the same OR adjacent lines
//   an insertion after line p       conflicts with a change to line p or p+1,
//                                   i.e. exactly its [p, p+1] span
//   two insertions                  conflict only at the same spot
export function collide(a, b) {
  if (a.insertion && b.insertion) return a.start === b.start;
  if (a.insertion || b.insertion) return overlaps(a, b);
  return a.start <= b.end + 1 && b.start <= a.end + 1;
}

// Map lines start..end of MY working tree to a span of the committed file,
// through my own pending hunks for that file.
//
// A line inside one of my changed hunks has no single committed-file line: it
// maps to that hunk's whole footprint. (Mapping it to the hunk's first line,
// as this once did, shrank an edit inside my own rewrite to one line and
// missed the other agent's change further down the same block.)
export function toBaseRange(start, end, myHunks = []) {
  const sorted = [...myHunks].filter(hasBase).sort((a, b) => a.start - b.start);
  const map = (line) => {
    let offset = 0;
    for (const h of sorted) {
      const newCount = h.newCount ?? h.end - h.start + 1;
      if (newCount === 0) {
        // A pure deletion is reported at the line BEFORE the removed block
        // (`@@ -10,5 +9,0 @@`), so that line itself is unaffected.
        if (line <= h.start) break;
      } else {
        if (line < h.start) break;
        if (line < h.start + newCount) return baseSpan(h);
      }
      offset += newCount - h.oldCount;
    }
    return { start: line - offset, end: line - offset, insertion: false };
  };
  const a = map(start);
  const b = map(end);
  return {
    start: Math.min(a.start, b.start),
    end: Math.max(a.end, b.end),
    // Still an insertion only if the edit stays inside one inserted block of mine.
    insertion: a.insertion && b.insertion && a.start === b.start,
  };
}

// One working-tree line, mapped to the committed file. Kept for callers that
// need a single number: the start of toBaseRange's span.
export function toBase(line, myHunks = []) {
  return toBaseRange(line, line, myHunks).start;
}

export function overlaps(a, b) {
  return a.start <= b.end && b.start <= a.end;
}
