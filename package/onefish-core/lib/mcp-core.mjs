#!/usr/bin/env node
/**
 * OneFish Core MCP server（stdio）。
 *
 * 只暴露核心工具：人格、记忆、会话。
 * 不依赖 DSH 插件宿主，直接通过 @onefish/core 读写同一份数据。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { createCore, dayKeyOf } from './core/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const core = createCore({ repoRoot });

// 按 env 切工具面：onefish-memory preset 的 MCP client 会传 ONEFISH_MCP_PROFILE=memory，
// 只暴露 5 个记忆整理工具（persona_get / memory_day_read / memory_search / memory_list /
// memory_apply_ops）；不设 env 的现有 core 场景保持不变（工具全在，含主会话 memory_* 写工具）。
const MCP_PROFILE = String(process.env.ONEFISH_MCP_PROFILE ?? '').trim().toLowerCase();
const MEMORY_PROFILE = MCP_PROFILE === 'memory';

const server = new McpServer({ name: MEMORY_PROFILE ? 'onefish-memory' : 'onefish-core', version: '0.2.0' });

const sourceRefSchema = z.object({
  day: z.string().describe('来源逻辑日 YYYY-MM-DD'),
  seq: z.number().int().positive().optional().describe('对话消息 seq（对话来源必填）'),
  kind: z.enum(['manual', 'review', 'migration', 'worklog', 'system']).optional().describe('非对话来源 kind'),
});
const relationSchema = z.object({
  candidateId: z.string().optional().describe('候选记忆 id；只有单一候选时可省'),
  type: z.enum(['entailment', 'contradiction', 'neutral']).describe('蕴含/重复、矛盾/极性反转、中立/不同事实'),
  reason: z.string().optional().describe('判定理由；neutral 必填'),
});
const commonMemoryFields = {
  sourceRefs: z.array(sourceRefSchema).optional().describe('来源必填：对话 [{day,seq}]；非对话 [{day,kind}]'),
  sourceDays: z.array(z.string()).optional(),
  sourceEventIds: z.array(z.string()).optional(),
  occurredAt: z.string().optional().describe('事件实际发生日期（可选，YYYY-MM-DD）'),
  topicCategory: z.enum(['canon', 'preference', 'commitment', 'open_loop', 'decision', 'fact', 'relation', 'event', 'emotion', 'meme', 'slang', 'scenario', 'other']).optional().describe('五类稳定事实必须带 topic'),
  topic: z.string().optional().describe('归一化主题（五类稳定事实必填）'),
  topicRole: z.enum(['current', 'scoped']).optional().describe('默认 current；scoped 需 topicNote + reason'),
  topicNote: z.string().optional().describe('scoped 的适用范围说明'),
  halfLifeDays: z.number().int().optional().describe('正整数，或 -1（永不衰减）；新建/改写正文必填，无默认档'),
  reviewAt: z.string().optional().describe('kind=open_loop 必填，YYYY-MM-DD'),
  reason: z.string().optional().describe('写入理由（scoped / 中立声明不同事实等需要）'),
};
const memoryStatusSchema = z.enum(['active', 'dormant', 'superseded', 'archived', 'all', '']).optional();

/**
 * 主会话工具拿不到真实对话 seq：允许按非对话来源 kind=manual 记（ADR-0011 §3）。
 * 仅主会话 profile 的 MCP 包装层补；整理分身（memory profile）必须显式给 sourceRefs，
 * 服务层本身对缺来源一律拒绝。
 */
function withMainManualSource(payload) {
  if (MEMORY_PROFILE) return payload;
  if (Array.isArray(payload.sourceRefs) && payload.sourceRefs.length) return payload;
  return {
    ...payload,
    sourceRefs: [{ day: dayKeyOf(Date.now(), { rolloverHour: core.config?.rolloverHour ?? 4 }), kind: 'manual' }],
  };
}

function actorOf() {
  return MEMORY_PROFILE ? 'consolidator' : 'agent';
}

function text(value) {
  return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] };
}

function fail(error) {
  return { content: [{ type: 'text', text: String(error?.message ?? error) }], isError: true };
}

server.tool(
  'persona_get',
  '读取当前人格卡（角色名、正文、来源）。每轮新会话或怀疑人格切换时先调用它，再按人格卡说话。',
  {},
  async () => {
    try {
      const persona = core.persona.get();
      return text({
        name: persona.name,
        source: persona.source,
        text: persona.text,
      });
    } catch (error) {
      return fail(error);
    }
  }
);

server.tool(
  'memory_search',
  '检索 OneFish 长期记忆（core / active / knowledge）。默认返回 active + dormant（dormant 权重低）；superseded / archived 需显式给 status 查看。',
  {
    query: z.string().optional().describe('检索词；为空时返回最重要的最近记忆'),
    tier: z.enum(['', 'core', 'active', 'knowledge']).optional().describe('限定层级'),
    status: memoryStatusSchema.describe('按状态查看；缺省 active+dormant；all 查看全部'),
    k: z.number().int().min(1).max(30).optional().describe('返回条数，默认 8'),
  },
  async ({ query, tier, k, status }) => {
    try { return text(await core.memory.search(query || '', { tier: tier || '', k: k || 8, status })); }
    catch (error) { return fail(error); }
  }
);

if (!MEMORY_PROFILE) {
server.tool(
  'memory_preflight',
  '写前只读候选（不改任何记忆、不写审计）：按 op=add|update|supersede 与草稿正文/目标 id 返回该 topic 的现行 current、scoped、历史 history，以及门禁候选 gate 和更宽的 related，正文完整。写入前先调用它看全貌；最终仍用 memory_add / memory_update / memory_supersede / memory_apply_ops 走门禁。',
  {
    op: z.enum(['add', 'update', 'supersede']).optional().describe('写前候选对应 op，默认 add（有 targetId 默认 update）'),
    draft: z.string().optional().describe('草稿正文（add 为准备新增的正文；update/supersede 为准备改写后的新正文）'),
    text: z.string().optional().describe('draft 的别名'),
    targetId: z.string().optional().describe('update / supersede 的目标记忆 id'),
    id: z.string().optional().describe('targetId 的别名'),
    kind: z.enum(['fact', 'preference', 'relation', 'commitment', 'open_loop', 'slang', 'meme', 'sticker', 'other']).optional(),
    tier: z.enum(['core', 'active', 'knowledge']).optional(),
    topicCategory: z.enum(['canon', 'preference', 'commitment', 'open_loop', 'decision', 'fact', 'relation', 'event', 'emotion', 'meme', 'slang', 'scenario', 'other']).optional(),
    topic: z.string().optional(),
    topicRole: z.enum(['current', 'scoped']).optional(),
    topicNote: z.string().optional(),
    limit: z.number().int().min(1).max(100).optional().describe('每个桶的条数上限（默认 20）'),
    maxChars: z.number().int().min(100).max(200000).optional().describe('总字符预算（默认 12000）'),
  },
  async (args) => {
    try {
      const { draft, text: textAlias, targetId, id: idAlias, ...rest } = args;
      const payload = {
        ...rest,
        draft: draft ?? textAlias ?? '',
        targetId: targetId ?? idAlias ?? '',
      };
      return text(await core.memory.preflight(payload));
    } catch (error) {
      return fail(error);
    }
  }
);
}

if (!MEMORY_PROFILE) {
server.tool(
  'memory_add',
  '写入一条长期记忆。五类稳定事实（canon/preference/commitment/open_loop/decision）必须带 topicCategory + topic；同类已有 active 现行版或相似候选时必须先判定关系/改用 update·supersede。新建必填 halfLifeDays（正整数或 -1）和 sourceRefs。',
  {
    text: z.string().min(1).describe('记忆正文，一句话说清'),
    tier: z.enum(['core', 'active', 'knowledge']).optional().describe('默认 active'),
    kind: z.enum(['fact', 'preference', 'relation', 'commitment', 'open_loop', 'slang', 'meme', 'sticker', 'other']).optional(),
    tags: z.array(z.string()).max(8).optional(),
    importance: z.number().int().min(1).max(5).optional(),
    ...commonMemoryFields,
    relation: relationSchema.optional().describe('与相似候选的关系判定'),
    relations: z.array(relationSchema).optional().describe('多个相似候选的逐条关系判定'),
  },
  async ({ text: body, tier, kind, tags, importance, ...fields }) => {
    try {
      const payload = withMainManualSource({ text: body, tier, kind, tags, importance, ...fields, by: 'agent' });
      return text(await core.memory.add(payload, { actor: actorOf() }));
    } catch (error) {
      return fail(error);
    }
  }
);

server.tool(
  'memory_update',
  '按 id 更新一条记忆（文字/层级/类型/标签/重要性/topic 等）。必须带 sourceRefs；改写正文必须带 halfLifeDays（正整数或 -1），只改元数据不刷新 lastConfirmedAt。正文变更时若库里有相似 active 候选，必须给 relation / relations（与 add 同一门禁）；只改元数据不触发相似门禁。',
  {
    id: z.string().describe('记忆 id'),
    text: z.string().optional(),
    tier: z.enum(['core', 'active', 'knowledge']).optional(),
    kind: z.enum(['fact', 'preference', 'relation', 'commitment', 'open_loop', 'slang', 'meme', 'sticker', 'other']).optional(),
    tags: z.array(z.string()).max(8).optional(),
    importance: z.number().int().min(1).max(5).optional(),
    status: z.enum(['active', 'dormant', 'superseded', 'archived']).optional(),
    ...commonMemoryFields,
    relation: relationSchema.optional().describe('与相似候选的关系判定（正文变更时使用）'),
    relations: z.array(relationSchema).optional().describe('多个相似候选的逐条关系判定（正文变更时使用）'),
  },
  async ({ id, ...patch }) => {
    try {
      const payload = withMainManualSource(patch);
      const result = await core.memory.update(id, payload, { actor: actorOf() });
      return result ? text(result) : { content: [{ type: 'text', text: `没有找到记忆：${id}` }], isError: true };
    } catch (error) {
      return fail(error);
    }
  }
);

server.tool(
  'memory_delete',
  MEMORY_PROFILE
    ? '软删除一条记忆（设置页可恢复）。记忆整理只能删 active / knowledge；目标是 core 会被拒绝（请让主人/主会话决定）。按逻辑日 04:00 换日，每天最多软删 5 条。必须带 sourceRefs。'
    : '软删除一条记忆（设置页可恢复）。必须带 sourceRefs（主会话缺省按非对话 manual 记）。',
  { id: z.string().describe('记忆 id'), sourceRefs: z.array(sourceRefSchema).optional(), reason: z.string().optional() },
  async ({ id, sourceRefs, reason }) => {
    try {
      if (MEMORY_PROFILE) {
        const result = await core.memory.removeByConsolidator(id, { sourceRefs, reason, actor: 'consolidator' });
        if (!result?.ok) {
          return { content: [{ type: 'text', text: String(result?.error ?? '删除失败') }], isError: true };
        }
        return text(result.entry);
      }
      // 主会话/设置页路径保持原语义：owner 软删，core 也可删，且不占整理分身的每日额度。
      const payload = withMainManualSource({ sourceRefs, reason });
      const result = await core.memory.remove(id, { ...payload, actor: 'owner' });
      return result ? text(result) : { content: [{ type: 'text', text: `没有找到记忆：${id}` }], isError: true };
    } catch (error) {
      return fail(error);
    }
  }
);
}

server.tool(
  'memory_list',
  '列出记忆（可按层级/关键词/状态/topic/topicCategory/ids 过滤）。默认 active + dormant（dormant 权重低）；superseded / archived 默认不返回，需显式 status 查看；limit 上限 100。',
  {
    tier: z.enum(['', 'core', 'active', 'knowledge']).optional(),
    status: memoryStatusSchema.describe('按状态查看；缺省 active+dormant；all 查看全部'),
    q: z.string().optional(),
    limit: z.number().int().min(1).max(100).optional(),
    topic: z.string().optional().describe('按归一化 topic 精确过滤；配合 status:"all" 可看同 topic 历史'),
    topicCategory: z.enum(['canon', 'preference', 'commitment', 'open_loop', 'decision', 'fact', 'relation', 'event', 'emotion', 'meme', 'slang', 'scenario', 'other']).optional().describe('按 topicCategory 精确过滤'),
    ids: z.array(z.string()).max(100).optional().describe('按记忆 id 列表精确过滤（可取完整正文）'),
  },
  async ({ tier, q, limit, status, topic, topicCategory, ids }) => {
    try {
      return text(core.memory.list({
        tier: tier || '', q: q || '', limit: limit || 30, status,
        topic: topic || '', topicCategory: topicCategory || '', ids: ids || [],
      }));
    } catch (error) { return fail(error); }
  }
);

if (MEMORY_PROFILE) {
  server.tool(
    'memory_apply_ops',
    '按代码生成的整理清单批量提交记忆操作（唯一写工具）。一次提交一批 ops，逐条返回 accepted / rejected + 原因 + 候选；accepted 立即落库，rejected 不落库。可按 rejected 反馈修正后在同一 turn 内再次调用。每个 op 必须带 manifestItemId、sourceRefs、reason；相似候选带 relation/relations 三分判定。',
    {
      day: z.string().describe('逻辑日 YYYY-MM-DD（对应清单 day）'),
      runId: z.string().optional().describe('清单 runId（缺省用当前清单 runId；不匹配会被拒）'),
      batchId: z.string().optional().describe('本批唯一标识（用于重交/幂等追踪）'),
      ops: z.array(z.any()).min(1).describe('结构化 ops 数组：op + manifestItemId + sourceRefs + reason + 字段；可选 relation/relations'),
    },
    async ({ day, runId, batchId, ops }) => {
      try {
        return text(await core.memoryApply.apply({ day, runId: runId || '', batchId: batchId || '', ops }));
      } catch (error) {
        return fail(error);
      }
    }
  );
}

if (MEMORY_PROFILE) {
  server.tool(
    'memory_day_read',
    '分页读取某天分类后的「日常原文」：只含日常对话，已排除 onefish-* 注入消息，工作会话/派工/仓库/commit/文件路径/测试部署等都不在其中，也不要整理工作内容。返回 total、offset、limit、nextOffset 和 records（序号 seq / 角色 role / 文本 text）；offset 从 0 开始，nextOffset=null 表示读完。只读。',
    {
      day: z.string().describe('逻辑日 YYYY-MM-DD'),
      offset: z.number().int().min(0).optional().describe('从第几条开始（0 基），默认 0'),
      limit: z.number().int().min(1).max(50).optional().describe('本次最多读几条，默认 10，最大 50'),
    },
    async ({ day, offset, limit }) => {
      try {
        return text(core.memoryDay.read({ day, offset: offset || 0, limit: limit || 10 }));
      } catch (error) {
        return fail(error);
      }
    }
  );
}

if (!MEMORY_PROFILE) {
server.tool(
  'board_read',
  '读取我的留言板（一整块文本）：日会话里「我」自己的草稿区，只放昨天没说完的话、我答应过的事、今天打算碰的话题。我的留言板不是记忆/待办/提醒，不进检索、遗忘曲线或日终整理。上限 400 字（按码点计，含内部换行），写空串清空。返回当前全文 text、已用字数 used 与上限 limit。',
  {},
  async () => {
    try { return text(core.board.read()); }
    catch (error) { return fail(error); }
  }
);

server.tool(
  'board_write',
  '覆盖写入我的留言板整块文本（TXT 整块，不分条目；写空串清空）。我的留言板不是记忆/待办/提醒，不进检索、遗忘曲线或日终整理。写入前 CRLF 转 LF、去掉首尾空白，内部换行与内容原样保留；整块最多 400 字（按码点计，含内部换行），超过直接报错，不自动截断、不落盘。返回写入后的 text、used、limit。',
  { text: z.string().describe('整块留言文本；空串表示清空；最多 400 字') },
  async ({ text: body }) => {
    try { return text(core.board.write({ text: body })); }
    catch (error) { return fail(error); }
  }
);

}

if (!MEMORY_PROFILE) {
server.tool(
  'memory_archive_search',
  '检索全量档案（按天归档的会话原文）；与 memory_search 的 memory-space 检索不同，建议只在有必要时使用。',
  {
    query: z.string().min(1),
    limit: z.number().int().min(1).max(50).optional(),
  },
  async ({ query, limit }) => {
    try { return text(core.archive.search(query, { limit: limit || 8 })); }
    catch (error) { return fail(error); }
  }
);

server.tool(
  'session_get',
  '查看日会话状态（今日 sessionId、封存/整理状态；消息历史在 DSH，不在此工具里）。',
  {},
  async () => {
    try {
      const status = core.session.status();
      return text({
        current: status.active,
        stats: status.stats,
        recent: status.recent,
      });
    } catch (error) {
      return fail(error);
    }
  }
);

server.tool(
  'memory_consolidation_prompt',
  '生成某天的记忆整理提示词，交给模型输出 JSON ops；通常由夜间整理调用。',
  {
    day: z.string().describe('逻辑日 YYYY-MM-DD'),
    digest: z.string().optional().describe('当天摘要，可选'),
  },
  async ({ day, digest }) => {
    try { return text(core.memory.consolidationPrompt({ day, digest: digest || '' })); }
    catch (error) { return fail(error); }
  }
);

server.tool(
  'memory_consolidate_apply',
  '把模型输出的 {"ops":[...]} 校验后应用到记忆空间；人工只保留删除/手动添加，不做逐条审计。',
  {
    day: z.string().describe('逻辑日 YYYY-MM-DD'),
    text: z.string().min(1).describe('模型输出的 JSON 文本'),
  },
  async ({ day, text: body }) => {
    try { return text(await core.memory.applyConsolidation({ day, text: body })); }
    catch (error) { return fail(error); }
  }
);

}

if (!MEMORY_PROFILE) {
server.tool(
  'memory_supersede',
  '用一条新事实替代旧事实：旧条目保留并转 superseded，新条目 active；用于处理过时或矛盾记忆。必须带 sourceRefs 和 halfLifeDays；五类稳定事实需 topicCategory + topic。若库里有相似 active 候选，必须给 relation / relations（与 add 同一门禁）。',
  {
    id: z.string().describe('被替代的旧记忆 id'),
    text: z.string().min(1).describe('新事实'),
    tier: z.enum(['core', 'active', 'knowledge']).optional(),
    kind: z.enum(['fact', 'preference', 'relation', 'commitment', 'open_loop', 'slang', 'meme', 'sticker', 'other']).optional(),
    tags: z.array(z.string()).max(8).optional(),
    importance: z.number().int().min(1).max(5).optional(),
    confidence: z.number().min(0).max(1).optional(),
    ...commonMemoryFields,
    relation: relationSchema.optional().describe('与相似候选的关系判定'),
    relations: z.array(relationSchema).optional().describe('多个相似候选的逐条关系判定'),
  },
  async ({ id, ...patch }) => {
    try {
      const payload = withMainManualSource(patch);
      const result = await core.memory.supersede(id, payload, { actor: actorOf() });
      return result ? text(result) : { content: [{ type: 'text', text: `没有找到记忆：${id}` }], isError: true };
    } catch (error) { return fail(error); }
  }
);

server.tool(
  'idle_status',
  '查看空闲钟状态（是否启用、当前空闲时长、冷却与今日触发次数）。',
  {},
  async () => {
    try { return text(core.idle.status()); }
    catch (error) { return fail(error); }
  }
);

server.tool(
  'idle_preview',
  '预览下次空闲钟触发时会发给当前日会话的文本。',
  {},
  async () => {
    try { return text(core.idle.preview()); }
    catch (error) { return fail(error); }
  }
);

server.tool(
  'memory_maintain',
  '执行一次记忆维护：遗忘曲线衰减、去重、向量索引重建。夜间整理也走同一条路径。',
  { day: z.string().optional().describe('逻辑日，可选') },
  async ({ day }) => {
    try { return text(await core.memory.maintain({ day: day || '' })); }
    catch (error) { return fail(error); }
  }
);

}

await server.connect(new StdioServerTransport());
