// Worktree discovery and naming for agent mode (`ahead up`).
//
// One developer, several coding agents, each in its own git worktree. Every
// worktree becomes one participant in the room, named so a human recognises it:
//
//   .claude/worktrees/billing   (Claude Code's `claude -w billing`)  -> "billing"
//   ../app.worktrees/fix-login  (the VS Code Agents window)          -> "fix-login"
//   ../app-search on branch feature/search                           -> "feature/search"
//   the main checkout on main                                        -> "main"
//
// The MCP server and the hooks derive the same name from their own cwd, so an
// agent's "me" matches the connector watching its tree without any setup.
//
// Read-only: `git worktree list` and `git rev-parse`, nothing that writes.

import { execFile } from "child_process";
import { promisify } from "util";
import { basename, dirname, join, resolve, sep } from "path";
import { realpathSync } from "fs";

const run = promisify(execFile);

async function git(cwd, args) {
  const { stdout } = await run("git", args, { cwd, maxBuffer: 4 * 1024 * 1024 });
  return stdout;
}

function real(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

// The same path with symlinks resolved, even when it does not exist yet (an
// agent's Write creating a new file): resolve the deepest existing ancestor and
// re-attach the rest. Worktree roots are stored resolved, but Claude Code reports
// paths as the user typed them; on macOS /tmp is a link to /private/tmp, so
// without this the guard would never recognise an edit in the demo.
export function canonicalPath(p) {
  let head = resolve(p);
  const tail = [];
  for (;;) {
    try {
      return join(realpathSync(head), ...tail.reverse());
    } catch {
      const up = dirname(head);
      if (up === head) return resolve(p);
      tail.push(basename(head));
      head = up;
    }
  }
}

// `git worktree list --porcelain` -> [{ path, head, branch, bare, detached, prunable }]
export function parseWorktreeList(text) {
  const out = [];
  let cur = null;
  for (const line of String(text).split("\n")) {
    if (line.startsWith("worktree ")) {
      if (cur) out.push(cur);
      cur = { path: line.slice(9), head: null, branch: null, bare: false, detached: false, prunable: false };
    } else if (!cur) {
      continue;
    } else if (line.startsWith("HEAD ")) {
      cur.head = line.slice(5);
    } else if (line.startsWith("branch ")) {
      cur.branch = line.slice(7).replace(/^refs\/heads\//, "");
    } else if (line === "bare") {
      cur.bare = true;
    } else if (line === "detached") {
      cur.detached = true;
    } else if (line.startsWith("prunable")) {
      cur.prunable = true;
    }
  }
  if (cur) out.push(cur);
  return out;
}

const CLAUDE_WORKTREES = `${sep}.claude${sep}worktrees${sep}`;

// A readable, stable name for one worktree.
export function nameFor(wt) {
  let name;
  // Claude Code: <repo>/.claude/worktrees/<name>. The VS Code Agents window:
  // <repo>.worktrees/<task>, on branch agents/<task>. The folder is the name.
  if (wt.path.includes(CLAUDE_WORKTREES) || basename(dirname(wt.path)).endsWith(".worktrees")) name = basename(wt.path);
  else if (wt.branch) name = wt.branch;
  else name = basename(wt.path);
  return name.replace(/\s+/g, "-") || "worktree";
}

// Names for a whole list, made unique (two detached trees in folders with the
// same name would otherwise merge into one participant).
export function assignNames(worktrees) {
  const seen = new Map();
  return worktrees.map((wt) => {
    const base = nameFor(wt);
    const n = (seen.get(base) || 0) + 1;
    seen.set(base, n);
    return { ...wt, name: n === 1 ? base : `${base}-${n}` };
  });
}

// The room name: the main checkout's folder name. Same for every worktree of
// one repository, which is what puts them in the same room.
export function repoIdFor(mainPath) {
  return basename(mainPath).replace(/\s+/g, "-") || "repo";
}

// Other worktrees that live INSIDE this one. Claude Code creates them under
// .claude/worktrees/, so the main checkout's watcher would otherwise see every
// agent's files as its own.
export function nestedIn(wt, all) {
  return all
    .filter((o) => o.path !== wt.path && o.path.startsWith(wt.path + sep))
    .map((o) => o.path);
}

// Usable worktrees of the repository containing `cwd`, named.
export async function listWorktrees(cwd = process.cwd()) {
  const text = await git(cwd, ["worktree", "list", "--porcelain"]);
  const all = parseWorktreeList(text)
    .filter((w) => !w.bare && !w.prunable)
    .map((w) => ({ ...w, path: real(w.path) }));
  return assignNames(all);
}

// Who am I? For the MCP server and hooks started inside some worktree.
// Returns { repoId, name, path } or null outside a git repository.
export async function detectIdentity(cwd = process.cwd()) {
  try {
    const top = real((await git(cwd, ["rev-parse", "--show-toplevel"])).trim());
    const all = await listWorktrees(cwd);
    if (!all.length) return null;
    const me = all.find((w) => w.path === top) || all[0];
    return { repoId: repoIdFor(all[0].path), name: me.name, path: me.path };
  } catch {
    return null;
  }
}
