# Distilled Tool-Call Experience Baseline (Sanitized)

- **Generated At**: 2026-12-13T16:24:03Z
- **Telemetry Span**: 2026-11-12T10:44:27.431Z .. 2026-12-13T16:22:50.019Z (749.64h, 148 cached run logs)

## 1. Corpus Overview

| Metric | Value |
|---|---:|
| Total Tool Calls | 44,581 |
| Total Rounds | 27,102 |
| Failed Calls | 765 (1.72%) |
| Avg / P95 / P99 Latency (ms) | 3245.2 / 14310 / 58140.8 |
| Total Receipt Volume (chars) | 152,085,345 (avg 3411/call) |

## 2. Top Tool Volume & Failure Hotspots

| Abstract Tool | Calls | Share | Failed | Failure Rate |
|---|---:|---:|---:|---:|
| `workspace_run` | 18434 | 41.35% | 173 | 0.94% |
| `workspace_read` | 5017 | 11.25% | 77 | 1.53% |
| `end_turn` | 4785 | 10.73% | 0 | 0% |
| `channel_gateway_use` | 3025 | 6.79% | 87 | 2.88% |
| `workspace_job` | 2172 | 4.87% | 1 | 0.05% |
| `state_intentions` | 1766 | 3.96% | 221 | 12.51% |
| `workspace_write` | 1616 | 3.62% | 13 | 0.8% |
| `workspace_edit` | 1494 | 3.35% | 96 | 6.43% |
| `mem_ledger` | 1253 | 2.81% | 18 | 1.44% |
| `mem_search` | 1100 | 2.47% | 2 | 0.18% |
| `mem_read` | 946 | 2.12% | 4 | 0.42% |
| `mem_note` | 764 | 1.71% | 9 | 1.18% |

### Highest Failure-Rate Tools (>= 10 calls)

| Abstract Tool | Calls | Failed | Failure Rate |
|---|---:|---:|---:|
| `workspace_continue` | 11 | 11 | 100% |
| `companion_avatar_say` | 16 | 7 | 43.75% |
| `reach_session` | 14 | 3 | 21.43% |
| `state_intentions` | 1766 | 221 | 12.51% |
| `self_memory_patch` | 82 | 8 | 9.76% |
| `social_feed_use` | 139 | 11 | 7.91% |
| `workspace_edit` | 1494 | 96 | 6.43% |
| `reach_search` | 61 | 3 | 4.92% |
| `reach_read` | 62 | 3 | 4.84% |
| `channel_gateway_use` | 3025 | 87 | 2.88% |
| `workspace_create` | 114 | 3 | 2.63% |
| `console_send` | 56 | 1 | 1.79% |
| `mobile_channel_reply` | 58 | 1 | 1.72% |
| `peer_report` | 245 | 4 | 1.63% |
| `workspace_read` | 5017 | 77 | 1.53% |

## 3. Wire Fidelity, Waste & Background Discipline

- **Wire Fidelity**: suspiciousCalls=349 (0.78%), dollarGlueHits=776, escapedPercentHits=427, syntaxGateHits=8, rewriteReworkEst=90 (0.2%)
- **Call Waste**: duplicateCalls=609 (1.37%), emptyTail0bCount=11 (maxStreak=2)
- **Background Jobs**: started=107, autoWakeSignals=130, waitCalls=60, tailCalls=20 (emptyTailShare=55%)

## 4. Multi-Stream Delegation Episodes

- **Tasks / Raw Events / Attempts**: 32 tasks (89 events) / 36 attempts
- **Outcomes**: {"done":27,"cancelled":2,"running":3} | **Targets (sanitized)**: {"worker-a":23,"primary+worker-a":1,"worker-b":3,"subagent-runner":5}
- **Retries & Cancels**: retryTasks=4, cancelledAttempts=6, failedAttempts=0, totalSteers=24 (avg 0.75/task)
- **Wall Time**: median=1718.9s, avg=2438.4s, totalWallSum=99337.9s (medianTotal=2853s)
- **Root Cause Breakdown**: {"seeded_baseline":5,"upstream_502_504_disconnect":4,"retry_handoff_succeeded":4,"operator_stop_or_reassign":1,"hop_budget_exhausted":1}

## 5. Distilled Experience Card Mapping

| Card ID | Empirical Anchor | Core Lesson |
|---|---|---|
| `intentions-and-state` | state_intentions: 221/1766 failed (12.51%) | Optimistic lock revision conflicts dominate state mutations when models guess or reuse stale revisions instead of re-listing first. |
| `workspace-edit` | workspace_edit=96/1494 (6.43%), workspace_read=77/5017, workspace_write=13/1616, syntaxGate=8, rework=90 | Unanchored old-string guessing, missing read pagination versions, and full-file rewrites drive avoidable edit rework. |
| `workspace-shell` | workspace_run=173/18434, suspicious=349 ($glue=776, \%=427), emptyTail0B=11, maxStreak=2, invalidTool=11 | Shell quoting/escaping drift, invalid JSON command arguments, hallucinated continue tools, and unbuffered tail polling cause avoidable retries. |
| `delegation-peer` | episodes=32 tasks (89 events), attempts=36, retries=4, cancels=6, wallSum=99337.9s | Blind delegation into 502/504 upstream streams and unbudgeted hop exhaustion sink multi-minute wall time unless gated by preflight probes and clean handoffs. |
| `browser-and-network` | reach_* contract/search faults + ECONNREFUSED/502/504 transport errors | Checking endpoint health/logs first and isolating browser profile/port prevent host interference and blind restarts. |
| `ops-verification` | duplicateCalls=609 (1.37%), totalReceiptChars=152085345 | Pre-change cold backups, bounded read-back verification, and strict boundary guards eliminate silent drift and repetitive checks. |

