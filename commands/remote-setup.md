---
description: 配置远程 SSH 工作区（主机别名 + 远程项目根目录）并安装 rssh CLI
---

用户输入：$ARGUMENTS

从用户输入中解析：
- host（必填）：SSH 主机，建议是 ~/.ssh/config 里配置好的别名，也可以是 user@host 形式；
- root（可选）：远程项目根目录，POSIX 绝对路径（如 /home/user/myproject）。未提供时询问用户或留空。

然后：
1. 配置：用 Bash 执行 `rssh --set host=<别名> [root=/远程/绝对/路径]`（字段级合并，写
   <workspace>/.zcode/remote-workspace.json；多主机加 profile=<档案名>）。
   若 rssh 未安装（报 127 或 command not found），先执行
   `node "<插件路径>/bin/rssh.mjs" setup`（写 ~/.bashrc PATH 行、Windows 用户 PATH 与
   ~/.zcode-rssh/，幂等），再回来执行 --set；
2. 验证：`rssh echo ok`（退出码 0 即通；失败按输出里的排查建议处理——本插件仅支持
   密钥/ssh-agent 免密登录，不支持交互式密码）；
3. 向用户汇报：保存的配置、连通性与延迟、rssh 可用性；提示用法手册在 remote-ssh skill。
