# Example: catching conflicts between three Claude Code agents

A complete run of `ahead demo`, with every output exactly as Merge Ahead printed it.
The demo stands in for an ordinary afternoon of parallel agent work, so you can see
what each piece does before pointing Merge Ahead at your own repository.

## The setup

`acme-shop` is a small Python backend: `auth.py`, `checkout.py`, `cart.py`, `api.py`.
You give three Claude Code agents three tasks, each in its own worktree:

```bash
claude -w sso          # "Replace password login with single sign-on tokens"
claude -w ratelimit    # "Rate-limit the login endpoint"
claude -w discounts    # "Support discount codes at checkout"
```

Each task is reasonable on its own. But `sso` and `ratelimit` both need to change
`login()`, and `discounts` and `ratelimit` both need `api.py`. Nobody told the agents.

`ahead demo` ([scripts/demo-agents.sh](../scripts/demo-agents.sh)) builds this
repository with each agent's work partly done, then starts `ahead up` in it.

## 1. `ahead up` finds the agents

```
+ main (main checkout)
+ discounts (.claude/worktrees/discounts)
+ ratelimit (.claude/worktrees/ratelimit)
+ sso (.claude/worktrees/sso)

Merge Ahead is watching 4 worktrees of acme-shop.
  Dashboard   http://localhost:4000/?repo=acme-shop
  Guard       asks you when an edit overlaps another agent's lines

  Collisions appear below as they happen. Ctrl-C to stop.

● src/auth.py  ratelimit ↔ sso  overlapping lines
● src/api.py  discounts ↔ ratelimit  same file, different lines
```

Each worktree is named after its folder (Claude Code worktrees) or its branch. The
main checkout's connector skips `.claude/worktrees/`, so the agents' files are never
counted twice.

The dashboard shows the same picture. Red marks overlapping lines, amber the same file
changed elsewhere, and each file lists which agent changed which lines. It also shows
the break git cannot see (step 5): `sso` changes the signature of `login()`, and
`ratelimit`'s change to `api.py` calls it.

![Dashboard](images/dashboard.png)

## 2. A new session starts informed

When you open another session in the `ratelimit` worktree, the SessionStart hook
gives the agent this before it reads your first message:

```
Merge Ahead: other coding agents are working in this repository right now, each in its own git worktree. Their changes in progress (not merged yet):

- `discounts` (branch `worktree-discounts`): `src/api.py`, `src/checkout.py`, `src/discounts.py`
- `sso` (branch `worktree-sso`): `src/auth.py`, `src/sso.py`

They are changing code other files may depend on:

- `total` in `src/checkout.py` (discounts): now `def total(cart: Cart, code: str | None = None) -> float:`
- `login` in `src/auth.py` (sso): now `def login(token: str) -> User | None:`

When your code calls any of these, write against their new version or tell the user. Git would merge both files cleanly and the code would break at run time.

Avoid rewriting code in those files unless your task needs it; if it does, tell the user first, because both changes will have to be merged. Merge Ahead will flag any edit that overlaps their lines. Merge Ahead is read-only and has changed nothing.
```

## 3. Same file, different lines: a note

`ratelimit` changes the error message in `post_login()`. `discounts` has changed
`post_checkout()` in the same file. Git will merge these cleanly, so Merge Ahead doesn't
interrupt anyone. It gives the agent a note, once per session, and the edit goes ahead:

````
Merge Ahead: another agent is working in `src/api.py` right now.

- Agent `discounts` (branch `worktree-discounts`) has changes in progress at line 15. Your edit is in a different part of the file.
  Their change so far:
```diff
@@ -15 +15 @@ def post_checkout(request):
-    order = place_order(request.user.cart)
+    order = place_order(request.user.cart, code=request.json.get("discount_code"))
```

Git can probably merge both changes, but read theirs before you depend on code they are rewriting.
Merge Ahead is read-only and has changed nothing.
````

## 4. Overlapping lines: you decide

`ratelimit` now goes to change the start of `login()`, the same lines `sso` has
rewritten. The pre-edit hook returns `permissionDecision: "ask"`, so Claude Code
pauses and shows you:

> Merge Ahead: agent "sso" has changes in progress in src/auth.py at lines 5–13, and this
> edit overlaps them. If both land, git will report a merge conflict.

The agent gets `sso`'s actual change at the same moment, so whichever way you answer
it knows what it is working around:

````
Merge Ahead: another agent is working in `src/auth.py` right now.

- Agent `sso` (branch `worktree-sso`) has changes in progress at lines 5–13, and your edit overlaps those lines.
  Their change so far:
```diff
@@ -4,0 +5 @@ from .store import users
+from .sso import verify_sso_token
@@ -7,5 +8,4 @@ from .store import users
-def login(email: str, password: str) -> User | None:
-    user = users.find_by_email(email)
-    if user is None:
-        return None
-    if not user.check_password(password):
+def login(token: str) -> User | None:
+    """Log in with a single sign-on token instead of a password."""
+    claims = verify_sso_token(token)
+    if claims is None:
@@ -12,0 +13 @@ def login(email: str, password: str) -> User | None:
+    user = users.find_by_email(claims.email) or users.create(email=claims.email)
```

Both edits landing means a merge conflict when these worktrees are merged. Keep out of their lines if you can (build on their version of this code, or put your change elsewhere), and tell the user about the overlap before continuing.
Merge Ahead is read-only and has changed nothing.
````

This is the moment Merge Ahead exists for. Without it, `ratelimit` would add throttling
to a `login(email, password)` that `sso` is deleting. Both agents would finish and both
would pass their own tests, and you would discover at merge time that the rate limit
counts emails on a function that no longer takes one.

With it, you have options while they are still cheap: let `ratelimit` throttle by token
on top of `sso`'s version, have it wait, or merge `sso` first. The advisor on the
dashboard has a prompt ready for that: "Copy prompt for ratelimit".

The guard compares edits in the committed file's line numbers, not each worktree's own,
and decides what conflicts with the rules git itself uses when merging. `ratelimit` has
already added lines above `post_login()`, which would otherwise make the `api.py` edit
in step 3 look adjacent to `discounts`' change.

## 5. A different file: what git cannot see

`api.py` calls `login(request.json["email"], request.json["password"])`. When
`ratelimit` edits that call to wrap it in its throttling, the file it touches is not
the one `sso` is changing, so there is nothing for git to conflict on. Both changes
would merge cleanly, and `api.py` would then call `login()` with arguments it no longer
takes. The hook spots the name in the edit and tells the agent, once per session:

```
Merge Ahead: this edit uses code that another agent is changing in a different file.

- `login` in `src/auth.py`: agent `sso` (branch `worktree-sso`) changed its signature, not merged yet.
    before: def login(email: str, password: str) -> User | None:
    after:  def login(token: str) -> User | None:

Git will merge both files without a conflict, so a mismatch would only show when the code runs. Write against the version that will be merged, or ask the user which change should win.
Merge Ahead is read-only and has changed nothing.
```

This works from the diffs alone ([`server/symbols.js`](../server/symbols.js)): a
definition another agent removed, renamed or re-signed, matched by name in the code
being written. It reads common definition syntax in Python, JavaScript, TypeScript, Go,
Rust, Ruby, Java, Kotlin and C#, skips names too common to mean anything (`get`, `run`,
`main`), and only ever adds a note, never a question.

## 6. An agent can check its plan up front

With the MCP server registered (`claude mcp add --scope user merge-ahead -- ahead mcp`),
an agent can ask about every file it intends to touch before it starts. This is
`check_files` called from the `ratelimit` worktree, with the diff excerpts shortened:

```json
{
  "me": "ratelimit",
  "results": [
    { "file": "src/auth.py", "status": "in use",
      "others": [{ "who": "sso", "branch": "worktree-sso", "newFile": false,
        "lines": [{ "start": 5, "end": 5 }, { "start": 8, "end": 11 }, { "start": 13, "end": 13 }],
        "diffExcerpt": "@@ -4,0 +5 @@ from .store import users …" }] },
    { "file": "src/checkout.py", "status": "in use",
      "others": [{ "who": "discounts", "branch": "worktree-discounts", "newFile": false,
        "lines": [{ "start": 5, "end": 5 }, { "start": 14, "end": 16 }],
        "diffExcerpt": "@@ -4,0 +5 @@ from .orders import Order …" }] },
    { "file": "src/ratelimit.py", "status": "clear", "others": [] }
  ],
  "note": "Merge Ahead is read-only. 'in use': another agent has work in progress in the file (not merged yet). You can still edit it: keep to other lines, and tell the user before changing theirs."
}
```

## 7. The diff view

Click a file on the dashboard to compare every agent's changes to it, with line numbers:

![Both agents' changes to src/auth.py](images/diff.png)

## Run it yourself

```bash
ahead demo                            # builds /tmp/ahead-demo/acme-shop and runs ahead up
ahead demo ~/somewhere --setup-only   # only build it
```

Then open one of the worktrees (`/tmp/ahead-demo/acme-shop/.claude/worktrees/ratelimit`)
in Claude Code (after `ahead init`) or another [supported agent](agents.md), and ask it to change `login()`
to see the hooks from inside a real session.
