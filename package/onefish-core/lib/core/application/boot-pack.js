/**
 * 每日开机包：新日会话的显式上下文。
 *
 * 只拼文本，不写会话；由宿主通过 DSH developer/message 注入到日会话。
 * 内容优先级：核心记忆 → 人格卡 → 主动记忆 → 昨日摘要 → 昨日工作 → 近期档案 → 使用说明。
 */
import { shiftDay } from '../domain/day.js';
import { DEFAULT_CONFIG } from '../domain/config.js';
import { usableMessages } from '../domain/day-messages.js';

const WORK_LINE_MAX_CHARS = 80;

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
 * 【昨日工作】一行（ADR-0010 §4.2）。
 *
 * 数据源只有 work/log/<day>.jsonl 的记录，不读工作摘要全文。
 *
 * 计数口径：**一条记录 = 一个 worker 的一个 turn**，所以先按 sessionId 归并成
 * worker，每个 worker 只算一个，状态 / 标题取该 worker 最新 turn（at 最大）的；
 * 三个桶只统计归并后的 worker（其余状态按 failed 计，与 finalizeSession 的映射
 * 一致）。`source === 'manual'` 或没有 sessionId 的记录不是 worker，不进三个桶，
 * 单列 `+ manual m`；m 为 0 时这段不出现。
 *
 * 整行 ≤maxChars，超长截断加「…」；没有任何记录时返回空串，调用方一个块都不 push。
 *
 * @param {Array<object>} records 当天工作记录
 * @param {{maxChars?: number}} [options]
 * @returns {string}
 */
export function yesterdayWorkLine(records = [], { maxChars = WORK_LINE_MAX_CHARS } = {}) {
  const rows = (Array.isArray(records) ? records : []).filter((row) => row && typeof row === 'object');
  if (!rows.length) return '';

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

  const latest = [...workers.values()];
  const done = latest.filter((row) => String(row.status) === 'done').length;
  const stopped = latest.filter((row) => String(row.status) === 'stopped').length;
  const failed = latest.length - done - stopped;
  const manualCount = manuals.length;

  // 「最后」取最新 worker turn；只有 manual 记录时退回最新 manual。
  let last = null;
  for (const row of latest) {
    if (!last || (Number(row.at) || 0) >= (Number(last.at) || 0)) last = row;
  }
  if (!last) {
    for (const row of manuals) {
      if (!last || (Number(row.at) || 0) >= (Number(last.at) || 0)) last = row;
    }
  }
  const title = oneLine(last?.title || last?.task || '（无标题）', 60);
  const manualPart = manualCount > 0 ? `，+ manual ${manualCount}` : '';
  const line = `【昨日工作】${latest.length} 个 worker（done ${done} / failed ${failed} / stopped ${stopped}${manualPart}），最后：${title}`;
  const limit = Math.max(1, Number(maxChars) || WORK_LINE_MAX_CHARS);
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
}

export function createBootPackService({ persona, memory, archive, workLog = null, config = DEFAULT_CONFIG, now = () => Date.now() } = {}) {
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

  /** 昨天的工作记录：只读明细；读不到就当没有，不影响开机包其它段。 */
  function yesterdayWork(yesterday) {
    try {
      if (typeof workLog?.readDay !== 'function') return '';
      return yesterdayWorkLine(workLog.readDay(yesterday) || []);
    } catch {
      return '';
    }
  }

  function build({ day, workspace = null } = {}) {
    const currentDay = String(day || '').trim();
    if (!currentDay) throw new Error('boot pack requires day');
    const blocks = [];
    blocks.push(`【OneFish 开机包】${currentDay}`);
    if (workspace?.workspaceTitle) blocks.push(`【工作区】${workspace.workspaceTitle}`);
    blocks.push(`【时间】${new Date(now()).toLocaleString()}`);

    const memoryBlocks = memory?.blocks?.() || {};
    if (memoryBlocks.core) blocks.push(memoryBlocks.core);

    const card = persona?.get?.();
    if (card?.text) {
      blocks.push(`【人格卡】${card.name ? `（${card.name}）` : ''}\n${truncate(card.text, options.personaMaxChars)}`);
    }

    if (memoryBlocks.active) blocks.push(memoryBlocks.active);

    const yesterday = shiftDay(currentDay, -1);
    const yesterdayText = yesterdaySection(yesterday).text;
    if (yesterdayText) {
      blocks.push(`【昨天 ${yesterday}】\n${yesterdayText}`);
    }

    // ADR-0010 §4.2：昨天有工作记录才加这一行，没有就一个块都不 push。
    const workLine = yesterdayWork(yesterday);
    if (workLine) blocks.push(workLine);

    const recent = (archive?.listDays?.() || [])
      .filter((item) => item < currentDay)
      .slice(0, 7);
    if (recent.length) blocks.push(`【近期档案】${recent.join('、')}`);

    blocks.push([
      '【使用方式】',
      '- 消息可能来自 DSH 原生对话窗口或频道组件；以消息里的【频道】和组件提供的上下文为准。',
      '- 来自 DSH 窗口时，文本直接显示；来自频道时，使用当前可用的频道发送工具，不要把回复只写在 DSH 窗口。',
      '- 人格卡、核心记忆和主动记忆已经在本开机包里；不需要每轮重复调用 persona_get。',
      '- 需要更多记忆时用 mcp__onefish-core__memory_search；全量历史用 mcp__onefish-core__memory_archive_search。',
      '- 写/改/删记忆用 mcp__onefish-core__memory_add / memory_update / memory_delete；列表用 memory_list。',
      '- 你不写文件、不跑命令：需要查代码、改文件、跑命令、跑测试、操作电脑时，用 work_start 交给工作会话；普通文件内容和图片可以用 read / read_image 直接看。',
      '- 工作会话看不到这段对话，task 里要写清工作目录、目标、验收标准；完成后会自动通知你，细节用 work_read 查。',
      '- 不要声称完成了没有执行的操作；转述工作会话的结果时以它的真实输出为准。',
    ].join('\n'));

    blocks.push('【此刻】今天第一次打开日会话。');

    let out = blocks.filter(Boolean).join('\n\n');
    if (out.length > options.bootMaxChars) out = truncate(out, options.bootMaxChars);
    return out;
  }

  return { build, describe };
}
