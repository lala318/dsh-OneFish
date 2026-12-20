#!/usr/bin/env node
/**
 * ADR-0011 阶段 3：只读质量度量 + 日终质量报告 + doctor 输出。
 * 全部使用临时 home。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCore } from '../lib/core/index.js';
import { createMemoryStore } from '../lib/core/adapters/fs/memory-store.js';
import { entryChars } from '../lib/core/domain/memory-rules.js';

const ROOT = path.resolve(import.meta.dirname, '../..');
const PACKAGE_ROOT = path.resolve(import.meta.dirname, '..');
const DAY = '2026-12-18';
const PREV = '2026-12-17';
const T0 = new Date(2026, 11, 18, 12, 0, 0, 0).getTime();
const DAY_MS = 86400000;
const tempDirs = [];

function tempHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onefish-mq3-'));
  tempDirs.push(dir);
  return dir;
}

function makeCore(home, clock, extra = {}) {
  return createCore({
    home,
    repoRoot: ROOT,
    now: () => clock.value,
    config: {
      autoConsolidate: false,
      consolidateOnBootstrap: false,
      rolloverHour: 4,
      workspacePath: home,
      memory: {
        activeMaxEntries: 100,
        activeMaxChars: 100000,
        systemHalfLifeDays: 365,
        similarity: { topK: 5, vectorMinCos: 0.62, lexicalMinScore: 0.5 },
        quality: { duplicateSeedLimit: 0, duplicateListLimit: 20 },
        ...(extra.memory || {}),
      },
      ...Object.fromEntries(Object.entries(extra).filter(([key]) => key !== 'memory')),
    },
  });
}

function rawEntry(id, {
  text, tier = 'active', kind = 'fact', status = 'active',
  topicCategory = 'other', topic = '', topicRole = '', topicNote = '',
  halfLifeDays = 30, lastConfirmedAt = T0, createdAt = T0, updatedAt = T0,
  reviewAt = '', meta = {},
} = {}) {
  return {
    id,
    text,
    tier,
    kind,
    status,
    topicCategory,
    topic,
    topicRole,
    topicNote,
    halfLifeDays,
    lastConfirmedAt,
    createdAt,
    updatedAt,
    reviewAt,
    sourceRefs: [{ day: DAY, kind: 'manual' }],
    tags: [],
    importance: 3,
    meta,
  };
}

function addRaw(home, core, rows) {
  const store = createMemoryStore({ paths: core.paths });
  const space = store.getSpace('').space;
  for (const row of rows) space.add(row);
}

function writePending(home, day, count) {
  const dir = path.join(home, 'state', 'memory-runs');
  fs.mkdirSync(dir, { recursive: true });
  const rows = Array.from({ length: count }, (_, index) => JSON.stringify({
    day,
    batchId: 'b',
    index,
    op: 'update',
    attemptedOp: { op: 'update', id: `mem_pending_${index}` },
    manifestItemIds: ['msg:1'],
    reason: '测试待裁',
    code: 'manifest-target-mismatch',
    candidates: [],
    suggestion: '测试',
  }));
  fs.writeFileSync(path.join(dir, `${day}.pending.jsonl`), rows.length ? `${rows.join('\n')}\n` : '', 'utf8');
}

function readPluginLog(home) {
  try { return fs.readFileSync(path.join(home, 'logs', 'plugin.log'), 'utf8'); } catch { return ''; }
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`✅ ${name}`);
}

try {
  await test('只读度量：近重复强/弱、冲突/scoped、超期、dormant、tier、复审分列、pending', async () => {
    const home = tempHome();
    const clock = { value: T0 };
    const core = makeCore(home, clock);
    const activeTexts = [];
    const entries = [
      { id: 'dupS1', text: '项目使用 Vue 做前端', topicCategory: 'preference', topic: '重复强甲' },
      { id: 'dupS2', text: '项目使用 Vue 做前端了', topicCategory: 'preference', topic: '重复强乙' },
      { id: 'dupW1', text: '今天在公园散步', topicCategory: 'event', topic: '公园' },
      { id: 'dupW2', text: '今天在公园散步了', topicCategory: 'event', topic: '公园' },
      { id: 'conf1', text: '左撇子习惯用左手写字', topicCategory: 'preference', topic: '冲突主题' },
      { id: 'conf2', text: '周末去爬山看日出', topicCategory: 'preference', topic: '冲突主题' },
      { id: 'scoped1', text: '收集邮票和明信片', topicCategory: 'preference', topic: '并存主题', topicRole: 'current' },
      { id: 'scoped2', text: '只在出差时带集邮册', topicCategory: 'preference', topic: '并存主题', topicRole: 'scoped', topicNote: '出差场景' },
      { id: 'overdueLoop', text: '记得去取快递', kind: 'open_loop', topicCategory: 'open_loop', topic: '超期事项', reviewAt: PREV },
      { id: 'todayLoop', text: '晚上给朋友回电话', kind: 'open_loop', topicCategory: 'open_loop', topic: '今日事项', reviewAt: DAY },
      { id: 'missingLoop', text: '整理旧照片', kind: 'open_loop', topicCategory: 'open_loop', topic: '缺日期事项' },
      { id: 'expired', text: '半衰期已过的条目', halfLifeDays: 1, lastConfirmedAt: T0 - 2 * DAY_MS },
    ];
    for (const entry of entries) activeTexts.push(entry.text);
    const rows = [
      ...entries.map((entry) => rawEntry(entry.id, entry)),
      rawEntry('dormant1', { text: '已休眠条目', status: 'dormant' }),
      rawEntry('dormantLegacy', { text: '旧 meta 休眠条目', status: 'active', meta: { dormant: true } }),
      rawEntry('core1', { text: '身份：质量度量测试角色', tier: 'core', status: 'active', topicCategory: 'canon', topic: '身份', halfLifeDays: -1 }),
      rawEntry('knowledge1', { text: '黑话：绷不住了', tier: 'knowledge', status: 'active', kind: 'slang' }),
      rawEntry('draft1', { text: '草稿不应计入 active 用量', status: 'draft' }),
    ];
    addRaw(home, core, rows);
    // 今天 2 条待裁 + 另一个逻辑日 1 条（doctor 汇总全部天时用）。
    writePending(home, DAY, 2);
    writePending(home, PREV, 1);

    const q = await core.memoryQuality.compute({ day: DAY });
    const m = q.metrics;
    assert.equal(q.schema, 'onefish-memory-quality-v1');
    assert.equal(q.readOnly, true);
    assert.equal(q.day, DAY);
    assert.deepEqual(q.period.kind, 'day');
    assert.deepEqual(q.period.from, DAY);
    assert.deepEqual(q.period.to, DAY);

    // ── 近重复：强/弱分开，重复对去重；词面阈值与 §3 粗筛一致（本用例关掉向量抽样） ──
    assert.equal(m.nearDuplicates.total, 2);
    assert.equal(m.nearDuplicates.strong, 1);
    assert.equal(m.nearDuplicates.weak, 1);
    assert.equal(m.nearDuplicates.entries, 4);
    assert.ok(m.nearDuplicates.pairs.some((pair) => pair.strong === true && pair.entryIds.includes('dupS1') && pair.entryIds.includes('dupS2')));
    assert.ok(m.nearDuplicates.pairs.some((pair) => pair.strong === false && pair.entryIds.includes('dupW1') && pair.entryIds.includes('dupW2')));
    assert.equal(q.similarity.degraded, false);

    // ── 同 topic 冲突：五类稳定事实 + active current >1 组；scoped 单独列出 ──
    assert.equal(m.conflicts.fiveCategory.count, 1);
    assert.equal(m.conflicts.fiveCategory.extraEntries, 1);
    assert.equal(m.conflicts.fiveCategory.groups[0].topic, '冲突主题');
    assert.deepEqual([...m.conflicts.fiveCategory.groups[0].entryIds].sort(), ['conf1', 'conf2']);
    assert.equal(m.conflicts.scoped.count, 1);
    assert.equal(m.conflicts.scoped.groups, 1);
    assert.equal(m.conflicts.scoped.coexistGroups, 1);
    assert.equal(m.conflicts.scoped.items[0].topic, '并存主题');
    assert.deepEqual(m.conflicts.scoped.items[0].currentIds, ['scoped1']);
    assert.deepEqual(m.conflicts.scoped.items[0].scopedIds, ['scoped2']);

    // ── 超期 open_loop：严格早于今天 + 缺 reviewAt 异常；今天到期单列 ──
    assert.equal(m.overdueOpenLoops.overdue, 1);
    assert.equal(m.overdueOpenLoops.missingReviewAt, 1);
    assert.equal(m.overdueOpenLoops.total, 2);
    assert.equal(m.overdueOpenLoops.dueToday, 1);
    assert.deepEqual(m.overdueOpenLoops.items.map((item) => item.id).sort(), ['missingLoop', 'overdueLoop']);

    // ── tier 用量：live 非系统 active 条数 + active 层字数/配额；draft 不计；core/knowledge 分列 ──
    assert.equal(m.tiers.active.count, 12);
    assert.equal(m.tiers.active.chars, activeTexts.reduce((sum, text) => sum + entryChars(text), 0));
    assert.equal(m.tiers.active.maxEntries, 100);
    assert.equal(m.tiers.active.maxChars, 100000);
    assert.equal(m.tiers.core.count, 1);
    assert.equal(m.tiers.knowledge.count, 1);
    assert.equal(m.tiers.active.overEntries, false);

    // ── 复审到期：半衰期到期与 reviewAt 到期的条目分开计数；total 去重 ──
    assert.equal(m.reviewDue.halfLifeDue, 1);
    assert.equal(m.reviewDue.reviewAtDue, 2);
    assert.equal(m.reviewDue.both, 0);
    assert.equal(m.reviewDue.total, 3);

    // ── dormant：含旧 meta.dormant 读兼容迁移；待裁按日计、全部汇总 ──
    assert.equal(m.dormant.count, 2);
    assert.equal(m.pending.count, 2);
    const all = await core.memoryQuality.compute();
    assert.equal(all.metrics.pending.count, 3, '无 day 时应汇总全部 pending 文件');
    assert.equal(all.period.kind, 'all');

    // ── 只读：度量与报告不改条目、不改状态、不改摘要 md ──
    const before = fs.readFileSync(path.join(home, 'memory', 'entries.jsonl'), 'utf8');
    const report = await core.memoryQuality.report({ day: DAY });
    assert.ok(report.file && fs.existsSync(report.file));
    assert.equal(fs.readFileSync(path.join(home, 'memory', 'entries.jsonl'), 'utf8'), before);
    const saved = core.memoryQuality.read(DAY);
    assert.equal(saved.schema, 'onefish-memory-quality-v1');
    assert.equal(saved.metrics.dormant.count, 2);
    assert.match(readPluginLog(home), new RegExp(`记忆质量报告 ${DAY}`));
  });

  await test('新 topic 与拒绝计数：按报告期过滤、按 code 口径统计；无数据给 0', async () => {
    const home = tempHome();
    const clock = { value: new Date(2026, 11, 17, 12, 0, 0, 0).getTime() };
    const core = makeCore(home, clock);
    const D1 = '2026-12-17';
    const D2 = DAY;
    const old = await core.memory.add({
      text: '主人喜欢在周末远足', tier: 'active', kind: 'preference', halfLifeDays: 30,
      topicCategory: 'preference', topic: '旧主题', sourceRefs: [{ day: D1, kind: 'manual' }],
    });
    assert.ok(old.id);

    clock.value = T0;
    const coffee = await core.memory.add({
      text: '主人喜欢黑咖啡', tier: 'active', kind: 'preference', halfLifeDays: 30,
      topicCategory: 'preference', topic: '咖啡喜好', sourceRefs: [{ day: D2, kind: 'manual' }],
      relation: { candidateId: old.id, type: 'neutral', reason: '和远足是不同的偏好' },
    });
    assert.ok(coffee.id);
    await assert.rejects(
      core.memory.add({
        text: '主人对咖啡因敏感', tier: 'active', kind: 'preference', halfLifeDays: 30,
        topicCategory: 'preference', topic: '咖啡喜好', sourceRefs: [{ day: D2, kind: 'review' }],
      }),
      (error) => error.code === 'topic-slot-conflict',
    );
    await assert.rejects(
      core.memory.add({
        text: '主人不喜欢黑咖啡', tier: 'active', kind: 'preference', halfLifeDays: 30,
        topicCategory: 'preference', topic: '咖啡态度', sourceRefs: [{ day: D2, kind: 'review' }],
      }),
      (error) => error.code === 'relation-required',
    );
    const desk = await core.memory.add({
      text: '主人的书桌是胡桃木色', tier: 'active', kind: 'fact', halfLifeDays: 30,
      topicCategory: 'event', topic: '书桌颜色', sourceRefs: [{ day: D2, kind: 'manual' }],
    });
    assert.ok(desk.id);

    const day1 = await core.memoryQuality.compute({ day: D1 });
    assert.equal(day1.metrics.newTopics.count, 1);
    assert.deepEqual(day1.metrics.newTopics.topics, ['旧主题']);
    assert.equal(day1.metrics.rejections.total, 0);
    assert.equal(day1.metrics.rejections.sameTopic, 0);

    const day2 = await core.memoryQuality.compute({ day: D2 });
    assert.equal(day2.metrics.newTopics.count, 2);
    assert.deepEqual([...day2.metrics.newTopics.topics].sort(), ['书桌颜色', '咖啡喜好'].sort());
    assert.equal(day2.metrics.rejections.total, 2);
    assert.equal(day2.metrics.rejections.sameTopic, 2);
    assert.equal(day2.metrics.rejections.other, 0);
    assert.equal(day2.metrics.rejections.byCode['topic-slot-conflict'], 1);
    assert.equal(day2.metrics.rejections.byCode['relation-required'], 1);
    assert.equal(day2.metrics.tiers.active.count, 3, '被拒绝的写入不应进入 tier 用量');

    const all = await core.memoryQuality.compute();
    assert.equal(all.metrics.newTopics.count, 3, '全部报告期含三天内的所有 topic');
    assert.equal(all.metrics.rejections.total, 2);

    // 空盘：所有指标 0，不报错。
    const emptyHome = tempHome();
    const emptyCore = makeCore(emptyHome, { value: T0 });
    const empty = await emptyCore.memoryQuality.compute({ day: DAY });
    assert.equal(empty.metrics.nearDuplicates.total, 0);
    assert.equal(empty.metrics.newTopics.count, 0);
    assert.equal(empty.metrics.rejections.total, 0);
    assert.equal(empty.metrics.conflicts.fiveCategory.count, 0);
    assert.equal(empty.metrics.overdueOpenLoops.total, 0);
    assert.equal(empty.metrics.tiers.active.count, 0);
    assert.equal(empty.metrics.reviewDue.total, 0);
    assert.equal(empty.metrics.dormant.count, 0);
    assert.equal(empty.metrics.pending.count, 0);
    assert.deepEqual(empty.warnings, []);
  });

  await test('日终报告格式：只读 JSON、摘要 md 原样、阈值告警可配、plugin.log 一行摘要', async () => {
    const home = tempHome();
    const clock = { value: T0 };
    const core = makeCore(home, clock, {
      memory: {
        quality: { duplicateSeedLimit: 0, warnPending: 0, warnDormant: 0 },
      },
    });
    addRaw(home, core, [
      rawEntry('d1', { text: '休眠条目', status: 'dormant' }),
      rawEntry('a1', { text: '一条普通 Active 条目' }),
    ]);
    writePending(home, DAY, 2);
    // 既有 memory-runs md 由整理流程写；质量报告不能覆盖/改写它。
    const mdPath = path.join(home, 'state', 'memory-runs', `${DAY}.md`);
    fs.mkdirSync(path.dirname(mdPath), { recursive: true });
    fs.writeFileSync(mdPath, '这是当天整理小结，不能被质量报告改动。\n', 'utf8');

    const report = await core.memoryQuality.report({ day: DAY });
    assert.ok(fs.existsSync(report.file));
    assert.equal(report.file, path.join(home, 'state', 'memory-runs', `${DAY}.quality.json`));
    assert.equal(fs.readFileSync(mdPath, 'utf8'), '这是当天整理小结，不能被质量报告改动。\n');
    const saved = JSON.parse(fs.readFileSync(report.file, 'utf8'));
    assert.equal(saved.schema, 'onefish-memory-quality-v1');
    assert.equal(saved.readOnly, true);
    assert.equal(saved.day, DAY);
    assert.equal(saved.metrics.pending.count, 2);
    assert.equal(saved.metrics.dormant.count, 1);
    assert.ok(saved.warnings.some((item) => item.metric === 'pending.count'), 'warnPending=0 应触发待裁告警');
    assert.ok(saved.warnings.some((item) => item.metric === 'dormant.count'), 'warnDormant=0 应触发 dormant 告警');
    const log = readPluginLog(home);
    assert.match(log, new RegExp(`记忆质量报告 ${DAY}（报告期 ${DAY}）`));
    assert.match(log, /近重复 强0\/弱0/);
    assert.match(log, /新 topic 0/);
    assert.match(log, /待裁 2/);
    // 报告摘要是一行（含 metrics），不是多行 JSON。
    const qualityLines = log.split('\n').filter((line) => line.includes(`记忆质量报告 ${DAY}`));
    assert.equal(qualityLines.length, 1);
  });

  await test('doctor：输出全部质量指标，超阈值只告警、不清理；空盘 0 异常', async () => {
    const home = tempHome();
    const clock = { value: T0 };
    const core = makeCore(home, clock);
    addRaw(home, core, [
      rawEntry('du1', { text: '重复条目测试一', topicCategory: 'preference', topic: '重复甲' }),
      rawEntry('du2', { text: '重复条目测试一了', topicCategory: 'preference', topic: '重复乙' }),
      rawEntry('co1', { text: '冲突一', topicCategory: 'preference', topic: '冲突X' }),
      rawEntry('co2', { text: '冲突二', topicCategory: 'preference', topic: '冲突X' }),
      rawEntry('do1', { text: '休眠条目', status: 'dormant' }),
      rawEntry('ov1', { text: '超期事项', kind: 'open_loop', topicCategory: 'open_loop', topic: '超期X', reviewAt: PREV }),
      rawEntry('ml1', { text: '缺日期事项', kind: 'open_loop', topicCategory: 'open_loop', topic: '缺日期X' }),
    ]);
    writePending(home, DAY, 1);
    const configFile = path.join(home, 'config.json');
    fs.writeFileSync(configFile, `${JSON.stringify({
      autoConsolidate: false,
      consolidateOnBootstrap: false,
      memory: {
        quality: {
          warnDormant: 0,
          warnConflicts: 0,
          warnPending: 0,
          warnMissingReviewAt: 0,
        },
      },
    }, null, 2)}\n`, 'utf8');
    const dshHome = path.join(home, 'dsh');
    const result = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, 'scripts', 'doctor.mjs')], {
      env: { ...process.env, ONEFISH_CORE_HOME: home, DSH_HOME: dshHome, DSH_PROFILE: '' },
      encoding: 'utf8',
      timeout: 120_000,
    });
    const out = `${result.stdout || ''}${result.stderr || ''}`;
    assert.match(out, /记忆质量度量：/);
    assert.match(out, /近重复 强/);
    assert.match(out, /新 topic \d+/);
    assert.match(out, /同 topic 冲突/);
    assert.match(out, /超期 open_loop/);
    assert.match(out, /复审到期/);
    assert.match(out, /dormant \d+/);
    assert.match(out, /tier core/);
    assert.match(out, /待裁 \d+/);
    assert.match(out, /仅告警，不自动清理/, '超过阈值应只作为提醒');
    assert.match(out, /dormant 1 超过阈值 0/);
    assert.equal(result.status, 0, `质量告警不应让 doctor 退出码变 1：\n${out}`);
    // 只读：doctor 不能删除/修改条目或 dormant 状态。
    const entries = fs.readFileSync(path.join(home, 'memory', 'entries.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(entries.length, 7);
    assert.equal(entries.find((row) => row.id === 'do1').status, 'dormant');
    assert.equal(entries.find((row) => row.id === 'co2').status, 'active');

    // 空盘 doctor 也不异常（原有 doctor 测试之外再确认一次质量项）。
    const emptyHome = tempHome();
    const emptyResult = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, 'scripts', 'doctor.mjs')], {
      env: { ...process.env, ONEFISH_CORE_HOME: emptyHome, DSH_HOME: path.join(emptyHome, 'dsh'), DSH_PROFILE: '' },
      encoding: 'utf8',
      timeout: 120_000,
    });
    const emptyOut = `${emptyResult.stdout || ''}${emptyResult.stderr || ''}`;
    assert.match(emptyOut, /记忆质量度量：/);
    assert.match(emptyOut, /异常 0/);
    assert.equal(emptyResult.status, 0, emptyOut);
  });

  console.log(`✅ 记忆质量度量 + 报告 + doctor 测试通过（${passed} 项）`);
} finally {
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}
