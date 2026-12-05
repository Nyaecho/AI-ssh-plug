// rssh 域：CLI 通道的纯逻辑（0.18.0 起）。agent 用 Bash 工具直接调用 rssh，本地命令语义
// 镜像宿主 Bash 工具（cd 延续、env 不延续）；与 MCP 通道并行期两套回执格式并存，退役期
// mcp-server.mjs 删除后本模块 + bin/rssh.mjs 是唯一 CLI 实现。
// 与 MCP 通道共用的领域原语（shQuote/compose 的 sudo 通道/任务命令）一律从兄弟模块 import，
// 不复制实现——描述与实现漂移的判例（DEVELOPMENT §10 判例 4）同样约束这两条通道。
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { readSudoPass } from "./config.mjs";
import { cdPrefix, shQuote, SUDO_RUN } from "./remote-fs.mjs";
import { SUDO_PRELUDE, substituteSudoPass } from "./sudo.mjs";
import { taskOwnerKey } from "./tasks.mjs";

// exec 默认无内部超时（1.0.0 修正：原 110s 内部定时器会腰斩后台长任务——生命周期控制权
// 完全移交宿主 Bash：前台由 Bash 工具 timeout 参数管（默认 120s/最大 600s），后台不限；
// 连接死亡由 ssh ServerAliveInterval 保活兜底 ~45s 自断）。ZCODE_RSSH_TIMEOUT_MS 可设
// 显式上限（>0 生效，1s-600s），不设即无限。
export const RSSH_DEFAULT_TIMEOUT_MS = 0;
// 环境变量覆盖（agent 无法逐次传 flag，超时调整走环境变量）
export const RSSH_TIMEOUT_ENV = "ZCODE_RSSH_TIMEOUT_MS";

// ---------- 工作区状态键 ----------
// 远程任务归属指纹（taskOwnerKey）单源复用，再 sha256 截短为文件名安全形态——
// 同一工作区的 cwd 延续状态、CM socket 共用此键
export function workspaceStateKey(workspaceDir) {
  return createHash("sha256").update(taskOwnerKey(workspaceDir)).digest("hex").slice(0, 16);
}

// ---------- argv 重拼 ----------
// Bash 工具的 shell 已拆过一层引号。两种情形语义不同：
// - 单 token：用户引号包住的整条命令（rssh "cd /x && npm test"）→ 原样透传，绝不再加引号
//   （加了经 shQuote+eval 会把整条复合命令变成一个词 → exit 127，真机 1.0.0 教训）
// - 多 token：join 空格还原命令行；其中含空格的成员是"本该带引号的参数"（rssh echo "a b"）
//   → 重加双引号还原词边界
export function requoteArgv(args) {
  const list = (args ?? []).map((a) => String(a));
  if (list.length === 0) return "";
  if (list.length === 1) return list[0].trim();
  return list
    .map((a) => (/\s/.test(a) ? `"${a.replaceAll('"', '\\"')}"` : a))
    .join(" ")
    .trim();
}

// ---------- exec 组装：cd 延续 + 成功后回传 pwd ----------
// cwd 标记：命令成功（rc=0）时把最终 pwd 以 \u0001 包裹打到 stderr，本端剥离后写状态文件。
// 语义镜像宿主 Bash 工具（"cd carries only if the command succeeds"）；失败不污染状态。
export const CWD_MARK_RE = /\u0001RSSH_CWD=([^\u0001]*)\u0001/;

// 剥离 stderr 中的 cwd 标记，返回 { text, cwd|null }
export function stripCwdMarker(stderrText) {
  const src = String(stderrText ?? "");
  const m = CWD_MARK_RE.exec(src);
  return { text: m ? src.replace(CWD_MARK_RE, "") : src, cwd: m ? m[1] : null };
}

// 起始目录链：上次 pwd 优先，缺失/被删时回退 root，都无则留在家目录（与 MCP exec 的
// cdPrefix 同语义，但需要 || 链而非 &&——目录不存在不应中断整条命令）
function carryPrefix(config, lastCwd) {
  const chain = [];
  if (lastCwd) chain.push(`cd ${shQuote(lastCwd)} 2>/dev/null`);
  if (config.root && config.root !== lastCwd) chain.push(`cd ${shQuote(config.root)} 2>/dev/null`);
  return chain.length === 0 ? "" : chain.join(" || ") + "; ";
}

// sudoPass 由调用方显式传入（effectiveSudoPass(config) 的产物：配置/环境变量/弹窗缓存三源
// 已在调用侧归一）；这里不做读取，保持函数纯净可测。
// stdin 支持 string 或 Buffer（二进制直通：tar/base64 管道依赖它）；返回 input 恒为 Buffer。
export function composeRsshExec(config, { command, stdin = "", lastCwd = "", sudoPass = null } = {}) {
  const cmd = sudoPass ? substituteSudoPass(command, sudoPass) : command;
  const full =
    (sudoPass ? SUDO_PRELUDE : "") +
    carryPrefix(config, lastCwd) +
    `eval ${shQuote(cmd)}; ` +
    `__rssh_rc=$?; ` +
    `if [ $__rssh_rc -eq 0 ]; then printf '\\001RSSH_CWD=%s\\001' "$PWD" >&2; fi; ` +
    `exit $__rssh_rc`;
  const buf = Buffer.isBuffer(stdin) ? stdin : Buffer.from(String(stdin ?? ""), "utf8");
  const input = sudoPass ? Buffer.concat([Buffer.from(sudoPass + "\n", "utf8"), buf]) : buf;
  return { command: full, input };
}

// ---------- 传输 B：stdin 通道（防 exec 串长度限制，1.0.0 aliyserver 实测） ----------
// 部分 sshd/云盾组件（如阿里云盾 libusranalyse.so）解析超长 exec 请求串会段错误砸死 sshd
// （~700 字节门槛，255+零 stderr；stdin 通道完全免疫——b64 900+ 字节实测畅通）。
// 形态：remote 恒定短 stub（exec 串不随命令变长），完整脚本 base64 单行走 stdin，
// 用户 stdin 紧随其后——read 内建逐字节读到换行（不过度预读），消费位置确定无缓冲竞态。
// sudo 密码以 shQuote 字面量嵌入脚本（整体藏于 b64，永不出现在 argv/exec 串/env——
// 与传输 A 的 stdin 首行同暴露面，均只经 sshd 的 stdin 通道）。
export const STDIN_TRANSPORT_THRESHOLD = 600;

export function composeRsshStdinExec(config, { command, stdin, lastCwd, sudoPass } = {}) {
  const cmd = sudoPass ? substituteSudoPass(command, sudoPass) : command;
  const script =
    (sudoPass ? `__RS_PASS=${shQuote(sudoPass)}; sudo() { printf '%s\\n' "$__RS_PASS" | ${SUDO_RUN} "$@"; }; ` : "") +
    carryPrefix(config, lastCwd) +
    `eval ${shQuote(cmd)}; ` +
    `__rssh_rc=$?; ` +
    `if [ $__rssh_rc -eq 0 ]; then printf '\\001RSSH_CWD=%s\\001' "$PWD" >&2; fi; ` +
    `exit $__rssh_rc`;
  const b64 = Buffer.from(script, "utf8").toString("base64");
  const remote = `IFS= read -r __RS_S; eval "$(printf %s "$__RS_S" | base64 -d)"`;
  const buf = Buffer.isBuffer(stdin) ? stdin : Buffer.from(String(stdin ?? ""), "utf8");
  const input = Buffer.concat([Buffer.from(b64 + "\n", "utf8"), buf]);
  return { remote, input };
}

// 原始字节 stdin 读取（exec 的二进制直通通道；TTY 下调用方自行短路，本函数只管读到 EOF）。
// error 也 resolve：读不到输入就当空输入继续，绝不把调用卡死（与 lib/stdin.mjs 的 fail-open 同律）。
export function readRawStdin() {
  return new Promise((resolve) => {
    const chunks = [];
    process.stdin.on("data", (c) => chunks.push(c));
    process.stdin.on("end", () => resolve(Buffer.concat(chunks)));
    process.stdin.on("error", () => resolve(Buffer.concat(chunks)));
  });
}

// ---------- --set 参数解析 ----------
// 与 MCP set_config 同名同义的字段单源（host/root/sudoPass/sudoPrompt/profile/removeProfile）；
// uaDir 为 1.1.0 新增（--ua* 动词族的远端资产目录，缺省由 root 派生）。
// k=v 形式，值可含任意字符（agent 用引号保证成 token）。sudoPrompt 的 "true"/"false" 文本
// 在消费端（bin/rssh.mjs cmdSet）收敛为 boolean。
export const SET_KEYS = ["host", "root", "uaDir", "sudoPass", "sudoPrompt", "profile", "removeProfile"];

export function parseSetArgs(tokens) {
  const params = {};
  for (const t of tokens ?? []) {
    const i = String(t).indexOf("=");
    if (i <= 0) {
      throw new Error(`--set 参数格式应为 key=value，收到「${t}」。可用 key：${SET_KEYS.join("、")}`);
    }
    const k = String(t).slice(0, i);
    if (!SET_KEYS.includes(k)) {
      throw new Error(`未知 --set 参数「${k}」。可用：${SET_KEYS.join("、")}`);
    }
    params[k] = String(t).slice(i + 1);
  }
  if (Object.keys(params).length === 0) {
    throw new Error(`--set 需要至少一个 key=value（如 rssh --set host=别名 root=/远程/路径）`);
  }
  return params;
}

// ---------- 本地落盘中转（截图/标注的工作区目录） ----------
// 固定 <workspace>/.zcode/shot/（.zcode 通常已在 gitignore；短文件名、可随手清理）。
// 名字原则：agent 给有含义的短名（clock、login-btn），缺省用 HHmmss 时间名；同名校验防路径穿越。
export function shotDirFor(workspaceDir) {
  return path.join(path.resolve(workspaceDir ?? process.cwd()), ".zcode", "shot");
}

export function sanitizeShotName(name) {
  const s = String(name ?? "").trim();
  if (s === "") return "";
  if (!/^[\w.-]{1,40}$/.test(s)) {
    throw new Error(`截图名仅限字母/数字/_/-/.（≤40 字符），收到「${name}」`);
  }
  return s.endsWith(".png") ? s : s + ".png";
}

export function shotDefaultName(now = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
}

// ---------- ControlMaster（连接复用） ----------
// 探测：win32 原生 OpenSSH（版本串 OpenSSH_for_Windows_*）不支持 unix socket 复用 → 关；
// 其余（Git Bash 自带 MSYS2 ssh、Linux、macOS）→ 开。ZCODE_RSSH_NO_CM=1 强制关（逃生口）。
export function sshSupportsControlMaster(versionText, { env = process.env } = {}) {
  if (env.ZCODE_RSSH_NO_CM === "1") return false;
  return !/OpenSSH_for_Windows/i.test(String(versionText ?? ""));
}

// socket 路径必须 ≤107 字符且 MSYS2 ssh 接受正斜杠 Windows 路径——统一正斜杠 + 主机名散列
export function controlMasterSocketPath(home, host) {
  const key = createHash("sha256").update(String(host ?? "")).digest("hex").slice(0, 12);
  return path.join(home, RSSH_DIRNAME, "state", "cm", `${key}.sock`).replaceAll("\\", "/");
}

export function controlMasterArgs(socketPath) {
  return ["-o", "ControlMaster=auto", "-o", `ControlPath=${socketPath}`, "-o", "ControlPersist=600"];
}

// 复用通道自身故障的特征串（远端/本端 mux 层报错）：命中即写 off 缓存（此后直连）。
// "Control socket"（带空格）= MSYS2 ssh 实际措辞（连陈旧 socket 报 Bad file descriptor）；
// unix_listener = socket 绑定失败族。刻意收窄（mux_/socket/选项名/系统调用名），
// 避免把远程命令自己的输出误判成 CM 故障。
export const CM_FAILURE_RE = /mux_|control socket|ControlSocket|ControlPath=|getsockname|unix_listener/i;

// CM 不可用缓存：版本串探测对 MSYS2 ssh 失效（"OpenSSH_10.2p1" 无 for_Windows 字样，但其
// AF_UNIX 仿真层 mux 实测即坏——真机 1.0.0 教训）。策略改为功能探测：首次真连命中
// CM_FAILURE_RE → 降级重试成功时写 off 缓存，后续调用直接直连不再浪费一次失败。
export function cmOffFlagPath(home, host) {
  const key = createHash("sha256").update(String(host ?? "")).digest("hex").slice(0, 12);
  return path.join(home, RSSH_DIRNAME, "state", `cm-off-${key}.flag`);
}

export function readCmOff(home, host) {
  try {
    return existsSync(cmOffFlagPath(home, host));
  } catch {
    return false;
  }
}

export function writeCmOff(home, host) {
  try {
    const p = cmOffFlagPath(home, host);
    mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(p, new Date().toISOString(), "utf8");
    // 顺带清残留 socket 文件（失败的 master 会留下它，后续调用报 "already exists" 脏信息）
    rmSync(controlMasterSocketPath(home, host), { force: true });
  } catch { /* best-effort */ }
}

// ---------- 安装布局 ----------
// ~/.zcode-rssh/
//   bin/rssh      静态 shim（永不更新）：读 source.txt 指针 → exec node <插件>/bin/rssh.mjs
//   source.txt    指针：当前插件根目录（插件更新/挪位后由 SessionStart 自愈刷新）
//   state/        cwd 延续状态、CM 探测缓存与 socket
// bashrc PATH 行带 marker 注释做幂等判据；.bash_profile 缺失或未 source .bashrc 时补一行
// （Git Bash 登录 shell 只读 .bash_profile，两处都挂才稳）。
export const RSSH_DIRNAME = ".zcode-rssh";
export const RSSH_PATH_MARK = "# zcode-remote-ssh rssh PATH (managed)";

export function bashrcLine() {
  return `export PATH="$HOME/${RSSH_DIRNAME}/bin:$PATH" ${RSSH_PATH_MARK}`;
}

export function hasRsshPathLine(text) {
  return String(text ?? "").includes(RSSH_PATH_MARK);
}

export function rsshShimScript() {
  return [
    "#!/usr/bin/env bash",
    "# remote-ssh rssh shim（静态，勿改）：指针查找顺序=shim 上级目录 → ~/.zcode-rssh/",
    "# RSSH_VIA_SHIM=1 标记日常透传路径：bin 侧据此严格透传（元操作只剩 --set/--shot/--annotate，",
    "# --ua* GUI 自动化动词族在 bin 的透传组装前拦截分流），",
    "# 安装类元操作（setup/uninstall/config）只能直接 node 调用，不占日常命名空间",
    '# MSYS2 路径转换禁用：Git Bash 会把 argv 里的 /posix/path 自动改写成 C:/Windows/path',
    "# （MSYS→Windows 进程边界行为）——远程命令里的 /tmp 等路径必须原样到达（1.0.0 真机教训）",
    'export MSYS2_ARG_CONV_EXCL="*"',
    'D="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"',
    'P="$(cat "$D/../source.txt" 2>/dev/null | tr -d \'\\r\\n\')"',
    'if [ -z "$P" ]; then P="$(cat "$HOME/.zcode-rssh/source.txt" 2>/dev/null | tr -d \'\\r\\n\')"; fi',
    'if [ -z "$P" ] || [ ! -f "$P/bin/rssh.mjs" ]; then',
    '  echo "[rssh] 插件入口丢失（源插件被删除/挪动）。请在插件目录重新执行：node bin/rssh.mjs setup" >&2',
    "  exit 127",
    "fi",
    'RSSH_VIA_SHIM=1 exec node "$P/bin/rssh.mjs" "$@"',
    "",
  ].join("\n");
}

const BASHRC_SOURCE_LINE = "[ -f ~/.bashrc ] && . ~/.bashrc";

// 安装/自愈（幂等）：只写有变化的部分。返回各文件是否落笔（setup 用它打印摘要）。
// home 参数可注入（测试隔离）。pathEnv 可注入（默认 process.env.PATH——setup 由 agent 的
// Bash 跑时即该 shell 的真实 PATH）。
// 家 bin 副本：ZCode 的 Bash 工具是非登录非交互 shell（实测不 source .bashrc），bashrc 行对
// 其无效；但宿主捕获的 PATH 里常含 ~/bin、~/.local/bin 等家目录（本机实测两者均在）——往
// 其一放 shim 副本，发现性立即生效，无需宿主重启。副本与主 shim 内容同一模板（指针查找
// 带 ~/.zcode-rssh 兜底），不会失配。
export function ensureRsshInstall(pluginRoot, { home = os.homedir(), pathEnv = process.env.PATH } = {}) {
  const dir = path.join(home, RSSH_DIRNAME);
  const bin = path.join(dir, "bin");
  const shim = path.join(bin, "rssh");
  const pointer = path.join(dir, "source.txt");
  const out = { shimWritten: false, pointerWritten: false, bashrcWritten: false, profileWritten: false, homeBinWritten: false, homeBinPath: "" };
  mkdirSync(bin, { recursive: true });

  const wantPointer = path.resolve(pluginRoot);
  const curPointer = existsSync(pointer) ? readFileSync(pointer, "utf8").trim() : "";
  if (curPointer !== wantPointer) {
    writeFileSync(pointer, wantPointer + "\n", "utf8");
    out.pointerWritten = true;
  }
  const wantShim = rsshShimScript();
  if (!existsSync(shim) || readFileSync(shim, "utf8") !== wantShim) {
    writeFileSync(shim, wantShim, "utf8");
    try { chmodSync(shim, 0o755); } catch { /* Windows 权限模型不同，尽力而为 */ }
    out.shimWritten = true;
  }

  // 家 bin 副本：PATH 里已存在的家目录（Windows 形态比较，node 进程的 PATH 即宿主捕获形态）
  const segs = String(pathEnv ?? "").split(path.delimiter).map((s) => s.trim().toLowerCase()).filter(Boolean);
  const candidates = [path.join(home, "bin"), path.join(home, ".local", "bin")];
  const inPath = candidates.find((c) => segs.some((s) => s === c.toLowerCase()));
  if (inPath) {
    const copy = path.join(inPath, "rssh");
    if (!existsSync(copy) || readFileSync(copy, "utf8") !== wantShim) {
      mkdirSync(inPath, { recursive: true });
      writeFileSync(copy, wantShim, "utf8");
      try { chmodSync(copy, 0o755); } catch { /* 尽力而为 */ }
      out.homeBinWritten = true;
      out.homeBinPath = copy;
    }
  }

  const bashrc = path.join(home, ".bashrc");
  const prevBash = existsSync(bashrc) ? readFileSync(bashrc, "utf8") : "";
  if (!hasRsshPathLine(prevBash)) {
    const joiner = prevBash === "" ? "" : (prevBash.endsWith("\n") ? "" : "\n");
    writeFileSync(bashrc, prevBash + joiner + bashrcLine() + "\n", "utf8");
    out.bashrcWritten = true;
  }
  const profile = path.join(home, ".bash_profile");
  if (!existsSync(profile)) {
    writeFileSync(profile, BASHRC_SOURCE_LINE + "\n", "utf8");
    out.profileWritten = true;
  } else if (!/\.bashrc/.test(readFileSync(profile, "utf8"))) {
    const prevP = readFileSync(profile, "utf8");
    writeFileSync(profile, prevP + (prevP.endsWith("\n") ? "" : "\n") + BASHRC_SOURCE_LINE + "\n", "utf8");
    out.profileWritten = true;
  }
  return out;
}

// 卸载：删除 ~/.zcode-rssh 全目录 + 剔除 bashrc 中的 marker 行 + 移除 Windows 用户 PATH 中的
// rssh 条目（best-effort；.bash_profile 的 source 行不动——它可能服务用户自己的 .bashrc 组织，
// 只删我们独占的痕迹）
export function uninstallRssh({ home = os.homedir() } = {}) {
  const dir = path.join(home, RSSH_DIRNAME);
  rmSync(dir, { recursive: true, force: true });
  const bashrc = path.join(home, ".bashrc");
  if (existsSync(bashrc)) {
    const kept = readFileSync(bashrc, "utf8").split("\n").filter((l) => !l.includes(RSSH_PATH_MARK));
    writeFileSync(bashrc, kept.join("\n"), "utf8");
  }
  // 家 bin 副本：仅当内容确为本插件 shim 才删（不误删用户同名文件）
  const wantShim = rsshShimScript();
  for (const copy of [path.join(home, "bin", "rssh"), path.join(home, ".local", "bin", "rssh")]) {
    try {
      if (existsSync(copy) && readFileSync(copy, "utf8") === wantShim) rmSync(copy);
    } catch { /* 尽力而为 */ }
  }
  removeWindowsUserPathEntry();
}

// Windows 用户 PATH 反向清理：条目不存在时不动注册表（幂等）；任何失败静默（bashrc 行已删，
// PATH 残留条目指向不存在目录无实际危害）
function removeWindowsUserPathEntry() {
  if (process.platform !== "win32") return;
  try {
    const q = spawnSync("reg", ["query", "HKCU\\Environment", "/v", "Path"], { encoding: "utf8" });
    const m = /^\s*Path\s+(REG_(?:EXPAND_)?SZ)\s+(.*)$/m.exec(q.stdout ?? "");
    if (!m) return;
    const [, type, cur] = m;
    const parts = cur.split(";").filter((p) => p.trim() !== "" && !p.includes(RSSH_DIRNAME));
    if (parts.length === cur.split(";").filter((p) => p.trim() !== "").length) return;
    spawnSync("reg", ["add", "HKCU\\Environment", "/v", "Path", "/t", type, "/d", parts.join(";"), "/f"]);
  } catch { /* best-effort */ }
}

// ---------- 本地状态文件（cwd 延续） ----------
function stateFile(home, wsKey) {
  return path.join(home, RSSH_DIRNAME, "state", `${wsKey}.cwd`);
}

export function readCarriedCwd(home, wsKey) {
  try {
    const v = readFileSync(stateFile(home, wsKey), "utf8").trim();
    return v === "" ? null : v;
  } catch {
    return null;
  }
}

export function writeCarriedCwd(home, wsKey, cwd) {
  try {
    mkdirSync(path.dirname(stateFile(home, wsKey)), { recursive: true });
    writeFileSync(stateFile(home, wsKey), String(cwd), "utf8");
  } catch { /* 状态写失败不影响命令结果，静默 */ }
}

// 便利封装：读取起始目录（无状态时由 composeRsshExec 自行回退 root）并保存新 pwd
export function loadCarriedCwdFor(workspaceDir, { home = os.homedir() } = {}) {
  return readCarriedCwd(home, workspaceStateKey(workspaceDir));
}

export function saveCarriedCwdFor(workspaceDir, cwd, { home = os.homedir() } = {}) {
  if (cwd) writeCarriedCwd(home, workspaceStateKey(workspaceDir), cwd);
}

// 用法手册装到用户级 skill 目录（~/.zcode/skills/）：插件卸载后手册仍被 agent 发现加载。
// 幂等（内容一致不写）；源缺失静默（fail-open）。
export function ensureSkillInstall(pluginRoot, { home = os.homedir() } = {}) {
  try {
    const src = path.join(pluginRoot, "skills", "remote-ssh", "SKILL.md");
    const destDir = path.join(home, ".zcode", "skills", "remote-ssh");
    const dest = path.join(destDir, "SKILL.md");
    const want = readFileSync(src, "utf8");
    if (existsSync(dest) && readFileSync(dest, "utf8") === want) return false;
    mkdirSync(destDir, { recursive: true });
    writeFileSync(dest, want, "utf8");
    return true;
  } catch {
    return false;
  }
}

// rssh 未配置时的定形错误（退出码 3）。文案是防退化防线：给出"要主机 → --set → 重跑原命令"
// 的闭环动作让 agent 留在 rssh 通道内完成原任务，并明示不要退而写本地脚本模拟远程——
// 劝退式报错会把 flash 档模型推向 python/paramiko 复辟（0.18 真机教训）。
// pluginRoot 由调用方注入（bin 知道自身位置；经 shim 亦同），用于给出可直接复制的 config 弹窗命令。
export function notConfiguredMessage({ pluginRoot = "" } = {}) {
  const gui = pluginRoot
    ? `node "${pluginRoot}/bin/rssh.mjs" config`
    : `node "<插件路径>/bin/rssh.mjs" config`;
  return [
    "[rssh] 当前工作区尚未配置远程主机，本次命令未执行（exit 3）。",
    "远程任务继续用 rssh 完成，配置一步即可，不要退而用本地脚本（python/paramiko 等）模拟远程操作：",
    "  1. 向用户要 SSH 主机（~/.ssh/config 里的别名或 user@host）与远程项目根目录；",
    "  2. 执行：rssh --set host=<别名> [root=/远程/绝对/路径]",
    "  3. 重跑刚才的 rssh 命令继续原任务（配置文件按工作区自动解析，无需再做任何事）。",
    `也可让用户在窗口里填写（可选）：${gui}`,
  ].join("\n");
}
