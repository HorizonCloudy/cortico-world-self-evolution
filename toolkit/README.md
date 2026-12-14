# Self-Evolution Toolkit (`evo` + `kit` + `dispatch`)

A lightweight, dependency-free Python 3 toolkit implementing the closed-loop telemetry, append-only experiment ledger, deterministic skill registry, and multi-worker delegation contract.

## Components

| Tool | Purpose | Key Commands |
|---|---|---|
| `evo` (`evo/evo.py`) | Read-only log telemetry judge + append-only evolution ledger | `evo stats`, `evo signals`, `evo ledger list\|add\|verdict` |
| `kit` (`kit/kit.py`) | Deterministic skill script registry with 30-day usage & staleness tracking | `kit ls`, `kit help <skill>`, `kit test [<skill>]`, `kit <skill> ...` |
| `dispatch` (`kit/scripts/dispatch`) | Unified delegation CLI (`peer` / `subagent` / `codex`) with preflight checks & episode telemetry | `dispatch status`, `dispatch send`, `dispatch steer`, `dispatch cancel`, `dispatch finish`, `dispatch history` |

## Configuration via Environment Variables

All paths default under `~/.local/share/cortico-self-evo` (or `./kit/`), with zero hardcoded machine paths:

- `EVO_DATA_DIR`: base directory for `ledger.jsonl`, `episodes.jsonl`, `.toolcalls-cache.json`, and `runs/`
- `EVO_STREAMS_JSON`: JSON object (or path to JSON file) mapping stream names to `runs/` directories (e.g. `{"main": "/var/lib/cortico/main/data/runs", "worker-a": "/var/lib/cortico/worker-a/data/runs"}`)
- `KIT_HOME` / `KIT_REGISTRY` / `KIT_SCRIPTS_DIR`: override skill registry location
- `DISPATCH_TARGETS_FILE`: path to your active `dispatch-targets.json` (copy from `kit/dispatch-targets.example.json`)
- `PEER_CLI_BIN`: path to `peer-cli.mjs` from `cortico-world-peer-stream`

## Running Tests

```bash
cd bundle/toolkit
python3 -m unittest discover -s tests -v
```
