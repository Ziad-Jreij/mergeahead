// Roadmap 3 — the connector as an MCP server.
//
// This is how a developer's OWN coding agent reads live teammate state. It runs
// on that developer's machine, is spawned by their agent over stdio, and joins
// the same repo room as their connector daemon under the same username — so
// "my tasks" means theirs.
//
// Register it with Claude Code. In agent mode (`ahead up`) no arguments are
// needed - the server works out which worktree it was started in, and uses the
// same name `ahead up` gave that worktree:
//
//   claude mcp add --scope user ahead -- node /path/to/ahead/bin/ahead.js mcp
//
// In team mode, name yourself and the room explicitly:
//
//   claude mcp add ahead -- node /path/to/ahead/connector/mcp.js <username> <repoId> [serverUrl]
//
// Then ask your agent things like "who else is editing auth.py?" before it
// writes code, or "pull my open Merge Ahead task" to get the paste-ready prompt
// without copy-pasting from the dashboard.
//
// DIRECTION OF CONTROL — this is the same hard boundary as the advisor. These
// tools only ever *report* state to the developer's agent. Merge Ahead cannot call
// them, cannot push anything through them, and has no channel into any editor.
// The developer's agent pulls, on the developer's initiative. Nothing here
// writes a file, runs git, or mutates server state — the one exception is
// claim_my_task, which is the developer deliberately raising their hand to the
// team, exactly as if they had clicked Claim on the dashboard.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { io } from "socket.io-client";
import { z } from "zod";

import { detectIdentity, canonicalPath } from "./worktrees.js";
import { ownerOf } from "../hooks/overlap.js";
import { relative, isAbsolute, sep } from "path";
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { changedSymbols, usesSymbol, symbolLabel } from "../server/symbols.js";

// --cwd <dir>: where the agent's project is, for editors that start MCP servers
// somewhere else (Cursor: `--cwd ${workspaceFolder}`). An editor that does not
// fill the variable in passes it literally; then fall back to the folders the
// editor reports, then to our own working directory.
const argv = process.argv.slice(2);
let cwdArg = null;
const at = argv.findIndex((a) => a === "--cwd" || a.startsWith("--cwd="));
if (at !== -1) {
  const joined = argv[at].startsWith("--cwd=");
  cwdArg = joined ? argv[at].slice("--cwd=".length) : argv[at + 1];
  argv.splice(at, joined ? 1 : 2);
}
const [usernameArg, repoIdArg, serverArg] = argv;
const startDir = [cwdArg, ...String(process.env.WORKSPACE_FOLDER_PATHS || "").split(/[,;]/), process.cwd()]
  .find((d) => d && !d.includes("${") && existsSync(d));

// No arguments: agent mode. Derive "me" and the room from the worktree this
// process was started in (Claude Code starts MCP servers in the project dir).
const detected =
  usernameArg || process.env.AHEAD_USER ? null : await detectIdentity(startDir);

const username = usernameArg || process.env.AHEAD_USER || detected?.name || "anon";
const repoId = repoIdArg || process.env.AHEAD_REPO || detected?.repoId || "default-repo";
const myRoot = detected?.path || startDir;
const serverUrl =
  serverArg || process.env.AHEAD_SERVER || `http://127.0.0.1:${process.env.PORT || 4000}`;
const token = process.env.AHEAD_TOKEN || null;

// --- live mirror of the server's snapshot -----------------------------------
// We join as a viewer (asConnector:false) — this process reports no working
// tree of its own; the connector daemon does that.

let snapshot = { repoId, devs: [], conflicts: [], tasks: [], chat: [], trees: {} };
// Ready only once a real snapshot has arrived. Being connected is not enough:
// answering from the empty placeholder above says "nobody is editing this
// file" before we know, which is the one answer that must never be a guess.
let live = false;
let refused = null;

const socket = io(serverUrl, { transports: ["websocket"] });

socket.on("connect", () => {
  socket.emit("join", { repoId, username, asConnector: false, token });
});
socket.on("disconnect", () => (live = false));
socket.on("state", (s) => {
  snapshot = s;
  live = true;
  refused = null;
});
socket.on("rejected", ({ reason } = {}) => (refused = reason || "rejected"));

async function ready() {
  for (let i = 0; i < 40 && !live && !refused; i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  return live;
}

function text(value) {
  return {
    content: [
      { type: "text", text: JSON.stringify(value, null, 2) },
    ],
  };
}

function offline() {
  if (refused) {
    return text({
      error: `The Merge Ahead server at ${serverUrl} refused this MCP server: ${refused}.`,
      hint: "Set AHEAD_TOKEN for the MCP server to the same value the server uses.",
    });
  }
  return text({
    error: `Not connected to the Merge Ahead server at ${serverUrl}.`,
    hint: "Is the sync server running, and is this developer's connector daemon started?",
  });
}

// --- the MCP server ---------------------------------------------------------

// The package's own version, so MCP clients see the release they are running.
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const server = new McpServer({ name: "ahead", version });

// Every tool but claim_my_task only reads. Saying so lets a client that
// honours the hint (GitHub Copilot reports it with each permission request)
// treat these calls like reading a file instead of asking each time.
const READ_ONLY = { readOnlyHint: true, openWorldHint: false };

server.registerTool(
  "get_teammate_changes",
  {
    title: "Get teammate changes",
    annotations: READ_ONLY,
    description:
      "Live changes in progress (not merged yet) for everyone on this repo except you. Use this BEFORE writing code, to avoid generating changes that collide with a teammate's in-progress work.",
    inputSchema: {},
  },
  async () => {
    if (!(await ready())) return offline();
    const others = snapshot.devs
      .filter((d) => d.username !== username)
      .map((d) => ({
        username: d.username,
        branch: d.branch,
        online: d.online !== false,
        files: d.changes.map((c) => ({
          file: c.file,
          hunks: c.hunks,
          summary: c.summary,
        })),
      }));
    return text({ repoId: snapshot.repoId, teammates: others });
  }
);

server.registerTool(
  "whos_editing",
  {
    title: "Who's editing this file",
    annotations: READ_ONLY,
    description:
      "Which agents or teammates have changes in progress in a given file right now. Check this before you edit or refactor a file.",
    inputSchema: {
      file: z
        .string()
        .describe("Repo-relative path, e.g. 'src/auth.py'"),
    },
  },
  async ({ file: raw }) => {
    if (!(await ready())) return offline();
    const { file, me } = locate(raw);
    const editors = snapshot.devs
      .filter((d) => d.changes.some((c) => c.file === file))
      .map((d) => ({
        username: d.username,
        isYou: d.username === me,
        branch: d.branch,
        hunks: d.changes.find((c) => c.file === file)?.hunks || [],
      }));
    return text({ file, editors, nobodyElse: editors.every((e) => e.isYou) });
  }
);

// Accept "src/a.py", "./src/a.py" or an absolute path inside any watched worktree.
// Where a path is, and whose worktree that makes it. An absolute path inside
// another agent's worktree (one MCP server shared by several Cursor agents,
// each in its own worktree) speaks for THAT agent: its own changes are not
// "someone else's", and everyone else's are.
function locate(raw) {
  let f = String(raw).trim();
  let me = username;
  if (isAbsolute(f)) {
    const roots = Object.fromEntries(
      (snapshot.devs || []).filter((d) => d.worktree).map((d) => [d.username, d.worktree])
    );
    let where = f;
    let owner = ownerOf(where, roots);
    if (!owner) {
      where = canonicalPath(f); // worktree roots are stored with symlinks resolved
      owner = ownerOf(where, roots);
    }
    if (owner) {
      me = owner.name;
      f = relative(owner.root, where);
    } else {
      const rel = relative(myRoot, f);
      if (!rel.startsWith("..")) f = rel;
    }
  }
  return { file: f.split(sep).join("/").replace(/^\.\//, ""), me };
}

server.registerTool(
  "check_files",
  {
    title: "Check files before editing",
    annotations: READ_ONLY,
    description:
      "Before you start a change, pass every file you plan to edit or create. For each one, returns a status: 'in use' (another agent or teammate has work in progress in it, with their lines and a short excerpt of their diff), 'check' (it changed on the main branch since your branch started, or it uses a function or field someone is changing; details included), or 'clear'. Use this when planning a change so you can avoid, or deliberately coordinate with, work already in progress.",
    inputSchema: {
      files: z
        .array(z.string())
        .min(1)
        .describe("Repo-relative or absolute paths, e.g. ['src/auth.py', 'src/api/users.py']"),
    },
  },
  async ({ files }) => {
    if (!(await ready())) return offline();
    let asWho = username;
    const results = files.map((raw) => {
      const { file, me } = locate(raw);
      asWho = me;
      const others = snapshot.devs
        .filter((d) => d.username !== me && d.online !== false)
        .map((d) => ({ d, c: (d.changes || []).find((c) => c.file === file) }))
        .filter((x) => x.c)
        .map(({ d, c }) => ({
          who: d.username,
          branch: d.branch,
          // Their lines in their tree; the committed-file coordinates are
          // for Merge Ahead's own comparisons, not for the agent to read.
          lines: (c.hunks || []).map(({ start, end }) => ({ start, end })),
          newFile: Boolean(c.untracked),
          diffExcerpt: c.patch
            ? c.patch
                .split("\n")
                .filter((l) => !/^(diff --git|index |--- |\+\+\+ )/.test(l))
                .slice(0, 20)
                .join("\n")
            : null,
        }));
      // Agent mode: has this file changed on the main branch since this
      // branch started, and does it already use code someone is changing?
      const meDev = snapshot.devs.find((d) => d.username === me);
      const landed = (meDev?.upstream?.changes || []).find((c) => c.file === file);
      const changedOnMain = landed
        ? { commits: meDev.upstream.commits || 0, lines: (landed.hunks || []).map(({ start, end }) => ({ start, end })) }
        : null;
      const definitions = [
        ...(snapshot.symbols || []).filter((s) => s.username !== me),
        ...(meDev?.upstream?.changes || []).flatMap((c) => changedSymbols(c.file, c.patch).map((s) => ({ ...s, username: "main", landed: true }))),
      ].filter((s) => s.file !== file);
      let content = null;
      try {
        content = readFileSync(join(meDev?.worktree || myRoot, file), "utf8");
      } catch {}
      const usesChangedCode = content
        ? definitions.filter((s) => usesSymbol(content, s)).map((s) => ({
            symbol: symbolLabel(s), file: s.file, changedBy: s.landed ? "the main branch" : s.username,
            kind: s.kind, before: s.before, after: s.after,
          }))
        : [];
      const status = others.length ? "in use" : changedOnMain || usesChangedCode.length ? "check" : "clear";
      return { file, status, others, ...(changedOnMain ? { changedOnMain } : {}), ...(usesChangedCode.length ? { usesChangedCode } : {}) };
    });
    return text({
      me: asWho,
      results,
      note: "Merge Ahead is read-only. 'in use': another agent has work in progress in the file (not merged yet). You can still edit it: keep to other lines, and tell the user before changing theirs. " +
        "'check': the file changed on the main branch since your branch started (rebase first), or it uses a function or field someone is changing (write against the new version).",
    });
  }
);

server.registerTool(
  "current_conflicts",
  {
    title: "Current conflicts",
    annotations: READ_ONLY,
    description:
      "All detected conflicts between everyone's work in progress on this repo, with severity and the reason.",
    inputSchema: {},
  },
  async () => {
    if (!(await ready())) return offline();
    return text({
      conflicts: snapshot.conflicts,
      mineOnly: snapshot.conflicts.filter((c) => c.between.includes(username)),
      // Agent mode: code in one agent's change that uses a definition another
      // agent (or the main branch) changed, and agents behind the main branch.
      crossFile: snapshot.crossfile || [],
      behindMain: (snapshot.drift || []).map(({ excerpt, hunks, ...d }) => d),
    });
  }
);

server.registerTool(
  "my_open_tasks",
  {
    title: "My open Merge Ahead tasks",
    annotations: READ_ONLY,
    description:
      "Advisor tasks assigned to you, each with a ready-to-paste prompt describing the reconciliation to perform in your own working tree. Returns unclaimed tasks that involve you as well, so you can see what is waiting.",
    inputSchema: {},
  },
  async () => {
    if (!(await ready())) return offline();
    const tasks = snapshot.tasks.filter(
      (t) => t.owner === username || (!t.owner && t.between.includes(username))
    );
    return text({
      tasks: tasks.map((t) => ({
        id: t.id,
        title: t.title,
        file: t.file,
        severity: t.severity,
        status: t.status,
        mine: t.owner === username,
        between: t.between,
        prompt: t.prompt,
      })),
      note: "The prompt is advice for you to act on in this working tree. Merge Ahead has not changed anything.",
    });
  }
);

server.registerTool(
  "claim_my_task",
  {
    title: "Claim a Merge Ahead task",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description:
      "Tell the team you are taking a task, exactly as clicking Claim on the dashboard does. Use only when the developer has said they want it.",
    inputSchema: {
      taskId: z.string().describe("Task id from my_open_tasks"),
    },
  },
  async ({ taskId }) => {
    if (!(await ready())) return offline();
    socket.emit("claim_task", { taskId });
    return text({ claimed: taskId, by: username });
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);

// stdout is the MCP channel — never log to it.
console.error(`[ahead-mcp] ${username} @ ${repoId} -> ${serverUrl}`);
