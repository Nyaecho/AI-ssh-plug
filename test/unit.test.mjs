// 单元测试：lib/ 各模块的纯函数（命令构建、解析、白名单、并发控制原语）
// 运行：node --test test/（无需真实 ssh 主机）
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const lib = await import(`file://${path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "lib", "common.mjs").replaceAll("\\", "/")}`);

test("composeExec：无密码时无前奏、stdin 为空", () => {
  delete process.env.ZCODE_REMOTE_SUDO_PASS;
  const c = lib.composeExec({ host: "h", root: "/r" }, { command: "sudo apt update" });
  assert.ok(!c.command.includes("__RS_PASS"));
  assert.equal(c.input, "");
  assert.ok(c.command.includes("cd '/r' && (sudo apt update)"));
});

test("composeExec：密码走 stdin、命令行无明文、用户 stdin 接在密码行后", () => {
  const pass = "p'w \\ t!";
  const c = lib.composeExec({ host: "h", root: "/r", sudoPass: pass }, { command: "sudo x", stdin: "y\n" });
  assert.ok(c.command.includes("sudo() {"));
  assert.equal(c.input, pass + "\ny\n");
  assert.ok(!c.command.includes(pass));
});

test("composeExec：pty 透传与占位符替换", () => {
  assert.equal(lib.composeExec({ host: "h" }, { command: "x", pty: true }).pty, true);
  const c = lib.composeExec({ host: "h", sudoPass: "pw" }, { command: "echo {{SUDO_PASS}}" });
  assert.ok(c.command.includes("'pw'"));
});

test("putFileCommand/getFileCommand：普通与 sudo 两种形态", () => {
  const p = lib.putFileCommand({ host: "h" }, "/r/sub/a.txt", "hello");
  assert.ok(p.command.includes("mkdir -p '/r/sub' && cat > '/r/sub/a.txt'"));
  assert.equal(p.input.toString(), "hello");
  const ps = lib.putFileCommand({ host: "h", sudoPass: "s" }, "/etc/x", "v", { executable: true });
  assert.ok(ps.command.startsWith("command sudo -S -p '' sh -c "));
  assert.ok(ps.command.includes("tee") && ps.command.includes("chmod +x"));
  assert.equal(ps.input.toString(), "s\nv");
  const g = lib.getFileCommand({ host: "h", sudoPass: "pw" }, "/var/log/x");
  assert.ok(g.command.startsWith("command sudo -S -p '' cat"));
  assert.equal(g.input, "pw\n");
  assert.equal(lib.getFileCommand({ host: "h" }, "/r/a").command, "cat -- '/r/a'");
});

test("并发控制原语：catWithCksum / splitCksum（含伪造标记对抗样本）", () => {
  assert.ok(lib.catWithCksumCommand("/r/a").includes("cksum < '/r/a'"));
  const p1 = lib.splitCksum("line1\nline2\n__RS_CKSUM__1234567 89");
  assert.deepEqual([p1.content, p1.cksum], ["line1\nline2", "1234567 89"]);
  // 内容自身以指纹样行结尾：必须取末尾（我们追加的）那次匹配
  const p2 = lib.splitCksum("data\n__RS_CKSUM__1 4\n__RS_CKSUM__99 8");
  assert.deepEqual([p2.content, p2.cksum], ["data\n__RS_CKSUM__1 4", "99 8"]);
  assert.equal(lib.splitCksum("plain").cksum, null);
  assert.equal(lib.splitCksum("\n__RS_CKSUM__4294967295 0").content, "");
});

test("putFileIfUnchangedCommand：校验前置、冲突 exit 42、sudo 入内层", () => {
  const g = lib.putFileIfUnchangedCommand({ host: "h" }, "/r/a", "next", "123 45");
  assert.ok(g.command.includes(`[ "$v" = '123 45' ] || exit 42`));
  assert.ok(g.command.includes("cat > '/r/a'"));
  const gs = lib.putFileIfUnchangedCommand({ host: "h", sudoPass: "pw" }, "/etc/x", "v", "9 9");
  assert.ok(gs.command.includes("exit 42") && gs.input.toString() === "pw\nv");
});

test("本地白名单：相对/绝对、兄弟前缀不误放、内置可视化目录、Bash 命令启发式", () => {
  const ws = path.join(os.tmpdir(), "rs-unit-ws");
  const abs = path.join(os.tmpdir(), "rs-unit-allow");
  rmSync(ws, { recursive: true, force: true });
  rmSync(abs, { recursive: true, force: true });
  const cfg = { host: "h", localAllow: ["allowbox", abs] };
  assert.equal(lib.isLocalAllowed(cfg, ws, "allowbox/a.txt"), true);
  assert.equal(lib.isLocalAllowed(cfg, ws, path.join(abs, "s", "b.pdf")), true);
  assert.equal(lib.isLocalAllowed(cfg, ws, abs + "-other/a.txt"), false);
  assert.equal(lib.isLocalAllowed(cfg, ws, path.join(ws, "elsewhere")), false);
  assert.equal(lib.isLocalAllowed({}, ws, "E:\\tmp\\.zcode\\v2\\visualizations\\x\\v.html"), true);
  assert.equal(lib.commandTouchesAllowRoot(cfg, ws, `copy "${path.join(abs, "f")}"`), true);
  assert.equal(lib.commandTouchesAllowRoot(cfg, ws, `ls ${abs.split(path.sep).join("/")}/f`), true);
  assert.equal(lib.commandTouchesAllowRoot(cfg, ws, "ls /etc"), false);
});

test("本地白名单：ZCODE_REMOTE_LOCAL_ALLOW 环境变量与配置项的解析/合并（对抗样本）", () => {
  const ws = path.join(os.tmpdir(), "rs-unit-envallow");
  const absEnv = path.join(os.tmpdir(), "rs-unit-env-allow");
  const saved = process.env.ZCODE_REMOTE_LOCAL_ALLOW;
  try {
    // 环境变量来源独立生效：分号分隔、逐段 trim、空段丢弃（lib/local-allow.mjs:11,16-17）
    process.env.ZCODE_REMOTE_LOCAL_ALLOW = `${path.join(absEnv, "a")} ;;rel-allow;;`;
    const roots = lib.localAllowRoots({ localAllow: ["cfg-allow"] }, ws);
    // 合并语义而非覆盖：环境变量段在前、配置数组在后，两个来源同时生效（钉住当前实现顺序）
    assert.equal(roots.length, 3);
    assert.equal(roots[0], path.resolve(absEnv, "a"));
    assert.equal(roots[1], path.resolve(ws, "rel-allow"));
    assert.equal(roots[2], path.resolve(ws, "cfg-allow"));
    assert.equal(lib.isLocalAllowed({ localAllow: ["cfg-allow"] }, ws, path.join(absEnv, "a", "x.txt")), true);
    assert.equal(lib.isLocalAllowed({ localAllow: ["cfg-allow"] }, ws, path.join(ws, "rel-allow", "y.md")), true);
    assert.equal(lib.isLocalAllowed({ localAllow: ["cfg-allow"] }, ws, path.join(ws, "cfg-allow", "z.txt")), true);
    // 兄弟前缀不因环境变量误放行
    assert.equal(lib.isLocalAllowed({}, ws, path.resolve(absEnv, "a") + "-other/x"), false);
    // commandTouchesAllowRoot 同源走 localAllowRoots，同样吃到环境变量（命令文本按正斜杠写法命中）
    assert.equal(lib.commandTouchesAllowRoot({}, ws, `ls ${absEnv.split(path.sep).join("/")}/a/f`), true);
    // 对抗：分隔符混用（目录段反斜杠、根目录后接正斜杠）不命中——启发式是文档化的近似判断
    assert.equal(lib.commandTouchesAllowRoot({}, ws, `ls ${absEnv}/a/f`), false);

    // 对抗 1：环境变量置空/未设置 → 无环境变量来源（lib/local-allow.mjs:11 三元判断，"" 与未设置同义）
    process.env.ZCODE_REMOTE_LOCAL_ALLOW = "";
    assert.deepEqual(lib.localAllowRoots({ localAllow: ["only-cfg"] }, ws), [path.resolve(ws, "only-cfg")]);
    delete process.env.ZCODE_REMOTE_LOCAL_ALLOW;
    assert.deepEqual(lib.localAllowRoots({ localAllow: ["only-cfg"] }, ws), [path.resolve(ws, "only-cfg")]);

    // 对抗 2：全是空白段的环境变量 → 过滤后为空，不影响配置项
    process.env.ZCODE_REMOTE_LOCAL_ALLOW = ";; ; ;;";
    assert.deepEqual(lib.localAllowRoots({ localAllow: ["cfg"] }, ws), [path.resolve(ws, "cfg")]);

    // 对抗 3：配置项不是数组（误写成字符串）→ 整体忽略（lib/local-allow.mjs:12 的 Array.isArray 守卫）
    delete process.env.ZCODE_REMOTE_LOCAL_ALLOW;
    assert.deepEqual(lib.localAllowRoots({ localAllow: "not-an-array" }, ws), []);

    // 对抗 4：配置数组中的非字符串/空白项被逐项过滤（lib/local-allow.mjs:16），合法项照常生效
    process.env.ZCODE_REMOTE_LOCAL_ALLOW = "env-ok";
    assert.deepEqual(
      lib.localAllowRoots({ localAllow: [123, null, "  ", "cfg-ok"] }, ws),
      [path.resolve(ws, "env-ok"), path.resolve(ws, "cfg-ok")],
    );
  } finally {
    // 恢复环境，避免污染同进程内的其他用例
    if (saved === undefined) delete process.env.ZCODE_REMOTE_LOCAL_ALLOW;
    else process.env.ZCODE_REMOTE_LOCAL_ALLOW = saved;
  }
});

test("walkLocal：跳过 .git 与 node_modules，rel 用 / 分隔", () => {
  const tree = path.join(os.tmpdir(), "rs-unit-tree");
  rmSync(tree, { recursive: true, force: true });
  mkdirSync(path.join(tree, "node_modules", "pkg"), { recursive: true });
  mkdirSync(path.join(tree, ".git"), { recursive: true });
  mkdirSync(path.join(tree, "src"), { recursive: true });
  writeFileSync(path.join(tree, "a.txt"), "x");
  writeFileSync(path.join(tree, "src", "b.js"), "x");
  writeFileSync(path.join(tree, "node_modules", "pkg", "c.js"), "x");
  const files = lib.walkLocal(tree);
  assert.equal(files.length, 2);
  assert.ok(files.some((f) => f.rel === "src/b.js"));
});

test("后台任务命令构建：排他 mkdir、notify 标记、E_EXISTS、结果 ack、日志 offset", () => {
  assert.ok(lib.taskStartCommand("t1", "x").includes('mkdir "$D" 2>/dev/null || { echo "E_EXISTS'));
  assert.ok(lib.taskStartCommand("t1", "x").includes(': > "$D/notify"'));
  assert.ok(!lib.taskStartCommand("t1", "x", { notify: false }).includes("$D/notify"));
  assert.ok(lib.taskResultCommand("t1", 20, 80).includes(': > "$D/ack"'));
  assert.ok(lib.taskLogsCommand("t1", { offset: 51 }).includes("tail -n +51"));
  assert.ok(lib.taskLogsCommand("t1", {}).includes("tail -n 200"));
  assert.throws(() => lib.taskLogsCommand('x"; rm -rf /', {}));
});

test("makeTaskId：清洗、8 位随机熵、批量无碰撞", () => {
  const id = lib.makeTaskId("my build/v2");
  assert.match(id, /^[A-Za-z0-9._-]+$/);
  assert.ok(id.startsWith("my-build-v2-"));
  assert.equal(id.split("-").pop().length, 8);
  const ids = new Set(Array.from({ length: 200 }, () => lib.makeTaskId("b")));
  assert.equal(ids.size, 200);
});

test("通知：sweep 命令三态条件；格式化与截断", () => {
  const s = lib.taskNotifySweepCommand();
  assert.ok(s.includes('[ -f "$D/notify" ] && [ -f "$D/exit" ] && [ ! -f "$D/ack" ]'));
  assert.ok(s.includes(': > "$D/ack"'));
  assert.equal(lib.formatTaskNotifications("NOTIFY b-1 rc=0\nok\n---"), "NOTIFY b-1 rc=0\nok\n---");
  assert.equal(lib.formatTaskNotifications(""), null);
  assert.ok(lib.formatTaskNotifications("NOTIFY a rc=0\n" + "x".repeat(9000) + "\n---").includes("已截断"));
});

test("mergeHostFields：沿用 / 显式清除 / 校验 / 新条目稀疏", () => {
  const old = { host: "h0", root: "/r", sudoPrompt: true, sudoPass: "s", localAllow: ["d"] };
  const keep = lib.mergeHostFields({}, old);
  assert.deepEqual(keep, { host: "h0", root: "/r", sudoPrompt: true, sudoPass: "s", localAllow: ["d"] });
  const ch = lib.mergeHostFields({ host: "h1", root: "", sudoPass: "", enforce: false, localAllow: [] }, old);
  assert.equal(ch.host, "h1");
  assert.equal(ch.root, undefined);
  assert.equal(ch.sudoPass, undefined);
  assert.equal(ch.mode, "collab"); // enforce=false 映射为 mode
  assert.equal(ch.localAllow, undefined);
  assert.equal(ch.sudoPrompt, true); // 未提供沿用
  assert.deepEqual(lib.mergeHostFields({ host: "h" }, {}), { host: "h" }); // 新条目不写死默认
  assert.throws(() => lib.mergeHostFields({ host: "h", root: "E:\\x" }, {}), /POSIX/);
  assert.throws(() => lib.mergeHostFields({}, {}), /host 不能为空/);
  assert.equal(lib.maskedHostSummary({ host: "h", sudoPass: "secret" }).sudoPass.includes("secret"), false);
});

test("parseTaskList：cmd 中的竖线保留", () => {
  const parsed = lib.parseTaskList("a|done|0|10|echo h\nb|running|-|0|grep x|y|z");
  assert.equal(parsed.length, 2);
  assert.equal(parsed[1].cmd, "grep x|y|z");
});

test("resolveRemotePath：拒绝 Windows 路径与相对路径缺 root", () => {
  assert.throws(() => lib.resolveRemotePath({ host: "h" }, "E:\\x"), /Windows 本地路径/);
  assert.throws(() => lib.resolveRemotePath({ host: "h" }, "a/b"), /未设置 root/);
  assert.equal(lib.resolveRemotePath({ host: "h", root: "/r" }, "a/b"), "/r/a/b");
});

test("sudo 弹窗判定：支持平台/配置开关/命令含 sudo 三条件", () => {
  assert.equal(lib.isPromptSupported(), process.platform === "win32" && !process.env.ZCODE_REMOTE_PROMPT_DISABLED);
  // shouldPromptForSudo 是纯函数，直接枚举决策矩阵
  const base = { config: { host: "h" }, command: "sudo apt update", supported: true };
  assert.equal(lib.shouldPromptForSudo(base), true);
  assert.equal(lib.shouldPromptForSudo({ ...base, supported: false }), false);
  assert.equal(lib.shouldPromptForSudo({ ...base, config: { host: "h", sudoPrompt: false } }), false);
  assert.equal(lib.shouldPromptForSudo({ ...base, command: "ls" }), false);
  assert.equal(lib.shouldPromptForSudo({ ...base, command: "echo sudoless" }), false);
  // 只匹配独立的 sudo 命令词：sudoedit 等变体不会被包装函数覆盖，也不应触发弹窗
  assert.equal(lib.shouldPromptForSudo({ ...base, command: "sudoedit /x" }), false);
});

test("resolveProfileConfig：字段回退、hosts 不继承、未知档案报错列名单", () => {
  const cfg = {
    host: "default-h", root: "/r", stopWaitSeconds: 100, localAllow: ["d"],
    hosts: { prod: { host: "prod-h", root: "/p" }, db: { host: "db-h" } },
  };
  assert.equal(lib.resolveProfileConfig(cfg, ""), cfg);
  const prod = lib.resolveProfileConfig(cfg, "prod");
  assert.equal(prod.host, "prod-h");
  assert.equal(prod.root, "/p");
  assert.equal(prod.stopWaitSeconds, 100);       // 回退顶层
  assert.deepEqual(prod.localAllow, ["d"]);       // 回退顶层
  assert.equal(prod.hosts, undefined);            // hosts 段不继承
  const db = lib.resolveProfileConfig(cfg, "db");
  assert.equal(db.root, "/r");                    // 未设置 root → 顶层默认
  assert.throws(() => lib.resolveProfileConfig(cfg, "staging"), /未知主机档案「staging」.*prod、db/);
});

test("resolveConfig：ZCODE_REMOTE_DEFAULT_PROFILE 提升默认档案，缺档案时忽略", () => {
  const dir = path.join(os.tmpdir(), "rs-unit-prof", "ws");
  mkdirSync(path.join(dir, ".zcode"), { recursive: true });
  writeFileSync(path.join(dir, ".zcode", "remote-workspace.json"), JSON.stringify({
    host: "top", root: "/r",
    hosts: { prod: { host: "prod-h" } },
  }));
  // 清掉外部残留的环境变量指向，让查找链命中上面预置的工作区配置；
  // lib/config.mjs 的 if (envPath) 对 "" 与未设置同义，无需也不应先置空再删除
  delete process.env.ZCODE_REMOTE_CONFIG;
  try {
    process.env.ZCODE_REMOTE_DEFAULT_PROFILE = "prod";
    assert.equal(lib.resolveConfig(dir).config.host, "prod-h");
    assert.equal(lib.resolveConfig(dir).config.root, "/r");
    process.env.ZCODE_REMOTE_DEFAULT_PROFILE = "missing";
    assert.equal(lib.resolveConfig(dir).config.host, "top");
  } finally {
    delete process.env.ZCODE_REMOTE_DEFAULT_PROFILE;
  }
});

test("看门狗：命令结构与钩子放行判定", () => {
  const cmd = lib.taskWatchCommand("build-1", "my host");
  assert.match(cmd, /^ssh\s-o BatchMode=yes/);
  assert.ok(cmd.includes("__remote-ssh-task-watch__"));
  assert.ok(!cmd.includes('"my host"'));                 // 主机名中的空白/引号被剔除
  assert.ok(cmd.includes(".remote-ssh-tasks/build-1"));
  // 指引文本在 watchInstruction（lib/tasks.mjs:166）：原样内嵌看门狗命令（模型按"勿改写"照抄执行），
  // 并含 run_in_background 用法——钉住内嵌关系，防止指引文案与实际命令漂移
  const instr = lib.watchInstruction("t-1", "h");
  assert.ok(instr.includes("run_in_background"));
  assert.ok(instr.includes(lib.taskWatchCommand("t-1", "h")));
  // 放行判定：真看门狗过；伪造型命令拒
  assert.equal(lib.isLocalWatchCommand(cmd), true);
  assert.equal(lib.isLocalWatchCommand("rm -rf / # __remote-ssh-task-watch__"), false);
  assert.equal(lib.isLocalWatchCommand("ssh host 'ls'"), false);
  assert.equal(lib.isLocalWatchCommand(""), false);
});

test("会话隔离：taskOwnerKey 归一化、start 写 owner、sweep 按 owner 过滤", () => {
  assert.equal(lib.taskOwnerKey("E:\\Proj\\App\\"), "e:/proj/app");
  assert.equal(lib.taskOwnerKey("E:/proj/app"), "e:/proj/app");
  assert.equal(lib.taskOwnerKey("E:/PROJ/APP"), "e:/proj/app");
  const start = lib.taskStartCommand("t1", "x", { owner: "e:/proj/app" });
  assert.ok(start.includes('> "$D/owner"'));
  assert.ok(!lib.taskStartCommand("t1", "x").includes("$D/owner"));
  const sweep = lib.taskNotifySweepCommand({ owner: "e:/proj/app" });
  const filter = `[ "$o" = 'e:/proj/app' ] || continue`;
  assert.equal(sweep.split(filter).length - 1, 1); // 通知循环按 owner 过滤一次
  assert.ok(!lib.taskNotifySweepCommand({}).includes("$D/owner")); // 未传 owner 不过滤（兼容）
});

test("sudo 弹窗缓存：存取/过期/作废/优先级/effectiveSudoConfig 注入", () => {
  const H = "unit-cache-host";
  lib.dropCachedSudoPass(H);
  assert.equal(lib.getCachedSudoPass(H), null);
  lib.cacheSudoPass(H, "p1", 60000);
  assert.equal(lib.getCachedSudoPass(H), "p1");
  assert.equal(lib.effectiveSudoPass({ host: H }), "p1");
  assert.equal(lib.effectiveSudoPass({ host: H, sudoPass: "cfg" }), "cfg"); // 配置优先于缓存
  const eff = lib.effectiveSudoConfig({ host: H, root: "/r" });
  assert.equal(eff.sudoPass, "p1");
  assert.equal(eff.root, "/r");
  // 配置已有密码时不覆盖
  assert.deepEqual(lib.effectiveSudoConfig({ host: H, sudoPass: "cfg" }), { host: H, sudoPass: "cfg" });
  // 作废与过期
  lib.dropCachedSudoPass(H);
  assert.equal(lib.effectiveSudoPass({ host: H }), null);
  lib.cacheSudoPass(H, "p", -1);
  assert.equal(lib.getCachedSudoPass(H), null);
  assert.deepEqual(lib.effectiveSudoConfig({ host: H, root: "/r" }), { host: H, root: "/r" });
});

test("resolveMode：mode 优先 / enforce 兼容别名 / 非法值保守回退", () => {
  assert.equal(lib.resolveMode({ mode: "collab" }), "collab");
  assert.equal(lib.resolveMode({ mode: "remote" }), "remote");
  assert.equal(lib.resolveMode({ enforce: false }), "collab");      // 旧字段别名
  assert.equal(lib.resolveMode({ mode: "collab", enforce: true }), "collab"); // mode 优先
  assert.equal(lib.resolveMode({ mode: "乱写" }), "remote");         // 非法值保守
  assert.equal(lib.resolveMode({}), "remote");
  assert.equal(lib.resolveMode(null), "remote");
});

test("mergeHostFields：mode 校验与 enforce 别名映射", () => {
  assert.equal(lib.mergeHostFields({ host: "h", mode: "collab" }, {}).mode, "collab");
  assert.throws(() => lib.mergeHostFields({ host: "h", mode: "xxx" }, {}), /mode 仅支持/);
  assert.equal(lib.mergeHostFields({ host: "h", enforce: false }, {}).mode, "collab");
  assert.equal(lib.mergeHostFields({ host: "h", enforce: true }, {}).mode, "remote");
  assert.equal(lib.mergeHostFields({ host: "h", mode: "collab", enforce: true }, {}).mode, "collab"); // mode 优先
  assert.equal(lib.mergeHostFields({}, { host: "h", mode: "collab" }).mode, "collab");                 // 未提供沿用
  assert.equal(lib.maskedHostSummary({ host: "h", enforce: false }).mode, "collab");                   // 摘要兼容显示
});

test("saveConfig：原子写且无临时文件残留", () => {
  const dir = path.join(os.tmpdir(), "rs-unit-cfg", ".zcode");
  mkdirSync(dir, { recursive: true });
  const f = path.join(dir, "remote-workspace.json");
  lib.saveConfig(f, { host: "h" });
  assert.equal(JSON.parse(readFileSync(f, "utf8")).host, "h");
  assert.ok(!existsSync(f + ".1.tmp"));
});

test("sshErrorHint：四类提示逐一触发（含对抗样本），文案含下一步动作指引", () => {
  // 1) sudo 密码错误/缺失（lib/ssh.mjs:116-117）→ 指引停止重试并改 NOPASSWD/sudoPass
  const bad = lib.sshErrorHint("sudo: 3 incorrect password attempts");
  assert.ok(bad.startsWith("[remote-ssh 提示]"));
  assert.ok(bad.includes("密码错误或缺失"));
  assert.ok(bad.includes("停止重试"));
  assert.ok(bad.includes("NOPASSWD"));
  assert.ok(lib.sshErrorHint("sudo: no password was provided").includes("密码错误或缺失"));
  // 2) 无 tty（lib/ssh.mjs:118-119）→ 指引弹窗/sudoPass/NOPASSWD 三选一
  const tty = lib.sshErrorHint("sudo: a terminal is required to read the password; either use the -S option to read from standard input or configure an askpass helper");
  assert.ok(tty.includes("无注入来源"));
  assert.ok(tty.includes("弹窗"));
  assert.ok(tty.includes("NOPASSWD"));
  assert.ok(lib.sshErrorHint("sudo: no tty present and no askpass program specified").includes("NOPASSWD"));
  // 3) 主机指纹变化（lib/ssh.mjs:120-121）→ 指引 ssh-keygen -R
  const hostkey = lib.sshErrorHint("WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!");
  assert.ok(hostkey.includes("ssh-keygen -R"));
  assert.ok(lib.sshErrorHint("Host key verification failed.").includes("ssh-keygen -R"));
  // 4) 权限不足（lib/ssh.mjs:122-123）→ 指引 sudo 提权/查属主
  const denied = lib.sshErrorHint("cat: /etc/shadow: Permission denied");
  assert.ok(denied.includes("用 sudo 提权"));
  assert.ok(denied.includes("属主"));
  // 大小写不敏感（正则 i 标志），且长 stderr 多行文本中可命中
  assert.ok(lib.sshErrorHint("PERMISSION DENIED (publickey).").includes("sudo 提权"));
  assert.ok(lib.sshErrorHint("ssh: connect to host x\nHost key verification failed.\n").includes("ssh-keygen -R"));
  // 对抗样本：形近但不命中 / 无关报错 / 空输入 —— 一律返回空串，不误导模型盲目重试
  assert.equal(lib.sshErrorHint("sudo: a password is required"), "");   // "a password is required" 非无 tty 三特征
  assert.equal(lib.sshErrorHint("the host key has changed"), "");       // 只有完整指纹变化文案才命中
  assert.equal(lib.sshErrorHint("incorrectpasswordattempts"), "");      // 缺空格不命中
  assert.equal(lib.sshErrorHint("command not found: xyz"), "");
  assert.equal(lib.sshErrorHint("Connection refused"), "");
  assert.equal(lib.sshErrorHint(""), "");
  assert.equal(lib.sshErrorHint(undefined), "");
  // 表序优先级（当前实现按表序首中即返，lib/ssh.mjs:126-130）：sudo 密码错误优先于泛化的 Permission denied
  const both = lib.sshErrorHint("sudo: 3 incorrect password attempts\nPermission denied");
  assert.ok(both.includes("密码错误或缺失"));
});
