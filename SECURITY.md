# Security

Merge Ahead handles something sensitive: other people's (and agents') **uncommitted code**.
This page covers what it protects, what it doesn't, and how to report a problem.

## Reporting a vulnerability

Please use GitHub's private vulnerability reporting: the **Security** tab of this
repository, then **Report a vulnerability**. Don't open a public issue. You'll get a
reply within a few days, and credit in the fix unless you'd rather not.

## What Merge Ahead does to protect your code

**Agent mode (`ahead up`)**

- The server listens on `127.0.0.1` only.
- Browser requests from other origins are refused, over HTTP *and* WebSocket.
  WebSockets aren't covered by CORS, so this is checked explicitly.
- Requests whose `Host` header isn't a loopback name are refused, which blocks DNS
  rebinding (a web page re-pointing its own domain at `127.0.0.1`).
- Nothing leaves the machine unless `ANTHROPIC_API_KEY` is set (see below).

**Both modes**

- Private paths share line ranges only, never content: `.env*`, `*.pem`, `*.key`,
  `id_rsa*`, `*.p12`, `credentials*`, `secrets/`, `*.tfvars` and more, plus anything
  in a repository's `.aheadignore`.
- Known token formats are masked in every shared diff: Anthropic, OpenAI, AWS,
  GitHub, GitLab, Slack, Stripe and Google keys, JWTs, private key blocks, and the
  values of secret-looking assignments (`password = "…"`, `api_key: "…"`).
- `AHEAD_SHARE_PATCH=0` shares no diff content at all.
- Merge Ahead never writes to a working tree and never runs a git command that writes.

**Team mode**

- Set `AHEAD_TOKEN` on the server and every client. The server warns at startup if it
  is listening on a network interface without one.
- The server only binds a network interface when you set `AHEAD_HOST`.

## What it doesn't protect against

- **Team mode auth is one shared token.** Anyone holding it can join as any name.
  It's meant for a trusted team on a private network or behind TLS
  (`docs/team-mode.md` §7), not the open internet.
- **The dashboard token travels in the URL** (`?token=`), so it can end up in browser
  history. Treat it as a team secret, not a personal one.
- **Masking is pattern-based.** It catches well-known token formats and obviously
  named assignments, not every secret. Put files that hold secrets in `.aheadignore`.
- **With `ANTHROPIC_API_KEY` set**, diffs of overlapping files and committed branch
  diffs are sent to the Anthropic API for analysis (after the privacy filter). Leave
  the key unset if that isn't acceptable for your code. Everything still works.
- **Local users.** Other accounts on the same machine can reach `127.0.0.1`. Merge Ahead is
  not designed for shared multi-user hosts.

## Supported versions

Security fixes go to the latest release on `main`.
