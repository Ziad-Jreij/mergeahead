// The contract registry — which public symbols are in flight, on whose branch,
// and in what direction.
//
// This is the thing worth owning (docs/design/roadmap.md R1). Adapters — hooks, MCP, CLI —
// are commodity and can be rewritten in a day. The registry is the picture no
// single machine can assemble, because no developer's machine can see another
// developer's unmerged branch.
//
// DURABILITY IS THE CENTRAL RULE (docs/design/roadmap.md R5). The previous product failed
// because it acted on working-tree edits, which can be reverted — a teammate who
// changed course on that basis changed course for nothing. So every entry
// carries how real it is, and by default nothing below "committed" is ever
// surfaced as a warning:
//
//   pushed      the work has left their machine. Strongest signal.
//   committed   on their branch locally. Real intent, may still be amended.
//   uncommitted a working-tree edit. A hint for the dashboard, never a warning.
//
// Pure and side-effect free, like conflicts.js and gitDiff.js: no sockets, no
// fs, no git. State in, ranked answers out.

// Ordered weakest to strongest so comparisons are just index lookups.
const DURABILITY = ["uncommitted", "committed", "pushed"];
const CONFIDENCE = ["low", "medium", "high"];

export function durabilityRank(d) {
  const i = DURABILITY.indexOf(d);
  return i === -1 ? 0 : i;
}

export function createRegistry() {
  // keyed by `${devId}\u0000${branch}` so one developer can have several
  // branches in flight, and re-reporting a branch replaces it wholesale rather
  // than accumulating stale symbols.
  return { byOwner: new Map() };
}

function ownerKey(devId, branch) {
  return `${devId}\u0000${branch || "(detached)"}`;
}

// Replace everything known about one developer's branch. Wholesale replacement
// is deliberate: if a symbol disappears from their branch diff, they reverted or
// amended it, and the registry must forget it rather than warn about a change
// that no longer exists.
export function upsert(reg, { devId, username, branch, durability, contracts, intent, at }) {
  const key = ownerKey(devId, branch);
  if (!contracts || contracts.length === 0) {
    reg.byOwner.delete(key);
    return reg;
  }
  reg.byOwner.set(key, {
    devId,
    username: username || devId,
    branch: branch || null,
    durability: durability || "committed",
    intent: intent || null,
    at: at || Date.now(),
    contracts,
  });
  return reg;
}

// A branch merged, or the developer left the room.
export function remove(reg, devId, branch) {
  if (branch === undefined) {
    for (const key of [...reg.byOwner.keys()]) {
      if (key.split("\u0000")[0] === devId) reg.byOwner.delete(key);
    }
    return reg;
  }
  reg.byOwner.delete(ownerKey(devId, branch));
  return reg;
}

// Flatten to one entry per contract change, each carrying its provenance.
export function entries(reg, { excludeDev } = {}) {
  const out = [];
  for (const owner of reg.byOwner.values()) {
    if (excludeDev && owner.devId === excludeDev) continue;
    for (const c of owner.contracts) {
      out.push({
        ...c,
        devId: owner.devId,
        username: owner.username,
        branch: owner.branch,
        durability: owner.durability,
        intent: owner.intent,
        at: owner.at,
      });
    }
  }
  return out;
}

// Rebuild a registry from the flat rows that entries()/summary() produce — the
// shape the local mirror stores and the hook reads back.
//
// This exists because upsert() keys by developer + branch and replaces
// wholesale, so calling it once per contract in a loop silently keeps only the
// last one. That is the loop anyone reading the mirror would write first, and
// the failure is quiet: fewer warnings, never an error. Group here instead.
export function fromEntries(rows) {
  const reg = createRegistry();
  const byOwner = new Map();
  for (const r of rows || []) {
    const devId = r.devId || r.username;
    const key = `${devId} ${r.branch || "(detached)"}`;
    if (!byOwner.has(key)) {
      byOwner.set(key, {
        devId, username: r.username || devId, branch: r.branch || null,
        durability: r.durability || "committed", intent: r.intent || null,
        at: r.at || Date.now(), contracts: [],
      });
    }
    byOwner.get(key).contracts.push(r);
  }
  for (const owner of byOwner.values()) upsert(reg, owner);
  return reg;
}

// ---------------------------------------------------------------------------
// Matching — the part the hook depends on
// ---------------------------------------------------------------------------

// Names too generic to match on safely. A symbol called `get` or `data` would
// hit on almost any file, and a false warning on every edit is how a tool gets
// uninstalled (docs/design/roadmap.md R3).
const TOO_GENERIC = new Set([
  "get", "set", "add", "run", "new", "data", "value", "item", "name", "id",
  "type", "key", "list", "map", "next", "init", "main", "test", "handler",
  "result", "response", "request", "config", "options", "params", "args",
  "user", "url", "path", "file", "error", "index", "count", "start", "stop",
]);

function isGeneric(name) {
  return !name || name.length < 3 || TOO_GENERIC.has(name.toLowerCase());
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Does `text` plausibly depend on `symbol`?
//
// Deliberately textual rather than a parse. The hook runs before every edit and
// has a 50ms budget (R3), and it receives a fragment — not a compilable file —
// so there is nothing to build a syntax tree from. Over-matching costs a
// spurious warning; under-matching costs a missed break. The generic-name filter
// and the qualified-name rule below are what keep that trade honest.
export function mentions(text, symbol) {
  if (!text || !symbol) return false;

  // "POST /api/orders" and the like: match the path, ignore the verb.
  const route = symbol.match(/^[A-Z]+\s+(\/\S+)$/);
  if (route) return text.includes(route[1]);

  if (symbol.includes(".")) {
    const parts = symbol.split(".");
    const member = parts[parts.length - 1];
    const owner = parts[parts.length - 2];

    // Path 1 — the dominant real pattern: the dotted form written out, matched
    // case-insensitively because code says `session.user` for `Session.user`.
    if (new RegExp(`\\b${escapeRe(symbol)}\\b`, "i").test(text)) return true;

    // Path 2 — owner and member appearing separately, e.g. `s = Order()` then
    // `s.total`. BOTH must be non-generic. Without that condition a symbol like
    // `Session.user` matched any text containing the words "session" and
    // "user", which is most auth code ever written.
    if (isGeneric(owner) || isGeneric(member)) return false;
    return (
      new RegExp(`\\b${escapeRe(owner)}\\b`, "i").test(text) &&
      new RegExp(`\\b${escapeRe(member)}\\b`, "i").test(text)
    );
  }

  if (isGeneric(symbol)) return false;
  return new RegExp(`\\b${escapeRe(symbol)}\\b`).test(text);
}

// The strings a cheap pre-filter must look for in order to never miss something
// mentions() would match.
//
// THIS MUST STAY A SUPERSET OF mentions(). It lives here, immediately below the
// matcher, precisely because the two drifted apart when gate construction lived
// in another module: the gate greps fixed strings case-sensitively, so a
// registry entry `Session.user` silently failed to fire on `session.user.email`
// — the exact case the product exists for. The asymmetry is deliberate and
// worth restating: a gate false positive costs one wasted slow path (tens of ms), a
// gate false negative costs a missed contract break.
//
// Callers must grep case-insensitively; these terms assume it.
export function gateTerms(symbol) {
  if (!symbol) return [];
  const terms = [symbol];

  const route = symbol.match(/^[A-Z]+\s+(\/\S+)$/);
  if (route) return [route[1]];

  if (symbol.includes(".")) {
    const parts = symbol.split(".");
    const member = parts[parts.length - 1];
    const owner = parts[parts.length - 2];
    // mentions() path 2 fires only when BOTH halves are non-generic and both
    // appear. Either one alone is therefore enough to open the gate, which is
    // what makes the superset property provable rather than hopeful.
    if (!isGeneric(owner) && !isGeneric(member)) {
      terms.push(owner, member);
    }
  }
  return terms;
}

// Rank what the developer most needs to hear. Breaking beats non-breaking,
// then durability, then confidence, then recency.
function severity(e) {
  return (
    (e.breaking ? 1000 : 0) +
    durabilityRank(e.durability) * 100 +
    CONFIDENCE.indexOf(e.confidence || "low") * 10
  );
}

// The hook's question: "I am about to write this. What don't I know?"
//
// `text` is whatever the agent is about to write or edit. Returns the ranked
// entries it plausibly depends on, excluding the developer's own work and
// anything not durable enough to act on.
export function match(reg, text, { excludeDev, minDurability = "committed", limit = 3 } = {}) {
  const floor = durabilityRank(minDurability);
  return entries(reg, { excludeDev })
    .filter((e) => durabilityRank(e.durability) >= floor)
    // BREAKING ONLY. An added symbol cannot break code you are writing, and
    // "somebody already built this, do not write your own" is the duplicate
    // case the product deliberately cut. Letting `added` through here meant a
    // private helper the model over-reported (`_line_value`) would have
    // produced a warning before every edit that mentioned it.
    //
    // Defence in depth: the extraction prompt also filters these out, but the
    // model is not fully predictable and the hook must be quiet regardless.
    .filter((e) => e.breaking === true)
    .filter((e) => mentions(text, e.symbol))
    .sort((a, b) => severity(b) - severity(a) || b.at - a.at)
    .slice(0, limit);
}

// ---------------------------------------------------------------------------
// Briefing — what a session opens with
// ---------------------------------------------------------------------------

// One short paragraph for the SessionStart hook. This is the everyday value
// that keeps Merge Ahead installed between rare catches (docs/design/roadmap.md R4), so it has to
// be genuinely useful and genuinely short. Returns null when there is nothing
// worth saying — silence is the correct default.
export function briefing(reg, { excludeDev, minDurability = "committed", limit = 6 } = {}) {
  const floor = durabilityRank(minDurability);
  const relevant = entries(reg, { excludeDev })
    .filter((e) => durabilityRank(e.durability) >= floor && e.breaking)
    .sort((a, b) => severity(b) - severity(a) || b.at - a.at);

  if (!relevant.length) return null;

  // Group by branch: "alice/sso is reshaping X and Y" reads better than four
  // separate lines, and the branch is the unit a developer thinks in.
  const byBranch = new Map();
  for (const e of relevant.slice(0, limit)) {
    const k = `${e.username}\u0000${e.branch}`;
    if (!byBranch.has(k)) byBranch.set(k, { ...e, symbols: [] });
    byBranch.get(k).symbols.push(e.symbol);
  }

  const lines = [...byBranch.values()].map((g) => {
    const syms = [...new Set(g.symbols)].join(", ");
    const intent = g.intent ? ` Intent: ${g.intent}` : "";
    return `${g.branch} (${g.username}, ${g.durability}) is changing ${syms}.${intent}`;
  });

  return `Contracts in flight on other branches:\n- ${lines.join("\n- ")}`;
}

// A compact view for the dashboard and MCP: one row per symbol.
export function summary(reg, { excludeDev } = {}) {
  return entries(reg, { excludeDev })
    .sort((a, b) => severity(b) - severity(a) || b.at - a.at)
    .map((e) => ({
      symbol: e.symbol,
      kind: e.kind,
      file: e.file,
      breaking: e.breaking,
      confidence: e.confidence,
      username: e.username,
      branch: e.branch,
      durability: e.durability,
      replacement: e.replacement || null,
      note: e.note,
    }));
}
