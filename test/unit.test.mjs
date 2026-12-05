// 单元测试：lib/ 各模块的纯函数（命令构建、解析、配置合并、并发控制原语）
// 运行：node --test test/（无需真实 ssh 主机）
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
  const old = { host: "h0", root: "/r", sudoPrompt: true, sudoPass: "s" };
  const keep = lib.mergeHostFields({}, old);
  assert.deepEqual(keep, { host: "h0", root: "/r", sudoPrompt: true, sudoPass: "s" });
  const ch = lib.mergeHostFields({ host: "h1", root: "", sudoPass: "" }, old);
  assert.equal(ch.host, "h1");
  assert.equal(ch.root, undefined);
  assert.equal(ch.sudoPass, undefined);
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
    host: "default-h", root: "/r",
    hosts: { prod: { host: "prod-h", root: "/p" }, db: { host: "db-h" } },
  };
  assert.equal(lib.resolveProfileConfig(cfg, ""), cfg);
  const prod = lib.resolveProfileConfig(cfg, "prod");
  assert.equal(prod.host, "prod-h");
  assert.equal(prod.root, "/p");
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

test("看门狗：命令结构与指引内嵌（0.15.0 起无拦截钩子，标记仅诊断用）", () => {
  const cmd = lib.taskWatchCommand("build-1", "my host");
  assert.match(cmd, /^ssh\s-o BatchMode=yes/);
  assert.ok(cmd.includes("__remote-ssh-task-watch__"));
  assert.ok(!cmd.includes('"my host"'));                 // 主机名中的空白/引号被剔除
  assert.ok(cmd.includes(".remote-ssh-tasks/build-1"));
  // 指引文本在 watchInstruction：原样内嵌看门狗命令（模型按"勿改写"照抄执行），
  // 并含 run_in_background 用法——钉住内嵌关系，防止指引文案与实际命令漂移
  const instr = lib.watchInstruction("t-1", "h");
  assert.ok(instr.includes("run_in_background"));
  assert.ok(instr.includes(lib.taskWatchCommand("t-1", "h")));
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
  // 5) 密码登录主机（BatchMode 禁交互密码，publickey,password 形态）→ 指引布公钥/IdentityFile；
  //    终判序：精确形态先于宽泛 Permission denied 命中（1.0.0 真机：被"sudo 提权"误导方向）
  const pubkey = lib.sshErrorHint("ssh: Permission denied (publickey,password).");
  assert.ok(pubkey.includes("布公钥"));
  assert.ok(pubkey.includes("BatchMode"));
  assert.ok(lib.sshErrorHint("Permission denied (publickey,password,keyboard-interactive).").includes("布公钥"));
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

test("promptDialogScript：默认/note 两态文案（note 注明上次密码错误与次数、显示调用目录与写入路径、不回显密码、占位符全替换、主机消毒）", () => {
  const def = lib.promptDialogScript({ host: "devbox", cwd: "E:\\w", configPath: "E:\\w\\.zcode\\remote-workspace.json" });
  const note = lib.promptDialogScript({ host: "devbox", note: lib.sudoRetryNote(2), cwd: "E:\\w", configPath: "E:\\w\\.zcode\\remote-workspace.json" });
  // 默认态：首行提权说明 + 调用目录/写入路径展示；"15 分钟内存"承诺已删（对 CLI 单进程不成立）
  assert.ok(def.includes("需要 sudo 提权"));
  assert.ok(def.includes("调用目录：E:\\w"));
  assert.ok(def.includes("E:\\w\\.zcode\\remote-workspace.json"));
  assert.ok(!def.includes("15 分钟"));
  assert.ok(!def.includes("密码错误"));
  // note 态：注明上次密码错误与连续次数（跨调用重试，0.14.0），主机名仍在场
  assert.ok(note.includes("上次密码错误（第 2 次连续），请重新输入"));
  assert.ok(note.includes("devbox"));
  assert.ok(!note.includes("需要 sudo 提权"));
  // 占位符全部替换：不残留任何 __XXX__ 标记（残留会原样显示给用户）
  for (const s of [def, note]) {
    assert.ok(!s.includes("__LABEL__") && !s.includes("__CREDMSG__") && !s.includes("__NOTE__") && !s.includes("__HOST__") && !s.includes("__CWD__") && !s.includes("__CFG__"));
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
  // cwd/configPath 防御性 scrub：路径仅用于展示，剔除对 PowerShell 双引号串有义的字符
  const evilPath = lib.promptDialogScript({ host: "h", cwd: 'c"d`ir$x', configPath: "p'q" });
  assert.ok(!evilPath.includes('c"d') && !evilPath.includes("$x") && !evilPath.includes("p'q"));
  assert.ok(evilPath.includes("cdir") && evilPath.includes("pq"));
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
    // 执行体同步注册完 data/close 处理器后再放行，模拟"用户输入密码、勾选保存并点确定后进程退出"
    setImmediate(() => {
      if (onData) onData(Buffer.from("typed-password\n1\n"));
      if (onClose) onClose(0);
    });
    return child;
  };
  const v = await lib.promptLocalPassword({
    host: "devbox", note: lib.sudoRetryNote(2), cwd: "E:\\w", configPath: "E:\\w\\.zcode\\remote-workspace.json",
    spawnFn: fakeSpawn, timeoutMs: 1000,
  });
  // 执行体完整可达：脚本构建行不抛错、桩进程生命周期接线正确、输出被取回（返回 { pass, save }）
  assert.deepEqual(v, { pass: "typed-password", save: true });
  assert.ok(captured, "spawn 桩必须被调用（promptDialogScript 调用点可达）");
  assert.equal(captured.cmd, "powershell");
  assert.equal(captured.opts.windowsHide, false);
  const script = captured.args[captured.args.length - 1];
  assert.ok(script.includes("上次密码错误（第 2 次连续），请重新输入"));
  assert.ok(script.includes("devbox"));
  assert.ok(script.includes("调用目录：E:\\w"));
  assert.ok(script.includes("保存密码"));
  assert.ok(!script.includes("__LABEL__") && !script.includes("__NOTE__") && !script.includes("__HOST__") && !script.includes("__CWD__"));
  // 未勾选保存：输出单行（无第 2 行 '1'）→ save=false；回退 Get-Credential 框同此形状
  let captured2 = null;
  const fakeSpawn2 = (cmd, args, opts) => {
    captured2 = { cmd, args, opts };
    let onData = null;
    let onClose = null;
    const child = {
      stdout: { on: (ev, cb) => { if (ev === "data") onData = cb; } },
      stdin: { write: () => {}, end: () => {} },
      kill: () => {},
      on: (ev, cb) => { if (ev === "close") onClose = cb; },
    };
    setImmediate(() => {
      if (onData) onData(Buffer.from("typed-password\n"));
      if (onClose) onClose(0);
    });
    return child;
  };
  const v2 = await lib.promptLocalPassword({ host: "devbox", spawnFn: fakeSpawn2, timeoutMs: 1000 });
  assert.deepEqual(v2, { pass: "typed-password", save: false });
  assert.ok(captured2, "spawn 桩必须被调用（未勾选分支）");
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

// ---------- 棒N（0.16.0）：远程屏幕截图（级联构建/失败分类/PNG 元信息） ----------

test("screenshotCascadeScript：分支齐全、maxWidth=0 关闭降采样、display 消毒、失败分类两端同源", () => {
  const def = lib.screenshotCascadeScript({});
  // 四条采集分支按序在场：macOS / Wayland grim / X11 import+maim+scrot（E3 起仅纯 X11 会话）/
  // GNOME portal（heredoc 内嵌 python）。E3 起采集器统一"原生写 $T + finish < $T"（管道吞码堵口）
  assert.ok(def.includes('screencapture -x "$T"'));
  assert.ok(def.includes('grim "$T"'));
  assert.ok(def.includes('import -window root "$T"'));
  assert.ok(def.includes('maim "$T"'));
  assert.ok(def.includes('scrot "$T"'));
  // 分支4已整体替换（0.17.0 备胎棒）：gdbus 直连 org.gnome.Shell.Screenshot 在 GNOME 47+/50 被封杀
  // （真机 AccessDenied），换 xdg-desktop-portal 非交互截图。直连字符串必须绝迹；portal 脚本以
  // 单引号界定 heredoc 内嵌（python 源逐字直通），整体内嵌断言防两端漂移
  assert.ok(!def.includes("org.gnome.Shell.Screenshot"), "GNOME dbus 直连必须绝迹（GNOME 47+ 封杀，真机 AccessDenied）");
  assert.ok(def.includes("<<'" + lib.PORTAL_HEREDOC_EOF + "'"), "portal 脚本经单引号界定 heredoc 内嵌");
  assert.ok(def.includes(lib.screenshotPortalScript()), "portal 脚本逐字内嵌于级联");
  assert.ok(def.includes('"org.freedesktop.portal.Desktop"'), "portal 目标服务在场");
  assert.ok(def.includes('"interactive": GLib.Variant("b", False)'), "非交互形态在常量脚本内（真机验证无弹窗）");
  // 会话总线 socket 守卫：无会话主机不误报 portal 依赖问题（落到 no-session 分类，与旧分支失败落点一致）
  assert.ok(def.includes('has python3 && [ -S "$XDG_RUNTIME_DIR/bus" ]'));
  // python 失败退出码必须原样传播（`python | finish` 管道退出码取自 cat，会吞掉失败码造成假成功——堵口）
  assert.ok(def.includes('else PC=$?; rm -f "$T" 2>/dev/null; exit "$PC"; fi'));
  // 默认降采样：finish 含 ImageMagick 缩宽段——宽度是运行时 shell 变量 ${MW}x（finish 读），
  // JS 常量 SHOT_DEFAULT_MAX_WIDTH 只体现在赋值行 MW=1600;（两端经由同一常量单源）
  assert.ok(def.includes('-resize "${MW}x" png:-'));
  assert.ok(def.includes("MW=" + lib.SHOT_DEFAULT_MAX_WIDTH + ";"));
  // maxWidth=0：MW=0 → CONV 恒空 → finish 退化为 cat（原图直传）。注意 finish 函数定义
  // 本身恒含 "-resize" 字样，整串检索会误报——用 CONV 赋值行判别（MW=0 时永不赋值）
  const raw = lib.screenshotCascadeScript({ maxWidth: 0 });
  assert.ok(raw.includes("MW=0;"));
  // CONV 的 magick/convert 赋值分支恒在脚本中（运行时由 [ "$MW" != "0" ] 守卫），
  // 静态检索永不缺席——改验守卫行本身，确认降采样在 MW=0 时被运行时短路
  assert.ok(raw.includes('if [ "$MW" != "0" ]; then'));
  // display 白名单消毒：注入字符被剔除（display 进入远端 shell 导出语句与 D 单引号串）
  const evil = lib.screenshotCascadeScript({ display: ":0; rm -rf /" });
  assert.ok(!evil.includes("rm -rf"));
  assert.ok(evil.includes("D=':0rm-rf'") || evil.includes("D=':0rm-rf';"));
  // 失败分类两端同源：标记/退出码成对出现
  assert.ok(def.includes("__RS_SHOT__:$1"));
  assert.ok(def.includes("mark no-session; exit 61"));
  assert.ok(def.includes("mark no-tool; exit 60"));
});

test("parseScreenshotFailure：no-session/no-tool/xauth/兜底四类文案含下一步动作", () => {
  const ns = lib.parseScreenshotFailure("__RS_SHOT__:no-session\n", 61);
  assert.ok(ns.includes("没有活动图形会话") && ns.includes(":0"));
  const nt = lib.parseScreenshotFailure("__RS_SHOT__:no-tool import\n", 60);
  assert.ok(nt.includes("缺少可用的截图工具") && nt.includes("imagemagick") && nt.includes("grim"));
  assert.ok(lib.parseScreenshotFailure("", 60).includes("缺少可用的截图工具")); // 退出码兜底
  const xa = lib.parseScreenshotFailure("Authorization required when opening display", 1);
  assert.ok(xa.includes("xauth") && xa.includes("会话属主"));
  const other = lib.parseScreenshotFailure("some weird error", 9);
  assert.ok(other.includes("some weird error"));
});

test("screenshotPortalScript：stdout 纯净、真机协议形态、unquote+读回即删、哨兵与退出码两端同源", () => {
  const s = lib.screenshotPortalScript();
  // stdout 纪律（raw 通道干净的前提）：sys.stdout 全脚本只出现 buffer.write/flush 一对——
  // PNG 字节是唯一的 stdout 产物；任何 print() 绝迹（python 诊断只准走 stderr 标记）
  assert.deepEqual(
    s.split("\n").filter((l) => l.includes("sys.stdout")),
    ["sys.stdout.buffer.write(data)", "sys.stdout.buffer.flush()"],
  );
  assert.ok(!s.includes("print("), "诊断只准走 stderr：脚本不得出现任何 print()");
  // 真机验证协议形态（Ubuntu GNOME 50.1）：固定 handle_token（request 路径可预测）→ 先订阅
  // Response → interactive:false 非交互调用 → 等待兜底窗
  assert.ok(s.includes('TOKEN = "' + lib.PORTAL_HANDLE_TOKEN + '"'), "handle_token 经常量插值");
  assert.ok(s.includes('req_path = "/org/freedesktop/portal/desktop/request/%s/%s" % (sender, TOKEN)'));
  assert.ok(s.includes('bus.signal_subscribe(None, "org.freedesktop.portal.Request", "Response"'), "先订阅后调用的异步协议");
  assert.ok(s.includes('"interactive": GLib.Variant("b", False)'), "非交互（非沙盒进程无弹窗）");
  assert.ok(s.includes("GLib.timeout_add_seconds(" + lib.PORTAL_WAIT_SECONDS + ", loop.quit)"), "等待兜底窗经常量插值");
  assert.ok(s.includes(", " + lib.PORTAL_CALL_TIMEOUT_MS + ", None)"), "dbus call 超时经常量插值");
  // portal 落盘例外（事实性登记，见模块头注释）：URI unquote → file:// 前缀剥离 → 读回 → 立即删源文件
  assert.ok(s.includes("unquote("), "URI 百分号编码需 unquote（portal 保存到 ~/图片 等目录）");
  assert.ok(s.includes('path.startswith("file://")'));
  assert.ok(s.includes("os.remove(path)"), "portal 源文件读回后立即删除（读回即删）");
  // 失败形态族：脚本端标记与退出码成对（常量插值），解析端标记主判据+退出码兜底同文案（两端同源）
  const shapes = [
    [lib.PORTAL_MARK_DENIED, lib.EXIT_PORTAL_DENIED, "拒绝", "不应弹确认框"],
    [lib.PORTAL_MARK_CANCELLED, lib.EXIT_PORTAL_CANCELLED, "取消", "interactive:false"],
    [lib.PORTAL_MARK_TIMEOUT, lib.EXIT_PORTAL_TIMEOUT, String(lib.PORTAL_WAIT_SECONDS) + " 秒", "systemctl"],
    [lib.PORTAL_MARK_NO_FILE, lib.EXIT_PORTAL_NO_FILE, "拿不到截图文件", "~/图片"],
    [lib.PORTAL_MARK_DEPS, lib.EXIT_PORTAL_DEPS, "python3-gi", "apt install"],
  ];
  for (const [mark, code, markHint, codeHint] of shapes) {
    assert.ok(s.includes('"' + mark + ': "'), "脚本端标记经常量单源：" + mark);
    assert.ok(s.includes("sys.exit(" + code + ")"), "脚本端退出码经常量单源：" + code);
    const byMark = lib.parseScreenshotFailure("__RS_SHOT__:" + mark + ": detail\n", undefined);
    assert.ok(byMark.includes(markHint), "标记主判据 → " + mark + " 定形文案");
    assert.ok(byMark.includes("portal"), "portal 形态文案点明 portal 通道");
    const byCode = lib.parseScreenshotFailure("", code);
    assert.ok(byCode.includes(codeHint), "退出码兜底 → " + code + " 同族文案");
    // 与既有形态互不误报：portal 文案绝不占用 no-session/no-tool 文案位
    assert.ok(!byMark.includes("没有活动图形会话") && !byMark.includes("缺少可用的截图工具"));
  }
  // 会话总线连不上复用既有 no-session 形态（61 + 同文案），不新增机制
  assert.ok(s.includes("sys.exit(61)"));
  const busFail = lib.parseScreenshotFailure("__RS_SHOT__:no-session: 无法连接会话总线\n", 61);
  assert.ok(busFail.includes("没有活动图形会话"));
});

test("screenshot 产物语法自检：级联全脚本 sh -n（含 heredoc 结构）、portal 脚本 py_compile（python 在场时）", (t) => {
  const shProbe = spawnSync("sh", ["-c", "echo ok"], { encoding: "utf8", windowsHide: true });
  if (shProbe.status !== 0 || shProbe.error) return t.skip("本机无 POSIX sh");
  const dir = mkdtempSync(path.join(os.tmpdir(), "rs-shot-syntax-"));
  try {
    // 级联整体（含 portal heredoc 内嵌段）必须能被 POSIX sh 完整解析
    const cascade = path.join(dir, "cascade.sh");
    writeFileSync(cascade, lib.screenshotCascadeScript({}));
    const sh = spawnSync("sh", ["-n", cascade], { encoding: "utf8", windowsHide: true });
    assert.equal(sh.status, 0, "sh -n 语法检查失败：" + sh.stderr);
    // portal python 脚本语法（py_compile 级自检；与 annotate 同为纯构建产物，真机执行归实测）
    const pyProbe = spawnSync("python", ["-I", "-c", "print('ok')"], { encoding: "utf8", windowsHide: true });
    if (pyProbe.status !== 0 || pyProbe.error) return t.skip("本机无 python（跳过 py_compile）");
    const portal = path.join(dir, "portal.py");
    writeFileSync(portal, lib.screenshotPortalScript());
    const py = spawnSync("python", ["-I", "-m", "py_compile", portal], { encoding: "utf8", windowsHide: true });
    assert.equal(py.status, 0, "py_compile 语法检查失败：" + py.stderr);
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 句柄竞态兜底，不判失败 */ }
  }
});

// ---------- 棒2（0.17.x 修复棒）：E1 会话探测顺序回归 + E2 分支4 骨架运行时冒烟 ----------

// 真 sh 绝对路径解析（spawnSync 按子进程 env.PATH 解析可执行文件，PATH-only 桩环境里 sh 自身
// 也会失联——先以默认 env 拿到绝对路径；Windows/MSYS 给出 POSIX 虚拟路径，node 解析不了，
// 经 cygpath 翻译成 Windows 路径，Linux 上 cygpath 不在场则原样返回）。无 sh 返回 null。
function resolveRealSh(t) {
  const probe = spawnSync("sh", ["-c", 'p="$(command -v sh)"; cygpath -w "$p" 2>/dev/null || echo "$p"'], { encoding: "utf8", windowsHide: true });
  if (probe.error || probe.status !== 0 || !(probe.stdout || "").trim()) {
    t.skip("本环境无可用 POSIX sh，跳过真执行回归");
    return null;
  }
  return probe.stdout.trim();
}

// 桩命令树（PATH 只含 bin 目录——级联可见的命令集完全受控，真机遗留的 convert/import/magick
// 等不会泄漏进分支判定；这也正是 PATH 桩法优于"追加系统 PATH"的原因）。stubTmp 是 node 可见
// 的临时文件落点（mktemp 桩受 RS_STUB_TMPDIR 引导），供残留断言。
const SHOT_STUBS = {
  // 恒非 Darwin：分支1（screencapture）稳定跳过；id 桩喂 XDG_RUNTIME_DIR 推导
  uname: "#!/bin/sh\necho Linux\n",
  id: "#!/bin/sh\necho 0\n",
  // mktemp 桩：把临时文件落进 RS_STUB_TMPDIR；纯 sh 参数展开剥掉 XXXXXX 后缀
  mktemp: '#!/bin/sh\nd="$RS_STUB_TMPDIR"\np=${1##*/}; p=${p%%XXXXXX*}\nt="$d/$p$$"\n: > "$t" || exit 1\necho "$t"\n',
  // rm/cat 桩：PATH-only 环境里没有真 coreutils，回落系统默认路径找真身（/usr/bin、/bin 覆盖
  // 现行发行版合并布局）。cat 走真身是二进制安全的字节透传前提——纯 sh 逐行读会破坏 PNG 字节
  rm: '#!/bin/sh\nfor d in /usr/bin /bin; do [ -x "$d/rm" ] && exec "$d/rm" "$@"; done\nexit 127\n',
  cat: '#!/bin/sh\nfor d in /usr/bin /bin; do [ -x "$d/cat" ] && exec "$d/cat" "$@"; done\nexit 127\n',
};
// 桩 python3（成功形态）：吐最小 PNG（8 字节签名 + ASCII 载荷，无 NUL——printf \ooo 生成）
const PORTAL_PY_OK = "#!/bin/sh\nprintf '\\211PNG\\r\\n\\032\\nFAKE-PNG-PAYLOAD'\nexit 0\n";
// 桩 python3（失败形态）：stderr 带标记 + 非零退出码（EXIT_PORTAL_DEPS），不写 stdout
const PORTAL_PY_FAIL = "#!/bin/sh\necho '__RS_SHOT__:portal-deps: 桩失败（依赖探测不可用形态）' >&2\nexit " + lib.EXIT_PORTAL_DEPS + "\n";

function makeStubTree(extra) {
  const dir = path.join(os.tmpdir(), `rs-shot-stub-${process.pid}-${Date.now()}`);
  const bin = path.join(dir, "bin");
  const stubTmp = path.join(dir, "stubtmp");
  mkdirSync(bin, { recursive: true });
  mkdirSync(stubTmp, { recursive: true });
  for (const [name, body] of Object.entries({ ...SHOT_STUBS, ...extra })) {
    writeFileSync(path.join(bin, name), body);
    chmodSync(path.join(bin, name), 0o755);
  }
  return { dir, bin, stubTmp };
}

// 分支4 入场守卫的真身：会话总线 socket 文件（[ -S "$XDG_RUNTIME_DIR/bus" ] 只 stat 不连接，
// 创建者退出后的陈旧 socket 亦满足）。用 perl 造真 AF_UNIX socket（Git Bash/POSIX 均自带 perl）；
// node 的 net server 在本机 Windows 建 AF_UNIX 常不可行（EACCES 实证）且 close 会自删文件。
function createBusSocket(dir) {
  const runDir = path.join(dir, "run");
  const busPath = path.join(runDir, "bus").replaceAll("\\", "/");
  mkdirSync(runDir, { recursive: true });
  const r = spawnSync("sh", ["-c", "perl -MIO::Socket::UNIX -e 'IO::Socket::UNIX->new(Type => SOCK_STREAM, Local => $ARGV[0]) or exit 3' \"$1\" || exit 3", "sh", busPath], { encoding: "utf8", windowsHide: true });
  if (r.error || r.status !== 0) return null;
  return { runDir, busPath };
}

test("screenshotCascadeScript 会话探测顺序（E1 防回归）：OD/OW 采集先于 DISPLAY 兜底导出", () => {
  const def = lib.screenshotCascadeScript({});
  const odIdx = def.indexOf('OD="${DISPLAY:-}"');
  const owIdx = def.indexOf('OW="${WAYLAND_DISPLAY:-}"');
  const expIdx = def.indexOf('DISPLAY="${D:-${DISPLAY:-:0}}"; export DISPLAY');
  assert.ok(odIdx !== -1 && owIdx !== -1, "OD/OW 会话探测采集行必须在场");
  assert.ok(expIdx !== -1, "DISPLAY 兜底导出行（含 :0 兜底）必须在场");
  // 核心断言（E1）：兜底导出会无条件把 DISPLAY 填成非空（:0 兜底），其后再采集 OD/OW 则
  // no-session 分类（exit 61）永不可达——无会话主机被误报为"缺截图工具，装 imagemagick/grim"
  assert.ok(odIdx < expIdx && owIdx < expIdx, "OD/OW 采集必须先于 DISPLAY 兜底导出（顺序即语义）");
  assert.ok(def.indexOf("D='") < expIdx, "display 参数消毒产物 D 仍喂养兜底链");
});

test("screenshotCascadeScript 无会话场景 exit 61 + no-session 标记（E1 防回归：真 sh + 桩环境）", (t) => {
  const sh = resolveRealSh(t);
  if (!sh) return;
  const { dir, bin } = makeStubTree({}); // 只有 uname/id 桩：python3 与全部截图工具缺席=无会话形态
  try {
    const r = spawnSync(sh, ["-c", lib.screenshotCascadeScript({})], {
      env: { PATH: bin }, // 不含 DISPLAY/WAYLAND_DISPLAY——无图形会话
      timeout: 15000,
      windowsHide: true,
    });
    // 核心断言（E1）：必须落 no-session 分类（61）——修复前 OD 兜底后恒非空，走 no-tool（60），
    // 文案误导"装 imagemagick/grim"而非"无图形会话"
    assert.equal(r.status, 61, `无会话场景必须 exit 61（修复前恒 60）；stderr=${String(r.stderr ?? "")}`);
    assert.ok(String(r.stderr ?? "").includes("__RS_SHOT__:no-session"), "stderr 必须带 no-session 标记");
    assert.ok(lib.parseScreenshotFailure(String(r.stderr ?? ""), r.status).includes("没有活动图形会话"),
      "退出码 61 兜底命中无会话定形文案");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("screenshotCascadeScript 分支4 骨架运行时冒烟·成功透传（真 sh + 桩 python3）：exit 0 + stdout 字节 + 无残留", (t) => {
  const sh = resolveRealSh(t);
  if (!sh) return;
  const { dir, bin, stubTmp } = makeStubTree({ python3: PORTAL_PY_OK });
  const bus = createBusSocket(dir);
  if (!bus) { rmSync(dir, { recursive: true, force: true }); return t.skip("本环境无法构造 AF_UNIX socket，分支4 入场守卫无法满足"); }
  try {
    const r = spawnSync(sh, ["-c", lib.screenshotCascadeScript({})], {
      env: { PATH: bin, XDG_RUNTIME_DIR: bus.runDir.replaceAll("\\", "/"), RS_STUB_TMPDIR: stubTmp.replaceAll("\\", "/") },
      timeout: 15000,
      windowsHide: true,
    });
    assert.equal(r.status, 0, `分支4 成功路径必须 exit 0；stderr=${String(r.stderr ?? "")}`);
    const expected = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("FAKE-PNG-PAYLOAD")]);
    assert.ok(Buffer.isBuffer(r.stdout) && r.stdout.equals(expected),
      "桩 python3 的 stdout 字节必须经 T 中转 + finish 原样透传到级联 stdout");
    assert.equal(lib.isPng(r.stdout), true, "透传字节过 PNG 签名校验");
    assert.deepEqual(readdirSync(stubTmp), [], "成功路径 T 用完即删，无残留临时文件");
    assert.equal(String(r.stderr ?? "").trim(), "", "成功路径 stderr 干净（诊断只走标记通道）");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("screenshotCascadeScript 分支4 骨架运行时冒烟·失败传播（真 sh + 桩 python3）：exit \"$PC\" 原样 + $T 清理", (t) => {
  const sh = resolveRealSh(t);
  if (!sh) return;
  const { dir, bin, stubTmp } = makeStubTree({ python3: PORTAL_PY_FAIL });
  const bus = createBusSocket(dir);
  if (!bus) { rmSync(dir, { recursive: true, force: true }); return t.skip("本环境无法构造 AF_UNIX socket，分支4 入场守卫无法满足"); }
  try {
    const r = spawnSync(sh, ["-c", lib.screenshotCascadeScript({})], {
      env: { PATH: bin, XDG_RUNTIME_DIR: bus.runDir.replaceAll("\\", "/"), RS_STUB_TMPDIR: stubTmp.replaceAll("\\", "/") },
      timeout: 15000,
      windowsHide: true,
    });
    // 核断言：python 非零退出码必须经 else 分支 `exit "$PC"` 原样传播——若被 `python | finish`
    // 管道形态吞成 finish（cat）的 0，stdout 空 + exit 0 就是假成功（0.17.0 堵口的回归红线）
    assert.equal(r.status, lib.EXIT_PORTAL_DEPS, `桩 python3 的退出码必须原样传播（期望 ${lib.EXIT_PORTAL_DEPS}）；stderr=${String(r.stderr ?? "")}`);
    assert.ok(String(r.stderr ?? "").includes("portal-deps"), "失败标记透传（分类端主判据）");
    assert.ok(!r.stdout || r.stdout.length === 0, "失败路径 stdout 无字节——不会被当成功假阳性");
    assert.deepEqual(readdirSync(stubTmp), [], "失败路径同样清理 $T，无残留临时文件");
    const msg = lib.parseScreenshotFailure(String(r.stderr ?? ""), r.status);
    assert.ok(msg.includes("python3-gi"), "退出码 66 兜底命中缺依赖定形文案");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 棒3（0.17.x E3 修复棒）：级联管道吞码堵口 + Wayland 会话类型守卫 ----------

// 桩采集器·成功形态：PNG 写进最后一个参数（E3 起级联采集器统一"原生写文件"调用形态）
const IMPORT_OK = "#!/bin/sh\nfor f; do :; done\nprintf '\\211PNG\\r\\n\\032\\nX11-PAYLOAD' > \"$f\"\n";
// 桩采集器·哨兵形态：先留哨兵文件自证被调用过，再写 PNG（若被调用且成功，级联会 exit 0 假成功——
// 正是 E3 风险②要堵的形态，断言才有区分度）
const IMPORT_SENTINEL = "#!/bin/sh\n: > \"$RS_STUB_TMPDIR/import-called\"\nfor f; do :; done\nprintf '\\211PNG\\r\\n\\032\\nSHOULD-NOT-APPEAR' > \"$f\"\n";
// 桩采集器·失败形态：stderr 带会话层报错 + 非零退出码，不写文件（注意避开 xauth 形态关键词，
// 保证运行时断言命中的是 capture-failed 文案而非 xauth 文案）
const IMPORT_FAIL = "#!/bin/sh\necho 'import: unable to open X server' >&2\nexit 1\n";
const GRIM_FAIL = "#!/bin/sh\necho 'grim: failed to connect to compositor' >&2\nexit 1\n";

// 非 bus 场景的会话运行目录（空目录：无 wayland socket、无 bus socket——判据完全受控）
function makeRunDir(dir) {
  const runDir = path.join(dir, "run");
  mkdirSync(runDir, { recursive: true });
  return runDir.replaceAll("\\", "/");
}

test("screenshotCascadeScript E3 防回归：管道吞码形态绝迹、Wayland 守卫单源互斥、CAPFAIL 分类链", () => {
  const def = lib.screenshotCascadeScript({});
  // ① 管道堵口（E3 风险①）：`采集器 | finish && exit 0` 的管道退出码取自 finish（cat），采集失败被
  //    吞成"exit 0 + 空 stdout"假成功（mcp-server 只能报"不是 PNG"掩盖真实根因，且后续分支不再尝试）
  //    ——管道形态必须绝迹，改采集器原生写 $T + finish < "$T"（采集退出码可判定，scrot/portal 先例推广）
  assert.ok(!def.includes(" | finish"), "采集|finish 管道形态必须绝迹（POSIX sh 无 pipefail，退出码取自 finish 会吞采集失败码）");
  assert.ok(!def.includes("screencapture -x -"));
  assert.ok(!def.includes("grim - "));
  assert.ok(!def.includes("import -window root png:-"));
  assert.ok(!def.includes("maim | finish"));
  // 五个采集分支全部走 $T 中转：mktemp 带显式失败出口（与 portal 分支同型）——6 处 = 5 采集 + portal
  assert.equal(def.split("T=$(mktemp /tmp/rs-shot-XXXXXX.png) || exit 1").length - 1, 6,
    "五个采集分支 + portal 分支统一 /tmp 瞬时中转文件（mktemp 失败即退出）");
  assert.ok(def.includes('screencapture -x "$T"'));
  assert.ok(def.includes('grim "$T"'));
  assert.ok(def.includes('import -window root "$T"'));
  assert.ok(def.includes('maim "$T"'));
  assert.ok(def.includes('scrot "$T"'));
  // ② 会话类型守卫（E3 风险②）：Wayland 信号判据单源 WL——分支 2/3 共用同一判据（互斥完备：
  //    判据漂移即守卫失效）；分支 3 仅纯 X11（WL 空）可达——Wayland 会话跳过 X11 采集器
  //    （XWayland rootless 根窗口不含真实桌面，免 cookie 配置下会抓到空图的合法 PNG 假成功）
  const wlSrc = 'WL=""; if [ -n "$OW" ] || [ -S "$XDG_RUNTIME_DIR/wayland-0" ] || [ -S "$XDG_RUNTIME_DIR/wayland-1" ]; then WL=1; fi';
  assert.ok(def.includes(wlSrc), "Wayland 信号判据必须单源（分支2/3 共用 WL，杜绝两处判据漂移）");
  assert.ok(def.includes('if [ -n "$WL" ] && has grim'), "分支2（grim）以 WL 为入场判据");
  assert.ok(def.includes('if [ -z "$WL" ]; then'), "分支3（X11）必须有 WL 空守卫");
  // 顺序断言（守卫顺序即语义）：WL 判据先算 → 分支2 → 分支3 守卫 → import → maim → scrot
  const idx = (s) => def.indexOf(s);
  assert.ok(
    idx(wlSrc) < idx('if [ -n "$WL" ] && has grim') &&
    idx('if [ -n "$WL" ] && has grim') < idx('if [ -z "$WL" ]; then') &&
    idx('if [ -z "$WL" ]; then') < idx('import -window root "$T"') &&
    idx('import -window root "$T"') < idx('maim "$T"') &&
    idx('maim "$T"') < idx('scrot "$T"'),
    "WL 单源判据必须先于两个消费分支，分支3 三采集器全部收在 WL 空守卫内",
  );
  // ③ 失败分类链（E3）：每个采集分支失败必须登记 CAPFAIL（采集器真实失败不再被吞/不再误报缺工具）
  for (const t of ["screencapture", "grim", "import", "maim", "scrot"]) {
    assert.ok(def.includes("CAPFAIL=" + t + ";"), "采集分支失败必须登记 CAPFAIL：" + t);
  }
  assert.ok(def.includes('mark "capture-failed: $CAPFAIL"; exit ' + lib.EXIT_CAPTURE_FAILED + ";"),
    "capture-failed 标记与退出码两端同源（67）");
  const nsIdx = idx("mark no-session; exit 61");
  const cfIdx = idx('mark "capture-failed: $CAPFAIL"');
  const ntIdx = idx("mark no-tool; exit 60");
  assert.ok(nsIdx !== -1 && nsIdx < cfIdx && cfIdx < ntIdx, "终判序：no-session → capture-failed → no-tool");
});

test("screenshotCascadeScript 采集器真实失败（E3 管道堵口：真 sh + 桩 import exit 1）→ capture-failed 67，绝不 exit 0 空 stdout", (t) => {
  const sh = resolveRealSh(t);
  if (!sh) return;
  const { dir, bin, stubTmp } = makeStubTree({ import: IMPORT_FAIL });
  const runDir = makeRunDir(dir);
  try {
    const r = spawnSync(sh, ["-c", lib.screenshotCascadeScript({})], {
      // DISPLAY=:9：绕开 no-session 终判（模拟"有会话配置但 X 服务不可用/权限拒绝"形态）
      env: { PATH: bin, XDG_RUNTIME_DIR: runDir, DISPLAY: ":9", RS_STUB_TMPDIR: stubTmp.replaceAll("\\", "/") },
      timeout: 15000,
      windowsHide: true,
    });
    // 修复前形态：`import … | finish && exit 0` → finish(cat) 吞掉失败码 → exit 0 + 空 stdout 假成功
    // （mcp-server 只能报"不是 PNG"掩盖真实根因）；修复后采集退出码可判定，落 capture-failed 67
    assert.equal(r.status, lib.EXIT_CAPTURE_FAILED, `采集器失败必须 exit ${lib.EXIT_CAPTURE_FAILED}（修复前被管道吞成 0 假成功）；stderr=${String(r.stderr ?? "")}`);
    assert.ok(String(r.stderr ?? "").includes("__RS_SHOT__:capture-failed: import"), "stderr 必须带 capture-failed: import 标记");
    assert.ok(!r.stdout || r.stdout.length === 0, "失败路径 stdout 无字节——不会被当成功假阳性");
    assert.deepEqual(readdirSync(stubTmp), [], "失败路径同样清理 $T，无残留临时文件");
    const msg = lib.parseScreenshotFailure(String(r.stderr ?? ""), r.status);
    assert.ok(msg.includes("采集器执行失败") && msg.includes("grim") && msg.includes("portal"),
      "退出码 67 兜底命中采集器失败定形文案（换装采集器 + portal 备胎指引）");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("screenshotCascadeScript 纯 X11 守卫不误伤（E3：真 sh + 桩 import 成功）：分支3 可达，exit 0 + PNG 透传", (t) => {
  const sh = resolveRealSh(t);
  if (!sh) return;
  const { dir, bin, stubTmp } = makeStubTree({ import: IMPORT_OK });
  const runDir = makeRunDir(dir);
  try {
    const r = spawnSync(sh, ["-c", lib.screenshotCascadeScript({})], {
      // 无 WAYLAND_DISPLAY、运行目录无 wayland socket——纯 X11 会话形态，守卫必须放行分支3
      env: { PATH: bin, XDG_RUNTIME_DIR: runDir, DISPLAY: ":0", RS_STUB_TMPDIR: stubTmp.replaceAll("\\", "/") },
      timeout: 15000,
      windowsHide: true,
    });
    assert.equal(r.status, 0, `纯 X11 会话分支3 必须可达且成功（守卫不得误伤）；stderr=${String(r.stderr ?? "")}`);
    const expected = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("X11-PAYLOAD")]);
    assert.ok(Buffer.isBuffer(r.stdout) && r.stdout.equals(expected),
      "桩 import 写入 $T 的 PNG 字节必须经 finish 原样透传到级联 stdout");
    assert.equal(lib.isPng(r.stdout), true, "透传字节过 PNG 签名校验");
    assert.deepEqual(readdirSync(stubTmp), [], "成功路径 $T 用完即删，无残留临时文件");
    assert.equal(String(r.stderr ?? "").trim(), "", "成功路径 stderr 干净（诊断只走标记通道）");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("screenshotCascadeScript Wayland 会话跳过分支3（E3 守卫：真 sh + 桩）：OW 在场 + grim 缺席 → import 桩绝不被调用，落 no-tool 60", (t) => {
  const sh = resolveRealSh(t);
  if (!sh) return;
  const { dir, bin, stubTmp } = makeStubTree({ import: IMPORT_SENTINEL });
  const runDir = makeRunDir(dir);
  try {
    const r = spawnSync(sh, ["-c", lib.screenshotCascadeScript({})], {
      // OW 在场即 Wayland 信号：修复前分支3 无守卫，import（XWayland）先试——免 cookie 配置下
      // 会抓到空图/X 窗口图的合法 PNG 假成功；修复后分支3 整段跳过（哨兵文件自证桩未被调用）
      env: { PATH: bin, XDG_RUNTIME_DIR: runDir, WAYLAND_DISPLAY: "wayland-0", RS_STUB_TMPDIR: stubTmp.replaceAll("\\", "/") },
      timeout: 15000,
      windowsHide: true,
    });
    assert.equal(r.status, 60, `Wayland 会话不得碰 X11 采集器（修复前 import 先试，可能假成功 exit 0）；stderr=${String(r.stderr ?? "")}`);
    assert.ok(String(r.stderr ?? "").includes("__RS_SHOT__:no-tool"), "无 grim 无 portal 路径时落 no-tool 分类");
    assert.ok(!r.stdout || r.stdout.length === 0, "跳过路径 stdout 无字节");
    assert.ok(!existsSync(path.join(stubTmp, "import-called")), "import 桩哨兵不得出现——分支3 被 Wayland 守卫整段跳过");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("screenshotCascadeScript Wayland grim 失败 → 分支4 portal 兜底成功（E3 路径衔接：真 sh + 桩）", (t) => {
  const sh = resolveRealSh(t);
  if (!sh) return;
  const { dir, bin, stubTmp } = makeStubTree({ grim: GRIM_FAIL, python3: PORTAL_PY_OK });
  const bus = createBusSocket(dir);
  if (!bus) { rmSync(dir, { recursive: true, force: true }); return t.skip("本环境无法构造 AF_UNIX socket，分支4 入场守卫无法满足"); }
  try {
    const r = spawnSync(sh, ["-c", lib.screenshotCascadeScript({})], {
      env: { PATH: bin, XDG_RUNTIME_DIR: bus.runDir.replaceAll("\\", "/"), WAYLAND_DISPLAY: "wayland-0", RS_STUB_TMPDIR: stubTmp.replaceAll("\\", "/") },
      timeout: 15000,
      windowsHide: true,
    });
    // 修复前形态：grim 失败被 `grim | finish` 管道吞成 exit 0 → 级联提前退出，portal 兜底永不尝试；
    // 修复后 grim 退出码可判定 → 落到分支4 portal → 桩 python3 成功出图
    assert.equal(r.status, 0, `grim 失败后必须落到 portal 兜底（修复前被管道吞成假成功提前退出）；stderr=${String(r.stderr ?? "")}`);
    const expected = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("FAKE-PNG-PAYLOAD")]);
    assert.ok(Buffer.isBuffer(r.stdout) && r.stdout.equals(expected), "portal 兜底的 PNG 字节原样透传");
    assert.deepEqual(readdirSync(stubTmp), [], "兜底成功路径无残留临时文件");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("screenshotCascadeScript Wayland grim 失败 + portal 入场但 python 失败 → portal 分类优先传播（E3 路径衔接：真 sh + 桩）", (t) => {
  const sh = resolveRealSh(t);
  if (!sh) return;
  const { dir, bin, stubTmp } = makeStubTree({ grim: GRIM_FAIL, python3: PORTAL_PY_FAIL });
  const bus = createBusSocket(dir);
  if (!bus) { rmSync(dir, { recursive: true, force: true }); return t.skip("本环境无法构造 AF_UNIX socket，分支4 入场守卫无法满足"); }
  try {
    const r = spawnSync(sh, ["-c", lib.screenshotCascadeScript({})], {
      env: { PATH: bin, XDG_RUNTIME_DIR: bus.runDir.replaceAll("\\", "/"), WAYLAND_DISPLAY: "wayland-0", RS_STUB_TMPDIR: stubTmp.replaceAll("\\", "/") },
      timeout: 15000,
      windowsHide: true,
    });
    // grim 失败 → 分支4 portal 入场 → python 失败码经 `exit "$PC"` 原样传播——portal 分类
    // （既有失败分类）优先于 CAPFAIL：portal 已给出更精准的根因
    assert.equal(r.status, lib.EXIT_PORTAL_DEPS, `portal 入场后其失败码必须原样传播（期望 ${lib.EXIT_PORTAL_DEPS}）；stderr=${String(r.stderr ?? "")}`);
    assert.ok(String(r.stderr ?? "").includes("portal-deps"), "portal 失败标记透传（分类端主判据）");
    assert.ok(!r.stdout || r.stdout.length === 0, "失败路径 stdout 无字节");
    assert.deepEqual(readdirSync(stubTmp), [], "失败路径同样清理 $T，无残留临时文件");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("screenshotCascadeScript Wayland grim 失败 + portal 不可入场 → capture-failed 67（E3 分类落点：真 sh + 桩）", (t) => {
  const sh = resolveRealSh(t);
  if (!sh) return;
  const { dir, bin, stubTmp } = makeStubTree({ grim: GRIM_FAIL }); // 无 python3 桩：分支4 入场守卫必假
  const runDir = makeRunDir(dir);
  try {
    const r = spawnSync(sh, ["-c", lib.screenshotCascadeScript({})], {
      env: { PATH: bin, XDG_RUNTIME_DIR: runDir, WAYLAND_DISPLAY: "wayland-0", RS_STUB_TMPDIR: stubTmp.replaceAll("\\", "/") },
      timeout: 15000,
      windowsHide: true,
    });
    // grim 失败 → 分支3 被 Wayland 守卫跳过（全程不碰 X11 采集器）→ 分支4 不可入场 →
    // CAPFAIL=grim 落 capture-failed 67（"已装但失败"不再误报 60 缺工具）
    assert.equal(r.status, lib.EXIT_CAPTURE_FAILED, `grim 真实失败必须落 capture-failed（期望 ${lib.EXIT_CAPTURE_FAILED}）；stderr=${String(r.stderr ?? "")}`);
    assert.ok(String(r.stderr ?? "").includes("__RS_SHOT__:capture-failed: grim"), "stderr 必须带 capture-failed: grim 标记");
    assert.ok(String(r.stderr ?? "").includes("failed to connect to compositor"), "采集器原始 stderr 随级联 stderr 透传（xauth 等形态可在此命中）");
    assert.ok(!r.stdout || r.stdout.length === 0, "失败路径 stdout 无字节");
    const msg = lib.parseScreenshotFailure(String(r.stderr ?? ""), r.status);
    assert.ok(msg.includes("采集器执行失败"), "capture-failed 形态文案命中");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parseScreenshotFailure capture-failed 形态（E3）：标记/退出码双判据、换装+portal 指引、xauth 精准形态优先", () => {
  const M = lib.CAPTURE_MARK_FAILED;
  // 标记主判据：工具名随标记透传（capture-failed: <采集器名>），文案给换装 + portal 双指引
  const byMark = lib.parseScreenshotFailure("__RS_SHOT__:" + M + ": import\nimport: unable to open X server\n", undefined);
  assert.ok(byMark.includes("采集器执行失败") && byMark.includes("（import 在场但运行出错）"), "标记主判据命中且提取采集器名");
  assert.ok(byMark.includes("imagemagick") && byMark.includes("grim"), "换装指引枚举 X11/Wayland 采集器");
  assert.ok(byMark.includes("portal"), "portal 备胎路径指引在场");
  assert.ok(!byMark.includes("缺少可用的截图工具") && !byMark.includes("没有活动图形会话"),
    "与 no-tool/no-session 形态互不误报（工具明明在场）");
  // 退出码兜底（stderr 被污染时仍可分类）
  const byCode = lib.parseScreenshotFailure("", lib.EXIT_CAPTURE_FAILED);
  assert.ok(byCode.includes("采集器执行失败"), "退出码 67 兜底命中同族文案");
  // xauth 优先：采集器失败常因会话权限（authorization required/cannot open display 随 stderr 透传），
  // xauth 文案对根因更精准——capture-failed 判据置于 xauth 之后
  const xauthWins = lib.parseScreenshotFailure("__RS_SHOT__:" + M + ": import\nAuthorization required when opening display\n", lib.EXIT_CAPTURE_FAILED);
  assert.ok(xauthWins.includes("xauth") && !xauthWins.includes("采集器执行失败"), "xauth 精准形态优先于 capture-failed");
});

test("isPng/pngDimensions：签名校验与 IHDR 宽高解析（含对抗样本）", () => {
  // 手工构造最小 PNG：8 字节签名 + IHDR（宽 1280 高 720 大端）
  const buf = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.write("IHDR", 12, "latin1");
  buf.writeUInt32BE(1280, 16);
  buf.writeUInt32BE(720, 20);
  assert.deepEqual(lib.pngDimensions(buf), { width: 1280, height: 720 });
  assert.equal(lib.isPng(buf), true);
  // 对抗：缺签名/短于 24/非 IHDR/垃圾字节/空/null
  buf.write("JFIF", 12, "latin1");
  assert.equal(lib.pngDimensions(buf), null);
  assert.equal(lib.isPng(Buffer.from("not a png")), false);
  assert.equal(lib.isPng(Buffer.alloc(0)), false);
  assert.equal(lib.pngDimensions(Buffer.alloc(10)), null);
  assert.equal(lib.pngDimensions(null), null);
  // 大端读出：宽 0x0500=1280 已验证；再验 4096x2160
  buf.write("IHDR", 12, "latin1");
  buf.writeUInt32BE(4096, 16);
  buf.writeUInt32BE(2160, 20);
  assert.deepEqual(lib.pngDimensions(buf), { width: 4096, height: 2160 });
});

test("promptConfigDialogScript：双输入框预填、占位符全替换、消毒（与 promptDialogScript 同规格）", () => {
  const s = lib.promptConfigDialogScript({ host: "devbox", root: "/srv/app" });
  // 预填：现有 host/root 进入输入框默认值（修改场景）；标签含必填/可留空指引
  assert.ok(s.includes("$t1.Text = 'devbox'"));
  assert.ok(s.includes("$t2.Text = '/srv/app'"));
  assert.ok(s.includes("必填") && s.includes("可留空"));
  // 输出协议：ShowDialog OK 后按行输出 host、root（promptConfigDialog 按行解析的约定两端同源）
  assert.ok(s.includes("Write-Output $t1.Text; Write-Output $t2.Text"));
  // 占位符全部替换：不残留任何 __XXX__ 标记
  assert.ok(!s.includes("__HOST__") && !s.includes("__ROOT__"));
  // 消毒：host 经 sanitizeHostName（引号/空白剔除）、root 剔除 PowerShell 有义字符（$o'ot → /root）。
  // 负向断言不能用 "$o"（与脚本自身的 $ok 按钮变量子串撞车），改用正向断言钉消毒产物
  const dirty = lib.promptConfigDialogScript({ host: 'my "host"', root: "/r$o'ot" });
  assert.ok(!dirty.includes('"host"'));
  assert.ok(dirty.includes("$t1.Text = 'myhost'"));
  assert.ok(dirty.includes("$t2.Text = '/root'"));
  // root 为空合法：预填空串、不崩溃
  const emptyRoot = lib.promptConfigDialogScript({ host: "h", root: "" });
  assert.ok(emptyRoot.includes("$t2.Text = ''"));
});

// ---------- 棒N（0.17.0）：远程屏幕标注（annotate，第 20 个工具） ----------

// 从脚本/命令产物中按"整行"检索：防子串误报（如 DURATION_S = 1 撞 DURATION_S = 10）
function hasLine(text, line) {
  return text.split("\n").includes(line);
}

test("sanitizeMarks：归一化/类型矩阵/label 消毒/数量与宽高对抗", () => {
  const ok = lib.sanitizeMarks([{ x: 10.6, y: -3.2, w: 100.4, h: 50, label: "  确定按钮 " }]);
  assert.deepEqual(ok, [{ x: 11, y: -3, w: 100, h: 50, label: "确定按钮" }]); // 四舍五入取整 + trim
  // label 缺省/空 等价空串；控制字符（换行/制表）被剔除——单行字面量的前提
  assert.deepEqual(lib.sanitizeMarks([{ x: 0, y: 0, w: 5, h: 5 }]), [{ x: 0, y: 0, w: 5, h: 5, label: "" }]);
  assert.equal(lib.sanitizeMarks([{ x: 0, y: 0, w: 5, h: 5, label: "a\nb\tc" }])[0].label, "abc");
  // 超限截断到上限常量（§11 契约：上限值经 lib 常量引用）
  assert.equal(
    lib.sanitizeMarks([{ x: 0, y: 0, w: 5, h: 5, label: "x".repeat(lib.ANNOTATE_MAX_LABEL_CHARS + 5) }])[0].label.length,
    lib.ANNOTATE_MAX_LABEL_CHARS,
  );
  // 对抗：缺字段/非数/NaN/字符串数/负宽高/零宽/非对象项 一律定形报错
  assert.throws(() => lib.sanitizeMarks([{ x: 1, y: 2, w: 3 }]), /marks\[0\]\.h/);
  assert.throws(() => lib.sanitizeMarks([{ x: "1", y: 2, w: 3, h: 4 }]), /\.x 必须是有限数字/);
  assert.throws(() => lib.sanitizeMarks([{ x: NaN, y: 2, w: 3, h: 4 }]), /必须是有限数字/);
  assert.throws(() => lib.sanitizeMarks([{ x: 1, y: 2, w: Infinity, h: 4 }]), /必须是有限数字/);
  assert.throws(() => lib.sanitizeMarks([{ x: 1, y: 2, w: -3, h: 4 }]), /w\/h 必须大于 0/);
  assert.throws(() => lib.sanitizeMarks([{ x: 1, y: 2, w: 0, h: 4 }]), /大于 0/);
  assert.throws(() => lib.sanitizeMarks(["x"]), /必须是对象/);
  assert.throws(() => lib.sanitizeMarks([]), /缺少 marks/);
  assert.throws(() => lib.sanitizeMarks(undefined), /缺少 marks/);
  // label 非字符串拒绝（防对象/数组被静默字符串化）
  assert.throws(() => lib.sanitizeMarks([{ x: 1, y: 2, w: 3, h: 4, label: 7 }]), /label 必须是字符串/);
  // 数量上限：MAX_MARKS 个合法，+1 报错
  const max = Array.from({ length: lib.ANNOTATE_MAX_MARKS }, (_, i) => ({ x: i, y: i, w: 10, h: 10 }));
  assert.equal(lib.sanitizeMarks(max).length, lib.ANNOTATE_MAX_MARKS);
  assert.throws(() => lib.sanitizeMarks([...max, { x: 9, y: 9, w: 1, h: 1 }]), new RegExp(`超过上限 ${lib.ANNOTATE_MAX_MARKS}`));
});

test("annotateOverlayScript：label 字面量消毒、换算系数、自钳制、自灭结构、duration 区间", () => {
  const marks = [
    { x: 100, y: 200, w: 300, h: 150, label: "'); import os" },
    { x: 800, y: 500, w: 200, h: 80, label: "a\"b\\c" },
  ];
  const s = lib.annotateOverlayScript({ marks, durationMs: 10000, imgWidth: 1600, imgHeight: 900 });
  // 注入样本被包进双引号 python 字面量（JSON 字符串转义是 python 字面量转义的子集）：
  // 单引号+分号样本原样处于双引号内——python 把它当字符串内容，不可能逃逸执行
  assert.ok(s.includes("\"'); import os\""), "单引号注入样本必须整体处于双引号字面量内");
  assert.ok(s.includes(JSON.stringify("a\"b\\c")), "反斜杠+双引号样本必须经 JSON 转义进字面量");
  const marksLine = s.split("\n").find((l) => l.startsWith("MARKS = ["));
  assert.ok(marksLine && marksLine.endsWith(")]"), "MARKS 元组保持单行完整结构（label 不可能引入换行破坏结构）");
  // 换算：img 尺寸进脚本、等比系数由远端屏幕尺寸运行时决定（X11 后端=物理像素）
  assert.ok(s.includes("IMG_W = 1600") && s.includes("IMG_H = 900"));
  assert.ok(hasLine(s, "sx = (float(sw) / IMG_W) if IMG_W > 0 else 1.0"));
  // 无 img 尺寸：IMG=0 → 系数恒 1（按物理像素解释）
  const raw = lib.annotateOverlayScript({ marks });
  assert.ok(raw.includes("IMG_W = 0") && raw.includes("IMG_H = 0"));
  // 自钳制几何（mutter 负坐标钳制防御）与偏移平移（px = x - uminx - ox 恒等于 x - minx）
  assert.ok(hasLine(s, "minx = max(0, uminx)"));
  assert.ok(hasLine(s, "ox = minx - uminx"));
  assert.ok(hasLine(s, "        px = x - uminx - ox"));
  // 屏幕尺寸来源（E4 防回归）：禁用已废弃的 Screen.get_width/get_height（每次调用向诊断日志吐
  // DeprecationWarning），换成 Gdk.Display monitor 几何并集（语义=旧 API 的"横跨整屏"，真机单
  // monitor 1920x1200 数值不变）；rgba visual 仍取自 Gdk.Screen（驱动 exit 63 分类，最小改动不迁移）
  assert.ok(!s.includes("get_width()") && !s.includes("get_height()"), "覆盖窗不得再调废弃的 Screen.get_width/get_height");
  // E4 轮 2（真机 PyGObject/GTK3 3.56.2 实测）：get_monitor_geometry 绑定缺席（AttributeError:
  // 'X11Display' object has no attribute 'get_monitor_geometry'）→ 覆盖窗必崩、窗口从不显示。
  // 屏幕尺寸必须走真机绑定在场的 get_monitor(i).get_geometry() 形态（并集逻辑不变）
  assert.ok(hasLine(s, "    _g = disp.get_monitor(_i).get_geometry()"), "屏幕尺寸必须来自 Display.get_monitor(i).get_geometry()（真机绑定在场形态）");
  assert.ok(!s.includes(".get_monitor_geometry("), "get_monitor_geometry 调用形态必须绝迹（真机绑定缺席必崩；脚本内注释提及名称不算调用）");
  // 点击穿透（E2 防回归）：PyGObject 该方法签名是三参 (region, offset_x, offset_y)——二参形态运行时
  // 抛 TypeError、被脚本内 except 吞掉只打 SHAPE-FAIL，空 input shape 从未生效，覆盖窗反而拦截用户点击
  assert.ok(s.includes("input_shape_combine_region(cairo.Region(), 0, 0)"), "input shape 必须是三参签名");
  assert.ok(!s.includes("input_shape_combine_region(cairo.Region())"), "二参旧形态必须绝迹");
  // E5 防回归：窗口必须是 POPUP(override-redirect)——WM 管理窗口被 mutter 工作区约束钳离真实位置
  // （贴顶标注实测偏移 ~33px），WM 提示族（keep_above/accept_focus/type_hint 等）必须绝迹
  assert.ok(s.includes("Gtk.Window(type=Gtk.WindowType.POPUP)"), "覆盖窗必须是 POPUP(override-redirect) 窗");
  assert.ok(!s.includes("set_accept_focus("), "WM 提示族对 OR 窗无意义，必须绝迹");
  assert.ok(!s.includes("set_type_hint("), "WM 提示族对 OR 窗无意义，必须绝迹");
  assert.ok(s.includes("set_source_rgba(0.0, 0.0, 0.0, 0.0)"));
  assert.ok(s.includes("RGBA-VISUAL:missing"));
  assert.ok(s.includes("GLib.timeout_add_seconds"));
  // 边距常量在场（§11：MARGIN 只进脚本不进工具文案）
  assert.ok(s.includes("MARGIN = " + lib.ANNOTATE_MARGIN_PX));
  // duration 区间（整行断言防子串误报）：默认 10s、区间两端、越界入参防御钳制
  assert.ok(hasLine(s, "DURATION_S = 10"));
  assert.ok(hasLine(lib.annotateOverlayScript({ marks: [], durationMs: 1000 }), "DURATION_S = 1"));
  assert.ok(hasLine(lib.annotateOverlayScript({ marks: [], durationMs: 60000 }), "DURATION_S = 60"));
  assert.ok(hasLine(lib.annotateOverlayScript({ marks: [], durationMs: 999999 }), "DURATION_S = 60"));
  assert.ok(hasLine(lib.annotateOverlayScript({ marks: [], durationMs: 50 }), "DURATION_S = 1"));
});

test("annotateLaunchCommand：setsid 脱离后台、env 消毒、heredoc 隔离、诊断日志回传", () => {
  const script = lib.annotateOverlayScript({ marks: [{ x: 1, y: 2, w: 3, h: 4 }] });
  const cmd = lib.annotateLaunchCommand({
    script,
    display: ":0",
    xauthority: "/run/user/1000/.mutter-Xwaylandauth.XXXXXX",
  });
  // setsid 脱离会话（缺则 nohup 兜底）+ 后台 & + 单引号界定符 heredoc（stdin 通道不被占用）
  assert.ok(cmd.includes("RUN=setsid"));
  assert.ok(cmd.includes("$RUN python3 - >\"$L\" 2>&1 <<'RS_PY_EOF' &"));
  assert.ok(cmd.includes("GDK_BACKEND=x11 DISPLAY=':0' XAUTHORITY='/run/user/1000/.mutter-Xwaylandauth.XXXXXX'"));
  assert.ok(cmd.includes("\nRS_PY_EOF\n"), "heredoc 界定符成对闭合");
  assert.ok(cmd.includes("RS_ANNOTATE_LOG=$L"), "诊断日志路径经结构化协议回传");
  // 短窗存活确认（false success 堵口）：launch 命令内联 sleep + tail 诊断日志（同一条命令、同一次
  // 连接完成，无第二次连接；SHOWN 门槛解析在 lib 纯函数，见 parseAnnotateAlive 测试）
  assert.ok(cmd.includes("sleep " + lib.ANNOTATE_ALIVE_WAIT_SECONDS), "launch 必须内联短窗 sleep（等 SHOWN 事件落地）");
  assert.ok(cmd.includes("RS_ANNOTATE_ALIVE_BEGIN") && cmd.includes("RS_ANNOTATE_ALIVE_END"), "启动日志尾部必须经哨兵标记回传");
  assert.ok(cmd.includes(`tail -n ${lib.ANNOTATE_ALIVE_TAIL_LINES} "$L"`), "只回传日志尾部（关键行足够判定 SHOWN/traceback）");
  assert.ok(cmd.indexOf("RS_ANNOTATE_LOG=$L") < cmd.indexOf("RS_ANNOTATE_ALIVE_BEGIN"), "LOG 协议行先于确认段（解析顺序稳健）");
  assert.ok(cmd.includes(script), "覆盖窗脚本体必须内联在启动命令中");
  // 注入对抗：display/xauth 的分号/空白/引号/反引号/$() 被白名单剔除（单引号包裹层不可能被逃逸，
  // 残留的纯字母数字拼接串只是无害字面量；env 前缀行不含任何 shell 元字符）
  const evil = lib.annotateLaunchCommand({ script: "pass", display: ":0; rm -rf /", xauthority: "/tmp 'x`$(reboot)" });
  const envLine = evil.split("\n").find((l) => l.includes("$RUN python3"));
  assert.ok(envLine && !envLine.includes(";") && !envLine.includes("$(") && !envLine.includes("`"));
  assert.ok(!evil.includes("rm -rf"));
  assert.ok(envLine.includes("DISPLAY=':0rm-rf'"));
  assert.ok(envLine.includes("XAUTHORITY='/tmpxreboot'"));
  // 空 display/xauth：对应 env 段整体缺席（GDK_BACKEND 恒在）
  const bare = lib.annotateLaunchCommand({ script: "p" });
  assert.ok(bare.startsWith("L=$(mktemp"));
  assert.ok(bare.includes("GDK_BACKEND=x11 $RUN python3"));
  assert.ok(!bare.includes("DISPLAY="));
});

test("annotateEnvDiscoveryCommand/parseAnnotateEnv：级联结构、结构化协议、解析对抗", () => {
  const cmd = lib.annotateEnvDiscoveryCommand();
  // 发现级联：ps 进程行（Xwayland/Xorg 一行同时拿 :N 与 -auth）→ /tmp/.X11-unix 兜底 → XAUTHORITY glob 兜底
  assert.ok(cmd.includes("ps -eo args="));
  assert.ok(cmd.includes("*Xwayland*|*Xorg*) ;;"));
  assert.ok(cmd.includes("/tmp/.X11-unix"));
  assert.ok(cmd.includes("mutter-Xwaylandauth.*"));
  assert.ok(cmd.includes("gdm/Xauthority"));
  assert.ok(cmd.includes("$HOME/.Xauthority"));
  // 结构化协议三件套 + 依赖分级探测（gi → cairo → Region 外来类型 → 屏幕尺寸）
  assert.ok(cmd.includes('echo "RS_ANNOTATE_DISPLAY=$DISP"'));
  assert.ok(cmd.includes("RS_ANNOTATE_NO_SESSION=1"));
  assert.ok(cmd.includes("cairo.Region()"));
  // 自排除：本 ssh 会话自身的命令行含 rs-annotate 字样，不得混入进程行解析
  assert.ok(cmd.includes("*rs-annotate*) continue"));
  // 解析：正常形态（display/xauth/屏幕尺寸/py 全在场）
  const sample = [
    "RS_ANNOTATE_DISPLAY=:0",
    "RS_ANNOTATE_XAUTH=/run/user/1000/.mutter-Xwaylandauth.XXXXXX",
    "RS_ANNOTATE_SCREEN=1920x1080",
    "RS_ANNOTATE_PY=ok",
  ].join("\n");
  assert.deepEqual(lib.parseAnnotateEnv(sample), {
    display: ":0",
    xauthority: "/run/user/1000/.mutter-Xwaylandauth.XXXXXX",
    noSession: false,
    py: "ok",
    screenW: 1920,
    screenH: 1080,
  });
  // NO_SESSION 形态：display/xauth 为空
  const ns = lib.parseAnnotateEnv("RS_ANNOTATE_NO_SESSION=1\nRS_ANNOTATE_PY=none");
  assert.equal(ns.noSession, true);
  assert.equal(ns.display, null);
  assert.equal(ns.xauthority, null);
  // 对抗：空输出/杂讯/CRLF/坏尺寸/缺值——不抛错、零误报
  assert.deepEqual(lib.parseAnnotateEnv(""), { display: null, xauthority: null, noSession: false, py: "none", screenW: 0, screenH: 0 });
  const messy = lib.parseAnnotateEnv("RS_ANNOTATE_PY=ok\r\njunk line\nRS_ANNOTATE_SCREEN=bad\n=zz");
  assert.equal(messy.py, "ok");
  assert.equal(messy.screenW, 0);
  assert.equal(messy.noSession, false);
});

test("annotateEnvDiscoveryCommand 成功路径 exit 0（E1 防回归：真 sh + ps/python3 桩端到端）", (t) => {
  // E1 根因：末命令 `[ "$PY" != ok ] && { ...; exit 62; }` 在条件为假（PY=ok）时 && 整体短路返回 1，
  // 作为脚本末命令其状态即退出码 → 健康真机预检恒失败（exit 1，stderr 为空 → 兜底文案"远程标注失败：
  // exit 1"）。回归架：node 生成脚本 + 本地真 sh 执行，PATH 头注入桩 ps（伪造一行 Xorg 进程，喂饱
  // 发现级联）与桩 python3（各依赖探测级 exit 0，探测回 RS_ANNOTATE_SCREEN）——零网络零真 python。
  // 旧代码此测试必红（成功路径 exit 1）；修后 if + 显式 exit 0 转绿。
  const probe = spawnSync("sh", ["-c", "echo ok"], { encoding: "utf8", windowsHide: true });
  if (probe.error || probe.status !== 0) t.skip("本环境无可用 sh（如裸 Windows CI），跳过真执行回归");
  const dir = path.join(os.tmpdir(), `rs-anno-e1-${process.pid}-${Date.now()}`);
  const bin = path.join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  // 桩 ps：忽略参数，吐一行典型 Xorg 进程（一行同时含 :0 与 -auth，喂饱级联第一步，不触文件系统兜底）
  writeFileSync(bin + "/ps", "#!/bin/sh\necho '/usr/bin/Xorg :0 -auth /run/user/1999/gdm/Xauthority -nolisten tcp vt7'\n");
  // 桩 python3：依赖探测四级（import gi / import cairo / Region conv / 屏幕探测）一律 exit 0，
  // 探测级 stdout 回 RS_ANNOTATE_SCREEN（前三级 stdout 被 >/dev/null 吞，只有探测级被 OUT=$( ) 捕获）
  writeFileSync(bin + "/python3", "#!/bin/sh\necho 'RS_ANNOTATE_SCREEN=1920x1200'\nexit 0\n");
  chmodSync(bin + "/ps", 0o755);
  chmodSync(bin + "/python3", 0o755);
  try {
    const r = spawnSync("sh", ["-c", lib.annotateEnvDiscoveryCommand()], {
      env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH },
      encoding: "utf8",
      timeout: 15000,
      windowsHide: true,
    });
    // 核心断言（E1）：成功路径（PY=ok）必须 exit 0——旧代码此处 status=1 恒红
    assert.equal(r.status, 0, `成功路径退出码必须为 0（旧代码恒 1）；stderr=${r.stderr?.trim()}`);
    // 成功路径 stderr 干净：无 dep 分级标记、无杂音
    assert.equal((r.stderr ?? "").trim(), "");
    // 结构化协议全家桶在 stdout（发现结果可被 parseAnnotateEnv 直接消费）
    assert.ok(r.stdout.includes("RS_ANNOTATE_DISPLAY=:0"), "桩 ps 伪造的 Xorg 行应解析出 :0");
    assert.ok(r.stdout.includes("RS_ANNOTATE_XAUTH=/run/user/1999/gdm/Xauthority"), "-auth 路径应随行捕获");
    assert.ok(r.stdout.includes("RS_ANNOTATE_SCREEN=1920x1200"), "探测级 stdout 应透传");
    assert.ok(r.stdout.includes("RS_ANNOTATE_PY=ok"), "依赖四级全通应置 ok");
    const env = lib.parseAnnotateEnv(r.stdout);
    assert.equal(env.py, "ok");
    assert.equal(env.display, ":0");
    assert.equal(env.screenW, 1920);
    assert.equal(env.screenH, 1200);
    assert.equal(env.noSession, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("annotateEnvDiscoveryCommand 缺依赖路径 exit 62 + stderr dep 标记（E1 同架负路径）", (t) => {
  // 与上一测试同架，桩 python3 一律 exit 3（四级探测全失败）→ PY=none → dep none → exit 62。
  // 钉住负路径语义不被 E1 修复（if + exit 0）波及：62 与 dep 标记是 classifyAnnotateFailure 的判据。
  const probe = spawnSync("sh", ["-c", "echo ok"], { encoding: "utf8", windowsHide: true });
  if (probe.error || probe.status !== 0) t.skip("本环境无可用 sh，跳过真执行回归");
  const dir = path.join(os.tmpdir(), `rs-anno-e1neg-${process.pid}-${Date.now()}`);
  const bin = path.join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(bin + "/ps", "#!/bin/sh\necho '/usr/bin/Xorg :0 -auth /run/user/1999/gdm/Xauthority'\n");
  writeFileSync(bin + "/python3", "#!/bin/sh\nexit 3\n");
  chmodSync(bin + "/ps", 0o755);
  chmodSync(bin + "/python3", 0o755);
  try {
    const r = spawnSync("sh", ["-c", lib.annotateEnvDiscoveryCommand()], {
      env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH },
      encoding: "utf8",
      timeout: 15000,
      windowsHide: true,
    });
    assert.equal(r.status, 62);
    assert.ok((r.stderr ?? "").includes("dep none"), "stderr 必须带 dep 分级标记");
    assert.ok((r.stdout ?? "").includes("RS_ANNOTATE_PY=none"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("annotateDuration 统一口径（E3 防回归）：非有限数回默认+注明、越界含 0/负值钳制+注明、区间内原样", () => {
  // 区间内原样、无注明；缺省 = 默认值
  assert.deepEqual(lib.annotateDuration(10000), { ms: 10000, note: "" });
  assert.deepEqual(lib.annotateDuration(lib.ANNOTATE_DEFAULT_DURATION_MS), { ms: lib.ANNOTATE_DEFAULT_DURATION_MS, note: "" });
  assert.deepEqual(lib.annotateDuration(undefined), { ms: lib.ANNOTATE_DEFAULT_DURATION_MS, note: "" });
  // 正值越界：钳到边界 + 注明（既有口径保持）
  assert.equal(lib.annotateDuration(999999).ms, lib.ANNOTATE_MAX_DURATION_MS);
  assert.ok(lib.annotateDuration(999999).note.includes("钳制"));
  assert.equal(lib.annotateDuration(50).ms, lib.ANNOTATE_MIN_DURATION_MS);
  assert.ok(lib.annotateDuration(50).note.includes("钳制"));
  // 0/负值也是越界：与正值越界同口径——钳到下限 + 注明（旧代码静默回默认无注明，此断言旧代码必红）
  assert.equal(lib.annotateDuration(0).ms, lib.ANNOTATE_MIN_DURATION_MS);
  assert.ok(lib.annotateDuration(0).note.includes("钳制"));
  assert.equal(lib.annotateDuration(-500).ms, lib.ANNOTATE_MIN_DURATION_MS);
  assert.ok(lib.annotateDuration(-500).note.includes("钳制"));
  // 非有限数（NaN/±Infinity/非数值型）无法钳制：回默认 + 注明（旧代码静默回默认，此断言旧代码必红）
  assert.equal(lib.annotateDuration(NaN).ms, lib.ANNOTATE_DEFAULT_DURATION_MS);
  assert.ok(lib.annotateDuration(NaN).note.includes("默认"));
  assert.equal(lib.annotateDuration(Infinity).ms, lib.ANNOTATE_DEFAULT_DURATION_MS);
  assert.ok(lib.annotateDuration(Infinity).note.includes("默认"));
  assert.equal(lib.annotateDuration("abc").ms, lib.ANNOTATE_DEFAULT_DURATION_MS);
  assert.ok(lib.annotateDuration("abc").note.includes("默认"));
});

test("classifyAnnotateFailure：五类定形文案矩阵（stderr 标记主判据、退出码兜底）", () => {
  // 1) 无图形会话（标记/退出码双判据；文案与 screenshot 的 no-session 语义呼应，含兜底建议）
  const ns = lib.classifyAnnotateFailure("no-session\n", 61);
  assert.ok(ns.includes("没有活动图形会话") && ns.includes("xvfb"));
  assert.ok(lib.classifyAnnotateFailure("", 61).includes("没有活动图形会话"));
  // 2) 缺 python3-gi
  const gi = lib.classifyAnnotateFailure("dep none\n", 62);
  assert.ok(gi.includes("python3-gi") && gi.includes("apt install"));
  assert.ok(lib.classifyAnnotateFailure("ModuleNotFoundError: No module named 'gi'", undefined).includes("python3-gi"));
  // 3) 缺 python3-gi-cairo（分级标记两形态 + Region KeyError 形态）
  const cairo = lib.classifyAnnotateFailure("dep gi\n", 62);
  assert.ok(cairo.includes("python3-gi-cairo"));
  assert.ok(lib.classifyAnnotateFailure("dep gi-cairo\n", 62).includes("python3-gi-cairo"));
  assert.ok(lib.classifyAnnotateFailure("KeyError: 'could not find foreign type Region'", undefined).includes("python3-gi-cairo"));
  // 4) rgba visual 缺失（合成器不支持合成；标记/退出码双判据）
  const rgba = lib.classifyAnnotateFailure("RGBA-VISUAL:missing", 63);
  assert.ok(rgba.includes("rgba visual") && rgba.includes("合成"));
  assert.ok(lib.classifyAnnotateFailure("", 63).includes("rgba visual"));
  // 5) 会话属主/xauth（dep screen 分级 + cannot open display 形态）
  const disp = lib.classifyAnnotateFailure("cannot open display :0", undefined);
  assert.ok(disp.includes("会话属主") && disp.includes("xauth"));
  assert.ok(lib.classifyAnnotateFailure("dep screen\n", 62).includes("会话属主"));
  // 兜底：其他错误带 stderr 摘录 / 纯退出码
  const other = lib.classifyAnnotateFailure("Traceback (most recent call last)", 1);
  assert.ok(other.includes("远程标注失败") && other.includes("Traceback"));
  assert.ok(lib.classifyAnnotateFailure("", 9).includes("exit 9"));
});

test("parseAnnotateAlive/annotateAliveFailureMessage：SHOWN 门槛两分支、traceback、哨兵缺失对抗", () => {
  const okStdout = [
    "RS_ANNOTATE_LAUNCH=1 RS_ANNOTATE_LOG=/tmp/rs-annotate-abc",
    "RS_ANNOTATE_ALIVE_BEGIN",
    "BACKEND:x11",
    "RGBA-VISUAL:ok",
    "SCREEN:1920x1200",
    "SCALE:1.2000,1.3333",
    "XID:0x3c00007",
    "SHOWN:1",
    "RS_ANNOTATE_ALIVE_END",
  ].join("\n");
  // 成功分支：SHOWN 在场且无 traceback
  const alive = lib.parseAnnotateAlive(okStdout);
  assert.equal(alive.shown, true);
  assert.equal(alive.traceback, false);
  assert.ok(alive.logTail.includes("SCREEN:1920x1200"));
  // CRLF 容忍（ssh 通道个别包装层可能带 \r）
  assert.equal(lib.parseAnnotateAlive(okStdout.replaceAll("\n", "\r\n")).shown, true);
  // 失败分支 1：SHOWN 缺席（GTK 未在短窗内 map / 启动即挂）→ 文案带 SHOWN 门槛语义 + 日志摘录
  const noShown = lib.parseAnnotateAlive(okStdout.replace("SHOWN:1\n", ""));
  assert.equal(noShown.shown, false);
  const noShownMsg = lib.annotateAliveFailureMessage(noShown);
  assert.ok(noShownMsg.includes("SHOWN"), "SHOWN 缺席分支文案必须点名门槛");
  assert.ok(noShownMsg.includes("SCALE:1.2000,1.3333"), "失败文案必须附日志关键行摘录");
  // 失败分支 2：traceback 在场（即便 SHOWN 也在场——map 后延迟崩溃同样不可回执成功）
  const tbStdout = okStdout.replace(
    "XID:0x3c00007",
    'Traceback (most recent call last):\n  File "<stdin>", line 21, in <module>\nAttributeError: oops',
  );
  const tb = lib.parseAnnotateAlive(tbStdout);
  assert.deepEqual({ shown: tb.shown, traceback: tb.traceback }, { shown: true, traceback: true });
  const tbMsg = lib.annotateAliveFailureMessage(tb);
  assert.ok(tbMsg.includes("AttributeError") && tbMsg.includes("Traceback"), "traceback 分支附崩溃关键行");
  // 崩溃形态（E4 真机原样）：Traceback 头行 + AttributeError 是判据子串
  const e4 = lib.parseAnnotateAlive(
    "RS_ANNOTATE_ALIVE_BEGIN\nTraceback (most recent call last):\nAttributeError: 'X11Display' object has no attribute 'get_monitor_geometry'\nRS_ANNOTATE_ALIVE_END",
  );
  assert.equal(e4.traceback, true);
  // 从 stdin 跑的语法错误无 Traceback 头行：File "<stdin>"/SyntaxError 形态也判崩溃
  assert.equal(
    lib.parseAnnotateAlive('RS_ANNOTATE_ALIVE_BEGIN\n  File "<stdin>", line 5\nSyntaxError: invalid syntax\nRS_ANNOTATE_ALIVE_END').traceback,
    true,
  );
  assert.equal(lib.parseAnnotateAlive("RS_ANNOTATE_ALIVE_BEGIN\nGtk-WARNING **: cannot open display\nRS_ANNOTATE_ALIVE_END").traceback, false,
    "GTK 警告不算 traceback（判据收窄防误杀）");
  // 对抗：哨兵缺失/空 stdout → 未确认（shown=false），不抛错
  assert.deepEqual(lib.parseAnnotateAlive(""), { shown: false, traceback: false, logTail: "" });
  const junk = lib.parseAnnotateAlive("RS_ANNOTATE_LAUNCH=1 RS_ANNOTATE_LOG=/tmp/x");
  assert.equal(junk.shown, false);
  assert.ok(lib.annotateAliveFailureMessage(junk).includes("SHOWN"), "哨兵缺失=未确认，走 SHOWN 缺席分支");
  // 摘录保尾截断：行数封顶 EXCERPT 常量，最近行（最接近崩溃点）保留
  const long = lib.parseAnnotateAlive(
    ["RS_ANNOTATE_ALIVE_BEGIN", ...Array.from({ length: 30 }, (_, i) => "line" + i), "RS_ANNOTATE_ALIVE_END"].join("\n"),
  );
  const longMsg = lib.annotateAliveFailureMessage(long);
  const excerptLines = longMsg.split("\n").filter((l) => l.startsWith("line"));
  assert.ok(excerptLines.length <= lib.ANNOTATE_ALIVE_EXCERPT_LINES, "摘录行数封顶");
  assert.ok(longMsg.includes("line29"), "摘录保尾");
});

// ---------- UA 域（--ua* Windows 远程 GUI 自动化，1.1.0） ----------
const mouse2Path = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "tools", "mouse2.ps1");
const mouse2 = readFileSync(mouse2Path, "utf8");

test("uaDirFor：显式 uaDir 覆盖 > root+/ua 派生，尾斜杠剥除，两者皆无报错", () => {
  assert.equal(lib.uaDirFor({ uaDir: "/c/Users/Neko/ua" }), "/c/Users/Neko/ua");
  assert.equal(lib.uaDirFor({ uaDir: "/c/Users/Neko/ua/" }), "/c/Users/Neko/ua");
  assert.equal(lib.uaDirFor({ uaDir: "   ", root: "/srv/app" }), "/srv/app/ua");
  assert.equal(lib.uaDirFor({ root: "/srv/app/" }), "/srv/app/ua");
  assert.equal(lib.uaDirFor({ uaDir: "/x", root: "/srv/app" }), "/x"); // 显式优先于派生
  assert.throws(() => lib.uaDirFor({}), /无法确定 uaDir/);
  assert.throws(() => lib.uaDirFor(null), /无法确定 uaDir/);
});

test("uaDirWindows：POSIX → Windows 形态换算、已是 Windows 形态原样归一斜杠", () => {
  assert.equal(lib.uaDirWindows("/c/Users/Neko/ua"), "C:\\Users\\Neko\\ua");
  assert.equal(lib.uaDirWindows("\\c\\Users\\Neko\\ua"), "C:\\Users\\Neko\\ua");
  assert.equal(lib.uaDirWindows("C:\\Users\\Neko\\ua"), "C:\\Users\\Neko\\ua");
  assert.equal(lib.uaDirWindows("C:/Users/Neko/ua"), "C:\\Users\\Neko\\ua");
});

test("uaLogProblems：EXC 词与 -FAIL 行命中、正常日志行零误报（与 mouse2.ps1 落盘约定两端同源）", () => {
  const log = [
    "12:00:00.000 screen=1920x1080 cursor=100,200",
    "12:00:01.000 LAUNCH 2026-12-05T12:00:00 exe=notepad args=",
    "12:00:02.000 appclick win=notepad shot(300,200) scale(1,1) -> phys(300,200) activated=True",
    "12:00:03.000 EXC no-appshot-meta for notepad",
    "12:00:04.000 appshot-FAIL window-not-found: mspaint",
  ].join("\n");
  const problems = lib.uaLogProblems(log);
  assert.equal(problems.length, 2);
  assert.ok(problems[0].includes("EXC"));
  assert.ok(problems[1].includes("appshot-FAIL"));
  // 正常行（含 activated=True、时间戳前缀）不误报；空/null 对抗
  assert.deepEqual(lib.uaLogProblems("screen=1920x1080\nkey vk=13"), []);
  assert.equal(lib.uaLogProblems("12:00:00.000 EXC start-failed: x\r\n").length, 1); // \r 容忍
  assert.deepEqual(lib.uaLogProblems(null), []);
  assert.deepEqual(lib.uaLogProblems(""), []);
});

test("normalizeUaSteps：appshot/shot 的 name 剥 .png（大写 .PNG 同剥）+ 白名单校验；其余步骤与缺失 name 不动", () => {
  const ctx = { die: (m, c) => { throw Object.assign(new Error(m), { exitCode: c }); } };
  const steps = [
    { t: "appshot", win: "notepad", name: "demo1.png" },
    { t: "shot", name: "full-2" },
    { t: "appclick", win: "notepad", x: 1, y: 2 },
    { t: "wait", ms: 800 },
    { t: "shot", name: "x.PNG" },
  ];
  const out = lib.normalizeUaSteps(ctx, steps);
  assert.equal(out[0].name, "demo1");
  assert.equal(out[1].name, "full-2");
  assert.deepEqual(out[2], { t: "appclick", win: "notepad", x: 1, y: 2 });
  assert.deepEqual(out[3], { t: "wait", ms: 800 });
  assert.equal(out[4].name, "x");
  // name 缺失/空：原样透传（远端既有宽容行为 out/.png，不在推送前引入新报错）
  const keep = lib.normalizeUaSteps(ctx, [{ t: "shot" }, { t: "appshot", win: "w", name: "" }]);
  assert.equal(keep[0].name, undefined);
  assert.equal(keep[1].name, "");
  // 非法 name：die exit 2（用法错误，与 --uashot 单步糖衣同一校验）
  assert.throws(() => lib.normalizeUaSteps(ctx, [{ t: "shot", name: "a/b" }]), /产物名/);
  // 非破坏性：原数组不被原地改写
  assert.equal(steps[0].name, "demo1.png");
});

test("mouse2.ps1：资产根由 $PSScriptRoot 派生、硬编码机器路径绝迹（1.1.0 防回归——硬编码曾使非默认 uaDir 部署读不到 steps2.json、done 标记写不出，本端恒超时 exit 4）", () => {
  assert.ok(mouse2.includes("$ua  = $PSScriptRoot"));
  assert.ok(!/C:\\+Users\\+[A-Za-z]/i.test(mouse2), "不得残留任何硬编码用户目录");
  // 协议文件名两端同源：steps2.json 读入、log2.txt / done2.txt 写出（与 lib/ua.mjs 轮询约定一致）
  assert.ok(mouse2.includes('"$ua\\steps2.json"'));
  assert.ok(mouse2.includes("log2.txt"));
  assert.ok(mouse2.includes("done2.txt"));
});

test("mouse2.ps1：appclick/appdbl/aprclick 三步共用 Resolve-AppStep（换算单源），-FAIL 动词前缀保持各自形态（uaLogProblems 判据面）", () => {
  assert.ok(mouse2.includes("function Resolve-AppStep"));
  assert.equal((mouse2.match(/Resolve-AppStep \$s/g) || []).length, 3);
  for (const verb of ["appclick", "appdbl", "aprclick"]) {
    assert.ok(mouse2.includes(`"${verb}-FAIL window-not-found: " + $s.win`));
  }
  // 截图坐标→物理坐标换算公式只出现一次（提取前曾三处复制）
  assert.equal((mouse2.match(/m\.rect\.w \/ \[double\]\$m\.imgw/g) || []).length, 1);
});

test("mouse2.ps1 语法自检：PowerShell 在场时经 AST Parser 解析（对应 screenshot 级联 sh -n / portal py_compile 的先例；无 powershell 环境跳过）", () => {
  const r = spawnSync("powershell", ["-NoProfile", "-Command",
    `$err=$null; [void][System.Management.Automation.Language.Parser]::ParseFile('${mouse2Path}', [ref]$null, [ref]$err); if($err.Count -eq 0){'OK'}else{'ERR ' + $err.Count}`],
    { encoding: "utf8", timeout: 60000 });
  if (r.error || (r.stdout ?? "").trim() === "") return; // PowerShell 缺席的环境（Linux CI）跳过
  assert.ok((r.stdout ?? "").trim().startsWith("OK"), `语法错误：${r.stdout}`);
});
