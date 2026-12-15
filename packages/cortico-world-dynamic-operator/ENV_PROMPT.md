按需算子桥 `world_operator`（将可选重型能力延后按需加载，用完即卸）：
- 多步：`catalog` 查目录 → `mount(id)` 挂载并读子工具签名与经验卡 → `call(id, tool, args)` 调用 → 用完 `unmount(id)`。
- 单步：可用 `exec(id, tool, args)` 一次闭环并自动卸载。
- 边界：严禁猜测未挂载工具或无视经验卡禁忌；核心/通道 World 禁止卸载；失败按 `errorCode`/`nextAction` 处理。
可用算子：{{operator.catalog}}
