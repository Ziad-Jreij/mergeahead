// Merge Ahead — PreToolUse slow path (docs/design/roadmap.md Phase 1.4).
//
// Only reached when hooks/pre-edit.sh has already found that the edit mentions
// a symbol in flight somewhere on the team. That gate is deliberately crude, so
// most of what arrives here is still a false positive — this is where the
// qualified-name rules, the durability floor, and ranking are applied.
//
// CONTRACT (verified against the Claude Code hooks documentation):
//   in  — PreToolUse JSON on stdin: { cwd, tool_name, tool_input, ... }
//   out — exit 0, with JSON on stdout carrying hookSpecificOutput.additionalContext,
//         which the developer's agent sees and can act on.
//
// WE NEVER DENY. No "deny", no exit 2, ever. Contract warnings are advisory:
// Merge Ahead reports, the developer's own agent decides. The one escalation is the
// agent-mode guard (hooks/overlap.js): when this edit overlaps lines another
// agent has uncommitted, it returns permissionDecision "ask", which hands the
// decision to the HUMAN. Merge Ahead itself still changes nothing.
//
// Any failure exits 0 silently. A coordination tool must never be the reason
// somebody cannot edit their own file.

import { read, mirrorDir } from "../connector/mirror.js";
import { evaluateEdit, GUARD_MODES } from "./evaluate.js";
import { readFileSync, writeFileSync, renameSync } from "fs";
import { join } from "path";
import { append, excerpt } from "../connector/eventlog.js";
import { agentFrom, normalizePreEdit, renderPreEdit, contextBeforeEdit, canAsk, callKey } from "./agents.js";
import { hold } from "./pending.js";

function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (data += c));
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(""));
  });
}

// Soft notes ("another agent is elsewhere in this file") are said once per
// session per file per agent. Repeating them on every edit is how a hook gets
// uninstalled. Hard overlaps are never deduplicated: a human who said no once
// must be asked again if the agent retries.
function seenBefore(repo, key) {
  const file = join(mirrorDir(repo), "seen.json");
  let seen = {};
  try {
    seen = JSON.parse(readFileSync(file, "utf8"));
  } catch {}
  if (seen[key]) return true;
  const now = Date.now();
  seen[key] = now;
  // Keep it small: a day of history, at most 500 keys.
  const kept = Object.entries(seen)
    .filter(([, t]) => now - t < 24 * 3600 * 1000)
    .slice(-500);
  try {
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(Object.fromEntries(kept)));
    renameSync(tmp, file);
  } catch {}
  return false;
}

// AHEAD_GUARD: "ask" (default) asks the human on a hard overlap; "warn" only
// tells the agent; "off" disables the cross-worktree guard.
function guardMode(state) {
  const m = String(process.env.AHEAD_GUARD || state?.guard || "ask").toLowerCase();
  return GUARD_MODES.includes(m) ? m : "ask";
}

async function main() {
  const raw = await readStdin();
  if (!raw) return;

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return; // malformed input is not our problem to report
  }
  // Cursor, Copilot and Codex arrive in Claude Code's shape. A patch over
  // several files is several edits, each checked.
  const agent = agentFrom();
  const original = payload;
  const edits = [].concat(normalizePreEdit(agent, payload) || []);
  if (!edits.length) return;

  const repo = process.argv[2] || edits[0].cwd || process.cwd();
  const state = read(repo);
  if (!state) return;

  const sections = [];
  let ask = null;
  for (const edit of edits) ask = check(repo, state, edit, sections) || ask;

  // Nobody to answer (Codex, Copilot without prompts): the overlap is a note
  // for the agent instead, and a notice for the person where the agent shows one.
  let notice = null;
  if (ask && !canAsk(agent)) [notice, ask] = [ask, null];
  const context = sections.join("\n\n");
  // Copilot hears the context after the edit (hooks/post-edit.js).
  if (context && !contextBeforeEdit(agent)) hold(repo, callKey(original), context);
  const out = renderPreEdit(agent, { context, ask, notice });
  if (out) process.stdout.write(out);
}

// Every check for one edit (hooks/evaluate.js), then what only the hook does:
// say a soft note once, and log what was said. Adds the notes to `sections`;
// returns the question for the human, if there is one.
function check(repo, state, edit, sections) {
  const guard = guardMode(state);
  const { findings } = evaluateEdit(state, edit, { guard });
  const session = edit.session_id || "";
  const tool = edit.tool_name || "";
  let ask = null;
  for (const f of findings) {
    const key = onceKey(f, session);
    if (key && seenBefore(repo, key)) continue;
    sections.push(f.message);
    if (f.question && guard === "ask" && !ask) ask = f.question;
    append(repo, logEntry(f, state, tool));
  }
  return ask;
}

// Soft notes are said once per session; hard ones every time, and contract
// warnings every time (each is about the code being written right now).
function onceKey(f, session) {
  if (f.kind === "overlap" && f.severity === "soft") {
    return `${session}|${f.file}|${f.overlap.others.map((o) => o.username).sort().join(",")}`;
  }
  if (f.kind === "drift" && f.severity === "soft") return `drift|${session}|${f.file}`;
  // Keyed on the change itself (`after`), so a second change to the same
  // function is news again in the same session.
  if (f.kind === "crossfile") {
    return `xref|${session}|${f.uses.map((u) => `${u.username}:${u.file}:${u.name}:${u.after || u.kind}`).sort().join(",")}`;
  }
  return null;
}

// What goes in events.jsonl (connector/eventlog.js), per kind.
function logEntry(f, state, tool) {
  const me = state.me || null;
  if (f.kind === "contract") {
    // The prevented-break log (docs/design/roadmap.md 1.6).
    return {
      type: "warning", me, tool, file: f.file,
      hits: f.hits.map((h) => ({
        symbol: h.symbol,
        kind: h.kind,
        branch: h.branch,
        username: h.username,
        durability: h.durability,
        replacement: h.replacement || null,
      })),
      excerpt: excerpt(f.text, f.hits.map((h) => h.symbol)),
    };
  }
  if (f.kind === "overlap") {
    return { type: "overlap", me: f.overlap.me, tool, file: f.file, hard: f.overlap.hard, with: f.overlap.others.map((o) => o.username) };
  }
  if (f.kind === "drift") {
    return { type: "drift", me, tool, file: f.file, hard: f.drift.hard, commits: f.drift.commits };
  }
  return {
    type: "xref", me, tool, file: f.file,
    uses: f.uses.map((u) => ({ name: u.name, file: u.file, kind: u.kind, username: u.username })),
  };
}

main().catch(() => {
  // Silent. Never let a coordination tool break somebody's edit.
});
