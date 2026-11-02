// 自检脚本：语法检查全部 .mjs、校验全部 JSON、核对版本号一致性（详见 docs/DEVELOPMENT.md）
// 用法：node tools/check.mjs（或 npm run check）
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const failures = [];
const ok = (name) => console.log(`PASS  ${name}`);
const bad = (name, detail) => {
  failures.push(name);
  console.log(`FAIL  ${name}${detail ? "  | " + detail : ""}`);
};

// 1. 语法检查所有 .mjs（lib / scripts / tools / test）
const dirs = ["lib", "scripts", "tools", "test"];
for (const dir of dirs) {
  const dirPath = path.join(ROOT, dir);
  if (!existsSync(dirPath)) continue;
  for (const f of readdirSync(dirPath).filter((f) => f.endsWith(".mjs"))) {
    const rel = path.join(dir, f);
    const r = spawnSync("node", ["--check", path.join(ROOT, rel)], { encoding: "utf8" });
    if (r.status === 0) ok(`语法 ${rel}`);
    else bad(`语法 ${rel}`, (r.stderr ?? "").split("\n")[0]);
  }
}

// 2. JSON 校验
const jsonFiles = [".zcode-plugin/plugin.json", ".mcp.json", "hooks/hooks.json", "package.json", "../marketplace.json"];
const json = {};
for (const rel of jsonFiles) {
  const abs = path.join(ROOT, rel);
  try {
    json[rel] = JSON.parse(readFileSync(abs, "utf8"));
    ok(`JSON ${rel}`);
  } catch (err) {
    bad(`JSON ${rel}`, err.message.split("\n")[0]);
  }
}

// 3. 版本一致性：插件清单 = 市场条目 = package.json（serverInfo 运行时读清单，无需核对）
const versions = {
  "plugin.json": json[".zcode-plugin/plugin.json"]?.version,
  "marketplace.json": json["../marketplace.json"]?.plugins?.find((p) => p.name === "remote-ssh")?.version,
  "package.json": json["package.json"]?.version,
};
const uniq = new Set(Object.values(versions));
if (uniq.size === 1) ok(`版本一致 ${[...uniq][0]}`);
else bad("版本一致", JSON.stringify(versions));

// 4. 工具定义与处理器一一对应
try {
  const defs = (await import(`file://${path.join(ROOT, "scripts", "tool-defs.mjs").replaceAll("\\", "/")}`)).TOOL_DEFINITIONS;
  const server = readFileSync(path.join(ROOT, "scripts", "mcp-server.mjs"), "utf8");
  const missing = defs.filter((t) => !new RegExp(`^  ${t.name}: tool`, "m").test(server));
  if (missing.length === 0) ok(`工具定义/处理器对应（${defs.length} 个）`);
  else bad("工具定义/处理器对应", `缺处理器: ${missing.map((t) => t.name).join(",")}`);
} catch (err) {
  bad("工具定义/处理器对应", err.message);
}

console.log(failures.length === 0 ? "\n=== 全部通过 ===" : `\n=== ${failures.length} 项失败 ===`);
process.exit(failures.length === 0 ? 0 : 1);
