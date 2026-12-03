// What an uncommitted diff changes about code other files depend on.
//
// Agent mode's cross-file warning. Two agents in separate worktrees can break
// each other without touching the same file: `sso` changes login()'s
// signature in auth.py while `ratelimit` writes a new call to the old
// login(email, password) in api.py. Git merges both files cleanly; the code
// breaks when it runs. Team mode catches this for committed work (contracts);
// this module does it for work in progress, from the diff alone.
//
// A heuristic over definition lines, on purpose: it needs no parser per
// language, no model and no network, and it runs inside the pre-edit hook's
// budget. It reports only what can break a caller: a definition that was
// removed, renamed, or whose signature changed. A brand-new function breaks
// nobody, so it is not reported.
//
// Pure. Used by connector/mirror.js and tested in test/edge-cases.js.

// One pattern per family of languages. Each captures the defined name.
const DEFS = [
  // Python, Ruby
  /^\s*(?:async\s+)?def\s+(?:self\.)?([A-Za-z_]\w*[?!]?)\s*(?:\(|$)/,
  /^\s*class\s+([A-Za-z_]\w*)/,
  // JavaScript, TypeScript, PHP
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*[<(]/,
  /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>)/,
  /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/,
  // Go
  /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*[[(]/,
  /^type\s+([A-Za-z_]\w*)\s+(?:struct|interface)\b/,
  // Rust
  /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_]\w*)/,
  /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait)\s+([A-Za-z_]\w*)/,
  // Kotlin, Swift
  /^\s*(?:(?:public|private|internal|protected|open|override|suspend|static)\s+)*(?:fun|func)\s+(?:<[^>]*>\s*)?([A-Za-z_]\w*)\s*[<(]/,
  // Java, C#: modifiers, a return type, then name(
  /^\s*(?:(?:public|private|protected|static|final|abstract|synchronized|override|virtual|async|internal|sealed)\s+)+[\w<>\[\],.?]+\s+([A-Za-z_]\w*)\s*\(/,
];

// Names too common to warn about: matching them in another file says nothing.
const COMMON = new Set([
  "main", "init", "setup", "teardown", "test", "tests", "render", "constructor", "tostring",
  "handle", "handler", "index", "update", "create", "delete", "remove", "get", "set", "run",
  "start", "stop", "call", "apply", "default", "value", "data", "name", "type", "props",
  "state", "config", "options", "error", "result", "response", "request", "query", "load",
  "save", "build", "parse", "format", "process", "execute", "next", "close", "open", "read",
  "write", "send", "emit", "reset", "clear", "init", "dispose",
]);

function nameOf(line) {
  for (const re of DEFS) {
    const m = line.match(re);
    if (m) return m[1];
  }
  return null;
}

// "def login(email: str, password: str) -> User | None:" -> comparable text.
const norm = (s) => s.trim().replace(/\s+/g, " ").replace(/[:{]\s*$/, "").trim();

export function worthWarning(name) {
  if (!name || name.length < 4) return false;
  if (/^__.*__$/.test(name) || /^_*test/i.test(name) || /^Test[A-Z]/.test(name)) return false;
  return !COMMON.has(name.toLowerCase());
}

// The definitions a diff removes, renames or re-signs.
//
//   [{ name, file, kind: "removed" | "renamed" | "signature", before, after }]
//
// `before`/`after` are the definition lines (after is null when removed).
export function changedSymbols(file, patch) {
  if (!patch) return [];
  const out = [];
  // Work hunk by hunk: a definition removed in one hunk and an unrelated one
  // added in another is not a rename.
  const hunks = [];
  let cur = null;
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) { cur = { del: [], add: [] }; hunks.push(cur); continue; }
    if (!cur || line.startsWith("---") || line.startsWith("+++")) continue;
    if (line.startsWith("-")) {
      const n = nameOf(line.slice(1));
      if (n) cur.del.push({ name: n, line: line.slice(1) });
    } else if (line.startsWith("+")) {
      const n = nameOf(line.slice(1));
      if (n) cur.add.push({ name: n, line: line.slice(1) });
    }
  }
  const addedAnywhere = new Map();
  for (const h of hunks) for (const a of h.add) addedAnywhere.set(a.name, a.line);

  for (const h of hunks) {
    const newHere = h.add.filter((a) => !h.del.some((d) => d.name === a.name));
    for (const d of h.del) {
      if (!worthWarning(d.name)) continue;
      const again = addedAnywhere.get(d.name);
      if (again !== undefined) {
        if (norm(again) !== norm(d.line)) {
          out.push({ name: d.name, file, kind: "signature", before: d.line.trim(), after: again.trim() });
        }
        continue; // same signature: moved or reformatted, nothing to warn about
      }
      // One definition out and exactly one new one in, in the same hunk: a rename.
      if (newHere.length === 1 && h.del.length === 1) {
        out.push({ name: d.name, file, kind: "renamed", before: d.line.trim(), after: newHere[0].line.trim() });
      } else {
        out.push({ name: d.name, file, kind: "removed", before: d.line.trim(), after: null });
      }
    }
  }
  return out;
}

// "login()" for a function, "Session" for a class or type: how people write it.
export function symbolLabel(s) {
  return /^\s*(export\s+)?(default\s+)?(abstract\s+)?(pub(\([^)]*\))?\s+)?(class|struct|interface|type|enum|trait)\b/.test(s.before || "")
    ? s.name
    : `${s.name}()`;
}

// Does this text use `name` as an identifier (a call, an attribute, an
// import, a type), rather than as part of a longer word?
export function mentions(text, name) {
  const esc = name.replace(/[$?!]/g, (c) => "\\" + c);
  return new RegExp(`(^|[^\\w$])${esc}(?![\\w$])`).test(text);
}

// Across agents: new code in one agent's diff that uses a definition another
// agent removed, renamed or re-signed in a different file. This is what the
// dashboard and the advisor show; the pre-edit hook (hooks/crossfile.js)
// catches the same thing at the moment of the edit.
//
//   devs: [{ username, changes: [{ file, patch }] }]
//   -> { symbols: [{ username, file, name, kind, before, after }],
//        uses:    [{ username, file, name, owner, definedIn, kind, before, after }] }
export function crossFile(devs = []) {
  const symbols = [];
  for (const d of devs) {
    for (const c of d.changes || []) {
      for (const s of changedSymbols(c.file, c.patch)) symbols.push({ ...s, username: d.username });
    }
  }
  const uses = [];
  if (!symbols.length) return { symbols, uses };
  for (const d of devs) {
    for (const c of d.changes || []) {
      if (!c.patch) continue;
      // Only what this agent added: its new code is what may be calling the old way.
      const added = c.patch
        .split("\n")
        .filter((l) => l.startsWith("+") && !l.startsWith("+++"))
        .map((l) => l.slice(1))
        .join("\n");
      if (!added) continue;
      for (const s of symbols) {
        if (s.username === d.username || s.file === c.file) continue;
        if (!mentions(added, s.name)) continue;
        uses.push({
          username: d.username, file: c.file, name: s.name,
          owner: s.username, definedIn: s.file, kind: s.kind, before: s.before, after: s.after,
        });
      }
    }
  }
  return { symbols, uses };
}
