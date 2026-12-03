// Contract extraction — what did this diff change about the PUBLIC surface?
//
// This is the core of the agent coordination layer (docs/design/roadmap.md §1). Everything
// else is plumbing around the answer to one question:
//
//   "If I merge this branch, what could break in code I haven't seen?"
//
// Two layers, same shape as server/conflicts.js:
//
//   1. extractHeuristic() — pure, synchronous, no API key. Scans changed lines
//      for definition-shaped text. Crude, language-agnostic, always available.
//      This is what Tier 0 ships with.
//
//   2. extractSemantic() — asks the model to read the diff and name the contract
//      changes properly, including before/after shape and whether existing
//      callers break. Falls back to layer 1 on any failure.
//
// Layer 2 is language-agnostic on purpose. A compiler-based extractor is more
// precise but must be written per language; the model works on whatever the
// customer actually writes, from day one. The TypeScript compiler layer
// (docs/design/roadmap.md Phase 1.5) becomes ground truth later and corrects this one.
//
// AFFORDABLE BECAUSE IT IS RARE. This runs when a developer pushes, not on every
// keystroke — roughly ten times per developer per day. That is what makes a
// model call reasonable here when it was not for conflict classification.
//
// READ-ONLY, like the advisor: no git, no fs, no child_process. Diff text in,
// structured data out.

import { createHash } from "crypto";
import { recordOk, recordError } from "./aiStatus.js";
import { requestShape, extractModel } from "./model.js";

const REQUEST_TIMEOUT_MS = Number(process.env.AHEAD_REQUEST_TIMEOUT_MS || 45000);

let clientPromise = null;
async function getClient() {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  if (!clientPromise) {
    clientPromise = import("@anthropic-ai/sdk")
      .then((m) => new m.default())
      .catch(() => null);
  }
  return clientPromise;
}

// ---------------------------------------------------------------------------
// Layer 1 — heuristic
// ---------------------------------------------------------------------------

// Definition-shaped lines across the languages a team is plausibly using. This
// is deliberately shallow: it finds NAMES that were defined and changed, not
// shapes. It exists so Tier 0 and offline mode report something real.
const DEF_PATTERNS = [
  // python
  /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/,
  /^\s*class\s+([A-Za-z_]\w*)/,
  // js / ts
  /^\s*export\s+(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/,
  /^\s*export\s+(?:const|let|var|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/,
  /^\s*(?:export\s+)?(?:interface|type)\s+([A-Za-z_$][\w$]*)/,
  // go
  /^\s*func\s+(?:\([^)]*\)\s*)?([A-Z]\w*)\s*\(/,
  /^\s*type\s+([A-Z]\w*)\s+(?:struct|interface)/,
  // java / c# / kotlin
  /^\s*(?:public|protected)\s+[\w<>\[\],\s]+\s+([A-Za-z_]\w*)\s*\(/,
  // ruby
  /^\s*def\s+(?:self\.)?([a-z_]\w*[?!]?)/,
  // rust
  /^\s*pub\s+(?:async\s+)?fn\s+([a-z_]\w*)/,
  /^\s*pub\s+(?:struct|enum|trait)\s+([A-Za-z_]\w*)/,
];

function definedName(line) {
  // Strip the leading +/- so the same patterns work on both sides.
  const body = line.slice(1);
  for (const re of DEF_PATTERNS) {
    const m = body.match(re);
    if (m) return m[1];
  }
  return null;
}

// Returns [{ symbol, kind, file, before, after, breaking, confidence, note }]
export function extractHeuristic(file, patch) {
  if (!patch) return [];

  const removed = new Map(); // name -> the '-' line it came from
  const added = new Map(); //   name -> the '+' line it came from

  for (const line of patch.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line[0] !== "+" && line[0] !== "-") continue;
    const name = definedName(line);
    if (!name) continue;
    (line[0] === "-" ? removed : added).set(name, line.slice(1).trim());
  }

  const out = [];
  for (const [name, before] of removed) {
    if (added.has(name)) {
      out.push({
        symbol: name,
        kind: "signature_changed",
        file,
        before,
        after: added.get(name),
        replacement: null,
        // Cannot tell from text alone whether callers actually break.
        breaking: null,
        confidence: "low",
        note: `Definition of ${name} changed.`,
      });
      added.delete(name);
    } else {
      out.push({
        symbol: name,
        kind: "removed",
        file,
        before,
        after: null,
        replacement: null,
        breaking: true,
        confidence: "low",
        note: `${name} is no longer defined here.`,
      });
    }
  }
  for (const [name, after] of added) {
    out.push({
      symbol: name,
      kind: "added",
      file,
      before: null,
      after,
      replacement: null,
      breaking: false,
      confidence: "low",
      note: `${name} was added.`,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Layer 2 — model extraction
// ---------------------------------------------------------------------------

const cache = new Map();
const MAX_CACHE = 500;

function cacheKey(file, patch) {
  return createHash("sha256").update(file).update(" ").update(patch).digest("hex");
}

function remember(key, value) {
  if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value);
  cache.set(key, value);
  return value;
}

const CHANGE_SCHEMA = {
  type: "object",
  properties: {
    changes: {
      type: "array",
      description:
        "Public-contract changes visible in this diff. Empty when the diff only touches internals.",
      items: {
        type: "object",
        properties: {
          symbol: {
            type: "string",
            description:
              'The name another file would reference, written as it appears in code. Qualify members with their owner, e.g. "Session.user", "login", "POST /api/orders", "users.email".',
          },
          kind: {
            type: "string",
            enum: [
              "added",
              "removed",
              "renamed",
              "signature_changed",
              "type_changed",
              "behaviour_changed",
            ],
          },
          before: { type: "string", description: "Shape before the change; empty string if newly added." },
          after: { type: "string", description: "Shape after the change; empty string if removed." },
          replacement: {
            type: "string",
            description:
              "If this symbol was replaced by another, the replacement's name. Empty string otherwise.",
          },
          breaking: {
            type: "boolean",
            description:
              "True if code elsewhere that uses this symbol the old way would now be wrong — whether it fails to compile, throws at runtime, or silently does the wrong thing.",
          },
          confidence: { type: "string", enum: ["high", "medium", "low"] },
          note: {
            type: "string",
            description: "One short sentence another developer's agent can act on.",
          },
        },
        required: ["symbol", "kind", "breaking", "confidence", "note"],
        additionalProperties: false,
      },
    },
  },
  required: ["changes"],
  additionalProperties: false,
};

const SYSTEM = `You read a diff and report what it changes about the file's PUBLIC CONTRACT.

The public contract is anything code elsewhere could depend on:
- exported / public functions, methods, classes
- public fields and properties, and their types
- function signatures, parameters, defaults, return shapes
- HTTP routes, request and response shapes
- database columns, schema fields, migrations
- message/event payload shapes
- exported constants and enum values

It is NOT: local variables, private helpers, internal refactors, comments,
formatting, tests, or logging. If a diff only touches those, return no changes.
An empty list is the correct and common answer — most diffs change nothing public.

Report at most the 8 most significant changes in one diff. A large diff with
dozens of findings is almost always one underlying change described many times —
name the underlying change instead.

Three exclusions people get wrong, so be explicit about them:
- A name starting with an underscore is private by convention. Never report it,
  not even as "added". If you find yourself writing that something is private,
  that is the signal to omit it rather than to explain it.
- A pure refactor is not a contract change. If a function was rewritten but
  callers cannot observe any difference, report nothing for it — do not report
  it as behaviour_changed with breaking false. behaviour_changed is for cases
  where what a caller observes actually differs.
- A file under a tests directory, or a function named test_*, defines no public
  contract.

THE TEST FOR "breaking" — apply it literally, and reject anything that fails it:

    Would a developer on another branch have to EDIT THEIR CODE
    because of this change?

Not "does the system behave differently". Not "is this important". Whether some
other file has to be modified.

breaking = true:
- a function, class, method or constant removed or renamed — callers must change
- a signature change that invalidates existing calls — a required parameter
  added, a parameter removed or reordered
- a field renamed, removed, or retyped — readers must change
- a return shape changed — consumers must change
- an endpoint, route, event name or queue name removed or renamed
- a schema change: a column added, removed, renamed, or reordered
- a value whose MEANING changed so that callers must now use it differently —
  e.g. a field that held a user id now holds an account id, so users.get(x)
  must become accounts.get(x). This is the dangerous one, because it compiles
  and passes tests.

breaking = false (report as non-breaking, or not at all):
- configuration values, thresholds, hyperparameters, model names, timeouts,
  retry counts, feature flags. The system behaves differently; no caller is
  edited.
- user-facing text, labels, copy, prompts, branding, translations
- internal logic rewritten behind the same interface
- reordering or adding internal steps in a workflow, rule, or pipeline
- data rows added, removed or changed — as opposed to the SCHEMA of that data
- logging, metrics emitted, comments, formatting
- anything private by convention (a leading underscore)

If you cannot name the edit another developer would have to make, it is not
breaking. Say so by setting breaking false rather than by reaching for a reason.

Be conservative. Report only what the diff actually shows. A diff carries limited
surrounding context, so where you cannot see enough to be sure, still report the
change but set confidence "low" and say what you are unsure about in the note.
Never invent a symbol you cannot see.

The note is read by another developer's coding agent, which has none of this
context. Make it self-contained and specific: name the symbol and say what to do.`;

// Extract contract changes from one file's diff.
// Returns the same array shape as extractHeuristic(). Never throws.
export async function extractSemantic(file, patch, { branch, username } = {}) {
  if (!patch) return [];

  const key = cacheKey(file, patch);
  if (cache.has(key)) return cache.get(key);

  const client = await getClient();
  if (!client) return extractHeuristic(file, patch);

  const model = extractModel();

  try {
    const response = await client.messages.create(
      {
        model,
        // A commit with many findings truncated the JSON mid-string at 4000,
        // which surfaces as a parse failure and silently degrades that file to
        // the heuristic. The 8-item cap in the prompt is the real fix; this is
        // the margin behind it.
        max_tokens: 8000,
        // Shape depends on the model: adaptive thinking and effort are 4.6+
        // only, and a hard 400 on anything older. See server/model.js.
        ...requestShape(model, {
          format: { type: "json_schema", schema: CHANGE_SCHEMA },
          effort: "low",
        }),
        system: SYSTEM,
        messages: [
          {
            role: "user",
            content: `File: ${file}${branch ? `\nBranch: ${branch}` : ""}${
              username ? `\nAuthor: ${username}` : ""
            }

${patch}`,
          },
        ],
      },
      { timeout: REQUEST_TIMEOUT_MS }
    );

    recordOk("extract", model, response.usage);

    const text = response.content
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("");
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed.changes)) return extractHeuristic(file, patch);

    const changes = parsed.changes.map((c) => ({
      symbol: c.symbol,
      kind: c.kind,
      file,
      before: c.before || null,
      after: c.after || null,
      replacement: c.replacement || null,
      breaking: Boolean(c.breaking),
      confidence: c.confidence || "medium",
      note: c.note,
    }));

    return remember(key, changes);
  } catch (err) {
    // Degrade to the heuristic rather than reporting nothing — but say so.
    const e = recordError("extract", model, err);
    console.error(`[ahead] contract extraction failed (${e.status || e.name}): ${e.message}`);
    return extractHeuristic(file, patch);
  }
}

// Files that cannot define a public contract, so extraction on them is pure
// noise and pure cost.
//
// Found by backtesting real history: a heading in docs/design/roadmap.md was reported as a
// `behaviour_changed` breaking contract. It is a markdown document. Prose has no
// callers.
//
// Deliberately NOT skipped: .sql, .graphql, .proto, .yaml, .json. Those often
// ARE the contract — schemas, migrations, OpenAPI specs, message shapes — and
// they are exactly the cross-service cases a compiler would never catch.
const NOT_EXTRACTABLE =
  /(^|\/)(LICENSE|NOTICE|CODEOWNERS|\.gitignore|\.editorconfig|\.npmrc)$|\.(md|markdown|rst|txt|adoc|log|lock|png|jpe?g|gif|svg|ico|pdf|woff2?|ttf|map)$|(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/i;

export function isExtractable(file) {
  return Boolean(file) && !NOT_EXTRACTABLE.test(file);
}

// One change, seen from two files, is still one change.
//
// Backtesting surfaced `store.stateFile` reported from the call site and
// `stateFile` from the definition — the same property-to-method change, twice.
// Two warnings for one fact is the kind of small, constant noise that erodes
// trust in a pre-edit hook faster than a single bad miss does.
//
// Collapse entries with the same last path segment when their owners agree or
// one of them has none (`stateFile` and `store.stateFile`), keeping the most
// confident and preferring a `removed`/`renamed` verdict over a vaguer one,
// since that is the entry that tells a reader what to do. Two different owners
// (`Order.status`, `Payment.status`) are two different changes.
const CONF_RANK = { high: 3, medium: 2, low: 1 };
const KIND_RANK = { removed: 5, renamed: 5, signature_changed: 4, type_changed: 3, behaviour_changed: 2, added: 1 };

export function dedupe(changes) {
  const score = (x) => (CONF_RANK[x.confidence] || 0) * 10 + (KIND_RANK[x.kind] || 0);
  const parts = (x) => String(x.symbol || "").toLowerCase().split(".");
  const kept = []; // [{ name, owner, change }]
  for (const c of changes) {
    const p = parts(c);
    const name = p.pop();
    if (!name) continue;
    const owner = p.join(".");
    const same = kept.find((k) => k.name === name && (!k.owner || !owner || k.owner === owner));
    if (!same) {
      kept.push({ name, owner, change: c });
      continue;
    }
    if (score(c) > score(same.change)) same.change = c;
    same.owner ||= owner; // once qualified, only the same owner merges in
  }
  return kept.map((k) => k.change);
}

// Extract across every changed file in one push. Skips files that cannot carry
// a contract before spending a call on them.
export async function extractAll(changes, meta = {}) {
  const results = await Promise.all(
    (changes || [])
      .filter((c) => isExtractable(c.file))
      .map((c) => extractSemantic(c.file, c.patch, meta))
  );
  return dedupe(results.flat());
}
