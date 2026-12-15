# Field Experience: Building Self-Evolving Cortico Agents in Production

> Notes distilled from continuous multi-stream engineering runs (`20,000+` cumulative tool calls across a main brain, two peer worker streams `Worker-A` / `Worker-B`, and auxiliary subagents, plus a dedicated `24.02h` fluency threshold audit of `3,154` primary-stream calls / `1,820` rounds alongside `870` + `693` worker calls).

---

## 1. Wire Fidelity: Why JSON Tool-Call Escaping Fails and How Fenced Raw-Blocks Fix It

### The Failure Mode
When streaming LLMs emit code or shell scripts inside JSON-escaped `function_call` arguments over Markdown/proxy gateways, subtle character mutations occur before the tool handler ever sees the payload:
- **Markdown autolink distortion**: URLs or domains get wrapped in `[url](url)` syntax.
- **Whitespace / `$` gluing**: Operators or flags fuse with shell/PowerShell variables (e.g., `kill$PID`, `-LiteralPath$repoDir`, `-and$_.LastWriteTime`).
- **Percent escaping**: `date +%Y-%m-%d` or `curl -w '%{http_code}'` arrives as `\%Y-\%m-\%d` or `\%{http_code}`.
- **Pipe placeholder leakage**: Escaped `\vert{}` artifacts leak into code arguments.

### Verified A/B Evidence (`50 × 2` Live Probe)
Using a fixed `153`-char probe containing `$a $b`, `a | b`, `100%`, URLs, and backslashes against a live streaming gateway (`N = 50` runs per wire format):

| Wire Format | Verbatim Pass | Wire Clean | Autolink Hits | Transport Errors |
|---|---:|---:|---:|---:|
| `json` | `48 / 50` (`96%`) | `0 / 50` (`0%`) | `48` | `2` |
| `raw-block-fenced` | **`50 / 50` (`100%`)** | **`50 / 50` (`100%`)** | **`0`** | **`0`** |

Switching the gateway wire format to fenced raw blocks eliminated wire distortions (`0/50 -> 50/50` wire-clean). In the subsequent `24.02h` full production audit (`3,154` primary calls), post-write syntax gate failures dropped to **`0`** and transport-attributed rework fell to **`3 / 3,154` calls (`0.10%`) / `3 / 1,820` rounds (`0.17%`)**.

### Defense-in-Depth When Streams Resync
Even with fenced wire formats, stream prefix resynchronization can leave partial arguments behind. Instead of letting tools write corrupted bytes silently:
1. **Propagate `integrity` from Core to Tools (`01-host-synergy.patch`)**: `MainLoop` reads `routing.toolCallIntegrity` (`'clean' | 'resynced'`) and passes it via `ToolCallContext.integrity` across `runToolHandler`, `EagerDispatch.setContext()`, and post-stream calls.
2. **Fail-Closed Mutators (`src/tools/edit.mjs`)**: `workspace_write` and `workspace_edit` abort immediately with `WORKSPACE_TRANSPORT_RESYNCED` when `ctx.integrity === 'resynced'`.
3. **Zero-Latency Post-Write Syntax Gate (`src/io/verify.mjs`)**: Every write/edit runs a lightweight syntax check (`.js/.mjs/.cjs/.ts/.mts/.cts` via Node, `.py`/`.xml`/`.toml`/`.yaml` via `python3`, `.sh` via `bash -n`, `.json` via `JSON.parse`) capped at 2 MiB and bounded by a 4-slot semaphore—reporting `syntax: L<line>:<col> ...` inline without blocking disk persistence if a runtime binary is missing.
4. **Provider-Aware Prompt Attribution (`ENV_PROMPT.md`)**: Native channels never see "your payload was corrupted in transit" guesses, preventing misdiagnosis of genuine model typos (`detectRobinProvider` in `src/world.mjs`).

---

## 2. Line-Hash Anchored Editing & Atomic `preimage` Rollback

### Why Plain `oldString` Matching Wastes Rounds
Pure search-and-replace (`{ old, new }`) breaks on trivial indentation drift, duplicate lines, or oversized files, while re-reading entire files burns context budget.

### Design Principles in `cortico-world-self-evolution`
- **Deterministic 2-char line hashes (`N:hh|text`)**: `src/algos/lines.mjs` hashes each line into a 2-character `[a-z0-9]` tag explicitly excluding `|`, `$`, `%`, and `\` (characters prone to Markdown/shell/wire ambiguity).
- **Hash-preserving long-line clipping**: Wide reads clip lines `>400 B` down to `~240 B` + `…[+N B]` **after** computing `lineHash()` on the full unclipped line. Explicit narrow reads (`<=3` lines) return full lines verbatim so minified/metadata lines stay inspectable without breaking edit anchors.
- **Anchored edits with `±50` line relocation**: `workspace_edit` supports `{ at: "120:a3-134:9f", new }` (replace/delete), `{ at: "88:1c+", new }` (insert-after), and a 3-level `old` fallback (exact → trailing-whitespace-trimmed → uniform indent-shifted).
- **15% truncation slack**: When an explicit-range `workspace_read` or successful `workspace_run` output exceeds budget by `<=15%`, return it whole instead of truncating and forcing a second tail-fetch round.
- **Asymmetric output budgets & plain-text receipt folding**: `workspace_run` budgets `2.5 KB` on success vs `6 KB` tail-biased on failure; `01-host-synergy.patch` (`foldCallOutput`) preserves the first-line status anchor within `160` chars when Core folds >600-char receipts in older turns.
- **Preimage journaling & 1-step `wse` CLI**: Before overwriting any file via `atomicReplace` (`temp` + `fsync` + `rename` + `size:mtimeNs:ino` optimistic lock), `src/io/fsx.mjs` snapshots the prior content blob into `<stateDir>/preimage/blobs/` and appends metadata to `journal.jsonl`. Both `proc.mjs` and `sessions.mjs` inject `WSE_STATE_DIR` and append the package `bin/` directory to child `PATH` so `wse changed`, `wse diff <id>`, and reversible `wse undo <id>` work from any working directory (`148` journal entries verified in the 24h audit with `0` false negatives).

---

## 3. Background Long Tasks: Auto-Wake & Anti-Polling Discipline

### Why `child_process.spawn` Alone Is Fragile
If a tool server reloads while a long build or test suite is running, directly spawned child processes either die or become orphaned with lost exit codes.

### Production Pattern
1. **Transient `systemd-run --user` service units (`src/io/proc.mjs`)**: With user systemd available and scope support enabled, commands run inside transient `.service` units (`KillMode=control-group`, `RemainAfterExit=yes`). After the default 10s wait, a running command returns a background job ID. On Core/World reload, `JobManager.dispose()` detaches watchers (`active.proc.detach()`) without killing surviving jobs; the recreated `JobManager` reconciles unit status via `systemctl --user show` (`planReconcile`).
2. **Waiter deduplication & enriched wake events (`G4`)**:
   - If the caller is already blocked in `workspace_job(action="wait")`, `JobManager.#finalize` suppresses duplicate async `pushEvent` notifications.
   - If the job runs unattended in the background, `deliverCompletion()` in `src/world.mjs` pushes a single redacted `workspace.job` flush event containing the status header, `log:` path, and ~`2 KB` tail output—so the agent does **not** need a second `tail` call just to learn why a job failed.
3. **Incremental `until` regex waiter**: `workspace_job(action="wait", until="...")` tracks byte offsets (`scanLogForRegex`) across invocations and rejects ReDoS-prone nested/overlapping quantifiers before compilation (`validateUntilRegex`).
4. **Honest Lesson from `GATE-04`**: Across `29` background jobs (`17,531.3s` total runtime; `18` async `push_event` auto-wakes + `10` direct `wait` returns) in the 24h audit, the tool layer dropped `0` events—yet strict `GATE-04` still tripped `max_empty_tail_streak = 2` because the model habits ran `workspace_job(action="tail")` twice on an unbuffered job (`0B` output). **Takeaway**: pair auto-wake engineering with explicit agent discipline forbidding `tail` loops on unbuffered jobs; always prefer `wait` or wait for the wake event.

---

## 4. Multi-Stream Isolation & Pre-Dispatch Preflight

### Separating the Main Brain from Worker Streams
Running complex multi-step engineering tasks directly on the main interactive brain blocks user responsiveness and risks mutating permanent identity/rule files during exploratory debugging. Using `cortico-world-peer-stream`:
- **Loopback-only HTTP bridge (`127.0.0.1` / `::1` / `localhost`)**: Fail-closed `timingSafeTokenEqual` Bearer auth, `0o600` token files and atomic state persistence, `256 KiB` body cap.
- **Monotonic `epoch` + deterministic callback IDs**: Every new `dispatch` increments `epoch`; late `steer`/`peer_report` calls from superseded runs fail with `409 STALE_EPOCH`. Callback IDs (`peer-worker-<workerTag>-e<epoch>-<taskId>-r<seq>`) eliminate `ID_PAYLOAD_CONFLICT` collisions when a task is reassigned across worker ports.
- **Worker safety fence (`deploy/worker-persona.mjs` + `allow-self-patch.patch`)**: Mechanically removes `self_memory_patch` (`allowSelfPatch: false`) and caps worker turns per wake (`{ soft: 24, hard: 30 }`).
- **Anti-stall mechanics (`FLU-01` & `awaitingAsync`)**:
  - If a worker ends a normal turn with plain text only (`!hadTools && !hadReport`) while a task is still `running`, `PeerStreamWorld.onTurnEnded()` injects a one-shot `auto_nudge` steer per hop instead of letting the worker silently stall.
  - When a worker explicitly reports `peer_report(status="progress", awaitingAsync=true)`, `idleStallNotifyMs` false-positive `needs_continue` alerts are suppressed until the next `steer` or non-async report.

### Pre-Dispatch Preflight & Circuit Breaking (`dispatch`)
Never dispatch blindly into a busy or upstream-broken worker:
1. **Two-plane readiness check (`run_peer_preflight`)**: Check both the peer bridge (`/v1/status` must be `IDLE`) **and** the worker's control plane (`/api/status` must show `modelConnection.ready === true && loop.running && !loop.paused`).
2. **Optional active LLM probe (`--probe-llm`)**: Calls `POST /api/providers/<active>/test` before dispatching. If the upstream model endpoint returns HTTP 502/504, `dispatch` aborts with exit code `3` and prints fallback worker targets—saving minutes of dead wait time.
3. **Honest multi-attempt accounting (`episodes.jsonl`)**: `dispatch history` and `evo stats` aggregate **all** attempts per `taskId`, including `cancelledAttempts` and `inferred_cancel` durations, so retried tasks never disguise sunk wall-clock cost as single-shot success.

### Closed-Loop Telemetry & Boundary Protection (`evo` + `kit`)
- `evo stats` maintains a `0o600` SHA-256-keyed incremental cache storing **zero** raw script bodies, receipts, or paths.
- `evo signals` outputs 6 read-only diagnostic categories (`pending_verdict_due`, `fidelity_friction`, `tool_waste`, `failure_rate_outlier`, `episode_retry_or_cancel`, `kit_dormant`), paired with an explicit `protectedBoundaryGuard` forbidding automatic edits to core constitutional/rule/gate files.
- `kit` turns recurring multi-step procedures into tested executable CLIs and tracks 30-day real log invocations so unused skills are archived rather than bloating context.

---

## 5. Toward Step 2: Bridging Medium/Weak & Local Models with Strong-Model Experience

Step 1 establishes reliable host tooling, clean wire transport, multi-stream isolation, and append-only telemetry. **Step 2** focuses on using frontier-model execution experience to lift medium, weak, and local models toward frontier reliability:

1. **Distill Frontier Workflows into Deterministic `kit` Verbs**:
   - Instead of expecting a smaller/local model to synthesize error-free 60-line bash pipelines under long context, let strong models author and test deterministic CLI tools in `kit` (with explicit `--dry-run`, preflight checks, and structured JSON/anchor output). Weak models only call a single verified verb.
2. **Replace Fragile Prompt Prose with Mechanical Guardrails**:
   - Prompt compliance on subtle rules (such as "always use stdin" or "don't overwrite on drift") drops sharply on weaker models. Structural rails—`N:hh|` line anchors with `±50` relocation, `preimage` 1-step `wse undo`, post-write `syntax` gates, `integrity === 'resynced'` hard aborts, `FLU-01` anti-stall nudges, and `FLU-03` truncation notices—enforce correctness mechanically regardless of model tier.
3. **Telemetry-Backed Parity Benchmarks via `evo` + `episodes.jsonl`**:
   - Measure model tiers on the same task classes using `evo` metrics (`rewriteReworkEst`, `syntaxGateHits`, `emptyTail0bCount`, `cancelledAttempts`, `totalWallSumSec`). Identify exact failure clusters from `evo signals` and close them via targeted `kit` verbs or on-demand `SKILL.md` cold manuals rather than bloating the permanent system prompt.
