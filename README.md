# Cortico Self Evolution · Step 1 Release Bundle

> 完整自进化工作区三件套（`cortico-world-self-evolution` + `cortico-world-peer-stream` + Cortico Core 运行时补丁 + `evo`/`kit`/`dispatch` 工具链与实盘工程经验）——由 `@rtmhjx` 整理开源。

[![Node >=24](https://img.shields.io/badge/node-%3E%3D24-brightgreen.svg)]() [![Python >=3.10](https://img.shields.io/badge/python-%3E%3D3.10-blue.svg)]() [![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)]()

> **版本分流说明 / Edition Split**：本仓库自 **v3.0.0** 起切换为「以顺手为第一原则」的新一代自进化工作区三件套（Step 1）；原 v2.x 沙箱安全优先版（含 Podman/Docker/bwrap/WSL2 OS 沙箱支线与人工 Apply Gate）已独立迁移至 [`rtmhjx/cortico-world-super-agent`](https://github.com/rtmhjx/cortico-world-super-agent)（npm: [`cortico-world-super-agent@3.0.0`](https://www.npmjs.com/package/cortico-world-super-agent)）。

> **安装边界（必装 vs 可选）**：
> - **单脑起步（必装仅 1 个 World）**：只装 npm 包 `cortico-world-self-evolution@3.0.0` 即可在原版 Cortico 上直接运行全部 6 个工作区工具与 `wse` 回滚 CLI。
> - **双脑/多事件流（按需加装第 2 个 World）**：需要独立副脑并行执行任务时，再在副脑实例加装 `cortico-world-peer-stream@0.2.4`（配合 `toolkit/` 的 `dispatch`）。
> - **Cortico Core 补丁（可选，推荐）**：`runtime-patches/` 对 Cortico Core 做了 2 份轻量增量补丁（纯文本首行锚折叠、按工具 `maxResultChars`、传输 `integrity` 透传、300s 截断提示）及 `reload-prefix` 设计文档；不打补丁也能跑，打上后长文件与高并发体验完整。

---

## ⚠️ P0 安全边界警告 / Unbounded Host Access Warning

`cortico-world-self-evolution` 以 **Cortico 宿主操作系统账户的完整权限** 运行（`cortico.tags: ["apps", "unsafe"]`）：
- **无路径沙箱与命令白名单**：模型通过 `workspace_read` / `workspace_edit` / `workspace_write` / `workspace_run` / `workspace_job` 可读写宿主机文件、修改配置、管理用户级 `systemd` 瞬态单元并执行任意 Shell / Python / Node 代码。
- **已有护栏（可减轻误操作，但不构成安全隔离边界）**：
  - `preimage` + `wse` CLI：所有写/改自动备份前像与 `journal.jsonl`，支持原子回滚（`wse undo`）。
  - 单点密钥脱敏（`redact.mjs`）：启动时采集 `.env` 密钥并在工具回执与后台通知出口单点替换为 `[redacted]`。
  - `allowSelfPatch: false`（`peer-stream/deploy/`）：剥离副事件流的自我规则修改权限，防止探索型子流误改主脑核心身份/宪法文件。
- **生产部署最低要求**：
  1. 在专用低权限系统账号或隔离容器/虚拟机中运行 Cortico，**切勿以 `root` 运行**。
  2. `cortico-world-peer-stream` 仅允许绑定回环地址（`127.0.0.1` / `::1` / `localhost`），严禁将控制面或回环桥暴露至公网/局域网。
  3. 鉴权 Token 文件与状态文件保持 `0600` 权限，切勿将真实 `.env` 或 Token 提交至版本库。

---

## Architecture Overview

```text
                       +----------------------------------------+
                       |         Main Brain (Cortico)           |
                       |  + Core Patches (01/02 + reload-prefix)|
                       +---+-----------------+----------------+--+
                           |                 |                |
          workspace_* tools|                 | dispatch CLI   | evo stats / signals
        (N:hh| anchors,    |                 | (preflight +   | (read-only JSONL +
         preimage, jobs)   |                 |  episodes log) |  ledger.jsonl)
                           v                 v                v
            +--------------+------+   +------+----------------+------+
            | cortico-world-      |   |  toolkit/ (evo / kit /       |
            | self-evolution      |   |  dispatch)                   |
            | - read/edit/write/  |   |  - append-only ledger.jsonl  |
            |   search/run/job    |   |  - SHA-256 0600 stats cache  |
            | - wse undo CLI      |   |  - deterministic skill kit   |
            +---------------------+   +--------------+---------------+
                                                     | HTTP loopback (127.0.0.1)
                                                     | dispatch / steer / cancel
                                                     v
                                      +--------------+---------------+
                                      | cortico-world-peer-stream    |
                                      | (Independent Worker Stream)  |
                                      | - peer_report callback       |
                                      | - epoch / hop circuit breaker|
                                      | - allowSelfPatch=false gate  |
                                      +------------------------------+
```

---

## Directory Index

| Path | Description |
|---|---|
| [`packages/cortico-world-self-evolution/`](./packages/cortico-world-self-evolution/) | 核心自我进化工作区 World（API 6，30 个顶层 Schema 参数，零外部依赖）：`N:hh|` 行哈希锚点编辑、`#symbol` 精确切片、>400B 长行哈希保真裁剪、15% 截断余量、`bash/python/node` 持久化有状态会话、基于 `systemd-run --user` 的跨重载后台作业与 `until` 唤醒、13 种扩展名写后语法闸、前像 `preimage` 备份与 `wse` 回滚 CLI。 |
| [`packages/cortico-world-peer-stream/`](./packages/cortico-world-peer-stream/) | 同框架独立副事件流回环桥（API 6，零外部依赖）：通过 `127.0.0.1` 接收主脑 `dispatch` / `steer` / `cancel`，暴露 `peer_report` 唯一结构化回调；内置单调 `epoch` 防串台、`maxHops` 熔断、`awaitingAsync` 防误报、`FLU-01` 未结单纯文本自动推一把、`peer-cli` 多节点管理，以及 `deploy/` 副流人格隔离模板（`allowSelfPatch: false` + 24/30 回合上限）。 |
| [`runtime-patches/`](./runtime-patches/) | Cortico Core 运行时底座补丁与设计说明：`01-host-synergy.patch`（纯文本首行锚折叠、`maxResultChars` 按工具阈值、`ToolCallContext.integrity` 传输完整性透传）、`02-incomplete-truncation-hint.patch`（`FLU-03` 上游切断明示提醒）、`03-dynamic-reload-prefix-design.md`（`POST /api/session/reload-prefix` 安全边界热重载设计）及总说明 `PATCHES.md`。 |
| [`toolkit/`](./toolkit/) | 通用脱敏版工程工具链：`evo`（只追加进化账本 `ledger.jsonl` + 多事件流只读遥测统计 `stats` + 6 类受保护边界只读健康信号 `signals`）、`kit`（确定性技能注册箱与 30 天真实调用率追踪）与 `dispatch`（先探活后派单 + LLM 熔断探针 + 多轮重试真实耗时 `episodes.jsonl` 账本）。 |
| [`docs/FIELD-EXPERIENCE.md`](./docs/FIELD-EXPERIENCE.md) | 2 万+ 次真实调用与 24h 五门槛实盘审计沉淀的工程经验：传输保真 `50×2` A/B 实测对照（`raw-block-fenced` `50/50` vs `json` `0/50` wire-clean）、行哈希与 `preimage`、长任务防空轮询、`GATE-04` 教训，以及 Step 2「强模型经验抹平中弱/本地模型差距」方向。 |

---

## Quick Start

### 1. Self Evolution Workspace World (`cortico-world-self-evolution`)

```bash
cd packages/cortico-world-self-evolution
npm run prepack
node scripts/sync-algos-check.mjs
npm test
```

Mount in Cortico World config (`worlds.workspace`):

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

Rollback CLI (`wse`) is automatically placed on `PATH` inside `workspace_run` / sessions with `WSE_STATE_DIR` injected:

```bash
wse changed --limit 10
wse diff <preimage-id-or-path>
wse undo <preimage-id-or-path>
```

### 2. Peer Event Stream Bridge (`cortico-world-peer-stream`)

```bash
cd packages/cortico-world-peer-stream
npm test
```

See [`packages/cortico-world-peer-stream/deploy/`](./packages/cortico-world-peer-stream/deploy/) for:
- `config.worker.example.json`: sanitized Cortico worker config
- `cortico-peer-worker.service.example`: `systemd --user` service unit template
- `worker-persona.mjs` & `allow-self-patch.patch`: enforce `allowSelfPatch: false` and `{ soft: 24, hard: 30 }` worker round caps

### 3. Cortico Core Runtime Patches (`runtime-patches/`)

Apply `01-host-synergy.patch` and `02-incomplete-truncation-hint.patch` against your Cortico Core checkout (`0.2.19+`), and see [`runtime-patches/PATCHES.md`](./runtime-patches/PATCHES.md) for verification and rollback commands.

### 4. Telemetry & Delegation Toolkit (`toolkit/`)

```bash
cd toolkit
python3 -B -m unittest discover -s tests -v
./bin/kit test
```

Configure `EVO_DATA_DIR`, `EVO_STREAMS_JSON`, and `DISPATCH_TARGETS_FILE` (copied from `toolkit/kit/dispatch-targets.example.json`) to track live runs:

```bash
./toolkit/bin/dispatch status all
./toolkit/bin/dispatch send --to worker-a --task task-001 --goal "..." --brief ./BRIEF.md --probe-llm
./toolkit/bin/evo stats --stream all --hours 24
./toolkit/bin/evo signals --hours 24
```

---

## English Summary

This repository packages the complete **Cortico Self Evolution · Step 1** stack actually running in production—stripped of credentials, private paths, and internal service names—so users can reproduce the full architecture out of the box:
1. **`cortico-world-self-evolution`**: Full-host World API 6 workspace tools (`workspace_read/edit/write/search/run/job`), `N:hh|` line-hash anchors, `#symbol` reading, `systemd-run --user` reload-surviving background jobs, persistent `bash`/`python`/`node` REPL sessions, 13-extension post-write syntax gate, and atomic `preimage` rollback (`wse` CLI).
2. **`cortico-world-peer-stream`**: Loopback-only HTTP bridge (`127.0.0.1`) for delegating work to isolated worker streams with monotonic `epoch` anti-staleness, `maxHops` circuit breaking, `FLU-01` anti-stall nudges, `peer_report` callbacks, and `allowSelfPatch: false` safety gating.
3. **`runtime-patches/`**: Unified patches for Cortico Core (plain-text receipt fold anchors, per-tool `maxResultChars`, `ToolCallContext.integrity` transport resync propagation, `FLU-03` incomplete truncation hints) and dynamic `/api/session/reload-prefix` design notes.
4. **`toolkit/` & `docs/FIELD-EXPERIENCE.md`**: Dependency-free `evo` (append-only ledger + privacy-safe telemetry + 6 health signals), `kit` (executable skill registry), `dispatch` (preflight + LLM probe + multi-attempt episode accounting), and production lessons including `50×2` fenced raw-block fidelity A/B testing and the Step 2 roadmap.

---

**Author / Maintainer**: `@rtmhjx` · Repository: <https://github.com/rtmhjx/cortico-world-self-evolution>
