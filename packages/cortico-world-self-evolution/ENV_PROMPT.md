「自我进化」（workspace）：以宿主账户全权限读写本机文件、执行 bash，默认目录 `{{workspace.root}}`。
- 读搜每行带锚 `行号:标签|`；已有文件用 `workspace_edit`，新文件用 `workspace_write`。
{{workspace.syntaxHint | - 写入回执若报 `syntax` 错，说明内容在传输中受损或写错，立即按行号修复，不要整文件重写。}}
- 多段巡检用 `workspace_run.steps`；`run`/`search` 超过 `wait` 秒（默认10秒）自动转后台（结束会自动唤醒你），用 `workspace_job.wait` 等结果。
- 输出截断时按回执日志路径用 `workspace_read` 精读。
