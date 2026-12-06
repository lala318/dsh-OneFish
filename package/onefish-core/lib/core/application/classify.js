/**
 * 日终对话分域：把当天 usableMessages 逐条分成「日常」「工作」两个集合。
 *
 * 这是独立的前置模型调用：一次只输出每条消息的 id → kind，不生成摘要。
 * 后续步骤（整理器 / 双段摘要）只拿分类后的集合，不再各自判断一次。
 * 失败一律抛错，由 consolidateDay 统一的失败处理接住（pending、下次重跑）。
 *
 * 口径见 ADR-0010 §3.0：一条消息只进一个集合；`work/log/<day>.jsonl` 不参与分类。
 */
import { usableMessages } from '../domain/day-messages.js';

const MESSAGE_KINDS = new Set(['daily', 'work']);
const LINE_MAX = 600;

function oneLine(text, max = LINE_MAX) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function roleName(message) {
  return message?.role === 'user' ? '主人' : '我';
}

/**
 * 给每条可用消息一个稳定 id。
 *
 * 优先用归档消息的 `seq`（同一天一个会话内唯一）；seq 缺失、非正整数或重复时
 * 退化为本次运行内的下标 `m1…mN`——分类只在当天这一次运行里回指，不落盘。
 */
export function assignMessageIds(messages = []) {
  const rows = Array.isArray(messages) ? messages : [];
  const seqs = rows.map((message) => Number(message?.seq));
  const unique = new Set(seqs);
  const useSeq = rows.length > 0
    && unique.size === rows.length
    && seqs.every((seq) => Number.isSafeInteger(seq) && seq > 0);
  return rows.map((message, index) => ({
    id: useSeq ? String(seqs[index]) : `m${index + 1}`,
    message,
  }));
}

/** 按字数把带 id 的消息切成块；单条超长也独占一块，不拆。 */
export function chunkEntries(entries = [], maxChars = 6000) {
  const limit = Math.max(1, Number(maxChars) || 6000);
  const chunks = [];
  let current = [];
  let size = 0;
  for (const entry of Array.isArray(entries) ? entries : []) {
    const text = `[${entry.id}] ${roleName(entry.message)}：${oneLine(entry.message?.text)}`;
    if (current.length && size + text.length + 1 > limit) {
      chunks.push(current);
      current = [];
      size = 0;
    }
    current.push(entry);
    size += text.length + 1;
  }
  if (current.length) chunks.push(current);
  return chunks;
}

export function classifyPrompt({ day = '', entries = [] } = {}) {
  const lines = (Array.isArray(entries) ? entries : []).map((entry) => (
    `[${entry.id}] ${roleName(entry.message)}：${oneLine(entry.message?.text)}`
  ));
  return [
    `下面是我（OneFish）和主人在 ${day} 这一天的对话。请逐条判断每条消息属于「日常」还是「工作」。`,
    '',
    '判定口径：',
    '- 工作：派活 / 委派、工作会话与 worker 标题、代码与文件路径、仓库与项目名、commit、测试 / 构建 / 部署 / 配置变更、preset / 工具名、模型档位、技术选型与排障过程、后台任务。',
    '- 日常：主人的生活、情绪、偏好、边界、约定、承诺、日常聊天，以及和工作任务无关的计划。',
    '- 主人在工作讨论里说的「以后怎么汇报 / 怎么相处」这类偏好归日常；关于任务本身的技术决定归工作。',
    '- 一条消息只能进一个集合，不要重复、不要遗漏。',
    '',
    '只输出一个 JSON 对象，不要摘要、不要解释、不要 Markdown 代码围栏：',
    '{"messages":[{"id":"消息 id","kind":"daily"}]}',
    'kind 只能是 "daily" 或 "work"；id 必须原样返回下面每一条，条数必须与输入完全一致。',
    '',
    '【待分类消息】',
    ...lines,
  ].join('\n');
}

function stripFence(text) {
  return String(text ?? '')
    .replace(/^\s*```[a-zA-Z]*\s*/m, '')
    .replace(/```\s*$/m, '')
    .trim();
}

function* balancedJsonObjects(text) {
  for (let start = text.indexOf('{'); start >= 0; start = text.indexOf('{', start + 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          yield text.slice(start, i + 1);
          break;
        }
      }
    }
  }
}

function parseJsonObject(text) {
  const raw = stripFence(text);
  if (!raw) throw new Error('对话分域：模型返回为空');
  let lastError = null;
  for (const candidate of balancedJsonObjects(raw)) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`对话分域：模型输出不是合法 JSON${lastError ? `（${lastError.message}）` : ''}`);
}

/**
 * 解析并严格校验一条分类输出。
 *
 * @returns {Map<string, 'daily'|'work'>} id → kind
 */
export function parseClassification(text, expectedIds = []) {
  const parsed = parseJsonObject(text);
  if (!Array.isArray(parsed.messages)) {
    throw new Error('对话分域：JSON 缺少 messages 数组');
  }
  const expected = (Array.isArray(expectedIds) ? expectedIds : []).map((id) => String(id));
  if (parsed.messages.length !== expected.length) {
    throw new Error(`对话分域：分类条数与输入不一致（输入 ${expected.length} 条，输出 ${parsed.messages.length} 条）`);
  }
  const wanted = new Set(expected);
  const result = new Map();
  for (const item of parsed.messages) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('对话分域：messages 里的条目必须是对象');
    }
    const id = String(item.id ?? '').trim();
    const kind = String(item.kind ?? '').trim();
    if (!id || !wanted.has(id)) {
      throw new Error(`对话分域：未知消息 id ${id || '(空)'}`);
    }
    if (result.has(id)) {
      throw new Error(`对话分域：消息 id 重复 ${id}`);
    }
    if (!MESSAGE_KINDS.has(kind)) {
      throw new Error(`对话分域：非法 kind ${kind || '(空)'}（只能是 daily / work）`);
    }
    result.set(id, kind);
  }
  for (const id of expected) {
    if (!result.has(id)) throw new Error(`对话分域：缺少消息 ${id}`);
  }
  return result;
}

/**
 * 创建分域器。
 *
 * 当天对话超过 chunkChars 时按块分别分类，再按消息 id 合并；所有块都成功才返回。
 */
export function createDayClassifier({
  complete,
  chunkChars = 6000,
  logger = () => {},
} = {}) {
  async function classify({ day, messages = [], skipPrefixes = [] } = {}) {
    if (typeof complete !== 'function') throw new Error('dayClassifier requires complete(prompt)');
    const usable = usableMessages(messages, { skipPrefixes });
    if (!usable.length) {
      return { day, daily: [], work: [], messages: [], dailyIds: [], workIds: [] };
    }

    const identified = assignMessageIds(usable);
    const chunks = chunkEntries(identified, chunkChars);
    const kinds = new Map();
    for (const chunk of chunks) {
      const answer = await complete(classifyPrompt({ day, entries: chunk }));
      const parsed = parseClassification(answer, chunk.map((entry) => entry.id));
      for (const [id, kind] of parsed) {
        if (kinds.has(id)) throw new Error(`对话分域：分块结果里 id 重复 ${id}`);
        kinds.set(id, kind);
      }
    }

    const daily = [];
    const work = [];
    const rows = [];
    for (const entry of identified) {
      const kind = kinds.get(entry.id);
      if (!kind) throw new Error(`对话分域：消息 ${entry.id} 没有分类结果`);
      rows.push({ id: entry.id, kind, message: entry.message });
      (kind === 'daily' ? daily : work).push(entry.message);
    }
    const result = {
      day,
      daily,
      work,
      messages: rows,
      dailyIds: rows.filter((row) => row.kind === 'daily').map((row) => row.id),
      workIds: rows.filter((row) => row.kind === 'work').map((row) => row.id),
    };
    logger(`对话分域：${day}，${usable.length} 条消息 → 日常 ${daily.length} / 工作 ${work.length}，${chunks.length} 块`);
    return result;
  }

  return { classify };
}
