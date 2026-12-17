/**
 * 留言板规则（纯规则，不碰文件）。
 *
 * 这是日会话里「我」自己的草稿区：一整块文本，不分条目、不加日期、不自动过期。
 * 不是记忆、不是待办、不进检索/遗忘/日终整理；独立、有上限。
 */
export const BOARD_LIMITS = Object.freeze({ maxTextChars: 400 });

/** 按码点计长度，避免 emoji 等代理对被算成两个字。 */
export function boardTextLength(value) {
  return Array.from(String(value ?? '')).length;
}

/**
 * 规范化整块留言：CRLF → LF，去掉首尾空白，内部内容原样保留。
 * 空串允许（表示清空）；超过 400 字直接报错，不自动截断。
 */
export function normalizeBoardText(value) {
  const text = String(value ?? '').replace(/\r\n/g, '\n').trim();
  const used = boardTextLength(text);
  if (used > BOARD_LIMITS.maxTextChars) {
    throw new Error(`留言板内容当前 ${used} 字，超过上限 ${BOARD_LIMITS.maxTextChars} 字，未写入`);
  }
  return text;
}
