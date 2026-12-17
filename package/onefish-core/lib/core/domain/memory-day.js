/**
 * 记忆整理素材：只保留「分类后的日常原文」。
 *
 * 日终分域把当天消息分成日常 / 工作；整理分身只有本文件写入的日常集合，
 * 工作会话、派工、仓库、commit 等都不进来。这里再做两层兜底：
 *   - 去掉 onefish-* 注入消息（开机包 / 时间戳 / 召回 / 工作通知等）；
 *   - 去掉配置里额外声明的注入前缀。
 *
 * 输入文件是一天一份 JSONL，memory_day_read 用 offset / limit 按条分页读。
 */
import { INJECTED_PREFIXES } from './day-messages.js';

export const MEMORY_DAY_DEFAULT_LIMIT = 10;
export const MEMORY_DAY_MAX_LIMIT = 50;

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function sourceKindOf(message) {
  const source = message?.source ?? message?.message?.source;
  return String(source?.kind ?? '').trim();
}

/** 是不是 OneFish 自己注入的消息（source.kind=onefish-* 或已知前缀）。 */
export function isInjectedMemoryDayMessage(message, { skipPrefixes = [] } = {}) {
  const kind = sourceKindOf(message);
  if (kind.startsWith('onefish-')) return true;
  const text = String(message?.text ?? '').trim();
  const prefixes = [...INJECTED_PREFIXES, ...asArray(skipPrefixes).map((item) => String(item ?? ''))].filter(Boolean);
  return prefixes.some((prefix) => text.startsWith(prefix));
}

/**
 * 把日终日常事件归一化成可落盘的输入条目。
 *
 * @param {Array<object>} messages 日常事件（或从 input.jsonl 读回来的条目）
 * @param {{skipPrefixes?: string[]}} [options]
 * @returns {Array<{seq: number, role: string, text: string}>}
 */
export function buildDailyInput(messages = [], { skipPrefixes = [] } = {}) {
  const rows = [];
  asArray(messages).forEach((raw, index) => {
    if (!raw || typeof raw !== 'object') return;
    if (isInjectedMemoryDayMessage(raw, { skipPrefixes })) return;
    const text = String(raw.text ?? '').trim();
    if (!text) return;
    const seqNumber = Number(raw.seq);
    const seq = Number.isSafeInteger(seqNumber) && seqNumber > 0 ? seqNumber : index + 1;
    const rawRole = String(raw.role ?? '').trim();
    const role = rawRole === 'user' ? 'user' : (rawRole === 'assistant' ? 'assistant' : (rawRole || 'assistant'));
    rows.push({ seq, role, text });
  });
  return rows;
}

/**
 * 对输入条目分页。
 *
 * offset 是条目下标（从 0 开始），limit 是本次最多返回多少条；
 * nextOffset 为 null 表示已经读到末尾。
 */
export function paginateDailyInput(rows = [], { offset = 0, limit = MEMORY_DAY_DEFAULT_LIMIT } = {}) {
  const list = asArray(rows);
  const total = list.length;
  const rawOffset = Number(offset);
  const rawLimit = Number(limit);
  const start = Number.isFinite(rawOffset) ? Math.max(0, Math.min(total, Math.trunc(rawOffset))) : 0;
  const size = Number.isFinite(rawLimit)
    ? Math.max(1, Math.min(MEMORY_DAY_MAX_LIMIT, Math.trunc(rawLimit)))
    : MEMORY_DAY_DEFAULT_LIMIT;
  const page = list.slice(start, start + size);
  const next = start + page.length;
  return {
    total,
    offset: start,
    limit: size,
    nextOffset: next < total ? next : null,
    records: page,
  };
}
