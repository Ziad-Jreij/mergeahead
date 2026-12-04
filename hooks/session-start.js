// Merge Ahead — SessionStart briefing (docs/design/roadmap.md Phase 1.5).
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

import { execFileSync } from "child_process";
import { readdirSync, readFileSync } from "fs";
import { dirname, join } from "path";
import { read, mirrorDir } from "../connector/mirror.js";
import { fromEntries, briefing } from "../server/registry.js";
import { append } from "../connector/eventlog.js";
import { ownerOf } from "./overlap.js";
import { canonicalPath } from "../connector/worktrees.js";
import { agentFrom, sessionDir, renderSessionStart } from "./agents.js";
import { pathToFileURL } from "url";

function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (data += c));
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(""));
  });
}

// Agent mode: who else is working in this repository, and on what. An agent
// that starts knowing "billing is rewriting src/auth.py" plans around it
// instead of discovering it one edit at a time.
// Agent mode: files this branch is changing that have changed on the main
// branch since it started. Best heard before the first edit, not at merge time.
export function driftBriefing(state) {
  // Only files this branch is changing too; the rest is news at the first edit.
  const drift = state?.mode === "agents" ? (state.drift || []).filter((d) => d.level !== "untouched") : [];
  if (!drift.length) return null;
  const commits = drift[0].commits || 0;
  const lines = drift.map((d) => `- \`${d.file}\`${d.level === "hard" ? " (the same lines as your changes)" : ""}`);
  return (
    `Merge Ahead: the main branch has ${commits ? `${commits} new commit${commits === 1 ? "" : "s"}` : "moved"} since this branch started, ` +
    `and they change files you are changing:\n\n${lines.join("\n")}\n\n` +
    `Merging this branch as it is will ${drift.some((d) => d.level === "hard") ? "conflict" : "need care"}. ` +
    `Consider rebasing onto the main branch before going further, and tell the user. Merge Ahead is read-only and has changed nothing.`
  );
}

export function agentsBriefing(state, cwd) {
  if (!state || state.mode !== "agents") return null;
  const wt = state.worktrees || {};
  const me = (cwd && (ownerOf(cwd, wt) || ownerOf(canonicalPath(cwd), wt))?.name) || state.me;
  const byAgent = new Map();
  for (const f of state.files || []) {
    if (f.username === me) continue;
    if (!byAgent.has(f.username)) byAgent.set(f.username, { branch: f.branch, files: [] });
    byAgent.get(f.username).files.push(f.file);
  }

  // Definitions being removed, renamed or re-signed, which code in other files
  // may still call the old way (server/symbols.js): by other agents, or
  // already on the main branch since this branch started (`landed`). The
  // latter matter even when every other agent has finished.
  const changed = (state.symbols || []).filter((s) => s.username !== me);
  if (!byAgent.size && !changed.length) return null;

  const lines = [...byAgent.entries()].map(([name, a]) => {
    const shown = a.files.slice(0, 6).map((f) => `\`${f}\``).join(", ");
    const more = a.files.length > 6 ? ` (+${a.files.length - 6} more)` : "";
    const branch = a.branch ? ` (branch \`${a.branch}\`)` : "";
    return `- \`${name}\`${branch}: ${shown}${more}`;
  });
  const now = (s) => s.kind === "removed" ? "removed" : s.kind === "renamed" ? `renamed: \`${s.after}\`` : `now \`${s.after}\``;
  const who = (s) => (s.landed ? "changed on the main branch since this branch started" : s.username);
  const parts = [];
  if (byAgent.size) {
    parts.push(
      `Merge Ahead: other coding agents are working in this repository right now, each in its own git worktree. ` +
      `Their changes in progress (not merged yet):\n\n${lines.join("\n")}`
    );
  }
  if (changed.length) {
    parts.push(
      `${byAgent.size ? "" : "Merge Ahead: "}Code other files may depend on has changed:\n\n` +
      changed.slice(0, 8).map((s) => `- \`${s.name}\` in \`${s.file}\` (${who(s)}): ${now(s)}`).join("\n") +
      `\n\nWhen your code calls any of these, write against the new version or tell the user. ` +
      `Git would merge the files cleanly and the code would break at run time.`
    );
  }
  parts.push(
    (byAgent.size
      ? `Avoid rewriting code in those files unless your task needs it; if it does, tell the user first, ` +
        `because both changes will have to be merged. Merge Ahead will flag any edit that overlaps their lines. `
      : "") + `Merge Ahead is read-only and has changed nothing.`
  );
  return parts.join("\n\n");
}

// The main checkout of the repository `dir` is in, from git's common
// directory. A read, like every git command Merge Ahead runs.
function mainCheckout(dir) {
  try {
    const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd: dir, encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return common ? canonicalPath(dirname(common)) : null;
  } catch {
    return null;
  }
}

// A session that starts in a worktree `ahead up` has not picked up yet. The
// VS Code Agents window creates a worktree for each new session and starts the
// agent straight away, so the briefing can run before there is a mirror for
// it (`ahead up` looks for new worktrees every few seconds). Another worktree
// of the same repository already has the picture: a brand-new worktree has
// no changes of its own, so everyone in that mirror is "another agent". What
// is specific to that worktree (its drift from main, its contracts) is left out.
export function siblingState(dir) {
  const main = dir && mainCheckout(dir);
  if (!main) return null;
  const root = dirname(mirrorDir("."));
  let dirs = [];
  try {
    dirs = readdirSync(root);
  } catch {
    return null;
  }
  for (const d of dirs) {
    let path;
    try {
      path = readFileSync(join(root, d, "root"), "utf8").trim();
    } catch {
      continue;
    }
    const state = path && read(path);
    if (!state || state.mode !== "agents") continue;
    if (Object.values(state.worktrees || {}).some((p) => canonicalPath(p) === main)) {
      return { ...state, me: null, worktrees: {}, drift: [], contracts: [] };
    }
  }
  return null;
}

async function main() {
  const raw = await readStdin();
  let payload = {};
  try {
    payload = raw ? JSON.parse(raw) : {};
  } catch {
    payload = {};
  }

  // The session's own worktree first (for `claude -w name` that is where it
  // runs), then ${CLAUDE_PROJECT_DIR} as passed by the wrapper.
  // Each also with symlinks resolved: mirrors are keyed by the resolved path.
  const agent = agentFrom();
  const dir = sessionDir(agent, payload);
  const candidates = [dir, process.cwd(), process.argv[2]]
    .filter(Boolean)
    .flatMap((c) => [c, canonicalPath(c)]);
  const repo = candidates.find((c) => read(c)) || candidates[0];
  const state = read(repo) || siblingState(dir || process.cwd());
  if (!state) return;

  const sections = [];

  if (state.contracts && state.contracts.length) {
    const text = briefing(fromEntries(state.contracts), { excludeDev: state.me || undefined });
    if (text) {
      // Logged as exposure, not as a catch: a briefing tells the agent something,
      // but only a warning on a specific edit can be checked against what was written.
      append(repo, {
        type: "briefing",
        me: state.me || null,
        symbols: state.contracts
          .filter((c) => c.breaking && c.username !== state.me && c.durability !== "uncommitted")
          .map((c) => c.symbol),
      });
      sections.push(
        `${text}\n\n` +
          `These are on OTHER developers' branches and are not in this working tree yet. ` +
          `When writing code that touches any of them, write against the new shape. ` +
          `Merge Ahead is read-only and has changed nothing.`
      );
    }
  }

  const agents = agentsBriefing(state, dir || process.cwd());
  if (agents) sections.push(agents);
  const moved = driftBriefing(state);
  if (moved) sections.push(moved);

  if (!sections.length) return;
  process.stdout.write(renderSessionStart(agent, sections.join("\n\n")));
}

// Only run when executed as the hook, so tests can import agentsBriefing().
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    // A briefing that fails is a session that starts without one. Never more.
  });
}
