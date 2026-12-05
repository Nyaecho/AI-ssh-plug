// UA 域：VM 内 GUI 自动化（Windows 远程专用，--ua* 动词族，1.1.0 引入）。
// 远端资产 = <uaDir>/ 下的 mouse2.ps1（v2 步骤引擎，读 steps2.json 执行并写 out/log2.txt +
// out/done2.txt）+ 两个 wscript 启动器 vbs + schtasks 交互任务 umouse2/uajob（/it /rl HIGHEST，
// 任务在控制台会话跑，GUI 可见——ssh 会话直拉 GUI 无桌面，这就是 uajob/job.ps1 存在的理由）。
// 本模块只做：资产推送（stdin 流 cat >，复用 remote-fs 的转义纪律）、任务触发与 done 轮询、
// 日志/元数据/产物（PNG）拉回、失败分类（EXC/-FAIL）。窗口截图坐标系→物理坐标的换算在远端
// mouse2.ps1 内完成（appclick 族步骤读最近一次 appshot 的元数据），本端不重复实现。
// MSYS 路径转换坑：远端默认 shell 是 Git Bash，schtasks/taskkill 等 native exe 的 /开关 会被
// MSYS 运行时改写成 Git 安装路径（/query → C:/Program Files/Git/query，真机实测）。所有远端
// native 命令统一加 MSYS_NO_PATHCONV=1（Git for Windows）+ MSYS2_ARG_CONV_EXCL='*'（MSYS2）
// 双保险前缀；bash 重定向目标（/dev/null）不经 spawn argv，不受转换影响。
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { sshRun, DEFAULT_TIMEOUT_MS } from "./ssh.mjs";
import { remoteParent, shQuote } from "./remote-fs.mjs";
import { isActive, resolveConfig } from "./config.mjs";
import { isPng } from "./screenshot.mjs";
import { notConfiguredMessage, shotDirFor } from "./rssh.mjs";

// ---------- 协议常量 ----------
export const UA_TASK_MOUSE = "umouse2"; // 步骤引擎任务（跑 mouse2.ps1，done 标记 done2.txt）
export const UA_TASK_JOB = "uajob";     // GUI 启动任务（跑 job.ps1，done 标记 done.txt）
export const UA_EXIT_TIMEOUT = 4;       // done 标记超时（任务没跑完/没跑）
export const UA_EXIT_EXC = 3;           // 日志含 EXC（步骤异常）或 -FAIL（窗口找不到）
export const UA_EXIT_NORUN = 10;        // 远端 shell 通道的 schtasks /run 失败退出码（任务不存在）；
                                        // 本端 runOrDie 解析 UASTATUS=NORUN 后统一映射为用户可见的 exit 2
// 轮询节奏：250ms × 120 步 = 默认 30s 窗口；批量步骤按 wait 总和放宽（上限 120s）
const UA_POLL_STEP_MS = 250;
const UA_POLL_STEPS_DEFAULT = 120;
const UA_POLL_STEPS_MAX = 480;

// ---------- 路径 ----------
// uaDir 解析：config.uaDir 显式覆盖 > config.root 去尾斜杠 + /ua。都是远程 POSIX 形态
// （/c/Users/Neko/ua），因为所有 UA 远端命令都跑在 Git Bash 里
export function uaDirFor(config) {
  const explicit = typeof config?.uaDir === "string" ? config.uaDir.trim().replace(/\/+$/, "") : "";
  if (explicit !== "") return explicit;
  const root = typeof config?.root === "string" ? config.root.trim().replace(/\/+$/, "") : "";
  if (root === "") {
    throw new Error("无法确定 uaDir：配置既无 uaDir 也无 root。用 rssh --set root=/远程/路径 或 rssh --set uaDir=/远程/ua 路径 指定");
  }
  return root + "/ua";
}

// POSIX uaDir → Windows 形态（写 vbs / job.ps1 用——它们被 wscript/PowerShell 以原生进程消费）。
// /c/Users/Neko/ua → C:\Users\Neko\ua；已是 Windows 形态则原样归一斜杠
export function uaDirWindows(uaDir) {
  const s = String(uaDir ?? "").replaceAll("/", "\\");
  if (/^[A-Za-z]:\\/.test(s)) return s;
  const m = /^\\?([A-Za-z])\\(.*)$/.exec(s);
  if (m) return `${m[1].toUpperCase()}:\\${m[2]}`;
  return s;
}

// PowerShell 单引号字面量转义（'' 表示一个 '）
function psQuote(s) {
  return `'${String(s).replace(/'/g, "''")}'`;
}

// schtasks /tr 值里的任务动作：wscript.exe "<win 路径>"——引号内嵌由 bash 单引号整体保护，
// 真机已验证含空格路径时引号原样入库存活
function taskActionTr(uaDir, vbsName) {
  return `wscript.exe "${uaDirWindows(uaDir)}\\${vbsName}"`;
}

// wscript 启动器：隐藏窗口拉起 PowerShell 跑指定脚本（schtasks 直接跑 powershell 会闪黑窗）
function launcherVbs(uaDir, psName) {
  return [
    `Set sh = CreateObject("WScript.Shell")`,
    `sh.Run "powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ""${uaDirWindows(uaDir)}\\${psName}""", 0, True`,
    "",
  ].join("\n");
}

// 本地产物目录：<workspace>/.zcode/shot/ua/（与 --shot 同目录纪律，scratch 性质可随手清理）
export function uaLocalDirFor(workspaceDir) {
  return path.join(shotDirFor(workspaceDir), "ua");
}

// ---------- 远端原语 ----------
// 推文件（stdin 流 cat >；刻意不走 putFileCommand 的 sudo 分支——ua 目录必须归交互用户所有，
// root 属主的脚本/产物会让交互会话里的 mouse2.ps1 写不进 out/）
async function uaPutFile(config, file, content) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content ?? ""), "utf8");
  const r = await sshRun(config, `mkdir -p ${shQuote(remoteParent(file))} && cat > ${shQuote(file)}`, {
    input: buf,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  });
  if (r.failed || r.code !== 0) {
    throw new Error(`推送 ${file} 失败：${(r.stderr ?? "").trim() || `exit ${r.code}`}`);
  }
  return buf.length;
}

// 读远端文件（raw 字节）；失败/不存在返回 null（调用方决定报错形态）
async function uaReadFile(config, file) {
  const r = await sshRun(config, `cat -- ${shQuote(file)}`, { raw: true, timeoutMs: DEFAULT_TIMEOUT_MS });
  if (r.failed || r.code !== 0 || !r.stdoutBuf || r.stdoutBuf.length === 0) return null;
  return r.stdoutBuf;
}

// 读远端文本（PS5 的 UTF8 落盘带 BOM，剥掉再 parse）
async function uaReadText(config, file) {
  const buf = await uaReadFile(config, file);
  if (buf === null) return null;
  return buf.toString("utf8").replace(/^\uFEFF/, "");
}

// 触发 schtasks 任务并轮询 done 标记。命令形态（顺序有讲究）：/end 清残留实例 → rm done 标记
// （防上一轮残留在竞态窗口被误读）→ /run → 250ms 步进轮询。状态行 echo 到 stdout、退出码
// 双通道同源（NORUN=10 / TIMEOUT=4），调用方两头都可判。
function runTaskCommand(uaDir, task, doneFile, pollSteps) {
  const done = `${uaDir}/out/${doneFile}`;
  const pre = "MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*'";
  return [
    `${pre} schtasks /end /tn ${task} >/dev/null 2>&1`,
    `rm -f ${shQuote(done)}`,
    `${pre} schtasks /run /tn ${task} >/dev/null 2>&1 || { echo UASTATUS=NORUN; exit ${UA_EXIT_NORUN}; }`,
    `n=0; while [ $n -lt ${pollSteps} ]; do [ -f ${shQuote(done)} ] && break; sleep 0.25; n=$((n+1)); done`,
    `if [ -f ${shQuote(done)} ]; then echo UASTATUS=OK; else echo UASTATUS=TIMEOUT; exit ${UA_EXIT_TIMEOUT}; fi`,
  ].join("\n");
}

// 触发+轮询，返回 { status: "OK"|"TIMEOUT"|"NORUN" }。ssh 层失败（255）向上抛给调用方按
// 基础设施错误处理
async function uaRunTask(config, { uaDir, task, doneFile, pollSteps = UA_POLL_STEPS_DEFAULT }) {
  const r = await sshRun(config, runTaskCommand(uaDir, task, doneFile, pollSteps), {
    timeoutMs: pollSteps * UA_POLL_STEP_MS + 15000,
  });
  if (r.failed) throw new Error(`ssh 执行失败（触发 ${task}）：${(r.stderr ?? "").trim() || "exit 255"}`);
  const status = /UASTATUS=(\w+)/.exec(r.stdout ?? "")?.[1] ?? (r.code === 0 ? "OK" : "UNKNOWN");
  return { status, code: r.code };
}

// 读执行日志（out/log2.txt 全文；joblog.txt 同函数）
async function uaReadLog(config, uaDir, logName) {
  return await uaReadText(config, `${uaDir}/out/${logName}`);
}

// 失败分类（与 mouse2.ps1 的落盘约定两端同源）：异常行以 EXC 开头（带时间戳前缀，词匹配）、
// 窗口找不到的行含 "<step>-FAIL"。返回命中的行列表
export function uaLogProblems(logText) {
  return String(logText ?? "")
    .split("\n")
    .map((l) => l.replace(/\r$/, ""))
    .filter((l) => /\bEXC\b/.test(l) || /-FAIL(\s|:|$)/.test(l));
}

// 批量步骤的轮询窗口：30s 下限，wait 步总和 + 20s 操作余量放宽，120s 封顶
function pollStepsFor(steps) {
  const waitMs = (steps ?? []).reduce((acc, s) => acc + (s?.t === "wait" ? Math.max(0, Number(s.ms) || 0) : 0), 0);
  return Math.min(UA_POLL_STEPS_MAX, Math.max(UA_POLL_STEPS_DEFAULT, Math.ceil((waitMs + 20000) / UA_POLL_STEP_MS)));
}

// 公共收尾：打印日志、按问题分类退出。返回日志原文（调用方还有机会继续拉产物）
async function finishWithLog(ctx, config, uaDir, logName, label) {
  const log = (await uaReadLog(config, uaDir, logName)) ?? "";
  if (log !== "") process.stdout.write(log.endsWith("\n") ? log : log + "\n");
  const problems = uaLogProblems(log);
  if (problems.length > 0) {
    ctx.die(`${label}：远端日志有 ${problems.length} 条异常（EXC=步骤异常 / -FAIL=窗口找不到，见上方日志原文）。常见根因：窗口未启动（先 --ualaunch）、win 名不匹配（tasklist | grep -i <名> 核对进程名/标题）。`, UA_EXIT_EXC);
  }
  return log;
}

// 触发+分类的公共前半段：NORUN → setup 指引（exit 2）；TIMEOUT → exit 4。返回即成功
async function runOrDie(ctx, config, uaDir, { task, doneFile, pollSteps, logName, label }) {
  let run;
  try {
    run = await uaRunTask(config, { uaDir, task, doneFile, pollSteps });
  } catch (err) {
    ctx.die(err.message, 1);
  }
  if (run.status === "NORUN") {
    ctx.die(`远端还没有 ${task} 计划任务（或 schtasks 不可用）。先执行一次：rssh --ua-setup`, 2);
  }
  if (run.status !== "OK") {
    await finishWithLog(ctx, config, uaDir, logName, label);
    ctx.die(`${label}：轮询 ${Math.round((pollSteps * UA_POLL_STEP_MS) / 1000)}s 内未见到 done 标记（exit ${UA_EXIT_TIMEOUT}）。可能：GUI 程序启动过慢（加大 wait 重试）、远端会话被锁屏、任务被安全策略拦截（在 VM 上手动 schtasks /run /tn ${task} 核对）。`, UA_EXIT_TIMEOUT);
  }
}

// ---------- 步骤构建（糖衣动词的单步 payload） ----------
function numOrDie(ctx, v, what) {
  const n = Number(v);
  if (!Number.isFinite(n)) ctx.die(`${what} 必须是数字，收到「${v}」`, 2);
  return Math.round(n);
}

// --uauni 入参：十进制码点（65）或单字符（A）
function uniCodeOrDie(ctx, v) {
  if (/^\d+$/.test(String(v))) {
    const n = Number(v);
    if (n < 0 || n > 65535) ctx.die(`unicode 码点超出范围（0-65535）：${v}`, 2);
    return n;
  }
  const s = String(v);
  if (Array.from(s).length !== 1) ctx.die(`--uauni 收一个字符或十进制码点，收到「${v}」`, 2);
  return s.codePointAt(0);
}

function stepsFromArgs(ctx, tokens) {
  // --ua 的 rest：首个非 flag = 本地 json 路径；--ua-pull = 拉回产物开关
  const rest = [];
  const flags = {};
  for (const t of tokens) {
    if (t === "--ua-pull") flags.pull = true;
    else if (/^--/.test(t)) ctx.die(`--ua 未知 flag「${t}」（仅支持 --ua-pull）`, 2);
    else rest.push(t);
  }
  if (rest.length !== 1) {
    ctx.die("用法：rssh --ua <本地steps.json> [--ua-pull]——批量执行步骤，--ua-pull 把步骤里的 name 产物 PNG 拉回 .zcode/shot/ua/", 2);
  }
  let steps;
  try {
    steps = JSON.parse(readFileSync(path.resolve(rest[0]), "utf8"));
  } catch (err) {
    ctx.die(`steps 文件不可读或非合法 JSON：${rest[0]}（${err.message}）`, 2);
  }
  if (!Array.isArray(steps) || steps.some((s) => !s || typeof s.t !== "string")) {
    ctx.die(`steps 必须是 [{t:...},...] 数组（元素含 t 字段）。步骤类型见 SKILL.md --ua 段`, 2);
  }
  return { steps, pull: flags.pull === true };
}

// 从步骤里收集产物 PNG 名（appshot/shot 的 name 字段）
function pngNamesInSteps(steps) {
  const names = [];
  for (const s of steps ?? []) {
    if ((s.t === "appshot" || s.t === "shot") && typeof s.name === "string" && s.name !== "") names.push(s.name);
  }
  return names;
}

// 步骤产物名规范化：mouse2.ps1 的 appshot/shot 步骤自己给 name 追加 ".png" 落盘（out/<name>.png），
// 所以步骤里的 name 与远端文件主干必须不带扩展名；用户顺手写 "x.png" 也容忍（剥掉）
function uaStepName(ctx, raw, fallback = "") {
  let s = String(raw ?? "").trim() || fallback;
  if (s.toLowerCase().endsWith(".png")) s = s.slice(0, -4);
  if (!/^[\w.-]{1,40}$/.test(s)) ctx.die(`产物名仅限字母/数字/_/-/.（≤40 字符），收到「${raw}」`, 2);
  return s;
}

// 批量步骤推送前的规范化（--ua 入口；单步糖衣 --uashot 在构建 steps 时已过同一函数）：
// appshot/shot 的 name 非 0 时经 uaStepName——远端按 out/<name>.png 追加扩展名落盘，
// name 带 ".png" 会在远端落成 x.png.png 而本端拉取按剥后主干读 x.png，两头错位拉空
// （1.1.0 修正）。name 缺失/空保持原样（远端既有宽容行为：落 out/.png，不引入新报错）
export function normalizeUaSteps(ctx, steps) {
  return (steps ?? []).map((s) =>
    s && typeof s.name === "string" && s.name !== "" && (s.t === "appshot" || s.t === "shot")
      ? { ...s, name: uaStepName(ctx, s.name) }
      : s,
  );
}

// ---------- 动词实现 ----------
async function uaSetup(ctx, config, uaDir, pluginRoot) {
  const asset = path.join(pluginRoot, "tools", "mouse2.ps1");
  let engine;
  try {
    engine = readFileSync(asset);
  } catch {
    ctx.die(`插件资产缺失：${asset}（--ua-setup 从插件 tools/mouse2.ps1 推送引擎；请确认插件完整安装）`, 1);
  }
  let pushed = [];
  try {
    pushed = [
      `${uaDir}/mouse2.ps1（${await uaPutFile(config, `${uaDir}/mouse2.ps1`, engine)} 字节，来自插件 tools/）`,
      `${uaDir}/runmouse2.vbs（${await uaPutFile(config, `${uaDir}/runmouse2.vbs`, launcherVbs(uaDir, "mouse2.ps1"))} 字节）`,
      `${uaDir}/runjob.vbs（${await uaPutFile(config, `${uaDir}/runjob.vbs`, launcherVbs(uaDir, "job.ps1"))} 字节）`,
      `${uaDir}/out/（${await uaPutFile(config, `${uaDir}/out/.keep`, "")} 字节 .keep，out 目录就绪）`,
    ];
  } catch (err) {
    ctx.die(err.message, 1);
  }
  // 两个交互任务幂等重建（/f 覆盖；/it=仅交互会话可跑、/rl HIGHEST=高完整性，GUI 注入必需）。
  // /tr 值内嵌引号由 bash 单引号整体保护（真机验证含空格路径存活）；触发器用 onlogon（免 /st，
  // 无"早于当前时间"警告）。native schtasks 的中文输出是控制台码页（GBK）字节，rssh 文本通道按
  // UTF-8 解会成乱码——成功路径只按退出码回报；失败路径经远端 iconv 转 UTF-8 后原样带回
  const pre = "MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*'";
  const tasks = [
    [UA_TASK_MOUSE, "runmouse2.vbs"],
    [UA_TASK_JOB, "runjob.vbs"],
  ];
  const done = [];
  for (const [task, psName] of tasks) {
    const cmd = [
      `out=$(${pre} schtasks /create /tn ${task} /tr ${shQuote(taskActionTr(uaDir, psName))} /sc onlogon /rl HIGHEST /it /f 2>&1); rc=$?`,
      `if [ $rc -ne 0 ]; then printf '%s\\n' "$out" | iconv -f GBK -t UTF-8 2>/dev/null || printf '%s\\n' "$out"; exit $rc; fi`,
      `echo TASK-CREATED ${task}`,
    ].join("\n");
    const r = await sshRun(config, cmd, { timeoutMs: DEFAULT_TIMEOUT_MS });
    if (r.failed || r.code !== 0) {
      ctx.die(`创建计划任务 ${task} 失败（exit ${r.code}）：${(r.stdout ?? "").trim() || (r.stderr ?? "").trim() || "无输出"}。可在 VM 上手动核对 schtasks /query /tn ${task}`, 1);
    }
    done.push(task);
  }
  process.stdout.write(
    `UA 资产就绪（uaDir=${uaDir}）\n` +
    pushed.map((p) => `  + ${p}`).join("\n") + "\n" +
    done.map((t) => `  + 计划任务 ${t}：已创建/更新（wscript 隐藏拉起 PowerShell；/it /rl HIGHEST，onlogon 触发，/run 手动驱动）`).join("\n") + "\n" +
    `用法：rssh --ualaunch <exe> [args...]（拉 GUI 到控制台会话）→ rssh --uashot <win> [名]（截图+元数据）→ rssh --uaclick/--uakey/...（操作）\n`,
  );
}

async function uaLaunch(ctx, config, uaDir, exe, args) {
  const winUa = uaDirWindows(uaDir);
  const q = (s) => psQuote(s);
  const argList = args.length > 0 ? ` -ArgumentList @(${args.map(q).join(",")})` : "";
  // job.ps1 每次 --ualaunch 整体重写（scratch 语义）；失败也写 done 标记并落 EXC 行——
  // done 在场 + joblog 含 EXC = 启动失败（exit 3），不会把"exe 起不来"误报成超时
  const job = [
    `$ErrorActionPreference = 'Continue'`,
    `$out = ${q(winUa + "\\out")}`,
    `$log = ${q(winUa + "\\out\\joblog.txt")}`,
    `('LAUNCH ' + (Get-Date -Format o) + ' exe=' + ${q(exe)} + ' args=' + ${q(args.join(" "))}) | Out-File -Append -Encoding UTF8 $log`,
    `try {`,
    `  Start-Process -FilePath ${q(exe)}${argList}`,
    `} catch {`,
    `  ('EXC start-failed: ' + $_.Exception.Message) | Out-File -Append -Encoding UTF8 $log`,
    `  'JOB-DONE' | Set-Content -Encoding UTF8 ($out + '\\done.txt')`,
    `  exit`,
    `}`,
    `Start-Sleep -Milliseconds 1500`,
    `'LAUNCHED' | Out-File -Append -Encoding UTF8 $log`,
    `'JOB-DONE' | Set-Content -Encoding UTF8 ($out + '\\done.txt')`,
    "",
  ].join("\n");
  try {
    await uaPutFile(config, `${uaDir}/job.ps1`, job);
  } catch (err) {
    ctx.die(err.message, 1);
  }
  await runOrDie(ctx, config, uaDir, { task: UA_TASK_JOB, doneFile: "done.txt", pollSteps: UA_POLL_STEPS_DEFAULT, logName: "joblog.txt", label: "--ualaunch" });
  const log = (await uaReadLog(config, uaDir, "joblog.txt")) ?? "";
  if (log !== "") process.stdout.write(log.endsWith("\n") ? log : log + "\n");
  const problems = uaLogProblems(log);
  if (problems.length > 0) {
    ctx.die(`--ualaunch：启动失败（见上方 joblog 的 EXC 行）。核对 exe 名（rssh "MSYS_NO_PATHCONV=1 where <exe>" 或完整路径）后重试`, UA_EXIT_EXC);
  }
  process.stdout.write(`已在 ${config.host} 控制台会话启动 ${exe}${args.length ? " " + args.join(" ") : ""}。验证窗口：rssh --uashot <win名>\n`);
}

async function uaBatch(ctx, config, uaDir, cwd, steps, pull) {
  try {
    await uaPutFile(config, `${uaDir}/steps2.json`, JSON.stringify(normalizeUaSteps(ctx, steps)));
  } catch (err) {
    ctx.die(err.message, 1);
  }
  await runOrDie(ctx, config, uaDir, {
    task: UA_TASK_MOUSE, doneFile: "done2.txt", pollSteps: pollStepsFor(steps),
    logName: "log2.txt", label: "--ua 批量执行",
  });
  const log = await finishWithLog(ctx, config, uaDir, "log2.txt", "--ua 批量执行");
  process.stdout.write(`批量步骤执行完成（${steps.length} 步，log ${log.split("\n").length} 行见上）。产物在远端 ${uaDir}/out/\n`);
  if (pull) {
    const localDir = uaLocalDirFor(cwd);
    const pulled = [];
    for (const raw of pngNamesInSteps(steps)) {
      const name = uaStepName(ctx, raw);
      const buf = await uaReadFile(config, `${uaDir}/out/${name}.png`);
      if (buf === null || !isPng(buf)) {
        process.stderr.write(`[--ua] 产物 ${raw} 未拉到（远端 out/${name}.png 缺失或非 PNG；若该步骤是 shot/appshot 之外的类型则无产物）\n`);
        continue;
      }
      mkdirSync(localDir, { recursive: true });
      const localPath = path.join(localDir, `${name}.png`);
      writeFileSync(localPath, buf);
      pulled.push(`${localPath}（${buf.length} 字节）`);
    }
    process.stdout.write(pulled.length > 0 ? `已拉回 ${pulled.length} 个产物：\n${pulled.map((p) => `  ${p}`).join("\n")}\n` : "步骤中没有可拉取的产物（appshot/shot 的 name）。\n");
  }
}

async function uaShot(ctx, config, uaDir, cwd, win, nameArg) {
  if (!win) ctx.die("用法：rssh --uashot <win> [名]——win=进程名（notepad）或标题子串；名缺省由 win 派生", 2);
  const fallback = String(win).replace(/[^\w.-]+/g, "_").replace(/^_+|_+$/g, "") || "app";
  const name = uaStepName(ctx, nameArg, fallback);
  const steps = [{ t: "appshot", win: String(win), name }];
  try {
    await uaPutFile(config, `${uaDir}/steps2.json`, JSON.stringify(steps));
  } catch (err) {
    ctx.die(err.message, 1);
  }
  await runOrDie(ctx, config, uaDir, {
    task: UA_TASK_MOUSE, doneFile: "done2.txt", pollSteps: UA_POLL_STEPS_DEFAULT,
    logName: "log2.txt", label: "--uashot",
  });
  await finishWithLog(ctx, config, uaDir, "log2.txt", "--uashot");
  // PNG 拉回本地（远端落盘名 = out/<name>.png，扩展名由引擎追加）
  const buf = await uaReadFile(config, `${uaDir}/out/${name}.png`);
  if (buf === null || !isPng(buf)) {
    ctx.die(`--uashot：远端 ${uaDir}/out/${name}.png 未产出有效 PNG（日志见上）。窗口可能已退出或最小化`, 1);
  }
  const localDir = uaLocalDirFor(cwd);
  mkdirSync(localDir, { recursive: true });
  const localPath = path.join(localDir, `${name}.png`);
  writeFileSync(localPath, buf);
  // 元数据：appshot_meta_<win 去符号>.json；本端派生名不中时回退"最新一份"
  const metaName = `appshot_meta_${String(win).replace(/\W/g, "")}.json`;
  let metaText = await uaReadText(config, `${uaDir}/out/${metaName}`);
  if (metaText === null) {
    const newest = await (async () => {
      const r = await sshRun(config, `ls -t ${shQuote(`${uaDir}/out`)}/appshot_meta_*.json 2>/dev/null | head -n 1`, { timeoutMs: DEFAULT_TIMEOUT_MS });
      const f = (r.stdout ?? "").trim().split("\n")[0];
      return f || null;
    })();
    metaText = newest ? await uaReadText(config, newest) : null;
  }
  if (metaText === null) {
    ctx.die(`--uashot：PNG 已落 ${localPath}，但窗口元数据缺失（appshot_meta_*）。PNG 可用 Read 查看，但 appclick 坐标换算没有基准——重跑一次 --uashot 通常可恢复`, 3);
  }
  let meta;
  try {
    meta = JSON.parse(metaText);
  } catch (err) {
    ctx.die(`--uashot：窗口元数据不是合法 JSON（${err.message}）。PNG 已落 ${localPath}`, 3);
  }
  const { win: _mwin, name: _mname, ...rest } = meta;
  process.stdout.write(
    JSON.stringify({ win: String(win), name, png: localPath, pngBytes: buf.length, ...rest }, null, 2) + "\n",
  );
}

// --uaclick / --uakey / --uauni / --uacombo：单步糖衣，跑完打印 log 尾部
async function uaSugar(ctx, config, uaDir, steps, label, note = "") {
  try {
    await uaPutFile(config, `${uaDir}/steps2.json`, JSON.stringify(steps));
  } catch (err) {
    ctx.die(err.message, 1);
  }
  await runOrDie(ctx, config, uaDir, {
    task: UA_TASK_MOUSE, doneFile: "done2.txt", pollSteps: UA_POLL_STEPS_DEFAULT,
    logName: "log2.txt", label,
  });
  const log = await finishWithLog(ctx, config, uaDir, "log2.txt", label);
  const last = log.trimEnd().split("\n").at(-1) ?? "";
  process.stdout.write(`${label} 完成。${note}${last}\n`);
}

// ---------- 入口分发（bin/rssh.mjs 的 cmdExec 拦截 /^--ua/ 后进入） ----------
// ctx = { die(message, code), cwd, pluginRoot }：die/工作区/资产根由 bin 注入（lib 不碰 process.exit）
export async function cmdUa(tokens, ctx = {}) {
  const die = ctx.die ?? ((m, c = 1) => {
    process.stderr.write(String(m).endsWith("\n") ? m : m + "\n");
    process.exit(c);
  });
  const cwd = ctx.cwd ?? process.cwd();
  const verb = String(tokens?.[0] ?? "");
  const rest = (tokens ?? []).slice(1);
  const full = (() => {
    const resolved = resolveConfig(cwd);
    if (!isActive(resolved.config)) die(notConfiguredMessage({ pluginRoot: ctx.pluginRoot ?? "" }), 3);
    return resolved.config;
  })();
  let uaDir;
  try {
    uaDir = uaDirFor(full);
  } catch (err) {
    die(err.message, 2);
  }
  try {
    switch (verb) {
      case "--ua-setup":
        return await uaSetup(ctx, full, uaDir, ctx.pluginRoot ?? cwd);
      case "--ualaunch": {
        const [exe, ...args] = rest.filter((t) => !/^--/.test(t));
        if (!exe) die("用法：rssh --ualaunch <exe> [args...]——经 uajob 任务把 GUI 程序拉到控制台会话（ssh 直拉无桌面）", 2);
        return await uaLaunch(ctx, full, uaDir, exe, args);
      }
      case "--ua": {
        const { steps, pull } = stepsFromArgs(ctx, rest);
        return await uaBatch(ctx, full, uaDir, cwd, steps, pull);
      }
      case "--uashot": {
        const a = rest.filter((t) => !/^--/.test(t));
        return await uaShot(ctx, full, uaDir, cwd, a[0], a[1]);
      }
      case "--uaclick": {
        const a = rest.filter((t) => !/^--/.test(t));
        if (a.length < 3) die("用法：rssh --uaclick <win> <x> <y> [dbl|r]——坐标取自最近一次 --uashot 的截图坐标系（appclick 自动换算物理坐标；需先 uashot 产生元数据）", 2);
        const mode = a[3] === "dbl" ? "appdbl" : a[3] === "r" ? "aprclick" : "appclick";
        return await uaSugar(ctx, full, uaDir, [{ t: mode, win: a[0], x: numOrDie(ctx, a[1], "x"), y: numOrDie(ctx, a[2], "y") }], "--uaclick", mode === "appclick" ? "" : `（${mode}）`);
      }
      case "--uakey": {
        const a = rest.filter((t) => !/^--/.test(t));
        if (a.length < 2) die("用法：rssh --uakey <win> <vk>——先激活窗口再敲单键（vk=虚拟键码，如 13=Enter 27=Esc 9=Tab）", 2);
        return await uaSugar(ctx, full, uaDir, [{ t: "appkey", win: a[0], vk: numOrDie(ctx, a[1], "vk") }], "--uakey");
      }
      case "--uauni":
        if (rest.length < 1) die("用法：rssh --uauni <字符|码点>——向当前前台窗口注入 Unicode 字符（65='A'；无窗口激活，先 uaclick/uakey 定焦点）", 2);
        return await uaSugar(ctx, full, uaDir, [{ t: "uni", c: uniCodeOrDie(ctx, rest[0]) }], "--uauni");
      case "--uacombo": {
        const a = rest.filter((t) => !/^--/.test(t));
        if (a.length < 2) die("用法：rssh --uacombo <修饰键vk> <键vk>——组合键（Ctrl=17 Alt=18 Shift=16 Win=91），打给当前前台窗口", 2);
        return await uaSugar(ctx, full, uaDir, [{ t: "combo", m: numOrDie(ctx, a[0], "修饰键vk"), k: numOrDie(ctx, a[1], "键vk") }], "--uacombo");
      }
      default:
        die([
          `rssh: 未知 UA 动词「${verb}」。可用：`,
          "  rssh --ua-setup                      推送引擎+重建 umouse2/uajob 任务（幂等，先跑一次）",
          "  rssh --ualaunch <exe> [args...]      把 GUI 程序拉到控制台会话",
          "  rssh --ua <本地steps.json> [--ua-pull]  批量执行步骤并按需拉回产物 PNG",
          "  rssh --uashot <win> [名]             窗口截图（PNG 落 .zcode/shot/ua/，stdout 给元数据 JSON）",
          "  rssh --uaclick <win> <x> <y> [dbl|r] 按截图坐标点击（dbl=双击 r=右键；需先 uashot）",
          "  rssh --uakey <win> <vk>              激活窗口后敲单键",
          "  rssh --uauni <字符|码点>             前台窗口注入 Unicode 字符",
          "  rssh --uacombo <修饰键vk> <键vk>     组合键（Ctrl=17 Alt=18 Shift=16 Win=91）",
          "退出码：0 成功；2 用法错误/缺 --ua-setup（计划任务不在场同报 2）；3 日志含 EXC/-FAIL；4 done 标记轮询超时",
        ].join("\n"), 2);
    }
  } catch (err) {
    die(err?.message ?? String(err), 1);
  }
}
