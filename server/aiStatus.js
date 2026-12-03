// Is the AI layer actually working, and what is it costing?
//
// This module exists because the previous `catch {}` in conflicts.js and
// advisor.js made four very different states indistinguishable: no API key, a
// bad API key, being rate limited, and healthy-but-heuristic. From the logs,
// the dashboard, and the operator's point of view they all looked the same —
// so you could not tell whether half the product was running.
//
// Pure data. No sockets, no fs, no git. Both the classifier and the advisor
// report here; server/index.js reads it for /healthz and the snapshot.

// Per-million-token prices, used only to show an estimate. Keep in sync with
// current Anthropic pricing; the estimate is for orientation, not billing.
const PRICES = [
  // Most specific first: the first matching pattern wins.
  [/^claude-haiku-5-5/, { in: 0.1, out: 0.5 }],
  [/^claude-haiku-4-5/, { in: 1, out: 5 }],
  [/^claude-sonnet-5/, { in: 2, out: 10 }],
  [/^claude-sonnet-4-6/, { in: 3, out: 15 }],
  [/^claude-opus-5-5/, { in: 4, out: 20 }],
  [/^claude-opus-/, { in: 5, out: 25 }],
  [/^claude-fable-5-2/, { in: 8, out: 40 }],
  [/^claude-fable-5/, { in: 10, out: 50 }],
];

// Unknown models price as Opus, so an estimate is never cheerfully wrong.
const DEFAULT_PRICE = { in: 5, out: 25 };

function priceFor(model) {
  for (const [re, p] of PRICES) if (re.test(model || "")) return p;
  return DEFAULT_PRICE;
}

const state = {
  startedAt: Date.now(),
  keyPresent: Boolean(process.env.ANTHROPIC_API_KEY),
  // "unknown" until the first call resolves it either way.
  reachable: null,
  lastOkAt: null,
  lastError: null,
  calls: 0,
  failures: 0,
  byModel: {},
  estimatedUsd: 0,
};

export function recordOk(where, model, usage) {
  state.reachable = true;
  state.lastOkAt = Date.now();
  state.lastError = null;
  state.calls++;

  const inTok = usage?.input_tokens || 0;
  const outTok = usage?.output_tokens || 0;
  const price = priceFor(model);
  const usd = (inTok * price.in + outTok * price.out) / 1e6;

  state.estimatedUsd += usd;
  const m = (state.byModel[model] = state.byModel[model] || {
    calls: 0, inputTokens: 0, outputTokens: 0, estimatedUsd: 0,
  });
  m.calls++;
  m.inputTokens += inTok;
  m.outputTokens += outTok;
  m.estimatedUsd += usd;

  return { where, usd };
}

export function recordError(where, model, err) {
  state.calls++;
  state.failures++;
  // A 4xx that isn't rate limiting means the config is wrong, not the network.
  const status = err?.status ?? null;
  if (status && status !== 429 && status < 500) state.reachable = false;

  state.lastError = {
    at: Date.now(),
    where,
    model,
    status,
    name: err?.name || "Error",
    message: String(err?.message || err).slice(0, 300),
  };
  return state.lastError;
}

// A one-line human explanation of the current AI state, for logs and for the
// dashboard banner. Null means "nothing worth saying".
export function banner() {
  if (!state.keyPresent) {
    return "No ANTHROPIC_API_KEY — conflicts use the line-overlap heuristic and tasks use a template.";
  }
  const e = state.lastError;
  if (!e) return null;
  if (e.status === 401 || e.status === 403) {
    return "Anthropic API rejected the key (401/403). Semantic conflicts and written tasks are OFF — check ANTHROPIC_API_KEY.";
  }
  if (e.status === 429) {
    return "Anthropic API is rate limiting. Falling back to heuristics until it clears.";
  }
  if (e.status === 400) {
    return `Anthropic API rejected the request (400): ${e.message}`;
  }
  return `Anthropic API call failed (${e.name}${e.status ? " " + e.status : ""}). Using heuristics.`;
}

export function summary() {
  return {
    ...state,
    estimatedUsd: Number(state.estimatedUsd.toFixed(4)),
    uptimeSec: Math.round((Date.now() - state.startedAt) / 1000),
    banner: banner(),
  };
}
