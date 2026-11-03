# remote-ssh 开发规范

> 面向贡献者/维护者的协作与编码规范。架构与数据流见 [ARCHITECTURE](./ARCHITECTURE.md)。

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
tools/      开发辅助（check.mjs）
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
5. 同步 README 工具表与（如影响行为）workspace-context 的指引文案。

### 5.2 新增钩子
1. `hooks/hooks.json` 注册（事件名必须是七种之一；matcher 是区分大小写的正则；timeout 单位是秒）。
2. `scripts/` 新钩子脚本：stdin JSON → `resolveConfig` → 判定；**异常一律 exit 0**。
3. 需要输出的场景核对严格 schema（PreToolUse 用 `hookSpecificOutput.permissionDecision`，
   上下文注入用 `additionalContext`，Stop 用 `decision/block`——以后两者实测为准）。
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
| `ZCODE_REMOTE_LOCAL_ALLOW` | 本地放行目录（`;` 分隔） |
| `ZCODE_REMOTE_DEFAULT_PROFILE` | 把配置文件中的命名档案提升为默认主机 |
| `ZCODE_REMOTE_PROMPT_DISABLED` | 禁用 sudo 密码弹窗 |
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

## 9. 已知边界（改动前先读）

- 宿主对单次工具调用 ~30s 超时、后台 Bash 任务结束时宿主会唤醒 agent（看门狗依赖此能力）——所有"等待/唤醒"设计围绕这两个事实。
- 远程仅支持 POSIX 主机与 POSIX 登录 shell（fish/csh 会告警）。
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
- [ ] 改 `hooks/hooks.json` 的 matcher → 同步 README 拦截范围枚举（工作原理图、工作模式节）。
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
- **tool-defs waitMs 描述文本与实现的人工耦合**：tool-defs.mjs 中 task_result 的"0-25000，默认 20000"
  是纯文本，与 `lib/tasks.mjs` 的 `TASK_WAIT_MAX_SECONDS = 25`（构建器内秒制钳制）及 mcp-server.mjs 的
  `clamp(params.waitMs ?? 20000, 0, TASK_WAIT_MAX_SECONDS * 1000)`（毫秒钳制 + 默认值）之间没有一致性机制，
  靠人工对账；任一侧单独改动即漂移（判例见 §10 判例 4）。
- **task_start 换 id 重试路径无集成验证**（scripts/mcp-server.mjs:454-461）：撞 id（远程排他 mkdir 回显
  E_EXISTS 哨兵）后 3 次换 id 重试的消费端循环无集成测试——构建器侧已有单测（哨兵产物 unit.test.mjs:147、
  id 熵 :157），重试/耗尽分支本身未被覆盖，因撞 id 需真实主机并行提交才能构造。
  触发条件：有真实 ssh 主机时补集成验证。
- **两处文件头注释仍用旧词"enforce"**（scripts/pre-tool-use.mjs:1、lib/local-allow.mjs:1）：实际判定为
  `resolveMode(config) === "remote"`（pre-tool-use.mjs:49），enforce 已是废弃兼容别名——属状态描述过时、
  非行为缺陷。触发条件：未来代码批次触碰这两个文件时顺带勘误注释。
