/**
 * 每日开机包：新日会话的显式上下文。
 *
 * 只拼文本，不写会话；由宿主通过 DSH developer/message 注入到日会话。
 * 内容优先级：留言板 → 长期记忆（core + active 单池，ADR-0012）→ 人格卡 → 昨天 → 近期工作 → 近期档案 → 使用说明。
 */
import { shiftDay } from '../domain/day.js';
import { DEFAULT_CONFIG } from '../domain/config.js';
import { usableMessages } from '../domain/day-messages.js';
import { renderBootBlock } from '../domain/memory-retrieval.js';

const RECENT_WORK_DAYS = 7;
const RECENT_WORK_MAX_CHARS = 250;
const WORK_TITLE_MAX_CHARS = 60;
const RECENT_WORK_HEADING = '【近期工作】';
const BOARD_HEADING = '【留言板】';
const BOARD_MAX_CHARS = 420;

function truncate(text, max) {
  const value = String(text || '').trim();
  if (!value || value.length <= max) return value;
  return `${value.slice(0, Math.max(0, max - 12))}\n…（已截断）`;
}

// 带“要紧信号”的话：决定、计划、约定、待办、截止、卡住之类，优先留下。
const SALIENT = /决定|计划|打算|记得|答应|约定|承诺|下次|明天|截止|提交|完成|没做|做完|卡住|问题|目标|任务|必须|以后|不要|别再|考|bug|修/i;
// 纯应付的短回复，没有信息量。
const FILLER = /^(嗯+|哦+|噢+|好+的?|行+|对|是的?|收到|谢谢|哈+|哈哈+|hi|ok|1|。+|\?+|？+)$/i;

function oneLine(text, max = 140) {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/**
 * 从一天的全量消息里挑出“重点”，不是按时间头部截断。
 * 规则：丢掉填充语和过短消息；用户话优先；带要紧信号的加分；
 * 去重后按得分取到预算为止，再按原时间顺序排列。
 * messages: [{ role, text }]，返回可直接拼进开机包的文本（没有可用内容时返回空串）。
 */
export function distillDay(messages = [], { maxChars = 1200, skipPrefixes = [] } = {}) {
  const all = usableMessages(messages, { skipPrefixes });
  if (!all.length) return '';
  const userCount = all.filter((m) => m.role === 'user').length;
  const header = `（昨天共 ${all.length} 条消息，其中用户 ${userCount} 条；以下是挑出的重点，不是全文，细节用 mcp__onefish-core__memory_archive_search 查）`;
  const budget = Math.max(0, maxChars - header.length - 2);

  const scored = [];
  const seen = new Set();
  all.forEach((m, index) => {
    const text = oneLine(m.text, 400);
    if (text.length < 6 || FILLER.test(text)) return;
    const isUser = m.role === 'user';
    const salient = SALIENT.test(text);
    // 我（助手）的话只留带要紧信号的（多半是我答应了什么）；主人的话普遍保留。
    if (!isUser && !salient) return;
    const key = text.slice(0, 24);
    if (seen.has(key)) return;
    seen.add(key);
    const score = Math.min(text.length, 160) / 40 + (isUser ? 1 : 0) + (salient ? 3 : 0);
    scored.push({ index, score, role: isUser ? '用户' : '我', text: oneLine(text) });
  });
  if (!scored.length) return '';

  const picked = [];
  let used = 0;
  for (const item of [...scored].sort((a, b) => b.score - a.score || a.index - b.index)) {
    const line = `- [${item.role}] ${item.text}`;
    if (used + line.length + 1 > budget) continue;
    picked.push({ ...item, line });
    used += line.length + 1;
  }
  if (!picked.length) return '';
  picked.sort((a, b) => a.index - b.index);
  return [header, ...picked.map((item) => item.line)].join('\n');
}

/**
 * 一天工作记录的计数摘要（ADR-0010 §4.2）。
 *
 * 计数口径：**一条记录 = 一个 worker 的一个 turn**，先按 sessionId 归并成 worker，
 * 每个 worker 只算一个，状态 / 标题取该 worker 最新 turn（at 最大）的；三个桶只
 * 统计归并后的 worker（其余状态按 failed 计，与 finalizeSession 的映射一致）。
 * `source === 'manual'` 或没有 sessionId 的记录不是 worker，不进三个桶，单独计数。
 *
 * @param {Array<object>} records 当天工作记录
 * @returns {{workers: number, done: number, failed: number, stopped: number, manual: number, latest: object|null}}
 */
export function summarizeWorkDay(records = []) {
  const rows = (Array.isArray(records) ? records : []).filter((row) => row && typeof row === 'object');
  const workers = new Map();
  const manuals = [];
  for (const row of rows) {
    const sessionId = String(row.sessionId ?? '').trim();
    const isManual = String(row.source ?? '') === 'manual' || !sessionId;
    if (isManual) {
      manuals.push(row);
      continue;
    }
    // at 越大越新；时间相同取文件里靠后的那条。
    const current = workers.get(sessionId);
    if (!current || (Number(row.at) || 0) >= (Number(current.at) || 0)) workers.set(sessionId, row);
  }

  const latestRows = [...workers.values()];
  const done = latestRows.filter((row) => String(row.status) === 'done').length;
  const stopped = latestRows.filter((row) => String(row.status) === 'stopped').length;
  const failed = latestRows.length - done - stopped;

  // 「最后」取最新 worker turn；只有 manual 记录时退回最新 manual。
  let latest = null;
  for (const row of latestRows) {
    if (!latest || (Number(row.at) || 0) >= (Number(latest.at) || 0)) latest = row;
  }
  if (!latest) {
    for (const row of manuals) {
      if (!latest || (Number(row.at) || 0) >= (Number(latest.at) || 0)) latest = row;
    }
  }
  return { workers: latestRows.length, done, failed, stopped, manual: manuals.length, latest };
}

/**
 * 一天一行：`MM-DD · N 个 worker（done a / failed b / stopped c[，+ manual m]）· 最后：<标题>`。
 * 标题截 60 字；当天没有记录返回空串。
 */
export function workDayLine(day, records = []) {
  const summary = summarizeWorkDay(records);
  if (!summary.workers && !summary.manual) return '';
  const raw = String(day ?? '');
  const label = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw.slice(5) : raw;
  const manualPart = summary.manual > 0 ? `，+ manual ${summary.manual}` : '';
  const title = oneLine(summary.latest?.title || summary.latest?.task || '（无标题）', WORK_TITLE_MAX_CHARS);
  return `${label} · ${summary.workers} 个 worker（done ${summary.done} / failed ${summary.failed} / stopped ${summary.stopped}${manualPart}）· 最后：${title}`;
}

/**
 * 【近期工作】段（ADR-0010 §4.2）。
 *
 * `dayRows` 必须按日期从新到旧（昨天在最上）；只取有记录的天，最多 7 行。
 * 整段含 `【近期工作】` 标题行 ≤maxChars，超长时从最旧的行开始砍，只剩一行仍
 * 超长时对那一行截断加「…」。没有任何记录时返回空串（调用方一个块都不 push）。
 *
 * @param {Array<{day: string, records: Array<object>}>} dayRows
 * @param {{maxChars?: number}} [options]
 * @returns {string}
 */
export function recentWorkSection(dayRows = [], { maxChars = RECENT_WORK_MAX_CHARS } = {}) {
  const lines = [];
  for (const row of Array.isArray(dayRows) ? dayRows : []) {
    if (lines.length >= RECENT_WORK_DAYS) break;
    const line = workDayLine(row?.day, row?.records);
    if (line) lines.push(line);
  }
  if (!lines.length) return '';
  const limit = Math.max(1, Number(maxChars) || RECENT_WORK_MAX_CHARS);
  const render = () => `${RECENT_WORK_HEADING}\n${lines.join('\n')}`;
  while (lines.length > 1 && render().length > limit) lines.pop();
  let text = render();
  if (text.length > limit) {
    // 只剩一行仍超长：把这一行截到整段预算内，加「…」。
    const room = Math.max(0, limit - RECENT_WORK_HEADING.length - 1);
    const only = lines[0] || '';
    text = `${RECENT_WORK_HEADING}\n${room > 1 ? `${only.slice(0, room - 1)}…` : only.slice(0, room)}`;
  }
  return text;
}

/**
 * 【留言板】段：标题下一行起原文照搬整块文本（保留内部换行）；空板返回空串。
 * 整段含标题兜底 ≤maxChars（默认 420 字，按码点计），异常超长时截断并加「…」。
 */
export function boardSection(text = '', { maxChars = BOARD_MAX_CHARS } = {}) {
  const value = String(text ?? '');
  if (!value.trim()) return '';
  const section = `${BOARD_HEADING}\n${value}`;
  const limit = Math.max(1, Number(maxChars) || BOARD_MAX_CHARS);
  const chars = Array.from(section);
  if (chars.length <= limit) return section;
  // 正常 400 字内容放得下；异常文件超长时整段截断并加「…」。
  return `${chars.slice(0, Math.max(0, limit - 1)).join('')}…`;
}

export function createBootPackService({ persona, memory, archive, workLog = null, board = null, config = DEFAULT_CONFIG, now = () => Date.now() } = {}) {
  const options = { ...DEFAULT_CONFIG, ...config };

  /**
   * 昨天的内容：优先用模型压缩稿；没有就从全量档案里规则提炼；都没有才退回日摘要原文。
   * 返回 { text, source }，source 为 summary | distill | digest | none。
   */
  function yesterdaySection(yesterday) {
    let summary = null;
    try {
      summary = typeof archive?.readSummary === 'function' ? archive.readSummary(yesterday) : null;
    } catch {
      summary = null;
    }
    if (summary?.text) return { text: truncate(summary.text, options.digestMaxChars), source: 'summary' };
    let messages = [];
    try {
      messages = typeof archive?.readDay === 'function' ? archive.readDay(yesterday) : [];
    } catch {
      messages = [];
    }
    const distilled = distillDay(messages, {
      maxChars: options.digestMaxChars,
      skipPrefixes: options.recall?.skipPrefixes || [],
    });
    if (distilled) return { text: distilled, source: 'distill' };
    const digest = archive?.readDigest?.(yesterday);
    if (digest) return { text: truncate(digest, options.digestMaxChars), source: 'digest' };
    return { text: '', source: 'none' };
  }

  /** 设置页用：昨天这段来自哪里、压缩稿是什么状态。只读，不拼整份开机包。 */
  function describe({ day } = {}) {
    const currentDay = String(day || '').trim();
    if (!currentDay) return null;
    const yesterday = shiftDay(currentDay, -1);
    const section = yesterdaySection(yesterday);
    const summary = typeof archive?.summaryStatus === 'function'
      ? archive.summaryStatus(yesterday)
      : { status: 'none' };
    return { yesterday, source: section.source, chars: section.text.length, summary };
  }

  /** 最近 7 天（含昨天，昨天在最上）有工作记录的天；只读 jsonl 明细。 */
  function recentWork(currentDay) {
    const rows = [];
    for (let offset = 1; offset <= RECENT_WORK_DAYS; offset += 1) {
      const day = shiftDay(currentDay, -offset);
      let records = [];
      try {
        records = typeof workLog?.readDay === 'function' ? workLog.readDay(day) || [] : [];
      } catch {
        records = [];
      }
      if (records.length) rows.push({ day, records });
    }
    return recentWorkSection(rows);
  }

  /** 只取一个 memory 块（ADR-0012）：boot policy 的 retrieve 结果；兼容旧 stub。 */
  function memoryData() {
    if (typeof memory?.retrieve === 'function') {
      try {
        const result = memory.retrieve({ purpose: 'boot' });
        const items = Array.isArray(result?.items) ? result.items : [];
        return {
          items,
          text: renderBootBlock(items),
          diagnostics: result?.diagnostics && typeof result.diagnostics === 'object' ? result.diagnostics : {},
        };
      } catch {
        return { items: [], text: '', diagnostics: {} };
      }
    }
    const legacy = memory?.blocks?.() || {};
    return { items: [], text: legacy.memory || '', diagnostics: {} };
  }

  function build({ day, workspace = null } = {}) {
    return buildDetailed({ day, workspace }).text;
  }

  function buildDetailed({ day, workspace = null } = {}) {
    const currentDay = String(day || '').trim();
    if (!currentDay) throw new Error('boot pack requires day');

    let boardText = '';
    try {
      boardText = board?.read?.()?.text || '';
    } catch {
      boardText = '';
    }
    const boardBlock = boardSection(boardText);
    const card = persona?.get?.();
    const personaBlock = card?.text
      ? `【人格卡】${card.name ? `（${card.name}）` : ''}\n${truncate(card.text, options.personaMaxChars)}`
      : '';
    const yesterday = shiftDay(currentDay, -1);
    const yesterdayText = yesterdaySection(yesterday).text;
    const yesterdayBlock = yesterdayText ? `【昨天 ${yesterday}】\n${yesterdayText}` : '';
    const recentWorkText = recentWork(currentDay);
    const recent = (archive?.listDays?.() || [])
      .filter((item) => item < currentDay)
      .slice(0, 7);
    const recentArchiveBlock = recent.length ? `【近期档案】${recent.join('、')}` : '';
    const usageBlock = [
      '【使用方式】',
      '- 消息可能来自 DSH 原生对话窗口或频道组件；以消息里的【频道】和组件提供的上下文为准。',
      '- 来自 DSH 窗口时，文本直接显示；来自频道时，使用当前可用的频道发送工具，不要把回复只写在 DSH 窗口。',
      '- 人格卡和【长期记忆】已经在本开机包里；【长期记忆】里的 [kind] 只表示类别，不是优先级；需要更多时用 mcp__onefish-core__memory_search。',
      '- 需要更多记忆时用 mcp__onefish-core__memory_search；全量历史用 mcp__onefish-core__memory_archive_search。',
      '- 写/改/删记忆用 mcp__onefish-core__memory_add / memory_update / memory_delete；列表用 memory_list。',
      '- 留言板用 mcp__onefish-core__board_read / board_write 读写。',
      '- 你不写文件、不跑命令：需要查代码、改文件、跑命令、跑测试、操作电脑时，用 work_start 交给工作会话；普通文件内容和图片可以用 read / read_image 直接看。',
      '- 工作会话看不到这段对话，task 里要写清工作目录、目标、验收标准；完成后会自动通知你，细节用 work_read 查。',
      '- 不要声称完成了没有执行的操作；转述工作会话的结果时以它的真实输出为准。',
    ].join('\n');

    const memory = memoryData();
    let memoryItems = memory.items.slice();
    const memoryDropped = [...(Array.isArray(memory.diagnostics?.dropped) ? memory.diagnostics.dropped : [])];

    const assemble = (memoryText) => {
      const blocks = [];
      blocks.push(`【OneFish 开机包】${currentDay}`);
      if (workspace?.workspaceTitle) blocks.push(`【工作区】${workspace.workspaceTitle}`);
      blocks.push(`【时间】${new Date(now()).toLocaleString()}`);
      if (boardBlock) blocks.push(boardBlock);
      if (memoryText) blocks.push(memoryText);
      if (personaBlock) blocks.push(personaBlock);
      if (yesterdayBlock) blocks.push(yesterdayBlock);
      if (recentWorkText) blocks.push(recentWorkText);
      if (recentArchiveBlock) blocks.push(recentArchiveBlock);
      blocks.push(usageBlock);
      blocks.push('【此刻】今天第一次打开日会话。');
      return blocks.filter(Boolean).join('\n\n');
    };

    let memoryText = renderBootBlock(memoryItems);
    let out = assemble(memoryText);
    // 整包超出 bootMaxChars：先从 memory 池已选条目里按 standing 从低到高整条丢，直到能放下或池为空。
    while (out.length > options.bootMaxChars && memoryItems.length) {
      let lowestIndex = 0;
      for (let index = 1; index < memoryItems.length; index += 1) {
        if ((Number(memoryItems[index].standing) || 0) < (Number(memoryItems[lowestIndex].standing) || 0)) lowestIndex = index;
      }
      const [removed] = memoryItems.splice(lowestIndex, 1);
      memoryDropped.push({ id: removed.id, reason: 'bootMaxChars' });
      memoryText = renderBootBlock(memoryItems);
      out = assemble(memoryText);
    }
    if (out.length > options.bootMaxChars) out = truncate(out, options.bootMaxChars);
    const memoryChars = memoryItems.reduce((sum, item) => sum + Array.from(String(item.text ?? '')).length, 0);
    return {
      text: out,
      items: memoryItems,
      memoryIds: memoryItems.map((item) => item.id),
      memoryDropped,
      memoryChars,
      memoryBlock: memoryText,
      memoryDegraded: Boolean(memory.diagnostics?.degraded),
      memoryDiagnostics: memory.diagnostics,
      diagnostics: memory.diagnostics,
    };
  }

  return { build, buildDetailed, describe };
}
