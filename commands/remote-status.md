---
description: 查看远程工作区配置与 SSH 连接状态
---

调用 remote-ssh MCP 服务器的 status 工具，向用户汇报：
- 当前配置摘要（host、root、sudo提权、主机档案）与配置文件路径；
- SSH 连接是否正常、延迟、远程系统信息；
- 若未配置，说明：调用任意远程工具会弹出配置窗口，也可用 configure 工具（action:"setup"）主动发起；
- 若失败，给出排查建议（密钥免密登录、~/.ssh/config 主机别名、网络可达性）。
