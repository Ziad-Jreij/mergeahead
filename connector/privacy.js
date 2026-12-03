// What is allowed to leave this machine.
//
// The connector ships each changed file's diff text to the sync server (and, if
// the server has an API key, to the model). Uncommitted work is exactly where
// people paste credentials "just for a minute", so two layers apply before
// anything is sent:
//
//   1. PRIVATE PATHS share line ranges only, never content. Built-in patterns
//      cover the usual secret files; a repo can add its own in `.aheadignore`
//      (gitignore-style). Collisions in those files are still detected - the
//      ranges are enough for that - but nobody sees what is in them.
//
//   2. KNOWN TOKEN FORMATS are masked inside every patch that is shared:
//      provider API keys, cloud credentials, private key blocks. Conservative by
//      design - a pattern that fires on normal code would make diffs unreadable.
//
// AHEAD_SHARE_PATCH=0 turns content sharing off entirely: ranges only, for
// every file.
//
// Pure functions. The connector reads `.aheadignore` and calls these.

export const DEFAULT_PRIVATE = [
  ".env",
  ".env.*",
  "*.pem",
  "*.key",
  "*.p12",
  "*.pfx",
  "*.jks",
  "*.keystore",
  "id_rsa*",
  "id_ecdsa*",
  "id_ed25519*",
  "*.secret",
  "*.secrets",
  "secrets/",
  ".secrets/",
  "credentials*",
  ".npmrc",
  ".pypirc",
  ".netrc",
  "*.tfvars",
  "*.tfstate",
  "*.tfstate.*",
];

function globToRegex(glob) {
  let g = glob.trim();
  const dirOnly = g.endsWith("/");
  if (dirOnly) g = g.slice(0, -1);
  // A pattern with no slash matches the name at any depth, like .gitignore.
  const anchored = g.startsWith("/") || g.includes("/");
  if (g.startsWith("/")) g = g.slice(1);

  let re = "";
  for (let i = 0; i < g.length; i++) {
    const ch = g[i];
    if (ch === "*") {
      if (g[i + 1] === "*") {
        re += ".*";
        i++;
        if (g[i + 1] === "/") i++;
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  const head = anchored ? "^" : "(^|/)";
  // A directory pattern covers everything beneath it; a file pattern also
  // matches a directory of that name, which is what people mean by `secrets`.
  const tail = dirOnly ? "/" : "($|/)";
  return new RegExp(head + re + tail);
}

// Lines of a .aheadignore file (or any list of patterns) -> (path) => boolean.
// Supports comments (#), blank lines and negation (!pattern), gitignore-style.
export function compilePrivate(extraLines = [], { defaults = DEFAULT_PRIVATE } = {}) {
  const rules = [];
  for (const raw of [...defaults, ...extraLines]) {
    const line = String(raw).trim();
    if (!line || line.startsWith("#")) continue;
    const negate = line.startsWith("!");
    rules.push({ negate, re: globToRegex(negate ? line.slice(1) : line) });
  }
  return (path) => {
    const p = String(path).replace(/\\/g, "/");
    let hit = false;
    for (const r of rules) if (r.re.test(p)) hit = !r.negate;
    return hit;
  };
}

// Token formats worth masking anywhere. Each has a distinctive prefix or shape,
// so ordinary code does not trip them.
const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\bsk-ant-[A-Za-z0-9_-]{16,}/g,                 // Anthropic
  /\bsk-(proj-)?[A-Za-z0-9_-]{20,}/g,             // OpenAI-style
  /\b(AKIA|ASIA)[A-Z0-9]{16}\b/g,                 // AWS access key id
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g,              // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{30,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{20,}\b/g,                // GitLab
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,              // Slack
  /\bAIza[0-9A-Za-z_-]{35}\b/g,                   // Google API key
  /\b(sk|rk)_live_[A-Za-z0-9]{20,}\b/g,           // Stripe
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, // JWT
];

// key = "value" style assignments whose NAME says it is a secret. Only the
// value is masked, so the diff still shows that the line changed and why.
const SECRET_ASSIGNMENT =
  /((?:password|passwd|secret|api[_-]?key|access[_-]?key|private[_-]?key|auth[_-]?token|client[_-]?secret)["']?\s*[:=]\s*["'])([^"'\s]{6,})(["'])/gi;

export function maskSecrets(text) {
  if (!text) return text;
  let out = String(text);
  for (const re of SECRET_PATTERNS) out = out.replace(re, "[redacted by ahead]");
  out = out.replace(SECRET_ASSIGNMENT, (_m, pre, _v, post) => `${pre}[redacted by ahead]${post}`);
  return out;
}

// Apply both layers to a connector's change list. Returns new objects; the
// input is not mutated.
export function redact(changes, isPrivate, { sharePatch = true } = {}) {
  return changes.map((c) => {
    if (!sharePatch || isPrivate(c.file)) {
      const { patch, ...rest } = c;
      return { ...rest, private: true };
    }
    return c.patch ? { ...c, patch: maskSecrets(c.patch) } : c;
  });
}
