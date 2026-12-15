---
worldId: web-search
title: Web Search & Compact Reader
---
# Web Search Experience Card

## When to Use
Mount only when external web pages, documentation, or academic citations are required and local context lacks them.

## Anti-Patterns
- Never request oversized full-page dumps (> 8000 chars) in a single turn; paginate incrementally using `cursor` and `maxChars`.
- Never repeat the exact same failing query verbatim; narrow or rephrase keywords into 2-6 focused terms.
- Never call sub-tool names (`search_web`, `read_page`) directly as top-level tools; always route through `world_operator`.

## Pre-Flight Checks
- Select domain `mode` (`web` or `paper`) and set `limit` <= 8 to minimize noisy snippets.
- Prefer `world_operator({ action: "exec", ... })` for single-step lookups that do not need multi-turn pagination.

## Golden Recipe
world_operator({"action":"exec","id":"web-search","tool":"search_web","args":{"query":"node test runner esm","limit":5}})

## Exit Rule
Immediately call `world_operator({ action: "unmount", id: "web-search" })` once required URLs or excerpts are collected.

## Error Hints
- ERR_WORLD_NOT_MOUNTED: Mount `web-search` first or run one-shot `action: "exec"`.
- ERR_SUBPROCESS_ERROR: Reduce `limit` or retry with shorter query terms if upstream timed out.
