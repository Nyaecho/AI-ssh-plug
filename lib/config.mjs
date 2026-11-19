// 配置域：远程工作区配置的发现、读取与保存（含 sudo 密码来源）
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const CONFIG_BASENAME = "remote-workspace.json";

export function configCandidates(startDir) {
  const out = [];
  const envPath = process.env.ZCODE_REMOTE_CONFIG;
  if (envPath) out.push(path.resolve(envPath));
  let dir = path.resolve(startDir || process.cwd());
  for (;;) {
    out.push(path.join(dir, ".zcode", CONFIG_BASENAME));
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  out.push(path.join(os.homedir(), ".zcode", CONFIG_BASENAME));
  return out;
}

// 解析命名主机档案（config.hosts[name]）：字段缺失回退顶层默认值（hosts 段本身不继承）。
// 未知档案名直接报错并列出可用名单；空名返回原配置（即默认主机）。
export function resolveProfileConfig(config, name) {
  if (typeof name !== "string" || name === "") return config;
  const profile = config?.hosts?.[name];
  if (!profile || typeof profile !== "object") {
    const names = Object.keys(config?.hosts ?? {});
    throw new Error(
      `未知主机档案「${name}」。可用档案：${names.length > 0 ? names.join("、") : "（无——在配置文件 hosts 段添加，或 set_config 传 profile 参数创建）"}`,
    );
  }
  const merged = { ...config, ...profile };
  delete merged.hosts;
  return merged;
}

// 返回 { path, config }：path 为找到配置的文件；config 为解析后的对象或 null。
// 环境变量 ZCODE_REMOTE_DEFAULT_PROFILE 可将配置文件中的某个命名档案提升为默认主机
// （档案缺失时忽略该变量，沿用顶层默认）。
export function resolveConfig(startDir) {
  for (const p of configCandidates(startDir)) {
    if (!existsSync(p)) continue;
    try {
      const raw = JSON.parse(readFileSync(p, "utf8"));
      if (raw && typeof raw === "object") {
        const wanted = process.env.ZCODE_REMOTE_DEFAULT_PROFILE;
        const config = wanted && raw.hosts?.[wanted] ? resolveProfileConfig(raw, wanted) : raw;
        return { path: p, config };
      }
      return { path: p, config: null };
    } catch (err) {
      return { path: p, config: null, error: `配置文件 ${p} 不是合法 JSON：${err.message}` };
    }
  }
  return { path: null, config: null };
}

export function isActive(config) {
  return Boolean(config && typeof config.host === "string" && config.host.trim() !== "");
}

// 原子写：临时文件 + rename，避免并发 set_config 或读取方看到半截 JSON
export function saveConfig(configPath, config) {
  mkdirSync(path.dirname(configPath), { recursive: true });
  const tmp = `${configPath}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(config, null, 2) + "\n", "utf8");
  renameSync(tmp, configPath);
}

// 密码来源优先级：环境变量 ZCODE_REMOTE_SUDO_PASS > 配置文件 sudoPass 字段
export function readSudoPass(config) {
  const env = process.env.ZCODE_REMOTE_SUDO_PASS;
  if (typeof env === "string" && env !== "") return env;
  if (config && typeof config.sudoPass === "string" && config.sudoPass !== "") return config.sudoPass;
  return null;
}

// Windows 本地路径判定：盘符前缀或含反斜杠——远程侧是 POSIX，这两种形状必是拿错了路径。
// 放在本模块而非 remote-fs：remote-fs 已依赖 config（读 sudoPass），反向会产生依赖环。
// 调用方保证传入 string（.includes 不做类型转换）；报错文案由各调用点自己给（面向用户的面）
export function isWindowsPath(p) {
  return /^[A-Za-z]:[\\/]/.test(p) || p.includes("\\");
}

// ---------- 配置条目合并（顶层默认主机与命名档案共用） ----------

// 单个主机条目（顶层默认或命名档案）的字段合并：未提供的字段沿用旧值，不写死默认
// （默认值在读取侧生效：sudoPrompt 未设置视为开）。空字符串/空数组表示显式清除。
export function mergeHostFields(params, old) {
  const host = String(params.host ?? old.host ?? "").trim();
  if (host === "") throw new Error("host 不能为空（且没有可沿用的已保存 host）");
  const entry = { host };
  if (params.root === "") {
    // 显式清除 root
  } else if (typeof params.root === "string" && params.root.trim() !== "") {
    const root = params.root.trim();
    if (isWindowsPath(root)) {
      throw new Error(`root 必须是远程 POSIX 路径（收到「${root}」）`);
    }
    entry.root = root;
  } else if (old.root) {
    entry.root = old.root;
  }
  if (typeof params.sudoPrompt === "boolean") entry.sudoPrompt = params.sudoPrompt;
  else if (old.sudoPrompt !== undefined) entry.sudoPrompt = old.sudoPrompt;
  if (typeof params.sudoPass === "string") {
    if (params.sudoPass !== "") entry.sudoPass = params.sudoPass;
  } else if (old.sudoPass) {
    entry.sudoPass = old.sudoPass;
  }
  return entry;
}

// 回执摘要：绝不回显密码本身
export function maskedHostSummary(entry) {
  return {
    host: entry.host,
    root: entry.root ?? "(未设置)",
    sudoPass: entry.sudoPass ? "(已设置，回显已隐藏)" : "(未设置)",
    sudoPrompt: entry.sudoPrompt !== false ? "开（需要时弹本机输入框）" : "关",
  };
}

// 任一处（顶层或档案）含 sudo 密码就把配置文件收紧为 600
export function chmodIfSecret(target, next) {
  const hasSecret = Boolean(next.sudoPass) || Object.values(next.hosts ?? {}).some((h) => h && h.sudoPass);
  if (hasSecret) {
    try { chmodSync(target, 0o600); } catch { /* Windows 上权限模型不同，尽力而为 */ }
  }
}
