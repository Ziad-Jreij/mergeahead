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
} from "./gitDiff.js";
import { write as writeMirror } from "./mirror.js";

const [, , repoArg, usernameArg, repoIdArg, serverArg] = process.argv;

const repoPath = resolve(repoArg || process.cwd());
const username = usernameArg || "anon";
const repoId = repoIdArg || "default-repo";
const serverUrl = serverArg || process.env.AHEAD_SERVER || "http://localhost:4000";
const token = process.env.AHEAD_TOKEN || null;

const DEBOUNCE_MS = 400;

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
  return { repoId, username, asConnector: true, token, branch, remote, head, base };
}

// Report what this BRANCH changes about the public contract, for the registry.
//
// Separate from report() on purpose, and driven by a different clock. report()
// fires on every file event and describes the working tree — the weak,
// revertible signal. This fires only when HEAD moves (a commit or a push) and
// describes merge-base..HEAD: work that actually exists and will land.
//
// That split is the durability rule from ROADMAP.md R5 expressed in the wiring
// rather than only in the registry. It is also what keeps extraction affordable:
// a handful of calls per developer per day instead of one per keystroke.
// branch@head as last REPORTED to the server. The poll below compares against
// this, and nothing else — see pollGitIdentity() for why that matters.
let lastContractIdentity = null;

async function reportContracts(force = false) {
  const [head, branch, base] = await Promise.all([
    getHead(repoPath),
    getBranch(repoPath),
    getBaseInfo(repoPath),
  ]);
  if (!head) return;
  // Branch as well as head: checking out another branch at the same commit
  // changes which registry entry this developer's work belongs to.
  const identity = `${branch}@${head}`;
  if (!force && identity === lastContractIdentity) return;
  lastContractIdentity = identity;

  // Nothing committed on top of the merge-base means nothing durable to report.
  // Send an empty set anyway: that is how the server learns a branch was
  // rebased away or merged, and clears its entries.
  const changes = base.ahead > 0 ? await getBranchDiff(repoPath) : [];
  const durability = (await isPushed(repoPath)) ? "pushed" : "committed";
  // Tell the server what has LANDED as well as what is in flight, or a merged
  // branch keeps warning people about a change that is already in main.
  const merged = await getMergedBranches(repoPath);

  socket.emit("branch_contracts", {
    branch,
    head,
    base,
    durability,
    merged,
    changes: changes.map((c) => ({ file: c.file, patch: c.patch })),
  });
  console.log(
    `[ahead] branch contracts: ${changes.length} file(s) on ${branch || "detached"} (${durability})`
  );
}

async function report() {
  const [changes, head, branch, base] = await Promise.all([
    getPendingChanges(repoPath),
    getHead(repoPath),
    getBranch(repoPath),
    getBaseInfo(repoPath),
  ]);

  // New commit landed and it's reachable from a remote -> that's a push.
  if (head && head !== lastHead) {
    lastHead = head;
    if (await isPushed(repoPath)) {
      socket.emit("pushed", { head, branch, base });
      console.log(`[ahead] pushed ${head.slice(0, 7)} — pending cleared`);
      return;
    }
  }

  socket.emit("changes", { changes, branch, head, base });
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
  schedule();
  // Re-send on every connect: the server holds the registry in memory, so a
  // restart must not leave this branch's contracts missing until the next commit.
  reportContracts(true).catch((e) =>
    console.error("[ahead] contract report failed:", e.message)
  );
});

// Keep the local mirror current. This is what hooks/pre-edit.sh reads, so it
// must be written on every snapshot rather than on a timer.
socket.on("state", (snapshot) => {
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
async function pollGitIdentity() {
  if (lastContractIdentity === null) return; // connect-time report not done yet
  const [branch, head] = await Promise.all([getBranch(repoPath), getHead(repoPath)]);
  const identity = `${branch}@${head}`;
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
  ignored: (p) => p.includes("/.git/") || p.includes("/node_modules/"),
  ignoreInitial: true,
  persistent: true,
});

watcher.on("all", schedule);

console.log(`[ahead] watching ${repoPath}`);

process.on("SIGINT", () => {
  clearInterval(identityTimer);
  watcher.close();
  socket.close();
  process.exit(0);
});
