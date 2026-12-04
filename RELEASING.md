# Releasing and maintaining Merge Ahead

For maintainers. How the project is published, what lives outside git, how to cut a
release, and what to check when coming back to the project after a while.

## Where everything lives

| What | Where |
|---|---|
| Source | `github.com/Ziad-Jreij/mergeahead`, branch `main`. Work lands on `main`; there are no other long-lived branches. |
| npm package | `mergeahead`, commands `ahead` and `mergeahead`. Published by npm user `ziadjr`, with 2FA required for login and publishing. |
| Releases | A GitHub release `vX.Y.Z` per npm version, tagged on the commit that was published (npm records it as `gitHead`). |
| Version number | `package.json` only (`package-lock.json` follows via `npm version`). The CLI and the MCP server read it from there. |
| Release history | [CHANGELOG.md](CHANGELOG.md), one section per version. |
| CI | [.github/workflows/test.yml](.github/workflows/test.yml): every push and pull request, Linux, Node 20, 22 and 24, plus the dashboard tests and the read-only check. [.github/workflows/macos.yml](.github/workflows/macos.yml): nightly at 04:17 UTC and on demand. |

### Settings that are not in git

These live on GitHub or npm and are lost silently if nobody knows about them:

- **Repository description:** the same sentence as `description` in `package.json`.
  Change both together.
- **Website:** the npm page, `https://www.npmjs.com/package/mergeahead`.
- **Topics:** 19 of GitHub's 20 (`gh repo view --json repositoryTopics`).
- **Social preview:** [docs/images/social-preview.png](docs/images/social-preview.png),
  uploaded in Settings → General. Re-upload it if the image changes.
- **Security:** secret scanning, push protection, private vulnerability reporting
  ([SECURITY.md](SECURITY.md) tells people to use it) and Dependabot security updates
  are all on.

## Cutting a release

Patch (`0.1.x`) for fixes, docs and package metadata; minor (`0.x.0`) for new checks,
commands or agents, or any change to a data shape in
[docs/how-it-works.md](docs/how-it-works.md).

1. Everything for the release is on `main` and CI is green.
2. Bump the version without tagging:
   ```bash
   npm version X.Y.Z --no-git-tag-version
   ```
3. Add a `## X.Y.Z` section at the top of [CHANGELOG.md](CHANGELOG.md), and write the
   release notes for users in a file outside the repo. Plain language: what changed for
   them, and how to upgrade.
4. Check:
   ```bash
   npm test
   npm pack --dry-run      # about 57 files; docs/images is left out on purpose
   ```
   The README's images load from GitHub, so they work on npmjs.com without being in
   the package.
5. Commit as "Prepare X.Y.Z" and push.
6. Publish:
   ```bash
   npm whoami || npm login   # login tokens are short-lived: an E401 means log in again
   npm publish               # runs npm test first, then asks for the 2FA code
   ```
   npm may answer "Your package is being processed": the version appears within a few
   minutes.
7. Create the GitHub release, which also creates the tag:
   ```bash
   gh release create vX.Y.Z --target main --title "Merge Ahead X.Y.Z" --notes-file notes.md
   ```
8. Verify:
   ```bash
   npm view mergeahead dist-tags maintainers      # latest is X.Y.Z
   cd "$(mktemp -d)" && npm install --prefix . mergeahead@latest && ./node_modules/.bin/ahead --version
   gh release view vX.Y.Z
   gh run list --limit 3
   ```

Commits use the GitHub no-reply address as their email (`git config user.email`), never
a personal one: the history is public.

## Coming back after a while

Run through this before starting new work:

- **CI:** `gh run list --limit 5`. Is `test` green on `main`, and has `macos` run in the
  last few days? GitHub disables scheduled workflows in a public repository after 60
  days without activity; re-enable `macos` in the Actions tab, or start it with
  `gh workflow run macos.yml`. A macOS job cancelled with "The job was not acquired by
  Runner" means GitHub had no free Mac, not a test failure.
- **Security:** open Dependabot alerts and pull requests, and private vulnerability
  reports (Security tab).
- **Node versions:** `engines` in `package.json` and the CI matrix. Node 20 reached end
  of life in April 2026: when convenient, move the floor to a supported version and add
  the newest LTS to the matrix.
- **GitHub Actions:** the `actions/checkout` and `actions/setup-node` versions in both
  workflows.
- **Claude models:** the defaults in [server/model.js](server/model.js). Check current
  model IDs against Anthropic's documentation (see CLAUDE.md).
- **Agent formats:** Claude Code, Grok Build (formerly Cursor), GitHub Copilot and Codex
  change their hook and configuration formats, and agents get renamed. Check
  [docs/agents.md](docs/agents.md) against their current docs, and run
  `npm run test:agents` and `npm run test:agent-integrations`.
- **npm:** `npm whoami` and `npm profile get`, to confirm the login and that 2FA is
  still on for both login and publishing.
- **README:** the "How it compares" table describes other projects, which change. Check
  the claims before relying on them.
