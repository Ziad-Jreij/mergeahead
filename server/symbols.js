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
  // ... and the same arrow function with its parameters on the next lines
  /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?\(\s*$/,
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
  // JavaScript, TypeScript class methods: `async loginUser(email: string) {`.
  // The parameters must close and the line must open a body, which a call
  // statement (`doThing(a, {`) does not; control flow is excluded below.
  /^\s*(?:(?:public|private|protected|static|async|readonly|override|abstract|get|set)\s+)*\*?\s*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\([^)]*\)\s*(?::\s*[^={;]+)?\s*\{\s*$/,
];

const NOT_NAMES = new Set(["if", "for", "while", "switch", "catch", "function", "return", "else", "do", "try", "with", "elif", "until", "unless"]);

// Fields and properties: `user: User` in a Python dataclass or a TypeScript
// interface. The type has to look like a type (capitalised, or a built-in),
// so an object literal's `email: user.email` is not taken for one.
const FIELDS = [
  /^\s+([A-Za-z_]\w*)\s*:\s*(?:[A-Z][\w.\[\], |]*|(?:str|int|float|bool|bytes|list|dict|set|tuple|Optional|Any|None)\b[\w.\[\], |]*)(?:\s*=\s*[^,]+)?$/,
  /^\s+(?:readonly\s+)?([A-Za-z_$][\w$]*)\??\s*:\s*(?:[A-Z][\w.<>\[\], |]*|(?:string|number|boolean|bigint|symbol|object|unknown|any|null|undefined|never|void)\b[\w.<>\[\], |]*)\s*;?\s*$/,
];

// Names too common to warn about: matching them in another file says nothing.
const COMMON = new Set([
  "main", "setup", "teardown", "test", "tests", "render", "constructor", "tostring",
  "handle", "handler", "index", "update", "create", "delete", "remove", "get", "set", "run",
  "start", "stop", "call", "apply", "default", "value", "data", "name", "type", "props",
  "state", "config", "options", "error", "result", "response", "request", "query", "load",
  "save", "build", "parse", "format", "process", "execute", "next", "close", "open", "read",
  "write", "send", "emit", "reset", "clear", "init", "dispose",
]);

function nameOf(line) {
  for (const re of DEFS) {
    const m = line.match(re);
    if (m && !NOT_NAMES.has(m[1])) return m[1];
  }
  return null;
}

function fieldOf(line) {
  if (/,\s*$/.test(line)) return null; // a parameter or list item, not a field
  for (const re of FIELDS) {
    const m = line.match(re);
    if (m) return m[1];
  }
  return null;
}

// A line from a parameter list spread over several lines: `password: str,`,
// `token,`, `email: string`, or the closing `) -> User:`.
const PARAM = /^\s*(?:[A-Za-z_$*&][\w$.*&\[\]<>]*\??\s*(?::\s*[^=;{}()]+)?(?:\s*=\s*[^,;{}]+)?\s*,|[A-Za-z_$][\w$]*\??\s*:\s*[^=;{}()]+|\).*)\s*$/;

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
    if (line.startsWith("@@")) {
      // git puts the enclosing definition after the second @@ (`@@ -9 +9 @@
      // def login(`): the way to see a signature whose header line is not in
      // the diff because only a parameter on a later line changed.
      cur = { del: [], add: [], fdel: [], fadd: [], minus: [], plus: [], ctx: (line.match(/^@@[^@]*@@\s?(.*)$/) || [])[1] || "" };
      hunks.push(cur);
      continue;
    }
    if (!cur || line.startsWith("---") || line.startsWith("+++")) continue;
    const side = line[0] === "-" ? "del" : line[0] === "+" ? "add" : null;
    if (!side) continue;
    const body = line.slice(1);
    (side === "del" ? cur.minus : cur.plus).push(body);
    const n = nameOf(body);
    if (n) cur[side].push({ name: n, line: body });
    else {
      const f = fieldOf(body);
      if (f) cur[side === "del" ? "fdel" : "fadd"].push({ name: f, line: body });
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
          continue;
        }
        // The definition line itself is unchanged, but the parameter lines
        // under it in the same hunk changed: still a new signature.
        const params = (xs) => xs.filter((l) => nameOf(l) !== d.name);
        const minus = params(h.minus);
        const plus = params(h.plus);
        if ((minus.length || plus.length) && [...minus, ...plus].every((l) => PARAM.test(l)) && minus.map(norm).join() !== plus.map(norm).join()) {
          out.push({ name: d.name, file, kind: "signature",
            before: `${d.line.trim()} ${minus.map((l) => l.trim()).join(" ")}`.trim(),
            after: `${again.trim()} ${plus.map((l) => l.trim()).join(" ")}`.trim() });
        }
        continue; // otherwise moved or reformatted: nothing to warn about
      }
      // One definition out and exactly one new one in, in the same hunk: a rename.
      if (newHere.length === 1 && h.del.length === 1) {
        out.push({ name: d.name, file, kind: "renamed", before: d.line.trim(), after: newHere[0].line.trim() });
      } else {
        out.push({ name: d.name, file, kind: "removed", before: d.line.trim(), after: null });
      }
    }
  }

  // Parameters changed on lines after the definition's own line: only the
  // hunk header names the function. Every changed line must look like part of
  // a parameter list, so an edit in the function's body is not mistaken for one.
  const seen = new Set(out.map((o) => o.name));
  for (const h of hunks) {
    if (h.del.length || h.add.length || !h.ctx) continue;
    const name = nameOf(h.ctx);
    if (!name || seen.has(name) || !worthWarning(name)) continue;
    if (/^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:pub(?:\([^)]*\))?\s+)?(?:class|struct|interface|type|enum|trait)\b/.test(h.ctx)) continue;
    const lines = [...h.minus, ...h.plus];
    if (!lines.length || lines.length > 8 || !lines.every((l) => PARAM.test(l) && !/^\s*return\b/.test(l))) continue;
    if (h.minus.map(norm).join() === h.plus.map(norm).join()) continue;
    seen.add(name);
    out.push({
      name, file, kind: "signature",
      before: `${h.ctx.trim()} … ${h.minus.map((l) => l.trim()).join(" ")}`.trim(),
      after: `${h.ctx.trim()} … ${h.plus.map((l) => l.trim()).join(" ")}`.trim(),
    });
  }

  // Fields and properties renamed, removed or retyped (a dataclass's
  // `user: User` becoming `user_id: str`). Other files reach them as `.user`.
  // Inside a function (the hunk header names one), annotated lines are its
  // parameters or locals, not fields.
  const inFunction = (h) => h.ctx && nameOf(h.ctx) &&
    !/^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:pub(?:\([^)]*\))?\s+)?(?:class|struct|interface|type|enum|trait)\b/.test(h.ctx);
  const fieldAdded = new Map();
  for (const h of hunks) if (!inFunction(h)) for (const a of h.fadd) fieldAdded.set(a.name, a.line);
  for (const h of hunks) {
    if (inFunction(h)) continue;
    for (const d of h.fdel) {
      if (!worthWarning(d.name) || seen.has(d.name)) continue;
      const again = fieldAdded.get(d.name);
      const field = { name: d.name, file, field: true, before: d.line.trim() };
      if (again !== undefined) {
        if (norm(again) !== norm(d.line)) out.push({ ...field, kind: "signature", after: again.trim() });
      } else if (h.fadd.length === 1 && h.fdel.length === 1) {
        out.push({ ...field, kind: "renamed", after: h.fadd[0].line.trim() });
      } else {
        out.push({ ...field, kind: "removed", after: null });
      }
    }
  }
  return out;
}

// Code without its comments and string literals, so "retry login later" in a
// comment or "invalid login" in an error message is not taken for a call.
export function codeOnly(text) {
  return String(text)
    .replace(/("""|\'\'\')[\s\S]*?\1/g, '""')
    .replace(/`(?:\\.|[^`\\])*`/g, '""')
    .replace(/"(?:\\.|[^"\\\n])*"/g, '""')
    .replace(/'(?:\\.|[^'\\\n])*'/g, "''")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:\w])\/\/.*$/gm, "$1")
    .replace(/(^|\s)#.*$/gm, "$1");
}

// Is this changed definition used in `text`? Comments and strings do not
// count; a field counts only as an attribute (`.user`), since the bare word
// is everywhere.
export function usesSymbol(text, s) {
  const code = codeOnly(text);
  if (s.field) return new RegExp(`\\.${s.name.replace(/[$]/g, "\\$")}(?![\\w$])`).test(code);
  return mentions(code, s.name);
}

// "login()" for a function, "Session" for a class or type: how people write it.
export function symbolLabel(s) {
  if (s.field) return `.${s.name}`;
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
  for (const d of devs) {
    if (!symbols.length) break; // nothing re-signed by an agent; main may still have changed some (below)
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
        if (!usesSymbol(added, s)) continue;
        uses.push({
          username: d.username, file: c.file, name: s.name, ...(s.field ? { field: true } : {}),
          owner: s.username, definedIn: s.file, kind: s.kind, before: s.before, after: s.after,
        });
      }
    }
  }

  // Definitions that changed on the main branch AFTER an agent's branch
  // started (merged from another agent, say): that agent's new code may still
  // call the old version, and will break when it rebases or merges.
  for (const d of devs) {
    const up = d.upstream;
    if (!up || !Array.isArray(up.changes)) continue;
    const landed = up.changes.flatMap((c) => changedSymbols(c.file, c.patch));
    if (!landed.length) continue;
    for (const c of d.changes || []) {
      if (!c.patch) continue;
      const added = c.patch.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++")).map((l) => l.slice(1)).join("\n");
      for (const s of landed) {
        if (s.file === c.file || !usesSymbol(added, s)) continue;
        uses.push({
          username: d.username, file: c.file, name: s.name, ...(s.field ? { field: true } : {}),
          owner: "main", landed: true, definedIn: s.file, kind: s.kind, before: s.before, after: s.after,
        });
      }
    }
  }
  return { symbols, uses };
}
