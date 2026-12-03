// Backtest contract extraction over a repo's real commit history.
//
//   node scripts/backtest.mjs [repoPath] [commits] [ref]
//   node scripts/backtest.mjs . 10
//   node scripts/backtest.mjs ~/work/app 30 feature/billing
//   node scripts/backtest.mjs ~/work/app 30 --all
//
// `ref` matters more than it looks. A repo whose main branch is quiet but whose
// FEATURE branches are busy is the normal shape for a team, and walking only the
// current branch would report almost nothing while missing where the work
// actually happens. `--all` walks every branch.
//
// docs/design/roadmap.md Phase 0 and R4. The evaluation in scripts/extract-eval.mjs uses
// cases written to have known answers, which measures capability but not
// behaviour in the wild: I knew what I was looking for in every one.
//
// This runs the extractor over commits nobody wrote for it. The number that
// matters is NOT how many contract changes it finds — it is how often it
// reports a breaking change on ordinary work. Most commits on a real team
// change nothing another branch depends on. If this says otherwise, the
// registry fills with noise, the hook fires constantly, and R3 kills the
// product no matter how good the genuine catches are.
//
// Cost is printed at the end. It is a few cents; nothing here is free.

import "../server/env.js";
import { execFile } from "child_process";
import { promisify } from "util";
import { extractSemantic, isExtractable } from "../server/contracts.js";
import { summary } from "../server/aiStatus.js";
import { parseDiff } from "../connector/gitDiff.js";

const run = promisify(execFile);
const REPO = process.argv[2] || process.cwd();
const LIMIT = Number(process.argv[3] || 10);
const REF = process.argv[4] || "HEAD";

// File filtering lives in server/contracts.js so the backtest measures exactly
// what production would do.

const git = async (...args) => {
  const { stdout } = await run("git", args, { cwd: REPO, maxBuffer: 64 * 1024 * 1024 });
  return stdout;
};

const logArgs =
  REF === "--all"
    ? ["log", "--all", "--no-merges", "--format=%h\t%s", `-${LIMIT}`]
    : ["log", "--no-merges", "--format=%h\t%s", `-${LIMIT}`, REF];

const commits = (await git(...logArgs))
  .trim()
  .split("\n")
  .map((l) => {
    const [sha, ...rest] = l.split("\t");
    return { sha, subject: rest.join("\t") };
  });

// Merges are excluded: a merge commit's diff restates work already counted on
// the branch it came from, which would double-count every contract change.
console.log(
  `Backtesting ${commits.length} commits from ${REPO} (${REF === "--all" ? "all branches" : REF})\n`
);

let commitsWithBreaking = 0;
let totalBreaking = 0;
let totalChanges = 0;
let filesScanned = 0;
const findings = [];

for (const c of commits) {
  // -U5 for the same reason the connector uses it: without context a class
  // field is indistinguishable from a local variable.
  let diff;
  try {
    diff = await git("show", "-U5", "--format=", c.sha);
  } catch {
    continue;
  }

  const files = parseDiff(diff, { maxPatchChars: 20000 }).filter((f) => isExtractable(f.file));
  const perCommit = [];

  for (const f of files) {
    filesScanned++;
    const found = await extractSemantic(f.file, f.patch, { branch: "backtest" });
    for (const change of found) {
      totalChanges++;
      if (change.breaking) {
        totalBreaking++;
        perCommit.push(change);
      }
    }
  }

  if (perCommit.length) commitsWithBreaking++;
  findings.push({ ...c, files: files.length, breaking: perCommit });

  const flag = perCommit.length ? `\x1b[33m${perCommit.length} breaking\x1b[0m` : "\x1b[32mclean\x1b[0m";
  console.log(`${c.sha}  ${String(files.length).padStart(2)} files  ${flag}  ${c.subject.slice(0, 50)}`);
  for (const b of perCommit) {
    console.log(`          \x1b[33m!\x1b[0m ${b.symbol} [${b.kind}] conf=${b.confidence} — ${b.file}`);
    console.log(`            ${b.note}`);
  }
}

const s = summary();
console.log("\n" + "─".repeat(72));
console.log(`commits scanned          ${commits.length}`);
console.log(`files scanned            ${filesScanned}`);
console.log(`contract changes found   ${totalChanges}`);
console.log(`BREAKING changes found   ${totalBreaking}`);
console.log(
  `commits with a breaking  ${commitsWithBreaking}/${commits.length}` +
    `  (${Math.round((commitsWithBreaking / commits.length) * 100)}% of commits would fire the hook)`
);
console.log(
  `\nAPI: ${s.calls} calls, ${s.failures} failures, $${s.estimatedUsd.toFixed(4)}` +
    ` ($${(s.estimatedUsd / Math.max(1, s.calls)).toFixed(5)}/call)`
);
console.log(
  `\nRead the flagged items above and judge them yourself. The question is not` +
    `\n"are they contract changes" but "would a teammate on another branch have` +
    `\nneeded to know". Anything that fails that test is noise.`
);
