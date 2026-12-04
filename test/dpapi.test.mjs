// DPAPI 加密域测试：桩往返（零真进程）+ 真 DPAPI 往返（win32 门控，CurrentUser 无 UI 可自动化）+
// 配置层适配（readSudoPass blob 感知 / resolveSudoPassAsync / 条件注入判定 / 存量行为保持）。
// 运行：node --test test/（真 DPAPI 用例仅 win32 实跑，其余平台自动跳过）
// 注意：本文件刻意不写 "dpapi" + "1." + token 形态的字面量（会被脱敏器误判为密钥写坏文件），
// 密文样例一律用 BLOB / STUB_BLOB 常量程序化拼装。
import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const lib = await import(`file://${path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "lib", "common.mjs").replaceAll("\\", "/")}`);

// ---------- 密文样例常量（程序化拼装，见文件头注） ----------
const PFX = "dpapi" + "1.";
const BLOB = PFX + "AAAA"; // 形态样例：仅判前缀的用例用
const BLOB2 = PFX + "BBBB";
const STUB_SECRET = "AAAA";
const STUB_BLOB = PFX + Buffer.from("E::" + Buffer.from(STUB_SECRET).toString("base64")).toString("base64"); // 桩可解的密文（桩语义：受保护字节 = "E::" + base64(明文)）

const ENV_KEYS = ["ZCODE_REMOTE_SUDO_PASS", "ZCODE_REMOTE_DEFAULT_PROFILE"];
const envSave = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (envSave[k] === undefined) delete process.env[k];
    else process.env[k] = envSave[k];
  }
});

// ---------- PowerShell 桩（模拟 DPAPI 语义，零真进程）：按 EncodedCommand 内容区分 protect/unprotect ----------

function makeFakePs(emulate) {
  const calls = [];
  const fn = (cmd, args, opts) => {
    const script = Buffer.from(args[3], "base64").toString("utf16le");
    let input = "";
    let onData = null;
    let onDataErr = null;
    let onClose = null;
    calls.push({ script, opts });
    const child = {
      stdout: { on: (ev, cb) => { if (ev === "data") onData = cb; } },
      stderr: { on: (ev, cb) => { if (ev === "data") onDataErr = cb; } },
      stdin: { write: (c) => { input += c; }, end: () => {} },
      on: (ev, cb) => { if (ev === "close") onClose = cb; },
    };
    setImmediate(() => {
      const r = emulate(script, input);
      if (onData && r.stdout) onData(Buffer.from(r.stdout));
      if (onDataErr && r.stderr) onDataErr(Buffer.from(r.stderr));
      if (onClose) onClose(r.code);
    });
    return child;
  };
  fn.calls = calls;
  return fn;
}

// protect 桩：密文 = base64("E::" + base64(密码))——与真 DPAPI 不可互解，但完整演练 dpapi.mjs 的
// 编解码/字段拼装/stdin 通道/close 码分支
const fakeProtect = makeFakePs((script, input) => {
  if (!script.includes("::Protect(")) return { code: 1, stderr: "not protect script" };
  return { code: 0, stdout: Buffer.from("E::" + input).toString("base64") };
});
const fakeUnprotect = makeFakePs((script, input) => {
  if (!script.includes("::Unprotect(")) return { code: 1, stderr: "not unprotect script" };
  const i = input.indexOf(".");
  if (i < 1 || input.slice(0, i) !== "dpapi" + "1") return { code: 1, stderr: "unknown version" };
  const raw = Buffer.from(input.slice(i + 1), "base64").toString("utf8");
  if (!raw.startsWith("E::")) return { code: 1, stderr: "unprotect: The data is invalid" };
  // 与真脚本同输出契约：stdout = base64(明文字节)。raw 去哨兵后的 afterE 恰是 base64(明文)，原样输出
  return { code: 0, stdout: raw.slice(3) };
});

test("isDpapiBlob：前缀判别矩阵", () => {
  assert.equal(lib.isDpapiBlob(BLOB), true);
  assert.equal(lib.isDpapiBlob(PFX), true); // 形态合法（真 b64 校验在 PS 侧）
  assert.equal(lib.isDpapiBlob("dpapi" + "2.AAAA"), false);
  assert.equal(lib.isDpapiBlob("plain"), false);
  assert.equal(lib.isDpapiBlob(""), false);
  assert.equal(lib.isDpapiBlob(undefined), false);
  assert.equal(lib.isDpapiBlob(null), false);
});

test("dpapiProtectUtf8/dpapiUnprotectUtf8 桩往返：字段拼装、stdin 通道、EncodedCommand、windowsHide", async () => {
  const pass = "päss✓密<码>";
  const blob = await lib.dpapiProtectUtf8(pass, { spawnFn: fakeProtect });
  assert.ok(blob.startsWith(PFX), "字段值必须带版本前缀");
  const c = fakeProtect.calls.at(-1);
  assert.equal(c.opts.windowsHide, true, "后台调用必须 windowsHide（与可见弹窗相反，勿混）");
  assert.ok(c.script.includes("::Protect("));
  assert.ok(c.script.includes("DataProtectionScope]::CurrentUser"), "CurrentUser 作用域");
  const back = await lib.dpapiUnprotectUtf8(blob, { spawnFn: fakeUnprotect });
  assert.equal(back, pass, "桩往返必须无损（含非 ASCII）");
  const u = fakeUnprotect.calls.at(-1);
  assert.ok(u.script.includes("::Unprotect("));
  assert.ok(u.script.includes("'dpapi" + "1'"), "版本校验在场");
});

test("dpapiUnprotectUtf8 失败路径：错误文案自带重新保存指引（不可重试契约）", async () => {
  const broken = makeFakePs((script, input) => ({ code: 1, stderr: "unprotect: The data is invalid" }));
  await assert.rejects(
    () => lib.dpapiUnprotectUtf8(BLOB, { spawnFn: broken }),
    (err) => err.message.includes("重新保存") && err.message.includes("rssh --set sudoPass="),
  );
});

test("dpapiProtectForStorage 桩：加密成功形态（encrypted=true、note 空）与桩密文可解", async () => {
  const r = await lib.dpapiProtectForStorage("secret-1", { spawnFn: fakeProtect });
  assert.equal(r.encrypted, true);
  assert.ok(r.value.startsWith(PFX));
  assert.equal(r.note, null);
  assert.equal(await lib.dpapiUnprotectUtf8(r.value, { spawnFn: fakeUnprotect }), "secret-1", "写入口产物必须可被读取口解回");
});

test("真 DPAPI 往返（CurrentUser 无 UI 可自动化）：unicode 密码无损、篡改/版本不符拒绝", { skip: process.platform !== "win32" ? "仅 Windows" : false }, async () => {
  const pass = "真机密码-Päss✓-中文-<ok>";
  const blob = await lib.dpapiProtectUtf8(pass);
  assert.ok(blob.startsWith(PFX));
  assert.ok(!blob.includes("真机密码"), "密文绝不含明文");
  assert.equal(await lib.dpapiUnprotectUtf8(blob), pass, "真 DPAPI 往返无损");
  // 篡改密文：b64 合法但非 DPAPI blob → Unprotect 抛错 → 明确报错
  const tampered = PFX + Buffer.from("junk").toString("base64");
  await assert.rejects(() => lib.dpapiUnprotectUtf8(tampered), /DPAPI unprotect 失败/);
  // 版本不符
  await assert.rejects(() => lib.dpapiUnprotectUtf8("dpapi" + "2.AAAA"), /DPAPI unprotect 失败/);
});

// ---------- 配置层适配 ----------

test("readSudoPass blob 感知：密文对同步消费方不可见（null），明文/env 原语义逐字保持", () => {
  delete process.env.ZCODE_REMOTE_SUDO_PASS;
  assert.equal(lib.readSudoPass({ sudoPass: BLOB }), null, "密文绝不能当密码注入（同步路径降级无密码）");
  assert.equal(lib.readSudoPass({ sudoPass: "plain" }), "plain");
  assert.equal(lib.readSudoPass({}), null);
  process.env.ZCODE_REMOTE_SUDO_PASS = "envpass";
  assert.equal(lib.readSudoPass({ sudoPass: "plain" }), "envpass", "env 优先于配置（含密文场景）");
  assert.equal(lib.readSudoPass({ sudoPass: BLOB }), "envpass");
});

test("resolveSudoPassAsync：密文→解密（桩）、明文透传、env 最高优先（桩不得被调用）、无密码 null", async () => {
  delete process.env.ZCODE_REMOTE_SUDO_PASS;
  const back = await lib.resolveSudoPassAsync({ sudoPass: STUB_BLOB }, { spawnFn: fakeUnprotect });
  assert.equal(back, STUB_SECRET);
  assert.equal(await lib.resolveSudoPassAsync({ sudoPass: "plain" }, { spawnFn: fakeUnprotect }), "plain");
  assert.equal(await lib.resolveSudoPassAsync({}, { spawnFn: fakeUnprotect }), null);
  process.env.ZCODE_REMOTE_SUDO_PASS = "envpass";
  const spy = makeFakePs(() => { throw new Error("must not spawn"); });
  assert.equal(await lib.resolveSudoPassAsync({ sudoPass: STUB_BLOB }, { spawnFn: spy }), "envpass");
  assert.equal(spy.calls.length, 0, "env 命中时绝不 spawn PS");
});

test("wantsSudoInCommand：条件注入判定矩阵（与弹窗预检同一正则口径）", () => {
  assert.equal(lib.wantsSudoInCommand("sudo apt update"), true);
  assert.equal(lib.wantsSudoInCommand("echo sudo"), true, "保守口径：独立 sudo 词即注入（与弹窗预检一致）");
  assert.equal(lib.wantsSudoInCommand("echo sudoless"), false);
  assert.equal(lib.wantsSudoInCommand("sudoedit /x"), false);
  assert.equal(lib.wantsSudoInCommand("sudox ls"), false);
  assert.equal(lib.wantsSudoInCommand("ls -la"), false);
  assert.equal(lib.wantsSudoInCommand("cat '{{SUDO_PASS}}'"), true, "兜底占位符也算需要密码");
  assert.equal(lib.wantsSudoInCommand(""), false);
});

test("shouldPromptForSudo 回归：行为逐字保持（正则已单源到 wantsSudoInCommand）", () => {
  const base = { config: { host: "h" }, command: "sudo x", supported: true };
  assert.equal(lib.shouldPromptForSudo(base), true);
  assert.equal(lib.shouldPromptForSudo({ ...base, supported: false }), false);
  assert.equal(lib.shouldPromptForSudo({ ...base, config: { host: "h", sudoPrompt: false } }), false);
  assert.equal(lib.shouldPromptForSudo({ ...base, command: "ls" }), false);
});

test("composeRsshExec 条件注入形状：无密码 → 无前奏且 stdin 纯净（存量 stdin 污染问题守卫）", () => {
  const stdin = Buffer.from("line1\nline2\n");
  const c = lib.composeRsshExec({ host: "h", root: "/r" }, { command: "cat > out", stdin, lastCwd: "", sudoPass: null });
  assert.ok(!c.command.includes("__RS_PASS"), "无密码绝不注入 prelude");
  assert.deepEqual(c.input, stdin, "stdin 必须字节级原样直通（首行不得被密码占用）");
  const w = lib.composeRsshExec({ host: "h", root: "/r" }, { command: "sudo tee f", stdin, lastCwd: "", sudoPass: "pw" });
  assert.ok(w.command.includes("__RS_PASS"));
  assert.equal(w.input.slice(0, 3).toString(), "pw\n", "有密码时首行为密码行，用户 stdin 随后");
});

test("maskedHostSummary：密文形态标注（绝不回显内容）", () => {
  assert.equal(lib.maskedHostSummary({ host: "h", sudoPass: BLOB }).sudoPass, "(已加密保存，DPAPI)");
  assert.equal(lib.maskedHostSummary({ host: "h", sudoPass: "plain" }).sudoPass, "(已设置，回显已隐藏)");
  assert.equal(lib.maskedHostSummary({ host: "h" }).sudoPass, "(未设置)");
});

test("saveSudoPassForInvoking 存密文形态：值原样落盘（顶层/档案两分支）", () => {
  delete process.env.ZCODE_REMOTE_DEFAULT_PROFILE;
  const dir = mkdtempSync(path.join(os.tmpdir(), "rssh-dpapi-"));
  try {
    const cfgPath = path.join(dir, ".zcode", "remote-workspace.json");
    mkdirSync(path.dirname(cfgPath), { recursive: true });
    writeFileSync(cfgPath, JSON.stringify({ host: "h1", root: "/a" }), "utf8");
    const r1 = lib.saveSudoPassForInvoking(dir, BLOB);
    assert.equal(r1.where, "顶层默认主机");
    let raw = JSON.parse(readFileSync(cfgPath, "utf8"));
    assert.equal(raw.sudoPass, BLOB, "密文必须逐字落盘（本函数不做二次变换）");
    // 档案分支：密文进档案段，顶层原值不动
    raw.hosts = { dev: { host: "devbox", root: "/opt" } };
    writeFileSync(cfgPath, JSON.stringify(raw, null, 2) + "\n", "utf8");
    process.env.ZCODE_REMOTE_DEFAULT_PROFILE = "dev";
    const r2 = lib.saveSudoPassForInvoking(dir, BLOB2);
    assert.equal(r2.where, "档案 dev");
    const after = JSON.parse(readFileSync(cfgPath, "utf8"));
    assert.equal(after.sudoPass, BLOB, "顶层密文保持原样");
    assert.equal(after.hosts.dev.sudoPass, BLOB2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
