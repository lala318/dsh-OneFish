/**
 * 工作记录落盘：`<数据根>/work/log/<day>.jsonl` + `<day>.summary.md`。
 *
 * - 明细只追加，一天一个文件；同 day 文件里已有同 id 就跳过（首次为准）；
 * - 摘要用「临时文件 + rename」原子覆盖；首行记 sourceHash，方便判断要不要重做；
 * - 落点是跨人格共享区，不在 characters/<角色>/ 下（ADR-0010 §1）；
 * - 纯规则（白名单 / 截断 / 过滤 / 抽取）在 domain/work-log.js，这里只做文件读写。
 */
import fs from 'node:fs';
import path from 'node:path';
import { dayKeyOf, normalizeDayKey, shiftDay, DEFAULT_ROLLOVER_HOUR } from '../../domain/day.js';
import {
  WORK_LOG_LIMITS,
  extractOpenItems,
  matchesFilter,
  normalizeRecord,
  summarize,
} from '../../domain/work-log.js';

export { WORK_LOG_LIMITS, extractOpenItems, matchesFilter, normalizeRecord, summarize };

/** 非 full 查询时摘要的展示上限（全文按来源上限存盘：auto 500 / manual 1200，full=true 可看）。 */
const PREVIEW_SUMMARY_CHARS = 120;

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function readText(file) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return text;
  } catch {
    return '';
  }
}

function writeAtomic(file, text) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}

function optionalDay(value) {
  const text = String(value ?? '').trim();
  return text ? normalizeDayKey(text) : '';
}

function clampLimit(value, fallback = 20, max = 100) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(1, Math.min(max, Math.floor(n)));
}

function clip(text, max) {
  const value = String(text ?? '').trim();
  if (!value || value.length <= max) return value;
  return `${value.slice(0, Math.max(0, max - 1))}…`;
}

/** 行里是否已有同 id（只看 id，不整行比较；首次写入为准）。 */
function fileHasId(file, id) {
  const raw = readText(file);
  if (!raw || !raw.includes(id)) return false;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      if (JSON.parse(line)?.id === id) return true;
    } catch {
      // 坏行跳过，不影响其余行
    }
  }
  return false;
}

export function createWorkLog({
  paths,
  logger = () => {},
  now = () => Date.now(),
  rolloverHour = DEFAULT_ROLLOVER_HOUR,
  /** 写文件的注入点（测试用异步假实现验证串行化）；默认同步追加，行为不变。 */
  appendFile = fs.appendFileSync,
} = {}) {
  if (!paths || typeof paths !== 'object') throw new Error('paths is required');
  const dir = String(paths.workLogDir || '').trim() || path.join(String(paths.home || ''), 'work', 'log');
  const hour = Number.isFinite(Number(rolloverHour)) ? Number(rolloverHour) : DEFAULT_ROLLOVER_HOUR;

  // 同进程内的 append 串行化：同 id 并发时也能保证「首次为准」，不同 id 两行都在。
  let appendQueue = Promise.resolve();

  function dayFile(day) {
    return path.join(dir, `${day}.jsonl`);
  }

  function summaryFile(day) {
    return path.join(dir, `${day}.summary.md`);
  }

  function listDays() {
    try {
      return fs.readdirSync(dir)
        .filter((name) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name))
        .map((name) => name.slice(0, 10))
        .sort()
        .reverse();
    } catch {
      return [];
    }
  }

  function normalizeForWrite(record) {
    return normalizeRecord(record, { now: now(), rolloverHour: hour });
  }

  /** 同步/异步写都可以：队列等它 settle 后才开始下一条。 */
  async function appendNow(record) {
    const normalized = normalizeForWrite(record);
    ensureDir(dir);
    const file = dayFile(normalized.day);
    if (fileHasId(file, normalized.id)) {
      logger(`工作记录已存在，跳过：${normalized.id}`);
      return { skipped: true, record: normalized, path: file };
    }
    await appendFile(file, `${JSON.stringify(normalized)}\n`, 'utf8');
    return { skipped: false, record: normalized, path: file };
  }

  /** 追加一条记录；返回 { skipped, record, path }。同 day 同 id 只保留首次。 */
  function append(record) {
    const run = appendQueue.then(() => appendNow(record));
    appendQueue = run.then(() => {}, () => {});
    return run;
  }

  function readDayFile(day, filter) {
    const raw = readText(dayFile(day));
    if (!raw) return [];
    const out = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let parsed;
      try { parsed = JSON.parse(line); } catch { continue; }
      if (!parsed || typeof parsed !== 'object') continue;
      const record = normalizeRecord(parsed, { now: Number(parsed.at) || now(), rolloverHour: hour });
      // 文件按天分，读出来的记录以文件名当天为准（防坏数据把跨天行算错）。
      record.day = day;
      if (matchesFilter(record, filter)) out.push(record);
    }
    return out;
  }

  function shape(record, full) {
    if (full) return { ...record };
    return {
      ...record,
      summary: clip(record.summary, PREVIEW_SUMMARY_CHARS),
      openItems: [],
      openItemsCount: Array.isArray(record.openItems) ? record.openItems.length : 0,
    };
  }

  /**
   * 按天文件从新到旧扫描，过滤后按 at 倒序返回。
   *
   * 都不给 day/since/until 时默认最近 7 天；凑够 limit 即停止扫描更早的天。
   */
  function read(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const day = optionalDay(opts.day);
    const since = optionalDay(opts.since);
    const until = optionalDay(opts.until);
    const limit = clampLimit(opts.limit, 20, 100);
    const full = opts.full === true;
    const filter = {
      day,
      since,
      until,
      repo: String(opts.repo ?? ''),
      q: String(opts.q ?? ''),
      status: String(opts.status ?? ''),
      tag: String(opts.tag ?? ''),
    };

    let days = listDays();
    if (day) {
      days = days.filter((value) => value === day);
    } else {
      const today = dayKeyOf(now(), { rolloverHour: hour });
      const from = since || shiftDay(until || today, -6, { rolloverHour: hour });
      const to = until || today;
      days = days.filter((value) => value >= from && value <= to);
    }

    const records = [];
    for (const value of days) {
      records.push(...readDayFile(value, filter));
      if (records.length >= limit) break;
    }
    records.sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0)
      || String(a.id).localeCompare(String(b.id)));
    return records.slice(0, limit).map((record) => shape(record, full));
  }

  /** 读取某天全部记录（不设 limit）；供日终工作摘要的素材收口使用。 */
  function readDay(dayInput) {
    const day = normalizeDayKey(dayInput);
    return readDayFile(day, {});
  }

  /** 原子写工作摘要；首行记 sourceHash，与日常摘要口径一致。 */
  function writeSummary(dayInput, { text = '', sourceHash: hash = '' } = {}) {
    const day = normalizeDayKey(dayInput);
    writeAtomic(summaryFile(day), `<!-- source:${String(hash || '')} -->\n${String(text).trim()}\n`);
    return { day, path: summaryFile(day) };
  }

  function readSummary(dayInput) {
    const day = normalizeDayKey(dayInput);
    const raw = readText(summaryFile(day));
    if (!raw.trim()) return null;
    const match = raw.match(/^<!-- source:(\S*) -->\r?\n?/);
    const body = (match ? raw.slice(match[0].length) : raw).trim();
    if (!body) return null;
    return { text: body, sourceHash: match ? match[1] : '' };
  }

  /** 工作摘要状态：done（有摘要）/ none（还没有）。 */
  function summaryStatus(dayInput) {
    const summary = readSummary(dayInput);
    if (!summary) return { status: 'none' };
    return { status: 'done', chars: summary.text.length, sourceHash: summary.sourceHash };
  }

  return {
    append,
    read,
    readDay,
    writeSummary,
    readSummary,
    summaryStatus,
    /** 明细与摘要所在目录（跨人格共享）。 */
    logDir: dir,
  };
}
