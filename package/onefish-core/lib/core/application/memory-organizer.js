/**
 * 记忆整理分身的提示词与软约束。
 *
 * 日终整理从「让模型输出 JSON ops」改成「开一个 onefish-memory 会话，让分身
 * 自己读当天日常原文、查旧记忆、调记忆工具」。这里只负责首次消息；硬删除
 * 额度在 MCP memory profile 里执行，条数、core 配额等改成提示词里的软要求。
 */
import { normalizeDayKey } from '../domain/day.js';

/** MCP memory profile 的 serverName；工具全名 = mcp__<serverName>__<rawName>。 */
export const MEMORY_ORGANIZER_SERVER = 'onefish-memory';
export const MEMORY_ORGANIZER_PRESET = 'onefish-memory';
export const MEMORY_ORGANIZER_MAX_DELETES_PER_DAY = 5;

export function memoryToolName(rawName) {
  return `mcp__${MEMORY_ORGANIZER_SERVER}__${rawName}`;
}

/**
 * 新建整理会话时发送的首次消息。必须带逻辑日，并写清「只整理日常」。
 *
 * @param {{day: string}} input
 * @returns {string}
 */
export function buildMemoryOrganizerPrompt({ day } = {}) {
  const logicalDay = normalizeDayKey(day);
  const tool = memoryToolName;
  return [
    `帮我整理 ${logicalDay} 的记忆。你是一次性的「记忆整理分身」，不是在陪聊；做完只交一段简短整理小结。`,
    '',
    '【先读材料和旧记忆】',
    `1. 先调用 ${tool('persona_get')} 读当前人格卡，按人格卡的口吻和边界干活。`,
    `2. 用 ${tool('memory_day_read')} 读 ${logicalDay} 当天的日常原文：day=${logicalDay}，offset 从 0 开始，按 limit 分页，直到 nextOffset 为 null。这份输入只包含分类后的「日常」原文，已排除 onefish-* 注入消息；工作会话、派工、仓库、commit、文件路径、测试/部署结果、排障过程都不在其中，也不要从别处补记工作内容。`,
    `3. 用 ${tool('memory_search')} 和 ${tool('memory_list')} 查已有记忆，先确认有没有同义或重复条目，再决定新增 / 更新 / 替代 / 软删。`,
    '',
    '【整理口径】',
    '- 宁缺毋滥。只记以后还会反复用到、值得长期保留的内容。',
    '- core 只收身份、边界、长期承诺、不可逆事实；平时 0–2 条，确实需要时 3 条也可以。不要为了凑数写 core。',
    '- active 放偏好、近况、关系、项目事实、待办；knowledge 放黑话、梗、表情语义。保留三档原义。',
    '- 不记工作内容。只整理日常，工作串一律不进记忆。',
    `- 不要重复已有条目；优先用 ${tool('memory_update')} / ${tool('memory_supersede')} 修正或替换旧条目。没有值得记的就什么都不做。`,
    '- 不要 update / supersede / delete 任何 `worklog:` 前缀的系统条目。',
    '- 不记密码、令牌、API key、私密身份信息或别人的隐私。',
    '- 不要写日志流水账，不要照抄对话；压成一句能独立理解的话。',
    `- 删除只能软删（${tool('memory_delete')}），且只允许 active / knowledge；目标是 core 时会被拒绝，请让主人 / 主会话决定，不要尝试绕过。`,
    `- 每天最多软删 ${MEMORY_ORGANIZER_MAX_DELETES_PER_DAY} 条（按逻辑日 04:00 换日），这是硬上限；add / update / supersede 没有硬条数上限，但也要克制。`,
    '- 如果是重试（同一天之前整理过），先查已有条目，避免重复堆叠；优先更新已有条目或跳过。',
    '',
    '【收尾】',
    '整个 turn 结束时，只给一段简短小结：新增了哪些、更新 / 替代了哪些、软删了哪些，以及为什么。不要把工具调用过程或闲聊写进小结；小结会被保存为当天记录。',
  ].join('\n');
}
