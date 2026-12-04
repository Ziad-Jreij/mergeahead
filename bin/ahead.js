#!/usr/bin/env node
// ahead — see collisions between your parallel coding agents before they're commits.
//
//   ahead up                 watch every worktree of this repo (agent mode)
//   ahead init [--agent claude|cursor|codex|copilot] [--project]   let agents see each other (--remove to undo)
//   ahead mcp                MCP server for an agent (auto-detects its worktree)
//   ahead connect …          team mode: one connector for one working tree
//   ahead server             team mode: the sync server on its own
//
// Read-only by construction: nothing here edits your files or runs a git
// command that writes. See CLAUDE.md, "the read-only boundary".

import { spawn, execFileSync } from "child_process";
import { existsSync, readFileSync, writeFileSync, mkdirSync, copyFileSync, rmSync, statSync, realpathSync } from "fs";
import { dirname, join, relative, resolve } from "path";
import { fileURLToPath } from "url";
import { homedir } from "os";
import { createInterface } from "readline";
import { AGENTS, claudeSettings, cursorHooks, copilotHooks, codexHooks, COPILOT_HOOK_FILE, mcpJson, markedBlock, codexConfig, AGENT_INSTRUCTIONS, MCP_NAME } from "./setup.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));

const tty = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code) => (s) => (tty ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const bold = c(1), dim = c(2), red = c(31), green = c(32), yellow = c(33), cyan = c(36);

function fail(msg) {
  console.error(`${red("ahead:")} ${msg}`);
  process.exit(1);
}

function parseFlags(args) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=");
      if (v !== undefined) flags[k] = v;
      else if (args[i + 1] && !args[i + 1].startsWith("--")) flags[k] = args[++i];
      else flags[k] = true;
    } else rest.push(a);
  }
  return { flags, rest };
}

const HELP = `${bold("Merge Ahead")} ${dim("v" + pkg.version)} (command: ahead, or mergeahead)
See collisions between your parallel coding agents before they're commits.

${bold("Try it")}
  ahead demo [dir]
      Build a sample repository (default /tmp/ahead-demo) with three agents
      mid-task, two of them colliding, and run Merge Ahead on it.

${bold("Agent mode")} (one machine, several agents in git worktrees)
  ahead up [--port 4000] [--guard ask|warn|off] [--verbose]
      Watch every worktree of the current repository. New worktrees are picked
      up automatically. Opens nothing, writes nothing to your repo.
  ahead init [--agent claude|cursor|codex|copilot] [--project] [--remove]
      Let each agent see the others. Default: Claude Code, in your user settings.
      --agent cursor:  Cursor (now Grok Build): hooks and MCP server (~/.cursor).
      --agent codex:   Codex's hooks, MCP server and instructions (~/.codex).
      --agent copilot: GitHub Copilot's hooks and MCP server (~/.copilot), for
                       Copilot CLI and the VS Code Agents window.
      --project: Claude Code only, this repo's .claude/settings.local.json.
      Other agents (Devin Desktop, Antigravity CLI...): docs/agents.md
  ahead mcp [--cwd <dir>]
      MCP server for an agent (check_files and more). For Claude Code:
      claude mcp add --scope user merge-ahead -- node ${join(ROOT, "bin", "ahead.js")} mcp
  ahead status [--json]
      One look at every worktree without ahead up running: collisions,
      cross-file uses, agents behind main. Exits 1 when something will conflict.
  ahead doctor
      Check that everything is in place: Node, git, which agents are set up,
      the hook scripts, and whether ahead up is running for this repository.
  ahead debug on|off
      Copy the raw input of every pre-edit hook to ~/.cache/ahead/hook-debug.jsonl.

${bold("Team mode")} (several people, each on their own machine; see docs/team-mode.md)
  ahead server                              sync server (AHEAD_HOST, AHEAD_TOKEN, PORT)
  ahead connect <repoPath> <name> <room> [serverUrl]

Docs: ${pkg.homepage || "README.md"}`;

// ---------------------------------------------------------------------------
// The lines the terminal shows, for `ahead up`'s live feed and `ahead status`.
// ---------------------------------------------------------------------------

// Every line the feed can show, keyed, with what to print when it appears and
// when it clears: collisions, cross-file uses, agents behind main.
function feedEntries(s) {
  const now = new Map();
  for (const k of s.conflicts || []) {
    const pair = [...k.between].sort().join(" ↔ "); // sorted: the same pair always reads the same way
    now.set(`c|${k.file}|${pair}`, {
      level: k.level,
      show: `${k.level === "hard" ? red("●") : yellow("●")} ${bold(k.file)}  ${pair}  ${dim(k.level === "hard" ? "overlapping lines" : "same file, different lines")}`,
      gone: `${green("✓")} ${k.file}  ${pair}  ${dim("no longer overlapping")}`,
    });
  }
  for (const u of s.crossfile || []) {
    const label = u.field ? `.${u.name}` : `${u.name}()`;
    const by = u.landed ? "which changed on the main branch" : `which ${u.owner} is changing`;
    now.set(`x|${u.username}|${u.file}|${u.name}|${u.owner}`, {
      level: u.kind,
      show: `${yellow("◆")} ${bold(u.file)}  ${u.username} calls ${label}, ${by}  ${dim(`(${u.definedIn})`)}`,
      gone: `${green("✓")} ${u.file}  ${u.username}: ${label} no longer at risk`,
    });
  }
  for (const d of s.drift || []) {
    now.set(`d|${d.username}|${d.file}`, {
      level: d.level,
      show: `${d.level === "hard" ? red("▲") : yellow("▲")} ${bold(d.file)}  ${d.username} is behind main  ${dim(d.level === "hard" ? "the same lines changed there" : "the file changed there")}`,
      gone: `${green("✓")} ${d.file}  ${d.username} is no longer behind main here`,
    });
  }
  return now;
}

// ---------------------------------------------------------------------------
// ahead up
// ---------------------------------------------------------------------------

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

// Has any agent been set up to see the others? Only used for a hint.
function anyAgentSetUp(repoRoot) {
  const has = (f, needle) => {
    try {
      return readFileSync(f, "utf8").includes(needle);
    } catch {
      return false;
    }
  };
  return (
    [join(claudeDir(), "settings.json"), join(repoRoot, ".claude", "settings.local.json"), join(repoRoot, ".claude", "settings.json")]
      .some((f) => has(f, "hooks/pre-edit.sh")) ||
    has(join(cursorDir(), "hooks.json"), "hooks/cursor/") ||
    has(join(codexDir(), "config.toml"), MCP_NAME) ||
    existsSync(join(copilotDir(), "hooks", COPILOT_HOOK_FILE))
  );
}

async function up(flags) {
  const { listWorktrees, repoIdFor, nestedIn } = await import("../connector/worktrees.js");
  const cwd = process.cwd();

  let worktrees;
  try {
    worktrees = await listWorktrees(cwd);
  } catch {
    fail("not inside a git repository. Run `ahead up` from your project.");
  }
  if (!worktrees.length) fail("no worktrees found.");

  const mainPath = worktrees[0].path;
  const repoId = repoIdFor(mainPath);
  const commonDir = resolve(cwd, git(cwd, ["rev-parse", "--git-common-dir"]));
  const port = Number(flags.port || process.env.PORT || 4000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail(`--port must be a number from 1 to 65535 (got ${flags.port || process.env.PORT}).`);
  const guard = String(flags.guard || process.env.AHEAD_GUARD || "ask");
  if (!["ask", "warn", "off"].includes(guard)) fail("--guard must be ask, warn or off");

  // Merge Ahead's own state goes inside .git: per-repository, never committed, and
  // gone with the clone. Nothing is written to the working tree.
  const logDir = join(commonDir, "ahead-logs");
  mkdirSync(logDir, { recursive: true });
  process.env.AHEAD_MODE = "agents";
  process.env.AHEAD_HOST = process.env.AHEAD_HOST || "127.0.0.1";
  process.env.PORT = String(port);
  process.env.AHEAD_STATE_FILE = process.env.AHEAD_STATE_FILE || join(commonDir, "ahead-state.json");
  process.env.AHEAD_GUARD = guard;
  if (!flags.verbose) process.env.AHEAD_QUIET = "1";

  const { httpServer } = await import("../server/index.js");
  if (!httpServer.listening) await new Promise((r) => httpServer.once("listening", r));
  const url = `http://127.0.0.1:${port}`;

  // One connector per worktree, as a child process. Restarted when the set of
  // worktrees nested inside it changes, so its exclusions stay right.
  const children = new Map(); // path -> { child, name, exclude }

  function start(wt, all) {
    const exclude = JSON.stringify(nestedIn(wt, all));
    const child = spawn(
      process.execPath,
      [join(ROOT, "connector", "index.js"), wt.path, wt.name, repoId, url],
      {
        // AHEAD_BASE_WORKTREE: compare against where this branch left the main
        // checkout, so committed work stays visible until it is merged.
        env: { ...process.env, AHEAD_LOCAL: "1", AHEAD_EXCLUDE: exclude, AHEAD_BASE_WORKTREE: mainPath },
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    const log = join(logDir, `${wt.name.replace(/[^\w.-]+/g, "_")}.log`);
    const pipe = (stream, isErr) =>
      createInterface({ input: stream }).on("line", (line) => {
        try {
          writeFileSync(log, line + "\n", { flag: "a" });
        } catch {}
        if (flags.verbose || isErr) {
          const out = `${dim(`[${wt.name}]`)} ${line.replace(/^\[ahead\] /, "")}`;
          (isErr ? console.error : console.log)(isErr ? red(out) : out);
        }
      });
    pipe(child.stdout, false);
    pipe(child.stderr, true);
    children.set(wt.path, { child, name: wt.name, exclude });
  }

  let firstSync = true;
  async function sync() {
    let all;
    try {
      all = await listWorktrees(mainPath);
    } catch {
      return;
    }
    const live = new Set(all.map((w) => w.path));
    for (const [path, entry] of children) {
      if (!live.has(path)) {
        entry.child.kill();
        children.delete(path);
        console.log(`${dim("−")} ${entry.name} ${dim("(worktree removed)")}`);
      }
    }
    for (const wt of all) {
      const entry = children.get(wt.path);
      const exclude = JSON.stringify(nestedIn(wt, all));
      if (entry && entry.exclude === exclude) continue;
      if (entry) entry.child.kill();
      start(wt, all);
      if (!entry) {
        const where = wt.path === mainPath ? "main checkout" : wt.path.replace(mainPath + "/", "");
        console.log(`${green("+")} ${bold(wt.name)} ${dim(`(${where})`)}`);
      }
    }
    if (firstSync) {
      firstSync = false;
      banner(all.length);
    }
  }

  function banner(n) {
    console.log("");
    console.log(`${bold("Merge Ahead")} is watching ${bold(n)} worktree${n === 1 ? "" : "s"} of ${bold(repoId)}.`);
    console.log(`  Dashboard   ${cyan(`http://localhost:${port}/?repo=${encodeURIComponent(repoId)}`)}`);
    console.log(`  Guard       ${guard === "ask" ? "asks you when an edit overlaps another agent's lines" : guard === "warn" ? "warns agents, never asks" : "off"}`);
    if (!anyAgentSetUp(mainPath)) {
      console.log("");
      console.log(`  ${yellow("!")} Agents can't see each other yet. Run once: ${bold("ahead init")} ${dim("(Claude Code)")}, or ${bold("ahead init --agent cursor")}, ${bold("codex")} or ${bold("copilot")}`);
    }
    if (n < 2) {
      console.log("");
      console.log(`  ${dim("Only one worktree so far. Start agents in their own worktrees, e.g.")} claude -w billing`);
    }
    console.log(`\n  ${dim("Collisions appear below as they happen. Ctrl-C to stop.")}\n`);
  }

  // Report collisions in the terminal as they appear and clear.
  const { io } = await import("socket.io-client");
  const viewer = io(url, { transports: ["websocket"] });
  // Same token as the connectors: with AHEAD_TOKEN in the shell or .env, a
  // viewer without it is refused and the feed would stay silently empty.
  viewer.on("connect", () =>
    viewer.emit("join", { repoId, username: "ahead-cli", asConnector: false, token: process.env.AHEAD_TOKEN }));
  viewer.on("rejected", ({ reason } = {}) =>
    console.log(`  ${red("!")} The collision feed was refused by the server (${reason}).`));
  const known = new Map();
  viewer.on("state", (s) => {
    const now = feedEntries(s);
    for (const [key, v] of now) {
      const prev = known.get(key);
      if (!prev || prev.level !== v.level) console.log(v.show);
    }
    for (const [key, v] of known) if (!now.has(key)) console.log(v.gone);
    known.clear();
    for (const [k, v] of now) known.set(k, v);
  });

  const stopAll = () => {
    for (const { child } of children.values()) child.kill();
  };
  process.on("exit", stopAll);

  await sync();
  setInterval(sync, Number(process.env.AHEAD_WORKTREE_POLL_MS || 3000)).unref?.();
  // Keep the process alive on the server; the interval above is unref'd.
}

// ---------------------------------------------------------------------------
// ahead init
// ---------------------------------------------------------------------------

// Each agent's config files, overridable for tests (CLAUDE_CONFIG_DIR,
// CODEX_HOME and COPILOT_HOME are the agents' own variables).
const claudeDir = () => process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
const cursorDir = () => process.env.AHEAD_CURSOR_HOME || join(homedir(), ".cursor");
const codexDir = () => process.env.CODEX_HOME || join(homedir(), ".codex");
const copilotDir = () => process.env.COPILOT_HOME || join(homedir(), ".copilot");

function readJson(file) {
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, "utf8") || "{}");
  } catch (e) {
    fail(`${file} is not valid JSON (${e.message}). Fix it first; Merge Ahead will not overwrite it.`);
  }
}

// Back up, then write. With --remove and no file, there is nothing to undo:
// don't create a file (or a directory) just to write an empty one.
function save(file, content, { remove }) {
  if (remove && !existsSync(file)) return false;
  if (existsSync(file)) copyFileSync(file, `${file}.ahead-backup`);
  // Removing our block left nothing: the file was only ever ours.
  if (remove && content === "") {
    rmSync(file, { force: true });
    return true;
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2) + "\n");
  return true;
}

function init(flags) {
  const agent = String(flags.agent || "claude").toLowerCase();
  const remove = Boolean(flags.remove);
  if (!AGENTS[agent]) {
    fail(`--agent must be one of: ${Object.keys(AGENTS).join(", ")}. For other agents see docs/agents.md.`);
  }
  if (flags.project && agent !== "claude") {
    fail("--project is only for Claude Code. Other agents' hooks point at this install, so they live in your user config.");
  }
  const done = (file, what) => console.log(`${green("✓")} ${remove ? "Removed" : "Installed"} ${what} ${remove ? "from" : "in"} ${file}`);
  const nothing = (file) => console.log(`${green("✓")} Nothing to remove (${file} does not exist).`);

  if (agent === "claude") {
    let target;
    if (flags.project) {
      let top;
      try {
        top = git(process.cwd(), ["rev-parse", "--show-toplevel"]);
      } catch {
        fail("--project needs to run inside a git repository.");
      }
      target = join(top, ".claude", "settings.local.json");
    } else {
      target = join(claudeDir(), "settings.json");
    }
    if (!save(target, claudeSettings(readJson(target), ROOT, { remove }), { remove })) return nothing(target);
    done(target, "Merge Ahead's Claude Code hooks");
    if (!remove) {
      console.log(dim("  SessionStart: each agent starts knowing what the others are changing."));
      console.log(dim("  PreToolUse:   each edit is checked against the other worktrees (~10 ms, offline)."));
    }
  }

  if (agent === "cursor") {
    const hooksFile = join(cursorDir(), "hooks.json");
    const mcpFile = join(cursorDir(), "mcp.json");
    const a = save(hooksFile, cursorHooks(readJson(hooksFile), ROOT, { remove }), { remove });
    // ${workspaceFolder}: Cursor fills in the open project, so the MCP server
    // knows which repository it is in without being started there.
    const b = save(mcpFile, mcpJson(readJson(mcpFile), ROOT, { remove, cwdArg: "${workspaceFolder}" }), { remove });
    if (!a && !b) return nothing(hooksFile);
    if (a) done(hooksFile, "Merge Ahead's Cursor hooks");
    if (b) done(mcpFile, `the ${MCP_NAME} MCP server`);
    if (!remove) {
      console.log(dim("  preToolUse:   each file write is checked against the other worktrees."));
      console.log(dim("  postToolUse:  the note for the agent arrives right after its edit."));
      console.log(dim("  sessionStart: each agent starts knowing what the others are changing."));
      console.log(dim("  Restart Grok Build (Cursor) to load them. To see what it sends: ahead debug on"));
    }
  }

  if (agent === "codex") {
    const hooksFile = join(codexDir(), "hooks.json");
    const config = join(codexDir(), "config.toml");
    const notes = join(codexDir(), "AGENTS.md");
    const read = (f) => (existsSync(f) ? readFileSync(f, "utf8") : "");
    // A hooks.json that only ever held ours is deleted, not left as "{}".
    const hooksConfig = codexHooks(readJson(hooksFile), ROOT, { remove });
    const h = save(hooksFile, remove && !Object.keys(hooksConfig).length ? "" : hooksConfig, { remove });
    const a = save(config, codexConfig(read(config), ROOT, { remove }), { remove });
    const b = save(notes, markedBlock(read(notes), AGENT_INSTRUCTIONS, { remove, markdown: true }), { remove });
    if (!h && !a && !b) return nothing(config);
    if (h) done(hooksFile, "Merge Ahead's Codex hooks");
    if (a) done(config, `the ${MCP_NAME} MCP server`);
    if (b) done(notes, "the instruction to check files before editing");
    if (!remove) {
      console.log(dim("  PreToolUse:   each apply_patch is checked against the other worktrees; the agent is"));
      console.log(dim("                told before it edits (Codex hooks cannot ask you yet)."));
      console.log(dim("  SessionStart: each agent starts knowing what the others are changing."));
      console.log(`  ${yellow("!")} Codex runs new hooks only once you trust them: start Codex and run ${bold("/hooks")}.`);
    }
  }

  if (agent === "copilot") {
    // Our own file in Copilot's hooks folder: written whole, deleted on remove.
    const hooksFile = join(copilotDir(), "hooks", COPILOT_HOOK_FILE);
    const mcpFile = join(copilotDir(), "mcp-config.json");
    const notes = join(copilotDir(), "copilot-instructions.md");
    const read = (f) => (existsSync(f) ? readFileSync(f, "utf8") : "");
    const a = save(hooksFile, remove ? "" : copilotHooks(ROOT), { remove });
    const b = save(mcpFile, mcpJson(readJson(mcpFile), ROOT, { remove, extra: { type: "stdio", tools: ["*"] } }), { remove });
    const c = save(notes, markedBlock(read(notes), AGENT_INSTRUCTIONS, { remove, markdown: true }), { remove });
    if (!a && !b && !c) return nothing(hooksFile);
    if (a) done(hooksFile, "Merge Ahead's Copilot hooks");
    if (b) done(mcpFile, `the ${MCP_NAME} MCP server`);
    if (c) done(notes, "the instruction to check files before editing");
    if (!remove) {
      console.log(dim("  preToolUse:   an edit on another agent's lines asks you first."));
      console.log(dim("  postToolUse:  any other note for the agent arrives right after its edit"));
      console.log(dim("                (Copilot passes context to the model only after a tool runs)."));
      console.log(dim("  sessionStart: each agent starts knowing what the others are changing."));
      console.log(dim("  Start a new Copilot session to load them. Works in Copilot CLI and the VS Code Agents window."));
    }
  }

  if (!remove) {
    console.log(dim("  Everything stays silent in repositories where `ahead up` is not running."));
    const undo = `ahead init${agent === "claude" ? "" : ` --agent ${agent}`}${flags.project ? " --project" : ""} --remove`;
    console.log(`  Undo any time: ${bold(undo)}`);
  }
}

// `ahead status`: one look at every worktree, without `ahead up` running.
// The same reads and the same rules as the live path (branch point, what
// landed on main, git's conflict rules, cross-file uses), computed once and
// printed. Exit 1 when something will conflict, so scripts and CI can use it.
async function status(flags) {
  const { listWorktrees, nestedIn, repoIdFor } = await import("../connector/worktrees.js");
  const { getPendingChanges, getUpstreamChanges } = await import("../connector/gitDiff.js");
  const { detectAll, mainMoved } = await import("../server/conflicts.js");
  const { crossFile } = await import("../server/symbols.js");

  let worktrees = [];
  try {
    worktrees = await listWorktrees(process.cwd());
  } catch {
    fail("not inside a git repository.");
  }
  if (!worktrees.length) fail("no worktrees found.");
  const main = worktrees[0];

  const devs = await Promise.all(
    worktrees.map(async (wt) => {
      // The main checkout does not count its nested agent worktrees as its own files.
      const exclude = nestedIn(wt, worktrees).map((p) => relative(wt.path, p));
      const [changes, upstream] = await Promise.all([
        getPendingChanges(wt.path, { exclude, baseWorktree: main.path }),
        wt.path === main.path ? null : getUpstreamChanges(wt.path, main.path),
      ]);
      return { username: wt.name, branch: wt.branch || null, path: wt.path, changes, upstream };
    })
  );
  const rank = { hard: 0, soft: 1 };
  const result = {
    // Hard collisions first, then by file, so the worst news is the first line.
    conflicts: detectAll(Object.fromEntries(devs.map((d) => [d.username, d.changes])))
      .sort((a, b) => (rank[a.level] ?? 2) - (rank[b.level] ?? 2) || a.file.localeCompare(b.file)),
    crossfile: crossFile(devs).uses,
    drift: mainMoved(devs),
  };
  const hard = result.conflicts.some((c) => c.level === "hard") || result.drift.some((d) => d.level === "hard");
  process.exitCode = hard ? 1 : 0;

  if (flags.json) {
    // No diff text: line ranges are enough for a script, and nothing private
    // ends up in a CI log.
    console.log(JSON.stringify({
      repo: repoIdFor(main.path),
      worktrees: devs.map((d) => ({
        name: d.username, branch: d.branch, path: d.path,
        files: d.changes.map((c) => ({
          file: c.file, lines: (c.hunks || []).map(({ start, end }) => ({ start, end })),
          ...(c.untracked ? { new: true } : {}), ...(c.binary ? { binary: true } : {}),
        })),
        ...(d.upstream ? { behindMain: { commits: d.upstream.commits, files: d.upstream.changes.map((c) => c.file) } } : {}),
      })),
      conflicts: result.conflicts,
      crossFile: result.crossfile,
      behindMain: result.drift.map(({ excerpt, hunks, ...x }) => x),
      hard,
    }, null, 2));
    return;
  }

  console.log(`${bold("Merge Ahead")} status: ${bold(repoIdFor(main.path))}, ${worktrees.length} worktree${worktrees.length === 1 ? "" : "s"}\n`);
  const lines = [...feedEntries(result).values()].map((v) => v.show);
  if (lines.length) for (const l of lines) console.log(l);
  else console.log(`${green("✓")} No collisions between worktrees.`);
  console.log("");
  console.log(dim(devs
    .slice()
    .sort((a, b) => a.username.localeCompare(b.username))
    .map((d) => `${d.username}: ${d.changes.length ? `${d.changes.length} file${d.changes.length === 1 ? "" : "s"}` : "clean"}`)
    .join(" · ")));
}

// `ahead doctor`: is everything in place for this repository? Each line is a
// check a user would otherwise have to know to make. Read-only, like the rest.
async function doctor() {
  const ok = (msg) => console.log(`  ${green("✓")} ${msg}`);
  const bad = (msg, fix) => console.log(`  ${red("✗")} ${msg}${fix ? `\n      ${dim(fix)}` : ""}`);
  const info = (msg) => console.log(`  ${dim("·")} ${msg}`);
  let problems = 0;
  console.log(`${bold("Merge Ahead")} ${dim("v" + pkg.version)} doctor\n`);

  const major = Number(process.versions.node.split(".")[0]);
  if (major >= 20) ok(`Node ${process.versions.node}`);
  else { problems++; bad(`Node ${process.versions.node}: version 20 or later is needed`, "Install a current Node from nodejs.org"); }
  try { ok(git(process.cwd(), ["--version"])); } catch { problems++; bad("git not found", "Install git"); }
  const hashTool = ["sha256sum", "shasum"].find((t) => { try { execFileSync("sh", ["-c", `command -v ${t}`], { stdio: "ignore" }); return true; } catch { return false; } });
  if (hashTool) ok(`hook tools present (${hashTool})`);
  else { problems++; bad("neither sha256sum nor shasum found: the hooks cannot find their data", "Install coreutils"); }

  // This repository.
  const { listWorktrees } = await import("../connector/worktrees.js");
  let worktrees = [];
  try { worktrees = await listWorktrees(process.cwd()); } catch {}
  if (worktrees.length) ok(`${worktrees.length} worktree${worktrees.length === 1 ? "" : "s"} in this repository`);
  else info("not inside a git repository (run doctor in your project to check it too)");

  // Agents set up. The hooks must point at files that exist and can run.
  const hookOk = (file) => { try { return existsSync(file) && (statSync(file).mode & 0o111) !== 0; } catch { return false; } };
  const claudeFiles = [join(claudeDir(), "settings.json")];
  if (worktrees.length) claudeFiles.push(join(worktrees[0].path, ".claude", "settings.local.json"));
  const claude = claudeFiles.find((f) => { try { return readFileSync(f, "utf8").includes("hooks/pre-edit.sh"); } catch { return false; } });
  const cursor = (() => { try { return readFileSync(join(cursorDir(), "hooks.json"), "utf8").includes("hooks/cursor/"); } catch { return false; } })();
  const codexHooksOn = (() => { try { return readFileSync(join(codexDir(), "hooks.json"), "utf8").includes("hooks/codex/"); } catch { return false; } })();
  const codex = codexHooksOn || (() => { try { return readFileSync(join(codexDir(), "config.toml"), "utf8").includes(MCP_NAME); } catch { return false; } })();
  const copilot = existsSync(join(copilotDir(), "hooks", COPILOT_HOOK_FILE));
  if (claude) ok(`Claude Code hooks installed (${claude})`);
  if (cursor) ok(`Cursor (Grok Build) hooks installed (${join(cursorDir(), "hooks.json")}); restart Grok Build after installing`);
  if (codexHooksOn) ok(`Codex hooks installed (${join(codexDir(), "hooks.json")}); trust them once with /hooks in Codex`);
  else if (codex) ok(`Codex MCP server installed (${join(codexDir(), "config.toml")}); run ahead init --agent codex again to add the hooks`);
  if (copilot) ok(`Copilot hooks installed (${join(copilotDir(), "hooks", COPILOT_HOOK_FILE)}); start a new Copilot session after installing`);
  if (!claude && !cursor && !codex && !copilot) {
    problems++;
    bad("no agent is set up to receive warnings", "Run once: ahead init (Claude Code), or ahead init --agent cursor, codex or copilot");
  }
  const scripts = ["hooks/pre-edit.sh", "hooks/session-start.sh", "hooks/post-edit.sh", "hooks/cursor/pre-tool-use.sh", "hooks/cursor/post-tool-use.sh", "hooks/cursor/session-start.sh",
    "hooks/copilot/pre-tool-use.sh", "hooks/copilot/post-tool-use.sh", "hooks/copilot/session-start.sh",
    "hooks/codex/pre-tool-use.sh", "hooks/codex/session-start.sh"];
  const broken = scripts.filter((f) => !hookOk(join(ROOT, f)));
  if (broken.length) { problems++; bad(`hook scripts missing or not executable: ${broken.join(", ")}`, `chmod +x ${broken.map((f) => join(ROOT, f)).join(" ")}`); }
  else ok("hook scripts present and executable");

  // Is `ahead up` running for this worktree? Its connector keeps a mirror.
  if (worktrees.length) {
    const { read } = await import("../connector/mirror.js");
    // The deepest worktree containing this folder: worktrees nest inside the
    // main checkout (.claude/worktrees/), so the first prefix is not enough.
    const cwd = realpathSync(process.cwd());
    const here = [...worktrees].sort((a, b) => b.path.length - a.path.length)
      .find((w) => cwd === w.path || cwd.startsWith(w.path + "/")) || worktrees[0];
    const state = read(here.path);
    if (state) {
      const others = new Set((state.files || []).map((f) => f.username).filter((u) => u !== state.me));
      ok(`ahead up is running for this worktree (${state.me}); ${others.size} other agent${others.size === 1 ? "" : "s"} with changes`);
    } else {
      info("ahead up is not running for this repository (start it with: ahead up)");
    }
  }

  console.log(problems ? `\n${problems} thing${problems === 1 ? "" : "s"} to fix.` : `\nAll set.`);
  if (problems) process.exitCode = 1;
}

// `ahead debug on|off`: keep a copy of the raw input every pre-edit hook
// receives, to check an agent's real hook format. Local file only.
function debug(rest) {
  const dir = join(process.env.AHEAD_CACHE_DIR || process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "ahead");
  const flag = join(dir, "debug");
  const log = join(dir, "hook-debug.jsonl");
  const want = rest[0];
  if (want === "on") {
    mkdirSync(dir, { recursive: true });
    writeFileSync(flag, "");
    console.log(`${green("✓")} Hook inputs are now copied to ${log}. Turn off with: ahead debug off`);
  } else if (want === "off") {
    rmSync(flag, { force: true });
    console.log(`${green("✓")} Hook debugging is off. ${existsSync(log) ? `Delete the copies with: rm ${log}` : ""}`);
  } else {
    console.log(`Hook debugging is ${existsSync(flag) ? "on" : "off"}. Usage: ahead debug on|off`);
  }
}

// ---------------------------------------------------------------------------

async function runScript(rel, args) {
  // The scripts read their positional arguments from process.argv.
  process.argv = [process.argv[0], join(ROOT, rel), ...args];
  await import(join(ROOT, rel));
}

const [cmd, ...args] = process.argv.slice(2);
const { flags, rest } = parseFlags(args);

switch (cmd) {
  case "up":
    await up(flags);
    break;
  case "init":
    init(flags);
    break;
  case "mcp":
    // Raw args: the MCP server reads --cwd itself.
    await runScript("connector/mcp.js", args);
    break;
  case "doctor":
    await doctor();
    break;
  case "status":
    await status(flags);
    break;
  case "debug":
    debug(rest);
    break;
  case "demo": {
    // A sample repository with three agents mid-task, then `ahead up` on it.
    const r = spawn("bash", [join(ROOT, "scripts", "demo-agents.sh"), ...args], { stdio: "inherit" });
    r.on("exit", (code) => process.exit(code ?? 0));
    break;
  }
  case "connect":
    await runScript("connector/index.js", rest);
    break;
  case "server":
    await runScript("server/index.js", rest);
    break;
  case "-v":
  case "--version":
  case "version":
    console.log(pkg.version);
    break;
  case undefined:
  case "-h":
  case "--help":
  case "help":
    console.log(HELP);
    break;
  default:
    console.error(`${red("ahead:")} unknown command "${cmd}"\n`);
    console.log(HELP);
    process.exit(1);
}
