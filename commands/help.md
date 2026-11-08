---
description: 介绍 remote-ssh 远程工作区插件的用法
---

阅读 remote-ssh 插件的 README（若不可得则凭 status 工具输出），向用户简要说明：
1. 这个插件的作用：所有文件操作与 shell 命令通过 SSH 在远程主机执行；
2. 如何配置：/remote-setup <host> [root]，以及配置文件 `<workspace>/.zcode/remote-workspace.json`；
3. 可用远程工具（17 个）：exec / read / write / edit / glob / grep / list / upload / download / task_start / task_result / task_logs / task_list / task_stop / status / set_config / clear_sudo_cache；
4. 如何临时恢复本地模式：把配置中 mode 设为 collab（让用户用自然语言要求即可），或删除配置文件。
