/**
 * 记忆整理分身的提示词与软约束（ADR-0011 §8，阶段 2）。
 *
 * 日终整理从「让模型直接调 memory_add/update/supersede/delete」改成：
 *   代码生成清单 → 开 onefish-memory 会话 → 分身用 memory_apply_ops 批量提交 ops
 *   → 逐条 accepted/rejected → 同 turn 可修正重交 → 最后交小结。
 *
 * 这里只负责第一次消息与清单的提示词渲染；硬校验在 memory-apply-ops / memory 服务层。
 */
import { normalizeDayKey } from '../domain/day.js';

/** MCP memory profile 的 serverName；工具全名 = mcp__<serverName>__<rawName>。 */
export const MEMORY_ORGANIZER_SERVER = 'onefish-memory';
export const MEMORY_ORGANIZER_PRESET = 'onefish-memory';
/** active / knowledge 每天最多软删 5 条（core 不再硬闸，也不占该额度）。 */
export const MEMORY_ORGANIZER_MAX_DELETES_PER_DAY = 5;

export function memoryToolName(rawName) {
  return `mcp__${MEMORY_ORGANIZER_SERVER}__${rawName}`;
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

/** 先做 well-formed 防御：运行时支持 toWellFormed 就用，否则替换孤立代理码元。 */
function wellFormedText(text) {
  const value = String(text ?? '');
  if (typeof value.toWellFormed === 'function') return value.toWellFormed();
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (Number.isInteger(next) && next >= 0xdc00 && next <= 0xdfff) {
        out += value[i] + value[i + 1];
        i += 1;
      } else {
        out += '\uFFFD';
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += '\uFFFD';
    } else {
      out += value[i];
    }
  }
  return out;
}

/** 按码点截断，绝不切在 UTF-16 代理对中间；长度语义仍是最多 max 个码点 + …。 */
function clip(text, max = 100) {
  const value = wellFormedText(text).replace(/\s+/g, ' ').trim();
  const chars = Array.from(value);
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : value;
}

function entryLine(entry) {
  if (!entry) return '';
  const role = entry.topicRole ? `/${entry.topicRole}` : '';
  const topic = entry.topic ? ` topic=${entry.topic}` : '';
  return `${entry.id}[${entry.tier}/${entry.status}${role}${topic}] ${clip(entry.text, 90)}`;
}

function itemHeader(item) {
  const entryIds = asArray(item?.entryIds).map(String);
  return `manifestItemId=${item.id}｜entryIds=[${entryIds.length ? entryIds.join(', ') : '空'}]`;
}

/**
 * 把清单渲染成提示词里的紧凑文本（清单文件本体由 MCP 进程读取校验）。
 * 每个候选项都显式标注可引用的 manifestItemId 与 entryIds 对应关系，避免模型拿 msg:* 去改旧条。
 * @param {object|null} manifest
 * @returns {string[]}
 */
export function renderManifestForPrompt(manifest = null) {
  if (!manifest || !Array.isArray(manifest.items)) {
    return ['（本次没有可用的整理清单；不要提交 memory_apply_ops，只交小结。）'];
  }
  const items = manifest.items;
  const ofType = (type) => items.filter((item) => item.type === type);
  const lines = [];
  lines.push(`清单 runId：${manifest.runId || '(无)'}；清单文件：${manifest.inputFile ? `state/memory-runs/${manifest.day}.manifest.json` : '(见 state/memory-runs)'}`);
  lines.push('- 引用规则（先读）：update / reinforce / supersede 等改动旧条时，目标 id 必须落在所引用的 topic:/related:/duplicate: 等候选项的 entryIds 里；msg:* 是今日新消息项，entryIds 为空，不能拿来做改动旧条的依据；消息 seq 只写进 sourceRefs，不写进 id/manifestItemId。');
  const messages = ofType('new-message');
  if (messages.length) {
    lines.push('- 今日新消息项（对应 input.jsonl 的 seq；用 memory_day_read 读原文；以下各项 entryIds 都是空的，只是新增正文/来源依据，不能当改动旧条的目标）：');
    lines.push(`  - ${messages.map((item) => `manifestItemId=${item.id}｜entryIds=[]`).join('、')}`);
    lines.push('  - 新增时 sourceRefs 用 {"day":"<逻辑日>","seq":<上面的 seq>}；msg:<seq> 的 seq 就是冒号后的数字。');
  } else {
    lines.push('- 今日新消息项：（清单里没有新消息项）');
  }
  const topics = ofType('topic');
  if (topics.length) {
    lines.push('- 既有 topic 候选（优先在既有槽位里 update / supersede；只有不同适用范围才 scoped+topicNote+reason）：');
    for (const item of topics) {
      lines.push(`  - ${itemHeader(item)}${item.topicCategory ? `（${item.topicCategory}）` : ''}：${asArray(item.entries).map(entryLine).join(' | ')}`);
    }
  } else {
    lines.push('- 既有 topic 候选：（无）');
  }
  const related = ofType('related');
  if (related.length) {
    lines.push('- 相关旧条：');
    for (const item of related) {
      lines.push(`  - ${itemHeader(item)}${item.strong ? '（强）' : '（弱）'}：${asArray(item.entries).map(entryLine).join(' | ')}`);
    }
  } else {
    lines.push('- 相关旧条：（无）');
  }
  const reviews = ofType('review');
  if (reviews.length) {
    lines.push(`- 到期复审项（按到期时间排序；本批 ${reviews.length}/${manifest.reviewBatch?.total ?? reviews.length}${manifest.reviewBatch?.truncated ? '，已截断' : ''}）：`);
    for (const item of reviews) {
      const due = asArray(item.dueReasons).join('+') || 'due';
      lines.push(`  - ${itemHeader(item)}（${due}${item.dueDate ? `，到期 ${item.dueDate}` : ''}）：${asArray(item.entries).map(entryLine).join(' | ')}`);
    }
  } else {
    lines.push('- 到期复审项：（无）');
  }
  const conflicts = ofType('conflict');
  if (conflicts.length) {
    lines.push('- 同 topic 多 active 冲突（强路径）：');
    for (const item of conflicts) {
      lines.push(`  - ${itemHeader(item)}：${asArray(item.entries).map(entryLine).join(' | ')}`);
    }
  } else {
    lines.push('- 同 topic 多 active 冲突：无');
  }
  const duplicates = ofType('duplicate');
  if (duplicates.length) {
    lines.push('- 近重复/合并候选（强/弱仅标类别，必须自己给关系判定，不能只看相似度）：');
    for (const item of duplicates) {
      lines.push(`  - ${itemHeader(item)}（${item.strong ? '强路径' : '弱路径'}，相似 ${Number(item.similarity || 0).toFixed(2)}）：${asArray(item.entries).map(entryLine).join(' ↔ ')}`);
    }
  } else {
    lines.push('- 近重复/合并候选：无');
  }
  return lines;
}

/**
 * 新建整理会话时发送的首次消息。必须带逻辑日；清单由 session 先生成并传入。
 *
 * @param {{day: string, manifest?: object|null}} input
 * @returns {string}
 */
export function buildMemoryOrganizerPrompt({ day, manifest = null } = {}) {
  const logicalDay = normalizeDayKey(day);
  const tool = memoryToolName;
  return [
    `帮我整理 ${logicalDay} 的记忆。你是一次性的「记忆整理分身」，不是在陪聊；按代码生成的整理清单干活，做完只交一段简短整理小结。`,
    '',
    '【先读材料和清单】',
    `1. 先调用 ${tool('persona_get')} 读当前人格卡，按人格卡的口吻和边界干活。`,
    `2. 用 ${tool('memory_day_read')} 读 ${logicalDay} 当天的日常原文：day=${logicalDay}，offset 从 0 开始，按 limit 分页，直到 nextOffset 为 null。这份输入只包含分类后的「日常」原文，已排除 onefish-* 注入消息；工作会话、派工、仓库、commit、文件路径、测试/部署结果、排障过程都不在其中，也不要从别处补记工作内容。`,
    `3. 下面是代码生成的整理清单（也会被 memory_apply_ops 用来校验引用）；清单外的 id 不要编造：`,
    ...renderManifestForPrompt(manifest),
    '',
    '【怎么写入】',
    `- 唯一写工具是 ${tool('memory_apply_ops')}（另外三个只读工具：${tool('memory_search')} / ${tool('memory_list')} / ${tool('memory_day_read')}）。不再有 memory_add / memory_update / memory_supersede / memory_delete。`,
    '- 一次提交一批 ops：{ day: "' + logicalDay + '", runId, batchId?, ops: [...] }。每个 op 必须带 `op`、`manifestItemId`（或 manifestItemIds，必须是本清单里的项）、`sourceRefs`、`reason`。',
    '- 引用规则（硬校验）：清单里每个候选项都标了 `manifestItemId=...｜entryIds=[...]`。update / reinforce / supersede / delete / renew / merge 的目标 id 必须落在所引用的 topic:/related:/duplicate: 等候选项的 entryIds 里；`msg:*` 是新消息项，entryIds 为空，不能拿来做改动旧条的依据，只能配合 `sourceRefs` 用于新增。被拒回执若写「应引用：xxx」，把 `manifestItemId` 换成该候选项后重交。',
    '- `sourceRefs` 才写消息 seq：今日日常消息用 `[{"day":"' + logicalDay + '","seq":消息seq}]`（seq 来自 memory_day_read 或 msg:<seq> 的 seq，不是 op 的目标 id）；复审等非对话来源用 `[{"day":"' + logicalDay + '","kind":"review"}]`。对话 seq 必须对得上今日消息，否则拒绝。',
    '- 支持的 op：add / update / supersede / reinforce / merge / renew / dormant / archived / restore / activate / delete（soft delete）/ status。',
    '- 五类稳定事实（topicCategory = canon / preference / commitment / open_loop / decision）必须带 topic；同类已有 active 现行版时不能默认 add：改 update / supersede，或 scoped + topicNote + reason 并存。',
    '- 相似候选只是粗筛，不能只看相似度：add 与正文变更的 update / supersede 都必须给 `relation` / `relations`（{ candidateId, type:"entailment"|"contradiction"|"neutral", reason }）；只改元数据不触发相似门禁。蕴含/重复不新增，走 reinforce 或 merge；矛盾/极性反转走 update / supersede；中立/声明不同事实必须写 `relation.reason`。',
    '- 需要看某 topic 的全量现行 / scoped / 历史或补完整正文时，用 memory_list 的 topic / topicCategory / ids 过滤（默认 active + dormant；看 superseded / archived 要显式 status:"all"）。',
    '- 新建 / 改写正文必须给 `halfLifeDays`（正整数或 -1，永不衰减，没有默认档）；`kind=open_loop` 必须给 `reviewAt`；`occurredAt` 可选（YYYY-MM-DD）。',
    '',
    '【整理口径】',
    '- 宁缺毋滥，别写日志流水账。只记以后还会反复用到、值得长期保留的内容。',
    '- core 只收身份、边界、长期承诺、不可逆事实；平时 0–2 条，确实需要时 3 条也可以。不要为了凑数写 core。core 要少动；确有必要时可以用 delete 软删（不再是主人批准硬闸），但仍应克制。',
    '- active 放偏好、近况、关系、项目事实、待办；knowledge 放黑话、梗、表情语义。保留三档原义。',
    '- 不记工作内容。只整理日常，工作串一律不进记忆。',
    '- `worklog:` 前缀的系统条目只读，不进清单，也不要尝试修改或删除。不记密码、令牌、API key、私密身份信息或别人的隐私。',
    '- 复审 op 三选一且必须写理由：renew（确认续期，刷新 lastConfirmedAt）/ supersede（变化后替换）/ dormant 或 archived（过期/不再需要，必须明确选一个）。到期项若这轮不处理，保持原状态，下次清单还会出现。',
    '- active / knowledge 软删每天最多 5 条（按逻辑日 04:00 换日）；core 软删不占该额度，但同样审计、可恢复。',
    '- rejected op 不落库；按回执里的原因、候选和建议修正后在同一 turn 内再次调用 memory_apply_ops，直到没有该改的。最终仍未修正的 rejected op 会进入主人待裁清单；不要把拒绝当成已经完成。',
    '- 如果是重试（同一天之前整理过），先查清单与已有条目，避免重复堆叠；优先更新已有条目或跳过。',
    '',
    '【收尾】',
    '整个 turn 结束时，只给一段简短小结：新增了哪些、更新 / 替代 / 合并 / 续期 / 休眠 / 归档 / 软删了哪些，以及为什么；有 rejected 未修正的也写清。不要把工具调用过程或闲聊写进小结；小结会被保存为当天记录。',
  ].join('\n');
}
