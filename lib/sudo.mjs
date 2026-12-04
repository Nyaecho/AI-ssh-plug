// sudo 提权域：密码永不进入对话与远程命令行。
// exec 走 SUDO_PRELUDE 包装函数；占位符 {{SUDO_PASS}} 仅作非标准位置的兜底。
import { readSudoPass } from "./config.mjs";
import { dpapiSupported, dpapiUnprotectUtf8, isDpapiBlob } from "./dpapi.mjs";
import { cdPrefix, resolveRemotePath, shQuote, SUDO_RUN } from "./remote-fs.mjs";

// 远程 shell 前奏：从 stdin 第一行读入密码存入 shell 变量，并定义 sudo 包装函数。
// 密码只经 stdin 传输（先关回显防 pty 泄露），不出现在命令行/argv 中。
// 导出（0.18.0）：rssh CLI 通道（lib/rssh.mjs composeRsshExec）复用同一前奏——两条通道
// 的 sudo 密码通道必须同源，漂移即安全面变更。
export const SUDO_PRELUDE =
  "if [ -t 0 ]; then stty -echo 2>/dev/null; fi; " +
  "IFS= read -r __RS_PASS; " +
  "if [ -t 0 ]; then stty echo 2>/dev/null; fi; " +
  `sudo() { printf '%s\\n' "$__RS_PASS" | ${SUDO_RUN} "$@"; }; `;

// 兜底占位符：命令中出现 {{SUDO_PASS}} 时替换为安全引用后的真实密码。
// 注意：此路径密码会出现在远程进程命令行中，多用户主机上优先用普通 sudo（包装函数）。
export function substituteSudoPass(command, pass) {
  const quoted = shQuote(pass);
  if (command.includes("'{{SUDO_PASS}}'")) return command.replaceAll("'{{SUDO_PASS}}'", quoted);
  if (command.includes("{{SUDO_PASS}}")) return command.replaceAll("{{SUDO_PASS}}", quoted);
  return command;
}

// sudo 密码验证探针（0.13.0 弹窗验证）：exit 0 即密码正确。复用 SUDO_RUN 形态——密码经 stdin
// 首行供给（与 composeExec 前奏同通道），绝不进 argv（安全不变量 1）；不带 cdPrefix：认证与
// cwd/root 是否存在无关，root 缺失不应混入验证分类。探针 stdout（whoami 输出）不得进入任何
// 回执/日志；stderr 仅供认证失败判定（isSudoAuthFailure）。
// 0.14.0 locale 免疫：子 shell 内强制 LC_ALL=C，sudo 报错恒为英文——isSudoAuthFailure 的
// 英文正则族与远程 locale 无关（否则中文等 locale 下"1 次错误密码尝试"不命中，密码错误被
// 误分类为"连接或环境问题"）。退出码经子 shell 原样传播（POSIX sh/bash/dash 均已验证）。
export function sudoVerifyCommand() {
  return `( export LC_ALL=C; ${SUDO_RUN} whoami )`;
}

// 命令是否需要 sudo 密码：独立 sudo 词（与弹窗预检同一正则口径，单源在 wantsSudoInCommand，
// shouldPromptForSudo 亦复用——正则漂移会导致"命令用了 sudo 却没密码"的安全面事故）或
// {{SUDO_PASS}} 兜底占位符。条件注入的判定单源：dpapi1 密文解密要 spawn PowerShell，
// 不能为每条命令付费；同时不含 sudo 的命令不再被注入密码行（stdin 首行保持纯净直通）。
export function wantsSudoInCommand(command) {
  const c = String(command ?? "");
  return /\bsudo\b/.test(c) || c.includes("{{SUDO_PASS}}");
}

// 异步读取口（CLI 唯一消费点）：env > 存量明文 > dpapi1 解密。同步 readSudoPass 对密文返回
// null（config.mjs），故 null 且字段是密文时才进解密分支。解密失败（跨机器/跨用户/损坏）向上
// 抛（不可重试，错误文案自带"重新保存"指引）；spawnFn 仅测试注入用。
export async function resolveSudoPassAsync(config, { spawnFn } = {}) {
  const plain = readSudoPass(config);
  if (plain !== null) return plain;
  const v = config?.sudoPass;
  if (!isDpapiBlob(v)) return null;
  if (!dpapiSupported()) {
    throw new Error("sudoPass 是 DPAPI 密文（dpapi1），当前平台无法解密。请在 Windows 本机重新保存密码，或用 rssh --set sudoPass= 清除后重设");
  }
  return dpapiUnprotectUtf8(v, { spawnFn });
}

// 组装 exec 的最终远程命令与 stdin：
// - 配置了 sudo 密码：加前奏包装函数；stdin = 密码行 + 用户 stdin
// - pty 模式：由调用方延迟写 stdin，等远程 stty -echo 生效后再发密码
export function composeExec(config, params) {
  const pass = readSudoPass(config);
  let command = String(params.command);
  if (pass) command = substituteSudoPass(command, pass);
  let cwd;
  if (params.cwd !== undefined) cwd = resolveRemotePath(config, params.cwd);
  const full = (pass ? SUDO_PRELUDE : "") + cdPrefix(config, cwd) + `(${command})`;
  const stdin = params.stdin === undefined ? "" : String(params.stdin);
  const input = pass ? pass + "\n" + stdin : stdin;
  return { command: full, input, pty: params.pty === true };
}
