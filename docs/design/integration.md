# Integration boundary

Dec 2026. How other programs (IDE extensions, orchestrators that run several agents,
agent plugins, CI) could use Merge Ahead without depending on its internals. Nothing
here is built yet. The first two steps are worth doing even if no outside program
ever uses them, because they clean up the hook and give us the fixtures the agent
tests need.

## Where we are

Merge Ahead already has four ways in, and none of them is a good contract:

| Surface | Problem for an outside program |
|---|---|
| Socket.IO events (`docs/how-it-works.md`, "Socket events") | Needs a Socket.IO client. Mixes reading with reporting (`changes`, `chat`, `claim_task`). No version. |
| `ahead status --json` | Already used by scripts, but unversioned, and its names differ from the snapshot's for the same data: `worktrees`, `crossFile`, `behindMain` there; `devs`, `crossfile`, `drift` in the snapshot. |
| MCP server (`connector/mcp.js`) | Works well, but only for agents, and only while `ahead up` or a server is running. |
| Mirror files (`~/.cache/ahead/<hash>/`) | A cache laid out so the shell gate can grep it fast. It has to stay free to change. |

The logic itself is in good shape for this. The pure modules (`hunks`, `conflicts`,
`symbols`, `overlap`, `crossfile`, `drift`, `registry`) already separate finding
something from saying it: `findOverlap`, `findDrift` and `findUses` find,
`renderOverlap`, `renderDrift` and `renderUses` write the prose. What is missing is a
named, versioned layer between them and the outside.

## The rule stays a property of the contract

The read-only boundary from CLAUDE.md applies to every surface described here, and
the types are drawn so it cannot be expressed otherwise:

- A verdict's `action` is `none`, `note` or `ask`. There is no `deny` and no `allow`.
- No surface accepts a path or content to write. The only input that carries code is
  an edit proposal, and it is read, never applied.
- `ahead check` exits 0 on every path, including bad input (it reports the error in
  its JSON). Someone will wire it as a hook for an agent we have no adapter for, and
  some agents (Copilot) deny an edit when a hook exits non-zero.
- The CI rule that bans `fs`, `child_process` and git imports in `server/advisor.js`
  and `server/contracts.js` also covers the new evaluation module.

## Three versioned shapes

Every document carries `schemaVersion: 1`. Each shape gets a JSON Schema file and
fixtures that the tests validate against it.

### EditProposal: what an edit is about to do

Neutral names. No agent's field names (`tool_input`, `old_string`, `toolArgs`) cross
the boundary; adapters map to and from this.

```js
{
  schemaVersion: 1,
  file: "/abs/path/to/worktree/src/auth.js",   // absolute, or relative to cwd
  session: "abc123",                            // optional; used only for deduplication
  // exactly one of:
  content: "...",                               // the whole new file
  replacements: [{ old: "...", new: "..." }],   // one or more string replacements
  patch: "*** Begin Patch ..."                  // apply_patch text (hooks/patch.js)
}
```

The check needs the edit itself, not just line numbers: since 0.2.0 the changed
lines are worked out by comparing the edit with the file on disk (`editRange` in
`hooks/overlap.js`), so only lines that really change count.

The worktree is found from the file's path, as the hook does today. Internally the
proposal becomes the Claude-shaped payload that `normalizePreEdit` already produces,
so the checks themselves do not change.

### Verdict: what Merge Ahead thinks of it

```js
{
  schemaVersion: 1,
  action: "none" | "note" | "ask",
  findings: [
    {
      kind: "overlap" | "drift" | "crossfile" | "contract",
      severity: "hard" | "soft",
      file: "src/auth.js",
      with: ["billing"],          // other participants involved (empty for drift)
      // kind-specific fields, e.g. lines for overlap, commits for drift,
      // name and definedIn for crossfile, symbol and branch for contract
    }
  ],
  messages: {
    agent: "...",                 // the note an agent would get
    user: "..."                   // the question a human would get, when action is "ask"
  }
}
```

Findings come first so a graphical tool can draw its own view. `messages` is the
same prose the hooks send today, for callers that just want text. A later kind (for
example task scopes from `plan.md`) is a new `kind` value, which v1 readers must
ignore if they do not know it.

`action` is `ask` when there is a hard finding and the guard mode is `ask`; `note`
when there are findings; `none` otherwise. Whether an agent can actually ask is not
part of the verdict: that is the adapter's business (`canAsk`), as now.

### Radar: the state of a repo

The snapshot, projected rather than passed through, so internal fields can change.
This is also what `ahead status --json` prints.

```js
{
  schemaVersion: 1,
  repo: "acme-shop",
  mode: "agents" | "team",
  participants: [{ name, branch, online, files: [{ file, lines: [{ start, end }], new?, binary? }] }],
  conflicts: [{ file, level, between, reason }],
  crossFile: [...],
  behindMain: [...],
  contracts: [...],   // team mode
  tasks: [...]
}
```

`participants` replaces both `worktrees` (status) and `devs` (snapshot), since it
covers both modes. `crossFile` and `behindMain` keep the names `status --json`
already uses, because scripts may depend on them. Changing `status --json` to this
shape is the one breaking change in this plan; it goes in a minor release with a
CHANGELOG entry.

By default nothing in it carries diff text: line ranges only, as `status --json`
does now. Everything in it has already passed the connector's privacy filter
(`connector/privacy.js` runs before changes leave the connector, and the mirror is
written from the server's snapshot of them). A new surface that reads git directly,
such as an in-process `inspectRepo()`, must run the same `redact` before returning.

## Surfaces, in the order to build them

1. **`evaluateEdit(state, proposal, options) → verdict`**, pulled out of
   `hooks/pre-edit.js` into a pure module (`hooks/evaluate.js`). The hook becomes
   three steps: the adapter's `normalizePreEdit`, then `evaluateEdit`, then the
   adapter's `renderPreEdit`. Two things stay in the hook because they have side
   effects: deduplication of soft notes (`seen.json`) and the event log
   (`events.jsonl`). `evaluateEdit` takes the guard mode and a file reader as
   options instead of reading `AHEAD_GUARD` or the disk itself. The existing suites
   protect this refactor; it changes no behaviour.

2. **Schemas and fixtures.** `schema/edit-proposal-1.json`, `schema/verdict-1.json`,
   `schema/radar-1.json`, and fixtures under `test/fixtures/`. These are the same
   fixtures the planned per-agent tests use (real hook inputs captured with
   `ahead debug`, scrubbed), so this step and that work are one piece.

3. **`ahead check --json`** reads an EditProposal on stdin and prints a Verdict.
   **`ahead status --json`** prints the Radar. Any language can use both without a
   client library, and neither needs a running server in agent mode. Later,
   **`ahead watch --ndjson`** prints a Radar line on every change, for tools that
   want a stream without speaking Socket.IO.

4. **`exports: { "./core": "./core/index.js" }`** in package.json, when there is a
   JavaScript consumer. `core/index.js` is a small facade (`checkEdit`,
   `inspectRepo`) with options instead of environment variables, so one process can
   watch several repos. Nothing else is exported; in particular not the hooks, the
   mirror or the server modules. Types, if we add them, are checked by a test so
   they cannot drift from the code.

5. **Read-only HTTP and server-sent events** on the server, when a long-running UI
   needs them: `GET /api/v1/radar?repo=` and `GET /api/v1/events?repo=`. They go
   through `server/access.js` like every other request, with `AHEAD_TOKEN` as a
   bearer token in team mode.

The edit check is **not** offered by the server. In team mode the server is often on
another machine, and a check endpoint there would send the contents of an edit off
the developer's machine. Today the guard makes no network calls; it reads the local
mirror. The check stays local: the CLI and the library.

## Kept private on purpose

These are documented in `docs/how-it-works.md` for contributors, but they are not
part of the contract and may change in any release:

- the mirror format (`~/.cache/ahead/`) and `.git/ahead-*`;
- the Socket.IO events, which remain how connectors report;
- the snapshot's internal fields;
- each agent's hook input and output, which belong to the agent.

## Versioning

- Within a schema version, changes only add fields or `kind` values. Readers must
  ignore what they do not know.
- Removing or renaming a field means a new version. The old one is still served for
  at least one minor release, selected by an option (`--schema 1`).
- The CHANGELOG gets an "API" heading for anything that touches these shapes.
- A schema can be stable at version 1 while the package is still 0.x.

## Not now

- **A check endpoint on the server**, for the reason above.
- **Outgoing webhooks.** They would push repo data to a URL. Worth it only with a
  real consumer, and then with line ranges only and the same privacy filter.
- **An MCP server that works without `ahead up`.** Reasonable in agent mode, where
  `ahead status` already works everything out locally, but it is a separate feature
  and team mode cannot do it.
- **Write endpoints for tasks and chat.** Coordination data, not code, so allowed by
  the boundary, but no outside program has asked for them.

## Open questions

- Who is the first outside consumer? Step 5, and the exact names in step 4, should
  be shaped by a real caller rather than guessed.
- Should `participants[].files` carry the hunks' committed-file coordinates
  (`oldStart`, `oldCount`) as well? Tools that compare across trees need them; most
  callers only want working-tree lines.
