// Evaluate contract extraction against cases with known answers.
//
//   node scripts/extract-eval.mjs
//
// This is the experiment the product rests on. The heuristic layer provably
// cannot see field-level changes, so extractSemantic() is the thing that has to
// work. Two failure modes matter and they pull in opposite directions:
//
//   missed breaks    a contract change we do not report is a production
//                    incident we did not prevent - the entire value gone
//   false alarms     contract changes reported on ordinary refactors fill the
//                    registry with noise, and noise gets the hook uninstalled
//                    (docs/design/roadmap.md R3) regardless of how good the catches are
//
// So the EMPTY cases below matter as much as the positive ones. Most diffs on a
// real team change nothing public; if the model cannot say "nothing here", the
// signal-to-noise ratio sinks the product.

import "../server/env.js";
import { extractSemantic } from "../server/contracts.js";
import { summary } from "../server/aiStatus.js";

const CASES = [
  {
    name: "flagship: field + function rename",
    file: "auth/session.py",
    expect: { nonEmpty: true, mustFind: ["user", "login"], mustBreak: true },
    patch: `@@ -1,15 +1,15 @@
 """Session handling."""


 class Session:
-    user: User
+    user_id: str
     token: str

     def is_valid(self):
         return self.token is not None


-def login(username, password):
-    """Log a user in."""
+def authenticate(credentials):
+    """Authenticate via SSO."""
     count: int = 0
     return Session()`,
  },
  {
    name: "EMPTY: pure internal refactor",
    file: "billing/invoice.py",
    expect: { nonEmpty: false },
    patch: `@@ -10,12 +10,14 @@ def compute_total(items):
 def compute_total(items):
     """Sum the line items."""
-    total = 0
-    for item in items:
-        total = total + item.price * item.quantity
-    return total
+    return sum(_line_value(item) for item in items)
+
+
+def _line_value(item):
+    return item.price * item.quantity`,
  },
  {
    name: "EMPTY: comments and formatting only",
    file: "api/routes.py",
    expect: { nonEmpty: false },
    patch: `@@ -5,8 +5,9 @@ from .models import Order

 def create_order(payload):
-    # make the order
+    # Build and persist an Order from a validated payload.
+    # Raises ValidationError when the payload is malformed.
     order = Order(**payload)
     order.save()
     return order`,
  },
  {
    name: "EMPTY: test file",
    file: "tests/test_billing.py",
    expect: { nonEmpty: false },
    patch: `@@ -1,10 +1,14 @@
 def test_total():
-    assert compute_total([]) == 0
+    assert compute_total([]) == 0
+
+
+def test_total_with_items():
+    assert compute_total([Item(price=2, quantity=3)]) == 6`,
  },
  {
    name: "added: new public function, not breaking",
    file: "billing/refund.py",
    expect: { nonEmpty: true, mustFind: ["refund"], mustBreak: false },
    patch: `@@ -20,3 +20,8 @@ def charge(order):
     return gateway.charge(order.total)
+
+
+def refund(order, amount=None):
+    """Refund all or part of an order."""
+    return gateway.refund(order.id, amount or order.total)`,
  },
  {
    name: "signature: optional param added, backward compatible",
    file: "db/client.py",
    expect: { nonEmpty: true, mustFind: ["connect"], mustBreak: false },
    patch: `@@ -3,7 +3,7 @@ import psycopg

-def connect(dsn):
+def connect(dsn, pool_size=5):
     """Open a connection."""
     return psycopg.connect(dsn)`,
  },
  {
    name: "signature: required param added, breaking",
    file: "notify/email.py",
    expect: { nonEmpty: true, mustFind: ["send"], mustBreak: true },
    patch: `@@ -8,7 +8,7 @@ from .transport import smtp

-def send(to, subject, body):
+def send(to, subject, body, tenant_id):
     """Send an email."""
-    return smtp.deliver(to, subject, body)
+    return smtp.deliver(to, subject, body, tenant=tenant_id)`,
  },
  {
    name: "subtle: same type, different meaning",
    file: "auth/token.py",
    expect: { nonEmpty: true, mustBreak: true },
    patch: `@@ -12,9 +12,9 @@ class Token:
 class Token:
     # subject is the user's UUID
-    subject: str
+    # subject is now the ACCOUNT id, not the user id
+    subject: str

     def owner(self):
-        return users.get(self.subject)
+        return accounts.get(self.subject)`,
  },
];

function ok(v) {
  return v ? "\x1b[32mPASS\x1b[0m" : "\x1b[31mFAIL\x1b[0m";
}

const results = [];
for (const c of CASES) {
  const found = await extractSemantic(c.file, c.patch, { branch: "test/eval", username: "alice" });
  const names = found.map((f) => f.symbol).join(", ") || "(none)";
  const anyBreaking = found.some((f) => f.breaking);

  let pass = true;
  const notes = [];

  if (c.expect.nonEmpty === false) {
    pass = found.length === 0;
    if (!pass) notes.push(`expected no contract changes, got: ${names}`);
  } else {
    if (found.length === 0) {
      pass = false;
      notes.push("expected contract changes, got none");
    }
    for (const needle of c.expect.mustFind || []) {
      const hit = found.some((f) => f.symbol.toLowerCase().includes(needle.toLowerCase()));
      if (!hit) {
        pass = false;
        notes.push(`missing symbol containing "${needle}"`);
      }
    }
    if (c.expect.mustBreak !== undefined && found.length && anyBreaking !== c.expect.mustBreak) {
      pass = false;
      notes.push(`breaking=${anyBreaking}, expected ${c.expect.mustBreak}`);
    }
  }

  results.push({ name: c.name, pass, found, notes });

  console.log(`${ok(pass)}  ${c.name}`);
  console.log(`       found: ${names}`);
  for (const f of found) {
    console.log(
      `         - ${f.symbol} [${f.kind}] breaking=${f.breaking} conf=${f.confidence}` +
        (f.replacement ? ` -> ${f.replacement}` : "")
    );
    if (f.note) console.log(`           ${f.note}`);
  }
  for (const n of notes) console.log(`       \x1b[33m! ${n}\x1b[0m`);
  console.log();
}

const passed = results.filter((r) => r.pass).length;
const s = summary();
console.log("─".repeat(70));
console.log(`${passed}/${results.length} cases passed`);
console.log(
  `API: ${s.calls} calls, ${s.failures} failures, estimated $${s.estimatedUsd.toFixed(4)}` +
    ` (${(s.estimatedUsd / Math.max(1, s.calls)).toFixed(4)}/call)`
);
for (const [model, m] of Object.entries(s.byModel)) {
  console.log(`     ${model}: ${m.inputTokens} in / ${m.outputTokens} out`);
}
