# Cortico Self Evolution · Step 1 + Step 2

先用六个工作区工具读文件、改代码和运行命令。需要并行执行时，把任务交给独立副事件流。需要临时工具时，用一个常驻入口 `world_operator` 挂载 World，在回执里取得对应的操作示例和经验卡。

三个包原生支持 Linux / macOS / Windows，使用 Node.js ≥ 24 和 Cortico World API 6。仓库中的 Python 工具需要 Python ≥ 3.10。三个 npm 包均采用 MIT 许可，无第三方运行时依赖。

| 步骤 | 组件 | 安装位置与用途 |
|---|---|---|
| Step 1 必装 | [`cortico-world-self-evolution@3.1.0`](./packages/cortico-world-self-evolution/) | 主实例。提供六个工具、`wse` 回滚命令和工作区图标。 |
| Step 1 可选 | [`cortico-world-peer-stream@0.2.7`](./packages/cortico-world-peer-stream/) | 副实例。接收派单、纠偏和取消指令，经 `peer_report` 回报。 |
| Step 2 可选 | [`cortico-world-dynamic-operator@0.1.1`](./packages/cortico-world-dynamic-operator/) | 需要动态工具的实例。提供一个入口和 [6 张内置经验卡](./packages/cortico-world-dynamic-operator/experience-cards/)。 |
| Step 2 可选 | [`experience-distiller`](./toolkit/experience-distiller/) | 仓库内的离线脚本。从本地调用统计生成脱敏报告。使用内置卡无需运行它。 |

## 安装前先确认权限

工作区能以宿主账户的完整权限读写真实文件并执行命令。请使用专用低权限账户或隔离环境。工作目录只指定起点。子进程继承宿主权限，只加载可信 World。`wse undo` 可恢复有前像记录的文件，Shell 命令、网络请求等外部操作需要单独处理。

`cortico-world-self-evolution` 包本身零外部运行时依赖、无内置遥测、无主动外连。通过 `workspace_run` 执行的 shell 命令与当前宿主账户具有相同的网络访问权限。

`cortico-world-self-evolution` has no external runtime dependencies, includes no built-in telemetry, and initiates no outbound connections. Shell commands run through `workspace_run` have the same network access as the current host account.

## Step 1 · 启用工作区

在主实例的 Cortico 扩展目录安装核心包。

```bash
npm install --save-exact cortico-world-self-evolution@3.1.0
```

将以下配置合并到实例配置中。先创建工作目录和独立状态目录，按实际位置调整路径。相对路径从进程工作目录解析。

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

重新加载实例后，先用 `workspace_read({"paths":["."]})` 列出文件，再用 `workspace_search` 定位内容。读取目标行后，将返回的 `N:hh|` 行锚点交给 `workspace_edit`。新建文件用 `workspace_write`。支持 13 种扩展名的语法检查，缺少对应解释器或模块时跳过。

用 `workspace_run({"script":"node --version"})` 检查执行环境。`workspace_run` 和 `workspace_search` 前台默认最多等待 10 秒（10s；`wait` 只能缩短、不能延长），超时自动转后台并返回作业 ID。用 `workspace_job` 等待结果，或等完成通知。Linux / macOS 默认使用 bash，Windows 使用 PowerShell。Linux 启用用户级 systemd 且 `useScope: true` 时，普通后台命令可跨宿主重载保活。其他平台正常关闭宿主时会取消本地后台作业。搜索和持久会话始终随宿主运行。

在 `workspace_run` 中运行 `wse changed --limit 10` 查看前像，使用 `wse diff <id>` 检查差异，确认后运行 `wse undo <id>` 恢复文件。

### 可选的独立副事件流

在副实例的扩展目录运行以下命令。

```bash
npm install --save-exact cortico-world-peer-stream@0.2.7
```

按 [副实例配置示例](./packages/cortico-world-peer-stream/deploy/config.worker.example.json) 设置回环监听、回调地址及两端密钥。只绑定回环地址。Linux / macOS 的密钥文件权限为 `0600`，Windows 使用目录继承的 ACL。需要读写文件的副实例也要安装工作区包。用 [工具链](./toolkit/README.md) 中的 `dispatch status all` 检查状态，再派单。部署模板包含 `allowSelfPatch: false` 权限设置。

## Step 2 · 按需挂载 World

在需要动态工具的实例扩展目录安装桥接包。

```bash
npm install --save-exact cortico-world-dynamic-operator@0.1.1
```

在 `worlds` 下添加 `"world-operator": {"enabled": true}`，重新加载实例，调用 `world_operator({"action":"catalog"})`。初始目录为空。按 [桥接包示例](./packages/cortico-world-dynamic-operator/README.md) 注册已安装的 API 6 World 后，再查目录，选择 ID 并按 `mount → call → unmount` 操作。单次调用可用 `exec`。

这套 **6 + 1** 配置保留六个核心工具和一个常驻算子入口。挂载期间 `system[0]` 与顶层 `tools[]` 保持不变。桥接提示词含目录索引，预算 ≤ 260 tok。匹配到的经验卡随挂载回执返回，单卡预算 ≤ 350 tok。子进程通过 JSON-RPC 2.0 通信，默认空闲 120 秒后回收。

### 数据与适用范围

- [蒸馏报告](./docs/DISTILLATION-44K-REPORT.md) 和 [汇总数据](./docs/distillation_stats.json) 覆盖 148 份缓存日志、27,102 轮、44,581 次调用，其中 765 次失败。六张卡涵盖文件编辑、命令与作业、任务委派、状态更新、浏览器与网络、操作验证。
- [架构 RFC](./docs/RFC-DYNAMIC-WORLD-OPERATOR.md) 模拟了 5 轮对话、2 次临时挂载。动态改动工具表时 Prefix KV Cache 命中率为 3.40%，固定入口时为 98.47%。实际命中率取决于服务端缓存策略。
- 演示中的 25 个固定情节离线回放比较了无卡与按需给卡。规则命中率从 12.77%（6/47）升至 100%（47/47），硬断言通过率从 8.47%（5/59）升至 100%（59/59）。这两项衡量固定规则覆盖，模型任务成功率需另行评估。回放使用演示版卡片，当前六张卡的估算值见 [索引](./packages/cortico-world-dynamic-operator/experience-cards/index.json)。

### 从自己的统计生成报告

在仓库根目录运行。将示例输入替换为本地 `evo stats` 缓存，可选传入 `--episodes` 指定派单记录。把原始日志、缓存和报告保存在公开仓库之外。

```bash
node toolkit/experience-distiller/distill_experience.mjs --cache ../data/.toolcalls-cache.json --out ../distilled
```

脚本输出 `distillation_stats.json` 和 `distillation_summary.md`。根据失败分布整理卡片，复核脱敏结果后再使用。

## 源码验证与配套资料

在各包目录用 `npm test` 测试。测试 Python 会话和派单集成需要 Python ≥ 3.10。下列全仓检查包含 Linux 工具链，请在 Linux 干净源码导出目录执行，报告写到目录外。验证脚本依次检查三包、工具链、[端到端流程](./tests/e2e-step2-equalization.test.mjs) 和全仓隐私。发布目录应排除 Git 元数据、依赖目录和临时文件。

```bash
node scripts/verify_all.mjs --report ../audit_report.json
python3 -B scripts/privacy_audit.py
```

- [Core 补丁与回滚](./runtime-patches/PATCHES.md) 涵盖长回执折叠、工具输出上限、传输完整性和截断提示。按需应用，三个 World 可直接在原版 Core 上运行。
- [工程经验](./docs/FIELD-EXPERIENCE.md) 记录传输保真、行锚点编辑、后台作业与派单的实测结果。
- [工具链](./toolkit/) 包含 `evo` 统计、`kit` 技能注册和 `dispatch` 派单。
- 原 v2.x 沙箱分支已迁移至 [cortico-world-super-agent](https://github.com/rtmhjx/cortico-world-super-agent)。

[项目主页](https://github.com/rtmhjx/cortico-world-self-evolution) · [MIT License](./LICENSE)
