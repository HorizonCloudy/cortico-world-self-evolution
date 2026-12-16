# 自我进化 · 反向汇报（cortico-world-peer-stream v0.2.7）

> 零外部依赖的 Cortico World API 6 独立副事件流回环桥：让主脑通过 `127.0.0.1` 向独立 Worker 事件流派单（`dispatch`）、插话纠偏（`steer`）与取消（`cancel`），并经 `peer_report` 结构化回报进度。
>
> Zero-dependency Cortico World API 6 loopback bridge for delegating work from a main brain to independent worker event streams.

原生支持 Linux / macOS / Windows，使用 Node.js ≥ 24，无第三方运行时依赖。配套工作区 `cortico-world-self-evolution@3.1.0` 在 Linux 启用用户级 systemd 时可让普通后台命令跨重载保活。Windows / macOS 后台作业随宿主进程运行。

## 组件关系 / Works With

单实例无需启用本包。需要独立副事件流时，在副实例安装并启用。未配置入站令牌时，首次启动会生成 `<dataDir>/peer-stream.token`（Linux / macOS 使用 0600，Windows 继承目录 ACL），后续启动复用该文件。主脑可用 `peer-cli status --token-file <dataDir>/peer-stream.token` 查询状态。

- **搭配工作区 World（按需组合）**：副脑通常同时挂载 [`cortico-world-self-evolution`](https://www.npmjs.com/package/cortico-world-self-evolution)（全权限顺手版）或 [`cortico-world-super-agent`](https://www.npmjs.com/package/cortico-world-super-agent)（沙箱版）来实际读写与执行任务；主脑无需安装本包，直接通过内置 `peer-cli` 或仓库中的 `toolkit/bin/dispatch` 向副脑派单。
- **配套 Core 补丁（可选）**：[`deploy/allow-self-patch.patch`](https://github.com/rtmhjx/cortico-world-self-evolution/tree/main/packages/cortico-world-peer-stream/deploy) 用于在副脑剥离 `self_memory_patch` 权限；主脑侧可选应用仓库 [`runtime-patches/`](https://github.com/rtmhjx/cortico-world-self-evolution/tree/main/runtime-patches)。
- Step 2 可选安装 `cortico-world-dynamic-operator@0.1.1`，通过 `world_operator` 按需加载 World。包内含 6 张经验卡，仓库另附 `toolkit/experience-distiller/`。

## Highlights

- **Loopback-only HTTP control plane** (`127.0.0.1` / `::1` / `localhost` strictly enforced) for `dispatch`, `steer`, `cancel`, and `status`.
- **4-tuple commit fence** (`assignmentRev`, `epoch`, `hop`, `reportSeq`) blocking stale or out-of-order `peer_report` callbacks across hops and redispatches.
- **Static `ENV_PROMPT.md` for KV Prefix Cache preservation**: dynamic task/hop/epoch gauges are injected only in transient tail frames (`<!-- gauge: ... -->`).
- **`allowSelfPatch: false` worker gate** and `{ soft: 24, hard: 30 }` round cap templates under `deploy/`.
- **Bundled `peer-cli`** for dispatching, steering, cancelling, waiting, and compact status inspection.

## Install

```bash
npm install --save-exact cortico-world-peer-stream@0.2.7
```

Full documentation and deployment templates: <https://github.com/rtmhjx/cortico-world-self-evolution>
