// 本地 sudo 密码弹窗域：exec 需要 sudo 但未配置密码时，从本机弹一个掩码输入框（仅 Windows）。
// 弹窗含「保存密码」复选框——勾选则由调用方在密码验证通过后写入本次调用解析到的工作区配置文件
// （saveSudoPassForInvoking，lib/config.mjs），此后该工作区 sudo 不再弹窗；不勾选则密码只活在本进程。
// 同时持有"弹窗密码缓存"（进程内存、按主机隔离——仅常驻进程模式可能非空，CLI 单命令单进程恒空表）
// 与有效密码解析——所有需要 sudo 的工具（exec/write/edit/upload/download/task_start）统一经 effectiveSudoConfig 取密码。
// 密码绝不进入对话/模型上下文、远程命令行；写盘仅限用户勾选保存这一条显式路径。
// 禁用开关：环境变量 ZCODE_REMOTE_PROMPT_DISABLED。
// 诊断开关：环境变量 ZCODE_REMOTE_PROMPT_DEBUG=1 会把弹窗进程的退出信息打到 stderr（不含密码内容）。
import { spawn } from "node:child_process";
import { logDiag } from "./log.mjs";
import { readSudoPass } from "./config.mjs";
import { wantsSudoInCommand } from "./sudo.mjs"; // sudo 正则单源（prompt 与条件注入共用）；sudo 不依赖 prompt，无环
import { isSudoAuthFailure, sanitizeHostName } from "./ssh.mjs";

export function isPromptSupported() {
  return process.platform === "win32" && !process.env.ZCODE_REMOTE_PROMPT_DISABLED;
}

// 纯判定：是否值得为这条命令走"预检 + 弹窗"流程。
// sudo 词判定单源于 wantsSudoInCommand（lib/sudo.mjs）——与条件注入共用同一正则，防漂移。
export function shouldPromptForSudo({ config, command, supported }) {
  if (!supported) return false;
  if (config?.sudoPrompt === false) return false;
  return wantsSudoInCommand(command);
}

// ---------- 弹窗密码缓存（进程内存，按主机隔离） ----------

// 弹窗密码的缓存时长（毫秒）＝15 分钟：仅常驻进程模式（MCP server 时代）有跨调用意义；
// CLI（bin/rssh.mjs）单命令单进程，此表从不被写入——"15 分钟内不再弹窗"对 CLI 不成立，
// 弹窗文案因此不提 15 分钟（跨调用免弹靠「保存密码」勾选落盘或 --set sudoPass / NOPASSWD）。
export const PROMPT_CACHE_MS = 15 * 60 * 1000;
const promptedCache = new Map();

export function cacheSudoPass(host, pass, ttlMs = PROMPT_CACHE_MS) {
  promptedCache.set(String(host), { value: pass, expires: Date.now() + ttlMs });
}

// 取未过期的缓存密码；顺带惰性清理过期项
export function getCachedSudoPass(host) {
  const c = promptedCache.get(String(host));
  if (!c) return null;
  if (Date.now() < c.expires) return c.value;
  promptedCache.delete(String(host));
  return null;
}

// 作废缓存（密码输错等认证失败时调用，下次自动重新弹窗）
export function dropCachedSudoPass(host) {
  promptedCache.delete(String(host));
}

// ---------- 跨调用连续认证失败计数（进程内，按主机隔离） ----------

// 为什么进程内计数：0.14.0 起弹窗验证快速失败（单发 fail，不做调用内重试——旧 3 次重试循环
// 最坏 ~99s 必被宿主 ~30s 工具调用超时吞没，agent 端看不到任何报错），重试语义转移到跨调用：
// 下次弹窗需要知道"上次已连续错几次"来提示用户。计数是诊断信息，不含密码本身：
// 仅认证失败递增；成功验证清零（唯一清除点）；clear_sudo_cache 工具也不清（换密码场景下
// 历史失败仍有诊断价值）。
const sudoFailCounts = new Map();

// 记一次连续认证失败，返回累计次数（用于错误文案"第 N 次连续错误"）
export function recordSudoAuthFailure(host) {
  const n = (sudoFailCounts.get(String(host)) ?? 0) + 1;
  sudoFailCounts.set(String(host), n);
  return n;
}

// 读当前连续失败次数（0 = 无未清偿的失败记录）
export function sudoAuthFailureCount(host) {
  return sudoFailCounts.get(String(host)) ?? 0;
}

// 清零（成功验证后调用；与缓存作废是两套状态，互不代替）
export function clearSudoAuthFailureCount(host) {
  sudoFailCounts.delete(String(host));
}

// 跨调用重试的弹窗提示模板（常量模板+数字，数字来自进程内失败计数——绝不拼接用户输入/密码）。
// 计数防御性钳制：调用方约定只在 count>0 时使用，非法值按 1 处理，避免"第 NaN 次"类文案。
export function sudoRetryNote(count) {
  const n = Number.isInteger(count) && count > 0 ? count : 1;
  return `上次密码错误（第 ${n} 次连续），请重新输入`;
}

// 有效 sudo 密码：配置/环境变量 > 弹窗缓存
export function effectiveSudoPass(config) {
  return readSudoPass(config) ?? getCachedSudoPass(config?.host);
}

// 把缓存密码注入 config，供 composeExec / put / get / {{SUDO_PASS}} 等原语统一使用。
// 配置/环境变量已有密码时原样返回（不覆盖）。
export function effectiveSudoConfig(config) {
  const cached = getCachedSudoPass(config.host);
  return cached && !readSudoPass(config) ? { ...config, sudoPass: cached } : config;
}

// 弹窗脚本：优先 WinForms（自定义掩码框），失败或取消则回退系统级 Get-Credential 对话框。
// 可见性要点：TopMost + Add_Shown(Activate) + ShowInTaskbar——只有 TopMost 常被前台锁定策略压住，
// 窗口会创建成功但沉在别处（用户"看不到弹窗"的根因）。
// 首行把输出编码固定为 UTF-8，防控制台代码页把非 ASCII 密码转坏。
// 提示行（__LABEL__）与回退框消息（__CREDMSG__）为占位符，由 promptDialogScript 按默认/note 两态填充。
// 几何（保存密码版）：标签加高到 84px——第二行"调用目录"与第三行"写入 __CFG__"都是真实路径，
// 工作区/配置路径普遍超一行宽会折行，合计最多 5 行文本（更高 DPI 缩放下窗体像素尺寸不随缩放、
// 可能再裁，属待实测项）；窗体加宽到 520px 给路径留宽度，输入框/复选框/按钮随之加宽下移。
// 输出契约：第 1 行=密码；勾选「保存密码」追加第 2 行 '1'（回退 Get-Credential 框无复选框，单行=不保存）。
// 单行 TextBox 密码不可能含换行，按行解析无歧义。
const DIALOG_PS = [
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
  "$r = $null; $r2 = $false",
  "try {",
  "  Add-Type -AssemblyName System.Windows.Forms",
  "  [System.Windows.Forms.Application]::EnableVisualStyles()",
  "  $f = New-Object System.Windows.Forms.Form",
  "  $f.Text = 'remote-ssh sudo 密码'",
  "  $f.TopMost = $true; $f.ShowInTaskbar = $true",
  "  $f.StartPosition = 'CenterScreen'; $f.Width = 520; $f.Height = 250",
  "  $f.FormBorderStyle = 'FixedDialog'; $f.MaximizeBox = $false",
  "  $f.Add_Shown({ $f.Activate() })",
  "  $l = New-Object System.Windows.Forms.Label",
  '  $l.Text = "__LABEL__"',
  "  $l.Left = 12; $l.Top = 12; $l.Width = 490; $l.Height = 84",
  "  $t = New-Object System.Windows.Forms.TextBox",
  "  $t.Left = 12; $t.Top = 104; $t.Width = 490; $t.UseSystemPasswordChar = $true",
  "  $cb = New-Object System.Windows.Forms.CheckBox",
  "  $cb.Text = '保存密码（之后该工作区不再弹窗）'",
  "  $cb.Left = 12; $cb.Top = 140; $cb.Width = 490",
  "  $ok = New-Object System.Windows.Forms.Button",
  "  $ok.Text = '确定'; $ok.Left = 337; $ok.Top = 172; $ok.DialogResult = 'OK'",
  "  $cancel = New-Object System.Windows.Forms.Button",
  "  $cancel.Text = '取消'; $cancel.Left = 428; $cancel.Top = 172; $cancel.DialogResult = 'Cancel'",
  "  $f.AcceptButton = $ok; $f.CancelButton = $cancel",
  "  $f.Controls.AddRange(@($l, $t, $cb, $ok, $cancel))",
  "  if ($f.ShowDialog() -eq 'OK') { $r = $t.Text; $r2 = [bool]$cb.Checked }",
  "} catch {}",
  "if (-not $r) {",
  "  try {",
  "    $c = Get-Credential -Message '__CREDMSG__' -UserName '__HOST__'",
  "    if ($c) { $r = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($c.Password) }",
  "  } catch {}",
  "}",
  "if ($r) { Write-Output $r; if ($r2) { Write-Output '1' } }",
].join("\n");

// 弹窗提示文案两态（0.14.0 note 机制）：note 非空时首句注明上次失败与连续次数（sudoRetryNote
// 产物，跨调用重试提示）。第二行显示调用时工作目录、第三行显示密码将写入的配置文件——
// 原"仅存本机内存（15 分钟）"承诺对 CLI 不成立（单命令单进程，缓存表恒空），已删；跨调用免弹
// 的真实路径是勾选保存落盘。文案是代码常量——永不拼接用户输入/密码本身（路径由调用方传入，经消毒）。
const DIALOG_DEFAULT_LABEL =
  "远程主机 __HOST__ 上的命令需要 sudo 提权。`n调用目录：__CWD__`n勾选「保存密码」后密码写入 __CFG__（明文）。";
const DIALOG_NOTE_LABEL =
  "远程主机 __HOST__：__NOTE__。`n调用目录：__CWD__`n勾选「保存密码」后密码写入 __CFG__（明文）。";
const DIALOG_DEFAULT_CREDMSG = "remote-ssh：输入 sudo 密码（调用目录 __CWD__；此回退框不支持保存）";
const DIALOG_NOTE_CREDMSG = "remote-ssh：__NOTE__（调用目录 __CWD__）";

// 弹窗脚本文本（纯函数，可单测）：note 非空时提示行注明上次密码错误（跨调用重试，0.14.0）。
// 签名不收密码——密码只经 stdin，永不进入脚本文本（安全不变量 1）；__HOST__ 经 sanitizeHostName
// 消毒、__NOTE__ 只应来自 sudoRetryNote 产物（常量模板+计数）；__CWD__/__CFG__ 是本机路径（显示用，
// 不参与执行语义），仍防御性剔除对 PowerShell 有义的字符：__LABEL__ 位于双引号串（" 与 $ 有义）、
// __CREDMSG__ 位于单引号串（' 有义），反引号/换行破坏占位符单行结构。剔除属防御纵深。
export function promptDialogScript({ host, note = "", cwd = "", configPath = "" } = {}) {
  const sanitized = sanitizeHostName(host);
  const scrub = (s) => String(s ?? "").replace(/['"`$\r\n]/g, "");
  return DIALOG_PS
    .replaceAll("__LABEL__", note ? DIALOG_NOTE_LABEL : DIALOG_DEFAULT_LABEL)
    .replaceAll("__CREDMSG__", note ? DIALOG_NOTE_CREDMSG : DIALOG_DEFAULT_CREDMSG)
    .replaceAll("__NOTE__", scrub(note))
    .replaceAll("__CWD__", scrub(cwd))
    .replaceAll("__CFG__", scrub(configPath))
    .replaceAll("__HOST__", sanitized);
}

// 弹窗取密码；超时/取消/空密码返回 null。timeoutMs 必须小于宿主 ~30s 工具调用超时。
// 返回 { pass, save }：save=用户勾选了「保存密码」（回退 Get-Credential 框无复选框，恒 false）——
// 是否落盘、落到哪由调用方决定（bin/rssh.mjs 经 saveSudoPassForInvoking 写本次解析到的配置）。
// cwd/configPath 仅用于弹窗文案展示（调用目录、密码将写入的文件），不参与任何执行语义。
// spawnFn 仅测试注入用（默认真 spawn，运行时行为不变）：弹窗执行体无法在测试套件真跑
// （绝不允许真弹 PowerShell 窗），可注入桩才能触达脚本构建行——0.14.1 E1 教训：签名参数
// retry→note 改名漏改执行体调用点，ReferenceError 被 catch 吞成"spawn 异常"，无测试触达即漏网。
export function promptLocalPassword({ host, timeoutMs = 20000, note = "", cwd = "", configPath = "", spawnFn = spawn } = {}) {
  return new Promise((resolve) => {
    const debug = Boolean(process.env.ZCODE_REMOTE_PROMPT_DEBUG);
    const log = (msg) => {
      // 前缀统一走 logDiag（原 "[remote-ssh prompt] " 外壳并入统一前缀，"prompt:" 归入正文段
      // 保留来源信息——弹窗诊断仍可按 prompt 一词过滤），消息正文 msg 逐字透传
      if (debug) logDiag(`prompt: ${msg}`);
    };
    let settled = false;
    const finish = (v, why) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      log(`结束：${why}，结果=${v === null ? "null" : "已收到(不回显)"}`);
      resolve(v);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* 已退出 */ }
      finish(null, "超时");
    }, timeoutMs);
    let child;
    try {
      // 关键：不能用 windowsHide（CREATE_NO_WINDOW）——它不挡系统消息框，但会让自定义
      // WinForms 窗体在部分环境静默不可见（实测根因）。改用可见启动 + -WindowStyle Hidden，
      // 控制台只闪现一瞬，窗体正常显示。
      child = spawnFn("powershell", [
        "-NoProfile", "-STA", "-WindowStyle", "Hidden", "-Command",
        promptDialogScript({ host, note, cwd, configPath }),
      ], { windowsHide: false });
    } catch (err) {
      clearTimeout(timer);
      log(`启动失败：${err.message}`);
      finish(null, "spawn 异常");
      return;
    }
    log("弹窗进程已启动，等待用户输入…");
    let out = "";
    child.stdout.on("data", (c) => { out += c; });
    child.on("error", (err) => {
      log(`进程错误：${err.message}`);
      finish(null, "进程错误");
    });
    child.on("close", (code) => {
      // 输出契约见 DIALOG_PS：第 1 行=密码，勾选保存时追加第 2 行 '1'
      const lines = out.split("\n").map((l) => l.trim());
      const pass = lines[0] ?? "";
      if (pass === "") {
        finish(null, `进程退出 code=${code}（未输入密码或取消）`);
        return;
      }
      finish({ pass, save: lines[1] === "1" }, `进程退出 code=${code}`);
    });
  });
}

// 弹窗密码探针结果的三态判定（0.13.0 验证循环的决策抽纯，isTaskIdConflict 先例）：
// - "verified"   —— ssh 已执行且 exit 0：密码正确，调用方应缓存并放行（0.14.0 起顺带清零失败计数）；
// - "auth-failed"—— ssh 已执行、非 0 退出且 stderr 命中认证失败正则族（isSudoAuthFailure）：
//                   不得缓存，调用方应记失败计数并快速失败（0.14.0：不再调用内重弹，
//                   重试靠跨调用——下次弹窗按计数自带 note 提示）；
// - "unavailable"—— 其余一切（ssh 基础设施失败/超时、非认证类远端错误、缺字段对抗样本）：
//                   不算密码错——不得缓存、不得计数，调用方应走 fail() 通道给既有 hint。
// ssh 本身失败（failed=true）时即使 stderr 恰含认证字样也归 unavailable：超时/断连下的 stderr
// 不可信，绝不能据此判定密码错误。缺字段/null 一律 unavailable：宁可不缓存也不误信密码正确。
export function classifySudoVerifyResult(r) {
  if (r && r.failed !== true && r.code === 0) return "verified";
  if (r && r.failed !== true && isSudoAuthFailure(r.stderr)) return "auth-failed";
  return "unavailable";
}

// ---------- 连接配置弹窗（0.15.0）：未配置时可视化补齐，复用 sudo 弹窗同一 GUI 通道 ----------

// 配置弹窗脚本文本（纯函数，可单测）：host/root 双输入框（host 必填），预填现有值便于修改。
// 可见性/编码要点与密码弹窗同源（windowsHide 禁用、TopMost+Activate、UTF8——0.12.x 实测判例）；
// host/root 仅为普通文本框（非敏感，不用密码框）。占位符消毒同 promptDialogScript：
// __HOST__/__ROOT__ 位于双引号串，剔除对 PowerShell 有义的字符；root 允许为空。
export function promptConfigDialogScript({ host = "", root = "" } = {}) {
  const safeHost = sanitizeHostName(host);
  const safeRoot = String(root ?? "").replace(/['"`$\r\n]/g, "");
  return [
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "Add-Type -AssemblyName System.Windows.Forms",
    "[System.Windows.Forms.Application]::EnableVisualStyles()",
    "$f = New-Object System.Windows.Forms.Form",
    "$f.Text = 'remote-ssh 连接配置'",
    "$f.TopMost = $true; $f.ShowInTaskbar = $true",
    "$f.StartPosition = 'CenterScreen'; $f.Width = 400; $f.Height = 210",
    "$f.FormBorderStyle = 'FixedDialog'; $f.MaximizeBox = $false",
    "$f.Add_Shown({ $f.Activate() })",
    "$l1 = New-Object System.Windows.Forms.Label",
    '$l1.Text = "SSH 主机（~/.ssh/config 别名或 user@host，必填）"',
    "$l1.Left = 12; $l1.Top = 12; $l1.Width = 360; $l1.Height = 18",
    "$t1 = New-Object System.Windows.Forms.TextBox",
    "$t1.Left = 12; $t1.Top = 34; $t1.Width = 360; $t1.Text = '__HOST__'",
    "$l2 = New-Object System.Windows.Forms.Label",
    '$l2.Text = "远程项目根目录（POSIX 绝对路径，如 /home/me/project，可留空）"',
    "$l2.Left = 12; $l2.Top = 68; $l2.Width = 360; $l2.Height = 18",
    "$t2 = New-Object System.Windows.Forms.TextBox",
    "$t2.Left = 12; $t2.Top = 90; $t2.Width = 360; $t2.Text = '__ROOT__'",
    "$ok = New-Object System.Windows.Forms.Button",
    "$ok.Text = '保存'; $ok.Left = 206; $ok.Top = 130; $ok.DialogResult = 'OK'",
    "$cancel = New-Object System.Windows.Forms.Button",
    "$cancel.Text = '取消'; $cancel.Left = 287; $cancel.Top = 130; $cancel.DialogResult = 'Cancel'",
    "$f.AcceptButton = $ok; $f.CancelButton = $cancel",
    "$f.Controls.AddRange(@($l1, $t1, $l2, $t2, $ok, $cancel))",
    "if ($f.ShowDialog() -eq 'OK') { Write-Output $t1.Text; Write-Output $t2.Text }",
  ]
    .join("\n")
    .replaceAll("__HOST__", safeHost)
    .replaceAll("__ROOT__", safeRoot);
}

// 配置弹窗；超时/取消/host 为空返回 null。输出两行（host、root）按行解析。
// timeoutMs 默认 25s：自动弹窗发生在工具调用内，必须小于宿主 ~30s 工具调用超时。
// spawnFn 仅测试注入用（与 promptLocalPassword 同约定）。
export function promptConfigDialog({ host = "", root = "", timeoutMs = 25000, spawnFn = spawn } = {}) {
  return new Promise((resolve) => {
    const debug = Boolean(process.env.ZCODE_REMOTE_PROMPT_DEBUG);
    const log = (msg) => {
      if (debug) logDiag(`config-dialog: ${msg}`);
    };
    let settled = false;
    const finish = (v, why) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      log(`结束：${why}，结果=${v === null ? "null" : "已收到配置(内容不回显)"}`);
      resolve(v);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* 已退出 */ }
      finish(null, "超时");
    }, timeoutMs);
    let child;
    try {
      child = spawnFn("powershell", [
        "-NoProfile", "-STA", "-WindowStyle", "Hidden", "-Command",
        promptConfigDialogScript({ host, root }),
      ], { windowsHide: false });
    } catch (err) {
      clearTimeout(timer);
      log(`启动失败：${err.message}`);
      finish(null, "spawn 异常");
      return;
    }
    log("配置弹窗进程已启动，等待用户填写…");
    let out = "";
    child.stdout.on("data", (c) => { out += c; });
    child.on("error", (err) => {
      log(`进程错误：${err.message}`);
      finish(null, "进程错误");
    });
    child.on("close", (code) => {
      const lines = out.split("\n").map((l) => l.trim());
      const h = lines[0] ?? "";
      if (h === "") {
        finish(null, `进程退出 code=${code}（未填写主机或取消）`);
        return;
      }
      finish({ host: h, root: lines[1] ?? "" }, `进程退出 code=${code}`);
    });
  });
}
