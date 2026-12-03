// The prevented-break log (docs/design/roadmap.md Phase 1.6, risk R2).
//
// Merge Ahead's value is incidents that did not happen, and nobody notices an incident
// that did not happen. That is the security-vendor problem: it makes the first
// sale possible and the renewal hard. This file is the evidence. Every time a
// hook actually says something it is recorded here, and outcomes() later checks
// whether the code the warning was about still depends on the stale contract.
//
// PRIVATE TO THE DEVELOPER'S MACHINE. Written beside the local mirror, in the
// user cache directory — never in the repository (the connector is read-only
// against the working tree), and never sent to the server.
//
// ONLY THE HOOKS' SLOW PATHS WRITE HERE. hooks/pre-edit.sh exits from shell
// before Node starts whenever there is nothing to say, so logging adds nothing
// to the budget of an ordinary edit.
//
// Logging must never break an edit or a session: every write swallows its own
// failure.

import { appendFileSync, readFileSync, existsSync, statSync, renameSync, mkdirSync } from "fs";
import { join, relative, isAbsolute } from "path";
import { mirrorDir } from "./mirror.js";
import { mentions } from "../server/registry.js";

const MAX_BYTES = 1024 * 1024; // rotate once, keep one previous file
const EXCERPT_LINES = 3;
const EXCERPT_CHARS = 160;

export function logPath(repoPath) {
  return join(mirrorDir(repoPath), "events.jsonl");
}

// Append one event. Returns false instead of throwing on any failure.
export function append(repoPath, event) {
  try {
    const dir = mirrorDir(repoPath);
    const file = logPath(repoPath);
    mkdirSync(dir, { recursive: true });
    if (existsSync(file) && statSync(file).size > MAX_BYTES) renameSync(file, `${file}.1`);
    appendFileSync(file, JSON.stringify({ at: Date.now(), ...event }) + "\n");
    return true;
  } catch {
    return false;
  }
}

// Read events at or after `since` (ms). A torn line — a crash mid-append — is
// skipped rather than making the whole log unreadable.
export function read(repoPath, { since = 0 } = {}) {
  const file = logPath(repoPath);
  if (!existsSync(file)) return [];
  const out = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if ((e.at || 0) >= since) out.push(e);
    } catch {
      // skip
    }
  }
  return out;
}

// The few lines of what the agent was about to write that actually touch the
// warned symbols. Enough to recognise the moment later without storing the
// whole file.
export function excerpt(text, symbols) {
  return String(text || "")
    .split("\n")
    .filter((line) => symbols.some((s) => mentions(line, s)))
    .slice(0, EXCERPT_LINES)
    .map((l) => (l.length > EXCERPT_CHARS ? `${l.slice(0, EXCERPT_CHARS)}…` : l));
}

// What happened to each warning, judged from the file as it is on disk now.
//
//   heeded  the file exists and no longer depends on the stale symbol
//   stale   the file still depends on it — ignored, or not fixed yet
//   absent  the file is not on disk: the write was rejected, or it was deleted
//
// One row per distinct file × symbol × branch, however many times it fired —
// an agent editing the same file five times is one warning, not five.
//
// HEEDED IS EVIDENCE, NOT PROOF. The code may have changed for another reason,
// or the branch may have landed and been pulled. The report says so. What it
// cannot do is overclaim the other way: a file that still names the stale
// symbol is never counted as a catch.
export function outcomes(repoPath, events) {
  const byKey = new Map();
  for (const e of events) {
    if (e.type !== "warning") continue;
    for (const h of e.hits || []) {
      const key = `${e.file} ${h.symbol} ${h.branch}`;
      const prev = byKey.get(key);
      byKey.set(key, {
        ...h,
        file: e.file,
        firstAt: prev ? prev.firstAt : e.at,
        lastAt: e.at,
        times: (prev ? prev.times : 0) + 1,
        excerpt: prev ? prev.excerpt : e.excerpt || [],
      });
    }
  }

  const rows = [];
  for (const w of byKey.values()) {
    const abs = isAbsolute(w.file) ? w.file : join(repoPath, w.file);
    let outcome = "absent";
    if (existsSync(abs)) {
      let content = "";
      try {
        content = readFileSync(abs, "utf8");
      } catch {
        content = "";
      }
      outcome = mentions(content, w.symbol) ? "stale" : "heeded";
    }
    rows.push({ ...w, rel: relative(repoPath, abs), outcome });
  }
  return rows.sort((a, b) => a.firstAt - b.firstAt);
}
