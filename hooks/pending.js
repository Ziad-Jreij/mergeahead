// Notes held back from before an edit until after it.
//
// GitHub Copilot's preToolUse hook can only answer with a permission decision
// and its reason: nothing it returns reaches the model as context. Its
// postToolUse hook can (additionalContext). So when the pre-edit check has a
// note for a Copilot agent (another agent is in this file, a call to code
// another agent is re-signing), it is kept here under the tool call's key and
// handed over by hooks/post-edit.js right after the edit. Grok Build (Cursor)
// works the same way: a note sent with its preToolUse "allow" never reached the
// agent in a live test, while postToolUse's additional_context is documented.
//
// One small JSON file per mirror (pending.json), deleted once empty so the
// post-edit shell gate stays a single glob that finds nothing. Entries expire
// after ten minutes: an edit that never completed should not haunt the next one.
// Local files only, like the rest of the hooks' state.

import { readFileSync, writeFileSync, renameSync, rmSync, readdirSync, existsSync } from "fs";
import { join, dirname } from "path";
import { mirrorDir } from "../connector/mirror.js";

const TTL_MS = 10 * 60 * 1000;
const FILE = "pending.json";

function load(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8")) || {};
  } catch {
    return {};
  }
}

function store(file, entries) {
  const now = Date.now();
  const kept = Object.fromEntries(Object.entries(entries).filter(([, e]) => e && now - e.at < TTL_MS).slice(-200));
  try {
    if (!Object.keys(kept).length) return rmSync(file, { force: true });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(kept));
    renameSync(tmp, file);
  } catch {}
}

export function hold(repo, key, context) {
  if (!key || !context) return;
  const file = join(mirrorDir(repo), FILE);
  if (!existsSync(dirname(file))) return;
  const entries = load(file);
  entries[key] = { context, at: Date.now() };
  store(file, entries);
}

// The note for this call, from whichever mirror holds it, removed as it is
// taken. The post-edit hook does not know which worktree the edit was in
// without parsing it again, and there are only ever a few mirrors.
export function take(key) {
  if (!key) return null;
  const root = dirname(mirrorDir("."));
  let dirs = [];
  try {
    dirs = readdirSync(root);
  } catch {
    return null;
  }
  for (const d of dirs) {
    const file = join(root, d, FILE);
    if (!existsSync(file)) continue;
    const entries = load(file);
    const hit = entries[key];
    if (hit) {
      delete entries[key];
      store(file, entries);
      if (Date.now() - hit.at < TTL_MS) return hit.context;
    }
  }
  return null;
}
