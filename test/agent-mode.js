// Agent mode: several coding agents in parallel git worktrees on one machine.
//
// Runs offline against real git repositories and a real `ahead up` process. Covers:
// what may leave the machine (privacy), untracked files, who may connect
// (access), worktree discovery and naming, the pre-edit guard, the session
// briefing, `ahead init`, and the whole loop end to end.

import { execFileSync, spawn, spawnSync } from "child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, symlinkSync, realpathSync } from "fs";
import { tmpdir } from "os";
import { join, sep } from "path";
import { io } from "socket.io-client";

process.env.ANTHROPIC_API_KEY = "";
// The hooks tell agents apart by these (hooks/agents.js agentFrom, hooks/host.sh).
// Running the tests from inside an agent or an editor must not change what they see.
for (const k of ["AHEAD_AGENT", "CLAUDECODE", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_SESSION_ID", "COPILOT_CLI", "COPILOT_ALLOW_ALL", "CURSOR_VERSION"]) delete process.env[k];
process.env.AHEAD_TOKEN = "";
// Never read or write a real state file from a test run.
process.env.AHEAD_STATE_FILE = join(tmpdir(), `ahead-agent-mode-state.${process.pid}.json`);

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
let passed = 0;

// Throws rather than exiting, so `finally` blocks still stop the servers and
// connectors a case started (an orphaned `ahead up` holds its port and makes the
// next run fail somewhere confusing).
class CheckFailed extends Error {}
function assert(cond, label) {
  if (!cond) {
    console.error(`✗ ${label}`);
    throw new CheckFailed(label);
  }
  passed++;
  console.log(`✓ ${label}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(fn, label, ms = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await fn();
    if (v) return v;
    await sleep(150);
  }
  throw new Error(`timed out waiting for: ${label}`);
}

function gitRepo(dir) {
  const git = (...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  return git;
}

// ---------------------------------------------------------------------------

async function privacyCase() {
  const { compilePrivate, maskSecrets, redact } = await import("../connector/privacy.js");

  const isPrivate = compilePrivate(["internal/**", "!internal/README.md", "# comment"]);
  assert(isPrivate(".env") && isPrivate("config/.env.local"), "default patterns cover .env files at any depth");
  assert(isPrivate("deploy/id_rsa") && isPrivate("certs/server.pem"), "default patterns cover keys");
  assert(isPrivate("secrets/db.txt") && isPrivate("app/secrets/x.yml"), "a secrets/ directory is private wherever it is");
  assert(!isPrivate("src/app.py") && !isPrivate("src/environment.py"), "ordinary source files are not private");
  assert(isPrivate("internal/plan.md") && !isPrivate("internal/README.md"), ".aheadignore patterns and negation apply");

  const fakeKey = "sk-ant-" + "api03-" + "a".repeat(40);
  const masked = maskSecrets(`+API_KEY = "${fakeKey}"\n+aws = "AKIA${"B".repeat(16)}"\n+password = "hunter2hunter2"`);
  assert(!masked.includes(fakeKey) && !masked.includes("AKIA"), "known token formats are masked in patches");
  assert(masked.includes('password = "[redacted by ahead]"'), "secret-looking assignments keep the name, lose the value");
  const code = "+def total(cart):\n+    return sum(i.price for i in cart.items)";
  assert(maskSecrets(code) === code, "ordinary code is left untouched");

  const out = redact(
    [
      { file: ".env", hunks: [{ start: 1, end: 1 }], patch: "+SECRET=1" },
      { file: "src/a.py", hunks: [{ start: 2, end: 3 }], patch: "+x = 1" },
    ],
    isPrivate
  );
  assert(!("patch" in out[0]) && out[0].private && out[0].hunks.length === 1, "private files share line ranges only");
  assert(out[1].patch === "+x = 1", "other files keep their (masked) patch");
  const none = redact([{ file: "src/a.py", hunks: [], patch: "+x" }], isPrivate, { sharePatch: false });
  assert(!("patch" in none[0]), "AHEAD_SHARE_PATCH=0 shares no content at all");
}

async function untrackedCase() {
  const { getPendingChanges, synthesizeNewFile } = await import("../connector/gitDiff.js");
  const dir = mkdtempSync(join(tmpdir(), "ahead-untracked-"));
  const git = gitRepo(dir);
  writeFileSync(join(dir, "a.py"), "x = 1\n");
  git("add", "-A");
  git("commit", "-qm", "init");
  git("worktree", "add", "-q", ".claude/worktrees/billing", "-b", "worktree-billing");

  writeFileSync(join(dir, "a.py"), "x = 2\n");
  writeFileSync(join(dir, "new.py"), "def f():\n    return 1\n");
  writeFileSync(join(dir, "logo.bin"), Buffer.from([1, 0, 2, 3]));
  writeFileSync(join(dir, ".claude/worktrees/billing/inside.py"), "y = 1\n");

  const changes = await getPendingChanges(dir, { exclude: [".claude/worktrees/billing"] });
  const files = changes.map((c) => c.file).sort();
  assert(files.includes("a.py") && files.includes("new.py"), "tracked edits and brand-new files are both reported");
  const fresh = changes.find((c) => c.file === "new.py");
  assert(fresh.untracked && fresh.hunks[0].start === 1 && fresh.hunks[0].end === 2, "a new file is one whole-file hunk");
  assert(changes.find((c) => c.file === "logo.bin")?.patch === undefined, "binary files never ship content");
  assert(!files.some((f) => f.includes("worktrees")), "a nested worktree's files are not this tree's work");

  const empty = synthesizeNewFile("e.py", Buffer.from(""));
  assert(empty.hunks[0].start === 1, "an empty new file still produces a valid hunk");
  rmSync(dir, { recursive: true, force: true });
}

async function accessCase() {
  const { checkRequest } = await import("../server/access.js");
  const local = { bindHost: "127.0.0.1", allowedOrigins: [] };
  assert(checkRequest({ host: "localhost:4000" }, local).ok, "a non-browser client on localhost is allowed");
  assert(checkRequest({ host: "localhost:4000", origin: "http://localhost:4000" }, local).ok, "the dashboard itself (same origin) is allowed");
  assert(!checkRequest({ host: "localhost:4000", origin: "https://evil.example" }, local).ok, "a cross-origin web page is refused");
  assert(!checkRequest({ host: "evil.example:4000", origin: "http://evil.example:4000" }, local).ok, "DNS rebinding (foreign Host on loopback) is refused");
  assert(
    checkRequest({ host: "localhost:4000", origin: "https://dash.example" }, { ...local, allowedOrigins: ["https://dash.example"] }).ok,
    "AHEAD_ALLOWED_ORIGINS lets a named origin in"
  );
  assert(checkRequest({ host: "ahead.internal:4000" }, { bindHost: "0.0.0.0" }).ok, "team mode on a real interface accepts its own host name");

  // Live: the real server refuses a browser on another origin, over HTTP and WebSocket.
  process.env.PORT = "4108";
  const { httpServer } = await import("../server/index.js?access");
  await sleep(300);
  const status = (headers) =>
    new Promise((resolve) => {
      import("http").then(({ get }) =>
        get({ host: "127.0.0.1", port: 4108, path: "/healthz", headers }, (res) => {
          res.resume();
          resolve(res.statusCode);
        }).on("error", () => resolve(0))
      );
    });
  assert((await status({})) === 200, "healthz answers a local client");
  assert((await status({ Origin: "https://evil.example" })) === 403, "healthz refuses a foreign origin");
  const refused = await new Promise((resolve) => {
    const s = io("http://127.0.0.1:4108", { transports: ["websocket"], extraHeaders: { Origin: "https://evil.example" }, reconnection: false });
    s.on("connect", () => { s.close(); resolve(false); });
    s.on("connect_error", () => { s.close(); resolve(true); });
  });
  assert(refused, "a WebSocket from a foreign origin is refused (CORS would not have stopped it)");
  httpServer.close();
}

async function worktreeNamingCase() {
  const { parseWorktreeList, assignNames, nestedIn, repoIdFor } = await import("../connector/worktrees.js");
  const text = [
    "worktree /w/shop", "HEAD aaa", "branch refs/heads/main", "",
    `worktree /w/shop${sep}.claude${sep}worktrees${sep}billing`, "HEAD bbb", "branch refs/heads/worktree-billing", "",
    "worktree /w/shop-search", "HEAD ccc", "branch refs/heads/feature/search", "",
    "worktree /x/tmp", "HEAD ddd", "detached", "",
    "worktree /y/tmp", "HEAD eee", "detached", "",
  ].join("\n");
  const wts = assignNames(parseWorktreeList(text));
  const names = wts.map((w) => w.name);
  assert(names[0] === "main" && names[1] === "billing", "Claude Code worktrees are named after their folder, others after their branch");
  assert(names[2] === "feature/search", "a sibling worktree is named after its branch");
  assert(names[3] === "tmp" && names[4] === "tmp-2", "clashing names are made unique");
  assert(nestedIn(wts[0], wts).length === 1 && nestedIn(wts[1], wts).length === 0, "nested worktrees are found inside the main checkout");
  assert(repoIdFor("/w/shop") === "shop", "the room is named after the main checkout");
  const agentsWindow = assignNames(parseWorktreeList("worktree /w/shop.worktrees/fix-login\nHEAD fff\nbranch refs/heads/agents/fix-login\n"));
  assert(agentsWindow[0].name === "fix-login", "VS Code Agents window worktrees (<repo>.worktrees/<task>) are named after their folder");
}

async function guardLogicCase() {
  const { findOverlap, renderOverlap, editRange, ownerOf } = await import("../hooks/overlap.js");
  const root = "/w/shop";
  const billing = `${root}/.claude/worktrees/billing`;
  const state = {
    mode: "agents",
    me: "main",
    worktrees: { main: root, billing, search: "/w/shop-search" },
    files: [
      { username: "billing", branch: "worktree-billing", file: "src/auth.py", hunks: [{ start: 5, end: 8 }], excerpt: "@@ -5 +5 @@\n-def login(u):\n+def login(u, *, strict=False):" },
      { username: "search", branch: "feature/search", file: "src/new.py", hunks: [{ start: 1, end: 3 }], untracked: true, excerpt: null },
    ],
  };
  const file = ["l1", "l2", "l3", "l4", "def login(u):", "  a", "  b", "  c", "l9", "l10", "l11", "def logout(u):", "  x"].join("\n");
  const read = () => file;
  const edit = (path, old) => ({ session_id: "s", tool_name: "Edit", tool_input: { file_path: path, old_string: old, new_string: "z" } });

  assert(ownerOf(`${billing}/src/auth.py`, state.worktrees).name === "billing", "an edit belongs to the deepest worktree containing it");
  assert(editRange("Edit", { old_string: "def logout(u):" }, file).start === 12, "an Edit's old_string becomes line numbers");

  const hard = findOverlap(state, edit("/w/shop-search/src/auth.py", "def login(u):"), { read });
  assert(hard && hard.hard && hard.me === "search", "an edit on another agent's lines is a hard overlap");
  const r = renderOverlap(hard);
  assert(r.reason.includes('"billing"') && r.reason.includes("lines 5–8"), "the human is told who and where");
  assert(r.context.includes("strict=False") && r.context.includes("```diff"), "the agent sees what the other agent changed");

  const soft = findOverlap(state, edit("/w/shop-search/src/auth.py", "def logout(u):"), { read });
  assert(soft && !soft.hard && renderOverlap(soft).reason === null, "the same file elsewhere is soft: a note, no question");

  assert(findOverlap(state, edit(`${billing}/src/auth.py`, "def login(u):"), { read }) === null, "an agent is never warned about its own work");
  const write = findOverlap(state, { tool_name: "Write", tool_input: { file_path: `${root}/src/new.py`, content: "x" } }, { read: () => { throw new Error("nope"); } });
  assert(write?.hard && renderOverlap(write).context.includes("is creating this file too"), "two agents creating the same new file is hard");
  assert(findOverlap({ ...state, mode: "team" }, edit("/w/shop-search/src/auth.py", "def login(u):"), { read }) === null, "team mode never reports file overlap (ROADMAP: noise between people)");
  assert(findOverlap(state, edit("/elsewhere/x.py", "a"), { read }) === null, "files outside every watched worktree are ignored");

  // Line drift: my own pending edits shift my line numbers. The comparison has
  // to happen in the committed file's coordinates, or edits far apart look
  // adjacent (this was a real false "ask" in the demo).
  const { overlapsHunks } = await import("../hooks/overlap.js");
  const { toBase } = await import("../server/hunks.js");
  const myInsert = [{ start: 9, end: 11, oldStart: 8, oldCount: 0, newCount: 3 }]; // I added 3 lines after line 8
  assert(toBase(14, myInsert) === 11 && toBase(5, myInsert) === 5, "my lines map back to the committed file through my own edits");
  const theirs = [{ start: 15, end: 15, oldStart: 15, oldCount: 1, newCount: 1 }]; // they changed committed line 15
  assert(!overlapsHunks({ start: 14, end: 14 }, theirs, myInsert), "an edit that only looks adjacent because of my own insertion is not an overlap");
  assert(overlapsHunks({ start: 18, end: 18 }, theirs, myInsert), "an edit on the same committed line is an overlap, whatever my tree's numbering");

  const { classifyPair } = await import("../server/conflicts.js");
  const a = [{ file: "f.py", hunks: [{ start: 5, end: 5, oldStart: 4, oldCount: 0, newCount: 1 }] }];
  const b = [{ file: "f.py", hunks: [{ start: 5, end: 5, oldStart: 4, oldCount: 0, newCount: 1 }] }];
  const c = [{ file: "f.py", hunks: [{ start: 30, end: 31, oldStart: 20, oldCount: 2, newCount: 2 }] }];
  assert(classifyPair("x", a, "y", b)[0].level === "hard", "two insertions at the same spot are hard, as git would conflict");
  assert(classifyPair("x", a, "z", c)[0].level === "soft", "the dashboard compares in committed-file lines too");
}

async function initCase() {
  const cfg = mkdtempSync(join(tmpdir(), "ahead-cfg-"));
  const file = join(cfg, "settings.json");
  const env = { ...process.env, CLAUDE_CONFIG_DIR: cfg };
  const ahead = (...a) => execFileSync(process.execPath, [join(ROOT, "bin/ahead.js"), ...a], { env, encoding: "utf8" });

  const mine = { permissions: { allow: ["Bash(ls)"] }, hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "/usr/local/bin/my-hook" }] }] } };
  writeFileSync(file, JSON.stringify(mine));

  ahead("init");
  ahead("init"); // twice: must not duplicate
  let s = JSON.parse(readFileSync(file, "utf8"));
  const cmds = JSON.stringify(s.hooks);
  assert((cmds.match(/pre-edit\.sh/g) || []).length === 1 && (cmds.match(/session-start\.sh/g) || []).length === 1, "init installs both hooks exactly once, however often it runs");
  assert(cmds.includes("/usr/local/bin/my-hook") && s.permissions.allow[0] === "Bash(ls)", "init keeps everything else in the settings file");
  assert(existsSync(`${file}.ahead-backup`), "init leaves a backup of the previous settings");

  ahead("init", "--remove");
  s = JSON.parse(readFileSync(file, "utf8"));
  assert(!JSON.stringify(s).includes("pre-edit.sh") && JSON.stringify(s).includes("my-hook"), "init --remove takes out only Merge Ahead's hooks");

  writeFileSync(file, "{ not json");
  let refused = false;
  try {
    execFileSync(process.execPath, [join(ROOT, "bin/ahead.js"), "init"], { env, stdio: "ignore" });
  } catch {
    refused = true;
  }
  assert(refused && readFileSync(file, "utf8") === "{ not json", "init refuses to overwrite a settings file it cannot parse");
  rmSync(cfg, { recursive: true, force: true });
}

// The whole loop: real worktrees, a real `ahead up`, real edits, the real hooks.
async function aheadUpCase() {
  const base = mkdtempSync(join(tmpdir(), "ahead-up-"));
  const repo = join(base, "shop");
  mkdirSync(join(repo, "src"), { recursive: true });
  const git = gitRepo(repo);
  const auth = ["def login(user, password):", "    if not user:", "        return None", "    return check(user, password)", "", "", "def logout(user):", "    user.session = None", ""].join("\n");
  writeFileSync(join(repo, "src/auth.py"), auth);
  writeFileSync(join(repo, ".gitignore"), ".claude/worktrees/\n");
  git("add", "-A");
  git("commit", "-qm", "init");
  git("worktree", "add", "-q", ".claude/worktrees/billing", "-b", "worktree-billing");
  git("worktree", "add", "-q", join(base, "shop-search"), "-b", "feature/search");
  const billing = join(repo, ".claude/worktrees/billing");
  const search = join(base, "shop-search");

  const cache = join(base, "cache");
  // AHEAD_TOKEN set, as it is for anyone who also uses team mode: connectors,
  // the terminal feed and viewers must all still get in.
  const env = { ...process.env, AHEAD_CACHE_DIR: cache, AHEAD_WORKTREE_POLL_MS: "500", AHEAD_GIT_POLL_MS: "250", AHEAD_REFINE_DEBOUNCE_MS: "100", AHEAD_REFINE_MAX_WAIT_MS: "300", AHEAD_TOKEN: "agent-token" };
  delete env.PORT;
  const up = spawn(process.execPath, [join(ROOT, "bin/ahead.js"), "up", "--port", "4107"], { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  up.stdout.on("data", (d) => (out += d));
  up.stderr.on("data", (d) => (out += d));

  try {
    await until(() => out.includes("watching 3 worktrees"), "ahead up to find three worktrees");
    assert(/\+ billing/.test(out) && /\+ feature\/search/.test(out) && /\+ main/.test(out), "ahead up names every worktree");

    // Agent "billing" changes login(); agent "search" is about to.
    writeFileSync(join(billing, "src/auth.py"), auth.replace("def login(user, password):\n    if not user:", "def login(user, password, *, strict=False):\n    if not user or (strict and not user.active):"));
    writeFileSync(join(billing, "src/billing.py"), "def charge(user, amount):\n    return amount\n");

    const viewer = io("http://127.0.0.1:4107", { transports: ["websocket"] });
    let snap = null;
    viewer.on("connect", () => viewer.emit("join", { repoId: "shop", username: "test", asConnector: false, token: "agent-token" }));
    viewer.on("state", (s) => (snap = s));
    await until(() => snap?.devs.find((d) => d.username === "billing")?.changes.length === 2, "billing's changes to reach the server");
    const main = snap.devs.find((d) => d.username === "main");
    assert(snap.mode === "agents" && main && main.changes.length === 0, "the main checkout does not report the nested worktree's files as its own");
    assert(snap.devs.find((d) => d.username === "billing").changes.some((c) => c.file === "src/billing.py" && c.untracked), "an agent's brand-new file is seen");

    // The mirror the hooks read, from the search worktree's point of view.
    const { mirrorDir, read } = await import("../connector/mirror.js");
    process.env.AHEAD_CACHE_DIR = cache;
    // Mirrors are keyed by the resolved path (macOS: /var is /private/var). The
    // hooks below keep using the short form, as an agent would.
    const searchReal = realpathSync(search);
    await until(() => read(searchReal)?.files?.some((f) => f.username === "billing"), "the search worktree's mirror to learn about billing");
    assert(readFileSync(join(mirrorDir(searchReal), "files.txt"), "utf8").includes("src/auth.py"), "the hook gate lists files other agents are changing");

    const hook = (script, payload) => {
      const res = execFileSync("bash", [join(ROOT, "hooks", script), search], { cwd: search, input: JSON.stringify(payload), env: { ...env, AHEAD_GUARD: "" }, encoding: "utf8" });
      return res.trim() ? JSON.parse(res).hookSpecificOutput : null;
    };
    const editAuth = (old, sid = "s1") => ({ session_id: sid, cwd: search, hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: join(search, "src/auth.py"), old_string: old, new_string: "x" } });

    const hard = hook("pre-edit.sh", editAuth("def login(user, password):"));
    assert(hard?.permissionDecision === "ask" && hard.permissionDecisionReason.includes("billing"), "an edit on billing's lines asks the human");
    assert(hard.additionalContext.includes("strict=False"), "the agent is shown billing's actual change");
    const hardAgain = hook("pre-edit.sh", editAuth("def login(user, password):"));
    assert(hardAgain?.permissionDecision === "ask", "a retried overlapping edit asks again (a 'no' is never bypassed)");

    const soft = hook("pre-edit.sh", editAuth("    user.session = None"));
    assert(soft && !soft.permissionDecision && soft.additionalContext.includes("different part of the file"), "an edit elsewhere in the file is a note, not a question");
    assert(hook("pre-edit.sh", editAuth("    user.session = None")) === null, "the same note is not repeated in one session");
    assert(hook("pre-edit.sh", editAuth("    user.session = None", "s2")) !== null, "a new session hears it once");
    assert(hook("pre-edit.sh", { session_id: "s1", cwd: search, tool_name: "Write", tool_input: { file_path: join(search, "src/search.py"), content: "x" } }) === null, "a file no other agent touches is silent");

    const brief = hook("session-start.sh", { hook_event_name: "SessionStart", cwd: search });
    assert(brief?.additionalContext.includes("`billing`") && brief.additionalContext.includes("src/billing.py"), "a new session starts knowing what billing is changing");

    // The same, opened through a symlink: Claude Code reports paths as typed, the
    // mirror is keyed by the resolved path (macOS /tmp is /private/tmp).
    const link = join(base, "link");
    symlinkSync(base, link);
    const viaLink = join(link, "shop-search");
    const { canonicalPath } = await import("../connector/worktrees.js");
    assert(canonicalPath(join(viaLink, "src/not-yet.py")) === join(searchReal, "src/not-yet.py"), "a path through a symlink resolves, even for a file that does not exist yet");
    const linked = (script, payload) => {
      const res = execFileSync("bash", [join(ROOT, "hooks", script), viaLink], { cwd: viaLink, input: JSON.stringify(payload), env: { ...env, PWD: viaLink, AHEAD_GUARD: "" }, encoding: "utf8" });
      return res.trim() ? JSON.parse(res).hookSpecificOutput : null;
    };
    const viaLinkEdit = { session_id: "s3", cwd: viaLink, hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: join(viaLink, "src/auth.py"), old_string: "def login(user, password):", new_string: "x" } };
    assert(linked("pre-edit.sh", viaLinkEdit)?.permissionDecision === "ask", "the guard works when the worktree is opened through a symlink");
    assert(linked("session-start.sh", { hook_event_name: "SessionStart", cwd: viaLink })?.additionalContext.includes("`billing`"), "the briefing works through a symlink too");

    // Cursor: the same guard in Cursor's hook format, run from OUTSIDE any
    // worktree (Cursor starts hooks from the workspace): the edited file's
    // path is what finds the right worktree.
    const cursor = (script, payload) => {
      const res = execFileSync("bash", [join(ROOT, "hooks", "cursor", script)], { cwd: base, input: JSON.stringify(payload), env: { ...env, PWD: base, AHEAD_GUARD: "" }, encoding: "utf8" });
      return res.trim() ? JSON.parse(res) : null;
    };
    const cEdit = (input, id, tool = "Write") => ({ conversation_id: id, session_id: id, generation_id: "g", hook_event_name: "preToolUse", tool_name: tool, tool_input: input, tool_use_id: `t-${id}`, workspace_roots: [repo] });
    // Grok Build drops a note sent with an edit that goes ahead, so the note
    // waits for postToolUse (additional_context), as for Copilot.
    const cAfter = (pre) => cursor("post-tool-use.sh", { ...pre, hook_event_name: "postToolUse", tool_output: "{}" });
    const c1 = cEdit({ file_path: join(search, "src/auth.py"), old_string: "def login(user, password):", new_string: "x" }, "c1");
    const cHard = cursor("pre-tool-use.sh", c1);
    assert(cHard?.permission === "ask" && /billing/.test(cHard.user_message) && /billing/.test(cHard.agent_message), "Cursor: an edit on another agent's lines asks, and tells the agent why");
    const cHardAfter = cAfter(c1);
    assert(/strict=False/.test(cHardAfter?.additional_context || "") && cAfter(c1) === null, "Cursor: right after the edit, the agent gets billing's diff, once");
    const cWhole = cursor("pre-tool-use.sh", cEdit({ path: join(search, "src/auth.py"), contents: "x" }, "c2"));
    assert(cWhole?.permission === "ask", "Cursor: rewriting a whole file another agent is changing asks too");
    // Grok Build reports a targeted edit as a Write of the whole file: only the
    // lines that change count, so a change to logout() is a note, not a question.
    const logoutOnly = auth.replace("    user.session = None", "    user.session = None\n    user.token = None");
    const c8 = cEdit({ file_path: join(search, "src/auth.py"), content: logoutOnly }, "c8");
    assert(cursor("pre-tool-use.sh", c8) === null && /different part of the file/.test(cAfter(c8)?.additional_context || ""), "Cursor: a whole-file Write that only changes lines away from billing's is a note after the edit, not a question");
    const c3 = cEdit({ file_path: join(search, "src/auth.py"), old_string: "    user.session = None", new_string: "x" }, "c3");
    assert(cursor("pre-tool-use.sh", c3) === null && /different part of the file/.test(cAfter(c3)?.additional_context || ""), "Cursor: an edit elsewhere in the file is a note for the agent after the edit, not a question");
    const cUnplaced = cursor("pre-tool-use.sh", cEdit({ file_path: join(search, "src/auth.py"), code_edit: "# ... existing code ...\nx = 1" }, "c4"));
    assert(cUnplaced === null || cUnplaced.permission !== "ask", "Cursor: an edit that cannot be placed on lines never asks");
    assert(cursor("pre-tool-use.sh", cEdit({ file_path: join(search, "src/auth.py") }, "c5", "Read")) === null, "Cursor: reading a file is not an edit");
    const cBrief = cursor("session-start.sh", { hook_event_name: "sessionStart", conversation_id: "c6", workspace_roots: [search] });
    assert(cBrief?.additional_context?.includes("`billing`"), "Cursor: a new session starts knowing what billing is changing");

    // OpenAI Codex: hooks run in the session's directory, edits arrive as
    // apply_patch with the patch (relative paths) in tool_input.command. It
    // cannot ask: the agent is told before the edit, the person sees a notice.
    const codex = (script, payload) => {
      const res = execFileSync("bash", [join(ROOT, "hooks", "codex", script)], { cwd: search, input: JSON.stringify(payload), env: { ...env, PWD: search, AHEAD_GUARD: "" }, encoding: "utf8" });
      return res.trim() ? JSON.parse(res) : null;
    };
    const xPatch = (id, body) => ({ session_id: id, turn_id: "t", cwd: search, hook_event_name: "PreToolUse", model: "m", permission_mode: "default", tool_name: "apply_patch", tool_use_id: id,
      tool_input: { command: `*** Begin Patch\n*** Update File: src/auth.py\n${body}\n*** End Patch\n` } });
    const xHard = codex("pre-tool-use.sh", xPatch("x1", "@@\n-def login(user, password):\n+def login(user, password, *, otp=None):\n     if not user:"));
    assert(/billing/.test(xHard?.systemMessage || "") && /strict=False/.test(xHard?.hookSpecificOutput?.additionalContext || "") && !/permissionDecision/.test(JSON.stringify(xHard)),
      "Codex: a patch on billing's lines tells the agent billing's diff before the edit, and shows the person a notice; no permission decision");
    const xSoft = codex("pre-tool-use.sh", xPatch("x2", "@@\n def logout(user):\n-    user.session = None\n+    user.session = None\n+    user.token = None"));
    assert(/different part of the file/.test(xSoft?.hookSpecificOutput?.additionalContext || "") && !xSoft.systemMessage, "Codex: an edit elsewhere in the file is a note for the agent only");
    assert(codex("pre-tool-use.sh", { ...xPatch("x3", ""), tool_name: "Bash", tool_input: { command: "cat src/auth.py" } }) === null, "Codex: a shell command is not an edit");
    const xBrief = codex("session-start.sh", { session_id: "x4", cwd: search, hook_event_name: "SessionStart", source: "startup", model: "m", permission_mode: "default" });
    assert(/`billing`/.test(xBrief?.hookSpecificOutput?.additionalContext || ""), "Codex: a new session starts knowing what billing is changing");

    // A hook registered for Claude Code, started by Grok Build (formerly Cursor,
    // which runs ~/.claude/settings.json hooks) or by Copilot (a repository's
    // .claude/settings.json). With that program's own Merge Ahead hooks
    // installed it stays silent; without them it answers in that program's format.
    const { cursorHooks, copilotHooks } = await import("../bin/setup.js");
    const cursorHome = join(base, "cursor-home");
    const copilotHome = join(base, "copilot-home");
    mkdirSync(cursorHome, { recursive: true });
    mkdirSync(join(copilotHome, "hooks"), { recursive: true });
    const asClaudeHook = (script, payload, extra) => {
      const res = execFileSync("bash", [join(ROOT, "hooks", script), search], { cwd: base, input: JSON.stringify(payload), env: { ...env, PWD: base, AHEAD_GUARD: "", ...extra }, encoding: "utf8" });
      return res.trim() ? JSON.parse(res) : null;
    };
    const grok = { CURSOR_VERSION: "3.32", AHEAD_CURSOR_HOME: cursorHome };
    const gEdit = cEdit({ file_path: join(search, "src/auth.py"), content: "x" }, "g1");
    const gStart = { hook_event_name: "sessionStart", conversation_id: "g2", workspace_roots: [search] };
    assert(asClaudeHook("pre-edit.sh", gEdit, grok)?.permission === "ask", "Grok Build running the Claude Code hook, without Cursor's: an overlap asks, in Cursor's format");
    assert(asClaudeHook("session-start.sh", gStart, grok)?.additional_context?.includes("`billing`"), "Grok Build running the Claude Code hook, without Cursor's: the briefing comes in Cursor's format");
    writeFileSync(join(cursorHome, "hooks.json"), JSON.stringify(cursorHooks({}, ROOT)));
    assert(asClaudeHook("pre-edit.sh", gEdit, grok) === null && asClaudeHook("session-start.sh", gStart, grok) === null, "Grok Build with Merge Ahead's Cursor hooks too: the Claude Code hook stays silent, so nothing is said twice");
    assert(cursor("pre-tool-use.sh", gEdit)?.permission === "ask", "...and Cursor's own hook still answers");
    const pPayload = { sessionId: "g3", cwd: search, toolCallId: "g3", toolName: "edit", toolArgs: JSON.stringify({ path: join(search, "src/auth.py"), old_str: "def login(user, password):", new_str: "x" }) };
    const copilotEnv = { COPILOT_CLI: "1", COPILOT_HOME: copilotHome };
    assert(asClaudeHook("pre-edit.sh", pPayload, copilotEnv)?.permissionDecision === "ask", "Copilot running a .claude/settings.json hook, without its own: an overlap asks, in Copilot's format");
    writeFileSync(join(copilotHome, "hooks", "merge-ahead.json"), JSON.stringify(copilotHooks(ROOT)));
    assert(asClaudeHook("pre-edit.sh", pPayload, copilotEnv) === null, "Copilot with Merge Ahead's Copilot hooks too: the .claude/settings.json hook stays silent");
    assert(asClaudeHook("pre-edit.sh", pPayload, { ...copilotEnv, CLAUDECODE: "1" }) === null, "...also when Copilot was started from an IDE terminal that set CLAUDECODE");
    const claudeEdit = { session_id: "c9", cwd: search, hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: join(search, "src/auth.py"), old_string: "def login(user, password):", new_string: "x" } };
    assert(asClaudeHook("pre-edit.sh", claudeEdit, { ...copilotEnv, CLAUDECODE: "1", CLAUDE_CODE_CHILD_SESSION: "1", CLAUDE_CODE_SESSION_ID: "c9" })?.hookSpecificOutput?.permissionDecision === "ask", "Claude Code started inside Copilot's shell is still Claude Code: it answers, in its own format");

    // GitHub Copilot (CLI, VS Code Agents window): edits arrive as apply_patch
    // text, and preToolUse output is only a permission decision, so what the
    // agent should read is held and handed over by postToolUse.
    const copilot = (script, payload, extra = {}) => {
      const e = { ...env, PWD: base, AHEAD_GUARD: "" };
      delete e.COPILOT_ALLOW_ALL;
      Object.assign(e, extra);
      const res = execFileSync("bash", [join(ROOT, "hooks", "copilot", script)], { cwd: base, input: JSON.stringify(payload), env: e, encoding: "utf8" });
      return res.trim() ? JSON.parse(res) : null;
    };
    const patch = (body) => `*** Begin Patch\n*** Update File: ${join(search, "src/auth.py")}\n${body}\n*** End Patch\n`;
    const pEdit = (id, body, tool = "apply_patch") => ({ sessionId: "p", timestamp: 1, cwd: base, toolCallId: id, toolName: tool, toolArgs: patch(body) });
    const after = (pre) => copilot("post-tool-use.sh", { ...pre, toolResult: { resultType: "success", textResultForLlm: "ok" } });
    const onBilling = pEdit("p1", "@@\n-def login(user, password):\n+def login(user, password, *, otp=None):\n     if not user:");
    const pHard = copilot("pre-tool-use.sh", onBilling);
    assert(pHard?.permissionDecision === "ask" && /billing/.test(pHard.permissionDecisionReason) && Object.keys(pHard).length === 2, "Copilot: a patch on another agent's lines asks the human, in Copilot's format");
    assert(/strict=False/.test(after(onBilling)?.additionalContext || ""), "Copilot: after the edit, the agent is shown billing's actual change");
    assert(after(onBilling) === null, "Copilot: what was held is handed over once");
    const elsewhere = pEdit("p2", "@@\n def logout(user):\n-    user.session = None\n+    user.session = None\n+    user.token = None");
    assert(copilot("pre-tool-use.sh", elsewhere) === null, "Copilot: an edit elsewhere in the file says nothing before it runs (never 'allow')");
    assert(/different part of the file/.test(after(elsewhere)?.additionalContext || ""), "Copilot: the note reaches the agent after the edit");
    const compat = { hook_event_name: "PreToolUse", session_id: "p", cwd: search, tool_use_id: "p3", tool_name: "Edit", tool_input: patch("@@\n-def login(user, password):\n+def login(u, p):") };
    assert(copilot("pre-tool-use.sh", compat)?.permissionDecision === "ask", "Copilot's Claude-format input (a .claude/settings.json hook) asks the same");
    const auto = copilot("pre-tool-use.sh", pEdit("p4", "@@\n-def login(user, password):\n+def login(user):"), { COPILOT_ALLOW_ALL: "true" });
    assert(auto === null && /billing/.test(after(pEdit("p4", ""))?.additionalContext || ""), "Copilot with prompts off: no question nobody can answer; the agent is told after the edit");
    assert(copilot("pre-tool-use.sh", { ...pEdit("p5", ""), toolName: "view", toolArgs: { path: join(search, "src/auth.py") } }) === null, "Copilot: viewing a file is not an edit");
    const pBrief = copilot("session-start.sh", { sessionId: "p6", timestamp: 1, cwd: search, source: "new" });
    assert(pBrief?.additionalContext?.includes("`billing`"), "Copilot: a new session starts knowing what billing is changing");

    // Cross-file: billing re-signed login() in auth.py (strict=False); search
    // writes a new file that calls it. Git would merge both; the agent is told.
    const xref = hook("pre-edit.sh", { session_id: "x1", cwd: search, hook_event_name: "PreToolUse", tool_name: "Write",
      tool_input: { file_path: join(search, "src/checkout.py"), content: "from .auth import login\n\nuser = login(name, pw)\n" } });
    assert(xref && !xref.permissionDecision && /changed its signature/.test(xref.additionalContext) && /strict=False/.test(xref.additionalContext),
      "a call in another file to a function another agent re-signed gets a note with the new signature");
    assert(hook("pre-edit.sh", { session_id: "x1", cwd: search, hook_event_name: "PreToolUse", tool_name: "Write",
      tool_input: { file_path: join(search, "src/checkout.py"), content: "user = login(a, b)\n" } }) === null, "the same cross-file note is not repeated in one session");
    const away = hook("pre-edit.sh", { session_id: "x2", cwd: search, hook_event_name: "PreToolUse", tool_name: "Edit",
      tool_input: { file_path: join(search, "src/checkout.py"), old_string: "user = login(name, pw)", new_string: "user = authenticate(name)" } });
    assert(!/changed its signature/.test(away?.additionalContext || ""), "replacing an old call with something else is not a cross-file use");
    // billing changes login() a second time: news again, even in the same session.
    writeFileSync(join(billing, "src/auth.py"), auth.replace("def login(user, password):\n    if not user:", "def login(user, password, *, strict=False, otp=None):\n    if not user or (strict and not user.active):"));
    await until(() => read(searchReal)?.symbols?.some((x) => x.name === "login" && /otp/.test(x.after || "")), "the new signature to reach search's hook data");
    const again = hook("pre-edit.sh", { session_id: "x1", cwd: search, hook_event_name: "PreToolUse", tool_name: "Write",
      tool_input: { file_path: join(search, "src/checkout.py"), content: "user = login(a, b)\n" } });
    assert(/otp=None/.test(again?.additionalContext || ""), "a second signature change to the same function is reported again in the same session");
    assert(/login/.test(hook("session-start.sh", { hook_event_name: "SessionStart", cwd: search })?.additionalContext || ""), "the session briefing names the re-signed function");

    // One MCP server for several agents (Cursor starts it once, in the main
    // checkout): an absolute path tells it which agent is asking.
    const mcp = spawn(process.execPath, [join(ROOT, "bin/ahead.js"), "mcp", "--cwd", repo], { env: { ...env, PORT: "4107" }, stdio: ["pipe", "pipe", "ignore"] });
    try {
      const replies = new Map();
      let buf = "";
      mcp.stdout.on("data", (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          try { const m = JSON.parse(buf.slice(0, i)); if (m.id !== undefined) replies.set(m.id, m); } catch {}
          buf = buf.slice(i + 1);
        }
      });
      const rpc = async (id, method, params) => {
        mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
        await until(() => replies.has(id), "MCP reply " + id);
        return replies.get(id);
      };
      await rpc(1, "initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1" } });
      mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
      const r = JSON.parse((await rpc(2, "tools/call", { name: "check_files", arguments: { files: [join(search, "src/auth.py")] } })).result.content[0].text);
      assert(r.me === "feature/search" && r.results[0].status === "in use" && r.results[0].others.some((o) => o.who === "billing"), "MCP: an absolute path in another worktree is answered for that worktree's agent");
      const own = JSON.parse((await rpc(3, "tools/call", { name: "check_files", arguments: { files: [join(billing, "src/billing.py")] } })).result.content[0].text);
      assert(own.me === "billing" && own.results[0].status === "clear", "MCP: an agent is never told its own file is in use");
    } finally {
      mcp.kill();
    }

    writeFileSync(join(search, "src/auth.py"), auth.replace("def login(user, password):", "def login(user, password, remember=False):"));
    await until(() => snap?.conflicts?.some((c) => c.file === "src/auth.py" && c.level === "hard"), "the hard conflict to appear");
    assert(!snap.tasks.some((t) => (t.key || "").startsWith("advice:branch:")), "agent mode gives no 'different branch' advice");
    await until(() => out.includes("src/auth.py") && out.includes("overlapping lines"), "the terminal to report the collision");
    assert(true, "ahead up prints the collision in the terminal");

    // An agent that commits as it goes stays visible until its branch is merged.
    const inBilling = (...a) => execFileSync("git", a, { cwd: billing, encoding: "utf8" });
    inBilling("add", "-A");
    inBilling("commit", "-qm", "billing: strict login");
    await sleep(1500); // several git polls: the commit is seen
    const billingNow = () => snap.devs.find((d) => d.username === "billing");
    assert(billingNow().changes.some((c) => c.file === "src/auth.py") && snap.conflicts.some((c) => c.file === "src/auth.py" && c.level === "hard"),
      "an agent's committed work stays visible, and still collides, until it is merged");
    git("merge", "-q", "--no-edit", "worktree-billing");
    await until(() => billingNow().changes.length === 0, "billing's work to leave once merged", 8000);
    assert(!snap.conflicts.some((c) => c.between.includes("billing")), "once its branch is merged into the main checkout, an agent's work is no longer in progress");

    // billing's login() change is now on main, and the search agent is still
    // changing login() from the old version: main has moved under it.
    await until(() => snap.drift?.some((d) => d.username === "feature/search" && d.file === "src/auth.py" && d.level === "hard"), "search to be behind main", 8000);
    assert(true, "an agent whose lines have since changed on the main branch is reported behind main");
    await until(() => snap.tasks.some((t) => t.key === "advice:drift:feature/search" && t.promptFor === "feature/search"), "the rebase note", 8000);
    assert(true, "the advisor writes a rebase note for that agent");
    await until(() => read(searchReal)?.drift?.some((d) => d.file === "src/auth.py"), "search's mirror to know", 5000);
    const behindAsk = hook("pre-edit.sh", editAuth("def login(user, password, remember=False):", "d1"));
    assert(behindAsk?.permissionDecision === "ask" && /main branch changed src\/auth\.py/.test(behindAsk.permissionDecisionReason) && /strict=False/.test(behindAsk.additionalContext),
      "editing lines that changed on the main branch asks, and shows what landed");
    assert(/main branch has 1 new commit/.test(hook("session-start.sh", { hook_event_name: "SessionStart", cwd: search })?.additionalContext || ""),
      "a new session is told the main branch moved under it");
    await until(() => /is behind main/.test(out), "the terminal to report it", 5000);
    assert(true, "ahead up prints that an agent is behind main");
    // MCP: for agents without hooks (Codex, Copilot...), the same answer.
    const mcpAsk = async (tool, args) => {
      const p = spawn(process.execPath, [join(ROOT, "bin/ahead.js"), "mcp", "--cwd", search], { env: { ...env, PORT: "4107" }, stdio: ["pipe", "pipe", "ignore"] });
      const replies = new Map();
      let buf = "";
      p.stdout.on("data", (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          try { const m = JSON.parse(buf.slice(0, i)); if (m.id !== undefined) replies.set(m.id, m); } catch {}
          buf = buf.slice(i + 1);
        }
      });
      const rpc = async (id, method, params) => {
        p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
        await until(() => replies.has(id), "MCP reply " + id);
        return replies.get(id);
      };
      try {
        await rpc(1, "initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1" } });
        p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
        return JSON.parse((await rpc(2, "tools/call", { name: tool, arguments: args })).result.content[0].text);
      } finally { p.kill(); }
    };
    const checked = await mcpAsk("check_files", { files: ["src/auth.py"] });
    assert(checked.results[0].status === "check" && checked.results[0].changedOnMain?.commits === 1, "MCP check_files says a file changed on the main branch since the branch started");
    const conflictsNow = await mcpAsk("current_conflicts", {});
    assert(conflictsNow.behindMain.some((d) => d.username === "feature/search" && d.file === "src/auth.py"), "MCP current_conflicts lists agents behind main");

    // A session that starts in a worktree created a moment ago, as the VS Code
    // Agents window does: the briefing comes from another worktree's mirror
    // when this one has none yet. (billing is merged by now; search is still at work.)
    const fresh = join(base, "shop.worktrees", "fresh");
    git("worktree", "add", "-q", fresh, "-b", "agents/fresh");
    const { siblingState, agentsBriefing } = await import("../hooks/session-start.js");
    assert(/`feature\/search`/.test(agentsBriefing(siblingState(fresh), fresh) || ""), "a worktree with no mirror yet is briefed from another worktree of the same repository");
    const freshBrief = execFileSync("bash", [join(ROOT, "hooks", "copilot", "session-start.sh")], { cwd: fresh, input: JSON.stringify({ sessionId: "f1", cwd: fresh, source: "new" }), env: { ...env, PWD: fresh }, encoding: "utf8" });
    assert(/`feature\/search`/.test(JSON.parse(freshBrief || "{}").additionalContext || ""), "Copilot: a session in a brand-new worktree starts knowing what the other agents are changing");
    await until(() => /\+ fresh/.test(out), "the Agents window worktree to be picked up");
    assert(true, "an Agents window worktree (<repo>.worktrees/<task>) is named after its folder");

    // A new worktree appears while running, and is picked up.
    git("worktree", "add", "-q", ".claude/worktrees/docs", "-b", "worktree-docs");
    await until(() => /\+ docs/.test(out), "the new worktree to be picked up");
    assert(true, "a worktree created while ahead up runs is picked up automatically");

    viewer.close();

    // Stopping `ahead up` must silence the hooks: what the mirror says is no
    // longer current. (It used to keep warning, and asking, from stale data.)
    up.kill("SIGINT");
    await until(() => read(searchReal) === null, "the mirror to be cleared when ahead up stops", 5000);
    assert(hook("pre-edit.sh", editAuth("def login(user, password):", "s9")) === null, "after ahead up stops, the hooks say nothing");
  } finally {
    up.kill("SIGINT");
    await sleep(800);
    rmSync(base, { recursive: true, force: true });
  }
}

async function statusCase() {
  // `ahead status`: the same picture as ahead up, once, with nothing running.
  const base = mkdtempSync(join(tmpdir(), "ahead-status-"));
  const repo = join(base, "shop");
  mkdirSync(join(repo, "src"), { recursive: true });
  const git = gitRepo(repo);
  const auth = "def login(user, password):\n    return check(user, password)\n\n\ndef logout(user):\n    pass\n";
  writeFileSync(join(repo, "src/auth.py"), auth);
  writeFileSync(join(repo, ".gitignore"), ".claude/worktrees/\n");
  git("add", "-A");
  git("commit", "-qm", "init");
  git("worktree", "add", "-q", ".claude/worktrees/sso", "-b", "worktree-sso");
  git("worktree", "add", "-q", ".claude/worktrees/rate", "-b", "worktree-rate");
  const ahead = (...a) => spawnSync(process.execPath, [join(ROOT, "bin/ahead.js"), ...a], { cwd: repo, encoding: "utf8" });
  try {
    const clean = ahead("status");
    assert(clean.status === 0 && /No collisions/.test(clean.stdout), "ahead status on a clean repository: no collisions, exit 0");
    writeFileSync(join(repo, ".claude/worktrees/sso/src/auth.py"), auth.replace("def login(user, password):", "def login(token):"));
    writeFileSync(join(repo, ".claude/worktrees/rate/src/auth.py"), auth.replace("def login(user, password):", "def login(user, password, ip):"));
    const hard = ahead("status");
    assert(hard.status === 1 && /src\/auth\.py\s+rate ↔ sso\s+overlapping lines/.test(hard.stdout), "ahead status reports an overlap and exits 1, without ahead up running");
    const json = JSON.parse(ahead("status", "--json").stdout);
    assert(json.hard === true && json.conflicts[0].level === "hard" && json.worktrees.length === 3 && !JSON.stringify(json).includes("check(user"),
      "ahead status --json gives the same verdict with line ranges, and no diff text");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

async function main() {
  await privacyCase();
  await untrackedCase();
  await accessCase();
  await worktreeNamingCase();
  await guardLogicCase();
  await initCase();
  await statusCase();
  await aheadUpCase();
  console.log(`\n✓ agent mode: ${passed} checks passed`);
  process.exit(0);
}

main().catch((e) => {
  if (!(e instanceof CheckFailed)) console.error(e.stack || e.message);
  process.exit(1);
});
