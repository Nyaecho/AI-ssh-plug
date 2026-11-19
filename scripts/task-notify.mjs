// 后台任务完成通知的兜底注入（0.15.0 起 remote-ssh 不含任何强制/引导钩子——会话按用户意图
// 自由调用插件能力）。本脚本只在存在"当前工作区提交、已完成、未读"的后台任务时注入通知，
// 其余情况一律静默退出（fail-open 铁律：任何异常都不打扰会话）。
import { readStdin } from "../lib/stdin.mjs";
import {
  formatTaskNotifications, isActive, resolveConfig, sshRun, taskNotifySweepCommand, taskOwnerKey,
} from "../lib/common.mjs";

async function main() {
  let payload = {};
  try {
    payload = JSON.parse(await readStdin());
  } catch {
    return; // 非法输入静默退出（fail-open）
  }
  const event = payload.hook_event_name;
  if (event !== "SessionStart" && event !== "UserPromptSubmit") return;

  const workspaceDir = payload.cwd || process.cwd();
  const { config } = resolveConfig(workspaceDir);
  if (!isActive(config)) return;

  // 未读通知扫描（按工作区指纹隔离，扫不到其他会话的任务；扫描失败静默）
  let notifyText = null;
  try {
    const sweep = await sshRun(config, taskNotifySweepCommand({ owner: taskOwnerKey(workspaceDir) }), {
      timeoutMs: 15000,
      connectTimeout: 3,
    });
    if (!sweep.failed && sweep.code === 0) notifyText = formatTaskNotifications(sweep.stdout);
  } catch { /* 忽略 */ }
  if (!notifyText) return;

  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: event,
      additionalContext: `[remote-ssh] 后台任务完成通知（此前提交的任务已有结果，请向用户汇报）：\n${notifyText}`,
    },
  }));
}

await main().catch((err) => {
  console.error("[remote-ssh] task-notify 钩子异常（静默）：", err);
});
process.exit(0);
