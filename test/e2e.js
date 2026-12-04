// Headless end-to-end test. Boots the sync server on a spare port, simulates
// two connectors plus a dashboard viewer, and asserts conflict classification,
// push, chat, and the full advisor task lifecycle.
//
// Runs fully offline: ANTHROPIC_API_KEY is cleared below, which stubs out both
// the semantic classifier (falls back to the line-overlap heuristic) and the
// advisor's model call (falls back to a deterministic task). Neither path
// touches the network.

import { io } from "socket.io-client";

const PORT = 4100;
// Never touch the real state file. Without this the suite both inherits tasks
// from its own previous run (so "task starts open and unowned" fails on the
// second run) and overwrites the state of any server actually running in this
// directory.
process.env.AHEAD_STATE_FILE = `/tmp/ahead-e2e-state.${process.pid}.json`;

// Pin the refine pacing: production defaults to a multi-second window to keep
// the API bill bounded, which would make every assertion here wait on a timer.
process.env.AHEAD_REFINE_DEBOUNCE_MS = "150";
process.env.AHEAD_REFINE_MAX_WAIT_MS = "400";

const URL = `http://localhost:${PORT}`;
const REPO = "test-repo";

process.env.PORT = String(PORT);
// Stub: force offline fallbacks. Assignment, NOT `delete` — deleting makes the
// variable undefined, which is exactly the condition server/env.js uses to fill
// it from .env. The delete worked only while no .env existed; the moment a real
// key landed, this "stub" quietly re-enabled live API calls in the test suite.
process.env.ANTHROPIC_API_KEY = "";
// The hooks tell agents apart by these (hooks/agents.js agentFrom, hooks/host.sh).
// Running the tests from inside an agent or an editor must not change what they see.
for (const k of ["AHEAD_AGENT", "CLAUDECODE", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_SESSION_ID", "COPILOT_CLI", "COPILOT_ALLOW_ALL", "CURSOR_VERSION"]) delete process.env[k];

const { httpServer } = await import("../server/index.js");

function assert(cond, label) {
  if (!cond) {
    console.error(`✗ ${label}`);
    process.exitCode = 1;
    throw new Error(label);
  }
  console.log(`✓ ${label}`);
}

function connect(username, asConnector, extra = {}) {
  return new Promise((resolve) => {
    const s = io(URL, { transports: ["websocket"] });
    s.on("connect", () => {
      s.emit("join", { repoId: REPO, username, asConnector, ...extra });
      resolve(s);
    });
  });
}

// Wait for the next `state` snapshot that satisfies `pred`.
function nextState(socket, pred = () => true, label = "state", timeout = 8000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      socket.off("state", onState);
      reject(new Error(`timed out waiting for ${label}`));
    }, timeout);
    function onState(s) {
      if (!pred(s)) return;
      clearTimeout(t);
      socket.off("state", onState);
      resolve(s);
    }
    socket.on("state", onState);
  });
}

// Pull a fresh snapshot without changing anything, to check that an event was
// correctly ignored.
function currentState(socket) {
  const waiting = nextState(socket, () => true, "refreshed snapshot");
  socket.emit("join", { repoId: REPO, username: "viewer", asConnector: false });
  return waiting;
}

const change = (file, hunks) => ({
  file,
  hunks,
  summary: `${hunks.length} hunk(s) changed`,
  patch: `@@ synthetic diff for ${file} @@`,
});

const suiteStateFile = process.env.AHEAD_STATE_FILE;

async function main() {
  // Fresh slate every run — a leftover state file would restore tasks from the
  // previous run and invalidate the lifecycle assertions below.
  const { existsSync: ex, unlinkSync: rm } = await import("fs");
  if (ex(process.env.AHEAD_STATE_FILE)) rm(process.env.AHEAD_STATE_FILE);

  const BASE = { ref: "origin/main", sha: "base111", ahead: 1 };
  const alice = await connect("alice", true, { branch: "main", base: BASE, remote: "git@x:team/app.git" });
  const bob = await connect("bob", true, { branch: "main", base: BASE, remote: "git@x:team/app.git" });
  const viewer = await connect("viewer", false);

  // --- hard conflict: same file, overlapping line ranges ---
  let waiting = nextState(viewer, (s) => s.conflicts.length > 0, "hard conflict");
  alice.emit("changes", { changes: [change("src/auth.py", [{ start: 10, end: 20 }])], branch: "main", base: BASE });
  bob.emit("changes", { changes: [change("src/auth.py", [{ start: 15, end: 25 }])], branch: "main", base: BASE });
  let state = await waiting;

  assert(state.devs.length === 2, "both connectors registered");
  assert(state.devs.every((d) => d.branch === "main"), "connectors report their branch");
  assert(state.sameTree === true, "server confirms both devs are on the same tree");
  assert(
    state.devs.map((d) => d.devId).sort().join() === "alice,bob",
    "devId is the stable username, not a socket id"
  );
  assert(state.conflicts.length === 1, "one conflict reported");
  assert(state.conflicts[0].level === "hard", "overlapping ranges classify as hard");
  assert(state.conflicts[0].file === "src/auth.py", "conflict names the shared file");
  assert(state.conflicts[0].horizon === "now", "same branch + same base => horizon 'now'");

  // --- the advisor turns that conflict into a task ---
  state = await nextState(viewer, (s) => s.tasks.length > 0, "advisor task");
  let task = state.tasks[0];
  assert(state.tasks.length === 1, "conflict produces exactly one task");
  assert(task.file === "src/auth.py", "task names the conflicted file");
  assert(task.severity === "hard", "task carries the conflict severity");
  assert(task.status === "open" && task.owner === null, "task starts open and unowned");
  assert(
    task.prompt.includes("src/auth.py") && task.prompt.length > 80,
    "task carries a self-contained paste-ready prompt"
  );
  assert(
    task.between.includes("alice") && task.between.includes("bob"),
    "task records who it is between, by stable username"
  );
  assert(task.kind === "conflict", "conflict task is tagged kind=conflict");
  assert(
    typeof task.description === "string" && task.description.length > 10,
    "task carries a short description for the card"
  );

  // --- no duplicate task while one is already live for the same conflict ---
  waiting = nextState(
    viewer,
    (s) => s.conflicts.length === 1 && s.conflicts[0].level === "soft",
    "soft conflict"
  );
  bob.emit("changes", { changes: [change("src/auth.py", [{ start: 80, end: 90 }])] });
  state = await waiting;
  assert(state.conflicts[0].level === "soft", "same file, disjoint ranges classify as soft");
  await new Promise((r) => setTimeout(r, 1200)); // let a refine pass run
  state = await currentState(viewer);
  assert(state.tasks.length === 1, "no duplicate task for an already-tracked conflict");
  assert(
    state.tasks[0].id === task.id && state.tasks[0].severity === "soft",
    "the same card follows the collision from hard to soft, rewritten for what is true now"
  );

  // --- claim_task sets the owner and flips status ---
  waiting = nextState(viewer, (s) => s.tasks[0]?.status === "claimed", "claim");
  viewer.emit("claim_task", { taskId: task.id });
  state = await waiting;
  assert(state.tasks[0].status === "claimed", "claim_task flips status to claimed");
  assert(state.tasks[0].ownerName === "viewer", "claim_task records the owner name");
  assert(state.tasks[0].owner === "viewer", "claim_task records the owner by username");

  // --- a non-owner cannot move someone else's task ---
  alice.emit("task_status", { taskId: task.id, status: "done" });
  state = await currentState(viewer);
  assert(state.tasks[0].status === "claimed", "non-owner task_status is ignored");

  // --- the owner can ---
  waiting = nextState(viewer, (s) => s.tasks[0]?.status === "resolving", "resolving");
  viewer.emit("task_status", { taskId: task.id, status: "resolving" });
  state = await waiting;
  assert(state.tasks[0].status === "resolving", "owner can advance their own task");

  // --- no conflict: different files. The task's conflict is gone -> done ---
  waiting = nextState(viewer, (s) => s.conflicts.length === 0, "no conflict");
  bob.emit("changes", { changes: [change("src/util.py", [{ start: 1, end: 5 }])] });
  state = await waiting;
  assert(state.conflicts.length === 0, "different files produce no conflict");
  assert(state.tasks.length === 0, "resolved conflict stops surfacing its task");

  // --- push clears that dev's pending changes ---
  waiting = nextState(
    viewer,
    (s) => s.devs.some((d) => d.username === "alice" && d.changes.length === 0),
    "push clears pending"
  );
  alice.emit("pushed", { head: "abc1234" });
  state = await waiting;
  const a = state.devs.find((d) => d.username === "alice");
  assert(a.changes.length === 0, "push clears the pusher's pending changes");
  assert(a.pushedHead === "abc1234", "pushed head recorded");

  // --- chat ---
  waiting = nextState(viewer, (s) => s.chat.length > 0, "chat message");
  viewer.emit("chat", { username: "viewer", text: "taking auth.py" });
  state = await waiting;
  assert(state.chat[0].text === "taking auth.py", "chat message broadcast");

  // --- advisories: recommendations that are not about a conflict ---
  waiting = nextState(
    viewer,
    (s) => s.tasks.some((t) => t.kind === "advice" && t.key?.startsWith("advice:surface")),
    "wide-surface advisory"
  );
  alice.emit("changes", {
    changes: ["a.py", "b.py", "c.py", "d.py", "e.py"].map((f) =>
      change("src/" + f, [{ start: 1, end: 3 }])),
    branch: "main",
  });
  state = await waiting;
  const surf = state.tasks.find((t) => t.key?.startsWith("advice:surface"));
  assert(surf.severity === "info", "advisory uses the info severity");
  assert(surf.file === null, "pipeline-wide advisory has no single file");
  assert(surf.prompt.length > 80, "advisory still carries a paste-ready prompt");
  assert(surf.description.includes("5 files"), "advisory description states the finding");

  // it must disappear on its own once it stops being true
  waiting = nextState(
    viewer,
    (s) => !s.tasks.some((t) => t.key?.startsWith("advice:surface")),
    "advisory self-clears"
  );
  alice.emit("changes", { changes: [change("src/auth.py", [{ start: 10, end: 20 }])], branch: "main" });
  state = await waiting;
  assert(
    !state.tasks.some((t) => t.key?.startsWith("advice:surface")),
    "advisory clears itself when no longer warranted"
  );

  // --- a dev on another branch is flagged as a different tree ---
  waiting = nextState(viewer, (s) => s.sameTree === false, "divergent tree");
  bob.emit("changes", { changes: [change("src/util.py", [{ start: 1, end: 5 }])], branch: "feature/x" });
  state = await waiting;
  assert(state.sameTree === false, "server detects devs on different branches");
  assert(
    state.health && state.health.mixedRemotes === false,
    "different branches alone is NOT flagged as unhealthy"
  );
  assert(
    state.trees["feature/x"].includes("bob") && state.trees["main"].includes("alice"),
    "trees group developers by branch"
  );

  // --- identity survives a reconnect: same devId, work preserved ---
  bob.close();
  await new Promise((r) => setTimeout(r, 300));
  const bob2 = await connect("bob", true, { branch: "main" });
  state = await currentState(viewer);
  const bobRow = state.devs.filter((d) => d.username === "bob");
  assert(bobRow.length === 1, "reconnecting does not duplicate the developer");
  assert(bobRow[0].devId === "bob", "devId is stable across a reconnect");
  assert(bobRow[0].changes.length === 1, "pending work survives a reconnect");

  // --- git topology: cross-branch conflicts are kept, but marked 'later' ---
  waiting = nextState(
    viewer,
    (s) => s.conflicts.some((c) => c.horizon === "later"),
    "cross-branch horizon"
  );
  alice.emit("changes", { changes: [change("src/pay.py", [{ start: 5, end: 9 }])], branch: "main", base: BASE });
  bob2.emit("changes", {
    changes: [change("src/pay.py", [{ start: 5, end: 9 }])],
    branch: "feature/pay", base: BASE,
  });
  state = await waiting;
  const xb = state.conflicts.find((c) => c.file === "src/pay.py");
  assert(xb, "cross-branch overlap is still reported as a conflict, not suppressed");
  assert(xb.level === "hard", "cross-branch overlap keeps its real severity");
  assert(xb.horizon === "later", "different branches => horizon 'later'");

  // --- diverged merge-bases make comparisons approximate ---
  waiting = nextState(
    viewer,
    (s) => s.conflicts.some((c) => c.horizon === "unsure"),
    "diverged base horizon"
  );
  bob2.emit("changes", {
    changes: [change("src/pay.py", [{ start: 5, end: 9 }])],
    branch: "main", base: { ref: "origin/main", sha: "base999", ahead: 4 },
  });
  state = await waiting;
  assert(
    state.conflicts.find((c) => c.file === "src/pay.py").horizon === "unsure",
    "same branch but different merge-base => horizon 'unsure'"
  );
  state = await currentState(viewer);
  assert(
    state.tasks.some((t) => t.key?.startsWith("advice:desync")),
    "diverged bases raise a desync advisory"
  );
  assert(
    state.health.desyncedBranches.includes("main"),
    "health flags the branch where people have not pulled"
  );

  // --- two different repositories sharing one room ---
  waiting = nextState(
    viewer,
    (s) => s.tasks.some((t) => t.key?.startsWith("advice:remote")),
    "wrong-repo advisory"
  );
  bob2.emit("join", {
    repoId: REPO, username: "bob", asConnector: true,
    branch: "main", base: BASE, remote: "git@x:someone/other.git",
  });
  state = await waiting;
  assert(
    state.tasks.some((t) => t.key?.startsWith("advice:remote")),
    "mismatched git remotes raise a wrong-repo advisory"
  );
  assert(state.health.mixedRemotes === true, "health flags two repos in one room");

  [alice, bob2, viewer].forEach((s) => s.close());
  httpServer.close();
  await new Promise((r) => setTimeout(r, 200));
  await tokenAuthCase();
  await mcpCase();
  await claimedTaskSurvivesOfflineCase();
  await restartPreservesClaimsCase();
  await contractExtractionCase();
  await registryCase();
  await mirrorCase();
  await preEditHookCase();
  await modelShapeCase();
  await extractionHygieneCase();
  await mergedBranchCase();
  await sessionStartCase();
  await eventLogCase();

  // Don't leave a state file behind in /tmp on every run.
  const fs = await import("fs");
  if (fs.existsSync(suiteStateFile)) fs.unlinkSync(suiteStateFile);

  console.log("\n✓ all cases passed");
}

// Contract extraction (docs/design/roadmap.md Phase 1.1) — the core of the coordination
// layer. Runs against a REAL git repo, because the input format is half the
// problem: the branch diff must be measured from the merge-base (durable work,
// not a working-tree edit that may be reverted) and must carry context lines
// (a class field is indistinguishable from a local variable without them).
//
// Offline throughout: asserts the heuristic layer, which is what Tier 0 ships
// and what every other layer falls back to.
async function contractExtractionCase() {
  const { execFileSync } = await import("child_process");
  const { mkdtempSync, writeFileSync, mkdirSync, rmSync } = await import("fs");
  const { tmpdir } = await import("os");
  const { join } = await import("path");

  const repo = mkdtempSync(join(tmpdir(), "ahead-contract-"));
  const git = (...args) => execFileSync("git", args, { cwd: repo });

  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@test");
  git("config", "user.name", "t");
  mkdirSync(join(repo, "src"));

  writeFileSync(join(repo, "src/session.py"), `"""Session handling."""


class Session:
    user: User
    token: str


def login(username, password):
    """Log a user in."""
    count: int = 0
    return Session()
`);
  git("add", "-A");
  git("commit", "-q", "-m", "init");

  // A branch that changes the public contract.
  git("checkout", "-q", "-b", "alice/sso");
  writeFileSync(join(repo, "src/session.py"), `"""Session handling."""


class Session:
    user_id: str
    token: str


def authenticate(credentials):
    """Authenticate via SSO."""
    count: int = 0
    return Session()
`);
  git("commit", "-q", "-am", "migrate to sso");

  const { getBranchDiff } = await import("../connector/gitDiff.js");
  const { extractHeuristic, extractSemantic } = await import("../server/contracts.js");

  const changes = await getBranchDiff(repo);
  assert(changes.length === 1, "branch diff finds the changed file");
  assert(
    changes[0].patch.includes("class Session:"),
    "branch diff carries context lines, so a class field is distinguishable from a local"
  );
  assert(
    !changes[0].patch.includes("count: int = 0\n+"),
    "an unchanged local variable does not appear as a change"
  );

  const found = extractHeuristic(changes[0].file, changes[0].patch);
  const bySymbol = Object.fromEntries(found.map((c) => [c.symbol, c]));
  assert(bySymbol.login?.kind === "removed", "heuristic sees login() removed");
  assert(bySymbol.login?.breaking === true, "a removed public symbol is breaking");
  assert(bySymbol.authenticate?.kind === "added", "heuristic sees authenticate() added");
  assert(
    found.every((c) => c.confidence === "low"),
    "heuristic output is marked low confidence - it reads text, not types"
  );

  // Documents a KNOWN GAP rather than pretending otherwise: the heuristic finds
  // definitions, not fields, so Session.user -> user_id is invisible to it.
  // This is precisely what the model layer exists to catch.
  assert(
    !found.some((c) => c.symbol === "user" || c.symbol === "user_id"),
    "known gap: the heuristic does not see field-level contract changes"
  );

  // With no API key the semantic layer must degrade to the heuristic, never throw.
  const semantic = await extractSemantic(changes[0].file, changes[0].patch, { branch: "alice/sso" });
  assert(
    JSON.stringify(semantic) === JSON.stringify(found),
    "semantic extraction falls back to the heuristic with no API key"
  );

  // A local-only repo (no origin) must still produce a merge-base, or contract
  // extraction silently covers nothing.
  const { getBaseInfo } = await import("../connector/gitDiff.js");
  const base = await getBaseInfo(repo);
  assert(base.sha, "a repo with no remote still resolves a merge-base against local trunk");

  rmSync(repo, { recursive: true, force: true });
}

// The contract registry (docs/design/roadmap.md Phase 1.2) — the piece the hook reads, and
// the asset worth owning. Two properties decide whether this survives real use,
// and both are tested here rather than assumed:
//
//   R5 durability   never warn on work that can still be reverted. Acting on
//                   the weakest signal is what sank the previous product.
//   R3 false alarms a spurious warning before every edit gets the tool
//                   uninstalled inside a week.
async function registryCase() {
  const { createRegistry, upsert, match, briefing, summary, remove } =
    await import("../server/registry.js");

  const aliceContracts = [
    {
      symbol: "Session.user", kind: "removed", file: "auth/session.py",
      before: "user: User", after: null, replacement: "Session.user_id",
      breaking: true, confidence: "high",
      note: "Session.user replaced by user_id: str.",
    },
    {
      symbol: "login", kind: "removed", file: "auth/session.py",
      before: "login(username, password)", after: null, replacement: "authenticate",
      breaking: true, confidence: "high",
      note: "login() deprecated in favour of authenticate(credentials).",
    },
  ];

  const build = (durability = "pushed", contracts = aliceContracts) => {
    const reg = createRegistry();
    upsert(reg, {
      devId: "alice", username: "alice", branch: "alice/sso", durability,
      intent: "Migrating auth to SSO; password path deprecated.",
      contracts,
    });
    return reg;
  };

  // The worked example: bob's agent about to write against the old contract.
  const naive = `from auth.session import login\n\ndef recent(session):\n    return session.user.email\n`;

  const hit = match(build(), naive, { excludeDev: "bob" });
  assert(hit.length === 2, "registry matches both stale symbols bob depends on");
  assert(hit[0].branch === "alice/sso", "a match carries the branch it came from");
  assert(hit[0].note, "a match carries an actionable note for the agent");

  // --- R5: durability ---
  assert(
    match(build("uncommitted"), naive, { excludeDev: "bob" }).length === 0,
    "uncommitted work never raises a warning - it can still be reverted"
  );
  assert(
    match(build("committed"), naive, { excludeDev: "bob" }).length === 2,
    "committed work does raise a warning"
  );

  // --- R3: false alarms ---
  assert(
    match(build(), "def unrelated():\n    return 42\n", { excludeDev: "bob" }).length === 0,
    "unrelated code produces no warning"
  );

  const generic = createRegistry();
  upsert(generic, {
    devId: "carol", branch: "carol/x", durability: "pushed",
    contracts: [{ symbol: "data", kind: "removed", file: "x.py", breaking: true, confidence: "high", note: "n" }],
  });
  assert(
    match(generic, "const data = fetch()", { excludeDev: "bob" }).length === 0,
    "a symbol named `data` never matches - too generic to be safe"
  );

  const qualified = createRegistry();
  upsert(qualified, {
    devId: "carol", branch: "carol/x", durability: "pushed",
    contracts: [{ symbol: "Session.user", kind: "removed", file: "x.py", breaking: true, confidence: "high", note: "n" }],
  });
  assert(
    match(qualified, "return obj.user.email", { excludeDev: "bob" }).length === 0,
    "a bare .user without its owner does not match"
  );

  // --- own work is not news ---
  assert(
    match(build(), naive, { excludeDev: "alice" }).length === 0,
    "a developer is never warned about their own branch"
  );

  // --- a revert must be forgotten ---
  const reverted = build();
  upsert(reverted, { devId: "alice", username: "alice", branch: "alice/sso", durability: "pushed", contracts: [] });
  assert(
    match(reverted, naive, { excludeDev: "bob" }).length === 0,
    "emptying a branch clears its symbols - a reverted change stops warning"
  );

  // --- merged branch drops out ---
  const merged = build();
  remove(merged, "alice", "alice/sso");
  assert(match(merged, naive, { excludeDev: "bob" }).length === 0, "a merged branch leaves the registry");

  // --- briefing ---
  const brief = briefing(build(), { excludeDev: "bob" });
  assert(brief && brief.includes("alice/sso"), "briefing names the branch");
  assert(brief.includes("Intent:"), "briefing carries branch intent when known");
  assert(
    briefing(createRegistry(), { excludeDev: "bob" }) === null,
    "briefing is null when there is nothing to say - silence is the default"
  );
  assert(
    briefing(build("uncommitted"), { excludeDev: "bob" }) === null,
    "briefing also respects durability"
  );

  assert(summary(build(), { excludeDev: "bob" }).length === 2, "summary lists one row per symbol");
}

// The local state mirror (docs/design/roadmap.md Phase 1.3) — what makes the pre-edit hook
// affordable. Measured when it was designed (current numbers: hooks/README.md):
//
//   node -e ''                      43 ms   <- startup alone
//   node + import the registry      53 ms   <- over the 50ms budget, no work done
//   grep -F -f against 500 symbols   6 ms
//
// So the hook cannot boot Node on every edit however fast the matching is.
// symbols.txt is the cheap gate; state.json is only read on the rare edit that
// mentions something.
async function mirrorCase() {
  const { write, read, mirrorDir, project } = await import("../connector/mirror.js");
  const { fromEntries, match } = await import("../server/registry.js");
  const { readFileSync, rmSync, existsSync } = await import("fs");
  const { mkdtempSync } = await import("fs");
  const { tmpdir } = await import("os");
  const { join } = await import("path");

  const cache = mkdtempSync(join(tmpdir(), "ahead-cache-"));
  process.env.AHEAD_CACHE_DIR = cache;

  const repo = "/tmp/ahead-mirror-test-repo";
  const snapshot = {
    repoId: "team",
    registry: [
      {
        symbol: "Session.user", kind: "removed", file: "auth/session.py", breaking: true,
        confidence: "high", username: "alice", branch: "alice/sso", durability: "pushed",
        replacement: "Session.user_id", note: "Session.user replaced by user_id: str.",
      },
      {
        symbol: "login", kind: "removed", file: "auth/session.py", breaking: true,
        confidence: "high", username: "alice", branch: "alice/sso", durability: "pushed",
        replacement: "authenticate", note: "login() deprecated in favour of authenticate().",
      },
      {
        symbol: "ownThing", kind: "added", file: "x.py", breaking: false,
        confidence: "high", username: "bob", branch: "bob/admin", durability: "pushed", note: "mine",
      },
    ],
  };

  const { dir, symbolCount } = write(repo, snapshot, { me: "bob" });
  assert(symbolCount === 2, "mirror excludes the reader's own branch from the gate file");
  assert(mirrorDir(repo) === dir, "mirror path is derivable from the repo path alone");
  assert(!dir.startsWith(repo), "mirror lives outside the repo - the connector stays read-only");

  const gate = readFileSync(join(dir, "symbols.txt"), "utf8");
  assert(gate.includes("Session.user") && gate.includes("login"), "gate file lists the symbols");
  assert(!gate.includes("ownThing"), "gate file excludes the reader's own symbols");

  const state = read(repo);
  assert(state.contracts.length === 2, "state.json round-trips");
  assert(state.contracts[0].note, "state.json keeps the note the hook will show");

  // The sharp edge that prompted fromEntries(): upsert() keys by dev+branch and
  // replaces wholesale, so the obvious per-contract loop keeps only the last.
  const reg = fromEntries(state.contracts);
  const naive = `from auth.session import login\ndef recent(session): return session.user.email\n`;
  assert(
    match(reg, naive, { excludeDev: "bob" }).length === 2,
    "fromEntries rebuilds every symbol - a per-contract upsert loop would drop all but the last"
  );

  // A corrupt mirror must never break somebody's edit.
  const { writeFileSync } = await import("fs");
  writeFileSync(join(dir, "state.json"), "{ not json");
  assert(read(repo) === null, "a corrupt mirror reads as null rather than throwing");

  rmSync(cache, { recursive: true, force: true });
  delete process.env.AHEAD_CACHE_DIR;
}

// The PreToolUse hook (docs/design/roadmap.md Phase 1.4) — driven exactly as Claude Code
// drives it: the documented JSON on stdin, JSON on stdout, advisory only.
//
// The property that matters most is the LAST one asserted here. The gate must be
// a superset of the matcher: it greps fixed strings, the matcher applies
// qualified-name rules, and when the two drifted the gate silently swallowed the
// flagship case (registry `Session.user` vs code `session.user.email`). A gate
// false positive costs one wasted slow path; a gate false negative costs the
// product.
async function preEditHookCase() {
  const { execFileSync } = await import("child_process");
  const { mkdtempSync, rmSync } = await import("fs");
  const { tmpdir } = await import("os");
  const { join } = await import("path");
  const { write } = await import("../connector/mirror.js");
  const { gateTerms, mentions } = await import("../server/registry.js");

  const cache = mkdtempSync(join(tmpdir(), "ahead-hook-"));
  const repo = "/tmp/ahead-hook-test-repo";
  const env = { ...process.env, AHEAD_CACHE_DIR: cache };

  const prev = process.env.AHEAD_CACHE_DIR;
  process.env.AHEAD_CACHE_DIR = cache;
  write(repo, {
    repoId: "team",
    registry: [
      {
        symbol: "Session.user", kind: "removed", file: "auth/session.py", breaking: true,
        confidence: "high", username: "alice", branch: "alice/sso", durability: "pushed",
        replacement: "Session.user_id", intent: "Migrating auth to SSO.",
        note: "Session.user replaced by user_id: str.",
      },
      {
        symbol: "ownThing", kind: "added", file: "x.py", breaking: false, confidence: "high",
        username: "bob", branch: "bob/admin", durability: "pushed", note: "mine",
      },
    ],
  }, { me: "bob" });
  if (prev === undefined) delete process.env.AHEAD_CACHE_DIR;
  else process.env.AHEAD_CACHE_DIR = prev;

  const runHook = (payload, repoArg = repo) => {
    const out = execFileSync("bash", ["hooks/pre-edit.sh", repoArg], {
      input: JSON.stringify(payload),
      env,
      encoding: "utf8",
    });
    return out.trim() ? JSON.parse(out) : null;
  };

  const edit = (newString) => ({
    hook_event_name: "PreToolUse",
    cwd: repo,
    tool_name: "Edit",
    tool_input: { file_path: `${repo}/api/admin.py`, old_string: "x", new_string: newString },
  });

  // --- the case the product exists for ---
  const warned = runHook(edit("return session.user.email"));

  // Cursor's edit_file sends a code_edit that cannot be placed on lines; its
  // text is still checked for contracts in flight.
  // Grok Build hears the note after the edit (postToolUse), so nothing before it.
  const cursorCall = {
    conversation_id: "c", hook_event_name: "preToolUse", tool_name: "Write", tool_use_id: "t1", workspace_roots: [repo],
    tool_input: { file_path: `${repo}/api/admin.py`, code_edit: "return session.user.email" },
  };
  const viaCursor = execFileSync("bash", ["hooks/cursor/pre-tool-use.sh"], { input: JSON.stringify(cursorCall), env, encoding: "utf8" });
  const afterCursor = execFileSync("bash", ["hooks/cursor/post-tool-use.sh"], {
    input: JSON.stringify({ ...cursorCall, hook_event_name: "postToolUse", tool_output: "{}" }),
    env,
    encoding: "utf8",
  });
  assert(
    viaCursor.trim() === "" && /Session\.user/.test(JSON.parse(afterCursor || "{}").additional_context || ""),
    "a Cursor edit that cannot be placed on lines is still checked for contracts"
  );
  assert(warned, "hook warns when an edit depends on a contract in flight");
  assert(
    warned.hookSpecificOutput.additionalContext.includes("Session.user"),
    "the warning names the symbol"
  );
  assert(
    warned.hookSpecificOutput.additionalContext.includes("Session.user_id"),
    "the warning names the replacement to write against instead"
  );
  assert(
    warned.hookSpecificOutput.additionalContext.includes("Migrating auth to SSO"),
    "the warning carries branch intent, which separates a migration from a break"
  );

  // MultiEdit carries its text in edits[], and used to be skipped entirely.
  const multi = runHook({
    hook_event_name: "PreToolUse", cwd: repo, tool_name: "MultiEdit",
    tool_input: { file_path: `${repo}/api/admin.py`, edits: [{ old_string: "x", new_string: "return session.user.email" }] },
  });
  assert(
    multi?.hookSpecificOutput.additionalContext.includes("Session.user"),
    "a MultiEdit is checked for contracts in flight, like an Edit"
  );

  // --- advisory, never blocking ---
  assert(
    !JSON.stringify(warned).includes("permissionDecision"),
    "the hook never returns a permission decision - it reports, it does not block"
  );
  assert(
    warned.hookSpecificOutput?.hookEventName === "PreToolUse",
    "the hook returns the documented hookSpecificOutput shape"
  );

  // --- silence is the default ---
  assert(runHook(edit("return sum(x for x in xs)")) === null, "unrelated edits are silent");
  assert(runHook(edit("ownThing()")) === null, "a developer's own branch is silent");
  assert(
    runHook(
      { ...edit("session.user"), cwd: "/tmp/no-such-ahead-repo",
        tool_input: { file_path: "/tmp/no-such-ahead-repo/api/admin.py", old_string: "x", new_string: "session.user" } },
      "/tmp/no-such-ahead-repo"
    ) === null,
    "no connector running means silence, not an error"
  );

  // --- never break somebody's edit ---
  const junk = execFileSync("bash", ["hooks/pre-edit.sh", repo], {
    input: "not json at all Session.user", env, encoding: "utf8",
  });
  assert(junk.trim() === "", "malformed input produces no output and does not fail the edit");

  // --- the invariant that bit us: gate ⊇ matcher ---
  const samples = [
    ["Session.user", "return session.user.email"],
    ["Session.user", "s = Session(); return s.user"],
    ["login", "from auth import login"],
    ["Order.total", "return order.total"],
  ];
  for (const [symbol, code] of samples) {
    if (!mentions(code, symbol)) continue;
    const terms = gateTerms(symbol);
    const opens = terms.some((t) => code.toLowerCase().includes(t.toLowerCase()));
    assert(opens, `gate is a superset of the matcher for ${symbol} (${code.slice(0, 28)}...)`);
  }

  rmSync(cache, { recursive: true, force: true });
}

// Per-model request shape (server/model.js).
//
// Regression guard for a bug that cost an entire evaluation run and would have
// been invisible in production: every request was written with
// `thinking: {type:"adaptive"}`, but cost tiering points extraction and
// classification at claude-haiku-4-5, which rejects it with a 400. Every call
// failed, every layer fell back to the heuristic, and the dashboard still said
// the AI layer was on. Only server/aiStatus.js made it visible.
//
// The model env vars are operator-configurable, so this must hold for whatever
// somebody points them at.
async function modelShapeCase() {
  const { requestShape, supportsAdaptiveThinking } = await import("../server/model.js");
  const format = { type: "json_schema", schema: { type: "object" } };

  const adaptive = requestShape("claude-opus-5", { format, effort: "low" });
  assert(adaptive.thinking?.type === "adaptive", "4.6+ models get adaptive thinking");
  assert(adaptive.output_config.effort === "low", "4.6+ models get effort");
  assert(adaptive.output_config.format === format, "structured output is kept alongside effort");

  for (const old of ["claude-haiku-4-5", "claude-sonnet-4-5"]) {
    const shape = requestShape(old, { format, effort: "low" });
    assert(!("thinking" in shape), `${old} must not be sent adaptive thinking (400)`);
    assert(!("effort" in (shape.output_config || {})), `${old} must not be sent effort (400)`);
    assert(shape.output_config.format === format, `${old} still gets structured output`);
  }

  assert(supportsAdaptiveThinking("claude-sonnet-5"), "sonnet 5 supports adaptive thinking");
  assert(!supportsAdaptiveThinking("claude-haiku-4-5"), "haiku 4.5 does not");
  assert(supportsAdaptiveThinking("claude-haiku-5-5"), "haiku 5.5 supports adaptive thinking");
  {
    const m = await import("../server/model.js");
    assert(
      supportsAdaptiveThinking(m.classifyModel()) && supportsAdaptiveThinking(m.advisorModel()),
      "the default models accept the request shape they are sent (no silent 400s)"
    );
  }
  assert(
    !supportsAdaptiveThinking("some-unknown-model"),
    "an unknown model gets the conservative shape rather than a 400"
  );
}

// Extraction hygiene — both rules came from backtesting real commit history
// rather than from reasoning, and both are noise controls (docs/design/roadmap.md R3).
async function extractionHygieneCase() {
  const { isExtractable, dedupe } = await import("../server/contracts.js");

  // A markdown heading was reported as a breaking `behaviour_changed` contract
  // change. Prose has no callers. Filtering also cut the calls on a 10-commit
  // backtest by a third, so this is a cost control as much as a noise one.
  for (const f of ["docs/design/roadmap.md", "docs/guide.rst", "LICENSE", "notes.txt", "logo.png", "package-lock.json"]) {
    assert(!isExtractable(f), `${f} defines no contract and is never extracted`);
  }

  // Deliberately still extracted: these often ARE the contract, and they are
  // exactly the cross-service cases a compiler never catches.
  for (const f of ["server/store.js", "db/schema.sql", "api/openapi.yaml", "migrations/001.sql"]) {
    assert(isExtractable(f), `${f} can carry a contract and is extracted`);
  }

  // One change seen from two files is one change. Backtesting reported
  // `store.stateFile` from the call site and `stateFile` from the definition -
  // the same property-to-method change, twice.
  const merged = dedupe([
    { symbol: "store.stateFile", kind: "signature_changed", confidence: "high", file: "server/index.js" },
    { symbol: "stateFile", kind: "type_changed", confidence: "high", file: "server/store.js" },
    { symbol: "login", kind: "removed", confidence: "high", file: "auth.py" },
  ]);
  assert(merged.length === 2, "the same symbol seen from two files collapses to one finding");
  assert(
    merged.some((m) => m.symbol === "login"),
    "deduping does not drop unrelated symbols"
  );
  const owners = dedupe([
    { symbol: "Order.status", kind: "type_changed", confidence: "high", file: "orders.py" },
    { symbol: "Payment.status", kind: "removed", confidence: "high", file: "payments.py" },
    { symbol: "status", kind: "renamed", confidence: "high", file: "payments.py" },
  ]);
  assert(
    owners.filter((m) => /status/i.test(m.symbol)).length === 2,
    "the same member on two different owners (Order.status, Payment.status) stays two changes"
  );
}

// Landed work must stop warning people (docs/design/roadmap.md R5, the other direction).
//
// Found end to end against two real clones: alice merged alice/sso into main and
// pushed, her connector then reported for `main`, and the registry entry keyed
// to `alice/sso` was never touched again - so bob kept being warned about a
// change that was already in main. A connector only ever reports its CURRENT
// branch, so it must also say which of its branches have landed.
async function mergedBranchCase() {
  const { execFileSync } = await import("child_process");
  const { mkdtempSync, writeFileSync, mkdirSync, rmSync } = await import("fs");
  const { tmpdir } = await import("os");
  const { join } = await import("path");
  const { getMergedBranches } = await import("../connector/gitDiff.js");

  const repo = mkdtempSync(join(tmpdir(), "ahead-merged-"));
  const git = (...a) => execFileSync("git", a, { cwd: repo, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  mkdirSync(join(repo, "src"));
  writeFileSync(join(repo, "src/a.py"), "def login(u, p):\n    return 1\n");
  git("add", "-A");
  git("commit", "-q", "-m", "init");

  git("checkout", "-q", "-b", "feature/sso");
  writeFileSync(join(repo, "src/a.py"), "def authenticate(c):\n    return 1\n");
  git("commit", "-q", "-am", "sso");

  // Unmerged: nothing has landed, and the current branch is never listed.
  let merged = await getMergedBranches(repo);
  assert(!merged.includes("feature/sso"), "the current branch is never reported as merged");
  assert(!merged.includes("main"), "the trunk is not reported as merged into itself");

  // Merge it and look from main.
  git("checkout", "-q", "main");
  git("merge", "-q", "feature/sso");
  merged = await getMergedBranches(repo);
  assert(
    merged.includes("feature/sso"),
    "once merged into the trunk, a branch is reported so the registry can drop it"
  );
  assert(!merged.includes("main"), "the trunk is still excluded when it is the current branch");

  // The registry drops it on that signal.
  const { createRegistry, upsert, remove, entries } = await import("../server/registry.js");
  const reg = createRegistry();
  upsert(reg, {
    devId: "alice", username: "alice", branch: "feature/sso", durability: "pushed",
    contracts: [{ symbol: "login", kind: "removed", file: "src/a.py", breaking: true, confidence: "high", note: "n" }],
  });
  assert(entries(reg, { excludeDev: "bob" }).length === 1, "an in-flight branch warns");
  for (const gone of merged) remove(reg, "alice", gone);
  assert(
    entries(reg, { excludeDev: "bob" }).length === 0,
    "a merged branch stops warning - the change has landed and is git's job now"
  );

  rmSync(repo, { recursive: true, force: true });
}

// The SessionStart briefing (docs/design/roadmap.md Phase 1.5).
//
// This is the everyday half of the product. The pre-edit hook is the catch, but
// catches are occasional, and a tool that only pays off occasionally gets
// uninstalled before it ever does (R4). A session that opens already knowing
// what the team is reshaping writes better code even when nothing collides.
//
// Which makes silence the thing to guard: a briefing that fires when it has
// nothing to say is a daily annoyance rather than a daily benefit.
async function sessionStartCase() {
  const { execFileSync } = await import("child_process");
  const { mkdtempSync, rmSync } = await import("fs");
  const { tmpdir } = await import("os");
  const { join } = await import("path");
  const { write } = await import("../connector/mirror.js");

  const cache = mkdtempSync(join(tmpdir(), "ahead-ss-"));
  const env = { ...process.env, AHEAD_CACHE_DIR: cache };
  const prev = process.env.AHEAD_CACHE_DIR;
  process.env.AHEAD_CACHE_DIR = cache;

  const mirror = (repo, registry) => write(repo, { repoId: "t", registry }, { me: "bob" });

  const brief = (repo) => {
    const out = execFileSync("bash", ["hooks/session-start.sh", repo], {
      input: JSON.stringify({ hook_event_name: "SessionStart", cwd: repo }),
      env, encoding: "utf8",
    });
    return out.trim() ? JSON.parse(out) : null;
  };

  const breaking = (over) => ({
    symbol: "Session.user", kind: "renamed", file: "auth/session.py", breaking: true,
    confidence: "high", username: "alice", branch: "alice/sso", durability: "pushed",
    intent: "Migrating auth to SSO.", note: "user -> user_id", ...over,
  });

  mirror("/tmp/ahead-ss-a", [breaking()]);
  const got = brief("/tmp/ahead-ss-a");
  assert(got, "a session opens with a briefing when work is in flight");
  assert(got.hookSpecificOutput.additionalContext.includes("alice/sso"), "the briefing names the branch");
  assert(got.hookSpecificOutput.additionalContext.includes("Migrating auth to SSO"), "the briefing carries intent");
  assert(
    !JSON.stringify(got).includes("permissionDecision"),
    "SessionStart never returns a permission decision"
  );

  // --- silence, which matters more than the briefing itself ---
  assert(brief("/tmp/ahead-ss-nonexistent") === null, "no connector means no briefing");

  mirror("/tmp/ahead-ss-b", [breaking({ breaking: false, kind: "added" })]);
  assert(brief("/tmp/ahead-ss-b") === null, "non-breaking work does not warrant a briefing");

  mirror("/tmp/ahead-ss-c", [breaking({ username: "bob", branch: "bob/x" })]);
  assert(brief("/tmp/ahead-ss-c") === null, "your own branch is not news");

  mirror("/tmp/ahead-ss-d", [breaking({ durability: "uncommitted" })]);
  assert(
    brief("/tmp/ahead-ss-d") === null,
    "uncommitted work is never briefed - it can still be reverted (R5)"
  );

  // Malformed stdin must fall back to the project dir passed as an argument,
  // which is the reliable source (${CLAUDE_PROJECT_DIR}), not give up.
  const resilient = execFileSync("bash", ["hooks/session-start.sh", "/tmp/ahead-ss-a"], {
    input: "not json at all", env, encoding: "utf8",
  });
  assert(resilient.trim().length > 0, "malformed stdin falls back to the project dir argument");

  if (prev === undefined) delete process.env.AHEAD_CACHE_DIR;
  else process.env.AHEAD_CACHE_DIR = prev;
  rmSync(cache, { recursive: true, force: true });
}

// The prevented-break log (docs/design/roadmap.md Phase 1.6, R2) - the evidence that a
// warning changed what got written. Driven through the real hooks, then judged
// against files on disk exactly as `npm run prevented` does.
//
// The property guarded hardest is the one that keeps the evidence honest: code
// that still depends on the stale contract is never counted as a catch.
async function eventLogCase() {
  const { execFileSync } = await import("child_process");
  const { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync } = await import("fs");
  const { tmpdir } = await import("os");
  const { join } = await import("path");
  const { write } = await import("../connector/mirror.js");
  const { read, outcomes, logPath } = await import("../connector/eventlog.js");

  const cache = mkdtempSync(join(tmpdir(), "ahead-log-"));
  const repo = mkdtempSync(join(tmpdir(), "ahead-log-repo-"));
  mkdirSync(join(repo, "api"));
  const env = { ...process.env, AHEAD_CACHE_DIR: cache };
  const prev = process.env.AHEAD_CACHE_DIR;
  process.env.AHEAD_CACHE_DIR = cache;

  const contract = (over) => ({
    kind: "renamed", file: "auth/session.py", breaking: true, confidence: "high",
    username: "alice", branch: "alice/sso", durability: "pushed", note: "n", ...over,
  });
  write(repo, {
    repoId: "t",
    registry: [
      contract({ symbol: "Session.user", replacement: "Session.user_id" }),
      contract({ symbol: "login", replacement: "authenticate" }),
    ],
  }, { me: "bob" });

  const hook = (script, payload) =>
    execFileSync("bash", [script, repo], { input: JSON.stringify(payload), env, encoding: "utf8" });
  const edit = (file, content) => ({
    hook_event_name: "PreToolUse", cwd: repo, tool_name: "Write",
    tool_input: { file_path: join(repo, file), content },
  });
  const naive = "from auth.session import login\n\ndef f(session):\n    return session.user.email\n";
  const fixed = "from auth.session import authenticate\n\ndef f(session):\n    return lookup(session.user_id)\n";

  hook("hooks/pre-edit.sh", edit("api/health.py", "def healthz():\n    return 1\n"));
  assert(read(repo).length === 0, "a silent edit writes nothing to the log");

  hook("hooks/pre-edit.sh", edit("api/admin.py", naive));
  hook("hooks/pre-edit.sh", edit("api/admin.py", naive)); // the same warning again
  hook("hooks/pre-edit.sh", edit("api/users.py", naive));
  hook("hooks/pre-edit.sh", edit("api/reports.py", naive));

  const warnings = read(repo).filter((e) => e.type === "warning");
  assert(warnings.length === 4, "every warning actually given is recorded");
  assert(warnings[0].hits.some((h) => h.symbol === "Session.user"), "the record names the symbol warned about");
  assert(
    warnings[0].excerpt.some((l) => l.includes("session.user.email")),
    "the record keeps the lines that touched the stale contract"
  );
  assert(!logPath(repo).startsWith(repo), "the log lives outside the repository");

  // What happened next, on disk.
  writeFileSync(join(repo, "api/admin.py"), naive); // warning ignored
  writeFileSync(join(repo, "api/users.py"), fixed); // rewritten against the new shape
  // api/reports.py is never written

  const rows = outcomes(repo, read(repo));
  const row = (f, sym) => rows.find((r) => r.rel === f && r.symbol === sym);
  assert(
    row("api/admin.py", "Session.user")?.outcome === "stale",
    "code still using the stale contract is never counted as a catch"
  );
  assert(row("api/admin.py", "Session.user")?.times === 2, "repeated warnings on one file collapse into one row");
  assert(row("api/users.py", "Session.user")?.outcome === "heeded", "code rewritten against the new shape counts as heeded");
  assert(row("api/users.py", "login")?.outcome === "heeded", "... for every symbol it was warned about");
  assert(row("api/reports.py", "login")?.outcome === "absent", "a file that was never written is absent, not heeded");

  hook("hooks/session-start.sh", { hook_event_name: "SessionStart", cwd: repo });
  const briefings = read(repo).filter((e) => e.type === "briefing");
  assert(
    briefings.length === 1 && briefings[0].symbols.includes("login"),
    "a briefing is logged as exposure, with the symbols it named"
  );

  appendFileSync(logPath(repo), '{"type":"warning","at":1,"hits":[{"sym');
  assert(read(repo).length === 5, "a line torn by a crash mid-append is skipped; the rest still reads");

  if (prev === undefined) delete process.env.AHEAD_CACHE_DIR;
  else process.env.AHEAD_CACHE_DIR = prev;
  rmSync(cache, { recursive: true, force: true });
  rmSync(repo, { recursive: true, force: true });
}

// A server restart must not erase who is handling what. "▸ alice is handling
// this" is the entire coordination signal; losing it on a crash or a deploy
// silently un-assigns work the team believes is owned.
//
// Restored tasks come back `stale` on purpose — until connectors reconnect the
// server genuinely does not know the current tree — and return to `claimed`,
// same id and owner, once the conflict is reported again.
async function restartPreservesClaimsCase() {
  const { unlinkSync, existsSync } = await import("fs");
  const file = "/tmp/ahead-test-state.json";
  if (existsSync(file)) unlinkSync(file);

  process.env.PORT = "4105";
  process.env.AHEAD_STATE_FILE = file;
  process.env.AHEAD_SAVE_DEBOUNCE_MS = "150";
  delete process.env.AHEAD_TOKEN;

  const join = (port, username, asConnector) =>
    new Promise((resolve) => {
      const sock = io(`http://localhost:${port}`, { transports: ["websocket"] });
      sock.on("connect", () => {
        sock.emit("join", {
          repoId: REPO, username, asConnector, branch: "main",
          base: { ref: "origin/main", sha: "base1", ahead: 1 },
        });
        resolve(sock);
      });
    });

  const hunk = [{ start: 10, end: 20 }];

  // --- first run: raise a conflict, claim it, say something in chat ---
  let mod = await import("../server/index.js?restart1");
  await new Promise((r) => setTimeout(r, 300));
  let alice = await join(4105, "alice", true);
  let bob = await join(4105, "bob", true);
  let viewer = await join(4105, "alice", false);
  await new Promise((r) => setTimeout(r, 200));

  alice.emit("changes", { changes: [change("src/auth.py", hunk)] });
  bob.emit("changes", { changes: [change("src/auth.py", hunk)] });
  let state = await nextState(viewer, (s) => s.tasks.length >= 1, "task raised");
  const taskId = state.tasks.find((t) => t.kind === "conflict").id;

  const claimed = nextState(viewer, (s) => s.tasks.find((t) => t.id === taskId)?.status === "claimed", "claimed");
  viewer.emit("claim_task", { taskId });
  await claimed;
  viewer.emit("chat", { username: "alice", text: "taking auth.py" });
  await new Promise((r) => setTimeout(r, 500));

  // --- restart ---
  [alice, bob, viewer].forEach((s) => s.close());
  const { flush } = await import("../server/store.js");
  flush();
  mod.io.close();
  mod.httpServer.close();
  await new Promise((r) => setTimeout(r, 400));

  mod = await import("../server/index.js?restart2");
  await new Promise((r) => setTimeout(r, 400));
  viewer = await join(4105, "alice", false);
  state = await nextState(viewer, () => true, "restored snapshot");

  const restored = state.tasks.find((t) => t.id === taskId);
  assert(restored, "a claimed task survives a server restart");
  assert(restored.owner === "alice", "the restored task keeps its owner");
  assert(state.chat.some((c) => c.text === "taking auth.py"), "chat survives a restart");

  // --- connectors come back with the same work ---
  alice = await join(4105, "alice", true);
  bob = await join(4105, "bob", true);
  await new Promise((r) => setTimeout(r, 200));
  alice.emit("changes", { changes: [change("src/auth.py", hunk)] });
  bob.emit("changes", { changes: [change("src/auth.py", hunk)] });

  state = await nextState(viewer, (s) => s.tasks.find((t) => t.id === taskId)?.status === "claimed", "re-claimed");
  assert(
    state.tasks.filter((t) => t.key === "conflict:src/auth.py" && t.status !== "done").length === 1,
    "restoring does not duplicate the task"
  );
  assert(state.tasks.find((t) => t.id === taskId).owner === "alice", "ownership survives restart + reconnect");

  [alice, bob, viewer].forEach((s) => s.close());
  mod.io.close();
  mod.httpServer.close();
  if (existsSync(file)) unlinkSync(file);
  process.env.AHEAD_STATE_FILE = suiteStateFile;
  delete process.env.AHEAD_SAVE_DEBOUNCE_MS;
  await new Promise((r) => setTimeout(r, 200));
}

// A claimed task must not silently close just because the other developer's
// connector went away. The conflict vanishes with their pending changes, but no
// work happened — so the owner keeps the task, parked as `stale`, and gets it
// back when the teammate returns.
//
// This is the regression guard for the worst lifecycle bug: a colleague closing
// their laptop used to mark your in-progress work done and, on their return,
// mint a brand new task id with the claim lost.
async function claimedTaskSurvivesOfflineCase() {
  process.env.PORT = "4104";
  delete process.env.AHEAD_TOKEN;
  // Reap fast so the timer path is actually exercised rather than assumed.
  process.env.AHEAD_OFFLINE_TTL_MS = "400";
  process.env.AHEAD_REAP_INTERVAL_MS = "150";
  const mod = await import("../server/index.js?offline");
  await new Promise((r) => setTimeout(r, 300));

  // Local join helper: connect() targets the module-level URL, and this case
  // runs its own server on another port (same pattern as tokenAuthCase).
  const join = (username, asConnector) =>
    new Promise((resolve) => {
      const sock = io("http://localhost:4104", { transports: ["websocket"] });
      sock.on("connect", () => {
        sock.emit("join", {
          repoId: REPO, username, asConnector, branch: "main",
          base: { ref: "origin/main", sha: "base1", ahead: 1 },
        });
        resolve(sock);
      });
    });

  const alice = await join("alice", true);
  const bob = await join("bob", true);
  const viewer = await join("alice", false);
  await new Promise((r) => setTimeout(r, 300));

  const hunk = [{ start: 10, end: 20 }];
  alice.emit("changes", { changes: [change("src/auth.py", hunk)] });
  bob.emit("changes", { changes: [change("src/auth.py", hunk)] });

  let state = await nextState(viewer, (s) => s.tasks.length === 1, "task exists");
  const taskId = state.tasks[0].id;

  const mine = (s) => s.tasks.find((t) => t.id === taskId);
  const claimed = nextState(viewer, (s) => mine(s)?.status === "claimed", "claimed");
  viewer.emit("claim_task", { taskId });
  state = await claimed;
  assert(mine(state).owner === "alice", "alice owns the task");

  // Bob's laptop goes away. Disconnect alone deliberately keeps his last-known
  // tree — the files are still on his disk — so the conflict survives. It is the
  // reaper, once he has been gone past the TTL, that removes him and makes the
  // conflict vanish without any work having happened.
  bob.close();
  state = await nextState(viewer, (s) => mine(s)?.status === "stale", "parked");
  assert(mine(state).status === "stale", "teammate going offline parks the task, not done");
  assert(mine(state).owner === "alice", "the parked task keeps its owner");

  // Bob comes back with the same conflicting work.
  const bobAgain = await join("bob", true);
  await new Promise((r) => setTimeout(r, 200));
  bobAgain.emit("changes", { changes: [change("src/auth.py", hunk)] });

  state = await nextState(viewer, (s) => mine(s)?.status === "claimed", "re-attached");
  assert(
    state.tasks.filter((t) => t.key === "conflict:src/auth.py").length === 1,
    "a returning teammate does not spawn a duplicate task"
  );
  assert(mine(state).id === taskId, "the task keeps its id across the round trip");
  assert(mine(state).owner === "alice", "ownership survives the round trip");

  // And the happy path still closes: both online, conflict genuinely resolved.
  bobAgain.emit("changes", { changes: [change("src/util.py", [{ start: 1, end: 5 }])] });
  state = await nextState(viewer, (s) => !mine(s), "resolved closes");
  assert(!mine(state), "reconciling while both are online still closes the task");

  [alice, bobAgain, viewer].forEach((s) => s.close());
  mod.httpServer.close();
  delete process.env.AHEAD_OFFLINE_TTL_MS;
  delete process.env.AHEAD_REAP_INTERVAL_MS;
  await new Promise((r) => setTimeout(r, 200));
}

// A second server instance with a shared token: the right token joins, a wrong
// one is rejected.
async function tokenAuthCase() {
  process.env.PORT = "4102";
  process.env.AHEAD_TOKEN = "s3cret";
  const mod = await import("../server/index.js?token=1");
  await new Promise((r) => setTimeout(r, 300));

  const bad = io("http://localhost:4102", { transports: ["websocket"] });
  const rejected = await new Promise((resolve) => {
    bad.on("connect", () =>
      bad.emit("join", { repoId: REPO, username: "mallory", asConnector: true, token: "wrong" })
    );
    bad.on("rejected", () => resolve(true));
    setTimeout(() => resolve(false), 2500);
  });
  assert(rejected, "a connector with the wrong token is rejected");
  bad.close();

  const good = io("http://localhost:4102", { transports: ["websocket"] });
  const admitted = await new Promise((resolve) => {
    good.on("connect", () =>
      good.emit("join", { repoId: REPO, username: "alice", asConnector: true, token: "s3cret" })
    );
    good.on("state", (s) => resolve(s.devs.some((d) => d.username === "alice")));
    setTimeout(() => resolve(false), 2500);
  });
  assert(admitted, "a connector with the right token is admitted");
  good.close();

  mod.httpServer.close();
  delete process.env.AHEAD_TOKEN;
  await new Promise((r) => setTimeout(r, 200));
}

// Roadmap 3: drive the MCP server over stdio exactly as a coding agent would.
async function mcpCase() {
  const { spawn } = await import("child_process");
  process.env.PORT = "4103";
  const mod = await import("../server/index.js?mcp=1");
  await new Promise((r) => setTimeout(r, 300));

  // A teammate with live work for the MCP server to report on.
  const yara = await new Promise((resolve) => {
    const s = io("http://localhost:4103", { transports: ["websocket"] });
    s.on("connect", () => {
      s.emit("join", { repoId: REPO, username: "yara", asConnector: true, branch: "main" });
      s.emit("changes", { changes: [change("src/auth.py", [{ start: 10, end: 20 }])], branch: "main" });
      resolve(s);
    });
  });
  await new Promise((r) => setTimeout(r, 400));

  const proc = spawn(
    process.execPath,
    ["connector/mcp.js", "sam", REPO, "http://localhost:4103"],
    { stdio: ["pipe", "pipe", "pipe"] }
  );

  const replies = new Map();
  let buf = "";
  proc.stdout.on("data", (d) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id !== undefined) replies.set(msg.id, msg);
      } catch {}
    }
  });

  const send = (obj) => proc.stdin.write(JSON.stringify(obj) + "\n");
  const wait = async (id, ms = 6000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (replies.has(id)) return replies.get(id);
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("no MCP reply for id " + id);
  };

  send({
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test", version: "1.0" },
    },
  });
  const init = await wait(1);
  assert(init.result?.serverInfo?.name === "ahead", "MCP server initializes over stdio");
  send({ jsonrpc: "2.0", method: "notifications/initialized" });

  send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  const list = await wait(2);
  const toolNames = list.result.tools.map((t) => t.name).sort();
  assert(
    ["claim_my_task", "current_conflicts", "get_teammate_changes", "my_open_tasks", "whos_editing"]
      .every((n) => toolNames.includes(n)),
    "MCP exposes the roadmap 3 tools: " + toolNames.join(", ")
  );
  const hints = Object.fromEntries(list.result.tools.map((t) => [t.name, t.annotations?.readOnlyHint]));
  assert(
    hints.check_files && hints.whos_editing && hints.current_conflicts && hints.get_teammate_changes && hints.my_open_tasks && hints.claim_my_task === false,
    "MCP marks every tool read-only except claim_my_task, so clients need not ask before each check"
  );

  send({
    jsonrpc: "2.0", id: 3, method: "tools/call",
    params: { name: "whos_editing", arguments: { file: "src/auth.py" } },
  });
  const who = JSON.parse((await wait(3)).result.content[0].text);
  assert(
    who.editors.some((e) => e.username === "yara" && !e.isYou),
    "whos_editing reports the teammate holding that file"
  );

  send({
    jsonrpc: "2.0", id: 4, method: "tools/call",
    params: { name: "get_teammate_changes", arguments: {} },
  });
  const mates = JSON.parse((await wait(4)).result.content[0].text);
  assert(
    mates.teammates.length === 1 && mates.teammates[0].username === "yara",
    "get_teammate_changes excludes the caller and lists teammates"
  );

  send({
    jsonrpc: "2.0", id: 5, method: "tools/call",
    params: { name: "check_files", arguments: { files: ["src/auth.py", "./src/new_module.py"] } },
  });
  const checked = JSON.parse((await wait(5)).result.content[0].text);
  const auth = checked.results.find((r) => r.file === "src/auth.py");
  const fresh = checked.results.find((r) => r.file === "src/new_module.py");
  assert(
    auth?.status === "in use" && auth.others[0].who === "yara" && auth.others[0].lines[0].start === 10,
    "check_files reports who holds a file and at which lines"
  );
  assert(fresh?.status === "clear", "check_files says clear for a file nobody else touches (and normalises ./paths)");

  proc.kill();
  yara.close();
  mod.httpServer.close();
  await new Promise((r) => setTimeout(r, 200));
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
