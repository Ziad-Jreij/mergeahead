# DEPLOY.md — running Ahead on a VM for a two-person test

The setup you picked: **one small always-on cloud VM** hosting the sync server,
**two clones of a shared GitHub repo** (one per machine), **Haiku for
classification, Opus for the advisor**, and all four layers exercised.

Follow this top to bottom. It takes about 20 minutes.

> **Scope.** This is a *trusted two-person test*, not a hardened deployment.
> Auth is one shared token, state is in memory, and there is no TLS unless you
> add the reverse proxy in §7. `PRODUCTION.md` covers what that leaves open —
> read §5 (Security) before you point this at a repo you care about.

---

## 1. The VM

Anything small works — 1 vCPU / 1 GB is plenty for ten people, let alone two.
Ubuntu 22.04+ or Debian 12+.

```bash
# on the VM
sudo apt update && sudo apt install -y git curl
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt install -y nodejs
node -v            # must be 18+; 20+ recommended
```

Ahead's server does **not** need a clone of your repo — it only receives parsed
diffs. Just the code:

```bash
git clone <your-ahead-repo> ~/ahead     # or scp the folder up
cd ~/ahead
npm install
```

---

## 2. Configure

```bash
cd ~/ahead
cp .env.example .env
openssl rand -hex 16        # copy this, it is your AHEAD_TOKEN
nano .env
```

Set these three:

```bash
ANTHROPIC_API_KEY=sk-ant-...
AHEAD_TOKEN=<the hex string you just generated>
AHEAD_CLASSIFY_MODEL=claude-haiku-4-5
```

`AHEAD_ADVISOR_MODEL` already defaults to `claude-opus-5`, which is the split you
chose. `.env` is loaded automatically and is gitignored — keep it that way.

**`AHEAD_TOKEN` is not optional here.** The moment this port is reachable from
another machine, an unset token means anyone who finds it can read your team's
uncommitted source. The server prints `shared-token auth: OFF` at boot if you
forget.

---

## 3. First run — verify before daemonising

```bash
npm run server
```

You want to see exactly this shape:

```
Ahead sync server on http://localhost:4000
[ahead] shared-token auth: on
[ahead] models — classify: claude-haiku-4-5 · advisor: claude-opus-5
[ahead] Anthropic API reachable (claude-haiku-4-5) — semantic conflicts + advisor: ON
```

That last line is a real API call made at boot. If the key is wrong you get:

```
[ahead] Anthropic API check FAILED (401): ...
[ahead] running degraded: line-overlap conflicts + template tasks.
```

which is the whole point — you find out now, not three hours into the test when
the advisor quietly produces template text.

Ctrl-C once you've seen it.

---

## 4. Firewall

Open **only** port 4000, and if your provider supports it, only to your two home
IPs. Everything travels on this one port — websocket and dashboard share an
origin.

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
Description=Ahead sync server
After=network.target

[Service]
Type=simple
User=YOUR_VM_USER
WorkingDirectory=/home/YOUR_VM_USER/ahead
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
systemctl status ahead --no-pager
```

Logs: `journalctl -u ahead -f`

> **State survives restarts.** Tasks, claims and chat are written to
> `.ahead-state.json` beside the code (override with `AHEAD_STATE_FILE`) and
> flushed on shutdown, so a `systemctl restart` or a crash keeps ownership
> intact. Restored tasks show as `stale` until connectors reconnect — that is
> deliberate: until a working tree reports in, the server genuinely doesn't know
> whether the conflict still exists. They return to `claimed` automatically.
>
> Back this file up if the test runs over several days: `cp .ahead-state.json`
> somewhere, or add it to whatever snapshots the VM.

---

## 6. Health check — your cost meter

```bash
curl -s http://<vm-ip>:4000/healthz | python3 -m json.tool
```

```json
{
  "ok": true,
  "tokenAuth": true,
  "ai": {
    "keyPresent": true,
    "reachable": true,
    "calls": 47,
    "failures": 0,
    "byModel": {
      "claude-haiku-4-5": { "calls": 44, "inputTokens": 38210, "estimatedUsd": 0.0912 },
      "claude-opus-5":    { "calls": 3,  "inputTokens": 4102,  "estimatedUsd": 0.1284 }
    },
    "estimatedUsd": 0.2196,
    "banner": null
  },
  "rooms": [{ "repoId": "team-project", "devs": 2, "online": 2, "conflicts": 1, "liveTasks": 1 }]
}
```

**Check this at the end of your first session.** It is measured from real
`usage` on every call, so it replaces the estimates in `PRODUCTION.md` §3 with
your actual number. If it is wildly higher than the $3–8/day estimate, raise
`AHEAD_REFINE_DEBOUNCE_MS` before changing anything else.

`banner` is non-null whenever the AI layer is degraded — the dashboard shows the
same text in an amber strip across the top.

---

## 7. Optional: TLS

Plain HTTP over the public internet means your uncommitted source crosses the
network in the clear. For a one-afternoon test on a locked-down firewall that
may be an acceptable risk; for anything recurring it isn't.

Point a subdomain at the VM, then:

```bash
sudo apt install -y caddy
sudo tee /etc/caddy/Caddyfile > /dev/null <<'CADDY'
ahead.example.com {
  reverse_proxy localhost:4000
}
CADDY
sudo systemctl restart caddy
```

Caddy gets a certificate automatically. Then close 4000 to the world
(`sudo ufw delete allow 4000/tcp`) and use `https://ahead.example.com` as
`AHEAD_SERVER` everywhere below.

---

## 8. Each developer's machine

Both of you clone the **same** GitHub repo, and each runs a connector against
your own clone. Pick distinct usernames — the username *is* the identity.

```bash
git clone git@github.com:yourorg/yourproject.git ~/work/yourproject
git clone <your-ahead-repo> ~/ahead && cd ~/ahead && npm install

export AHEAD_TOKEN=<the same hex string>
export AHEAD_SERVER=http://<vm-ip>:4000

node connector/index.js ~/work/yourproject alice team-project "$AHEAD_SERVER"
```

Your colleague does the same with their name:

```bash
node connector/index.js ~/work/yourproject <their-name> team-project "$AHEAD_SERVER"
```

Both must use the **same repo id** (`team-project`) — that's the room.

Expected output:

```
[ahead] watching /home/alice/work/yourproject
[ahead] connected to http://<vm-ip>:4000 as alice (team-project)
[ahead] main · 0 file(s) pending
```

Put the two exports in your shell profile so you don't retype them.

---

## 9. Dashboards

One tab each:

```
http://<vm-ip>:4000/?repo=team-project&me=alice&token=<token>
http://<vm-ip>:4000/?repo=team-project&me=<their-name>&token=<token>
```

> The token in the URL is `PRODUCTION.md` S1 — it lands in browser history.
> Acceptable for this test; do not paste these URLs into a shared channel.

Use `me=` matching your connector username **exactly**, or task ownership and
"my tasks" won't line up.

---

## 10. Register the MCP server (your own agent)

From inside your work repo, on each machine:

```bash
cd ~/work/yourproject
claude mcp add ahead -- node ~/ahead/connector/mcp.js alice team-project http://<vm-ip>:4000
```

The MCP server needs `AHEAD_TOKEN` in its environment too — it joins the same
room. If your shell profile exports it, Claude Code inherits it.

Then, inside Claude Code:

- *"Who else is editing src/auth.py right now?"* → `whos_editing`
- *"What is my team working on?"* → `get_teammate_changes`
- *"Pull my open Ahead task"* → `my_open_tasks`, which returns the paste-ready prompt

---

## 11. The test script — proving all four layers

Do these in order. Each maps to one of the goals you picked.

### A. Plumbing
1. Both connectors up, both dashboards open. Each of you appears as a block.
2. Edit any file in your clone, save. Your chip appears within ~1s on **both**
   dashboards. This is the heuristic layer — it must feel instant.
3. Close your laptop lid for five minutes, reopen. You should reappear, and any
   claimed task must still be there with your name on it.

### B. Conflict detection accuracy
4. **Both edit the same file, different functions.** Expect amber (`soft`).
5. **Both edit the same lines.** Expect red (`hard`), within a few seconds.
6. **The real test:** you rename a function; your colleague edits a *different*
   function that calls it. Line ranges don't overlap, so the heuristic says
   `soft` — the semantic layer should promote it to `hard` and name both symbols
   in the reason. This is the thing line-based tools cannot do.
7. **The inverse:** both edit genuinely unrelated functions in one file. The
   model should *clear* it. If it doesn't, that's a false positive worth noting.

> The semantic verdict lands a few seconds after the instant one, by design. The
> chip changing colour a moment later is the model correcting the heuristic.

### C. Advisor prompt quality
8. When the red conflict raises a card, read the **description** first — does it
   make sense without opening the diff?
9. Click **Claim**. Your colleague's dashboard should immediately show
   "▸ alice is handling this."
10. **Copy prompt**, paste into your own Claude Code in your clone. Judge it
    honestly: did it name the right file and symbols? Was it self-contained? Did
    your agent produce a sensible fix without you adding context?
11. Reconcile for real. With both of you online, the task should flip to done and
    leave the dock on its own.

> **Known limit, expect it:** with 3+ people on one file the prompt is addressed
> to the alphabetically-first two developers, not necessarily to you
> (`PRODUCTION.md` P0-3). With two people it's always right — which is why this
> test is worth running before that gets fixed.

### D. Agent integration
12. Before editing anything, ask your Claude Code *"who else is editing
    src/auth.py?"* and confirm it sees your colleague's live, uncommitted work.
13. Ask it to *"pull my open Ahead task"* and act on it directly, without the
    dashboard round-trip.

---

## 12. What to write down

Worth capturing while it's fresh — this is what decides Phase 2 priorities:

- `curl /healthz` at the end: **actual dollars spent**.
- Every conflict the classifier got **wrong** in either direction (missed a real
  one; flagged unrelated code). Note the file and roughly what each of you did.
- For each advisor prompt: was it usable verbatim, usable after editing, or not
  usable?
- Anything that made either of you distrust the display.

---

## 13. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Connector exits: `server rejected this connector` | Token mismatch | Same `AHEAD_TOKEN` on VM and both machines |
| Dashboard connects but shows nobody | Wrong repo id, or dashboard token missing | Room name must match the connector's third argument; add `&token=` |
| Chips appear, conflicts never go beyond line-overlap | AI layer degraded | Amber banner on the dashboard says why; `curl /healthz` for detail |
| Amber banner: rate limiting | Too many calls | Raise `AHEAD_REFINE_DEBOUNCE_MS` |
| No `pushed` event after pushing | HEAD not on a remote branch yet | Confirm `git branch -r --contains HEAD` is non-empty |
| Connector busy on a big repo | Watcher follows build output | Stop background builds during the test (`PRODUCTION.md` P1-2) |
| Everything vanished at once | Server restarted; state is in memory | `journalctl -u ahead -n 50` |
