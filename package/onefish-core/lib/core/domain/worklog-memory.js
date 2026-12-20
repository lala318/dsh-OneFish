/**
 * 工作结论 → 一条 active 记忆（ADR-0010 §4.1）。
 *
 * 日终先由模型把当天工作记录 + 工作摘要提炼成 3–5 条项目级结论；这里只做纯校验
 * 与组装：不合规（条数不在 3–5、空项、非字符串）或没有结论时，退回「工作摘要规则
 * 压缩到 200 字」的降级路径；单条超过 60 字只按码点截断（末位「…」），不整批作废，
 * 免得 1–2 条写长一点就把整批结论废掉。id 固定 `worklog:<day>`，同 id 重复写入
 * 就是替换（幂等）；工作记录为空时调用方不写。
 *
 * 这条条目是**系统条目**：整理器不 update / forget，主动记忆块也跳过渲染，
 * 只留给 memory_search 与每轮召回命中。口径见 ADR-0010 §4.1 / §4.2 / §4.3。
 */
import { summarize } from './work-log.js';

export const WORKLOG_MEMORY_PREFIX = 'worklog:';
/** 规则压缩兜底的条数上限（含结尾的「…」）。 */
export const WORKLOG_MEMORY_MAX_CHARS = 200;
/** 结论条目的正文上限（结论按「；」连接后）。 */
export const WORKLOG_CONCLUSIONS_MAX_CHARS = 400;
export const WORKLOG_CONCLUSION_MIN_ITEMS = 3;
export const WORKLOG_CONCLUSION_MAX_ITEMS = 5;
export const WORKLOG_CONCLUSION_MAX_CHARS = 60;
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
 * 把超长文本按**码点**截断到 maxChars 个字：保留前 maxChars-1 个 + 一个「…」，
 * 结果长度恰好 ≤ maxChars。按码点切是为了不把 emoji / 代理对切成半个残字。
 *
 * @param {string} text
 * @param {number} maxChars
 * @returns {string}
 */
function truncateToChars(text, maxChars) {
  const points = Array.from(text);
  if (points.length <= maxChars) return text;
  const keep = Math.max(0, Math.trunc(maxChars) - 1);
  return `${points.slice(0, keep).join('')}…`;
}

/**
 * 校验并归一化模型输出的结论列表；不合格返回 null（调用方降级为规则压缩）。
 *
 * - 必须正好 3–5 条；
 * - 每条非空（内部换行/连续空白并成一个空格）；超过 60 字的按码点截断到 60 字
 *   （前 59 个码点 +「…」），不因为单条写长而整批作废；
 * - 连接后 ≤400 字。
 *
 * @param {unknown} items
 * @returns {string[]|null}
 */
export function normalizeWorkConclusions(items, {
  min = WORKLOG_CONCLUSION_MIN_ITEMS,
  max = WORKLOG_CONCLUSION_MAX_ITEMS,
  maxChars = WORKLOG_CONCLUSION_MAX_CHARS,
} = {}) {
  if (!Array.isArray(items)) return null;
  const out = [];
  for (const item of items) {
    if (typeof item !== 'string') return null;
    const text = item.replace(/\s+/g, ' ').trim();
    if (!text) return null;
    out.push(truncateToChars(text, maxChars));
  }
  if (out.length < min || out.length > max) return null;
  if (out.join('；').length > WORKLOG_CONCLUSIONS_MAX_CHARS) return null;
  return out;
}

/**
 * 组装可交给 memory.add 的条目；day 非法或正文为空时返回 null（调用方跳过）。
 *
 * @param {{day?: string, text?: string, conclusions?: string[]|null}} input
 *   `conclusions` 为提炼出的 3–5 条结论；不合格或缺省时退回 `text` 的规则压缩。
 * @returns {object|null}
 */
export function buildWorklogMemory({ day = '', text = '', conclusions = null } = {}) {
  const logicalDay = String(day ?? '').trim();
  if (!DAY_RE.test(logicalDay)) return null;
  const valid = normalizeWorkConclusions(conclusions);
  const body = valid
    ? valid.join('；').slice(0, WORKLOG_CONCLUSIONS_MAX_CHARS)
    : summarize(text, WORKLOG_MEMORY_MAX_CHARS);
  if (!body) return null;
  return {
    id: worklogMemoryId(logicalDay),
    space: 'master',
    tier: 'active',
    kind: 'fact',
    importance: 3,
    tags: [...WORKLOG_MEMORY_TAGS],
    sourceDays: [logicalDay],
    // ADR-0011 §3：系统条目同样记录来源（非对话来源 kind=worklog），
    // halfLifeDays 由 memory 服务按系统配置固定值补，不由模型判定。
    sourceRefs: [{ day: logicalDay, kind: 'worklog' }],
    meta: { worklog: true, day: logicalDay, source: 'work-log' },
    by: 'agent',
    text: body,
  };
}
