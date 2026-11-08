# remote-ssh — 远程 SSH 工作区插件

把 ZCode 的**所有**文件操作与 shell 命令通过 SSH 转发到远程主机执行：

- **本地机器**只运行 ZCode 与 agent 逻辑，不需要安装任何开发环境（编译器、运行时、依赖库全在远程）；
- **远程机器**只需要一个 sshd，只承担命令本身的算力，不跑 ZCode/agent。

## 工作原理

```
ZCode（本地）
 ├── remote-ssh MCP 服务器 ──系统 ssh 客户端──► 远程主机 sshd ──► 项目文件 / 命令
 └── PreToolUse 钩子：拦截本地 Bash/Read/Write/Edit/ApplyPatch/Glob/Grep，deny 并提示改用远程工具
```

- **MCP 服务器**（零 npm 依赖，Node 编写，包装系统 `ssh`）提供远程工具：
  `exec`（=Bash）、`read`（=Read）、`write`（=Write）、`edit`（=Edit，精确字符串替换）、
  `glob`（=Glob）、`grep`（=Grep，优先 rg、回退 grep -rnE）、`list`（ls -la）、
  `upload`/`download`（本机⇄远程互传）、
  `status`（配置 + 连接测试）、`set_config`（写配置）、`clear_sudo_cache`（主动清除 sudo 密码缓存，见「sudo 提权」一节）；
  另有 5 个后台任务工具
  `task_start`/`task_result`/`task_logs`/`task_list`/`task_stop`（见「后台任务」一节）。
- **钩子**：`PreToolUse` 在远程专用模式（`mode: "remote"`）时 deny 本地文件/命令工具（deny 理由里给出对应远程工具名）；
  `SessionStart` / `UserPromptSubmit` 注入远程工作区上下文，让模型从一开始就走远程工具。
- 未配置 host 时插件完全静默（钩子直接放行，MCP 工具报"未配置"），不影响本地工作区。

## 要求

本地：Node.js ≥ 18、OpenSSH 客户端（`ssh` 在 PATH 中）。
远程：任意带 sshd 的 POSIX 主机（Linux/macOS/BSD 等）。
认证：**仅支持密钥 / ssh-agent 免密登录**（非交互执行，不支持密码输入）。

## 快速开始

1. 确保本机可以免密登录远程主机：`ssh myhost echo ok` 直接输出 ok。
   推荐在 `~/.ssh/config` 中配置主机别名（含 User/Port/IdentityFile/跳板机等）：
   ```
   Host devbox
       HostName 192.168.1.100
       User ubuntu
       IdentityFile ~/.ssh/id_ed25519
   ```
2. 在 ZCode 中运行 `/remote-setup devbox /home/ubuntu/myproject`
   （host 必填；root 为远程项目根目录，POSIX 绝对路径，可省略后补）。
3. `/remote-status` 验证连接。
4. 之后正常下达任务即可——模型会自动用远程工具；就算它习惯性调本地工具，也会被钩子拦下并引导到远程工具。

## 配置文件

`<workspace>/.zcode/remote-workspace.json`（可用环境变量 `ZCODE_REMOTE_CONFIG` 指定其他路径；
向上逐级查找，最后回退 `~/.zcode/remote-workspace.json`）：

```json
{
  "host": "devbox",
  "root": "/home/ubuntu/myproject",
  "mode": "remote"
}
```

| 字段 | 说明 |
| --- | --- |
| `host` | SSH 主机：`~/.ssh/config` 别名，或 `user@host` |
| `root` | 远程项目根目录；exec 的工作目录、相对路径的基准（status 会校验其存在性） |
| `mode` | 工作模式：`remote`（默认）拦截本地工具、纯远程专用；`collab` 本机+远程协作，本地工具放行并注入分工指引（见下节） |
| `enforce` | 已废弃的兼容别名：`false` 等价 `mode: "collab"`，`true` 等价 `remote`；新配置请用 `mode` |
| `sudoPass` | 可选：远程 sudo 密码（见下节）；保存时文件自动 chmod 600（POSIX 上生效），工具回执与 status 永不回显 |
| `sudoPrompt` | 可选：未配置 sudoPass 时，exec 遇到 sudo 命令弹**本机掩码输入框**要密码（仅 Windows；输入先经 whoami 探针验证、正确才放行并缓存 15 分钟），默认 `true`；环境变量 `ZCODE_REMOTE_PROMPT_DISABLED` 可整体禁用 |
| `localAllow` | 可选：本地放行目录数组（见「本地放行」一节）；也可用环境变量 `ZCODE_REMOTE_LOCAL_ALLOW`（`;` 分隔） |
| `hosts` | 可选：命名主机档案表（见「多主机」一节），档案字段未设置的沿用顶层默认 |

## 多主机（同一会话连多台服务器）

配置文件支持一台默认主机 + 任意多个命名档案：

```json
{
  "host": "devbox",
  "root": "/srv/app",
  "hosts": {
    "prod": { "host": "prod.example.com", "root": "/srv/app" },
    "db":   { "host": "10.0.0.5", "root": "/var/lib/postgresql", "sudoPass": "..." }
  }
}
```

- 所有远程工具都有可选 `profile` 参数：`exec {command:"uptime", profile:"prod"}`、
  `upload {..., profile:"db"}` 等；不传 = 默认主机；
- 档案只写差异字段即可（host 必填），其余（enforce、sudoPrompt 等）沿用顶层默认；
- 对模型直接说"连 prod 那台看看负载"即可，它会自动带 profile 参数；
- 管理档案：对话中说"添加主机档案 prod，地址 ..."（走 `set_config` 的 `profile` 参数），
  或"删除 prod 档案"（`removeProfile`）；`status` 会列出全部档案。

**环境变量配合多主机**：`ZCODE_REMOTE_CONFIG` 指向这一份文件（一台默认 + N 档案），
`ZCODE_REMOTE_DEFAULT_PROFILE=prod` 把某个档案提升为默认主机——同一份配置、不同环境/
CI 任务选不同默认；档案名不存在时忽略该变量。sudo 弹窗缓存按主机各自独立（15 分钟）。

注意：钩子（本地拦截、上下文注入、任务兜底通知）只作用于**默认主机**；
其他主机的后台任务请用带 profile 的 `task_result` 主动查询（看门狗命令同样可带 profile 的主机）。不同项目连不同机器则更简单——
每个项目各自 `.zcode/remote-workspace.json`，天然隔离。

## 本地放行（白名单）

有些产出**必须**落在本地：ZCode 会话内嵌可视化（内置放行，无需配置）、拖拽进对话的附件、
本地生成的报告/文档。把这些目录配进 `localAllow`（绝对路径，或相对工作区）后，
其中的本地文件操作不再被拦截：

```json
{ "host": "devbox", "root": "/srv/app", "localAllow": ["E:\\Reports", "downloads"] }
```

- Read/Write/Edit/Glob/Grep：目标路径落在白名单目录内即放行；
- Bash：命令文本**提及**任一白名单目录即放行（无法静态解析 shell，这是文档化的近似判断，正反斜杠都识别）；
- 内置放行 ZCode 会话可视化目录（`*/.zcode/v2/visualizations/*`）。

## 会话启动注入远程项目说明

`SessionStart` 钩子会尝试抓取远程 root 下的 `AGENTS.md` / `CLAUDE.md` / `README*`（取第一个存在的，
前 80 行）注入上下文——远程项目的约定从会话一开始就对模型可见。抓取失败（未联网等）不影响主上下文。

## sudo 提权

配置了 `sudoPass`（或环境变量 `ZCODE_REMOTE_SUDO_PASS`）后，**直接写 `sudo <命令>` 即可**：
插件在远程命令前注入一段 shell 前奏——从 ssh stdin 读入密码存入 shell 变量，并定义 `sudo()` 包装函数
（内部走 `command sudo -S -p ''`）。密码全程只走 stdin：

- 不进入对话/模型上下文（模型只看到普通的 `sudo apt update`）；
- 不出现在远程命令行/argv（多用户主机上 `/proc/*/cmdline` 看不到）；
- 每条 sudo 命令自动注入；NOPASSWD 的 sudoers 也兼容（`-S` 多余但无害）。

**不配置密码也可以**（Windows）：`sudoPrompt` 默认开启——exec 遇到 `sudo` 命令且没有可用密码时，
先做一次 `sudo -n true` 预检（免密可用/连接失败都不弹窗；预检先行于弹窗，健康主机典型 1-3s），
确需密码就弹出**本机掩码输入框**；
输入的密码先用探针（强制 `LC_ALL=C` 的 `sudo -S whoami`，报错恒为英文，分类与远程 locale 无关）
**验证，验证通过才放行并缓存**（密码全程只经 ssh stdin）。
**密码输错会立即明确报错**：`sudo 密码错误（第 N 次连续错误）`——单次调用内不重试（旧版调用内
重试循环最坏 ~99s 会被宿主 ~30s 工具超时吞没，用户端看不到任何报错；0.14.0 改快速失败）。
重试发生在**跨调用**：直接重新执行命令即会重新弹窗，且弹窗首行自带"上次密码错误（第 N 次连续），
请重新输入"提示（连续失败计数只存在 MCP 服务器进程内存，成功验证即清零；连续多次错误可能触发
服务器账户锁定如 pam_faillock，请核对密码或改用 sudoPass / NOPASSWD）。
取消/超时则本次命令明确失败并给出下一步指引；连接类失败不算密码错，按普通错误上报。
验证通过的密码只缓存在 MCP 服务器进程内存里 15 分钟（sudo 时间戳语义），到期或重启进程即失效，
缓存期内不再重复探针；同样只经 ssh stdin 注入，不落盘、不进对话。**缓存密码对全部提权路径生效**
（exec、root-only 写入/上传/下载、`{{SUDO_PASS}}` 替换）；缓存过期后若密码已失效，认证失败会作废
缓存并在下次调用自动重新弹窗。
**换密码后不必等缓存过期**：调用 `clear_sudo_cache` 工具（可带 `profile`）立即作废该主机的弹窗
密码缓存，下次 sudo 命令将重新弹窗验证；不影响配置文件/环境变量中的 `sudoPass`（无缓存可清也
正常确认；认证失败计数保留不清，它是诊断信息，成功验证才清零）。
注意：弹窗验证只覆盖**前台 exec**；后台任务与 root-only 互传仍需预配置 `sudoPass`/NOPASSWD。
配置 `sudoPass`（或环境变量）的密码不走弹窗验证——该路径没有交互点，行为与 0.12.x 一致。

非标准位置（如某个脚本参数要密码）可用 `{{SUDO_PASS}}` 占位符，执行前会被安全替换——
但此路径密码会进入远程进程命令行，多用户远程主机上慎用。

更安全的替代（按推荐顺序）：远程 sudoers 为特定命令配置 `NOPASSWD`（无任何落盘秘密）、
环境变量 `ZCODE_REMOTE_SUDO_PASS`（不落盘）、配置文件 `sudoPass` 字段。

## 后台任务（长命令的正确姿势）

宿主（ZCode）对**单次工具调用约 30 秒超时**，exec 默认 25 秒返回。预计更久的命令一律走后台任务：
任务在远程通过 `setsid`（无则 `nohup`）脱离会话运行，登记在远程 `~/.remote-ssh-tasks/<id>/`
（`cmd`/`log`/`exit`/`pgid` 四个文件），**工具调用超时、连接断开都不影响任务继续执行**，输出与退出码随时可取：

| 工具 | 作用 |
| --- | --- |
| `task_start {command, name?, cwd?}` | 后台启动，立即返回任务 id |
| `task_result {id, waitMs?, tail?}` | 有界等待（≤25s）+ 退出码 + 日志尾部；未完成返回 running |
| `task_logs {id, tail?}` | 查看日志尾部与状态（不等待） |
| `task_list {}` | 列出全部任务（id/状态/退出码/日志大小/命令） |
| `task_stop {id, force?, remove?}` | 终止（优先杀整个进程组），可顺带删除任务目录 |

对模型直接说"跑测试/构建，放后台"即可，它会自动走 `task_start → task_result` 循环。
注意：后台任务中 sudo 不会走 stdin 注入（会话已脱离）——请用 sudoers NOPASSWD 或 `{{SUDO_PASS}}` 占位符。
超时的前台 exec 也会在错误信息里附上**超时前已收到的部分 stdout**。

### 完成通知（看门狗主动唤醒为主，按工作区隔离）

插件本身没有向宿主推送消息的通道，但可以**借用宿主原生的"后台任务结束唤醒"机制**——与终端后台任务同源：

1. **看门狗唤醒（主通道，事件驱动）**：`task_start` 回执附带一条看门狗命令——一条本地 `ssh`，阻塞等待远程
   任务出现 `exit` 文件即退出。模型用 Bash 的后台任务方式（run_in_background）启动它后，**任务一完成，
   宿主就会像终端后台任务结束那样主动唤醒 agent**，随即可用 `task_result` 取输出。钩子对该命令模式
   （以 `ssh` 开头且含插件标记）自动放行。等待上限 24 小时；网络抖断会提前唤醒（此时任务多半仍在跑，
   重启看门狗即可）。
2. **对话兜底**：看门狗未启动或错过时，你下一条消息发出时由 UserPromptSubmit/SessionStart 钩子注入
   未读通知。

**会话隔离**：任务在登记时写入本地工作区指纹（`owner`），兜底通知只报当前工作区提交的任务——
多个会话/项目连同一台远程主机也不会互相串扰（`task_list` 仍可见全部任务，按 id 显式访问不受限）。
通知只发一次（报告即 ack，`task_result` 主动取结果也会 ack）。日志按需读取：`task_logs` 尾部 N 行，
或 `offset` 从第 N 行翻页读全量。

> 为什么连接断了任务还能活着：`setsid` 让任务成为独立会话leader，ssh 断开产生的 SIGHUP 打不到它；
> 任务输出持续写入 `log` 文件，下次任意一次调用都能读到。

## 交互式命令

远程执行没有交互 TTY，按以下优先级处理：

1. **非交互参数/管道预填（绝大多数场景）**：`-y`、`--yes`、`DEBIAN_FRONTEND=noninteractive`、
   `echo y | ...`、`yes | ...`、heredoc 代替编辑器、`mysql -e "..."` 代替交互式 shell。
2. **exec 的 `stdin` 参数**：预填整段应答（如连续确认），内容作为远程命令的 stdin。
3. **exec 的 `pty: true`**：为必须"看到 TTY"才肯运行的程序分配伪终端（ssh -tt），
   可与 `stdin` 组合预填；注意此模式 stdout/stderr 合并、输出带回显。
4. **真正的全双工 TUI（vim/top/less 等）不适合工具调用模型**：文件编辑请用 `edit`/`write` 工具，
   浏览用 `read`/`grep`，分页查看用 `cmd | head -100`。

长驻进程（dev server、watch 任务）同样推荐 `task_start`（或传统 `nohup cmd > app.log 2>&1 &` 放后台），
之后用 `task_logs`/`tail -n 50 app.log` 查看输出。exec 默认 25 秒返回（见「后台任务」一节）。

## 文件互传（本机 ⇄ 远程）

- `upload {localPath, remotePath, recursive?, executable?}`：本地 → 远程。localPath 是**本机**路径
  （`E:\dir\file.zip` 或相对本地工作区），remotePath 是远程路径（相对路径基于 root）；
  `executable: true` 写完自动 `chmod +x`（脚本/可执行文件）。
- `download {remotePath, localPath, recursive?}`：远程 → 本地。本地父目录自动创建，覆盖已有文件。
- **root-only 路径自动提权**：配置了 sudoPass 时，upload/download（以及 write）能直接读写
  `/etc/nginx/...`、`/var/log/...` 等特权路径（上传走 `sudo tee`、下载走 `sudo cat`，密码仍只走 stdin）。
- 二进制安全（zip/图片/可执行文件均可）：上传走 ssh stdin，下载走 ssh stdout 原始字节流，
  不经过文本转换；下载失败不会在本机产生/破坏文件。
- 目录传输加 `recursive: true`（逐文件传输，**自动跳过 `.git` 与 `node_modules`**）：
  上限单文件 256MB、目录 1000 个文件 / 512MB。更大体积建议在远程侧直接处理
  （`git clone`、`wget`、上传压缩包后远程解压）。
- 对模型直接说"把远程的 dist 目录拉到本地 D:\build"或"把本地 E:\assets\a.png 传到项目根"即可，
  它会调用对应工具并自动处理方向。

## 并发与子代理

多个子代理（或主代理 + 子代理）并行工作时插件是安全的：

- **MCP 服务器并发分发**：每个工具调用独立 ssh 连接，慢命令不阻塞其他调用；
- **子代理可用全部远程工具**，钩子对子代理的本地工具调用同样拦截引导（子代理没吃到会话上下文注入时，
  第一次本地调用会被 deny 并附上远程工具指引，随即自行纠正）；
- **edit 乐观并发控制**：读取时记录文件指纹（POSIX `cksum`），写回前在同一条 ssh 命令里校验指纹未变，
  变了则报"并发冲突，未写入"并要求重新 read——两个代理同时改同一文件不会无声丢失任何一方的编辑
  （后写方会收到冲突并基于最新内容重做）。`write`/`upload` 是整文件覆盖，语义上后写胜出；
- **任务 id 碰撞防护**：时间戳 + 8 位随机熵，任务目录排他创建，撞 id 自动换 id 重试；
- **配置原子写**：临时文件 + rename，并发 set_config 不会产生半截 JSON。

仍属预期行为（非竞态）：两个代理同时写**不同**文件、同时 exec 各自命令，完全并行互不影响；
同时 edit 同一文件时会有一方收到冲突重做，这是保守但正确的取舍。

## 工作模式（远程专用 ⇄ 本机协作）

- **`mode: "remote"`（默认）**：本地 Bash/Read/Write/Edit/ApplyPatch/Glob/Grep 被拦截并引导到远程工具，
  本地只跑 ZCode——适合"本地零环境"的初衷；`localAllow` 白名单仍是此模式下的定向逃生口。
- **`mode: "collab"`**：既操控远程也操控本机。本地工具全部放行（不再拦截），
  常驻注入改为**分工指引**：远程项目用 remote-ssh 工具（远程 POSIX 路径），
  本机任务用本地工具（Windows 路径），按任务所在机器选边；互传/后台任务/sudo 提权等能力照常。
- 切换：对 ZCode 说"切换到本机协作模式"/"切回远程专用模式"（走 `set_config` 的 `mode` 参数），
  或 `/remote-setup` 时指定；`status` 会显示当前模式。

## 暂停 / 恢复远程模式

- 暂停：直接对 ZCode 说"暂停远程模式"，模型会调 `set_config` 把 `mode` 设为 `collab`；
- 恢复：说"恢复远程模式"；
- 彻底关闭：删除配置文件，或在 设置 → 插件 中禁用本插件。

## 注意事项

- **安全**：远程工具会在远程主机上执行任意 shell 命令，等同于你本机 `ssh` 的权限，请仅连接可信主机。
- **sudo 密码**：落盘于配置文件时是明文（已尽力 chmod 600）；`enforce=false` 期间本地 Read 可以读到该文件，
  请自行权衡；最安全是 sudoers NOPASSWD 或环境变量。`pty:true` 与 sudo 密码同用时插件会延迟发送 stdin
  并在远程关闭回显，但极端时序下仍有回显风险，建议该组合改用 NOPASSWD。
  sudo 弹窗路径（Windows 未配置密码时）输错密码会被探针立即发现并明确报错（"第 N 次连续错误"
  计数，重新执行命令即重新弹窗并自带失败提示；连续多次错误可能触发 pam_faillock 锁账户，请核对
  密码）；换密码后可调用 `clear_sudo_cache` 立即作废弹窗缓存；配置 sudoPass 路径不做验证，密码
  输错时工具错误信息会带明确提示并要求停止重试；主机指纹变化（服务器重装）也会给出
  `ssh-keygen -R` 的处理指引。
- **性能**：每次工具调用建立一个 ssh 连接（Windows 的 OpenSSH 不支持连接复用）；局域网延迟约 100-300ms/次，跨公网会更高。grep/glob 大仓库时远程 rg 会明显更快。
- **并发与超时**：MCP 服务器并发处理工具调用（慢命令不会阻塞其他调用）；宿主对单次工具调用约 30s 超时，
  超过的大文件互传可能被宿主报超时但传输会在服务器侧继续完成，之后可用远程 `ls -la` 校验大小后重试。
- **后台任务**：登记于远程 `~/.remote-ssh-tasks/`，重启远程主机会丢失（/tmp 类清理不影响该目录）；进程组终止依赖 setsid（缺省退回单进程 kill）。
- **凭据**：插件不保存任何密码/密钥，全部复用本机 `~/.ssh` 配置。
- 首次连接某主机时自动接受主机指纹（`StrictHostKeyChecking=accept-new`）。
- 二进制文件不支持 read/edit（会明确报错）；超过 256KB 的文件 edit 出于安全会拒绝整体改写；
  二进制与任意大小文件的搬运用 `upload`/`download`。
- **边界**：远程主机须为 POSIX 系且登录 shell 为 POSIX 系（bash/sh/zsh/dash；status 会检测
  fish/csh 并警告）；不支持 Windows 远程主机；一个工作区对应一台主机；互传是单次复制而非持续同步。

## 开发与维护

源码即本目录，零运行时依赖（Node ≥ 18 + 系统 ssh）。架构说明见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
（模块图、数据流、设计权衡、安全不变量），协作与编码规范见 [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)
（扩展 checklist、测试与发布流程）。

```bash
npm run check   # 语法 + JSON + 版本一致性 + 工具定义/处理器对应
npm test        # 单元 + 集成测试（不依赖真实 ssh 主机）
```

版本号唯一权威来源是 `.zcode-plugin/plugin.json`（服务器运行时读取），发布时需与
`marketplace.json`、`package.json` 三处同步（`check` 会核对）。

## 组件清单

```
.zcode-plugin/plugin.json   插件清单（MCP + hooks + commands）
.mcp.json                   MCP 服务器注册（node scripts/mcp-server.mjs）
lib/common.mjs              共享库入口（按领域拆分的桶导出）
lib/config.mjs              配置发现/保存 + sudo 密码来源
lib/ssh.mjs                 ssh 执行器（文本/raw、pty、stdin 注入、错误解读）
lib/format.mjs              共享格式化纯函数（截断标记、数值区间钳制）
lib/remote-fs.mjs           远程路径与文件原语（put/get/find/briefing、glob）
lib/sudo.mjs                exec 的 sudo 前奏、{{SUDO_PASS}} 占位符与密码验证探针命令
lib/local-allow.mjs         本地白名单（localAllow / 内置可视化目录）
lib/transfer.mjs            本地目录递归枚举（walkLocal）
lib/tasks.mjs               远程后台任务（task_start/list/logs/result/stop + 完成通知扫描/格式化）
lib/prompt.mjs              sudo 密码本机弹窗（Windows 掩码输入）+ 弹窗密码缓存/连续失败计数/有效密码解析/探针三态判定
lib/probe.mjs               status 主机探测（探针命令构建与输出解析）
lib/log.mjs                 进程级诊断日志（统一 [remote-ssh] stderr 外壳）
lib/stdin.mjs               钩子进程 stdin 读取（两钩子共用，fail-open）
scripts/mcp-server.mjs      MCP 服务器（stdio JSON-RPC，零依赖，并发分发）
scripts/tool-defs.mjs       MCP 工具契约数据（名称/描述/Schema，纯数据无逻辑）
scripts/pre-tool-use.mjs    PreToolUse 拦截钩子（白名单/看门狗放行，fail-open）
scripts/workspace-context.mjs SessionStart/UserPromptSubmit 上下文注入 + 远程项目简报 + 未读通知兜底（按工作区隔离）
hooks/hooks.json            钩子注册
commands/                   /help、/remote-setup、/remote-status
```
