# Contributing to Merge Ahead

Thanks for helping. Merge Ahead is small on purpose: plain Node, no build step, and a test
suite that runs offline in a couple of minutes.

## Setup

```bash
git clone https://github.com/Ziad-Jreij/mergeahead.git
cd mergeahead
npm install
npm test          # all offline suites; must pass before you open a PR
npm run test:dashboard   # if you touched the dashboard (needs Chrome or Chromium)
```

Supporting another coding agent is a small adapter plus an installer; the steps are in
[docs/agents.md](docs/agents.md#adding-an-agent).

```bash
npm run demo      # see agent mode working on a realistic repo
```

Requirements: Node 20+ and git. Claude Code or Cursor is only needed to try the hooks by hand.

## The one rule

**Merge Ahead never acts on anyone's code.** It reads git and reports. No writes to a
working tree, no git commands that write, no commands sent to an editor or agent. The
strongest thing a hook may do is return `permissionDecision: "ask"`, which hands the
decision to a person. PRs that cross this line won't be merged, however useful they
look. [CLAUDE.md](CLAUDE.md) has the details.

## Making a change

1. Open an issue first for anything bigger than a bug fix, so we can agree on the
   approach before you spend time on it.
2. Keep pure modules pure (see the map in [CLAUDE.md](CLAUDE.md)), and put side effects
   in the `index.js` files or `bin/`.
3. Add or update a test. `test/agent-mode.js` is the place for agent-mode behaviour
   and `test/e2e.js` for the server, team mode, hooks and MCP. Tests use real git
   repositories in temp directories and never touch your real settings or cache.
4. If you change a data shape or socket event, update every consumer in the same PR
   (server, connector, hooks, dashboard, tests) and `docs/how-it-works.md`.
5. Run `npm test`.

## Good first contributions

- Hooks for other agents (Cursor, Codex, Gemini CLI) using the same local mirror
- A narrower dashboard layout for small screens
- Delta broadcasts instead of full snapshots for large rooms
- Better handling of renames and deleted files in the overlap check

## Style

ESM, two-space indent, no TypeScript. Comments explain *why*, not *what*. Keep
messages to agents short and specific: they're read by a model in the middle of a task.

## Reporting security issues

Please don't open a public issue. See [SECURITY.md](SECURITY.md).

## Code of conduct

Be kind and assume good faith. See [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

By contributing, you agree your contribution is licensed under the [MIT License](LICENSE).
