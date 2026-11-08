// 集成测试：真实 spawn MCP 服务器与钩子进程，验证协议、错误路径与并发分发。
// 不依赖真实可达的 ssh 主机（用不可路由地址触发失败路径）。运行：node --test test/
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_SCRIPT = (f) => path.join(ROOT, "scripts", f);
const lib = await import(`file://${path.join(ROOT, "lib", "common.mjs").replaceAll("\\", "/")}`);
const MANIFEST = JSON.parse(readFileSync(path.join(ROOT, ".zcode-plugin", "plugin.json"), "utf8"));
const WORK = path.join(os.tmpdir(), "rs-it-work");

function freshWs(name) {
  const dir = path.join(WORK, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return dir;
}

function startServer(cwd, env) {
  const server = spawn("node", [PLUGIN_SCRIPT("mcp-server.mjs")], {
    cwd,
    env: {
      ...process.env,
      ZCODE_REMOTE_SUDO_PASS: "",
      ZCODE_REMOTE_LOCAL_ALLOW: "",
      ZCODE_REMOTE_PROMPT_DISABLED: "1", // 集成测试禁用弹窗，保持行为确定
      ...env,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = "";
  const waiter = new Map();
  let nextId = 1;
  const t0 = Date.now();
  server.stdout.on("data", (ch) => {
    buf += ch.toString("utf8");
    let idx;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line === "") continue;
      const m = JSON.parse(line);
      if (waiter.has(m.id)) {
        waiter.get(m.id)({ msg: m, at: Date.now() - t0 });
        waiter.delete(m.id);
      }
    }
  });
  server.stderr.on("data", () => { /* 仅噪声 */ });
  const send = (o) => server.stdin.write(JSON.stringify(o) + "\n");
  const call = (method, params, timeoutMs = 60000) =>
    new Promise((resolve) => {
      const id = nextId++;
      waiter.set(id, resolve);
      send({ jsonrpc: "2.0", id, method, params });
      setTimeout(() => {
        if (waiter.has(id)) { waiter.delete(id); resolve({ msg: { timeout: true } }); }
      }, timeoutMs);
    });
  return { server, call, send };
}

const stop = (s) => s.server.kill();

test.before(async () => {
  rmSync(WORK, { recursive: true, force: true });
});
test.after(async () => {
  // Windows 句柄释放有竞态，延迟尽力清理
  await new Promise((r) => setTimeout(r, 300));
  rmSync(WORK, { recursive: true, force: true });
});

test("initialize 报告清单版本；tools/list 与处理器一致", async () => {
  const ws = freshWs("t-init");
  const s = startServer(ws, { ZCODE_REMOTE_CONFIG: path.join(WORK, "t-init-cfg.json") });
  const init = await s.call("initialize", { protocolVersion: "2024-11-05" });
  assert.equal(init.msg.result?.serverInfo?.version, MANIFEST.version);
  s.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  const list = await s.call("tools/list", {});
  const names = (list.msg.result?.tools ?? []).map((t) => t.name);
  assert.equal(names.length, 17);
  assert.ok(["exec", "task_start", "task_stop", "upload", "download", "set_config", "clear_sudo_cache"].every((n) => names.includes(n)));
  stop(s);
});

test("status 未配置提示；set_config 持久化且脱敏", async () => {
  const ws = freshWs("t-cfg");
  const cfg = path.join(WORK, "t-cfg.json");
  const s = startServer(ws, { ZCODE_REMOTE_CONFIG: cfg });
  const st0 = await s.call("tools/call", { name: "status", arguments: {} });
  assert.match(st0.msg.result?.content?.[0]?.text ?? "", /remote-setup|未配置/);
  const SECRET = "S3cretP@ss!'x";
  const set = await s.call("tools/call", { name: "set_config", arguments: { host: "nonexistent.invalid", root: "/tmp/p", sudoPass: SECRET } });
  const setText = set.msg.result?.content?.[0]?.text ?? "";
  assert.ok(!setText.includes(SECRET));
  const saved = JSON.parse(readFileSync(cfg, "utf8"));
  assert.equal(saved.sudoPass, SECRET);
  assert.ok(!("stopWaitSeconds" in saved), "stopWaitSeconds 已随 0.11.0 移除");
  const st = await s.call("tools/call", { name: "status", arguments: {} });
  assert.match(st.msg.result?.content?.[0]?.text ?? "", /sudo提权=已配置/);
  stop(s);
});

test("错误路径：Windows 路径拒绝 / 未知工具 / 非法 JSON 后存活 / 下载失败不落盘", async () => {
  const ws = freshWs("t-err");
  const s = startServer(ws, { ZCODE_REMOTE_CONFIG: path.join(WORK, "t-err.json") });
  await s.call("tools/call", { name: "set_config", arguments: { host: "nonexistent.invalid", root: "/tmp/p" } });
  const rd = await s.call("tools/call", { name: "read", arguments: { path: "E:\\x\\a.txt" } });
  assert.ok(rd.msg.result?.isError === true);
  assert.match(rd.msg.result?.content?.[0]?.text ?? "", /Windows 本地路径/);
  const unk = await s.call("tools/call", { name: "nope", arguments: {} });
  assert.ok(unk.msg.result?.isError === true);
  const badId = await s.call("tools/call", { name: "task_result", arguments: { id: 'x"; rm -rf /' } });
  assert.match(badId.msg.result?.content?.[0]?.text ?? "", /非法任务 id/);
  const target = path.join(WORK, "should-not-exist.bin");
  const dl = await s.call("tools/call", { name: "download", arguments: { remotePath: "a.bin", localPath: target } });
  assert.ok(dl.msg.result?.isError === true);
  assert.ok(!existsSync(target));
  s.server.stdin.write("not json\n");
  const ping = await s.call("ping", {});
  assert.ok(ping.msg.result && !ping.msg.error);
  stop(s);
});

test("task_* 错误路径：task_stop/task_logs 非法任务 id 与 task_result 一致即拒", async () => {
  const ws = freshWs("t-taskid");
  const s = startServer(ws, { ZCODE_REMOTE_CONFIG: path.join(WORK, "t-taskid.json") });
  try {
    // 先激活配置：这两个工具先 requireToolConfig 再做 id 校验（scripts/mcp-server.mjs toolTaskStop/toolTaskLogs），
    // 无激活配置时只会报"尚未配置远程工作区"
    await s.call("tools/call", { name: "set_config", arguments: { host: "nonexistent.invalid", root: "/tmp/p" } });
    // 注入型 id（与 task_result 既有对抗样本同款）：id 会拼进远程 shell，必须被 assertTaskId 白名单拦下
    const stopBad = await s.call("tools/call", { name: "task_stop", arguments: { id: 'x"; rm -rf /' } });
    assert.match(stopBad.msg.result?.content?.[0]?.text ?? "", /非法任务 id/);
    // 路径穿越型 id：SAFE_ID（lib/tasks.mjs:21）不允许 /，穿越 ~/.remote-ssh-tasks 的尝试同样拒绝
    const logsBad = await s.call("tools/call", { name: "task_logs", arguments: { id: "../escape" } });
    assert.match(logsBad.msg.result?.content?.[0]?.text ?? "", /非法任务 id/);
  } finally {
    // 断言失败也要停掉服务器进程，否则挂住事件循环、套件无法退出
    stop(s);
  }
});

// 【先红后绿登记】已知 bug：toolTaskList()（scripts/mcp-server.mjs:475-476）函数签名无 params
// 形参却调用 requireToolConfig(params)，ESM 严格模式下调用 task_list 必抛
// ReferenceError: params is not defined，被 handleRequest 的 catch 转为 isError 文案返回。
// 本测试钉的是修复后的正确行为：host 不可达时返回连接失败类错误（或正常列表），
// 无论如何不得把内部 ReferenceError 暴露给模型。
// 先红证据（基线 eca4a9e 实测，无 skip 版本跑出）：工具返回文案恰为 "params is not defined"——
//   AssertionError [ERR_ASSERTION]: 不应暴露内部 ReferenceError，实际文案：params is not defined
// 第 3 棒已清偿：toolTaskList 补 params 形参（与 toolTaskLogs/toolTaskStop 同构），本测试转绿。
test("task_list：错误文案不得暴露内部 ReferenceError", async () => {
  const ws = freshWs("t-tlist");
  const s = startServer(ws, { ZCODE_REMOTE_CONFIG: path.join(WORK, "t-tlist.json") });
  try {
    await s.call("tools/call", { name: "set_config", arguments: { host: "nonexistent.invalid", root: "/tmp/p" } });
    const list = await s.call("tools/call", { name: "task_list", arguments: {} });
    const text = list.msg.result?.content?.[0]?.text ?? "";
    assert.ok(!text.includes("params is not defined"), `不应暴露内部 ReferenceError，实际文案：${text}`);
  } finally {
    // 断言失败也要停掉服务器进程，否则挂住事件循环、套件无法退出
    stop(s);
  }
});

test("并发分发：慢 exec 挂起时 ping 秒回", async () => {
  const ws = freshWs("t-conc");
  const s = startServer(ws, { ZCODE_REMOTE_CONFIG: path.join(WORK, "t-conc.json") });
  await s.call("tools/call", { name: "set_config", arguments: { host: "10.255.255.1", root: "/tmp/p" } });
  const after = await s.call("ping", {}); // 记录基准时刻
  const slowP = s.call("tools/call", { name: "exec", arguments: { command: "echo slow", timeoutMs: 6000 } });
  await new Promise((r) => setTimeout(r, 300));
  const ping = await s.call("ping", {});
  assert.ok(!ping.msg.error && ping.at - after.at < 5000, `ping 在 ${ping.at - after.at}ms 返回`);
  const slow = await slowP;
  assert.ok(slow.msg.result?.isError === true);
  assert.match(slow.msg.result?.content?.[0]?.text ?? "", /失败/);
  stop(s);
});

test("多主机档案：set_config 增删、未知档案报错、status 列出、exec 按 profile 路由", async () => {
  const ws = freshWs("t-prof");
  const cfg = path.join(WORK, "t-prof-cfg.json");
  const s = startServer(ws, { ZCODE_REMOTE_CONFIG: cfg });
  await s.call("tools/call", { name: "set_config", arguments: { host: "default.invalid", root: "/d" } });
  const add = await s.call("tools/call", { name: "set_config", arguments: { profile: "prod", host: "nonexistent.invalid", root: "/p" } });
  assert.match(add.msg.result?.content?.[0]?.text ?? "", /已保存主机档案 prod/);
  const saved = JSON.parse(readFileSync(cfg, "utf8"));
  assert.equal(saved.host, "default.invalid");       // 顶层不动
  assert.equal(saved.hosts.prod.host, "nonexistent.invalid");
  const badName = await s.call("tools/call", { name: "set_config", arguments: { profile: "非法 名", host: "x" } });
  assert.match(badName.msg.result?.content?.[0]?.text ?? "", /档案名仅限/);
  const st = await s.call("tools/call", { name: "status", arguments: {} });
  assert.match(st.msg.result?.content?.[0]?.text ?? "", /主机档案=prod=nonexistent.invalid:\/p/);
  const bad = await s.call("tools/call", { name: "exec", arguments: { command: "id", profile: "staging" } });
  assert.match(bad.msg.result?.content?.[0]?.text ?? "", /未知主机档案「staging」/);
  const rm = await s.call("tools/call", { name: "set_config", arguments: { removeProfile: "prod" } });
  assert.match(rm.msg.result?.content?.[0]?.text ?? "", /已删除主机档案 prod/);
  assert.equal(JSON.parse(readFileSync(cfg, "utf8")).hosts, undefined);
  stop(s);
});

test("工作模式：collab 放行本地工具并注入分工指引；set_config/status 往返", async () => {
  const ws = mkWs("hk-collab", { host: "devbox", root: "/p", mode: "collab" });
  const allow = await runHook("pre-tool-use.mjs", { hook_event_name: "PreToolUse", tool_name: "Bash", cwd: ws, tool_input: { command: "ls /etc" } });
  assert.equal(allow.out, ""); // 不拦截
  const ctx = JSON.parse((await runHook("workspace-context.mjs", { hook_event_name: "UserPromptSubmit", cwd: ws })).out);
  const text = ctx.hookSpecificOutput.additionalContext;
  assert.match(text, /协作模式/);
  assert.match(text, /本机的文件与命令用本地工具/);
  assert.ok(!text.includes("一律用 remote-ssh"), "协作模式不应再写'一律用远程工具'");

  const cws = freshWs("t-mode");
  const cfg = path.join(WORK, "t-mode-cfg.json");
  const s = startServer(cws, { ZCODE_REMOTE_CONFIG: cfg });
  await s.call("tools/call", { name: "set_config", arguments: { host: "nonexistent.invalid", root: "/d", mode: "collab" } });
  assert.equal(JSON.parse(readFileSync(cfg, "utf8")).mode, "collab");
  const st = await s.call("tools/call", { name: "status", arguments: {} });
  assert.match(st.msg.result?.content?.[0]?.text ?? "", /模式=本机协作/);
  const legacy = await s.call("tools/call", { name: "set_config", arguments: { enforce: false } });
  assert.match(legacy.msg.result?.content?.[0]?.text ?? "", /"mode": "collab"/);
  const bad = await s.call("tools/call", { name: "set_config", arguments: { mode: "xxx" } });
  assert.match(bad.msg.result?.content?.[0]?.text ?? "", /mode 仅支持/);
  stop(s);
});

// ---------- 钩子 ----------

function runHook(script, payload, env = {}) {
  return new Promise((resolve) => {
    const p = spawn("node", [PLUGIN_SCRIPT(script)], {
      env: { ...process.env, ZCODE_REMOTE_CONFIG: "", ZCODE_REMOTE_SUDO_PASS: "", ZCODE_REMOTE_LOCAL_ALLOW: "", ...env },
    });
    let out = "";
    p.stdout.on("data", (ch) => { out += ch; });
    p.on("close", () => resolve({ out: out.trim(), code: p.exitCode }));
    p.stdin.end(typeof payload === "string" ? payload : JSON.stringify(payload));
  });
}

function mkWs(name, conf) {
  const dir = path.join(WORK, name);
  mkdirSync(path.join(dir, ".zcode"), { recursive: true });
  writeFileSync(path.join(dir, ".zcode", "remote-workspace.json"), JSON.stringify(conf));
  return dir;
}

test("pre-tool-use：deny 与白名单放行", async () => {
  const ws = mkWs("hk-deny", { host: "devbox", root: "/p", localAllow: ["allowdir"] });
  mkdirSync(path.join(ws, "allowdir"), { recursive: true });
  const free = freshWs("hk-free");

  const d = await runHook("pre-tool-use.mjs", { hook_event_name: "PreToolUse", tool_name: "Bash", cwd: ws, tool_input: { command: "ls /etc" } });
  const parsed = JSON.parse(d.out);
  assert.equal(parsed.hookSpecificOutput.permissionDecision, "deny");
  assert.match(parsed.hookSpecificOutput.permissionDecisionReason, /localAllow/);

  const allowRead = await runHook("pre-tool-use.mjs", { hook_event_name: "PreToolUse", tool_name: "Read", cwd: ws, tool_input: { file_path: "allowdir/a.txt" } });
  assert.equal(allowRead.out, "");
  const allowBash = await runHook("pre-tool-use.mjs", { hook_event_name: "PreToolUse", tool_name: "Bash", cwd: ws, tool_input: { command: `cat ${path.join(ws, "allowdir", "a.md").split(path.sep).join("/")}` } });
  assert.equal(allowBash.out, "");
  // 看门狗命令放行（未配置任何 localAllow 也应放行——它是宿主唤醒通道的一部分）
  const watch = await runHook("pre-tool-use.mjs", { hook_event_name: "PreToolUse", tool_name: "Bash", cwd: ws, tool_input: { command: lib.taskWatchCommand("x-1", "devbox") } });
  assert.equal(watch.out, "");
  const fakeWatch = await runHook("pre-tool-use.mjs", { hook_event_name: "PreToolUse", tool_name: "Bash", cwd: ws, tool_input: { command: "rm -rf / # __remote-ssh-task-watch__" } });
  assert.match(fakeWatch.out, /permissionDecision/);
  const noCfg = await runHook("pre-tool-use.mjs", { hook_event_name: "PreToolUse", tool_name: "Bash", cwd: free, tool_input: { command: "ls" } });
  assert.equal(noCfg.out, "");
  const badJson = await runHook("pre-tool-use.mjs", "not json");
  assert.equal(badJson.code, 0);
});

test("workspace-context：注入远程工作区指引（会话隔离的兜底扫描内置于同一路径）", async () => {
  const ws = mkWs("hk-ctx", { host: "nonexistent.invalid", root: "/p", sudoPass: "sec" });
  const k = await runHook("workspace-context.mjs", { hook_event_name: "UserPromptSubmit", cwd: ws });
  const ctx = JSON.parse(k.out).hookSpecificOutput.additionalContext;
  assert.match(ctx, /task_start/);
  assert.match(ctx, /直接写 sudo <命令>/);
  assert.match(ctx, /run_in_background/);
  assert.ok(!ctx.includes("sec"));
});

// clear_sudo_cache（0.14.0 第 17 个工具）：纯本地进程内操作（不建 ssh 连接）——未配置走既有
// "尚未配置"错误；配置后（主机不可达也行）清除/幂等再清均正常确认；profile 参数与其他工具
// 一致（未知档案走既有错误）。缓存与失败计数是两套状态：清缓存不清计数（单测钉住语义）。
test("clear_sudo_cache：未配置报错、配置后清除确认、幂等、未知档案、不可达主机可用", async () => {
  const ws = freshWs("t-clearcache");
  const s = startServer(ws, { ZCODE_REMOTE_CONFIG: path.join(WORK, "t-clearcache.json") });
  try {
    const nc = await s.call("tools/call", { name: "clear_sudo_cache", arguments: {} });
    assert.ok(nc.msg.result?.isError === true);
    assert.match(nc.msg.result?.content?.[0]?.text ?? "", /尚未配置/);
    await s.call("tools/call", { name: "set_config", arguments: { host: "nonexistent.invalid", root: "/tmp/p" } });
    // 配置后：清除确认（无论此前是否有缓存——无缓存可清也正常确认，回执区分两种情形但都成功）
    const c1 = await s.call("tools/call", { name: "clear_sudo_cache", arguments: {} });
    assert.ok(c1.msg.result?.isError === false);
    assert.match(c1.msg.result?.content?.[0]?.text ?? "", /已清除|没有可清除/);
    assert.match(c1.msg.result?.content?.[0]?.text ?? "", /nonexistent\.invalid/);
    // 幂等：再清一次仍成功
    const c2 = await s.call("tools/call", { name: "clear_sudo_cache", arguments: {} });
    assert.ok(c2.msg.result?.isError === false);
    // profile 参数与其他工具一致：未知档案走既有错误文案
    const bad = await s.call("tools/call", { name: "clear_sudo_cache", arguments: { profile: "staging" } });
    assert.match(bad.msg.result?.content?.[0]?.text ?? "", /未知主机档案「staging」/);
  } finally {
    stop(s);
  }
});

// 0.13.0 弹窗密码验证（whoami 探针）的可达路径守卫：测试套件绝不允许真弹 PowerShell 窗
// （startServer 统一置 ZCODE_REMOTE_PROMPT_DISABLED=1），弹窗路径本身由 lib 纯函数单测覆盖；
// 此处钉住禁用弹窗时的既有行为面不变——sudo 命令在不可达主机上不触发任何弹窗/验证逻辑，
// DNS 失败（ssh exit 255）按既有 exec 语义返回观测型负结果，文案不误报"密码错误"类验证提示。
test("sudo 命令：弹窗禁用时主机不可达走既有通道，错误文案不含密码/验证提示", async () => {
  const ws = freshWs("t-sudo-verify");
  const s = startServer(ws, { ZCODE_REMOTE_CONFIG: path.join(WORK, "t-sudo-verify.json") });
  try {
    await s.call("tools/call", { name: "set_config", arguments: { host: "nonexistent.invalid", root: "/tmp/p" } });
    const r = await s.call("tools/call", { name: "exec", arguments: { command: "sudo whoami" } });
    assert.ok(r.msg.result?.isError === true);
    const text = r.msg.result?.content?.[0]?.text ?? "";
    assert.match(text, /exit 255|Could not resolve hostname/);
    // 非认证分支：连接失败不得被误报为密码错误（重试提示只属于弹窗验证循环）
    assert.ok(!text.includes("密码错误"));
    assert.ok(!text.includes("验证未通过"));
  } finally {
    stop(s);
  }
});
