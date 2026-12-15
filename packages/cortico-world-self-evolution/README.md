# 自我进化 · 工具（cortico-world-self-evolution） (v3.0.2)

> 以顺手为第一原则的 Cortico 宿主机工作区 World（`workspace_read` / `workspace_edit` / `workspace_write` / `workspace_search` / `workspace_run` / `workspace_job` + `wse` 前像回滚 CLI）。
>
> Ergonomics-first host workspace World for Cortico (`workspace_read` / `workspace_edit` / `workspace_write` / `workspace_search` / `workspace_run` / `workspace_job` + `wse` preimage rollback CLI).

> **版本分流 / Edition Split**：原 `v2.x` **沙箱安全优先版**（含 Podman/Docker/bwrap/WSL2 OS 沙箱支线与人工 Apply Gate）已独立迁移至：
> - npm: [`cortico-world-super-agent`](https://www.npmjs.com/package/cortico-world-super-agent)
> - GitHub: [`rtmhjx/cortico-world-super-agent`](https://github.com/rtmhjx/cortico-world-super-agent)

## ⚠️ 高危宿主权限警告 / Unbounded Host Access Warning

`cortico-world-self-evolution` v3 以 **Cortico 宿主系统账号的完整权限** 运行（`cortico.tags: ["apps", "unsafe"]`），不设路径沙箱与命令白名单。请务必在专用低权限非 `root` 账号或隔离容器/虚拟机中运行 Cortico。

`cortico-world-self-evolution` 包本身零外部运行时依赖、无内置遥测、无主动外连。通过 `workspace_run` 执行的 shell 命令与当前宿主账户具有相同的网络访问权限。

`cortico-world-self-evolution` has no external runtime dependencies, includes no built-in telemetry, and initiates no outbound connections. Shell commands run through `workspace_run` have the same network access as the current host account.

## 组件关系（必装 vs 可选）/ Ecosystem & Optional Components

1. **单独安装本包即可运行（必装核心）**：只需在主脑 Cortico 安装 `cortico-world-self-evolution`，无需其他 World 即可直接使用全套 6 个工作区工具与 `wse` 回滚 CLI。
2. **副事件流 World（可选，仅双脑/多脑派单需要）**：[`cortico-world-peer-stream`](https://www.npmjs.com/package/cortico-world-peer-stream) — 仅在需要「主脑 + 独立副事件流（Worker Stream）」并行派单与 `peer_report` 汇报时，安装到副脑 Cortico 实例上。
3. **Cortico Core 运行时补丁（可选，推荐）**：不打补丁也能在原版 Cortico 上正常运行本 World；若希望获得「>600 字纯文本回执折叠保留首行锚点」、「按工具放宽 `maxResultChars`（如 `workspace_read` 42KB）」、「传输完整性 `integrity` 透传」及「300s 截断明示提示」，可从完整仓库应用 [`runtime-patches/`](https://github.com/rtmhjx/cortico-world-self-evolution/tree/main/runtime-patches) 中的补丁。
4. Step 2 可选安装 `cortico-world-dynamic-operator@0.1.0`，通过 `world_operator` 按需加载 World。包内含 6 张经验卡，仓库另附 `toolkit/experience-distiller/`。

## Highlights

- **6 core workspace tools** (Node >= 24 ESM, Cortico World API 6).
- **`N:hh|` line-hash anchors & `#symbol` slicing** for safe, low-token atomic edits (`workspace_read` + `workspace_edit`).
- **10s soft-timeout auto-backgrounding** for both `workspace_run` and `workspace_search`, with `systemd-run --user` reload-surviving background jobs and completion auto-wake.
- **Persistent stateful REPL sessions** (`bash`, `python`, `node`, or named sessions) via `workspace_run.session` + `workspace_job(action:"input")`.
- **Post-write syntax gate** across 13 code/config extensions and **atomic `preimage` rollback** (`wse changed` / `wse diff` / `wse undo`).
- **Single-point `.env` secret redaction** on tool receipts and background notifications.

## Install & Configure

```bash
npm install --save-exact cortico-world-self-evolution@3.0.2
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

Full Step 1 + Step 2 bundle (including `cortico-world-peer-stream`, Cortico Core `runtime-patches/`, `evo`/`kit`/`dispatch` toolkit, and field experience notes): <https://github.com/rtmhjx/cortico-world-self-evolution>
