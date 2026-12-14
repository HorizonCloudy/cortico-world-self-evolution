```
# cortico-world-self-evolution (v3.0.0)

> Ergonomics-first host workspace World for Cortico (`workspace_read` / `workspace_edit` / `workspace_write` / `workspace_search` / `workspace_run` / `workspace_job` + `wse` preimage rollback CLI).

Looking for the legacy **sandbox-first** edition (`v2.x`, with Podman/Docker/bwrap/WSL2 OS sandbox lanes and human-only Apply Gate)? It has moved to its own dedicated package and repository:
- npm: [`cortico-world-super-agent`](https://www.npmjs.com/package/cortico-world-super-agent)
- GitHub: [`rtmhjx/cortico-world-super-agent`](https://github.com/rtmhjx/cortico-world-super-agent)

## ⚠️ Unbounded Host Access Warning

`cortico-world-self-evolution` v3 runs with the full privileges of the Cortico host OS user (`cortico.tags: ["apps", "unsafe"]`), without path sandboxing or command allowlists. Always run Cortico under a dedicated non-root account or inside an isolated container/VM.

## Highlights

- **6 core workspace tools, 0 third-party dependencies** (Node >= 24 ESM, Cortico World API 6).
- **`N:hh|` line-hash anchors & `#symbol` slicing** for safe, low-token atomic edits (`workspace_read` + `workspace_edit`).
- **10s soft-timeout auto-backgrounding** for both `workspace_run` and `workspace_search`, with `systemd-run --user` reload-surviving background jobs and completion auto-wake.
- **Persistent stateful REPL sessions** (`bash`, `python`, `node`, or named sessions) via `workspace_run.session` + `workspace_job(action:"input")`.
- **Post-write syntax gate** across 13 code/config extensions and **atomic `preimage` rollback** (`wse changed` / `wse diff` / `wse undo`).
- **Single-point `.env` secret redaction** on tool receipts and background notifications.

## Install & Configure

```bash
npm install cortico-world-self-evolution
```

```json
{
  "worlds": {
    "workspace": {
      "enabled": true,
      "root": "/path/to/your/workspace",
      "stateDir": "/path/to/your/wse-state",
      "defaultWaitSec": 10,
      "useScope": true
    }
  }
}
```

Full Step 1 bundle (including `cortico-world-peer-stream`, Cortico Core runtime patches, `evo`/`kit`/`dispatch` toolkit, and field experience notes): <https://github.com/rtmhjx/cortico-world-self-evolution>
```