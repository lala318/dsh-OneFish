/**
 * 工作摘要 → 一条 active 记忆（ADR-0010 §4.1）。
 *
 * 纯规则：不调模型、不碰文件。日终把「工作内容摘要」压成 ≤200 字，id 固定
 * `worklog:<day>`，同 id 重复写入就是替换（幂等）；工作记录为空时调用方不写。
 *
 * 这条条目是**系统条目**：整理器不 update / forget，主动记忆块也跳过渲染，
 * 只留给 memory_search 与每轮召回命中。口径见 ADR-0010 §4.1 / §4.2 / §4.3。
 */
import { summarize } from './work-log.js';

export const WORKLOG_MEMORY_PREFIX = 'worklog:';
/** 进记忆的字数上限（含结尾的「…」）。 */
export const WORKLOG_MEMORY_MAX_CHARS = 200;
export const WORKLOG_MEMORY_TAGS = Object.freeze(['work', 'worklog']);

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 固定 id：`worklog:<day>`。 */
export function worklogMemoryId(day) {
  return `${WORKLOG_MEMORY_PREFIX}${String(day ?? '').trim()}`;
}

/** 是否 worklog 系统条目（整理器只读、主动记忆不渲染）。 */
export function isWorklogMemoryId(id) {
  return String(id ?? '').trim().startsWith(WORKLOG_MEMORY_PREFIX);
}

/**
 * 组装可交给 memory.add 的条目；day 非法或压缩后为空时返回 null（调用方跳过）。
 *
 * 文本压缩复用工作记录的规则：去掉 `- ` 等列表符号、空行丢弃、行间并成「；」，
 * 超过 200 字截断并加「…」。
 *
 * @param {{day?: string, text?: string}} input
 * @returns {object|null}
 */
export function buildWorklogMemory({ day = '', text = '' } = {}) {
  const logicalDay = String(day ?? '').trim();
  if (!DAY_RE.test(logicalDay)) return null;
  const body = summarize(text, WORKLOG_MEMORY_MAX_CHARS);
  if (!body) return null;
  return {
    id: worklogMemoryId(logicalDay),
    space: 'master',
    tier: 'active',
    kind: 'fact',
    importance: 3,
    tags: [...WORKLOG_MEMORY_TAGS],
    sourceDays: [logicalDay],
    meta: { worklog: true, day: logicalDay, source: 'work-log' },
    by: 'agent',
    text: body,
  };
}
