#!/usr/bin/env node
/**
 * OneFish Core MCP server 端到端回归：起 stdio server，列工具，调 persona_get / memory_add / memory_search。
 * 运行：node onefish-core/test/mcp.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'onefish-core-mcp-'));

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

try {
  const character = path.join(temp, 'characters', 'c1');
  write(path.join(temp, 'characters', 'current.json'), JSON.stringify({ version: 1, id: 'c1', name: 'MCP 测试' }));
  write(path.join(character, 'character.json'), JSON.stringify({ name: 'MCP 测试' }));
  write(path.join(character, 'persona.md'), '# MCP 测试\n\n你是 MCP 测试人格。\n');

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(root, 'onefish-core/lib/mcp-core.mjs')],
    env: { ...process.env, ONEFISH_CORE_HOME: temp },
    stderr: 'inherit',
  });
  const client = new Client({ name: 'onefish-core-test', version: '1.0.0' }, { capabilities: {} });
  try {
    await client.connect(transport);
    const list = await client.listTools();
    const toolsByName = new Map(list.tools.map((tool) => [tool.name, tool]));
    const names = list.tools.map((tool) => tool.name);
    for (const name of ['persona_get', 'memory_search', 'memory_add', 'memory_update', 'memory_delete', 'memory_list', 'memory_preflight', 'memory_supersede', 'memory_archive_search', 'session_get', 'board_read', 'board_write']) {
      assert.ok(names.includes(name), `应注册工具：${name}`);
    }
    assert.equal(names.includes('board_add'), false, '旧工具 board_add 应已删除');
    assert.equal(names.includes('board_delete'), false, '旧工具 board_delete 应已删除');
    // ADR-0012：update / supersede 接受 relation / relations；memory_list 增加 topic / topicCategory / ids 过滤。
    for (const name of ['memory_update', 'memory_supersede']) {
      const props = toolsByName.get(name)?.inputSchema?.properties || {};
      assert.ok(props.relation, `${name} 应接受 relation`);
      assert.ok(props.relations, `${name} 应接受 relations`);
    }
    const listProps = toolsByName.get('memory_list')?.inputSchema?.properties || {};
    for (const key of ['topic', 'topicCategory', 'ids']) assert.ok(listProps[key], `memory_list 应支持 ${key}`);
    const preflightProps = toolsByName.get('memory_preflight')?.inputSchema?.properties || {};
    for (const key of ['op', 'draft', 'targetId']) assert.ok(preflightProps[key], `memory_preflight 应支持 ${key}`);

    const persona = await client.callTool({ name: 'persona_get', arguments: {} });
    assert.match(String(persona.content?.[0]?.text || ''), /MCP 测试人格/);

    const added = await client.callTool({
      name: 'memory_add',
      arguments: {
        text: 'MCP 写入的记忆', tier: 'active', kind: 'fact', tags: ['test'],
        halfLifeDays: 30, topicCategory: 'other',
      },
    });
    assert.match(String(added.content?.[0]?.text || ''), /MCP 写入的记忆/);
    const addedEntry = JSON.parse(String(added.content?.[0]?.text || '{}'));
    assert.deepEqual(addedEntry.sourceRefs?.map((ref) => ref.kind), ['manual'], '主会话 MCP 缺对话 seq 时按 manual 来源记');
    assert.equal(addedEntry.halfLifeDays, 30);

    // 主会话 MCP 同样走服务层门禁：非法 halfLifeDays / 同 topic 槽位冲突都返回可读错误。
    const badHalf = await client.callTool({
      name: 'memory_add',
      arguments: { text: 'MCP 非法半衰期', tier: 'active', topicCategory: 'other', halfLifeDays: 0 },
    });
    assert.equal(badHalf.isError, true);
    assert.match(String(badHalf.content?.[0]?.text || ''), /halfLifeDays/);
    const preferOne = await client.callTool({
      name: 'memory_add',
      arguments: {
        text: 'MCP 偏好：喜欢咖啡', tier: 'active', kind: 'preference',
        halfLifeDays: 30, topicCategory: 'preference', topic: 'MCP咖啡',
      },
    });
    assert.notEqual(preferOne.isError, true);
    const preferOneEntry = JSON.parse(String(preferOne.content?.[0]?.text || '{}'));
    const preferTwo = await client.callTool({
      name: 'memory_add',
      arguments: {
        text: 'MCP 偏好：每天喝咖啡', tier: 'active', kind: 'preference',
        halfLifeDays: 30, topicCategory: 'preference', topic: 'MCP咖啡',
      },
    });
    assert.equal(preferTwo.isError, true);
    assert.match(String(preferTwo.content?.[0]?.text || ''), /同 topic|槽位/);

    const searched = await client.callTool({ name: 'memory_search', arguments: { query: 'MCP', k: 5 } });
    assert.match(String(searched.content?.[0]?.text || ''), /MCP 写入的记忆/);

    // 写前只读候选：按 topic 看现行版；memory_list 支持 topic 过滤且仍默认 active+dormant。
    const preflight = await client.callTool({
      name: 'memory_preflight',
      arguments: {
        op: 'add', draft: 'MCP 偏好：每天喝咖啡', topicCategory: 'preference', topic: 'MCP咖啡',
      },
    });
    assert.notEqual(preflight.isError, true, 'preflight 只读提示，不拒绝');
    const preflightBody = JSON.parse(String(preflight.content?.[0]?.text || '{}'));
    assert.deepEqual(preflightBody.topic?.current?.map((row) => row.text), ['MCP 偏好：喜欢咖啡']);
    assert.ok(Array.isArray(preflightBody.gate) && preflightBody.gate.some((row) => row.id === preferOneEntry.id), 'preflight gate 与 add 同源候选');

    const listByTopic = await client.callTool({ name: 'memory_list', arguments: { topic: 'MCP咖啡' } });
    const listed = JSON.parse(String(listByTopic.content?.[0]?.text || '[]'));
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, preferOneEntry.id);
    const listAll = await client.callTool({ name: 'memory_list', arguments: { ids: [preferOneEntry.id], status: 'all' } });
    assert.equal(JSON.parse(String(listAll.content?.[0]?.text || '[]')).length, 1);
    // 只读：preflight 不新增/修改条目。
    const listedAfter = JSON.parse(String((await client.callTool({ name: 'memory_list', arguments: { status: 'all', limit: 100 } })).content?.[0]?.text || '[]'));
    assert.ok(!listedAfter.some((row) => row.text === 'MCP 偏好：每天喝咖啡'));

    // 留言板 MCP 端到端：空 → 写入 → read → 覆盖更短 → 超 400 报错 → 清空
    const boardEmpty = await client.callTool({ name: 'board_read', arguments: {} });
    assert.deepEqual(
      JSON.parse(String(boardEmpty.content?.[0]?.text || '{}')),
      { text: '', used: 0, limit: 400 },
    );

    const boardWritten = await client.callTool({
      name: 'board_write',
      arguments: { text: '第一行\r\n第二行' },
    });
    assert.deepEqual(
      JSON.parse(String(boardWritten.content?.[0]?.text || '{}')),
      { text: '第一行\n第二行', used: 7, limit: 400 },
    );
    const boardRead = await client.callTool({ name: 'board_read', arguments: {} });
    assert.deepEqual(
      JSON.parse(String(boardRead.content?.[0]?.text || '{}')),
      { text: '第一行\n第二行', used: 7, limit: 400 },
    );

    const boardShort = await client.callTool({ name: 'board_write', arguments: { text: '更短' } });
    assert.deepEqual(
      JSON.parse(String(boardShort.content?.[0]?.text || '{}')),
      { text: '更短', used: 2, limit: 400 },
    );
    const boardReadShort = await client.callTool({ name: 'board_read', arguments: {} });
    assert.deepEqual(
      JSON.parse(String(boardReadShort.content?.[0]?.text || '{}')),
      { text: '更短', used: 2, limit: 400 },
    );

    const boardTooLong = await client.callTool({ name: 'board_write', arguments: { text: '长'.repeat(401) } });
    assert.equal(boardTooLong.isError, true);
    assert.match(String(boardTooLong.content?.[0]?.text || ''), /当前 401 字/);
    assert.match(String(boardTooLong.content?.[0]?.text || ''), /上限 400 字/);
    const boardAfterTooLong = await client.callTool({ name: 'board_read', arguments: {} });
    assert.deepEqual(
      JSON.parse(String(boardAfterTooLong.content?.[0]?.text || '{}')),
      { text: '更短', used: 2, limit: 400 },
      '超长拒绝后不落盘',
    );

    const boardCleared = await client.callTool({ name: 'board_write', arguments: { text: '' } });
    assert.deepEqual(
      JSON.parse(String(boardCleared.content?.[0]?.text || '{}')),
      { text: '', used: 0, limit: 400 },
    );
    const boardReadCleared = await client.callTool({ name: 'board_read', arguments: {} });
    assert.deepEqual(
      JSON.parse(String(boardReadCleared.content?.[0]?.text || '{}')),
      { text: '', used: 0, limit: 400 },
    );

    const sessions = await client.callTool({ name: 'session_get', arguments: {} });
    assert.match(String(sessions.content?.[0]?.text || ''), /stats/);
    console.log('✅ OneFish Core MCP 测试通过');
  } finally {
    await client.close().catch(() => {});
  }
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
