/**
 * Chromium 在布局抖动时会抛出 ResizeObserver 的循环告警。窗口 `error` 事件
 * 会把它当作未捕获错误送达，但它并非应用故障，也没有可修复的调用栈。
 * 这类消息只抑制日志记录，不阻止其他错误上报。
 */

const BENIGN_RUNTIME_ERRORS: readonly RegExp[] = Object.freeze([
  /^ResizeObserver loop (completed with undelivered notifications|limit exceeded)\.?$/i,
]);

export function isBenignRuntimeError(message: string): boolean {
  const text = message.trim();
  return BENIGN_RUNTIME_ERRORS.some((pattern) => pattern.test(text));
}
