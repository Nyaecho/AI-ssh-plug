---
description: 查看远程工作区配置与 SSH 连接状态
---

用 Bash 执行以下命令并向用户汇报：
1. `rssh echo ok` —— 未配置（exit 3）则按报错指引走 /remote-setup 或让用户跑
   `node "<插件路径>/bin/rssh.mjs" config` 弹窗填写；
2. 已配置则补充探测：`rssh "echo host=$(hostname) kernel=$(uname -sr)"`（系统信息）与
   `time rssh echo ok`（延迟量级）；
3. 连接失败时给排查建议：密钥免密登录（本插件不支持交互式密码）、~/.ssh/config 主机别名、
   网络可达性；报错文案里的 [remote-ssh 提示] 行优先照做。
