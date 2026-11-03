// 远程后台任务域：任务在远程脱离 ssh 会话运行（setsid 优先、nohup 兜底），
// 登记在远程 ~/.remote-ssh-tasks/<id>/ 下（cmd / log / exit / pgid），
// 生命周期与单次工具调用完全解耦——工具调用超时也不影响任务继续跑，输出随时可取。
// 本模块只做纯命令构建与输出解析，ssh 执行由调用方完成。
import { clamp, truncationNote } from "./format.mjs";
import { sanitizeHostName, sshBaseArgs } from "./ssh.mjs";
import { shQuote } from "./remote-fs.mjs";

// ---------- 协议哨兵与容量上限（远程脚本与消费端共用的"协议值"，改动任一侧即行为变化） ----------

// 排他 mkdir 撞 id 时远程回显的哨兵词：由 isTaskIdConflict（同文件）判定，mcp-server toolTaskStart
// 据此换 id 重试（远程脚本与消费端同源，改任一侧必核对另一侧）
export const TASK_ID_CONFLICT_MARK = "E_EXISTS";

// task_result 有界轮询的等待上限（秒）：适配宿主 ~30s 工具调用超时（ARCHITECTURE §4.3）；
// mcp-server 的 waitMs 毫秒上限（×1000）与此同源
export const TASK_WAIT_MAX_SECONDS = 25;

// task_result 的等待默认值（毫秒）：mcp-server 的 clamp 默认、taskResultCommand 的秒制默认与
// tool-defs 描述文本（"0-25000，默认 20000"）三处经此单源——历史上是纯文本靠人工对账，曾漂移
// （DEVELOPMENT §10 判例 4）；历史值 20000，改值即行为变化
export const TASK_RESULT_DEFAULT_WAIT_MS = 20000;

// task_result / task_logs 的默认日志尾部行数：与 tool-defs 描述文本（"默认 80"/"默认 200"）经此单源
export const TASK_RESULT_DEFAULT_TAIL_LINES = 80;
export const TASK_LOGS_DEFAULT_TAIL_LINES = 200;

// 任务日志单次输出的行数上限（tail 与 offset+head 两条路径共用）
const LOG_MAX_LINES = 2000;
// 完成通知兜底扫描的日志尾部上限
const SWEEP_TAIL_MAX_LINES = 200;
// 看门狗远程轮询的等待上限（秒）：24h（与 sleep 2 配对轮询），到点后由 task_result 兜底
const WATCH_MAX_SECONDS = 43200;
// 通知行前缀哨兵（含尾随空格）：sweep 生成、formatTaskNotifications 识别，同一协议两端
const NOTIFY_MARK = "NOTIFY ";
// 看门狗远程侧 no-op 标记：taskWatchCommand 生成、isLocalWatchCommand 放行判定识别（同文件两端）
const TASK_WATCH_MARK = "__remote-ssh-task-watch__";

// ---------- 会话（工作区）隔离 ----------
// 任务归属指纹：MCP 服务器（process.cwd()）与钩子（payload.cwd）各自能算出同一个键。
// 归一化大小写与斜杠以适配 Windows；同一工作区开多个窗口共享归属（边缘情况，文档已注明）。
export function taskOwnerKey(workspaceDir) {
  return String(workspaceDir ?? "")
    .replaceAll("\\", "/")
    .replace(/\/+$/, "")
    .toLowerCase();
}

// 任务根目录（远程家目录下；各命令统一经 taskShellPrelude 展开为 $D）
const TASK_ROOT = '"$HOME"/.remote-ssh-tasks';

// id 白名单：id 会拼进远程 shell 的双引号字符串中，必须严格限制字符集
const SAFE_ID = /^[A-Za-z0-9._-]{1,80}$/;

export function assertTaskId(id) {
  if (typeof id !== "string" || !SAFE_ID.test(id)) {
    throw new Error(`非法任务 id：${JSON.stringify(id ?? "")}（应为 task_start 返回的 id）`);
  }
  return id;
}

export function makeTaskId(name) {
  const safeName = typeof name === "string"
    ? name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30)
    : "";
  const now = new Date();
  const p = (n) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  // 8 位随机熵：并行会话/子代理同秒提交也几乎不可能碰撞；排他 mkdir 兜底（见 taskStartCommand）
  const rand = Math.random().toString(16).slice(2, 10);
  return assertTaskId([safeName, stamp, rand].filter(Boolean).join("-"));
}

// 统一前奏：展开任务目录变量 D（export 供 setsid/nohup 起的子 shell 使用）
function taskPrelude(id) {
  return `B=${TASK_ROOT}; D="$B/${id}"; export B D; `;
}

// "任务目录不存在"守卫片段：查询/操作类命令共用的同一文案与退出行为（$D 由 taskPrelude 定义）
function taskDirGuard(id) {
  return `[ -d "$D" ] || { echo "任务不存在：${id}"; exit 1; }; `;
}

// 启动：写 cmd 档案 → 写归属指纹（owner，供通知按工作区隔离）→（可选 notify 标记）
// → 后台 sh -c 执行（cwd 在内层生效，输出重定向到 log，退出码写 exit）→ 记录会话/进程 id。
// 任务目录用排他 mkdir 创建：并行提交撞 id 时报 E_EXISTS 而不是静默串写。
export function taskStartCommand(id, command, { cwd = "", notify = true, owner = "" } = {}) {
  assertTaskId(id);
  const run = cwd ? `cd ${shQuote(cwd)} && ( ${command} )` : `( ${command} )`;
  const inner = `${run} > "$D/log" 2>&1 < /dev/null; echo $? > "$D/exit"`;
  return taskPrelude(id) +
    `mkdir -p "$B" || exit 1; ` +
    `mkdir "$D" 2>/dev/null || { echo "${TASK_ID_CONFLICT_MARK} 任务 id 冲突"; exit 1; }; ` +
    `printf %s ${shQuote(command + "\n")} > "$D/cmd"` +
    (owner ? ` && printf %s ${shQuote(owner)} > "$D/owner"` : "") +
    (notify ? ` && : > "$D/notify"` : "") +
    ` && { ` +
    `if command -v setsid >/dev/null 2>&1; then setsid sh -c ${shQuote(inner)} > /dev/null 2>&1 & ` +
    `else nohup sh -c ${shQuote(inner)} > /dev/null 2>&1 & fi; ` +
    `echo $! > "$D/pgid"; } && echo started`;
}

// task_start 换 id 重试判定（消费端 mcp-server toolTaskStart 的循环调用）：仅当 ssh 本身已执行
// （未 failed）、退出码非 0、且输出含排他 mkdir 的冲突哨兵时才算撞 id——其余一切失败
// （连接失败/超时/任务目录建不出等）都不算冲突，照常按失败上抛，避免把基础设施故障
// 误当撞 id 无限换名重试。与 taskStartCommand 的哨兵回显同域维护：回显格式变了这里必须跟着变。
// 输入按"可能畸形"防御（null/缺字段 → false=不重试）：sshRun 产物恒为完整对象，现网行为不变。
export function isTaskIdConflict(r) {
  if (!r || typeof r !== "object") return false;
  return !r.failed && r.code !== 0 && `${r.stdout ?? ""}${r.stderr ?? ""}`.includes(TASK_ID_CONFLICT_MARK);
}

// 列表：每行 id|state|rc|log字节数|命令摘要（head -c 200 按字节截断，制表/换行折成空格）
export function taskListCommand() {
  return `B=${TASK_ROOT}; export B; [ -d "$B" ] || exit 0; ` +
    'for D in "$B"/*; do [ -d "$D" ] || continue; id=${D##*/}; ' +
    'if [ -f "$D/exit" ]; then st=done; rc=$(cat "$D/exit" 2>/dev/null); else st=running; rc=-; fi; ' +
    'sz=$(wc -c < "$D/log" 2>/dev/null) || sz=0; ' +
    'cmd=$(head -c 200 "$D/cmd" 2>/dev/null | tr "\\t\\r\\n" "   "); ' +
    'printf "%s|%s|%s|%s|%s\\n" "$id" "$st" "$rc" "$sz" "$cmd"; done';
}

export function parseTaskList(stdout) {
  return stdout.split("\n").filter((l) => l.includes("|")).map((line) => {
    const [id, state, rc, size, ...cmdParts] = line.split("|");
    return { id, state, rc, size: Number(size) || 0, cmd: cmdParts.join("|").trim() };
  });
}

// 日志：状态行 + 内容。tail=尾部 N 行（默认经 TASK_LOGS_DEFAULT_TAIL_LINES 与描述文本单源）；
// offset=从第 N 行起（翻页读全量日志）
export function taskLogsCommand(id, { tail = TASK_LOGS_DEFAULT_TAIL_LINES, offset } = {}) {
  assertTaskId(id);
  const body = offset !== undefined
    ? `tail -n +${Math.max(1, Math.floor(offset))} -- "$D/log" 2>/dev/null | head -n ${LOG_MAX_LINES}`
    : `tail -n ${clamp(Math.floor(tail), 1, LOG_MAX_LINES)} -- "$D/log" 2>/dev/null`;
  return taskPrelude(id) +
    taskDirGuard(id) +
    `[ -f "$D/exit" ] && echo "state:done rc:$(cat "$D/exit")" || echo "state:running"; ` +
    `${body} || echo "(暂无日志)"`;
}

// 结果：有界轮询等待（waitSeconds 上限 25，适配宿主 ~30s 工具调用超时）+ 退出码 + 日志尾部。
// 已完成的任务顺带写 ack（agent 已主动取过结果，无需再自动通知）
// 秒制默认 = TASK_RESULT_DEFAULT_WAIT_MS / 1000（20000/1000=20）：与 mcp-server 的毫秒默认同源，
// 防止两侧默认值各自漂移
export function taskResultCommand(id, waitSeconds = TASK_RESULT_DEFAULT_WAIT_MS / 1000, tail = TASK_RESULT_DEFAULT_TAIL_LINES) {
  assertTaskId(id);
  const w = clamp(Math.floor(waitSeconds), 0, TASK_WAIT_MAX_SECONDS);
  const n = clamp(Math.floor(tail), 1, LOG_MAX_LINES);
  return taskPrelude(id) +
    taskDirGuard(id) +
    `i=0; while [ $i -lt ${w} ] && [ ! -f "$D/exit" ]; do sleep 1; i=$((i+1)); done; ` +
    `if [ -f "$D/exit" ]; then : > "$D/ack" 2>/dev/null; echo "state:done rc:$(cat "$D/exit")"; else echo "state:running"; fi; ` +
    `echo "--- 日志尾部 ---"; tail -n ${n} -- "$D/log" 2>/dev/null || echo "(暂无日志)"`;
}

// 终止：优先杀整个进程组（setsid 时 $! 即 pgid），失败退回杀单进程；可选强杀/删除任务目录
export function taskStopCommand(id, { force = false, remove = false } = {}) {
  assertTaskId(id);
  const sig = force ? "KILL" : "TERM";
  return taskPrelude(id) +
    taskDirGuard(id) +
    `if [ -f "$D/pgid" ]; then P=$(cat "$D/pgid"); ` +
    `kill -${sig} -- "-$P" 2>/dev/null || kill -${sig} "$P" 2>/dev/null || true; fi; ` +
    (remove ? `rm -rf -- "$D"; echo "已终止并删除任务 ${id}"; ` : `echo "已发送 SIG${sig} 到任务 ${id}（进程组）"; `) +
    `[ -f "$D/exit" ] && echo "state:done rc:$(cat "$D/exit")" || echo "state:running/killed"`;
}

// ---------- 完成通知（看门狗为主通道，用户消息时兜底注入；按工作区隔离） ----------

// 扫描"owner 归属匹配 + notify 标记 + 已完成 + 未 ack"的任务：输出结果块（id、退出码、日志尾部）并写 ack。
// 报告即 ack 是有意的：通知只发一次，task_list 随时可查完整状态。
export function taskNotifySweepCommand({ tail = 30, owner = "" } = {}) {
  const ownerFilter = owner
    ? `o=$(cat "$D/owner" 2>/dev/null); [ "$o" = ${shQuote(owner)} ] || continue; `
    : "";
  return `B=${TASK_ROOT}; export B; [ -d "$B" ] || exit 0; ` +
    'for D in "$B"/*; do [ -d "$D" ] || continue; ' +
    ownerFilter +
    '[ -f "$D/notify" ] && [ -f "$D/exit" ] && [ ! -f "$D/ack" ] || continue; ' +
    'id=${D##*/}; rc=$(cat "$D/exit" 2>/dev/null); ' +
    'echo "' + NOTIFY_MARK + '$id rc=$rc"; tail -n ' + clamp(Math.floor(tail), 1, SWEEP_TAIL_MAX_LINES) + ' -- "$D/log" 2>/dev/null; ' +
    'echo "---"; : > "$D/ack"; done';
}

// 把 sweep 输出格式化为给 agent 看的通知文本；无待通知任务返回 null。总量截断防撑爆上下文。
export function formatTaskNotifications(stdout, { maxBytes = 8192 } = {}) {
  if (!stdout || !stdout.includes(NOTIFY_MARK)) return null;
  let text = stdout.trim();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    text = Buffer.from(text, "utf8").subarray(0, maxBytes).toString("utf8") +
      "\n" + truncationNote("通知过长已截断，完整日志用 task_logs 查看");
  }
  return text;
}

// ---------- 看门狗：借宿主原生"后台任务结束唤醒"通道 ----------

// 供宿主后台 Bash 跟踪的看门狗命令：本地 ssh 阻塞等待远程任务出现 exit 文件即退出，
// 宿主检测到该后台命令退出便会唤醒 agent（与内置终端后台任务同源的唤醒机制）。
// 远程侧以 no-op 标记 __remote-ssh-task-watch__ 开头，供 PreToolUse 钩子识别放行
// （放行要求命令以 ssh 开头且含标记，双条件，见 local-allow.mjs）。等待上限 24h。
export function taskWatchCommand(id, host) {
  assertTaskId(id);
  const safeHost = sanitizeHostName(host);
  const remote =
    `: ${TASK_WATCH_MARK}; D="$HOME/.remote-ssh-tasks/${id}"; ` +
    `[ -d "$D" ] || { echo "任务 ${id} 不存在"; exit 1; }; ` +
    `n=0; while [ ! -f "$D/exit" ] && [ $n -lt ${WATCH_MAX_SECONDS} ]; do sleep 2; n=$((n+1)); done; ` +
    `echo "远程任务 ${id} 已结束 rc=$(cat "$D/exit" 2>/dev/null || echo '?')，请用 task_result 获取输出"`;
  // 连接选项与超时取 sshBaseArgs 默认（ConnectTimeout=10），与 sshRun 的常规调用同源
  return `ssh ${sshBaseArgs().join(" ")} ${safeHost} ${shQuote(remote)}`;
}

// task_start 回执中的唤醒指引：模型据此用宿主 Bash 的后台任务方式启动看门狗
export function watchInstruction(id, host) {
  return `用 Bash 工具以 run_in_background 方式执行下面这条命令（勿改写），任务完成会自动唤醒你：\n${taskWatchCommand(id, host)}`;
}

// 看门狗命令放行判定（PreToolUse 钩子用）：必须以 ssh 开头且含插件标记，双条件防滥用——
// 伪造标记的非 ssh 命令不放行；带标记的 ssh 至多等价于一次远程执行（与 exec 同权限面）。
// 与 taskWatchCommand 同域维护：命令格式变了这里必须跟着变。
export function isLocalWatchCommand(command) {
  const c = String(command ?? "");
  return /^ssh\s/.test(c) && c.includes(TASK_WATCH_MARK);
}
