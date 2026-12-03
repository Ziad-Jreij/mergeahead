// What Merge Ahead's hooks said on this machine, and what became of it.
//
//   npm run prevented -- /path/to/repo          # last 7 days
//   npm run prevented -- /path/to/repo 30       # last 30 days
//
// Reads the local prevented-break log (connector/eventlog.js) and checks each
// warning against the file as it is on disk now. Costs nothing — no network, no
// API. This is the evidence for docs/design/roadmap.md R2, and most of what the colleague
// test in docs/team-mode.md §11 asks you to record.

import { read, outcomes, logPath } from "../connector/eventlog.js";

const repo = process.argv[2] || process.cwd();
const days = Number(process.argv[3] || 7);
const since = Date.now() - days * 24 * 60 * 60 * 1000;

const events = read(repo, { since });
const warnings = events.filter((e) => e.type === "warning");
const briefings = events.filter((e) => e.type === "briefing");
const rows = outcomes(repo, events);

// Local time: the developer reading this remembers the moment on their own clock.
const when = (ms) => new Date(ms).toLocaleString("sv-SE").slice(0, 16);

console.log(`Merge Ahead — prevented-break log · last ${days} day(s)`);
console.log(`repo: ${repo}`);
console.log(`log:  ${logPath(repo)}\n`);

if (!events.length) {
  console.log("Nothing recorded yet. The log fills when a hook actually says something —");
  console.log("check the connector is running and the hooks are installed (hooks/README.md).");
  process.exit(0);
}

// outcomes() is per symbol, which is right for judging each contract. But one
// warning about two symbols in one edit is a single moment for the person
// reading this, so group by file. Per symbol, it printed every edit twice.
const files = new Map();
for (const r of rows) {
  if (!files.has(r.rel)) files.set(r.rel, []);
  files.get(r.rel).push(r);
}

// A file counts as heeded only if EVERY symbol it was warned about is gone from
// it. One remaining stale reference makes the whole file stale.
const fileOutcome = (rs) =>
  rs.some((r) => r.outcome === "stale") ? "stale" : rs[0].outcome === "absent" ? "absent" : "heeded";

const tally = { heeded: 0, stale: 0, absent: 0 };
for (const rs of files.values()) tally[fileOutcome(rs)]++;

console.log(
  `Warnings: ${warnings.length} given, about ${files.size} file(s)` +
    `   heeded ${tally.heeded} · stale ${tally.stale} · absent ${tally.absent}`
);
console.log(`Briefings: ${briefings.length} session(s) opened with contracts in flight\n`);

const LABEL = { heeded: "✓ heeded", stale: "! stale ", absent: "- absent" };
for (const [rel, rs] of files) {
  const outcome = fileOutcome(rs);
  const first = Math.min(...rs.map((r) => r.firstAt));
  const times = Math.max(...rs.map((r) => r.times));
  console.log(`${LABEL[outcome]}  ${rel}   warned ${when(first)}${times > 1 ? `, ${times}×` : ""}`);
  for (const r of rs) {
    const use = r.replacement ? ` → use \`${r.replacement}\`` : "";
    const differs = rs.length > 1 && r.outcome !== outcome ? `   (${r.outcome})` : "";
    console.log(`           \`${r.symbol}\` ${r.kind} on ${r.branch} by ${r.username}${use}${differs}`);
  }
  const excerpt = rs.find((r) => r.excerpt && r.excerpt.length)?.excerpt || [];
  for (const line of excerpt) console.log(`           | ${line}`);
}

console.log(`
heeded  the file no longer depends on any symbol it was warned about. Evidence,
        not proof: it may have changed for another reason, or the branch landed.
stale   the file still depends on at least one of them — ignored, or not fixed yet.
absent  the file is not on disk — the write was rejected, or deleted since.`);
