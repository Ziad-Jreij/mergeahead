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
// R3 sets a 50ms budget for the pre-edit hook. Measured when this was designed
// (current numbers, with a faster Node, are in hooks/README.md):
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

import { writeFileSync, mkdirSync, renameSync, existsSync, readFileSync, rmSync } from "fs";
import { createHash } from "crypto";
import { homedir } from "os";
import { join, resolve } from "path";
import { gateTerms } from "../server/registry.js";
import { changedSymbols } from "../server/symbols.js";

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

  // Agent mode: functions and classes the OTHER agents are removing, renaming
  // or re-signing right now, for the cross-file warning (server/symbols.js).
  // From the full diff, not the excerpt, so a long change still counts.
  const symbols =
    mode === "agents"
      ? devs
          .filter((d) => d.online !== false && d.username !== me)
          .flatMap((d) =>
            (d.changes || []).flatMap((c) =>
              changedSymbols(c.file, c.patch).map((s) => ({ ...s, username: d.username, branch: d.branch || null }))
            )
          )
      : [];

  // Agent mode: files that have changed on the main checkout since this
  // branch started (connector/gitDiff.js getUpstreamChanges). All of them,
  // not only the ones this worktree has already changed: the FIRST edit to a
  // stale file is the one worth catching. `level` is the server's verdict
  // where this worktree has changes there too (server/conflicts.js mainMoved).
  const meDev = devs.find((d) => d.username === me);
  const up = mode === "agents" && meDev?.upstream ? meDev.upstream : null;
  const verdict = new Map((snapshot.drift || []).filter((d) => d.username === me).map((d) => [d.file, d.level]));
  const drift = up
    ? (up.changes || []).map((c) => ({
        file: c.file,
        level: verdict.get(c.file) || "untouched",
        hunks: c.hunks || [],
        ...(c.binary ? { binary: true } : {}),
        excerpt: c.patch ? c.patch.slice(0, 1200) : null,
        commits: up.commits || 0,
      }))
    : [];
  // Definitions that changed on the main branch since this branch started:
  // code here may still call them the old way (crossfile.js, `landed`).
  if (up) {
    for (const c of up.changes || []) {
      for (const sym of changedSymbols(c.file, c.patch)) symbols.push({ ...sym, username: "main", branch: null, landed: true });
    }
  }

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
    symbols,
    drift,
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
  // Plus the names other agents are re-signing (agent mode), so an edit that
  // uses one of them starts the slow path.
  const symbols = [
    ...new Set([
      ...projected.contracts.flatMap((c) => gateTerms(c.symbol)),
      ...(projected.symbols || []).map((s) => s.name),
    ]),
  ].filter(Boolean);
  writeAtomic(join(dir, "symbols.txt"), symbols.length ? symbols.join("\n") + "\n" : "");

  // The second gate: paths other agents are changing. The hook greps the raw
  // tool input for them, so only an edit to one of these files starts Node.
  const paths = [
    ...new Set([
      ...projected.files.filter((f) => f.username !== projected.me).map((f) => f.file),
      // and files that moved on the main branch under this worktree
      ...(projected.drift || []).map((d) => d.file),
    ]),
  ];
  writeAtomic(join(dir, "files.txt"), paths.length ? paths.join("\n") + "\n" : "");

  // The worktree this mirror belongs to, for hooks that do not run inside it
  // (Cursor): pre-edit.sh finds the mirror whose root appears in the edit's path.
  writeAtomic(join(dir, "root"), resolve(repoPath) + "\n");

  // Who is keeping this mirror current. A connector that was killed cannot
  // clear its mirror, so the hook checks this process is still alive.
  writeAtomic(join(dir, "state.json"), JSON.stringify({ ...projected, pid: process.pid }));
  return { dir, symbolCount: symbols.length };
}

// The connector is stopping: nothing it says is current any more. Remove what
// the hooks read, `root` included so the gate stops scanning a worktree that
// may be gone (the event log and seen-notes stay), or every edit after
// `ahead up` stops keeps being warned about work that may since have landed.
export function clear(repoPath) {
  const dir = mirrorDir(repoPath);
  for (const f of ["state.json", "files.txt", "symbols.txt", "root", "pending.json"]) {
    try { rmSync(join(dir, f), { force: true }); } catch {}
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM"; // exists, owned by someone else
  }
}

// Read side, used by the hook's slow path and by tests.
export function read(repoPath) {
  const file = join(mirrorDir(repoPath), "state.json");
  if (!existsSync(file)) return null;
  try {
    const state = JSON.parse(readFileSync(file, "utf8"));
    // Left behind by a connector that was killed: stale, so say nothing.
    if (Number.isInteger(state.pid) && !alive(state.pid)) return null;
    return state;
  } catch {
    // A corrupt mirror must never break someone's edit. Silence is correct.
    return null;
  }
}
