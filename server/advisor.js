// The Merge Ahead advisor.
//
// It reads the pipeline and returns a task. That is the whole contract.
//
// READ-ONLY BY CONSTRUCTION — this is an architectural rule, not a preference.
// This module imports no git, no fs, no child_process, and holds no sockets. It
// cannot touch a working tree, cannot run a command, and cannot reach any
// developer's editor or agent. Its entire output is a JSON object containing
// text.
//
// The only thing that ever acts on a task is the assigned developer's OWN
// Claude Code, on their own machine, after they choose to paste the prompt. That
// human-in-the-loop step is simultaneously the safety boundary and the
// "someone owns this now" signal. Do not add tools, file access, or any outbound
// channel to a developer's editor here.

import { randomBytes } from "crypto";
import { recordOk, recordError } from "./aiStatus.js";
import { requestShape, advisorModel } from "./model.js";
import { crossFile, symbolLabel } from "./symbols.js";
import { mainMoved } from "./conflicts.js";

// The advisor is the LOW-FREQUENCY, HIGH-VALUE call: one per file-conflict,
// deduped by taskKey, so a busy day is tens of calls — not thousands. Its
// output is the paste-ready prompt, i.e. the product the developer actually
// reads. That makes it the right place to keep an expensive model, even while
// classification (server/conflicts.js) runs on a cheap one. See docs/design/production.md §3.
//
// The default lives in server/model.js (advisorModel).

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

// One recommendation maps to at most one live task. Conflict tasks key on file
// + the sorted pair so the ordering of `between` can't produce a duplicate;
// advisories carry their own explicit `key`.
export function taskKey(x) {
  if (x.key) return x.key;
  // Conflict work is keyed by FILE, not by pair. Six people editing one file is
  // one problem to reconcile, not fifteen — keying by pair made the dock grow
  // combinatorially (C(n,2)) with team size.
  return `conflict:${x.file}`;
}

function newId() {
  return "task_" + randomBytes(5).toString("hex");
}

const TASK_SCHEMA = {
  type: "object",
  properties: {
    title: {
      type: "string",
      description:
        "Short imperative title naming the real work, e.g. \"Reconcile login() signature with Yara's check() rename\". No more than ~70 characters.",
    },
    description: {
      type: "string",
      description:
        "One or two plain sentences saying what the collision actually is, in terms a teammate can grasp without opening the diff. This is read on the card, before anyone decides to claim it.",
    },
    prompt: {
      type: "string",
      description:
        "The ready-to-paste prompt for the owner's own Claude Code. Self-contained: names the file, summarizes what each developer changed, states what must be reconciled, and asks for a summary of the merge afterwards. Addressed to the owner in second person.",
    },
  },
  required: ["title", "prompt"],
  additionalProperties: false,
};

const SYSTEM = `You are the Merge Ahead advisor. You watch a team's uncommitted work and
write recommendations. You never act — you produce text a human chooses to use.

Given a detected conflict between two developers' in-progress edits, produce:

1. A title: short, imperative, naming the actual symbols in tension. Not
   "Conflict in auth.py" — say what has to be reconciled.

2. A description: one or two plain sentences on what the collision actually is.
   This is what someone reads on the card before deciding to claim it, so it has
   to stand on its own without the diff open.

3. A prompt the assigned developer will paste into their OWN Claude Code, running
   in their own working tree. It must stand completely alone, because whoever
   reads it has none of this context. It must:
   - name the file
   - summarize what the owner changed and what their teammate changed, by symbol
   - state precisely what needs to reconcile so both intents survive
   - instruct the reader's Claude Code to make the change in the local working
     tree and then explain what it did
   - address the owner as "you" and name the teammate

   Do not tell them to run git commands, push, or contact anyone. Do not invent
   code you haven't seen — describe the reconciliation, don't prescribe a diff.
   Write it as prose a developer can paste verbatim. Aim for 4-8 sentences.`;

function describeChanges(dev) {
  if (!dev) return "unknown developer";
  const files = (dev.changes || [])
    .map((c) => `${c.file} (${c.summary})`)
    .join(", ");
  return `${dev.username}: ${files || "no pending changes"}`;
}

// Deterministic, offline task. Used when there's no API key, when the model call
// fails, and as the shape the model-generated task fills in. The flow keeps
// working with no network — advisor failure is never fatal.
export function fallbackTask(pipelineState, conflict) {
  const devs = pipelineState.devs || [];
  const agents = pipelineState.mode === "agents";
  const nameOf = (id) => devs.find((d) => d.devId === id)?.username || (agents ? "another agent" : "a teammate");
  const others = conflict.between.slice(1).map(nameOf);
  const crowd = conflict.between.length > 2;
  // The title is read by everyone in the room (and on the dashboard by whoever
  // is looking), so it names both sides instead of "with X", which read wrong
  // to X. The prompt is still written to one of them: `promptFor` says who.
  const everyone = conflict.between.map(nameOf);
  const pair = everyone.slice(0, 2).join(" and ");
  const listed = others.length > 1
    ? others.slice(0, -1).join(", ") + " and " + others[others.length - 1]
    : others[0] || "a teammate";

  const when = {
    now: "You are both on the same branch, so whoever pushes second has to reconcile this.",
    later: pipelineState.mode === "agents"
      ? "Each agent works in its own worktree, so this becomes a merge conflict when you merge them."
      : "You are on different branches, so this surfaces when they merge, not on your next push.",
    unsure: "Your working trees are built on different commits, so treat this overlap as approximate.",
  }[conflict.horizon] || "";

  return {
    id: newId(),
    kind: "conflict",
    horizon: conflict.horizon || "unsure",
    key: `conflict:${conflict.file}`,
    title: crowd
      ? `${conflict.between.length} ${agents ? "agents" : "people"} are editing ${conflict.file}`
      : conflict.level === "hard"
      ? `${pair} changed the same lines of ${conflict.file}`
      : `${pair} are both changing ${conflict.file}`,
    description: [conflict.reason, when].filter(Boolean).join(" "),
    file: conflict.file,
    between: [...conflict.between],
    severity: conflict.level,
    // Who the prompt below is written to ("you" in it). Additive.
    promptFor: nameOf(conflict.between[0]),
    prompt: `${crowd ? `You, ${listed} all` : `You and ${listed} both`} have changes in progress to \`${conflict.file}\`.

${conflict.reason}

Open \`${conflict.file}\` in this working tree and review your pending changes there. Reconcile them with ${listed}'s work on the same file so ${crowd ? "every intent survives" : "both intents survive"}: keep your change, and make sure it still holds once theirs lands too. Then summarize what you changed and anything ${listed} needs to know.`,
    status: "open",
    owner: null,
    ownerName: null,
    createdAt: Date.now(),
  };
}

// ---------------------------------------------------------------------------
// Advisories — recommendations that are NOT about a conflict
// ---------------------------------------------------------------------------
//
// The advisor watches the whole pipeline, so it can flag things worth knowing
// even when nothing collides: a teammate drifting onto another branch, or one
// person accumulating a merge surface big enough to hurt later.
//
// These are deterministic and offline on purpose — they are the kind of
// observation that shouldn't need an API key, and they must never be noisy. Each
// carries a stable `key` so it dedupes and disappears on its own once it stops
// being true. Same read-only boundary: they return text, nothing else.

// A developer holding at least this many files at once is worth a nudge.
const WIDE_SURFACE = 5;

export function proposeAdvisories(pipelineState) {
  const devs = (pipelineState.devs || []).filter((d) => d.online !== false);
  const out = [];

  // 0a. Agent mode: the main checkout has moved under an agent. Something it is
  //     changing has since changed on the main branch, so merging its branch
  //     will conflict. One note per agent, with a prompt to rebase while the
  //     conflict is still small.
  if (pipelineState.mode === "agents") {
    const byAgent = new Map();
    for (const d of mainMoved(devs)) {
      if (!byAgent.has(d.username)) byAgent.set(d.username, []);
      byAgent.get(d.username).push(d);
    }
    for (const [name, items] of byAgent) {
      const hard = items.filter((i) => i.level === "hard");
      const files = items.map((i) => i.file);
      const commits = items[0].commits;
      const landed = `${commits} commit${commits === 1 ? "" : "s"}`;
      out.push({
        id: newId(),
        kind: "advice",
        key: `advice:drift:${name}`,
        title: hard.length
          ? `The main branch changed lines ${name} is changing`
          : `The main branch changed files ${name} is changing`,
        description: `${landed} landed on the main branch since ${name}'s branch started, touching ${files.join(", ")}` +
          `${hard.length ? `, on the same lines in ${hard.map((i) => i.file).join(", ")}` : ""}. ` +
          `Merging this branch as it is will ${hard.length ? "conflict" : "need care"}; rebasing now keeps that small.`,
        file: files[0],
        between: [name],
        severity: hard.length ? "hard" : "soft",
        promptFor: name,
        prompt: `The main branch has ${landed} that landed after my branch started, and they change ` +
          `${files.map((f) => `\`${f}\``).join(", ")}, which I am also changing` +
          `${hard.length ? ` (on the same lines in ${hard.map((i) => `\`${i.file}\``).join(", ")})` : ""}. ` +
          `Commit or stash my current work, rebase my branch onto the main branch (or merge it in), and resolve any ` +
          `conflicts so both changes survive. Do not discard my changes or the ones on the main branch. ` +
          `Then run the tests and summarize what you had to reconcile.`,
        status: "open",
        owner: null,
        ownerName: null,
        createdAt: Date.now(),
      });
    }
  }

  // 0b. Agent mode: one agent's new code uses a function or class that another
  //    agent is removing, renaming or re-signing in a different file. Git will
  //    merge both files cleanly; the code fails when it runs.
  if (pipelineState.mode === "agents") {
    for (const u of crossFile(devs).uses) {
      const did = u.kind === "removed" ? "removing" : u.kind === "renamed" ? "renaming" : "changing the signature of";
      const change = u.after ? `\n  before: ${u.before}\n  after:  ${u.after}` : `\n  was: ${u.before}`;
      if (u.landed) {
        // Already on the main branch: the fix is to rebase and follow it.
        out.push({
          id: newId(),
          kind: "advice",
          key: `advice:xref-main:${u.username}:${u.file}:${u.name}`,
          title: `${u.username} calls ${symbolLabel(u)}, which changed on the main branch`,
          description: `${symbolLabel(u)} in ${u.definedIn} changed on the main branch after ${u.username}'s branch started, ` +
            `and ${u.username}'s change to ${u.file} uses it. It will break when that branch is rebased or merged.`,
          file: u.file,
          between: [u.username],
          severity: "soft",
          promptFor: u.username,
          prompt: `\`${u.name}\` in \`${u.definedIn}\` changed on the main branch after my branch started:${change}\n\n` +
            `My change to \`${u.file}\` uses the old version. Rebase my branch onto the main branch, update every use ` +
            `of \`${u.name}\` in my changes to the new version, run the tests, and summarize what changed.`,
          status: "open",
          owner: null,
          ownerName: null,
          createdAt: Date.now(),
        });
        continue;
      }
      out.push({
        id: newId(),
        kind: "advice",
        key: `advice:xref:${u.username}:${u.file}:${u.owner}:${u.name}`,
        // Plain text: the dashboard shows titles and descriptions as written.
        title: `${u.username} calls ${symbolLabel(u)}, which ${u.owner} is ${u.kind === "signature" ? "changing" : did}`,
        description: `${u.owner} is ${did} ${symbolLabel(u)} in ${u.definedIn}, and ${u.username}'s change to ${u.file} uses it. ` +
          `Git will merge both files without a conflict, so a mismatch would only show when the code runs.`,
        file: u.file,
        between: [u.username, u.owner],
        severity: "soft",
        promptFor: u.username,
        prompt: `Another coding agent, ${u.owner}, is ${did} \`${u.name}\` in \`${u.definedIn}\` and has not merged it yet:${change}\n\n` +
          `My change to \`${u.file}\`, also not merged yet, uses \`${u.name}\`. Check every place my changes use it. ` +
          `Make them work with ${u.owner}'s new version, or tell me why they can't. ` +
          `Do not edit \`${u.definedIn}\`; that is ${u.owner}'s work. Then summarize what you changed.`,
        status: "open",
        owner: null,
        ownerName: null,
        createdAt: Date.now(),
      });
    }
  }

  // 1. Someone is on a different branch from everyone else, with work pending.
  //    Not in agent mode: parallel agents each get their own worktree and
  //    branch on purpose, so this would fire constantly and mean nothing.
  const byBranch = {};
  for (const d of devs) {
    const b = d.branch || "(detached)";
    (byBranch[b] = byBranch[b] || []).push(d);
  }
  const branches = Object.entries(byBranch).sort((a, b) => b[1].length - a[1].length);
  if (branches.length > 1 && pipelineState.mode !== "agents") {
    const [mainBranch, mainDevs] = branches[0];
    // One advisory per off-branch GROUP, not per person. At 15 developers the
    // per-person version produced a wall of near-identical cards.
    for (const [branch, group] of branches.slice(1)) {
      const active = group.filter((d) => d.changes.length);
      if (!active.length) continue;
      const who = active.map((d) => d.username);
      const files = active.reduce((n, d) => n + d.changes.length, 0);
      out.push({
        id: newId(),
        kind: "advice",
        key: `advice:branch:${branch}`,
        title: who.length === 1
          ? `${who[0]} is working on ${branch}, not ${mainBranch}`
          : `${who.length} people are working on ${branch}, not ${mainBranch}`,
        description: `${who.join(", ")} ${who.length > 1 ? "have" : "has"} ${files} file(s) pending on \`${branch}\` while ${mainDevs
          .map((x) => x.username)
          .join(", ")} ${mainDevs.length > 1 ? "are" : "is"} on \`${mainBranch}\`. Their work won't reach yours until both branches land, so treat any overlap flagged here as an early warning rather than something to reconcile right now.`,
        file: null,
        between: who,
        severity: "info",
        prompt: `I'm working on branch \`${branch}\` while my teammates ${mainDevs
          .map((x) => x.username)
          .join(", ")} are on \`${mainBranch}\`. Check whether anything has landed on \`${mainBranch}\` since I branched that touches the files I currently have uncommitted, and tell me whether I should rebase now or finish first. Don't change anything yet; just assess.`,
        status: "open",
        owner: null,
        ownerName: null,
        createdAt: Date.now(),
      });
    }
  }

  // 2. Same branch, different merge-base — someone hasn't pulled. This matters
  //    for correctness, not just tidiness: the two diffs are measured against
  //    different code, so line-overlap comparisons between them are unreliable.
  const byBranchBase = {};
  for (const d of devs) {
    if (!d.branch || !d.base?.sha || !d.changes.length) continue;
    (byBranchBase[d.branch] = byBranchBase[d.branch] || []).push(d);
  }
  for (const [branch, group] of Object.entries(byBranchBase)) {
    const bases = new Set(group.map((d) => d.base.sha));
    if (bases.size < 2) continue;
    const behind = [...group].sort((a, b) => a.base.ahead - b.base.ahead);
    const names = behind.map((d) => d.username).join(", ");
    out.push({
      id: newId(),
      kind: "advice",
      key: `advice:desync:${branch}:${[...bases].sort().join(":")}`,
      title: `${names} are on ${branch} but not the same commit`,
      description: `Everyone here is on \`${branch}\`, but their work is built on different commits (${behind
        .map((d) => `${d.username} +${d.base.ahead}`)
        .join(", ")}). Until someone pulls, overlaps between these changes are approximate: the same line number can be different code in each tree.`,
      file: null,
      between: behind.map((d) => d.username),
      severity: "info",
      prompt: `My teammates and I are all on \`${branch}\`, but our working trees are built on different commits, so we may be editing code that has already moved. Check whether my branch is behind its remote, summarise what has landed on \`${branch}\` that I don't have yet, and tell me whether any of it touches the files I currently have uncommitted. Don't pull or rebase; just report what you find.`,
      status: "open",
      owner: null,
      ownerName: null,
      createdAt: Date.now(),
    });
  }

  // 3. Two developers in the same room whose repos aren't the same project.
  //    Almost always a mistyped repoId — every "conflict" here would be noise.
  const remotes = {};
  for (const d of devs) {
    if (!d.remote) continue;
    (remotes[d.remote] = remotes[d.remote] || []).push(d.username);
  }
  if (Object.keys(remotes).length > 1) {
    out.push({
      id: newId(),
      kind: "advice",
      key: `advice:remote:${Object.keys(remotes).sort().join("|")}`,
      title: `This room contains two different repositories`,
      description: `${Object.entries(remotes)
        .map(([url, who]) => `${who.join(", ")} → ${url}`)
        .join("  ·  ")}. These are not the same project, so any conflict reported between them is meaningless. Someone is probably using the wrong repo id.`,
      file: null,
      between: Object.values(remotes).flat(),
      severity: "info",
      prompt: `Merge Ahead reports that my teammates and I joined the same room but our git remotes differ. Confirm what my \`origin\` remote URL is and which repo id I am connecting with, so we can agree on one. Report only; change nothing.`,
      status: "open",
      owner: null,
      ownerName: null,
      createdAt: Date.now(),
    });
  }

  // 4. Wide change surfaces. One card per person is right for a small team, but
  //    at 15 developers "everyone has a lot open" is one observation, not fifteen.
  const wide = devs.filter((d) => d.changes.length >= WIDE_SURFACE)
                   .sort((a, b) => b.changes.length - a.changes.length);
  if (wide.length > 3) {
    out.push({
      id: newId(),
      kind: "advice",
      key: "advice:surface:team",
      title: `${wide.length} people each have ${WIDE_SURFACE}+ files open`,
      description: `${wide.map((d) => `${d.username} (${d.changes.length})`).join(", ")}. When most of the team is holding a wide surface at once, merges land on top of each other and conflicts arrive in clusters rather than one at a time.`,
      file: null,
      between: wide.map((d) => d.username),
      severity: "info",
      prompt: `Most of my team currently has 5 or more files uncommitted at once, mine included: ${wide
        .map((d) => `${d.username} (${d.changes.length} files)`)
        .join(", ")}. Look at my own uncommitted files and tell me whether they are one coherent change or several unrelated ones, and propose the smallest piece I could land first to reduce what everyone else has to merge around. Recommend only; commit nothing.`,
      status: "open",
      owner: null,
      ownerName: null,
      createdAt: Date.now(),
    });
  } else {
    for (const d of wide) {
      out.push({
        id: newId(),
        kind: "advice",
        key: `advice:surface:${d.username}`,
        title: `${d.username} has ${d.changes.length} files open at once`,
        description: `${d.username} has uncommitted work in ${d.changes.length} files (${d.changes
          .slice(0, 4)
          .map((c) => c.file)
          .join(", ")}${d.changes.length > 4 ? ", …" : ""}). That is a large surface to land in one go, and a large surface for someone else to collide with.`,
        file: null,
        between: [d.username],
        severity: "info",
        prompt: `I have uncommitted changes across ${d.changes.length} files: ${d.changes
          .map((c) => c.file)
          .join(", ")}. Look at these together and tell me whether they are really one change or several unrelated ones. If they can be split into smaller independent commits that each stand on their own, propose that split: which files go together and why. Don't commit anything, just recommend.`,
        status: "open",
        owner: null,
        ownerName: null,
        createdAt: Date.now(),
      });
    }
  }

  return out;
}

// proposeTask(pipelineState, conflict) -> task
//
// `pipelineState` is the full current picture: { repoId, devs: [...] }.
// `conflict` is one entry from detectAll()/detectAllSemantic().
//
// Returns data only. Never throws — on any failure it returns fallbackTask().
export async function proposeTask(pipelineState, conflict) {
  const base = fallbackTask(pipelineState, conflict);

  const client = await getClient();
  if (!client) return base;

  const devs = pipelineState.devs || [];
  const [a, b] = conflict.between;
  const devA = devs.find((d) => d.devId === a);
  const devB = devs.find((d) => d.devId === b);

  const patchFor = (dev) =>
    (dev?.changes || []).find((c) => c.file === conflict.file)?.patch || "(diff unavailable)";

  const model = advisorModel();

  try {
    const response = await client.messages.create({
      model,
      // The schema asks for a title, a description, and 4-8 sentences. 8000 was
      // headroom nothing used; thinking tokens bill as output.
      max_tokens: 4000,
      ...requestShape(model, {
        format: { type: "json_schema", schema: TASK_SCHEMA },
        effort: "medium",
      }),
      system: SYSTEM,
      messages: [
        {
          role: "user",
          content: `Repo: ${pipelineState.repoId}

Conflict detected in ${conflict.file} (${conflict.level}): ${conflict.reason}
Timing: ${
        conflict.horizon === "now"
          ? "same branch — this bites on the next push"
          : conflict.horizon === "later"
          ? "different branches — this bites at merge time, so advise accordingly and do not imply urgency"
          : "their working trees are built on different commits, so the overlap is approximate; say so"
      }

The task will be assigned to whoever claims it; write the prompt for ${devA?.username || "the owner"}, whose teammate is ${devB?.username || "the other developer"}.

Everyone's pending work right now:
${devs.map(describeChanges).join("\n")}

--- ${devA?.username || "dev A"}'s diff for ${conflict.file} ---
${patchFor(devA)}

--- ${devB?.username || "dev B"}'s diff for ${conflict.file} ---
${patchFor(devB)}`,
        },
      ],
    }, { timeout: REQUEST_TIMEOUT_MS });

    recordOk("advisor", model, response.usage);

    const text = response.content
      .filter((blk) => blk.type === "text")
      .map((blk) => blk.text)
      .join("");

    const proposed = JSON.parse(text);
    if (!proposed.title || !proposed.prompt) {
      recordError("advisor", model, new Error("model returned a task with no title or prompt"));
      return base;
    }

    return {
      ...base,
      title: proposed.title,
      description: proposed.description || base.description,
      prompt: proposed.prompt,
    };
  } catch (err) {
    // Still returns the deterministic fallback task — advisor failure is never
    // fatal — but the operator now finds out it happened.
    const e = recordError("advisor", model, err);
    console.error(`[ahead] advisor failed (${e.status || e.name}): ${e.message}`);
    return base;
  }
}
