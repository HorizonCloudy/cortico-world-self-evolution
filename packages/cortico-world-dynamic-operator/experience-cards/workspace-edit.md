---
worldId: workspace-edit
title: Anchored File Edit & Syntax
---
## When to Use
File read/search/write/edit (`workspace_read/edit/write/search`).

## Anti-Patterns
- Never guess `oldString` or lines (79% fail); read first and copy `N:hh|` anchors.
- Never overwrite via `workspace_write` or rewrite files on `syntax:`.
- Never read unbounded files or omit `version` on next page; skip binaries.
- Never retry `WORKSPACE_TRANSPORT_RESYNCED` without re-reading first.

## Pre-Flight Checks
- Find lines via `workspace_search` or `workspace_read({ paths: ["f:1-80"] })`.
- Edit `{ at: "12:a3-18:f1", new }` (or `12:a3+`); keep `edits[]` disjoint.

## Golden Recipe
Bad: guessed `old` | Good: `workspace_read({ "paths": ["a.mjs:40-90"] })` -> `workspace_edit({ "path": "a.mjs", "edits": [{ "at": "52:a3-55:9f", "new": "..." }] })`

## Exit Rule
Fix flagged `syntax: L<line>:<col>` in place or revert via `wse undo <id>`.

## Error Hints
- `WORKSPACE_EDIT_NOT_FOUND`: Re-read range for fresh `N:hh|` anchors; never resend `old`.
- `WORKSPACE_REVISION_CONFLICT`: Re-read without stale version and reapply diff.
- `WORKSPACE_EXISTS`: Exists; use `workspace_edit`.
