---
description: 介绍 remote-ssh 远程 SSH 通道插件（rssh CLI）的用法
---

阅读 remote-ssh 插件的 README 与 remote-ssh skill，向用户简要说明：
1. 插件形态：一个 Bash 直接调用的 CLI（rssh）+ 一份按需加载的用法手册（skill）+ 一个
   SessionStart 自愈钩子。**除 --set/--shot/--annotate/--ua\* 外，rssh 之后的一切原样传入远程**——
   没有子命令动词，读文件是 `rssh cat`、写文件是 heredoc、目录互传是 tar 管道（二进制直通）；
2. 配置：`rssh --set host=<别名> [root=/远程/路径]`（写 <workspace>/.zcode/remote-workspace.json，
   字段级合并；多主机用 profile=；切换用环境变量 ZCODE_REMOTE_DEFAULT_PROFILE）；
   未配置时报错会给"要主机 → --set → 重跑原命令"的闭环指引，不会中断任务链路；
3. 截图/标注：`rssh --shot <短名>` 落 <workspace>/.zcode/shot/ 后用 Read 看图；
   `rssh --annotate` 按 marks.json 在用户物理屏幕画标注（教学指认场景）；
4. GUI 自动化（Windows 远程）：`--ua-setup` 布防后用 `--ualaunch/--uashot/--uaclick/--uakey/...`
   操作 VM 内 GUI 程序（截图/点击/键盘；用法见 skill「远程 GUI 自动化」段）；
5. 提权：配置 sudoPass（--set）后 sudo 自动提权（密码仅经 stdin）；未配置时 Windows 本机
   会弹窗要密码（每次验证）；也可用 sudoers NOPASSWD；
6. 安装/卸载：`node "<插件路径>/bin/rssh.mjs" setup|uninstall`（幂等，写 ~/.bashrc、
   Windows 用户 PATH 与 ~/.zcode-rssh/；SessionStart 钩子自动自愈指针）。
