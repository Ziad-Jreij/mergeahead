// Durable state, so a restart doesn't erase who is handling what.
//
// docs/design/production.md §6 called for SQLite. This is a deliberate step down, for
// reasons that only became clear at implementation time:
//
//   · better-sqlite3 is a native module. On the target VM that means build
//     tools, and a compile failure at deploy time on the one component whose
//     whole job is to survive restarts.
//   · Node 20 has no built-in node:sqlite (that arrived in 22).
//   · The data is tiny and non-relational: some tasks, some chat, a little
//     per-developer metadata. Tens of kilobytes for a ten-person team. We never
//     query it — we load it once at boot and overwrite it wholesale.
//   · CLAUDE.md's standing rule is no build step unless there's a reason.
//
// A JSON file written atomically covers every requirement here with no
// dependency. Revisit if state ever needs querying, or grows past a megabyte.
//
// What is NOT persisted: pendingByDev. Connectors repopulate their working-tree
// diff within a second of reconnecting, and a stale diff is worse than none —
// it would show teammates work that may no longer exist.

import { writeFileSync, readFileSync, existsSync, renameSync, unlinkSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// Resolved per call, not captured at import. A module-level constant is read
// once, at first import — so anything that sets AHEAD_STATE_FILE later (a test
// isolating itself, a restart under a different config) was silently ignored
// and kept writing to the original path.
const stateFilePath = () =>
  process.env.AHEAD_STATE_FILE || join(root, ".ahead-state.json");
const saveDebounceMs = () => Number(process.env.AHEAD_SAVE_DEBOUNCE_MS || 2000);

// Keep the file bounded. Finished tasks are useful for a short while (an owner
// glancing back at what they just closed), not forever.
const MAX_DONE_TASKS = 100;
const MAX_CHAT = 500;

let timer = null;
let source = null;   // () => Map of repoId -> repo

export function configure(getState) {
  source = getState;
}

function serialize() {
  const out = {};
  for (const [repoId, repo] of source()) {
    const done = repo.tasks.filter((t) => t.status === "done").slice(-MAX_DONE_TASKS);
    const liveTasks = repo.tasks.filter((t) => t.status !== "done");
    out[repoId] = {
      tasks: [...done, ...liveTasks],
      chat: repo.chat.slice(-MAX_CHAT),
      // Identity and git position survive; live diffs deliberately do not.
      metaByDev: Object.fromEntries(
        Object.entries(repo.metaByDev).map(([devId, m]) => [
          devId,
          {
            username: m.username, branch: m.branch, remote: m.remote,
            head: m.head, base: m.base, pushedHead: m.pushedHead,
            lastSeen: m.lastSeen, online: false,
          },
        ])
      ),
    };
  }
  return { version: 1, savedAt: Date.now(), repos: out };
}

// Atomic: a half-written file after a crash mid-save would be worse than no
// file, so write beside the target and rename over it.
function writeNow() {
  if (!source) return;
  const file = stateFilePath();
  const tmp = `${file}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(serialize()), "utf8");
    renameSync(tmp, file);
  } catch (err) {
    console.error("[ahead] could not save state:", err.message);
    try { unlinkSync(tmp); } catch {}
  }
}

export function save() {
  clearTimeout(timer);
  timer = setTimeout(writeNow, saveDebounceMs());
  timer.unref?.();
}

export function flush() {
  clearTimeout(timer);
  writeNow();
}

// Returns { repoId: { tasks, chat, metaByDev } } or null. Never throws: a
// corrupt or unreadable state file must not stop the server from starting.
export function load() {
  const file = stateFilePath();
  if (!existsSync(file)) return null;
  try {
    const data = JSON.parse(readFileSync(file, "utf8"));
    if (!data || data.version !== 1 || !data.repos) return null;
    return data.repos;
  } catch (err) {
    console.error(`[ahead] state file unreadable, starting fresh: ${err.message}`);
    return null;
  }
}

export { stateFilePath as stateFile };
