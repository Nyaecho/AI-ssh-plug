// MCP 工具定义（纯数据，无逻辑）：名称、面向模型的说明与 JSON Schema。
// 修改这里等于修改模型看到的工具契约——描述是引导模型正确使用的主要渠道，慎重措辞。
// 配套的处理器在 scripts/mcp-server.mjs 的 handlers 表中注册，两侧必须一一对应。
// 超时/默认值类数值一律经 lib 常量插值、不写字面量：描述文本与实现曾靠人工对账发生漂移
// （DEVELOPMENT §10 判例 4），单源后改常量即两侧同步。

// 数值单源：超时/等待/尾部行数/结果上限等描述字面量与 lib 实现共用同一常量
// （经 common barrel，scripts 只 import 它）
import {
  ANNOTATE_DEFAULT_DURATION_MS, ANNOTATE_MAX_DURATION_MS, ANNOTATE_MAX_LABEL_CHARS, ANNOTATE_MAX_MARKS,
  ANNOTATE_MIN_DURATION_MS, DEFAULT_TIMEOUT_MS, GREP_DEFAULT_MAX_RESULTS, MAX_TIMEOUT_MS, MIN_TIMEOUT_MS,
  PROMPT_CACHE_MS, SHOT_DEFAULT_MAX_WIDTH, SHOT_MAX_BYTES, TASK_LOGS_DEFAULT_TAIL_LINES,
  TASK_RESULT_DEFAULT_TAIL_LINES, TASK_RESULT_DEFAULT_WAIT_MS, TASK_WAIT_MAX_SECONDS,
} from "../lib/common.mjs";

// 多主机：除 status/set_config 外的所有远程工具统一注入可选 profile 参数（DRY）
const PROFILE_ARG = {
  profile: { type: "string", description: "可选：目标主机档案名（配置文件 hosts 段中的名字），默认为默认主机" },
};

const RAW_TOOL_DEFINITIONS = [
  {
    name: "exec",
    description:
      "在远程执行 shell 命令，返回 stdout/stderr/退出码（工作目录默认 root，可用 cwd 覆盖）。" +
      `单次调用约 ${DEFAULT_TIMEOUT_MS / 1000} 秒超时，更久的命令用 task_start。远程无 TTY：确认类加 -y/--yes 或管道预填，必须 TTY 的程序设 pty=true。` +
      "已配置 sudo 密码时直接写 sudo <命令> 自动提权（勿手输密码）；非标准位置用 {{SUDO_PASS}} 占位符。",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "要执行的 shell 命令" },
        cwd: { type: "string", description: "可选：本次命令的工作目录（远程绝对路径或相对 root 的路径）" },
        stdin: { type: "string", description: "可选：发送到远程命令 stdin 的内容（可预填交互应答；已配置 sudo 密码时接在自动注入的密码行之后）" },
        pty: { type: "boolean", description: "可选：分配远程伪终端（ssh -tt），用于必须存在 TTY 的程序；stdout/stderr 会合并" },
        timeoutMs: { type: "number", description: `可选：超时毫秒数，${MIN_TIMEOUT_MS}-${MAX_TIMEOUT_MS}，默认 ${DEFAULT_TIMEOUT_MS}（宿主约 30s 会先超时，长任务请用 task_start）` },
      },
      required: ["command"],
    },
  },
  {
    name: "read",
    description: "读取远程文本文件内容（等价于本地 Read）。支持 offset/limit 按行分页。",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "远程文件路径（绝对，或相对 root）" },
        offset: { type: "number", description: "可选：起始行号（从 1 开始）" },
        limit: { type: "number", description: "可选：最多返回的行数" },
      },
      required: ["path"],
    },
  },
  {
    name: "write",
    description: "覆写远程文件（等价于本地 Write）。自动创建父目录；已配置 sudo 密码时自动提权（可写 root-only 路径）。",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "远程文件路径" },
        content: { type: "string", description: "写入的完整内容" },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "edit",
    description: "对远程文件做精确字符串替换（等价于本地 Edit：old_string 须唯一，或 replace_all）。内置并发冲突检测：文件在读取后被其他会话修改时拒绝写入并提示重新 read。",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "远程文件路径" },
        old_string: { type: "string", description: "被替换的原文（须与文件内容精确匹配）" },
        new_string: { type: "string", description: "替换后的文本" },
        replace_all: { type: "boolean", description: "可选：替换全部匹配，默认 false" },
      },
      required: ["path", "old_string", "new_string"],
    },
  },
  {
    name: "glob",
    description: "在远程按 glob 模式查找文件（等价于本地 Glob，如 **/*.ts）。自动跳过 .git 与 node_modules。",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "glob 模式，如 **/*.py 或 src/**/*.ts" },
        path: { type: "string", description: "可选：查找的起始目录，默认 root" },
      },
      required: ["pattern"],
    },
  },
  {
    name: "grep",
    description: "在远程按扩展正则搜索文件内容（等价于本地 Grep）。优先用 rg，无 rg 时回退 grep -rnE。",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "扩展正则表达式（ERE）" },
        path: { type: "string", description: "可选：搜索的起始目录，默认 root" },
        include: { type: "string", description: "可选：文件名过滤 glob，如 *.ts" },
        maxResults: { type: "number", description: `可选：最多返回条数，默认 ${GREP_DEFAULT_MAX_RESULTS}` },
      },
      required: ["pattern"],
    },
  },
  {
    name: "list",
    description: "列出远程目录内容（ls -la），用于浏览目录结构。",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "可选：目录路径，默认 root" },
      },
    },
  },
  {
    name: "upload",
    description: "上传本机文件到远程（localPath 为本机路径，remotePath 为远程路径，相对路径基于 root）。二进制安全；已配置 sudo 时可写 root-only 路径；executable=true 写完 chmod +x；目录加 recursive:true（自动跳过 .git/node_modules）。",
    inputSchema: {
      type: "object",
      properties: {
        localPath: { type: "string", description: "本机源文件/目录路径" },
        remotePath: { type: "string", description: "远程目标路径（单文件=目标文件，recursive=目标目录）" },
        recursive: { type: "boolean", description: "可选：递归上传整个目录，默认 false" },
        executable: { type: "boolean", description: "可选：单文件上传后 chmod +x（对脚本/可执行文件），默认 false" },
      },
      required: ["localPath", "remotePath"],
    },
  },
  {
    name: "download",
    description: "下载远程文件到本机（父目录自动创建，失败不产生本地文件）。二进制安全；已配置 sudo 时可读 root-only 文件；目录加 recursive:true（自动跳过 .git/node_modules）。",
    inputSchema: {
      type: "object",
      properties: {
        remotePath: { type: "string", description: "远程源文件/目录路径" },
        localPath: { type: "string", description: "本机目标路径（单文件=目标文件，recursive=目标目录）" },
        recursive: { type: "boolean", description: "可选：递归下载整个目录，默认 false" },
      },
      required: ["remotePath", "localPath"],
    },
  },
  {
    name: "screenshot",
    description:
      "截取远程主机当前图形会话屏幕，PNG 图片直接随工具结果返回（本机不落盘；远端仅瞬时落盘、用完即删——GNOME/Wayland 桌面的 portal 路径会在远端 ~/图片 瞬时落盘一张、读回后立即删除）。" +
      "需要远程有活动桌面会话：macOS(screencapture)、Wayland(grim)、X11(ImageMagick import/maim/scrot)、GNOME/Wayland 桌面(xdg-desktop-portal 非交互)。" +
      `原始字节超过 ${(SHOT_MAX_BYTES / 1024 / 1024).toFixed(0)}MB 报错；ImageMagick 在场时默认降采样到宽 ≤ ${SHOT_DEFAULT_MAX_WIDTH}px（maxWidth:0 关闭）。` +
      "注意：截取的是远程登录用户当前屏幕，仅在任务需要查看远程屏幕时调用。失败时错误信息会指明缺哪个工具与安装命令。",
    inputSchema: {
      type: "object",
      properties: {
        display: { type: "string", description: "可选：覆盖 DISPLAY（如 :0、:1）；默认用远端环境值并兜底 :0" },
        maxWidth: { type: "number", description: `可选：降采样目标宽度 px（等比，需远程有 ImageMagick），0 = 原始尺寸；默认 ${SHOT_DEFAULT_MAX_WIDTH}` },
      },
    },
  },
  {
    name: "annotate",
    description:
      "在远程主机的物理屏幕上绘制标注（红框+编号圆片），供你向正在看屏幕的用户指认界面元素（教学/指认场景）。" +
      "典型闭环：先 screenshot 识图，再按截图坐标调用本工具，用户抬头即可看到你指的位置，消除文字描述误差。" +
      "坐标空间：marks 的 x/y/w/h 来自你看到的截图图片，传 imgWidth/imgHeight（=screenshot 回执里的 PNG 尺寸）即自动等比换算到物理屏幕；不传则按物理像素解释。" +
      `标记最多 ${ANNOTATE_MAX_MARKS} 个；label 可选说明文字（≤${ANNOTATE_MAX_LABEL_CHARS} 字符，显示在框上方）。` +
      `窗口显示 ${ANNOTATE_DEFAULT_DURATION_MS}ms（${ANNOTATE_MIN_DURATION_MS}-${ANNOTATE_MAX_DURATION_MS}）后自动消退，` +
      "覆盖窗透明、点击穿透、不抢焦点、setsid 脱离会话（ssh 断开不影响）。" +
      "需要远程有活动图形会话与 python3-gi/python3-gi-cairo（Ubuntu 桌面默认在场，缺失时报错并给安装指引）。" +
      "隐私语义：标注直接画在用户正在看的物理屏幕上，调用即代表需要向用户指认。",
    inputSchema: {
      type: "object",
      properties: {
        marks: {
          type: "array",
          description: "标记数组，每项 {x, y, w, h, label?}：x/y 为红框左上角坐标，w/h 为宽高（>0），编号圆片画在左上角（1-based）",
          items: {
            type: "object",
            properties: {
              x: { type: "number", description: "红框左上角 X（截图图片像素坐标）" },
              y: { type: "number", description: "红框左上角 Y" },
              w: { type: "number", description: "红框宽度 px（>0）" },
              h: { type: "number", description: "红框高度 px（>0）" },
              label: { type: "string", description: `可选：标注文字（≤${ANNOTATE_MAX_LABEL_CHARS} 字符，显示在框上方居左）` },
            },
            required: ["x", "y", "w", "h"],
          },
        },
        imgWidth: { type: "number", description: "可选：坐标来源截图的宽度（screenshot 回执的 PNG 宽），传入后自动等比换算到物理屏幕" },
        imgHeight: { type: "number", description: "可选：坐标来源截图的高度（screenshot 回执的 PNG 高），传入后自动等比换算到物理屏幕" },
        durationMs: { type: "number", description: `可选：标注显示时长毫秒，${ANNOTATE_MIN_DURATION_MS}-${ANNOTATE_MAX_DURATION_MS}，默认 ${ANNOTATE_DEFAULT_DURATION_MS}，到时自动消退；越界（含 0/负值）或非有效值统一钳制/回默认并在回执注明` },
      },
      required: ["marks"],
    },
  },
  {
    name: "task_start",
    description: "后台运行长任务（构建/测试/安装等），立即返回 id；任务脱离会话运行，超时/断连不影响。回执附看门狗命令：用 Bash 后台方式（run_in_background）执行，任务完成时宿主会主动唤醒你；未启动看门狗时下次对话兜底提醒。后台 sudo 不走自动注入——需 NOPASSWD 或 {{SUDO_PASS}}。",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "要后台执行的 shell 命令" },
        name: { type: "string", description: "可选：任务名（用于 id 前缀，如 build/test）" },
        cwd: { type: "string", description: "可选：任务工作目录（远程绝对路径或相对 root）" },
        notify: { type: "boolean", description: "可选：完成后自动通知 agent，默认 true" },
      },
      required: ["command"],
    },
  },
  {
    name: "task_result",
    description: `等待后台任务完成（waitMs ≤ ${TASK_WAIT_MAX_SECONDS}s）并返回退出码与日志尾部；未完成返回 running，可重复调用。`,
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "task_start 返回的任务 id" },
        waitMs: { type: "number", description: `可选：最长等待毫秒数，0-${TASK_WAIT_MAX_SECONDS * 1000}，默认 ${TASK_RESULT_DEFAULT_WAIT_MS}` },
        tail: { type: "number", description: `可选：返回日志尾部行数，默认 ${TASK_RESULT_DEFAULT_TAIL_LINES}` },
      },
      required: ["id"],
    },
  },
  {
    name: "task_logs",
    description: `查看后台任务日志与状态（不等待）；默认尾部 ${TASK_LOGS_DEFAULT_TAIL_LINES} 行，offset 从第 N 行翻页。`,
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "任务 id" },
        tail: { type: "number", description: `可选：尾部行数，默认 ${TASK_LOGS_DEFAULT_TAIL_LINES}` },
        offset: { type: "number", description: "可选：从第 N 行开始读（1 起始，用于翻页）" },
      },
      required: ["id"],
    },
  },
  {
    name: "task_list",
    description: "列出远程全部后台任务（id、运行/完成、退出码、日志大小、命令摘要）。无需参数。",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "task_stop",
    description: "终止后台任务（优先杀整个进程组）；force 用 SIGKILL，remove 顺带删除任务目录。",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "任务 id" },
        force: { type: "boolean", description: "可选：SIGKILL 强杀，默认 false（SIGTERM）" },
        remove: { type: "boolean", description: "可选：同时删除远程任务目录，默认 false" },
      },
      required: ["id"],
    },
  },
  {
    name: "status",
    description: "查看远程工作区配置并测试 SSH 连接（延迟、rg、root 存在性、登录 shell、主机档案列表）。无需参数。",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "set_config",
    description: "写入/更新远程工作区配置；未提供的字段沿用已保存值。传 profile 增改命名主机档案，removeProfile 删除档案。可视化配置请用 configure 工具。",
    inputSchema: {
      type: "object",
      properties: {
        host: { type: "string", description: "SSH 主机（~/.ssh/config 中的别名，或 user@host）；未提供时沿用已保存值" },
        root: { type: "string", description: "可选：远程项目根目录，POSIX 绝对路径；空字符串表示清除" },
        sudoPass: { type: "string", description: "可选：远程 sudo 密码；保存后工具回执与 status 只显示\"已配置\"，绝不会回显；空字符串表示清除；也可用环境变量 ZCODE_REMOTE_SUDO_PASS 代替落盘" },
        sudoPrompt: { type: "boolean", description: `可选：未配置 sudoPass 时，exec 遇到 sudo 命令是否弹本机输入框要密码（仅 Windows，密码只存内存 ${PROMPT_CACHE_MS / 60000} 分钟），默认 true` },
        profile: { type: "string", description: "可选：命名主机档案名（字母/数字/_/-）——本次更新写入 hosts[profile]，供其他工具用 profile 参数切换；档案字段未设置的沿用顶层默认" },
        removeProfile: { type: "string", description: "可选：删除指定名称的主机档案" },
        configPath: { type: "string", description: "可选：配置文件写入路径，默认 <workspace>/.zcode/remote-workspace.json" },
      },
    },
  },
  {
    name: "configure",
    description:
      "远程连接的可视化配置入口（弹窗出现在用户屏幕上）。action=\"setup\"：弹出配置窗口（预填现有值）让用户填写 SSH 主机与根目录并保存；action=\"clear\"：删除配置文件，插件回到未配置状态（下次调用远程工具会再次弹配置窗）。当用户要求「配置/修改/清除远程连接」或任何工具报「尚未配置」时调用本工具。",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", description: "可选：\"setup\"（默认，弹配置窗口由用户填写并保存）或 \"clear\"（删除配置文件）" },
      },
    },
  },
  {
    name: "clear_sudo_cache",
    description:
      `主动清除本机内存中的 sudo 密码缓存（${PROMPT_CACHE_MS / 60000} 分钟缓存期提前失效）。` +
      "适用时机：远程已更换 sudo 密码、怀疑缓存的密码已失效、或想让下次 sudo 命令重新弹窗验证时调用。" +
      "仅清除弹窗密码缓存，不影响配置文件/环境变量中的 sudoPass；认证失败计数保留（诊断信息，成功验证后清零）；无缓存可清也会正常确认。",
    inputSchema: { type: "object", properties: {} },
  },
];

// 导出前给全部远程工具注入 profile 参数（status 展示全部档案、set_config/configure 自带配置
// 语义，均排除）
export const TOOL_DEFINITIONS = RAW_TOOL_DEFINITIONS.map((t) =>
  t.name === "status" || t.name === "set_config" || t.name === "configure"
    ? t
    : { ...t, inputSchema: { ...t.inputSchema, properties: { ...t.inputSchema.properties, ...PROFILE_ARG } } },
);
