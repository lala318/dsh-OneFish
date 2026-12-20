#!/usr/bin/env node
/**
 * ADR-0011 第一阶段（存储/服务层地基）验收回归。
 * 全部使用临时 home；不碰真实数据。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCore } from '../lib/core/index.js';
import { createMemoryStore } from '../lib/core/adapters/fs/memory-store.js';
import { createMemoryService } from '../lib/core/application/memory.js';
import { retentionOf, shouldBeDormant, decayPatch } from '../lib/core/domain/memory-score.js';
import { validateHalfLifeDays, normalizeTopic, lexicalSimilarity } from '../lib/core/domain/memory-rules.js';

const ROOT = path.resolve(import.meta.dirname, '../..');
const DAY = 86400000;
const tempDirs = [];
const homes = [];

function tempHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onefish-mq-'));
  tempDirs.push(dir);
  homes.push(dir);
  return dir;
}

function makeCore({ home = tempHome(), clock, config = {} } = {}) {
  const time = clock || { value: new Date(2026, 11, 18, 12, 0, 0, 0).getTime() };
  const core = createCore({
    home,
    repoRoot: ROOT,
    now: () => time.value,
    config: {
      autoConsolidate: false,
      consolidateOnBootstrap: false,
      rolloverHour: 4,
      workspacePath: home,
      ...config,
    },
  });
  return { core, home, clock: time };
}

const SRC = (day = '2026-12-18', kind = 'manual') => [{ day, kind }];

function baseFields(overrides = {}) {
  return {
    halfLifeDays: 30,
    topicCategory: 'other',
    sourceRefs: SRC(),
    ...overrides,
  };
}

function auditLines(home) {
  const file = path.join(home, 'memory', 'audit', 'changes.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function writeRawEntries(home, rows) {
  const dir = path.join(home, 'memory');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'entries.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n', 'utf8');
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`✅ ${name}`);
}

try {
  await test('halfLifeDays 校验：正整数或 -1，缺省/0/负数/非整数拒绝，无默认档', async () => {
    const { core } = makeCore();
    const invalids = [undefined, null, 0, -2, 1.5, '30', true];
    for (const value of invalids) {
      const input = { text: `无效半衰期 ${String(value)}`, tier: 'active', ...baseFields({ sourceRefs: SRC() }) };
      if (value === undefined) delete input.halfLifeDays;
      else input.halfLifeDays = value;
      await assert.rejects(() => core.memory.add(input), /halfLifeDays/, `应拒绝 ${String(value)}`);
    }
    assert.equal(validateHalfLifeDays(-1).ok, true);
    assert.equal(validateHalfLifeDays(1).ok, true);
    assert.equal(validateHalfLifeDays(0).ok, false);

    const one = await core.memory.add({ text: '半衰期一天', tier: 'active', ...baseFields({ halfLifeDays: 1 }) });
    const never = await core.memory.add({ text: '永不衰减', tier: 'active', ...baseFields({ halfLifeDays: -1 }) });
    assert.equal(one.halfLifeDays, 1);
    assert.equal(never.halfLifeDays, -1);

    // update 改写正文缺 halfLifeDays 被拒；只改元数据可不带。
    await assert.rejects(
      () => core.memory.update(one.id, { text: '改写正文', sourceRefs: SRC() }),
      /halfLifeDays/,
    );
    const metaOnly = await core.memory.update(one.id, { tags: ['元数据'], sourceRefs: SRC() });
    assert.deepEqual(metaOnly.tags, ['元数据']);

    // supersede 缺 halfLifeDays 被拒。
    await assert.rejects(
      () => core.memory.supersede(one.id, { text: '新事实', sourceRefs: SRC() }),
      /halfLifeDays/,
    );
  });

  await test('retention 公式、lastConfirmedAt 只在改写/确认/reinforce 时刷新', async () => {
    const { core, clock } = makeCore();
    const T0 = clock.value;
    const half = await core.memory.add({ text: '十天后衰减一半', tier: 'active', ...baseFields({ halfLifeDays: 10 }) });
    const never = await core.memory.add({ text: '永不衰减条目', tier: 'active', ...baseFields({ halfLifeDays: -1 }) });

    // 域公式：importance/useCount/tier 不再影响衰减速度。
    clock.value = T0 + 10 * DAY;
    assert.ok(Math.abs(retentionOf(half, { now: clock.value }) - 0.5) < 1e-9);
    assert.ok(Math.abs(retentionOf({ ...half, importance: 5, useCount: 99, tier: 'core' }, { now: clock.value }) - 0.5) < 1e-9);
    assert.equal(retentionOf(never, { now: clock.value }), 1);
    assert.equal(shouldBeDormant(half, { now: clock.value }), false);
    assert.deepEqual(Object.keys(decayPatch(half, { now: clock.value })), ['lastDecayAt']);

    assert.ok(Math.abs(core.memory.get(half.id).retention - 0.5) < 1e-9);
    assert.equal(core.memory.get(never.id).retention, 1);

    // 元数据改动不刷新 lastConfirmedAt。
    const metaOnly = await core.memory.update(half.id, { tags: ['只改标签'], sourceRefs: SRC() });
    assert.equal(metaOnly.lastConfirmedAt, T0);
    assert.ok(Math.abs(core.memory.get(half.id).retention - 0.5) < 1e-9);

    // 检索命中不刷新 lastConfirmedAt。
    await core.memory.search('十天后衰减一半', { k: 5 });
    assert.equal(core.memory.get(half.id).lastConfirmedAt, T0);

    // 正文改写刷新 lastConfirmedAt（必须带 halfLifeDays）。
    clock.value = T0 + 12 * DAY;
    const rewritten = await core.memory.update(half.id, { text: '十天后衰减一半（重写）', halfLifeDays: 10, sourceRefs: SRC() });
    assert.equal(rewritten.lastConfirmedAt, clock.value);
    assert.equal(core.memory.get(half.id).retention, 1);

    // 复审确认 / 续期刷新 lastConfirmedAt，不动正文。
    clock.value += 10 * DAY;
    assert.ok(Math.abs(core.memory.get(half.id).retention - 0.5) < 1e-9);
    const renewed = await core.memory.renew(half.id, { sourceRefs: SRC('2026-12-18', 'review'), reason: '复审确认仍有效' });
    assert.equal(renewed.lastConfirmedAt, clock.value);
    assert.equal(renewed.text, '十天后衰减一半（重写）');
    assert.equal(core.memory.get(half.id).retention, 1);
    await assert.rejects(() => core.memory.update(half.id, { tags: ['x'] }), /sourceRefs/);
  });

  await test('状态读路径：开机包/召回只取 active，search/list 默认 active+dormant', async () => {
    const { core, home, clock } = makeCore();
    const active = await core.memory.add({ text: '活跃记忆：喜欢喝茶', tier: 'active', ...baseFields() });
    const dormant = await core.memory.add({ text: '休眠记忆：喜欢喝茶', tier: 'active', status: 'dormant', ...baseFields() });
    const superseded = await core.memory.add({ text: '旧版记忆：喜欢喝茶', tier: 'active', status: 'superseded', ...baseFields() });
    const archived = await core.memory.add({ text: '归档记忆：喜欢喝茶', tier: 'active', status: 'archived', ...baseFields() });
    const coreActive = await core.memory.add({ text: '活跃核心：身份事实', tier: 'core', ...baseFields({ halfLifeDays: -1 }) });
    const coreDormant = await core.memory.add({ text: '休眠核心：身份事实', tier: 'core', status: 'dormant', ...baseFields({ halfLifeDays: -1 }) });

    const byDefault = core.memory.list({ limit: 100 }).map((row) => row.id);
    assert.ok(byDefault.includes(active.id) && byDefault.includes(dormant.id), '默认应含 active + dormant');
    assert.ok(byDefault.includes(coreActive.id) && byDefault.includes(coreDormant.id));
    assert.ok(!byDefault.includes(superseded.id) && !byDefault.includes(archived.id), '默认不含 superseded/archived');
    assert.ok(core.memory.list({ status: 'superseded', limit: 100 }).some((row) => row.id === superseded.id));
    assert.ok(core.memory.list({ status: 'archived', limit: 100 }).some((row) => row.id === archived.id));
    assert.equal(core.memory.list({ status: 'all', limit: 100 }).length, 6);

    const found = await core.memory.search('喜欢喝茶', { k: 10 });
    const ids = found.map((row) => row.id);
    assert.ok(ids.includes(active.id) && ids.includes(dormant.id), 'search 默认命中 active + dormant');
    assert.ok(!ids.includes(superseded.id) && !ids.includes(archived.id), 'search 默认不含 superseded/archived');
    assert.ok(ids.indexOf(active.id) < ids.indexOf(dormant.id), 'dormant 权重低于 active');
    assert.ok((await core.memory.search('旧版记忆', { status: 'superseded', k: 5 })).some((row) => row.id === superseded.id));
    assert.ok(!(await core.memory.search('旧版记忆', { k: 10 })).some((row) => row.id === superseded.id));

    const boot = core.bootPack.build({ day: '2026-12-18' });
    assert.match(boot, /活跃记忆：喜欢喝茶/);
    assert.match(boot, /活跃核心：身份事实/);
    assert.doesNotMatch(boot, /休眠记忆/);
    assert.doesNotMatch(boot, /休眠核心/);
    assert.doesNotMatch(boot, /旧版记忆/);
    assert.doesNotMatch(boot, /归档记忆/);

    const recall = await core.recall.build({ text: '喜欢喝茶 喜欢喝茶' });
    assert.ok(!recall.items.some((row) => row.id === dormant.id || row.id === superseded.id || row.id === archived.id), '召回只取 active');
    assert.ok(recall.items.every((row) => row.status === 'active'));

    // 旧自动 dormant 停用：到期 + 维护也不改状态。
    clock.value += 31 * DAY;
    const maintained = await core.memory.maintain({ day: '2026-12-18' });
    assert.equal(maintained.decayed.dormant, 0);
    assert.equal(core.memory.get(active.id).status, 'active');
    assert.ok(fs.existsSync(path.join(home, 'memory', 'audit', 'changes.jsonl')));
  });

  await test('旧 meta.dormant 读兼容：映射 status=dormant，不进开机包/召回', async () => {
    const home = tempHome();
    const T0 = new Date(2026, 11, 18, 12, 0, 0, 0).getTime();
    writeRawEntries(home, [
      {
        id: 'legacy_active', space: 'master', kind: 'fact', tier: 'active', status: 'active',
        text: '旧数据活跃条目', tags: [], importance: 3, sourceDays: [], sourceEventIds: [],
        halfLifeDays: 30, topicCategory: 'other', lastConfirmedAt: T0, createdAt: T0, updatedAt: T0,
        meta: {},
      },
      {
        id: 'legacy_dormant', space: 'master', kind: 'fact', tier: 'active', status: 'active',
        text: '旧数据休眠条目', tags: [], importance: 3, sourceDays: [], sourceEventIds: [],
        halfLifeDays: 30, topicCategory: 'other', lastConfirmedAt: T0, createdAt: T0, updatedAt: T0,
        meta: { dormant: true },
      },
    ]);
    const { core } = makeCore({ home, clock: { value: T0 } });
    assert.equal(core.memory.get('legacy_dormant').status, 'dormant');
    assert.equal(core.memory.get('legacy_active').status, 'active');
    assert.ok(core.memory.list({ limit: 10 }).some((row) => row.id === 'legacy_dormant'), 'dormant 默认可检索/列出');
    const boot = core.bootPack.build({ day: '2026-12-18' });
    assert.match(boot, /旧数据活跃条目/);
    assert.doesNotMatch(boot, /旧数据休眠条目/);
    const recall = await core.recall.build({ text: '旧数据休眠条目' });
    assert.ok(!recall.items.some((row) => row.id === 'legacy_dormant'));
  });

  await test('sourceRefs 必填校验、occurredAt 可选与审计字段', async () => {
    const { core, home } = makeCore();
    await assert.rejects(() => core.memory.add({ text: '无来源', tier: 'active', halfLifeDays: 30, topicCategory: 'other' }), /sourceRefs/);
    await assert.rejects(
      () => core.memory.add({ text: '空来源', tier: 'active', halfLifeDays: 30, topicCategory: 'other', sourceRefs: [] }),
      /sourceRefs/,
    );
    await assert.rejects(
      () => core.memory.add({ text: '对话缺 seq', tier: 'active', halfLifeDays: 30, topicCategory: 'other', sourceRefs: [{ day: '2026-12-18' }] }),
      /seq/,
    );
    await assert.rejects(
      () => core.memory.add({ text: '非法 kind', tier: 'active', halfLifeDays: 30, topicCategory: 'other', sourceRefs: [{ day: '2026-12-18', kind: 'nope' }] }),
      /kind/,
    );
    await assert.rejects(
      () => core.memory.add({ text: '非法 day', tier: 'active', halfLifeDays: 30, topicCategory: 'other', sourceRefs: [{ day: '2026-13-40', kind: 'manual' }] }),
      /day/,
    );

    const conv = await core.memory.add({
      text: '对话来源条目', tier: 'active', halfLifeDays: 30, topicCategory: 'other',
      sourceRefs: [{ day: '2026-12-18', seq: 7 }],
      sourceDays: ['2026-12-17'], sourceEventIds: ['evt-1'],
    });
    assert.deepEqual(conv.sourceRefs, [{ day: '2026-12-18', seq: 7 }]);
    assert.ok(conv.sourceDays.includes('2026-12-18'));
    assert.ok(conv.sourceDays.includes('2026-12-17'));
    assert.deepEqual(conv.sourceEventIds, ['evt-1']);

    const nonConv = await core.memory.add({
      text: '非对话来源条目', tier: 'active', halfLifeDays: 30, topicCategory: 'other',
      sourceRefs: [{ day: '2026-12-18', kind: 'migration' }],
    });
    assert.deepEqual(nonConv.sourceRefs, [{ day: '2026-12-18', kind: 'migration' }]);

    const withOccurred = await core.memory.add({
      text: '事件日期条目', tier: 'active', halfLifeDays: 30, topicCategory: 'other',
      sourceRefs: SRC(), occurredAt: '2026-12-01', reason: '补记过去发生的事',
    });
    assert.equal(withOccurred.occurredAt, '2026-12-01');
    const noOccurred = await core.memory.add({
      text: '缺省事件日期条目', tier: 'active', halfLifeDays: 30, topicCategory: 'other', sourceRefs: SRC(),
    });
    assert.equal(noOccurred.occurredAt, '');
    await assert.rejects(
      () => core.memory.add({ text: '非法事件日期', tier: 'active', halfLifeDays: 30, topicCategory: 'other', sourceRefs: SRC(), occurredAt: '2026-12-32' }),
      /occurredAt/,
    );

    // update / supersede / delete / restore 都必须带来源。
    await assert.rejects(() => core.memory.update(conv.id, { tags: ['x'] }), /sourceRefs/);
    await assert.rejects(() => core.memory.supersede(conv.id, { text: '替代', halfLifeDays: 30 }), /sourceRefs/);
    await assert.rejects(() => core.memory.remove(conv.id), /sourceRefs/);
    const removed = await core.memory.remove(conv.id, { sourceRefs: SRC(), actor: 'owner' });
    await assert.rejects(() => core.memory.restore(conv.id), /sourceRefs/);
    assert.ok(removed.deletedAt);

    const audit = auditLines(home);
    const addRecord = audit.find((row) => row.op === 'add' && row.targetId === withOccurred.id);
    assert.ok(addRecord);
    assert.equal(addRecord.occurredAt, '2026-12-01');
    assert.equal(addRecord.reason, '补记过去发生的事');
    assert.deepEqual(addRecord.sourceRefs, SRC());
    assert.ok(addRecord.runId && addRecord.actor && addRecord.at);
    assert.equal(addRecord.before, null);
    assert.equal(addRecord.after.id, withOccurred.id);
  });

  await test('open_loop 必须带 reviewAt；五类稳定事实必须带 topic', async () => {
    const { core } = makeCore();
    await assert.rejects(
      () => core.memory.add({ text: '待办缺日期', tier: 'active', kind: 'open_loop', halfLifeDays: 30, topicCategory: 'open_loop', topic: '待办主题', sourceRefs: SRC() }),
      /reviewAt/,
    );
    const loop = await core.memory.add({
      text: '待办带日期', tier: 'active', kind: 'open_loop', halfLifeDays: 30,
      topicCategory: 'open_loop', topic: '待办主题', reviewAt: '2026-12-20', sourceRefs: SRC(),
    });
    assert.equal(loop.reviewAt, '2026-12-20');
    await assert.rejects(
      () => core.memory.add({ text: '稳定事实缺 topic', tier: 'active', halfLifeDays: 30, topicCategory: 'preference', sourceRefs: SRC() }),
      /topic/,
    );
    await assert.rejects(
      () => core.memory.add({ text: '稳定事实缺 topicCategory', tier: 'active', halfLifeDays: 30, topic: 'x', sourceRefs: SRC() }),
      /topicCategory/,
    );
    const canon = await core.memory.add({
      text: '定稿事实', tier: 'active', halfLifeDays: -1, topicCategory: 'canon', topic: '  OneFish   核心  ', sourceRefs: SRC(),
    });
    assert.equal(canon.topic, 'onefish 核心', 'topic 归一化：去空白/合并空白/小写');
    assert.equal(normalizeTopic('  A   B '), 'a b');
  });

  await test('topic 槽位：唯一 active current、跨 tier、scoped 并存、弱类别不占槽', async () => {
    const { core } = makeCore();
    const first = await core.memory.add({
      text: '主人平时喜欢咖啡', tier: 'active', halfLifeDays: 30,
      topicCategory: 'preference', topic: '咖啡', sourceRefs: SRC(),
    });
    const conflict = await core.memory.add({
      text: '主人每天都喝咖啡', tier: 'active', halfLifeDays: 30,
      topicCategory: 'preference', topic: ' 咖啡 ', sourceRefs: SRC(),
    }).catch((error) => error);
    assert.ok(conflict instanceof Error);
    assert.equal(conflict.code, 'topic-slot-conflict');
    assert.ok(conflict.candidates.some((candidate) => candidate.id === first.id));
    assert.match(conflict.message, new RegExp(first.id));

    // 跨 tier 同样冲突：同 topic 的 core 现行版也占槽。
    const cross = await core.memory.add({
      text: '跨层的咖啡偏好', tier: 'core', halfLifeDays: -1,
      topicCategory: 'preference', topic: '咖啡', sourceRefs: SRC(),
    }).catch((error) => error);
    assert.equal(cross.code, 'topic-slot-conflict');

    // 情景等弱类别带同一 topic 不占槽、不因相似被拒。
    const event = await core.memory.add({
      text: '今天在咖啡店遇到老朋友', tier: 'active', halfLifeDays: 30,
      topicCategory: 'event', topic: '咖啡', sourceRefs: SRC(),
    });
    assert.equal(event.status, 'active');
    const event2 = await core.memory.add({
      text: '今天在咖啡店遇到老朋友了', tier: 'active', halfLifeDays: 30,
      topicCategory: 'event', topic: '咖啡', sourceRefs: SRC(),
    });
    assert.equal(event2.status, 'active');
    assert.ok(event2.gate.mergeSuggestions.some((candidate) => candidate.id === event.id), '弱路径给出合并建议');

    // 额外 active 仅允许 scoped + 非空 topicNote（+理由）。
    await assert.rejects(
      () => core.memory.add({
        text: '适用范围条目缺说明', tier: 'active', halfLifeDays: 30,
        topicCategory: 'preference', topic: '咖啡', topicRole: 'scoped', sourceRefs: SRC(), reason: '不同范围',
      }),
      /topicNote/,
    );
    await assert.rejects(
      () => core.memory.add({
        text: 'scoped 缺理由', tier: 'active', halfLifeDays: 30,
        topicCategory: 'preference', topic: '咖啡', topicRole: 'scoped', topicNote: '只有周末', sourceRefs: SRC(),
      }),
      /理由/,
    );
    const scoped = await core.memory.add({
      text: '周末在咖啡馆喜欢手冲', tier: 'active', halfLifeDays: 30,
      topicCategory: 'preference', topic: '咖啡', topicRole: 'scoped', topicNote: '仅周末',
      sourceRefs: SRC(), reason: '不同适用范围',
      relation: { candidateId: first.id, type: 'neutral', reason: '周末场景的独立偏好' },
    });
    assert.equal(scoped.status, 'active');
    assert.equal(scoped.topicRole, 'scoped');
    assert.equal(scoped.topicNote, '仅周末');

    // 已有现行版时，再 add 一条 current 即使带中立判定也仍被槽位拒绝。
    const third = await core.memory.add({
      text: '又一条平时咖啡偏好', tier: 'active', halfLifeDays: 30,
      topicCategory: 'preference', topic: '咖啡', sourceRefs: SRC(), reason: '不同事实',
      relation: { candidateId: first.id, type: 'neutral', reason: '不同事实' },
    }).catch((error) => error);
    assert.equal(third.code, 'topic-slot-conflict');

    // update / supersede 是合法处置路径：旧版 superseded 留档，新条 active current。
    const replaced = await core.memory.supersede(first.id, {
      text: '主人平时喜欢手冲咖啡', halfLifeDays: 30,
      topicCategory: 'preference', topic: '咖啡', sourceRefs: SRC(), reason: '现行版更新',
      relation: { candidateId: scoped.id, type: 'neutral', reason: '周末 scoped 并存，不同适用范围' },
    });
    assert.equal(replaced.old.status, 'superseded');
    assert.equal(replaced.old.supersededBy, replaced.replacement.id);
    assert.equal(replaced.replacement.status, 'active');
    assert.equal(replaced.replacement.topicRole, 'current');
    const activeCurrent = core.memory.list({ status: 'active', limit: 100 }).filter((row) => (
      row.topicCategory === 'preference' && row.topic === '咖啡' && row.topicRole === 'current'
    ));
    assert.equal(activeCurrent.length, 1, '同 topic 只保留 1 条 active current');
    assert.ok(core.memory.list({ status: 'active', limit: 100 }).some((row) => row.id === scoped.id), 'scoped 仍 active 并存');
  });

  await test('相似只粗筛 + 三分判定：强路径缺判定/蕴含/矛盾拒绝，中立带理由放行，弱路径不拒绝', async () => {
    const { core, home } = makeCore();
    const first = await core.memory.add({
      text: '主人喜欢咖啡', tier: 'active', halfLifeDays: 30,
      topicCategory: 'preference', topic: '咖啡喜好', sourceRefs: SRC(),
    });
    assert.ok(lexicalSimilarity('主人喜欢咖啡', '主人不喜欢咖啡') >= 0.5);

    const missing = await core.memory.add({
      text: '主人不喜欢咖啡', tier: 'active', halfLifeDays: 30,
      topicCategory: 'preference', topic: '咖啡态度', sourceRefs: SRC(),
    }).catch((error) => error);
    assert.equal(missing.code, 'relation-required');
    assert.ok(missing.candidates.some((candidate) => candidate.id === first.id));
    assert.equal(core.memory.list({ limit: 100 }).length, 1, '缺判定不得落库');

    const contradiction = await core.memory.add({
      text: '主人不喜欢咖啡', tier: 'active', halfLifeDays: 30,
      topicCategory: 'preference', topic: '咖啡态度', sourceRefs: SRC(),
      relation: { candidateId: first.id, type: 'contradiction', reason: '极性反转' },
    }).catch((error) => error);
    assert.equal(contradiction.code, 'relation-contradiction');
    assert.equal(core.memory.list({ limit: 100 }).length, 1);

    const entailment = await core.memory.add({
      text: '主人喜欢喝咖啡', tier: 'active', halfLifeDays: 30,
      topicCategory: 'preference', topic: '咖啡喜好-重复测试', sourceRefs: SRC(),
      relation: { candidateId: first.id, type: 'entailment', reason: '重复陈述' },
    }).catch((error) => error);
    assert.equal(entailment.code, 'relation-entailment');

    await assert.rejects(
      () => core.memory.reinforce(first.id, { sourceRefs: SRC(), relation: { candidateId: first.id, type: 'contradiction', reason: '矛盾' } }),
      /矛盾/,
    );
    assert.equal(core.memory.get(first.id).mentionCount, 0, '矛盾判定不能 reinforce');

    const neutral = await core.memory.add({
      text: '主人不喜欢咖啡', tier: 'active', halfLifeDays: 30,
      topicCategory: 'preference', topic: '咖啡态度', sourceRefs: SRC(), reason: '单独记录咖啡态度',
      relation: { candidateId: first.id, type: 'neutral', reason: '与喜好条目是不同事实' },
    });
    assert.ok(neutral.id);
    assert.equal(core.memory.get(first.id).mentionCount, 0, '代码不得自动 reinforce');
    const neutralAudit = auditLines(home).filter((row) => row.op === 'add' && row.targetId === neutral.id).at(-1);
    assert.equal(neutralAudit.relations[0].type, 'neutral');
    assert.equal(neutralAudit.relations[0].reason, '与喜好条目是不同事实');
    assert.equal(neutralAudit.relations[0].candidate.id, first.id);

    await assert.rejects(
      () => core.memory.add({
        text: '主人并不喜欢咖啡', tier: 'active', halfLifeDays: 30,
        topicCategory: 'preference', topic: '咖啡态度二', sourceRefs: SRC(),
        relation: { candidateId: first.id, type: 'neutral' },
      }),
      /理由/,
    );
    await assert.rejects(
      () => core.memory.add({
        text: '主人也不喜欢咖啡', tier: 'active', halfLifeDays: 30,
        topicCategory: 'preference', topic: '咖啡态度三', sourceRefs: SRC(),
        relation: { candidateId: first.id, type: 'maybe' },
      }),
      /关系判定/,
    );
    await assert.rejects(
      () => core.memory.add({
        text: '主人也不太喜欢咖啡', tier: 'active', halfLifeDays: 30,
        topicCategory: 'preference', topic: '咖啡态度四', sourceRefs: SRC(),
        relation: { candidateId: 'mem_missing', type: 'neutral', reason: 'x' },
      }),
      /候选/,
    );
  });

  await test('向量不可用降级：标记 degraded，词面候选仍生效，不静默跳过', async () => {
    const home = tempHome();
    const clock = { value: new Date(2026, 11, 18, 12, 0, 0, 0).getTime() };
    const seed = createCore({ home, repoRoot: ROOT, now: () => clock.value });
    const store = createMemoryStore({ paths: seed.paths });
    const service = createMemoryService({
      store,
      persona: { current: () => ({ id: '' }) },
      now: () => clock.value,
      vectorFactory: null,
      config: { memory: { activeMaxEntries: 100, activeMaxChars: 100000, systemHalfLifeDays: 365, similarity: { topK: 5, vectorMinCos: 0.62, lexicalMinScore: 0.5 } } },
    });
    const first = await service.add({
      text: '主人喜欢咖啡', tier: 'active', halfLifeDays: 30,
      topicCategory: 'preference', topic: '咖啡喜好', sourceRefs: SRC(),
    });
    const second = await service.add({
      text: '主人不喜欢咖啡', tier: 'active', halfLifeDays: 30,
      topicCategory: 'preference', topic: '咖啡态度', sourceRefs: SRC(),
      relation: { candidateId: first.id, type: 'neutral', reason: '不同事实' },
    });
    assert.equal(second.gate.degraded, true);
    assert.ok(second.gate.candidates.some((candidate) => candidate.id === first.id && candidate.source === 'lexical'));
    const audit = auditLines(home).filter((row) => row.op === 'add' && row.targetId === second.id).at(-1);
    assert.equal(audit.similarity.degraded, true);
    assert.ok(audit.candidates.some((candidate) => candidate.id === first.id));
  });

  await test('reinforce：mentionCount/lastConfirmedAt 刷新、不改正文与 useCount、幂等键持久化', async () => {
    const { core, home, clock } = makeCore();
    const target = await core.memory.add({
      text: '主人喜欢咖啡', tier: 'active', halfLifeDays: 10,
      topicCategory: 'preference', topic: '咖啡喜好', sourceRefs: SRC(),
    });
    assert.equal(target.mentionCount, 0);
    assert.equal(target.lastMentionedAt, 0);
    const T0 = clock.value;
    clock.value = T0 + 10 * DAY;

    const source1 = [{ day: '2026-12-18', seq: 11 }];
    const first = await core.memory.reinforce(target.id, {
      sourceRefs: source1,
      relation: { candidateId: target.id, type: 'entailment', reason: '再次陈述' },
    });
    assert.equal(first.reinforce.applied, true);
    assert.equal(first.mentionCount, 1);
    assert.equal(first.lastMentionedAt, clock.value);
    assert.equal(first.lastConfirmedAt, clock.value);
    assert.equal(first.text, '主人喜欢咖啡');
    assert.equal(first.useCount, 0);
    assert.equal(first.lastUsedAt, 0);
    assert.equal(first.topicRole, 'current');
    assert.equal(core.memory.get(target.id).retention, 1, 'reinforce 续期后 retention 回到 1');
    const auditAfterFirst = auditLines(home);
    const reinforceRecord = auditAfterFirst.filter((row) => row.op === 'reinforce').at(-1);
    assert.equal(reinforceRecord.targetId, target.id);
    assert.equal(reinforceRecord.before.mentionCount, 0);
    assert.equal(reinforceRecord.after.mentionCount, 1);
    assert.equal(reinforceRecord.relation.type, 'entailment');
    assert.deepEqual(reinforceRecord.sourceRefs, source1);
    assert.ok(reinforceRecord.runId && reinforceRecord.actor);

    // 同一目标 + 同一来源重放：no-op，不重复 +1，不产生新变更审计。
    clock.value += DAY;
    const auditCount = auditLines(home).length;
    const replay = await core.memory.reinforce(target.id, {
      sourceRefs: source1,
      relation: { candidateId: target.id, type: 'entailment', reason: '重放' },
    });
    assert.equal(replay.reinforce.applied, false);
    assert.equal(replay.reinforce.noop, true);
    assert.equal(replay.mentionCount, 1);
    assert.equal(core.memory.get(target.id).lastMentionedAt, first.lastMentionedAt, 'no-op 不更新 lastMentionedAt');
    assert.equal(auditLines(home).length, auditCount, 'no-op 不产生新的变更审计');

    // 不同来源消息才 +1。
    const next = await core.memory.reinforce(target.id, {
      sourceRefs: [{ day: '2026-12-18', seq: 12 }],
      relation: { type: 'entailment', reason: '另一条消息再次陈述' },
    });
    assert.equal(next.mentionCount, 2);
    assert.equal(auditLines(home).length, auditCount + 1);

    // 幂等键跨进程（新核心实例）仍生效。
    const core2 = createCore({ home, repoRoot: ROOT, now: () => clock.value, config: { autoConsolidate: false, consolidateOnBootstrap: false, rolloverHour: 4 } });
    const replay2 = await core2.memory.reinforce(target.id, {
      sourceRefs: source1,
      relation: { type: 'entailment' },
    });
    assert.equal(replay2.reinforce.noop, true);
    assert.equal(core2.memory.get(target.id).mentionCount, 2);

    // 矛盾/中立不得 reinforce；dormant/archived 不能复活；system 条目只读。
    await assert.rejects(
      () => core.memory.reinforce(target.id, { sourceRefs: SRC(), relation: { type: 'neutral', reason: 'x' } }),
      /中立/,
    );
    await assert.rejects(
      () => core.memory.reinforce(target.id, { sourceRefs: SRC() }),
      /关系判定/,
    );
    const beforeDormant = core.memory.get(target.id);
    await core.memory.update(target.id, { status: 'dormant', sourceRefs: SRC(), reason: '复审休眠' });
    await assert.rejects(
      () => core.memory.reinforce(target.id, { sourceRefs: SRC(), relation: { type: 'entailment' } }),
      /active/,
    );
    assert.equal(core.memory.get(target.id).status, 'dormant');
    assert.equal(core.memory.get(target.id).mentionCount, beforeDormant.mentionCount, '拒绝不落盘');
    await assert.rejects(
      () => core.memory.renew(target.id, { sourceRefs: SRC('2026-12-18', 'review') }),
      /active/,
    );

    const system = await core.memory.add({
      id: 'worklog:2026-12-18', text: '系统条目', tier: 'active', kind: 'fact',
      sourceRefs: [{ day: '2026-12-18', kind: 'worklog' }],
      meta: { worklog: true, day: '2026-12-18', source: 'work-log' },
    }, { system: true, actor: 'system' });
    assert.ok(system.id);
    await assert.rejects(
      () => core.memory.reinforce(system.id, { sourceRefs: SRC(), relation: { type: 'entailment' } }),
      /系统条目/,
    );
  });

  await test('配额：active 非系统条数/字数净增拒绝、先减后增、系统/其它 tier 不占额', async () => {
    const { core } = makeCore({ config: { memory: { activeMaxEntries: 2, activeMaxChars: 10000, systemHalfLifeDays: 365 } } });
    const a = await core.memory.add({ text: '配额条目 A', tier: 'active', ...baseFields() });
    const b = await core.memory.add({ text: '配额条目 B', tier: 'active', ...baseFields() });
    const over = await core.memory.add({ text: '配额条目 C', tier: 'active', ...baseFields() }).catch((error) => error);
    assert.equal(over.code, 'quota-exceeded');
    assert.ok(over.candidates.length >= 1, '配额拒绝也返回可释放候选');
    assert.equal(core.memory.list({ status: 'active', limit: 100 }).length, 2);

    // dormant / superseded / archived / 软删不占配额。
    await core.memory.update(b.id, { status: 'dormant', sourceRefs: SRC(), reason: '休眠' });
    const c = await core.memory.add({ text: '配额条目 C', tier: 'active', ...baseFields() });
    assert.ok(c.id);
    await core.memory.remove(a.id, { sourceRefs: SRC(), actor: 'owner' });
    const d = await core.memory.add({ text: '配额条目 D', tier: 'active', ...baseFields() });
    assert.ok(d.id);

    // core / knowledge 不计入 active 配额。
    const inCore = await core.memory.add({ text: '核心不占 active 配额', tier: 'core', ...baseFields({ halfLifeDays: -1 }) });
    const inKb = await core.memory.add({ text: '知识不占 active 配额', tier: 'knowledge', ...baseFields() });
    assert.ok(inCore.id && inKb.id);

    // 系统条目不计入 active 配额。
    const system = await core.memory.add({
      id: 'worklog:2026-12-18', text: '系统工作结论不占配额', tier: 'active', kind: 'fact',
      sourceRefs: [{ day: '2026-12-18', kind: 'worklog' }],
      meta: { worklog: true, day: '2026-12-18', source: 'work-log' },
    }, { system: true, actor: 'system' });
    assert.ok(system.id);
    const stillOver = await core.memory.add({ text: '配额条目 E', tier: 'active', ...baseFields() }).catch((error) => error);
    assert.equal(stillOver.code, 'quota-exceeded', '系统条目没有占掉 active 配额');

    // 字数上限与更新净增。
    const { core: charsCore } = makeCore({ config: { memory: { activeMaxChars: 5, activeMaxEntries: 10, systemHalfLifeDays: 365 } } });
    const text5 = await charsCore.memory.add({ text: '12345', tier: 'active', ...baseFields() });
    const textOver = await charsCore.memory.add({ text: '1', tier: 'active', ...baseFields() }).catch((error) => error);
    assert.equal(textOver.code, 'quota-exceeded');
    await assert.rejects(
      () => charsCore.memory.update(text5.id, { text: '123456', halfLifeDays: 30, sourceRefs: SRC() }),
      /配额/,
    );
    const shrink = await charsCore.memory.update(text5.id, { text: '1234', halfLifeDays: 30, sourceRefs: SRC() });
    assert.equal(shrink.text, '1234');

    // 同批先减后增：forget 与 add 同批，validate 通过、最终净额不超限。
    const { core: batchCore } = makeCore({ config: { memory: { activeMaxEntries: 1, activeMaxChars: 10000, systemHalfLifeDays: 365 } } });
    const old = await batchCore.memory.add({ text: '批次旧条目', tier: 'active', ...baseFields() });
    const applied = await batchCore.memory.applyConsolidation({
      day: '2026-12-18',
      ops: [
        {
          op: 'add', text: '批次新条目', tier: 'active', kind: 'fact', confidence: 0.8,
          halfLifeDays: 30, topicCategory: 'other', sourceRefs: SRC(),
        },
        { op: 'forget', id: old.id, confidence: 0.9, sourceRefs: SRC() },
      ],
    });
    assert.equal(applied.ok, true);
    assert.equal(applied.applied.length, 2, `同批应先减后增：${JSON.stringify(applied.skipped)}`);
    assert.ok(batchCore.memory.get(old.id).deletedAt);
    assert.ok(batchCore.memory.list({ status: 'active', limit: 10 }).some((row) => row.text === '批次新条目'));
  });

  await test('审计：同 id 覆盖完整 before/after、更新/状态/软删/恢复/续期，append-only', async () => {
    const { core, home, clock } = makeCore();
    const T0 = clock.value;
    const longText = '长'.repeat(300);
    const created = await core.memory.add({
      id: 'mem_fixed', text: longText, tier: 'active', ...baseFields({ sourceRefs: SRC(), occurredAt: '2026-12-01', reason: '初始写入' }),
    });
    assert.equal(created.id, 'mem_fixed');
    const afterAdd = auditLines(home);
    assert.equal(afterAdd.length, 1);
    assert.equal(afterAdd[0].op, 'add');
    assert.equal(afterAdd[0].overwrite, false);
    assert.equal(afterAdd[0].before, null);
    assert.equal(afterAdd[0].after.text.length, 300, '审计不截断完整正文');
    assert.equal(afterAdd[0].after.occurredAt, '2026-12-01');

    const snapshotBefore = fs.readFileSync(path.join(home, 'memory', 'audit', 'changes.jsonl'), 'utf8');
    const overwritten = await core.memory.add({
      id: 'mem_fixed', text: '覆盖后的正文', tier: 'active', ...baseFields({ sourceRefs: SRC(), reason: '同 id 覆盖' }),
    });
    assert.equal(overwritten.text, '覆盖后的正文');
    const afterOverwrite = auditLines(home);
    const overwriteRecord = afterOverwrite.at(-1);
    assert.equal(overwriteRecord.op, 'add');
    assert.equal(overwriteRecord.overwrite, true);
    assert.equal(overwriteRecord.before.id, 'mem_fixed');
    assert.equal(overwriteRecord.before.text.length, 300);
    assert.equal(overwriteRecord.before.occurredAt, '2026-12-01');
    assert.equal(overwriteRecord.after.text, '覆盖后的正文');
    assert.ok(fs.readFileSync(path.join(home, 'memory', 'audit', 'changes.jsonl'), 'utf8').startsWith(snapshotBefore), '审计 append-only');

    const beforeUpdateCount = auditLines(home).length;
    const updated = await core.memory.update('mem_fixed', {
      tags: ['更新'], sourceRefs: SRC(), reason: '只改标签',
    });
    const updateRecord = auditLines(home)[beforeUpdateCount];
    assert.equal(updateRecord.op, 'update');
    assert.deepEqual(updateRecord.before, overwriteRecord.after);
    assert.deepEqual(updateRecord.after, updated);
    assert.equal(updateRecord.textChanged, false);
    assert.equal(updateRecord.statusChange, undefined);

    const dormantUpdate = await core.memory.update('mem_fixed', { status: 'dormant', sourceRefs: SRC(), reason: '复审转休眠' });
    const statusRecord = auditLines(home).at(-1);
    assert.equal(statusRecord.op, 'update');
    assert.deepEqual(statusRecord.statusChange, { from: 'active', to: 'dormant' });
    assert.equal(statusRecord.before.status, 'active');
    assert.equal(statusRecord.after.status, 'dormant');
    assert.equal(dormantUpdate.status, 'dormant');

    const deleted = await core.memory.remove('mem_fixed', { sourceRefs: SRC(), actor: 'owner', reason: '主人软删' });
    const deleteRecord = auditLines(home).at(-1);
    assert.equal(deleteRecord.op, 'delete');
    assert.equal(deleteRecord.before.deletedAt, null);
    assert.equal(deleteRecord.after.deletedAt, deleted.deletedAt);
    assert.deepEqual(deleteRecord.sourceRefs, SRC());
    assert.equal(deleteRecord.actor, 'owner');

    const restored = await core.memory.restore('mem_fixed', { sourceRefs: SRC(), actor: 'owner', reason: '恢复' });
    const restoreRecord = auditLines(home).at(-1);
    assert.equal(restoreRecord.op, 'restore');
    assert.equal(restoreRecord.before.deletedAt, deleted.deletedAt);
    assert.equal(restoreRecord.after.deletedAt, null);
    assert.equal(restored.id, 'mem_fixed');

    // 续期也需要来源与审计。
    await core.memory.update('mem_fixed', { status: 'active', sourceRefs: SRC() });
    await assert.rejects(() => core.memory.renew('mem_fixed'), /sourceRefs/);
    clock.value += 5 * DAY;
    const renewed = await core.memory.renew('mem_fixed', { sourceRefs: SRC('2026-12-18', 'review'), reason: '复审续期' });
    const renewRecord = auditLines(home).at(-1);
    assert.equal(renewRecord.op, 'renew');
    assert.equal(renewRecord.before.lastConfirmedAt, T0);
    assert.equal(renewRecord.after.lastConfirmedAt, renewed.lastConfirmedAt);
    assert.equal(renewed.lastConfirmedAt, clock.value);
    assert.equal(renewRecord.before.text, renewRecord.after.text);
  });

  await test('系统条目：配置固定 halfLifeDays、免 topic/槽位/配额；普通写入冒用 system 不获豁免并审计', async () => {
    const { core, home } = makeCore({ config: { memory: { activeMaxEntries: 1, activeMaxChars: 10000, systemHalfLifeDays: 77 } } });
    const normal = await core.memory.add({ text: '普通 active 条目', tier: 'active', ...baseFields() });
    const system = await core.memory.add({
      id: 'worklog:2026-12-18', text: '系统工作条目', tier: 'active', kind: 'fact',
      sourceRefs: [{ day: '2026-12-18', kind: 'worklog' }],
      meta: { worklog: true, day: '2026-12-18', source: 'work-log' },
    }, { system: true, actor: 'system' });
    assert.equal(system.halfLifeDays, 77, '系统条目 halfLifeDays 来自配置');
    assert.equal(system.topicCategory, '');
    assert.equal(system.status, 'active');
    const systemAudit = auditLines(home).filter((row) => row.op === 'add' && row.targetId === system.id).at(-1);
    assert.equal(systemAudit.systemEntry, true);
    assert.equal(systemAudit.actor, 'system');

    // 系统条目免配额：active 配额仅 1，普通条目仍被拒。
    const over = await core.memory.add({ text: '第二条普通条目', tier: 'active', ...baseFields() }).catch((error) => error);
    assert.equal(over.code, 'quota-exceeded');

    // 普通写入不能占用系统 id。
    const beforeRejectCount = auditLines(home).length;
    const impersonateId = await core.memory.add({
      id: 'worklog:2026-12-19', text: '冒充系统 id', tier: 'active', ...baseFields(),
    }).catch((error) => error);
    assert.equal(impersonateId.code, 'system-impersonation');
    assert.equal(auditLines(home).length, beforeRejectCount + 1);
    assert.equal(auditLines(home).at(-1).op, 'reject');
    assert.equal(auditLines(home).at(-1).systemClaim, true);
    assert.ok(!core.memory.list({ status: 'all', limit: 100 }).some((row) => row.id === 'worklog:2026-12-19'));

    // 自填 sourceRefs.kind=system / meta.systemEntry / meta.worklog 不能获得 halfLife 默认值/豁免。
    const claimedNoHalf = await core.memory.add({
      text: '冒用系统来源', tier: 'active', topicCategory: 'other',
      sourceRefs: [{ day: '2026-12-18', kind: 'system' }],
      meta: { systemEntry: true, worklog: true },
    }).catch((error) => error);
    assert.equal(claimedNoHalf.code, 'half-life-invalid');

    // 带齐普通字段时按普通条目处理（不是系统条目），并审计 systemClaim。
    const { core: looseCore, home: looseHome } = makeCore();
    const claimed = await looseCore.memory.add({
      text: '冒用系统标记的普通条目', tier: 'active',
      halfLifeDays: 30, topicCategory: 'other',
      sourceRefs: [{ day: '2026-12-18', kind: 'system' }],
      meta: { systemEntry: true, worklog: true },
    });
    assert.equal(claimed.meta.systemEntry, undefined, '冒用标记被清掉');
    assert.equal(claimed.meta.worklog, undefined);
    assert.equal(claimed.halfLifeDays, 30);
    const claimedAudit = auditLines(looseHome).filter((row) => row.op === 'add' && row.targetId === claimed.id).at(-1);
    assert.equal(claimedAudit.systemClaim, true);
    assert.equal(claimedAudit.systemEntry, undefined);

    // 系统条目普通写入不能覆盖/修改/软删。
    await assert.rejects(
      () => core.memory.add({ id: 'worklog:2026-12-18', text: '覆盖系统条目', tier: 'active', ...baseFields() }),
      /系统条目/,
    );
    await assert.rejects(() => core.memory.update(system.id, { tags: ['x'], sourceRefs: SRC() }), /系统条目/);
    await assert.rejects(() => core.memory.remove(system.id, { sourceRefs: SRC() }), /系统条目/);
    assert.equal(core.memory.get(system.id).text, '系统工作条目');

    // 新流程不写 meta.dormant；普通写入即使自填也按 status 为准。
    const { core: dormantCore } = makeCore();
    const notDormant = await dormantCore.memory.add({
      text: '自填 meta.dormant 的新条目', tier: 'active',
      halfLifeDays: 30, topicCategory: 'other', sourceRefs: SRC(), meta: { dormant: true },
    });
    assert.equal(notDormant.status, 'active');
    assert.equal(notDormant.meta.dormant, undefined);
    assert.equal(normal.tier, 'active');
  });

  await test('状态变化需审计；dormant/archived 可显式查看，hardDelete 不在质量流程', async () => {
    const { core, home } = makeCore();
    const entry = await core.memory.add({ text: '状态变化条目', tier: 'active', ...baseFields() });
    await core.memory.update(entry.id, { status: 'archived', sourceRefs: SRC(), reason: '不再作为现行事实' });
    const archivedRecord = auditLines(home).at(-1);
    assert.deepEqual(archivedRecord.statusChange, { from: 'active', to: 'archived' });
    assert.ok(core.memory.list({ status: 'archived', limit: 10 }).some((row) => row.id === entry.id));
    assert.ok(!core.memory.list({ limit: 10 }).some((row) => row.id === entry.id));
    // 没有 hardDelete 服务入口（只有适配器内部的旧 KB 用例）；质量流程软删可恢复。
    assert.equal(typeof core.memory.hardDelete, 'undefined');
    const removed = await core.memory.remove(entry.id, { sourceRefs: SRC(), actor: 'owner' });
    assert.ok(removed.deletedAt);
    assert.ok(core.memory.list({ status: 'archived', limit: 10, includeDeleted: true }).some((row) => row.id === entry.id));
  });

  console.log(`✅ 记忆质量（ADR-0011 阶段 1）测试通过（${passed} 项）`);
} finally {
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}
