/**
 * 记忆空间质量规则（ADR-0011 第一阶段，纯函数，不读文件）。
 *
 * 这里集中定义：
 *   - 四态状态与读兼容（旧 meta.dormant 在空间适配器里映射）；
 *   - halfLifeDays 显式半衰期校验（正整数或 -1，无默认档）；
 *   - 五类稳定事实 topic 槽位字段、topic 归一化；
 *   - sourceRefs（对话 / 非对话来源）校验与归一化；
 *   - 相似候选的三分关系字段名与拒绝错误构造；
 *   - 系统条目的固定判定（只认 worklog:<day> 固定 id 或内部可信标记）；
 *   - 配额按码点计数字数。
 *
 * 语义规则不在这里“猜”：相似分只捞候选，关系判定由调用方显式给出。
 */
import { isWorklogMemoryId } from './worklog-memory.js';

export const MEMORY_STATUSES = Object.freeze(['active', 'dormant', 'superseded', 'archived']);
/** 存量 draft / rejected 不在四态内；读取时保持原样，新写入不接受。 */
export const LEGACY_MEMORY_STATUSES = Object.freeze(['draft', 'rejected']);
export const READABLE_MEMORY_STATUSES = Object.freeze([...MEMORY_STATUSES, ...LEGACY_MEMORY_STATUSES]);
export const MEMORY_TIERS = Object.freeze(['core', 'active', 'knowledge']);
export const MEMORY_KINDS = Object.freeze([
  'fact', 'preference', 'relation', 'commitment', 'open_loop',
  'slang', 'meme', 'sticker', 'other',
]);

export const TOPIC_ROLES = Object.freeze(['current', 'scoped']);
export const STABLE_TOPIC_CATEGORIES = Object.freeze(['canon', 'preference', 'commitment', 'open_loop', 'decision']);
/** topicCategory 枚举：五类稳定事实 + 非稳定类别（情景/事件/情绪/梗等，具体可用 other）。 */
export const TOPIC_CATEGORIES = Object.freeze([
  'canon', 'preference', 'commitment', 'open_loop', 'decision',
  'fact', 'relation', 'event', 'emotion', 'meme', 'slang', 'scenario', 'other',
]);

export const SOURCE_REF_KINDS = Object.freeze(['manual', 'review', 'migration', 'worklog', 'system']);
export const RELATION_TYPES = Object.freeze(['entailment', 'contradiction', 'neutral']);

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_TOPIC_CHARS = 120;
const MAX_TOPIC_NOTE_CHARS = 200;
const MAX_SOURCE_REFS = 50;

export function isValidDay(value) {
  const text = String(value ?? '').trim();
  if (!DAY_RE.test(text)) return false;
  const [year, month, day] = text.split('-').map((part) => Number(part));
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year
    && date.getUTCMonth() === month - 1
    && date.getUTCDate() === day;
}

/** halfLifeDays：正整数，或 -1（永不衰减）。缺省 / 0 / 其它负数 / 非整数全部拒绝。 */
export function validateHalfLifeDays(value) {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    return { ok: false, error: 'halfLifeDays 必填，且必须是正整数或 -1（永不衰减）' };
  }
  if (value === -1 || value > 0) return { ok: true, value };
  return { ok: false, error: `halfLifeDays 必须是正整数或 -1（当前 ${value}）` };
}

/** 归一化 topic：去首尾空白，合并连续空白，统一大小写（第一阶段不做同义/别名）。 */
export function normalizeTopic(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase()
    .slice(0, MAX_TOPIC_CHARS);
}

export function normalizeTopicNote(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_TOPIC_NOTE_CHARS);
}

export function isStableTopicCategory(category) {
  return STABLE_TOPIC_CATEGORIES.includes(String(category ?? '').trim());
}

export function isTopicCategory(value) {
  return TOPIC_CATEGORIES.includes(String(value ?? '').trim());
}

/**
 * 归一化 sourceRefs。
 *   - 对话来源：[{ day: 'YYYY-MM-DD', seq: 正整数 }]（缺 seq / 非正整数拒绝）
 *   - 非对话来源：[{ day: 'YYYY-MM-DD', kind: 'manual'|'review'|'migration'|'worklog'|'system' }]（seq 可选）
 *   - 混合数组允许；非法 day / 非法 kind / 缺 day 拒绝。
 * required=false 用于存量读取：非法条目丢弃，缺失返回空数组。
 */
export function normalizeSourceRefs(value, { required = false } = {}) {
  if (value === undefined || value === null) {
    return required ? { ok: false, error: 'sourceRefs 必填：需要记录来源 day/seq 或非对话 kind' } : { ok: true, refs: [] };
  }
  if (!Array.isArray(value)) {
    return required ? { ok: false, error: 'sourceRefs 必须是数组' } : { ok: true, refs: [] };
  }
  if (!value.length) {
    return required ? { ok: false, error: 'sourceRefs 不能为空数组' } : { ok: true, refs: [] };
  }
  const out = [];
  const seen = new Set();
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      if (required) return { ok: false, error: 'sourceRefs 的每项必须是对象' };
      continue;
    }
    const day = String(item.day ?? '').trim();
    if (!isValidDay(day)) {
      if (required) return { ok: false, error: `sourceRefs 的 day 必须是 YYYY-MM-DD（当前 ${item.day ?? '(空)'}）` };
      continue;
    }
    const hasKind = item.kind !== undefined && item.kind !== null && String(item.kind).trim() !== '';
    let ref;
    if (hasKind) {
      const kind = String(item.kind).trim();
      if (!SOURCE_REF_KINDS.includes(kind)) {
        if (required) return { ok: false, error: `sourceRefs 的 kind 非法：${kind}（只允许 ${SOURCE_REF_KINDS.join('/')}）` };
        continue;
      }
      if (item.seq !== undefined && item.seq !== null && item.seq !== '') {
        if (!Number.isInteger(item.seq) || item.seq <= 0) {
          if (required) return { ok: false, error: 'sourceRefs 非对话来源的 seq 若提供必须是正整数' };
          continue;
        }
        ref = { day, kind, seq: item.seq };
      } else {
        ref = { day, kind };
      }
    } else {
      if (!Number.isInteger(item.seq) || item.seq <= 0) {
        if (required) return { ok: false, error: 'sourceRefs 对话来源必须带真实消息 seq（正整数）' };
        continue;
      }
      ref = { day, seq: item.seq };
    }
    const key = JSON.stringify(ref);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(ref);
    }
  }
  if (required && !out.length) {
    return { ok: false, error: 'sourceRefs 至少需要一条有效来源' };
  }
  return { ok: true, refs: out.slice(0, MAX_SOURCE_REFS) };
}

export function mergeSourceRefs(...groups) {
  const out = [];
  const seen = new Set();
  for (const group of groups) {
    for (const ref of Array.isArray(group) ? group : []) {
      if (!ref || typeof ref !== 'object') continue;
      const normalized = normalizeSourceRefs([ref]);
      for (const item of normalized.refs) {
        const key = JSON.stringify(item);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(item);
      }
    }
  }
  return out.slice(0, MAX_SOURCE_REFS);
}

export function sourceRefsDays(refs) {
  return [...new Set((Array.isArray(refs) ? refs : []).map((ref) => String(ref?.day || '').trim()).filter(isValidDay))];
}

/** 幂等键只认「来源」本身：对话 day+seq；非对话 day+kind（有 seq 时附上）。 */
export function sourceRefKey(ref) {
  if (!ref || typeof ref !== 'object') return '';
  const day = String(ref.day ?? '').trim();
  if (ref.kind) {
    return ref.seq ? `${day}#${ref.kind}#${ref.seq}` : `${day}#${ref.kind}`;
  }
  return ref.seq ? `${day}#seq:${ref.seq}` : '';
}

export function sourceRefsKeys(refs) {
  return [...new Set((Array.isArray(refs) ? refs : []).map(sourceRefKey).filter(Boolean))];
}

/** 系统条目判定：worklog 固定 id 或内部可信写入标记 meta.systemEntry。 */
export function isSystemEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (isWorklogMemoryId(entry.id)) return true;
  return entry.meta?.systemEntry === true;
}

/** 文本字符数（按码点计，配额的「字数」口径）。 */
export function entryChars(text) {
  return Array.from(String(text ?? '')).length;
}

/**
 * 词面相似度兜底（向量不可用时也给出候选）。
 * 忽略大小写与空白/标点；中文按二元组、拉丁词按整词；返回 0~1。
 */
export function textTokens(text) {
  const raw = String(text ?? '').toLowerCase();
  const tokens = new Set();
  for (const word of raw.match(/[a-z0-9][a-z0-9._-]{1,}/g) || []) tokens.add(word);
  for (const run of raw.match(/[\u4e00-\u9fff]+/g) || []) {
    if (run.length === 1) tokens.add(run);
    for (let i = 0; i + 1 < run.length; i += 1) tokens.add(run.slice(i, i + 2));
  }
  return tokens;
}

export function lexicalSimilarity(a, b) {
  const left = normalizeTopic(a);
  const right = normalizeTopic(b);
  if (!left || !right) return 0;
  if (left === right) return 1;
  if (left.includes(right) || right.includes(left)) {
    return Math.min(0.95, 0.75 + 0.2 * Math.min(left.length, right.length) / Math.max(left.length, right.length));
  }
  const ta = textTokens(left);
  const tb = textTokens(right);
  if (!ta.size || !tb.size) return 0;
  let overlap = 0;
  for (const token of ta) if (tb.has(token)) overlap += 1;
  return (2 * overlap) / (ta.size + tb.size);
}

/** 关系判定归一化：接受 entailment / contradiction / neutral（及少量同义写法）。 */
export function normalizeRelationType(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (['entailment', 'entail', 'entails', 'duplicate', '蕴含', '重复'].includes(raw)) return 'entailment';
  if (['contradiction', 'contradict', 'conflict', '矛盾', '极性反转'].includes(raw)) return 'contradiction';
  if (['neutral', 'different', 'different_fact', '中立', '不同事实'].includes(raw)) return 'neutral';
  return '';
}

/**
 * 带候选的可读错误：错误消息里附候选 id/摘要，程序侧可读 error.candidates。
 * 候选对象最多包含 { id, status, topic, text, reason, similarity, source }。
 */
export function rejection(message, { code = 'memory-rejected', candidates = [], details = {} } = {}) {
  const list = (Array.isArray(candidates) ? candidates : []).map((candidate) => ({
    id: String(candidate?.id ?? ''),
    tier: String(candidate?.tier ?? ''),
    status: String(candidate?.status ?? ''),
    kind: String(candidate?.kind ?? ''),
    topic: String(candidate?.topic ?? ''),
    topicCategory: String(candidate?.topicCategory ?? ''),
    text: String(candidate?.text ?? '').slice(0, 120),
    similarity: typeof candidate?.similarity === 'number' ? candidate.similarity : undefined,
    source: candidate?.source,
    reason: candidate?.reason,
  }));
  const suffix = list.length
    ? `；候选：${list.map((candidate) => `${candidate.id || '(无 id)'}${candidate.status ? `[${candidate.status}]` : ''}${candidate.topic ? `(topic=${candidate.topic})` : ''} ${candidate.text}`).join(' | ')}`
    : '';
  const error = new Error(`${message}${suffix}`);
  error.code = code;
  error.candidates = list;
  error.details = details;
  error.isMemoryRejection = true;
  return error;
}

export function publicCandidate(entry, extra = {}) {
  return {
    id: String(entry?.id ?? ''),
    tier: String(entry?.tier ?? ''),
    status: String(entry?.status ?? ''),
    kind: String(entry?.kind ?? ''),
    topicCategory: String(entry?.topicCategory ?? ''),
    topic: String(entry?.topic ?? ''),
    topicRole: String(entry?.topicRole ?? ''),
    text: String(entry?.text ?? '').replace(/\s+/g, ' ').slice(0, 120),
    ...extra,
  };
}
