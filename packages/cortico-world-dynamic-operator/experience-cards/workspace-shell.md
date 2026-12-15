---
worldId: workspace-shell
title: Workspace Shell & Jobs
---
## When to Use
Commands (`workspace_run`) and background jobs (`workspace_job`).

## Anti-Patterns
- Never loop `action="tail"` on unbuffered jobs (55% return `0B`); use `action="wait"`.
- Never glue `$var` or escape `%` (Bad: `kill$PID`, `date +\%Y`; Good: `"$PID"`, `date +%Y`).
- Never rerun truncated commands; read the returned log path with ranged `workspace_read`.
- Never invent `workspace_continue` (100% fail) or pass invalid JSON in `args`.

## Pre-Flight Checks
- Use `workspace_run.steps` for multi-probes; check `cwd` and quoting first.
- Use `workspace_job({ action: "wait", id, wait: 120, until })` (`until` <=256 chars).

## Golden Recipe
Bad: `tail` x2 | Good: `workspace_run({ "script": "bash -n run.sh && bash run.sh" })` -> `workspace_job({ "action": "wait", "id": "<id>" })`

## Exit Rule
On non-zero exit, read log tail once; cancel stray jobs (`action: "cancel"`).

## Error Hints
- `INVALID_COMMAND_ARGUMENTS`: Fix JSON quoting or write long scripts to a file.
- `WORKSPACE_JOB_NOT_FOUND`: Run `workspace_job({ action: "list" })` first.
