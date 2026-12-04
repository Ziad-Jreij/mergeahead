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
import { findOverlap, renderOverlap } from "./overlap.js";
import { findUses, renderUses } from "./crossfile.js";
import { findDrift, renderDrift } from "./drift.js";
import { readFileSync, writeFileSync, renameSync } from "fs";
import { join } from "path";
import { fromEntries, match } from "../server/registry.js";
import { append, excerpt } from "../connector/eventlog.js";
import { agentFrom, normalizePreEdit, renderPreEdit, contextBeforeEdit, canAsk, callKey } from "./agents.js";
import { hold } from "./pending.js";

const MAX_SHOWN = 3;

function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (data += c));
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(""));
  });
}

// What is this edit about to put into the file?
//
// Write gives whole content; Edit gives the replacement. We look at the NEW text
// specifically: the question is what the agent is about to depend on, not what
// was there before.
function textOf(toolName, input) {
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

function render(hits) {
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
  return ["ask", "warn", "off"].includes(m) ? m : "ask";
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

// Every check for one edit. Adds its messages to `sections`; returns the
// question for the human, if there is one.
function check(repo, state, payload, sections) {
  const toolName = payload.tool_name || "";
  const input = payload.tool_input || {};
  let ask = null;

  // 1. Contracts in flight on other branches (team mode's catch).
  const text = textOf(toolName, input);
  if (text && state.contracts && state.contracts.length) {
    const registry = fromEntries(state.contracts);
    const hits = match(registry, text, { excludeDev: state.me || undefined, limit: MAX_SHOWN });
    if (hits.length) {
      // Record it — the prevented-break log (docs/design/roadmap.md 1.6). Never throws.
      append(repo, {
        type: "warning",
        me: state.me || null,
        tool: toolName,
        file: String(input.file_path || ""),
        hits: hits.map((h) => ({
          symbol: h.symbol,
          kind: h.kind,
          branch: h.branch,
          username: h.username,
          durability: h.durability,
          replacement: h.replacement || null,
        })),
        excerpt: excerpt(text, hits.map((h) => h.symbol)),
      });
      sections.push(render(hits));
    }
  }

  // 2. Another agent in this file right now (agent mode's guard).
  const mode = guardMode(state);
  const overlap = mode === "off" ? null : findOverlap(state, payload);
  if (overlap) {
    const soft = !overlap.hard;
    const key = `${payload.session_id || ""}|${overlap.file}|${overlap.others.map((o) => o.username).sort().join(",")}`;
    if (!(soft && seenBefore(repo, key))) {
      const { context, reason } = renderOverlap(overlap);
      sections.push(context);
      if (overlap.hard && mode === "ask") ask = reason;
      append(repo, {
        type: "overlap",
        me: overlap.me,
        tool: toolName,
        file: overlap.file,
        hard: overlap.hard,
        with: overlap.others.map((o) => o.username),
      });
    }
  }

  // 2b. The main branch moved under this worktree (agent mode): this file has
  // changed there since the branch started. Same rules as another agent's lines.
  const drift = mode === "off" ? null : findDrift(state, payload);
  if (drift) {
    const key = `drift|${payload.session_id || ""}|${drift.file}`;
    if (!(!drift.hard && seenBefore(repo, key))) {
      const { context, reason } = renderDrift(drift);
      sections.push(context);
      if (drift.hard && mode === "ask" && !ask) ask = reason;
      append(repo, { type: "drift", me: state.me || null, tool: toolName, file: drift.file, hard: drift.hard, commits: drift.commits });
    }
  }

  // 3. Code another agent is changing in a different file (agent mode): a
  // call to login(email, password) while they make it login(token). A note,
  // once per session per change; never a question.
  const uses = mode === "off" ? [] : findUses(state, payload, newTextOf(toolName, input));
  if (uses.length) {
    // Keyed on the change itself (`after`), so a second change to the same
    // function is news again in the same session.
    const key = `xref|${payload.session_id || ""}|${uses.map((u) => `${u.username}:${u.file}:${u.name}:${u.after || u.kind}`).sort().join(",")}`;
    if (!seenBefore(repo, key)) {
      sections.push(renderUses(uses));
      append(repo, {
        type: "xref",
        me: state.me || null,
        tool: toolName,
        file: String(input.file_path || ""),
        uses: uses.map((u) => ({ name: u.name, file: u.file, kind: u.kind, username: u.username })),
      });
    }
  }

  return ask;
}

main().catch(() => {
  // Silent. Never let a coordination tool break somebody's edit.
});
