# remote-ssh 开发规范

> 面向贡献者/维护者的协作与编码规范。架构与数据流见 [ARCHITECTURE](./ARCHITECTURE.md)。


> **归档注记（1.0.0）**：0.x 时代的 MCP 服务器面（20 工具 / stdio JSON-RPC / 任务与通知体系）已全面退役，
> 本文相应章节保留作设计判例与历史参考；现役架构见 README 与 remote-ssh skill。
> 现役面 = rssh CLI（bin/ + lib/rssh.mjs）+ skill 手册 + SessionStart 自愈钩子。

## 1. 环境与常用命令

- 本地需要：Node.js ≥ 18（开发机建议 ≥ 20）、OpenSSH 客户端。**不需要 npm install**（零运行时依赖）。
- 远程测试主机：任意 POSIX + sshd（可选；测试套件本身不依赖真实主机）。

```bash
npm run check   # 语法检查所有 .mjs + JSON 校验 + 版本一致性 + 工具定义/处理器对应
npm test        # node --test test/（单元 + 集成，约 30s）
```

两者全绿才有资格提交变更。`tools/check.mjs` 是轻量门禁，测试是行为保障。

## 2. 目录与职责边界

```
.zcode-plugin/plugin.json   插件清单（版本的唯一权威来源）
.mcp.json / hooks/hooks.json / commands/   宿主注册声明（改动需谨慎核对 schema）
lib/        领域逻辑：纯函数优先，可单测，禁止 import scripts/
scripts/    进程入口：mcp-server（协议+处理器）、tool-defs（工具契约数据）、两个钩子
test/       node:test 套件（unit 纯函数；integration 真实进程 spawn）
tools/      开发辅助（check.mjs）与远端资产（mouse2.ps1：--ua* 步骤引擎，--ua-setup 推送；
            改动需重跑 --ua-setup 才在远端生效）
docs/       架构与规范（本目录）
```

分层规则（评审第一准则）：

- `scripts/` 只做编排：解析输入 → 调 lib → 组织输出。出现超过 ~5 行的"领域逻辑"就该下沉到 lib。
- lib 内部依赖必须无环、只向更底层模块依赖（依赖图见 ARCHITECTURE §3）。
- 新增远程 shell 命令**必须**先在 lib 写成纯函数构建器 + 单测，再由 scripts 调用。禁止在
  scripts 里手拼命令字符串。

## 3. 编码规范

- **模块**：ESM（`.mjs`）、双引号、无分号风格跟随现有文件、2 空格缩进。
- **命名**：文件 kebab-case；远程命令构建器 `xxxCommand()`；解析器 `parseXxx()`；布尔判断 `isXxx()`。
- **注释**：模块头一句话职责；导出函数写"为什么/约束"，不写"做了什么"；中文注释允许并鼓励
  （项目默认中文语境），面向模型的工具描述必须中文。
- **错误处理**（0.12.2 起错误通道统一；§11 第一项已清偿）：
  - **工具失败**一律经 `fail()` 抛出——它是 mcp-server.mjs 内工具失败类 throw 的唯一构造出口，
    `handleRequest` 的 catch 是唯一 isError 转换点。三种形态（产物文案均为历史形态逐字保留）：
    `fail(message)`（本地校验/前置失败，message 已是含下一步动作的定形文案）；
    `fail(prefix, r, config?)`（远程基础设施失败，自动拼 stderr + `sshErrorHint` 解读，传 config
    时顺带作废 sudo 弹窗缓存）；`fail(prefix, r, config, { partialStdout, timedOut })`（exec
    失败/超时富上下文：回带已收到的部分输出与超时指引）。
  - **例外（观测型负结果）**：不走 throw 通道，直接 `return { text, isError: true }`——现有两处：
    exec 的命令退出码非零（ssh 本身成功，`[exit N]` 是业务结果）、status 的连接失败（探测并报告
    连接状况本就是 status 的职责）。判据：**工具自身承诺的事是否已完成**——完成了、只是结果为负
    → 观测结果；没完成 → 工具失败。
  - lib/ 的校验类构建器（`assertTaskId`、`resolveRemotePath`、`applyEditReplacement`、
    `mergeHostFields`、walkLocal 上限）抛定形文案（单测逐字钉住），mcp-server 不包裹；
    其 Error 同样经 catch 转换为 isError。
  - 钩子一律 fail-open：`try/catch` 兜底 `process.exit(0)`；
  - 面向 agent 的错误信息要给出**下一步动作**（"请重新 read"/"请用 task_start"），不只是描述失败。
- **禁止**：`eval`/`new Function`、运行时 npm 依赖、在命令行字符串中拼接密码/机密、
  绕过 `shQuote` 的动态 shell 拼接。
- **超时**：任何 ssh 调用都要显式想清楚超时。工具处理器内默认 25s（宿主 ~30s 上限），
  特殊路径（互传 300s、status 20s、钩子内 15s/连接 3s）需注释说明理由。

## 4. 安全不变量（见 ARCHITECTURE §6，此处为检查清单）

提交前自问：

- [ ] sudo 密码没有出现在命令行/回执/status/钩子输出/日志的任何新路径上？
- [ ] 拼进远程 shell 的动态值（id、路径、名字）过了 `shQuote` 或白名单正则？
- [ ] 远程路径过 `resolveRemotePath`？本地路径过白名单判断？
- [ ] 新钩子 fail-open？输出只含 schema 认可的键？
- [ ] 新工具的失败路径不会留下半成品状态（对照 download 的"成功才落盘"）？

## 5. 功能扩展 checklist

### 5.1 新增 MCP 工具
1. `scripts/tool-defs.mjs`：定义 name/description/inputSchema——**description 是教模型用对工具的主要渠道**，
   写清楚：做什么、参数语义、超时行为、失败时该怎么办。
2. `lib/` 中实现命令构建器（纯函数）+ 单测（含对抗样本：特殊字符、注入尝试、伪造标记）。
3. `scripts/mcp-server.mjs`：`toolXxx()` 处理器（`requireActiveConfig` → 构建 → `sshRun` → `fail`/成功文案），
   注册进 `handlers`。
4. 集成测试：未配置、参数校验失败、主机不可达三条路径 + 成功路径（可 mock 则 mock）。
5. 同步 README 工具表（工具清单/能力描述）。

完整判例：screenshot（0.16.0，第 19 个）与 annotate（0.17.0，第 20 个）均按本 checklist 走完——
annotate 的三步法落点：lib/annotate.mjs（标记消毒/覆盖窗脚本构建/环境发现/失败分类，对抗单测）→
toolAnnotate 处理器（预检 + setsid 启动两段 sshRun）→ 集成三路径（未配置/marks 缺失/主机不可达）。

### 5.2 新增钩子
1. `hooks/hooks.json` 注册（事件名必须是七种之一；matcher 是区分大小写的正则；timeout 单位是秒）。
2. `scripts/` 新钩子脚本：stdin JSON → `resolveConfig` → 判定；**异常一律 exit 0**（stdin 读取复用 lib/stdin.mjs）。
3. 需要输出的场景核对严格 schema（上下文注入用 `hookSpecificOutput.additionalContext`；
   0.15.0 起插件只保留 task-notify 一个通知兜底钩子——新增引导/拦截类钩子需要先推翻
   "不强制重定向"的定位，属于定位级变更）。
4. 测试：无配置静默、不可达 fail-open、正常判定三态。

### 5.3 新增配置字段
触碰点固定五处，缺一就是隐性 bug：`lib/config.mjs` 的 `mergeHostFields`（字段合并/清除/校验语义，
**未提供时沿用旧值**，须配单测）→ `scripts/tool-defs.mjs` 的 set_config schema → `status` 摘要展示
→ README 配置表 → 测试（落盘、清除、越界值）。

## 6. 环境变量与诊断

| 变量 | 作用 |
| --- | --- |
| `ZCODE_REMOTE_CONFIG` | 配置文件绝对路径（覆盖目录查找链） |
| `ZCODE_REMOTE_SUDO_PASS` | sudo 密码（不落盘，优先于配置文件） |
| `ZCODE_REMOTE_DEFAULT_PROFILE` | 把配置文件中的命名档案提升为默认主机 |
| `ZCODE_REMOTE_PROMPT_DISABLED` | 禁用所有 GUI 弹窗（sudo 密码窗 + 连接配置窗） |
| `ZCODE_REMOTE_PROMPT_DEBUG` | 弹窗进程诊断信息打到 stderr（不含密码） |

**GUI 经验教训（弹窗排查实录）**：`windowsHide: true`（CREATE_NO_WINDOW）不挡系统消息框，
但会让自定义 WinForms 窗体在部分环境**静默不可见**——消息循环正常、定时器照跑、窗口对象存在，
唯独屏幕上没有。所以：本插件弹窗一律 `windowsHide: false` + `-WindowStyle Hidden`；
"机制自检通过"≠"窗口可见"，排查 GUI 问题用编号对照实验 + 用户口头确认，不要相信进程级指标。

## 7. 版本与发布流程

- 语义化版本：功能 → minor，修复/内部重构 → patch。版本号写在三处且必须一致
  （`npm run check` 会核对）：`.zcode-plugin/plugin.json`（权威）、`../marketplace.json` 条目、`package.json`。
  `serverInfo` 运行时读清单，不用手改。
- 发布（本地测试市场）：
  1. 改源码 + 升版本 + `npm run check && npm test` 全绿；
  2. 通知用户在 ZCode 中：插件市场 → 市场源 → **刷新该市场** → 个人 → 插件详情 → **更新**；
  3. 源码改动不热更新——市场刷新只更新目录，安装副本要等"更新"动作。
- 更新已装插件时保持市场名（`dev-zcode-pulgs`）与插件名不变，避免产生重复身份。

## 8. 测试规范

- 框架：node:test + node:assert/strict，无第三方依赖。
- **单元**（`test/unit.test.mjs`）：命令构建器必须有对抗样本——引号/分号注入、伪造标记
  （参考 `splitCksum` 的对抗用例）、兄弟路径前缀。
- **集成**（`test/integration.test.mjs`）：真实 spawn 进程；主机不可达用 `nonexistent.invalid`
  （DNS 快速失败）或 `10.255.255.1`（不可路由，用于并发验证）；测试工作区不得预置 `.zcode/` 配置
  （会改变 `set_config` 的落点优先级——已知的坑）。
- Windows 注意：子进程句柄释放有竞态，清理临时目录用延迟 + try/catch 兜底，失败不判测试失败。
- 真实 SSH 链路（sudo 注入/互传/Stop 唤醒/并发冲突）无法在本套件覆盖，属于**用户实测项**，
  发布说明中要保持"待实测"标注直到用户回报结果。
- sudo 弹窗密码验证（0.14.0 快速失败）同理：输错密码单发明确报错（文案带"第 N 次连续错误"）、
  跨调用重试（下次弹窗按失败计数自带 note 提示，成功验证清零）、`clear_sudo_cache` 清缓存后
  重新弹窗（计数保留）、取消即败、NOPASSWD 主机不弹窗不探针、探针超时预算（弹窗 20s + 探针 5s
  = 25s < 宿主 ~30s；预检先行于弹窗，健康主机典型 1-3s，总预算按弹窗+探针段计）——
  单测只钉住探针命令构建（含 LC_ALL=C locale 免疫）/认证失败分类/
  三态判定（`classifySudoVerifyResult`）/失败计数与 sudoRetryNote/弹窗默认与 note 两态文案，
  弹窗→探针→缓存的端到端时序需真实主机实测。测试套件绝不允许真弹 PowerShell 窗
  （集成测试统一 `ZCODE_REMOTE_PROMPT_DISABLED=1`）。
- screenshot 的 GNOME portal 分支（0.17.0 备胎棒）同理分层：
  **真机已实证**（直接采信的事实）：GNOME 47+/50 封杀 `org.gnome.Shell.Screenshot` dbus 直连
  （Ubuntu 26.04 / GNOME 50.1 返回 `GDBus.Error:AccessDenied: Screenshot is not allowed`——旧第 4
  分支在新系统必失败）；portal 备胎的最小 python/Gio 脚本形态真机验证可用（非沙盒进程
  interactive:false 无弹窗，Response=0 拿 file:// URI）。**单测钉住的**：portal 脚本构建断言
  （stdout 纯净——全脚本 sys.stdout 仅 buffer.write/flush 一对、无 print；handle_token/unquote/
  读回即删在脚本中；哨兵标记与退出码经 lib 常量与 parseScreenshotFailure 两端同源）、失败形态
  矩阵、级联全脚本 `sh -n` 语法与 portal 脚本 `py_compile` 自检、分支4 骨架运行时冒烟
  （成功透传/失败退出码 `exit "$PC"` 传播/临时文件清理——真 sh + PATH 桩 python3 + perl 造的
  AF_UNIX socket 过入场守卫，无 socket 能力的环境跳过）、会话探测顺序与无会话场景运行时形态
  （OD/OW 采集先于 DISPLAY 兜底导出——顺序即语义；真 sh + PATH 桩环境断言 exit 61 + no-session
  标记，修复前实证恒 60 误报缺工具）。**E3 修复棒单测钉住的**（0.17.x，管道堵口+会话类型守卫）：
  级联静态断言（`采集器 | finish` 管道形态绝迹、五采集分支统一 `$T` 中转、WL 判据单源且先于
  分支 2/3、CAPFAIL 登记链与终判序 no-session→capture-failed→no-tool）、采集器真实失败运行时形态
  （真 sh + 桩 import exit 1 → capture-failed 67 + stdout 空——修复前实证被管道吞成 exit 0 空
  stdout 假成功）、纯 X11 守卫不误伤（真 sh + 桩 import 成功 → 分支3 可达 exit 0 PNG 透传）、
  Wayland 会话跳过分支3（真 sh + 哨兵桩 import → OW 在场时绝不被调用，落 no-tool 60）、grim 失败
  路径衔接三分支（portal 兜底成功 / portal 入场但 python 失败 → EXIT_PORTAL_DEPS 原样传播 /
  portal 不可入场 → capture-failed 67）、capture-failed 形态解析矩阵（标记/退出码双判据、换装+
  portal 指引、xauth 精准形态优先）。**真机待实测项**
  （E2E 归评估员/用户）：portal 在真机的插件级端到端（回执出图）、~/图片 源文件清理实测、
  失败形态（被拒/取消/超时/无文件/缺 gi）的真实触发与文案核对、GNOME 50.1 上旧直连确删后
  级联仍出图；E3 增补真机项：Wayland 真机会话（GNOME/KDE）screenshot 不再走 import/maim/scrot
  且 portal 备胎正常出图、纯 X11 真机采集器真实失败时 capture-failed 文案核对。
- UA 域（--ua\*，1.1.0）的分层：**单测钉住的**——uaDirFor 派生优先级、uaDirWindows 形态换算、
  uaLogProblems 命中/零误报矩阵、normalizeUaSteps 的 name 剥 .png 与白名单（防远端
  out/<name>.png 两头错位）、mouse2.ps1 静态断言（资产根必须 $PSScriptRoot 派生、硬编码
  机器路径绝迹——1.1.0 修正的防回归；Resolve-AppStep 换算单源；steps2/log2/done2 协议名
  两端同源）+ PowerShell AST Parser 语法自检（对应 screenshot 的 sh -n / py_compile 先例，
  无 powershell 环境跳过）。**真机待实测项**（引擎与任务的交互行为无法离线构造）：
  --ua-setup 布防→全动词循环端到端（MSYS 路径转换双保险、schtasks /it /rl HIGHEST 交互任务、
  窗口激活/DPI/Alt 焦点坑）、mouse2.ps1 引擎级重构（Resolve-AppStep 提取）后的行为复核。

## 9. 已知边界（改动前先读）

- 宿主对单次工具调用 ~30s 超时、后台 Bash 任务结束时宿主会唤醒 agent（看门狗依赖此能力）——所有"等待/唤醒"设计围绕这两个事实。
- 远程默认支持 POSIX 主机与 POSIX 登录 shell（fish/csh 会告警）；--ua\* 动词族是唯一例外，
  专为 Windows 远程（默认 shell 为 Git Bash）设计，其余动词不假定 Windows。
- 后台任务的主动唤醒依赖看门狗（本地 ssh + 宿主后台任务机制）；看门狗未启动时只有"下一次对话兜底注入"。
- 单工作区单主机；互传是单次复制而非同步；Windows OpenSSH 无连接复用。

## 10. 文档同步

代码与文档的失真是本插件真实发生过的事故类别（0.12.1 一次清偿 4 处判例）。核对纪律如下，
每条都是判定式的：改动命中下列任一情形，就必须在同一提交内完成对账，不存在"尽量/适当"。

判例（失真形态 → 教训）：

1. **README「组件清单」漏文件**：lib/prompt.mjs、scripts/tool-defs.mjs 自基线起就存在却未列入；
   lib/format.mjs、lib/stdin.mjs、lib/probe.mjs、lib/log.mjs 重构新增后清单也没跟上。
   教训：增删 lib/scripts 文件时，同一提交内对账 README「组件清单」与 ARCHITECTURE §3 依赖图。
2. **commands/help.md 工具清单过时 + 废弃字段指导**：只列 8/16 个工具；"恢复本地模式"仍教
   把配置中 enforce 设为 false，而 enforce 已降级为兼容别名（现用字段是 mode）。
   教训：改工具集时同步 help.md 工具清单；改配置字段语义时同步全部 commands/ 指导文案。
3. **README 拦截范围表述漂移**：hooks.json 的 matcher 已含 ApplyPatch，README 两处拦截枚举未列。
   教训：改 matcher 时同步 README 拦截范围枚举（白名单放行集合另以 pre-tool-use.mjs 的
   PATH_FIELDS 为准，两者不是同一个集合）。
4. **tool-defs waitMs 描述与实现漂移**：描述文本曾写 1000-25000，实现实为 0-25000 钳制
   （文本已在重构中勘误）。教训：改数值钳制/默认值时同步 tool-defs 描述文本（人工耦合点登记见 §11）。

提交前 checklist（逐条判定，命中即必须做）：

- [ ] 增删/改名 `lib/`、`scripts/` 文件 → 同一提交对账 README「组件清单」与 ARCHITECTURE §3 依赖图
      （新增模块写明依赖边，以各文件顶部 import 语句实证）。
- [ ] 增删/改名 MCP 工具（`scripts/tool-defs.mjs`）→ 同步 commands/help.md 工具清单与 README 工具表述；
      `npm run check` 的"工具定义/处理器对应"项必须过。
- [ ] 增删/改名钩子或改其行为 → 同步 README「工作原理」钩子段与 ARCHITECTURE §2 进程模型
      （0.15.0 起仅剩 task-notify 通知兜底钩子；新增引导/拦截类钩子属定位级变更，先对齐定位再动手）。
- [ ] 改配置字段语义或废弃字段 → 同步 README 配置表与 commands/*.md 指导文案；指导性文字不得再以
      废弃字段为现用口径（兼容别名说明除外）。
- [ ] 改数值参数的钳制区间/默认值 → 同步 tool-defs.mjs 描述文本（登记见 §11）。

## 11. 已知偏差登记（现状记录，非规范）

本节登记现状偏差，不构成新规范；条目内标注清偿状态的以标注为准（登记史保留备查），
未标注的未解决，是否收敛属待用户决策项。

- **错误通道三形态并存**——**已解决（0.12.2，错误通道统一棒）**。
  0.12.1 时点事实调查结论（登记史，保留）：
  1. `toolExec`：远程失败/超时时 `throw` 自组文案（含失败前已收到的部分 stdout 与超时指引），不经 `fail()`；
  2. `toolStatus`：连接失败时 `return { isError: true }`（不 throw）；
  3. 其余工具：`fail(prefix, r)` 统一 `throw`（拼 stderr + `sshErrorHint`）。
  三形态对 agent 的可见行为各异；统一需扩 `fail()` 签名（携带部分输出等额外信息）或改各处文案——待用户决策。
  清偿说明（0.12.2）：形态 1 并入 `fail()` 扩展签名
  `fail(prefix, r, config, { partialStdout, timedOut })`，exec 失败/超时改走 fail()，产物文案逐字不变；
  形态 2 经定性为**观测型负结果**（status 承诺的"探测并报告"已完成）保留 `return isError`，判据写入
  DEVELOPMENT §3 与两处代码注释，不属工具失败、不并入 throw 通道；形态 3 维持。同批把全部本地
  校验/前置 throw 收敛到 `fail(message)` 消息定形形态，mcp-server 内工具失败类 throw 自此单一出口
  （lib 校验构建器的定形 throw 不在包裹范围，同经 catch 转换）。等价性证据：test/ 原样未动，
  40 tests 全绿；`grep -n "throw"` 在 mcp-server.mjs 仅剩 fail() 内部 3 个构造点。
- **tool-defs 等待/默认值描述文本与实现的人工耦合**——**已解决（0.12.3，单源化棒）**。
  0.12.2 时点事实（登记史，保留）：tool-defs.mjs 中 task_result 的"0-25000，默认 20000"是纯文本，与
  `lib/tasks.mjs` 的 `TASK_WAIT_MAX_SECONDS = 25`（构建器内秒制钳制）及 mcp-server.mjs 的 waitMs
  毫秒钳制默认（20000）之间没有一致性机制，靠人工对账；任一侧单独改动即漂移（判例见 §10 判例 4）。
  清偿说明（0.12.3）：等待默认值提升为具名常量 `TASK_RESULT_DEFAULT_WAIT_MS = 20000`（lib/tasks.mjs，
  经 common barrel 导出），mcp-server 的 clamp 默认、taskResultCommand 的秒制默认（常量/1000=20）与
  tool-defs 描述文本（"≤ 25s"/"0-25000"/"默认 20000"）全部改为经该常量（及 TASK_WAIT_MAX_SECONDS）
  引用/插值；渲染产物与历史文本逐字节一致（插值前后 tools/list 描述对比存证）。同批清偿同类的
  tail 默认值耦合：task_result"默认 80"、task_logs"默认 200" → `TASK_RESULT_DEFAULT_TAIL_LINES` /
  `TASK_LOGS_DEFAULT_TAIL_LINES`。**同批全清（0.12.3 扩权补充）**：exec 描述"约 25 秒
  超时"与 timeoutMs"1000-600000，默认 25000" → lib/ssh.mjs 超时三界 DEFAULT/MIN/MAX_TIMEOUT_MS 导出
  插值（25 秒处 = 常量/1000）；grep maxResults"默认 200" → `GREP_DEFAULT_MAX_RESULTS` 迁入
  lib/remote-fs.mjs（grepCommand 同域），mcp-server toolGrep 的内联 `?? 200` 改引用；set_config
  sudoPrompt"15 分钟" → lib/prompt.mjs `PROMPT_CACHE_MS` 导出插值（分钟 = 常量/60000）。
  （历史记录：该耦合已随 MCP 退役与弹窗改版失效——弹窗文案不再提 15 分钟（对 CLI 单进程不成立），
  跨调用免弹改为弹窗「保存密码」勾选落盘（saveSudoPassForInvoking）或 --set sudoPass。）
  渲染产物均逐字节一致（插值前后对比存证）。至此 tool-defs 全部数值型"文本×常量"耦合清偿完毕
  （read/task_logs 的 offset"从 1 开始/1 起始"属翻页约定、timeoutMs 描述中"宿主约 30s"属宿主侧
  事实，均不属本类耦合）。
- **task_start 换 id 重试路径**（scripts/mcp-server.mjs toolTaskStart）——**判定已抽纯函数并有单测
  （0.12.3）；真实主机上的 id 竞态端到端场景仍属用户实测项**。
  0.12.2 时点事实（登记史，保留）：撞 id（远程排他 mkdir 回显 E_EXISTS 哨兵）后 3 次换 id 重试的
  消费端循环内嵌 server 且无测试——构建器侧已有单测（哨兵产物、id 熵），重试/耗尽分支未被覆盖，
  因撞 id 需真实主机并行提交才能构造。
  清偿说明（0.12.3）：重试判定抽为 lib/tasks.mjs 纯函数 `isTaskIdConflict(r)`（判定=ssh 已执行 &&
  退出码非 0 && 输出含 TASK_ID_CONFLICT_MARK，与原 break 条件取反逐字等价），server 循环改调用它
  （循环结构、3 次上限、break 时机、耗尽文案"任务 id 连续冲突…"逐字不变）；unit.test.mjs 新增对抗
  矩阵单测（1 例 13 断言：stdout/stderr 两侧哨兵各测、多行杂讯中命中、非冲突失败停、code=0 停、
  failed 停、空输出/缺字段/空对象/null/undefined 一律停不抛错、两端哨兵同源）。
  收窄后的遗留：**并行提交撞 id → 换 id 重试 → 耗尽文案的真实主机端到端时序**无法在本套件构造
  （需真实 ssh 主机并行提交），仍属用户实测项——单测钉住的是重试判定决策本身，消费端循环的时序
  行为靠逐字等价迁移保障。触发条件：有真实 ssh 主机时补集成验证。
- **两处文件头注释仍用旧词"enforce"**（scripts/pre-tool-use.mjs:1、lib/local-allow.mjs:1）——
  **已解决（0.12.3，纯注释勘误）**。实际判定为 `resolveMode(config) === "remote"`（pre-tool-use.mjs:49），
  enforce 已是废弃兼容别名——属状态描述过时、非行为缺陷；两处措辞已改为与判定一致
  （"resolveMode 为 remote"），代码零变化（git diff 仅注释行）。
- **sudo 密码验证只覆盖弹窗路径，配置路径（sudoPass/环境变量）不验证**——0.13.0 起的事实记录：
  弹窗路径有交互点可承载"输错重弹"反馈，故新增 whoami 探针验证（`sudoVerifyCommand` +
  `classifySudoVerifyResult`，正确才缓存放行，上限 3 次）；配置路径无交互点，验证失败无处反馈，
  维持原行为（密码错时命令暗晦失败 → fail() 带 sshErrorHint 提示），属有意不扩权而非遗漏。
  是否给配置路径补验证（如每次会话首次使用前静默探针）属待用户决策项。
  同批修复相邻缺陷：认证失败正则族抽单源 `isSudoAuthFailure`（lib/ssh.mjs）并补单数 attempt
  形态——此前缓存密码错误时真实输出 "sudo: 1 incorrect password attempt" 不命中旧判定，
  缓存不作废、下次不重弹。
  0.14.0 更新：上文的"上限 3 次"调用内重试循环已移除——真机实测它被宿主 ~30s 工具调用超时
  吞没（用户输错密码看不到任何报错），改快速失败（单发 fail，错误文案带"第 N 次连续错误"）+
  跨调用重试（下次弹窗按进程内失败计数自带 note 提示，成功验证清零）；探针超时 10s→5s 并强制
  LC_ALL=C（locale 免疫）；同批新增 `clear_sudo_cache` 工具（主动作废弹窗缓存，计数保留）。
  本条的"配置路径不验证、是否补静默探针属待用户决策项"维持不变。
  遗留：弹窗→探针→缓存的端到端时序（输错报错/跨调用重试/取消即败/NOPASSWD 不弹窗）需真实主机
  实测，见 §8。
- **连接配置弹窗的输入框预填值未注入（占位符字面显示）**——**已解决（0.16.1，纯构建器勘误 + 单测补齐）**。
  0.15.0 交付的 promptConfigDialogScript 计算了消毒后的 safeHost/safeRoot 却从未替换 __HOST__/__ROOT__
  占位符——用户看到的配置窗口输入框里是字面占位文本。根因与 0.14.1 E1 同类（构建器改签名/占位符时
  缺端到端断言），但 E1 的教训是靠 promptLocalPassword 的 spawn 桩触达；本条清偿走纯函数单测
  （promptConfigDialogScript 预填/占位符全替换/消毒矩阵，与 promptDialogScript 同规格）——纯构建器
  不需要进程桩，直接断言产物字符串即可，0.15.0 漏补属测试纪律缺口。
  附带勘误：README 配置示例残留废弃字段 mode（0.15.0 移除 mode 时漏改示例）。
- **annotate 数值常量单源登记（0.17.0，现状记录，无漂移）**：第 20 个工具 annotate 的描述文本含
  四处数值，全部经 lib/annotate.mjs 导出常量插值：durationMs 默认/区间
  （ANNOTATE_DEFAULT_DURATION_MS=10000、ANNOTATE_MIN/MAX_DURATION_MS=1000/60000）、marks 上限
  （ANNOTATE_MAX_MARKS=8）、label 长度上限（ANNOTATE_MAX_LABEL_CHARS=40）；
  ANNOTATE_MARGIN_PX=40 只被覆盖窗脚本构建器消费、不出现在工具描述文案中（不入插值范围）。
  延续 0.12.3 确立的"文本×常量"单源约定。
- **screenshot portal 备胎常量单源登记（0.17.0，现状记录，无漂移）**：GNOME 分支换 xdg-desktop-portal
  （原 gdbus 直连在 GNOME 47+/50 被封杀，真机 AccessDenied 实证）后新增常量全部 lib/screenshot.mjs
  导出、python 脚本经字符串插值消费：失败退出码族 EXIT_PORTAL_DENIED/CANCELLED/TIMEOUT/NO_FILE/DEPS
  = 62-66（与 parseScreenshotFailure 两端同源；62-66 在 annotate 域另有含义，同号不同义为先例）、
  失败标记 PORTAL_MARK_DENIED/CANCELLED/TIMEOUT/NO_FILE/DEPS、等待数值 PORTAL_WAIT_SECONDS=6（还进
  parse 超时文案）、PORTAL_CALL_TIMEOUT_MS=5000、PORTAL_HANDLE_TOKEN="rs_shot"、heredoc 界定符
  PORTAL_HEREDOC_EOF。screenshot 既有数值（15MB/1600px）原已经 SHOT_MAX_BYTES/SHOT_DEFAULT_MAX_WIDTH
  单源；portal 新常量均不出现在 tool-defs 描述文案中（不入插值范围）。
- **tool-defs screenshot 描述文本与 portal 实现的措辞漂移**——**已解决（0.17.x 修复棒，纯文案清偿）**。
  0.17.0 备胎棒登记（登记史，保留）：tool-defs.mjs 的 screenshot description 曾写"两端不落盘"
  "GNOME Wayland(dbus，远端瞬时临时文件用完即删)"，而实现已改为 portal。清偿说明：description 对齐
  README 修正后口径（本机不落盘；GNOME/Wayland 桌面的 portal 路径在远端 ~/图片 瞬时落盘一张、读回后
  立即删除；分支枚举改"GNOME/Wayland 桌面(xdg-desktop-portal 非交互)"）；同源漂移 parseScreenshotFailure
  的 no-tool 文案一并清偿（"gdbus/spectacle" 字样绝迹——直连已绝迹且 spectacle 从未被级联尝试，
  改列实际尝试的 screencapture/grim/import/maim/scrot + portal 分支说明）；no-session/xauth 形态
  文案逐字节不变。数值型文本无漂移（15MB/1600px 仍经常量插值，插值行未触碰）。
- **screenshot 级联管道吞码 + Wayland 会话类型错配（E3，评估员 2 登记的继承缺陷）**——
  **已解决（0.17.x E3 修复棒，行为修复，用户已授权）**。缺陷两型（登记史）：①管道吞码——
  `采集器 | finish && exit 0` 形态下 POSIX sh 管道退出码取最后命令（finish=cat/magick），采集器
  （screencapture/grim/import/maim）真实失败被吞成"exit 0 + 空 stdout"假成功：mcp-server isPng
  拦截后报"不是 PNG（可能被会话横幅污染）"掩盖真实根因，且 `&& exit 0` 提前结束级联——后续
  分支与 portal 兜底永不尝试（macOS/Wayland(grim)/X11(import/maim) 四处同型；scrot 与 portal
  分支因 /tmp 中转文件形态天然免疫）；②会话类型错配——X11 分支仅 `has import` 守卫无会话类型
  守卫，Wayland 会话 + ImageMagick 在场先试 import：auth 严格时被拒（侥幸 fall-through），
  XWayland 允许同用户免 cookie 连接的配置下抓到空图/X 窗口图的合法 PNG 假成功（isPng 拦不住）。
  清偿说明：①全部采集分支统一 portal 分支先例形态——采集器原生写 mktemp 瞬时文件 $T +
  `finish < "$T"`，采集退出码可判定（不引入新远程依赖；采集器写文件是其标准调用形态；成功路径
  仍走 finish→stdout，stdout 纯净性契约不变；$T 用完即删，落盘登记口径见 README/ARCHITECTURE
  §4.6）；②Wayland 信号判据单源 WL（WAYLAND_DISPLAY 或 wayland socket）——分支 2/3 共用，
  Wayland 信号在场跳过分支 3 整段（全程不碰 X11 采集器），纯 X11（OW 空 + socket 缺）行为不变；
  ③新增采集器失败分类 capture-failed（EXIT_CAPTURE_FAILED=67 + CAPTURE_MARK_FAILED=
  "capture-failed: <采集器名>"，与 parseScreenshotFailure 两端同源，§11"文本×常量"约定；
  67 与既有 60/61/62-66 不冲突，62-66 在 annotate 域另有含义同号不同义为先例）：采集器在场但
  真实失败落此形态，文案指引换装其他采集器或走 portal 备胎；终判序 no-session(61) →
  capture-failed(67) → no-tool(60)；capture-failed 判据置于 xauth 形态之后（会话权限类根因
  优先命中更精准的 xauth 文案）；no-tool 文案改按会话类型枚举尝试集并注明 Wayland 跳过 X11
  采集器属预期；no-session/xauth 形态逐字节不变。证据：单测先红后绿（8 例新增，修复前实证
  桩 import/grim 失败被管道吞成 exit 0 空 stdout、portal 兜底永不尝试；修复后 capture-failed 67 /
  portal 兜底可达；73 tests 全绿）。**遗留真机待实测项**（归评估员/用户，见 §8）：Wayland 真机
  （GNOME/KDE）不再走 X11 采集器且 portal 备胎出图、纯 X11 真机采集器真实失败的文案核对。
