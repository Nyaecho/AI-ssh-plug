---
description: 介绍 remote-ssh 远程 SSH 通道工具插件的用法
---

阅读 remote-ssh 插件的 README（若不可得则凭 status 工具输出），向用户简要说明：
1. 这个插件的作用：一条替 agent 维护的 SSH 通道——传入 bash 命令即可在远程执行，附带远程文件读写/编辑/搜索、本机⇄远程互传、后台任务与完成唤醒、sudo 弹窗提权、多主机档案；插件不拦截不引导任何本地操作，会话按用户意图自由调用；
2. 如何配置：调用远程工具时未配置会自动弹出配置窗口（host 必填、root 选填）；agent 可用 configure 工具（action:"setup"）主动发起配置、（action:"clear"）清空配置；编程式配置用 set_config，配置文件在 `<workspace>/.zcode/remote-workspace.json`；
3. 可用工具（20 个）：exec / read / write / edit / glob / grep / list / upload / download / screenshot（远程屏幕截图直传）/ annotate（远程屏幕标注：在用户正看的物理屏幕上画红框+编号指认，配合 screenshot 的识图坐标使用）/ task_start / task_result / task_logs / task_list / task_stop / status / set_config / configure / clear_sudo_cache；
4. 提权：配置 sudoPass 或未配置时命令带 sudo 自动弹窗要密码（仅 Windows），也可用 sudoers NOPASSWD。
