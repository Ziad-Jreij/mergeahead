// Roadmap 3 — the connector as an MCP server.
//
// This is how a developer's OWN coding agent reads live teammate state. It runs
// on that developer's machine, is spawned by their agent over stdio, and joins
// the same repo room as their connector daemon under the same username — so
// "my tasks" means theirs.
//
// Register it with Claude Code from the repo you're working in:
//
//   claude mcp add ahead -- node /path/to/ahead/connector/mcp.js <username> <repoId>
//
// Then ask your agent things like "who else is editing auth.py?" before it
// writes code, or "pull my open Ahead task" to get the paste-ready prompt
// without copy-pasting from the dashboard.
//
// DIRECTION OF CONTROL — this is the same hard boundary as the advisor. These
// tools only ever *report* state to the developer's agent. Ahead cannot call
// them, cannot push anything through them, and has no channel into any editor.
// The developer's agent pulls, on the developer's initiative. Nothing here
// writes a file, runs git, or mutates server state — the one exception is
// claim_my_task, which is the developer deliberately raising their hand to the
// team, exactly as if they had clicked Claim on the dashboard.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { io } from "socket.io-client";
import { z } from "zod";

const [, , usernameArg, repoIdArg, serverArg] = process.argv;

const username = usernameArg || process.env.AHEAD_USER || "anon";
const repoId = repoIdArg || process.env.AHEAD_REPO || "default-repo";
const serverUrl =
  serverArg || process.env.AHEAD_SERVER || "http://localhost:4000";
const token = process.env.AHEAD_TOKEN || null;

// --- live mirror of the server's snapshot -----------------------------------
// We join as a viewer (asConnector:false) — this process reports no working
// tree of its own; the connector daemon does that.

let snapshot = { repoId, devs: [], conflicts: [], tasks: [], chat: [], trees: {} };
let connected = false;

const socket = io(serverUrl, { transports: ["websocket"] });

socket.on("connect", () => {
  connected = true;
  socket.emit("join", { repoId, username, asConnector: false, token });
});
socket.on("disconnect", () => (connected = false));
socket.on("state", (s) => (snapshot = s));

// Give the socket a moment to deliver a first snapshot before answering.
async function ready() {
  for (let i = 0; i < 40 && !connected; i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  return connected;
}

function text(value) {
  return {
    content: [
      { type: "text", text: JSON.stringify(value, null, 2) },
    ],
  };
}

function offline() {
  return text({
    error: `Not connected to the Ahead server at ${serverUrl}.`,
    hint: "Is the sync server running, and is this developer's connector daemon started?",
  });
}

// --- the MCP server ---------------------------------------------------------

const server = new McpServer({ name: "ahead", version: "0.1.0" });

server.registerTool(
  "get_teammate_changes",
  {
    title: "Get teammate changes",
    description:
      "Live uncommitted working-tree changes for everyone on this repo except you. Use this BEFORE writing code, to avoid generating changes that collide with a teammate's in-progress work.",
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
    description:
      "Which teammates have uncommitted changes in a given file right now. Check this before you edit or refactor a file.",
    inputSchema: {
      file: z
        .string()
        .describe("Repo-relative path, e.g. 'src/auth.py'"),
    },
  },
  async ({ file }) => {
    if (!(await ready())) return offline();
    const editors = snapshot.devs
      .filter((d) => d.changes.some((c) => c.file === file))
      .map((d) => ({
        username: d.username,
        isYou: d.username === username,
        branch: d.branch,
        hunks: d.changes.find((c) => c.file === file)?.hunks || [],
      }));
    return text({ file, editors, nobodyElse: editors.every((e) => e.isYou) });
  }
);

server.registerTool(
  "current_conflicts",
  {
    title: "Current conflicts",
    description:
      "All detected conflicts between developers' uncommitted work on this repo, with severity and the reason.",
    inputSchema: {},
  },
  async () => {
    if (!(await ready())) return offline();
    return text({
      conflicts: snapshot.conflicts,
      mineOnly: snapshot.conflicts.filter((c) => c.between.includes(username)),
    });
  }
);

server.registerTool(
  "my_open_tasks",
  {
    title: "My open Ahead tasks",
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
      note: "The prompt is advice for you to act on in this working tree. Ahead has not changed anything.",
    });
  }
);

server.registerTool(
  "claim_my_task",
  {
    title: "Claim an Ahead task",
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
