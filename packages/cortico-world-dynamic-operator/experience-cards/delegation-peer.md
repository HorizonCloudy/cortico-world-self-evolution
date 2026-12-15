---
worldId: delegation-peer
title: Peer Delegation & Handoff
---
## When to Use
Subtask dispatch (`dispatch`/`steer`/`cancel`) and worker callbacks (`peer_report`).

## Anti-Patterns
- Never dispatch blindly; `502`/`504` drops waste minutes with zero output.
- Never call `peer_report` after `cancel`/`STALE_EPOCH`, or reuse callback IDs.
- Never burn the last hop debugging; save partial files and hand off cleanly.
- Never retry identical prompts on a failing worker; failover target.

## Pre-Flight Checks
- Check `/v1/status` IDLE + `/api/status` ready and `--probe-llm` first.
- On boot, digest `unreadSteers`, `epoch`, and `taskId`.

## Golden Recipe
Bad: blind `dispatch` | Good: `dispatch status && dispatch send --to worker-a --task <id> --brief ./BRIEF.md --probe-llm` -> `peer_report({ status: "done" })`

## Exit Rule
Halt on `cancel`/`STALE_EPOCH`; send `progress(awaitingAsync=true)` while waiting, `done`/`failed` at end.

## Error Hints
- `ERR_UPSTREAM_502_504`: Cancel stalled attempt, keep artifacts, failover worker.
- `TASK_TERMINAL_CANCELLED`: Stop immediately; skip `peer_report`.
- `ID_PAYLOAD_CONFLICT`: Scope IDs by `epoch` and `seq`.
