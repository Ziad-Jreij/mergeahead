#!/usr/bin/env node
// ahead — see collisions between your parallel coding agents before they're commits.
//
//   ahead up                 watch every worktree of this repo (agent mode)
//   ahead init [--project]   install the Claude Code hooks (--remove to undo)
//   ahead mcp                MCP server for an agent (auto-detects its worktree)
//   ahead connect …          team mode: one connector for one working tree
//   ahead server             team mode: the sync server on its own
//
// Read-only by construction: nothing here edits your files or runs a git
// command that writes. See CLAUDE.md, "the read-only boundary".

import { spawn, execFileSync } from "child_process";
import { existsSync, readFileSync, writeFileSync, mkdirSync, copyFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";
import { homedir } from "os";
import { createInterface } from "readline";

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

const HELP = `${bold("Merge Ahead")} ${dim("v" + pkg.version)} (command: ahead, or mergeahead) — see collisions between your parallel coding agents before they're commits.

${bold("Agent mode")} (one machine, several agents in git worktrees)
  ahead up [--port 4000] [--guard ask|warn|off] [--verbose]
      Watch every worktree of the current repository. New worktrees are picked
      up automatically. Opens nothing, writes nothing to your repo.
  ahead init [--project] [--remove]
      Install the Claude Code hooks that let each agent see the others.
      Default: your user settings (works in every worktree).
      --project: this repo's .claude/settings.local.json instead.
  ahead mcp
      MCP server for an agent. Register once:
      claude mcp add --scope user ahead -- node ${join(ROOT, "bin", "ahead.js")} mcp

${bold("Team mode")} (several people, each on their own machine — see docs/team-mode.md)
  ahead server                              sync server (AHEAD_HOST, AHEAD_TOKEN, PORT)
  ahead connect <repoPath> <name> <room> [serverUrl]

Docs: ${pkg.homepage || "README.md"}`;

// ---------------------------------------------------------------------------
// ahead up
// ---------------------------------------------------------------------------

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

function hooksInstalled(repoRoot) {
  const files = [
    join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "settings.json"),
    join(repoRoot, ".claude", "settings.local.json"),
    join(repoRoot, ".claude", "settings.json"),
  ];
  return files.some((f) => {
    try {
      return readFileSync(f, "utf8").includes("hooks/pre-edit.sh");
    } catch {
      return false;
    }
  });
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
    if (!hooksInstalled(mainPath)) {
      console.log("");
      console.log(`  ${yellow("!")} Agents can't see each other yet. Run ${bold("ahead init")} once to install the Claude Code hooks.`);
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
        console.log(`${icon} ${bold(k.file)}  ${k.between.join(" ↔ ")}  ${dim(what)}`);
      }
    }
    for (const [key, k] of known) {
      if (!now.has(key)) console.log(`${green("✓")} ${k.file}  ${k.between.join(" ↔ ")}  ${dim("no longer overlapping")}`);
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

const HOOK_FILES = ["hooks/pre-edit.sh", "hooks/session-start.sh"];
const isAheadHook = (h) =>
  h && typeof h.command === "string" && HOOK_FILES.some((f) => h.command.endsWith(f)) &&
  (h.command.startsWith(ROOT) || /ahead/i.test(h.command));

function stripAhead(settings) {
  const hooks = settings.hooks || {};
  for (const event of Object.keys(hooks)) {
    hooks[event] = (hooks[event] || [])
      .map((group) => ({ ...group, hooks: (group.hooks || []).filter((h) => !isAheadHook(h)) }))
      .filter((group) => group.hooks.length);
    if (!hooks[event].length) delete hooks[event];
  }
  if (Object.keys(hooks).length) settings.hooks = hooks;
  else delete settings.hooks;
  return settings;
}

function init(flags) {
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
    target = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "settings.json");
  }

  let settings = {};
  if (existsSync(target)) {
    try {
      settings = JSON.parse(readFileSync(target, "utf8") || "{}");
    } catch (e) {
      fail(`${target} is not valid JSON (${e.message}). Fix it first; Merge Ahead will not overwrite it.`);
    }
    copyFileSync(target, `${target}.ahead-backup`);
  }

  settings = stripAhead(settings);

  if (flags.remove) {
    // Nothing installed means nothing to remove: don't create a settings file
    // (or a ~/.claude directory) just to write an empty object into it.
    if (!existsSync(target)) {
      console.log(`${green("✓")} No Merge Ahead hooks to remove (${target} does not exist).`);
      return;
    }
    writeFileSync(target, JSON.stringify(settings, null, 2) + "\n");
    console.log(`${green("✓")} Removed Merge Ahead's hooks from ${target}`);
    return;
  }

  settings.hooks = settings.hooks || {};
  settings.hooks.SessionStart = [
    ...(settings.hooks.SessionStart || []),
    {
      hooks: [
        {
          type: "command",
          command: join(ROOT, "hooks", "session-start.sh"),
          args: ["${CLAUDE_PROJECT_DIR}"],
          timeout: 5,
        },
      ],
    },
  ];
  settings.hooks.PreToolUse = [
    ...(settings.hooks.PreToolUse || []),
    {
      matcher: "Edit|Write|MultiEdit|NotebookEdit",
      hooks: [
        {
          type: "command",
          command: join(ROOT, "hooks", "pre-edit.sh"),
          args: ["${CLAUDE_PROJECT_DIR}"],
          timeout: 5,
        },
      ],
    },
  ];

  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify(settings, null, 2) + "\n");
  console.log(`${green("✓")} Installed Merge Ahead's Claude Code hooks in ${target}`);
  console.log(dim("  SessionStart: each agent starts knowing what the others are changing."));
  console.log(dim("  PreToolUse:   each edit is checked against the other worktrees (~6 ms, offline)."));
  console.log(dim("  The hooks stay silent in repositories where `ahead up` is not running."));
  console.log(`  Undo any time: ${bold(`ahead init${flags.project ? " --project" : ""} --remove`)}`);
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
    await runScript("connector/mcp.js", rest);
    break;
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
