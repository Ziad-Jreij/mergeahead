// The local state mirror (docs/design/roadmap.md Phase 1.3).
//
// The connector daemon already holds the team picture — it receives a snapshot
// on every change. This writes that picture somewhere a hook can read it
// instantly, so the check that runs before every edit never touches the network
// and never costs an API call.
//
// TWO FILES, AND THE REASON IS MEASURED:
//
//   symbols.txt   plain newline-delimited symbol names
//   state.json    the full registry with notes, branches, durability
//
// R3 sets a 50ms budget for the pre-edit hook. Measured on this machine:
//
//   node -e ''                    43 ms     ← startup alone
//   node + import the registry    53 ms     ← already over budget, no work done
//   grep -F -f against 500 symbols 6 ms
//
// So a hook that boots Node on every edit cannot meet the budget, however fast
// the matching is. The fix is a cheap gate: grep symbols.txt first, and only
// start Node — to rank, explain, and apply the qualified-name rules — on the
// rare edit that mentions something. Common path stays around 6ms; the slow
// path is only paid when there is genuinely something to say.
//
// WHERE IT GOES. Not in the repo. The connector is read-only with respect to
// the working tree (CLAUDE.md), and writing a .ahead/ directory into a repo it
// is only supposed to observe would break that property — and show up in the
// developer's git status the first time they forget to ignore it. A user-level
// cache directory keyed by repo path keeps the guarantee intact.

import { writeFileSync, mkdirSync, renameSync, existsSync, readFileSync } from "fs";
import { createHash } from "crypto";
import { homedir } from "os";
import { join, resolve } from "path";
import { gateTerms } from "../server/registry.js";

// Same computation must be reproducible by the hook, which knows only its cwd.
export function mirrorDir(repoPath) {
  const key = createHash("sha256").update(resolve(repoPath)).digest("hex").slice(0, 16);
  const base =
    process.env.AHEAD_CACHE_DIR ||
    process.env.XDG_CACHE_HOME ||
    join(homedir(), ".cache");
  return join(base, "ahead", key);
}

function writeAtomic(file, contents) {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, contents, "utf8");
  renameSync(tmp, file);
}

// Reduce a snapshot to what a hook actually needs. Everything else — chat,
// pending line ranges, dashboard state — is noise here.
export function project(snapshot, { me } = {}) {
  const contracts = [];
  for (const entry of snapshot.registry || []) {
    if (me && entry.username === me) continue; // own work is not news
    contracts.push(entry);
  }
  // Agent mode: which files every OTHER worktree is changing right now, so the
  // pre-edit hook can say "another agent is in this file" without a network
  // call. Team mode leaves this empty on purpose - between people on separate
  // branches, file overlap is the noisy signal docs/design/roadmap.md moved away from.
  const mode = snapshot.mode === "agents" ? "agents" : "team";
  const devs = snapshot.devs || [];
  const worktrees = Object.fromEntries(
    devs.filter((d) => d.worktree).map((d) => [d.username, d.worktree])
  );
  const files =
    mode === "agents"
      ? devs
          .filter((d) => d.online !== false)
          .flatMap((d) =>
            (d.changes || []).map((c) => ({
              username: d.username,
              branch: d.branch || null,
              file: c.file,
              hunks: c.hunks || [],
              // A binary change has no hunks, yet collides with any other change.
              ...(c.binary ? { binary: true } : {}),
              summary: c.summary || "",
              untracked: Boolean(c.untracked),
              // Enough of their diff for an agent to see WHAT changed (a rename,
              // a new parameter) without shipping whole files into a hook.
              excerpt: c.patch ? c.patch.slice(0, 1200) : null,
            }))
          )
      : [];

  return {
    repoId: snapshot.repoId,
    me: me || null,
    mode,
    // How hard the pre-edit guard pushes back (`ahead up --guard`). The hook's
    // own AHEAD_GUARD environment variable still wins.
    guard: process.env.AHEAD_GUARD || null,
    updatedAt: Date.now(),
    contracts,
    worktrees,
    files,
    briefing: snapshot.briefing || null,
  };
}

// Write both files. Atomic per file, so a hook reading mid-write sees the
// previous complete version rather than a truncated one.
export function write(repoPath, snapshot, { me } = {}) {
  const dir = mirrorDir(repoPath);
  mkdirSync(dir, { recursive: true });

  const projected = project(snapshot, { me });

  // The gate file. Fixed-string grep, so nothing here is interpreted as a
  // pattern — and the hook greps case-insensitively, which gateTerms() assumes.
  //
  // Terms come from registry.gateTerms() rather than being built here, because
  // when this module built them itself the gate drifted stricter than the
  // matcher and silently swallowed real hits.
  const symbols = [
    ...new Set(projected.contracts.flatMap((c) => gateTerms(c.symbol))),
  ].filter(Boolean);
  writeAtomic(join(dir, "symbols.txt"), symbols.length ? symbols.join("\n") + "\n" : "");

  // The second gate: paths other agents are changing. The hook greps the raw
  // tool input for them, so only an edit to one of these files starts Node.
  const paths = [
    ...new Set(projected.files.filter((f) => f.username !== projected.me).map((f) => f.file)),
  ];
  writeAtomic(join(dir, "files.txt"), paths.length ? paths.join("\n") + "\n" : "");

  writeAtomic(join(dir, "state.json"), JSON.stringify(projected));
  return { dir, symbolCount: symbols.length };
}

// Read side, used by the hook's slow path and by tests.
export function read(repoPath) {
  const file = join(mirrorDir(repoPath), "state.json");
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    // A corrupt mirror must never break someone's edit. Silence is correct.
    return null;
  }
}
