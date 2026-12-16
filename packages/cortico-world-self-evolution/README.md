# 自我进化 · 工具（cortico-world-self-evolution） (v3.1.0)

> 以顺手为第一原则的 Cortico 宿主机工作区 World（`workspace_read` / `workspace_edit` / `workspace_write` / `workspace_search` / `workspace_run` / `workspace_job` + `wse` 前像回滚 CLI）。
>
> Ergonomics-first host workspace World for Cortico (`workspace_read` / `workspace_edit` / `workspace_write` / `workspace_search` / `workspace_run` / `workspace_job` + `wse` preimage rollback CLI).

## 运行环境

原生支持 Linux / macOS / Windows，使用 Node.js ≥ 24 和 Cortico World API 6。文件和命令使用宿主账户权限。原 v2.x 沙箱版已迁至 [cortico-world-super-agent](https://github.com/rtmhjx/cortico-world-super-agent)。

- Linux / macOS 用 bash，缺少时回退到 sh。Windows 优先用 pwsh，其次为 powershell.exe，无需 Git Bash 或 WSL。`session: "shell"` 使用当前平台的解释器，Windows 下 `bash`、`sh` 也映射到 `powershell`。
- 普通命令可用 `command` 和 `args` 直接传参。Windows 路径可用 `C:/src/app.mjs:10-20` 或 JSON 字符串 `"C:\\src\\app.mjs#myFn"`。没有 `diff` 时，`wse diff` 使用内置 JS 实现。
- Linux 启用用户级 systemd 且 `useScope: true` 时，普通后台命令可跨宿主重载保活。其他平台正常关闭宿主时会取消本地后台作业。搜索和持久会话始终随宿主运行。
- Python 会话需要 Python 3，依次探测 `python3`、`python`、`py -3`。普通文件跳过语法检查时会说明原因。默认启用 `strictCritical`，关键文件只有通过校验才能写入。`exec` 设置的可执行位仅适用于 POSIX。

`cortico-world-self-evolution` 包本身零外部运行时依赖、无内置遥测、无主动外连。通过 `workspace_run` 执行的 shell 命令与当前宿主账户具有相同的网络访问权限。

`cortico-world-self-evolution` has no external runtime dependencies, includes no built-in telemetry, and initiates no outbound connections. Shell commands run through `workspace_run` have the same network access as the current host account.

## 组件关系（必装 vs 可选）/ Ecosystem & Optional Components

1. **单独安装本包即可运行（必装核心）**：只需在主脑 Cortico 安装 `cortico-world-self-evolution`，无需其他 World 即可直接使用全套 6 个工作区工具与 `wse` 回滚 CLI。
2. **副事件流 World（可选，仅双脑/多脑派单需要）**：[`cortico-world-peer-stream`](https://www.npmjs.com/package/cortico-world-peer-stream) — 仅在需要「主脑 + 独立副事件流（Worker Stream）」并行派单与 `peer_report` 汇报时，安装到副脑 Cortico 实例上。
3. **Cortico Core 运行时补丁（可选，推荐）**：不打补丁也能在原版 Cortico 上正常运行本 World；若希望获得「>600 字纯文本回执折叠保留首行锚点」、「按工具放宽 `maxResultChars`（如 `workspace_read` 42KB）」、「传输完整性 `integrity` 透传」及「300s 截断明示提示」，可从完整仓库应用 [`runtime-patches/`](https://github.com/rtmhjx/cortico-world-self-evolution/tree/main/runtime-patches) 中的补丁。
4. Step 2 可选安装 `cortico-world-dynamic-operator@0.1.1`，通过 `world_operator` 按需加载 World。包内含 6 张经验卡，仓库另附 `toolkit/experience-distiller/`。

## Highlights

- **6 core workspace tools** (Node.js ≥ 24 ESM, Cortico World API 6).
- **`N:hh|` line-hash anchors & `#symbol` slicing** for safe, low-token atomic edits (`workspace_read` + `workspace_edit`).
- **10s soft-timeout auto-backgrounding** for both `workspace_run` and `workspace_search`, with completion auto-wake. Linux user systemd services can survive host reloads.
- **Persistent stateful REPL sessions** (`shell`, `powershell`, `python`, `node`, or named sessions) via `workspace_run.session` + `workspace_job(action:"input")`.
- **Syntax checks** across 13 code/config extensions. `wse changed` lists pending operations. `wse undo` checks the current contents before reverting. Use `--force` to discard later edits to a committed file.
- **Single-point `.env` secret redaction** on tool receipts and background notifications.

## Install & Configure

```bash
npm install --save-exact cortico-world-self-evolution@3.1.0
```

```json
{
  "worlds": {
    "workspace": {
      "enabled": true,
      "root": "./workspace",
      "stateDir": "./wse-state",
      "defaultWaitSec": 10,
      "useScope": true
    }
  }
}
```

Full Step 1 + Step 2 bundle (including `cortico-world-peer-stream`, Cortico Core `runtime-patches/`, `evo`/`kit`/`dispatch` toolkit, and field experience notes): <https://github.com/rtmhjx/cortico-world-self-evolution>
