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

test("isTaskIdConflict：换 id 重试判定对抗矩阵（仅排他 mkdir 撞 id 才重试，其余一律停）", () => {
  // 决策语义：true=撞 id 该换名重试（server 循环据此继续，3 次上限在消费端 mcp-server）；
  // false=照常 break 上抛。判定=ssh 已执行(未 failed) && 退出码非 0 && 输出含哨兵——
  // 与 mcp-server 原 break 条件 `r.failed || r.code === 0 || !(r.stdout + r.stderr).includes(MARK)` 取反逐字等价。
  // 重试：哨兵在 stdout 侧（taskStartCommand 撞 id 的真实回显形态）
  assert.equal(lib.isTaskIdConflict({ failed: false, code: 1, stdout: "E_EXISTS 任务 id 冲突", stderr: "" }), true);
  // 重试：哨兵在 stderr 侧（实现合并 stdout+stderr 检索，两端各测）
  assert.equal(lib.isTaskIdConflict({ failed: false, code: 1, stdout: "", stderr: "E_EXISTS 任务 id 冲突" }), true);
  // 重试：哨兵夹在多行杂讯中（真实 ssh 输出可能混入 motd/告警）
  assert.equal(lib.isTaskIdConflict({ failed: false, code: 1, stdout: "Warning: motd\n", stderr: "E_EXISTS 任务 id 冲突\n" }), true);
  // 停：非冲突失败（退出码非 0 但无哨兵）——基础设施/权限故障不该触发换名重试
  assert.equal(lib.isTaskIdConflict({ failed: false, code: 1, stdout: "mkdir: cannot create", stderr: "Permission denied" }), false);
  // 停：code===0（启动成功）——即使用户命令回显了哨兵字样也不得重试（防伪造哨兵造成死循环）
  assert.equal(lib.isTaskIdConflict({ failed: false, code: 0, stdout: "echo E_EXISTS; echo started", stderr: "" }), false);
  // 停：r.failed=true（ssh 本身失败/超时）——即使 stderr 含哨兵（超时时远端状态未知，重试无判据）
  assert.equal(lib.isTaskIdConflict({ failed: true, code: -1, stdout: "", stderr: "E_EXISTS 任务 id 冲突" }), false);
  // 停：空输出/缺字段/非对象对抗——一律不重试，走正常失败上抛路径（不抛 TypeError）
  assert.equal(lib.isTaskIdConflict({ failed: false, code: 1, stdout: "", stderr: "" }), false);
  assert.equal(lib.isTaskIdConflict({ failed: false, code: 1 }), false);
  assert.equal(lib.isTaskIdConflict({}), false);
  assert.equal(lib.isTaskIdConflict(undefined), false);
  assert.equal(lib.isTaskIdConflict(null), false);
  // 两端同源：判定与 taskStartCommand 产物引用同一哨兵常量（协议值，改任一侧必核对另一侧）
  assert.ok(lib.taskStartCommand("t1", "x").includes("E_EXISTS 任务 id 冲突"));
  assert.equal(lib.TASK_ID_CONFLICT_MARK, "E_EXISTS");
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

// ---------- 棒3 下沉构建器/解析器（原 mcp-server 内联逻辑，期望值即原内联产物，逐字钉住） ----------

test("readTextCommand：无分页 cat、offset/limit 分页、边界钳制与引号转义", () => {
  // 无分页（含显式 undefined 键）等价 cat——read 工具的既有产物，被截断提示行数统计消费
  assert.equal(lib.readTextCommand("/r/a.txt"), "cat -- '/r/a.txt'");
  assert.equal(lib.readTextCommand("/r/a.txt", {}), "cat -- '/r/a.txt'");
  assert.equal(lib.readTextCommand("/r/a.txt", { offset: undefined, limit: undefined }), "cat -- '/r/a.txt'");
  // 分页：limit 单独给时 offset 缺省归 1（Math.max(1, Math.floor(offset ?? 1)) 的钳制语义）
  assert.equal(lib.readTextCommand("/r/a.txt", { offset: 5 }), "tail -n +5 -- '/r/a.txt'");
  assert.equal(lib.readTextCommand("/r/a.txt", { limit: 10 }), "tail -n +1 -- '/r/a.txt' | head -n 10");
  assert.equal(lib.readTextCommand("/r/a.txt", { offset: 3, limit: 5 }), "tail -n +3 -- '/r/a.txt' | head -n 5");
  // 边界：0/负数钳到 1、小数向下取整——拼进命令字符串的数值必须可逐字推理
  assert.equal(lib.readTextCommand("/r/a", { offset: 0 }), "tail -n +1 -- '/r/a'");
  assert.equal(lib.readTextCommand("/r/a", { offset: -3, limit: 0 }), "tail -n +1 -- '/r/a' | head -n 1");
  assert.equal(lib.readTextCommand("/r/a", { offset: 2.9, limit: 7.7 }), "tail -n +2 -- '/r/a' | head -n 7");
  // 对抗：文件名含单引号，shQuote 的 '\'' 转义必须原样进产物
  assert.equal(lib.readTextCommand("/r/it's.txt", { offset: 1 }), "tail -n +1 -- '/r/it'\\''s.txt'");
});

test("grepCommand：rg 优先/grep 回退双分支、include 注入与注入对抗", () => {
  // rg 分支全串钉住：include 走 -g、else 分支走 --include、两分支各带 || [ $? -eq 1 ]（把"无匹配"洗成成功）
  assert.equal(
    lib.grepCommand("foo", "/r", "*.ts"),
    "if command -v rg >/dev/null 2>&1; then " +
      "rg --no-ignore --hidden -n --no-heading --color never -g '!node_modules/**' -g '!.git/**' -g '*.ts' -e 'foo' '/r' || [ $? -eq 1 ]; " +
      "else " +
      "grep -rnE --color=never --include='*.ts' -e 'foo' '/r' || [ $? -eq 1 ]; fi",
  );
  // include 缺省（undefined/null/空串同义）：两个过滤段整体缺席，base "." 照常经 shQuote
  assert.equal(
    lib.grepCommand("foo", ".", undefined),
    "if command -v rg >/dev/null 2>&1; then " +
      "rg --no-ignore --hidden -n --no-heading --color never -g '!node_modules/**' -g '!.git/**' -e 'foo' '.' || [ $? -eq 1 ]; " +
      "else " +
      "grep -rnE --color=never -e 'foo' '.' || [ $? -eq 1 ]; fi",
  );
  // 对抗：pattern 含单引号+分号（注入尝试）——经 shQuote 整体转义，剪枝段不因 include 缺席而丢失
  const inj = lib.grepCommand("a'b;c", "/r x", "");
  assert.ok(inj.includes("-e 'a'\\''b;c' '/r x'"), "注入样本必须整体经 shQuote 转义");
  assert.ok(inj.includes("-g '!node_modules/**' -g '!.git/**'"), "固定剪枝段不受 include 影响");
  assert.ok(!inj.includes("--include="), "include 为空串不得产生过滤段");
  // 对抗：空 pattern 合法（rg/grep 接受空模式），-e '' 原样透传不崩溃
  assert.ok(lib.grepCommand("", "/r", null).includes("-e '' '/r'"));
});

test("parseGlobMatches：前缀剥离、glob 过滤、排序稳定与畸形输出对抗", () => {
  // 绝对 base：剥前缀；**/ 跨层级；空行剔除；字典序稳定输出
  assert.deepEqual(lib.parseGlobMatches("/r/a.ts\n/r/b/c.ts\n/r/x.ts\n", "**/*.ts", "/r"), ["a.ts", "b/c.ts", "x.ts"]);
  // base="."：改剥 "./" 前缀
  assert.deepEqual(lib.parseGlobMatches("./a.ts\n./b/c.ts\n", "**/*.ts", "."), ["a.ts", "b/c.ts"]);
  // 过滤：*.ts 不匹配子目录（globToRegex 的 [^/]* 语义）
  assert.deepEqual(lib.parseGlobMatches("./a.ts\n./b/c.ts\n", "*.ts", "."), ["a.ts"]);
  // ? 匹配单字符但不含 /："a/c" 不被 a?c 命中
  assert.deepEqual(lib.parseGlobMatches("/r/abc\n/r/a/c\n", "a?c", "/r"), ["abc"]);
  // 畸形/空输入：空串与纯空行 → 空数组，不抛错
  assert.deepEqual(lib.parseGlobMatches("", "**/*.ts", "/r"), []);
  assert.deepEqual(lib.parseGlobMatches("\n\n\n", "*.ts", "/r"), []);
  // base 尾随斜杠折叠：/r// 与 /r/ 同剥（replace(/\/+$/,"") 后补一个 /）
  assert.deepEqual(lib.parseGlobMatches("/r/a.ts", "*.ts", "/r//"), ["a.ts"]);
  // 对抗：.git/node_modules 不在解析端二次剪枝——剪枝是 findFilesCommand 的远程职责，两端职责不重复
  assert.deepEqual(lib.parseGlobMatches("/r/node_modules/x.ts\n/r/.git/y.ts\n", "**/*.ts", "/r"), [".git/y.ts", "node_modules/x.ts"]);
});

test("statusProbeCommand/parseStatusWarnings：探针两端同源、config 变体与缺字段对抗", () => {
  // root 已配置：附 root 存在性探测段（全串钉住，产物与 parseStatusWarnings 的解析约定同源）
  assert.equal(
    lib.statusProbeCommand({ host: "h", root: "/r" }),
    "echo __OK__ && pwd && uname -sm && (command -v rg >/dev/null 2>&1 && echo rg:yes || echo rg:no)" +
      " && ([ -d '/r' ] && echo root:ok || echo root:MISSING)" +
      " && printf 'login-shell:' && (ps -p $$ -o comm= 2>/dev/null || echo unknown)",
  );
  // root 未配置/空串：root 探测段整体缺席
  assert.equal(
    lib.statusProbeCommand({ host: "h" }),
    "echo __OK__ && pwd && uname -sm && (command -v rg >/dev/null 2>&1 && echo rg:yes || echo rg:no)" +
      " && printf 'login-shell:' && (ps -p $$ -o comm= 2>/dev/null || echo unknown)",
  );
  assert.ok(!lib.statusProbeCommand({ host: "h", root: "" }).includes("root:"));
  // 对抗：root 含单引号经 shQuote 转义
  assert.ok(lib.statusProbeCommand({ host: "h", root: "/r o't" }).includes("[ -d '/r o'\\''t' ]"));
  // 解析端：root:MISSING 与非 POSIX shell 双警告齐发（警告文案逐字钉住——是 agent 的下一步指引）
  assert.deepEqual(
    lib.parseStatusWarnings({ host: "h", root: "/r" }, "echo __OK__\n/home/me\nLinux x86_64\nrg:yes\nroot:MISSING\nlogin-shell:fish"),
    [
      "root 目录 /r 在远程不存在，exec 的 cd 会失败——请用 set_config 修正 root",
      "远程登录 shell 是 fish（非 POSIX）。本插件假定 POSIX shell，功能可能全部异常——建议把该用户登录 shell 改为 bash/sh",
    ],
  );
  // 对抗：探针输出为空/缺 login-shell 字段/zsh 正常——零误报
  assert.deepEqual(lib.parseStatusWarnings({ host: "h", root: "/r" }, ""), []);
  assert.deepEqual(lib.parseStatusWarnings({ host: "h", root: "/r" }, "echo __OK__\nlogin-shell:zsh\nroot:ok"), []);
  // 对抗：root 未配置时，即使输出带 root:MISSING 哨兵也不误报（该哨兵只会在配了 root 的探针里出现）
  assert.deepEqual(lib.parseStatusWarnings({ host: "h" }, "root:MISSING\nlogin-shell:bash"), []);
  // 非 POSIX 家族大小写不敏感命中（csh/tcsh/nu 变体）
  assert.equal(lib.parseStatusWarnings({ host: "h" }, "login-shell:NU").length, 1);
  assert.equal(lib.parseStatusWarnings({ host: "h" }, "login-shell:TCSH").length, 1);
});

test("applyEditReplacement：首处/全替换、$ 模式语义、唯一性与空 old_string 对抗", () => {
  // 单处替换：count=1 与产物
  assert.deepEqual(lib.applyEditReplacement("hello world", "world", "there", { file: "/r/f" }), { count: 1, next: "hello there" });
  // 多处且未 replace_all：整条报错文案钉住（是给 agent 的下一步动作：加长 old_string 或 replace_all）
  assert.throws(
    () => lib.applyEditReplacement("aXbXc", "X", "Y", { file: "/r/f" }),
    (e) => e.message === "old_string 在 /r/f 中出现 2 处，不唯一。请提供更长、唯一的 old_string，或设 replace_all: true",
  );
  // replace_all：全部替换且 count 为总次数
  assert.deepEqual(lib.applyEditReplacement("aXbXcX", "X", "Y", { replaceAll: true, file: "/r/f" }), { count: 3, next: "aYbYcY" });
  // 未找到：整条报错文案钉住（指引先 read）
  assert.throws(
    () => lib.applyEditReplacement("abc", "nope", "Y", { file: "/r/f" }),
    (e) => e.message === "old_string 在 /r/f 中未找到。请先用 read 查看精确内容（注意空白与缩进）",
  );
  // replace 路径保留 String.replace 的 $ 模式语义（$&=整个匹配、$`=匹配前文）——原内联实现的行为面
  assert.deepEqual(lib.applyEditReplacement("abc", "b", "[$&|$`]", { file: "/r/f" }), { count: 1, next: "a[b|a]c" });
  // replace_all 走 split/join：$ 模式不展开——两条代码路径语义不同，钉住差异防"顺手统一"
  assert.deepEqual(lib.applyEditReplacement("abc", "b", "[$&]", { replaceAll: true, file: "/r/f" }), { count: 1, next: "a[$&]c" });
  // 对抗：old_string 为空串不崩溃——split 空切分计 1 处、replace 在串首插入（原行为透传）
  assert.deepEqual(lib.applyEditReplacement("ab", "", "X", { file: "/r/f" }), { count: 1, next: "Xab" });
  assert.deepEqual(lib.applyEditReplacement("ab", "", "X", { replaceAll: true, file: "/r/f" }), { count: 1, next: "aXb" });
});

// ---------- 棒7（0.13.0）：sudo 弹窗密码验证（whoami 探针） ----------

test("sudoVerifyCommand：探针复用 SUDO_RUN 形态、LC_ALL=C locale 免疫、密码走 stdin 不进命令行", () => {
  // 产物全串钉住：子 shell 内 LC_ALL=C（sudo 报错恒为英文，isSudoAuthFailure 分类与远程 locale
  // 无关——0.14.0 清偿"非英语 locale 局限"）+ -S（stdin 读密码）+ -p ''（静默提示符）与
  // composeExec 前奏/文件原语同源；子 shell 退出码原样传播（POSIX sh/bash/dash 已本地验证）
  assert.equal(lib.sudoVerifyCommand(), "( export LC_ALL=C; command sudo -S -p '' whoami )");
  assert.equal(lib.sudoVerifyCommand(), `( export LC_ALL=C; ${lib.SUDO_RUN} whoami )`);
  // 安全不变量 1：构建器无任何参数入口——产物中不存在密码占位符/拼接点（密码只经 stdin 首行）
  assert.ok(!lib.sudoVerifyCommand().includes("{{SUDO_PASS}}"));
  assert.ok(!lib.sudoVerifyCommand().includes("sudoPass"));
  // locale 免疫产物形态：LC_ALL=C 在场且包住 sudo（无动态值、无引号转义歧义）
  assert.ok(lib.sudoVerifyCommand().startsWith("( export LC_ALL=C;"));
  assert.ok(lib.sudoVerifyCommand().endsWith(")"));
});

test("isSudoAuthFailure：认证失败正则族对抗矩阵（单复数 attempt、PAM 措辞、非认证错误、空值）", () => {
  // 命中：sudo 多次/单次错误尝试——1 次输错（stdin 只供一行密码）的真实输出是单数 attempt
  // （0.13.0 补的形态：旧判定漏单数导致缓存密码错误时不作废、不重弹）
  assert.equal(lib.isSudoAuthFailure("sudo: 3 incorrect password attempts"), true);
  assert.equal(lib.isSudoAuthFailure("sudo: 1 incorrect password attempt"), true);
  assert.equal(lib.isSudoAuthFailure("sudo: no password was provided"), true);
  assert.equal(lib.isSudoAuthFailure("pam_unix(sudo:auth): authentication failure; user=x"), true);
  // 大小写不敏感（i 标志），且多行杂讯中可命中
  assert.equal(lib.isSudoAuthFailure("Warning: motd\nSUDO: 1 INCORRECT PASSWORD ATTEMPT\n"), true);
  // 不命中：连接类/host key/无输入来源/sudoers 拒绝/权限类——都不算"输错密码"
  assert.equal(lib.isSudoAuthFailure("ssh: connect to host nonexistent.invalid port 22: Connection timed out"), false);
  assert.equal(lib.isSudoAuthFailure("Host key verification failed."), false);
  assert.equal(lib.isSudoAuthFailure("sudo: a password is required"), false);
  assert.equal(lib.isSudoAuthFailure("user is not in the sudoers file. This incident will be reported."), false);
  assert.equal(lib.isSudoAuthFailure("cat: /etc/shadow: Permission denied"), false);
  // 对抗：空串/undefined/null/形近词——一律不命中，不抛错
  assert.equal(lib.isSudoAuthFailure(""), false);
  assert.equal(lib.isSudoAuthFailure(undefined), false);
  assert.equal(lib.isSudoAuthFailure(null), false);
  assert.equal(lib.isSudoAuthFailure("incorrectpasswordattempts"), false);
});

test("classifySudoVerifyResult：弹窗探针三态判定对抗矩阵（verified/auth-failed/unavailable）", () => {
  // verified：exit 0 即密码正确（whoami 输出内容无关，也绝不外泄）
  assert.equal(lib.classifySudoVerifyResult({ failed: false, code: 0, stdout: "root\n", stderr: "" }), "verified");
  assert.equal(lib.classifySudoVerifyResult({ failed: false, code: 0, stdout: "", stderr: "" }), "verified");
  // auth-failed：已执行、非 0 退出、stderr 命中认证失败族（单复数/无密码两形态）
  assert.equal(lib.classifySudoVerifyResult({ failed: false, code: 1, stdout: "", stderr: "sudo: 1 incorrect password attempt" }), "auth-failed");
  assert.equal(lib.classifySudoVerifyResult({ failed: false, code: 1, stdout: "", stderr: "sudo: 3 incorrect password attempts" }), "auth-failed");
  assert.equal(lib.classifySudoVerifyResult({ failed: false, code: 1, stdout: "", stderr: "sudo: no password was provided" }), "auth-failed");
  // unavailable：ssh 基础设施失败——即使 stderr 恰含认证字样也不可信（超时/断连下不得判密码错误）
  assert.equal(lib.classifySudoVerifyResult({ failed: true, code: -1, stdout: "", stderr: "sudo: 1 incorrect password attempt" }), "unavailable");
  assert.equal(lib.classifySudoVerifyResult({ failed: true, code: -1, stderr: "ssh: connect to host x port 22: Connection refused" }), "unavailable");
  // unavailable：已执行但非认证类（sudoers 拒绝/空 stderr/仅有退出码）
  assert.equal(lib.classifySudoVerifyResult({ failed: false, code: 1, stderr: "user is not in the sudoers file." }), "unavailable");
  assert.equal(lib.classifySudoVerifyResult({ failed: false, code: 1, stdout: "", stderr: "" }), "unavailable");
  assert.equal(lib.classifySudoVerifyResult({ failed: false, code: 1 }), "unavailable");
  // 对抗：缺字段/空对象/null/undefined 一律 unavailable（宁可不缓存也不误信密码正确，不抛错）
  assert.equal(lib.classifySudoVerifyResult({}), "unavailable");
  assert.equal(lib.classifySudoVerifyResult(null), "unavailable");
  assert.equal(lib.classifySudoVerifyResult(undefined), "unavailable");
});

test("promptDialogScript：默认/note 两态文案（note 注明上次密码错误与次数、不回显密码、占位符全替换、主机消毒）", () => {
  const def = lib.promptDialogScript({ host: "devbox" });
  const note = lib.promptDialogScript({ host: "devbox", note: lib.sudoRetryNote(2) });
  // 默认态：与历史弹窗文案一致（首行提权说明），不含失败提示——非重试路径行为面逐字保持
  assert.ok(def.includes("需要 sudo 提权"));
  assert.ok(def.includes("不写入对话或磁盘"));
  assert.ok(!def.includes("密码错误"));
  // note 态：注明上次密码错误与连续次数（跨调用重试，0.14.0），主机名仍在场
  assert.ok(note.includes("上次密码错误（第 2 次连续），请重新输入"));
  assert.ok(note.includes("devbox"));
  assert.ok(!note.includes("需要 sudo 提权"));
  // 占位符全部替换：不残留任何 __XXX__ 标记（残留会原样显示给用户）
  for (const s of [def, note]) {
    assert.ok(!s.includes("__LABEL__") && !s.includes("__CREDMSG__") && !s.includes("__NOTE__") && !s.includes("__HOST__"));
  }
  // 主机消毒：引号/空白剔除（与 sanitizeHostName 同源），不破坏 PowerShell 字符串
  const dirty = lib.promptDialogScript({ host: 'my "host" x' });
  assert.ok(!dirty.includes('"host"'));
  assert.ok(dirty.includes("myhostx"));
  // note 防御性 scrub：note 只应来自 sudoRetryNote 产物（常量模板+计数），仍剔除对 PowerShell
  // 有义的字符——__LABEL__ 位于双引号串（" 与 $ 有义）、__CREDMSG__ 位于单引号串（' 有义），
  // 反引号/换行破坏占位符单行结构（E4 防御纵深：当前无注入路径，剔除防误用）
  const evil = lib.promptDialogScript({ host: "h", note: "bad'note\ntext" });
  assert.ok(!evil.includes("bad'note"));
  assert.ok(evil.includes("badnotetext"));
  const evil2 = lib.promptDialogScript({ host: "h", note: 'q1"q2$q3' });
  assert.ok(!evil2.includes('q1"q2') && !evil2.includes("$q3"));
  assert.ok(evil2.includes("q1q2q3"));
});

test("promptLocalPassword 执行体触达（spawn 桩注入，零真进程零弹窗）：E1 防回归", async () => {
  // 0.14.1 E1 漏网根因：promptLocalPassword 签名参数 retry→note 改名时漏改执行体内的
  // promptDialogScript 调用点，执行体求值未声明变量即抛 ReferenceError，被 try/catch 吞成
  // "spawn 异常"返回 null——真机弹窗永不出现且全套测试照绿（无测试触达执行体）。
  // 硬指标：本测试在 E1 状态下必须变红——ReferenceError 路径下桩进程不会被创建（captured
  // 为 null）且返回值为 null，两处断言即失败。spawnFn 桩零进程零窗口（测试纪律：绝不真弹窗）。
  let captured = null;
  const fakeSpawn = (cmd, args, opts) => {
    captured = { cmd, args, opts };
    let onData = null;
    let onClose = null;
    const child = {
      stdout: { on: (ev, cb) => { if (ev === "data") onData = cb; } },
      stdin: { write: () => {}, end: () => {} },
      kill: () => {},
      on: (ev, cb) => { if (ev === "close") onClose = cb; },
    };
    // 执行体同步注册完 data/close 处理器后再放行，模拟"用户输入密码并点确定后进程退出"
    setImmediate(() => {
      if (onData) onData(Buffer.from("typed-password\n"));
      if (onClose) onClose(0);
    });
    return child;
  };
  const v = await lib.promptLocalPassword({
    host: "devbox", note: lib.sudoRetryNote(2), spawnFn: fakeSpawn, timeoutMs: 1000,
  });
  // 执行体完整可达：脚本构建行不抛错、桩进程生命周期接线正确、输出被取回
  assert.equal(v, "typed-password");
  assert.ok(captured, "spawn 桩必须被调用（promptDialogScript 调用点可达）");
  assert.equal(captured.cmd, "powershell");
  assert.equal(captured.opts.windowsHide, false);
  const script = captured.args[captured.args.length - 1];
  assert.ok(script.includes("上次密码错误（第 2 次连续），请重新输入"));
  assert.ok(script.includes("devbox"));
  assert.ok(!script.includes("__LABEL__") && !script.includes("__NOTE__") && !script.includes("__HOST__"));
});

test("sudo 连续失败计数与 sudoRetryNote：按主机递增/成功清零/主机隔离，模板+数字防御钳制", () => {
  const H = "unit-failcnt-a";
  const H2 = "unit-failcnt-b";
  lib.clearSudoAuthFailureCount(H);
  lib.clearSudoAuthFailureCount(H2);
  assert.equal(lib.sudoAuthFailureCount(H), 0);
  // 递增语义：每次认证失败 +1，返回值即"第 N 次"（错误文案直接消费）
  assert.equal(lib.recordSudoAuthFailure(H), 1);
  assert.equal(lib.recordSudoAuthFailure(H), 2);
  assert.equal(lib.sudoAuthFailureCount(H), 2);
  // 按主机隔离：另一主机独立计数
  assert.equal(lib.recordSudoAuthFailure(H2), 1);
  assert.equal(lib.sudoAuthFailureCount(H), 2);
  // 成功验证清零（唯一清除点）：只清目标主机
  lib.clearSudoAuthFailureCount(H);
  assert.equal(lib.sudoAuthFailureCount(H), 0);
  assert.equal(lib.sudoAuthFailureCount(H2), 1);
  // 计数与缓存互不影响（clear_sudo_cache 语义：作废缓存保留计数）
  lib.cacheSudoPass(H, "pw", 60000);
  lib.dropCachedSudoPass(H);
  assert.equal(lib.getCachedSudoPass(H), null);
  lib.recordSudoAuthFailure(H);
  assert.equal(lib.sudoAuthFailureCount(H), 1);
  lib.clearSudoAuthFailureCount(H);
  lib.clearSudoAuthFailureCount(H2);
  // sudoRetryNote：常量模板+数字（文案是给弹窗首行的提示，绝不含密码/用户输入）
  assert.equal(lib.sudoRetryNote(3), "上次密码错误（第 3 次连续），请重新输入");
  // 防御钳制：调用方约定只在 count>0 时使用，非法值按 1 处理（避免"第 NaN 次"类文案）
  assert.equal(lib.sudoRetryNote(1), "上次密码错误（第 1 次连续），请重新输入");
  assert.equal(lib.sudoRetryNote(0), "上次密码错误（第 1 次连续），请重新输入");
  assert.equal(lib.sudoRetryNote(-2), "上次密码错误（第 1 次连续），请重新输入");
  assert.equal(lib.sudoRetryNote(2.5), "上次密码错误（第 1 次连续），请重新输入");
  assert.equal(lib.sudoRetryNote(NaN), "上次密码错误（第 1 次连续），请重新输入");
  assert.equal(lib.sudoRetryNote(undefined), "上次密码错误（第 1 次连续），请重新输入");
});
