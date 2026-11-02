// 进程级诊断日志：插件所有进程（MCP 服务器/钩子/弹窗调试）的 stderr 输出统一同一外壳，
// 使用者与支持排查只需按 "[remote-ssh]" 一个前缀过滤——原先冒号全半角混用、弹窗日志是
// "[remote-ssh prompt] "，同一进程多来源输出时难以统一捞取。
// 约束：只统一外壳；正文 text 与异常对象 err 逐字透传，不在这里加工（各调用点的前后
// 对照登记在棒 3 报告）。为什么经 console 多参传 err 而不是模板串拼接：保留 console 对
// Error 的堆栈展开格式，诊断信息不降级。
export function logDiag(text, err) {
  if (err === undefined) {
    console.error(`[remote-ssh] ${text}`);
    return;
  }
  console.error(`[remote-ssh] ${text}`, err);
}
