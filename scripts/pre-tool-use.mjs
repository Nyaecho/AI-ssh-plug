// PreToolUse 钩子：远程工作区激活且 enforce 时，拦截本地文件/命令工具，
// deny 理由中给出对应的远程工具名；落在本地白名单（localAllow/内置可视化目录）内的操作放行。
// 任何内部错误都放行（fail-open），避免把会话卡死。
import {
  commandTouchesAllowRoot, isActive, isLocalAllowed, isLocalWatchCommand, localAllowRoots,
  resolveConfig, resolveMode,
} from "../lib/common.mjs";

const REMOTE_ALT = {
  Bash: "exec",
  Read: "read",
  Write: "write",
  Edit: "edit",
  ApplyPatch: "edit",
  Glob: "glob",
  Grep: "grep",
};

// 各本地工具携带路径的参数名；路径全在白名单内才放行，无路径参数（如 ApplyPatch）一律拦截
const PATH_FIELDS = {
  Read: ["file_path"],
  Write: ["file_path"],
  Edit: ["file_path"],
  Glob: ["path"],
  Grep: ["path"],
};

function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => { data += c; });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(data));
  });
}

function isWhitelisted(config, workspaceDir, tool, input) {
  if (tool === "Bash") {
    // 看门狗：借宿主后台任务唤醒机制的本地 ssh 等待命令，放行
    if (isLocalWatchCommand(input.command)) return true;
    return commandTouchesAllowRoot(config, workspaceDir, String(input.command ?? ""));
  }
  const fields = PATH_FIELDS[tool];
  if (!fields) return false;
  const paths = fields.map((f) => input[f]).filter((p) => typeof p === "string" && p !== "");
  return paths.length > 0 && paths.every((p) => isLocalAllowed(config, workspaceDir, p));
}

try {
  const raw = await readStdin();
  let payload = {};
  try {
    payload = JSON.parse(raw);
  } catch {
    process.exit(0);
  }
  const { config } = resolveConfig(payload.cwd || process.cwd());
  if (!isActive(config) || resolveMode(config) !== "remote") process.exit(0);

  const tool = payload.tool_name;
  const alt = REMOTE_ALT[tool];
  if (!alt) process.exit(0);

  const workspaceDir = payload.cwd || process.cwd();
  if (isWhitelisted(config, workspaceDir, tool, payload.tool_input ?? {})) process.exit(0);

  // 理由只教"当前这一步怎么改"，其余细节由上下文注入与工具描述承担
  const reason =
    `[remote-ssh] 远程模式已启用${config.root ? `（root=${config.root}）` : ""}：本地 ${tool} 已禁用，` +
    `请改用远程工具 ${alt}，路径为远程 POSIX 路径。` +
    (localAllowRoots(config, workspaceDir).length > 0 ? "（localAllow 白名单目录内的本地操作除外）" : "");
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  }));
  process.exit(0);
} catch (err) {
  console.error("[remote-ssh] pre-tool-use 钩子异常（放行）：", err);
  process.exit(0);
}
