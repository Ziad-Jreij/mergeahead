// Ahead — SessionStart briefing (ROADMAP.md Phase 1.5).
//
// Runs once when a Claude Code session opens and injects a short summary of what
// is in flight on other branches. The developer sees nothing; their agent starts
// the session already knowing what it could not otherwise discover.
//
// WHY THIS EXISTS AT ALL. The pre-edit hook is the catch, but catches are
// occasional. A tool that only pays off occasionally gets uninstalled before it
// ever pays off (R4). This is the everyday half: even with no collision, an
// agent that knows what the team is reshaping writes better code. The contract
// catch then arrives as a byproduct of something already useful, rather than as
// the sole justification for a daemon and two hooks.
//
// No gate needed here, unlike pre-edit: once per session, so ~50ms of Node
// startup is irrelevant. It still reads only the local mirror — never the
// network — so a session opens at the same speed whether or not the server is up.
//
// Silent when there is nothing to say, which on most days is the answer.

import { read } from "../connector/mirror.js";
import { fromEntries, briefing } from "../server/registry.js";
import { append } from "../connector/eventlog.js";

function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (data += c));
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(""));
  });
}

async function main() {
  const raw = await readStdin();
  let payload = {};
  try {
    payload = raw ? JSON.parse(raw) : {};
  } catch {
    payload = {};
  }

  const repo = process.argv[2] || payload.cwd || process.cwd();
  const state = read(repo);
  if (!state || !state.contracts || !state.contracts.length) return;

  const text = briefing(fromEntries(state.contracts), { excludeDev: state.me || undefined });
  if (!text) return;

  // Logged as exposure, not as a catch: a briefing tells the agent something,
  // but only a warning on a specific edit can be checked against what was written.
  append(repo, {
    type: "briefing",
    me: state.me || null,
    symbols: state.contracts
      .filter((c) => c.breaking && c.username !== state.me && c.durability !== "uncommitted")
      .map((c) => c.symbol),
  });

  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext:
        `${text}\n\n` +
        `These are on OTHER developers' branches and are not in this working tree yet. ` +
        `When writing code that touches any of them, write against the new shape. ` +
        `Ahead is read-only and has changed nothing.`,
      },
    })
  );
}

main().catch(() => {
  // A briefing that fails is a session that starts without one. Never more.
});
