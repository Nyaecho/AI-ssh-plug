// 本地白名单域：remote 模式（resolveMode 为 "remote"）下仍放行"必须落在本地"的操作。
// 来源：内置的 ZCode 会话可视化渲染目录、配置 localAllow 数组、环境变量 ZCODE_REMOTE_LOCAL_ALLOW。
import path from "node:path";

// ZCode 会话可视化目录（本地渲染产物，内置放行）
const BUILTIN_ALLOW_PATTERNS = [/[/\\]\.zcode[/\\]v2[/\\]visualizations[/\\]/];

// 解析出白名单根目录（绝对路径）。相对路径基于工作区目录。
export function localAllowRoots(config, workspaceDir) {
  const items = [
    ...(process.env.ZCODE_REMOTE_LOCAL_ALLOW ? process.env.ZCODE_REMOTE_LOCAL_ALLOW.split(";") : []),
    ...(Array.isArray(config?.localAllow) ? config.localAllow : []),
  ];
  const roots = [];
  for (const item of items) {
    if (typeof item === "string" && item.trim() !== "") {
      roots.push(path.resolve(workspaceDir, item.trim()));
    }
  }
  return roots;
}

function isWithin(root, target) {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

// 本地文件路径是否落在白名单内（含内置可视化目录）
export function isLocalAllowed(config, workspaceDir, p) {
  if (typeof p !== "string" || p === "") return false;
  const abs = path.resolve(workspaceDir, p);
  if (BUILTIN_ALLOW_PATTERNS.some((re) => re.test(abs))) return true;
  return localAllowRoots(config, workspaceDir).some((root) => isWithin(root, abs));
}

// 本地 shell 命令是否触及白名单目录（启发式：命令文本包含白名单路径即放行，
// 正反斜杠两种写法都认；无法静态解析 shell，这是显式文档化的近似）
export function commandTouchesAllowRoot(config, workspaceDir, command) {
  const variants = (root) => [root, root.split(path.sep).join("/")].flatMap((v) => [v, JSON.stringify(v).slice(1, -1)]);
  return localAllowRoots(config, workspaceDir).some((root) =>
    variants(root).some((v) => command.includes(v)),
  );
}
