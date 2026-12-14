```
# cortico-world-peer-stream (v0.2.4)

> Zero-dependency Cortico World API 6 loopback bridge for delegating work from a main brain to independent worker event streams.

## Highlights

- **Loopback-only HTTP control plane** (`127.0.0.1` / `::1` / `localhost` strictly enforced) for `dispatch`, `steer`, `cancel`, and `status`.
- **4-tuple commit fence** (`assignmentRev`, `epoch`, `hop`, `reportSeq`) blocking stale or out-of-order `peer_report` callbacks across hops and redispatches.
- **Static `ENV_PROMPT.md` for KV Prefix Cache preservation**: dynamic task/hop/epoch gauges are injected only in transient tail frames (`<!-- gauge: ... -->`).
- **`allowSelfPatch: false` worker gate** and `{ soft: 24, hard: 30 }` round cap templates under `deploy/`.
- **Bundled `peer-cli`** for dispatching, steering, cancelling, waiting, and compact status inspection.

## Install

```bash
npm install cortico-world-peer-stream
```

Full documentation and deployment templates: <https://github.com/rtmhjx/cortico-world-self-evolution>
```