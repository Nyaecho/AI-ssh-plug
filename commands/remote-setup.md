---
description: 配置远程 SSH 工作区（主机别名 + 远程项目根目录）
---

用户输入：$ARGUMENTS

从用户输入中解析：
- host（必填）：SSH 主机，建议是 ~/.ssh/config 里配置好的别名，也可以是 user@host 形式；
- root（可选）：远程项目根目录，POSIX 绝对路径（如 /home/user/myproject）。未提供时询问用户或留空。

然后：
1. 调用 remote-ssh MCP 服务器的 set_config 工具保存配置（host、root）；
   （若用户更想自己在窗口里填写，可改调 configure 工具 action:"setup" 弹出配置窗口）
2. 调用 status 工具验证 SSH 连接；
3. 向用户汇报：保存的配置、连接是否成功、远程系统信息与延迟。
4. 若连接失败，按 status 输出中的排查建议告知用户（重点：本插件仅支持密钥/ssh-agent 免密登录，不支持交互式密码）。
