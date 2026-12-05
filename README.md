# remote-ssh — agent 的 SSH 通道（rssh CLI）

一条替 agent 维护好的 SSH 通道，形态是**带工作区配置的 ssh**：agent 用 Bash 工具直接调用
`rssh`，**除少量元操作旗标（--set/--shot/--annotate/--ua\*）外，之后的一切原样传入远程**——
没有子命令动词，agent 把本地 shell 手艺（管道、heredoc、tar、重定向）原封不动用在远程。

- **不强制、不接管**：插件不拦截、不引导 agent 的任何本地操作；本地可以零开发环境，也可以
  本机/远程混合协作，目标机器由命令行显式选择（`rssh <命令>` = 远端；无前缀 = 本地）。
- **远程机器**只需要 sshd，只承担命令本身的算力，不跑 ZCode/agent。
- **0.x 时代的 MCP 工具面已全面退役归档**（git 历史）；1.0.0 起 = rssh CLI + skill 手册（无钩子、
  无 MCP）；1.1.0 增 `--ua*` Windows 远程 GUI 自动化。

## 工作原理

```
ZCode（本地）
 ├── Bash 工具 → rssh（shim → node bin/rssh.mjs）──系统 ssh 客户端──► 远程 sshd
 │     ├─ 配置自动解析：<workspace>/.zcode/remote-workspace.json → 上级目录 → ~/.zcode/
 │     ├─ ControlMaster 连接复用（Windows 原生 OpenSSH 自动探测关闭并降级）
 │     └─ cd 延续（成功 rc=0 才延续）/ 退出码透传 / stdin/stdout 二进制直通
 └── remote-ssh skill：用法手册按需加载（shell 手艺对照表、错误契约、防退化指引）
```

## 快速开始

```bash
node "<插件路径>/bin/rssh.mjs" setup          # 安装（幂等）：~/.bashrc PATH 行 +
                                              # Windows 用户 PATH + ~/.zcode-rssh/（shim+指针）
rssh --set host=<别名> root=/远程/项目路径     # 配置（写工作区配置文件，字段级合并）
rssh echo ok                                  # 验证连通
rssh ls -la && rssh "git pull && npm test"    # 干活
```

仅支持密钥/ssh-agent 免密登录，不支持交互式密码登录。

## 语义（镜像本地 Bash 工具）

| | |
|---|---|
| cd 延续 | 命令成功（rc=0）时最终目录延续到下次 rssh；失败不延续 |
| env | 每次干净；需要环境显式写（`rssh "source .venv/bin/activate && ..."`） |
| stdin/stdout | 二进制直通：`rssh "tar cf - dist" \| tar xf -`、`rssh "cat a.png" > a.png` |
| 退出码 | 远程 rc 透传 |
| 超时 | **无内部超时**——前台由 Bash 工具 timeout 参数管，后台不限；ssh 保活兜底；`ZCODE_RSSH_TIMEOUT_MS` 可设上限 |

## 配置：rssh --set

```bash
rssh --set host=<别名> [root=/远程/路径]          # 默认主机（host 必填；root 空值=清除）
rssh --set sudoPass=... sudoPrompt=false         # 提权（密码仅经 stdin，绝不进命令行/argv）
rssh --set profile=dev host=dev1 root=/a         # 增改命名档案；removeProfile=dev 删除
ZCODE_REMOTE_DEFAULT_PROFILE=dev rssh git status # 档案切换（本命令生效）
```

- sudo：已配 sudoPass 直接写 `sudo <命令>` 自动提权；未配置时 Windows 本机会弹窗要密码
  （CLI 无跨调用缓存，每次验证）；也可用 sudoers NOPASSWD。密码错误明确报错，勿连续重试。

## 截图与标注（落盘 <workspace>/.zcode/shot/，短名可随手清理）

```bash
rssh --shot clock          # → .zcode/shot/clock.png（缺省 HHmmss 时间名）→ Read 工具看图
rssh --annotate --imgw=1920 --imgh=1080   # marks.json（同目录固定名，Write 覆盖式更新）
```

标注画在用户正在看的物理屏幕上（红框+编号、透明点击穿透、默认 5s 消退）——仅教学/指认场景。

## 远程 GUI 自动化：--ua\*（Windows 远程专用）

`--shot/--annotate` 走 Unix（DISPLAY/Wayland）；远程是 Windows 时用 `--ua*` 动词族操作 VM 内
GUI 程序（截图/点击/键盘）：先 `rssh --ua-setup` 布防（推送步骤引擎 + 建交互计划任务），再
`--ualaunch`（把 GUI 程序拉到控制台会话）→ `--uashot`（窗口截图+元数据）→ `--uaclick/--uakey/
--uauni/--uacombo`（操作）→ `--uashot` 验证，或 `--ua steps.json` 批量执行。用法与 agent 循环
详见 remote-ssh skill「远程 GUI 自动化」段。

## 长任务

Bash 工具的 `run_in_background` 直跑 `rssh <长命令>`：宿主完成自动唤醒、输出流式可查、
退出码即远程 rc。不做额外任务机制（网络波动属小概率事件；确需挂机自行 nohup/setsid）。

## 未配置时（防退化）

任意命令报 exit 3 = 未配置。报错自带闭环指引（要主机 → `--set` → 重跑原命令），并明示
**不要退而写本地脚本（python/paramiko）模拟远程**。用法细节见 `remote-ssh` skill（按需加载）。

## 组件清单

```
bin/rssh.mjs            入口：--set/--shot/--annotate 元操作 + --ua* GUI 自动化动词族 + 透传 exec
lib/                    领域库（配置解析/ssh 执行/sudo 通道/截图级联/标注/GUI 自动化/安装布局；零 npm 依赖）
skills/remote-ssh/      用法手册（agent 按需读取）
tools/mouse2.ps1        --ua* 的远端步骤引擎（--ua-setup 推送到远端 <uaDir>/；本机仅存资产）
commands/               /remote-setup、/remote-status、/help（仅插件安装时可用）
~/.zcode/skills/        手册用户级安装（setup 负责，插件卸载后仍被 agent 发现）
~/.zcode-rssh/          安装产物：bin/rssh shim、source.txt 指针、state/（cwd 延续、CM socket）
```

## 开发与维护

```bash
npm run check   # 语法/JSON/版本一致性
npm test        # 单元测试（无需真实 ssh 主机）
```

- 0.x 的 MCP 架构（20 工具、stdio JSON-RPC、任务/通知 sweep）已归档于 git 历史；
  docs/ARCHITECTURE.md 与 docs/DEVELOPMENT.md 保留作设计判例参考（MCP 时代章节已注记）。
- 宿主插件缓存更新后需重启会话生效。
