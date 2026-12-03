# roadmap.md — from conflict dashboard to agent coordination layer

Companion to `production.md` (hardening the infrastructure) and `scenarios.md`
(what each layer must handle). This one answers a different question: **what are
we actually building, for whom, and what will kill it.**

Every risk named in §3 has a mitigation wired into a phase. That's deliberate —
risks listed in a separate section at the end never get built against.

---

## 1. The pivot, and why

**What we built:** a live dashboard of teammates' uncommitted changes, with
conflict detection and AI-written reconciliation tasks.

**Why it doesn't survive contact with a real team** — three independent reasons,
all found before shipping, two of them from developers outside this project:

1. **Uncommitted work isn't real.** Someone edits, tests, and reverts. A teammate
   who changed course based on that changed course for nothing. A system acting
   on its weakest signal can make decisions *worse* than no system.
2. **Merge pain is already solved.** Teams work on their own branches and land
   small PRs. Textual conflicts are rare and cheap. We were detecting a problem
   our users had largely engineered away.
3. **It has been tried.** Workspace-awareness and proactive-conflict research
   existed through the 2010s and never became product. Assume a reason.

**What survives, and is worth building:**

> An agent can read your repo. **It cannot read your teammate's unmerged branch.**

That gap isn't closable by better context windows or codebase indexing — the
information isn't on that machine. It only widened when agents arrived, and only
a middle agent can close it.

**The product:** the middle agent knows which **contracts** are in flight across
every branch, and each developer's agent finds out *before* it generates code
against a stale one.

**Validated against the team's own experience:** contract drift is frequent;
duplicate-abstraction is rare. So we build the contract guard and cut the
duplicate check entirely.

---

## 2. Why now — the business thesis

For thirty years the thing keeping parallel work coherent was not a tool. It was
**a senior engineer who happened to know what everyone was doing.** That worked
because code was written at human speed by humans who could describe their own
work.

AI removed the bottleneck of *writing* code and, in doing so, destroyed the
mechanism that kept parallel work *coherent*. Ten engineers with agents generate
the change volume of forty, while the coordination layer stayed human-sized — or
disappeared as review got shallower. Nothing replaced it.

The precedent: CI/CD became a category everyone pays for because commit velocity
outran manual integration. Same dynamic, one layer earlier — **generation
velocity has outrun human coordination.**

**The narrow, defensible claim:** Merge Ahead prevents a class of integration defect
that no current tool can catch, because the conflict is not textual, spans
branches, and every existing check is scoped to one branch at a time. Git, CI and
code review all pass. The system still breaks.

**What we must never claim:** that it makes agent-generated code better in
general. Technical buyers smell that instantly, and it costs the sale.

### Ideal customer profile

| Dimension | Sweet spot | Why |
|---|---|---|
| Team size | **20–200 engineers** | Under ~10 they coordinate verbally. Over ~200 they have platform teams and API governance |
| Agent adoption | 50%+ of devs daily | Below that, this is the modest problem we just walked away from |
| Architecture | Monolith or tightly-coupled services | Shared contracts are the entire attack surface |
| Cadence | Daily merges, small PRs | Fast cadence *hides* this defect class rather than preventing it |

**The qualifying question:** *have you had an incident where two individually
correct PRs turned out to be incompatible?* Everyone at that size has the story.
That story is the whole sales motion.

| Role | Who |
|---|---|
| User | the individual developer — has veto power via uninstall |
| Champion | staff/principal engineer or EM who feels the pain personally |
| Buyer | VP Eng / CTO |
| Budget | developer productivity, or the AI-tooling line |

---

## 3. Risk register — each one owned by a phase

These are the reasons this fails. Nothing below is decoration; every row names
the phase that mitigates it.

### R1 — Platform risk *(existential)*

If Anthropic ships team awareness in Claude Code, or GitHub ships it (they
already hold every branch), we compete with a free bundled feature.

**Mitigation — architectural, and it must be built in from the start:**

- **Own the registry, not the integration.** The cross-branch contract registry
  is the asset. Adapters are commodity.
- **No vendor-specific logic above the adapter line.** All intelligence is
  server-side and agent-agnostic. An adapter may only *deliver text*.
- **Ship three delivery paths from Phase 2**, so no single vendor's API is load
  bearing:

  | Path | Reach | Timing |
  |---|---|---|
  | Hooks (Claude Code) | best UX, deepest integration | before generation |
  | MCP (Claude Code, Cursor, others) | broad, growing | on request |
  | **CLI (`ahead check <files>`)** | **universal — any agent can shell out** | on request |
  | **Git pre-push hook** | **universal, zero agent integration** | last line of defence |

  The CLI and git hook are the insurance policy. They are worse UX and they work
  everywhere, forever, regardless of what any vendor does.
- **Positioning:** a 60-engineer company runs Cursor *and* Claude Code *and*
  Copilot. Anthropic will never serve that team. We will. Vendor neutrality is
  not a feature — it is the moat.

**Owned by:** Phase 2. **Tripwire:** any vendor announcing cross-branch team
awareness → re-evaluate within the week.

### R2 — Attribution *(kills renewals, not first sales)*

We prevent incidents. Nobody notices an incident that did not happen. This is the
security-vendor problem.

**Mitigation:** the **prevented-break log**, built in Phase 1, not bolted on
later. Every injection records what the agent was about to write, what it was
warned about, and what it wrote instead. Rolled up into *"Merge Ahead prevented 14
contract breaks this quarter"* with links to real diffs.

The evidence artifact and the renewal artifact are the same thing. That is why it
is Phase 1.

### R3 — Adoption friction *(most likely quiet death)*

Every developer installs a daemon and hooks. One annoyed senior engineer kills a
rollout.

**Mitigation — hard budgets, treated as acceptance criteria:**

| Constraint | Budget |
|---|---|
| Hook latency | **p99 < 50 ms** — reads a local file, never the network |
| API calls on the edit path | **zero** |
| | |

**Measured, and it forced the design.** On a normal dev machine:

| | |
|---|---|
| `node -e ''` | **43 ms** — startup alone |
| `node` + import the registry | **53 ms** — over budget before any work |
| `grep -F -f` against 500 symbols | **6 ms** |
| registry match, 1000 symbols in-process | 15 ms |

A hook that boots Node on every edit **cannot** meet the budget, however fast the
matching is. So the hook is two-stage: `grep` a precomputed `symbols.txt` first
and exit (~6 ms, the overwhelmingly common path), and only start Node — to rank,
explain, and apply the qualified-name rules — on the rare edit that mentions
something. Slow path measured at ~75 ms total, paid only when there is genuinely
something to say.

This is why `connector/mirror.js` writes **two** files rather than one.
| Noise | silent unless durable signal says otherwise |
| Install | one command |
| **Uninstall** | **one command** — and documented as prominently as install |

**Metric:** % of developers still running after 30 days. Below 80% is a product
failure, not a rollout failure.

### R4 — Frequency *(decides product vs feature)*

The team reports contract drift as frequent but these incidents are almost always
logged as *bugs*, never as *coordination failures*, so remembered frequency is
unreliable in both directions.

**Mitigation:** Phase 0 backtest against real git history, before product code.
Then **catches per developer per week** as the north-star metric, forever.

### R5 — Stale context *(the R1-of-content)*

The same flaw that killed the original product, one level up: a vision document
written in month one and trusted in month six produces confident, wrong advice.

**Mitigation:** context is only admitted if it has **an owner and an expiry**.
- **Branch intent** — born with the branch, dies at merge. Zero maintenance.
- **Project invariants** — capped at roughly a page, each with an owner and a
  review date. The system flags its own staleness when they age out.

Never a free-form vision document.

### R6 — Symbol extraction is genuinely hard

The core technical bet. Deriving *"`Session.user` removed → `user_id: str`"* from
a diff is language-specific and fuzzy in dynamic languages.

**Mitigation:** one language, properly, chosen by where the customer actually
hurts. Depth beats breadth for a wedge. Degrade honestly — if confidence is low,
say so rather than guessing.

---

## 4. Phases

Each phase ends in a gate that can fail. A gate that cannot fail is not a gate.

### Phase 0 — Validate *(~1 week, no product code)*

> **Partially run.** `scripts/backtest.mjs` walks real commit history and reports
> how often extraction would fire. On this repo's own last 10 commits: **1 true
> catch** (`store.stateFile` changed property → method, which really did break two
> call sites), **1 marginal**, **0 clear false positives** after filtering, and
> **20% of commits** would fire the hook. Cost **$0.0027/file**, ~$0.01 per commit.
>
> That is a promising ratio but **not yet the number that decides the business
> case.** This repo has one author actively refactoring internals — the opposite
> of a team doing feature work. The figure that matters must come from a real
> multi-developer repo, which is still the open Phase 0 task.
>
> **Second repo, and a prompt fix it forced.** A 28-commit backtest of a Rasa
> chatbot application fired on **71% of commits** — well past the 50% line this
> roadmap sets for "stop and fix extraction first". Most of it was not contract
> change at all: hyperparameters, thresholds, copy edits, workflow reordering, and
> data rows. The cause was the prompt's own definition of `breaking`, which
> included "still runs but means something different" and so could not tell a
> semantic change from a tuning change.
>
> The criterion is now literal: *would a developer on another branch have to edit
> their code?* A targeted re-test on the exact files that produced the noise came
> back **7/7** — four noise cases now quiet, three real catches kept, including CSV
> *rows* added (quiet) versus CSV *columns* renamed (breaking) — for $0.03. The
> known-answer eval held at 8/8, so the subtle same-type-different-meaning case
> survived the tightening.
>
> **Not yet measured:** the post-fix firing rate across the whole repo. That is
> one more full backtest (~$0.80 for these 28 commits).

Walk 6–12 months of real git history. For each merged PR, find changed exported
symbols; check whether another branch, open in an overlapping window, added or
changed a dependant.

Outputs: a real frequency number · the trend as agent adoption rose · **real
examples from the customer's own codebase for the demo.**

> **Gate:** a number replaces "few". If it is ~twice a year, this is a feature
> inside someone else's product — say so and stop. If it is monthly and rising,
> proceed with evidence.

### Phase 1 — Contract guard, one language, one agent *(~4–6 weeks)*

> **Extraction validated (8/8) against the real API.** `scripts/extract-eval.mjs`
> is the harness. It finds `Session.user → user_id` (which the heuristic provably
> cannot), gets `breaking` right in both directions on signature changes, and
> catches the subtle case nothing else does: a field whose *type* is unchanged
> but whose *meaning* changed. Measured cost **$0.0016/call on Haiku 4.5** —
> about 3× cheaper than the estimate in §3, so a push costs well under a cent.

| # | Work |
|---|---|
| 1.1 | ✅ **Symbol extraction** — diff → changed exported surface, with a confidence score |
| 1.2 | ✅ **Registry** — symbol → who, which branch, what new shape, **weighted by durability** (pushed > committed > uncommitted; uncommitted never raises an alert) |
| 1.3 | ✅ **Local state mirror** — daemon writes the team picture to two local files: `symbols.txt` (the cheap gate) and `state.json` (the full answer). Outside the repo, so the connector stays read-only |
| 1.4 | ✅ **`PreToolUse` hook** — the acute check, reading 1.3. Zero network |
| 1.5 | ✅ **`SessionStart` hook** — the briefing that provides value on ordinary days |
| 1.6 | ✅ **Prevented-break log** (R2) — every warning recorded on the developer's machine; `npm run prevented` checks whether the code still depends on the stale contract |
| 1.7 | Repoint advisor: "do these overlap?" → "does this break a dependant?" |

> **Gate:** it catches a real contract break on the team's own work, before the
> code was generated — and the log proves it.

### Phase 2 — Vendor neutrality + trust *(~3–4 weeks)*

| # | Work |
|---|---|
| 2.1 | **CLI** `ahead check` — universal integration surface (R1) |
| 2.2 | **Git pre-push hook** — universal safety net, no agent required (R1) |
| 2.3 | **MCP parity** — same tools working in Cursor as in Claude Code (R1) |
| 2.4 | **Branch intent** (Tier 2 context) — declared by the agent at start, dies at merge (R5) |
| 2.5 | Dashboard repurposed: registry view, prevented-break log, "what does it know about me?" |
| 2.6 | Carry over `production.md` Phase 2 — per-user identity, TLS, `.aheadignore`, git-failure honesty |

> **Gate:** identical catch demonstrated through two different agents and the
> CLI. No vendor-specific logic above the adapter line.

### Phase 3 — Design partners *(~6–8 weeks)*

3–5 teams matching the ICP. Actively seek teams where this is *frequent* — not
teams who will be polite about it.

Instrument from day one: catches/dev/week (R4) · 30-day retention (R3) · hook
p99 (R3) · false-positive rate.

> **Gate:** ≥80% of developers still running at 30 days, and at least one team
> can name an incident that did not happen.

### Phase 4 — Commercial *(after Phase 3 passes, not before)*

Packaging, billing, the critic tier (§5), SSO/audit, multi-repo.

> **Gate:** one team pays without being asked twice.

---

## 5. Commercial plans

Deliberately a ladder: each tier creates the need for the next.

### Tier 0 — Core (free, self-hosted, open)

Contract guard via **CLI + git pre-push hook**. Heuristic only, no API key
required. Single repo.

*Purpose: top of funnel, and the vendor-neutrality proof. It has to be genuinely
useful or it fails at both.*

### Tier 1 — Team (per seat, $15–30/dev/month)

Everything in Core, plus: semantic symbol extraction, live registry, **hook
integration across agents**, branch intent, dashboard, **prevented-break log**,
self-hosted or managed.

*At 100 engineers that is ~$30k/year — priced below one prevented incident, which
is the only ROI arithmetic that lands.*

### Tier 2 — Critic (usage-based add-on)

A developer opts in and Merge Ahead reviews their work in progress — **choosing their
own model, billed on usage**, or bringing their own API key.

**This must not be another AI code reviewer.** That market is crowded and we
would lose. The differentiator is the only thing we have that no reviewer does:

> It critiques your change **against what the rest of the team is building right
> now** — not just against the repo.

*"You're adding a retry wrapper; bob/http-client landed one two days ago."*
*"This assumes `Session.user`, which alice/sso is removing."*

Strategically this earns its place by fixing **R4**: contract catches may be
occasional, but the critic runs on every change, so Merge Ahead stays installed until
the rare catch arrives. Commercially it is clean — usage-based, cost passed
through, no margin risk, and BYO-key removes the enterprise objection entirely.

*Opt-in per developer. Never on by default.*

### Tier 3 — Enterprise

SSO, audit logs, policy controls, multi-repo and cross-service registries,
on-prem, support SLA, private model routing.

### Why self-hosting is an asset, not a limitation

Two MVP constraints turn out to be enterprise requirements we already satisfy:

1. **Self-hosted** — nobody ships uncommitted proprietary source to third-party
   SaaS. Most competitors will spend a year retrofitting this.
2. **Read-only by construction** — *"it cannot modify your code"* passes security
   review in one sentence. Every write-capable AI vendor is fighting that battle.

---

## 6. Cut, and staying cut

| Cut | Why |
|---|---|
| Duplicate-abstraction detection | Rare for the target user; doubles index work; dilutes the pitch. The registry gives it cheaply later if it ever matters |
| Conflict detection as the headline | The premise failed. Line-overlap survives only as a weak internal signal |
| Developer-to-developer chat | Slack wins. **The channel is repurposed** as how the team talks to the middle agent — which is not Slack's job |
| "You have 5 files open" advisories | Tells developers what they already know. Nags train people to ignore the surface that matters |
| Auto-resolution, editor control, merge queue | The read-only boundary is a security-review asset. Never trade it |

---

## 7. Open decisions

| # | Decision | Blocks | Status |
|---|---|---|---|
| D1 | **Primary language for symbol extraction** | Phase 1.1 — all of it | **Open, blocking** |
| D2 | Managed vs self-hosted default for Tier 1 | Phase 4 | Open |
| D3 | Does Copilot get an adapter, or only CLI? | Phase 2.3 | Open |
| D4 | Backtest on which repo | Phase 0 | Open |

**D1 is the blocking one.** TypeScript has a compiler API that yields the exported
surface exactly; Python needs AST plus inference and will be fuzzier; Go and Java
sit between. One language properly beats four badly.

---

## 8. The one metric

> **Catches per developer per week** — times an agent wrote different code because
> the middle agent told it something it could not have known from its own machine.

Not conflicts detected. Detection is cheap and flatters itself. **Changed
behaviour is the product.** If that number is flat at zero after a month of real
use, the thesis is wrong and no amount of polish will rescue it.
