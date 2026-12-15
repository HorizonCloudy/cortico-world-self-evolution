# RFC-DYNAMIC-WORLD-OPERATOR：Self Evolution Step 2 动态挂载/卸载外部 World 临时算子架构设计

- **状态**：Architecture RFC & Phase 1 Implemented（预研定稿并已交付标准包 `cortico-world-dynamic-operator@0.1.0`）
- **基线版本**：`cortico@0.2.21`（Core 源码只读审计基线）、World API 6（参考 `cortico-world-self-evolution` / `web-reach` / `peer-stream@0.2.3`）
- **目标**：
  1. 将低频重型外部 World（如 CUA 电脑操作、全模态检索 `web-reach`、多端控制 `desktop-control` / `mobile-world` / `geo-lookup` / `linux-tools` 等）从“进程常驻”改为“按需临时挂载算子、用完立即卸载回收”；
  2. 在不牺牲强模型能力的前提下，结合 `kit` / 经验卡片（Experience Card）与最小算子表，实现面向 **DeepSeek / MiniMax / Qwen / 本地小模型** 的能力平权。

---

## 1. 核心裁决（TL;DR）

1. **值不值得做**：**值得做，且收益非常明确，但绝不能用 Cortico 现有的 `mountWorld() + reloadSystemPrefix()` 硬套。**
   - 实测多个典型外部 World 的工具 Schema + `ENV_PROMPT.md` 累计开销已达 **~12,367 tokens（~58 个工具）**，其中仅 `desktop-control`（20 个工具）就占 **3,709 tokens**，`cortico-world-self-evolution`（6 个工具）占 **1,683 tokens**，`web-reach`（3 个工具）占 **996 tokens**。对 16K–32K 有效窗口的本地/中弱模型而言，工具表 + 常驻 `SELF_IDENTITY.md`（最高 16,000 chars）会直接吃掉大半可用上下文并诱发工具选型幻觉。
2. **最大工程坑（4 大真实源码阻塞项）**：
   - **坑 1 — 同批不可见 & 死锁雷区**：`MainLoop.roundsInScope()`（`core/loop.ts:1162`）在唤醒批次入口只抓取一次 `const schemas = this.getToolSchemas()`，且 `reloadSystemPrefix()`（`core/loop.ts:1864-1882`）在 `processingBatch === true` 时会阻塞在 `safeBoundary()` 等整批结束；若工具 handler 内直接 `await core.mountWorld()`（`core/core.ts:695` 会 `await reloadSystemPrefix()`），会**100% 原地永久死锁**。
   - **坑 2 — 双重 KV Cache 前缀穿透**：现有 `collectWorldContexts()`（`core/prefix.ts:111`）按 `world.id` **字典序**拼接所有 World 的 `ENV_PROMPT`，而所有 Provider（`openai-responses-compat`、`llamacpp`、`gemini-gateway`）都将 `system` 和 `tools[]` 作为前缀校验/拼接输入（`gemini-gateway/src/native.ts:577-578` 的 `systemHash` + `toolsHash`）。每次 mount + unmount 修改 `system[0]` 与 `tools[]`，会把整段 `system`（含 `SELF_IDENTITY.md`）与之前全部对话历史的 Prefix KV Cache **连续打穿两次**。
   - **坑 3 — 同进程资源泄漏与停止窗口竞态**：部分 API 6 World 在 `stop()` 时未对在途异步调用设信号取消（如某浏览器检索 World handler 未透传 `context.signal`），或包含未注销定时器/子进程/监听端口；且 `Core.unmountWorld()`（`core/core.ts:707`）在等待 `stop()` 期间仍将实例留在 `this.worlds` 中，产生并发访问竞态与主进程资源泄漏。
   - **坑 4 — 历史工具孤儿与弱模型幻觉**：`core/loop.ts:836-860` 只修 `call_id` 配对而不检查历史工具名；动态卸载后，历史消息仍残留已移除工具的 `function_call`，不仅会触发严格校验网关 HTTP 400，还会诱导弱模型按近因上下文继续幻觉调用已卸载工具并落入 `UNKNOWN_TOOL`。
3. **清晰推荐**：
   - **Phase 1（主力落地）优先采用方案 B（无改 Core 的代理算子桥 + 独立子进程 Worker + 尾部 Tool Receipt 注入）**：零修改 `cortico@0.2.21` 核心、**保持 `system[0]` 与 `tools[]` 字节不变**、同批下一轮立即可用无需 `endsTurn`、OS 进程级彻底清理定时器/Chrome/FD、完全消除历史工具孤儿问题。
   - **Phase 2（按需引入）再实施方案 A 的最小化 Core Patch（仅 5 个文件）**：仅在必须启用原生顶层 Schema 校验（`strict: true`）或需要接入主循环 `OutputTap` / `EagerDispatch` 的重型交互 World 时启用，通过「常驻/临时段分离尾插 + 轮间边界重采样 + Lease 隔离」控制缓存回退半径。

---

## 2. 现状解剖：`cortico@0.2.21` 与 World API 6 真实耦合点

### 2.1 Cortico 核心链路耦合清单（精确文件与行号）

| 模块层面 | 源码位置（精确行号） | 真实机制与硬耦合行为 | 对动态算子的约束 |
|---|---|---|---|
| **扩展发现与加载** | `src/extensions.ts:4, 297-440`<br>`src/extensions/manifest.ts:23-27` | `loadExtensions()` 在启动期扫描 `extensions/package.json`，校验 `cortico.api === 6`（World），执行一次 `await import()`（`384` 行）。文件头明确：**“安装或卸载后需重启进程，ESM 模块不会在运行时替换”**。 | 无法在进程运行中通过 `ExtensionManager` 热导入新 npm World；且 Node ESM 模块缓存按 URL 固化，不支持原地热替换同名包。 |
| **装配与持久化配置** | `src/world.ts:206-273, 300-320, 370-583`<br>`src/bot.ts:903-943` | `WorldAssembly` 持有共享数组 `mounted: World[]`（`world.ts:208`），构造期对全部 `WorldDefinition` 预先 `def.create()`（`232` 行）。`activate()` / `deactivate()` 通过 `lifecycleQueues`（`217, 442-450`）按 `id` 串行执行，但 **强行调用 `this.persist(id, { enabled })` 写回 `config.json`**（`462, 466, 472, 485, 575-583` 行）。预建实例（`definition: null`）停用后**禁止 `activate()`**（`456-457` 行）。 | 1. 临时算子若走 `WorldAssembly.activate()`，每次开关都会修改 `config.json`，导致崩溃重启后误把临时算子当常驻拉起；<br>2. 无法动态注册运行期才发现的新 World。 |
| **Core 挂载与租约隔离** | `src/core/core.ts:50, 129-133, 508-618, 682-743` | `mountWorld(mod)`（`682-696`）先 `await mod.start(this.makeHost(mod))`，再推入 `this.worlds`，最后 `await this.loop.reloadSystemPrefix()`（`695` 行）。<br>`unmountWorld(id)`（`699-724`）先 `this.stopping.add(mod)` 并在 **`mod` 仍留在 `this.worlds` 期间**等 `withDeadline(mod.stop(), 20_000)`（`707` 行），然后置 `lease.active = false` 并移出 `this.worlds`，最后 `await this.loop.reloadSystemPrefix()`（`722` 行）。 | 1. **隐性竞态**：`mod.stop()` 最多等待 20s 期间，`mod` 仍在 `this.worlds` 中，并发触发 `bindWorlds()` 或 `onRunPhase()` 仍会访问到正在停止的实例；<br>2. **同步阻塞**：`mountWorld`/`unmountWorld` 在尾部同步 `await reloadSystemPrefix()`，如果在当前批次的工具 handler 中同步调用它，将立刻触发死锁（见 2.2）。 |
| **Tool 注册与批次快照** | `src/core/loop.ts:485-542, 1160-1163, 1277, 1448-1464`<br>`src/self-mem/src/persona.mjs:361` | `SelfMemPersona` 的 `declareSessions().tools()` 实时展开 `this.worlds.flatMap(w => w.tools())`。但 `MainLoop` 只在 `bindWorlds()`（`loop.ts:517-542`）重建 `this.toolDefs`（仅在 `bootstrap`/`handoff`/`clear`/`reloadSystemPrefix` 调用）；更关键的是 `roundsInScope()`（`1162` 行）在批次开头执行 **`const schemas = this.getToolSchemas()`**，整批所有轮次均发送同一份 `schemas`（`1277` 行）。 | 即使 `bindWorlds()` 被调用，同一批次内第 2 轮也**看不见新挂载工具**（会落入第 1461 行 `UNKNOWN_TOOL`）；现有 `ExtensionWorld` 被迫用 `barrierAfter + endsTurn: true + pushEvent('flush')` 强退当前唤醒批来绕过此限制（`src/worlds/extension-world.mjs:159-184`、`management.mjs:66-153`）。 |
| **System Prefix 组装与字典序** | `src/core/prefix.ts:107-131, 137-153`<br>`src/core/loop.ts:548-564, 1864-1907`<br>`src/persona.mjs:114-132` | `collectWorldContexts()`（`prefix.ts:111`）对所有可见 World 执行 `sorted = [...worlds].sort((a, b) => a.id.localeCompare(b.id))`。`CorePersona` 将其拼在 `[coreSegment, seed?, canvas(SELF_IDENTITY.md), extensionPrompts, ...worlds]` 末尾。`performSystemPrefixReload()`（`loop.ts:1897-1907`）调用 `session.reset([sysMsg, ...tail])`，触发 `SessionLog.reset()`（`core/session.ts:45-50`）**整盘重写 `session-main.jsonl`**。 | 1. **字典序穿透**：若新挂载 World ID 为 `cua` / `arxiv`，字典序排在常驻 `qq` / `workspace` 之前，会把后面的常驻 World 前缀一并打穿；<br>2. **高 I/O 代价**：每次挂载/卸载都会整盘 rewrite `session-main.jsonl`。 |
| **WebUI 静态假设与归属** | `src/bot.ts:604-618, 822-832, 957-961, 1152-1171`<br>`src/web/server.ts:1936-1968, 2233-2246` | `deriveSlotStorage` 注释明确“存储清单在装配期固定”；`toolSchemas.list`（`bot.ts:1155-1169`）只从 `assembly.mounted` 识别 World 工具归属，绕过 `WorldAssembly` 挂载的 World 工具在 WebUI 上会被误归为 `persona`。 | 若走 Host 挂载路线，必须同步纳入槽位或单独注册 Dynamic Slot 才不破坏 WebUI 观测与诊断。 |
| **Provider 线协议与缓存校验** | `providers/openai-responses-compat/native.ts:37-62`<br>`providers/llamacpp/native.ts:14-33`<br>`gemini-gateway/src/native.ts:564-593`<br>`gemini-gateway/src/shim.ts:551` | `ResponsesProvider` 传 `instructions` + `tools` + `prompt_cache_key: sessionId`；`LlamaCppProvider` 传 `messages[0](system)` + `body.tools`；`gemini-gateway` 会话缓存以 `systemHash` 与 `toolsHash` 为前置键，shim 将 `<available_tools>` 渲染在 prompt 头部。 | 无论 `system`还是 `tools[]` 发生增删改，大多数推理后端都会发生部分或全量 KV Cache 失效。 |

### 2.2 现有隐藏死锁路径与 `ExtensionWorld` 前车之鉴

如果一个工具 handler 在运行中直接 `await core.mountWorld(mod)` 或 `await core.unmountWorld(id)`：
```text
MainLoop.run() [loop.ts:1100 processingBatch = true]
  └─> await this.rounds() [loop.ts:1106]
        └─> runToolHandler() [loop.ts:1479]
              └─> await core.mountWorld(mod) [core.ts:682]
                    └─> await this.loop.reloadSystemPrefix() [core.ts:695]
                          └─> await this.safeBoundary() [loop.ts:1869, 1879-1882]
                                └─> 等待 releaseAtBoundary，但 releaseAtBoundary 只能在
                                    rounds() 返回后的 flushBoundaryMaintenance() [loop.ts:1133] 触发！
                                    ===> 永久死锁 (Deadlock)
```
`src/worlds/extension-world.mjs:162-167` 为规避此死锁被迫使用 `void Promise.resolve(core.loop.reloadSystemPrefix())` 非阻塞触发 + `endsTurn: true` 结束当前批，但即便如此，其 `README.md:20` 仍明确警告：**“会触发 SessionLog reset，是一次明确的会话变更，不应把此按钮用于真实会话”**。

### 2.3 参考 World API 6 实测规模与生命周期特征

基于对多类生产级 API 6 World 的只读估算（Token 估算采用与 `cortico/src/protocol/open-responses/tokens.ts:4-18` 一致的 `Math.ceil(cjk * 0.6 + other * 0.3)` 口径）：

| World 类型 / 代表包 | 工具数 | `ENV_PROMPT.md` | Tool Schema JSON | 合计常驻开销 | 运行时持有外部资源与清理实况 |
|---|---:|---:|---:|---:|---|
| `desktop-control`（多端桌面控制） | 20 | 0 tok | 12,362 B / 3,709 tok | **3,709 tok** | 桌面/多设备控制重型算子群，典型低频高噪大户 |
| `self-evolution`（Step 1 瘦身后） | 6 | 386 B / 171 tok | 5,037 B / 1,512 tok | **1,683 tok** | `pending` Set、`JobManager`/`SessionManager` 子进程；**坑**：`unmountWorld` 调 `stop()` 不传 `{ cancelAll: true }`（`world.mjs:190`） |
| `web-reach`（全模态/浏览器检索） | 3 | 234 B / 94 tok | 2,889 B / 902 tok | **996 tok** | 独立浏览器 CDP 子进程；**坑**：`tools()` handler 未监听 `context.signal`，卸载无法中止正在执行的抓取任务 |
| `geo-lookup`（地理/位置算子集） | 10 | 0 tok | 2,580 B / 995 tok | **995 tok** | 地理/位置十算子集，极适合按需挂载 |
| `audio-play` | 3 | 0 tok | 3,182 B / 955 tok | **955 tok** | 音频播放设备/进程句柄 |
| `device-link` | 4 | 673 B / 321 tok | 1,835 B / 551 tok | **872 tok** | 外部设备连接通道 |
| `stt` / `tts` | 2 / 2 | 0 / 0 tok | 2,342 / 1,968 B | **703 / 591 tok** | 语音识别/合成引擎与 HTTP 连接 |
| `peer-stream@0.2.3` | 1 | 617 B / 263 tok | 1,082 B / 387 tok | **650 tok** | 规范范例：`enqueue()` 串行 + `closeServer()` 清 `idleStallTimer`/`stallNotifyAbort`/`server.closeAllConnections()`（`world.mjs:945-959`） |
| `mobile-world` | 3 | 491 B / 222 tok | 1,120 B / 336 tok | **558 tok** | 手机通道，强事件推送，属不可卸载保护类 |
| `codex-bridge` | 3 | 0 tok | 1,408 B / 423 tok | **423 tok** | 外部编程代理桥接算子 |
| `channel-gateway` | 1 | 396 B / 179 tok | 670 B / 215 tok | **394 tok** | 主端通讯通道，强事件推送，属不可卸载保护类 |
| `linux-tools` | 2 | 0 tok | 665 B / 261 tok | **261 tok** | 典型按需算子 |

**关键量化观察**：如果把上述全部能力常驻挂载，仅 World 侧就消耗 **~12,367 tokens / 58 个工具**；如果只保留核心 4 个通道/基础 World（如 `channel-gateway` + `peer-stream` + `self-evolution` + `self-mem`），而将其他 8 个工具型 World（~8,000+ tokens / 46 个工具）托管为按需算子，常驻 `tools[]` 可立即瘦身 **>70%**。

---

## 3. 两种技术路线硬核对比（方案 A vs 方案 B）

### 3.1 方案 A：Host 热挂载 API（`POST /api/worlds/mount|unmount` + `MainLoop` 热重载）

- **架构流**：
  1. 在 `Core` / `WorldAssembly` 新增动态算子槽位池（`DynamicWorldPool`，不持久化到 `config.json`），暴露 `POST /api/worlds/mount`、`POST /api/worlds/unmount` 及内置管理工具 `world_mount` / `world_unmount`；
  2. 挂载时动态 `import()` 目标 World 并 `start(fencedHost)`；
  3. 改造 `MainLoop`：把动态 World 的 `ENV_PROMPT` 附在 `system` 最尾部（不参与字典序重排），并在轮间边界重采样 `schemas`（或用 `reloadSystemPrefix`）；
  4. 调用方在下一轮直接看到新出现的原生顶层 `ToolDef`（如 `cua_click`、`reach_search`），直接并发调用。

### 3.2 方案 B：无改 Core 的代理算子桥（`world_operator` 工具 + 独立子进程 Worker）

- **架构流**：
  1. **零修改 `cortico@0.2.21`**：注册一个轻量常驻算子桥 World `world_operator`（仅 1 个顶层 Tool Schema，约 280 tokens），在 `ENV_PROMPT` 尾部附带一份紧凑的「可用算子目录索引」（每个未挂载算子仅 1 行，约 20 tokens，总计硬控 `<= 260` tokens）。
  2. 模型需要某项外部能力（如 CUA 桌面操作、检索 `web-reach`）时，调用：
     - `world_operator({ action: "mount", id: "cua" })`（或直接 `action: "exec"` 隐式按需拉起）。
  3. `DynamicWorldManager` 在**独立子进程**（`child_process.spawn` + JSON-RPC 2.0 over `ipc`/`stdio`）中加载并启动目标 World API 6 实例。
  4. **挂载回执**保持 `system[0]` 与顶层 `tools[]` 不变。桥接工具在对话尾部以 `function_call_output` 返回三段内容，依次为 World 的 `ENV_PROMPT`、子工具参数签名与单次示例、匹配到的经验卡。
  5. **同一唤醒批次的下一轮（round+1）**，模型无需 `endsTurn` 等待新批次，立刻调用 `world_operator({ action: "call", id: "cua", tool: "cua_click", args: { x: 100, y: 200 } })` 透传到子进程执行。
  6. 用完后调用 `world_operator({ action: "unmount", id: "cua" })` 或由 **TTL 自动回收**：先调用 API 6 `stop()` 优雅收尾，超时直接 `SIGKILL` 子进程组（`-pid`）。**主会话 `system[0]` 与 `tools[]` 全程零字节变化。**

### 3.3 五维硬核对比矩阵

| 对比维度 | 方案 A：Host 热挂载 API | 方案 B：代理算子桥（独立子进程） | 胜出与工程判据 |
|---|---|---|---|
| **1. Prompt KV Cache 命中率** | **差（甚至灾难性）**。<br>• 若不改 `prefix.ts:111` 字典序：每次挂载按字母序插入中间，打穿其后所有常驻 World 与全部历史对话缓存；<br>• 即使修复为尾插 `system` 尾段，**顶层 `tools[]` 仍会变化**：在 llama.cpp/Qwen/DeepSeek Jinja 模板（tools 通常置前）与 `gemini-gateway`（`toolsHash` 校验，`native.ts:578`）下，**只要挂载/卸载一次，整段 `system`（含 16KB `SELF_IDENTITY.md`）+ 全部历史消息 KV Cache 在 mount 和 unmount 时各失效 1 次（双倍惩罚）**。 | **极优（~100% 前缀复用）**。<br>• `system[0]` 与 `tools[]` 全程零字节修改；<br>• `ENV_PROMPT` + 工具签名 + 经验卡放在最新 `tool_result` 尾部，**前面已缓存的 `system` + 全部历史消息 100% 命中 Prefix Cache**，仅需为新回执做增量 Prefill（通常 200–600 tokens）。 | **方案 B 压倒性胜出**（尤其是 1–3 轮短平快算子与本地 llama.cpp 场景） |
| **2. 冷启动与回合延迟** | • 同进程 `import()` + `start()` 约 **30–150ms**（但带外部浏览器如 CUA/web-reach 仍需 1–3s）；<br>• **若不改 `loop.ts:1162`**：必须 `endsTurn` 结束本批等下批重唤醒，额外损失 **1 次完整 LLM 往返 + debounce 延迟（1–4s）**。 | • 拉起子进程 Node + ESM import 约 **80–250ms**（外加 World `start()`）；<br>• **同一唤醒批次第 2 轮立即可调**，省去整批重唤醒；<br>• 可用「短 TTL 缓释（如 90–120s）+ 常驻预热空壳」把连续调用冷启动压到 <5ms。 | **方案 B 综合端到端更稳**；方案 A 需改 `loop.ts` 才能做到同批可见 |
| **3. Tool Schema 变更对已有历史的影响（Orphan 问题）** | **存在真实风险**。<br>1. `core/loop.ts:836-860` 只修 `call_id` 配对，不检查历史工具名；卸载后历史中仍留存 `cua_click` 的 `function_call`；<br>2. **上游 400 风险**：Anthropic Messages / 部分严格校验网关会因历史出现未在 `tools[]` 声明的函数名直接拒绝请求；<br>3. **弱模型幻觉**：DeepSeek/Qwen 看到上下文最近刚成功调用过 `cua_click`，极易忽略其已从 `tools` 列表消失而强行续调，触发 `UNKNOWN_TOOL` 浪费轮次。 | **零风险（免疫）**。<br>顶层 `tools[]` 永远只有固定的 `world_operator`；历史中所有调用记录名均为 `world_operator`。即使算子已卸载，历史上也不会出现“未声明的工具名”，仅当模型明确再次误调 `world_operator(call, cua)` 时由桥接器返回结构化 `ERR_WORLD_NOT_MOUNTED (nextAction: Mount first...)` 引导自动恢复或放弃。 | **方案 B 彻底根除该类 Bug** |
| **4. 异步事件 / Timer / 子进程清理** | **风险极高**。<br>• 同进程运行，World 内部的 `setInterval`、未 `unref()` 的 socket、未监听 `signal` 的长耗时 handler 在 `stop()` 超时后变成主进程僵尸泄漏；<br>• `Core.unmountWorld` (`core.ts:707`) 在 `stop()` 20s 期间仍把实例留在 `this.worlds`，存在窗口期竞态。 | **OS 级硬隔离与兜底回收**。<br>• 子进程承载外部算子，卸载先发送 IPC `stop`（宽限 1.5–4s）并立刻作废租约；<br>• 超时直接 `process.kill(-pid, 'SIGKILL')` 杀进程组，内核 100% 回收内存、FD、定时器、浏览器子进程；<br>• 若需事件推送（如任务完成），仅在挂载期内经 IPC 转发并受 `leaseId` 严格围栏拦截。 | **方案 B 工程鲁棒性碾压** |
| **5. 对中弱模型上下文瘦身与调用准确率** | • 卸载时彻底清零 Schema 占用的 token（优于方案 B 的 桥接壳），且参数直接走原生顶层 JSON Schema（有结构化约束/EagerDispatch/OutputTap）。<br>• **但每次开关会触发缓存抖动**，且难以随工具定义按需注入动态防坑提示而不污染全局 `system`。 | • 永久将 5–10 个低频 World 压缩为 **1 个工具 + 紧凑目录索引（<=260 tok）**，上下文净减 **4,000–10,000+ tok**；<br>• **mount 返回即注入 Experience Card**，把强模型沉淀的“前置防坑指南 + 1-shot 正确入参模板”贴在最近一轮位置（Recency Bias 黄金注意力区），弱模型一次调用成功率显著提升。 | **各有侧重**：极简/高频桥接用 **B**；复杂多参数且高频多轮交互的专用算子可在 Phase 2 评估 **A** |

### 3.4 明确判据：何时必须用方案 A，何时必须用方案 B？

- **不适合临时卸载的 World（必须列入不可卸载保护白名单）**：
  - 强事件驱动双向通道：`channel-gateway`、`qq`、`mobile-world`、`peer-stream`（卸载即丢消息/断监听）；
  - 核心宿主自我设施：`workspace`（`self-evolution`）、`self-mem`、`world-operator` 本身。
- **方案 B（代理算子桥）最佳适用面（覆盖 ~90% 的临时算子需求）**：
  - CUA 桌面操作、浏览器抓取（`web-reach`）、本地设备控制（`linux-tools`、`desktop-control` 设备子集）、地理/外部查询（`geo-lookup`）、一次性脚本/MCP 算子封装、实验性第三方插件。
- **方案 A（Host 热挂载）仅适用于**：
  - 长周期（持续 15–30 轮以上）的沉浸式模态切换，且依赖 Cortico 原生 `OutputTap` 流式外部化、`EagerDispatch` 提前执行或 Provider 原生 `strict: true` Schema 强制解码（例如某些小模型在嵌套 `args: object` 下 JSON 合法率显著下降时）。

---

## 4. 推荐落地方案与分阶段实施路径

### 4.1 总体路线：先 B 后 A（渐进演化）

- **Phase 1（已落地开源标准包 `cortico-world-dynamic-operator`，零改 `cortico@0.2.21`）**：
  1. 向主循环注册唯一常驻算子工具 `world_operator`（支持 `catalog` / `mount` / `call` / `exec` / `unmount` / `status`）；
  2. 内部由 `DynamicWorldManager` 管理注册表、核心白名单、引用计数 + TTL 自动回收、并发单飞锁、API 6 子进程沙箱隔离与回调围栏；
  3. 挂载回执采用 **三段式紧凑协议**：`[World ENV_PROMPT]` + `[Sub-Tools & 1-Shot Example]` + `[Experience Card]`；
  4. 提供单次闭环便捷动作 `action: "exec"`（自动 `mount -> call -> 若引用计数为 0 则立即卸载`），对单步检索/设备读取做到 **1 次工具往返零残留**。
- **Phase 2（仅当需要原生 `ToolDef` 或 `OutputTap` 时实施的最小化 Core Patch）**：
  为 `cortico` 增加原生 Dynamic Lease Mount 能力（见下节精确 Patch 清单），与 Phase 1 的 `DynamicWorldManager` 共用状态机内核，仅将注入通道从 `world_operator` 切换为 `MainLoop` 轮间热重载。

### 4.2 Phase 2 最小改动 Patch 清单（精确到 `cortico/src/*` 文件）

如果后续确需实施方案 A，经源码审计确认**仅需改动以下 5 个核心文件**（无需改动 `extensions.ts`、`bot.ts` 主装配骨架或 Provider 适配器）：

1. **`cortico/src/core/prefix.ts`（打破全局字典序，保护前半段 KV Cache）**
   - 改动点：`collectWorldContexts()`（`107-131` 行）与 `AssembleSystemDeps`（`18-25` 行）。
   - 改法：增加 `ephemeralWorldIds?: ReadonlySet<string>` 或 `sortMode`。先对**常驻 World** 按 `id.localeCompare()` 排序收集；再将**动态临时 World** 按挂载时间/序号追加到列表**最末尾**，保证挂载临时算子时 `core + SELF_IDENTITY.md + 所有常驻 World` 前缀字节 100% 不变。
2. **`cortico/src/core/core.ts`（修复 `unmountWorld` 竞态、增加 Lease 与隔离卸载）**
   - 改动点：`mountWorld`（`682-696`）、`unmountWorld`（`699-724`）、`makeHost`（`508-618`）。
   - 改法：
     - 引入 `mountOptions?: { ephemeral?: boolean; ttlMs?: number; protected?: boolean; syncReload?: boolean }`；
     - **修竞态**：`unmountWorld` 在调用 `mod.stop()` **之前**先将 `lease.active = false` 并移出可见/可用工具集合，再限时等待 `mod.stop()`，消除 20s 停止窗口期内仍被 `bindWorlds`/`onRunPhase` 访问的问题；
     - **消死锁**：新增 `schedulePrefixReload()`，当工具执行期内触发挂载时仅标记轮间脏位，不阻塞 `await reloadSystemPrefix()`。
3. **`cortico/src/core/loop.ts`（轮间边界安全重采样 `toolDefs`/`schemas` 与动态段更新）**
   - 改动点：`roundsInScope()`（`1160-1285`）、`modulePrefixDrift()`（`602-614`）。
   - 改法：
     - 在 `roundsInScope` 的 `for (let round = 1; ; round++)` 顶部（`1172` 行后），检查 `toolDirty` 或 `modulePrefixDrift().length > 0`：若存在安全变更，重运行 `this.bindWorlds()` 并刷新本轮局部变量 `schemas = this.getToolSchemas()`，无需等待整个 batch 结束、也无需整盘 `SessionLog.reset()`；
     - **KV Cache 友好变体**：支持将临时 World 的 `ENV_PROMPT` 作为合成 `developer`/`user` 帧或 `outboundMessages` 尾部临时段发送，而非修改 `session.records[0]`。
4. **`cortico/src/world.ts`（非持久化动态槽位 + 保护白名单）**
   - 改动点：`WorldAssembly`（`206-605`）。
   - 改法：新增 `registerDynamicDefinition()` / `mountEphemeral(id, opts)` / `unmountEphemeral(id)`，绕开 `this.persist(id, { enabled })`（`462, 485` 行）不写 `config.json`；内置 `protectedWorlds: Set<string>` 拒绝卸载核心 World；复用 `lifecycleQueues` 保障串行幂等。
5. **`cortico/src/web/server.ts`（暴露运维热挂载端点）**
   - 改动点：`worldActivation` 附近（`1936-1968` 行）。
   - 改法：新增 `POST /api/worlds/mount` 与 `POST /api/worlds/unmount`（与 `GET /api/worlds/dynamic`），透传 `ttlMs` / `leaseOwner` 并校验保护白名单（白名单拒绝返回 HTTP `409 Conflict`）。

---

## 5. 安全与生命周期契约（Core Invariants）

以下契约在 Phase 1（方案 B）与 Phase 2（方案 A）中均必须强制执行，并已全部在 `packages/cortico-world-dynamic-operator/` 中编码实现与单测验证：

### 5.1 不可卸载核心白名单（Anti-Self-Bricking Guard）
- 禁止卸载集合分为两层：
  1. **系统硬白名单**：宿主注入的 `protectedIds`（如 `workspace`、`self-mem`、`channel-gateway`、`qq`、`mobile-world`、`peer-stream`、`world-operator`、`dynamic-operator`）；
  2. **定义级标记**：World 注册时声明 `protected: true`（如主通信通道）。
- 任何来自模型的 `unmount` 请求、WebUI 操作或 **TTL 超时扫描**命中白名单时，一律拒绝/跳过，返回显式错误码 `ERR_PROTECTED_WORLD`（HTTP `409`），**绝不允许 Agent 把自己的输入输出通道或算子桥本身卸载掉**。

### 5.2 引用计数 + TTL 双重回收状态机
```text
              mount(id, ttlMs)
[UNMOUNTED] ─────────────────────> [MOUNTING] (创建 fenced host -> start() 限时)
     ^                                  │
     │ start() 失败/超时回滚            │ 成功 (refCount = 1, deadline = now + ttlMs)
     ├──────────────────────────────────┤
     │                                  v
     │                            [MOUNTED] <── mount() 幂等复用: refCount++, 延长 deadline
     │                                  │       callTool() 活跃期间: activeCalls++, 延后 TTL
     │     unmount(id) 且 refCount==0   │
     │     或 TTL 到期且 activeCalls==0 │
     │                                  v
     └─────────────────────────── [UNMOUNTING] (立即吊销 lease + 移除 tools + 排空/中止在途调用
                                                -> withDeadline(stop()) -> 强制清理定时器/子进程)
```
- **防忘记卸载**：LLM 经常在多步推理后直接回复用户而忘记显式调用 `unmount`。因此每次 `mount` 必须带默认 `ttlMs`（建议工具类 120s–300s，浏览器类 300s），每次 `callTool` 成功自动续期（滑动窗口），一旦空闲超过 `ttlMs` 自动触发清理。
- **防误杀在途调用**：TTL 到期瞬间若 `activeCalls > 0`，管理器标记 `pendingTtlUnmount = true` 暂缓销毁，待最后一笔在途调用结束后立即触发 `ttl-drained` 卸载；而显式调用 `unmount()` 时则立即将状态置为 `unmounting`（拒绝新 `callTool` 并立即吊销回调租约），等待在途调用排空或超过 `drainTimeoutMs` 后再强制中止并执行 `stop()`。

### 5.3 并发挂载幂等锁与重入竞态防护
- 每个 `worldId` 维护一条单飞队列（借鉴 `WorldAssembly.queued()` `world.ts:442-450`）与 `inFlightMountBursts` 复用表：
  - **并发 `mount(id)` + `mount(id)`**：合并到同一 `start()` 执行，**绝不启动两个实例或重复绑定端口**，最终 `refCount = 2`；
  - **挂载途中收到 `unmount(id)`**：排队等待当前 `mount` 状态落定后立即进入 `unmount`，彻底杜绝“A 刚挂载成功就被 B 漏掉未停止的僵尸实例”；
  - **异常 `start()` 回滚**：`start()` 抛错或超时时，立即置 `lease.active = false`、尝试调用补偿 `stop()`（防半启动泄漏如端口已监听但后续初始化抛错）、清除状态与定时器并原样抛出错误，保证下次 `mount(id)` 可干净重试；
  - **异常 `stop()` 强收尾**：`stop()` 抛错或超时，依然强制将其移出 `mounted` 表、从 `activeTools` 与 `systemPrefixSection` 摘除、吊销租约、并在返回结果中附带 `stopError` 告警，防止“坏掉的 World 卡死在工具表里永远卸不掉”。

### 5.4 未完结异步回调与子进程清理（Fenced Lease）
- 参考并加固 `cortico/src/core/core.ts:508-522` 的 `moduleHostLeases` 模式：
  - 每次 `mount` 生成单调递增的 `generation` 与独立 `{ active: true, leaseId }` 租约，以及绑定的 `AbortController`；
  - **关键加固**：在进入 `stop()` **之前**就将 `lease.active = false` 并 `abortController.abort('WORLD_UNMOUNTING')`，不再像 `core.ts:707` 那样等到 `stop()` 返回后才吊销租约；
  - World 内部遗留定时器、`fetch` 回调或子进程 stdout 事件在卸载后触发 `host.pushEvent()` / `host.reportUsage()` 时，Host 门面直接拦截丢弃并计数（`interceptedCallbacks`），不污染总线与用量账本；
  - 在独立子进程模式（方案 B）下，`stop()` 超时后立即对 `-pid`（detached process group）发送 `SIGKILL`，确保下游浏览器/Python/ffmpeg 等孙子进程一并回收。

---

## 6. 面向弱模型平权的联动设计（Dynamic Operator + Experience Card / Kit）

针对社区开发者在部署 **DeepSeek / MiniMax / Qwen / 本地小模型（如 14B–32B GGUF）** 时面临的“低成本/小上下文下工具准确率骤降”难题，动态按需挂载架构恰好补上了 Step 1（热/冷分层）之后的最后一块拼图：

### 6.1 为什么小模型在“常驻全工具”下必败？
1. **工具表注意力稀释（Tool Distraction）**：当 `tools[]` 从 12 个膨胀到 58 个（含大量相似命名工具如 `reach_read` / `mem_read` / `workspace_read`），小模型极易张冠李戴或遗漏必填参数；
2. **远距离遗忘（Lost in the Middle）**：若把所有 World 的操作防坑指南全堆进常驻 `system[0]`（在 16KB `SELF_IDENTITY.md` 上下夹击下），弱模型在多轮对话后几乎完全不遵守冷门工具的隐藏约束（例如严禁连接宿主机保留调试端口、`workspace_edit` 优先用锚点等）；
3. **上下文预算挤兑**：本地小模型（如 llama.cpp 16K/32K 窗口）常驻 12K tokens World 描述后，几轮工具回执就触发频繁 `handoff`。

### 6.2 「最小精确算子 + 精选经验卡片（Experience Card）」三层平权架构

| 层级 | 注入时机 | Token 预算 | 对中弱模型的作用 |
|---|---|---|---|
| **L0 常驻壳层** | 进程启动即常驻 | 仅 **1 个代理工具（`world_operator`）** + **紧凑目录索引（`ENV_PROMPT.md <= 260 tok`）** | 替代 ~9,500 tokens 的低频常驻工具表；索引只含 `id + 能力摘要`，让弱模型只需做一次“多选一分类”。 |
| **L1 动态算子 + Kit 经验卡** | 仅在 `mount(id)` 成功时注入对话尾部（方案 B）或 `system` 尾段（方案 A） | 卡片本身 **<= 350 tok / 卡**，三段式总回执受 `maxReceiptChars` 预算硬约束，**用完随卸载立刻脱离活跃注意力焦点** | **强模型经验平权核心载体**：由强模型在 44,581 次真实工具调用遥测中蒸馏验证过的 **Experience Card（经验卡）**，随算子挂载按需下发。 |
| **L2 冷门错误速查** | 仅当工具报错特定 `errorCode` 时按错误码按需吐出 `nextAction` 修复配方 | **0 tok（零常驻）**，出错时 ~60 tok | 如 `cortico-world-self-evolution/skills/workspace/SKILL.md` §4 的错误码映射表，由桥接层拦截已知错误码并附带 `nextAction` 提示，避免弱模型原地死循环重试错误参数。 |

### 6.3 Experience Card（经验卡）标准结构（强模型经验向弱模型无损传递）

每张经验卡预算为 **≤ 350 tokens**。卡片分为四块，另附 `preFlightChecks` 与 `errorHints`。
1. **`whenToUse / antiPatterns`**（负面清单）：明确“**什么绝对不要做**”（例：*“严禁连接宿主机保留调试端口；严禁猜 `oldString` 行号；严禁对无缓冲后台任务循环 `tail`”*）。
2. **`goldenRecipe`**（1 条强模型验证过的最小闭环调用序列）：直接给出 JSON 参数骨架（1-shot），极大降低 Qwen / DeepSeek / 本地模型的 JSON Schema 幻觉率。
3. **`preFlightChecks`**（前置防坑点）：如 *“先 `list` 取最新 `revision`；编辑前先带行范围读取 `N:hh|` 锚点”*。
4. **`exitRule`**（卸载纪律）：*“拿到最终结果后立即调用 `unmount`，不要长时间占用浏览器/算子句柄”*。

**关键机理**：因为方案 B 把 Experience Card 放在 `mount` 刚返回的 `tool_result` 中（即**紧贴下一步模型推理前的最新位置**），利用 LLM 的 **Recency Bias（近因注意力优势）**，32B 级本地模型也能以极高的首轮命中率严格遵守强模型沉淀的操作规范；且任务完成后一经 `unmount`，下次会话或后续无关轮次不再背负这些领域约束。

---

## 7. 基准验证与工程实证指标

在 `packages/cortico-world-dynamic-operator/`（Node 24 ESM，零第三方依赖）与 `docs/distillation_stats.json` 中完成了全链路架构与数据验证：

1. **核心状态机（`DynamicWorldManager`）**：
   - `register(factory)` / `mount(id, opts)` / `unmount(id, opts)` / `listMounted()` / `callTool(name, args)` / `invokeOnce(worldId, toolName, args)`；
   - **引用计数 + TTL 自动清理 + 在途调用安全排空**；
   - **不可卸载核心保护白名单**（拒绝显式卸载与 TTL 淘汰）+ **工具名/保留帧（`external_event_frame`）冲突拦截**；
   - **Per-World 串行幂等锁**：并发 `mount` 复用单次 `start()`；挂载途中请求 `unmount` 排队并确保状态闭环；
   - **Fenced `WorldHost` 回调拦截**：卸载后迟到的 `pushEvent()` / `reportUsage()` / `timer` 回调被围栏拦截并统计，零污染核心状态；
   - **异常回滚**：`start()` 抛错/超时自动补偿清理并回滚槽位；`stop()` 抛错/超时强制摘除工具与前缀并暴露结构化错误。
2. **KV Cache 前缀命中率模拟**：
   - 在 `tools[]` 前置线协议与前缀哈希校验模型下对比测试（5 轮对话 + 2 次临时算子挂载）：
     - **方案 A（含尾插优化）**：因修改顶层 `tools[]` 导致每次挂载/卸载穿透全部系统前缀与历史缓存，全报文 Prefix 命中率跌至 **3.40%**（**2,181 个前缀 token 失效**）；
     - **方案 B（代理算子桥）**：`system[0]` 与 `tools[]` 全程零字节变更，全报文 Prefix 命中率达 **98.47%**（**失效前缀 token 为 0**）。
3. **子进程沙箱隔离验证（`subprocess-host.mjs` / `subprocess-worker.mjs`）**：
   - 支持 `ipc` 与 `stdio` 双通道 JSON-RPC 2.0；即使目标 API 6 World 遗漏清理定时器、生成孙子进程且 `stop()` 永久挂起，宿主也能在 `stopGraceMs` 后通过 `process.kill(-pid, 'SIGKILL')` 彻底回收进程组，残留孤儿数为 **0**。
4. **44,581 次真实工具调用经验蒸馏（`toolkit/experience-distiller/distill_experience.mjs`）**：
   - 对 148 份缓存运行日志（`44,581` 次工具调用、`27,102` 轮次、`32` 个跨流派单任务）聚合蒸馏出 6 张实证驱动的 `<= 350 tok` 开源 Experience Cards，并内置多层隐私脱敏门禁与零泄露审计。
