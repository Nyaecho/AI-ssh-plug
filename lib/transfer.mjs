// 本地传输域：递归枚举本机文件（供 upload 递归上传使用）
import { readdirSync, statSync } from "node:fs";
import path from "node:path";

// 与远程 findFilesCommand 对齐，默认跳过 .git 与 node_modules
const DEFAULT_SKIP = new Set([".git", "node_modules"]);

export function walkLocal(dir, { maxFiles = 1000, maxTotalBytes = 512 * 1024 * 1024, skip = DEFAULT_SKIP } = {}) {
  const rootDir = path.resolve(dir);
  const files = [];
  let total = 0;
  const stack = [rootDir];
  while (stack.length > 0) {
    const cur = stack.pop();
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch (err) {
      throw new Error(`无法读取本地目录 ${cur}：${err.message}`);
    }
    for (const e of entries) {
      const abs = path.join(cur, e.name);
      if (e.isDirectory()) {
        if (!skip.has(e.name)) stack.push(abs);
      } else if (e.isFile()) {
        const size = statSync(abs).size;
        total += size;
        if (files.length >= maxFiles) {
          throw new Error(`递归传输文件数超过上限 ${maxFiles}；大目录请改用远程直接处理（如 git clone / wget）或压缩后传输`);
        }
        if (total > maxTotalBytes) {
          throw new Error(`递归传输总大小超过上限 ${maxTotalBytes} 字节；请分批传输或先压缩`);
        }
        files.push({ abs, rel: path.relative(rootDir, abs).split(path.sep).join("/"), size });
      }
    }
  }
  return files;
}
