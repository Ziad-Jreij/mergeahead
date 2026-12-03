#!/usr/bin/env node
// ahead — see collisions between your parallel coding agents before they're commits.
//
//   ahead up                 watch every worktree of this repo (agent mode)
//   ahead init [--agent claude|cursor|codex] [--project]   let agents see each other (--remove to undo)
//   ahead mcp                MCP server for an agent (auto-detects its worktree)
//   ahead connect …          team mode: one connector for one working tree
//   ahead server             team mode: the sync server on its own
//
// Read-only by construction: nothing here edits your files or runs a git
// command that writes. See CLAUDE.md, "the read-only boundary".

import { spawn, execFileSync } from "child_process";
import { existsSync, readFileSync, writeFileSync, mkdirSync, copyFileSync, rmSync } from "fs";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";
import { homedir } from "os";
import { createInterface } from "readline";
import { AGENTS, claudeSettings, cursorHooks, mcpJson, markedBlock, codexToml, AGENT_INSTRUCTIONS, MCP_NAME } from "./setup.js";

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
  ahead init [--agent claude|cursor|codex] [--project] [--remove]
      Let each agent see the others. Default: Claude Code, in your user settings.
      --agent cursor: Cursor's hooks and MCP server (~/.cursor).
      --agent codex:  Codex's MCP server and instructions (~/.codex).
      --project: Claude Code only, this repo's .claude/settings.local.json.
      Other agents (Copilot, Windsurf, Gemini CLI...): docs/agents.md
  ahead mcp [--cwd <dir>]
      MCP server for an agent (check_files and more). For Claude Code:
      claude mcp add --scope user merge-ahead -- node ${join(ROOT, "bin", "ahead.js")} mcp
  ahead debug on|off
      Copy the raw input of every pre-edit hook to ~/.cache/ahead/hook-debug.jsonl.

${bold("Team mode")} (several people, each on their own machine; see docs/team-mode.md)
  ahead server                              sync server (AHEAD_HOST, AHEAD_TOKEN, PORT)
  ahead connect <repoPath> <name> <room> [serverUrl]

Docs: ${pkg.homepage || "README.md"}`;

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
    has(join(codexDir(), "config.toml"), MCP_NAME)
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
        env: { ...process.env, AHEAD_LOCAL: "1", AHEAD_EXCLUDE: exclude },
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
      console.log(`  ${yellow("!")} Agents can't see each other yet. Run once: ${bold("ahead init")} ${dim("(Claude Code)")}, ${bold("ahead init --agent cursor")} or ${bold("--agent codex")}`);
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
    const now = new Map();
    for (const k of s.conflicts || []) {
      const key = `${k.file}|${[...k.between].sort().join("|")}`;
      now.set(key, k);
      const prev = known.get(key);
      if (!prev || prev.level !== k.level) {
        const icon = k.level === "hard" ? red("●") : yellow("●");
        const what = k.level === "hard" ? "overlapping lines" : "same file, different lines";
        // Sorted, so the same pair always reads the same way.
        console.log(`${icon} ${bold(k.file)}  ${[...k.between].sort().join(" ↔ ")}  ${dim(what)}`);
      }
    }
    for (const [key, k] of known) {
      if (!now.has(key)) console.log(`${green("✓")} ${k.file}  ${[...k.between].sort().join(" ↔ ")}  ${dim("no longer overlapping")}`);
    }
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

// Each agent's config files, overridable for tests (CLAUDE_CONFIG_DIR and
// CODEX_HOME are the agents' own variables).
const claudeDir = () => process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
const cursorDir = () => process.env.AHEAD_CURSOR_HOME || join(homedir(), ".cursor");
const codexDir = () => process.env.CODEX_HOME || join(homedir(), ".codex");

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
    fail("--project is only for Claude Code. Cursor and Codex hooks point at this install, so they live in your user config.");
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
      console.log(dim("  PreToolUse:   each edit is checked against the other worktrees (~6 ms, offline)."));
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
      console.log(dim("  sessionStart: each agent starts knowing what the others are changing."));
      console.log(dim("  Restart Cursor to load them. To see what Cursor sends: ahead debug on"));
    }
  }

  if (agent === "codex") {
    const config = join(codexDir(), "config.toml");
    const notes = join(codexDir(), "AGENTS.md");
    const read = (f) => (existsSync(f) ? readFileSync(f, "utf8") : "");
    const a = save(config, markedBlock(read(config), codexToml(ROOT), { remove }), { remove });
    const b = save(notes, markedBlock(read(notes), AGENT_INSTRUCTIONS, { remove, markdown: true }), { remove });
    if (!a && !b) return nothing(config);
    if (a) done(config, `the ${MCP_NAME} MCP server`);
    if (b) done(notes, "the instruction to check files before editing");
    if (!remove) console.log(dim("  Codex has no pre-edit hook here, so it checks when its instructions tell it to."));
  }

  if (!remove) {
    console.log(dim("  Everything stays silent in repositories where `ahead up` is not running."));
    const undo = `ahead init${agent === "claude" ? "" : ` --agent ${agent}`}${flags.project ? " --project" : ""} --remove`;
    console.log(`  Undo any time: ${bold(undo)}`);
  }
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
