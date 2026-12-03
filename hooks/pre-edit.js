// Ahead — PreToolUse slow path (ROADMAP.md Phase 1.4).
//
// Only reached when hooks/pre-edit.sh has already found that the edit mentions
// a symbol in flight somewhere on the team. That gate is deliberately crude, so
// most of what arrives here is still a false positive — this is where the
// qualified-name rules, the durability floor, and ranking are applied.
//
// CONTRACT (verified against the Claude Code hooks documentation):
//   in  — PreToolUse JSON on stdin: { cwd, tool_name, tool_input, ... }
//   out — exit 0, with JSON on stdout carrying `additionalContext`, which the
//         developer's agent sees and can act on.
//
// WE NEVER DENY. No `permissionDecision`, no exit 2, ever. Ahead reports; the
// developer's own agent decides what to do about it. That is the same read-only
// boundary the advisor has, and it is what makes this safe to install.
//
// Any failure exits 0 silently. A coordination tool must never be the reason
// somebody cannot edit their own file.

import { read } from "../connector/mirror.js";
import { fromEntries, match } from "../server/registry.js";
import { append, excerpt } from "../connector/eventlog.js";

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
  if (toolName === "NotebookEdit") return String(input.new_source || "");
  return "";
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

  return `Ahead — contracts in flight on other branches that this edit depends on:

${lines.join("\n")}

Write against the new shape rather than the one currently in this working tree.
This is advisory: Ahead has read-only access and has changed nothing.`;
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

  const repo = process.argv[2] || payload.cwd || process.cwd();
  const state = read(repo);
  if (!state || !state.contracts || !state.contracts.length) return;

  const toolName = payload.tool_name || "";
  const input = payload.tool_input || {};
  const text = textOf(toolName, input);
  if (!text) return;

  const registry = fromEntries(state.contracts);
  const hits = match(registry, text, { excludeDev: state.me || undefined, limit: MAX_SHOWN });

  // Deliberately NOT reported: "somebody else is editing this file too". That
  // is file-overlap, the signal the product moved away from - small PRs on
  // separate branches make it noise, and noise is what gets a pre-edit hook
  // uninstalled (ROADMAP.md R3). If the edit touches a changing symbol the match
  // above catches it; if it does not, the developer is working in an unrelated
  // part of the file and does not need telling.
  if (!hits.length) return;

  // Record it — the prevented-break log (ROADMAP.md 1.6). Only reached when
  // something is actually being said, so the silent path pays nothing. Never
  // throws: a log that cannot be written must not cost the developer the warning.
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

  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        // No permissionDecision: advisory only, by design. The context has to
        // live INSIDE hookSpecificOutput - at the top level Claude Code ignores
        // it, which is how every warning used to be silently dropped.
        additionalContext: render(hits),
      },
    })
  );
}

main().catch(() => {
  // Silent. Never let a coordination tool break somebody's edit.
});
