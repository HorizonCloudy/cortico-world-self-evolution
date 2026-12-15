---
worldId: browser-and-network
title: Isolated Browser & Net Probes
---
## When to Use
Browser sessions, HTTP/proxy probes, and extraction (`reach_*`/`browser-session`).

## Anti-Patterns
- Never attach to host browser ports or personal profiles; isolate port (`9351`).
- Never restart or retry blindly before reading logs, proxy env, and status.
- Never click raw coordinates or submit forms without a DOM snapshot.
- Never leave mounted browser sessions or headless processes open.

## Pre-Flight Checks
- Probe health (`curl -sS -o /dev/null -w '%{http_code}'`), logs, and proxy env first.
- Verify `http://`/`https://` URL and `session_status` before opening tabs.

## Golden Recipe
Bad: retry x3 | Good: logs + `session_status` -> `mount("browser-session")` -> `session_open` -> `session_extract` -> `unmount`

## Exit Rule
Call `world_operator({ action: "unmount", id: "browser-session" })` after extraction.

## Error Hints
- `ECONNREFUSED`: Port down; inspect logs and listener status first.
- `ERR_WORLD_START_TIMEOUT`: Check browser binary/profile path and retry once.
- `CONTRACT_NO_TEXT`: Check engine stats or reduce `limit`.
