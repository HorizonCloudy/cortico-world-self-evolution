---
worldId: ops-verification
title: Ops Cold Backup & Verify
---
## When to Use
Editing configs, extensions, or services, or running verify and rollback gates.

## Anti-Patterns
- Never mutate configs/packages without a cold backup (`cp -a`/`preimage`) and `stat` baseline.
- Never trust exit `0` alone; re-read edited files and run live smoke checks.
- Never auto-edit protected constitution/identity/approval/gate files or live prod ports.
- Never repeat identical checks consecutively (`duplicateCalls=609`); cache facts.

## Pre-Flight Checks
- Snapshot `stat`/checksums and test edits in an isolated sandbox first.
- Run syntax check, unit tests, and `--dry-run` before deployment.

## Golden Recipe
Bad: edit live config directly | Good: `cp -a cfg cfg.bak && stat cfg` -> edit -> test -> read-back + `stat` verify (`wse undo` on fail).

## Exit Rule
Report real test outputs, read-back checks, and pre/post `stat` parity before finishing.

## Error Hints
- `PROTECTED_BOUNDARY_GUARD`: Refuse auto-edits to core rules/constitution/gates; report diagnostics.
- `VERIFY_DRIFT`: Read-back/smoke failed; restore backup or `wse undo <id>` at once.
