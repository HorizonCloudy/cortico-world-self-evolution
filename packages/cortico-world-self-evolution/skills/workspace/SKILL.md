---
name: workspace
description: Self Evolution (wse) 按需冷手册：行哈希锚与范围读、workspace_job until 速查、wse 前像回滚 CLI 配方及 WORKSPACE_* 错误码表。
---

# Self Evolution (wse) 按需参考手册

> 仅在遇到报错、需要回滚或查阅配方时按需读取，无需在每轮开头预读。

## 1. 行哈希锚与范围读速查
- **范围语法**：`paths: ["a.mjs:120-220", "a.mjs:300-", "app.log:-80", "a.mjs#SymbolName"]`
  - 单文件默认 12 KB；显式范围上限 40 KB；多路径批量上限 `min(32 KB, 8 KB + 6 KB * N)`。
  - 未带范围且超预算时返回头部锚点行 + 其余大纲；按提示用 `:start-` 或 `#symbol` 续读。
- **锚点编辑（`workspace_edit`）**：
  - 替换单行/区间：`{ at: "120:a3-134:9f", new: "..." }`（支持在 ±50 行内按唯一哈希自动重定位）
  - 行后插入：`{ at: "88:1c+", new: "..." }`
  - 删除行：`{ at: "120:a3-134:9f", new: "" }`
  - 文本兜底：`{ old: "...", new: "..." }`（容忍行尾空白与整体缩进偏移）

## 2. 后台作业与 `until` 速查
- **单次等待**：`workspace_job { action: "wait", id: "<id>", wait: 120, until: "READY port=\\d+" }`
  - `wait` 单位为秒，默认 `120`，上限 `600`。
  - `until` 匹配新输出行即刻返回；限制长度 ≤ 256 字符、单行扫描 ≤ 4096 字符、拒绝嵌套量词以防 ReDoS。
- **其余动作**：`tail`（默认 80 行）、`cancel`（强杀进程树与 systemd scope）、`list`。
- **多步巡检（`workspace_run.steps`）**：前步失败后后续步骤恒定继续，每步独立回报 `exit` 并按预算水填输出。

## 3. 前像日志与 `wse` 回滚 CLI
每次 `workspace_write` / `workspace_edit` 覆盖前自动把原文件内容存入 `<stateDir>/preimage/`（关键配置/服务文件会在回执打印 `id`）：
```bash
wse changed [--limit 20]          # 列出最近文件变更与 preimage id
wse diff <path-or-id>             # 对比 preimage 与当前磁盘文件（unified diff）
wse undo <path-or-id>             # 原子恢复到变更前状态（同时记录可逆 undo 日志）
# 可传 --state-dir <dir> 或设置 WSE_STATE_DIR
```

## 4. `WORKSPACE_*` 错误码 → 下一步
| 错误码 | 含义 | 下一步 |
|---|---|---|
| `WORKSPACE_TRANSPORT_RESYNCED` | 传输流发生前缀重同步 | 重新确认文件片段后重发 `workspace_write`/`workspace_edit` |
| `WORKSPACE_EDIT_NOT_FOUND` | `old` 未精确命中（若 `score>=0.9` 疑似传输损毁） | 缩小编辑范围、按报错回显片段重发，或改用 `at` 锚点 |
| `WORKSPACE_EDIT_ANCHOR_MISMATCH` | 锚点失配（超出 ±50 行或内容已改） | 用报错附带的最新 `N:hh|` 片段或重读目标区间 |
| `WORKSPACE_EDIT_ANCHOR_AMBIGUOUS` | ±50 行内有多个相同行哈希 | `workspace_read` 取最新行号后重试 |
| `WORKSPACE_EDIT_AMBIGUOUS` | `old` 命中多处 | 补充上下文行，或改用 `at` 锚点 |
| `WORKSPACE_EDIT_OVERLAP` | 同一批 `edits` 区间重叠 | 合并重叠条目后重发 |
| `WORKSPACE_CONFLICT` | 文件并发修改（`size:mtimeNs:ino` 失配） | 重读文件后重试 |
| `WORKSPACE_NOT_FOUND` / `WORKSPACE_SYMBOL_NOT_FOUND` | 路径或 `#symbol` 不存在 | 用 `workspace_search` 查路径或直接读文件大纲 |
| `WORKSPACE_BINARY_FILE` | 含 NUL 字节的二进制文件 | 改用 `workspace_run`（如 `hexdump`/`xxd`/`python3`）检查 |
| `WORKSPACE_JOB_NOT_FOUND` / `WORKSPACE_JOB_INVALID_UNTIL` | 作业 ID 不存在或 `until` 正则不合法/ReDoS | 用 `workspace_job { action: "list" }` 核对 ID，或简化正则 |
| `WORKSPACE_CWD_NOT_FOUND` | `cwd` 目录不存在 | 修正 `cwd` 后重跑 |
