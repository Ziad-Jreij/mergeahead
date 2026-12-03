# production.md — what Merge Ahead needs before a real team runs on it

Companion to `CLAUDE.md` (repo root) (what Merge Ahead is and why it's shaped this way) and
`scenarios.md` (what each layer must handle, with an honest status column).

> **Read `roadmap.md` first.** The product has been repositioned from a
> pre-push conflict dashboard to a cross-branch contract guard for teams of
> coding agents. The hardening work below still applies — it is the same
> server, connector, advisor and read-only boundary — but the *feature* being
> hardened has changed. Items here that refer to conflict detection as the
> headline are superseded.

This document answers one question: **what stands between the current MVP and ten
people on one repo trusting it during a working day.**

It is deliberately *subtractive about scope and additive about robustness*. Every
feature described in `CLAUDE.md` (repo root) stays. Nothing here proposes replacing the
canvas, the advisor, the MCP layer, or the read-only boundary. The gaps below are
about survivability, cost, trust, and advisor quality — not about the idea.

---

## 0. The production target (say it out loud, then build to it)

Being specific here is what makes the rest of the document decidable.

| Dimension | Target |
|---|---|
| Team size | **10 developers**, one repo room, all on the same product |
| Deployment | **One self-hosted server** the team already trusts — a small VM, or a container on internal infra. Not multi-tenant, not public. |
| Uptime expectation | "Working day". A restart is acceptable; **silent wrong data is not.** |
| Session length | 8+ hours continuous, laptops sleeping and waking throughout |
| Data sensitivity | **Uncommitted proprietary source code.** This is the highest-sensitivity thing the team owns, and Merge Ahead moves it off the machine that wrote it. |
| Failure mode we accept | Degrade to heuristics, loudly |
| Failure mode we do not accept | Show a clean tree when git actually failed; show a conflict as resolved when it isn't; lose someone's claim |

Everything below is scoped to that. At 10 users you do **not** need horizontal
scaling, delta broadcasts, a queue, or Kubernetes. Single process, one repo room,
a small database. Resist the urge to build for 1000 — the design target in
`scenarios.md` §7 is 3–10 and the graph stops being the right picture past that.

---

## 1. What already works — do not rebuild these

Establishing this first, so a production push doesn't quietly regress the thing
that makes Merge Ahead worth using.

| Capability | Where | Keep because |
|---|---|---|
| Live pre-push visibility of uncommitted diffs | `connector/` → `server/` → `dashboard/` | This is the entire product |
| Instant heuristic conflicts, model refinement after | `conflicts.js` + `server/index.js` `refine()` | The dashboard never waits on an API call. This is a correct and hard-won architecture — preserve it exactly |
| Semantic conflict classification at symbol level | `detectAllSemantic()` | Line overlap alone produces false confidence; this is the real signal |
| Read-only advisor producing owned tasks | `advisor.js` | The defining feature and the safety boundary |
| Deterministic offline advisories (branch drift, desync, mixed remotes, wide surface) | `proposeAdvisories()` | Works with no API key, self-clears, keyed against duplication. Genuinely good design |
| Horizon (`now` / `later` / `unsure`) separate from severity | `horizonFor()` + `scenarios.md` §6 | "How bad" and "when" are different questions. Most tools conflate them |
| Per-file task grouping instead of pairwise | `taskKey()` → `conflict:${file}` | Already fixed the C(N,2) explosion. Critical at 10 people |
| MCP server for each developer's own agent | `connector/mcp.js` | The agent-to-agent half of the vision, correctly pull-only |
| Identity = username across connector + dashboard + MCP | throughout | Makes ownership meaningful |
| Offline degradation everywhere | `conflicts.js`, `advisor.js` | No key ⇒ reduced quality, never a blank screen |

**Architectural invariants that must survive every change below** (from
`scenarios.md` §8): Merge Ahead never acts; the dashboard never waits on the model;
offline still works; identity is the username; data shapes change in all four
consumers at once.

---

## 2. Blockers — ranked

Rank by *what breaks a real team's day*, not by what's hardest.

### P0 — a 10-person team hits these on day one

| # | Blocker | What actually happens | Where |
|---|---|---|---|
| P0-1 | **Unbounded API spend** | Semantic classification fires per changed pair per debounce window. Costs scale with edits × touchers, not with team size. See §3 — a plausible day is in the hundreds of dollars. | `conflicts.js`, `server/index.js:REFINE_DEBOUNCE_MS` |
| P0-2 | **Offline TTL destroys claimed work** | A dev closes their laptop for 5 minutes. The reaper deletes them → their changes vanish → the conflict disappears → `reapTasks()` flips the task to `done`. Someone's *claimed, in-progress* task silently leaves the dock. On return, a **new** task with a **new id** is created and ownership is lost. | `server/index.js` reaper + `reapTasks()` |
| P0-3 | **Advisor writes the prompt to the wrong person** | Conflicts are grouped per file (correct), so `between` can hold 3+ names. `proposeTask()` then does `const [a, b] = conflict.between` and writes a prompt addressed to the alphabetically-first two — ignoring everyone else, and often addressing someone who isn't the claimer. The offline `fallbackTask()` handles the crowd case *better* than the model path. | `advisor.js:proposeTask()` |
| P0-4 | **All errors are swallowed** | `catch {}` in both `classifyFileSemantic()` and `proposeTask()`. An invalid API key, an exhausted credit balance, a 429 storm, and a healthy heuristic fallback are **indistinguishable** — from the logs, the dashboard, and the operator. You cannot tell whether the AI half of your product is running. | `conflicts.js`, `advisor.js` |
| P0-5 | **`.env` is documented but never loaded** | `.env.example` says "copy to `.env`". Nothing reads it — no `dotenv`, no `--env-file`. Every operator who follows the README gets the offline path and no explanation (compounded by P0-4). | project-wide |
| P0-6 | **In-memory state** | Restart or crash loses every task, claim, status, and chat message. "Alice is handling this" — the whole coordination signal — evaporates. | `server/index.js:state` |
| P0-7 | **Identity is self-asserted** | Anyone holding `AHEAD_TOKEN` joins as any username and claims any task as anyone. The token also travels in the dashboard URL query string (`?token=`), so it lands in browser history, referrer headers, and proxy logs. | `server/index.js:join`, `dashboard/index.html:440` |
| P0-8 | **The project is not in git** | `git status` in the project root: *not a repository*. A git collaboration tool with no version control, no CI, no reviewable history, no rollback. | project root |

### P1 — hit within the first week

| # | Blocker | What actually happens | Where |
|---|---|---|---|
| P1-1 | **git failure looks like a clean tree** | `getPendingChanges()` catches everything and returns `[]`. A `maxBuffer` overflow on a large diff, a git lock, an index corruption — all render as "this developer has no pending work." Teammates make decisions on it. Silent wrong data is the one failure mode §0 rules out. | `gitDiff.js` |
| P1-2 | **Watcher ignores only `.git/` and `node_modules/`** | On a real repo it also watches `dist/`, `build/`, `target/`, `.venv/`, `coverage/`, caches. Build output churn re-triggers the diff constantly (feeding P0-1), and large trees hit Linux inotify watch limits. | `connector/index.js` |
| P1-3 | **No API concurrency cap or rate-limit handling** | `detectAllSemantic()` runs `Promise.all` over every heuristic conflict, uncapped. Ten people on one hot file = 45 pairs = 45 simultaneous requests. 429s follow, and P0-4 hides them. | `conflicts.js` |
| P1-4 | **No request timeout** | SDK default is 10 min with 2 retries — up to ~30 min wall clock. `repo.inFlight` holds that file's key the entire time, blocking any task for it. | `conflicts.js`, `advisor.js` |
| P1-5 | **Unbounded memory** | `repo.chat` is `push`ed forever (only the *snapshot* slices to 100). `repo.tasks` keeps every `done` task for the process lifetime. Both grow all day. | `server/index.js` |
| P1-6 | **Untracked files invisible** | `git diff HEAD` skips them. A new file is exactly where a collision is most likely (two people both creating `src/auth/session.py`) and Merge Ahead cannot see it. `scenarios.md` C7. | `gitDiff.js` |
| P1-7 | **No privacy control** | Every viewer receives every developer's full patch text in every snapshot. There is no way to exclude a file, pause sharing, or work on something sensitive without broadcasting it. | `server/index.js:snapshot()` |
| P1-8 | **No operational surface** | No health endpoint, no readiness check, no structured logs, no metrics, no supervision beyond `nohup` + a pid file. | `server/`, `scripts/` |

### P2 — real, but survivable at 10 users

| # | Item | Note |
|---|---|---|
| P2-1 | Full-snapshot broadcasts | 30 KB at 8×6 (`scenarios.md` §7). Fine at 10. Revisit only if the team grows |
| P2-2 | No browser tests | The dashboard is the weakest-tested layer — everything 🟡 at best |
| P2-3 | Binary files, deleted files | `scenarios.md` C9, C10 — untested paths |
| P2-4 | No protocol version field | Connector/server skew after an upgrade fails confusingly |
| P2-5 | G12 (branch already merged) | Documented limit. Leave it |
| P2-6 | Two connectors, same username | Documented, unhandled (`scenarios.md` C17) |

---

## 3. Cost governance — the single most urgent item

Unbounded model spend is the fastest way to have this switched off. It deserves
its own section because the fix is design, not a config flag.

### Why it scales badly

The semantic cache is keyed by `hash(file, patchA, patchB)`. When **one** developer
saves a file, every pair involving them on that file invalidates. So per save the
cost is linear in the number of people touching that file — and every developer
saves, all day. Editors autosave. `chokidar` fires on writes, not on intent.

```
calls/minute  ≈  devs × saves-per-minute × (touchers-per-shared-file − 1)
```

### Estimated cost (verify with real numbers — see below)

Per classification call: system prompt + two patches (each capped at 6000 chars
≈ 1.5K tokens) ≈ **3–4K input tokens**, plus adaptive thinking output at effort
`low` ≈ **300–800 output tokens**.

At Claude Opus 5 rates — **$5 / MTok input, $25 / MTok output** — that is roughly
**$0.03 per classification**. Advisor task generation is larger (`max_tokens:
8000`, default effort `high`) — roughly **$0.05–0.10 per task**.

| Scenario (10 devs) | Calls/min | Est. $/hour | Est. $/8h day |
|---|---|---|---|
| Quiet — 1 shared file, 2 touchers, 1 save/min each | ~10 | ~$18 | ~$145 |
| Normal — 3 shared files, 3 touchers, 4 saves/min each | ~80 | ~$144 | ~$1,150 |
| Hot — everyone in one module | 200+ | $360+ | $2,900+ |

These are estimates from the current parameters, not measurements. **The first
task in this section is to stop estimating** — log `response.usage`
(`input_tokens`, `output_tokens`, `cache_read_input_tokens`) on every call and
read the real figure. But the order of magnitude is enough to act on now.

### Fixes, in the order they pay off

1. **Raise `REFINE_DEBOUNCE_MS` from 800 ms to 5–10 s.** Human collaboration does
   not need sub-second conflict detection — the *heuristic* already broadcasts
   instantly and that's what makes the UI feel live. The model pass is the slow,
   considered layer; let it be slow. Biggest single saving, zero quality loss.
2. **Tier the models.** Classification is a bounded judgement — run it on
   **`claude-haiku-4-5`** ($1 / $5 per MTok, 5× cheaper both directions) or
   `claude-sonnet-5` ($2 / $10). Keep **`claude-opus-5`** for `proposeTask()`,
   where the paste-ready prompt *is* the product and quality is visible to the
   user. Two env vars: `AHEAD_CLASSIFY_MODEL` and `AHEAD_ADVISOR_MODEL`, both
   defaulting sensibly.
   *(Note: `.env.example` currently suggests `claude-haiku-4-5-20251001` — the
   correct current id is `claude-haiku-4-5`, with no date suffix.)*
3. **Lower advisor effort to `medium`** and cut `max_tokens` to ~4000. The task
   schema asks for a title, a description, and 4–8 sentences.
4. **Cap concurrency** at ~4 simultaneous requests (fixes P1-3 at the same time).
5. **Set an explicit per-request timeout** — 30–60 s (`client.messages.create({…},
   { timeout: 60_000 })`). Fixes P1-4 and stops `inFlight` deadlocks.
6. **Per-repo daily budget** in dollars. On exhaustion, degrade to heuristics and
   **say so on the dashboard** — "AI classification paused: daily budget reached."
   Degradation must always be visible; that is the same rule as P0-4.
7. **Skip the model entirely where it cannot change the answer.** A `hard`
   heuristic verdict on a `horizon: "now"` same-branch overlap is already
   actionable — the model can only re-word it. Spend calls on `soft` verdicts,
   where promote/clear is a genuine judgement.
8. Prompt caching is *not* worth it yet — the system prompts sit below the
   minimum cacheable prefix. Revisit if they grow past ~1K tokens.

**Target: under $20/day for a 10-person team.** That is affordable-forever
territory, and steps 1–3 alone get most of the way.

---

## 4. The advisor at production quality

This is the defining feature, so "production" means more than "it doesn't crash."
It means the advisor **understands the pipeline** and **communicates well with
each developer's own agent.** Both within the read-only boundary — none of the
below gives the advisor a tool, a file handle, or a channel into an editor.

### 4.1 What the advisor can currently see

`proposeTask()` receives `snapshot(repoId)` — every dev's changes, the conflict,
branches, remotes. That is a good foundation and more than most tools have. What
it is missing is **time and outcome**:

| Missing input | Why it matters | Read-only? |
|---|---|---|
| Recent chat for this repo | "I'm refactoring auth all morning" is context the model should have. It's already in `repo.chat` and simply isn't passed | ✅ already in state |
| Task history for this file | If this file conflicted twice today and was resolved both times, that's a pattern worth naming | ✅ state only |
| How long each dev has held their change | A 4-hour-old uncommitted change is a different risk than a 4-minute-old one. `lastSeen` exists; first-seen does not | ✅ add a timestamp |
| Which files move together historically | The strongest collision predictor there is | ⚠️ needs commit history — read via the **connector** (already shells out to git read-only), never the advisor |
| Whether previous advice worked | Currently unknowable. See 4.4 | ✅ state only |

The hard rule holds: **the advisor takes state in and returns text.** Enriching the
*input* is not the same as giving it capability. Anything requiring a git read is
gathered by the connector — which already does read-only git — and travels
upstream as data.

### 4.2 Fix the crowd case (P0-3)

Grouped conflicts carry N names; the model path only reads two. Concretely:

- Pass **every** toucher's diff for the file, not `[a, b]`.
- The schema currently returns one prompt. It should return **one prompt per
  participant**, or — simpler and better — the prompt should be generated
  **on claim**, addressed to the person who actually claimed it. A prompt written
  for Alice is not useful to Carol, and Carol is who clicked the button.
- Generate-on-claim also cuts cost: no prompt is written for a task nobody takes.
  The card only needs the title and description up front.

This is the single highest-leverage advisor change. It converts the prompt from
"generically about a conflict" to "addressed to me, about my working tree."

### 4.3 Communicating with each developer's agent

The MCP layer is the right shape and the direction of control is correct. To make
it genuinely useful to a coding agent rather than a state dump:

| Addition | What it gives the developer's agent | Boundary |
|---|---|---|
| `ahead_briefing()` | One compact paragraph — who's active, what's hot, what involves me, what I should avoid touching. An agent shouldn't have to assemble that from three tool calls before every task | Pull-only |
| `task_prompt(taskId)` regenerated for the caller | Ties 4.2 to the agent path: my agent gets a prompt written for *me*, not for whoever came first alphabetically | Pull-only |
| **MCP resource subscriptions** on conflicts/tasks | The agent learns "a new task involves you" without polling. Still pull-shaped: the *developer's* agent subscribed, and Merge Ahead only publishes to a subscription that agent opened | ✅ Still no push into an editor — nothing is executed, and no command crosses the line |
| `will_this_collide(files[])` | The highest-value tool: an agent about to edit a set of files asks first. This is precisely the "avoid generating colliding code" goal from Roadmap 3 | Pull-only |
| Stable structured errors | Currently `offline()` returns prose. An agent handles a typed `{code: "AHEAD_OFFLINE"}` far better | — |

Keep `claim_my_task` as the only mutating tool, and keep it equivalent to the
human clicking Claim. **Do not add a `resolve_task` that an agent can call
autonomously** — "done" must remain a human assertion, or the ownership signal
stops meaning anything to the rest of the team.

### 4.4 Measuring whether the advice is good

Right now there is no way to know. Nothing records whether a task was useful, and
without that the advisor cannot be tuned — you'd be guessing at prompt changes.

Minimum viable feedback, all local and read-only:

- Record `claimedAt` and `clearedAt` on each task. **Time-to-clear after claim** is
  the core quality signal.
- Record tasks that went `done` **without ever being claimed** — the conflict
  resolved itself, so the advice was probably noise.
- A one-click 👍/👎 on the task card, stored with the task.
- A weekly local summary: tasks raised, claimed, ignored, median time-to-clear,
  and the noisiest advisory type.

Rule of thumb: **an advisory ignored by everyone for a week should be deleted, not
tuned.** At 10 users, a dock nobody reads is worse than no dock — it teaches the
team that Merge Ahead is background noise, and that's unrecoverable.

---

## 5. Security & privacy

Merge Ahead moves **uncommitted proprietary source** off the machine that wrote it. That
deserves proportionate care, and it's also the thing that will be asked about
first by anyone approving this internally.

| # | Item | Fix |
|---|---|---|
| S1 | Token in the dashboard URL (`?token=`) | Move to a short-lived cookie or a POST'd login; keep tokens out of history, referrers, and proxy logs |
| S2 | Self-asserted identity | Per-user tokens mapped to usernames server-side, so `claim_task` reflects who actually claimed. A shared secret cannot express ownership |
| S3 | `cors: { origin: "*" }` | Pin to the dashboard's own origin |
| S4 | No transport security | Terminate TLS at a reverse proxy; never run this over plain HTTP off localhost |
| S5 | Patches to the Anthropic API | Document it plainly in the README, get the team's explicit consent, and note Anthropic's data-retention terms. Nobody should discover this after the fact |
| S6 | No file-level opt-out | An `.aheadignore` (same syntax as `.gitignore`) honoured **in the connector** — so excluded files never leave the machine at all, rather than being filtered server-side |
| S7 | No pause | A "pause sharing" toggle in the connector. Someone will need it, and if it doesn't exist they'll kill the daemon and never restart it |
| S8 | Unbounded server-side payloads | The 6000-char cap is enforced in the connector only. Enforce it server-side too, plus a max file count per `changes` event |
| S9 | Secrets in diffs | A tracked config file with a credential is broadcast to everyone and sent to the API. At minimum, pattern-scan patches in the connector and redact obvious key shapes |
| S10 | Chat and usernames rendered in the dashboard | `esc()` is used at the render sites reviewed — keep it that way, and add a test. `scenarios.md` D20 is 🟡 |

---

## 6. Persistence & lifecycle (fixes P0-2, P0-6, P1-5)

**SQLite via `better-sqlite3`** — one file, no service, synchronous, ideal at this
scale. Do not reach for Redis or Postgres for ten users.

Persist: `tasks` (with full lifecycle timestamps), `chat`, and a light record of
`devs` (last-known branch, base, pushed head). Do **not** persist live
`pendingByDev` — connectors repopulate it within a second of reconnecting, and
stale diffs are worse than none.

Then fix the lifecycle bugs that persistence alone doesn't solve:

- **Split "offline" from "gone."** Raise the reaper TTL to hours, and treat a
  developer's disappearance as *unknown state*, not *no changes*. A dev at lunch
  should render dimmed with their work intact, not vanish.
- **Never auto-`done` a claimed task.** If the conflict disappears while someone
  owns it, move it to `stale` and let the owner confirm. Auto-closing someone's
  claimed work is how a team stops trusting the dock.
- **Reconcile by key on return.** A returning developer whose conflict reappears
  should re-attach to the existing task and its ownership — not spawn a new id.
- **Bound the arrays.** Trim `repo.chat` on push, not just in `snapshot()`. Evict
  `done` tasks from memory once written to SQLite.

---

## 7. Operations

| # | Need | Concretely |
|---|---|---|
| O1 | Real env loading | `node --env-file=.env server/index.js` (Node 20.6+) or add `dotenv`. Fixes P0-5 |
| O2 | Startup self-check | On boot, log whether the API key is present **and valid** (one cheap call). "Semantic conflicts: enabled" should mean it works, not that a variable is set |
| O3 | `/healthz` and `/readyz` | Rooms, connected devs, DB reachable, last successful API call, spend today |
| O4 | Structured logs | JSON lines with `repoId`, `devId`, event, duration, token usage. Replaces `.ahead-logs/*.log` |
| O5 | Supervision | `systemd` unit or a container with a restart policy. `nohup` + pidfile is a demo tool, not a deployment |
| O6 | Error visibility | Typed SDK error handling (`RateLimitError`, `AuthenticationError`, `APIConnectionError`) instead of `catch {}`, surfaced as a dashboard banner. **This is P0-4 and it belongs in the first push** |
| O7 | Backup | SQLite file to a nightly snapshot. Small, cheap, worth it |
| O8 | Version handshake | Connector sends its version on `join`; server warns on mismatch. Fixes P2-4 |
| O9 | CI | `node test/e2e.js` on every push. Requires P0-8 first |
| O10 | Connector install path | Ten people should not run `node connector/index.js /path alice team-project` by hand. A `npx ahead-connect` or a tiny launchd/systemd user unit per machine — adoption dies on setup friction |

---

## 8. Testing gaps worth closing before rollout

The existing 56-assertion offline suite is genuinely good and covers the server
contract well. The gaps that matter at 10 users, in priority order:

1. **Reaper + task lifecycle interaction** (P0-2) — assert that a dev going offline
   does not `done` a claimed task. `scenarios.md` S6 is ⬜ and it's now the highest-
   value untested path in the system.
2. **Crowd conflicts** (P0-3) — 3+ devs on one file; assert every participant
   appears and the prompt addresses the claimer.
3. **Cost guard** — assert the debounce actually collapses N rapid changes into one
   model call, and that the cache prevents a second call for identical diffs
   (`scenarios.md` A6, ⬜).
4. **Reconnect identity + task re-attachment** — extends the existing S2 coverage.
5. **git failure paths** (P1-1) — assert a `maxBuffer` overflow reports an *error
   state*, not a clean tree.
6. **A single smoke browser test** — load the dashboard, apply a snapshot, assert
   the graph renders and escaping holds. One Playwright test moves the whole
   `scenarios.md` §4 table off 🟡.

---

## 9. Sequenced plan

Ordered so each phase leaves the system in a shippable state.

### Phase 1 — Don't lose money, don't lose data *(the gate to any real use)*
- ✅ P0-5 env loading (`server/env.js`) + O2 startup key validation
- ✅ P0-4 / O6 typed errors recorded (`server/aiStatus.js`), logged, and shown as
  a dashboard banner + `/healthz`
- ✅ §3 steps 1–5: refine throttle with max-wait, model tiering
  (Haiku classify / Opus advisor), advisor effort `medium`, concurrency cap,
  per-request timeouts
- ✅ P0-2 claimed tasks park as `stale` instead of auto-closing; ownership and
  task id survive a teammate's round trip. Regression-tested
- ✅ P1-5 chat and finished-task arrays bounded
- ✅ Branch/commit/push detection with no working-tree change (`pollGitIdentity()`
  in `connector/index.js`) — a stale branch silently mis-timed every `horizon`
- ✅ P0-6 persistence for tasks, chat and dev git position (`server/store.js`),
  with graceful flush on SIGTERM/SIGINT. **Not SQLite** — an atomic JSON file.
  better-sqlite3 is a native module (build tools on the VM, and a compile
  failure at deploy time on the one component whose job is surviving restarts),
  Node 20 has no built-in `node:sqlite`, and the data is tens of KB that we
  never query. Revisit if state needs querying or passes a megabyte
- ✅ P0-8 `git init` + baseline commit
- ✅ CI running `node test/e2e.js` on Node 20 and 22, offline, plus a build-
  failing assertion that the advisor never imports `fs` or `child_process`

**Ship gate:** restart the server mid-session — every claim survives. Run a normal
day and read the actual dollar figure from logged usage.

> **Status:** Phase 1 complete. The
> dollar figure is now measurable — `curl /healthz` reports real token usage and
> an estimated cost per model. `../team-mode.md` is the runbook.

### Phase 2 — Don't lie, don't leak *(the gate to being trusted)*
- P0-2 offline/gone split; never auto-`done` a claimed task; re-attach on return
- P1-1 git failures report an error state instead of an empty tree
- P1-2 `.gitignore`-aware watching
- P1-5 bounded chat and task arrays
- S1–S4 token handling, per-user identity, CORS, TLS
- S5–S7 explicit data-flow disclosure, `.aheadignore`, pause toggle
- Tests 1, 2, 4, 5 from §8

**Ship gate:** ten simulated developers for eight hours, laptops sleeping and
waking, no lost claims, no phantom clean trees, flat memory.

### Phase 3 — Make the advisor genuinely good *(the gate to being loved)*
- 4.2 crowd-aware, generate-prompt-on-claim addressed to the claimer
- 4.1 richer pipeline input: chat, task history, change age
- 4.3 `ahead_briefing()`, `will_this_collide()`, per-caller `task_prompt`,
  structured MCP errors
- 4.4 feedback loop: timestamps, 👍/👎, weekly summary
- §3 steps 6–7: budget cap with visible degradation, skip calls that can't change
  the verdict

**Ship gate:** median time-to-clear is measurable and falling; no advisory type is
ignored by everyone for a week.

### Phase 4 — Only if the team grows past 10
P1-6 untracked files · P2-1 delta broadcasts · P2-2 browser tests · P2-3 binary and
deleted files · P2-6 duplicate usernames · file-first matrix layout beyond 10 devs

---

## 10. Explicitly out of scope — protect the idea

The pressure to add these will be real. Each one turns Merge Ahead into a tool that
already exists, and the reason Merge Ahead is interesting is that it sits in a gap
nothing else occupies.

| Not building | Why |
|---|---|
| **Auto-resolving conflicts** | Breaks the hard boundary in `CLAUDE.md` (repo root). The human-in-the-loop paste *is* the ownership signal. Remove it and Merge Ahead becomes a merge bot nobody trusts |
| **Merge Ahead driving anyone's editor or agent** | Same boundary. Control flows one way: the developer's agent pulls |
| **PR review, CI status, issue tracking** | GitHub does these. Merge Ahead's entire value is the window *before* the push |
| **A merge queue** | Post-push. Different problem, crowded space |
| **Multi-tenant SaaS** | Uncommitted proprietary source. Self-hosted per team is the right shape, and it's also what makes S5 answerable |
| **Chat as a product** | The alignment chat exists to caption a conflict in place. It must never grow into Slack |
| **Supporting 50+ developers on the canvas** | `scenarios.md` §7 measured it: the graph stops being the right picture. A different visualization for a different scale is a different product |

---

## 11. One-line summary

Merge Ahead's idea and architecture are sound and its boundaries are well chosen. Three
things stand between it and a real ten-person team: **spend that scales with
keystrokes**, **state that evaporates on restart or a closed laptop**, and **an AI
layer whose failures are invisible**. Fix those and the advisor stops being a demo
and becomes something a team leaves running.
