// ssh 执行域：唯一负责与系统 ssh 客户端打交道的模块（文本/raw 两种输出、pty、stdin 注入）
import { spawn } from "node:child_process";

export const MAX_STREAM_BYTES = 256 * 1024;
// raw 模式（文件下载）的单文件上限
export const MAX_RAW_BYTES = 256 * 1024 * 1024;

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
//          timeoutMs、connectTimeout
// 返回 { code, stdout, stdoutBuf?, stderr, failed, truncated }：failed=true 表示 ssh 本身失败/超时
// 默认超时 25s：宿主（ZCode）对单次工具调用约 30s 超时，先于宿主返回才能带回部分输出
export function sshRun(config, remoteCommand, options = {}) {
  const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 25000, 1000), 600000);
  return new Promise((resolve) => {
    const args = [
      "-o", "BatchMode=yes",
      "-o", `ConnectTimeout=${options.connectTimeout ?? 10}`,
      "-o", "StrictHostKeyChecking=accept-new",
      "-o", "ServerAliveInterval=15",
    ];
    if (options.pty) args.push("-tt");
    args.push(config.host, remoteCommand);
    let child;
    try {
      child = spawn("ssh", args, { windowsHide: true });
    } catch (err) {
      resolve({ code: -1, stdout: "", stderr: `无法启动 ssh 客户端：${err.message}`, failed: true });
      return;
    }
    const raw = options.raw === true;
    const out = collect(child.stdout, raw ? MAX_RAW_BYTES : MAX_STREAM_BYTES);
    const errOut = collect(child.stderr);
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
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
  [/Permission denied/i,
    "权限不足：用 sudo 提权（已配置会自动注入），或检查文件属主。"],
];

export function sshErrorHint(stderr) {
  for (const [re, hint] of SSH_ERROR_HINTS) {
    if (re.test(stderr ?? "")) return `[remote-ssh 提示] ${hint}`;
  }
  return "";
}
