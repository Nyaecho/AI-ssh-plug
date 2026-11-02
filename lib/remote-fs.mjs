// 远程文件域：POSIX 路径/引用工具，以及"写文件 / 读文件 / 枚举文件"三种远程原语的命令组装。
// 所有需要往远程写文件的地方（write/edit/upload）一律复用 putFileCommand，保证提权与转义行为一致。
import { readSudoPass } from "./config.mjs";
import { sshRun } from "./ssh.mjs";

// POSIX 单引号安全转义（远程端为 POSIX shell）
export function shQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

// 把工具入参中的路径解析为远程 POSIX 路径；相对路径基于 config.root
export function resolveRemotePath(config, p) {
  if (typeof p !== "string" || p.trim() === "") throw new Error("缺少路径参数");
  if (/^[A-Za-z]:[\\/]/.test(p) || p.includes("\\")) {
    throw new Error(`「${p}」是 Windows 本地路径。远程主机为 POSIX 环境，请使用远程路径（绝对路径，或相对 ${config.root ?? "root"} 的路径）`);
  }
  const t = p.trim();
  if (t.startsWith("/") || t.startsWith("~")) return t.replace(/\/+$/, "") || "/";
  if (!config.root) {
    throw new Error("配置未设置 root，相对路径不可用：请提供远程绝对路径，或用 /remote-setup 配置 root");
  }
  return config.root.replace(/\/+$/, "") + "/" + t;
}

export function cdPrefix(config, cwd) {
  const dir = cwd ?? config.root;
  return dir ? `cd ${shQuote(dir)} && ` : "";
}

export function remoteParent(file) {
  const i = file.lastIndexOf("/");
  return i <= 0 ? "." : file.slice(0, i);
}

export function remoteJoin(dir, rel) {
  return dir.replace(/\/+$/, "") + "/" + rel;
}

// 枚举远程普通文件（glob 与递归下载共用），默认剪掉 .git 与 node_modules
export function findFilesCommand(base) {
  return `find ${shQuote(base)} \\( -name .git -o -name node_modules \\) -prune -o -type f -print`;
}

function toBuffer(content) {
  return typeof content === "string" ? Buffer.from(content, "utf8") : content;
}

// 组装"写一个远程文件"的命令与 stdin。
// 未配置 sudo：cat > 目标（tee 不必要）；配置了 sudo：sudo -S sh -c 'mkdir && tee'，
// 密码行与文件内容一前一后走 stdin，密码不进命令行。executable=true 时写完 chmod +x。
export function putFileCommand(config, dest, content, { executable = false } = {}) {
  const dir = remoteParent(dest);
  const pass = readSudoPass(config);
  if (pass) {
    const inner = `mkdir -p ${shQuote(dir)} && tee ${shQuote(dest)} > /dev/null` +
      (executable ? ` && chmod +x ${shQuote(dest)}` : "");
    return {
      command: `command sudo -S -p '' sh -c ${shQuote(inner)}`,
      input: Buffer.concat([Buffer.from(pass + "\n"), toBuffer(content)]),
    };
  }
  return {
    command: `mkdir -p ${shQuote(dir)} && cat > ${shQuote(dest)}` +
      (executable ? ` && chmod +x ${shQuote(dest)}` : ""),
    input: toBuffer(content),
  };
}

// 组装"读一个远程文件"的命令与 stdin；配置了 sudo 时可读 root-only 文件
export function getFileCommand(config, src) {
  const pass = readSudoPass(config);
  if (pass) {
    return { command: `command sudo -S -p '' cat -- ${shQuote(src)}`, input: pass + "\n" };
  }
  return { command: `cat -- ${shQuote(src)}`, input: "" };
}

// ---------- 乐观并发控制（防并行会话/子代理的丢失更新） ----------

export const CKSUM_TAG = "__RS_CKSUM__";

// 读取文件内容并在末尾附加 cksum 指纹标记（crc + 字节数，POSIX 标准 cksum）。
// 标记由我们追加在输出最后，splitCksum 从末尾匹配——即使文件自身含相同标记也不会误判。
export function catWithCksumCommand(src) {
  const q = shQuote(src);
  return `cat -- ${q}; printf '\\n${CKSUM_TAG}%s' "$(cksum < ${q})"`;
}

// 拆出 { content, cksum }：cksum 形如 "crc size"；无法匹配时 cksum 为 null（退化为无守卫）
export function splitCksum(output) {
  const m = output.match(new RegExp(`\\n${CKSUM_TAG}(\\d+) (\\d+)\\s*$`));
  if (!m) return { content: output, cksum: null };
  return { content: output.slice(0, m.index), cksum: `${m[1]} ${m[2]}` };
}

// 条件写回：远程文件当前指纹与读取时一致才写入，否则 exit 42（并发冲突，未写入）。
// 校验与写入在同一条命令内完成，避免"检查-写入"之间的窗口。
export function putFileIfUnchangedCommand(config, dest, content, expectedCksum, { executable = false } = {}) {
  const q = shQuote(dest);
  const guard = `v=$(cksum < ${q}); [ "$v" = ${shQuote(expectedCksum)} ] || exit 42; `;
  const pass = readSudoPass(config);
  if (pass) {
    const inner = guard + `tee ${q} > /dev/null` + (executable ? ` && chmod +x ${q}` : "");
    return {
      command: `command sudo -S -p '' sh -c ${shQuote(inner)}`,
      input: Buffer.concat([Buffer.from(pass + "\n"), toBuffer(content)]),
    };
  }
  return {
    command: guard + `cat > ${q}` + (executable ? ` && chmod +x ${q}` : ""),
    input: toBuffer(content),
  };
}

// 会话启动时抓取远程项目说明文件的开头（AGENTS.md/CLAUDE.md/README），供上下文注入
export function briefingCommand(config) {
  return cdPrefix(config) +
    'for f in AGENTS.md CLAUDE.md README.md README.rst readme.md; do ' +
    'if [ -f "$f" ]; then echo "=== $f ==="; head -n 80 -- "$f"; break; fi; done';
}

export async function fetchRemoteBriefing(config) {
  const r = await sshRun(config, briefingCommand(config), { timeoutMs: 12000, connectTimeout: 5 });
  if (r.failed || r.code !== 0 || r.stdout.trim() === "") return null;
  return r.stdout.trim();
}

// glob 模式（**、*、?）→ 锚定正则；**/ 匹配任意层级目录（含零层）
export function globToRegex(pattern) {
  const p = String(pattern).replace(/^\.\//, "").replace(/^\//, "");
  let re = "";
  let i = 0;
  while (i < p.length) {
    const c = p[i];
    if (c === "*") {
      if (p[i + 1] === "*") {
        if (p[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 3;
        } else {
          re += ".*";
          i += 2;
        }
      } else {
        re += "[^/]*";
        i += 1;
      }
    } else if (c === "?") {
      re += "[^/]";
      i += 1;
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
      i += 1;
    }
  }
  return new RegExp(`^${re}$`);
}
