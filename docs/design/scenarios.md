# scenarios.md — what Merge Ahead must handle, per layer

The checklist we build against. Before changing a layer, read its section; after
changing it, update the Status column honestly. A scenario is not "covered"
because the code looks like it would work — only because something exercised it.

> **A note on ✅.** C5 was marked ✅ while the real path was broken: the e2e test
> emits a `changes` event by hand, so it proved the *server* handles a branch
> change — never that the connector notices one. A green assertion covering the
> layer below the bug is the most expensive kind of false confidence. When
> marking something ✅, check that the test enters through the same door a user
> does.

**Status legend**

| Mark | Meaning |
|---|---|
| ✅ | Asserted in `test/e2e.js` — regressions will fail the suite |
| 🟡 | Verified by hand against the live demo, but nothing guards it |
| ⬜ | Known gap. Either unbuilt, or built and never exercised |

---

## 1. Connector (`connector/index.js`, `connector/gitDiff.js`)

Watches one working tree. Read-only against the repo.

| # | Scenario | Expected | Status |
|---|---|---|---|
| C1 | Repo has commits, files edited | Emits `changes` with file + hunks + patch | ✅ |
| C2 | Repo has **no commits yet** | `git diff HEAD` fails → report a clean tree, don't crash | 🟡 |
| C3 | Path is not a git repo | Same: clean tree, daemon stays up | 🟡 |
| C4 | Detached HEAD | `branch: null`, dashboard shows "detached" | 🟡 |
| C5 | Developer switches branch | New branch reported within `AHEAD_GIT_POLL_MS` | 🟡 |
| C5b | **Branch switch with no file edit** | `git checkout -b` leaves the tree byte-identical and the watcher ignores `.git/`, so nothing fired and the stale branch was reported indefinitely — mis-timing every `horizon`. Now caught by `pollGitIdentity()` | 🟡 verified by hand |
| C5d | **Commit within the first seconds after the connector starts** | Reported. Used to be silently absorbed: the identity poll took its baseline on its first 5s tick, so anything committed before then was treated as already known and never reached the registry | 🟡 verified by `npm run demo:contract` |
| C5c | **Commit or push with no working-tree change** | Same root cause: HEAD moves, no file event, so `pushed` never fired. Same fix | 🟡 verified by hand |
| C6 | File edited, then reverted | Change disappears from the snapshot | 🟡 |
| C7 | **Untracked (brand new) file** | Should appear as a whole-file change | ✅ `git ls-files --others`, whole-file hunk; binaries share no content (`test/agent-mode.js`) |
| C8 | Diff larger than 6000 chars | `patch` truncated, hunks still complete | 🟡 |
| C9 | Binary file changed | Should not emit a garbage patch | ⬜ untested |
| C10 | File deleted | Appears as a change on that path | ⬜ untested |
| C11 | Commit + push | `pushed` emitted, pending cleared | ✅ |
| C12 | Commit **without** push | Stays pending, not cleared | 🟡 |
| C13 | Server unreachable at start | Retries; no crash | 🟡 |
| C14 | Server restarts under it | Reconnects and re-joins with identity | ✅ (identity half) |
| C15 | Rapid keystrokes | 400ms debounce collapses them | 🟡 |
| C16 | `.git/` and `node_modules/` churn | Ignored by the watcher | 🟡 |
| C17 | Two connectors, same username | Collide into one identity | ⬜ documented, not handled |

---

## 2. Server (`server/index.js`)

Holds live state per repo, detects conflicts, owns task lifecycle.

| # | Scenario | Expected | Status |
|---|---|---|---|
| S1 | First join creates the room | Room exists, snapshot sent | ✅ |
| S2 | Connector reconnects | Same `devId`, pending work preserved, not duplicated | ✅ |
| S3 | Dashboard viewer joins | Does **not** register a working tree | ✅ |
| S4 | Connector disconnects | Marked `online:false`, work retained | 🟡 |
| S5 | Viewer/MCP disconnects | Must **not** mark the developer offline | 🟡 |
| S6 | Offline past TTL (8 h, `AHEAD_OFFLINE_TTL_MS`) | Reaped from the room | ⬜ untested (timer path) |
| S7 | `AHEAD_TOKEN` set, wrong token | `rejected` event, no join | ✅ |
| S8 | `AHEAD_TOKEN` set, right token | Admitted | ✅ |
| S9 | Overlapping line ranges | `hard` | ✅ |
| S10 | Same file, disjoint ranges | `soft` | ✅ |
| S11 | Different files | No conflict | ✅ |
| S12 | Conflict appears with no live task | Exactly one task created | ✅ |
| S13 | Same conflict persists | No duplicate task (keyed file + sorted pair) | ✅ |
| S14 | Conflict disappears | Task flipped `done`, stops being surfaced | ✅ |
| S15 | Non-owner sends `task_status` | Ignored | ✅ |
| S16 | Owner sends `task_status` | Applied | ✅ |
| S17 | Devs on different branches | `sameTree:false`, `trees` grouped | ✅ |
| S18 | Server restart | ✅ tasks, claims and chat persist (`server/store.js`); connectors resend live diffs on reconnect |
| S19 | Two repos at once | Rooms isolated | ⬜ untested |
| S20 | Broadcast never blocks on the model | Heuristic goes out immediately; refine follows | 🟡 |

---

## 3. Conflicts + Advisor (`server/conflicts.js`, `server/advisor.js`)

| # | Scenario | Expected | Status |
|---|---|---|---|
| A1 | No `ANTHROPIC_API_KEY` | Heuristic conflicts + template tasks; nothing blank | ✅ |
| A2 | API call throws / times out | Falls back to heuristic verdict and fallback task | 🟡 |
| A3 | Model returns malformed JSON | Falls back, no crash | 🟡 |
| A4 | Semantic promotes soft → hard | Level and reason upgraded | 🟡 mock-verified |
| A5 | Semantic clears a conflict (`none`) | Conflict dropped entirely | ⬜ untested |
| A6 | Same diffs seen twice | Served from cache, no second API call | ⬜ untested |
| A7 | Conflict resolved while advisor is thinking | Task discarded, not surfaced | 🟡 coded, untested |
| A8 | **Advisor cannot act** | No fs-write, git, or child_process import | ✅ grep-guarded |
| A9 | Model writes a bad/empty task | Falls back to template | 🟡 |
| A10 | Task carries a card-level `description` | Shown before anyone opens the prompt | ✅ |
| A11 | **Advisory: teammate on another branch** | `kind:"advice"`, `severity:"info"`, own prompt | 🟡 |
| A12 | **Advisory: one dev holding ≥5 files** | Suggests splitting the change | ✅ |
| A13 | Advisory stops being true | Self-clears, no manual dismissal | ✅ |
| A14 | Advisories are keyed | Never duplicate across broadcasts | ✅ |
| A15 | Advisories need no API key | Deterministic, always available | ✅ |
| A16 | **Advisory: same branch, diverged bases** | Warns the comparison is approximate | ✅ |
| A17 | **Advisory: two repos in one room** | Flags the mistyped repo id | ✅ |
| A18 | Conflict task states *when* it bites | Horizon wording in the description | ✅ |

---

## 3b. Contract extraction (`server/contracts.js`, `connector/gitDiff.js`)

The core of the agent coordination layer (`roadmap.md`). Two layers, same shape
as conflicts: a pure heuristic that always works, and a model layer that falls
back to it.

| # | Scenario | Expected | Status |
|---|---|---|---|
| X1 | Branch changes a public function | Reported with `kind` and `breaking` | ✅ |
| X2 | Branch diff measured from merge-base, not working tree | Durable signal only (`roadmap.md` R5) | ✅ |
| X3 | Diff carries context lines | Class field distinguishable from a local variable | ✅ |
| X4 | Unchanged local variable nearby | Not reported as a change | ✅ |
| X5 | Heuristic confidence | Always `low` - it reads text, not types | ✅ |
| X6 | **Field-level change (`Session.user` -> `user_id`)** | ⬜ **known gap in the heuristic** - definitions only. This is what the model layer is for | ✅ gap asserted |
| X7 | No API key | Semantic layer degrades to heuristic, never throws | ✅ |
| X8 | Repo with no remote | Still resolves a merge-base against local trunk | ✅ |
| X9 | Model promotes a field change the heuristic missed | Needs a key; mock-verified only | 🟡 |
| X10 | Model returns malformed JSON | Falls back to heuristic, logged not swallowed | 🟡 |
| X11 | Purely internal refactor | Returns no contract changes | ⬜ untested |
| X12 | Diff exceeds the 20000-char cap | Truncated; extraction degrades honestly | ⬜ untested |
| X13 | Documentation, lock files, binaries | Never extracted — no contract, and no call spent | ✅ |
| X14 | Schema / migration / OpenAPI files | Still extracted — these often ARE the contract | ✅ |
| X15 | Same change seen from two files | Collapses to one finding | ✅ |

> X6 is deliberate. The heuristic finds definition-shaped lines, so field changes
> are invisible to it - and a field change was the flagship case in the roadmap's
> worked example. Widening the pattern was tried and produced a ~50% false
> positive rate on locals and annotations, which `roadmap.md` R3 rules out.
> Precision in the fallback, recall from the model.

---

## 3c. Contract registry (`server/registry.js`)

What the hook reads, and the asset worth owning (`roadmap.md` R1). Pure module:
state in, ranked answers out.

| # | Scenario | Expected | Status |
|---|---|---|---|
| G1 | Code depends on a changing symbol | Matched, ranked, with an actionable note | ✅ |
| G2 | **Uncommitted work** | **Never warns** — it can still be reverted (R5) | ✅ |
| G3 | Committed / pushed work | Warns | ✅ |
| G4 | Unrelated code | Silent | ✅ |
| G5 | **Generic symbol name (`data`, `user`, `get`)** | Never matches — too noisy to be safe (R3) | ✅ |
| G6 | Bare `.user` without its owner in scope | Does not match | ✅ |
| G7 | Own branch | Never warned about your own work | ✅ |
| G8 | Change reverted | Wholesale replacement forgets it | ✅ |
| G9 | Branch merged | Leaves the registry | ✅ |
| G10 | Briefing with nothing to say | `null` — silence is the default | ✅ |
| G11 | Briefing respects durability | Uncommitted never briefed | ✅ |
| G12 | Ranking | breaking > durability > confidence > recency | 🟡 implicit |
| G13 | Registry survives a server restart | ⬜ **gap** — in memory; connectors repopulate on reconnect |
| G14 | Two branches changing the same symbol | ⬜ untested |
| G15 | Matching cost at 500+ symbols | ⬜ **gap** — regex per entry per edit; needs a budget check against R3's 50ms |

> G5 and G6 are the R3 guards and the reason matching is textual rather than
> parsed: the hook receives a fragment, not a compilable file, and has a 50ms
> budget. Over-matching costs a spurious warning; under-matching costs a missed
> break. The generic-name filter and the qualified-name rule are what keep that
> trade honest.

---

## 3d. PreToolUse hook (`hooks/`)

How the registry reaches an agent. Advisory only; never blocks.

| # | Scenario | Expected | Status |
|---|---|---|---|
| H1 | Edit depends on a contract in flight | Warns, naming symbol + replacement + intent | ✅ |
| H2 | **Never blocks** | No `permissionDecision`, no exit 2, on any path | ✅ |
| H3 | Unrelated edit | Silent | ✅ |
| H4 | Own branch | Silent | ✅ |
| H5 | No connector / no mirror | Silent, exit 0 | ✅ |
| H6 | Malformed stdin | Silent, exit 0, edit unaffected | ✅ |
| H7 | Corrupt mirror | Silent | ✅ |
| H8 | **Gate ⊇ matcher** | Asserted as a property over sample pairs | ✅ |
| H9 | Latency, no match | ~18 ms end to end (budget 50) | 🟡 measured by hand |
| H10 | Latency, match | ~92 ms, only when there is something to say | 🟡 measured by hand |
| H11 | Node missing from PATH | Silent | 🟡 coded, untested |
| H12 | Symbol reached via an alias (`s = get_session()`) | ⬜ **known limit** — owner name never appears |
| H13 | Slow path crashes | Silent; stderr discarded | 🟡 coded |
| H14 | Hook under Cursor / other agents | ⬜ Phase 2 — CLI is the universal path |
| H15 | **SessionStart briefs work in flight** | Grouped by branch, with intent | ✅ |
| H16 | SessionStart with nothing in flight | Silent | ✅ |
| H17 | SessionStart, non-breaking work only | Silent — not worth a daily interruption | ✅ |
| H18 | SessionStart, own branch only | Silent | ✅ |
| H19 | SessionStart, uncommitted only | Silent (R5) | ✅ |
| H20 | SessionStart, malformed stdin | Falls back to `${CLAUDE_PROJECT_DIR}` arg | ✅ |
| H21 | **A warning is given** | Recorded with symbol, branch and the lines that touched it | ✅ |
| H22 | Silent edit | Nothing recorded — the fast path never starts Node | ✅ |
| H23 | **File still uses the stale contract** | `stale` — never counted as a catch | ✅ |
| H24 | File rewritten against the new shape | `heeded` | ✅ |
| H25 | Warned file never written | `absent`, not `heeded` | ✅ |
| H26 | Same warning fired repeatedly | One row, with a count | ✅ |
| H27 | Log line torn by a crash | Skipped; the rest still reads | ✅ |
| H28 | Log cannot be written | Warning still delivered; logging swallows its own failure | 🟡 coded, untested |

> **H8 is the one to watch.** The gate greps fixed strings; the matcher applies
> qualified-name rules. If the gate is ever stricter, warnings vanish with no
> error anywhere. It broke twice during development — once on case sensitivity
> (registry `Session.user` never fired on `session.user.email`), once on the
> owner+member path having no gate term. A gate false positive costs 92 ms; a
> gate false negative costs the product.

---

## 4. Dashboard (`dashboard/index.html`)

Layout: **people → files graph**. People on the left, files currently in flight on
the right, a line from each person to each file they are touching. A file with two
or more lines into it is a collision.

| # | Scenario | Expected | Status |
|---|---|---|---|
| D1 | Nobody connected | Empty state explaining how to start a connector | 🟡 |
| D2 | One person, clean tree | Their block, no file nodes | 🟡 |
| D3 | One person, one file | One line, green | 🟡 |
| D4 | **One person, many files (10+)** | One line per file; files column scrolls; nothing crowded | 🟡 |
| D5 | Two people, same file, conflict | File node red, `⚠2`, both lines red | 🟡 |
| D6 | Two people, same file, soft | Amber | 🟡 |
| D7 | Two people, different files | Both green, no crossing lines | 🟡 |
| D8 | Three+ people | All appear; lines stay legible | 🟡 |
| D9 | Someone on another branch | Header warns; their block labelled with the branch | 🟡 |
| D10 | **See a teammate's actual diff** | Click a file → every toucher's patch, side by side | 🟡 |
| D11 | **State updates** | Nodes patched in place — no teardown, no flicker | 🟡 |
| D11b | No horizontal scrollbar | Graph fits its width; only vertical scroll | 🟡 |
| D11c | **Click a person** | Their wires stay vivid, everyone else fades; click again releases | 🟡 |
| D11d | Advisories in the dock | Blue `note` tag, sorted below conflicts | 🟡 |
| D11e | Recommendation card | Severity, file, title, description, who — prompt behind clicking the card | 🟡 |
| D11f | Chat is noticeable | Floating button, unread badge, wiggles on a new message | 🟡 |
| D12 | Teammate goes offline | Block dimmed, work still shown | 🟡 |
| D13 | Task claimed | All tabs show "▸ name is handling this" | ✅ (server) / 🟡 (UI) |
| D14 | Many recommendations | Conflicts before advisories, hard before soft, then oldest first | 🟡 |
| D15 | Chat | Right-hand panel, toggled, unread count | 🟡 |
| D16 | Very long file paths | Truncate, don't blow the layout | 🟡 |
| D17 | Socket drops | Status dot goes red; last state stays on screen | 🟡 |
| D18 | Window resized | Connector lines re-drawn correctly | 🟡 |
| D19 | Narrow / mobile viewport | ⬜ not designed for |
| D20 | Anything rendered from user input | HTML-escaped | 🟡 |

> No automated browser tests exist. Everything here is 🟡 at best — that is the
> weakest layer in this table and the honest reason to be careful when editing it.

---

## 5. Agent / MCP (`connector/mcp.js`)

The developer's own agent pulling team state. Read-only from Merge Ahead's side.

| # | Scenario | Expected | Status |
|---|---|---|---|
| M1 | Agent lists tools | All five returned | ✅ |
| M2 | `whos_editing(file)` with a teammate holding it | Teammate listed, `isYou:false` | ✅ |
| M3 | `whos_editing` with nobody else | `nobodyElse: true` | 🟡 |
| M4 | `get_teammate_changes` | Excludes the caller | ✅ |
| M5 | `current_conflicts` | All conflicts, plus `mineOnly` | 🟡 |
| M6 | `my_open_tasks` | Tasks owned by, or open and involving, this dev | 🟡 live-verified |
| M7 | `claim_my_task` | Same effect as clicking Claim | ⬜ untested |
| M8 | Sync server down | Structured error, agent not left hanging | 🟡 |
| M9 | stdout discipline | Only JSON-RPC on stdout; logs to stderr | ✅ implicitly |
| M10 | **Merge Ahead cannot drive the agent** | Tools are pull-only; no push channel exists | ✅ by construction |

---

## 6. Git topology — when does a collision actually bite?

Branch alone does not decide whether two people collide; the **merge target**
does. Two developers on different feature branches that both land on `main` will
absolutely conflict — just later. So Merge Ahead never suppresses a cross-branch
overlap. It reports the same `level` and adds a `horizon`:

| `horizon` | Meaning | Shown as |
|---|---|---|
| `now` | Same branch, same merge-base. Whoever pushes second reconciles. | red **ON PUSH** |
| `later` | Different branches off a shared base. Surfaces at merge. | grey **AT MERGE** |
| `unsure` | Same branch, different merge-bases, or unrelated histories. Line numbers aren't strictly comparable. | amber **APPROXIMATE** |

`level` answers *how bad*; `horizon` answers *when*. A hard cross-branch conflict
is still hard — it just isn't urgent today. Keeping them separate is what lets
the advisor say "coordinate before the merge" instead of "fix this now".

| # | Scenario | Expected | Status |
|---|---|---|---|
| G1 | Same branch, same base, disjoint files | No conflict | ✅ |
| G2 | Same branch, same base, same file, disjoint lines | `soft` / `now` | ✅ |
| G3 | Same branch, same base, overlapping lines | `hard` / `now` | ✅ |
| G4 | Same branch, same base, semantically coupled (rename + caller) | `hard` / `now` via the model | 🟡 |
| G5 | **Different branches, shared base, same file** | Conflict kept at real severity, `horizon:"later"` | ✅ |
| G6 | **Same branch, different merge-base** (someone hasn't pulled) | `horizon:"unsure"` + desync advisory | ✅ |
| G7 | **Different git remotes in one room** | Wrong-repo advisory; conflicts are meaningless | ✅ |
| G8 | Unrelated histories (no merge-base) | `sha:null` → `horizon` degrades, never crashes | 🟡 |
| G9 | Detached HEAD | `branch:null`; treated as its own tree | 🟡 |
| G10 | No `origin` remote at all (local-only repo) | `base.ref:null`, horizon falls back to branch comparison | 🟡 |
| G11 | `origin/HEAD` unset | Falls back to `origin/main`, then `origin/master` | 🟡 |
| G12 | One dev's branch already contains the other's commits | Not modelled — shows as `later` | ⬜ **gap** |
| G13 | Branch renamed mid-session | Re-reported on next `changes` | 🟡 |
| G14 | Three devs across three branches | Pairwise horizons computed independently | 🟡 |

> **G12 is the known limit.** Merge Ahead compares *uncommitted* work and a merge-base;
> it doesn't walk commit graphs. If one branch already merged the other, Merge Ahead
> still calls it `later` rather than noticing it's resolved.

---

## 7. Scale — how many people before it breaks?

Measured with `node scripts/load-test.js <devs> <filesPerDev>` against a running
server. It speaks the real socket protocol, so these are real snapshots.

| Team | File nodes | Wires | Recs | Snapshot | Verdict |
|---|---|---|---|---|---|
| 3 × 3 | 7 | 9 | 2 | 4.5 KB | comfortable |
| 8 × 6 | 14 | 40 | 15 | 30 KB | works; dock is busy |
| 15 × 10 | 16 | 111 | 19 | 97 KB | wires read as spaghetti |
| 25 × 8 | 16 | 161 | 19 | 176 KB | people column past the fold |

**The design target is 3–10 developers.** Beyond that the graph stops being the
right picture, and the file-first matrix layout would serve better.

Two combinatorial bugs this surfaced, both now fixed:

| # | Scenario | Expected | Status |
|---|---|---|---|
| L1 | **N people on one file** | ONE task, not C(N,2). Six people on `api.py` produced 15 identical cards before; now 1. | ✅ |
| L2 | **Many people off-branch** | One advisory per branch, not per person | ✅ |
| L3 | **Many people with wide surfaces** | One team-level advisory above 3 people, not one each | ✅ |
| L4 | Uncontested wires at scale | Recede above 40 wires so conflict wires still read | 🟡 |
| L5 | Dock with 15+ recommendations | Filter chips: All / Mine / Conflicts / Notes | 🟡 |
| L6 | Snapshot size at 25 devs | 176 KB per broadcast — full-snapshot model is the limit | ⬜ **gap**, move to deltas |
| L7 | People column > 12 devs | Scrolls past the fold; no grouping | ⬜ **gap** |
| L8 | Long paths (45 chars) | Truncate with the directory dimmed | 🟡 |

---

## 8. Cross-cutting invariants

These hold across every layer. Breaking one is a design regression, not a bug.

1. **Merge Ahead never acts.** No component edits a file, runs a mutating git command,
   or sends anything into a developer's editor or agent. The only channel to a
   developer is a prompt a human chooses to copy. (`A8`, `M10`)
2. **The dashboard never waits on the model.** The heuristic result broadcasts
   immediately; semantic refinement arrives later. (`S20`)
3. **Offline still works.** No API key means degraded output, never a blank or
   broken dashboard. (`A1`)
4. **Identity is the username** within a repo room, shared by that developer's
   connector, dashboard tab, and MCP server. (`S2`)
5. **Data shapes stay stable.** Change one and update server, connector,
   dashboard, and `test/e2e.js` together.
