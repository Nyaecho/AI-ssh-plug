// 本地 sudo 密码弹窗域：exec 需要 sudo 但未配置密码时，从本机弹一个掩码输入框（仅 Windows）。
// 同时持有"弹窗密码缓存"（进程内存、按主机隔离、15 分钟）与有效密码解析——
// 所有需要 sudo 的工具（exec/write/edit/upload/download/task_start）统一经 effectiveSudoConfig 取密码。
// 密码绝不进入对话/模型上下文、远程命令行或磁盘。禁用开关：环境变量 ZCODE_REMOTE_PROMPT_DISABLED。
// 诊断开关：环境变量 ZCODE_REMOTE_PROMPT_DEBUG=1 会把弹窗进程的退出信息打到 stderr（不含密码内容）。
import { spawn } from "node:child_process";
import { logDiag } from "./log.mjs";
import { readSudoPass } from "./config.mjs";
import { isSudoAuthFailure, sanitizeHostName } from "./ssh.mjs";

export function isPromptSupported() {
  return process.platform === "win32" && !process.env.ZCODE_REMOTE_PROMPT_DISABLED;
}

// 纯判定：是否值得为这条命令走"预检 + 弹窗"流程
export function shouldPromptForSudo({ config, command, supported }) {
  if (!supported) return false;
  if (config?.sudoPrompt === false) return false;
  return /\bsudo\b/.test(String(command ?? ""));
}

// ---------- 弹窗密码缓存（进程内存，按主机隔离） ----------

// 弹窗密码的缓存时长（毫秒）＝15 分钟：导出单源——tool-defs set_config 描述文本的"15 分钟"
// 经此插值（分钟 = 常量/60000），密码存续时长是对 agent 承诺的行为面，改这里描述自动同步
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
// 提示行（__LABEL__）与回退框消息（__CREDMSG__）为占位符，由 promptDialogScript 按默认/重试两态填充。
const DIALOG_PS = [
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
  "$r = $null",
  "try {",
  "  Add-Type -AssemblyName System.Windows.Forms",
  "  [System.Windows.Forms.Application]::EnableVisualStyles()",
  "  $f = New-Object System.Windows.Forms.Form",
  "  $f.Text = 'remote-ssh sudo 密码'",
  "  $f.TopMost = $true; $f.ShowInTaskbar = $true",
  "  $f.StartPosition = 'CenterScreen'; $f.Width = 380; $f.Height = 168",
  "  $f.FormBorderStyle = 'FixedDialog'; $f.MaximizeBox = $false",
  "  $f.Add_Shown({ $f.Activate() })",
  "  $l = New-Object System.Windows.Forms.Label",
  '  $l.Text = "__LABEL__"',
  "  $l.Left = 12; $l.Top = 12; $l.Width = 350; $l.Height = 40",
  "  $t = New-Object System.Windows.Forms.TextBox",
  "  $t.Left = 12; $t.Top = 56; $t.Width = 350; $t.UseSystemPasswordChar = $true",
  "  $ok = New-Object System.Windows.Forms.Button",
  "  $ok.Text = '确定'; $ok.Left = 206; $ok.Top = 92; $ok.DialogResult = 'OK'",
  "  $cancel = New-Object System.Windows.Forms.Button",
  "  $cancel.Text = '取消'; $cancel.Left = 287; $cancel.Top = 92; $cancel.DialogResult = 'Cancel'",
  "  $f.AcceptButton = $ok; $f.CancelButton = $cancel",
  "  $f.Controls.AddRange(@($l, $t, $ok, $cancel))",
  "  if ($f.ShowDialog() -eq 'OK') { $r = $t.Text }",
  "} catch {}",
  "if (-not $r) {",
  "  try {",
  "    $c = Get-Credential -Message '__CREDMSG__' -UserName '__HOST__'",
  "    if ($c) { $r = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($c.Password) }",
  "  } catch {}",
  "}",
  "if ($r) { Write-Output $r }",
].join("\n");

// 弹窗提示文案两态（0.13.0 弹窗验证）：重试态首句注明"密码错误，请重新输入"（规格要求），
// 文案是代码常量——永不拼接用户输入/密码本身。两态均为两行，窗口几何保持不变。
const DIALOG_DEFAULT_LABEL =
  "远程主机 __HOST__ 上的命令需要 sudo 提权。`n密码仅存本机内存（15 分钟），不写入对话或磁盘。";
const DIALOG_RETRY_LABEL =
  "远程主机 __HOST__ 的 sudo 密码验证未通过：密码错误，请重新输入。`n密码仅存本机内存（15 分钟），不写入对话或磁盘。";
const DIALOG_DEFAULT_CREDMSG = "remote-ssh：输入 sudo 密码（仅存本机内存 15 分钟）";
const DIALOG_RETRY_CREDMSG = "remote-ssh：sudo 密码验证未通过（密码错误），请重新输入（仅存本机内存 15 分钟）";

// 弹窗脚本文本（纯函数，可单测）：retry=true 时提示行注明密码错误。签名不收密码——密码只经
// stdin，永不进入脚本文本（安全不变量 1）；__HOST__ 经 sanitizeHostName 消毒后才进入脚本。
export function promptDialogScript({ host, retry = false } = {}) {
  const sanitized = sanitizeHostName(host);
  return DIALOG_PS
    .replaceAll("__LABEL__", (retry ? DIALOG_RETRY_LABEL : DIALOG_DEFAULT_LABEL).replaceAll("__HOST__", sanitized))
    .replaceAll("__CREDMSG__", retry ? DIALOG_RETRY_CREDMSG : DIALOG_DEFAULT_CREDMSG)
    .replaceAll("__HOST__", sanitized);
}

// 弹窗取密码；超时/取消/出错返回 null。timeoutMs 必须小于宿主 ~30s 工具调用超时
export function promptLocalPassword({ host, timeoutMs = 20000, retry = false } = {}) {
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
      child = spawn("powershell", [
        "-NoProfile", "-STA", "-WindowStyle", "Hidden", "-Command",
        promptDialogScript({ host, retry }),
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
      const v = out.trim();
      finish(v === "" ? null : v, `进程退出 code=${code}`);
    });
  });
}

// 弹窗密码探针结果的三态判定（0.13.0 验证循环的决策抽纯，isTaskIdConflict 先例）：
// - "verified"   —— ssh 已执行且 exit 0：密码正确，调用方应缓存并放行；
// - "auth-failed"—— ssh 已执行、非 0 退出且 stderr 命中认证失败正则族（isSudoAuthFailure）：
//                   不得缓存，调用方应带"密码错误"提示重弹；
// - "unavailable"—— 其余一切（ssh 基础设施失败/超时、非认证类远端错误、缺字段对抗样本）：
//                   不算密码错——不得缓存、不得重弹，调用方应走 fail() 通道给既有 hint。
// ssh 本身失败（failed=true）时即使 stderr 恰含认证字样也归 unavailable：超时/断连下的 stderr
// 不可信，绝不能据此判定密码错误。缺字段/null 一律 unavailable：宁可不缓存也不误信密码正确。
export function classifySudoVerifyResult(r) {
  if (r && r.failed !== true && r.code === 0) return "verified";
  if (r && r.failed !== true && isSudoAuthFailure(r.stderr)) return "auth-failed";
  return "unavailable";
}
