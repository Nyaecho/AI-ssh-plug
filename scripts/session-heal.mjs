// SessionStart 钩子：rssh CLI 安装自愈（1.0.0）。指针/shim 与插件实际位置失配（插件更新、
// 挪位、缓存路径变化）时静默修复——幂等且 fail-open：任何异常都不打扰会话，失败留给下次会话再试。
// 历史注记：本钩子在 0.x 时代承担后台任务完成通知兜底扫描（sweep）；task 体系随 MCP 退役后
// 无生产者（长任务改由宿主 Bash 后台直跑、宿主原生唤醒），sweep 一并归档，本钩子只剩自愈。
import { fileURLToPath } from "node:url";
import path from "node:path";
import { readStdin } from "../lib/stdin.mjs";
import { ensureRsshInstall } from "../lib/common.mjs";

// 插件根（scripts/ 的上一级）：自愈写入 source.txt 指针的目标
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function main() {
  let payload = {};
  try {
    payload = JSON.parse(await readStdin());
  } catch {
    return; // 非法输入静默退出（fail-open）
  }
  if (payload.hook_event_name !== "SessionStart") return;

  try {
    ensureRsshInstall(PLUGIN_ROOT);
  } catch { /* fail-open：自愈失败不影响会话，下次会话再试 */ }
}

await main().catch(() => { /* 静默 */ });
process.exit(0);
