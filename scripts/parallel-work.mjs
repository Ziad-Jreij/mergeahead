// How often does a team actually work in parallel on the same code?
//
//   npm run parallel -- /path/to/repo            # 14-day window
//   npm run parallel -- /path/to/repo 7          # 7-day window
//
// Merge Ahead only has something to say when DIFFERENT people change the SAME code on
// branches that have NOT seen each other's work. If that is rare on a team, no
// amount of extraction quality makes the product matter. This measures it, from
// git alone: no network, no API, no cost.
//
// THE TEST, per pair of commits:
//   - different authors (aliases merged: same email, same name, GitHub noreply login)
//   - within WINDOW days of each other
//   - both touch at least one common file that can carry a contract
//   - NEITHER commit is an ancestor of the other
//
// The last condition is the one that matters. If B's history contains A, B's
// author had already pulled A — that is sequential work, and git already handled
// it. Only commits that never saw each other are parallel.
//
// Works regardless of merge style (merge commits, squash, rebase), because it
// reads ancestry from every ref rather than reconstructing branches from merges.
// Squash-merging does erase evidence: work that was squashed into main and whose
// branch was then deleted is gone. So this is a LOWER bound on how much parallel
// work happened — and an UPPER bound on contract collisions, because sharing a
// file is necessary for one, not sufficient.

import { execFile } from "child_process";
import { promisify } from "util";
import { isExtractable } from "../server/contracts.js";

const run = promisify(execFile);
const REPO = process.argv[2] || process.cwd();
const WINDOW_DAYS = Number(process.argv[3] || 14);
const WINDOW = WINDOW_DAYS * 86400;

const git = async (...args) =>
  (await run("git", args, { cwd: REPO, maxBuffer: 256 * 1024 * 1024 })).stdout;

// ---------------------------------------------------------------- identities
// Union-find over every token one person might show up under.
const parent = new Map();
const find = (x) => {
  if (!parent.has(x)) parent.set(x, x);
  while (parent.get(x) !== x) x = parent.get(x);
  return x;
};
const union = (a, b) => parent.set(find(a), find(b));

function tokens(name, email) {
  const t = [`n:${name.trim().toLowerCase()}`, `e:${email.trim().toLowerCase()}`];
  const noreply = email.toLowerCase().match(/^(?:\d+\+)?([^@]+)@users\.noreply\.github\.com$/);
  if (noreply) t.push(`n:${noreply[1]}`);
  return t;
}

// ---------------------------------------------------------------- read history
const SEP = "\x1e";
const raw = await git(
  "log", "--all", "--no-merges", `--format=${SEP}%H%x1f%an%x1f%ae%x1f%ct%x1f%s`, "--name-only"
);

const commits = [];
for (const block of raw.split(SEP).slice(1)) {
  const [head, ...rest] = block.split("\n");
  const [sha, name, email, ct, subject] = head.split("\x1f");
  const files = rest.map((f) => f.trim()).filter((f) => f && isExtractable(f));
  const tk = tokens(name, email);
  for (let i = 1; i < tk.length; i++) union(tk[0], tk[i]);
  commits.push({ sha, name, email, t: Number(ct), subject, files, token: tk[0] });
}

// Stable, readable label per person: their most frequent name.
const counts = new Map();
for (const c of commits) {
  const id = find(c.token);
  if (!counts.has(id)) counts.set(id, new Map());
  const m = counts.get(id);
  m.set(c.name, (m.get(c.name) || 0) + 1);
}
const label = new Map(
  [...counts].map(([id, m]) => [id, [...m].sort((a, b) => b[1] - a[1])[0][0]])
);
for (const c of commits) c.who = label.get(find(c.token));

// ---------------------------------------------------------------- ancestry
// Every commit's full ancestor set, computed once in topological order.
const parentsOf = new Map();
for (const line of (await git("rev-list", "--all", "--parents", "--topo-order", "--reverse")).split("\n")) {
  if (!line) continue;
  const [sha, ...ps] = line.split(" ");
  parentsOf.set(sha, ps);
}
const ancestors = new Map();
for (const [sha, ps] of parentsOf) {
  const set = new Set();
  for (const p of ps) {
    set.add(p);
    for (const a of ancestors.get(p) || []) set.add(a);
  }
  ancestors.set(sha, set);
}
const related = (a, b) => ancestors.get(a)?.has(b) || ancestors.get(b)?.has(a);

// ---------------------------------------------------------------- pairs
const byFile = new Map();
for (const c of commits) for (const f of c.files) {
  if (!byFile.has(f)) byFile.set(f, []);
  byFile.get(f).push(c);
}

const pairs = new Map(); // "shaA shaB" -> { a, b, files: Set }
let sequentialSkipped = 0;
for (const [file, cs] of byFile) {
  cs.sort((x, y) => x.t - y.t);
  for (let i = 0; i < cs.length; i++) {
    for (let j = i + 1; j < cs.length && cs[j].t - cs[i].t <= WINDOW; j++) {
      const a = cs[i], b = cs[j];
      if (a.who === b.who) continue;
      if (related(a.sha, b.sha)) { sequentialSkipped++; continue; }
      const key = a.sha < b.sha ? `${a.sha} ${b.sha}` : `${b.sha} ${a.sha}`;
      if (!pairs.has(key)) pairs.set(key, { a, b, files: new Set() });
      pairs.get(key).files.add(file);
    }
  }
}

// ---------------------------------------------------------------- report
const day = (t) => new Date(t * 1000).toISOString().slice(0, 10);
const withCode = commits.filter((c) => c.files.length);
const involved = new Set();
for (const p of pairs.values()) { involved.add(p.a.sha); involved.add(p.b.sha); }

const people = new Map();
for (const c of withCode) people.set(c.who, (people.get(c.who) || 0) + 1);

console.log(`Parallel work in ${REPO}`);
console.log(`window: ${WINDOW_DAYS} days · all refs · git only, no API\n`);
console.log(`people (aliases merged):`);
for (const [who, n] of [...people].sort((a, b) => b[1] - a[1])) console.log(`   ${String(n).padStart(4)}  ${who}`);
console.log(`\ncommits touching code:          ${withCode.length}  (${day(Math.min(...withCode.map((c) => c.t)))} .. ${day(Math.max(...withCode.map((c) => c.t)))})`);
console.log(`same-file pairs, different people, but SEQUENTIAL (one had pulled the other): ${sequentialSkipped}`);
console.log(`PARALLEL pairs — same file, different people, neither had seen the other:   ${pairs.size}`);
console.log(`commits involved in at least one parallel pair: ${involved.size}/${withCode.length}  (${Math.round((100 * involved.size) / Math.max(1, withCode.length))}%)`);

// By month: is it getting more common as agent use grows?
const byMonth = new Map();
for (const p of pairs.values()) {
  const m = day(Math.max(p.a.t, p.b.t)).slice(0, 7);
  byMonth.set(m, (byMonth.get(m) || 0) + 1);
}
const commitsByMonth = new Map();
for (const c of withCode) {
  const m = day(c.t).slice(0, 7);
  commitsByMonth.set(m, (commitsByMonth.get(m) || 0) + 1);
}
console.log(`\nby month (parallel pairs / commits that month):`);
for (const m of [...commitsByMonth.keys()].sort()) {
  const n = byMonth.get(m) || 0;
  console.log(`   ${m}  ${String(n).padStart(3)} / ${String(commitsByMonth.get(m)).padStart(3)}  ${"█".repeat(Math.min(n, 40))}`);
}

// Which pairs of people, and which files, collide in parallel.
const whoPairs = new Map();
const hotFiles = new Map();
for (const p of pairs.values()) {
  const k = [p.a.who, p.b.who].sort().join(" ↔ ");
  whoPairs.set(k, (whoPairs.get(k) || 0) + 1);
  for (const f of p.files) hotFiles.set(f, (hotFiles.get(f) || 0) + 1);
}
if (pairs.size) {
  console.log(`\nwho works in parallel with whom:`);
  for (const [k, n] of [...whoPairs].sort((a, b) => b[1] - a[1]).slice(0, 8)) console.log(`   ${String(n).padStart(4)}  ${k}`);
  console.log(`\nfiles most often changed in parallel:`);
  for (const [f, n] of [...hotFiles].sort((a, b) => b[1] - a[1]).slice(0, 10)) console.log(`   ${String(n).padStart(4)}  ${f}`);

  console.log(`\nmost recent examples:`);
  const recent = [...pairs.values()].sort((x, y) => Math.max(y.a.t, y.b.t) - Math.max(x.a.t, x.b.t)).slice(0, 6);
  for (const p of recent) {
    console.log(`   ${day(p.a.t)} ${p.a.sha.slice(0, 7)} ${p.a.who}: ${p.a.subject.slice(0, 50)}`);
    console.log(`   ${day(p.b.t)} ${p.b.sha.slice(0, 7)} ${p.b.who}: ${p.b.subject.slice(0, 50)}`);
    console.log(`        shared: ${[...p.files].slice(0, 4).join(", ")}${p.files.size > 4 ? " …" : ""}\n`);
  }
}

console.log(`How to read this:
  This is an UPPER bound on contract collisions. Sharing a file in parallel is
  necessary for one, not sufficient — most will be harmless edits to different
  parts of the file. It is also a LOWER bound on parallel work, because branches
  that were squash-merged and deleted leave no trace.
  To see whether specific pairs were real contract breaks, run
  scripts/backtest.mjs on just those commits — that one costs API credit.`);
