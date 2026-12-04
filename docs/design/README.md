# Design notes

How Merge Ahead got to where it is. These are working documents, kept because the
reasoning in them still shapes the code (many source comments point here). The
current behaviour is described in the [README](../../README.md) and
[how it works](../how-it-works.md).

| Document | What it is |
|---|---|
| [roadmap.md](roadmap.md) | Sept 2026. Why a live dashboard of teammates' uncommitted work was not enough on its own, and the move to the **contract guard**: catching changes to functions, fields and endpoints that are in flight on other branches. This is team mode. |
| [plan.md](plan.md) | Oct 2026. The longer-term direction: *Plan → Scope → Guard → Receipt → Review*, Merge Ahead as the "tech lead in the loop" for people building with agents. **v0.1 ships the Guard step first**, for one developer running parallel agents. |
| [production.md](production.md) | Gap analysis for running team mode with ~10 people for a full working day: cost, persistence, auth, observability. |
| [scenarios.md](scenarios.md) | The checklist each layer is built against, with a status column (asserted in tests, checked by hand, or a known gap). |
| [integration.md](integration.md) | Dec 2026. A versioned, read-only boundary so other programs (IDE extensions, orchestrators, CI) can use Merge Ahead without depending on its internals: three shapes (edit proposal, verdict, radar) and the order to build the surfaces. Not built yet. |

The first four predate agent mode, so they talk about "developers" and "teammates" where
agent mode would say "agents". The read-only boundary they describe is unchanged.
