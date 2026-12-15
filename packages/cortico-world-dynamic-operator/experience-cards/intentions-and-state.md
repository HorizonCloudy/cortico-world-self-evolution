---
worldId: intentions-and-state
title: Optimistic-Lock State & Intentions
---
## When to Use
Reading or mutating state via `state_intentions` or any `revision`-locked store.

## Anti-Patterns
- Never guess or increment `expectedRevision` (98.6% of `state_intentions` fails).
- Never run parallel writes on one revision; serialize state edits per turn.
- Never resend a conflicted payload without updating `expectedRevision`.
- Never invent undeclared actions or mutate unverified intention IDs.

## Pre-Flight Checks
- Run `state_intentions({ action: "list" })` at turn start or after async events for live `revision`.
- Verify declared action enum and stable ID before mutating.

## Golden Recipe
Bad: guess `revision: N+1` | Good: `state_intentions({ "action": "list" })` -> edit with live `revision` -> on conflict adopt `currentRevision` or re-list.

## Exit Rule
Verify returned `revision` and active count after mutation; close stale items cleanly.

## Error Hints
- `INTENTIONS_REVISION_CONFLICT`: Adopt returned `currentRevision` once or call `action: "list"` first.
- `INVALID_ACTION_OR_ID`: Use declared actions and a stable ID from `list`.
