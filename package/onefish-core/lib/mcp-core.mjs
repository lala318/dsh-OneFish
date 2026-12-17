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
import { createCore } from './core/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const core = createCore({ repoRoot });

// 按 env 切工具面：onefish-memory preset 的 MCP client 会传 ONEFISH_MCP_PROFILE=memory，
// 只暴露记忆整理所需的 8 个工具；不设 env 的现有 core 场景保持不变（工具全在）。
const MCP_PROFILE = String(process.env.ONEFISH_MCP_PROFILE ?? '').trim().toLowerCase();
const MEMORY_PROFILE = MCP_PROFILE === 'memory';

const server = new McpServer({ name: MEMORY_PROFILE ? 'onefish-memory' : 'onefish-core', version: '0.1.0' });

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
  '检索 OneFish 长期记忆（core / active / knowledge）。日常优先用它，不要一次拉全库。',
  {
    query: z.string().optional().describe('检索词；为空时返回最重要的最近记忆'),
    tier: z.enum(['', 'core', 'active', 'knowledge']).optional().describe('限定层级'),
    k: z.number().int().min(1).max(30).optional().describe('返回条数，默认 8'),
  },
  async ({ query, tier, k }) => {
    try { return text(await core.memory.search(query || '', { tier: tier || '', k: k || 8 })); }
    catch (error) { return fail(error); }
  }
);

server.tool(
  'memory_add',
  '写入一条长期记忆。core 只放身份/边界/长期承诺；active 放偏好/近况/项目事实；knowledge 放黑话/梗/表情。',
  {
    text: z.string().min(1).describe('记忆正文，一句话说清'),
    tier: z.enum(['core', 'active', 'knowledge']).optional().describe('默认 active'),
    kind: z.enum(['fact', 'preference', 'relation', 'commitment', 'open_loop', 'slang', 'meme', 'sticker', 'other']).optional(),
    tags: z.array(z.string()).max(8).optional(),
    importance: z.number().int().min(1).max(5).optional(),
  },
  async ({ text: body, tier, kind, tags, importance }) => {
    try {
      return text(core.memory.add({ text: body, tier, kind, tags, importance, by: 'agent' }));
    } catch (error) {
      return fail(error);
    }
  }
);

server.tool(
  'memory_update',
  '按 id 更新一条记忆（文字/层级/类型/标签/重要性）。',
  {
    id: z.string().describe('记忆 id'),
    text: z.string().optional(),
    tier: z.enum(['core', 'active', 'knowledge']).optional(),
    kind: z.enum(['fact', 'preference', 'relation', 'commitment', 'open_loop', 'slang', 'meme', 'sticker', 'other']).optional(),
    tags: z.array(z.string()).max(8).optional(),
    importance: z.number().int().min(1).max(5).optional(),
  },
  async ({ id, ...patch }) => {
    try {
      const result = core.memory.update(id, patch);
      return result ? text(result) : { content: [{ type: 'text', text: `没有找到记忆：${id}` }], isError: true };
    } catch (error) {
      return fail(error);
    }
  }
);

server.tool(
  'memory_delete',
  MEMORY_PROFILE
    ? '软删除一条记忆（设置页可恢复）。记忆整理只能删 active / knowledge；目标是 core 会被拒绝（请让主人/主会话决定）。按逻辑日 04:00 换日，每天最多软删 5 条。'
    : '软删除一条记忆（设置页可恢复）。',
  { id: z.string().describe('记忆 id') },
  async ({ id }) => {
    try {
      if (MEMORY_PROFILE) {
        const result = core.memory.removeByConsolidator(id);
        if (!result?.ok) {
          return { content: [{ type: 'text', text: String(result?.error ?? '删除失败') }], isError: true };
        }
        return text(result.entry);
      }
      // 主会话/设置页路径保持原语义：owner 软删，core 也可删，且不占整理分身的每日额度。
      const result = core.memory.remove(id);
      return result ? text(result) : { content: [{ type: 'text', text: `没有找到记忆：${id}` }], isError: true };
    } catch (error) {
      return fail(error);
    }
  }
);

server.tool(
  'memory_list',
  '列出记忆（可按层级/关键词过滤），用于定位 id 或检查当前记忆面。',
  {
    tier: z.enum(['', 'core', 'active', 'knowledge']).optional(),
    q: z.string().optional(),
    limit: z.number().int().min(1).max(100).optional(),
  },
  async ({ tier, q, limit }) => {
    try { return text(core.memory.list({ tier: tier || '', q: q || '', limit: limit || 30 })); }
    catch (error) { return fail(error); }
  }
);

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

server.tool(
  'memory_supersede',
  '用一条新事实替代旧事实：旧条目保留但不再注入/检索；用于处理过时或矛盾记忆。',
  {
    id: z.string().describe('被替代的旧记忆 id'),
    text: z.string().min(1).describe('新事实'),
    tier: z.enum(['core', 'active', 'knowledge']).optional(),
    kind: z.enum(['fact', 'preference', 'relation', 'commitment', 'open_loop', 'slang', 'meme', 'sticker', 'other']).optional(),
    tags: z.array(z.string()).max(8).optional(),
    importance: z.number().int().min(1).max(5).optional(),
    confidence: z.number().min(0).max(1).optional(),
  },
  async ({ id, ...patch }) => {
    try {
      const result = core.memory.supersede(id, patch);
      return result ? text(result) : { content: [{ type: 'text', text: `没有找到记忆：${id}` }], isError: true };
    } catch (error) { return fail(error); }
  }
);

if (!MEMORY_PROFILE) {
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
