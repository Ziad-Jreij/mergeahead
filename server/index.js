// FIRST import, deliberately: ES module bodies execute in import order, and
// conflicts.js / advisor.js resolve model names from process.env. Loading .env
// after them would silently have no effect.
import "./env.js";

import express from "express";
import { createServer } from "http";
import { Server } from "socket.io";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { detectAll, detectAllSemantic } from "./conflicts.js";
import { proposeTask, proposeAdvisories, taskKey, fallbackTask } from "./advisor.js";
import { crossFile } from "./symbols.js";
import { mainMoved } from "./conflicts.js";
import { summary as aiSummary, banner as aiBanner } from "./aiStatus.js";
import * as store from "./store.js";
import { checkRequest, parseList, isLoopback } from "./access.js";
import { extractAll } from "./contracts.js";
import { classifyModel, advisorModel, requestShape } from "./model.js";
import { createRegistry, upsert as registryUpsert, remove as registryRemove, summary as registrySummary } from "./registry.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 4000;

// Loopback by default: a server that streams uncommitted code should not be
// reachable from the network unless someone asks for that. Team mode sets
// AHEAD_HOST=0.0.0.0 (and AHEAD_TOKEN). Deliberately not $HOST - zsh sets that
// to the machine's hostname, which would silently bind a public interface.
const BIND_HOST = process.env.AHEAD_HOST || "127.0.0.1";
const ALLOWED_ORIGINS = parseList(process.env.AHEAD_ALLOWED_ORIGINS);

// "agents": one developer running several coding agents in parallel worktrees
// (set by `ahead up`). "team": several people, each on their own machine.
// The difference that matters: in agent mode every participant is on its own
// branch BY DESIGN, so "X is on a different branch" is not advice worth giving.
const MODE = process.env.AHEAD_MODE === "agents" ? "agents" : "team";

// How long to wait after the last diff change before spending a model call on
// semantic classification + advice. Keystrokes arrive far faster than this.
//
// Raised from 800ms: the heuristic already broadcasts instantly, so this delay
// costs no perceived liveness, and every burst it collapses is a burst of API
// calls not made. This is the single biggest cost lever (docs/design/production.md §3).
const REFINE_DEBOUNCE_MS = Number(process.env.AHEAD_REFINE_DEBOUNCE_MS || 6000);

// ...but a pure trailing debounce STARVES: with several developers each sending
// `changes` every few seconds, clearTimeout/setTimeout keeps pushing the
// deadline back and the semantic pass would never run at all. The max-wait
// guarantees it fires regardless, which also gives the bill a hard ceiling:
// at most one refine pass per repo per this interval.
const REFINE_MAX_WAIT_MS = Number(process.env.AHEAD_REFINE_MAX_WAIT_MS || 20000);

// Optional shared secret. Unset = open room (fine on localhost); set it before
// putting the server anywhere other machines can reach.
const SHARED_TOKEN = process.env.AHEAD_TOKEN || null;

// Drop a developer whose connector has been gone this long.
//
// Was 5 minutes, which is shorter than a coffee break. Reaping deletes their
// pending changes, which makes their conflicts vanish, which used to mark other
// people's CLAIMED tasks as done. Being offline is not the same as having no
// work, so this is now long enough to mean "actually gone for the day".
const OFFLINE_TTL_MS = Number(process.env.AHEAD_OFFLINE_TTL_MS || 8 * 60 * 60 * 1000);

const app = express();
const httpServer = createServer(app);
const access = (req) =>
  checkRequest(
    { origin: req.headers.origin, host: req.headers.host },
    { bindHost: BIND_HOST, allowedOrigins: ALLOWED_ORIGINS }
  );

// Same-origin only, unless AHEAD_ALLOWED_ORIGINS says otherwise. `allowRequest`
// matters more than `cors`: CORS does not apply to WebSockets at all, so the
// Origin check has to happen here. See server/access.js.
const io = new Server(httpServer, {
  // Socket.IO drops any message over 1 MB by default, silently disconnecting
  // the sender. One agent touching a few hundred files (a formatter run, a
  // codebase-wide rename) sends more than that, and would vanish from the room.
  maxHttpBufferSize: 16 * 1024 * 1024,
  cors: ALLOWED_ORIGINS.length ? { origin: ALLOWED_ORIGINS } : undefined,
  allowRequest: (req, done) => {
    const verdict = access(req);
    if (!verdict.ok) console.warn(`[ahead] refused a connection: ${verdict.reason}`);
    done(null, verdict.ok);
  },
});

app.use((req, res, next) => {
  const verdict = access(req);
  if (verdict.ok) return next();
  res.status(403).type("text/plain").send(`Forbidden: ${verdict.reason}\n`);
});

// Liveness + what the AI layer is actually doing, including estimated spend so
// far. Curl this on the VM instead of guessing whether the key works.
app.get("/healthz", (_req, res) => {
  const rooms = [...state.entries()].map(([repoId, repo]) => ({
    repoId,
    devs: Object.keys(repo.metaByDev).length,
    online: Object.values(repo.metaByDev).filter((m) => m.online !== false).length,
    conflicts: repo.conflicts.length,
    liveTasks: repo.tasks.filter((t) => t.status !== "done").length,
  }));
  res.json({
    ok: true,
    uptimeSec: Math.round(process.uptime()),
    tokenAuth: Boolean(SHARED_TOKEN),
    stateFile: store.stateFile(),
    ai: aiSummary(),
    rooms,
  });
});

// Serve the dashboard static files.
app.use(express.static(join(__dirname, "..", "dashboard")));

// --- Live state, keyed by repo id ---
// state[repoId] = {
//   pendingByDev: { devId: [ {file, hunks, summary, patch} ] },
//   metaByDev:    { devId: { username, lastSeen, pushedHead } },
//   chat:         [ {devId, username, text, ts} ],
//   conflicts:    [ ...conflict ],   // heuristic, then semantically refined
//   tasks:        [ ...task ],       // advisor output
//   inFlight:     Set<taskKey>,      // advisor calls currently running
//   refineTimer:  Timeout|null,
// }
const state = new Map();

store.configure(() => state);

// Rehydrate tasks, chat and per-developer git position from the last run, so a
// restart doesn't erase who is handling what. Live diffs are deliberately not
// restored — connectors resend them on reconnect.
function restore() {
  const saved = store.load();
  if (!saved) return;
  let tasks = 0;
  for (const [repoId, data] of Object.entries(saved)) {
    const repo = getRepo(repoId);
    repo.tasks = data.tasks || [];
    repo.chat = data.chat || [];
    repo.metaByDev = data.metaByDev || {};
    // Everyone starts offline with an empty tree; their connector fills it in.
    for (const devId of Object.keys(repo.metaByDev)) repo.pendingByDev[devId] = [];
    tasks += repo.tasks.filter((t) => t.status !== "done").length;
  }
  const repos = Object.keys(saved).length;
  if (repos) console.log(`[ahead] restored ${repos} repo(s), ${tasks} live recommendation(s) from ${store.stateFile()}`);
}

function getRepo(repoId) {
  if (!state.has(repoId)) {
    state.set(repoId, {
      pendingByDev: {},
      metaByDev: {},
      chat: [],
      conflicts: [],
      tasks: [],
      inFlight: new Set(),
      refineTimer: null,
      refineDueBy: 0,
      // The contract registry — which public symbols are in flight across every
      // branch in this room. The coordination layer proper (docs/design/roadmap.md).
      registry: createRegistry(),
      extracting: new Set(),
    });
  }
  return state.get(repoId);
}

function snapshot(repoId) {
  const repo = getRepo(repoId);
  const devs = Object.entries(repo.metaByDev).map(([devId, meta]) => ({
    devId,
    ...meta,
    changes: repo.pendingByDev[devId] || [],
  }));

  // "Are these people actually on the same tree?" — group by branch so the
  // dashboard can say so, and flag when someone has wandered onto another one.
  const trees = {};
  for (const d of devs) {
    const key = d.branch || "(detached)";
    (trees[key] = trees[key] || []).push(d.username);
  }

  // Being on different branches is normal and healthy — it is NOT a warning.
  // These two states are: someone hasn't pulled (so diffs are measured against
  // different code), and two different repositories sharing one room.
  const remotes = new Set(devs.filter((d) => d.remote).map((d) => d.remote));
  const basesByBranch = {};
  for (const d of devs) {
    if (!d.branch || !d.base?.sha) continue;
    (basesByBranch[d.branch] = basesByBranch[d.branch] || new Set()).add(d.base.sha);
  }

  // Agent mode: definitions the agents are re-signing, and new code in other
  // files that uses them (server/symbols.js). Git would merge those cleanly.
  const xf = MODE === "agents" ? crossFile(devs.filter((d) => d.online !== false)) : { symbols: [], uses: [] };
  // Agent mode: an agent's changes that touch what has landed on the main
  // checkout since its branch started (the merge will conflict; rebase now).
  const drift = MODE === "agents" ? mainMoved(devs.filter((d) => d.online !== false)) : [];

  return {
    repoId,
    mode: MODE,
    devs,
    trees,
    symbols: xf.symbols,
    crossfile: xf.uses,
    drift,
    sameTree: Object.keys(trees).length <= 1,
    health: {
      mixedRemotes: remotes.size > 1,
      desyncedBranches: Object.entries(basesByBranch)
        .filter(([, set]) => set.size > 1)
        .map(([branch]) => branch),
    },
    // Flat rows, not the registry object: this crosses a socket, and each
    // connector filters out its own entries when writing its local mirror.
    registry: registrySummary(repo.registry),
    conflicts: repo.conflicts,
    // A done task has stopped being useful — don't keep surfacing it. `stale`
    // ones stay: they are somebody's claimed work awaiting their decision.
    tasks: repo.tasks.filter((t) => t.status !== "done"),
    chat: repo.chat.slice(-100),
    // Non-null when the AI layer is degraded. The dashboard should say so out
    // loud rather than quietly showing weaker results.
    // In agent mode the AI layer is optional extra polish, so "no key" is not
    // worth a banner. A key that is present but failing still is.
    aiNotice: MODE === "agents" && !process.env.ANTHROPIC_API_KEY ? null : aiBanner(),
  };
}

function broadcast(repoId) {
  io.to(repoId).emit("state", snapshot(repoId));
  store.save();   // debounced; see server/store.js
}

// Recompute the fast heuristic and broadcast immediately, then schedule the
// slower semantic + advisor pass. The broadcast never waits on the model.
function update(repoId) {
  const repo = getRepo(repoId);
  repo.conflicts = withHorizon(detectAll(repo.pendingByDev), repo.metaByDev);
  reapTasks(repo, repoId);
  broadcast(repoId);
  scheduleRefine(repoId);
}

function scheduleRefine(repoId) {
  const repo = getRepo(repoId);
  const now = Date.now();

  // Start a max-wait window on the first change after a quiet period.
  if (!repo.refineTimer) repo.refineDueBy = now + REFINE_MAX_WAIT_MS;

  // Normally wait for the team to go quiet — but never push past the deadline,
  // or a continuously-active team would starve the semantic pass entirely.
  // Without a key there is no model call to save, only a template to fill, so
  // don't make people stare at a collision with no recommendation for seconds.
  const quiet = process.env.ANTHROPIC_API_KEY ? REFINE_DEBOUNCE_MS : Math.min(REFINE_DEBOUNCE_MS, 250);
  const delay = Math.max(0, Math.min(quiet, repo.refineDueBy - now));

  clearTimeout(repo.refineTimer);
  repo.refineTimer = setTimeout(() => {
    repo.refineTimer = null;
    refine(repoId).catch((e) =>
      console.error("[ahead] refine failed:", e.message)
    );
  }, delay);
  // Don't hold the process (or the test harness) open on a pending timer.
  repo.refineTimer.unref?.();
}

// Reconcile the live recommendation set against reality:
//   - conflict tasks stay alive while their conflict is still detected
//   - advisories stay alive while the pipeline still warrants them
//   - anything else is done, and stops being surfaced
// Advisories are also *added* here, since they're deterministic and need no
// model call — the dashboard gets them on the same broadcast as the conflicts.
function reapTasks(repo, repoId) {
  const advisories = proposeAdvisories(snapshotDevs(repo, repoId));
  const groups = new Map(conflictGroups(repo.conflicts).map((g) => [taskKey(g), g]));
  const live = new Set([...groups.keys(), ...advisories.map(taskKey)]);

  // Same file, changed severity (the overlapping change was committed, or a
  // new one overlaps): the card's words describe the old situation. Keep the
  // card - its id, owner and status - and rewrite it for what is true now.
  for (const task of repo.tasks) {
    const g = task.status !== "done" && task.kind === "conflict" ? groups.get(taskKey(task)) : null;
    if (!g || g.level === task.severity) continue;
    const fresh = fallbackTask(snapshotDevs(repo, repoId), g);
    Object.assign(task, {
      severity: g.level,
      between: fresh.between,
      horizon: fresh.horizon,
      title: fresh.title,
      description: fresh.description,
      prompt: fresh.prompt,
      promptFor: fresh.promptFor,
    });
  }

  for (const task of repo.tasks) {
    if (task.status === "done" || live.has(taskKey(task))) continue;

    // An UNOWNED recommendation that stopped being true has simply expired —
    // close it. That self-clearing behaviour is the point.
    if (!task.owner) {
      task.status = "done";
      task.clearedAt = Date.now();
      continue;
    }

    // An OWNED task needs to know WHY the conflict disappeared, because two
    // very different things look identical from here:
    //
    //   everyone still online  -> they reconciled the file. Genuinely done.
    //   someone dropped off    -> their pending changes emptied with them, so
    //                             the conflict "vanished" without any work
    //                             happening. Marking a teammate's claimed,
    //                             in-progress task done is how a team learns to
    //                             stop trusting the dock.
    // Once a task has been parked we do not silently un-park it into "done".
    // A returning teammate is briefly online with no changes reported yet, and
    // that window looked exactly like "both present, conflict resolved" — which
    // closed the task a split second before their diff arrived, then minted a
    // fresh one with the claim lost. Only the conflict actually returning (the
    // loop below) or the owner may move it now.
    if (task.status === "stale") continue;

    const participantsPresent = task.between.every(
      (id) => repo.metaByDev[id] && repo.metaByDev[id].online !== false
    );

    if (participantsPresent) {
      task.status = "done";
      task.clearedAt = Date.now();
    } else if (task.status !== "stale") {
      task.status = "stale";
      task.staleAt = Date.now();
    }
  }

  // If the conflict comes back (they reconnected), hand the task back to its
  // owner rather than minting a new one and losing the claim.
  for (const task of repo.tasks) {
    if (task.status === "stale" && live.has(taskKey(task))) {
      task.status = "claimed";
      task.staleAt = null;
    }
  }

  // Add advisories we aren't already showing. `stale` counts as shown: a parked
  // task still owns its key, so a returning conflict re-attaches to it above
  // instead of spawning a duplicate.
  const shown = new Set(
    repo.tasks.filter((t) => t.status !== "done").map(taskKey)
  );
  for (const a of advisories) {
    if (!shown.has(taskKey(a))) repo.tasks.push(a);
  }
}

// When will this collision actually bite?
//
//   "now"     — same branch, same merge-base. They are editing the same code and
//               whoever pushes second has to reconcile immediately.
//   "later"   — different branches off a shared base. Real, but it surfaces at
//               merge time, not push time.
//   "unsure"  — same branch but different merge-bases (someone hasn't pulled), or
//               unrelated histories. The line numbers aren't strictly comparable,
//               so we say so rather than pretending to be precise.
//
// Deliberately NOT suppressed: a cross-branch overlap is still a real conflict.
// Catching it early is the entire point of Merge Ahead. Horizon changes the urgency
// and the advice, never whether we report it.
function horizonFor(a, b) {
  if (!a || !b) return "unsure";
  const sameBranch = a.branch && b.branch && a.branch === b.branch;
  const baseA = a.base?.sha, baseB = b.base?.sha;

  if (baseA && baseB && baseA !== baseB) return "unsure"; // diverged bases
  if (!baseA || !baseB) return sameBranch ? "now" : "later"; // no base info
  return sameBranch ? "now" : "later";
}

function withHorizon(conflicts, metaByDev) {
  return conflicts.map((c) => ({
    ...c,
    horizon: horizonFor(metaByDev[c.between[0]], metaByDev[c.between[1]]),
  }));
}

// Collapse pairwise conflicts into one group per file.
//
// The classifier compares two diffs at a time, so conflicts are genuinely
// pairwise — but the *work* is per-file. Without this, a file touched by six
// people produced fifteen identical-looking task cards.
function conflictGroups(conflicts) {
  const byFile = new Map();
  for (const c of conflicts) {
    let g = byFile.get(c.file);
    if (!g) {
      byFile.set(c.file, (g = {
        file: c.file, level: c.level, horizon: c.horizon,
        between: new Set(), reason: c.reason, pairs: 0,
      }));
    }
    c.between.forEach((d) => g.between.add(d));
    if (c.level === "hard") { g.level = "hard"; g.reason = c.reason; }
    if (c.horizon === "now") g.horizon = "now";
    g.pairs++;
  }
  return [...byFile.values()].map((g) => ({
    file: g.file,
    level: g.level,
    horizon: g.horizon,
    between: [...g.between].sort(),
    reason: g.reason,
    pairs: g.pairs,
  }));
}

// The dev-shaped view proposeAdvisories() needs, without recursing into
// snapshot() (which calls reapTasks itself).
function snapshotDevs(repo, repoId) {
  return {
    repoId,
    mode: MODE,
    devs: Object.entries(repo.metaByDev).map(([devId, meta]) => ({
      devId,
      ...meta,
      changes: repo.pendingByDev[devId] || [],
    })),
  };
}

async function refine(repoId) {
  const repo = getRepo(repoId);

  // 1. Semantic conflict classification (Roadmap 1). Falls back to the
  //    heuristic internally, so this can only improve the picture.
  const refined = await detectAllSemantic(repo.pendingByDev, repo.metaByDev);
  repo.conflicts = withHorizon(refined, repo.metaByDev);
  reapTasks(repo, repoId);
  broadcast(repoId);

  // 2. Advisor (Roadmap 2). One task per conflict that doesn't already have a
  //    live one. Advisor failure is non-fatal by construction — proposeTask
  //    returns a heuristic fallback task rather than throwing.
  const claimed = new Set(
    repo.tasks.filter((t) => t.status !== "done").map(taskKey)
  );

  for (const conflict of conflictGroups(repo.conflicts)) {
    const key = taskKey(conflict);
    if (claimed.has(key) || repo.inFlight.has(key)) continue;
    repo.inFlight.add(key);

    proposeTask(snapshot(repoId), conflict)
      .then((task) => {
        // The conflict may have been reconciled while we were thinking.
        const stillLive = conflictGroups(repo.conflicts).some((c) => taskKey(c) === key);
        const stillUnclaimed = !repo.tasks.some(
          (t) => t.status !== "done" && taskKey(t) === key
        );
        if (stillLive && stillUnclaimed) {
          repo.tasks.push(task);
          broadcast(repoId);
        }
      })
      .catch((e) => console.error("[ahead] advisor failed:", e.message))
      .finally(() => repo.inFlight.delete(key));
  }
}

// A change the rest of the server can rely on: a file name and an array of
// numeric line ranges. Anything else in a `changes` report is dropped.
function validChange(c) {
  return (
    c && typeof c.file === "string" && c.file &&
    Array.isArray(c.hunks) &&
    c.hunks.every((h) => h && Number.isFinite(h.start) && Number.isFinite(h.end))
  );
}

io.on("connection", (socket) => {
  let joinedRepo = null;
  let devId = null;
  let myName = "anon";

  // Every client message goes through here: a payload that is not an object
  // (missing, null, a number) becomes {}, and a handler that throws is logged.
  // A malformed message from any client must never take the server down for
  // everyone else in every room.
  const on = (event, handler) =>
    socket.on(event, (payload) => {
      const safe = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
      try {
        const r = handler(safe);
        if (r && typeof r.catch === "function") {
          r.catch((e) => console.error(`[ahead] ${event} handler failed:`, e.message));
        }
      } catch (e) {
        console.error(`[ahead] ${event} handler failed:`, e.message);
      }
    });

  // A dashboard viewer or a connector joins a repo room.
  //
  // Identity is the username, not the socket id: a connector, that developer's
  // dashboard tab (?me=<username>) and their MCP server are all the same person
  // to the server, and stay so across reconnects.
  on("join", ({ repoId, username, asConnector, token, branch, remote, head, base, worktree } = {}) => {
    if (SHARED_TOKEN && token !== SHARED_TOKEN) {
      socket.emit("rejected", { reason: "bad or missing AHEAD_TOKEN" });
      return;
    }
    if (typeof repoId !== "string" || !repoId) return;
    if (username !== undefined && typeof username !== "string") return;
    joinedRepo = repoId;
    myName = username || "anon";
    socket.join(repoId);

    if (asConnector && username) {
      devId = username;
      const repo = getRepo(repoId);
      repo.metaByDev[devId] = {
        ...repo.metaByDev[devId],
        username,
        branch: branch ?? repo.metaByDev[devId]?.branch ?? null,
        remote: remote ?? repo.metaByDev[devId]?.remote ?? null,
        head: head ?? repo.metaByDev[devId]?.head ?? null,
        base: base ?? repo.metaByDev[devId]?.base ?? null,
        online: true,
        lastSeen: Date.now(),
        pushedHead: repo.metaByDev[devId]?.pushedHead ?? null,
        // Absolute path of the working tree. Only sent in agent mode (all on one
        // machine), where the pre-edit hook needs it to tell which worktree an
        // edit belongs to. Team connectors never send a local path.
        worktree: typeof worktree === "string" ? worktree : repo.metaByDev[devId]?.worktree ?? null,
      };
      // Preserve pending work across a reconnect rather than blanking it.
      repo.pendingByDev[devId] = repo.pendingByDev[devId] || [];
    }
    socket.emit("state", snapshot(repoId));
    // A viewer (dashboard tab, MCP server, terminal feed) changes nothing about
    // the room: it gets its snapshot above, and no re-analysis is needed.
    if (devId) update(repoId);
  });

  // Connector reports its current working-tree diff.
  on("changes", ({ changes, branch, head, base, upstream } = {}) => {
    if (!joinedRepo || !devId) return;
    const repo = getRepo(joinedRepo);
    if (!repo.metaByDev[devId]) return; // reaped while this socket stayed open
    repo.pendingByDev[devId] = Array.isArray(changes) ? changes.filter(validChange) : [];
    // Agent mode: what landed on the main checkout since this branch started.
    repo.metaByDev[devId].upstream =
      upstream && typeof upstream === "object" && Array.isArray(upstream.changes)
        ? {
            head: String(upstream.head || ""),
            base: String(upstream.base || ""),
            commits: Number(upstream.commits) || 0,
            changes: upstream.changes.filter(validChange),
          }
        : null;
    repo.metaByDev[devId].lastSeen = Date.now();
    if (branch !== undefined) repo.metaByDev[devId].branch = branch;
    if (head !== undefined) repo.metaByDev[devId].head = head;
    if (base !== undefined) repo.metaByDev[devId].base = base;
    update(joinedRepo);
  });

  // Connector reports what its BRANCH changes about the public contract.
  //
  // Arrives on commit, push, checkout and reconnect — never on a keystroke. The
  // diff is merge-base..HEAD, so everything here is durable by construction
  // (docs/design/roadmap.md R5); working-tree edits travel on `changes` and never reach the
  // registry.
  on("branch_contracts", async ({ branch, durability, changes, merged } = {}) => {
    if (!joinedRepo || !devId) return;
    if (!getRepo(joinedRepo).metaByDev[devId]) return;
    if (!Array.isArray(merged)) merged = [];
    if (!Array.isArray(changes)) changes = [];
    const repo = getRepo(joinedRepo);

    // Landed work is not in flight. A branch this developer has merged into the
    // trunk stops warning anyone, even though its entry is keyed to a branch
    // their connector will never report on again.
    let cleared = false;
    for (const gone of merged || []) {
      registryRemove(repo.registry, devId, gone);
      cleared = true;
    }

    // An empty set is meaningful: the branch was merged, rebased away, or the
    // change was reverted. Clear rather than leaving stale symbols warning
    // people about work that no longer exists.
    if (!changes || changes.length === 0) {
      registryRemove(repo.registry, devId, branch);
      broadcast(joinedRepo);
      return;
    }
    if (cleared) broadcast(joinedRepo);

    // Extraction costs a model call per file, so never run two passes for the
    // same branch concurrently — a rapid commit+push would otherwise pay twice
    // for the same work and race to write the registry.
    const key = `${devId} ${branch}`;
    if (repo.extracting.has(key)) return;
    repo.extracting.add(key);

    try {
      const contracts = await extractAll(changes, {
        branch,
        username: repo.metaByDev[devId]?.username || devId,
      });
      registryUpsert(repo.registry, {
        devId,
        username: repo.metaByDev[devId]?.username || devId,
        branch,
        durability: durability || "committed",
        contracts,
        at: Date.now(),
      });
      const breaking = contracts.filter((c) => c.breaking).length;
      console.log(
        `[ahead] registry: ${devId}@${branch} -> ${contracts.length} contract change(s), ${breaking} breaking`
      );
      broadcast(joinedRepo);
    } catch (e) {
      console.error("[ahead] contract extraction failed:", e.message);
    } finally {
      repo.extracting.delete(key);
    }
  });

  // Connector reports a push happened -> clear that dev's pending state.
  on("pushed", ({ head, branch, base } = {}) => {
    if (!joinedRepo || !devId) return;
    const repo = getRepo(joinedRepo);
    if (!repo.metaByDev[devId]) return;
    repo.pendingByDev[devId] = [];
    repo.metaByDev[devId].pushedHead = head;
    repo.metaByDev[devId].lastSeen = Date.now();
    if (branch !== undefined) repo.metaByDev[devId].branch = branch;
    if (base !== undefined) repo.metaByDev[devId].base = base;
    update(joinedRepo);
  });

  // A dashboard viewer takes ownership of a recommendation. Ownership is by
  // username, so reloading the tab doesn't orphan the task.
  on("claim_task", ({ taskId } = {}) => {
    if (!joinedRepo) return;
    const repo = getRepo(joinedRepo);
    const task = repo.tasks.find((t) => t.id === taskId);
    if (!task || task.status === "done") return;
    task.owner = myName;
    task.ownerName = myName;
    task.status = "claimed";
    broadcast(joinedRepo);
  });

  // Owner updates their own task. Anyone else's event is ignored.
  on("task_status", ({ taskId, status } = {}) => {
    if (!joinedRepo) return;
    if (!["claimed", "resolving", "done"].includes(status)) return;
    const repo = getRepo(joinedRepo);
    const task = repo.tasks.find((t) => t.id === taskId);
    if (!task) return;
    if (task.owner !== myName) return; // not yours to move
    task.status = status;
    broadcast(joinedRepo);
  });

  // Alignment chat from the dashboard.
  on("chat", ({ username, text } = {}) => {
    if (!joinedRepo || !text) return;
    const repo = getRepo(joinedRepo);
    const ts = Date.now();
    repo.chatSeq = (repo.chatSeq || 0) + 1;
    repo.chat.push({
      // Unique even for two messages in the same millisecond; the dashboard
      // keys its message list on it.
      id: `${ts.toString(36)}-${repo.chatSeq}`,
      devId: devId || socket.id,
      username: String(username || "anon").slice(0, 100),
      text: String(text).slice(0, 500),
      ts,
    });
    // snapshot() only slices the view; the array itself grew all day.
    if (repo.chat.length > 500) repo.chat.splice(0, repo.chat.length - 500);
    broadcast(joinedRepo);
  });

  // Agent mode: this connector's worktree was removed (connector/index.js
  // stop()). Forget the agent now rather than keeping it as "offline" for
  // OFFLINE_TTL_MS, which would keep warning other agents about its changes.
  on("leave", () => {
    if (!joinedRepo || !devId) return;
    const repo = getRepo(joinedRepo);
    delete repo.metaByDev[devId];
    delete repo.pendingByDev[devId];
    registryRemove(repo.registry, devId);
    devId = null; // the disconnect that follows must not bring it back as offline
    update(joinedRepo);
  });

  socket.on("disconnect", () => {
    // Only a connector going away changes the picture — a closed dashboard tab
    // or a stopped MCP server doesn't mean the developer stopped working.
    if (joinedRepo && devId) {
      const repo = getRepo(joinedRepo);
      if (repo.metaByDev[devId]) {
        // Keep their last-known tree: the files still exist on their disk. The
        // reaper below drops them if they stay gone.
        repo.metaByDev[devId].online = false;
        repo.metaByDev[devId].lastSeen = Date.now();
      }
      update(joinedRepo);
    }
  });
});

// Forget developers whose connector has been offline past the TTL, so a
// long-gone teammate stops occupying space on everyone's dashboard.
const reaper = setInterval(() => {
  for (const [repoId, repo] of state) {
    let changed = false;
    for (const [devId, meta] of Object.entries(repo.metaByDev)) {
      if (meta.online === false && Date.now() - meta.lastSeen > OFFLINE_TTL_MS) {
        delete repo.metaByDev[devId];
        delete repo.pendingByDev[devId];
        // Their branches go too: warning people about contracts from a
        // developer who is no longer in the room is stale by definition.
        registryRemove(repo.registry, devId);
        changed = true;
      }
    }
    // Finished tasks were kept forever, only filtered out of the snapshot.
    const done = repo.tasks.filter((t) => t.status === "done");
    if (done.length > 200) {
      const drop = new Set(done.slice(0, done.length - 200));
      repo.tasks = repo.tasks.filter((t) => !drop.has(t));
    }

    if (changed) update(repoId);
  }
  // Configurable so the reap path is testable at all — it was the one lifecycle
  // branch nothing exercised (docs/design/scenarios.md S6).
}, Number(process.env.AHEAD_REAP_INTERVAL_MS || 60 * 1000));
reaper.unref?.();

// Prove the key works at boot instead of discovering it on the first conflict.
// One cheap call; failure is reported and the server still starts (degraded).
async function verifyApiKey() {
  if (!process.env.ANTHROPIC_API_KEY) return;
  const model = classifyModel();
  try {
    const { default: Anthropic } = await import("@anthropic-ai/sdk");
    // Same request SHAPE as the real calls (thinking/effort where the model
    // takes them). A bare ping used to pass while every real call 400'd on a
    // parameter the model rejects, so the log said ON and the AI never ran.
    const res = await new Anthropic().messages.create(
      { model, max_tokens: 1024, ...requestShape(model, { effort: "low" }),
        messages: [{ role: "user", content: "Reply with: ok" }] },
      { timeout: 15000 }
    );
    // So /healthz reports the AI layer as reachable from the start, not as
    // unknown until the first real call.
    const { recordOk } = await import("./aiStatus.js");
    recordOk("startup", model, res.usage);
    info(`[ahead] Anthropic API reachable (${model}): semantic conflicts and advisor are on`);
  } catch (err) {
    const { recordError } = await import("./aiStatus.js");
    const e = recordError("startup", model, err);
    console.error(
      `[ahead] Anthropic API check FAILED (${e.status || e.name}): ${e.message}\n` +
      `[ahead] running degraded: line-overlap conflicts + template tasks. Check ANTHROPIC_API_KEY.`
    );
  }
}

// Flush state before going away, so an intentional restart loses nothing at all
// (the debounced save may still be pending). Handles systemd stop/restart.
let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[ahead] ${signal}: saving state and shutting down`);
  store.flush();
  httpServer.close(() => process.exit(0));
  // Don't hang forever on lingering websockets.
  setTimeout(() => process.exit(0), 2000).unref?.();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

restore();

httpServer.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(`[ahead] port ${PORT} is already in use. Is Merge Ahead already running? Set PORT to use another.`);
  } else {
    console.error(`[ahead] server error: ${err.message}`);
  }
  process.exit(1);
});

// `ahead up` prints its own summary; the server's start-up details are for
// `ahead server` and `ahead up --verbose`. Warnings and errors always show.
const info = process.env.AHEAD_QUIET === "1" ? () => {} : console.log;

httpServer.listen(PORT, BIND_HOST, () => {
  const where = isLoopback(BIND_HOST) ? "localhost" : BIND_HOST;
  info(`Merge Ahead sync server on http://${where}:${PORT}`);
  if (!isLoopback(BIND_HOST) && !SHARED_TOKEN) {
    console.warn(`[ahead] WARNING: listening on ${BIND_HOST} with no AHEAD_TOKEN - anyone who can reach this port can read your team's uncommitted code.`);
  } else {
    info(`[ahead] shared-token auth: ${SHARED_TOKEN ? "on" : "off (localhost only)"}`);
  }
  info(`[ahead] models: classify ${classifyModel()} · advisor ${advisorModel()}`);
  if (!process.env.ANTHROPIC_API_KEY) {
    info("[ahead] no ANTHROPIC_API_KEY: line-overlap conflicts and template tasks");
  }
  verifyApiKey();
});

// Exported so test/e2e.js can boot and shut down the server in-process.
export { httpServer, io };
