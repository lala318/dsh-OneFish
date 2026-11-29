#!/usr/bin/env node
/**
 * OneFish 自用定时记事 MCP server。
 * 工具只管理 Core 内部记事，不支持向 QQ、B站或其他频道发送消息。
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { createCore } from 'onefish-core/core';

const COMPONENT_ID = 'self-reminder';
const core = createCore();
const reminders = core.reminders.forComponent(COMPONENT_ID);
const server = new McpServer({ name: 'onefish-self-reminder', version: '0.1.0' });

function text(value) {
  return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] };
}

function fail(error) {
  return { content: [{ type: 'text', text: `失败：${String(error?.message ?? error)}` }], isError: true };
}

function present(item) {
  return {
    id: item.id,
    dueAt: new Date(item.dueAt).toISOString(),
    text: item.text,
    status: item.status,
    attempts: item.attempts,
    retryAt: item.retryAt ? new Date(item.retryAt).toISOString() : '',
    lastError: item.lastError,
    createdAt: new Date(item.createdAt).toISOString(),
    deliveredAt: item.deliveredAt ? new Date(item.deliveredAt).toISOString() : '',
  };
}

server.tool(
  'self_reminder_add',
  '给 OneFish 自己安排一条单次定时记事；到期后送回助手会话继续处理，不直接通知主人。dueAt 必须是带时区的 ISO 8601 时间。',
  {
    dueAt: z.string().min(1).describe('到期时间，ISO 8601，必须带 Z 或明确时区偏移，例如 2026-11-30T09:00:00+08:00'),
    text: z.string().min(1).max(1000).describe('到期后要继续处理的事项，最多1000字'),
  },
  async ({ dueAt, text: body }) => {
    try { return text(present(await reminders.add({ dueAt, text: body }))); }
    catch (error) { return fail(error); }
  },
);

server.tool(
  'self_reminder_list',
  '查看 OneFish 自己的定时记事；默认只列未完成事项。',
  {
    limit: z.number().int().min(1).max(100).optional().describe('最多返回几条，默认50'),
    includeFinished: z.boolean().optional().describe('是否同时包含已送达和已取消事项，默认 false'),
  },
  async ({ limit, includeFinished }) => {
    try {
      return text({
        status: reminders.status(),
        items: reminders.list({ limit: limit || 50, includeFinished: includeFinished === true }).map(present),
      });
    } catch (error) { return fail(error); }
  },
);

server.tool(
  'self_reminder_cancel',
  '取消一条尚未送入助手会话的 OneFish 自用记事；已经开始投递或已送达的事项无法撤回。',
  { id: z.string().min(1).describe('记事 id') },
  async ({ id }) => {
    try {
      const result = await reminders.cancel(id);
      return result.item ? text({ ...result, item: present(result.item) }) : text(result);
    } catch (error) { return fail(error); }
  },
);

await server.connect(new StdioServerTransport());
