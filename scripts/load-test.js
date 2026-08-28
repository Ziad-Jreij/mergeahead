// Load test: how does the dashboard hold up with a real-sized team?
//
//   node scripts/load-test.js [devs] [filesPerDev] [repoId] [serverUrl]
//   node scripts/load-test.js 8 6
//
// Spins up N simulated connectors against a running sync server, each holding
// several files drawn from a shared pool so overlaps (and therefore conflicts
// and recommendations) happen naturally. Then it joins as a viewer and reports
// exactly what the dashboard would have to render.
//
// This does not touch git or the filesystem — it speaks the same socket
// protocol a real connector does.

import { io } from "socket.io-client";

const DEVS = parseInt(process.argv[2] || "8", 10);
const FILES_PER_DEV = parseInt(process.argv[3] || "6", 10);
const REPO = process.argv[4] || "loadtest";
const URL = process.argv[5] || process.env.AHEAD_SERVER || "http://localhost:4000";
const TOKEN = process.env.AHEAD_TOKEN || null;

const NAMES = [
  "alice", "bob", "carol", "dave", "erin", "frank", "grace", "heidi",
  "ivan", "judy", "mallory", "niaj", "olivia", "peggy", "rupert", "sybil",
];

// A plausible repo tree — deep paths included, to test truncation.
const POOL = [
  "src/auth.py", "src/api.py", "src/db.py", "src/cli.py", "src/util.py",
  "src/models/user.py", "src/models/session.py", "src/models/billing.py",
  "src/services/payments/stripe_gateway.py", "src/services/email/templates.py",
  "src/routes/admin/dashboard_controller.py", "tests/test_auth.py",
  "tests/integration/test_end_to_end_checkout.py", "docs/architecture.md",
  "config/settings.yaml", "web/components/UserProfileSettingsPanel.tsx",
];

const BRANCHES = ["main", "main", "main", "feature/api", "feature/billing"];
const BASE = { ref: "origin/main", sha: "base000", ahead: 1 };
const REMOTE = "git@github.com:acme/platform.git";

const rnd = (n) => Math.floor(Math.random() * n);

function makeChanges(i) {
  const out = [];
  const used = new Set();
  for (let k = 0; k < FILES_PER_DEV; k++) {
    // Bias the first few files so several devs collide on them.
    const idx = k === 0 ? rnd(3) : rnd(POOL.length);
    const file = POOL[idx];
    if (used.has(file)) continue;
    used.add(file);
    const start = 1 + rnd(60);
    out.push({
      file,
      hunks: [{ start, end: start + rnd(8) }],
      summary: "1 hunk(s) changed",
      patch: `@@ -${start} +${start} @@\n-  old line in ${file}\n+  new line from dev ${i}`,
    });
  }
  return out;
}

function connect(username, extra) {
  return new Promise((resolve) => {
    const s = io(URL, { transports: ["websocket"] });
    s.on("connect", () => {
      s.emit("join", { repoId: REPO, username, asConnector: true, token: TOKEN, ...extra });
      resolve(s);
    });
    s.on("rejected", ({ reason }) => {
      console.error("rejected:", reason);
      process.exit(1);
    });
  });
}

const bar = (n, max, w = 28) =>
  "█".repeat(Math.max(1, Math.round((n / Math.max(max, 1)) * w)));

async function main() {
  console.log(`Load test → ${URL}  room "${REPO}"`);
  console.log(`${DEVS} developers × up to ${FILES_PER_DEV} files each\n`);

  const sockets = [];
  for (let i = 0; i < DEVS; i++) {
    const username = NAMES[i] || `dev${String(i + 1).padStart(2, "0")}`;
    const branch = BRANCHES[i % BRANCHES.length];
    const s = await connect(username, { branch, base: BASE, remote: REMOTE });
    s.emit("changes", { changes: makeChanges(i), branch, head: "head" + i, base: BASE });
    sockets.push(s);
  }

  // Give the server its debounce window plus the advisor pass.
  await new Promise((r) => setTimeout(r, 2500));

  const viewer = io(URL, { transports: ["websocket"] });
  await new Promise((r) => viewer.on("connect", r));
  viewer.emit("join", { repoId: REPO, username: "loadtest-viewer", asConnector: false, token: TOKEN });

  const state = await new Promise((resolve) => {
    let last = null;
    viewer.on("state", (s) => (last = s));
    setTimeout(() => resolve(last), 2000);
  });

  // ---- what the dashboard would have to draw ----
  const files = new Map();
  for (const d of state.devs)
    for (const c of d.changes) {
      if (!files.has(c.file)) files.set(c.file, { touchers: [], level: null });
      files.get(c.file).touchers.push(d.username);
    }
  for (const c of state.conflicts) {
    const f = files.get(c.file);
    if (f && (c.level === "hard" || !f.level)) f.level = c.level;
  }

  const wires = [...files.values()].reduce((a, f) => a + f.touchers.length, 0);
  const conflicted = [...files.values()].filter((f) => f.level).length;
  const advisories = state.tasks.filter((t) => t.kind === "advice").length;
  const conflictTasks = state.tasks.length - advisories;
  const bytes = Buffer.byteLength(JSON.stringify(state));

  console.log("RENDER LOAD");
  console.log(`  people nodes     ${String(state.devs.length).padStart(4)}  ${bar(state.devs.length, 40)}`);
  console.log(`  file nodes       ${String(files.size).padStart(4)}  ${bar(files.size, 40)}`);
  console.log(`  connector wires  ${String(wires).padStart(4)}  ${bar(wires, 40)}`);
  console.log(`  conflicted files ${String(conflicted).padStart(4)}  ${bar(conflicted, 40)}`);
  console.log(`  recommendations  ${String(state.tasks.length).padStart(4)}  ${bar(state.tasks.length, 40)}`
    + `   (${conflictTasks} conflict, ${advisories} advisory)`);
  console.log(`  snapshot size    ${(bytes / 1024).toFixed(1)} KB per broadcast`);

  const longest = [...files.keys()].sort((a, b) => b.length - a.length)[0] || "";
  const crowded = [...files.entries()].sort((a, b) => b[1].touchers.length - a[1].touchers.length)[0];

  console.log("\nSTRESS POINTS");
  console.log(`  longest path      ${longest.length} chars  ${longest}`);
  if (crowded)
    console.log(`  most contested    ${crowded[0]} — ${crowded[1].touchers.length} people (${crowded[1].touchers.join(", ")})`);
  console.log(`  branches in room  ${Object.keys(state.trees).join(", ")}`);
  console.log(`  people column     ~${state.devs.length * 62}px tall`);
  console.log(`  files column      ~${files.size * 74}px tall`);

  const warn = [];
  if (wires > 60) warn.push(`${wires} wires — the graph will read as spaghetti`);
  if (files.size > 25) warn.push(`${files.size} file nodes — the column needs grouping or virtualising`);
  if (state.tasks.length > 12) warn.push(`${state.tasks.length} recommendations — the dock needs filtering`);
  if (bytes > 250 * 1024) warn.push(`${(bytes / 1024).toFixed(0)}KB per broadcast — move to deltas`);
  if (state.devs.length > 12) warn.push(`${state.devs.length} people — the column will scroll past the fold`);

  console.log(warn.length ? "\n⚠ VERDICT" : "\n✓ VERDICT");
  if (warn.length) warn.forEach((w) => console.log("  - " + w));
  else console.log("  Renders comfortably at this size.");

  sockets.forEach((s) => s.close());
  viewer.close();
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
