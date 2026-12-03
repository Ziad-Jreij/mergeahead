// Dashboard edge cases, in a real browser.
//
//   npm run test:dashboard          (needs Chrome or Chromium; CHROME=/path to pick one)
//
// Starts real servers, connects scripted agents over the real socket protocol,
// and drives dashboard/index.html in headless Chrome through the DevTools
// protocol. Every case also fails on any uncaught page error or console.error.
// Not part of `npm test`, which must run without a browser.
//
// DASH_OUT=/some/dir also saves a screenshot of every case there, for review.

import { spawn, execFileSync } from "child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { io } from "socket.io-client";

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const TMP = mkdtempSync(join(tmpdir(), "ahead-dash-"));
const OUT = process.env.DASH_OUT || null;
if (OUT) mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- browser
function findChrome() {
  const names = [process.env.CHROME, "google-chrome", "google-chrome-stable", "chromium", "chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].filter(Boolean);
  for (const n of names) {
    try {
      if (n.startsWith("/")) { if (existsSync(n)) return n; continue; }
      return execFileSync("which", [n], { encoding: "utf8" }).trim();
    } catch {}
  }
  return null;
}

class Page {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.handlers = new Map();
    this.errors = [];
    this.dialogs = [];
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(typeof ev.data === "string" ? ev.data : ev.data.toString());
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
      } else if (msg.method) {
        (this.handlers.get(msg.method) || []).forEach((h) => h(msg.params));
      }
    });
    this.on("Runtime.exceptionThrown", (p) => this.errors.push("exception: " + (p.exceptionDetails.exception?.description || p.exceptionDetails.text)));
    this.on("Runtime.consoleAPICalled", (p) => {
      if (p.type === "error") this.errors.push("console.error: " + p.args.map((a) => a.value ?? a.description).join(" "));
    });
    // A blocking alert() would freeze the page; record it and dismiss it.
    this.on("Page.javascriptDialogOpening", (p) => {
      this.dialogs.push(p.message);
      this.send("Page.handleJavaScriptDialog", { accept: true });
    });
  }
  on(method, fn) { (this.handlers.get(method) || this.handlers.set(method, []).get(method)).push(fn); }
  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }
  async init() {
    await this.send("Page.enable");
    await this.send("Runtime.enable");
    await this.viewport(1440, 900);
  }
  async viewport(width, height) {
    await this.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  }
  async goto(url, { ready = true } = {}) {
    const loaded = new Promise((r) => this.on("Page.loadEventFired", r));
    await this.send("Page.navigate", { url });
    await loaded;
    if (ready) await this.waitFor("typeof latest !== 'undefined' && latest !== null", 5000, "first snapshot");
  }
  async eval(expression) {
    const r = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error("eval failed: " + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  }
  async waitFor(expression, ms = 4000, what = expression) {
    const end = Date.now() + ms;
    let last;
    while (Date.now() < end) {
      try { last = await this.eval(expression); if (last) return last; } catch (e) { last = e.message; }
      await sleep(40);
    }
    throw new Error(`timed out waiting for ${what}`);
  }
  async click(selector) {
    const ok = await this.eval(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return false; e.click(); return true; })()`);
    if (!ok) throw new Error(`no element ${selector}`);
  }
  async mouse(type, x, y) {
    await this.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1, buttons: type === "mouseReleased" ? 0 : 1 });
  }
  async type(text) { await this.send("Input.insertText", { text }); }
  async key(key) {
    const code = key === "Enter" ? 13 : key === "Escape" ? 27 : 0;
    await this.send("Input.dispatchKeyEvent", { type: "keyDown", key, windowsVirtualKeyCode: code, text: key === "Enter" ? "\r" : undefined });
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", key, windowsVirtualKeyCode: code });
  }
  async shot(name) {
    const { data } = await this.send("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(OUT, name + ".png"), Buffer.from(data, "base64"));
  }
}

async function launchBrowser() {
  const chrome = findChrome();
  if (!chrome) { console.error("No Chrome/Chromium found; set CHROME=/path/to/chrome"); process.exit(2); }
  // Port 0: Chrome picks a free port and prints where it listens on stderr
  // ("DevTools listening on ws://127.0.0.1:PORT/..."), so there is no port to
  // guess or race. CI machines start Chrome slowly, hence the long wait, and
  // Chrome's own output is shown if it still fails.
  const proc = spawn(chrome, ["--headless=new", "--disable-gpu", "--no-sandbox", "--disable-dev-shm-usage",
    "--no-first-run", "--no-default-browser-check", "--hide-scrollbars", "--force-prefers-reduced-motion",
    "--remote-debugging-port=0", `--user-data-dir=${join(TMP, "chrome")}`, "about:blank"],
    { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  proc.stderr.on("data", (d) => (stderr += d));
  let target;
  for (let i = 0; i < 300 && !target && proc.exitCode === null; i++) {
    await sleep(100);
    const port = stderr.match(/DevTools listening on ws:\/\/[^:]+:(\d+)\//)?.[1];
    if (!port) continue;
    try { target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === "page"); } catch {}
  }
  if (!target) {
    proc.kill();
    throw new Error(`Chrome did not start (${chrome}, exit ${proc.exitCode}). Its output:\n${stderr.trim().split("\n").slice(-15).join("\n")}`);
  }
  const WS = globalThis.WebSocket || (await import("ws")).default;
  const ws = new WS(target.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener("open", r));
  const page = new Page(ws);
  await page.init();
  // Wait for Chrome to exit, or it keeps writing its profile into the temp dir
  // after we delete it.
  return { page, close: () => { ws.close(); return stopProc(proc); } };
}

// ---------------------------------------------------------------- server and agents
async function startServer(port, env = {}) {
  const child = spawn(process.execPath, [join(ROOT, "server/index.js")], {
    env: { ...process.env, PORT: String(port), ANTHROPIC_API_KEY: "", AHEAD_TOKEN: "",
      AHEAD_STATE_FILE: join(TMP, `state-${port}.json`), AHEAD_CACHE_DIR: join(TMP, "cache"), ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  for (let i = 0; i < 100; i++) {
    await sleep(100);
    try { if ((await fetch(`http://127.0.0.1:${port}/healthz`)).ok) return { child, log: () => log, stop: () => stopProc(child) }; } catch {}
  }
  throw new Error("server did not start:\n" + log);
}
function stopProc(child) {
  return new Promise((r) => { if (child.exitCode !== null) return r(); child.once("exit", r); child.kill("SIGTERM"); });
}

// A scripted participant speaking the connector protocol. Re-joins and re-sends
// on reconnect, as the real connector does.
async function agent(port, room, name, meta = {}) {
  const s = io(`http://127.0.0.1:${port}`, { transports: ["websocket"], forceNew: true, reconnectionDelay: 200 });
  let current = null;
  s.on("connect", () => {
    s.emit("join", { repoId: room, username: name, asConnector: true, token: meta.token,
      branch: "branch" in meta ? meta.branch : `worktree-${name}`, remote: meta.remote ?? null, base: meta.base ?? null });
    if (current) s.emit("changes", { changes: current });
  });
  await new Promise((r, j) => { s.once("connect", r); setTimeout(() => j(new Error("agent connect timeout")), 4000); });
  await sleep(30);
  return {
    socket: s,
    send(changes) { current = changes; s.emit("changes", { changes }); },
    close() { s.close(); },
  };
}

const hunk = (s, e) => ({ start: s, end: e, oldStart: s, oldCount: e - s + 1, newCount: e - s + 1 });
const patchFor = (file, lines) =>
  `diff --git a/${file} b/${file}\nindex 111..222 100644\n--- a/${file}\n+++ b/${file}\n@@ -1,${lines.length} +1,${lines.length} @@\n` +
  lines.map((l) => "+" + l).join("\n");
function ch(file, ranges = [[1, 3]], extra = {}) {
  return { file, hunks: ranges.map(([s, e]) => hunk(s, e)), summary: `${ranges.length} hunk(s) changed`,
    patch: patchFor(file, ["changed line in " + file]), ...extra };
}

// ---------------------------------------------------------------- the cases
const results = [];
let page;
async function kase(id, title, fn) {
  const before = page.errors.length;
  const dialogsBefore = page.dialogs.length;
  let ok = true, note = "";
  try {
    note = (await fn()) || "";
    const errs = page.errors.slice(before);
    if (errs.length) throw new Error(errs.join(" | "));
    if (page.dialogs.length > dialogsBefore) throw new Error("blocking alert(): " + page.dialogs.slice(dialogsBefore).join(" | "));
  } catch (e) {
    ok = false;
    note = e.message.split("\n")[0];
  }
  if (OUT) try { await page.shot(id); } catch {}
  results.push({ id, title, ok, note });
  console.log(`${ok ? "✓" : "✗"} ${id} ${title}${note ? `  — ${note}` : ""}`);
}
function check(cond, msg) { if (!cond) throw new Error(msg); }
const text = (sel) => `(document.querySelector(${JSON.stringify(sel)})?.textContent ?? null)`;
const count = (sel) => `document.querySelectorAll(${JSON.stringify(sel)}).length`;
const visible = (sel) => `(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return false; const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).display !== "none" && getComputedStyle(e).visibility !== "hidden"; })()`;
const noHorizontalOverflow = `document.documentElement.scrollWidth <= innerWidth + 1`;
// Every wire starts at a person's right edge and ends at a file's left edge.
const wiresAligned = `(() => {
  const box = document.getElementById("graph").getBoundingClientRect();
  const people = [...document.querySelectorAll("#people .node-person")].map((e) => e.getBoundingClientRect());
  const files = [...document.querySelectorAll("#files .node-file")].map((e) => e.getBoundingClientRect());
  const paths = [...document.querySelectorAll("#wires path")];
  if (!paths.length) return "no wires";
  for (const p of paths) {
    const m = p.getAttribute("d").match(/M ([\\d.-]+) ([\\d.-]+) C .* ([\\d.-]+) ([\\d.-]+)$/s);
    const [x1, y1, x2, y2] = m.slice(1).map(Number);
    const fromPerson = people.some((r) => Math.abs(r.right - box.left - x1) < 2 && y1 >= r.top - box.top && y1 <= r.bottom - box.top);
    const toFile = files.some((r) => Math.abs(r.left - box.left - x2) < 2 && y2 >= r.top - box.top && y2 <= r.bottom - box.top);
    if (!fromPerson || !toFile) return "misaligned wire " + p.getAttribute("d").slice(0, 60);
  }
  return true;
})()`;

async function main() {
  const browser = await launchBrowser();
  page = browser.page;
  const A = 4180; // agent mode
  const T = 4181; // team mode with a token
  const U = 4182; // a real `ahead up`
  let srv = await startServer(A, { AHEAD_MODE: "agents" });
  const url = (room, extra = "") => `http://127.0.0.1:${A}/?repo=${encodeURIComponent(room)}${extra}`;
  // Team mode, for what only teams have: claiming, "Mine", chat.
  const TM = 4184;
  const tsrv = await startServer(TM, { AHEAD_MODE: "" });
  const turl = (room, extra = "") => `http://127.0.0.1:${TM}/?repo=${encodeURIComponent(room)}${extra}`;
  const topen = [];
  // One branch for everyone: different branches are a team-mode advisory of their own.
  const tmk = async (room, name, meta = {}) => { const a = await agent(TM, room, name, { branch: "main", ...meta }); topen.push(a); return a; };
  const open = [];
  const mk = async (room, name, meta) => { const a = await agent(A, room, name, meta); open.push(a); return a; };
  const closeAll = () => { while (open.length) open.pop().close(); };

  // ---- A. connecting
  await kase("A1", "a room with no agents shows the agent-mode empty state", async () => {
    await page.goto(url("empty-room"));
    check((await page.eval(text("#people .empty"))).includes("No worktrees yet"), "no empty state for agents");
    check((await page.eval(text("#files .empty"))).includes("No work in progress"), "no empty state for files");
    check((await page.eval(text("#spread"))) === "0 agents", "spread: " + (await page.eval(text("#spread"))));
  });

  await kase("A2", "the bare URL (no ?repo=) opens the only running room", async () => {
    const r = await (await fetch(`http://127.0.0.1:${A}/healthz`)).json();
    for (const room of r.rooms) if (room.repoId !== "solo") {} // rooms are only made by joins
    // Start a fresh server so exactly one room exists, as with `ahead up`.
    await srv.stop();
    srv = await startServer(A, { AHEAD_MODE: "agents" });
    const a = await mk("solo", "billing");
    a.send([ch("src/a.py")]);
    await page.goto(`http://127.0.0.1:${A}/`, { ready: false });
    await page.waitFor(`document.querySelectorAll("#people .node-person").length === 1`, 4000, "the solo room's agent to show");
    check((await page.eval(text("#repo"))) === "solo", "header shows " + (await page.eval(text("#repo"))));
  });

  await kase("A3", "an unknown ?repo= says so and links to the rooms that exist", async () => {
    await page.goto(url("typo-room"));
    const t = await page.eval(text("#people .empty"));
    check(/solo/.test(await page.eval(`document.querySelector("#people .empty")?.innerHTML || ""`)), "no link to the existing room: " + t);
  });

  await kase("A4", "server stops: the page says it is disconnected and the data may be stale", async () => {
    await page.goto(url("solo"));
    await srv.stop();
    await page.waitFor(`document.getElementById("dot").classList.contains("off")`, 3000, "dot to go off");
    await page.waitFor(visible("#connNotice"), 3000, "a visible disconnected notice");
  });

  await kase("A5", "server comes back: the page reconnects, the notice clears, agents return", async () => {
    srv = await startServer(A, { AHEAD_MODE: "agents" });
    await page.waitFor(`!document.getElementById("dot").classList.contains("off")`, 8000, "reconnect");
    await page.waitFor(`!(${visible("#connNotice")})`, 3000, "notice to clear");
    await page.waitFor(`document.querySelectorAll("#people .node-person").length === 1`, 5000, "agent to re-join");
  });

  // ---- B. small states
  await kase("B1", "agents with no changes: 'clean', file empty state, singular/plural", async () => {
    await mk("b1", "sso"); await mk("b1", "billing");
    await page.goto(url("b1"));
    await page.waitFor(`document.querySelectorAll("#people .node-person").length === 2`);
    check((await page.eval(`[...document.querySelectorAll(".p-count")].every((e) => e.textContent === "clean")`)), "not clean");
    check((await page.eval(text("#spread"))) === "2 agents · no collisions", "spread: " + (await page.eval(text("#spread"))));
    check((await page.eval(text("#count"))) === "0", "count");
    closeAll();
  });

  await kase("B2", "one agent, one file: '1 agent', '1 file', no flag, no wires error", async () => {
    const a = await mk("b2", "sso");
    a.send([ch("src/a.py")]);
    await page.goto(url("b2"));
    await page.waitFor(`document.querySelectorAll("#files .node-file").length === 1`);
    check((await page.eval(text("#spread"))) === "1 agent", "spread: " + (await page.eval(text("#spread"))));
    check((await page.eval(text(".p-count"))) === "1 file", "count text");
    check((await page.eval(text(".f-flag"))) === "", "unexpected flag");
    check((await page.eval(wiresAligned)) === true, "wires");
    closeAll();
  });

  // ---- C. data extremes
  await kase("C1", "30 agents x 5 files renders fast, no long tasks, wires line up", async () => {
    const agents = [];
    for (let i = 0; i < 30; i++) agents.push(await mk("c1", `agent-${String(i).padStart(2, "0")}`));
    await page.goto(url("c1"));
    await page.eval(`window.__long = 0; new PerformanceObserver((l) => l.getEntries().forEach((e) => { if (e.duration > 300) window.__long++; })).observe({ entryTypes: ["longtask"] })`);
    const t0 = Date.now();
    agents.forEach((a, i) => a.send([0, 1, 2, 3, 4].map((k) => ch(`src/mod${(i + k) % 40}/file${k}.py`, [[k * 10 + 1, k * 10 + 5]]))));
    await page.waitFor(`document.querySelectorAll("#people .p-count").length === 30 && [...document.querySelectorAll(".p-count")].every((e) => e.textContent === "5 files")`, 8000, "all agents reported");
    const ms = Date.now() - t0;
    check((await page.eval("window.__long")) === 0, "long tasks: " + (await page.eval("window.__long")));
    check((await page.eval(wiresAligned)) === true, "wires");
    return `${await page.eval(count("#files .node-file"))} files, ${await page.eval(count("#wires path"))} wires, settled in ${ms} ms`;
  });
  closeAll();

  await kase("C2", "a 250-character path and an 80-character agent name don't break the layout", async () => {
    const long = "src/" + Array.from({ length: 12 }, (_, i) => `very_long_directory_name_${i}`).join("/") + "/file.py";
    const a = await mk("c2", "an-agent-with-a-really-long-name-that-goes-on-and-on-and-on-for-eighty-chars-x");
    a.send([ch(long)]);
    await page.goto(url("c2"));
    await page.waitFor(`document.querySelectorAll("#files .node-file").length === 1`);
    check(await page.eval(noHorizontalOverflow), "page scrolls sideways");
    check(await page.eval(`(() => { const f = document.querySelector("#files .node-file").getBoundingClientRect(); return f.right <= innerWidth; })()`), "file card overflows");
    check(await page.eval(`(() => { const p = document.querySelector("#people .node-person"); return p.scrollWidth <= p.clientWidth + 1; })()`), "agent card overflows");
    check((await page.eval(`document.querySelector(".f-path").title`)) === long, "full path not in tooltip");
    closeAll();
  });

  await kase("C3", "emoji, accents, CJK and spaces in names and paths render as text", async () => {
    const a = await mk("c3", "🚀rocket");
    const b = await mk("c3", "zoë");
    a.send([ch("src/my file.py"), ch("src/ünïcödé/文件.py")]);
    b.send([ch("docs/naïve café.md")]);
    await page.goto(url("c3"));
    await page.waitFor(`document.querySelectorAll("#files .node-file").length === 3`);
    const paths = await page.eval(`[...document.querySelectorAll(".f-path")].map((e) => e.textContent).sort()`);
    check(JSON.stringify(paths) === JSON.stringify(["docs/naïve café.md", "src/my file.py", "src/ünïcödé/文件.py"].sort()), "paths: " + paths);
    const av = await page.eval(`[...document.querySelectorAll("#people .av")].map((e) => e.textContent)`);
    check(av.every((s) => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:[^\uD800-\uDBFF]|^)[\uDC00-\uDFFF]/.test(s)), "an avatar shows half an emoji: " + JSON.stringify(av));
    closeAll();
  });

  await kase("C4", "HTML in every field is shown as text, never run (names, branch, paths, diff, chat, URL)", async () => {
    const x = `<img src=x onerror="window.__pwned=1">`;
    const a = await mk("c4", "evil" + x, { branch: "b" + x, remote: "git@github.com:o/r" + x + ".git" });
    const b = await mk("c4", "other");
    a.send([ch("src/" + x + ".py", [[1, 3]], { summary: "s" + x, patch: patchFor("f", ["<script>window.__pwned=2</script>", x]) })]);
    b.send([ch("src/" + x + ".py", [[2, 4]])]);
    await page.goto(url("c4", "&me=" + encodeURIComponent("me" + x)));
    await page.waitFor(`document.querySelectorAll("#files .node-file.hard").length === 1`);
    await page.click("#files .node-file");
    await page.waitFor(visible("#diffPanel.open"));
    await page.click("#people .node-person");              // focus hint renders the name
    a.socket.emit("chat", { username: "evil" + x, text: "hi " + x });
    await page.waitFor(`latest.chat.length === 1`);
    await page.click("#fab");
    await sleep(300);
    check((await page.eval("window.__pwned")) === undefined, "payload ran");
    check((await page.eval(count("body img, body script:not([src])"))) <= 1, "markup was injected"); // the one inline <script> is the app
    check((await page.eval(`document.body.textContent.includes("<img src=x")`)), "payload not shown as text");
    await page.key("Escape");
    closeAll();
  });

  await kase("C5", "one agent touching 300 files at the connector's 6,000-char diff cap (~2 MB) still shows up", async () => {
    // The connector caps each file's patch at 6,000 chars (connector/gitDiff.js);
    // a formatter run or a codebase-wide rename touches hundreds of files at once.
    const body = Array.from({ length: 150 }, (_, i) => `value_${i} = compute(${i})  # ${"x".repeat(12)}`);
    const a = await mk("c5", "formatter");
    a.send(Array.from({ length: 300 }, (_, i) => ch(`src/pkg${i % 20}/mod${i}.py`, [[1, 150]], { patch: patchFor(`src/pkg${i % 20}/mod${i}.py`, body).slice(0, 6000) })));
    await page.goto(url("c5"));
    await page.waitFor(`document.querySelectorAll("#files .node-file").length === 300`, 8000, "all 300 files");
    const ms = await page.eval(`(() => { const t = performance.now(); document.querySelector("#files .node-file").click(); return performance.now() - t; })()`);
    check(ms < 300, `opening a diff took ${Math.round(ms)} ms`);
    return `diff opened in ${Math.round(ms)} ms`;
  });

  await kase("C6", "an open diff keeps its scroll position when other agents' work updates", async () => {
    const b = await mk("c5", "other");
    await page.eval(`document.getElementById("diffBody").scrollTop = 1000`);
    const top0 = await page.eval(`document.getElementById("diffBody").scrollTop`);
    check(top0 > 500, "diff too short to scroll: " + top0);
    b.send([ch("src/elsewhere.py")]);
    await page.waitFor(`document.querySelectorAll("#files .node-file").length === 301`);
    await sleep(200);
    const top = await page.eval(`document.getElementById("diffBody").scrollTop`);
    check(Math.abs(top - top0) < 5, `scroll jumped from ${top0} to ${top}`);
    await page.key("Escape");
    closeAll();
  });

  await kase("C7", "binary, deleted, renamed, new, private and patch-less files each read sensibly", async () => {
    const a = await mk("c7", "mixed");
    a.send([
      ch("img/logo.png", [[1, 1]], { patch: "diff --git a/img/logo.png b/img/logo.png\nindex 1..2 100644\nBinary files a/img/logo.png and b/img/logo.png differ" }),
      ch("src/old.py", [[1, 3]], { patch: "diff --git a/src/old.py b/src/old.py\ndeleted file mode 100644\nindex 1..0\n--- a/src/old.py\n+++ /dev/null\n@@ -1,3 +0,0 @@\n-a\n-b\n-c" }),
      ch("src/renamed.py", [[1, 1]], { patch: "diff --git a/src/before.py b/src/renamed.py\nsimilarity index 90%\nrename from src/before.py\nrename to src/renamed.py\n@@ -1 +1 @@\n-x\n+y" }),
      ch("src/new.py", [[1, 2]], { untracked: true, patch: "diff --git a/src/new.py b/src/new.py\nnew file mode 100644\n--- /dev/null\n+++ b/src/new.py\n@@ -0,0 +1,2 @@\n+a\n+b" }),
      { file: ".env", hunks: [hunk(1, 2)], summary: "1 hunk(s) changed", private: true },
      ch("src/nopatch.py", [[1, 1]], { patch: undefined }),
      { file: "src/modeonly.sh", hunks: [], summary: "mode change", patch: "diff --git a/src/modeonly.sh b/src/modeonly.sh\nold mode 100644\nnew mode 100755" },
    ]);
    await page.goto(url("c7"));
    await page.waitFor(`document.querySelectorAll("#files .node-file").length === 7`);
    const read = async (file) => {
      await page.eval(`openDiff(${JSON.stringify(file)})`);
      return page.eval(`document.getElementById("diffBody").innerText`);
    };
    const bin = await read("img/logo.png");
    check(/Binary/.test(bin), "binary: " + bin);
    check(/private|not shared/i.test(await read(".env")), "private file message missing");
    check(/No diff text/.test(await read("src/nopatch.py")), "patch-less message missing");
    for (const f of ["src/old.py", "src/renamed.py", "src/new.py", "src/modeonly.sh"]) {
      const t = await read(f);
      check(!/undefined|null|NaN/.test(t), `${f} shows undefined/null: ${t}`);
    }
    check(!/undefined|null|NaN/.test(await page.eval(`document.getElementById("files").innerText`)), "file list shows undefined");
    await page.key("Escape");
    closeAll();
  });

  await kase("C8", "a detached HEAD (no branch) reads 'detached', not null", async () => {
    const a = await mk("c8", "bisect", { branch: null });
    a.send([ch("src/a.py")]);
    await page.goto(url("c8"));
    await page.waitFor(`document.querySelectorAll("#people .node-person").length === 1`);
    check((await page.eval(text(".p-sub"))).startsWith("detached"), "sub: " + (await page.eval(text(".p-sub"))));
    check(!/null|undefined/.test(await page.eval(`document.querySelector("header").innerText`)), "header shows null");
    closeAll();
  });

  // ---- D. collisions and the advisor
  await kase("D1", "three agents in one file (hard + soft): one red card, '⚠ 3', three red/amber wires", async () => {
    const a = await mk("d1", "sso"), b = await mk("d1", "ratelimit"), c = await mk("d1", "discounts");
    a.send([ch("src/auth.py", [[5, 13]])]);
    b.send([ch("src/auth.py", [[8, 10]]), ch("src/api.py", [[1, 5]])]);
    c.send([ch("src/auth.py", [[40, 45]]), ch("src/api.py", [[30, 35]])]);
    await page.goto(url("d1"));
    await page.waitFor(`document.querySelectorAll("#files .node-file.hard").length === 1 && document.querySelectorAll("#files .node-file.soft").length === 1`);
    check((await page.eval(`document.querySelector("#files .node-file.hard .f-flag").textContent`)) === "Overlapping lines", "hard flag");
    check((await page.eval(`document.querySelectorAll("#files .node-file.hard .f-who .who").length`)) === 3, "all three agents named on the card");
    check(/^\(1\) /.test(await page.eval("document.title")), "the tab title counts the overlapping file: " + (await page.eval("document.title")));
    check((await page.eval(`document.querySelector("#files .node-file").classList.contains("hard")`)), "hard file is not first");
    check((await page.eval(wiresAligned)) === true, "wires");
  });

  await kase("D2", "while collisions exist the advisor never says 'Nothing to reconcile'", async () => {
    await page.goto(url("d1"));
    const t = await page.eval(text("#recs"));
    check(!/Nothing to reconcile/.test(t), "dock says: " + t.trim());
    await page.waitFor(`document.querySelectorAll("#recs .rec").length >= 2`, 25000, "advisor cards");
  });

  await kase("D3", "agent mode: each card offers the prompt for the agent it was written for, no team workflow", async () => {
    await page.goto(url("d1"));
    await page.waitFor(`document.querySelectorAll("#recs .rec").length >= 2`, 25000);
    const labels = await page.eval(`[...document.querySelectorAll("#recs .rec .acts button")].map((b) => b.textContent)`);
    check(labels.length >= 2 && labels.every((l) => /^Copy prompt for \w/.test(l)), "buttons: " + JSON.stringify(labels));
    check(!(await page.eval(visible('.fchip[data-f="mine"]'))), "the team-only 'Mine' filter is shown");
    check(!(await page.eval(visible("#fab"))), "the team chat button is shown in agent mode");
    const titles = await page.eval(`[...document.querySelectorAll("#recs .rec-title")].map((e) => e.textContent)`);
    check(titles.every((t) => !/ with \w+$/.test(t)), "a title is written from one side: " + JSON.stringify(titles));
  });

  await kase("D3b", "team mode: claim -> start -> done as ?me=alice; filters show the right cards", async () => {
    const a = await tmk("d3", "sso"), b = await tmk("d3", "ratelimit"), c = await tmk("d3", "discounts");
    a.send([ch("src/auth.py", [[5, 13]])]);
    b.send([ch("src/auth.py", [[8, 10]]), ch("src/api.py", [[1, 5]])]);
    c.send([ch("src/api.py", [[30, 35]])]);
    await page.goto(turl("d3", "&me=alice"));
    await page.waitFor(`document.querySelectorAll("#recs .rec").length >= 2`, 25000);
    await page.click('#recs .rec button[data-act="claim"]');
    await page.waitFor(`[...document.querySelectorAll("#recs .owned")].some((e) => e.style.display !== "none" && e.textContent.includes("alice is handling this · claimed"))`);
    await page.click('#recs .rec button[data-act="resolving"]');
    await page.waitFor(`[...document.querySelectorAll("#recs .owned")].some((e) => e.textContent.includes("· resolving"))`);
    await page.click('.fchip[data-f="mine"]');
    check((await page.eval(count("#recs .rec"))) === 1, "Mine shows " + (await page.eval(count("#recs .rec"))));
    await page.click('.fchip[data-f="advice"]');
    check(/Nothing matches this filter/.test(await page.eval(text("#recs"))), "empty filter message");
    await page.click('.fchip[data-f="all"]');
    const before = await page.eval(count("#recs .rec"));
    await page.click('#recs .rec button[data-act="done"]');
    await page.waitFor(`document.querySelectorAll("#recs .rec").length === ${before - 1}`);
  });

  await kase("D4", "team mode: someone else's claim shows live, without a Claim button", async () => {
    await page.goto(turl("d3", "&me=alice"));
    const s = io(`http://127.0.0.1:${TM}`, { transports: ["websocket"], forceNew: true });
    await new Promise((r) => s.once("connect", r));
    s.emit("join", { repoId: "d3", username: "bob", asConnector: false });
    await page.waitFor(`latest.tasks.some((t) => t.status === "open")`, 25000, "an open task");
    const id = await page.eval(`latest.tasks.find((t) => t.status === "open")?.id`);
    s.emit("claim_task", { taskId: id });
    await page.waitFor(`(() => { const el = document.querySelector('#recs .rec[data-key="${id}"]'); return el && el.textContent.includes("bob is handling this") && !el.querySelector('[data-act="claim"]'); })()`);
    s.close();
  });

  await kase("D5", "a collision that clears takes its red card and flag with it; an open diff says so", async () => {
    await page.goto(url("d1"));
    await page.eval(`openDiff("src/api.py")`);
    const [, ratelimit, discounts] = open; // the three d1 agents, still connected
    ratelimit.send([]); // commits everything: auth.py drops to soft, api.py to one agent
    await page.waitFor(`!document.querySelector("#files .node-file.hard")`, 4000, "the hard card to clear");
    await page.waitFor(`![...document.querySelectorAll("#recs .rec")].some((e) => e.classList.contains("rec") && !e.classList.contains("soft") && !e.classList.contains("info"))`, 4000, "the hard advisor card to clear");
    discounts.send([]);
    await page.waitFor(`document.getElementById("diffBody").innerText.includes("Nobody has pending changes")`, 4000, "open diff to say the file is clean");
    await page.waitFor(`!document.querySelector("#files .node-file.soft")`, 4000, "the soft card to clear");
    await page.key("Escape");
    closeAll();
  });

  await kase("D6", "a call in one agent's file to a function another agent re-signs elsewhere is shown on both cards, in the header and as a note", async () => {
    const sso = await mk("d6", "sso"), rl = await mk("d6", "ratelimit");
    sso.send([ch("src/auth.py", [[7, 7]], { patch: "diff --git a/src/auth.py b/src/auth.py\n--- a/src/auth.py\n+++ b/src/auth.py\n@@ -7 +7 @@\n-def login(email: str, password: str) -> User:\n+def login(token: str) -> User:" })]);
    rl.send([ch("src/api.py", [[9, 10]], { patch: "diff --git a/src/api.py b/src/api.py\n--- a/src/api.py\n+++ b/src/api.py\n@@ -9 +9,2 @@\n-    user = login(e, p)\n+    try:\n+        user = login(e, p)" })]);
    await page.goto(url("d6"));
    await page.waitFor(`/1 cross-file/.test(document.getElementById("spread").textContent)`, 5000, "the header to count it");
    const cards = await page.eval(`Object.fromEntries([...document.querySelectorAll("#files .node-file")].map((e) => [e.dataset.key, e.querySelector(".f-sym").textContent]))`);
    check(/sso changes the signature of login\(\)/.test(cards["src/auth.py"]), "auth.py card: " + cards["src/auth.py"]);
    check(/ratelimit calls login\(\), which sso is changing in src\/auth\.py/.test(cards["src/api.py"]), "api.py card: " + cards["src/api.py"]);
    await page.waitFor(`[...document.querySelectorAll("#recs .rec-title")].some((e) => e.textContent === "ratelimit calls login(), which sso is changing")`, 5000, "the advisor note");
    const btn = await page.eval(`[...document.querySelectorAll("#recs .rec")].find((r) => r.textContent.includes("calls login()")).querySelector(".acts button").textContent`);
    check(btn === "Copy prompt for ratelimit", "button: " + btn);
    check(!(await page.eval(`[...document.querySelectorAll("#recs .rec-desc")].some((e) => e.textContent.includes("\`"))`)), "a description shows raw backticks");
    await page.eval(`openDiff("src/api.py")`);
    check(/before: def login\(email/.test(await page.eval(`document.getElementById("diffBody").innerText`)), "the diff panel shows the signature before and after");
    await page.key("Escape");
    closeAll();
  });

  await kase("D7", "an agent whose branch is behind changes that landed on main is marked on its card, the file and the header, with a rebase note", async () => {
    const s = io(`http://127.0.0.1:${A}`, { transports: ["websocket"], forceNew: true });
    await new Promise((r) => s.once("connect", r));
    s.emit("join", { repoId: "d7", username: "search", asConnector: true, branch: "worktree-search" });
    s.emit("changes", {
      changes: [ch("src/auth.py", [[5, 6]])],
      upstream: { head: "abc", base: "def", commits: 2, changes: [ch("src/auth.py", [[5, 7]], { patch: "@@ -5 +5,3 @@\n-def login(u, p):\n+def login(u, p, *, strict=False):" })] },
    });
    await page.goto(url("d7"));
    await page.waitFor(`/1 behind main/.test(document.getElementById("spread").textContent)`, 5000, "the header");
    check(/behind main/.test(await page.eval(text(".p-sub"))), "agent card: " + (await page.eval(text(".p-sub"))));
    check(/main branch changed this since search started \(same lines\)/.test(await page.eval(text("#files .node-file .f-sym"))), "file card line");
    await page.waitFor(`[...document.querySelectorAll("#recs .rec")].some((r) => /The main branch changed lines search is changing/.test(r.textContent) && /Copy prompt for search/.test(r.textContent))`, 5000, "the rebase note");
    await page.eval(`openDiff("src/auth.py")`);
    check(/The main branch moved/.test(await page.eval(`document.getElementById("diffBody").innerText`)), "diff panel note");
    await page.key("Escape");
    s.close();
  });

  // ---- E. lifecycle
  await kase("E1", "an agent whose connector drops shows as offline; reconnecting restores it without a duplicate", async () => {
    const a = await mk("e1", "sso");
    a.send([ch("src/a.py")]);
    await page.goto(url("e1"));
    a.socket.disconnect();
    await page.waitFor(`document.querySelector("#people .node-person")?.classList.contains("offline")`);
    check((await page.eval(text(".p-sub"))).includes("offline"), "sub text");
    a.socket.connect();
    await page.waitFor(`!document.querySelector("#people .node-person").classList.contains("offline")`);
    check((await page.eval(count("#people .node-person"))) === 1, "duplicate agent");
    closeAll();
  });

  await kase("E2", "50 rapid updates: cards are updated in place (no rebuild, no flicker), final state right", async () => {
    const a = await mk("e2", "sso"), b = await mk("e2", "billing");
    a.send([ch("src/a.py"), ch("src/b.py")]);
    b.send([ch("src/c.py")]);
    await page.goto(url("e2"));
    await page.waitFor(`document.querySelectorAll("#files .node-file").length === 3`);
    await page.eval(`document.querySelectorAll("#files .node-file, #people .node-person").forEach((e) => (e.__mark = 1))`);
    for (let i = 0; i < 50; i++) { a.send([ch("src/a.py", [[1, 3 + (i % 5)]]), ch("src/b.py")]); await sleep(10); }
    b.send([ch("src/c.py", [[1, 9]])]);
    await sleep(800);
    check(await page.eval(`[...document.querySelectorAll("#files .node-file, #people .node-person")].every((e) => e.__mark === 1)`), "cards were rebuilt");
    check((await page.eval(count("#files .node-file"))) === 3, "file count");
    closeAll();
  });

  // ---- F. interaction
  await kase("F1", "focus an agent, then that agent leaves: focus is released, nothing stays faded", async () => {
    const a = await mk("f1", "sso"), b = await mk("f1", "billing");
    a.send([ch("src/a.py")]); b.send([ch("src/b.py")]);
    await page.goto(url("f1"));
    await page.waitFor(`document.querySelectorAll("#files .node-file").length === 2`);
    await page.eval(`[...document.querySelectorAll("#people .node-person")].find((e) => e.textContent.includes("sso")).click()`);
    check((await page.eval(count("#files .node-file.faded"))) === 1, "focus did not fade the other file");
    check(await page.eval(visible("#focusHint.on")), "no focus hint");
    // sso's worktree is removed: the server forgets it (agent mode).
    a.socket.emit("leave");
    await sleep(150); // as the real connector does: let `leave` go out before closing
    a.close();
    await page.waitFor(`document.querySelectorAll("#people .node-person").length === 1`, 4000, "sso to leave the dashboard");
    check((await page.eval(count(".faded"))) === 0, "cards still faded after the focused agent left");
    check(!(await page.eval(visible("#focusHint.on"))), "focus hint still shown");
    closeAll();
  });

  await kase("F2", "Escape and the backdrop both close the diff panel; Escape closes chat", async () => {
    const a = await mk("f2", "sso");
    a.send([ch("src/a.py")]);
    await page.goto(url("f2"));
    await page.click("#files .node-file");
    await page.key("Escape");
    check(!(await page.eval(`document.getElementById("diffPanel").classList.contains("open")`)), "Escape");
    await page.click("#files .node-file");
    await page.click("#scrim");
    check(!(await page.eval(`document.getElementById("diffPanel").classList.contains("open")`)), "backdrop");
    await page.click("#fab");
    await page.key("Escape");
    check(!(await page.eval(`document.getElementById("chatPanel").classList.contains("open")`)), "chat Escape");
    closeAll();
  });

  await kase("F3", "dock: collapse/expand, drag to resize, size survives a reload, collapsed state stays consistent", async () => {
    const a = await mk("f3", "sso");
    a.send([ch("src/a.py")]);
    await page.goto(url("f3"));
    await page.click("#dockHead b");
    check(await page.eval(`document.getElementById("dock").classList.contains("collapsed")`), "did not collapse");
    await page.click("#dockHead b");
    check(!(await page.eval(`document.getElementById("dock").classList.contains("collapsed")`)), "did not expand");
    const g = await page.eval(`(() => { const r = document.getElementById("dockGrip").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    await page.mouse("mousePressed", g.x, g.y);
    await page.mouse("mouseMoved", g.x, g.y - 150);
    await page.mouse("mouseReleased", g.x, g.y - 150);
    const h = await page.eval(`document.getElementById("dock").getBoundingClientRect().height`);
    await page.goto(url("f3"));
    const h2 = await page.eval(`document.getElementById("dock").getBoundingClientRect().height`);
    check(Math.abs(h - h2) < 2, `height ${h} became ${h2} after reload`);
    // drag all the way down, reload: a 42px dock must also be 'collapsed'
    const g2 = await page.eval(`(() => { const r = document.getElementById("dockGrip").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    await page.mouse("mousePressed", g2.x, g2.y);
    await page.mouse("mouseMoved", g2.x, 2000);
    await page.mouse("mouseReleased", g2.x, 2000);
    await page.goto(url("f3"));
    const st = await page.eval(`(() => { const d = document.getElementById("dock"); return { h: d.getBoundingClientRect().height, c: d.classList.contains("collapsed") }; })()`);
    check(st.h > 60 || st.c, `a ${st.h}px dock is not marked collapsed after reload`);
    await page.eval(`localStorage.removeItem("ahead.dockH")`);
    closeAll();
  });

  await kase("F4", "Copy prompt when the clipboard is unavailable tells the user instead of failing silently", async () => {
    await page.goto(url("d1"));
    // d1's collisions were cleared in D5; make a fresh one
    const a = await mk("f4", "sso"), b = await mk("f4", "billing");
    a.send([ch("src/x.py", [[1, 5]])]); b.send([ch("src/x.py", [[2, 3]])]);
    await page.goto(url("f4"));
    await page.waitFor(`document.querySelectorAll('#recs button[data-act="copy"]').length >= 1`, 25000);
    await page.eval(`Object.defineProperty(navigator, "clipboard", { value: { writeText: () => Promise.reject(new Error("denied")) }, configurable: true })`);
    await page.click('#recs button[data-act="copy"]');
    await sleep(200);
    const t = await page.eval(`document.querySelector('#recs button[data-act="copy"]').textContent`);
    check(/fail|select|couldn/i.test(t), "button says: " + t);
    check(await page.eval(`document.querySelector("#recs .prompt").classList.contains("open")`), "prompt not revealed for manual copy");
    closeAll();
  });

  await kase("F5", "team chat: send, ignore blank, cap 500 chars, unread badge, two messages in the same millisecond both show once", async () => {
    const a = await tmk("f5", "sso");
    await page.goto(turl("f5", "&me=alice"));
    await page.click("#fab");
    await page.eval(`document.getElementById("msg").focus()`);
    await page.type("hello team");
    await page.key("Enter");
    await page.waitFor(`document.querySelectorAll("#log .msg").length === 1`);
    await page.type("   ");
    await page.key("Enter");
    await sleep(200);
    check((await page.eval(count("#log .msg"))) === 1, "blank message was sent");
    await page.key("Escape");
    a.socket.emit("chat", { username: "sso", text: "y".repeat(800) });
    await page.waitFor(`document.querySelectorAll("#log .msg").length === 2`);
    check((await page.eval(`[...document.querySelectorAll("#log .msg .x2")].pop().textContent.length`)) === 500, "not capped");
    check(await page.eval(visible("#fabBadge:not(.hide)")), "no unread badge");
    a.socket.emit("chat", { username: "sso", text: "first" });
    a.socket.emit("chat", { username: "sso", text: "second" });
    await page.waitFor(`latest.chat.length === 4`);
    await sleep(200);
    const msgs = await page.eval(`[...document.querySelectorAll("#log .msg .x2")].map((e) => e.textContent)`);
    check(msgs.filter((m) => m === "first").length === 1 && msgs.filter((m) => m === "second").length === 1 && msgs.length === 4, "chat shows " + JSON.stringify(msgs.map((m) => m.slice(0, 10))));
    closeAll();
  });

  // The dashboard is local, so this is not about phones: it is the window
  // beside the agents (half a laptop screen, an editor's built-in browser).
  await kase("F6", "narrow window or split pane (520 px): no sideways scroll, cards readable", async () => {
    const a = await mk("f6", "sso"), b = await mk("f6", "billing");
    a.send([ch("src/auth.py", [[1, 5]]), ch("src/very/deep/path/to/a/file.py")]);
    b.send([ch("src/auth.py", [[3, 4]])]);
    await page.viewport(520, 800);
    await page.goto(url("f6"));
    await page.waitFor(`document.querySelectorAll("#files .node-file").length === 2`);
    const ok = await page.eval(noHorizontalOverflow);
    const w = await page.eval(`Math.min(...[...document.querySelectorAll("#files .node-file, #people .node-person")].map((e) => e.getBoundingClientRect().width))`);
    if (OUT) await page.shot("F6-narrow");
    await page.viewport(1440, 900);
    check(ok, "page scrolls sideways at 520px");
    check(w >= 300, `a card is only ${Math.round(w)}px wide`);
    closeAll();
  });

  await kase("F7", "wires follow the cards after a window resize and after scrolling a long list", async () => {
    const a = await mk("f7", "sso"), b = await mk("f7", "billing");
    a.send(Array.from({ length: 25 }, (_, i) => ch(`src/f${String(i).padStart(2, "0")}.py`)));
    b.send([ch("src/f24.py", [[2, 2]])]);
    await page.goto(url("f7"));
    await page.waitFor(`document.querySelectorAll("#files .node-file").length === 25`);
    await page.viewport(1000, 700);
    await sleep(300);
    check((await page.eval(wiresAligned)) === true, "after resize: " + (await page.eval(wiresAligned)));
    await page.eval(`document.getElementById("graphWrap").scrollTop = 800`);
    await sleep(300);
    check((await page.eval(wiresAligned)) === true, "after scroll: " + (await page.eval(wiresAligned)));
    await page.viewport(1440, 900);
    closeAll();
  });

  await kase("F8", "team mode: ?me= marks you '(you)' and 'Mine' finds your collisions", async () => {
    const a = await tmk("f8", "sso"), b = await tmk("f8", "billing");
    a.send([ch("src/x.py", [[1, 5]])]); b.send([ch("src/x.py", [[2, 3]])]);
    await page.goto(turl("f8", "&me=sso"));
    check((await page.eval(`[...document.querySelectorAll(".p-name")].some((e) => e.textContent === "sso (you)")`)), "no (you)");
    await page.waitFor(`latest.tasks.some((t) => t.kind === "conflict")`, 25000, "the collision card");
    await page.click('.fchip[data-f="mine"]');
    check((await page.eval(count("#recs .rec"))) >= 1, "Mine is empty for sso");
    await page.click('.fchip[data-f="all"]');
    closeAll();
  });

  await kase("F9", "relative times never go negative or show NaN (clock skew)", async () => {
    await page.goto(url("f8"));
    const r = await page.eval(`[ago(Date.now() + 60000), ago(Date.now() - 3 * 86400000), ago(undefined)]`);
    check(r[0] === "now", "future: " + r[0]);
    check(!/NaN|undefined/.test(r.join(" ")), "bad: " + r.join(", "));
    return r.join(" | ");
  });

  // ---- G. team mode
  await kase("G1", "team mode, wrong token: a visible message, no blocking alert, nothing shown", async () => {
    const t = await startServer(T, { AHEAD_TOKEN: "s3cret", AHEAD_MODE: "" });
    try {
      await page.goto(`http://127.0.0.1:${T}/?repo=team&me=alice&token=wrong`, { ready: false });
      await page.waitFor(visible("#connNotice"), 3000, "a rejection notice");
      check(/token/i.test(await page.eval(text("#connNotice"))), "notice doesn't mention the token");
      await page.goto(`http://127.0.0.1:${T}/?repo=team&me=alice&token=s3cret`);
      check(!(await page.eval(visible("#connNotice"))), "notice shown with the right token");
      check((await page.eval(text("#peopleLabel"))) === "People", "team mode label");
    } finally { await t.stop(); }
  });

  // ---- H. a real `ahead up`
  await kase("H1", "ahead up: removing a worktree removes that agent and its collisions from the dashboard", async () => {
    const repo = join(TMP, "shop");
    mkdirSync(join(repo, "src"), { recursive: true });
    const git = (...a) => execFileSync("git", a, { cwd: repo, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    git("config", "user.email", "t@example.com"); git("config", "user.name", "t");
    const body = Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n") + "\n";
    writeFileSync(join(repo, "src/a.py"), body);
    writeFileSync(join(repo, ".gitignore"), ".claude/worktrees/\n");
    git("add", "-A"); git("commit", "-qm", "init");
    git("worktree", "add", "-q", ".claude/worktrees/sso", "-b", "worktree-sso");
    git("worktree", "add", "-q", ".claude/worktrees/billing", "-b", "worktree-billing");
    writeFileSync(join(repo, ".claude/worktrees/sso/src/a.py"), body.replace("line 3", "line 3 sso"));
    writeFileSync(join(repo, ".claude/worktrees/billing/src/a.py"), body.replace("line 3", "line 3 billing"));
    const up = spawn(process.execPath, [join(ROOT, "bin/ahead.js"), "up", "--port", String(U)], {
      cwd: repo, stdio: "ignore",
      env: { ...process.env, ANTHROPIC_API_KEY: "", AHEAD_CACHE_DIR: join(TMP, "cache-up"), AHEAD_WORKTREE_POLL_MS: "400" },
    });
    try {
      for (let i = 0; i < 50; i++) { await sleep(100); try { if ((await fetch(`http://127.0.0.1:${U}/healthz`)).ok) break; } catch {} }
      await page.goto(`http://127.0.0.1:${U}/?repo=shop`, { ready: false });
      await page.waitFor(`document.querySelectorAll("#files .node-file.hard").length === 1`, 10000, "the collision");
      git("worktree", "remove", "--force", ".claude/worktrees/sso");
      await page.waitFor(`![...document.querySelectorAll(".p-name")].some((e) => e.textContent.startsWith("sso"))`, 6000, "sso to disappear");
      check((await page.eval(count("#files .node-file.hard"))) === 0, "collision with a deleted worktree still shown");
    } finally { await stopProc(up); }
  });

  closeAll();
  topen.forEach((a) => a.close());
  await tsrv.stop();
  await srv.stop();
  await browser.close();

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} dashboard cases passed.${OUT ? ` Screenshots: ${OUT}` : ""}`);
  rmSync(TMP, { recursive: true, force: true });
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
