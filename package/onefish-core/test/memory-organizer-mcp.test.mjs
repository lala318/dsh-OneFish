#!/usr/bin/env node
/**
 * MCP 端到端（阶段 2）：
 *   - memory profile 只剩 5 个工具（persona_get / memory_day_read / memory_search /
 *     memory_list / memory_apply_ops）；旧 memory_add/update/supersede/delete 不可用；
 *   - 主会话默认 profile 保留旧写工具，且没有 memory_apply_ops / memory_day_read；
 *   - memory_day_read 分页与注入过滤；
 *   - 清单驱动的 memory_apply_ops：清单外/来源不符/编造目标拒绝并审计、修正重交、
 *     core 软删、active/knowledge 每日 5 条额度、core 不占额度、待裁清单持久化。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createCore } from '../lib/core/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'onefish-memory-mcp-'));
const DAY = '2026-12-16';
const T0 = new Date(2026, 11, 16, 12, 0, 0, 0).getTime();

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

function auditRows() {
  const file = path.join(temp, 'characters', 'c1', 'memory', 'audit', 'changes.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function pendingRows() {
  const file = path.join(temp, 'state', 'memory-runs', `${DAY}.pending.jsonl`);
  if (!fs.existsSync(file)) return [];
  const raw = fs.readFileSync(file, 'utf8');
  return raw ? raw.split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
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

  // 先准备整理前盘面并生成真实清单（MCP 进程会读同一份清单校验 apply_ops）。
  const seed = createCore({
    home: temp,
    repoRoot: root,
    now: () => T0,
    config: { autoConsolidate: false, consolidateOnBootstrap: false, rolloverHour: 4, workspacePath: temp },
  });
  const SRC = [{ day: DAY, kind: 'manual' }];
  const REVIEW = [{ day: DAY, kind: 'review' }];
  const coreEntry = await seed.memory.add({
    text: '身份：MCP 整理核心', tier: 'core', kind: 'fact', halfLifeDays: -1,
    topicCategory: 'canon', topic: '身份', sourceRefs: SRC,
  });
  const activeDefs = [
    ['主人喜欢在早晨喝清茶', '饮茶习惯'],
    ['主人周末常去游泳馆锻炼', '周末锻炼'],
    ['项目后端使用 Node 服务', '后端技术'],
    ['主人对猫毛轻微过敏', '过敏事项'],
    ['主人睡前习惯读半小时书', '睡前习惯'],
    ['主人收集旧式机械键盘', '键盘收藏'],
  ];
  const actives = [];
  for (const [text, topic] of activeDefs) {
    actives.push(await seed.memory.add({
      text, tier: 'active', kind: 'preference', halfLifeDays: 30,
      topicCategory: 'preference', topic, sourceRefs: SRC,
    }));
  }
  const knowledge = await seed.memory.add({
    text: '网络黑话“绷不住了”表示无奈', tier: 'knowledge', kind: 'slang', halfLifeDays: 30,
    topicCategory: 'preference', topic: '网络黑话', sourceRefs: SRC,
  });
  const pendingTarget = await seed.memory.add({
    text: '这条记录暂时不处理', tier: 'active', kind: 'fact', halfLifeDays: 30,
    topicCategory: 'preference', topic: '未处理主题', sourceRefs: SRC,
  });
  const system = await seed.memory.add({
    id: `worklog:${DAY}`, text: '系统工作条目只读', tier: 'active', kind: 'fact',
    sourceRefs: [{ day: DAY, kind: 'worklog' }],
    meta: { worklog: true, day: DAY, source: 'work-log' },
  }, { system: true, actor: 'system' });
  const manifest = await seed.memoryManifest.generate({ day: DAY, sourceHash: 'mcp-e2e' });
  assert.ok(!manifest.items.some((item) => (item.entryIds || []).includes(system.id)), '系统条目不能进清单');
  seed.memoryApply.begin({ day: DAY, runId: manifest.runId });

  const memory = startClient('onefish-memory-mcp-test', { ONEFISH_MCP_PROFILE: 'memory' });
  const main = startClient('onefish-core-mcp-test');
  try {
    await memory.client.connect(memory.transport);
    await main.client.connect(main.transport);

    const memoryNames = (await memory.client.listTools()).tools.map((tool) => tool.name).sort();
    assert.deepEqual(memoryNames, [
      'memory_apply_ops',
      'memory_day_read',
      'memory_list',
      'memory_search',
      'persona_get',
    ], 'memory profile 只能有 5 个工具');
    for (const forbidden of ['memory_add', 'memory_update', 'memory_supersede', 'memory_delete', 'memory_preflight', 'board_read', 'board_write', 'memory_archive_search', 'session_get', 'idle_status', 'memory_maintain']) {
      assert.equal(memoryNames.includes(forbidden), false, `memory profile 不应包含 ${forbidden}`);
    }

    const mainNames = (await main.client.listTools()).tools.map((tool) => tool.name);
    for (const name of ['persona_get', 'memory_search', 'memory_add', 'memory_update', 'memory_delete', 'memory_list', 'memory_preflight', 'memory_archive_search', 'session_get', 'board_read', 'board_write', 'memory_supersede', 'idle_status', 'memory_maintain', 'memory_consolidation_prompt', 'memory_consolidate_apply']) {
      assert.ok(mainNames.includes(name), `主会话默认 profile 应保留 ${name}`);
    }
    assert.equal(mainNames.includes('memory_apply_ops'), false, '主会话默认 profile 不应暴露 memory_apply_ops');
    assert.equal(mainNames.includes('memory_day_read'), false, '主会话默认 profile 不应暴露 memory_day_read');

    // 旧的整理写工具不可用（不在工具面；直接调用应失败）。
    let legacyFailed = false;
    try {
      const legacy = await memory.client.callTool({
        name: 'memory_add',
        arguments: { text: '旧写工具不应可用', tier: 'active', halfLifeDays: 30, topicCategory: 'other' },
      });
      legacyFailed = legacy?.isError === true;
    } catch { legacyFailed = true; }
    assert.equal(legacyFailed, true, 'memory profile 的 memory_add 必须不可用');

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
    const missing = await memory.client.callTool({ name: 'memory_day_read', arguments: { day: '2026-12-15' } });
    assert.equal(missing.isError, true);
    assert.match(textOf(missing), /没有 2026-12-15 的日常原文输入/);

    const applyOps = async (ops, batchId) => {
      const res = await memory.client.callTool({
        name: 'memory_apply_ops',
        arguments: { day: DAY, runId: manifest.runId, batchId, ops },
      });
      assert.notEqual(res.isError, true, textOf(res));
      return jsonOf(res);
    };

    // 走 README 的 daily message seq=1；编造清单项 / 来源不符 / 目标不在清单项 全部逐条拒绝。
    const rejectedBatch = await applyOps([
      {
        op: 'add', manifestItemId: 'msg:999', text: '编造清单项', tier: 'active', kind: 'fact',
        halfLifeDays: 30, topicCategory: 'other', sourceRefs: [{ day: DAY, seq: 1 }], reason: '测试',
      },
      {
        op: 'add', manifestItemId: 'msg:1', text: '来源对不上', tier: 'active', kind: 'fact',
        halfLifeDays: 30, topicCategory: 'other', sourceRefs: [{ day: DAY, seq: 99 }], reason: '测试',
      },
      {
        op: 'update', id: pendingTarget.id, manifestItemId: 'msg:1', tags: ['x'],
        sourceRefs: REVIEW, reason: '目标不在引用清单项里',
      },
    ], 'reject-batch');
    assert.equal(rejectedBatch.accepted.length, 0);
    assert.deepEqual(rejectedBatch.rejected.map((row) => row.code), [
      'manifest-item-unknown',
      'source-mismatch',
      'manifest-target-mismatch',
    ]);
    const rejectAudits = auditRows().filter((row) => row.op === 'reject');
    assert.ok(rejectAudits.length >= 3);
    assert.ok(rejectAudits.some((row) => row.code === 'manifest-item-unknown' && row.manifestItemIds.includes('msg:999')));
    assert.ok(rejectAudits.some((row) => row.code === 'source-mismatch' && row.actor === 'consolidator'));

    // 同一 turn 内修正重交：同正文 + 同清单项补上合法来源 → accepted；此前拒绝被标为已修正。
    const corrected = await applyOps([{
      op: 'add', manifestItemId: 'msg:1', text: '来源对不上', tier: 'active', kind: 'fact',
      halfLifeDays: 30, topicCategory: 'other', sourceRefs: [{ day: DAY, seq: 1 }], reason: '修正来源后重交',
    }], 'corrected-add');
    assert.equal(corrected.accepted.length, 1, JSON.stringify(corrected.rejected));
    assert.equal(corrected.accepted[0].result.text, '来源对不上');
    assert.ok(corrected.accepted[0].result.sourceRefs.some((ref) => ref.seq === 1));
    assert.ok(!pendingRows().some((row) => row.code === 'source-mismatch'), '修正后的拒绝不应留在待裁清单');
    assert.ok(pendingRows().some((row) => row.code === 'manifest-target-mismatch'), '未修正的拒绝应进待裁清单');

    // core 软删走 apply_ops + 审计；core 不占 active/knowledge 每日 5 条额度；可 restore。
    const coreDelete = await applyOps([{
      op: 'delete', id: coreEntry.id, manifestItemId: 'topic:身份', sourceRefs: REVIEW, reason: 'core 确已过时',
    }], 'core-delete');
    assert.equal(coreDelete.accepted.length, 1, JSON.stringify(coreDelete.rejected));
    assert.ok(coreDelete.accepted[0].result.entry.deletedAt > 0);
    const coreDeleteAudit = auditRows().find((row) => row.op === 'delete' && row.targetId === coreEntry.id);
    assert.ok(coreDeleteAudit && coreDeleteAudit.before && coreDeleteAudit.after);
    assert.deepEqual(coreDeleteAudit.manifestItemIds, ['topic:身份']);
    assert.equal(coreDeleteAudit.actor, 'consolidator');
    const coreRestore = await applyOps([{
      op: 'restore', id: coreEntry.id, manifestItemId: 'topic:身份', sourceRefs: REVIEW, reason: '恢复核心条目',
    }], 'core-restore');
    assert.equal(coreRestore.accepted.length, 1, JSON.stringify(coreRestore.rejected));
    assert.equal(coreRestore.accepted[0].result.deletedAt, null);

    // active/knowledge 每天最多软删 5 条：先删 5 条 active，第 6 条和 knowledge 被拒；core 仍可删。
    const deleteTopics = activeDefs.slice(0, 5).map(([, topic]) => `topic:${topic}`);
    const fiveDeletes = await applyOps(activeDefs.slice(0, 5).map(([, topic], index) => ({
      op: 'delete', id: actives[index].id, manifestItemId: `topic:${topic}`,
      sourceRefs: REVIEW, reason: '复审后清理',
    })), 'five-deletes');
    assert.equal(fiveDeletes.accepted.length, 5, JSON.stringify(fiveDeletes.rejected));
    assert.ok(deleteTopics.every((itemId) => deleteTopics.length > 0));

    const overQuota = await applyOps([
      {
        op: 'delete', id: actives[5].id, manifestItemId: 'topic:键盘收藏', sourceRefs: REVIEW, reason: '第 6 条应被拒',
      },
      {
        op: 'delete', id: knowledge.id, manifestItemId: 'topic:网络黑话', sourceRefs: REVIEW, reason: 'knowledge 同日也应被拒',
      },
    ], 'over-quota');
    assert.equal(overQuota.accepted.length, 0);
    assert.equal(overQuota.rejected.length, 2);
    assert.ok(overQuota.rejected.every((row) => row.code === 'delete-quota-exceeded'));
    assert.ok(overQuota.rejected[0].candidates.some((candidate) => candidate.id === actives[5].id));

    // core 软删不占该额度：额度用完后仍可删/恢复。
    const coreDelete2 = await applyOps([{
      op: 'delete', id: coreEntry.id, manifestItemId: 'topic:身份', sourceRefs: REVIEW, reason: '额度用完后 core 仍可删',
    }], 'core-delete-2');
    assert.equal(coreDelete2.accepted.length, 1, JSON.stringify(coreDelete2.rejected));
    const coreRestore2 = await applyOps([{
      op: 'restore', id: coreEntry.id, manifestItemId: 'topic:身份', sourceRefs: REVIEW, reason: '恢复',
    }], 'core-restore-2');
    assert.equal(coreRestore2.accepted.length, 1, JSON.stringify(coreRestore2.rejected));

    // 系统条目只读：清单不含它，尝试删/改被拒并审计，不落盘。
    const systemAttempt = await applyOps([{
      op: 'delete', id: system.id, manifestItemId: 'topic:身份', sourceRefs: REVIEW, reason: '系统条目不应可删',
    }], 'system-attempt');
    assert.equal(systemAttempt.accepted.length, 0);
    assert.equal(systemAttempt.rejected.length, 1);

    // 收尾：未修正的 rejected op 固化在待裁清单文件（含尝试的 op/原因/候选/建议）。
    const finalized = seed.memoryApply.finalize({ day: DAY });
    assert.ok(finalized.pending >= 1);
    const pending = pendingRows();
    assert.ok(pending.some((row) => row.code === 'delete-quota-exceeded' && row.attemptedOp?.op === 'delete'));
    assert.ok(pending.some((row) => row.code === 'manifest-target-mismatch' && row.attemptedOp?.id === pendingTarget.id));
    assert.ok(pending.every((row) => row.reason && row.suggestion !== undefined && Array.isArray(row.candidates)));

    // memory_list 仍可用（只读搜当前盘面），确认第 6 条 active / knowledge 仍在。
    const stillActive = jsonOf(await memory.client.callTool({
      name: 'memory_list', arguments: { tier: 'active', q: '机械键盘', limit: 10 },
    }));
    assert.ok(stillActive.some((row) => row.id === actives[5].id));
    const stillKnowledge = jsonOf(await memory.client.callTool({
      name: 'memory_list', arguments: { tier: 'knowledge', q: '绷不住', limit: 10 },
    }));
    assert.ok(stillKnowledge.some((row) => row.id === knowledge.id));

    // 主会话 profile 的写工具仍走原路径与门禁：memory_add 缺 sourceRefs 自动 manual。
    const mainAdd = await main.client.callTool({
      name: 'memory_add',
      arguments: { text: '主会话仍可写一条记忆', tier: 'active', halfLifeDays: 30, topicCategory: 'other' },
    });
    assert.notEqual(mainAdd.isError, true, textOf(mainAdd));
    const mainEntry = jsonOf(mainAdd);
    assert.deepEqual(mainEntry.sourceRefs.map((ref) => ref.kind), ['manual']);
    const mainDelete = await main.client.callTool({ name: 'memory_delete', arguments: { id: mainEntry.id } });
    assert.notEqual(mainDelete.isError, true, textOf(mainDelete));

    // 盘面核对：core 恢复、5 条 active 已删、第 6 条/知识/系统未删。
    const entriesFile = path.join(temp, 'characters', 'c1', 'memory', 'entries.jsonl');
    const entries = fs.readFileSync(entriesFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const byId = new Map(entries.map((row) => [row.id, row]));
    assert.equal(byId.get(coreEntry.id).deletedAt ?? null, null);
    for (let i = 0; i < 5; i += 1) {
      assert.ok(byId.get(actives[i].id).deletedAt > 0);
      assert.equal(byId.get(actives[i].id).by, 'consolidator');
      assert.equal(byId.get(actives[i].id).meta?.memoryOrganizer, true);
    }
    assert.equal(byId.get(actives[5].id).deletedAt ?? null, null);
    assert.equal(byId.get(knowledge.id).deletedAt ?? null, null);
    assert.equal(byId.get(system.id).deletedAt ?? null, null);
    assert.ok(byId.get(corrected.accepted[0].result.id));

    console.log('✅ 记忆整理 MCP profile 测试通过（5 工具 + memory_apply_ops）');
  } finally {
    await memory.client.close().catch(() => {});
    await main.client.close().catch(() => {});
  }
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
