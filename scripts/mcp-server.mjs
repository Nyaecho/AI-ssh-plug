// remote-ssh MCP 服务器：把命令执行与文件操作通过系统 ssh 客户端转发到远程主机
// stdio 传输（按行 JSON-RPC 2.0），零 npm 依赖；工具契约（名称/描述/Schema）在 ./tool-defs.mjs，
// 命令组装/提权/白名单等领域逻辑在 lib/
import { createInterface } from "node:readline";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  CONFIG_BASENAME, CONFLICT_EXIT_CODE, FAST_CONNECT_TIMEOUT, MAX_RAW_BYTES, MAX_STREAM_BYTES,
  TASK_WAIT_MAX_SECONDS, cacheSudoPass, catWithCksumCommand, cdPrefix, chmodIfSecret, clamp,
  commandProbe, composeExec, configCandidates, dropCachedSudoPass, effectiveSudoConfig,
  effectiveSudoPass, findFilesCommand, getFileCommand, globToRegex, isActive, isPromptSupported,
  makeTaskId, maskedHostSummary, mergeHostFields, parseTaskList, promptLocalPassword,
  putFileCommand, putFileIfUnchangedCommand, readSudoPass, remoteJoin, resolveConfig, resolveMode,
  resolveProfileConfig, resolveRemotePath, saveConfig, shouldPromptForSudo, shQuote, splitCksum,
  sshErrorHint, sshRun, substituteSudoPass, taskListCommand, taskLogsCommand, taskOwnerKey,
  taskResultCommand, taskStartCommand, taskStopCommand, truncationNote, walkLocal, watchInstruction,
} from "../lib/common.mjs";
import { TOOL_DEFINITIONS as tools } from "./tool-defs.mjs";

// 版本号单一来源：插件清单（.zcode-plugin/plugin.json），避免多处硬编码漂移
const manifest = JSON.parse(readFileSync(new URL("../.zcode-plugin/plugin.json", import.meta.url), "utf8"));
const serverInfo = { name: manifest.name, version: manifest.version };

function requireActiveConfig() {
  const { path: configPath, config, error } = resolveConfig(process.cwd());
  if (error) throw new Error(error);
  if (!isActive(config)) {
    throw new Error(
      `尚未配置远程工作区。请用 /remote-setup <host> [root] 配置` +
      `（或手动创建 ${configPath ?? `<workspace>/.zcode/${CONFIG_BASENAME}`}，内容如 {"host":"myserver","root":"/home/me/project"}）`,
    );
  }
  return { configPath, config };
}

// 工具级配置解析：默认主机 + 可选命名档案（params.profile）+ 弹窗缓存密码注入。
// 单点包裹，所有需要 sudo 的原语（composeExec/put/get/{{SUDO_PASS}}）自动获得有效密码。
function requireToolConfig(params) {
  const { configPath, config } = requireActiveConfig();
  return { configPath, config: effectiveSudoConfig(resolveProfileConfig(config, params?.profile)) };
}

// 统一错误出口：拼接 stderr 与常见 ssh/sudo 错误的解读提示；
// 传入 config 时顺带识别 sudo 认证失败并作废弹窗缓存（下次自动重新弹窗）
function fail(prefix, r, config) {
  if (config) invalidateSudoCacheOn(config, r.stderr);
  const detail = (r.stderr ?? "").trim() || `exit ${r.code}`;
  const hint = sshErrorHint(r.stderr);
  throw new Error(`${prefix}：${detail}${hint ? `\n${hint}` : ""}`);
}

// ---------- 工具实现 ----------

// ---------- sudo 密码补齐（弹窗与缓存在 lib/prompt.mjs；此处只做预检与并发共享） ----------

const inFlightPrompts = new Map();

// sudo -n true 预检的 ssh 超时：免密探测要快，10s 足够判定；连接超时用快速失败基线
const SUDO_PRECHECK_TIMEOUT_MS = 10000;

// 命令含独立 sudo 且无可用密码时：先 sudo -n true 预检（免密可用/网络失败都不弹窗），
// 确需密码再弹本地输入框并写入缓存；同一主机的并发调用共享同一次弹窗。
async function ensureSudoPass(config, command) {
  if (effectiveSudoPass(config)) return;
  if (!shouldPromptForSudo({ config, command, supported: isPromptSupported() })) return;
  const check = await sshRun(config, `${cdPrefix(config)}command sudo -n true 2>/dev/null`, {
    timeoutMs: SUDO_PRECHECK_TIMEOUT_MS,
    connectTimeout: FAST_CONNECT_TIMEOUT,
  });
  if (check.failed || check.code === 0) return;
  if (!inFlightPrompts.has(config.host)) {
    inFlightPrompts.set(config.host, promptLocalPassword({ host: config.host }).then((pass) => {
      inFlightPrompts.delete(config.host);
      if (pass) cacheSudoPass(config.host, pass);
      return pass;
    }));
  }
  await inFlightPrompts.get(config.host);
}

// sudo 认证失败（密码输错等）→ 作废该主机的弹窗缓存，下次调用自动重新弹窗
function invalidateSudoCacheOn(config, stderr) {
  if (/incorrect password attempts|sudo: no password was provided|authentication failure/i.test(stderr ?? "")) {
    dropCachedSudoPass(config.host);
  }
}

async function toolExec(params) {
  const { config } = requireToolConfig(params);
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
    invalidateSudoCacheOn(config, r.stderr);
    // 失败/超时也要带回已收到的部分输出——长任务的完整结果请改用后台任务（task_start）
    const parts = ["ssh 执行失败："];
    if (r.stdout) parts.push(`[失败/超时前已收到的 stdout]\n${r.stdout}`);
    const errText = (r.stderr ?? "").trim();
    if (errText) parts.push(errText);
    const hint = sshErrorHint(r.stderr);
    if (hint) parts.push(hint);
    if (r.timedOut) parts.push("命令超时未结束（远程进程可能仍在跑）。长任务请改用 task_start 后台执行。");
    throw new Error(parts.join("\n"));
  }
  const parts = [`[exit ${r.code}]`];
  if (r.stdout) parts.push(r.stdout);
  if (r.stderr) parts.push(`[stderr]\n${r.stderr}`);
  const text = parts.join("\n");
  return { text, isError: r.code !== 0 };
}

async function toolRead(params) {
  const { config } = requireToolConfig(params);
  const file = resolveRemotePath(config, params.path);
  const q = shQuote(file);
  let cmd;
  if (params.offset !== undefined || params.limit !== undefined) {
    const from = Math.max(1, Math.floor(params.offset ?? 1));
    cmd = `tail -n +${from} -- ${q}`;
    if (params.limit !== undefined) cmd += ` | head -n ${Math.max(1, Math.floor(params.limit))}`;
  } else {
    cmd = `cat -- ${q}`;
  }
  const r = await sshRun(config, cmd);
  if (r.failed || r.code !== 0) fail(`读取 ${file} 失败`, r, config);
  if (r.stdout.includes("\0")) {
    throw new Error(`${file} 是二进制文件，read 工具不支持；可用 exec 配合 xxd/file 等命令查看`);
  }
  let text = r.stdout;
  if (params.limit !== undefined) {
    const got = r.stdout === "" ? 0 : r.stdout.replace(/\n$/, "").split("\n").length;
    if (got >= Math.floor(params.limit)) text += "\n\n" + truncationNote(`已截断：显示 ${got} 行，可用 offset 翻页或增大 limit`);
  }
  return { text, isError: false };
}

async function toolWrite(params) {
  const { config } = requireToolConfig(params);
  const file = resolveRemotePath(config, params.path);
  const put = putFileCommand(config, file, params.content);
  const r = await sshRun(config, put.command, { input: put.input });
  if (r.failed || r.code !== 0) fail(`写入 ${file} 失败`, r, config);
  return { text: `已写入 ${file}（${Buffer.byteLength(params.content, "utf8")} 字节）`, isError: false };
}

async function toolEdit(params) {
  const { config } = requireToolConfig(params);
  const file = resolveRemotePath(config, params.path);
  if (params.old_string === params.new_string) {
    throw new Error("old_string 与 new_string 相同，无需编辑");
  }
  // 读取时顺带取 cksum 指纹；写回前校验指纹未变，防止并行会话/子代理的丢失更新
  const r = await sshRun(config, catWithCksumCommand(file));
  if (r.failed || r.code !== 0) fail(`读取 ${file} 失败`, r, config);
  if (r.truncated) {
    throw new Error(`${file} 超过 ${MAX_STREAM_BYTES} 字节，edit 工具出于安全不再整体改写；请用 exec + sed/ed 等方式编辑`);
  }
  const { content, cksum } = splitCksum(r.stdout);
  if (content.includes("\0")) {
    throw new Error(`${file} 是二进制文件，不支持 edit`);
  }
  const count = content.split(params.old_string).length - 1;
  if (count === 0) {
    throw new Error(`old_string 在 ${file} 中未找到。请先用 read 查看精确内容（注意空白与缩进）`);
  }
  if (count > 1 && params.replace_all !== true) {
    throw new Error(`old_string 在 ${file} 中出现 ${count} 处，不唯一。请提供更长、唯一的 old_string，或设 replace_all: true`);
  }
  const next = params.replace_all === true
    ? content.split(params.old_string).join(params.new_string)
    : content.replace(params.old_string, params.new_string);
  const put = cksum !== null
    ? putFileIfUnchangedCommand(config, file, next, cksum)
    : putFileCommand(config, file, next);
  const w = await sshRun(config, put.command, { input: put.input });
  if (w.code === CONFLICT_EXIT_CODE) {
    throw new Error(`并发冲突：${file} 在读取后被其他会话/子代理修改，本次编辑未写入。请重新 read 最新内容后重试`);
  }
  if (w.failed || w.code !== 0) fail(`写回 ${file} 失败`, w, config);
  return { text: `已在 ${file} 中替换 ${params.replace_all === true ? count : 1} 处并写回`, isError: false };
}

function resolveBaseDir(config, p) {
  if (p === undefined || p === null || p === "") return config.root || ".";
  return resolveRemotePath(config, p);
}

async function toolGlob(params) {
  const { config } = requireToolConfig(params);
  const base = resolveBaseDir(config, params.path);
  const r = await sshRun(config, findFilesCommand(base));
  if (r.failed || r.code !== 0) fail("find 失败", r);
  const re = globToRegex(params.pattern);
  const basePrefix = base === "." ? "" : base.replace(/\/+$/, "") + "/";
  const files = r.stdout.split("\n")
    .filter((l) => l !== "")
    .map((l) => (basePrefix && l.startsWith(basePrefix) ? l.slice(basePrefix.length) : l.replace(/^\.\//, "")))
    .filter((rel) => re.test(rel))
    .sort();
  const cap = 2000;
  const shown = files.slice(0, cap);
  const text = shown.length === 0
    ? `未找到匹配 ${params.pattern} 的文件`
    : shown.join("\n") + (files.length > cap ? "\n" + truncationNote(`共 ${files.length} 个匹配，仅显示前 ${cap} 个`) : "");
  return { text, isError: false };
}

async function toolGrep(params) {
  const { config } = requireToolConfig(params);
  const base = resolveBaseDir(config, params.path);
  const max = Math.max(1, Math.floor(params.maxResults ?? 200));
  const include = typeof params.include === "string" && params.include !== "" ? params.include : null;
  const rgInclude = include ? ` -g ${shQuote(include)}` : "";
  const grepInclude = include ? ` --include=${shQuote(include)}` : "";
  const cmd = "if " + commandProbe("rg") + "; then " +
    `rg --no-ignore --hidden -n --no-heading --color never -g '!node_modules/**' -g '!.git/**'${rgInclude} -e ${shQuote(params.pattern)} ${shQuote(base)} || [ $? -eq 1 ]; ` +
    "else " +
    `grep -rnE --color=never${grepInclude} -e ${shQuote(params.pattern)} ${shQuote(base)} || [ $? -eq 1 ]; ` +
    "fi";
  const r = await sshRun(config, cmd);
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
  const { config } = requireToolConfig(params);
  const dir = resolveBaseDir(config, params.path);
  const r = await sshRun(config, `ls -la ${shQuote(dir)}`);
  if (r.failed || r.code !== 0) fail(`列出 ${dir} 失败`, r);
  return { text: `${dir}:\n${r.stdout}`, isError: false };
}

// status 探针：连通性 + 环境信息 + root 存在性 + 登录 shell
function statusProbeCommand(config) {
  const rootCheck = config.root
    ? ` && ([ -d ${shQuote(config.root)} ] && echo root:ok || echo root:MISSING)`
    : "";
  return "echo __OK__ && pwd && uname -sm && (" + commandProbe("rg") + " && echo rg:yes || echo rg:no)" +
    `${rootCheck} && printf 'login-shell:' && (ps -p $$ -o comm= 2>/dev/null || echo unknown)`;
}

// 从探针输出提取需要主动警告的问题
function statusWarnings(config, stdout) {
  const warnings = [];
  if (config.root && stdout.includes("root:MISSING")) {
    warnings.push(`root 目录 ${config.root} 在远程不存在，exec 的 cd 会失败——请用 set_config 修正 root`);
  }
  const shell = (stdout.match(/login-shell:(\S+)/) ?? [])[1] ?? "";
  if (/^(fish|csh|tcsh|nu)/i.test(shell)) {
    warnings.push(`远程登录 shell 是 ${shell}（非 POSIX）。本插件假定 POSIX shell，功能可能全部异常——建议把该用户登录 shell 改为 bash/sh`);
  }
  return warnings;
}

async function toolStatus() {
  const { path: configPath, config, error } = resolveConfig(process.cwd());
  const header = (configPath ? `配置文件：${configPath}` : `未找到配置文件（查找位置含 <workspace>/.zcode/${CONFIG_BASENAME} 与 ~/.zcode/${CONFIG_BASENAME}）`) + (error ? `\n${error}` : "");
  if (!isActive(config)) {
    return { text: `${header}\n远程工作区未配置。使用 /remote-setup <host> [root] 进行配置。`, isError: false };
  }
  const profileList = Object.entries(config.hosts ?? {})
    .map(([n, h]) => `${n}=${h?.host}${h?.root ? ":" + h.root : ""}`)
    .join("、");
  const summary = `host=${config.host}  root=${config.root ?? "(未设置)"}  模式=${resolveMode(config) === "collab" ? "本机协作" : "远程专用"}` +
    `  sudo提权=${readSudoPass(config) ? "已配置" : config.sudoPrompt !== false && process.platform === "win32" ? "弹窗（未配置密码时）" : "未配置"}` +
    `  本地放行=${resolveMode(config) === "collab" ? "（协作模式，本地全放行）" : Array.isArray(config.localAllow) && config.localAllow.length > 0 ? config.localAllow.length + " 个目录" : "无"}` +
    `  主机档案=${profileList || "无"}`;
  const started = Date.now();
  const r = await sshRun(config, statusProbeCommand(config), { timeoutMs: 20000 });
  const latency = Date.now() - started;
  if (r.failed || r.code !== 0) {
    const hint = sshErrorHint(r.stderr);
    return {
      text: `${header}\n${summary}\n连接失败（${latency}ms）：${(r.stderr ?? "").trim() || `exit ${r.code}`}` +
        `${hint ? `\n${hint}` : ""}\n排查：1) 本机能否 ssh ${shQuote(config.host)} 免密登录（仅支持密钥/agent 认证） 2) ~/.ssh/config 是否配置了该主机`,
      isError: true,
    };
  }
  const warnings = statusWarnings(config, r.stdout);
  return {
    text: `${header}\n${summary}\n连接正常（${latency}ms）：\n${r.stdout.trim()}` +
      (warnings.length > 0 ? `\n\n[警告]\n- ${warnings.join("\n- ")}` : ""),
    isError: false,
  };
}

async function toolSetConfig(params) {
  const resolved = resolveConfig(process.cwd());
  const old = resolved.config && isActive(resolved.config) ? resolved.config : {};
  // 落盘目标：显式指定 > 已存在的配置文件 > 候选链第一位（含 ZCODE_REMOTE_CONFIG 覆盖）
  const target = path.resolve(params.configPath || resolved.path || configCandidates(process.cwd())[0]);

  // 删除命名档案
  if (typeof params.removeProfile === "string" && params.removeProfile !== "") {
    if (!isActive(old)) throw new Error("尚无有效配置，无法删除档案");
    if (!old.hosts?.[params.removeProfile]) {
      throw new Error(`配置中没有主机档案 ${params.removeProfile}（现有：${Object.keys(old.hosts ?? {}).join("、") || "无"}）`);
    }
    const next = { ...old, hosts: { ...old.hosts } };
    delete next.hosts[params.removeProfile];
    if (Object.keys(next.hosts).length === 0) delete next.hosts;
    saveConfig(target, next);
    return { text: `已删除主机档案 ${params.removeProfile}。剩余档案：${Object.keys(next.hosts ?? {}).join("、") || "无"}`, isError: false };
  }

  // 增改命名档案（hosts 段）
  if (typeof params.profile === "string" && params.profile !== "") {
    const name = params.profile.trim();
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(name)) throw new Error("档案名仅限字母/数字/_/-（≤32 字符）");
    if (!isActive(old)) throw new Error("请先用 /remote-setup 配置默认主机，再添加多主机档案");
    const entry = mergeHostFields(params, old.hosts?.[name] ?? {});
    const next = { ...old, hosts: { ...(old.hosts ?? {}), [name]: entry } };
    saveConfig(target, next);
    chmodIfSecret(target, next);
    return {
      text: `已保存主机档案 ${name} 到 ${target}：\n${JSON.stringify(maskedHostSummary(entry), null, 2)}\n其他工具传 profile:"${name}" 即可切换到该主机（档案未设置的字段沿用顶层默认）。`,
      isError: false,
    };
  }

  // 顶层默认主机（保留 hosts 段不动）
  const next = mergeHostFields(params, old);
  if (old.hosts) next.hosts = old.hosts;
  saveConfig(target, next);
  chmodIfSecret(target, next);
  return {
    text: `已保存配置到 ${target}：\n${JSON.stringify(maskedHostSummary(next), null, 2)}\n主机档案：${Object.keys(next.hosts ?? {}).join("、") || "无"}\n说明：配置 sudoPass 后 sudo 与 root-only 读写自动提权（密码仅经 stdin）；localAllow 目录内的本地操作放行。`,
    isError: false,
  };
}

// ---------- 文件互传（本机 ⇄ 远程） ----------

// 互传的 ssh 超时：大文件需要远超默认 25s 的窗口（DEVELOPMENT §3：互传 300s）
const TRANSFER_TIMEOUT_MS = 300000;
// 递归下载的远程文件数上限：逐文件串行下载的调用预算随文件数线性膨胀，超限引导先压缩或分目录
const DOWNLOAD_MAX_FILES = 1000;

async function toolUpload(params) {
  const { config } = requireToolConfig(params);
  if (typeof params.localPath !== "string" || params.localPath.trim() === "") {
    throw new Error("缺少 localPath（本机源路径）");
  }
  const localAbs = path.resolve(params.localPath);
  const st = statSync(localAbs, { throwIfNoEntry: false });
  if (!st) throw new Error(`本机路径不存在：${localAbs}（localPath 是本机路径，如 E:\\dir\\file.zip）`);
  const remoteTarget = resolveRemotePath(config, params.remotePath);

  if (st.isDirectory()) {
    if (params.recursive !== true) {
      throw new Error(`${localAbs} 是目录；整目录上传请加 recursive: true，remotePath 为远程目标目录`);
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
    throw new Error(`文件超过 ${MAX_RAW_BYTES} 字节上限，请先压缩或分卷`);
  }
  const content = readFileSync(localAbs);
  const put = putFileCommand(config, remoteTarget, content, { executable: params.executable === true });
  const r = await sshRun(config, put.command, { input: put.input, timeoutMs: TRANSFER_TIMEOUT_MS });
  if (r.failed || r.code !== 0) fail("上传失败", r, config);
  return { text: `已上传 ${localAbs} → ${remoteTarget}（${content.length} 字节${params.executable === true ? "，已 chmod +x" : ""}）`, isError: false };
}

async function toolDownload(params) {
  const { config } = requireToolConfig(params);
  if (typeof params.localPath !== "string" || params.localPath.trim() === "") {
    throw new Error("缺少 localPath（本机目标路径）");
  }
  const remoteTarget = resolveRemotePath(config, params.remotePath);
  const localAbs = path.resolve(params.localPath);

  if (params.recursive === true) {
    const list = await sshRun(config, findFilesCommand(remoteTarget));
    if (list.failed || list.code !== 0) fail("列出远程目录失败", list);
    const prefix = remoteTarget.replace(/\/+$/, "") + "/";
    const files = list.stdout.split("\n")
      .filter((l) => l !== "")
      .map((l) => (l.startsWith(prefix) ? l.slice(prefix.length) : l));
    if (files.length > DOWNLOAD_MAX_FILES) throw new Error(`远程目录文件数 ${files.length} 超过 ${DOWNLOAD_MAX_FILES} 上限，请分目录拉取或先压缩`);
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

  const get = getFileCommand(config, remoteTarget);
  const r = await sshRun(config, get.command, { input: get.input, raw: true, timeoutMs: TRANSFER_TIMEOUT_MS });
  if (r.failed || r.code !== 0) {
    if (/is a directory/i.test(r.stderr)) {
      throw new Error(`${remoteTarget} 是远程目录；整目录下载请加 recursive: true`);
    }
    fail("下载失败", r, config);
  }
  if (r.truncated) throw new Error(`文件超过 ${MAX_RAW_BYTES} 字节上限`);
  // 远端读取成功后才落盘，失败不产生/破坏本地文件
  mkdirSync(path.dirname(localAbs), { recursive: true });
  writeFileSync(localAbs, r.stdoutBuf);
  return { text: `已下载 ${remoteTarget} → ${localAbs}（${r.stdoutBuf.length} 字节）`, isError: false };
}

// ---------- 远程后台任务 ----------

async function toolTaskStart(params) {
  const { config } = requireToolConfig(params);
  if (typeof params.command !== "string" || params.command.trim() === "") {
    throw new Error("缺少 command");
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
    if (r.failed || r.code === 0 || !/E_EXISTS/.test(r.stdout + r.stderr)) break;
    r = null;
  }
  if (r === null) throw new Error("任务 id 连续冲突（极小概率），请重试 task_start");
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
  const { config } = requireToolConfig(params);
  const waitMs = clamp(params.waitMs ?? 20000, 0, TASK_WAIT_MAX_SECONDS * 1000);
  const r = await sshRun(config, taskResultCommand(params.id, Math.round(waitMs / 1000), params.tail), {
    timeoutMs: waitMs + TASK_RESULT_GRACE_MS,
  });
  if (r.failed || r.code !== 0) fail(`获取任务结果失败`, r);
  return { text: `任务 ${params.id}：\n${r.stdout.trim()}`, isError: false };
}

async function toolTaskLogs(params) {
  const { config } = requireToolConfig(params);
  const r = await sshRun(config, taskLogsCommand(params.id, { tail: params.tail, offset: params.offset }));
  if (r.failed || r.code !== 0) fail(`获取任务日志失败`, r);
  return { text: `任务 ${params.id}：\n${r.stdout.trim()}`, isError: false };
}

async function toolTaskList() {
  const { config } = requireToolConfig(params);
  const r = await sshRun(config, taskListCommand());
  if (r.failed || r.code !== 0) fail(`列出任务失败`, r);
  const tasks = parseTaskList(r.stdout);
  if (tasks.length === 0) return { text: "当前没有后台任务。用 task_start 启动。", isError: false };
  const lines = tasks.map((t) =>
    `${t.id}  [${t.state === "done" ? `完成 rc=${t.rc}` : "运行中"}]  日志 ${t.size}B  ${t.cmd}`);
  return { text: `共 ${tasks.length} 个任务（目录 ~/.remote-ssh-tasks）：\n${lines.join("\n")}`, isError: false };
}

async function toolTaskStop(params) {
  const { config } = requireToolConfig(params);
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
  task_start: toolTaskStart,
  task_result: toolTaskResult,
  task_logs: toolTaskLogs,
  task_list: toolTaskList,
  task_stop: toolTaskStop,
  status: toolStatus,
  set_config: toolSetConfig,
};

// ---------- MCP 协议 ----------

function respond(id, payload) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...payload }) + "\n");
}

async function handleRequest(msg) {
  if (msg.method === "initialize") {
    respond(msg.id, {
      result: {
        protocolVersion: msg.params?.protocolVersion ?? "2024-11-05",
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
      const { text, isError } = await handler(msg.params?.arguments ?? {});
      respond(msg.id, { result: { content: [{ type: "text", text }], isError: Boolean(isError) } });
    } catch (err) {
      respond(msg.id, { result: { content: [{ type: "text", text: err.message }], isError: true } });
    }
  } else {
    respond(msg.id, { error: { code: -32601, message: `Method not found: ${msg.method}` } });
  }
}

process.on("uncaughtException", (err) => console.error("[remote-ssh] uncaught:", err));
process.on("unhandledRejection", (err) => console.error("[remote-ssh] unhandled:", err));

// 并发分发：每个请求独立执行，慢命令不阻塞后续工具调用。
// 宿主对单次工具调用约 30s 超时——串行处理会让被宿主放弃的长命令把整个服务器占住，
// 连 echo/status 这类秒回的调用也跟着超时。
const dispatch = (m) => {
  if (m.id === undefined || m.id === null) return;
  handleRequest(m).catch((err) => {
    console.error("[remote-ssh] 处理消息失败:", err);
    respond(m.id, { error: { code: -32603, message: `Internal error: ${err.message}` } });
  });
};

for await (const line of createInterface({ input: process.stdin })) {
  const trimmed = line.trim();
  if (trimmed === "") continue;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    console.error("[remote-ssh] 忽略非法 JSON 行");
    continue;
  }
  if (Array.isArray(msg)) msg.forEach(dispatch);
  else dispatch(msg);
}
