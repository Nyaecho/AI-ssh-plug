# remote-ssh 架构说明

> 面向维护者。用户向的使用文档见 [README](../README.md)，协作规范见 [DEVELOPMENT](./DEVELOPMENT.md)。


> **归档注记（1.0.0）**：0.x 时代的 MCP 服务器面（20 工具 / stdio JSON-RPC / 任务与通知体系）已全面退役，
> 本文相应章节保留作设计判例与历史参考；现役架构见 README 与 remote-ssh skill。
> 现役面 = rssh CLI（bin/ + lib/rssh.mjs）+ skill 手册 + SessionStart 自愈钩子。
> 1.1.0 新增 --ua\* 动词族（Windows 远程 GUI 自动化，§4.7）。

## 1. 系统总览

```
┌─ ZCode 宿主 ───────────────────────────────────────────────────────────────────┐
│  主代理 / 子代理                                                               │
│    │ 本地工具(Bash/Read/Write/Edit/ApplyPatch/Glob/Grep)   远程工具(mcp__*)    │
│    │ （插件永不触碰本地工具——会话按用户意图自由选边）                            │
└────┼──────────────────────────────┼────────────────────────────────────────────┘
     │ UserPromptSubmit/            │ MCP (stdio JSON-RPC)
     │ SessionStart 钩子            ▼
  scripts/task-notify.mjs       scripts/mcp-server.mjs   ← 并发分发
  （仅任务完成通知兜底）          │ 工具契约: scripts/tool-defs.mjs
                                  ▼
     │ 全部复用                lib/（领域逻辑，纯函数为主）
     ▼                              │
  系统 ssh 客户端 ◄─────────────────┘（每次调用一条 ssh 连接）
     │ 密钥/别名复用 ~/.ssh，凭据零存储
     ▼
  远程主机 sshd ──► 项目文件 / 命令 / ~/.remote-ssh-tasks/（后台任务登记）
```

三条设计主线，理解它们就理解了整个插件：

1. **按需调用的纯工具**：插件不拦截、不引导 agent 的任何本地操作（0.15.0 移除全部强制钩子）——
   会话按用户意图自由选择本地工具或本插件的远程工具；唯一保留的钩子是后台任务完成通知的兜底注入。
2. **宿主进程内零状态**：MCP 服务器与钩子都是短命/无状态进程，一切持久状态放两处——
   本地 `<workspace>/.zcode/remote-workspace.json`（配置）与远程 `~/.remote-ssh-tasks/`（任务）。
   服务器重启、会话重开、断网都不丢语义。
3. **零 npm 依赖**：所有远程操作都编译成"一条 ssh 命令 + 可选 stdin"，由 `lib/` 的纯函数构建，
   保证可移植、可单测、可推理。

## 2. 进程模型

| 进程 | 生命周期 | 职责 |
| --- | --- | --- |
| `mcp-server.mjs` | 宿主启动插件时拉起，常驻 | 并发处理 tools/call；把参数编译为 ssh 命令；未配置时弹可视化配置窗；版本号从清单读取 |
| `task-notify.mjs` | 每条用户消息 / 会话启动 | 仅注入本工作区"已完成未读"的后台任务完成通知（其余一律静默，fail-open） |

钩子的三条铁律：**fail-open**（任何异常都放行/静默，绝不把会话卡死）、**输出严格 schema**
（只输出文档认可的键）、**无副作用优先**（需要 ssh 的路径都有超时上限）。

## 3. 模块依赖图（lib/）

```
common.mjs ── 桶导出（外部唯一入口，防内部路径耦合）
 ├── config.mjs      配置发现/解析/档案合并/原子保存 + sudo 密码来源（依赖：仅 node 内置）
 ├── format.mjs      截断标记/数值区间钳制等共享纯函数             （依赖：无 import）
 ├── ssh.mjs         唯一的 ssh 执行器 + 错误解读 sshErrorHint + sudo 认证失败判定（→ format）
 ├── remote-fs.mjs   远程路径/引用/文件原语(put/get/find)/简报/并发指纹 （→ config, ssh）
 ├── sudo.mjs        exec 的 sudo 前奏 + {{SUDO_PASS}} 占位符 + 密码验证探针命令（→ config, remote-fs）
 ├── prompt.mjs      sudo 密码弹窗 + 连接配置弹窗 + 弹窗密码缓存/失败计数/有效密码解析（依赖：node 内置 + config/ssh/log）
 ├── transfer.mjs    本地目录递归枚举 walkLocal                  （依赖：仅 node 内置）
 ├── screenshot.mjs  远程屏幕截图（级联命令构建/portal 脚本构建/失败分类/PNG 元信息）（依赖：仅 node 内置）
 ├── annotate.mjs    远程屏幕标注（GTK3 覆盖窗脚本构建/标记消毒/X 会话环境发现/失败分类）（依赖：仅 node 内置）
 ├── ua.mjs          Windows 远程 GUI 自动化（--ua* 动词族：资产推送/计划任务触发/轮询/产物拉回）（→ ssh, remote-fs, config, screenshot, rssh）
 ├── prompt.mjs      sudo 密码本机弹窗（WinForms→CredUI 兜底）+ 探针三态判定 + 连续失败计数（→ config, ssh, log）
 ├── probe.mjs       status 探针命令构建与输出解析               （→ remote-fs）
 ├── log.mjs         进程级诊断日志（统一 [remote-ssh] stderr 外壳）（依赖：无 import）
 ├── stdin.mjs       钩子进程 stdin 读取（fail-open）             （依赖：无 import）
 └── tasks.mjs       后台任务命令构建/通知扫描/看门狗与放行判定   （→ remote-fs, ssh, format）
```

规则：**依赖必须无环、只能指向上层（更底层）模块**；`scripts/` 只 import `lib/common.mjs`
（服务器额外 import 同层的 `tool-defs.mjs`）；`lib/` 永远不 import `scripts/`。

`remote-fs.mjs` 中的三个"文件原语"是所有写入路径的必经之路，保证行为一致：

- `putFileCommand` / `putFileIfUnchangedCommand`（写，write/edit/upload 共用；后者带并发指纹校验）
- `getFileCommand`（读，download 用）
- `findFilesCommand`（枚举，glob/递归下载共用，统一剪枝 .git/node_modules）

## 4. 关键数据流

### 4.1 exec（含 sudo 与密码弹窗验证）
```
参数 → [无可用密码且命令含独立 sudo] ensureSudoPass()
        └─ sudo -n true 预检（免密可用/ssh 失败 → 不弹窗不探针）
           → 弹窗验证单发（0.14.0 快速失败）：本机弹窗（lib/prompt.mjs）取密码
             （连续失败计数 >0 时弹窗自带"上次密码错误（第 N 次连续）"note 提示）
             → sudoVerifyCommand 探针（lib/sudo.mjs：LC_ALL=C + sudo -S whoami，密码走 stdin）
               ├─ exit 0 → 缓存 15 分钟（按主机隔离）+ 失败计数清零并放行，缓存期内不重复探针
               ├─ 认证失败（isSudoAuthFailure）→ 失败计数 +1 + 作废缓存 + fail("sudo 密码错误
               │   （第 N 次连续错误）")——单发不做调用内重试（旧 3 次循环最坏 ~99s 被宿主 ~30s
               │   工具超时吞没，agent 端看不到报错）；重试靠跨调用：重新执行命令即重新弹窗
               │   （弹窗 20s + 探针 5s = 25s < 宿主 30s；预检先行于弹窗，健康主机典型 1-3s，
               │    总预算按弹窗+探针段计）
               └─ 取消/超时/连接类失败 → fail() 明确失败且不缓存不计数（并发共享同一单发周期）
     → composeExec()（lib/sudo.mjs）
        ├─ 有密码：拼 SUDO_PRELUDE（远程定义 sudo() 包装函数，先 stty -echo 再 read 密码）
        ├─ 替换 {{SUDO_PASS}} 占位符
        └─ cd root && (command)          stdin = 密码行 + 用户 stdin
     → sshRun()（lib/ssh.mjs）→ ssh → 远程 shell
     ← stdout/stderr/退出码（失败时附带已收到的部分输出 + sshErrorHint）

clear_sudo_cache 工具（0.14.0）→ 纯本地作废该档案主机的弹窗密码缓存（认证失败计数保留），
下次 sudo 重新弹窗验证——换密码后不必等 15 分钟缓存过期；不建 ssh 连接，主机不可达同样可用。
```

#### 4.1.1 CLI 通道差异与 sudo 密码静态加密（DPAPI）

MCP 退役后 CLI（bin/rssh.mjs）是唯一入口，与 4.1 的差异：

- **条件注入（惰性解密）**：仅命令含独立 sudo 词或 {{SUDO_PASS}}（wantsSudoInCommand，与弹窗预检
  同一正则单源）才解析/解密密码并注入 prelude；其余命令 stdin 字节级直通（首行不再被密码行占用）。
  读取走 resolveSudoPassAsync（env > 明文存量 > 密文解密）；密文解密要 spawn PowerShell，
  非 sudo 命令零开销。同步 readSudoPass 对密文返回 null（退役 MCP 同步路径安全降级）。
- **「保存密码」勾选**：验证通过后经 dpapiProtectForStorage 加密（lib/dpapi.mjs：DPAPI CurrentUser
  + 应用熵，值形态 dpapi1.<b64>），saveSudoPassForInvoking 落盘到本次调用解析到的配置（顶层或
  激活档案段）；--set sudoPass 同语义（同步版写入口）。无前缀值为存量明文（只读兼容，新写必加密）。
- **防护边界**：防配置文件静态泄漏（误提交/同步/拷走/跨用户读取），不防同用户恶意进程（熵常量
  公开，同用户本可自行 Unprotect）；跨机器/跨用户解密失败 → 明确报错指引重新保存（不可重试契约）。

### 4.2 edit（乐观并发控制）
```
catWithCksumCommand → 内容 + 末尾 cksum 指纹标记 → splitCksum 拆出 {content, cksum}
本地做字符串替换（唯一性校验）
putFileIfUnchangedCommand → 同一条 ssh 内：指纹校验通过才写入，否则 exit 42
exit 42 → "并发冲突，请重新 read"（防并行会话/子代理丢失更新）
```

### 4.3 后台任务与完成通知
```
task_start → 排他 mkdir ~/.remote-ssh-tasks/<id>/ → 写 cmd/owner（工作区指纹）/notify
             → setsid|nohup 后台执行（输出→log，退出码→exit，会话/进程id→pgid）
             → 立即返回 id + 看门狗命令
看门狗（主通道）→ 模型用宿主 Bash 后台任务执行 taskWatchCommand（本地 ssh 阻塞等 exit 文件）
             → 任务完成 → 本地 ssh 退出 → 宿主原生"后台任务结束唤醒"机制唤醒 agent
             → （0.15.0 起无拦截钩子：看门狗 Bash 命令由 agent 以宿主后台方式直接执行，无需放行）
task_result → 有界轮询 exit 文件（≤25s，适配宿主 ~30s 工具超时）→ 顺带写 ack
UserPromptSubmit/SessionStart → taskNotifySweepCommand（按 owner=工作区指纹过滤，会话不串扰）
             → 未读通知兜底注入
```

### 4.4 文件互传
```
upload:   本地 fs 读取 → putFileCommand → ssh stdin（sudo 时 sudo tee，可 root-only）→ 远程文件
download: getFileCommand → ssh stdout raw 字节（256MB 上限）→ 远端成功后才落本地（失败不产生文件）
目录递归:  walkLocal（本地）/ findFilesCommand（远程）+ 逐文件传输，默认跳过 .git/node_modules
```

### 4.5 annotate（屏幕标注，画在用户正看的物理屏幕上，0.17.0）
```
marks 消毒（sanitizeMarks：有限数校验/取整/label 控制字符剔除 + JSON 字面量编码）
→ 预检 sshRun（一次完成，典型 1-3s）：X 会话环境发现级联（ps 找 Xwayland/Xorg 一行拿
  DISPLAY+-auth → /tmp/.X11-unix 兜底 → XAUTHORITY glob 兜底）
  + python 依赖分级探测（gi → cairo → Region 外来类型转换 → 屏幕尺寸）
    ├─ 无会话（exit 61）/缺依赖（exit 62）→ classifyAnnotateFailure 定形失败（apt 指引，不静默安装）
    └─ ssh 自身故障（exit 255）→ fail() 形态 2（stderr + sshErrorHint）
→ 覆盖窗脚本是 lib 纯函数产物（GTK3 经 XWayland 定位小窗：真透明/点击穿透/不抢焦点/
  几何自钳制屏内+画布平移/GLib 超时自灭；marks 坐标按 屏幕/图片 尺寸等比换算）
→ setsid 后台启动（第二次 sshRun 内联 sleep 1.5s 短窗 + 日志哨兵回传做 SHOWN 存活确认，
  false success 堵口：SHOWN 缺席/有 traceback → 定形失败附日志摘录；SIGHUP 不及）
→ DURATION_S 秒后自灭
```

### 4.6 screenshot（远程屏幕截图，PNG 走 ssh stdout 直传，0.16.0 引入 / 0.17.0 GNOME 分支换 portal / 0.17.x E3 管道堵口+会话类型守卫）
```
maxWidth/display → screenshotCascadeScript()（级联脚本，诊断只走 stderr、PNG 只走 stdout——raw 通道
纯净是 base64 直传的前提）：macOS screencapture → Wayland grim → X11 import/maim/scrot（E3 起
  仅纯 X11 会话尝试：Wayland 信号在场（WAYLAND_DISPLAY 或 wayland socket，级联内单源为 WL）时
  整段跳过——XWayland rootless 根窗口不含真实桌面，免 cookie 配置下会抓到空图的合法 PNG 假成功；
  纯 X11 会话行为不变；grim 失败/缺席落到 portal 兜底，全程不再碰 X11 采集器）
→ GNOME/Wayland 桌面：xdg-desktop-portal 非交互截图（原 gdbus 直连 org.gnome.Shell.Screenshot 在
  GNOME 47+/50 被封杀——真机实证 AccessDenied——整体替换；portal 是标准接口且桌面无关，真机验证
  非沙盒进程 interactive:false 无弹窗直接成功。会话总线 socket 在场才尝试，无会话主机落到
  no-session 分类不误报 portal 依赖问题）
  portal 段：python 脚本（screenshotPortalScript 经单引号 heredoc 逐字内嵌，stdout 纪律同上——
  诊断只走 stderr 标记 SHOT_MARK+PORTAL_MARK_*）按标准异步协议拿 file:// URI → unquote → 读
  ~/图片 下的 PNG → 写 stdout → 立即删源文件（portal 只认文件 URI、无法流式——远端瞬时落盘
  一张的例外，0.17.0 事实性登记）
  E3 管道堵口（0.17.x）：POSIX sh 无 pipefail，`采集器 | finish` 管道退出码取自 finish（cat），
  采集器失败被吞成"exit 0 + 空 stdout"假成功（isPng 报"不是 PNG"掩盖真实根因，且 `&& exit 0`
  提前结束级联，后续分支/portal 兜底永不尝试）——portal 分支"/tmp 中转文件让失败码原样传播"的
  既有先例推广到全部采集分支：采集器原生写 $T（mktemp 瞬时文件，用完即删）+ finish < "$T"，
  采集退出码可判定；成功路径仍走 finish→stdout，stdout 纯净性契约不变
→ 失败（标记/退出码双判据）→ parseScreenshotFailure 定形文案（no-session/xauth 形态逐字节不变；
  no-tool 文案按会话类型枚举尝试集并注明 Wayland 跳过 X11 采集器属预期 +
  portal 形态族：被拒/取消/超时/拿不到文件/缺 python3-gi，常量两端同源 +
  E3 capture-failed 形态（exit 67，标记 capture-failed: <采集器名>）：采集器在场但真实失败——
  指引换装其他采集器或走 portal 备胎；置于 xauth 形态之后，会话权限类根因仍优先命中 xauth 文案；
  终判序 no-session(61) → capture-failed(67) → no-tool(60)）
→ 成功：stdoutBuf 过 15MB 上限 + isPng 签名校验（防会话横幅污染）→ base64 进 MCP 图片回执
  （本机不落盘；远端仅两类瞬时落盘：各采集分支 /tmp 中转文件用完即删 + portal ~/图片 源文件读回即删）
```

### 4.7 UA（Windows 远程 GUI 自动化，--ua\* 动词族，1.1.0）

```
--ua-setup（幂等布防）
  → 推 tools/mouse2.ps1 到远端 <uaDir>/（config.uaDir 显式 > root+/ua 派生，POSIX 形态；
    引擎内 $ua 由 $PSScriptRoot 派生，与推送目录天然同位——1.1.0 修正：曾硬编码机器路径，
    非默认 uaDir 部署读不到 steps2.json、done 标记写不出，本端恒超时 exit 4）
  → 推 runmouse2.vbs / runjob.vbs（wscript 隐藏拉起 PowerShell，schtasks 直跑 powershell 会闪黑窗）
  → schtasks /create 重建交互任务 umouse2（步骤引擎）/ uajob（GUI 启动器）：/it /rl HIGHEST
    （任务跑在控制台会话，GUI 窗口真实可见——ssh 会话直拉 GUI 无桌面，这是 uajob 存在的理由）

单次操作（--uashot/--uaclick/--ua/--uauni/...）
  → steps2.json 推送（appshot/shot 的 name 过 normalizeUaSteps：剥 .png 后缀 + 白名单——
    远端按 out/<name>.png 追加扩展名落盘，name 带 .png 会两头错位）
  → 一条 ssh：schtasks /end 清残留 → rm done 标记 → /run → 250ms 步进轮询 done2.txt
    （默认 30s；批量按 wait 总和 + 20s 余量放宽，120s 封顶）
  → 读 out/log2.txt：EXC/-FAIL 行命中 → exit 3 定形失败（常见根因指引：先 --ualaunch/核对进程名）
  → 产物 PNG 经 cat raw 通道拉回 <workspace>/.zcode/shot/ua/；--uashot 另拉 appshot 元数据
    JSON 打印到 stdout（坐标换算基准，agent 循环 = uashot → Read 算坐标 → 操作 → 再 uashot 验证）

关键防坑（真机实证，两端同源）：
  MSYS 路径转换——远端默认 shell 是 Git Bash，schtasks 等 native exe 的 /开关 会被 MSYS 改写
  成 Git 安装路径，所有远端 native 命令统一加 MSYS_NO_PATHCONV=1 + MSYS2_ARG_CONV_EXCL='*'
  双保险前缀；schtasks 中文输出是控制台码页（GBK）字节，成功路径只按退出码回报，失败路径
  经远端 iconv 转 UTF-8 后带回。
```

## 5. 设计决策与权衡

| 决策 | 备选 | 理由 |
| --- | --- | --- |
| 系统 `ssh` + 零依赖 | ssh2 库（常驻连接） | 可移植性优先；代价是每次调用一条连接（LAN ~100-300ms）。若未来要优化，替换点收敛在 `sshRun()` 一处 |
| cat/stdin 管道 | scp/sftp | Windows 下 scp 对盘符路径有解析陷阱且管道不可控；自管字节流二进制安全、失败语义清晰 |
| sudo 密码走 stdin 包装函数 | 文本替换进命令行 | 密码不进 argv（/proc 不可见）、不进对话；`{{SUDO_PASS}}` 占位符作非标准位置兜底（已文档化其风险） |
| 默认超时 25s | 120s | 宿主对单次工具调用 ~30s 超时；必须先于宿主返回才能带回部分输出与明确指引 |
| 并发分发（无锁） | 串行/队列 | 串行会让被宿主放弃的长命令占住服务器，秒回调用连环超时（0.5.0 修复的真实事故）；远程写冲突用乐观并发控制兜底 |
| 乐观并发（cksum） | 远程文件锁 | 无需额外状态与租约；代价是冲突方重做一次，保守但正确 |
| 任务登记在远程文件系统 | 内存/数据库 | 天然跨会话/跨进程持久，任何 ssh 都能查；代价是主机重启丢失运行中任务（可接受） |
| 钩子 fail-open | fail-closed | 插件故障不应殃及整个会话；拦截是增强而非安全边界（安全边界在 ssh 权限本身） |
| GNOME 截图走 xdg-desktop-portal 备胎 | org.gnome.Shell.Screenshot dbus 直连 | GNOME 47+/50 封杀直连（真机 AccessDenied 实证），portal 是标准接口且桌面无关；代价是远端瞬时落盘一张（读回即删——portal 只认文件 URI、无法流式，0.17.0 事实性登记） |
| 截图采集统一"写 /tmp 瞬时文件 + finish < $T"（E3） | `采集器 \| finish` 管道直传 stdout | POSIX sh 无 pipefail，管道退出码取自 finish（cat），采集器失败被吞成"exit 0 + 空 stdout"假成功（isPng 报"不是 PNG"掩盖根因、portal 兜底永不尝试）；中转文件让采集退出码可判定（scrot/portal 分支先例推广）；代价是每分支一次 mktemp（用完即删，README/§4.6 落盘登记口径一致） |
| Wayland 会话跳过 X11 采集器（E3，WL 单源判据） | 无守卫先试 import | XWayland rootless 根窗口不含真实桌面，免 cookie 配置下 import 抓到空图/X 窗口图的合法 PNG 假成功（isPng 拦不住）；守卫只作用于 Wayland 信号在场的机器，纯 X11 行为不变；判据单源使分支 2/3 互斥完备，无漂移面 |
| GUI 启动走 schtasks 交互任务（/it /rl HIGHEST） | ssh 会话直接拉 GUI 进程 | ssh 会话无桌面（Session 0/无交互站），GUI 窗口不可见不可注入；计划任务跑在控制台会话，窗口真实可见。代价：一次 --ua-setup 布防 + 每次操作经任务触发（/end 清残留 → /run → done 标记轮询），轮询窗口有界（默认 30s/批量放宽 120s） |

## 6. 安全不变量（修改代码时必须保持）

1. **sudo 密码只允许出现在**：配置文件（chmod 600）、`ZCODE_REMOTE_SUDO_PASS` 环境变量、
   ssh 进程的 stdin。**绝不**出现在：命令行字符串（`{{SUDO_PASS}}` 占位符路径除外，需文档提示）、
   工具回执、status 输出、钩子输出、日志。
2. **拼进远程 shell 的任何动态 id/路径必须过 `shQuote` 或白名单正则**（任务 id：`^[A-Za-z0-9._-]{1,80}$`）。
3. **远程路径必须经 `resolveRemotePath`**（拒绝 Windows 路径、相对路径需 root）。
4. **配置文件含 sudo 密码时是明文**（chmod 600 + 回执脱敏是既有缓解）；插件不拦截本地工具，
   本地进程读配置文件不受插件约束——凭据落盘与否由用户在 sudoPass/NOPASSWD/弹窗间自行权衡。
5. **首连自动接受主机指纹**（accept-new）；指纹变化会触发明确指引而非静默重写。
