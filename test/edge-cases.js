// Edge cases from external review (and the rules they pinned down), offline.
//
//   node test/edge-cases.js        (part of `npm test`)
//
// - Collision rules checked against `git merge-file` itself, not against our
//   reading of git: hundreds of edit pairs, each judged by git.
// - Line mapping inside my own changes and around pure deletions.
// - Paths git quotes or that contain " b/"; binary files.
// - A server that must survive malformed and out-of-order messages.
// - The MCP server with a wrong token, and with "./" paths.
// - `ahead` CLI argument and settings-file edge cases.
// - A push made some time after the commit is still noticed.

import { spawn, execFileSync, spawnSync } from "child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { io } from "socket.io-client";

process.env.ANTHROPIC_API_KEY = "";
// The hooks tell agents apart by these (hooks/agents.js agentFrom, hooks/host.sh).
// Running the tests from inside an agent or an editor must not change what they see.
for (const k of ["AHEAD_AGENT", "CLAUDECODE", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_SESSION_ID", "COPILOT_CLI", "COPILOT_ALLOW_ALL", "CURSOR_VERSION"]) delete process.env[k];
delete process.env.AHEAD_TOKEN;
const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const TMP = mkdtempSync(join(tmpdir(), "ahead-edge-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;

class CheckFailed extends Error {}
function assert(cond, label) {
  if (!cond) {
    console.error(`✗ ${label}`);
    throw new CheckFailed(label);
  }
  passed++;
  console.log(`✓ ${label}`);
}
async function until(fn, label, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { if (await fn()) return; } catch {}
    await sleep(50);
  }
  throw new Error("timed out waiting for " + label);
}
function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}
function gitRepo(dir) {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "test");
  git(dir, "config", "commit.gpgsign", "false");
}
async function startServer(port, env = {}) {
  const child = spawn(process.execPath, [join(ROOT, "server/index.js")], {
    env: { ...process.env, PORT: String(port), AHEAD_STATE_FILE: join(TMP, `state-${port}.json`), ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  await until(async () => (await fetch(`http://127.0.0.1:${port}/healthz`)).ok, "server on " + port);
  return {
    child,
    log: () => log,
    stop: () => new Promise((r) => { if (child.exitCode !== null) return r(); child.once("exit", r); child.kill("SIGTERM"); }),
  };
}

// ------------------------------------------------------------------ git's rules
async function gitCollisionCase() {
  const { parseDiff } = await import("../connector/gitDiff.js");
  const { classifyPair } = await import("../server/conflicts.js");
  const { editRange, overlapsHunks } = await import("../hooks/overlap.js");
  const dir = join(TMP, "merge");
  mkdirSync(dir);
  const base = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
  // One edit = one hunk: change, delete, or insert after, around lines 8-12.
  const edits = [];
  for (let n = 8; n <= 12; n++) {
    edits.push({ name: `change ${n}`, apply: (l, who) => l.map((x, i) => (i === n - 1 ? `${who} ${n}` : x)) });
    edits.push({ name: `delete ${n}`, apply: (l) => l.filter((_, i) => i !== n - 1) });
    edits.push({ name: `insert after ${n}`, apply: (l, who) => [...l.slice(0, n), `${who} new`, ...l.slice(n)] });
    edits.push({ name: `change ${n}-${n + 1}`, apply: (l, who) => l.map((x, i) => (i === n - 1 || i === n ? `${who} ${i + 1}` : x)) });
  }
  const file = (name, lines) => { writeFileSync(join(dir, name), lines.join("\n") + "\n"); return join(dir, name); };
  const hunksOf = (lines, name) => {
    const r = spawnSync("git", ["diff", "--no-index", "-U0", file("base", base), file(name, lines)], { encoding: "utf8" });
    return parseDiff(r.stdout).map((c) => ({ ...c, file: "f.txt" }));
  };
  let checked = 0;
  const wrong = [];
  // The pre-edit hook's verdict for agent A's edit, about to be made, against
  // B's change in progress: as a Write of the whole new file (how Grok Build
  // reports every edit), and as an Edit with five lines of context each side.
  const wrongWrite = [];
  const wrongEdit = [];
  const text = (lines) => lines.join("\n") + "\n";
  for (const a of edits) {
    for (const b of edits) {
      const A = a.apply(base, "A");
      const B = b.apply(base, "B");
      if (A.join() === B.join()) continue; // the same change on both sides merges cleanly
      file("a", A); file("b", B); file("base", base);
      const merged = spawnSync("git", ["merge-file", "-p", join(dir, "a"), join(dir, "base"), join(dir, "b")], { encoding: "utf8" });
      const gitSays = merged.status > 0;
      const ca = hunksOf(A, "a");
      const cb = hunksOf(B, "b");
      const weSay = classifyPair("A", ca, "B", cb).some((c) => c.level === "hard");
      checked++;
      if (gitSays !== weSay) wrong.push(`${a.name} vs ${b.name}: git ${gitSays ? "conflicts" : "merges"}, we say ${weSay ? "hard" : "soft"}`);
      const theirs = cb.flatMap((c) => c.hunks);
      const viaWrite = overlapsHunks(editRange("Write", { content: text(A) }, text(base)), theirs, []);
      if (gitSays !== viaWrite) wrongWrite.push(`${a.name} vs ${b.name}: git ${gitSays ? "conflicts" : "merges"}, Write says ${viaWrite ? "hard" : "soft"}`);
      const grow = A.length - base.length;
      const old_string = base.slice(2, 17).join("\n");
      const new_string = A.slice(2, 17 + grow).join("\n");
      const viaEdit = overlapsHunks(editRange("Edit", { old_string, new_string }, text(base)), theirs, []);
      if (gitSays !== viaEdit) wrongEdit.push(`${a.name} vs ${b.name}: git ${gitSays ? "conflicts" : "merges"}, Edit says ${viaEdit ? "hard" : "soft"}`);
    }
  }
  assert(wrong.length === 0, `hard/soft matches git merge-file on all ${checked} edit pairs${wrong.length ? ": " + wrong.slice(0, 4).join("; ") : ""}`);
  assert(wrongWrite.length === 0, `the hook's verdict on a whole-file Write matches git merge-file on all ${checked} pairs${wrongWrite.length ? ": " + wrongWrite.slice(0, 4).join("; ") : ""}`);
  assert(wrongEdit.length === 0, `the hook's verdict on an Edit with wide context matches git merge-file on all ${checked} pairs${wrongEdit.length ? ": " + wrongEdit.slice(0, 4).join("; ") : ""}`);
}

// ------------------------------------------------------------------ the hook's line mapping
async function hookMappingCase() {
  const { toBase, toBaseRange, collide, baseSpan } = await import("../server/hunks.js");
  const { overlapsHunks, editRange } = await import("../hooks/overlap.js");

  // I rewrote lines 10-20; the other agent changed 15-20; I now edit my 18-19.
  const mine = [{ start: 10, end: 20, oldStart: 10, oldCount: 11, newCount: 11 }];
  const theirs = { start: 15, end: 20, oldStart: 15, oldCount: 6, newCount: 6 };
  assert(collide(toBaseRange(18, 19, mine), baseSpan(theirs)), "an edit inside my own rewritten block still collides with their change in that block");

  // A pure deletion `@@ -10,5 +9,0 @@` sits after line 9.
  const del = [{ start: 9, end: 9, oldStart: 10, oldCount: 5, newCount: 0 }];
  assert(toBase(9, del) === 9 && toBase(10, del) === 15 && toBase(3, del) === 3, "the line before a pure deletion keeps its number; lines after it shift by the deletion");
  const top = [{ start: 0, end: 0, oldStart: 1, oldCount: 3, newCount: 0 }];
  assert(toBase(1, top) === 4, "a deletion at the top of the file shifts everything");

  // A MultiEdit at lines 2 and 30 does not touch their change at line 15.
  const text = Array.from({ length: 40 }, (_, i) => `l${i + 1}`).join("\n");
  const multi = editRange("MultiEdit", { edits: [{ old_string: "l2" }, { old_string: "l30" }] }, text);
  const at15 = [{ start: 15, end: 15, oldStart: 15, oldCount: 1, newCount: 1 }];
  assert(!overlapsHunks(multi, at15, []), "a MultiEdit's separate edits are checked separately, not as one span");
  assert(overlapsHunks(multi, [{ start: 29, end: 29, oldStart: 29, oldCount: 1, newCount: 1 }], []), "a MultiEdit next to their change still collides");

  // Writing over a file whose only change elsewhere is binary (no hunks).
  assert(overlapsHunks({ whole: true }, [], [], { binary: true }), "replacing a file another agent changed as binary is a collision");
}

// ------------------------------------------------------------------ paths and binaries
async function pathsCase() {
  const { getPendingChanges } = await import("../connector/gitDiff.js");
  const { classifyPair } = await import("../server/conflicts.js");
  const repo = join(TMP, "paths");
  gitRepo(repo);
  mkdirSync(join(repo, "dir b"));
  writeFileSync(join(repo, "café.py"), "a\n");
  writeFileSync(join(repo, "dir b/file.py"), "a\n");
  writeFileSync(join(repo, 'say "hi".py'), "a\n");
  writeFileSync(join(repo, "logo.bin"), Buffer.from([0, 1, 2, 3]));
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init");
  writeFileSync(join(repo, "café.py"), "b\n");
  writeFileSync(join(repo, "dir b/file.py"), "b\n");
  writeFileSync(join(repo, 'say "hi".py'), "b\n");
  writeFileSync(join(repo, "logo.bin"), Buffer.from([0, 9, 9, 9]));
  const changes = await getPendingChanges(repo);
  const names = changes.map((c) => c.file).sort();
  assert(JSON.stringify(names) === JSON.stringify(["café.py", "dir b/file.py", "logo.bin", 'say "hi".py'].sort()), "non-ASCII, quoted and ' b/' paths keep their real names: " + JSON.stringify(names));
  const bin = changes.find((c) => c.file === "logo.bin");
  assert(bin.binary === true && bin.summary === "binary file changed", "a changed binary file is marked binary, with a summary that says so");
  const other = [{ file: "logo.bin", hunks: [], binary: true }];
  assert(classifyPair("a", [bin], "b", other)[0].level === "hard", "two agents changing the same binary file is a hard collision");
}

// ------------------------------------------------------------------ the server stays up
async function serverRobustnessCase() {
  const srv = await startServer(4106, { AHEAD_OFFLINE_TTL_MS: "150", AHEAD_REAP_INTERVAL_MS: "100" });
  const sock = () => io("http://127.0.0.1:4106", { transports: ["websocket"], forceNew: true, reconnection: false });
  const s = sock();
  await new Promise((r) => s.once("connect", r));
  // No payload, wrong types, out-of-order events, junk changes.
  for (const ev of ["join", "changes", "branch_contracts", "pushed", "claim_task", "task_status", "chat", "leave"]) s.emit(ev);
  s.emit("join", null);
  s.emit("join", { repoId: { $ne: 1 }, username: 42, asConnector: true });
  s.emit("join", { repoId: "r", username: "alice", asConnector: true });
  s.emit("changes", { changes: [null, 5, { file: 3 }, { file: "ok.py", hunks: [{ start: 1, end: 2 }] }, { file: "bad.py", hunks: "x" }] });
  s.emit("branch_contracts", { branch: "b", merged: "not-an-array", changes: "nope" });
  await sleep(300);
  assert(srv.child.exitCode === null, "the server survives empty, mistyped and out-of-order messages");
  const snap = await new Promise((r) => { const v = sock(); v.once("state", (x) => { v.close(); r(x); }); v.emit("join", { repoId: "r", username: "viewer" }); });
  const alice = snap.devs.find((d) => d.username === "alice");
  assert(alice && alice.changes.length === 1 && alice.changes[0].file === "ok.py", "malformed changes are dropped, valid ones kept");

  // A second connection under the same name goes offline and is reaped while
  // the first stays open; the first then reports. This used to throw.
  const twin = sock();
  await new Promise((r) => twin.once("connect", r));
  twin.emit("join", { repoId: "r2", username: "bob", asConnector: true });
  await sleep(100);
  const holder = sock();
  await new Promise((r) => holder.once("connect", r));
  holder.emit("join", { repoId: "r2", username: "bob", asConnector: true });
  await sleep(100);
  twin.close();
  holder.emit("leave"); // stop holder's own presence keeping bob alive
  await sleep(500);
  const again = sock();
  await new Promise((r) => again.once("connect", r));
  again.emit("join", { repoId: "r3", username: "carol", asConnector: true });
  await sleep(50);
  twin.connect(); // unrelated noise
  // carol goes offline via a second socket and is reaped, carol's first socket reports
  const carol2 = sock();
  await new Promise((r) => carol2.once("connect", r));
  carol2.emit("join", { repoId: "r3", username: "carol", asConnector: true });
  await sleep(50);
  carol2.close();
  await sleep(500);
  again.emit("changes", { changes: [{ file: "x.py", hunks: [{ start: 1, end: 1 }] }] });
  again.emit("pushed", { head: "abc" });
  await sleep(200);
  assert(srv.child.exitCode === null, "a report from a connection whose participant was reaped is ignored, not a crash");
  [s, twin, holder, again].forEach((x) => x.close());
  await srv.stop();
}

// ------------------------------------------------------------------ MCP server
function mcpClient(args, env) {
  const proc = spawn(process.execPath, [join(ROOT, "connector/mcp.js"), ...args], { stdio: ["pipe", "pipe", "pipe"], env });
  const replies = new Map();
  let buf = "";
  proc.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      try { const m = JSON.parse(line); if (m.id !== undefined) replies.set(m.id, m); } catch {}
    }
  });
  let id = 0;
  const call = async (method, params) => {
    const my = ++id;
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: my, method, params }) + "\n");
    await until(() => replies.has(my), "MCP reply " + my);
    return replies.get(my);
  };
  const tool = async (name, args) => JSON.parse((await call("tools/call", { name, arguments: args })).result.content[0].text);
  return {
    async init() {
      await call("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1" } });
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    },
    tool,
    close: () => proc.kill(),
  };
}

async function mcpCase() {
  const srv = await startServer(4101, { AHEAD_TOKEN: "s3cret" });
  try {
    const bad = mcpClient(["sam", "room", "http://127.0.0.1:4101"], { ...process.env, AHEAD_TOKEN: "wrong" });
    await bad.init();
    const r = await bad.tool("check_files", { files: ["src/a.py"] });
    bad.close();
    assert(r.error && /refused/.test(r.error), "with a wrong token the MCP server reports the refusal, never 'clear'");

    const a = io("http://127.0.0.1:4101", { transports: ["websocket"], forceNew: true });
    await new Promise((res) => a.once("connect", res));
    a.emit("join", { repoId: "room", username: "yara", asConnector: true, token: "s3cret" });
    a.emit("changes", { changes: [{ file: "src/auth.py", hunks: [{ start: 1, end: 3 }] }] });
    await sleep(200);
    const good = mcpClient(["sam", "room", "http://127.0.0.1:4101"], { ...process.env, AHEAD_TOKEN: "s3cret" });
    await good.init();
    const who = await good.tool("whos_editing", { file: "./src/auth.py" });
    good.close();
    a.close();
    assert(who.editors.some((e) => e.username === "yara") && who.nobodyElse === false, "whos_editing understands './src/auth.py'");
  } finally {
    await srv.stop();
  }
}

// ------------------------------------------------------------------ CLI
async function cliCase() {
  const cli = (args, env = {}) => spawnSync(process.execPath, [join(ROOT, "bin/ahead.js"), ...args], { encoding: "utf8", env: { ...process.env, ...env } });
  const port = cli(["up", "--port", "abc"]);
  assert(port.status !== 0 && /--port must be a number/.test(port.stderr), "ahead up --port abc stops with a clear message");
  const nowhere = join(TMP, "no-claude-dir");
  const rm = cli(["init", "--remove"], { CLAUDE_CONFIG_DIR: nowhere });
  assert(rm.status === 0 && !existsSync(nowhere), "ahead init --remove with no settings file succeeds and creates nothing");
}

// ------------------------------------------------------------------ a delayed push
async function delayedPushCase() {
  const srv = await startServer(4100);
  const remote = join(TMP, "remote.git");
  const work = join(TMP, "work");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  gitRepo(work);
  writeFileSync(join(work, "a.py"), "a\n");
  git(work, "add", "-A");
  git(work, "commit", "-qm", "init");
  git(work, "remote", "add", "origin", remote);
  git(work, "push", "-q", "-u", "origin", "main");
  const conn = spawn(process.execPath, [join(ROOT, "connector/index.js"), work, "alice", "push-room", "http://127.0.0.1:4100"], {
    env: { ...process.env, AHEAD_GIT_POLL_MS: "200", AHEAD_CACHE_DIR: join(TMP, "cache") }, stdio: "ignore",
  });
  const viewer = io("http://127.0.0.1:4100", { transports: ["websocket"], forceNew: true });
  let snap = null;
  viewer.on("connect", () => viewer.emit("join", { repoId: "push-room", username: "viewer" }));
  viewer.on("state", (s) => (snap = s));
  try {
    await until(() => snap?.devs.some((d) => d.username === "alice" && d.online), "alice to connect");
    writeFileSync(join(work, "a.py"), "b\n");
    git(work, "commit", "-qam", "change");
    const head = git(work, "rev-parse", "HEAD").trim();
    await sleep(1200); // several polls: the commit is known, not pushed
    const alice = () => snap.devs.find((d) => d.username === "alice");
    assert(alice().pushedHead !== head, "a commit that is not pushed is not reported as pushed");
    git(work, "push", "-q", "origin", "main");
    await until(() => alice().pushedHead === head, "the push to be noticed", 5000);
    assert(true, "a push made after the commit was already seen is still noticed");
  } finally {
    viewer.close();
    conn.kill("SIGTERM");
    await srv.stop();
  }
}

async function symbolsCase() {
  const { changedSymbols, mentions } = await import("../server/symbols.js");
  const one = (file, patch) => changedSymbols(file, patch).map((s) => `${s.kind}:${s.name}`).join(",");
  assert(one("a.py", "@@ -1 +1 @@\n-def login(email, password):\n+def login(token):") === "signature:login", "Python: a changed signature is reported");
  assert(one("a.py", "@@ -1 +1 @@\n-def login(email, password):\n+def sign_in(email, password):") === "renamed:login", "a definition replaced by another in the same place is a rename");
  assert(one("a.py", "@@ -3,2 +2,0 @@\n-def legacy_login(user):\n-    return None") === "removed:legacy_login", "a deleted function is reported as removed");
  assert(one("a.py", "@@ -0,0 +1,2 @@\n+def brand_new(x):\n+    return x") === "", "a new function breaks nobody and is not reported");
  assert(one("a.py", "@@ -1 +0,0 @@\n-def helper_fn(x):\n@@ -9,0 +9 @@\n+def helper_fn(x):") === "", "a function moved without changes is not reported");
  assert(one("a.py", "@@ -1 +1 @@\n-def get(self, k):\n+def get(self, k, default):") === "", "too-common names (get, run, main...) are not reported");
  assert(one("a.js", "@@ -1 +1 @@\n-export async function fetchUser(id) {\n+export async function fetchUser(id, opts) {") === "signature:fetchUser", "JavaScript functions");
  assert(one("a.ts", "@@ -1 +1 @@\n-export const priceOf = (item: Item) => {\n+export const priceOf = (item: Item, currency: string) => {") === "signature:priceOf", "TypeScript arrow functions");
  assert(one("a.go", "@@ -1 +1 @@\n-func (s *Store) FindUser(id int) (*User, error) {\n+func (s *Store) FindUser(ctx context.Context, id int) (*User, error) {") === "signature:FindUser", "Go methods");
  assert(one("a.rs", "@@ -1 +1 @@\n-pub fn parse_order(s: &str) -> Order {\n+pub fn parse_order(s: &str) -> Result<Order> {") === "signature:parse_order", "Rust functions");
  const { crossFile } = await import("../server/symbols.js");
  const sso = { username: "sso", changes: [{ file: "src/auth.py", patch: "@@ -7 +7 @@\n-def login(email, password):\n+def login(token):" }] };
  const rl = { username: "ratelimit", changes: [{ file: "src/api.py", patch: "@@ -9 +9,2 @@\n-    user = login(e, p)\n+    try:\n+        user = login(e, p)" }] };
  const onlyRemoved = { username: "docs", changes: [{ file: "src/old.py", patch: "@@ -3 +3 @@\n-    login(e, p)\n+    pass" }] };
  const xf = crossFile([sso, rl, onlyRemoved]);
  assert(xf.uses.length === 1 && xf.uses[0].username === "ratelimit" && xf.uses[0].owner === "sso" && xf.uses[0].definedIn === "src/auth.py",
    "crossFile finds new code in another agent's file that uses a re-signed function (and not code that was only removed)");
  assert(crossFile([sso, { username: "x", changes: [{ file: "src/auth.py", patch: "@@ -1 +1 @@\n+login(t)" }] }]).uses.length === 0, "a use in the same file is left to the overlap guard");
  assert(crossFile([sso]).uses.length === 0 && crossFile([sso]).symbols.length === 1, "an agent's own change is never a cross-file use");
  // Shapes a review found missing.
  assert(one("a.ts", "@@ -3 +3 @@\n-  async loginUser(email: string, pw: string) {\n+  async loginUser(token: string) {") === "signature:loginUser", "TypeScript class methods");
  assert(one("a.py", "@@ -9 +9 @@ def login(\n-    password: str,\n+    token: str,") === "signature:login", "a parameter changed on a later line of a multi-line signature (named by the hunk header)");
  assert(one("a.ts", "@@ -2 +2 @@ export const verifyToken = async (\n-  token: string,\n+  token: string, aud: string,") === "signature:verifyToken", "a multi-line arrow function's parameters");
  assert(one("a.py", "@@ -4 +4 @@ class Session:\n-    user: User\n+    user_id: str") === "renamed:user", "a dataclass field renamed");
  assert(one("a.ts", "@@ -3 +2,0 @@ export interface Session {\n-  user: User;") === "removed:user", "an interface property removed");
  assert(one("a.py", "@@ -12 +12 @@ def login(email):\n-    user = users.find(email)\n+    user = users.find_by_email(email)") === "", "an edit in a function's body is not a signature change");
  assert(one("a.js", "@@ -3 +3 @@\n-  doThing(a, {\n+  doThing(a, b, {") === "" && one("a.js", "@@ -3 +3 @@\n-  if (x) {\n+  if (y) {") === "", "calls and control flow are not definitions");
  const { usesSymbol } = await import("../server/symbols.js");
  assert(!usesSymbol("# retry login later", { name: "login" }) && !usesSymbol('return {"error": "invalid login"}', { name: "login" }) && usesSymbol('u = login(e, p)  # done', { name: "login" }),
    "a name in a comment or a string is not a use; a call is");
  assert(usesSymbol("print(session.user.email)", { name: "user", field: true }) && !usesSymbol("user = get_user()", { name: "user", field: true }), "a field is used as an attribute, not as a bare word");
  const landedDev = { username: "search", changes: [{ file: "src/api.py", patch: "@@ -9 +9 @@\n+    user = login(e, p)" }],
    upstream: { commits: 1, changes: [{ file: "src/auth.py", patch: "@@ -7 +7 @@\n-def login(email, password):\n+def login(token):" }] } };
  const landedUses = crossFile([landedDev]).uses;
  assert(landedUses.length === 1 && landedUses[0].landed && landedUses[0].owner === "main", "new code calling a function that changed on the main branch since the branch started is reported");
  const { mainMoved } = await import("../server/conflicts.js");
  const bin = mainMoved([{ username: "a", changes: [{ file: "logo.png", hunks: [], binary: true }], upstream: { commits: 1, changes: [{ file: "logo.png", hunks: [], binary: true }] } }]);
  assert(bin[0]?.level === "hard" && bin[0].binary === true, "a binary file that changed on main keeps its binary flag");
  assert(mentions("u = auth.login(token)", "login") && mentions("from .auth import login", "login") && !mentions("login_attempts = 0", "login") && !mentions("relogin()", "login"),
    "a name counts only as a whole identifier");
}

async function squashCase() {
  // A squash merge does not move the branch point: the agent's work must still
  // count as landed, not as in progress conflicting with its own copy on main.
  const { getPendingChanges, getUpstreamChanges } = await import("../connector/gitDiff.js");
  const repo = join(TMP, "squash");
  gitRepo(repo);
  writeFileSync(join(repo, "a.py"), "def f():\n    return 1\n");
  git(repo, "add", "-A"); git(repo, "commit", "-qm", "init");
  const wt = join(TMP, "squash-agent");
  git(repo, "worktree", "add", "-q", wt, "-b", "agent");
  writeFileSync(join(wt, "a.py"), "def f():\n    return 2\n");
  git(wt, "commit", "-qam", "agent change");
  assert((await getPendingChanges(wt, { baseWorktree: repo })).length === 1, "before the merge, the agent's committed change is in progress");
  git(repo, "merge", "-q", "--squash", "agent");
  git(repo, "commit", "-qm", "squashed");
  const after = await getPendingChanges(wt, { baseWorktree: repo });
  const up = await getUpstreamChanges(wt, repo);
  assert(after.length === 0 && up === null, "after a squash merge the agent's work counts as landed, and main has not moved under it");
  writeFileSync(join(repo, "b.py"), "x = 1\n");
  git(repo, "add", "b.py");
  const asMain = JSON.stringify(await getPendingChanges(repo, { baseWorktree: repo }));
  assert(asMain === JSON.stringify(await getPendingChanges(repo)) && asMain.includes("b.py"), "the main checkout's own changes are the same whether or not it is named as the base");
}

async function main() {
  try {
    await gitCollisionCase();
    await symbolsCase();
    await squashCase();
    await hookMappingCase();
    await pathsCase();
    await serverRobustnessCase();
    await mcpCase();
    await cliCase();
    await delayedPushCase();
    console.log(`\n✓ edge cases: ${passed} checks passed`);
    rmSync(TMP, { recursive: true, force: true });
    process.exit(0);
  } catch (e) {
    if (!(e instanceof CheckFailed)) console.error(e.stack || e.message);
    rmSync(TMP, { recursive: true, force: true });
    process.exit(1);
  }
}

main();
