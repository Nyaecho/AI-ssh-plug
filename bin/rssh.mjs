#!/usr/bin/env node
// rssh 入口：agent 用 Bash 工具直接调用的远程通道（0.18.0）。
// 形态=「带工作区配置的 ssh」：除 --set 外，rssh 之后的所有内容原样传入连接目标——
// 不设任何子命令动词（读文件=rssh cat、写=heredoc、互传=tar 管道，手册教 shell 手艺）。
// 语义镜像宿主 Bash 工具：cd 延续（成功才延续）、env 不延续、stdout/stderr 原样（二进制直通）、
// 退出码透传。领域逻辑在 lib/（与 MCP 通道同源）；本文件只做 --set 分发与回执打印。
// 经 shim（日常路径，RSSH_VIA_SHIM=1 由 shim 模板注入）只认 --set 元操作；直接 node 调用
// （安装引导路径，shim 存在前唯一入口）额外认 setup/uninstall/config/help——不占日常命名空间。
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  annotateAliveFailureMessage, annotateDuration, annotateEnvDiscoveryCommand, annotateLaunchCommand,
  annotateOverlayScript, cdPrefix, chmodIfSecret, classifyAnnotateFailure, classifySudoVerifyResult, clamp,
  clearSudoAuthFailureCount, cmdUa, CM_FAILURE_RE, composeRsshExec, composeRsshStdinExec, CONFIG_BASENAME,
  configCandidates, controlMasterArgs, controlMasterSocketPath, DEFAULT_TIMEOUT_MS, dpapiProtectForStorage,
  dpapiProtectForStorageSync, ensureRsshInstall, ensureSkillInstall, FAST_CONNECT_TIMEOUT, isActive,
  isPng as isPngImage, isPromptSupported, loadCarriedCwdFor, maskedHostSummary, mergeHostFields,
  notConfiguredMessage, parseAnnotateAlive, parseAnnotateEnv, parseScreenshotFailure, parseSetArgs,
  pngDimensions as pngImageDimensions, promptConfigDialog, promptLocalPassword, readCmOff, readRawStdin,
  readSudoPass, recordSudoAuthFailure, resolveConfig, resolveSudoPassAsync, resolveRemotePath,
  requoteArgv, RSSH_DIRNAME, RSSH_TIMEOUT_ENV, sanitizeMarks, sanitizeShotName, saveCarriedCwdFor,
  saveConfig, saveSudoPassForInvoking, screenshotCascadeScript, shQuote, shotDefaultName, shotDirFor,
  SHOT_DEFAULT_MAX_WIDTH, SHOT_MAX_BYTES, STDIN_TRANSPORT_THRESHOLD, shouldPromptForSudo, splitCksum,
  sshErrorHint, sshRun, sshSupportsControlMaster, sudoAuthFailureCount, sudoRetryNote, sudoVerifyCommand,
  uninstallRssh, walkLocal, wantsSudoInCommand, writeCmOff,
} from "../lib/common.mjs";

// 脚本自身所在插件根（setup 写指针用；经 shim 调用时指针才是入口，两者必须一致）
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOME = os.homedir();

const USAGE = `rssh — 带工作区配置的 ssh 通道（agent 用 Bash 直接调用；无前缀的命令 = 本地执行）

用法：rssh --set host=<别名> [root=/远程/路径] [sudoPass=...] [sudoPrompt=true|false]
                [profile=<档案名> host=... ] [removeProfile=<档案名>]
      rssh --shot [短名] [--max-width=N] [--display=:0]
                远程截图落 <workspace>/.zcode/shot/<短名>.png（缺省 HHmmss 时间名），Read 看图
      rssh --annotate [marks.json路径] [--imgw=W] [--imgh=H] [--dur=ms]
                物理屏幕标注（marks 缺省 .zcode/shot/marks.json，Write 覆盖式更新；坐标来自截图）
      rssh --ua-setup | --ualaunch <exe> [args...] | --ua <steps.json> [--ua-pull]
                | --uashot <win> [名] | --uaclick <win> <x> <y> [dbl|r] | --uakey <win> <vk>
                | --uauni <字符|码点> | --uacombo <修饰键vk> <键vk>
                VM 内 GUI 自动化（Windows 远程；用法与 agent 循环见 SKILL.md「远程 GUI 自动化」段）
      rssh <任意 shell 命令>     其余一切原样传入远程（镜像本地 Bash：cd 延续、退出码透传、
                                stdin/stdout 二进制直通——tar/base64 管道与本地重定向可用）

配置文件自动按 <workspace>/.zcode/remote-workspace.json → 上级目录 → ~/.zcode/ 链解析；
profile 切换用环境变量 ZCODE_REMOTE_DEFAULT_PROFILE；超时 ZCODE_RSSH_TIMEOUT_MS（默认 110s）。
安装类元操作走直接调用：node <插件路径>/bin/rssh.mjs setup|uninstall|config [clear]|help`;

function die(message, code = 1) {
  if (message) process.stderr.write(message.endsWith("\n") ? message : message + "\n");
  process.exit(code);
}

// 元操作 flag 解析（仅 --shot/--annotate/--set 模式内使用）：--key=value / --key（布尔）；
// 其余 token 按 order 进 rest。透传路径绝不使用本函数（保真第一）。
function parseFlags(tokens) {
  const flags = {};
  const rest = [];
  for (const t of tokens ?? []) {
    const m = /^--([A-Za-z][\w-]*)(?:=(.*))?$/.exec(t);
    if (m) flags[m[1]] = m[2] === undefined ? true : m[2];
    else rest.push(t);
  }
  return { flags, rest };
}

function loadConfig() {
  const { config } = resolveConfig(process.cwd());
  if (!isActive(config)) die(notConfiguredMessage({ pluginRoot: PLUGIN_ROOT }), 3);
  return config;
}

// CM 连接选项：版本串快判 + off 缓存短路（MSYS2 ssh 版本串伪装"支持"但 AF_UNIX 仿真即坏，
// 功能探测靠 exec 的降级重试完成并写缓存——此后本机对该主机零浪费直连）。
function cmArgsFor(config) {
  if (readCmOff(HOME, config.host)) return null;
  try {
    const v = spawnSync("ssh", ["-V"], { encoding: "utf8" });
    if (!sshSupportsControlMaster(`${v?.stderr ?? ""}${v?.stdout ?? ""}`)) return null;
    const sock = controlMasterSocketPath(HOME, config.host);
    mkdirSync(path.dirname(sock), { recursive: true });
    return controlMasterArgs(sock);
  } catch {
    return null;
  }
}


// ---------- sudo 弹窗补齐（单发验证流；CLI 进程单次生命周期：无并发共享、
// 无跨调用缓存与失败计数记忆——跨调用免弹靠弹窗「保存密码」勾选落盘或 --set sudoPass） ----------
// 弹窗文案要显示的两个路径：调用目录（cwd）与密码将写入的配置文件（本次解析到的那份，无则兜底首选）
function sudoPassSaveTarget(cwd) {
  try {
    const resolved = resolveConfig(cwd);
    return path.resolve(resolved.path || configCandidates(cwd)[0]);
  } catch { return ""; }
}

async function acquireSudoPassOrThrow(config) {
  const countBefore = sudoAuthFailureCount(config.host);
  const prompted = await promptLocalPassword({
    host: config.host,
    note: countBefore > 0 ? sudoRetryNote(countBefore) : "",
    cwd: process.cwd(),
    configPath: sudoPassSaveTarget(process.cwd()),
  });
  if (!prompted || !prompted.pass) {
    throw new Error("sudo 密码弹窗已取消或超时，未获得密码，本次命令未执行。请重试并在弹窗中输入正确密码；若不便交互输入，可配置 sudoPass（rssh --set sudoPass=...）或改用 sudoers NOPASSWD");
  }
  const { pass, save } = prompted;
  const probe = await sshRun(config, sudoVerifyCommand(), {
    input: `${pass}\n`,
    timeoutMs: 5000,
    connectTimeout: FAST_CONNECT_TIMEOUT,
  });
  const verdict = classifySudoVerifyResult(probe);
  if (verdict === "verified") {
    clearSudoAuthFailureCount(config.host);
    if (save) {
      // 只写 stderr：cmdExec 的 stdout 是二进制直通通道（tar/cat > 本地文件），本地文案不得混入。
      // 加密语义在写入口单源（dpapiProtectForStorage：win32 → dpapi1 密文；不支持/失败 → 明文回退 + note）
      try {
        const enc = await dpapiProtectForStorage(pass);
        const { target, where } = saveSudoPassForInvoking(process.cwd(), enc.value);
        const form = enc.encrypted ? "DPAPI 加密密文" : "明文";
        process.stderr.write(`已按弹窗勾选把 sudo 密码（${form}）写入 ${target}（${where}）——此后该工作区 sudo 不再弹窗。${enc.note ? enc.note + "。" : ""}清除：rssh --set sudoPass=\n`);
      } catch (err) {
        process.stderr.write(`sudo 密码未能保存（不影响本次执行，下次仍会弹窗）：${err.message}\n`);
      }
    }
    return pass;
  }
  if (verdict === "unavailable") {
    const detail = (probe.stderr ?? "").trim() || `exit ${probe.code}`;
    throw new Error(`sudo 密码验证未完成（连接或环境问题，非密码错误）：${detail}`);
  }
  const count = recordSudoAuthFailure(config.host);
  throw new Error(`sudo 密码错误（第 ${count} 次连续错误）。直接重新执行命令即会重新弹窗验证；连续多次错误可能触发服务器账户锁定（如 pam_faillock），请核对密码后再试，或配置 sudoPass / sudoers NOPASSWD`);
}

// ---------- exec（默认路径：--set 之外的一切原样透传） ----------
async function cmdExec(tokens) {
  // --ua* 动词族（VM 内 GUI 自动化，lib/ua.mjs）：在透传组装前拦截。shim 对未知动词原样
  // 透传到本函数（--ua* 不占 shim 白名单，一字节未改），直接 node 调用同路径——两条入口一致。
  // 现有路径（--set/--shot/--annotate/普通命令）零改动
  if (/^--ua/.test(String(tokens?.[0] ?? ""))) {
    return cmdUa(tokens, { die, cwd: process.cwd(), pluginRoot: PLUGIN_ROOT });
  }
  const command = requoteArgv(tokens);
  if (command === "") die("rssh: 缺少命令（用法：rssh <任意 shell 命令>；配置用 rssh --set key=value）", 2);
  const config = loadConfig();
  // 条件注入（惰性解密）：只有命令真正用到 sudo（独立词或 {{SUDO_PASS}} 占位符，判定单源
  // wantsSudoInCommand）才解析/解密密码——dpapi1 密文的解密要 spawn PowerShell，不能让每条
  // 命令付费；不含 sudo 的命令 stdin 首行不再被密码占用（存量行为：配置密码后所有命令都吃
  // prelude，"cat > f" 类消费 stdin 的命令会把密码写进文件首行——本重构顺带修复）。
  let sudoPass = null;
  if (wantsSudoInCommand(command)) {
    try {
      sudoPass = await resolveSudoPassAsync(config);
    } catch (err) {
      die(err.message, 1); // 解密失败不可重试（跨机器/跨用户/损坏），文案自带重新保存指引
    }
    if (!sudoPass && shouldPromptForSudo({ config, command, supported: isPromptSupported() })) {
      // 无可用密码且命令含独立 sudo：sudo -n true 预检（免密可用/网络失败都不弹窗），确需密码再弹窗验证
      const check = await sshRun(config, `${cdPrefix(config)}command sudo -n true 2>/dev/null`, {
        timeoutMs: 10000,
        connectTimeout: FAST_CONNECT_TIMEOUT,
      });
      if (!check.failed && check.code !== 0) sudoPass = await acquireSudoPassOrThrow(config);
    }
  }
  const ws = process.cwd();
  const lastCwd = loadCarriedCwdFor(ws, { home: HOME });
  // 默认无内部超时（生命周期由宿主 Bash 管理：前台 timeout 参数默认 120s/最大 600s，后台不限；
  // 连接死亡由 ssh ServerAliveInterval 保活 ~45s 自断兜底）。ZCODE_RSSH_TIMEOUT_MS 可设显式上限。
  const envRaw = Number(process.env[RSSH_TIMEOUT_ENV]);
  const timeoutMs = Number.isFinite(envRaw) && envRaw > 0 ? clamp(envRaw, 1000, 600000) : 0;
  // stdin 二进制直通（TTY = 空内容，绝不等待交互输入）；sudo 密码行由 composeRsshExec 前置
  const stdinBuf = process.stdin.isTTY ? Buffer.alloc(0) : await readRawStdin();
  // 传输选择（1.0.0 aliyserver 实测：部分 sshd/云盾组件解析超长 exec 串段错误砸死 sshd，
  // ~700 字节门槛、255+零 stderr；stdin 通道免疫）：
  // - 预判：传输 A 的组合串超 STDIN_TRANSPORT_THRESHOLD → 直接走传输 B（b64 脚本走 stdin）
  // - 特征降级：传输 A 失败且 exit 255 + stderr 全空（sshd 被静默砸死的独有签名；auth 失败/
  //   不可达/mux 噪音都有 stderr）→ 用传输 B 重试一次
  // - off 缓存误伤排除：shield 崩溃不是 CM 的锅，writeCmOff 不因它触发（cmBroken 只认 CM 族）
  const composedA = composeRsshExec(config, { command, stdin: stdinBuf, lastCwd, sudoPass });
  const useStdin = Buffer.byteLength(composedA.command, "utf8") > STDIN_TRANSPORT_THRESHOLD;
  let remote = composedA.command;
  let input = composedA.input;
  if (useStdin) {
    const b = composeRsshStdinExec(config, { command, stdin: stdinBuf, lastCwd, sudoPass });
    remote = b.remote;
    input = b.input;
  }
  const extra = useStdin ? null : cmArgsFor(config);
  // CM 故障检测（0.18 真机教训：MSYS2 ssh 会"带病成功"——mux reset 后自动 disabling
  // multiplexing 直连，exit 0 但 stderr 带噪音且 socket 残留）。无论成败，stderr 命中
  // CM 故障族即写 off 缓存（此后本机对该主机直连，不再吃噪音）。
  // 流式模式（stdout 原始字节实时直通——二进制安全 + 宿主后台缓冲随到随收=长任务直播；
  // stderr 行缓冲直通，cwd 标记行剥离并在此保存延续状态）
  let r = await sshRun(config, remote, {
    input, timeoutMs, extraArgs: extra, stream: true,
    onCwd: (cwd) => saveCarriedCwdFor(ws, cwd, { home: HOME }),
  });
  const cmBroken = Boolean(extra) && CM_FAILURE_RE.test(r.stderr ?? "");
  if (cmBroken) writeCmOff(HOME, config.host);
  // 主机不可达类（timed out/refused/no route）：CM 降级救不了——不写 off（主机恢复后 CM
  // 或许可用），也不浪费一次注定失败的重试
  const hostUnreachable = /connect to host .*: (connection timed out|connection refused|no route to host)/i.test(r.stderr ?? "");
  if (cmBroken && r.failed && !hostUnreachable) {
    r = await sshRun(config, remote, { input, timeoutMs, extraArgs: null, stream: true });
  }
  // shield 特征降级：传输 A 失败 + 255 + 零 stderr → 传输 B 重试一次。不写任何持久标记：
  // shield 崩溃与 CM 无关（不误写 off）；600 预判已让 >600 字节的命令下次直接走 B，
  // 600-700 灰区至多撞一次
  const shieldCrash = r.failed && r.code === 255 && (r.stderr ?? "").trim() === "" && !hostUnreachable;
  if (shieldCrash && !useStdin) {
    const b = composeRsshStdinExec(config, { command, stdin: stdinBuf, lastCwd, sudoPass });
    r = await sshRun(config, b.remote, {
      input: b.input, timeoutMs, extraArgs: null, stream: true,
      onCwd: (cwd) => saveCarriedCwdFor(ws, cwd, { home: HOME }),
    });
  }
  if (r.failed) {
    // 流式模式下 stderr 已实时外吐（含 ssh 自己的分级尝试过程），失败文案只补 hint 与
    // 超时注记，不再重复拼接 stderr 原文
    const hint = sshErrorHint(r.stderr);
    die(`ssh 执行失败：${hint ? "\n" + hint : ""}${r.timedOut ? "\n命令超时未结束（远程进程可能仍在跑）。长任务请用 Bash 的 run_in_background 直跑 rssh <命令>。" : ""}`, 255);
  }
  process.exit(r.code);
}

// ---------- --shot：远程截图 → 工作区 .zcode/shot/ 落盘 → agent 用 Read 看图 ----------
// 名字短而有含义（agent 指定），缺省 HHmmss；同目录同名为覆盖语义（scratch 性质，可随手清理）。
async function cmdShot(tokens) {
  const { flags, rest } = parseFlags(tokens);
  const config = loadConfig();
  let name;
  try {
    name = sanitizeShotName(rest[0]);
  } catch (err) {
    die(err.message, 2);
  }
  const outPath = path.join(shotDirFor(process.cwd()), name || shotDefaultName());
  const maxWidth = clamp(Number(flags["max-width"] ?? SHOT_DEFAULT_MAX_WIDTH) || 0, 0, 4096);
  const r = await sshRun(config, screenshotCascadeScript({ display: typeof flags.display === "string" ? flags.display : undefined, maxWidth }), {
    raw: true,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  });
  if (r.failed || r.code !== 0) die(parseScreenshotFailure(r.stderr, r.code), 1);
  if (r.truncated || r.stdoutBuf.length > SHOT_MAX_BYTES) {
    die(`截图原始字节超过 ${Math.round(SHOT_MAX_BYTES / 1024 / 1024)}MB 上限。请加 --max-width=N 降采样（需远程有 ImageMagick）`, 1);
  }
  if (!isPngImage(r.stdoutBuf)) die("远端返回的字节流不是 PNG 图像（可能被会话横幅/告警污染）。请重试；若持续出现，用 rssh exec 检查远端截图工具行为", 1);
  mkdirSync(path.dirname(outPath), { recursive: true });
  writeFileSync(outPath, r.stdoutBuf);
  const dims = pngImageDimensions(r.stdoutBuf);
  process.stdout.write(
    `已保存截图 ${outPath}（PNG ${dims ? `${dims.width}x${dims.height}` : "未知尺寸"}，${r.stdoutBuf.length} 字节）。` +
    `用 Read 工具读取该路径查看屏幕${dims ? `；annotate 坐标以它为基准（--imgw=${dims.width} --imgh=${dims.height}）` : ""}\n`,
  );
}

// ---------- --annotate：物理屏幕标注（marks.json 固定名同目录，Write 覆盖式更新） ----------
async function cmdAnnotate(tokens) {
  const { flags, rest } = parseFlags(tokens);
  const config = loadConfig();
  const marksFile = rest[0] ? path.resolve(rest[0]) : path.join(shotDirFor(process.cwd()), "marks.json");
  let rawMarks;
  try {
    rawMarks = JSON.parse(readFileSync(marksFile, "utf8"));
  } catch (err) {
    die(`marks 文件不可读或非合法 JSON：${marksFile}（${err.message}）。先用本地 Write 把标记数组 [{x,y,w,h,label?}...] 写到 .zcode/shot/marks.json（坐标来自最近的 --shot 截图）再调用`, 2);
  }
  const marks = sanitizeMarks(rawMarks);
  const { ms: durationMs, note: durationNote } = annotateDuration(flags.dur !== undefined ? Number(flags.dur) : undefined);
  const imgW = Math.max(0, Math.round(Number(flags.imgw) || 0));
  const imgH = Math.max(0, Math.round(Number(flags.imgh) || 0));
  // a. 同步预检（env 发现 + 依赖探测）；b. setsid 后台启动 + 内联存活确认；c. SHOWN 门槛
  const pre = await sshRun(config, annotateEnvDiscoveryCommand(), { timeoutMs: 15000, connectTimeout: FAST_CONNECT_TIMEOUT });
  if (pre.failed || pre.code === 255) die(`远程标注预检失败：${(pre.stderr ?? "").trim() || `exit ${pre.code}`}`, 1);
  if (pre.code !== 0) die(classifyAnnotateFailure(pre.stderr, pre.code), 1);
  const env = parseAnnotateEnv(pre.stdout);
  const script = annotateOverlayScript({ marks, durationMs, imgWidth: imgW, imgHeight: imgH });
  const r = await sshRun(config, annotateLaunchCommand({ script, display: env.display, xauthority: env.xauthority }), {
    timeoutMs: 10000,
    connectTimeout: FAST_CONNECT_TIMEOUT,
  });
  if (r.failed || r.code !== 0) die(`远程标注启动失败：${(r.stderr ?? "").trim() || `exit ${r.code}`}`, 1);
  const alive = parseAnnotateAlive(r.stdout);
  if (!alive.shown || alive.traceback) die(annotateAliveFailureMessage(alive), 1);
  const sx = imgW > 0 && env.screenW > 0 ? env.screenW / imgW : null;
  const sy = imgH > 0 && env.screenH > 0 ? env.screenH / imgH : null;
  const hasScale = sx !== null && sy !== null;
  process.stdout.write(
    `已向 ${config.host} 的物理屏幕投送 ${marks.length} 个标注（红框+编号圆片；已确认窗口显示：SHOWN 事件在场）` +
    (hasScale ? `，坐标已按截图 ${imgW}x${imgH} → 屏幕 ${env.screenW}x${env.screenH} 换算` : "，坐标按物理像素解释") +
    `，${Math.round(durationMs / 1000)} 秒后自动消退${durationNote ? `（${durationNote}）` : ""}\n`,
  );
}

// ---------- --set：写工作区配置（自动读取现有配置做字段级合并） ----------
// 三个分支镜像 mcp-server 的 set_config（删除档案 / 增改档案 / 顶层默认主机），Phase 2 MCP
// 退役后此处为唯一入口。sudoPrompt 文本形态在此收敛为布尔（mergeHostFields 只收 boolean）。
function cmdSet(tokens) {
  let params;
  try {
    params = parseSetArgs(tokens);
  } catch (err) {
    die(err.message, 2);
  }
  if (params.sudoPrompt !== undefined) {
    if (params.sudoPrompt !== "true" && params.sudoPrompt !== "false") {
      die(`sudoPrompt 仅接受 true/false，收到「${params.sudoPrompt}」`, 2);
    }
    params.sudoPrompt = params.sudoPrompt === "true";
  }
  // 写入口统一加密（与弹窗保存同源语义）：非空 sudoPass → dpapi1 密文；不支持/失败回退明文 + stderr 说明。
  // 空值（清除语义）不加密，交由 mergeHostFields 原有逻辑。
  if (typeof params.sudoPass === "string" && params.sudoPass !== "") {
    const enc = dpapiProtectForStorageSync(params.sudoPass);
    params.sudoPass = enc.value;
    if (enc.note) process.stderr.write(enc.note + "\n");
  }
  const resolved = resolveConfig(process.cwd());
  const old = resolved.config && isActive(resolved.config) ? resolved.config : {};
  const target = path.resolve(resolved.path || configCandidates(process.cwd())[0]);

  if (typeof params.removeProfile === "string" && params.removeProfile !== "") {
    if (!isActive(old)) die("尚无有效配置，无法删除档案", 1);
    if (!old.hosts?.[params.removeProfile]) {
      die(`配置中没有主机档案 ${params.removeProfile}（现有：${Object.keys(old.hosts ?? {}).join("、") || "无"}）`, 1);
    }
    const next = { ...old, hosts: { ...old.hosts } };
    delete next.hosts[params.removeProfile];
    if (Object.keys(next.hosts).length === 0) delete next.hosts;
    saveConfig(target, next);
    process.stdout.write(`已删除主机档案 ${params.removeProfile}。剩余档案：${Object.keys(next.hosts ?? {}).join("、") || "无"}\n`);
    return;
  }
  if (typeof params.profile === "string" && params.profile !== "") {
    const name = params.profile.trim();
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(name)) die("档案名仅限字母/数字/_/-（≤32 字符）", 2);
    if (!isActive(old)) die("请先用 --set 配置默认主机（rssh --set host=<别名>），再添加多主机档案", 1);
    const entry = mergeHostFields(params, old.hosts?.[name] ?? {});
    const next = { ...old, hosts: { ...(old.hosts ?? {}), [name]: entry } };
    saveConfig(target, next);
    chmodIfSecret(target, next);
    process.stdout.write(
      `已保存主机档案 ${name} 到 ${target}：\n${JSON.stringify(maskedHostSummary(entry), null, 2)}\n` +
      `切换：每条命令带前缀 ZCODE_REMOTE_DEFAULT_PROFILE=${name} rssh <命令>（Bash 各命令 env 独立，无会话级持久切换）。\n`,
    );
    return;
  }
  const next = mergeHostFields(params, old);
  if (old.hosts) next.hosts = old.hosts;
  saveConfig(target, next);
  chmodIfSecret(target, next);
  process.stdout.write(
    `已保存配置到 ${target}：\n${JSON.stringify(maskedHostSummary(next), null, 2)}\n` +
    `主机档案：${Object.keys(next.hosts ?? {}).join("、") || "无"}\n` +
    `验证：rssh echo ok。配置 sudoPass 后 sudo 与 root-only 读写自动提权（密码仅经 stdin；win32 下以 DPAPI 加密落盘）。\n`,
  );
}

// ---------- 安装类元操作（直接 node 调用才可达；经 shim 严格透传，不占日常命名空间） ----------
// Windows 用户级 PATH（系统环境变量）：reg query/add 保 REG_EXPAND_SZ 类型（setx 会在
// >1024 字符时静默截断，禁用）。当前宿主进程不会立即看到（PATH 在宿主启动时捕获）——
// agent 通道靠 ~/.bashrc（立即可见），此处为其他终端与宿主重启后的持久保障。best-effort。
function writeWindowsUserPath() {
  if (process.platform !== "win32") return "skipped";
  try {
    const q = spawnSync("reg", ["query", "HKCU\\Environment", "/v", "Path"], { encoding: "utf8" });
    const m = /^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.*)$/m.exec(q.stdout ?? "");
    const cur = m ? m[1] : "";
    if (cur.includes(RSSH_DIRNAME)) return "already";
    const newValue = (cur.trim().replace(/;+$/, "") + (cur.trim() ? ";" : "") + `%USERPROFILE%\\${RSSH_DIRNAME}\\bin`);
    const type = /REG_EXPAND_SZ/.test(q.stdout ?? "") ? "REG_EXPAND_SZ" : "REG_SZ";
    const add = spawnSync("reg", ["add", "HKCU\\Environment", "/v", "Path", "/t", type, "/d", newValue, "/f"], { encoding: "utf8" });
    return add.status === 0 ? "written" : "failed";
  } catch {
    return "failed";
  }
}

function cmdSetup() {
  const out = ensureRsshInstall(PLUGIN_ROOT, { home: HOME });
  const skillInstalled = ensureSkillInstall(PLUGIN_ROOT, { home: HOME });
  const winPath = writeWindowsUserPath();
  const touched = [
    out.shimWritten && `  shim    ~/${RSSH_DIRNAME}/bin/rssh（已写入/更新）`,
    out.pointerWritten && `  指针    ~/${RSSH_DIRNAME}/source.txt → ${PLUGIN_ROOT}`,
    out.bashrcWritten && `  PATH    ~/.bashrc（已追加，agent 的 Bash 下一条命令即生效）`,
    out.profileWritten && `  profile ~/.bash_profile（已补 source ~/.bashrc）`,
    winPath === "written" && `  系统    Windows 用户 PATH（已追加；对宿主重启后的新进程生效）`,
    skillInstalled && `  手册    ~/.zcode/skills/remote-ssh/SKILL.md（用户级，插件卸载后仍被 agent 发现）`,
    out.homeBinWritten && `  家 bin  ${out.homeBinPath}（副本；该目录已在宿主 PATH，立即生效）`,
  ].filter(Boolean);
  process.stdout.write(
    (touched.length > 0 ? `rssh 安装完成：\n${touched.join("\n")}\n` : "rssh 已是最新安装（无变更）。\n") +
    "验证：Bash 里执行 rssh echo ok。卸载：node bin/rssh.mjs uninstall\n",
  );
}

function cmdUninstall() {
  uninstallRssh({ home: HOME });
  process.stdout.write(`已卸载 rssh（删除 ~/${RSSH_DIRNAME} 与 ~/.bashrc 中的 PATH 行）。远程配置文件不受影响。\n`);
}

async function cmdConfig(tokens) {
  if ((tokens ?? [])[0] === "clear") {
    const resolved = resolveConfig(process.cwd());
    if (!resolved.path) return void process.stdout.write("当前没有配置文件，无需清空。\n");
    unlinkSync(resolved.path);
    return void process.stdout.write(`已删除配置文件 ${resolved.path}，回到未配置状态。\n`);
  }
  const resolved = resolveConfig(process.cwd());
  const answers = await promptConfigDialog({ host: resolved.config?.host ?? "", root: resolved.config?.root ?? "" });
  if (!answers || !answers.host) die("配置弹窗已取消或超时，未保存任何配置。需要时再次运行 config，或用 rssh --set 编程式配置", 1);
  const old = resolved.config ?? {};
  const entry = { host: answers.host };
  if (answers.root) entry.root = answers.root;
  if (old.host === answers.host && old.sudoPass) entry.sudoPass = old.sudoPass;
  if (old.host === answers.host && old.sudoPrompt !== undefined) entry.sudoPrompt = old.sudoPrompt;
  const next = old.hosts ? { ...entry, hosts: old.hosts } : entry;
  const target = path.resolve(resolved.path || path.join(process.cwd(), ".zcode", CONFIG_BASENAME));
  saveConfig(target, next);
  chmodIfSecret(target, next);
  process.stdout.write(`已保存配置到 ${target}：\n${JSON.stringify(maskedHostSummary(entry), null, 2)}\n验证：rssh echo ok\n`);
}

// ---------- 路由 ----------
// 经 shim（RSSH_VIA_SHIM=1）：严格透传，唯一元操作 = --set。
// 直接 node 调用：额外允许 setup/uninstall/config/help（安装引导路径）。
const NODE_META = {
  help: () => process.stdout.write(USAGE + "\n"),
  setup: () => cmdSetup(),
  uninstall: () => cmdUninstall(),
  config: (t) => cmdConfig(t),
};

const argv = process.argv.slice(2);
try {
  if (argv[0] === "--set") await cmdSet(argv.slice(1));
  else if (argv[0] === "--shot") await cmdShot(argv.slice(1));
  else if (argv[0] === "--annotate") await cmdAnnotate(argv.slice(1));
  else if (process.env.RSSH_VIA_SHIM !== "1" && NODE_META[argv[0]]) await NODE_META[argv[0]](argv.slice(1));
  else if (argv[0] === undefined && process.env.RSSH_VIA_SHIM !== "1") await NODE_META.help();
  else await cmdExec(argv);
} catch (err) {
  die(err?.message ?? String(err), 1);
}
