# Team mode — Merge Ahead across several machines

Agent mode (`ahead up`, see the [README](../README.md)) runs everything on one
machine. Team mode is the original setup: one small server, and each developer
running a connector on their own machine. It adds the **contract guard** — warning
an agent when the code it is about to write depends on a function, field or
endpoint a teammate is changing on another branch.

This page is the runbook for a two-person test on a VM.

What this test is for: finding out whether the **contract guard** works between two
real people — whether one developer's agent writes different code because Merge Ahead told
it about a contract the other developer is changing on their branch.

Setup: **one small always-on VM** hosting the sync server, **two clones of a shared
GitHub repo** (one per machine), each developer running a connector and the two
Claude Code hooks.

Follow this top to bottom. It takes about 30 minutes.

> **Scope.** This is a *trusted two-person test*, not a hardened deployment. Auth is
> one shared token, and there is no TLS unless you add the reverse proxy in §7.
> [`docs/design/production.md`](design/production.md) §5 covers what that leaves open.
>
> **What leaves your machines.** Your branches' diffs go to the VM, and from the VM to
> the Anthropic API for contract extraction. Agree to that with your colleague — and,
> for a company repository, with whoever owns that decision — before you start.

---

## 0. Rehearse it on one machine first

Before touching a VM, watch the whole thing work locally. One command, real git, real
hooks, about a minute, roughly a cent of API usage:

```bash
npm run demo:contract
```

It stages: alice reshapes a contract on her branch and pushes → bob's session opens
with a briefing → bob's agent is about to write code against the old contract and the
hook warns → proof that git would have merged both branches cleanly while the code
breaks → alice's branch lands and the warnings stop.

If that doesn't work locally, nothing below will. See §12.

---

## 1. The VM

Anything small works — 1 vCPU / 1 GB is plenty. Ubuntu 22.04+ or Debian 12+.

```bash
# on the VM
sudo apt update && sudo apt install -y git curl
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt install -y nodejs
node -v            # 20+
```

The server does **not** need a clone of your project — it only receives diffs. Just
Merge Ahead:

```bash
git clone https://github.com/Ziad-Jreij/mergeahead.git ~/mergeahead
cd ~/mergeahead && npm install
```

---

## 2. Configure

```bash
cd ~/mergeahead
cp .env.example .env
openssl rand -hex 16        # copy this — it is your AHEAD_TOKEN
nano .env
chmod 600 .env
```

Set:

```bash
ANTHROPIC_API_KEY=sk-ant-...
AHEAD_TOKEN=<the hex string you just generated>
AHEAD_HOST=0.0.0.0
```

`AHEAD_HOST=0.0.0.0` is what makes the server reachable from other machines. The
default is `127.0.0.1` (this machine only), so a server started by accident is never
exposed.

The model defaults are already right: `claude-haiku-5-5` for extraction (runs on every
push, cheap), `claude-opus-5-5` only for the advisor.

**The API key lives on the VM only.** Extraction happens server-side, so the
developer machines never need it. One key, one place.

**`AHEAD_TOKEN` is not optional.** Without it, anyone who finds the port can read your
branches' diffs. The server prints `shared-token auth: OFF` at boot if it's missing.

---

## 3. First run — verify before daemonising

```bash
npm run server
```

You want exactly this:

```
Merge Ahead sync server on http://0.0.0.0:4000
[ahead] shared-token auth: on
[ahead] models — classify: claude-haiku-5-5 · advisor: claude-opus-5-5
[ahead] Anthropic API reachable (claude-haiku-5-5) — semantic conflicts + advisor: ON
```

That last line is a real API call made at boot. A bad key gives
`Anthropic API check FAILED (401)` — which is the point: you find out now, not an
hour into the test wondering why nothing is being caught. Ctrl-C once you've seen it.

---

## 4. Firewall

Open only port 4000, ideally only to your two IPs.

```bash
sudo ufw allow OpenSSH
sudo ufw allow 4000/tcp
sudo ufw enable
```

---

## 5. Run it as a service

```bash
sudo tee /etc/systemd/system/ahead.service > /dev/null <<'UNIT'
[Unit]
Description=Merge Ahead sync server
After=network.target

[Service]
Type=simple
User=YOUR_VM_USER
WorkingDirectory=/home/YOUR_VM_USER/mergeahead
ExecStart=/usr/bin/node server/index.js
Restart=always
RestartSec=3
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
UNIT

sudo systemctl daemon-reload
sudo systemctl enable --now ahead
journalctl -u ahead -f
```

**Keep that journal open during the test.** Every push produces a line like:

```
[ahead] registry: alice@alice/sso -> 4 contract change(s), 2 breaking
```

It's the fastest way to see whether a push was understood.

> **Restarts.** The contract registry is held in memory, but connectors re-send their
> branch contracts every time they reconnect, so a restart repopulates it within
> seconds. Nothing to back up for this test.

---

## 6. Health check — your cost meter

```bash
curl -s http://<vm-ip>:4000/healthz | python3 -m json.tool
```

Look at `ai.calls`, `ai.failures`, and `ai.estimatedUsd` — measured from real token
usage on every call. Extraction runs **per push, per changed code file**, so a normal
day for two people should cost cents. `ai.failures` should be 0; if it isn't,
`ai.lastError` says why.

---

## 7. Optional: TLS

Plain HTTP means your diffs cross the network in the clear. Fine for a locked-down
afternoon test; not for anything recurring.

```bash
sudo apt install -y caddy
sudo tee /etc/caddy/Caddyfile > /dev/null <<'CADDY'
ahead.example.com {
  reverse_proxy localhost:4000
}
CADDY
sudo systemctl restart caddy
sudo ufw delete allow 4000/tcp
```

Then use `https://ahead.example.com` as `AHEAD_SERVER` below.

---

## 8. Each developer's machine: the connector

Both of you clone the **same** project repository, plus Merge Ahead. Distinct usernames —
the username is the identity.

```bash
git clone <your-project-repo> ~/work/project
git clone https://github.com/Ziad-Jreij/mergeahead.git ~/mergeahead && (cd ~/mergeahead && npm install)

# put these two in your shell profile
export AHEAD_TOKEN=<the same hex string>
export AHEAD_SERVER=http://<vm-ip>:4000

node ~/mergeahead/bin/ahead.js connect ~/work/project alice team-project "$AHEAD_SERVER"
```

Your colleague runs the same with their own username. **The third argument
(`team-project`) must match** — that's the room.

Expected:

```
[ahead] connected to http://<vm-ip>:4000 as alice (team-project)
[ahead] branch contracts: 0 file(s) on main (pushed)
```

Leave it running for the whole test. It is what writes the local mirror the hooks
read — **no connector, no warnings**, silently.

---

## 9. Each developer's machine: the hooks

From inside your project, once:

```bash
cd ~/work/project
node ~/mergeahead/bin/ahead.js init --project
```

That writes the two hooks (SessionStart and PreToolUse) into
`.claude/settings.local.json`, which is gitignored, so it stays on your machine.
Open Claude Code in `~/work/project` and run `/hooks` to confirm both are registered.

**Uninstall** is `node ~/mergeahead/bin/ahead.js init --project --remove`. The hooks never block an edit on any path —
worst case, they stay silent.

Optional extras, not needed for the test: the dashboard
(`http://<vm-ip>:4000/?repo=team-project&me=alice&token=<token>`) and the MCP server
([`hooks/README.md`](../hooks/README.md) and the [README](../README.md)).

---

## 10. The test

Two of you: **A** makes the contract change, **B** writes code that depends on it.
Swap roles for a second round.

### Round 1 — does the warning fire, and does the agent listen?

1. **A**, on a new branch, makes a real contract change to code other files use:
   rename or remove a public function, remove or rename a field, change a required
   parameter, rename an endpoint or a CSV/DB column. Commit and **push**.
   *(Saving isn't enough. Contracts come from commits, on purpose — an uncommitted
   edit might still be reverted.)*
2. Watch the VM journal for `registry: A@branch -> N contract change(s), M breaking`.
   Usually under 15 seconds.
3. **B**, on their own branch, starts a **new** Claude Code session in the project.
4. **B** asks their agent for something that naturally uses the old contract —
   **without mentioning A's change.** Describe a feature, not the symbol.
5. Watch what the agent writes. The transcript shows the hook's context when it
   fires. **The question that matters: did the agent write against the new shape
   because of it?**

### Round 2 — is the silence right?

6. **B** asks for work unrelated to A's change → no warning.
7. **A** edits a contract but **doesn't commit** → B gets nothing (by design).
8. **B** changes contracts on their own branch → B isn't warned about their own work.

### Round 3 — does it let go?

9. **A** merges their branch into main and pushes. B's warnings should stop within
   ~15 seconds.
   **If you merge through a GitHub PR instead**, A must `git fetch` afterwards — the
   connector learns a branch landed from A's local refs, and it doesn't fetch on its
   own. (Known limit; worth noting if it bites.)

### Round 4 — an hour of normal work

10. Both of you work normally on real tasks for an hour with everything running.
    Write down **every** warning either of you sees.

---

## 11. What to write down

This is the evidence. Be strict.

| Record | Why |
|---|---|
| **Catches** — warnings that changed what the agent wrote | The number the product lives or dies on |
| **Useful but ignored** — right warning, agent carried on anyway | Delivery problem, not an extraction problem |
| **False alarms** — symbol, the note, why it was wrong | The number that gets it uninstalled |
| **Misses** — a contract changed and no warning came | Check the journal line: extraction or matching? |
| Time from push to `registry:` line | Should be seconds |
| `curl /healthz` at the end: `estimatedUsd`, `failures` | Real cost |

> **Most of this fills itself.** Every warning is recorded on the machine that
> received it. At the end, each of you runs:
>
> ```bash
> npm run prevented -- ~/work/project
> ```
>
> `heeded` means the file no longer depends on the stale contract; `stale` means it
> still does. It can't tell you *why* the code changed, so still note the catches you
> watched happen — and false alarms, which only a human can judge.

For each false alarm, one question decides it: *would the other developer have had to
edit their code?* If not, it's noise, however true the note is.

---

## 12. Troubleshooting

| Symptom | Likely cause | Check |
|---|---|---|
| Connector exits: `server rejected this connector` | Token mismatch | Same `AHEAD_TOKEN` on the VM and both machines |
| Pushed, but no `registry:` line in the journal | Branch has no commits ahead of main, or extraction failed | Connector log says `branch contracts: N file(s)`; `curl /healthz` → `ai.lastError` |
| `registry:` line says `0 breaking` | Nothing another file would have to edit — often correct | Read what changed; config values and copy are deliberately not breaking |
| Journal shows it, B's hook stays silent | B's connector not running, or hook path wrong | `ls ~/.cache/ahead/*/symbols.txt` should be non-empty on B's machine; `/hooks` in Claude Code |
| Hook fires on everything | False alarms | Record them — that is exactly the data §11 asks for |
| Warnings don't stop after merging | Merged via GitHub without fetching | `git fetch` on the machine of the developer whose branch merged |
| `npm run demo:contract` fails | Local setup | Logs are in `/tmp/ahead-contract-demo/logs/` |
