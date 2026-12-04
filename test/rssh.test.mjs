// rssh CLI 通道的单元测试：argv 重拼、exec 组装（cd 延续 + 成功标记）、CM 探测/降级判据、
// 安装布局（幂等、卸载、bashrc PATH 行）、状态键。全部纯函数/注入 home，无需真实 ssh。
// 运行：node --test test/rssh.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const lib = await import(`file://${path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "lib", "common.mjs").replaceAll("\\", "/")}`);

// ---------- argv 重拼 ----------
test("requoteArgv：含空白参数重加双引号、其余原样、空数组得空串", () => {
  assert.equal(lib.requoteArgv(["echo", "a b", "c"]), 'echo "a b" c');
  assert.equal(lib.requoteArgv(["npm", "test", "--", "--filter=x"]), "npm test -- --filter=x");
  assert.equal(lib.requoteArgv([]), "");
  assert.equal(lib.requoteArgv(undefined), "");
});

test("requoteArgv：参数内双引号转义（词边界语义保持）", () => {
  const out = lib.requoteArgv(['sh', '-c', 'say "hi there"']);
  assert.equal(out, 'sh -c "say \\"hi there\\""');
});

// ---------- 工作区状态键 ----------
test("workspaceStateKey：大小写/斜杠归一后同键（与 taskOwnerKey 单源），截短为文件名安全形态", () => {
  const a = lib.workspaceStateKey("E:\\Proj\\app");
  const b = lib.workspaceStateKey("e:/proj/app");
  assert.equal(a, b);
  assert.match(a, /^[0-9a-f]{16}$/);
});

// ---------- exec 组装 ----------
test("composeRsshExec：lastCwd 优先、root 兜底、都无则无 carry", () => {
  const c1 = lib.composeRsshExec({ host: "h", root: "/root" }, { command: "ls", lastCwd: "/prev" });
  assert.ok(c1.command.startsWith("cd '/prev' 2>/dev/null || cd '/root' 2>/dev/null; "));
  const c2 = lib.composeRsshExec({ host: "h", root: "/root" }, { command: "ls" });
  assert.ok(c2.command.startsWith("cd '/root' 2>/dev/null; "));
  const c3 = lib.composeRsshExec({ host: "h" }, { command: "ls" });
  assert.ok(!c3.command.startsWith("cd "));
  // lastCwd 与 root 相同时不重复 cd
  const c4 = lib.composeRsshExec({ host: "h", root: "/same" }, { command: "ls", lastCwd: "/same" });
  assert.ok(c4.command.startsWith("cd '/same' 2>/dev/null; "));
  assert.equal(c4.command.split("cd '/same'").length, 2);
});

test("composeRsshExec：eval + shQuote 包裹用户命令、成功标记打 stderr、退出码透传", () => {
  const c = lib.composeRsshExec({ host: "h" }, { command: "cd /x && echo it's" });
  assert.ok(c.command.includes(`eval 'cd /x && echo it'\\''s'; `));
  assert.ok(c.command.includes(`printf '\\001RSSH_CWD=%s\\001' "$PWD" >&2`));
  assert.ok(c.command.endsWith(`exit $__rssh_rc`));
  assert.ok(Buffer.isBuffer(c.input));
  assert.equal(c.input.length, 0);
});

test("composeRsshExec：sudoPass 走前奏+stdin 首行，密码不出现在命令文本；stdin 支持 Buffer", () => {
  const pass = "p w's";
  const c = lib.composeRsshExec({ host: "h" }, { command: "sudo apt update", stdin: "y\n", sudoPass: pass });
  assert.ok(c.command.includes("sudo() {"));
  assert.ok(c.command.includes(`eval 'sudo apt update'`));
  assert.ok(Buffer.isBuffer(c.input));
  assert.equal(c.input.toString(), pass + "\ny\n");
  assert.ok(!c.command.includes(pass));
  // Buffer stdin（二进制直通）：密码行 Buffer.concat 前置，字节不转文本
  const bytes = Buffer.from([0x00, 0xff, 0xfe]);
  const cb = lib.composeRsshExec({ host: "h" }, { command: "cat > f", stdin: bytes, sudoPass: pass });
  assert.ok(Buffer.isBuffer(cb.input));
  assert.deepEqual(cb.input.subarray(pass.length + 1), bytes);
  assert.equal(cb.input.subarray(0, pass.length + 1).toString(), pass + "\n");
  // 无密码时 input 恒为 Buffer
  const cn = lib.composeRsshExec({ host: "h" }, { command: "ls", stdin: bytes });
  assert.ok(Buffer.isBuffer(cn.input));
  assert.deepEqual(cn.input, bytes);
});

// ---------- cwd 标记剥离 ----------
test("stripCwdMarker：提取 cwd、剥离标记、无标记原样返回", () => {
  const a = lib.stripCwdMarker("warn\u0001RSSH_CWD=/x/y\u0001tail");
  assert.equal(a.text, "warntail");
  assert.equal(a.cwd, "/x/y");
  const b = lib.stripCwdMarker("plain error");
  assert.equal(b.text, "plain error");
  assert.equal(b.cwd, null);
  const c = lib.stripCwdMarker(undefined);
  assert.equal(c.text, "");
  assert.equal(c.cwd, null);
});

// ---------- ControlMaster ----------
test("sshSupportsControlMaster：Windows 原生关、MSYS2/Linux 开、环境变量强关", () => {
  assert.equal(lib.sshSupportsControlMaster("OpenSSH_for_Windows_9.2p1, LibreSSL 3.8.3"), false);
  assert.equal(lib.sshSupportsControlMaster("OpenSSH_9.5p1, OpenSSL 3.0.11"), true);
  assert.equal(lib.sshSupportsControlMaster("OpenSSH_9.5", { env: { ZCODE_RSSH_NO_CM: "1" } }), false);
  assert.equal(lib.sshSupportsControlMaster(""), true);
});

test("controlMasterArgs：三件套形态；socket 路径正斜杠、含主机散列、在 rssh 目录下", () => {
  const p = lib.controlMasterSocketPath(os.homedir(), "myhost");
  assert.ok(!p.includes("\\"));
  assert.ok(p.includes(lib.RSSH_DIRNAME));
  const args = lib.controlMasterArgs(p);
  assert.deepEqual(args, ["-o", "ControlMaster=auto", "-o", `ControlPath=${p}`, "-o", "ControlPersist=600"]);
});

test("CM_FAILURE_RE：命中 mux 层故障、不误伤普通远程输出", () => {
  assert.ok(lib.CM_FAILURE_RE.test("mux_client_request_session: session request failed"));
  assert.ok(lib.CM_FAILURE_RE.test("ControlSocket file exists"));
  assert.ok(!lib.CM_FAILURE_RE.test("npm ERR! missing script"));
  assert.ok(!lib.CM_FAILURE_RE.test("command not found: muxe"));
});

// ---------- 安装布局 ----------
function tmpHome() {
  return mkdtempSync(path.join(os.tmpdir(), "rssh-test-home-"));
}

test("ensureRsshInstall：首装写 shim/指针/bashrc/profile；重跑幂等零写入；指针随插件根刷新", () => {
  const home = tmpHome();
  const pluginA = path.join(home, "plugins", "remote-ssh-a");
  const pluginB = path.join(home, "plugins", "remote-ssh-b");
  mkdirSync(pluginA, { recursive: true });
  mkdirSync(pluginB, { recursive: true });

  const r1 = lib.ensureRsshInstall(pluginA, { home });
  assert.equal(r1.shimWritten, true);
  assert.equal(r1.pointerWritten, true);
  assert.equal(r1.bashrcWritten, true);
  assert.equal(r1.profileWritten, true);

  const shimPath = path.join(home, lib.RSSH_DIRNAME, "bin", "rssh");
  assert.ok(existsSync(shimPath));
  assert.equal(readFileSync(shimPath, "utf8"), lib.rsshShimScript());
  assert.equal(readFileSync(path.join(home, lib.RSSH_DIRNAME, "source.txt"), "utf8").trim(), pluginA);
  const bashrc = readFileSync(path.join(home, ".bashrc"), "utf8");
  assert.ok(lib.hasRsshPathLine(bashrc));
  assert.ok(readFileSync(path.join(home, ".bash_profile"), "utf8").includes(".bashrc"));

  // 幂等：同插件根重跑无写入
  const r2 = lib.ensureRsshInstall(pluginA, { home });
  assert.deepEqual(r2, { shimWritten: false, pointerWritten: false, bashrcWritten: false, profileWritten: false, homeBinWritten: false, homeBinPath: "" });

  // 插件挪位/更新：指针刷新，其余不动
  const r3 = lib.ensureRsshInstall(pluginB, { home });
  assert.deepEqual(r3, { shimWritten: false, pointerWritten: true, bashrcWritten: false, profileWritten: false, homeBinWritten: false, homeBinPath: "" });
  assert.equal(readFileSync(path.join(home, lib.RSSH_DIRNAME, "source.txt"), "utf8").trim(), pluginB);

  rmSync(home, { recursive: true, force: true });
});

test("ensureRsshInstall：已有用户 .bashrc/.bash_profile 时只追加不破坏", () => {
  const home = tmpHome();
  writeFileSync(path.join(home, ".bashrc"), "export FOO=1\nalias ll='ls -la'\n", "utf8");
  writeFileSync(path.join(home, ".bash_profile"), "source ~/.my-own\n", "utf8");
  lib.ensureRsshInstall(path.join(home, "plug"), { home });
  const bashrc = readFileSync(path.join(home, ".bashrc"), "utf8");
  assert.ok(bashrc.startsWith("export FOO=1\n"));
  assert.ok(lib.hasRsshPathLine(bashrc));
  const profile = readFileSync(path.join(home, ".bash_profile"), "utf8");
  assert.ok(profile.includes("source ~/.my-own"));
  assert.ok(profile.includes(".bashrc"));
  rmSync(home, { recursive: true, force: true });
});

test("uninstallRssh：删除安装目录与 bashrc 行，保留用户既有内容", () => {
  const home = tmpHome();
  writeFileSync(path.join(home, ".bashrc"), "keep1\n" + lib.bashrcLine() + "\nkeep2\n", "utf8");
  lib.ensureRsshInstall(path.join(home, "plug"), { home });
  lib.uninstallRssh({ home });
  assert.ok(!existsSync(path.join(home, lib.RSSH_DIRNAME)));
  const bashrc = readFileSync(path.join(home, ".bashrc"), "utf8");
  assert.ok(!lib.hasRsshPathLine(bashrc));
  assert.ok(bashrc.includes("keep1"));
  assert.ok(bashrc.includes("keep2"));
  rmSync(home, { recursive: true, force: true });
});

test("rsshShimScript：静态 shim 读指针并 exec node 入口", () => {
  const s = lib.rsshShimScript();
  assert.ok(s.startsWith("#!/usr/bin/env bash"));
  assert.ok(s.includes("source.txt"));
  assert.ok(s.includes("exec node"));
});

test("bashrcLine/hasRsshPathLine：marker 幂等判据", () => {
  const line = lib.bashrcLine();
  assert.ok(line.startsWith("export PATH="));
  assert.ok(lib.hasRsshPathLine(line));
  assert.ok(!lib.hasRsshPathLine("export PATH=/usr/bin:$PATH"));
});

// ---------- 状态文件 ----------
test("readCarriedCwd/writeCarriedCwd：写读回、未写返回 null、异常静默", () => {
  const home = tmpHome();
  const wsKey = lib.workspaceStateKey("E:\\w\\s");
  assert.equal(lib.readCarriedCwd(home, wsKey), null);
  lib.writeCarriedCwd(home, wsKey, "/remote/dir");
  assert.equal(lib.readCarriedCwd(home, wsKey), "/remote/dir");
  // 不同工作区互不可见
  assert.equal(lib.readCarriedCwd(home, lib.workspaceStateKey("E:\\other")), null);
  rmSync(home, { recursive: true, force: true });
});

// ---------- --set 参数解析 ----------
test("parseSetArgs：k=v 解析、值可含 = 与空格 token、未知 key/缺 key 抛错", () => {
  assert.deepEqual(lib.parseSetArgs(["host=别名", "root=/x/y"]), { host: "别名", root: "/x/y" });
  assert.deepEqual(lib.parseSetArgs(["sudoPass=p=w"]), { sudoPass: "p=w" });
  assert.deepEqual(lib.parseSetArgs(["sudoPrompt=true"]), { sudoPrompt: "true" });
  assert.deepEqual(lib.parseSetArgs(["removeProfile=dev"]), { removeProfile: "dev" });
  // 无 = 的 token
  assert.throws(() => lib.parseSetArgs(["host"]), /key=value/);
  // 未知 key
  assert.throws(() => lib.parseSetArgs(["foo=bar"]), /未知 --set 参数/);
  // 空参数表
  assert.throws(() => lib.parseSetArgs([]), /至少一个/);
  assert.throws(() => lib.parseSetArgs(undefined), /至少一个/);
});

// ---------- 截图落盘名 ----------
test("shotDirFor：固定落在 <workspace>/.zcode/shot/", () => {
  const d = lib.shotDirFor("E:\\proj\\app");
  assert.ok(d.endsWith(path.join(".zcode", "shot")));
  assert.ok(path.isAbsolute(d));
});

test("sanitizeShotName：自动补 .png、消毒拒绝路径穿越与超长", () => {
  assert.equal(lib.sanitizeShotName("clock"), "clock.png");
  assert.equal(lib.sanitizeShotName("login-btn"), "login-btn.png");
  assert.equal(lib.sanitizeShotName("a.png"), "a.png");
  assert.equal(lib.sanitizeShotName(""), "");
  assert.throws(() => lib.sanitizeShotName("../evil"), /截图名/);
  assert.throws(() => lib.sanitizeShotName("a/b"), /截图名/);
  assert.throws(() => lib.sanitizeShotName("x".repeat(41)), /截图名/);
});

test("shotDefaultName：HHmmss 时间名", () => {
  const n = lib.shotDefaultName(new Date(2026, 10, 25, 9, 5, 3));
  assert.match(n, /^\d{6}$/);
  assert.equal(n, "090503");
});

// ---------- 手册用户级安装 ----------
test("ensureSkillInstall：首装/幂等/内容更新/源缺失静默", () => {
  const home = tmpHome();
  const plug = path.join(home, "plug");
  mkdirSync(path.join(plug, "skills", "remote-ssh"), { recursive: true });
  writeFileSync(path.join(plug, "skills", "remote-ssh", "SKILL.md"), "# 手册 v1\n", "utf8");
  assert.equal(lib.ensureSkillInstall(plug, { home }), true);
  const dest = path.join(home, ".zcode", "skills", "remote-ssh", "SKILL.md");
  assert.equal(readFileSync(dest, "utf8"), "# 手册 v1\n");
  // 幂等
  assert.equal(lib.ensureSkillInstall(plug, { home }), false);
  // 内容更新
  writeFileSync(path.join(plug, "skills", "remote-ssh", "SKILL.md"), "# 手册 v2\n", "utf8");
  assert.equal(lib.ensureSkillInstall(plug, { home }), true);
  assert.equal(readFileSync(dest, "utf8"), "# 手册 v2\n");
  // 源缺失静默
  assert.equal(lib.ensureSkillInstall(path.join(home, "no-such"), { home }), false);
  rmSync(home, { recursive: true, force: true });
});

// ---------- CM off 缓存 ----------
test('cmOffFlagPath/readCmOff/writeCmOff：写后读 true、互不串扰、写时清 socket', () => {
  const home = tmpHome();
  assert.equal(lib.readCmOff(home, 'neko'), false);
  lib.writeCmOff(home, 'neko');
  assert.equal(lib.readCmOff(home, 'neko'), true);
  assert.equal(lib.readCmOff(home, 'other'), false);
  // writeCmOff 顺带清 socket 残留
  const sock = lib.controlMasterSocketPath(home, 'neko');
  mkdirSync(path.dirname(sock), { recursive: true });
  writeFileSync(sock, 'stale', 'utf8');
  lib.writeCmOff(home, 'neko');
  assert.equal(existsSync(sock), false);
  rmSync(home, { recursive: true, force: true });
});

// ---------- 传输 B：stdin 通道（防超长 exec 串砸死 sshd） ----------
test("composeRsshStdinExec：remote 恒定短 stub、脚本 b64 单行走 stdin、用户 stdin 紧随其后", () => {
  const b = lib.composeRsshStdinExec({ host: "h", root: "/r" }, { command: "docker ps", stdin: Buffer.from("UD"), lastCwd: "/prev" });
  assert.equal(b.remote, 'IFS= read -r __RS_S; eval "$(printf %s "$__RS_S" | base64 -d)"');
  assert.ok(Buffer.isBuffer(b.input));
  const nl = b.input.indexOf("\n");
  const b64 = b.input.subarray(0, nl).toString("utf8");
  const script = Buffer.from(b64, "base64").toString("utf8");
  assert.ok(script.includes("cd '/prev' 2>/dev/null"));
  assert.ok(script.includes("eval 'docker ps'"));
  assert.ok(script.includes("RSSH_CWD"));
  // 用户 stdin 紧跟脚本行之后（read 逐字节消费不过度预读）
  assert.equal(b.input.subarray(nl + 1).toString(), "UD");
});

test("composeRsshStdinExec：sudoPass 以 shQuote 字面量嵌入脚本（b64 内），永不出现于 remote/input 明文", () => {
  const pass = "p'w";
  const b = lib.composeRsshStdinExec({ host: "h" }, { command: "sudo apt update", sudoPass: pass });
  assert.ok(!b.remote.includes(pass));
  const decoded = Buffer.from(b.input.toString("utf8").split("\n")[0], "base64").toString("utf8");
  assert.ok(decoded.includes("sudo() {"));
  assert.ok(decoded.includes("__RS_PASS=" + lib.shQuote(pass)));
  assert.ok(decoded.includes("eval 'sudo apt update'"));
});
