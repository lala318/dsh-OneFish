/**
 * 留言板用例：当前角色整块文本的读、写。
 *
 * 文件读写由 adapters/fs/board-store 注入；规则只有文本规范化与长度上限。
 */
import {
  BOARD_LIMITS,
  boardTextLength,
  normalizeBoardText,
} from '../domain/board.js';

export function createBoardService({ store, persona = null } = {}) {
  if (!store) throw new Error('board store is required');

  function characterId() {
    return persona?.current?.()?.id || '';
  }

  function read() {
    const text = store.read(characterId());
    return {
      text,
      used: boardTextLength(text),
      limit: BOARD_LIMITS.maxTextChars,
    };
  }

  function write({ text } = {}) {
    const normalized = normalizeBoardText(text);
    store.write(characterId(), normalized);
    return {
      text: normalized,
      used: boardTextLength(normalized),
      limit: BOARD_LIMITS.maxTextChars,
    };
  }

  return { read, write };
}
