#!/usr/bin/env node
/**
 * 记忆升级回归（ADR-0011 后）：显式半衰期、向量检索、维护与状态读路径。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCore } from '../lib/core/index.js';
import { createMemoryStore } from '../lib/core/adapters/fs/memory-store.js';
import { createMemorySpace } from '../lib/core/adapters/fs/memory-space.js';

const DAY = 86400000;
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'onefish-memory-test-'));
const SRC = [{ day: '2026-11-15', kind: 'manual' }];
let clock = new Date(2026, 10, 15, 12, 0, 0, 0).getTime();
try {
  const core = createCore({ home: temp, repoRoot: path.resolve(import.meta.dirname, '../..'), now: () => clock });
  const first = await core.memory.add({
    text: '主人喜欢先给结论再补理由', tier: 'active', kind: 'preference', importance: 4,
    halfLifeDays: 30, topicCategory: 'preference', topic: '回答方式', sourceRefs: SRC,
  });
  const second = await core.memory.add({
    text: '项目 OneFish 正在做记忆向量索引', tier: 'active', kind: 'fact', importance: 3,
    halfLifeDays: 30, topicCategory: 'other', sourceRefs: SRC,
  });
  const coreMemory = await core.memory.add({
    text: '身份：我是 OneFish', tier: 'core', kind: 'fact',
    halfLifeDays: -1, topicCategory: 'other', sourceRefs: SRC,
  });

  const health = core.memory.health();
  assert.equal(health.total, 3);
  assert.ok(health.vector);

  const hits = await core.memory.search('记忆向量', { k: 5 });
  assert.ok(hits.some((hit) => hit.id === second.id));

  const block = core.memory.blocks();
  assert.match(block.memory, /主人喜欢先给结论/);
  assert.match(block.memory, /我是 OneFish/);
  assert.equal(block.core, undefined);
  assert.equal(block.active, undefined);

  const maintained = await core.memory.maintain({ day: '2026-11-15' });
  assert.equal(maintained.ok, true);
  assert.ok(maintained.indexed.total >= 3);
  assert.equal(maintained.decayed.dormant, 0, '维护不再自动置 dormant');
  const index = path.join(core.memory.resolveDirs().spaceDir, 'vectors', 'index.jsonl');
  assert.ok(fs.existsSync(index));
  assert.ok(fs.existsSync(path.join(core.memory.resolveDirs().spaceDir, 'audit', '2026-11-15.jsonl')));
  assert.ok(fs.existsSync(path.join(core.memory.resolveDirs().spaceDir, 'audit', 'changes.jsonl')));
  assert.match(core.memory.resolveDirs().spaceDir.replaceAll('\\', '/'), /\/memory$/);
  assert.ok(core.memory.list().every((row) => typeof row.retention === 'number'));

  // 半衰期公式：age = halfLifeDays 时 retention = 0.5。
  clock += 30 * DAY;
  const aged = core.memory.get(first.id);
  assert.ok(Math.abs(aged.retention - 0.5) < 1e-9, `retention 应为 0.5，实际 ${aged.retention}`);
  const noDecay = core.memory.get(coreMemory.id);
  assert.equal(noDecay.retention, 1, '-1 永不衰减');
  assert.equal(core.memory.get(second.id).status, 'active', '半衰期到期不改状态');
  assert.ok((await core.memory.search('OneFish 向量索引', { k: 5 })).some((row) => row.id === second.id), '低 retention 仍可检索');

  // P0：day 会进 audit 文件名，非法值必须拒掉，不能把文件写到数据根外。
  await assert.rejects(() => core.memory.maintain({ day: '../../x' }), /YYYY-MM-DD/);
  assert.ok(!fs.existsSync(path.join(temp, 'x.jsonl')), '非法 day 不应在数据根外落文件');

  // 兜底：即使调用方绕过校验，audit 也只接受白名单键。
  {
    const guarded = createMemorySpace({ memoryDir: path.join(temp, 'audit-guard') });
    guarded.audit('../../evil', { op: 'test' });
    assert.ok(fs.existsSync(path.join(guarded.auditDir, 'unknown.jsonl')), '非法审计键应落到 unknown.jsonl');
    assert.ok(!fs.existsSync(path.join(temp, 'audit-guard', 'evil.jsonl')));
  }

  // P1：模型输出的 ops 经过服务层门禁后落库（ADR-0011 必填字段）。
  const consolidated = await core.memory.applyConsolidation({
    day: '2026-11-15',
    text: JSON.stringify({
      ops: [{
        op: 'add',
        tier: 'active',
        kind: 'preference',
        text: '主人夜间整理记忆时不需要人工逐条审计',
        confidence: 0.8,
        sourceDays: ['2026-11-15'],
        halfLifeDays: 30,
        topicCategory: 'other',
        sourceRefs: [{ day: '2026-11-15', kind: 'manual' }],
      }],
    }),
  });
  assert.equal(consolidated.ok, true);
  assert.equal(consolidated.applied.length, 1);
  const prompt = core.memory.consolidationPrompt({ day: '2026-11-15', digest: '# 今天' });
  assert.match(prompt.system, /记忆整理器/);
  assert.match(prompt.user, /今天/);
  assert.match(prompt.system, /halfLifeDays/);
  assert.match(prompt.system, /sourceRefs/);

  // P2：新事实替代旧事实；旧条目保留但不进入默认列表/检索，新条带半衰期。
  const oldFact = await core.memory.add({
    text: '项目使用 Vue 做前端', tier: 'active', importance: 3,
    halfLifeDays: 30, topicCategory: 'other', sourceRefs: SRC,
  });
  const replaced = await core.memory.supersede(oldFact.id, {
    text: '项目前端已改为 React', importance: 4, halfLifeDays: 60,
    sourceRefs: SRC, reason: '技术栈更新',
  });
  assert.equal(replaced.old.status, 'superseded');
  assert.equal(replaced.old.supersededBy, replaced.replacement.id);
  assert.deepEqual(replaced.replacement.supersedes, [oldFact.id]);
  assert.equal(replaced.replacement.halfLifeDays, 60);
  assert.ok(!core.memory.list().some((row) => row.id === oldFact.id));
  assert.ok(core.memory.list({ status: 'superseded' }).some((row) => row.id === oldFact.id));
  assert.ok(core.memory.health().superseded >= 1);

  // 旧条目：显式 halfLifeDays 很短，到期也不自动 dormant/删除；低 retention 仍可检索。
  const old = await core.memory.add({
    text: '很久以前的低优先级片段', tier: 'active', importance: 1,
    halfLifeDays: 1, topicCategory: 'other', sourceRefs: SRC,
  });
  clock += 5 * DAY;
  const decayed = await core.memory.maintain({ day: '2026-11-15' });
  assert.equal(decayed.decayed.dormant, 0);
  assert.equal(core.memory.get(old.id).status, 'active', '旧自动 dormant 停用');
  assert.ok(core.memory.get(old.id).retention < 0.1);
  assert.ok((await core.memory.search('低优先级片段', { k: 10 })).some((row) => row.id === old.id));

  // 布局兼容：新布局 <角色>/memory 优先；只有旧目录时仍能找到。
  {
    const base = path.join(temp, 'characters', 'layout-check');
    fs.mkdirSync(path.join(base, 'memory-v2', 'space'), { recursive: true });
    fs.writeFileSync(path.join(base, 'memory-v2', 'space', 'entries.jsonl'), '', 'utf8');
    const store = createMemoryStore({ paths: core.paths });
    assert.equal(store.describe('layout-check').spaceDir, path.join(base, 'memory-v2', 'space'));
    fs.mkdirSync(path.join(base, 'memory'), { recursive: true });
    fs.writeFileSync(path.join(base, 'memory', 'entries.jsonl'), '', 'utf8');
    assert.equal(store.describe('layout-check').spaceDir, path.join(base, 'memory'));
  }

  console.log('✅ 记忆升级测试通过');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
