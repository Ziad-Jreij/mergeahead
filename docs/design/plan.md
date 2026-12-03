# plan.md — Merge Ahead as the "tech lead in the loop"

Status: **proposed direction, agreed 2026-10-05, not yet built.** This supersedes
the product framing in `roadmap.md` §1 where they disagree; ROADMAP's risk
register, the read-only boundary, and the contract-guard work all carry over.

Read this first when picking the project up in a new session.

---

## 1. The problem we're solving

People (developers and non-developers) now build mostly through AI agents. Four
pains follow:

1. **Developers are out of the loop.** Agents change too much, too fast, and are
   not reliably correct. Nobody reads every line anymore.
2. **Teams can't align.** Colleagues spend time *and tokens* asking their own AI
   to explain what a teammate's agent did, just to get a high-level picture.
3. **Nothing is traceable.** With two or more people, the only way to keep it
   sane is to plan who does what and keep each agent inside its feature. Nobody
   enforces that.
4. **Agents produce prototypes; experienced engineers with agents produce
   products.** The difference is not code generation. It is judgment the senior
   engineer supplies: scope decided up front, knowing what *not* to touch,
   noticing drift, and being able to explain what changed and why.

**The product is that judgment, made persistent and shared.**

## 2. Why neither existing layer is enough alone

- **Layer 1 — live uncommitted-diff dashboard.** Keeps the dev in the loop, but
  uncommitted work is a weak, noisy signal (ROADMAP §1 already concluded this).
  Keep the dashboard; drop "live diffs" as the headline.
- **Layer 2 — cross-branch contract guard.** Best technical work in the repo,
  but it pays off only occasionally, needs 20+ engineers, and gives a solo
  developer nothing. Fails the "used every day" requirement. Keep it as one
  check inside the guard below.

## 3. The product: Plan → Scope → Guard → Receipt → Review

Merge Ahead supervises every coding agent (yours and your teammates') and **never
writes code itself**. The read-only boundary in `CLAUDE.md` (repo root) is unchanged.

| Step | What happens | Pain | Reuses |
|---|---|---|---|
| **Plan** | A feature is split into tasks. Each task has: intent, allowed files/symbols, contracts it may change, acceptance criteria. Assigned per developer, or per agent session when working alone. | 3 | `server/advisor.js`, tasks, claim flow |
| **Scope** | At agent session start, it receives only its task and the relevant context, not the whole repo. | tokens, hallucinations | `hooks/session-start.*` |
| **Guard** | Before each edit, a local zero-network check: file in scope? someone else's task? touches a contract changing on another branch? If so, the hook returns an **"ask"** decision so the *human* decides. This is the reflective agent that suggests *not* implementing, at no model cost. | 1 | `hooks/pre-edit.*`, `connector/mirror.js`, `server/registry.js` |
| **Receipt** | At session end / commit, a short receipt: what was asked, what changed, deviations from the plan, what is unverified (tests not run, assumptions made). Every claim links to the diff lines it describes. | 2 | `connector/eventlog.js`, advisor-style model call |
| **Review** | Dashboard becomes a feed of receipts and deviations per person and per task. The dev approves, flags, or reassigns. | 1 | `dashboard/index.html` |

**Solo mode:** plan → scoped sessions → receipts → review. The daily habit;
also serves non-developers building with AI.
**Team mode:** adds disjoint task scopes, the cross-branch contract guard, and a
shared receipt feed. Useful alone, better together (Figma/Linear pattern). Solo
is the on-ramp; teams are the revenue.

## 4. KPIs — measurable ones only

Do not market "fewer hallucinations"; it is unmeasurable. Measure:

| Metric | What it proves |
|---|---|
| **Tokens per merged task** | scoped context + one receipt beats N teammates re-explaining |
| **Rework rate** — lines rewritten within 7 days of merge | quality / accuracy |
| **Out-of-scope edits caught**, and % the human agreed with | the guard is useful, not noise |
| **Receipts read per receipt written** | whether pain 2 is real; if nobody opens them within ~2 weeks, rethink |
| **% of sessions whose receipt was opened** | daily-use retention |

## 5. Risks

- **Crowded space for solo planning:** Kiro, GitHub Spec Kit, Claude Code and
  Cursor plan modes. Our edge is **multi-person, multi-agent, vendor-neutral,
  durable shared record**. Lead with team receipts + cross-branch guarding,
  not planning alone.
- **A wrong receipt is worse than none.** Receipts must cite diff lines and say
  "unverified" rather than guess.
- **Critic must stay cheap and opt-in.** Deterministic checks first; call the
  model only when a check is ambiguous. Generic AI code review is a market we
  would lose; critique *against the plan and the team* is ours.
- **Platform risk (ROADMAP R1) grows** with this direction. Keep all
  intelligence server-side and agent-agnostic; adapters only deliver text.

## 6. Build order — each step usable on its own

1. **Receipts.** A Stop/SessionEnd (and/or post-commit) hook producing a receipt
   from the diff (+ transcript when available), stored via the event log and
   sent to the server; a receipt feed on the dashboard. Fastest test of daily
   use, works solo, mostly reuses existing code. **← start here.**
2. **Task scope + scope guard.** Task definition with allowed paths;
   `SessionStart` injects it; `PreToolUse` does a deterministic path check
   inside the existing 50 ms budget and returns "ask" when out of scope.
3. **Intent vs. actual** in receipts: deviation flags against the task.
4. **Team planner.** Split a feature into tasks with non-overlapping scopes and
   assign them; the contract registry plugs in here.
5. **Critic tier.** Opt-in, usage-based (ROADMAP §5 Tier 2).

## 7. Housekeeping still to do

- `CLAUDE.md` (repo root) is stale: it frames the dashboard/conflicts as the product, says
  state is in-memory only (tasks/chat now persist via `server/store.js`), and
  says "Step 3 is still open" next to "BUILT". Update it once step 1 lands.
- `roadmap.md` lists D1 (primary extraction language) as "Open, blocking" for
  Phase 1.1, yet 1.1 is marked done (extraction is model-based and
  language-agnostic today). Resolve or reword.
- `README.md` still leads with the pre-push dashboard pitch.
