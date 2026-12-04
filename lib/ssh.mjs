// ssh 执行域：唯一负责与系统 ssh 客户端打交道的模块（文本/raw 两种输出、pty、stdin 注入）
import { spawn } from "node:child_process";
import { clamp } from "./format.mjs";

export const MAX_STREAM_BYTES = 256 * 1024;
// raw 模式（文件下载）的单文件上限
export const MAX_RAW_BYTES = 256 * 1024 * 1024;

// 超时三界：默认 25s（宿主对单次工具调用约 30s 超时，必须先于宿主返回才能带回部分输出）、
// 下限 1s（防误传 0/负值让命令瞬间被杀）、上限 600s（互传等特殊路径显式放宽，见 DEVELOPMENT §3）。
// 导出单源：tool-defs 的 exec 描述文本（"约 25 秒超时"/"1000-600000，默认 25000"）经此插值，
// 描述与实现曾靠人工对账发生漂移（DEVELOPMENT §10 判例 4）
export const DEFAULT_TIMEOUT_MS = 25000;
export const MIN_TIMEOUT_MS = 1000;
export const MAX_TIMEOUT_MS = 600000;
// ConnectTimeout 的默认秒数：常规调用与看门狗命令共用同一默认（快速探测路径用 FAST_CONNECT_TIMEOUT）
const DEFAULT_CONNECT_TIMEOUT = 10;
// 快速探测路径（sudo -n 预检、钩子兜底扫描）的连接超时秒数：3s 连不上即按失败处理，不占调用预算
export const FAST_CONNECT_TIMEOUT = 3;

// ssh 连接基线选项（四元组）：BatchMode 禁一切交互提示；ConnectTimeout 快速失败；
// StrictHostKeyChecking=accept-new 首连自动接受指纹（安全不变量 5，指纹变化走 sshErrorHint 指引）；
// ServerAliveInterval 保活。lib/tasks.mjs 的 taskWatchCommand 拼本地看门狗 ssh 命令时复用同一份，
// 两处产物必须同源（连接行为一致）。
export function sshBaseArgs(connectTimeout) {
  const ct = connectTimeout ?? DEFAULT_CONNECT_TIMEOUT;
  return [
    "-o", "BatchMode=yes",
    "-o", `ConnectTimeout=${ct}`,
    "-o", "StrictHostKeyChecking=accept-new",
    "-o", "ServerAliveInterval=15",
  ];
}

// 主机名消毒：剔除引号与空白。为什么存在：host 会被原样拼进本地命令行（taskWatchCommand 的
// ssh 目标）或弹窗脚本文本（lib/prompt.mjs 的 __HOST__），引号/空白会破坏这两处的解析。
// 只消毒不校验——消毒后的主机名是否可达由 ssh 自身报错，这里不引入第二套白名单
export function sanitizeHostName(host) {
  return String(host ?? "").replace(/["'\s]/g, "");
}

function collect(stream, maxBytes = MAX_STREAM_BYTES) {
  const chunks = [];
  let bytes = 0;
  let truncated = false;
  stream.on("data", (c) => {
    if (bytes >= maxBytes) {
      truncated = true;
      return;
    }
    if (bytes + c.length > maxBytes) {
      chunks.push(c.subarray(0, maxBytes - bytes));
      bytes = maxBytes;
      truncated = true;
      return;
    }
    chunks.push(c);
    bytes += c.length;
  });
  return {
    text() {
      const body = Buffer.concat(chunks).toString("utf8");
      return truncated ? body + `\n[remote-ssh] 输出超过 ${maxBytes} 字节，已截断` : body;
    },
    truncated() {
      return truncated;
    },
    buffer() {
      return Buffer.concat(chunks);
    },
  };
}

// 在远程主机上执行一条 shell 命令。
// options：input（string|Buffer，写入 ssh stdin）、pty（ssh -tt）、inputDelayMs（延迟写 stdin）、
//          raw（stdout 按原始字节返回为 stdoutBuf，不转文本、上限 MAX_RAW_BYTES）、
//          stream（流式模式：stdout 原始字节实时直通 process.stdout——二进制安全、宿主后台
//          缓冲随到随收；stderr 行缓冲直通并剥离 RSSH_CWD 标记行，经 options.onCwd(cwd)
//          回调，同时累积原文供失败 hint；返回无 stdout/stdoutBuf——rssh exec 专用）、
//          timeoutMs、connectTimeout、extraArgs（置于 host 之前的额外连接选项，
//          如 lib/rssh.mjs 注入的 ControlMaster 三件套；不改变上方四元组基线）
// 返回 { code, stdout, stdoutBuf?, stderr, failed, truncated }：failed=true 表示 ssh 本身失败/超时
// 默认超时 25s：宿主（ZCode）对单次工具调用约 30s 超时，先于宿主返回才能带回部分输出
export function sshRun(config, remoteCommand, options = {}) {
  // timeoutMs=0 = 不设内部定时器（无限等待）：生命周期由外层宿主 Bash（前台 timeout 参数/
  // 后台不限）管理——rssh exec 默认走此形态（1.0.0 真机教训：内部 110s 定时器会腰斩后台
  // 长任务，与"长任务=宿主后台直跑"的核心推荐自相矛盾）；连接死亡由 ServerAliveInterval
  // 保活兜底（ssh 自身 ~45s 内探测失败退出），rssh 层无需再兜底。0 是合法值，不可被 ?? 吞。
  const noTimeout = options.timeoutMs === 0;
  const timeoutMs = noTimeout ? 0 : clamp(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
  return new Promise((resolve) => {
    const args = [...sshBaseArgs(options.connectTimeout)];
    if (Array.isArray(options.extraArgs) && options.extraArgs.length > 0) args.push(...options.extraArgs);
    if (options.pty) args.push("-tt");
    args.push(config.host, remoteCommand);
    let child;
    try {
      child = spawn("ssh", args, { windowsHide: true });
    } catch (err) {
      resolve({ code: -1, stdout: "", stderr: `无法启动 ssh 客户端：${err.message}`, failed: true });
      return;
    }
    const raw = options.raw === true && options.stream !== true;
    const out = collect(child.stdout, raw ? MAX_RAW_BYTES : MAX_STREAM_BYTES);
    const errOut = collect(child.stderr);
    // 流式 stdout：原始字节实时直通（不经 collect 的缓冲——宿主后台缓冲随到随收）
    child.stdout.on("data", (c) => {
      if (options.stream === true) process.stdout.write(c);
    });
    // 流式 stderr：行缓冲 + RSSH_CWD 标记剥离（行缓冲容忍标记跨 chunk 分裂）+ 原文累积
    let stderrTail = "";
    const emitErrLine = (line) => {
      const m = /\u0001RSSH_CWD=([^\u0001]*)\u0001/.exec(line);
      if (m) {
        try { options.onCwd?.(m[1]); } catch { /* 回调异常不影响通道 */ }
        return; // 纯标记行不外吐
      }
      if (line !== "") process.stderr.write(line + "\n");
    };
    child.stderr.on("data", (c) => {
      if (options.stream !== true) return;
      stderrTail += c.toString("utf8");
      const lines = stderrTail.split("\n");
      stderrTail = lines.pop() ?? "";
      for (const l of lines) emitErrLine(l);
    });
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    const timer = noTimeout
      ? null
      : setTimeout(() => {
          child.kill("SIGKILL");
          finish({
            code: -1,
            stdout: out.text(),
            stderr: errOut.text() + `\n[remote-ssh] 命令超时（${timeoutMs}ms），已终止 ssh`,
            failed: true,
            timedOut: true,
          });
        }, timeoutMs);
    child.on("error", (err) => {
      finish({
        code: -1,
        stdout: "",
        stderr: `无法启动 ssh 客户端（请确认本机已安装 OpenSSH 并在 PATH 中）：${err.message}`,
        failed: true,
      });
    });
    child.on("close", (code) => {
      if (options.stream === true) {
        if (stderrTail !== "") emitErrLine(stderrTail);
        // failed=code 255（ssh 自身约定：连接/DNS/认证等基础设施失败）——必须标记，否则
        // bin 侧 CM 降级重试与 infra 文案永不触发（1.0.0 真机教训：硬编码 false 使 mux 失败
        // 静默 255 直通）。远程命令自身 exit 255 属罕见且与本约定合流，ssh 语义固有含混。
        finish({ code: code ?? -1, stderr: errOut.text(), failed: code === 255, streamed: true });
        return;
      }
      const result = { code: code ?? -1, stderr: errOut.text(), failed: false, truncated: out.truncated() };
      if (raw) {
        result.stdoutBuf = out.buffer();
        result.stdout = "";
      } else {
        result.stdout = out.text();
      }
      finish(result);
    });
    const deliverInput = () => {
      try {
        if (options.input !== undefined && options.input !== "") child.stdin.write(options.input);
        child.stdin.end();
      } catch { /* 进程已退出时忽略写失败 */ }
    };
    // pty 模式下延迟写 stdin：等远程 stty -echo 生效后再发密码，避免被终端回显
    if (options.inputDelayMs && options.input) setTimeout(deliverInput, options.inputDelayMs);
    else deliverInput();
  });
}

// 常见 ssh/sudo 报错的一行解读，帮助模型与用户直接定位而不是盲目重试
const SSH_ERROR_HINTS = [
  [/incorrect password attempts|sudo: no password was provided/i,
    "sudo 密码错误或缺失：停止重试（连续失败可能锁账户）；让用户重新输入（弹窗）或更新 sudoPass，或改用 NOPASSWD。"],
  [/a terminal is required|no tty present|no askpass program/i,
    "sudo 需要密码但无注入来源：等弹窗输入，或配置 sudoPass / NOPASSWD。"],
  [/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed/i,
    "远程主机指纹变化（可能重装）：请用户执行 ssh-keygen -R <主机> 后重试。"],
  // 密码登录主机（BatchMode 禁交互密码）在免密通道缺失时的典型形态——必须先于宽泛
  // Permission denied 匹配（终判序：精确形态优先），否则会被"用 sudo 提权"误导（方向错：
  // 不是远程权限不足，是本机根本没有免密通道。真机教训：其他会话的模型只能自行推断出
  // "布公钥"，hint 应直接给对方向）
  [/Permission denied \(publickey[^)]*password/i,
    "主机未配置免密登录（rssh 走 BatchMode=yes，禁交互密码）：为该主机布公钥（ssh-copy-id <主机>）或在 ~/.ssh/config 配 IdentityFile；若公钥已布，先裸跑 ssh <主机> 排查密钥/agent。"],
  [/Permission denied/i,
    "权限不足：用 sudo 提权（已配置会自动注入），或检查文件属主。"],
];

export function sshErrorHint(stderr) {
  for (const [re, hint] of SSH_ERROR_HINTS) {
    if (re.test(stderr ?? "")) return `[remote-ssh 提示] ${hint}`;
  }
  return "";
}

// sudo 认证失败正则族（单源，0.13.0）：弹窗探针判定（lib/prompt.mjs classifySudoVerifyResult）与
// 弹窗缓存作废（mcp-server invalidateSudoCacheOn）共用。比上方 sshErrorHint 首条 hint 的判据宽一档：
// 含 PAM 的 "authentication failure" 措辞与单数 attempt（stdin 只供一行密码时，1 次输错的真实
// 输出是 "sudo: 1 incorrect password attempt"——旧判定漏掉单数形态导致不重弹的相邻缺陷已修）。
// sshErrorHint 的 hint 表是 agent 可见行为面（单测逐字钉住）保持不动；本族只服务
// "是否重弹/是否作废缓存"的内部判定。探针侧已 locale 免疫（0.14.0：sudoVerifyCommand 强制
// LC_ALL=C，探针 stderr 恒为英文）；exec 侧缓存作废面对的 stderr 仍是宿主命令原生产物，
// 非英语 locale 下不命中（与既有 hint 同一局限）——此时缓存保留、下次弹窗探针会再验证。
export function isSudoAuthFailure(stderr) {
  return /incorrect password attempts?|sudo: no password was provided|authentication failure/i.test(stderr ?? "");
}
