#!/usr/bin/env bash
# A realistic agent-mode demo: one small app, three coding agents in parallel
# worktrees, two of them about to collide.
#
#   npm run demo                 # builds /tmp/ahead-demo/acme-shop, then runs `ahead up`
#   bash scripts/demo-agents.sh /some/dir --setup-only
#
# The three agents (as if started with `claude -w <name>`):
#
#   sso        "Replace password login with single sign-on tokens"
#              -> rewrites login() in src/auth.py, adds src/sso.py
#   ratelimit  "Rate-limit the login endpoint"
#              -> ALSO edits login() in src/auth.py          <- overlaps sso
#              -> touches src/api.py
#   discounts  "Support discount codes at checkout"
#              -> edits total() in src/checkout.py, adds src/discounts.py
#              -> passes the code through post_checkout() in src/api.py
#                 (same file as ratelimit, different lines: a soft overlap)
#
# The edits are applied with plain file writes, standing in for what the agents
# would have typed. Everything Merge Ahead reports from here on is real.

set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BASE=/tmp/ahead-demo
SETUP_ONLY=""
for a in "$@"; do
  case "$a" in
    --setup-only) SETUP_ONLY=1 ;;
    -*) ;;
    *) BASE="$a" ;;
  esac
done

REPO="$BASE/acme-shop"
rm -rf "$REPO"
mkdir -p "$REPO/src" "$REPO/tests"
cd "$REPO"

git init -q -b main
git config user.name "Demo"
git config user.email "demo@example.com"

cat > src/auth.py <<'EOF'
"""Authentication for the Acme shop."""

from .models import User
from .store import users


def login(email: str, password: str) -> User | None:
    user = users.find_by_email(email)
    if user is None:
        return None
    if not user.check_password(password):
        return None
    user.start_session()
    return user


def logout(user: User) -> None:
    user.end_session()


def require_admin(user: User) -> None:
    if not user.is_admin:
        raise PermissionError("admin only")
EOF

cat > src/checkout.py <<'EOF'
"""Checkout: turns a cart into an order."""

from .cart import Cart
from .orders import Order

TAX_RATE = 0.2


def subtotal(cart: Cart) -> float:
    return sum(item.price * item.quantity for item in cart.items)


def total(cart: Cart) -> float:
    return round(subtotal(cart) * (1 + TAX_RATE), 2)


def place_order(cart: Cart) -> Order:
    order = Order(items=list(cart.items), total=total(cart))
    cart.clear()
    return order
EOF

cat > src/api.py <<'EOF'
"""HTTP routes."""

from .auth import login, logout
from .checkout import place_order


def post_login(request):
    user = login(request.json["email"], request.json["password"])
    if user is None:
        return {"error": "invalid credentials"}, 401
    return {"user": user.id}, 200


def post_checkout(request):
    order = place_order(request.user.cart)
    return {"order": order.id, "total": order.total}, 201
EOF

cat > src/cart.py <<'EOF'
"""A shopping cart."""

from dataclasses import dataclass, field


@dataclass
class Item:
    sku: str
    price: float
    quantity: int = 1


@dataclass
class Cart:
    items: list[Item] = field(default_factory=list)

    def add(self, item: Item) -> None:
        self.items.append(item)

    def clear(self) -> None:
        self.items.clear()
EOF

cat > tests/test_checkout.py <<'EOF'
from src.cart import Cart, Item
from src.checkout import total


def test_total_includes_tax():
    cart = Cart([Item("book", 10.0, 2)])
    assert total(cart) == 24.0
EOF

printf '.claude/worktrees/\n__pycache__/\n' > .gitignore
printf '# Acme shop\n\nA tiny shop backend, used to demo Merge Ahead.\n' > README.md
git add -A
git commit -qm "Acme shop: auth, cart, checkout, api"

# Three agents, three worktrees - the layout `claude -w <name>` creates.
for name in sso ratelimit discounts; do
  git worktree add -q ".claude/worktrees/$name" -b "worktree-$name"
done
W="$REPO/.claude/worktrees"

# --- sso: swap password login for SSO tokens --------------------------------
node - "$W/sso/src/auth.py" <<'EOF'
const fs = require("fs");
const p = process.argv[2];
let s = fs.readFileSync(p, "utf8");
s = s.replace(`def login(email: str, password: str) -> User | None:
    user = users.find_by_email(email)
    if user is None:
        return None
    if not user.check_password(password):
        return None
    user.start_session()
    return user`, `def login(token: str) -> User | None:
    """Log in with a single sign-on token instead of a password."""
    claims = verify_sso_token(token)
    if claims is None:
        return None
    user = users.find_by_email(claims.email) or users.create(email=claims.email)
    user.start_session()
    return user`)
s = s.replace("from .store import users\n", "from .store import users\nfrom .sso import verify_sso_token\n")
fs.writeFileSync(p, s);
EOF
cat > "$W/sso/src/sso.py" <<'EOF'
"""Single sign-on token verification."""

from dataclasses import dataclass


@dataclass
class Claims:
    email: str


def verify_sso_token(token: str) -> Claims | None:
    if not token.startswith("sso_"):
        return None
    return Claims(email=token.removeprefix("sso_"))
EOF

# --- ratelimit: throttle login attempts --------------------------------------
node - "$W/ratelimit/src/auth.py" <<'EOF'
const fs = require("fs");
const p = process.argv[2];
let s = fs.readFileSync(p, "utf8");
s = s.replace(`def login(email: str, password: str) -> User | None:
    user = users.find_by_email(email)`, `def login(email: str, password: str) -> User | None:
    if attempts.too_many(email):
        raise TooManyAttempts(email)
    attempts.record(email)
    user = users.find_by_email(email)`)
s = s.replace("from .store import users\n", "from .store import users\nfrom .ratelimit import attempts, TooManyAttempts\n")
fs.writeFileSync(p, s);
EOF
node - "$W/ratelimit/src/api.py" <<'EOF'
const fs = require("fs");
const p = process.argv[2];
let s = fs.readFileSync(p, "utf8");
s = s.replace(`    user = login(request.json["email"], request.json["password"])`, `    try:
        user = login(request.json["email"], request.json["password"])
    except TooManyAttempts:
        return {"error": "too many attempts"}, 429`)
s = s.replace("from .auth import login, logout\n", "from .auth import login, logout\nfrom .ratelimit import TooManyAttempts\n")
fs.writeFileSync(p, s);
EOF

# --- discounts: discount codes at checkout -----------------------------------
node - "$W/discounts/src/checkout.py" <<'EOF'
const fs = require("fs");
const p = process.argv[2];
let s = fs.readFileSync(p, "utf8");
s = s.replace(`def total(cart: Cart) -> float:
    return round(subtotal(cart) * (1 + TAX_RATE), 2)`, `def total(cart: Cart, code: str | None = None) -> float:
    amount = subtotal(cart) - discount_for(code, subtotal(cart))
    return round(max(amount, 0) * (1 + TAX_RATE), 2)`)
s = s.replace("from .orders import Order\n", "from .orders import Order\nfrom .discounts import discount_for\n")
fs.writeFileSync(p, s);
EOF
node - "$W/discounts/src/api.py" <<'EOF'
const fs = require("fs");
const p = process.argv[2];
let s = fs.readFileSync(p, "utf8");
s = s.replace(`    order = place_order(request.user.cart)`, `    order = place_order(request.user.cart, code=request.json.get("discount_code"))`)
fs.writeFileSync(p, s);
EOF
cat > "$W/discounts/src/discounts.py" <<'EOF'
"""Discount codes."""

CODES = {"WELCOME10": 0.10, "VIP25": 0.25}


def discount_for(code: str | None, amount: float) -> float:
    return amount * CODES.get((code or "").upper(), 0.0)
EOF

echo
echo "Demo repository: $REPO"
echo "  agents: sso, ratelimit, discounts (in .claude/worktrees/)"
echo "  sso and ratelimit are both rewriting login() in src/auth.py."
echo

if [ -z "$SETUP_ONLY" ]; then
  echo "Starting Merge Ahead…  (dashboard: http://localhost:${PORT:-4000}/?repo=acme-shop)"
  echo
  exec node "$HERE/bin/ahead.js" up
fi
