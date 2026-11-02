// 远程主机探测域：status 工具的探针命令构建与探针输出解析。
// 探针一条命令取回连通性（__OK__ 哨兵）、pwd/uname、rg 可用性、root 存在性、登录 shell，
// 全部是只读无副作用的观测；ssh 执行与失败文案由调用方（mcp-server toolStatus）完成，
// 本模块只做纯构建与解析——产物被解析端（parseStatusWarnings）的约定钉住，两端同源改动。
import { commandProbe, shQuote } from "./remote-fs.mjs";

// status 探针：连通性 + 环境信息 + root 存在性 + 登录 shell。
// root 存在性探测只在配置了 root 时附加；login-shell: 前缀供 parseStatusWarnings 定位
export function statusProbeCommand(config) {
  const rootCheck = config.root
    ? ` && ([ -d ${shQuote(config.root)} ] && echo root:ok || echo root:MISSING)`
    : "";
  return "echo __OK__ && pwd && uname -sm && (" + commandProbe("rg") + " && echo rg:yes || echo rg:no)" +
    `${rootCheck} && printf 'login-shell:' && (ps -p $$ -o comm= 2>/dev/null || echo unknown)`;
}

// 从探针输出提取需要主动警告的问题（root 缺失、登录 shell 非 POSIX）。
// 为什么按前缀/哨兵词匹配：与 statusProbeCommand 的回显格式是同一协议两端，改任一侧须核对另一侧
export function parseStatusWarnings(config, stdout) {
  const warnings = [];
  if (config.root && stdout.includes("root:MISSING")) {
    warnings.push(`root 目录 ${config.root} 在远程不存在，exec 的 cd 会失败——请用 set_config 修正 root`);
  }
  const shell = (stdout.match(/login-shell:(\S+)/) ?? [])[1] ?? "";
  if (/^(fish|csh|tcsh|nu)/i.test(shell)) {
    warnings.push(`远程登录 shell 是 ${shell}（非 POSIX）。本插件假定 POSIX shell，功能可能全部异常——建议把该用户登录 shell 改为 bash/sh`);
  }
  return warnings;
}
