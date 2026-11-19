// remote-ssh MCP 服务器：把命令执行与文件操作通过系统 ssh 客户端转发到远程主机
// stdio 传输（按行 JSON-RPC 2.0），零 npm 依赖；工具契约（名称/描述/Schema）在 ./tool-defs.mjs，
// 命令组装/提权/白名单等领域逻辑在 lib/
import { createInterface } from "node:readline";
import { mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  CONFIG_BASENAME, CONFLICT_EXIT_CODE, DEFAULT_TIMEOUT_MS, FAST_CONNECT_TIMEOUT,
  MAX_RAW_BYTES, MAX_STREAM_BYTES, SHOT_DEFAULT_MAX_WIDTH, SHOT_MAX_BYTES,
  TASK_RESULT_DEFAULT_WAIT_MS, TASK_WAIT_MAX_SECONDS, annotateAliveFailureMessage, annotateDuration,
  annotateEnvDiscoveryCommand, annotateLaunchCommand, annotateOverlayScript, applyEditReplacement, cacheSudoPass,
  catWithCksumCommand, cdPrefix, chmodIfSecret, classifyAnnotateFailure, classifySudoVerifyResult,
  clearSudoAuthFailureCount, clamp, composeExec, configCandidates, dropCachedSudoPass,
  effectiveSudoConfig, effectiveSudoPass, findFilesCommand, getCachedSudoPass, getFileCommand,
  GREP_DEFAULT_MAX_RESULTS, grepCommand, isActive, isPromptSupported, isSudoAuthFailure,
  isTaskIdConflict, logDiag, makeTaskId, maskedHostSummary, mergeHostFields, parseAnnotateAlive, parseAnnotateEnv,
  parseGlobMatches, parseScreenshotFailure, parseStatusWarnings, parseTaskList, promptConfigDialog,
  promptLocalPassword, putFileCommand, putFileIfUnchangedCommand, readSudoPass, readTextCommand,
  recordSudoAuthFailure, remoteJoin, resolveConfig, resolveProfileConfig, resolveRemotePath,
  saveConfig, sanitizeMarks, screenshotCascadeScript, shouldPromptForSudo, shQuote, splitCksum,
  sshErrorHint, sshRun, statusProbeCommand, substituteSudoPass, sudoAuthFailureCount, sudoRetryNote,
  sudoVerifyCommand, taskListCommand, taskLogsCommand, taskOwnerKey, taskResultCommand,
  taskStartCommand, taskStopCommand, truncationNote, walkLocal, watchInstruction,
  pngDimensions as pngImageDimensions, isPng as isPngImage,
} from "../lib/common.mjs";
import { TOOL_DEFINITIONS as tools } from "./tool-defs.mjs";

// 版本号单一来源：插件清单（.zcode-plugin/plugin.json），避免多处硬编码漂移
const manifest = JSON.parse(readFileSync(new URL("../.zcode-plugin/plugin.json", import.meta.url), "utf8"));
const serverInfo = { name: manifest.name, version: manifest.version };

// ---------- 配置检测与可视化配置（0.15.0）：未配置时弹窗补齐，复用 sudo 弹窗同一 GUI 通道 ----------

// 用户取消过配置弹窗后，本服务器进程内不再自动弹出（防 agent 重试循环骚扰用户）；
// configure 工具显式发起不受此限，保存/清空成功后重置（用户意图明确）
let configDialogDismissed = false;

// 落盘目标：显式指定 > 已存在的配置文件 > 候选链第一位（含 ZCODE_REMOTE_CONFIG 覆盖）
function configWriteTarget(resolved, explicit) {
  return path.resolve(explicit || resolved.path || configCandidates(process.cwd())[0]);
}

// 弹窗表单是权威输入：按表单重建顶层条目（host 必填、root 选填）；sudo 凭据仅在同主机时沿用
//（换主机不带旧凭据），hosts 档案段始终保留；任一处含密则收紧文件权限
function saveDialogConfig(resolved, answers) {
  const old = resolved.config ?? {};
  const entry = { host: answers.host };
  if (answers.root) entry.root = answers.root;
  const sameHost = old.host === answers.host;
  if (sameHost && old.sudoPass) entry.sudoPass = old.sudoPass;
  if (sameHost && old.sudoPrompt !== undefined) entry.sudoPrompt = old.sudoPrompt;
  const next = old.hosts ? { ...entry, hosts: old.hosts } : entry;
  const target = configWriteTarget(resolved);
  saveConfig(target, next);
  chmodIfSecret(target, next);
  return { target, entry, next };
}

// 无有效配置时的交互式补齐：可弹窗平台弹 host/root 配置框，用户提交即保存并继续；
// 取消/超时置 dismissed 锁（本进程不再自动弹，configure 工具可显式再发起）。
// 弹窗不可用（非 Windows/禁用开关）或已 dismissed → 原样返回，由调用方走定形错误。
async function ensureInteractiveConfig() {
  const resolved = resolveConfig(process.cwd());
  if (isActive(resolved.config)) return resolved;
  if (!isPromptSupported() || configDialogDismissed) return resolved;
  const answers = await promptConfigDialog({ host: resolved.config?.host ?? "", root: resolved.config?.root ?? "" });
  if (!answers || !answers.host) {
    configDialogDismissed = true;
    return resolved;
  }
  const { next } = saveDialogConfig(resolved, answers);
  configDialogDismissed = false;
  return { path: configWriteTarget(resolved), config: next };
}

// 工具级配置解析：未配置先走可视化配置补齐 → 默认主机 + 可选命名档案（params.profile）
// → 弹窗缓存密码注入。单点包裹，所有需要 sudo 的原语（composeExec/put/get/{{SUDO_PASS}}）
// 自动获得有效密码。
async function requireToolConfig(params) {
  await ensureInteractiveConfig();
  const { config } = resolveConfig(process.cwd());
  if (!isActive(config)) {
    fail(
      `尚未配置远程工作区（配置弹窗已取消或不可用，本进程内不再自动弹出）。` +
      `可调用 configure 工具（action:"setup"）重新发起可视化配置，或用 set_config 编程式配置` +
      `（或手动创建 <workspace>/.zcode/${CONFIG_BASENAME}，内容如 {"host":"myserver","root":"/home/me/project"}）`,
    );
  }
  return { config: effectiveSudoConfig(resolveProfileConfig(config, params?.profile)) };
}

// 统一错误出口（0.12.2 错误通道统一，DEVELOPMENT §3）：mcp-server 内"工具失败"类 throw 的唯一
// 构造点，handleRequest 的 catch 是唯一 isError 转换点。三种形态的产物文案均为历史形态逐字保留
// （文案是 agent 的行为面，集成测试钉住关键片段，改字即行为变更）：
//  1. fail(message)                    —— 本地校验/前置失败：message 已是面向 agent 的定形完整文案
//                                         （含下一步动作），不拼 stderr/hint；
//  2. fail(prefix, r[, config])        —— 远程基础设施失败：`${prefix}：stderr（或 exit N）` +
//                                         sshErrorHint 解读；传 config 时顺带识别 sudo 认证失败
//                                         并作废弹窗缓存（下次自动重新弹窗）；
//  3. fail(prefix, r, config, extra)   —— exec 失败/超时的富上下文形态：prefix 独立成行，依次
//                                         可选回带 [失败/超时前已收到的 stdout]、stderr、提示与
//                                         超时指引（长任务改 task_start）。
// extra 给出 partialStdout / timedOut 任一键即走形态 3（exec 失败路径两键恒传，分支确定）。
function fail(prefix, r, config, extra = {}) {
  if (r === undefined) throw new Error(prefix);
  if (config) invalidateSudoCacheOn(config, r.stderr);
  const hint = sshErrorHint(r.stderr);
  if (extra.partialStdout !== undefined || extra.timedOut !== undefined) {
    const parts = [prefix];
    if (extra.partialStdout) parts.push(`[失败/超时前已收到的 stdout]\n${extra.partialStdout}`);
    const errText = (r.stderr ?? "").trim();
    if (errText) parts.push(errText);
    if (hint) parts.push(hint);
    if (extra.timedOut) parts.push("命令超时未结束（远程进程可能仍在跑）。长任务请改用 task_start 后台执行。");
    throw new Error(parts.join("\n"));
  }
  const detail = (r.stderr ?? "").trim() || `exit ${r.code}`;
  throw new Error(`${prefix}：${detail}${hint ? `\n${hint}` : ""}`);
}

// ---------- 工具实现 ----------

// ---------- sudo 密码补齐（弹窗与缓存在 lib/prompt.mjs；此处只做预检与并发共享） ----------

const inFlightPrompts = new Map();

// sudo -n true 预检的 ssh 超时：免密探测要快，10s 足够判定；连接超时用快速失败基线
const SUDO_PRECHECK_TIMEOUT_MS = 10000;
// 弹窗密码探针（sudoVerifyCommand）的 ssh 超时：5s 判定（whoami 探针足够，0.14.0 快速失败改造）。
// 为什么是 5s：单发路径预算 = 弹窗 20s（promptLocalPassword 默认）+ 探针 5s = 25s < 宿主 ~30s
// 工具调用超时——必须在宿主放弃前带回明确结论（0.13.0 的 10s×3 次调用内重试最坏 ~99s，
// 宿主超时吞没报错：用户实测输错密码"没有任何报错"的根因）。同一调用内预检（sudo -n true）
// 先行于弹窗：健康主机典型 1-3s，总预算按"弹窗+探针"段计；预检自身上限 10s、连接超时 3s
// 兜底快速失败，病态挂起才贴边。
const SUDO_VERIFY_TIMEOUT_MS = 5000;

// 命令含独立 sudo 且无可用密码时：先 sudo -n true 预检（免密可用/网络失败都不弹窗），
// 确需密码再进入弹窗验证单发（0.14.0：whoami 探针验证通过才缓存放行；密码错误快速失败——
// 重试靠跨调用，下次弹窗按失败计数自带 note 提示）；同一主机的并发调用共享同一次弹窗验证
// 周期（inFlightPrompts 去重，周期 = 弹窗→探针→判定单发）。
async function ensureSudoPass(config, command) {
  // 配置/环境变量密码或 15 分钟内已验证的弹窗缓存 → 直接放行，不重复探针
  if (effectiveSudoPass(config)) return;
  if (!shouldPromptForSudo({ config, command, supported: isPromptSupported() })) return;
  const check = await sshRun(config, `${cdPrefix(config)}command sudo -n true 2>/dev/null`, {
    timeoutMs: SUDO_PRECHECK_TIMEOUT_MS,
    connectTimeout: FAST_CONNECT_TIMEOUT,
  });
  if (check.failed || check.code === 0) return;
  if (!inFlightPrompts.has(config.host)) {
    // 共享的是完整验证周期（弹窗→探针→失败判定），finally 保证失败路径也清理去重表
    inFlightPrompts.set(config.host, acquireVerifiedSudoPass(config).finally(() => {
      inFlightPrompts.delete(config.host);
    }));
  }
  await inFlightPrompts.get(config.host);
}

// 弹窗验证单发（0.14.0 快速失败改造）：取密码（计数>0 时弹窗自带"上次密码错误（第 N 次连续）"
// note）→ sudo -S whoami 探针（密码走 stdin 首行，与注入同通道，不进 argv）→ 密码正确才缓存
// 放行并清零计数。三态判定抽纯在 lib classifySudoVerifyResult（对抗矩阵单测）：
// auth-failed → 记连续失败计数 + 作废缓存 + fail() 明确报错（单发不带调用内重试——旧 3 次重试
// 循环最坏 ~99s 必被宿主 ~30s 工具超时吞没，agent 端什么都看不到；跨调用重试见 ensureSudoPass）；
// 取消/超时、连接类失败 → 经 fail() 明确失败且不缓存、不计数。探针 stdout（whoami 输出）不进任何回执/日志。
async function acquireVerifiedSudoPass(config) {
  const countBefore = sudoAuthFailureCount(config.host);
  const pass = await promptLocalPassword({
    host: config.host,
    note: countBefore > 0 ? sudoRetryNote(countBefore) : "",
  });
  // 取消/超时：明确失败并给下一步动作（原为"按无密码执行"的暗晦失败，0.13.0 起改定形文案）
  if (!pass) {
    fail("sudo 密码弹窗已取消或超时，未获得密码，本次命令未执行。请重试并在弹窗中输入正确密码；若不便交互输入，可配置 sudoPass 或改用 sudoers NOPASSWD");
  }
  const probe = await sshRun(config, sudoVerifyCommand(), {
    input: `${pass}\n`,
    timeoutMs: SUDO_VERIFY_TIMEOUT_MS,
    connectTimeout: FAST_CONNECT_TIMEOUT,
  });
  const verdict = classifySudoVerifyResult(probe);
  if (verdict === "verified") {
    cacheSudoPass(config.host, pass);
    // 成功验证清零连续失败计数（计数的唯一清除点，见 lib/prompt.mjs）
    clearSudoAuthFailureCount(config.host);
    return pass;
  }
  // 连接/环境类失败：不算密码错——原样走 fail() 通道（stderr + 既有 sshErrorHint），不计数、不缓存。
  // 注意 fail() 形态 2 模板自插全角冒号（`${prefix}：${detail}`），prefix 不自带冒号（与其他形态 2 调用点一致）
  if (verdict === "unavailable") {
    fail("sudo 密码验证未完成（连接或环境问题，非密码错误）", probe, config);
  }
  // auth-failed（快速失败，0.14.0）：密码错误——记连续失败计数（错误文案带"第 N 次"）+ 作废缓存
  // （下次必重新弹窗）+ 单发 fail() 给明确报错与下一步动作。不缓存、不调用内重试。
  const count = recordSudoAuthFailure(config.host);
  dropCachedSudoPass(config.host);
  fail(`sudo 密码错误（第 ${count} 次连续错误）。直接重新执行命令即会重新弹窗验证；连续多次错误可能触发服务器账户锁定（如 pam_faillock），请核对密码后再试，或配置 sudoPass / sudoers NOPASSWD`);
}

// sudo 认证失败（密码输错等）→ 作废该主机的弹窗缓存，下次调用自动重新弹窗。
// 0.13.0 判定单源化到 lib isSudoAuthFailure（与弹窗探针分类器同族，补单数 attempt 形态——
// 修复缓存密码错误时 "1 incorrect password attempt" 不作废缓存、下次不重弹的相邻缺陷）
function invalidateSudoCacheOn(config, stderr) {
  if (isSudoAuthFailure(stderr)) {
    dropCachedSudoPass(config.host);
  }
}

// clear_sudo_cache（第 17 个工具）：主动作废该档案主机的弹窗 sudo 密码缓存——换密码后
// 不必等 15 分钟缓存过期。纯本地进程内操作，不建 ssh 连接（主机不可达同样可用）；无缓存可清
// 也正常确认（幂等）。认证失败计数保留不清：它是诊断信息（连续错几次），成功验证才清零——
// 与缓存是两套状态（缓存=凭据生命周期，计数=诊断），清除凭据不应抹掉诊断记录。
// 非交互路径：未配置主机时直接友好确认（清缓存不需要为此弹配置窗）。
function toolClearSudoCache(params) {
  const { config } = resolveConfig(process.cwd());
  if (!isActive(config)) {
    return {
      text: "当前没有已配置的远程主机，sudo 密码缓存为空，无需清除。如需配置连接，调用 configure 工具（action:\"setup\"）。",
      isError: false,
    };
  }
  const eff = effectiveSudoConfig(resolveProfileConfig(config, params?.profile));
  const had = getCachedSudoPass(eff.host) !== null;
  dropCachedSudoPass(eff.host);
  return {
    text: had
      ? `已清除 ${eff.host} 的 sudo 密码缓存，下次 sudo 命令将重新弹窗验证。` +
        "（配置文件/环境变量中的 sudoPass 不受影响；认证失败计数保留，成功验证后清零）"
      : `${eff.host} 当前没有可清除的 sudo 密码缓存（从未缓存或已过期），下次 sudo 命令将按既有流程验证。`,
    isError: false,
  };
}

async function toolExec(params) {
  const { config } = await requireToolConfig(params);
  // 无可用密码且命令含 sudo 时弹窗补齐；弹窗成功后重新包裹（requireToolConfig 已包过一次）
  await ensureSudoPass(config, params.command);
  const composed = composeExec(effectiveSudoConfig(config), params);
  const r = await sshRun(config, composed.command, {
    timeoutMs: params.timeoutMs,
    input: composed.input,
    pty: composed.pty,
    // pty 下延迟发 stdin，让远程 stty -echo 先生效，防止密码被终端回显
    inputDelayMs: composed.pty && composed.input ? 400 : 0,
  });
  if (r.failed) {
    // 基础设施失败（ssh 失败/超时）→ 统一走 fail() 富上下文形态；sudo 缓存作废由 fail(config) 承担
    // 失败/超时也要带回已收到的部分输出——长任务的完整结果请改用后台任务（task_start）
    fail("ssh 执行失败：", r, config, { partialStdout: r.stdout, timedOut: r.timedOut });
  }
  // 观测型负结果（判据见 DEVELOPMENT §3）：ssh 本身成功执行，工具承诺的"执行命令并带回输出"
  // 已完成；退出码非零是远端命令的业务结果，由 agent 依据 [exit N] 解读——不是工具失败，
  // 不并入 fail() throw 通道（与 status 的连接失败同判据）。
  const parts = [`[exit ${r.code}]`];
  if (r.stdout) parts.push(r.stdout);
  if (r.stderr) parts.push(`[stderr]\n${r.stderr}`);
  const text = parts.join("\n");
  return { text, isError: r.code !== 0 };
}

async function toolRead(params) {
  const { config } = await requireToolConfig(params);
  const file = resolveRemotePath(config, params.path);
  const r = await sshRun(config, readTextCommand(file, { offset: params.offset, limit: params.limit }));
  if (r.failed || r.code !== 0) fail(`读取 ${file} 失败`, r, config);
  if (r.stdout.includes("\0")) {
    fail(`${file} 是二进制文件，read 工具不支持；可用 exec 配合 xxd/file 等命令查看`);
  }
  let text = r.stdout;
  if (params.limit !== undefined) {
    const got = r.stdout === "" ? 0 : r.stdout.replace(/\n$/, "").split("\n").length;
    if (got >= Math.floor(params.limit)) text += "\n\n" + truncationNote(`已截断：显示 ${got} 行，可用 offset 翻页或增大 limit`);
  }
  return { text, isError: false };
}

async function toolWrite(params) {
  const { config } = await requireToolConfig(params);
  const file = resolveRemotePath(config, params.path);
  const put = putFileCommand(config, file, params.content);
  const r = await sshRun(config, put.command, { input: put.input });
  if (r.failed || r.code !== 0) fail(`写入 ${file} 失败`, r, config);
  return { text: `已写入 ${file}（${Buffer.byteLength(params.content, "utf8")} 字节）`, isError: false };
}

// 读取待编辑文件并做安全前置校验：超限/二进制一律拒绝整体改写；
// 读取时顺带取 cksum 指纹，写回前校验指纹未变，防止并行会话/子代理的丢失更新
async function readEditableFile(config, file) {
  const r = await sshRun(config, catWithCksumCommand(file));
  if (r.failed || r.code !== 0) fail(`读取 ${file} 失败`, r, config);
  if (r.truncated) {
    fail(`${file} 超过 ${MAX_STREAM_BYTES} 字节，edit 工具出于安全不再整体改写；请用 exec + sed/ed 等方式编辑`);
  }
  const { content, cksum } = splitCksum(r.stdout);
  if (content.includes("\0")) {
    fail(`${file} 是二进制文件，不支持 edit`);
  }
  return { content, cksum };
}

async function toolEdit(params) {
  const { config } = await requireToolConfig(params);
  const file = resolveRemotePath(config, params.path);
  if (params.old_string === params.new_string) {
    fail("old_string 与 new_string 相同，无需编辑");
  }
  const { content, cksum } = await readEditableFile(config, file);
  // 查找/计数/替换算法下沉在 lib/remote-fs.mjs applyEditReplacement（异常文案逐字钉住）
  const { count, next } = applyEditReplacement(content, params.old_string, params.new_string, { replaceAll: params.replace_all, file });
  const put = cksum !== null
    ? putFileIfUnchangedCommand(config, file, next, cksum)
    : putFileCommand(config, file, next);
  const w = await sshRun(config, put.command, { input: put.input });
  if (w.code === CONFLICT_EXIT_CODE) {
    fail(`并发冲突：${file} 在读取后被其他会话/子代理修改，本次编辑未写入。请重新 read 最新内容后重试`);
  }
  if (w.failed || w.code !== 0) fail(`写回 ${file} 失败`, w, config);
  return { text: `已在 ${file} 中替换 ${params.replace_all === true ? count : 1} 处并写回`, isError: false };
}

function resolveBaseDir(config, p) {
  if (p === undefined || p === null || p === "") return config.root || ".";
  return resolveRemotePath(config, p);
}

async function toolGlob(params) {
  const { config } = await requireToolConfig(params);
  const base = resolveBaseDir(config, params.path);
  const r = await sshRun(config, findFilesCommand(base));
  if (r.failed || r.code !== 0) fail("find 失败", r);
  // 前缀剥离/过滤/排序在 lib/remote-fs.mjs parseGlobMatches（与 globToRegex 同域）
  const files = parseGlobMatches(r.stdout, params.pattern, base);
  const cap = 2000;
  const shown = files.slice(0, cap);
  const text = shown.length === 0
    ? `未找到匹配 ${params.pattern} 的文件`
    : shown.join("\n") + (files.length > cap ? "\n" + truncationNote(`共 ${files.length} 个匹配，仅显示前 ${cap} 个`) : "");
  return { text, isError: false };
}

async function toolGrep(params) {
  const { config } = await requireToolConfig(params);
  const base = resolveBaseDir(config, params.path);
  const max = Math.max(1, Math.floor(params.maxResults ?? GREP_DEFAULT_MAX_RESULTS));
  const r = await sshRun(config, grepCommand(params.pattern, base, params.include));
  if (r.failed || r.code !== 0) {
    const regexHint = /invalid|bad pattern|Unmatched/i.test(r.stderr) ? "（正则可能非法）" : "";
    fail(`远程 grep 失败${regexHint}`, r);
  }
  const lines = r.stdout.split("\n").filter((l) => l !== "");
  if (lines.length === 0) return { text: "无匹配结果", isError: false };
  const shown = lines.slice(0, max);
  const text = shown.join("\n") + (lines.length > max ? "\n" + truncationNote(`共 ${lines.length} 条匹配，仅显示前 ${max} 条，可增大 maxResults`) : "");
  return { text, isError: false };
}

async function toolList(params) {
  const { config } = await requireToolConfig(params);
  const dir = resolveBaseDir(config, params.path);
  const r = await sshRun(config, `ls -la ${shQuote(dir)}`);
  if (r.failed || r.code !== 0) fail(`列出 ${dir} 失败`, r);
  return { text: `${dir}:\n${r.stdout}`, isError: false };
}

async function toolStatus() {
  const { path: configPath, config, error } = resolveConfig(process.cwd());
  const header = (configPath ? `配置文件：${configPath}` : `未找到配置文件（查找位置含 <workspace>/.zcode/${CONFIG_BASENAME} 与 ~/.zcode/${CONFIG_BASENAME}）`) + (error ? `\n${error}` : "");
  if (!isActive(config)) {
    return {
      text: `${header}\n远程工作区未配置。调用任意远程工具（exec/status 等）会弹出配置窗口由用户填写；` +
        `也可调用 configure 工具（action:"setup"）主动发起配置。`,
      isError: false,
    };
  }
  const profileList = Object.entries(config.hosts ?? {})
    .map(([n, h]) => `${n}=${h?.host}${h?.root ? ":" + h.root : ""}`)
    .join("、");
  const sudoText = readSudoPass(config) ? "已配置" : config.sudoPrompt !== false && process.platform === "win32" ? "弹窗（未配置密码时）" : "未配置";
  const summary = `host=${config.host}  root=${config.root ?? "(未设置)"}` +
    `  sudo提权=${sudoText}` +
    `  主机档案=${profileList || "无"}`;
  const started = Date.now();
  const r = await sshRun(config, statusProbeCommand(config), { timeoutMs: 20000 });
  const latency = Date.now() - started;
  if (r.failed || r.code !== 0) {
    const hint = sshErrorHint(r.stderr);
    // 观测型负结果（判据见 DEVELOPMENT §3）：status 的职责就是探测并报告连接状况，连接失败
    // 是被成功观测到的事实（附排查指引），不是工具执行失败——保留 return isError，
    // 不并入 fail() throw 通道（与 exec 退出码非零同判据）。
    return {
      text: `${header}\n${summary}\n连接失败（${latency}ms）：${(r.stderr ?? "").trim() || `exit ${r.code}`}` +
        `${hint ? `\n${hint}` : ""}\n排查：1) 本机能否 ssh ${shQuote(config.host)} 免密登录（仅支持密钥/agent 认证） 2) ~/.ssh/config 是否配置了该主机`,
      isError: true,
    };
  }
  const warnings = parseStatusWarnings(config, r.stdout);
  return {
    text: `${header}\n${summary}\n连接正常（${latency}ms）：\n${r.stdout.trim()}` +
      (warnings.length > 0 ? `\n\n[警告]\n- ${warnings.join("\n- ")}` : ""),
    isError: false,
  };
}

// 删除命名档案分支：档案不存在时报出剩余名单，删空 hosts 段时顺带移除该键
function removeProfileEntry(old, name, target) {
  if (!isActive(old)) fail("尚无有效配置，无法删除档案");
  if (!old.hosts?.[name]) {
    fail(`配置中没有主机档案 ${name}（现有：${Object.keys(old.hosts ?? {}).join("、") || "无"}）`);
  }
  const next = { ...old, hosts: { ...old.hosts } };
  delete next.hosts[name];
  if (Object.keys(next.hosts).length === 0) delete next.hosts;
  saveConfig(target, next);
  return { text: `已删除主机档案 ${name}。剩余档案：${Object.keys(next.hosts ?? {}).join("、") || "无"}`, isError: false };
}

// 增改命名档案分支：档案名校验后写入 hosts[name]，字段未提供的沿用旧值（mergeHostFields）
function saveProfileEntry(old, params, target) {
  const name = params.profile.trim();
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(name)) fail("档案名仅限字母/数字/_/-（≤32 字符）");
  if (!isActive(old)) fail("请先用 /remote-setup 配置默认主机，再添加多主机档案");
  const entry = mergeHostFields(params, old.hosts?.[name] ?? {});
  const next = { ...old, hosts: { ...(old.hosts ?? {}), [name]: entry } };
  saveConfig(target, next);
  chmodIfSecret(target, next);
  return {
    text: `已保存主机档案 ${name} 到 ${target}：\n${JSON.stringify(maskedHostSummary(entry), null, 2)}\n其他工具传 profile:"${name}" 即可切换到该主机（档案未设置的字段沿用顶层默认）。`,
    isError: false,
  };
}

// 顶层默认主机分支：保留 hosts 段不动（只改顶层字段）
function saveDefaultHost(old, params, target) {
  const next = mergeHostFields(params, old);
  if (old.hosts) next.hosts = old.hosts;
  saveConfig(target, next);
  chmodIfSecret(target, next);
  return {
    text: `已保存配置到 ${target}：\n${JSON.stringify(maskedHostSummary(next), null, 2)}\n主机档案：${Object.keys(next.hosts ?? {}).join("、") || "无"}\n说明：配置 sudoPass 后 sudo 与 root-only 读写自动提权（密码仅经 stdin）。`,
    isError: false,
  };
}

async function toolSetConfig(params) {
  const resolved = resolveConfig(process.cwd());
  const old = resolved.config && isActive(resolved.config) ? resolved.config : {};
  // 落盘目标：显式指定 > 已存在的配置文件 > 候选链第一位（含 ZCODE_REMOTE_CONFIG 覆盖）
  const target = path.resolve(params.configPath || resolved.path || configCandidates(process.cwd())[0]);

  // 三个分支（删除档案 / 增改档案 / 顶层默认主机）互斥且各有独立校验与回执，分发保持一行一支
  if (typeof params.removeProfile === "string" && params.removeProfile !== "") {
    return removeProfileEntry(old, params.removeProfile, target);
  }
  if (typeof params.profile === "string" && params.profile !== "") {
    return saveProfileEntry(old, params, target);
  }
  return saveDefaultHost(old, params, target);
}

// ---------- 可视化配置入口（configure）：agent 可主动发起弹窗配置或清空配置 ----------

// setup：强制发起配置弹窗（不受 dismissed 锁限制——这是用户/agent 的显式意图），预填现有值；
// clear：删除配置文件回到未配置状态，并重置 dismissed 锁（清空即意味着要重配）
async function toolConfigure(params) {
  const action = params.action === undefined ? "setup" : String(params.action);
  if (action === "clear") {
    const resolved = resolveConfig(process.cwd());
    if (!resolved.path) {
      return { text: "当前没有配置文件，无需清空。", isError: false };
    }
    unlinkSync(resolved.path);
    configDialogDismissed = false;
    return {
      text: `已删除配置文件 ${resolved.path}，所有 remote-ssh 工具回到未配置状态。` +
        `再次调用任一远程工具会弹出配置窗口；也可调用 configure（action:"setup"）主动发起。`,
      isError: false,
    };
  }
  if (action !== "setup") {
    fail(`action 仅支持 "setup"（弹窗配置）或 "clear"（清空配置），收到「${action}」`);
  }
  const resolved = resolveConfig(process.cwd());
  const answers = await promptConfigDialog({ host: resolved.config?.host ?? "", root: resolved.config?.root ?? "" });
  if (!answers || !answers.host) {
    fail("配置弹窗已取消或超时，未保存任何配置。需要时再次调用 configure（action:\"setup\"），或用 set_config 编程式配置");
  }
  const { target, entry, next } = saveDialogConfig(resolved, answers);
  configDialogDismissed = false;
  return {
    text: `已保存配置到 ${target}：\n${JSON.stringify(maskedHostSummary(entry), null, 2)}` +
      `\n主机档案：${Object.keys(next.hosts ?? {}).join("、") || "无"}` +
      `\n现在可以直接用 exec/read/task_start 等工具操作远程主机（未配置 sudo 时，命令带 sudo 会自动弹窗要密码）。`,
    isError: false,
  };
}

// ---------- 文件互传（本机 ⇄ 远程） ----------

// 互传的 ssh 超时：大文件需要远超默认 25s 的窗口（DEVELOPMENT §3：互传 300s）
const TRANSFER_TIMEOUT_MS = 300000;
// 递归下载的远程文件数上限：逐文件串行下载的调用预算随文件数线性膨胀，超限引导先压缩或分目录
const DOWNLOAD_MAX_FILES = 1000;

async function toolUpload(params) {
  const { config } = await requireToolConfig(params);
  if (typeof params.localPath !== "string" || params.localPath.trim() === "") {
    fail("缺少 localPath（本机源路径）");
  }
  const localAbs = path.resolve(params.localPath);
  const st = statSync(localAbs, { throwIfNoEntry: false });
  if (!st) fail(`本机路径不存在：${localAbs}（localPath 是本机路径，如 E:\\dir\\file.zip）`);
  const remoteTarget = resolveRemotePath(config, params.remotePath);

  if (st.isDirectory()) {
    if (params.recursive !== true) {
      fail(`${localAbs} 是目录；整目录上传请加 recursive: true，remotePath 为远程目标目录`);
    }
    const files = walkLocal(localAbs);
    let bytes = 0;
    for (const f of files) {
      const put = putFileCommand(config, remoteJoin(remoteTarget, f.rel), readFileSync(f.abs));
      const r = await sshRun(config, put.command, { input: put.input, timeoutMs: TRANSFER_TIMEOUT_MS });
      if (r.failed || r.code !== 0) fail(`上传 ${f.rel} 失败`, r, config);
      bytes += f.size;
    }
    return { text: `已上传目录 ${localAbs} → ${remoteTarget}（${files.length} 个文件，${bytes} 字节）`, isError: false };
  }

  if (st.size > MAX_RAW_BYTES) {
    fail(`文件超过 ${MAX_RAW_BYTES} 字节上限，请先压缩或分卷`);
  }
  const content = readFileSync(localAbs);
  const put = putFileCommand(config, remoteTarget, content, { executable: params.executable === true });
  const r = await sshRun(config, put.command, { input: put.input, timeoutMs: TRANSFER_TIMEOUT_MS });
  if (r.failed || r.code !== 0) fail("上传失败", r, config);
  return { text: `已上传 ${localAbs} → ${remoteTarget}（${content.length} 字节${params.executable === true ? "，已 chmod +x" : ""}）`, isError: false };
}

// 递归下载分支：先枚举远程文件清单，再逐文件串行拉取；任一文件失败即中止
// （已落盘文件保留，与上传的逐文件语义一致）；清单条数超限时引导分目录/先压缩
async function downloadDirectory(config, remoteTarget, localAbs) {
  const list = await sshRun(config, findFilesCommand(remoteTarget));
  if (list.failed || list.code !== 0) fail("列出远程目录失败", list);
  const prefix = remoteTarget.replace(/\/+$/, "") + "/";
  const files = list.stdout.split("\n")
    .filter((l) => l !== "")
    .map((l) => (l.startsWith(prefix) ? l.slice(prefix.length) : l));
  if (files.length > DOWNLOAD_MAX_FILES) fail(`远程目录文件数 ${files.length} 超过 ${DOWNLOAD_MAX_FILES} 上限，请分目录拉取或先压缩`);
  let bytes = 0;
  for (const rel of files) {
    const get = getFileCommand(config, remoteJoin(remoteTarget, rel));
    const r = await sshRun(config, get.command, { input: get.input, raw: true, timeoutMs: TRANSFER_TIMEOUT_MS });
    if (r.failed || r.code !== 0 || r.truncated) {
      fail(`下载 ${rel} 失败`, r.truncated && !r.stderr ? { code: r.code, stderr: "超过单文件大小上限" } : r, config);
    }
    const dest = path.join(localAbs, ...rel.split("/"));
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, r.stdoutBuf);
    bytes += r.stdoutBuf.length;
  }
  return { text: `已下载 ${remoteTarget} → ${localAbs}（${files.length} 个文件，${bytes} 字节）`, isError: false };
}

// 单文件下载分支：远端读取成功后才落盘，失败不产生/破坏本地文件（DEVELOPMENT §4 清单的对照实现）
async function downloadSingleFile(config, remoteTarget, localAbs) {
  const get = getFileCommand(config, remoteTarget);
  const r = await sshRun(config, get.command, { input: get.input, raw: true, timeoutMs: TRANSFER_TIMEOUT_MS });
  if (r.failed || r.code !== 0) {
    if (/is a directory/i.test(r.stderr)) {
      fail(`${remoteTarget} 是远程目录；整目录下载请加 recursive: true`);
    }
    fail("下载失败", r, config);
  }
  if (r.truncated) fail(`文件超过 ${MAX_RAW_BYTES} 字节上限`);
  mkdirSync(path.dirname(localAbs), { recursive: true });
  writeFileSync(localAbs, r.stdoutBuf);
  return { text: `已下载 ${remoteTarget} → ${localAbs}（${r.stdoutBuf.length} 字节）`, isError: false };
}

async function toolDownload(params) {
  const { config } = await requireToolConfig(params);
  if (typeof params.localPath !== "string" || params.localPath.trim() === "") {
    fail("缺少 localPath（本机目标路径）");
  }
  const remoteTarget = resolveRemotePath(config, params.remotePath);
  const localAbs = path.resolve(params.localPath);

  if (params.recursive === true) {
    return downloadDirectory(config, remoteTarget, localAbs);
  }
  return downloadSingleFile(config, remoteTarget, localAbs);
}

// ---------- 远程屏幕截图（PNG 直传 MCP 图片回执；本机不落盘——远端仅瞬时落盘：各采集分支
// /tmp 中转文件用完即删 + portal ~/图片 源文件读回即删，见 lib/screenshot.mjs） ----------

// 截图的 ssh 超时：采集+级联探测是快路径，默认 25s 预算足够（连接 10s 上限 + 捕获瞬时；
// portal 分支最坏等 6s 回执（lib/screenshot.mjs PORTAL_WAIT_SECONDS）+ 传输，仍在同一预算内）
const SCREENSHOT_TIMEOUT_MS = DEFAULT_TIMEOUT_MS;
// 原始字节上限（比 raw 通道的 256MB 通用上限紧得多）：截图超限说明分辨率/内容异常，
// 引导降采样而不是硬塞进模型上下文
const SHOT_BYTES_LIMIT_TEXT = `${Math.round(SHOT_MAX_BYTES / 1024 / 1024)}MB`;

async function toolScreenshot(params) {
  const { config } = await requireToolConfig(params);
  const maxWidth = clamp(params.maxWidth ?? SHOT_DEFAULT_MAX_WIDTH, 0, 4096);
  const r = await sshRun(config, screenshotCascadeScript({ display: params.display, maxWidth }), {
    raw: true,
    timeoutMs: SCREENSHOT_TIMEOUT_MS,
  });
  if (r.failed || r.code !== 0) {
    // 分类文案是完整定形文案（含下一步动作与安装命令），走 fail() 单参形态
    fail(parseScreenshotFailure(r.stderr, r.code));
  }
  if (r.truncated || r.stdoutBuf.length > SHOT_MAX_BYTES) {
    fail(`截图原始字节超过 ${SHOT_BYTES_LIMIT_TEXT} 上限。请传 maxWidth 降采样（需远程有 ImageMagick），或降低远程屏幕分辨率后再试`);
  }
  if (!isPngImage(r.stdoutBuf)) {
    fail("远端返回的字节流不是 PNG 图像（可能被会话横幅/告警污染）。请重试；若持续出现，改用 exec 检查远端截图工具行为");
  }
  const dims = pngImageDimensions(r.stdoutBuf);
  const dimText = dims ? `${dims.width}x${dims.height}` : "未知尺寸";
  return {
    // 图片内容直传 MCP 回执：模型直接"看到"屏幕，本机不落盘（远端仅瞬时落盘：各采集分支
    // /tmp 中转文件用完即删；portal 路径另在 ~/图片 瞬时落盘一张、python 读回后立即删除——
    // portal 只认文件 URI，平台限制）
    content: [
      { type: "image", data: r.stdoutBuf.toString("base64"), mimeType: "image/png" },
      {
        type: "text",
        text: `host=${config.host}：PNG ${dimText}，${r.stdoutBuf.length} 字节` +
          (maxWidth > 0 ? `（降采样目标宽 ≤ ${maxWidth}px，需远程有 ImageMagick）` : "（原始尺寸）"),
      },
    ],
    isError: false,
  };
}

// ---------- 远程屏幕标注（annotate，0.17.0）：agent 教学指认——在用户正看着的物理屏幕上画标记 ----------

// 预检（X 会话环境发现 + gi/cairo 依赖探测 + 屏幕尺寸）是秒级快路径（典型 1-3s）：15s 上限
// + 3s 快速连接，病态挂起也在宿主 ~30s 预算内给启动段留足余量
const ANNOTATE_PREFLIGHT_TIMEOUT_MS = 15000;
// 启动段（含内联存活确认）：setsid 后台化 + sleep 1.5s 短窗 + tail 日志哨兵回传在同一条命令、
// 同一次连接内完成（无第二次连接），典型 ~3-4s（标记自灭仍由覆盖窗内 GLib 超时负责）；
// 预算核对：预检 15s + 启动 10s 上限 = 最坏 25s < 宿主 ~30s 工具预算
const ANNOTATE_LAUNCH_TIMEOUT_MS = 10000;

async function toolAnnotate(params) {
  const { config } = await requireToolConfig(params);
  // 参数校验：marks 必填/空数组/超限/宽高/label 越限的定形文案在 lib sanitizeMarks 单源（经
  // handleRequest 的统一 catch 转换，与 fail() 单参形态同一可见通道）
  const marks = sanitizeMarks(params.marks);
  // durationMs 统一口径（E3，单源 lib annotateDuration）：非有限数回默认、有限数越界（含 0/负值）
  // 钳制，任一调整都带注明进回执——不再出现"负值/NaN 静默回默认、正值越界才提示"的双标行为
  const { ms: durationMs, note: durationNote } = annotateDuration(params.durationMs);
  const imgW = Math.max(0, Math.round(Number(params.imgWidth) || 0));
  const imgH = Math.max(0, Math.round(Number(params.imgHeight) || 0));
  // a. 同步预检：env 发现 + 依赖探测一次完成，任一失败立即定形失败，不留悬进程
  const pre = await sshRun(config, annotateEnvDiscoveryCommand(), {
    timeoutMs: ANNOTATE_PREFLIGHT_TIMEOUT_MS,
    connectTimeout: FAST_CONNECT_TIMEOUT,
  });
  if (pre.failed) fail("远程标注预检失败", pre, config);
  // ssh 传输层自身故障（exit 255：连接/DNS/认证失败）走 fail() 形态 2（stderr + sshErrorHint），
  // 不是"远程标注"的分类失败——只有发现脚本自身的分类退出码（61 无会话/62 缺依赖）才进 classify
  if (pre.code === 255) fail("远程标注预检失败", pre, config);
  if (pre.code !== 0) {
    fail(classifyAnnotateFailure(pre.stderr, pre.code));
  }
  const env = parseAnnotateEnv(pre.stdout);
  // b. setsid 脱离会话后台启动覆盖窗；命令尾部内联短窗存活确认（sleep+tail 同一次连接完成），
  //    标记独立存活 durationMs 后自灭
  const script = annotateOverlayScript({ marks, durationMs, imgWidth: imgW, imgHeight: imgH });
  const r = await sshRun(config, annotateLaunchCommand({ script, display: env.display, xauthority: env.xauthority }), {
    timeoutMs: ANNOTATE_LAUNCH_TIMEOUT_MS,
    connectTimeout: FAST_CONNECT_TIMEOUT,
  });
  if (r.failed || r.code !== 0) fail("远程标注启动失败", r, config);
  // c. SHOWN 门槛（false success 堵口，E4 轮 2）：SHOWN 事件缺席或有 Python traceback → 定形失败
  //    并附日志关键行摘录，不再让"回执报成功、窗口从未显示"漏过（E4 真机教训：绑定缺席
  //    AttributeError 即此形态——旧代码此处直接报成功）
  const alive = parseAnnotateAlive(r.stdout);
  if (!alive.shown || alive.traceback) fail(annotateAliveFailureMessage(alive));
  // 成功回执：标记数、坐标（含物理换算）、时长、换算系数、自灭提示与诊断日志路径
  const sx = imgW > 0 && env.screenW > 0 ? env.screenW / imgW : null;
  const sy = imgH > 0 && env.screenH > 0 ? env.screenH / imgH : null;
  const hasScale = sx !== null && sy !== null;
  const scaleText = hasScale
    ? `换算系数 sx=${sx.toFixed(3)}, sy=${sy.toFixed(3)}（图片 ${imgW}x${imgH} → 屏幕 ${env.screenW}x${env.screenH}）`
    : imgW > 0 || imgH > 0
      ? "远端屏幕尺寸不可得，坐标按物理像素解释（换算系数未知）"
      : "未传 imgWidth/imgHeight，坐标按物理像素解释";
  const markLines = marks
    .map((m, i) => {
      const phys = hasScale
        ? ` → 物理 (${Math.round(m.x * sx)},${Math.round(m.y * sy)} ${Math.round(m.w * sx)}x${Math.round(m.h * sy)})`
        : "";
      return `#${i + 1} (${m.x},${m.y} ${m.w}x${m.h})${phys}${m.label !== "" ? ` 标注「${m.label}」` : ""}`;
    })
    .join("\n");
  const logPath = /RS_ANNOTATE_LOG=(\S+)/.exec(r.stdout)?.[1] ?? "";
  const text =
    `已向 ${config.host} 的物理屏幕投送 ${marks.length} 个标注（红框+编号圆片，透明、点击穿透、不抢焦点；已确认窗口显示：SHOWN 事件在场）：\n` +
    markLines +
    `\n${scaleText}\n` +
    `标注将在 ${Math.round(durationMs / 1000)} 秒后自动消退` +
    (durationNote ? `（${durationNote}）` : "") +
    "；如需复核效果可再调用 screenshot。" +
    (logPath ? `\n（若未见标记，可 exec 查看诊断日志：${logPath}）` : "");
  return { text, isError: false };
}

// ---------- 远程后台任务 ----------

async function toolTaskStart(params) {
  const { config } = await requireToolConfig(params);
  if (typeof params.command !== "string" || params.command.trim() === "") {
    fail("缺少 command");
  }
  let command = params.command;
  const pass = readSudoPass(config);
  if (pass) command = substituteSudoPass(command, pass);
  let cwd;
  if (params.cwd !== undefined) cwd = resolveRemotePath(config, params.cwd);
  const notify = params.notify !== false;
  // 归属指纹：任务通知（兜底注入）按工作区隔离，不会串扰其他会话
  const owner = taskOwnerKey(process.cwd());
  // 排他 mkdir 撞 id（并行提交的小概率事件）时自动换 id 重试
  let r = null;
  let id = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    id = makeTaskId(params.name);
    r = await sshRun(config, taskStartCommand(id, command, { cwd, notify, owner }), { timeoutMs: 20000 });
    // 重试判定下沉 lib/tasks.mjs isTaskIdConflict（对抗矩阵单测覆盖，与哨兵产物同源）：
    // 返回 true 即"撞 id 该换名重试"，取反与原 break 条件逐字等价（De Morgan）
    if (!isTaskIdConflict(r)) break;
    r = null;
  }
  if (r === null) fail("任务 id 连续冲突（极小概率），请重试 task_start");
  if (r.failed || r.code !== 0) fail(`启动任务失败`, r);
  return {
    text: `任务 ${id} 已后台启动（脱离会话运行）。\n${watchInstruction(id, config.host)}` +
      `\n（task_result 取结果 | task_logs 看日志 | task_stop 终止${notify ? "；看门狗未启动时下次对话会兜底提醒" : ""}）`,
    isError: false,
  };
}

// 任务结果轮询：ssh 预算 = 等待窗（≤ TASK_WAIT_MAX_SECONDS 秒，与 taskResultCommand 的秒制钳制同源）
// + 回传缓冲（连接与日志尾部传输的余量）
const TASK_RESULT_GRACE_MS = 10000;

async function toolTaskResult(params) {
  const { config } = await requireToolConfig(params);
  const waitMs = clamp(params.waitMs ?? TASK_RESULT_DEFAULT_WAIT_MS, 0, TASK_WAIT_MAX_SECONDS * 1000);
  const r = await sshRun(config, taskResultCommand(params.id, Math.round(waitMs / 1000), params.tail), {
    timeoutMs: waitMs + TASK_RESULT_GRACE_MS,
  });
  if (r.failed || r.code !== 0) fail(`获取任务结果失败`, r);
  return { text: `任务 ${params.id}：\n${r.stdout.trim()}`, isError: false };
}

async function toolTaskLogs(params) {
  const { config } = await requireToolConfig(params);
  const r = await sshRun(config, taskLogsCommand(params.id, { tail: params.tail, offset: params.offset }));
  if (r.failed || r.code !== 0) fail(`获取任务日志失败`, r);
  return { text: `任务 ${params.id}：\n${r.stdout.trim()}`, isError: false };
}

async function toolTaskList(params) {
  const { config } = await requireToolConfig(params);
  const r = await sshRun(config, taskListCommand());
  if (r.failed || r.code !== 0) fail(`列出任务失败`, r);
  const tasks = parseTaskList(r.stdout);
  if (tasks.length === 0) return { text: "当前没有后台任务。用 task_start 启动。", isError: false };
  const lines = tasks.map((t) =>
    `${t.id}  [${t.state === "done" ? `完成 rc=${t.rc}` : "运行中"}]  日志 ${t.size}B  ${t.cmd}`);
  return { text: `共 ${tasks.length} 个任务（目录 ~/.remote-ssh-tasks）：\n${lines.join("\n")}`, isError: false };
}

async function toolTaskStop(params) {
  const { config } = await requireToolConfig(params);
  const r = await sshRun(config, taskStopCommand(params.id, { force: params.force === true, remove: params.remove === true }));
  if (r.failed || r.code !== 0) fail(`终止任务失败`, r);
  return { text: r.stdout.trim(), isError: false };
}

const handlers = {
  exec: toolExec,
  read: toolRead,
  write: toolWrite,
  edit: toolEdit,
  glob: toolGlob,
  grep: toolGrep,
  list: toolList,
  upload: toolUpload,
  download: toolDownload,
  screenshot: toolScreenshot,
  annotate: toolAnnotate,
  task_start: toolTaskStart,
  task_result: toolTaskResult,
  task_logs: toolTaskLogs,
  task_list: toolTaskList,
  task_stop: toolTaskStop,
  status: toolStatus,
  set_config: toolSetConfig,
  configure: toolConfigure,
  clear_sudo_cache: toolClearSudoCache,
};

// ---------- MCP 协议 ----------

// 协议常量集中命名：宿主未回传协议版本时的回退值与 JSON-RPC 标准错误码
const MCP_PROTOCOL_VERSION = "2024-11-05";
const JSONRPC_METHOD_NOT_FOUND = -32601;
const JSONRPC_INTERNAL_ERROR = -32603;

function respond(id, payload) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...payload }) + "\n");
}

async function handleRequest(msg) {
  if (msg.method === "initialize") {
    respond(msg.id, {
      result: {
        protocolVersion: msg.params?.protocolVersion ?? MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo,
      },
    });
  } else if (msg.method === "ping") {
    respond(msg.id, { result: {} });
  } else if (msg.method === "tools/list") {
    respond(msg.id, { result: { tools } });
  } else if (msg.method === "tools/call") {
    const name = msg.params?.name;
    const handler = handlers[name];
    if (!handler) {
      respond(msg.id, { result: { content: [{ type: "text", text: `未知工具：${name}` }], isError: true } });
      return;
    }
    try {
      const out = await handler(msg.params?.arguments ?? {});
      // 回执通路支持 content 数组（screenshot 的图片+元信息回执）；其余工具仍是单一 text
      const content = Array.isArray(out.content)
        ? out.content
        : [{ type: "text", text: out.text }];
      respond(msg.id, { result: { content, isError: Boolean(out.isError) } });
    } catch (err) {
      // 唯一 isError 转换点：所有"工具失败"类 throw（fail() 的三种形态 + lib 校验构建器的定形
      // Error，如 assertTaskId/resolveRemotePath/applyEditReplacement）在此统一转为 isError 回执。
      // 观测型负结果不经本路径（toolExec 退出码非零、status 连接失败直接 return isError）；
      // 未知工具在上方分发层直接回 isError（无 handler 可执行，不涉及异常通道）。
      respond(msg.id, { result: { content: [{ type: "text", text: err.message }], isError: true } });
    }
  } else {
    respond(msg.id, { error: { code: JSONRPC_METHOD_NOT_FOUND, message: `Method not found: ${msg.method}` } });
  }
}

process.on("uncaughtException", (err) => logDiag("uncaught:", err));
process.on("unhandledRejection", (err) => logDiag("unhandled:", err));

// 并发分发：每个请求独立执行，慢命令不阻塞后续工具调用。
// 宿主对单次工具调用约 30s 超时——串行处理会让被宿主放弃的长命令把整个服务器占住，
// 连 echo/status 这类秒回的调用也跟着超时。
const dispatch = (m) => {
  if (m.id === undefined || m.id === null) return;
  handleRequest(m).catch((err) => {
    logDiag("处理消息失败:", err);
    respond(m.id, { error: { code: JSONRPC_INTERNAL_ERROR, message: `Internal error: ${err.message}` } });
  });
};

for await (const line of createInterface({ input: process.stdin })) {
  const trimmed = line.trim();
  if (trimmed === "") continue;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    logDiag("忽略非法 JSON 行");
    continue;
  }
  if (Array.isArray(msg)) msg.forEach(dispatch);
  else dispatch(msg);
}
