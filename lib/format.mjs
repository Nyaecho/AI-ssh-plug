// 跨模块共享的输出格式化小工具：agent 可见文本的截断标记格式、数值参数的区间钳制。
// 只收编无领域归属、被多个模块消费的纯函数；领域私有逻辑不放这里（避免长成大杂烩）。

// 截断提示的统一标记格式：[-- 提示文本 --]。
// 只统一"标记"本身——各调用点的换行前缀与上限判定各不相同（read 按行、glob/grep 按条数、
// 任务通知按字节），那些差异属于各域的展示逻辑，不进本 helper
export function truncationNote(message) {
  return `[-- ${message} --]`;
}

// 数值参数的区间钳制：clamp(v, lo, hi) 与旧惯用法 Math.min(Math.max(v, lo), hi) 完全等价
// （含 NaN 透传语义）。收敛到一处，是为了超时/行数这类"拼进命令字符串"的参数在非法入参下
// 产物可逐字推理——任何一处的边界改动都应是显式决策而不是手滑
export function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}
