// 远程文件域：POSIX 路径/引用工具，以及"写文件 / 读文件 / 枚举文件"三种远程原语的命令组装。
// 所有需要往远程写文件的地方（write/edit/upload）一律复用 putFileCommand，保证提权与转义行为一致。
import { isWindowsPath, readSudoPass } from "./config.mjs";
import { sshRun } from "./ssh.mjs";

// POSIX 单引号安全转义（远程端为 POSIX shell）
export function shQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

// "远程是否存在某命令"的静默探测表达式，供 if/&& 条件位置拼用（grep 的 rg 回退、status 探针）。
// 约束：只接受代码内字面量命令名，不拼用户输入；不额外加引号，与既有命令产物保持逐字一致
export function commandProbe(name) {
  return `command -v ${name} >/dev/null 2>&1`;
}

// 把工具入参中的路径解析为远程 POSIX 路径；相对路径基于 config.root
export function resolveRemotePath(config, p) {
  if (typeof p !== "string" || p.trim() === "") throw new Error("缺少路径参数");
  if (isWindowsPath(p)) {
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

// grep 结果条数的默认上限：消费端 mcp-server toolGrep 的 `?? 默认` 与 tool-defs 描述文本
// （"默认 200"）经此单源——历史上是 server 内联字面量，与描述靠人工对账（grepCommand 同域放置）
export const GREP_DEFAULT_MAX_RESULTS = 200;

// 内容搜索（grep 工具用）：rg 优先、无 rg 回退 grep -rnE 的双分支。
// 两个细节是协议的一部分：`|| [ $? -eq 1 ]` 把"无匹配"（rg/grep 退出码 1）洗成成功；
// -g '!node_modules/**' -g '!.git/**' 与 findFilesCommand 的剪枝对齐（改一处须核对另一处）。
// include 为工具入参原样（非空字符串才生效），引号安全由 shQuote 保证
export function grepCommand(pattern, base, include) {
  const inc = typeof include === "string" && include !== "" ? include : null;
  const rgInclude = inc ? ` -g ${shQuote(inc)}` : "";
  const grepInclude = inc ? ` --include=${shQuote(inc)}` : "";
  return "if " + commandProbe("rg") + "; then " +
    `rg --no-ignore --hidden -n --no-heading --color never -g '!node_modules/**' -g '!.git/**'${rgInclude} -e ${shQuote(pattern)} ${shQuote(base)} || [ $? -eq 1 ]; ` +
    "else " +
    `grep -rnE --color=never${grepInclude} -e ${shQuote(pattern)} ${shQuote(base)} || [ $? -eq 1 ]; ` +
    "fi";
}

// sudo 执行形态：`command` 绕过 shell 函数/别名劫持；`-S` 从 stdin 读密码、`-p ''` 静默提示符——
// 密码行由 stdin 首行供给，绝不进命令行（安全不变量 1）。本模块三个文件原语与
// sudo.mjs 的包装函数体共用此形态，改一处必须四处核对
export const SUDO_RUN = "command sudo -S -p ''";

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
      command: `${SUDO_RUN} sh -c ${shQuote(inner)}`,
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
    return { command: `${SUDO_RUN} cat -- ${shQuote(src)}`, input: pass + "\n" };
  }
  return { command: `cat -- ${shQuote(src)}`, input: "" };
}

// 读文本文件并按 offset/limit 分页（read 工具用）。与 getFileCommand 的差别：不带 sudo
// 提权（read 的既有行为，root-only 文件请走 exec）；分页在远程侧完成，只传回所需行。
// 产物被 mcp-server toolRead 的截断提示行数统计消费，两端约定同源
export function readTextCommand(file, { offset, limit } = {}) {
  const q = shQuote(file);
  if (offset !== undefined || limit !== undefined) {
    const from = Math.max(1, Math.floor(offset ?? 1));
    let cmd = `tail -n +${from} -- ${q}`;
    if (limit !== undefined) cmd += ` | head -n ${Math.max(1, Math.floor(limit))}`;
    return cmd;
  }
  return `cat -- ${q}`;
}

// ---------- 乐观并发控制（防并行会话/子代理的丢失更新） ----------

export const CKSUM_TAG = "__RS_CKSUM__";

// 并发冲突哨兵退出码：条件写回校验失败时远程 exit 此码，mcp-server 据此给出"重新 read"指引。
// 值是协议的一部分：远程脚本、消费端判定与测试钉住同一数字，单侧改动即行为变化
export const CONFLICT_EXIT_CODE = 42;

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
  const guard = `v=$(cksum < ${q}); [ "$v" = ${shQuote(expectedCksum)} ] || exit ${CONFLICT_EXIT_CODE}; `;
  const pass = readSudoPass(config);
  if (pass) {
    const inner = guard + `tee ${q} > /dev/null` + (executable ? ` && chmod +x ${q}` : "");
    return {
      command: `${SUDO_RUN} sh -c ${shQuote(inner)}`,
      input: Buffer.concat([Buffer.from(pass + "\n"), toBuffer(content)]),
    };
  }
  return {
    command: guard + `cat > ${q}` + (executable ? ` && chmod +x ${q}` : ""),
    input: toBuffer(content),
  };
}

// edit 的查找/计数/替换算法（纯函数）：old_string 须恰好出现 1 次，或 replaceAll 全替换。
// 异常文案是给 agent 的下一步指引（先 read 看精确内容），逐字钉住——文案含 file 以便定位。
// 返回 count 供回执统计（"替换 N 处"），replaceAll 透传工具入参（undefined 与 false 同义）
export function applyEditReplacement(content, oldString, newString, { replaceAll, file }) {
  const count = content.split(oldString).length - 1;
  if (count === 0) {
    throw new Error(`old_string 在 ${file} 中未找到。请先用 read 查看精确内容（注意空白与缩进）`);
  }
  if (count > 1 && replaceAll !== true) {
    throw new Error(`old_string 在 ${file} 中出现 ${count} 处，不唯一。请提供更长、唯一的 old_string，或设 replace_all: true`);
  }
  const next = replaceAll === true
    ? content.split(oldString).join(newString)
    : content.replace(oldString, newString);
  return { count, next };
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

// find 输出 → 按 glob 匹配的相对路径列表（glob 工具用）：剥掉 base 前缀（base 为 "." 时
// 改剥 "./"）、按 globToRegex 过滤、字典序稳定输出。与 globToRegex/findFilesCommand 同域
export function parseGlobMatches(stdout, pattern, base) {
  const re = globToRegex(pattern);
  const basePrefix = base === "." ? "" : base.replace(/\/+$/, "") + "/";
  return stdout.split("\n")
    .filter((l) => l !== "")
    .map((l) => (basePrefix && l.startsWith(basePrefix) ? l.slice(basePrefix.length) : l.replace(/^\.\//, "")))
    .filter((rel) => re.test(rel))
    .sort();
}
