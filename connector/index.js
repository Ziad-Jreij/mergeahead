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
  isPushed,
} from "./gitDiff.js";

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
let lastIdentity = null;

async function pollGitIdentity() {
  const [branch, head] = await Promise.all([getBranch(repoPath), getHead(repoPath)]);
  const identity = `${branch}@${head}`;
  if (lastIdentity !== null && identity !== lastIdentity) {
    console.log(`[ahead] git state changed → ${branch || "detached"} ${(head || "").slice(0, 7)}`);
    schedule();
  }
  lastIdentity = identity;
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
