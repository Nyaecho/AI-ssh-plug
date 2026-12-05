---
name: remote-ssh
description: 远程主机操作手册。当用户要求在远程/SSH 主机上执行命令、读写远程文件、本机⇄远程互传文件、查看远程屏幕（截图/标注）、操作远程 GUI 程序（窗口截图/点击/键盘输入自动化）时读取本手册并按其调用 rssh。仅涉及本地操作时不使用本 skill。
---

# rssh — 带工作区配置的 ssh（agent 用 Bash 直接调用）

**除 `--set` 外，rssh 之后的一切原样传入远程**——没有子命令动词，把你会的 shell 手艺直接用：

```bash
rssh npm test                          # 远程执行；退出码透传
rssh "cd /var/app && git pull && npm install"   # 复合命令整行传入
cat notes.txt | rssh "grep -rn 关键词 src/"      # 管道 stdin 直通
rssh "tar cf - dist" | tar xf -        # 目录远程→本地（二进制直通）
tar cf - assets | rssh "tar xf - -C /srv/www"   # 本地→远程
rssh "cat app.png" > shot.png          # 二进制文件拉取（本地重定向）
```

## 语义（镜像本地 Bash 工具，无需重新学习）

- **cd 延续**：命令成功（rc=0）时最终目录延续到下次 `rssh`；失败不延续。
- **env 不延续**：每次调用环境干净。需要环境显式写：`rssh "source .venv/bin/activate && python x.py"`。
- **stdin/stdout 二进制直通**：管道与本地重定向对二进制安全（tar/base64/cat 任意组合）。
- **退出码透传**：远程 rc 就是 Bash 工具看到的 rc。
- **无内部超时**：前台存活期由 Bash 工具 timeout 参数管（默认 120s，可调 600s），后台不限；连接死亡由 ssh 保活 ~45s 自断。环境变量 `ZCODE_RSSH_TIMEOUT_MS` 可设显式上限。

## 常用操作对照（shell 手艺，非子命令）

| 目标 | 写法 |
|---|---|
| 读文件 | `rssh cat /path/f`；分页 `rssh "sed -n '100,150p' /path/f"`；带行号 `rssh cat -n /path/f` |
| 写文件 | `rssh "mkdir -p /d && cat > /d/f" << 'EOF' ... EOF`（父目录自建） |
| 改一处 | `rssh "sed -i 's/old/new/g' f"`；复杂编辑先 `rssh cat f` 拉回本地编辑再 heredoc 写回 |
| 找文件 | `rssh "find /root -name '*.ts' -not -path '*/node_modules/*'"` |
| 搜内容 | `rssh "rg -n 'pattern' /root 2>/dev/null || grep -rnE 'pattern' /root"` |
| 列目录 | `rssh ls -la /dir` |
| 测连通 | `rssh echo ok` |

## 长任务

直接用 Bash 工具的 `run_in_background` 跑 `rssh <长命令>`——宿主在命令结束时自动唤醒你，
输出流式进宿主缓冲可随时查看，退出码即远程 rc。注意：会话关闭或网络断开时远程进程随 ssh 一起终止
（网络波动是小概率事件，不做专门机制；确需长时间挂机前自行用 `nohup`/`setsid` 兜底）。

## 配置：rssh --set（唯一元操作）

```bash
rssh --set host=服务器别名 root=/远程/项目路径     # 首次配置（写 <workspace>/.zcode/remote-workspace.json）
rssh --set sudoPass=... sudoPrompt=false          # 提权配置（sudoPrompt=false 关闭弹窗）
rssh --set profile=dev host=dev1 root=/a          # 增改命名档案；removeProfile=dev 删除档案
ZCODE_REMOTE_DEFAULT_PROFILE=dev rssh git status  # 切换档案（本条命令生效）
```

- 配置文件自动按工作区向上解析；字段级合并（未提供的沿用旧值，`root=`/`sudoPass=` 空值清除）。
- **sudo 提权**：已配 sudoPass 直接写 `sudo <命令>`（密码经 stdin 自动注入，不进命令行；只注入含
  sudo 或 {{SUDO_PASS}} 的命令，其余命令 stdin 原样直通）；
  未配置且 Windows 本机时需密码会弹输入框（含「保存密码」复选框——用户勾选则密码验证通过后以
  DPAPI 加密写入本次调用解析到的配置文件（sudoPass 值为带版本前缀的密文），此后该工作区不再
  弹窗；不勾选则每次都弹，频繁 sudo 请 `--set sudoPass` 或 NOPASSWD）。配置文件可安全同步/备份，
  跨机器/跨用户解密会报明确错误，重新保存即可。密码错误会明确报错，**不要立即重试**（连续错误可能触发锁定）。

## 远程屏幕：--shot / --annotate（落盘 <workspace>/.zcode/shot/，短名可随时清理）

```bash
rssh --shot clock                # → .zcode/shot/clock.png；回执给绝对路径 → 用 Read 工具看图
rssh --annotate --imgw=1920 --imgh=1080
```

- 截图名字给**有含义的短名**（clock、login-btn…），省略则用 HHmmss 时间名；同名覆盖（scratch 性质）。
- 标注两步：①本地 Write `.zcode/shot/marks.json`（`[{x,y,w,h,label?}...]`，坐标取自刚才截图）；
  ②`rssh --annotate`（marks 缺省读该文件；`--imgw/--imgh` 传截图 PNG 宽高，自动等比换算物理屏幕）。
- 标注画在**用户正在看的物理屏幕**上（红框+编号，透明点击穿透不抢焦点，默认 5s 自愈消退，--dur 可调）——仅教学/指认场景使用。
- `--max-width=N` 降采样（需远程 ImageMagick）；`--display=:0` 指定显示器。
- 这两个动词走 Unix（DISPLAY/Wayland），**Windows 远程不可用**——Windows 用下面的 --ua* 族。

## 远程 GUI 自动化：--ua*（Windows 远程专用；VM 内应用的截图/点击/键盘）

前提：远程是 Windows（默认 shell 为 Git Bash）。先跑一次 `rssh --ua-setup`（幂等）：把 GUI 引擎
（mouse2.ps1）推到远端 `<uaDir>/`（缺省 = root 去尾斜杠 + `/ua`，可用 `rssh --set uaDir=/远程/ua路径` 覆盖），
并创建交互计划任务 **umouse2**（步骤引擎）与 **uajob**（GUI 启动器）——任务跑在控制台会话，
GUI 窗口在远程桌面上真实可见；ssh 会话直拉 GUI 无桌面，所以启动程序要走 `--ualaunch`。

```bash
rssh --ua-setup                        # 一次性布防（幂等，可重复跑）
rssh --ualaunch notepad                # 把 GUI 程序拉到控制台会话（Start-Process，参数跟在 exe 后）
rssh --uashot notepad demo1            # 激活窗口→只截该窗口→PNG 落 .zcode/shot/ua/demo1.png，
                                       #   stdout 打印元数据 JSON（rect/imgw/imgh/hwnd/activated/title/png 路径）
rssh --uaclick notepad 300 200         # 按【截图坐标系】点击（自动换算物理坐标；先激活再点；dbl=双击 r=右键）
rssh --uakey notepad 13                # 激活窗口后敲单键（vk=虚拟键码）
rssh --uauni 65                        # 向前台窗口注入 Unicode 字符（65='A'，也可直接给字符）
rssh --uacombo 17 65                   # 组合键（Ctrl=17 Alt=18 Shift=16 Win=91）
rssh --ua steps.json [--ua-pull]       # 批量步骤；--ua-pull 把步骤里 name 对应 PNG 全部拉回 .zcode/shot/ua/
```

**典型 agent 循环**：`--ualaunch <exe>` 启动 → `--uashot <win> tag` → Read 看 PNG + 元数据算坐标 →
`--uaclick/--uakey/--uauni/--uacombo` 操作 → 再 `--uashot` 验证。坐标永远是最近一次该窗口 appshot
截图里的像素坐标（元数据的 imgw/imgh 是缩放基准）。

常用 vk 速查：Enter=13 Esc=27 Tab=9 Backspace=8 Del=46 方向键=37/38/39/40 F5=116；
组合键修饰：Ctrl=17 Alt=18 Shift=16 Win=91。

批量 steps.json（数组，元素=步骤对象）：`{"t":"appshot","win":"<进程名或标题子串>","name":"tag"}`、
`{"t":"appclick|appdbl|aprclick","win":...,"x":...,"y":...}`（截图坐标→自动激活+换算物理坐标）、
`{"t":"appkey","win":...,"vk":...}`、`{"t":"uni","c":<码点>}`、`{"t":"combo","m":<修饰vk>,"k":<键vk>}`、
`{"t":"key","vk":...}`、`{"t":"wait","ms":800}`、`{"t":"shot","name":"tag"}`（全屏）。
产物 name 仅限字母/数字/`_`/`-`/`.`（≤40 字符），带不带 `.png` 后缀均可（推送前统一剥除，
远端按 `<name>.png` 落盘）。

坑与约定：

- **组合键前先点一下**：`--uashot` 的窗口激活会轻敲 Alt，记事本等应用的菜单栏会留住键盘焦点，
  紧跟的 `--uacombo` 会被菜单吞掉——combo 前先 `--uaclick` 客户区（批量 steps 里 appclick 在
  combo 前则天然无此问题）。
- `--uauni/--uacombo` 打给**当前前台窗口**（不激活）；`--uaclick/--uakey` 才做激活。
- `--ualaunch` 每次重写远端 job.ps1（scratch 语义）；启动失败会以 EXC 形式回报（exit 3）。
- 退出码：0 成功；2 用法/缺 --ua-setup；3 日志含 EXC（步骤异常）/-FAIL（窗口找不到）；
  4 done 标记轮询超时（30s，批量按 wait 总和自动放宽）。
- win 匹配：进程名（`notepad`、`mspaint`，忽略大小写，可带 .exe）或窗口标题子串；多窗口取最大者。
  核对进程名：`rssh "MSYS_NO_PATHCONV=1 tasklist | grep -i <名>"`。

## 错误契约（防重试循环）

- **不可重试**（按指引行动）：未配置（exit 3，先 `rssh --set host=...`）；sudo 密码错误/取消。
- **可重试**：ssh 连接失败/超时（exit 255）——最多再试 1 次，仍失败即报告用户，不要循环。
- 退出码：0 成功；2 用法错误；3 未配置；127 shim 失联（重装：插件目录 `node bin/rssh.mjs setup`）；255 ssh 基础设施失败。
- 安装类操作（setup/uninstall/config 弹窗）不经 shim：`node <插件路径>/bin/rssh.mjs setup|uninstall|config`。

## 未配置时（防退化指引）

任意命令报 exit 3 = 尚未配置。**不要退而写本地脚本（python/paramiko）模拟远程**——配置一步即可继续：

```bash
rssh --set host=<别名> [root=/远程/绝对/路径]    # 向用户要主机与根目录后立即执行
# 然后重跑刚才的 rssh 命令继续原任务（配置按工作区自动解析）
```

弹窗配置（可选）：`node "<插件路径>/bin/rssh.mjs" config`（弹窗由用户填写 host 与远程根目录）。
