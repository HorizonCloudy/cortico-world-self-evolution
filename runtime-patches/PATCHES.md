# Cortico Core Runtime Patches

Tool-layer worlds alone cannot solve host-loop truncation, oversized receipt folding, or gateway resync propagation. This directory packages the minimal Cortico Core (`cortico` 0.2.19+ baseline) runtime patches and design notes paired with `cortico-world-self-evolution` and `cortico-world-peer-stream`.

## Included Artifacts

| File | Target Baseline | Problem Solved |
|---|---|---|
| `01-host-synergy.patch` | `cortico` 0.2.19+ (`src/core/{loop,truncate,types}.ts`, `test/host-synergy.test.mjs`) | 1. Preserves plain-text first-line anchors when folding >600-char receipts (`FOLD_OUTPUT_MAX_CHARS` `140 -> 160`).<br>2. Lets tools declare `ToolDef.maxResultChars` (e.g. `workspace_read` 42,000) so `MainLoop` does not warn at 16,000 chars.<br>3. Propagates `ToolCallContext.integrity` (`'clean' \| 'resynced'`) through `runToolHandler`, `EagerDispatch.setContext()`, and post-stream calls so `workspace_write`/`workspace_edit` fail-closed on resynced turns (`WORKSPACE_TRANSPORT_RESYNCED`). |
| `02-incomplete-truncation-hint.patch` | On top of `01-host-synergy.patch` (`src/core/loop.ts`, `test/host-synergy.test.mjs`) | When an upstream model turn ends with `status === 'incomplete'` (e.g. 300s deadline cut) after executing at least one closed tool call (`hasClosedCallExecuted && !turnEnded`), appends an explicit mechanical truncation notice to the last tool receipt and logs `incompleteReason` in `noteRound('continue', ...)`, preventing silent continuation guesses. |
| `03-dynamic-reload-prefix-design.md` | `cortico` 0.2.21 reference (`src/core/loop.ts`, `src/bot.ts`, `src/web/server.ts`) | Explains `POST /api/session/reload-prefix` + `MainLoop.reloadSystemPrefix()` so `ENV_PROMPT.md` and World visibility changes take effect in-place at a safe turn boundary without restarting or wiping session history. |

## Apply Instructions

Run from the root of your `cortico` source checkout (apply `01` before `02`):

```bash
# 1. Check and apply the first patch
git apply --check /path/to/runtime-patches/01-host-synergy.patch
git apply /path/to/runtime-patches/01-host-synergy.patch

# 2. Check against the patched files
git apply --check /path/to/runtime-patches/02-incomplete-truncation-hint.patch
git apply /path/to/runtime-patches/02-incomplete-truncation-hint.patch
```

If applying without Git (`patch` utility):

```bash
patch -p1 --dry-run < /path/to/runtime-patches/01-host-synergy.patch
patch -p1 < /path/to/runtime-patches/01-host-synergy.patch
patch -p1 < /path/to/runtime-patches/02-incomplete-truncation-hint.patch
```

## Verify

Run the included host-synergy and `FLU-03` test suite (Node >= 24 with `tsx`, matching Cortico's TypeScript loader):

```bash
node --import tsx --test test/host-synergy.test.mjs
```

Expected: 4 tests pass (`Synergy 1` plain-text fold anchor, `Synergy 2` `maxResultChars`, `Synergy 3` `ToolCallContext.integrity`, `FLU-03` incomplete truncation hint).

## Rollback

Revert in reverse order (`02` first, then `01`):

```bash
git apply -R /path/to/runtime-patches/02-incomplete-truncation-hint.patch
git apply -R /path/to/runtime-patches/01-host-synergy.patch
```

Or with `patch`:

```bash
patch -R -p1 < /path/to/runtime-patches/02-incomplete-truncation-hint.patch
patch -R -p1 < /path/to/runtime-patches/01-host-synergy.patch
```
