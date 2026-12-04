// DPAPI 加密域（sudoPass 静态加密）：配置中值形态 "dpapi1.<base64(密文)>"，CurrentUser 作用域。
// 防护边界（诚实定位）：防配置文件静态泄漏（误提交/同步/拷走/跨用户读取）——密钥由 Windows
// 用户账户派生，无密钥文件；不防同用户恶意进程（应用熵常量在源码公开，同用户本就可自行
// Unprotect，也能读进程内存/记录弹窗键盘）。跨机器/跨用户解密必然失败并在使用时报明确错误。
// 通道纪律：密码/密文双向 base64 + stdin/stdout（规避控制台代码页对非 ASCII 的破坏——0.12.x
// 教训；密码永不进 argv/env）；脚本体为常量经 -EncodedCommand 传入（无注入面）；spawnFn 留
// 测试桩（promptLocalPassword 同款模式）。仅 Windows 可用（powershell 5.1 全系统自带）。
// 写入口统一走 dpapiProtectForStorage / dpapiProtectForStorageSync（不支持/失败 → 明文回退 +
// note，调用方原样打印 stderr），保证弹窗保存与 --set 两条写入路径的加密语义同源不漂移。
import { spawn, spawnSync } from "node:child_process";
import { logDiag } from "./log.mjs";

export const DPAPI_PREFIX = "dpapi1";
// 应用熵（ProtectedData 第二参数）：随格式版本演进。单源于此处，两个 PS 脚本由模板注入。
const DPAPI_ENTROPY = "remote-ssh/dpapi1/v1";
const DPAPI_TIMEOUT_MS = 15000;
const DPAPI_DEBUG_ENV = "ZCODE_REMOTE_DPAPI_DEBUG";

const ps = (lines) => lines.join("\n").replaceAll("__ENTROPY__", DPAPI_ENTROPY);

// 保护：stdin 进 base64(UTF8 密码)，stdout 出 base64(密文)
const PROTECT_PS = ps([
  "$ErrorActionPreference = 'Stop'",
  "try {",
  "  Add-Type -AssemblyName System.Security",
  "  $pt = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())",
  "  $e = [Text.Encoding]::UTF8.GetBytes('__ENTROPY__')",
  "  $c = [Security.Cryptography.ProtectedData]::Protect($pt, $e, [Security.Cryptography.DataProtectionScope]::CurrentUser)",
  "  [Console]::Out.Write([Convert]::ToBase64String($c))",
  "} catch {",
  "  [Console]::Error.WriteLine('protect: ' + $_.Exception.Message)",
  "  exit 1",
  "}",
]);

// 解保护：stdin 进字段值（dpapi1.<b64>），stdout 出 base64(UTF8 密码)。版本不符/密文损坏/熵不符
// （跨机器跨用户的表现形态）一律 exit 1——调用方给统一的"重新保存"指引。
const UNPROTECT_PS = ps([
  "$ErrorActionPreference = 'Stop'",
  "try {",
  "  Add-Type -AssemblyName System.Security",
  "  $raw = [Console]::In.ReadToEnd().Trim()",
  "  $i = $raw.IndexOf('.')",
  "  if ($i -lt 1) { throw 'bad blob format' }",
  "  $ver = $raw.Substring(0, $i)",
  "  if ($ver -ne 'dpapi1') { throw ('unknown blob version: ' + $ver) }",
  "  $ct = [Convert]::FromBase64String($raw.Substring($i + 1))",
  "  $e = [Text.Encoding]::UTF8.GetBytes('__ENTROPY__')",
  "  $pt = [Security.Cryptography.ProtectedData]::Unprotect($ct, $e, [Security.Cryptography.DataProtectionScope]::CurrentUser)",
  "  [Console]::Out.Write([Convert]::ToBase64String($pt))",
  "} catch {",
  "  [Console]::Error.WriteLine('unprotect: ' + $_.Exception.Message)",
  "  exit 1",
  "}",
]);

// -EncodedCommand 要求 base64(UTF-16LE)
const encoded = (script) => Buffer.from(script, "utf16le").toString("base64");

export function isDpapiBlob(v) {
  return typeof v === "string" && v.startsWith(`${DPAPI_PREFIX}.`);
}

export function dpapiSupported() {
  return process.platform === "win32";
}

// 公共执行体：async spawn 版。spawnFn 仅测试注入用（桩按 EncodedCommand 内容模拟 Protect/Unprotect）。
// windowsHide:true——无 UI 纯后台调用，不闪控制台（与密码弹窗的可见启动相反，两者勿混）。
function runPowerShell(script, input, { spawnFn = spawn, label } = {}) {
  return new Promise((resolve, reject) => {
    const debug = Boolean(process.env[DPAPI_DEBUG_ENV]);
    const log = (m) => { if (debug) logDiag(`dpapi: ${m}`); };
    let child;
    let settled = false;
    let timer;
    const finish = (fn, v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(v);
    };
    timer = setTimeout(() => {
      try { child.kill(); } catch { /* 已退出 */ }
      finish(reject, new Error(`DPAPI ${label} 超时（${DPAPI_TIMEOUT_MS}ms）`));
    }, DPAPI_TIMEOUT_MS);
    try {
      child = spawnFn("powershell", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded(script)], { windowsHide: true });
    } catch (err) {
      finish(reject, new Error(`DPAPI ${label} 启动失败：${err.message}`));
      return;
    }
    let out = "";
    let errOut = "";
    child.stdout?.on?.("data", (c) => { out += c; });
    child.stderr?.on?.("data", (c) => { errOut += c; });
    child.on("error", (err) => finish(reject, new Error(`DPAPI ${label} 进程错误：${err.message}`)));
    child.on("close", (code) => {
      const o = String(out ?? "").trim();
      if (code !== 0 || o === "") {
        const detail = errOut.trim().split("\n")[0] ?? "";
        finish(reject, new Error(
          `DPAPI ${label} 失败（exit ${code}${detail ? "：" + detail : ""}）。` +
          `若为解密：密文可能来自其他用户或机器、或已损坏，重新保存密码即可（弹窗勾选或 rssh --set sudoPass=...）`,
        ));
        return;
      }
      log(`${label} ok`);
      finish(resolve, o);
    });
    // stdin 在事件处理器注册后写入（E1 同纪律）；桩可能不实现 stdin，容错
    try {
      child.stdin.write(input);
      child.stdin.end();
    } catch { /* 桩缺 stdin */ }
  });
}

// 明文密码 → 配置字段值 "dpapi1.<b64>"。抛错仅基础设施故障（超时/无 powershell）。
export async function dpapiProtectUtf8(pass, { spawnFn = spawn } = {}) {
  const b64 = Buffer.from(String(pass ?? ""), "utf8").toString("base64");
  const out = await runPowerShell(PROTECT_PS, b64, { spawnFn, label: "protect" });
  return `${DPAPI_PREFIX}.${out}`;
}

// 字段值 → 明文密码。blob 损坏/跨机器跨用户/版本不符都抛错（不可重试，错误文案自带自救指引）。
export async function dpapiUnprotectUtf8(fieldValue, { spawnFn = spawn } = {}) {
  const out = await runPowerShell(UNPROTECT_PS, String(fieldValue ?? ""), { spawnFn, label: "unprotect" });
  return Buffer.from(out, "base64").toString("utf8");
}

// 同步版（--set 元操作用；日常 exec 路径绝不调用——不付每命令 PS spawn 的账）
export function dpapiProtectUtf8Sync(pass, { spawnSyncFn = spawnSync } = {}) {
  try {
    const r = spawnSyncFn("powershell", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded(PROTECT_PS)], {
      input: Buffer.from(String(pass ?? ""), "utf8").toString("base64"),
      encoding: "utf8",
      timeout: DPAPI_TIMEOUT_MS,
      windowsHide: true,
    });
    const o = String(r.stdout ?? "").trim();
    if (r.error) throw r.error;
    if (r.status !== 0 || o === "") {
      const detail = String(r.stderr ?? "").trim().split("\n")[0] ?? "";
      throw new Error(`exit ${r.status}${detail ? "：" + detail : ""}`);
    }
    return `${DPAPI_PREFIX}.${o}`;
  } catch (err) {
    throw new Error(`DPAPI protect 失败：${err.message}`);
  }
}

// ---------- 写入口统一加密（弹窗保存 / --set 共用，语义同源） ----------
// 返回 { value, encrypted, note }：value 即应写入配置的值；encrypted=false 时为明文回退，
// note 是给用户看 stderr 的一句说明（调用方原样转达，不拼接）。绝不抛错——存储加密失败
// 降级明文保存（功能优先，如实告知），解密失败才向上抛。
export async function dpapiProtectForStorage(pass, { spawnFn = spawn } = {}) {
  if (!dpapiSupported()) {
    return { value: pass, encrypted: false, note: "当前平台不支持 DPAPI，sudoPass 以明文保存" };
  }
  try {
    return { value: await dpapiProtectUtf8(pass, { spawnFn }), encrypted: true, note: null };
  } catch (err) {
    return { value: pass, encrypted: false, note: `DPAPI 加密失败，sudoPass 已回退明文保存：${err.message}` };
  }
}

export function dpapiProtectForStorageSync(pass) {
  if (!dpapiSupported()) {
    return { value: pass, encrypted: false, note: "当前平台不支持 DPAPI，sudoPass 以明文保存" };
  }
  try {
    return { value: dpapiProtectUtf8Sync(pass), encrypted: true, note: null };
  } catch (err) {
    return { value: pass, encrypted: false, note: `DPAPI 加密失败，sudoPass 已回退明文保存：${err.message}` };
  }
}
