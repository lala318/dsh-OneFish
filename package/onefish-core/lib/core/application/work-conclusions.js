/**
 * 日终结论提炼（ADR-0010 §4.1 / §3.5 第 3 次调用）。
 *
 * 一次模型调用：当天 `work/log/<day>.jsonl` 明细 + 当天工作摘要 → 3–5 条项目级
 * 结论（每条 ≤60 字、结论式陈述）。这一层只生成/解析，不碰文件、不落库：
 *
 *   buildConclusionPrompt   组装提示词；
 *   parseWorkConclusions    从模型文本里解析 `{"conclusions":[...]}` 并严格校验；
 *   createWorkConclusionExtractor  完成一次调用。
 *
 * 调用失败或输出不合格一律抛错，由 `consolidateDay` 降级成「工作摘要规则压缩到
 * 200 字」，照常写记忆条目；不阻断当天整理、不 pending（§4.1 降级语义）。
 */
import { workRecordLine } from './day-summary.js';
import { normalizeWorkConclusions } from '../domain/worklog-memory.js';

export const CONCLUSION_PROMPT_MARKER = '【结论提炼】';

function stripFence(text) {
  return String(text ?? '')
    .replace(/^\s*```[a-zA-Z]*\s*/m, '')
    .replace(/```\s*$/m, '')
    .trim();
}

/** 依次产出文本里的完整 JSON 对象（字符串内的花括号不计数）。 */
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

/**
 * 结论提炼提示词。
 *
 * @param {{day?: string, records?: Array, workSummary?: string}} input
 * @returns {string}
 */
export function buildConclusionPrompt({ day = '', records = [], workSummary = '' } = {}) {
  const marks = (Array.isArray(records) ? records : []).map(workRecordLine);
  return [
    `${CONCLUSION_PROMPT_MARKER}`,
    `下面是 OneFish 在 ${day || '（未指定）'} 这一天的工作记录与工作摘要。请提炼 3–5 条项目级结论，供以后跨天查阅。`,
    '',
    '规则：',
    '- 每条是一条结论式陈述（例：「测试统一用 npm，pnpm 未安装」），不是过程流水账。',
    '- 每条 ≤60 字；只写以后仍然有用的事实：技术选型与约定、环境与工具、关键决定及理由、遗留前提。',
    '- 不写：仓库路径明细、commit hash、文件清单、测试步骤、worker 会话 id、人格口吻、当天情绪。',
    '- 只写材料里有的内容，不要推测；必须输出 3–5 条，不足时写最保守的事实。',
    '- 只输出一个 JSON 对象，不要 Markdown、不要解释、不要代码围栏：',
    '{"conclusions":["结论一","结论二","结论三"]}',
    '',
    '【工作摘要】',
    String(workSummary ?? '').trim() || '（没有工作摘要）',
    '',
    '【工作记录】',
    marks.length ? marks.join('\n') : '（没有工作记录）',
  ].join('\n');
}

/**
 * 解析并严格校验结论输出。
 *
 * @param {string} text 模型输出
 * @returns {string[]} 3–5 条结论（单条超 60 字已按码点截断，末位「…」）
 * @throws {Error} 空输出、非 JSON、缺少 conclusions、条数或合计长度不合格
 */
export function parseWorkConclusions(text) {
  const raw = stripFence(text);
  if (!raw) throw new Error('结论提炼：模型返回为空');

  let lastError = null;
  let sawObject = false;
  for (const candidate of balancedJsonObjects(raw)) {
    sawObject = true;
    let parsed;
    try {
      parsed = JSON.parse(candidate);
    } catch (error) {
      lastError = error;
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    if (!Array.isArray(parsed.conclusions)) continue;
    const list = normalizeWorkConclusions(parsed.conclusions);
    if (list) return list;
    throw new Error('结论提炼：需要 3–5 条、连接后 ≤400 字');
  }
  if (!sawObject) throw new Error('结论提炼：模型输出中没有找到 JSON 对象');
  throw new Error(`结论提炼：解析失败${lastError ? `（${lastError.message}）` : '（缺少 conclusions 数组）'}`);
}

/**
 * 创建结论提炼器。
 *
 * @param {{complete: Function, logger?: Function}} deps
 * @returns {{extract: (input: {day?: string, records?: Array, workSummary?: string}) => Promise<string[]>}}
 */
export function createWorkConclusionExtractor({ complete, logger = () => {} } = {}) {
  async function extract({ day = '', records = [], workSummary = '' } = {}) {
    if (typeof complete !== 'function') throw new Error('workConclusionExtractor requires complete(prompt)');
    if (!Array.isArray(records) || !records.length) return [];
    const answer = await complete(buildConclusionPrompt({ day, records, workSummary }));
    const conclusions = parseWorkConclusions(answer);
    logger(`结论提炼：${day}，${conclusions.length} 条`);
    return conclusions;
  }
  return { extract };
}
