// Pure git helpers. No sockets, no watchers — just shell out to git and parse.
// Keeping this side-effect-free (beyond reading git and the working tree) makes
// it testable. Nothing here writes.

import { execFile } from "child_process";
import { promisify } from "util";
import { readFile, stat } from "fs/promises";
import { realpathSync } from "fs";
import { join } from "path";

const run = promisify(execFile);

async function git(repoPath, args) {
  // core.quotePath=false: report non-ASCII paths as themselves, not as
  // "caf\303\251.py". (Paths with quotes or control characters are still
  // quoted; parseDiff unquotes those.)
  const { stdout } = await run("git", ["-c", "core.quotePath=false", ...args], {
    cwd: repoPath,
    maxBuffer: 10 * 1024 * 1024,
  });
  return stdout;
}

// Hunk headers look like: @@ -12,3 +14,5 @@ optional context
// With --unified=0 the +start,count refers to the new (working-tree) file.
const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

// Parse `git diff HEAD --unified=0` output into [{ file, hunks, summary }].
// Cap the per-file patch text we ship upstream. The semantic classifier only
// needs enough to see which symbols moved, and this keeps snapshots small.
const MAX_PATCH_CHARS = 6000;

// Contract diffs carry context lines, so the same cap truncates much sooner.
// Truncating mid-class is exactly how an extractor loses a field change.
const MAX_CONTRACT_PATCH_CHARS = 20000;

// A path as git prints it: bare, or C-quoted ("a/tab\there.py", octal bytes for
// non-UTF-8 output) when it holds quotes, backslashes or control characters.
export function unquoteGitPath(s) {
  if (!s.startsWith('"')) return s;
  const bytes = [];
  const esc = { n: 10, t: 9, r: 13, b: 8, f: 12, v: 11, a: 7, '"': 34, "\\": 92 };
  for (let i = 1; i < s.length; i++) {
    const ch = s[i];
    if (ch === '"') break;
    if (ch !== "\\") { bytes.push(...Buffer.from(ch, "utf8")); continue; }
    const next = s[++i];
    if (/[0-7]/.test(next)) { bytes.push(parseInt(s.slice(i, i + 3), 8)); i += 2; }
    else bytes.push(esc[next] ?? next.charCodeAt(0));
  }
  return Buffer.from(bytes).toString("utf8");
}

// The post-change path from "diff --git a/X b/Y". Only a first guess: the
// "+++ b/", "rename to" and deletion lines that follow are unambiguous and win.
// A bare path may itself contain " b/", so for an unrenamed file (X === Y) take
// the split that makes both halves equal.
function headerPath(rest) {
  const quoted = rest.match(/(?:^"(?:[^"\\]|\\.)*"|^\S+) ("(?:[^"\\]|\\.)*")$/);
  if (quoted) return unquoteGitPath(quoted[1]).replace(/^b\//, "");
  const n = (rest.length - 5) / 2;
  if (Number.isInteger(n) && rest.startsWith("a/") && rest.slice(2 + n, 5 + n) === " b/" &&
      rest.slice(2, 2 + n) === rest.slice(5 + n)) return rest.slice(5 + n);
  const m = rest.match(/ b\/(.+)$/);
  return m ? m[1] : "unknown";
}

export function parseDiff(diffText, { maxPatchChars = MAX_PATCH_CHARS } = {}) {
  const changes = [];
  let current = null;
  let oldPath = null;

  for (const line of diffText.split("\n")) {
    if (line.startsWith("diff --git ")) {
      if (current) changes.push(current);
      current = { file: headerPath(line.slice("diff --git ".length)), hunks: [], patchLines: [] };
      oldPath = null;
      continue;
    }
    if (!current) continue;
    current.patchLines.push(line);

    // git ends these lines with a tab when the path contains a space.
    if (line.startsWith("+++ ") && line !== "+++ /dev/null") {
      current.file = unquoteGitPath(line.slice(4).replace(/\t$/, "")).replace(/^b\//, "");
    } else if (line.startsWith("--- ") && line !== "--- /dev/null") {
      oldPath = unquoteGitPath(line.slice(4).replace(/\t$/, "")).replace(/^a\//, "");
    } else if (line === "+++ /dev/null" && oldPath) {
      current.file = oldPath; // a deleted file keeps its own name
    } else if (line.startsWith("rename to ")) {
      current.file = unquoteGitPath(line.slice("rename to ".length));
    } else if (line.startsWith("Binary files ") || line === "GIT binary patch") {
      // No hunks to compare, but any two changes to it collide (conflicts.js).
      current.binary = true;
    }

    const h = line.match(HUNK_RE);
    if (h) {
      const oldStart = parseInt(h[1], 10);
      const oldCount = h[2] === undefined ? 1 : parseInt(h[2], 10);
      const start = parseInt(h[3], 10);
      const count = h[4] === undefined ? 1 : parseInt(h[4], 10);
      // A pure deletion has count 0; represent it as the single line it sits on
      // so range-overlap comparisons still work.
      const end = count === 0 ? start : start + count - 1;
      // start/end: lines in THIS working tree. oldStart/oldCount/newCount:
      // where the change sits in the committed file, which is the one
      // coordinate system two worktrees share. Each tree's own edits shift
      // its line numbers, so comparing start/end across trees drifts.
      current.hunks.push({ start, end, oldStart, oldCount, newCount: count });
    }
  }
  if (current) changes.push(current);

  for (const c of changes) {
    c.summary = c.binary ? "binary file changed" : `${c.hunks.length} hunk(s) changed`;
    // `patch` is additive: the heuristic and the dashboard ignore it, the
    // semantic classifier in server/conflicts.js reads it when present.
    c.patch = c.patchLines.join("\n").slice(0, maxPatchChars);
    delete c.patchLines;
  }
  return changes;
}

// Current working-tree changes vs HEAD, as [{ file, hunks:[{start,end}], summary }].
//
// Includes brand-new untracked files. `git diff HEAD` skips them, and coding
// agents create new files constantly - an agent adding `auth/tokens.py` while
// another adds the same file is a collision the radar has to see.
//
// `exclude` is a list of repo-relative directories to ignore entirely. `ahead
// up` passes the nested worktrees (Claude Code puts them under
// .claude/worktrees/), which would otherwise be reported as this tree's work.
// What this tree has changed and not yet landed.
//
// Team mode: against HEAD, the uncommitted work (committed work is the
// contract registry's, via getBranchDiff).
//
// Agent mode (`baseWorktree`, the main checkout): against the point where this
// branch left the main checkout's history. An agent that commits as it goes
// stays visible until its branch is merged, instead of dropping out of view
// at its first commit. Hunk coordinates are then relative to that shared
// branch point, which is also the right thing to compare agents in.
export async function branchPoint(repoPath, baseWorktree) {
  if (!baseWorktree) return "HEAD";
  try {
    const mainHead = (await git(baseWorktree, ["rev-parse", "HEAD"])).trim();
    const base = (await git(repoPath, ["merge-base", "HEAD", mainHead])).trim();
    return base || "HEAD";
  } catch {
    return "HEAD"; // unrelated histories, or no commits yet
  }
}

function real(p) {
  try { return realpathSync(p); } catch { return p; }
}

// Agent mode: what has landed on the main checkout since this branch left it.
// Same base, same coordinates as getPendingChanges, so the two can be compared
// line for line: where this worktree's own changes touch what landed, merging
// later will conflict, and rebasing now is cheaper.
//
//   null when the main checkout has not moved (or this IS the main checkout),
//   else { base, head, commits, changes: [{ file, hunks, patch, ... }] }
// Files whose content in this worktree differs from the main checkout's head.
// A change to any OTHER file has already landed, however it got there: a
// squash merge (which does not move the branch point), a cherry-pick, or the
// same edit made on both sides. Untracked files are not compared here.
async function differsFromMain(repoPath, mainHead) {
  try {
    const out = await git(repoPath, ["diff", "--name-only", "-z", mainHead]);
    return new Set(out.split("\0").filter(Boolean));
  } catch {
    return null; // cannot tell: keep everything
  }
}

export async function getUpstreamChanges(repoPath, baseWorktree) {
  if (!baseWorktree) return null;
  try {
    const head = (await git(baseWorktree, ["rev-parse", "HEAD"])).trim();
    const base = (await git(repoPath, ["merge-base", "HEAD", head])).trim();
    if (!base || base === head) return null;
    const [diff, count, differs] = await Promise.all([
      git(repoPath, ["diff", base, head, "--unified=0"]),
      git(repoPath, ["rev-list", "--count", `${base}..${head}`]),
      differsFromMain(repoPath, head),
    ]);
    // A file this worktree already has exactly as on main is not news to it
    // (after a squash merge of this very branch, all of them).
    const changes = parseDiff(diff).filter((c) => !differs || differs.has(c.file));
    if (!changes.length) return null;
    return { base, head, commits: parseInt(count.trim(), 10) || 0, changes };
  } catch {
    return null;
  }
}

export async function getPendingChanges(repoPath, { exclude = [], untracked = true, baseWorktree = null } = {}) {
  // The main checkout compares with its own HEAD: nothing to look up.
  if (baseWorktree && real(baseWorktree) === real(repoPath)) baseWorktree = null;
  let tracked = [];
  try {
    const base = await branchPoint(repoPath, baseWorktree);
    const diff = await git(repoPath, ["diff", base, "--unified=0"]);
    tracked = parseDiff(diff);
    // Agent mode: drop files that already match the main checkout. After a
    // squash merge the branch point stays put, and without this the merged
    // work would stay "in progress" and conflict with its own landed copy.
    if (baseWorktree && base !== "HEAD") {
      const mainHead = (await git(baseWorktree, ["rev-parse", "HEAD"])).trim();
      const differs = await differsFromMain(repoPath, mainHead);
      if (differs) tracked = tracked.filter((c) => differs.has(c.file));
    }
  } catch {
    // No commits yet, not a repo, git missing — report a clean tree rather than
    // crashing the daemon.
  }
  const fresh = untracked ? await getUntrackedChanges(repoPath, { exclude }) : [];
  return [...tracked, ...fresh].filter((c) => !isExcluded(c.file, exclude));
}

function isExcluded(file, exclude) {
  return exclude.some((dir) => {
    const d = dir.replace(/\/+$/, "");
    return file === d || file.startsWith(d + "/");
  });
}

// Untracked files are capped: a generated directory nobody ignored must not
// turn one report into thousands of file reads.
const MAX_UNTRACKED_FILES = 50;
const MAX_UNTRACKED_BYTES = 512 * 1024;

// A new file as a change: one hunk covering the whole file. Pure, for tests.
export function synthesizeNewFile(file, buffer, { maxPatchChars = MAX_PATCH_CHARS } = {}) {
  const head = buffer.subarray(0, 8000);
  if (head.includes(0)) {
    return { file, hunks: [{ start: 1, end: 1 }], summary: "new binary file", untracked: true, binary: true };
  }
  const text = buffer.toString("utf8");
  const lines = text.length ? text.replace(/\n$/, "").split("\n") : [];
  const n = Math.max(lines.length, 1);
  const patch = [`@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => "+" + l)]
    .join("\n")
    .slice(0, maxPatchChars);
  return {
    file,
    hunks: [{ start: 1, end: n }],
    summary: `new file, ${lines.length} line(s)`,
    patch,
    untracked: true,
  };
}

export async function getUntrackedChanges(repoPath, { exclude = [] } = {}) {
  let out;
  try {
    out = await git(repoPath, ["ls-files", "--others", "--exclude-standard", "-z"]);
  } catch {
    return [];
  }
  const files = out
    .split("\0")
    .filter(Boolean)
    // A trailing slash is a nested repository or worktree git refuses to
    // descend into. Never this tree's own work.
    .filter((f) => !f.endsWith("/"))
    .filter((f) => !isExcluded(f, exclude))
    .slice(0, MAX_UNTRACKED_FILES);

  const changes = [];
  for (const file of files) {
    try {
      const full = join(repoPath, file);
      const st = await stat(full);
      if (!st.isFile()) continue;
      if (st.size > MAX_UNTRACKED_BYTES) {
        changes.push({ file, hunks: [{ start: 1, end: 1 }], summary: "new file (large)", untracked: true });
        continue;
      }
      changes.push(synthesizeNewFile(file, await readFile(full)));
    } catch {
      // Deleted between the listing and the read. Nothing to report.
    }
  }
  return changes;
}

export async function getHead(repoPath) {
  try {
    return (await git(repoPath, ["rev-parse", "HEAD"])).trim();
  } catch {
    return null;
  }
}

// Current branch name, or null on a detached HEAD / bare repo.
export async function getBranch(repoPath) {
  try {
    const name = (
      await git(repoPath, ["rev-parse", "--abbrev-ref", "HEAD"])
    ).trim();
    return name === "HEAD" ? null : name;
  } catch {
    return null;
  }
}

// The origin URL, used to confirm two developers really are on the same repo
// and not just two projects that happen to share a room name.
export async function getRemoteUrl(repoPath) {
  try {
    return (
      await git(repoPath, ["config", "--get", "remote.origin.url"])
    ).trim();
  } catch {
    return null;
  }
}

// Which remote branch this repo treats as the trunk. Tries origin/HEAD first
// (what `git clone` sets), then the usual names.
async function getDefaultRef(repoPath) {
  try {
    const ref = (
      await git(repoPath, ["symbolic-ref", "refs/remotes/origin/HEAD"])
    ).trim();
    if (ref) return ref.replace("refs/remotes/", "");
  } catch {}
  for (const cand of ["origin/main", "origin/master"]) {
    try {
      await git(repoPath, ["rev-parse", "--verify", "--quiet", cand]);
      return cand;
    } catch {}
  }
  // No remote at all — a local-only repo, or one cloned without origin/HEAD.
  // Falling through to null used to mean no merge-base, which meant no horizon
  // AND no contract extraction whatsoever. A local trunk is a perfectly good
  // reference point; use it rather than reporting nothing.
  for (const cand of ["main", "master"]) {
    try {
      await git(repoPath, ["rev-parse", "--verify", "--quiet", cand]);
      return cand;
    } catch {}
  }
  return null;
}

// Where this working tree sits relative to the trunk. The server needs this to
// tell "we will collide on push" from "we will collide at merge, later":
//
//   ref   — the trunk we measured against
//   sha   — merge-base(HEAD, trunk): the commit both developers share
//   ahead — how many commits this branch has on top of that shared commit
//
// Two devs with the same merge-base are comparing diffs against the same code.
// Different merge-bases mean their line numbers aren't directly comparable.
export async function getBaseInfo(repoPath) {
  const ref = await getDefaultRef(repoPath);
  if (!ref) return { ref: null, sha: null, ahead: 0 };
  try {
    const sha = (await git(repoPath, ["merge-base", "HEAD", ref])).trim();
    let ahead = 0;
    try {
      ahead = parseInt(
        (await git(repoPath, ["rev-list", "--count", `${sha}..HEAD`])).trim(),
        10
      ) || 0;
    } catch {}
    return { ref, sha, ahead };
  } catch {
    // No common ancestor at all — unrelated histories.
    return { ref, sha: null, ahead: 0 };
  }
}

// The diff that matters for CONTRACT extraction: what this branch changes
// relative to the commit it forked from — not what is uncommitted right now.
//
// Two deliberate differences from getPendingChanges():
//
//   1. merge-base..HEAD, not HEAD..working-tree. This is the DURABLE signal
//      (docs/design/roadmap.md R5): committed work that will land, rather than an edit that
//      may be reverted in a minute. Acting on the weak signal is the mistake
//      that sank the previous product.
//
//   2. -U<context> instead of --unified=0. Contract extraction has to tell a
//      class field from a local variable, and an exported function from an
//      inner one. With zero context lines that is not decidable — for the model
//      or for a parser. Line-overlap detection wanted minimal context; this
//      wants the opposite.
//
// Returns [] when there is no merge-base (unrelated histories, no remote), so a
// caller can always treat the result as "no contract changes known".
export async function getBranchDiff(repoPath, { context = 5 } = {}) {
  const base = await getBaseInfo(repoPath);
  if (!base.sha) return [];
  try {
    const diff = await git(repoPath, [
      "diff",
      `-U${context}`,
      `${base.sha}..HEAD`,
    ]);
    return parseDiff(diff, { maxPatchChars: MAX_CONTRACT_PATCH_CHARS });
  } catch {
    return [];
  }
}

// Local branches already merged into the trunk, excluding the current one.
//
// The registry has to know when work LANDS, not just when it appears. Without
// this, a merged branch's symbols warn people forever: the developer switches
// back to main, their connector reports main, and the entry keyed to the old
// branch is never touched again.
//
// The connector is the only component that can answer this — the server has no
// git access by design — and it stays read-only: `git branch --merged` reads.
//
// The current branch is excluded because it is merged into itself, and removing
// it would delete the entry the same report is about to write.
export async function getMergedBranches(repoPath) {
  const ref = await getDefaultRef(repoPath);
  if (!ref) return [];
  try {
    const [out, current] = await Promise.all([
      git(repoPath, ["branch", "--format=%(refname:short)", "--merged", ref]),
      getBranch(repoPath),
    ]);
    // The trunk is trivially merged into itself, and it is not "work that
    // landed" — it is where work lands. Reporting it would ask the server to
    // drop the trunk's own registry entry on every single report.
    const trunk = ref.replace(/^origin\//, "");
    return out
      .split("\n")
      .map((b) => b.trim())
      .filter((b) => b && b !== current && b !== trunk);
  } catch {
    return [];
  }
}

// True when local HEAD is contained in some remote-tracking branch, i.e. the
// work has actually left this machine.
export async function isPushed(repoPath) {
  try {
    const out = await git(repoPath, [
      "branch",
      "-r",
      "--contains",
      "HEAD",
    ]);
    return out.trim().length > 0;
  } catch {
    return false;
  }
}
