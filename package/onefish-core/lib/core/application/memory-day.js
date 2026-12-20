/**
 * 日终记忆整理的只读素材服务。
 *
 * session 层在准备整理会话前调用 prepareInput，把分类后的日常集合写成
 * state/memory-runs/<day>.input.jsonl；MCP 的 memory_day_read 调 read 分页读。
 * 应用层不直接碰 fs，文件读写交给注入的 store。
 */
import { normalizeDayKey } from '../domain/day.js';
import { buildDailyInput, paginateDailyInput, MEMORY_DAY_DEFAULT_LIMIT } from '../domain/memory-day.js';

function asDay(input) {
  try {
    return normalizeDayKey(input);
  } catch {
    throw new Error('day 必须是 YYYY-MM-DD');
  }
}

export function createMemoryDayService({ store, logger = () => {} } = {}) {
  if (!store) throw new Error('memory day store is required');

  function prepareInput({ day = '', events = [], skipPrefixes = [] } = {}) {
    const key = asDay(day);
    const rows = buildDailyInput(events, { skipPrefixes });
    const file = store.writeInput(key, rows);
    logger(`记忆整理日常输入已准备：${key}（${rows.length} 条）`);
    return { day: key, inputPath: file, count: rows.length };
  }

  function read({ day = '', offset = 0, limit = MEMORY_DAY_DEFAULT_LIMIT } = {}) {
    const key = asDay(day);
    const raw = store.readInput(key);
    if (raw === null) {
      throw new Error(`没有 ${key} 的日常原文输入（当天可能没有日常素材，或日终流程尚未准备）`);
    }
    // 读路径再过滤一次：即使文件被手工塞入 onefish-* 注入消息，也不会交给模型。
    const rows = buildDailyInput(raw);
    return { day: key, ...paginateDailyInput(rows, { offset, limit }) };
  }

  /** 读当天全部日常原文（清单生成用，过滤规则与 memory_day_read 一致）。 */
  function all(day = '') {
    const key = asDay(day);
    const raw = store.readInput(key);
    if (raw === null) return [];
    return buildDailyInput(raw);
  }

  function writeSummary(day, text = '') {
    const key = asDay(day);
    const body = String(text ?? '').trim();
    if (!body) throw new Error('记忆整理小结为空');
    const file = store.writeSummary(key, body);
    return { day: key, summaryPath: file, chars: body.length };
  }

  function readSummary(day = '') {
    return store.readSummary(asDay(day));
  }

  return {
    prepareInput,
    read,
    all,
    writeSummary,
    readSummary,
    inputPath: (day = '') => store.inputPath(asDay(day)),
    summaryPath: (day = '') => store.summaryPath(asDay(day)),
  };
}
