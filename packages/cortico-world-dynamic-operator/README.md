# 自我进化 · 经验包（cortico-world-dynamic-operator v0.1.1）

Step 2 的可选算子桥。Cortico 只需常驻一个 `world_operator` 工具。需要外部 World 时，桥接包启动子进程，把用法、子工具签名和对应经验卡放进挂载回执。使用结束后可主动卸载，默认空闲 120 秒后自动回收。

## 安装

原生支持 Linux / macOS / Windows，使用 Node.js ≥ 24 和 Cortico World API 6。在各实例的扩展目录运行对应命令。已有 Step 1 的用户可直接安装 Step 2。

```bash
# Step 1 主实例必装，提供六个工作区工具和 wse
npm install --save-exact cortico-world-self-evolution@3.1.0

# Step 1 可选，仅在需要独立副事件流的副实例安装
npm install --save-exact cortico-world-peer-stream@0.2.7

# Step 2 可选，在需要按需挂载的实例安装
npm install --save-exact cortico-world-dynamic-operator@0.1.1
```

卸载时先调用 World 的 `stop()`，再清理进程树。Linux / macOS 使用进程组，Windows 使用 `taskkill /T /F`。配套工作区的普通后台命令在 Linux 启用用户级 systemd 后可跨重载保活。Windows / macOS 后台作业随宿主进程运行。

## 本地试用

在安装了桥接包的目录把示例保存为 `demo.mjs`，执行 `node demo.mjs`。这个例子用内存里的示例 World 返回固定文本，验证目录、单次调用和自动卸载。

```js
import { createWorld } from 'cortico-world-dynamic-operator'

const world = createWorld(null, {
  enabled: true,
  registry: [{
    id: 'workspace-edit',
    label: 'Edit demo',
    create: () => ({
      id: 'workspace-edit',
      async start() {},
      async stop() {},
      tools: () => [{
        name: 'demo_read',
        description: 'Read the example line',
        parameters: { type: 'object', properties: {} },
        handler: async () => 'Hello'
      }]
    })
  }]
})
await world.start()
try {
  const [op] = world.tools()
  for (const params of [
    { action: 'catalog' },
    { action: 'exec', id: 'workspace-edit', tool: 'demo_read' },
    { action: 'status' }
  ]) {
    const result = JSON.parse(await op.handler(params))
    if (!result.ok) throw new Error(JSON.stringify(result))
    console.log(result)
  }
} finally {
  await world.stop()
}
```

目录中的 `hasExperienceCard` 应为 `true`，执行结果包含 `Hello`，最后 `mounted` 为空。

## 接入 Cortico

将以下示例合并到实例配置中。把 `modulePath` 换成已安装、可信的 API 6 World 入口，`id` 和 `toolNames` 应与该模块一致。示例中的浏览器模块由使用者提供。子进程通过 JSON-RPC 2.0 通信，具有宿主账户的权限。

```json
{
  "worlds": {
    "world-operator": {
      "enabled": true,
      "transport": "ipc",
      "defaultTtlMs": 120000,
      "registry": [
        {
          "id": "browser-and-network",
          "modulePath": "./worlds/browser-and-network/src/world.mjs",
          "toolNames": ["session_status"]
        }
      ]
    }
  }
}
```

内联路径相对于实例目录，缺省时依次使用仓库根目录和进程工作目录。也可以通过 `registryPath` 指向 [独立注册表](./examples/registry.example.json)，其中的模块与卡片路径相对于注册表文件。重新加载配置后，将下表中的参数交给 `world_operator`。

| 操作 | 示例参数 | 检查结果 |
|---|---|---|
| 查看目录 | `{"action":"catalog"}` | 检查 ID、挂载状态和卡片匹配 |
| 挂载 | `{"action":"mount","id":"browser-and-network"}` | 查看环境提示、子工具示例和经验卡 |
| 调用 | `{"action":"call","id":"browser-and-network","tool":"session_status","args":{}}` | 检查返回值并续期 |
| 卸载 | `{"action":"unmount","id":"browser-and-network"}` | 引用计数归零后回收 |
| 查看状态 | `{"action":"status"}` | 查看挂载列表和统计 |
| 单次执行 | `{"action":"exec","id":"browser-and-network","tool":"session_status"}` | 一次完成挂载、调用和释放 |

## 经验卡与前缀缓存

包内 [6 张经验卡](./experience-cards/index.json) 来源于 44,581 次工具调用、27,102 轮记录。每张卡估算 ≤ 350 tok。默认按 World ID 匹配，也可以指定 `experienceCardPath`，或在 `experienceCardsDir` 中提供 [自定义卡片](./examples/experience-cards/)。卡片只提供操作建议，外部工具由注册模块提供。

六个核心工具加一个常驻入口，挂载和卸载时保持 `system[0]` 与 `tools[]` 字节不变。含目录的环境提示预算 ≤ 260 tok。[RFC 模拟](https://github.com/rtmhjx/cortico-world-self-evolution/blob/main/docs/RFC-DYNAMIC-WORLD-OPERATOR.md) 在 5 轮对话、2 次临时挂载下得到的前缀命中率为 3.40%（修改工具表）和 98.47%（固定入口）。

如需整理自己的调用统计，请从[源码仓库](https://github.com/rtmhjx/cortico-world-self-evolution) 根目录运行可选的 `experience-distiller`。它生成汇总数据和报告。

```bash
node toolkit/experience-distiller/distill_experience.mjs --cache ../data/.toolcalls-cache.json --out ../distilled
```

## 源码验证

在仓库的 `packages/cortico-world-dynamic-operator/` 目录执行。

```bash
npm run describe:check
npm test
npm pack --dry-run
```

[MIT License](./LICENSE)
