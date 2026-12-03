// The per-developer daemon. Watches one git working tree and streams its
// pending diff to the sync server. Read-only with respect to the repo: it runs
// `git diff` / `git rev-parse` / `git config --get` and nothing that writes.
//
// Usage: node connector/index.js <repoPath> <username> [repoId] [serverUrl]
//
// Identity: the developer's username is the stable `devId` inside a repo room.
// It survives reconnects, so a dashboard tab opened with ?me=<username> is
// recognised as the same person as this daemon, and so is the MCP server in
// connector/mcp.js. Pick distinct usernames within a team.

import { io } from "socket.io-client";
import chokidar from "chokidar";
import { resolve } from "path";
import {
  getPendingChanges,
  getHead,
  getBranch,
  getRemoteUrl,
  getBaseInfo,
  getBranchDiff,
  getMergedBranches,
  isPushed,
  branchPoint,
  getUpstreamChanges,
} from "./gitDiff.js";
import { write as writeMirror, clear as clearMirror } from "./mirror.js";
import { compilePrivate, redact } from "./privacy.js";
import { readFileSync, existsSync } from "fs";
import { relative, isAbsolute, join } from "path";

const [, , repoArg, usernameArg, repoIdArg, serverArg] = process.argv;

const repoPath = resolve(repoArg || process.cwd());
const username = usernameArg || "anon";
const repoId = repoIdArg || "default-repo";
const serverUrl = serverArg || process.env.AHEAD_SERVER || `http://127.0.0.1:${process.env.PORT || 4000}`;
const token = process.env.AHEAD_TOKEN || null;

const DEBOUNCE_MS = 400;

// Directories inside this working tree that belong to someone else - in
// practice the other worktrees `ahead up` found nested under this one
// (.claude/worktrees/<name>). Absolute paths, JSON-encoded.
const excludeAbs = (() => {
  try {
    return JSON.parse(process.env.AHEAD_EXCLUDE || "[]").map((p) => resolve(p));
  } catch {
    return [];
  }
})();
// Agent mode: the main checkout. Each worktree reports everything it has not
// yet merged into it, committed or not (gitDiff.js getPendingChanges).
const baseWorktree = process.env.AHEAD_BASE_WORKTREE || null;
const excludeRel = excludeAbs
  .map((p) => relative(repoPath, p))
  .filter((r) => r && !r.startsWith("..") && !isAbsolute(r));

// What may leave this machine. See connector/privacy.js. Re-read on every
// report so editing .aheadignore takes effect without a restart.
const sharePatch = process.env.AHEAD_SHARE_PATCH !== "0";
function privacyFilter() {
  const file = join(repoPath, ".aheadignore");
  let lines = [];
  if (existsSync(file)) {
    try { lines = readFileSync(file, "utf8").split("\n"); } catch {}
  }
  return compilePrivate(lines);
}

// How often to re-check git's own state. See pollGitIdentity() below.
const GIT_POLL_MS = Number(process.env.AHEAD_GIT_POLL_MS || 5000);

const socket = io(serverUrl);

let lastHead = null;
let timer = null;

// Re-sent on every join so the server always has current branch/remote, even
// after a reconnect or a branch switch.
async function identity() {
  const [branch, remote, head, base] = await Promise.all([
    getBranch(repoPath),
    getRemoteUrl(repoPath),
    getHead(repoPath),
    getBaseInfo(repoPath),
  ]);
  // The worktree's absolute path only in agent mode (everything on one
  // machine), where the pre-edit hook needs it. Never sent to a team server.
  const worktree = process.env.AHEAD_LOCAL === "1" ? repoPath : undefined;
  return { repoId, username, asConnector: true, token, branch, remote, head, base, worktree };
}

// Report what this BRANCH changes about the public contract, for the registry.
//
// Separate from report() on purpose, and driven by a different clock. report()
// fires on every file event and describes the working tree — the weak,
// revertible signal. This fires only when HEAD moves (a commit or a push) and
// describes merge-base..HEAD: work that actually exists and will land.
//
// That split is the durability rule from docs/design/roadmap.md R5 expressed in the wiring
// rather than only in the registry. It is also what keeps extraction affordable:
// a handful of calls per developer per day instead of one per keystroke.
// branch@head as last REPORTED to the server. The poll below compares against
// this, and nothing else — see pollGitIdentity() for why that matters.
let lastContractIdentity = null;
// The HEAD we last told the server was pushed. A push is noticed whenever HEAD
// is on a remote and differs from this, not only when HEAD itself just changed:
// "commit, wait, then push" leaves HEAD where it was.
let lastPushedHead = null;

// branch@head plus whether HEAD is pushed: pushing an existing commit changes
// its durability ("committed" -> "pushed") without changing branch or head.
const identityOf = (branch, head, pushed) => `${branch}@${head}@${pushed ? "pushed" : "local"}`;

async function reportContracts(force = false) {
  const [head, branch, base] = await Promise.all([
    getHead(repoPath),
    getBranch(repoPath),
    getBaseInfo(repoPath),
  ]);
  if (!head) return;
  const pushed = await isPushed(repoPath);
  // Branch as well as head: checking out another branch at the same commit
  // changes which registry entry this developer's work belongs to.
  const identity = identityOf(branch, head, pushed);
  if (!force && identity === lastContractIdentity) return;
  lastContractIdentity = identity;

  // Nothing committed on top of the merge-base means nothing durable to report.
  // Send an empty set anyway: that is how the server learns a branch was
  // rebased away or merged, and clears its entries.
  const changes = base.ahead > 0 ? await getBranchDiff(repoPath) : [];
  const durability = pushed ? "pushed" : "committed";
  // Tell the server what has LANDED as well as what is in flight, or a merged
  // branch keeps warning people about a change that is already in main.
  const merged = await getMergedBranches(repoPath);

  socket.emit("branch_contracts", {
    branch,
    head,
    base,
    durability,
    merged,
    // Same privacy rules as the live diff: private paths and AHEAD_SHARE_PATCH=0
    // send no content, and known token formats are masked.
    changes: redact(changes, privacyFilter(), { sharePatch })
      .filter((c) => c.patch)
      .map((c) => ({ file: c.file, patch: c.patch })),
  });
  console.log(
    `[ahead] branch contracts: ${changes.length} file(s) on ${branch || "detached"} (${durability})`
  );
}

async function report() {
  const [rawChanges, head, branch, base, rawUpstream] = await Promise.all([
    getPendingChanges(repoPath, { exclude: excludeRel, baseWorktree }),
    getHead(repoPath),
    getBranch(repoPath),
    getBaseInfo(repoPath),
    getUpstreamChanges(repoPath, baseWorktree),
  ]);

  // HEAD is on a remote and we haven't said so yet -> that's a push, whether
  // it came with a new commit or minutes after one. Team mode only: in agent
  // mode work counts until it is MERGED, and a pushed branch (a pull request)
  // is not merged.
  if (head) lastHead = head;
  if (!baseWorktree && head && head !== lastPushedHead && (await isPushed(repoPath))) {
    lastPushedHead = head;
    socket.emit("pushed", { head, branch, base });
    console.log(`[ahead] pushed ${head.slice(0, 7)}, pending cleared`);
    return;
  }

  const changes = redact(rawChanges, privacyFilter(), { sharePatch });
  // Agent mode: what landed on the main checkout since this branch started,
  // under the same privacy rules (server compares it with `changes`).
  const upstream = rawUpstream
    ? { ...rawUpstream, changes: redact(rawUpstream.changes, privacyFilter(), { sharePatch }) }
    : null;
  // The poll's baseline comes from the same moment as this report, so a merge
  // in the first seconds after start-up is not absorbed as "already known".
  if (baseWorktree) {
    const [bp, mainHead] = await Promise.all([branchPoint(repoPath, baseWorktree), getHead(baseWorktree)]);
    lastBranchPoint = `${bp}|${mainHead}`;
  }
  socket.emit("changes", { changes, branch, head, base, upstream });
  const files = changes.map((c) => c.file).join(", ");
  console.log(
    `[ahead] ${branch || "detached"} · ${changes.length} file(s) pending${
      files ? ": " + files : ""
    }`
  );
}

function schedule() {
  clearTimeout(timer);
  timer = setTimeout(() => {
    report().catch((e) => console.error("[ahead] report failed:", e.message));
  }, DEBOUNCE_MS);
}

socket.on("connect", async () => {
  console.log(`[ahead] connected to ${serverUrl} as ${username} (${repoId})`);
  socket.emit("join", await identity());
  lastHead = await getHead(repoPath);
  // Already pushed when we start is not news: don't clear pending work for it.
  if (lastPushedHead === null && lastHead && (await isPushed(repoPath))) lastPushedHead = lastHead;
  schedule();
  // Re-send on every connect: the server holds the registry in memory, so a
  // restart must not leave this branch's contracts missing until the next commit.
  reportContracts(true).catch((e) =>
    console.error("[ahead] contract report failed:", e.message)
  );
});

// Keep the local mirror current. This is what hooks/pre-edit.sh reads, so it
// must be written on every snapshot rather than on a timer.
let stopping = false;
socket.on("state", (snapshot) => {
  if (stopping) return; // stop() has cleared the mirror; don't bring it back
  try {
    writeMirror(repoPath, snapshot, { me: username });
  } catch (e) {
    // A mirror we cannot write is a hook that stays quiet, which is the correct
    // failure. Never take the daemon down over it.
    console.error("[ahead] could not write local mirror:", e.message);
  }
});

socket.on("rejected", ({ reason }) => {
  console.error(`[ahead] server rejected this connector: ${reason}`);
  process.exit(1);
});

socket.on("disconnect", () => console.log("[ahead] disconnected"));
socket.on("connect_error", (e) =>
  console.error("[ahead] connect error:", e.message)
);

// Git state can change with NO working-tree file event at all:
//
//   git checkout -b feature/x   — new branch, tree byte-identical
//   git commit                  — tree unchanged, HEAD moved
//   git push                    — nothing local changes at all
//
// The watcher ignores `.git/`, so none of these fire anything and the daemon
// keeps reporting the branch it saw at startup. That is not cosmetic: the
// server derives `horizon` (does this collide on push, or later at merge?)
// from the branch, so a stale branch silently mis-times every conflict — and
// a push would never clear that developer's pending work.
//
// Cheap poll rather than a second watcher on .git/HEAD: two git reads every few
// seconds, and it catches commits and pushes too, not just checkouts. Emits
// only when something actually changed, so it never wakes the server (or the
// model) on its own.
// Compared against what was last REPORTED, not against a baseline this poll
// takes for itself.
//
// It used to record its own baseline lazily, on its first tick — five seconds
// after startup. Whatever git state existed at that moment was treated as
// already known, so a commit made in that window was silently absorbed and
// never reported: the branch's contracts never reached the registry, with no
// error anywhere. Found by scripts/contract-demo.sh, which commits two seconds
// after the connector connects; a developer who starts the daemon and commits
// straight away hits exactly the same thing.
//
// reportContracts(true) runs on connect and sets lastContractIdentity from the
// same git read it reports on, so there is no gap between "known" and "sent".
// Agent mode: the commit this branch left the main checkout at, and the main
// checkout's head. When either moves (something was merged, this branch was
// rebased), what is in progress here, or what landed under it, changes
// without any file in this worktree changing.
let lastBranchPoint = null;

async function pollGitIdentity() {
  if (lastContractIdentity === null) return; // connect-time report not done yet
  if (baseWorktree) {
    // The branch point AND the main checkout's head: main moving forward
    // (something merged) leaves the branch point where it was but changes
    // what has landed under this branch.
    const [bp, mainHead] = await Promise.all([branchPoint(repoPath, baseWorktree), getHead(baseWorktree)]);
    const key = `${bp}|${mainHead}`;
    if (lastBranchPoint !== null && key !== lastBranchPoint) schedule();
    lastBranchPoint = key;
  }
  const [branch, head, pushed] = await Promise.all([getBranch(repoPath), getHead(repoPath), isPushed(repoPath)]);
  const identity = identityOf(branch, head, pushed);
  if (identity !== lastContractIdentity) {
    console.log(`[ahead] git state changed → ${branch || "detached"} ${(head || "").slice(0, 7)}`);
    schedule();
    // A commit, push, checkout or rebase all change what this branch contributes
    // to the registry.
    reportContracts().catch((e) =>
      console.error("[ahead] contract report failed:", e.message)
    );
  }
}

const identityTimer = setInterval(() => {
  pollGitIdentity().catch((e) => console.error("[ahead] git poll failed:", e.message));
}, GIT_POLL_MS);

const watcher = chokidar.watch(repoPath, {
  ignored: (p) =>
    p.includes("/.git/") ||
    p.includes("/node_modules/") ||
    excludeAbs.some((x) => p === x || p.startsWith(x + "/")),
  ignoreInitial: true,
  persistent: true,
});

watcher.on("all", schedule);

console.log(`[ahead] watching ${repoPath}`);

function stop() {
  stopping = true;
  clearInterval(identityTimer);
  watcher.close();
  clearMirror(repoPath);
  // Agent mode: `ahead up` stops a connector when its worktree is removed, so
  // that agent is gone for good. Say so, or the server keeps it as "offline"
  // (team-mode semantics: a closed laptop still has work on it) and every other
  // agent keeps being warned about a worktree that no longer exists.
  if (process.env.AHEAD_LOCAL === "1" && socket.connected) {
    socket.emit("leave");
    setTimeout(() => { socket.close(); process.exit(0); }, 150);
    return;
  }
  socket.close();
  process.exit(0);
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
