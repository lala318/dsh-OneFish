/**
 * 日终摘要压缩：一次模型调用同时产出「日常」「工作」两段摘要。
 *
 * 流程：
 *   - 分类后的日常集合 → 日常段唯一素材；
 *   - 分类后的工作集合 + 当天 work/log/<day>.jsonl → 工作段素材；
 *   - 两份素材在 prompt 里按【日常素材】【工作素材】分开标注，日常段不读工作素材，
 *     工作段不读日常素材；
 *   - 日常集合、工作集合各自按 chunkChars 切块、各自合并（最多 4 轮）；
 *   - 有素材的域至少出现一次标题；重复的同域段按出现顺序合并，空域标题可省略。
 *     解析校验通过后才交给调用方落盘。
 *
 * 日常段落 archive/digests/<day>.summary.md，工作段落 work/log/<day>.summary.md；
 * 本模块只生成文本，不碰文件。口径见 ADR-0010 §3.1–§3.6。
 */
import { usableMessages } from '../domain/day-messages.js';

const LINE_MAX = 300;
const WORK_SUMMARY_MAX_CHARS = 600;

export const DAILY_HEADING = '【日常对话摘要】';
export const WORK_HEADING = '【工作内容摘要】';
export const DAILY_PLACEHOLDER = '- 这一天没有需要记住的日常对话。';

function oneLine(text, max = LINE_MAX) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function transcriptLine(message) {
  const who = message.role === 'user' ? '主人' : '我';
  return `${who}：${oneLine(message.text, LINE_MAX)}`;
}

function listText(value, max = 200) {
  const joined = (Array.isArray(value) ? value : [])
    .map((item) => String(item ?? '').trim())
    .filter(Boolean)
    .join('、');
  return oneLine(joined, max);
}

/** 工作记录压成一行素材；字段都是白名单里的，缺省就跳过。 */
export function workRecordLine(record) {
  const source = record && typeof record === 'object' ? record : {};
  const project = source.project && typeof source.project === 'object' ? source.project : {};
  const parts = [];
  if (source.title) parts.push(`标题：${oneLine(source.title, 120)}`);
  if (source.task && source.task !== source.title) parts.push(`任务：${oneLine(source.task, 500)}`);
  if (source.status) parts.push(`状态：${source.status}`);
  if (project.name || project.root) parts.push(`仓库：${oneLine([project.name, project.root].filter(Boolean).join(' @ '), 300)}`);
  if (source.sessionId) parts.push(`会话：${oneLine(source.sessionId, 80)}`);
  if (source.turn) parts.push(`轮次：${source.turn}`);
  const files = listText(source.files, 1000);
  if (files) parts.push(`文件：${files}`);
  const commits = listText(source.commits, 300);
  if (commits) parts.push(`commit：${commits}`);
  if (source.summary) parts.push(`摘要：${oneLine(source.summary, 1200)}`);
  const openItems = listText(source.openItems, 1000);
  if (openItems) parts.push(`遗留：${openItems}`);
  const tags = listText(source.tags, 200);
  if (tags) parts.push(`标签：${tags}`);
  return `- ${parts.join('；') || '（无字段）'}`;
}

/** 按字数把若干行切成块；单行超长也独占一块，不拆。 */
export function chunkLines(lines = [], maxChars = 6000) {
  const limit = Math.max(1, Number(maxChars) || 6000);
  const chunks = [];
  let current = [];
  let size = 0;
  for (const line of lines) {
    const text = String(line || '');
    if (current.length && size + text.length + 1 > limit) {
      chunks.push(current.join('\n'));
      current = [];
      size = 0;
    }
    current.push(text);
    size += text.length + 1;
  }
  if (current.length) chunks.push(current.join('\n'));
  return chunks;
}

/**
 * 双段摘要 prompt。chunk 与 merge 共用两段标题协议，只换开头说明。
 *
 * 两份素材按域分开标注；没有素材的一侧写明「空」，避免模型跨域取料。
 */
export function splitSummaryPrompt({
  day = '',
  dailyTranscript = '',
  workTranscript = '',
  dailyMaxChars = 1200,
  workMaxChars = WORK_SUMMARY_MAX_CHARS,
  merge = false,
} = {}) {
  const lead = merge
    ? `下面是 ${day} 这一天按域分段压缩出来的要点。请分别合并去重，压成两段完整的当日摘要。`
    : `下面是 ${day} 这一天的两域素材。请分别压缩成两段摘要。`;
  return [
    lead,
    '',
    '硬性规则：',
    `- 只输出两段，标题固定为 ${DAILY_HEADING} 和 ${WORK_HEADING}，各出现一次；不要输出第三段、解释或额外文字。`,
    '- 【日常对话摘要】只能引用【日常素材】；【工作内容摘要】只能引用【工作素材】。不要跨域取材。',
    '- 每条以 "- " 开头；保持中文；只写素材里有的内容，不要推测。',
    '',
    DAILY_HEADING,
    `规则：只保留主人的生活、情绪、偏好、边界、约定、承诺、日常聊天，以及和工作无关的计划。`,
    '一条都不写：派活 / 委派、工作会话完成通知、代码与文件路径、commit / hash、测试 / 构建 / 部署 / 配置变更、preset / 工具名、仓库名与项目名、worker 标题、模型档位、排障过程、后台任务。',
    '主人在工作讨论里说的「怎么相处 / 怎么汇报」这类偏好归这里；关于任务本身的技术决定不归这里。',
    `当天没有日常素材时，写固定占位「${DAILY_PLACEHOLDER}」。`,
    `不超过 ${dailyMaxChars} 字。`,
    '',
    WORK_HEADING,
    '规则：写当天有哪些 worker / 任务、仓库与目录、改了哪些文件或模块、commit、测试 / 构建 / 部署结果、最终状态、遗留项，以及工作决策与理由。用工作记录口吻，不扮演人格。',
    '不写主人的生活、情绪、闲聊、偏好（除非是工作约定）。',
    '当天没有工作素材时，本段留空（只保留标题）。',
    `不超过 ${workMaxChars} 字。`,
    '',
    '【日常素材】',
    String(dailyTranscript || '').trim() || '（空：当天没有日常对话素材）',
    '',
    '【工作素材】',
    String(workTranscript || '').trim() || '（空：当天没有工作素材）',
    '',
    '输出格式（除此之外不要输出任何内容）：',
    DAILY_HEADING,
    '- …',
    '',
    WORK_HEADING,
    '- …',
  ].join('\n');
}

/** 兼容旧调用：只有一段原文时的 prompt（等价于只有日常素材）。 */
export function compressPrompt({ day, transcript, maxChars }) {
  return splitSummaryPrompt({
    day,
    dailyTranscript: transcript,
    dailyMaxChars: maxChars,
    workTranscript: '',
  });
}

function stripFence(text) {
  return String(text ?? '')
    .replace(/^\s*```[a-zA-Z]*\s*/m, '')
    .replace(/```\s*$/m, '')
    .trim();
}

/**
 * 解析两段输出。必填标题缺失、两域首个标题顺序不对、首个标题前有多余内容一律抛错。
 * 同一域标题重复时不是错误：按出现顺序把各段正文合并，段间用换行连接。
 *
 * 默认要求两段标题都出现，保持旧调用兼容；本次调用没有素材的一域可把对应
 * require* 设为 false，该标题即可省略（出现一次或多次都照常解析）。
 *
 * @param {string} text
 * @param {{requireDaily?: boolean, requireWork?: boolean}} [options]
 * @returns {{dailyText: string, workText: string}}
 */
export function parseSplitSummary(text, { requireDaily = true, requireWork = true } = {}) {
  const raw = stripFence(text);
  if (!raw) throw new Error('日摘要：模型返回为空');

  const positions = [];
  const headings = [
    { kind: 'daily', heading: DAILY_HEADING },
    { kind: 'work', heading: WORK_HEADING },
  ];
  for (const { kind, heading } of headings) {
    let from = 0;
    for (;;) {
      const index = raw.indexOf(heading, from);
      if (index < 0) break;
      positions.push({ kind, heading, index });
      from = index + heading.length;
    }
  }
  positions.sort((a, b) => a.index - b.index);

  const dailyHits = positions.filter((item) => item.kind === 'daily').length;
  const workHits = positions.filter((item) => item.kind === 'work').length;
  const missing = [];
  if (requireDaily && dailyHits === 0) missing.push(DAILY_HEADING);
  if (requireWork && workHits === 0) missing.push(WORK_HEADING);
  if (missing.length) {
    throw new Error(`日摘要：缺少段标题（缺${missing.join('、')}；日常 ${dailyHits} / 工作 ${workHits}）`);
  }

  const firstDaily = positions.find((item) => item.kind === 'daily');
  const firstWork = positions.find((item) => item.kind === 'work');
  if (firstDaily && firstWork && firstDaily.index > firstWork.index) {
    throw new Error('日摘要：段标题顺序不对（应先日常后工作）');
  }
  const firstIndex = positions[0]?.index;
  if (Number.isFinite(firstIndex) && raw.slice(0, firstIndex).trim()) {
    throw new Error('日摘要：段标题前有多余内容');
  }

  const sections = { daily: [], work: [] };
  for (let i = 0; i < positions.length; i += 1) {
    const position = positions[i];
    const end = positions[i + 1]?.index ?? raw.length;
    const body = raw.slice(position.index + position.heading.length, end).trim();
    if (body) sections[position.kind].push(body);
  }
  return {
    dailyText: sections.daily.join('\n'),
    workText: sections.work.join('\n'),
  };
}

function clipText(text, max) {
  const value = String(text ?? '').trim();
  const limit = Math.max(1, Number(max) || 1);
  return value.length > limit ? `${value.slice(0, limit - 1)}…` : value;
}

export function createDaySummarizer({
  complete,
  maxChars = 1200,
  workMaxChars = WORK_SUMMARY_MAX_CHARS,
  chunkChars = 6000,
  maxMergeRounds = 4,
  timeoutMs = 0,
  logger = () => {},
} = {}) {
  const safeMaxChars = Math.max(1, Number(maxChars) || 1200);
  const safeWorkMaxChars = Math.max(1, Number(workMaxChars) || WORK_SUMMARY_MAX_CHARS);
  const configuredTimeoutMs = Number(timeoutMs) > 0 ? Number(timeoutMs) : 0;
  const callOptions = configuredTimeoutMs > 0 ? { timeoutMs: configuredTimeoutMs } : undefined;

  async function oneCall({ day, dailyTranscript, workTranscript, dailyLimit, workLimit, merge = false }) {
    const answer = await complete(splitSummaryPrompt({
      day,
      dailyTranscript,
      workTranscript,
      dailyMaxChars: dailyLimit,
      workMaxChars: workLimit,
      merge,
    }), callOptions);
    return parseSplitSummary(answer, {
      requireDaily: Boolean(String(dailyTranscript || '').trim()),
      requireWork: Boolean(String(workTranscript || '').trim()),
    });
  }

  /**
   * 一个域的切块 / 合并。所有调用都走双段协议，另一域素材留空并丢弃其输出，
   * 保证任何一次调用里都不会同时出现两域的原文。
   */
  async function summarizeDomain({ day, kind, chunks }) {
    const isDaily = kind === 'daily';
    const limit = isDaily ? safeMaxChars : safeWorkMaxChars;
    const perChunkLimit = Math.min(600, limit);
    const rows = Array.isArray(chunks) ? chunks.filter(Boolean) : [];
    if (!rows.length) return '';

    let parts = [];
    for (const chunk of rows) {
      const result = await oneCall({
        day,
        dailyTranscript: isDaily ? chunk : '',
        workTranscript: isDaily ? '' : chunk,
        dailyLimit: perChunkLimit,
        workLimit: perChunkLimit,
      });
      const text = (isDaily ? result.dailyText : result.workText).trim();
      if (!text) throw new Error(`日摘要：${isDaily ? '日常' : '工作'}素材非空但摘要段为空`);
      parts.push(text);
    }

    let round = 0;
    while (parts.length > 1 || parts[0].length > limit) {
      round += 1;
      if (round > maxMergeRounds) break;
      const groups = chunkLines(parts, chunkChars);
      const next = [];
      for (const group of groups) {
        const result = await oneCall({
          day,
          dailyTranscript: isDaily ? group : '',
          workTranscript: isDaily ? '' : group,
          dailyLimit: limit,
          workLimit: limit,
          merge: true,
        });
        const text = (isDaily ? result.dailyText : result.workText).trim();
        if (text) next.push(text);
      }
      if (!next.length) break;
      parts = next;
    }
    const text = parts.join('\n');
    return clipText(text, limit);
  }

  /**
   * 生成两段摘要。
   *
   * @param {object} input
   * @param {string} input.day 逻辑日
   * @param {Array} [input.dailyMessages] 分类后的日常消息
   * @param {Array} [input.workMessages] 分类后的工作消息
   * @param {Array} [input.workRecords] 当天 work/log/<day>.jsonl 的记录
   * @param {Array} [input.skipPrefixes] 额外注入前缀
   * @returns {Promise<{dailyText: string, workText: string}>}
   */
  async function summarizeSplit({
    day,
    dailyMessages = [],
    workMessages = [],
    workRecords = [],
    skipPrefixes = [],
  } = {}) {
    if (typeof complete !== 'function') throw new Error('daySummarizer requires complete(prompt)');
    const daily = usableMessages(dailyMessages, { skipPrefixes });
    const work = usableMessages(workMessages, { skipPrefixes });
    const dailyLines = daily.map(transcriptLine);
    const workLines = [
      ...work.map(transcriptLine),
      ...(Array.isArray(workRecords) ? workRecords : []).map(workRecordLine),
    ];
    const hasDaily = dailyLines.length > 0;
    const hasWork = workLines.length > 0;
    if (!hasDaily && !hasWork) return { dailyText: '', workText: '' };

    const dailyChunks = chunkLines(dailyLines, chunkChars);
    const workChunks = chunkLines(workLines, chunkChars);

    if (dailyChunks.length <= 1 && workChunks.length <= 1) {
      const result = await oneCall({
        day,
        dailyTranscript: dailyChunks[0] || '',
        workTranscript: workChunks[0] || '',
        dailyLimit: safeMaxChars,
        workLimit: safeWorkMaxChars,
      });
      if (hasDaily && !result.dailyText.trim()) {
        throw new Error('日摘要：日常素材非空但日常段为空');
      }
      if (hasWork && !result.workText.trim()) {
        throw new Error('日摘要：工作素材非空但工作段为空');
      }
      const dailyText = hasDaily
        ? clipText(result.dailyText, safeMaxChars)
        : (hasWork ? DAILY_PLACEHOLDER : '');
      const workText = hasWork ? clipText(result.workText, safeWorkMaxChars) : '';
      logger(`日摘要压缩：${day}，日常 ${daily.length} 条 / 工作 ${work.length} 条 + 工作记录 ${workRecords.length} 条 → ${dailyText.length + workText.length} 字`);
      return { dailyText, workText };
    }

    const dailyText = hasDaily ? await summarizeDomain({ day, kind: 'daily', chunks: dailyChunks }) : (hasWork ? DAILY_PLACEHOLDER : '');
    const workText = hasWork ? await summarizeDomain({ day, kind: 'work', chunks: workChunks }) : '';
    if (hasDaily && !dailyText.trim()) throw new Error('日摘要：日常素材非空但日常段为空');
    if (hasWork && !workText.trim()) throw new Error('日摘要：工作素材非空但工作段为空');
    logger(`日摘要压缩：${day}，日常 ${dailyChunks.length} 块 / 工作 ${workChunks.length} 块 → ${dailyText.length + workText.length} 字`);
    return { dailyText, workText: workText.trim() };
  }

  /** 兼容旧 API：只返回日常段。新代码应使用 summarizeSplit。 */
  async function summarize({ day, messages = [], skipPrefixes = [] } = {}) {
    const result = await summarizeSplit({ day, dailyMessages: messages, skipPrefixes });
    return result.dailyText;
  }

  return { summarize, summarizeSplit };
}
