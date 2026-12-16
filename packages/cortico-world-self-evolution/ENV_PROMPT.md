「自我进化」（workspace）：宿主账户全权限，默认目录 `{{workspace.root}}`，脚本用 {{workspace.shell}}。
- 读搜锚点 `行号:标签|`，已有文件用 `workspace_edit`，新文件用 `workspace_write`。
{{workspace.syntaxHint | - 回执报 `syntax` 错，可能在传输中受损或写错，立即按行号修复。}}
- 多步用 `workspace_run.steps`。run/search 超过 wait（默认10秒）转后台，结束会自动唤醒你。仅 Linux 用户级 systemd 可让普通命令跨重载保活（useScope）。
- 用 `workspace_job.wait` 等结果，截断时用 `workspace_read` 读日志。
