#!/usr/bin/env node
/**
 * MCP 端到端：ONEFISH_MCP_PROFILE=memory 的工具面、memory_day_read 分页、
 * memory profile 的删除硬权限（core 拒绝 / active+knowledge 可删 / 第 6 条拒绝），
 * 以及默认 core profile 的既有路径不受影响。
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
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'onefish-memory-mcp-'));
const DAY = '2026-12-16';

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

function textOf(result) {
  return String(result?.content?.[0]?.text || '');
}

function jsonOf(result) {
  return JSON.parse(textOf(result));
}

function startClient(name, extraEnv = {}) {
  const env = { ...process.env, ONEFISH_CORE_HOME: temp, ...extraEnv };
  if (!('ONEFISH_MCP_PROFILE' in extraEnv)) delete env.ONEFISH_MCP_PROFILE;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(root, 'onefish-core/lib/mcp-core.mjs')],
    env,
    stderr: 'inherit',
  });
  const client = new Client({ name, version: '1.0.0' }, { capabilities: {} });
  return { client, transport };
}

try {
  // 与现有 MCP 测试同款最小人格数据。
  write(path.join(temp, 'characters', 'current.json'), JSON.stringify({ version: 1, id: 'c1', name: 'MCP 记忆整理' }));
  write(path.join(temp, 'characters', 'c1', 'character.json'), JSON.stringify({ name: 'MCP 记忆整理' }));
  write(path.join(temp, 'characters', 'c1', 'persona.md'), '# MCP 记忆整理\n\n你是 MCP 记忆整理人格。\n');
  // memory_day_read 的固定样例：3 条真实日常 + 2 条注入（应在读取时被过滤）。
  write(
    path.join(temp, 'state', 'memory-runs', `${DAY}.input.jsonl`),
    [
      { day: DAY, seq: 1, role: 'user', text: '今天有点累，晚上想早点睡。' },
      { day: DAY, seq: 2, role: 'assistant', text: '【开机包】不该出现的内容' },
      { day: DAY, seq: 3, role: 'assistant', text: '那就早点休息。' },
      { day: DAY, seq: 4, role: 'user', text: '【工作会话完成】Work · 不该出现' },
      { day: DAY, seq: 5, role: 'user', text: '周末去哪？' },
    ].map((row) => JSON.stringify(row)).join('\n') + '\n',
  );

  const memory = startClient('onefish-memory-mcp-test', { ONEFISH_MCP_PROFILE: 'memory' });
  const main = startClient('onefish-core-mcp-test');
  try {
    await memory.client.connect(memory.transport);
    await main.client.connect(main.transport);

    const memoryNames = (await memory.client.listTools()).tools.map((tool) => tool.name).sort();
    assert.deepEqual(memoryNames, [
      'memory_add',
      'memory_day_read',
      'memory_delete',
      'memory_list',
      'memory_search',
      'memory_supersede',
      'memory_update',
      'persona_get',
    ], 'memory profile 只能有 8 个记忆整理工具');
    for (const forbidden of ['board_read', 'board_write', 'memory_archive_search', 'session_get', 'idle_status', 'idle_preview', 'memory_maintain', 'memory_consolidation_prompt', 'memory_consolidate_apply']) {
      assert.equal(memoryNames.includes(forbidden), false, `memory profile 不应包含 ${forbidden}`);
    }

    const mainNames = (await main.client.listTools()).tools.map((tool) => tool.name);
    for (const name of ['persona_get', 'memory_search', 'memory_add', 'memory_update', 'memory_delete', 'memory_list', 'memory_archive_search', 'session_get', 'board_read', 'board_write', 'memory_supersede', 'idle_status', 'memory_maintain', 'memory_consolidation_prompt', 'memory_consolidate_apply']) {
      assert.ok(mainNames.includes(name), `默认 core profile 不应回退：缺少 ${name}`);
    }
    assert.equal(mainNames.includes('memory_day_read'), false, '默认 core profile 保持原工具面，不暴露整理输入读取工具');

    const persona = await memory.client.callTool({ name: 'persona_get', arguments: {} });
    assert.match(textOf(persona), /MCP 记忆整理人格/);

    // memory_day_read：固定 day 样例，分页 + 过滤注入。
    const page1 = jsonOf(await memory.client.callTool({
      name: 'memory_day_read',
      arguments: { day: DAY, offset: 0, limit: 2 },
    }));
    assert.equal(page1.day, DAY);
    assert.equal(page1.total, 3, '两条注入消息要被过滤');
    assert.equal(page1.offset, 0);
    assert.equal(page1.limit, 2);
    assert.equal(page1.nextOffset, 2);
    assert.equal(page1.records.length, 2);
    assert.deepEqual(page1.records[0], { seq: 1, role: 'user', text: '今天有点累，晚上想早点睡。' });
    assert.deepEqual(page1.records[1], { seq: 3, role: 'assistant', text: '那就早点休息。' });

    const page2 = jsonOf(await memory.client.callTool({
      name: 'memory_day_read',
      arguments: { day: DAY, offset: 2, limit: 2 },
    }));
    assert.equal(page2.total, 3);
    assert.equal(page2.nextOffset, null);
    assert.equal(page2.records.length, 1);
    assert.deepEqual(page2.records[0], { seq: 5, role: 'user', text: '周末去哪？' });
    assert.ok(!JSON.stringify([page1, page2]).includes('不该出现'), '注入消息不能返回');

    const missing = await memory.client.callTool({ name: 'memory_day_read', arguments: { day: '2026-12-15' } });
    assert.equal(missing.isError, true);
    assert.match(textOf(missing), /没有 2026-12-15 的日常原文输入/);
    const badDay = await memory.client.callTool({ name: 'memory_day_read', arguments: { day: 'bad-day' } });
    assert.equal(badDay.isError, true);
    assert.match(textOf(badDay), /day 必须是 YYYY-MM-DD/);

    // ── memory profile 删除硬权限 ─────────────────────────────────────
    const add = async (text, tier, kind) => jsonOf(await memory.client.callTool({
      name: 'memory_add',
      arguments: { text, tier, kind },
    }));

    const coreEntry = await add('身份：记忆整理测试核心', 'core', 'fact');
    const actives = [];
    for (let i = 1; i <= 6; i += 1) actives.push(await add(`记忆整理测试偏好 ${i}`, 'active', 'preference'));
    const knowledge = await add('记忆整理测试黑话', 'knowledge', 'slang');

    // core 拒绝：错误原文 + 不落盘。
    const coreRejected = await memory.client.callTool({ name: 'memory_delete', arguments: { id: coreEntry.id } });
    assert.equal(coreRejected.isError, true);
    assert.equal(textOf(coreRejected), 'core 删除需主人批准，请让主人/主会话决定');

    // 主会话默认 profile：core 仍可软删；active 也可删；都不占整理分身额度。
    const mainCoreDelete = await main.client.callTool({ name: 'memory_delete', arguments: { id: coreEntry.id } });
    assert.notEqual(mainCoreDelete.isError, true, '主会话 memory_delete 不应被 core 限制');
    assert.ok(jsonOf(mainCoreDelete).deletedAt > 0);
    const mainActiveDelete = await main.client.callTool({ name: 'memory_delete', arguments: { id: actives[5].id } });
    assert.notEqual(mainActiveDelete.isError, true);
    assert.ok(jsonOf(mainActiveDelete).deletedAt > 0);

    // 整理分身：active / knowledge 各删一次，凑满 5 条（再 +3 active）。
    const deletions = [actives[0], knowledge, actives[1], actives[2], actives[3]];
    for (let i = 0; i < deletions.length; i += 1) {
      const result = await memory.client.callTool({ name: 'memory_delete', arguments: { id: deletions[i].id } });
      assert.notEqual(result.isError, true, `第 ${i + 1} 条 memory profile 删除应成功`);
      assert.ok(jsonOf(result).deletedAt > 0);
    }

    // 第 6 条被拒：不落盘。
    const sixth = await memory.client.callTool({ name: 'memory_delete', arguments: { id: actives[4].id } });
    assert.equal(sixth.isError, true);
    assert.match(textOf(sixth), /今天记忆整理最多软删 5 条，今天的额度已用完/);
    const stillActive = jsonOf(await memory.client.callTool({
      name: 'memory_list',
      arguments: { tier: 'active', q: '记忆整理测试偏好 5', limit: 10 },
    }));
    assert.equal(stillActive.some((row) => row.id === actives[4].id), true, '第 6 条拒绝后仍应留在 active');

    // 盘面审计：core 未被删；拒绝的 A5 未删；memory profile 删除 by=consolidator，owner 删除 by=owner。
    const entriesFile = path.join(temp, 'characters', 'c1', 'memory', 'entries.jsonl');
    const entries = fs.readFileSync(entriesFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const byId = new Map(entries.map((row) => [row.id, row]));
    assert.equal(byId.get(coreEntry.id).deletedAt > 0, true, 'core 是由主会话删掉的');
    assert.equal(byId.get(coreEntry.id).by, 'owner');
    assert.equal(byId.get(actives[5].id).by, 'owner');
    assert.equal(byId.get(actives[4].id).deletedAt ?? null, null, '第 6 条拒绝不能落盘');
    for (const row of deletions) {
      assert.ok(byId.get(row.id).deletedAt > 0);
      assert.equal(byId.get(row.id).by, 'consolidator');
      assert.equal(byId.get(row.id).meta?.memoryOrganizer, true);
    }
    // 只有 5 条带整理分身标记，主会话/主人删除不占额度。
    assert.equal(entries.filter((row) => row.by === 'consolidator' && row.meta?.memoryOrganizer === true && row.deletedAt).length, 5);

    console.log('✅ 记忆整理 MCP profile 测试通过');
  } finally {
    await memory.client.close().catch(() => {});
    await main.client.close().catch(() => {});
  }
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
