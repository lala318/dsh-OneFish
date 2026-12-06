/**
 * 工作记录的纯规则：字段白名单 + 截断、过滤、摘要、遗留项抽取。
 *
 * 不读文件、不拼路径；落盘在 adapters/fs/work-log.js。口径见 ADR-0010 §1 / §5.3。
 */
import { dayKeyOf, DEFAULT_ROLLOVER_HOUR } from './day.js';

/** ADR-0010 §1 的硬上限；超限按规则截断，不抛错。 */
export const WORK_LOG_LIMITS = Object.freeze({
  summary: 500,
  /** 人工补记（source=manual）的摘要上限；与 work_log_note 的 text 校验（1200）对齐，不静默砍半。 */
  summaryManual: 1200,
  task: 500,
  files: 50,
  commits: 20,
  openItems: 5,
  openItemChars: 200,
  tags: 8,
  tagChars: 20,
});

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const STATUSES = new Set(['done', 'failed', 'stopped']);
const OPEN_ITEM_HEADING = /^(?:\*\*)?(?:遗留|待办|未完成|TODO)/i;
const MARKDOWN_HEADING = /^#{1,6}\s+/;
const BULLET = /^(?:[-*+]|\d+[.)])\s+(.*)$/;

function str(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function lower(value) {
  return String(value ?? '').trim().toLowerCase();
}

function clip(text, max) {
  const value = String(text ?? '').trim();
  if (!value) return '';
  const limit = Math.max(1, Math.floor(Number(max) || 1));
  if (value.length <= limit) return value;
  return `${value.slice(0, limit - 1)}…`;
}

function stringList(value, { maxItems = 0, maxChars = 0, dedupe = false } = {}) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(value) ? value : []) {
    if (typeof item !== 'string') continue;
    let text = item.trim();
    if (!text) continue;
    if (maxChars > 0) text = clip(text, maxChars);
    const key = dedupe ? text.toLowerCase() : text;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
    if (maxItems > 0 && out.length >= maxItems) break;
  }
  return out;
}

/** 规则压缩：去掉列表符号与空行，行间并成「；」，再按 max 截断。 */
export function summarize(text, max = WORK_LOG_LIMITS.summary) {
  const lines = String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim().replace(/^[-*+]\s+/, '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  return clip(lines.join('；'), max || WORK_LOG_LIMITS.summary);
}

/**
 * 从汇报正文里按小节标题抽遗留项；抽不到返回空数组。
 *
 * 识别 `## 遗留` / `## **遗留问题**` / `### TODO` 这类标题，收集其后的列表项，
 * 遇到下一个 Markdown 标题或凑够 maxItems 就停。
 */
export function extractOpenItems(text, {
  maxItems = WORK_LOG_LIMITS.openItems,
  maxChars = WORK_LOG_LIMITS.openItemChars,
} = {}) {
  const limit = Math.max(1, Math.floor(Number(maxItems) || WORK_LOG_LIMITS.openItems));
  const items = [];
  let inSection = false;
  for (const rawLine of String(text ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    const line = rawLine.trim();
    if (MARKDOWN_HEADING.test(line)) {
      const heading = line.replace(/^#{1,6}\s*/, '');
      inSection = OPEN_ITEM_HEADING.test(heading);
      continue;
    }
    if (!inSection || !line) continue;
    const bullet = BULLET.exec(line);
    // 小节里没有列表符号时，也收正文行（一行一条），别让「遗留」小节整个丢掉。
    const value = bullet ? bullet[1] : line;
    const item = clip(String(value).replace(/^[-*+]\s*/, ''), maxChars);
    if (item) items.push(item);
    if (items.length >= limit) break;
  }
  return [...new Set(items)].slice(0, limit);
}

/**
 * 字段白名单 + 截断。未列出的字段一律丢弃；id / at / day 缺失时按规则补全。
 *
 * @param {object} raw 任意来源的记录（调用方参数、jsonl 行、工具入参）
 * @param {{ now?: number|(() => number), rolloverHour?: number }} options
 */
export function normalizeRecord(raw = {}, { now = Date.now(), rolloverHour = DEFAULT_ROLLOVER_HOUR } = {}) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const nowValue = typeof now === 'function' ? Number(now()) : Number(now);
  const rawAt = Number(source.at);
  const at = Number.isFinite(rawAt) && rawAt > 0
    ? Math.floor(rawAt)
    : (Number.isFinite(nowValue) && nowValue > 0 ? Math.floor(nowValue) : Date.now());
  const day = DAY_RE.test(str(source.day))
    ? str(source.day)
    : dayKeyOf(at, { rolloverHour: Number.isFinite(Number(rolloverHour)) ? Number(rolloverHour) : DEFAULT_ROLLOVER_HOUR });
  const sessionId = str(source.sessionId);
  const rawTurn = Math.floor(Number(source.turn));
  const turn = Number.isFinite(rawTurn) && rawTurn > 0 ? rawTurn : 0;
  const id = str(source.id) || `wl_${day}_${sessionId || 'unknown'}_${turn || 'x'}`;
  const project = source.project && typeof source.project === 'object' ? source.project : {};
  const model = source.model && typeof source.model === 'object' ? source.model : {};
  const statusText = str(source.status).toLowerCase();
  // 人工补记的正文按 1200 存（工作 note 的入参上限），自动记录仍按 500 压。
  const recordSource = source.source === 'manual' ? 'manual' : 'auto';
  const summaryLimit = recordSource === 'manual' ? WORK_LOG_LIMITS.summaryManual : WORK_LOG_LIMITS.summary;
  return {
    id,
    at,
    day,
    project: {
      name: str(project.name),
      root: str(project.root),
      cwd: str(project.cwd),
    },
    sessionId,
    turn,
    title: str(source.title),
    task: clip(str(source.task), WORK_LOG_LIMITS.task),
    status: STATUSES.has(statusText) ? statusText : '',
    model: {
      tier: str(model.tier),
      provider: str(model.provider),
      model: str(model.model),
      reasoningEffort: str(model.reasoningEffort),
    },
    ownerSessionId: str(source.ownerSessionId),
    files: stringList(source.files, { maxItems: WORK_LOG_LIMITS.files, dedupe: true }),
    commits: stringList(source.commits, { maxItems: WORK_LOG_LIMITS.commits, dedupe: true }),
    summary: summarize(source.summary, summaryLimit),
    openItems: stringList(source.openItems, {
      maxItems: WORK_LOG_LIMITS.openItems,
      maxChars: WORK_LOG_LIMITS.openItemChars,
      dedupe: true,
    }),
    tags: stringList(source.tags, {
      maxItems: WORK_LOG_LIMITS.tags,
      maxChars: WORK_LOG_LIMITS.tagChars,
      dedupe: true,
    }),
    resultPath: str(source.resultPath),
    source: recordSource,
  };
}

/** 过滤用的日期：格式不对就当没给（read 会先校验并抛错，不走到这里）。 */
function filterDay(value) {
  const text = str(value);
  return DAY_RE.test(text) ? text : '';
}

/**
 * 字段过滤 + 词面匹配；组合取交集。纯函数，供 read() 和单测共用。
 *
 * - day 精确匹配；只给 since / until 时按区间；
 * - repo 匹配 project.name / project.root；
 * - q 匹配 title / task / summary / openItems / tags；
 * - status 精确匹配；tag 精确匹配（忽略大小写）。
 */
export function matchesFilter(record, filter = {}) {
  if (!record || typeof record !== 'object') return false;
  const f = filter && typeof filter === 'object' ? filter : {};
  const day = filterDay(f.day);
  const since = filterDay(f.since);
  const until = filterDay(f.until);
  const recordDay = str(record.day);
  if (day) {
    if (recordDay !== day) return false;
  } else {
    if (since && recordDay < since) return false;
    if (until && recordDay > until) return false;
  }
  const repo = lower(f.repo);
  if (repo) {
    const project = record.project && typeof record.project === 'object' ? record.project : {};
    if (!lower(`${project.name}\n${project.root}`).includes(repo)) return false;
  }
  const q = lower(f.q);
  if (q) {
    const openItems = Array.isArray(record.openItems) ? record.openItems.join(' ') : '';
    const tags = Array.isArray(record.tags) ? record.tags.join(' ') : '';
    const hay = lower([record.title, record.task, record.summary, openItems, tags].join('\n'));
    if (!hay.includes(q)) return false;
  }
  const status = lower(record.status);
  const wantedStatus = lower(f.status);
  if (wantedStatus && status !== wantedStatus) return false;
  const tag = lower(f.tag);
  if (tag) {
    const tags = (Array.isArray(record.tags) ? record.tags : []).map(lower);
    if (!tags.includes(tag)) return false;
  }
  return true;
}
