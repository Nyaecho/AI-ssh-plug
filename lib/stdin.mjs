// 钩子进程的 stdin 读取：task-notify（后台任务完成通知兜底）钩子的输入通道。
// mcp-server 走按行 JSON-RPC（readline），不复用本函数。
export function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => { data += c; });
    process.stdin.on("end", () => resolve(data));
    // error 也 resolve：钩子铁律 fail-open，读不到输入就当空输入继续，绝不把会话卡死
    process.stdin.on("error", () => resolve(data));
  });
}
