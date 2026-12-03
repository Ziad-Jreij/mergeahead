// Per-model request tuning.
//
// The thinking and effort parameters are NOT portable across Claude models, and
// sending the wrong shape is a hard 400 rather than a warning:
//
//   adaptive thinking   4.6 and newer only. Haiku 4.5 / Sonnet 4.5 reject it.
//   output_config.effort same - errors on Haiku 4.5 / Sonnet 4.5.
//   budget_tokens        the old form; removed on Opus 5 / 4.8 / 4.7 / Sonnet 5
//                        and Fable 5, where it is also a 400.
//
// This bit us for real. The cost tiering defaults extraction and classification
// to claude-haiku-4-5 (cheap, high frequency) while the advisor stays on
// claude-opus-5 (rare, and its output is the product). But every request was
// written with `thinking: {type: "adaptive"}`, so every Haiku call 400'd and
// silently fell back to the heuristic. The dashboard said the AI layer was on.
// It was not. Only server/aiStatus.js made that visible.
//
// Because AHEAD_CLASSIFY_MODEL / AHEAD_EXTRACT_MODEL / AHEAD_ADVISOR_MODEL are
// operator-configurable, this cannot be a fixed assumption in each call site -
// somebody will point one at a model with a different shape. Ask here instead.

// Defaults, in one place so the call sites, the startup check and the boot log
// can never disagree about which model is actually in use.
//
//   FAST    - extraction and classification: high frequency, bounded output,
//             nobody reads it directly. Cheapest current model.
//   ADVISOR - the paste-ready prompt a developer reads. Rare, and it is the product.
//
// Read lazily (functions, not constants) so server/env.js can populate
// process.env before the first call.
export const DEFAULT_FAST_MODEL = "claude-haiku-5-5";
export const DEFAULT_ADVISOR_MODEL = "claude-opus-5-5";

export const classifyModel = () =>
  process.env.AHEAD_CLASSIFY_MODEL || process.env.AHEAD_MODEL || DEFAULT_FAST_MODEL;
export const extractModel = () =>
  process.env.AHEAD_EXTRACT_MODEL || process.env.AHEAD_MODEL || DEFAULT_FAST_MODEL;
export const advisorModel = () =>
  process.env.AHEAD_ADVISOR_MODEL || process.env.AHEAD_MODEL || DEFAULT_ADVISOR_MODEL;

// Models that take `thinking: {type: "adaptive"}` and `output_config.effort`.
const ADAPTIVE = [
  /^claude-haiku-5/,
  /^claude-fable-/,
  /^claude-mythos-/,
  /^claude-opus-5/,
  /^claude-opus-4-[678]/,
  /^claude-sonnet-5/,
  /^claude-sonnet-4-6/,
];

export function supportsAdaptiveThinking(model) {
  return ADAPTIVE.some((re) => re.test(model || ""));
}

// The thinking/effort fields to spread into a messages.create() call for this
// model. Returns {} for older models, which simply run without thinking - the
// right default for a cheap, high-frequency, well-specified extraction task.
//
//   tuning("claude-opus-5",   "low")  -> { thinking: {...}, output_config: { effort: "low" } }
//   tuning("claude-haiku-4-5", "low") -> {}
export function tuning(model, effort) {
  if (!supportsAdaptiveThinking(model)) return {};
  return {
    thinking: { type: "adaptive" },
    ...(effort ? { output_config: { effort } } : {}),
  };
}

// Merge tuning into an output_config that already carries a `format`, without
// clobbering either. Structured output works on every current model; effort
// does not, so the two have to be composed rather than written together.
export function outputConfig(model, { format, effort } = {}) {
  const cfg = {};
  if (format) cfg.format = format;
  if (effort && supportsAdaptiveThinking(model)) cfg.effort = effort;
  return Object.keys(cfg).length ? { output_config: cfg } : {};
}

// Everything a call site needs: thinking (when supported) plus an output_config
// carrying the schema and, where legal, the effort level.
export function requestShape(model, { format, effort } = {}) {
  return {
    ...(supportsAdaptiveThinking(model) ? { thinking: { type: "adaptive" } } : {}),
    ...outputConfig(model, { format, effort }),
  };
}
