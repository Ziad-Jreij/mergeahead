// Conflict detection.
//
// Two layers, deliberately separated:
//
//   1. The heuristic layer (`classifyPair` / `detectAll`) is pure and
//      synchronous: same file + overlapping line ranges -> "hard", same file
//      different ranges -> "soft", different files -> none. The server calls it
//      on every update so the dashboard always has an instant answer.
//
//   2. The semantic layer (`detectAllSemantic`) is async and upgrades those
//      results with the Claude API: it compares what each dev actually did at
//      the function/symbol level and can promote a "soft" to "hard" (Alice
//      changed login()'s signature, Bob renamed the function login() calls) or
//      demote it to no conflict at all (two unrelated functions in one file).
//
// Layer 2 returns the exact same `{ file, level, reason, between }` shape as
// layer 1, so nothing downstream changes. If there's no API key or the call
// fails, layer 2 returns the heuristic verdict unchanged — the dashboard never
// goes blank on a network error.

import { createHash } from "crypto";
import { recordOk, recordError } from "./aiStatus.js";
import { requestShape, classifyModel } from "./model.js";
import { baseSpan, collide, hasBase } from "./hunks.js";

// Classification is the HIGH-FREQUENCY call: it fires whenever any two devs'
// shared-file diffs change, so it dominates the bill. It is also a bounded
// three-way judgement whose output the user never reads directly — they see a
// colour on a chip. That makes it the right place for a cheap model.
//
// The advisor (server/advisor.js) is the opposite: rare, and its output is the
// product. It defaults to Opus. See docs/design/production.md §3.
//
// The default lives in server/model.js (classifyModel).

// Never let one hot file fan out into dozens of simultaneous requests. Ten devs
// on one file is 45 pairs; uncapped that is 45 parallel calls and a 429 storm.
const MAX_CONCURRENT = Number(process.env.AHEAD_MAX_CONCURRENT || 4);

// Bound how long a single call can hold a slot. The SDK default is 10 minutes
// with 2 retries (~30 min worst case), which would pin a conflict's task slot
// in server/index.js for the whole time.
const REQUEST_TIMEOUT_MS = Number(process.env.AHEAD_REQUEST_TIMEOUT_MS || 45000);

// Tiny semaphore — no dependency, and the queue is naturally short because the
// caller only asks about conflicts that actually exist.
function createLimiter(max) {
  let active = 0;
  const queue = [];
  const pump = () => {
    if (active >= max || queue.length === 0) return;
    active++;
    const { fn, resolve, reject } = queue.shift();
    fn().then(resolve, reject).finally(() => {
      active--;
      pump();
    });
  };
  return (fn) =>
    new Promise((resolve, reject) => {
      queue.push({ fn, resolve, reject });
      pump();
    });
}

const limit = createLimiter(MAX_CONCURRENT);

// Compare in the committed file's coordinates when both hunks carry them; see
// server/hunks.js for why working-tree line numbers drift between trees.
function rangesOverlap(a, b) {
  if (hasBase(a) && hasBase(b)) return collide(baseSpan(a), baseSpan(b));
  return a.start <= b.end && b.start <= a.end;
}

// ---------------------------------------------------------------------------
// Layer 1 — pure heuristic
// ---------------------------------------------------------------------------

// Each "change" is: { file, hunks: [{ start, end }], summary, patch? }
// hunks are line ranges in the working tree that differ from HEAD.
export function classifyPair(devAId, changesA, devBId, changesB) {
  const conflicts = [];
  const byFileB = new Map();
  for (const c of changesB) byFileB.set(c.file, c);

  for (const ca of changesA) {
    const cb = byFileB.get(ca.file);
    if (!cb) continue; // different files, no conflict

    // Git cannot merge two versions of a binary file line by line: any two
    // changes to one collide, and such a change has no hunks to compare.
    let hard = Boolean(ca.binary || cb.binary);
    for (const ha of hard ? [] : ca.hunks) {
      for (const hb of cb.hunks) {
        if (rangesOverlap(ha, hb)) {
          hard = true;
          break;
        }
      }
      if (hard) break;
    }

    conflicts.push({
      file: ca.file,
      level: hard ? "hard" : "soft",
      between: [devAId, devBId],
      reason: hard
        ? ca.binary || cb.binary
          ? "Both changed the same binary file; git cannot merge it."
          : "Both editing overlapping lines in the same file."
        : "Both editing the same file, but different sections.",
    });
  }
  return conflicts;
}

// Agent mode: each agent's changes against what landed on the main checkout
// since its branch started (connector/gitDiff.js getUpstreamChanges). Both
// sides are diffs from the same branch point, so the line rules are the same
// as between two agents.
//
//   devs: [{ username, changes, upstream: { head, commits, changes } }]
//   -> [{ username, file, level, reason, commits, head, hunks }]
export function mainMoved(devs = []) {
  const out = [];
  for (const d of devs) {
    const up = d.upstream;
    if (!up || !Array.isArray(up.changes) || !up.changes.length) continue;
    const landed = new Map(up.changes.map((c) => [c.file, c]));
    for (const c of classifyPair(d.username, d.changes || [], "main", up.changes)) {
      out.push({
        username: d.username,
        file: c.file,
        level: c.level,
        reason: c.level === "hard"
          ? "The main branch changed the same lines since this branch started."
          : "The main branch changed this file, in other places, since this branch started.",
        commits: up.commits || 0,
        head: up.head || null,
        hunks: landed.get(c.file)?.hunks || [],
        ...(landed.get(c.file)?.binary ? { binary: true } : {}),
        excerpt: landed.get(c.file)?.patch ? landed.get(c.file).patch.slice(0, 1200) : null,
      });
    }
  }
  return out;
}

// Given a map of devId -> changes[], produce all pairwise conflicts.
export function detectAll(pendingByDev) {
  const devs = Object.keys(pendingByDev);
  const all = [];
  for (let i = 0; i < devs.length; i++) {
    for (let j = i + 1; j < devs.length; j++) {
      const a = devs[i];
      const b = devs[j];
      all.push(...classifyPair(a, pendingByDev[a], b, pendingByDev[b]));
    }
  }
  return all;
}

// ---------------------------------------------------------------------------
// Layer 2 — semantic upgrade via the Claude API
// ---------------------------------------------------------------------------

// Cached by a hash of the two patches, so we only pay for a call when the
// shared-file diffs actually change — not on every keystroke.
const semanticCache = new Map();
const MAX_CACHE = 500;

let clientPromise = null;

// Lazily construct the SDK client so the module stays importable (and the
// heuristic stays usable) with no key and no network.
async function getClient() {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  if (!clientPromise) {
    clientPromise = import("@anthropic-ai/sdk")
      .then((m) => new m.default())
      .catch(() => null);
  }
  return clientPromise;
}

function cacheKey(file, patchA, patchB) {
  return createHash("sha256")
    .update(file)
    .update("\u0000")
    .update(patchA || "")
    .update("\u0000")
    .update(patchB || "")
    .digest("hex");
}

function remember(key, value) {
  if (semanticCache.size >= MAX_CACHE) {
    semanticCache.delete(semanticCache.keys().next().value);
  }
  semanticCache.set(key, value);
  return value;
}

const VERDICT_SCHEMA = {
  type: "object",
  properties: {
    level: {
      type: "string",
      enum: ["hard", "soft", "none"],
      description:
        "hard = the two edits contradict or depend on each other and cannot both land unchanged; soft = same file, related area, worth a heads-up; none = the edits are genuinely independent.",
    },
    reason: {
      type: "string",
      description:
        "One short sentence naming the specific symbols involved, e.g. \"Alice changed login()'s signature while Bob renamed check(), which login() calls.\"",
    },
  },
  required: ["level", "reason"],
  additionalProperties: false,
};

const SYSTEM = `You classify whether two developers' uncommitted edits to the same file will collide.

You are given both developers' unified diffs for one shared file. Judge at the
symbol level, not the line level: two edits to different lines still collide if
one changes a function the other calls, renames something the other references,
or alters a shared contract (signature, return shape, constant, schema).

- "hard": the edits contradict or depend on each other. Merging both verbatim
  would break something, or one dev's change invalidates the other's assumption.
- "soft": same file and related territory, but both changes survive a merge
  untouched. Worth a heads-up, not a blocker.
- "none": the edits are genuinely independent — unrelated functions, unrelated
  concerns — and neither developer needs to know about the other's work.

Name the actual symbols in your reason. Be specific and terse.`;

// Ask the model about one shared file. Returns { level, reason } or null on
// any failure (no key, network error, malformed response).
async function classifyFileSemantic(file, nameA, patchA, nameB, patchB) {
  if (!patchA || !patchB) return null;

  const key = cacheKey(file, patchA, patchB);
  if (semanticCache.has(key)) return semanticCache.get(key);

  const client = await getClient();
  if (!client) return null;

  const model = classifyModel();

  return limit(async () => {
    // The conflict may have been reconciled while we waited for a slot.
    if (semanticCache.has(key)) return semanticCache.get(key);

    try {
      const response = await client.messages.create(
        {
          model,
          max_tokens: 4000,
          ...requestShape(model, {
            format: { type: "json_schema", schema: VERDICT_SCHEMA },
            effort: "low",
          }),
          system: SYSTEM,
          messages: [
            {
              role: "user",
              content: `File: ${file}

--- ${nameA}'s uncommitted diff ---
${patchA}

--- ${nameB}'s uncommitted diff ---
${patchB}`,
            },
          ],
        },
        { timeout: REQUEST_TIMEOUT_MS }
      );

      recordOk("classify", model, response.usage);

      const text = response.content
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("");

      const verdict = JSON.parse(text);
      if (!["hard", "soft", "none"].includes(verdict.level)) {
        recordError("classify", model, new Error("model returned an unusable level"));
        return null;
      }
      return remember(key, { level: verdict.level, reason: verdict.reason });
    } catch (err) {
      // Still falls back to the heuristic — but no longer silently. A bad key,
      // a 429, and a healthy fallback used to look identical from outside.
      const e = recordError("classify", model, err);
      console.error(`[ahead] classify failed (${e.status || e.name}): ${e.message}`);
      return null;
    }
  });
}

// Async counterpart to detectAll(). Runs the heuristic first, then upgrades
// each conflict with a semantic verdict where one is available.
//
// `metaByDev` (devId -> { username }) is optional and only used to give the
// model human names in the prompt.
export async function detectAllSemantic(pendingByDev, metaByDev = {}) {
  const heuristic = detectAll(pendingByDev);
  if (!heuristic.length) return heuristic;

  const nameOf = (devId) => metaByDev[devId]?.username || devId;
  const patchOf = (devId, file) =>
    (pendingByDev[devId] || []).find((c) => c.file === file)?.patch;

  const upgraded = await Promise.all(
    heuristic.map(async (c) => {
      const [a, b] = c.between;
      const verdict = await classifyFileSemantic(
        c.file,
        nameOf(a),
        patchOf(a, c.file),
        nameOf(b),
        patchOf(b, c.file)
      );
      if (!verdict) return c; // heuristic stands
      if (verdict.level === "none") return null; // model cleared it
      return { ...c, level: verdict.level, reason: verdict.reason };
    })
  );

  return upgraded.filter(Boolean);
}
