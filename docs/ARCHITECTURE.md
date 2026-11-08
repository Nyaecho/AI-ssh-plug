# remote-ssh 架构说明

> 面向维护者。用户向的使用文档见 [README](../README.md)，协作规范见 [DEVELOPMENT](./DEVELOPMENT.md)。

## 1. 系统总览

```
┌─ ZCode 宿主 ───────────────────────────────────────────────────────────────────┐
│  主代理 / 子代理                                                               │
│    │ 本地工具(Bash/Read/Write/Edit/ApplyPatch/Glob/Grep)   远程工具(mcp__*)    │
└────┼──────────────────────────────┼────────────────────────────────────────────┘
     │ PreToolUse 钩子               │ MCP (stdio JSON-RPC)
     ▼                              ▼
  scripts/pre-tool-use.mjs      scripts/mcp-server.mjs   ← 并发分发
  scripts/workspace-context.mjs   │ 工具契约: scripts/tool-defs.mjs
                                  ▼
     │ 全部复用                lib/（领域逻辑，纯函数为主）
     ▼                              │
  系统 ssh 客户端 ◄─────────────────┘（每次调用一条 ssh 连接）
     │ 密钥/别名复用 ~/.ssh，凭据零存储
     ▼
  远程主机 sshd ──► 项目文件 / 命令 / ~/.remote-ssh-tasks/（后台任务登记）
```

三条设计主线，理解它们就理解了整个插件：

1. **引导 + 强制**：钩子把本地工具的调用 deny 掉并在理由中给出对应远程工具（引导），
   同时 MCP 提供完整的远程等价工具（能力），两者缺一不可。
2. **宿主进程内零状态**：MCP 服务器与钩子都是短命/无状态进程，一切持久状态放两处——
   本地 `<workspace>/.zcode/remote-workspace.json`（配置）与远程 `~/.remote-ssh-tasks/`（任务）。
   服务器重启、会话重开、断网都不丢语义。
3. **零 npm 依赖**：所有远程操作都编译成"一条 ssh 命令 + 可选 stdin"，由 `lib/` 的纯函数构建，
   保证可移植、可单测、可推理。

## 2. 进程模型

| 进程 | 生命周期 | 职责 |
| --- | --- | --- |
| `mcp-server.mjs` | 宿主启动插件时拉起，常驻 | 并发处理 tools/call；把参数编译为 ssh 命令；版本号从清单读取 |
| `pre-tool-use.mjs` | 每次工具调用一次 | 解析 stdin 载荷 → 查配置 → 白名单放行或 deny（fail-open） |
| `workspace-context.mjs` | 每条用户消息 / 会话启动 | 注入远程工作区上下文、未读任务通知（按工作区隔离）、远程项目简报 |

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
 ├── local-allow.mjs 本地白名单（localAllow/内置可视化目录）      （依赖：仅 node:path）
 ├── transfer.mjs    本地目录递归枚举 walkLocal                  （依赖：仅 node 内置）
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
             → PreToolUse 钩子对该命令模式放行（^ssh 开头 + __remote-ssh-task-watch__ 标记，双条件）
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

## 6. 安全不变量（修改代码时必须保持）

1. **sudo 密码只允许出现在**：配置文件（chmod 600）、`ZCODE_REMOTE_SUDO_PASS` 环境变量、
   ssh 进程的 stdin。**绝不**出现在：命令行字符串（`{{SUDO_PASS}}` 占位符路径除外，需文档提示）、
   工具回执、status 输出、钩子输出、日志。
2. **拼进远程 shell 的任何动态 id/路径必须过 `shQuote` 或白名单正则**（任务 id：`^[A-Za-z0-9._-]{1,80}$`）。
3. **远程路径必须经 `resolveRemotePath`**（拒绝 Windows 路径、相对路径需 root）。
4. **本地白名单是便捷性设计，不是安全边界**；`enforce=false` 时本地文件（含 sudoPass）可被读取，需文档提示。
5. **首连自动接受主机指纹**（accept-new）；指纹变化会触发明确指引而非静默重写。
