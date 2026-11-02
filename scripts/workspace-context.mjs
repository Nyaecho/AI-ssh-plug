// SessionStart / UserPromptSubmit 钩子：远程工作区激活时注入上下文，
// 提示模型所有文件与命令操作必须走 remote-ssh MCP 远程工具。
// 两个事件都会先扫描后台任务的未读完成通知并前置注入（Stop 钩子唤醒之外的兜底通道）；
// SessionStart 额外抓取远程项目说明文件（AGENTS.md/CLAUDE.md/README）开头一并注入。
// 未激活时静默。
import {
  fetchRemoteBriefing, formatTaskNotifications, isActive, localAllowRoots, readSudoPass,
  resolveConfig, resolveMode, sshRun, taskNotifySweepCommand, taskOwnerKey,
} from "../lib/common.mjs";

function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => { data += c; });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(data));
  });
}

try {
  const raw = await readStdin();
  let payload = {};
  try {
    payload = JSON.parse(raw);
  } catch {
    process.exit(0);
  }
  const event = payload.hook_event_name;
  if (event !== "SessionStart" && event !== "UserPromptSubmit") process.exit(0);

  const workspaceDir = payload.cwd || process.cwd();
  const { config } = resolveConfig(workspaceDir);
  if (!isActive(config)) process.exit(0);

  const allowRoots = localAllowRoots(config, workspaceDir);
  // 未读的后台任务完成通知前置注入（按工作区隔离，扫不到本工作区的任务；失败不影响主上下文）
  let notifyText = null;
  try {
    const sweep = await sshRun(config, taskNotifySweepCommand({ owner: taskOwnerKey(workspaceDir) }), {
      timeoutMs: 15000,
      connectTimeout: 3,
    });
    if (!sweep.failed && sweep.code === 0) notifyText = formatTaskNotifications(sweep.stdout);
  } catch { /* 忽略 */ }

  // 常驻注入只保留最关键事实（每条消息都进上下文，长了稀释注意力）；
  // 细节由 deny 理由、工具描述、错误提示在需要时按需补齐
  const collab = resolveMode(config) === "collab";
  let context =
    (notifyText ? `[remote-ssh] 后台任务完成通知：\n${notifyText}\n\n` : "") +
    (collab
      ? `[remote-ssh] 协作模式 host=${config.host}` +
        `${config.root ? `（root=${config.root}）` : ""}：远程项目的文件与命令用 remote-ssh 工具（远程 POSIX 路径），` +
        `本机的文件与命令用本地工具（Windows 路径）——按任务所在机器选工具。`
      : `[remote-ssh] 远程工作区 host=${config.host}` +
        `${config.root ? `（root=${config.root}）` : "（未设 root，用远程绝对路径）"}：` +
        `文件与命令一律用 remote-ssh 工具，路径为远程 POSIX 路径。`) +
    `长任务用 task_start，并按回执以 Bash 后台方式（run_in_background）启动看门狗，完成会自动唤醒。` +
    (readSudoPass(config) ? `需要提权时直接写 sudo <命令>（密码自动注入）。` : "") +
    (collab ? "" : allowRoots.length > 0 ? `本地放行目录：${allowRoots.join("、")}。` : "") +
    (event === "SessionStart" ? `远程无 TTY：确认类命令加 -y/--yes 或管道预填。` : "");

  // 会话启动时顺带取远程项目说明，让远程的约定从一开始就可见（失败不影响主上下文）
  if (event === "SessionStart") {
    try {
      const briefing = await fetchRemoteBriefing(config);
      if (briefing) {
        context += `\n[remote-ssh] 远程项目说明（AGENTS.md/CLAUDE.md/README 开头 80 行）：\n${briefing}`;
      }
    } catch { /* 忽略 */ }
  }

  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: event,
      additionalContext: context,
    },
  }));
  process.exit(0);
} catch (err) {
  console.error("[remote-ssh] context 钩子异常（跳过）：", err);
  process.exit(0);
}
