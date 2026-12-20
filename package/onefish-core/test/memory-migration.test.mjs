#!/usr/bin/env node
/**
 * ADR-0011 阶段 4：记忆迁移工具（inventory / baseline / backup / restore / apply / validate）。
 * 全部使用临时 home；不碰真实数据。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MIGRATION_SCHEMAS,
  applyProposals,
  backupMemory,
  createBaseline,
  inventory,
  readEntryState,
  restoreMemory,
  validateMigration,
} from '../lib/memory-migrate.js';

const PACKAGE_ROOT = path.resolve(import.meta.dirname, '..');
const ROOT = path.resolve(PACKAGE_ROOT, '..');
const DAY = '2026-12-18';
const T0 = new Date(2026, 11, 18, 12, 0, 0, 0).getTime();
const DAY_MS = 86400000;
const tempDirs = [];

function tempHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onefish-mig-'));
  tempDirs.push(dir);
  return dir;
}

function entry(id, over = {}) {
  return {
    id,
    text: `条目 ${id}`,
    tier: 'active',
    kind: 'fact',
    status: 'active',
    topicCategory: 'other',
    topic: '',
    topicRole: '',
    topicNote: '',
    halfLifeDays: 30,
    sourceRefs: [{ day: '2026-12-17', kind: 'manual' }],
    sourceDays: ['2026-12-17'],
    tags: [],
    importance: 3,
    createdAt: T0 - 10 * DAY_MS,
    updatedAt: T0 - 4 * DAY_MS,
    lastConfirmedAt: T0 - 3 * DAY_MS,
    validFrom: T0 - 9 * DAY_MS,
    deletedAt: null,
    meta: {},
    ...over,
  };
}

function writeHome(home, rows) {
  fs.mkdirSync(path.join(home, 'memory'), { recursive: true });
  fs.writeFileSync(path.join(home, 'memory', 'entries.jsonl'), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
}

function entriesPath(home) {
  return path.join(home, 'memory', 'entries.jsonl');
}

function entriesOf(home) {
  const raw = fs.readFileSync(entriesPath(home), 'utf8').trim();
  return raw ? raw.split('\n').map((line) => JSON.parse(line)) : [];
}

function rawOf(home, id) {
  return entriesOf(home).find((row) => row.id === id);
}

function richFixture() {
  const home = tempHome();
  const rows = [
    entry('mem_missing_half', {
      text: '旧条目没有半衰期', topicCategory: '', topic: '', halfLifeDays: undefined, sourceRefs: undefined,
      updatedAt: T0 - 6 * DAY_MS, lastConfirmedAt: T0 - 5 * DAY_MS,
    }),
    entry('mem_legacy_dormant', {
      text: '一条旧休眠记录', status: 'active', kind: 'fact', meta: { dormant: true },
      updatedAt: T0 - 7 * DAY_MS,
    }),
    entry('mem_open_loop', {
      text: '记得周五去取快递', kind: 'open_loop', topicCategory: 'open_loop', topic: '取快递', reviewAt: undefined,
      updatedAt: T0 - 8 * DAY_MS,
    }),
    entry('mem_stable_no_topic', {
      text: '喜欢喝手冲咖啡', kind: 'preference', topicCategory: 'preference', topic: '',
    }),
    entry('mem_source_gap', { text: '书架上的旧相册', sourceRefs: undefined }),
    entry('mem_conf_1', { text: '旧版人物是蓝发少年', topicCategory: 'preference', topic: '形象主题' }),
    entry('mem_conf_2', { text: '最终定稿为银发少女', topicCategory: 'preference', topic: '形象主题' }),
    entry('mem_dup_1', { text: '今天在公园散步' }),
    entry('mem_dup_2', { text: '今天在公园散步了' }),
    entry('mem_old_version', {
      text: '历史版本文字', status: 'superseded', halfLifeDays: undefined, sourceRefs: undefined, topicCategory: 'other', topic: '',
    }),
    entry('mem_archived', { text: '归档旧事', status: 'archived', sourceRefs: undefined }),
    entry('mem_draft', { text: '草稿内容', status: 'draft', topicCategory: 'other' }),
    entry('mem_rejected', { text: '被拒内容', status: 'rejected', topicCategory: 'other' }),
    entry('mem_core', {
      text: '身份：我是迁移测试角色', tier: 'core', kind: 'fact', topicCategory: 'canon', topic: '身份', halfLifeDays: -1,
    }),
    entry(`worklog:${DAY}`, {
      text: '系统工作条目', kind: 'fact', tier: 'active', topicCategory: '', topic: '', halfLifeDays: 30,
      sourceRefs: [{ day: DAY, kind: 'worklog' }], meta: { worklog: true, day: DAY },
    }),
    entry('worklog:2026-12-17', {
      text: '另一条系统工作条目', kind: 'fact', tier: 'active', topicCategory: '', topic: '', halfLifeDays: 365,
      sourceRefs: undefined, sourceDays: [], meta: { worklog: true, day: '2026-12-17' },
    }),
    entry('mem_deleted', { text: '已经软删的条目', deletedAt: T0 - DAY_MS, halfLifeDays: undefined, sourceRefs: undefined, topicCategory: '' }),
  ];
  writeHome(home, rows);
  return home;
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`✅ ${name}`);
}

try {
  await test('inventory：纯只读 + 全字段清点 + 同 topic 冲突/近重复/系统/基线状态 + 幂等', async () => {
    const home = richFixture();
    const before = fs.readFileSync(entriesPath(home), 'utf8');
    const inv = inventory({ home, day: DAY, at: T0 });
    assert.equal(inv.schema, MIGRATION_SCHEMAS.inventory);
    assert.equal(inv.readOnly, true);
    assert.equal(inv.day, DAY);
    assert.equal(fs.readFileSync(entriesPath(home), 'utf8'), before, 'inventory 不能改 entries');
    assert.equal(fs.existsSync(path.join(home, 'state')), false, 'inventory 不能建 state 目录/写报告');
    assert.equal(fs.existsSync(path.join(home, 'memory', 'audit')), false, 'inventory 不能建 audit/基线');
    const invAgain = inventory({ home, day: DAY, at: T0 });
    assert.deepEqual(invAgain, inv, '同一输入重复 inventory 结果一致');

    const c = inv.counts;
    assert.equal(c.totalEntries, 17);
    assert.equal(c.liveEntries, 16);
    assert.equal(c.deletedEntries, 1);
    assert.equal(c.applicableEntries, 10);
    assert.equal(c.missingHalfLifeDays, 2);
    assert.equal(c.missingHalfLifeApplicable, 1);
    assert.equal(c.missingHalfLifeHistorical, 1);
    assert.equal(c.missingTopicCategory, 1);
    assert.equal(c.missingTopic, 1);
    assert.equal(c.legacyDormant, 1);
    assert.equal(c.activeOpenLoopsMissingReviewAt, 1);
    assert.equal(c.missingSourceRefs, 4);
    assert.equal(c.draftOrRejected, 2);
    assert.equal(c.systemEntries, 2);
    assert.equal(c.systemMissingFields, 2);
    assert.equal(c.systemMissingHalfLifeDays, 1);
    assert.equal(c.systemMissingSourceRefs, 1);
    assert.equal(c.conflictGroups, 1);
    assert.equal(c.conflictEntries, 2);
    assert.equal(c.nearDuplicatePairs, 1);
    assert.equal(c.baselineCount, 0);
    assert.equal(c.baselineMissing, 16);
    assert.equal(c.baselineMissingApplicable, 12);

    const byId = new Map(inv.entries.map((item) => [item.id, item]));
    assert.deepEqual(byId.get('mem_missing_half').missing.sort(), ['halfLifeDays', 'sourceRefs', 'topicCategory'].sort());
    assert.equal(byId.get('mem_legacy_dormant').legacyDormant, true);
    assert.equal(byId.get('mem_legacy_dormant').status, 'dormant');
    assert.deepEqual(byId.get('mem_open_loop').missing, ['reviewAt']);
    assert.deepEqual(byId.get('mem_stable_no_topic').missing, ['topic']);
    assert.deepEqual(byId.get('mem_source_gap').missing, ['sourceRefs']);
    assert.equal(byId.get('mem_old_version').historical, true);
    assert.equal(byId.get('mem_old_version').applicable, false);
    assert.deepEqual(byId.get('mem_old_version').missing.sort(), ['halfLifeDays', 'sourceRefs'].sort());
    assert.equal(byId.get('mem_draft').draftOrRejected, true);
    assert.equal(byId.get('mem_rejected').draftOrRejected, true);
    assert.equal(byId.get('mem_deleted').deleted, true);
    assert.deepEqual(byId.get('mem_deleted').missing, []);
    assert.deepEqual(byId.get(`worklog:${DAY}`).missing, ['halfLifeDays']);
    assert.deepEqual(byId.get('worklog:2026-12-17').missing, ['sourceRefs']);
    assert.equal(byId.get('mem_core').applicable, true);
    assert.equal(inv.conflictGroups[0].topic, '形象主题');
    assert.deepEqual(inv.conflictGroups[0].entryIds, ['mem_conf_1', 'mem_conf_2']);
    assert.equal(inv.nearDuplicates.pairs.length, 1);
    assert.equal(inv.nearDuplicates.pairs[0].strong, false);
    assert.deepEqual(inv.nearDuplicates.pairs[0].entryIds, ['mem_dup_1', 'mem_dup_2']);
    assert.ok(inv.systemEntries.some((item) => item.id === `worklog:${DAY}` && item.expectedHalfLifeDays === 365));
    assert.ok(inv.draftOrRejected.includes('mem_draft') && inv.draftOrRejected.includes('mem_rejected'));
    assert.equal(inv.baseline.count, 0);
    assert.equal(inv.baseline.missingIds.length, 16);

    // baseline 后才有人认真基线；不改原条目；重复执行幂等。
    const base = createBaseline({ home, at: T0, runId: 'mig-test-base' });
    assert.equal(base.added, 17);
    assert.equal(fs.readFileSync(entriesPath(home), 'utf8'), before, 'baseline 不能改原条目');
    assert.ok(fs.existsSync(base.file));
    assert.equal(fs.readFileSync(base.file, 'utf8').trim().split('\n').length, 17);
    const baseAgain = createBaseline({ home, at: T0, runId: 'mig-test-base-2' });
    assert.equal(baseAgain.added, 0);
    assert.equal(baseAgain.skipped, 17);
    const inv2 = inventory({ home, day: DAY, at: T0 });
    assert.equal(inv2.counts.baselineCount, 17);
    assert.equal(inv2.counts.baselineMissing, 0);
    assert.equal(inv2.entries.find((item) => item.id === 'mem_missing_half').baseline, true);

    // validate 未迁移前的缺口不假装完成（历史/软删本身不算缺口，但 migration 未完成项要列）。
    const pre = validateMigration({ home, at: T0 });
    assert.equal(pre.schema, MIGRATION_SCHEMAS.validate);
    assert.equal(pre.passed, false);
    assert.ok(pre.gapsCount > 0);
    assert.equal(pre.conflicts.length, 1);
    assert.ok(pre.legacyDormantRemaining.includes('mem_legacy_dormant'));
    assert.ok(pre.draftOrRejected.includes('mem_draft'));
    const missingHalfGap = pre.gaps.find((item) => item.id === 'mem_missing_half');
    assert.ok(missingHalfGap.issues.includes('halfLifeDays'));
    assert.ok(missingHalfGap.issues.includes('topicCategory'));
    assert.ok(missingHalfGap.issues.includes('sourceRefs'));
  });

  await test('baseline：没有基线的条目禁止 apply；建基线后 proposal 才可回填', async () => {
    const home = tempHome();
    writeHome(home, [
      entry('mem_a', { text: '缺半衰期条目', halfLifeDays: undefined, topicCategory: 'preference', topic: '咖啡' }),
    ]);
    const proposals = {
      schema: MIGRATION_SCHEMAS.proposals,
      runId: 'mig-no-baseline',
      day: DAY,
      proposals: [{
        id: 'mem_a', action: 'update', reason: '补半衰期', confidence: 0.95, halfLifeDays: 45,
      }],
    };
    const refused = await applyProposals({ home, proposals, at: T0 });
    assert.equal(refused.ok, false);
    assert.equal(refused.applied.length, 0);
    assert.equal(refused.rejected[0].code, 'baseline-missing');
    assert.equal(rawOf(home, 'mem_a').halfLifeDays, undefined);
    assert.equal(fs.readFileSync(entriesPath(home), 'utf8').trim().split('\n').length, 1);

    const base = createBaseline({ home, at: T0 });
    assert.equal(base.added, 1);
    const applied = await applyProposals({ home, proposals, at: T0 });
    assert.equal(applied.ok, true, JSON.stringify(applied.rejected));
    assert.equal(applied.applied.length, 1);
    assert.equal(rawOf(home, 'mem_a').halfLifeDays, 45);
    assert.equal(rawOf(home, 'mem_a').updatedAt, T0 - 4 * DAY_MS);
    assert.equal(rawOf(home, 'mem_a').lastConfirmedAt, T0 - 3 * DAY_MS);
  });

  await test('apply：回填/旧版 superseded/scoped/系统固定半衰期/自动来源记号，保留时间戳，幂等', async () => {
    const home = tempHome();
    const rows = [
      entry('mem_backfill', {
        text: '喜欢咖啡', kind: 'preference', topicCategory: 'preference', topic: '', halfLifeDays: undefined,
        sourceRefs: undefined, sourceDays: ['2026-12-01'], updatedAt: T0 - 4 * DAY_MS, lastConfirmedAt: T0 - 3 * DAY_MS,
      }),
      entry('mem_legacy_dormant', {
        text: '旧休眠', status: 'active', meta: { dormant: true }, halfLifeDays: undefined, sourceRefs: undefined,
        sourceDays: [], updatedAt: T0 - 5 * DAY_MS, lastConfirmedAt: T0 - 5 * DAY_MS,
      }),
      entry('mem_open_loop', {
        text: '还要去取快递', kind: 'open_loop', topicCategory: 'open_loop', topic: '取快递', reviewAt: undefined,
        updatedAt: T0 - 6 * DAY_MS, lastConfirmedAt: T0 - 6 * DAY_MS,
      }),
      entry('mem_final', {
        text: '旧版第二版形象草案', kind: 'preference', topicCategory: 'preference', topic: '形象主题',
        updatedAt: T0 - 4 * DAY_MS, lastConfirmedAt: T0 - 3 * DAY_MS,
      }),
      entry('mem_old_version', {
        text: '旧版形象设定：蓝发少年', kind: 'preference', topicCategory: 'preference', topic: '形象主题',
        sourceRefs: undefined, updatedAt: T0 - 8 * DAY_MS, lastConfirmedAt: T0 - 8 * DAY_MS,
      }),
      entry('mem_scoped', {
        text: '旧造型仅回忆场景使用', kind: 'preference', topicCategory: 'preference', topic: '形象主题',
        updatedAt: T0 - 7 * DAY_MS, lastConfirmedAt: T0 - 7 * DAY_MS,
      }),
      entry(`worklog:${DAY}`, {
        text: '系统工作条目', topicCategory: '', topic: '', halfLifeDays: 30, sourceRefs: undefined,
        sourceDays: ['2026-12-10'], meta: { worklog: true, day: DAY },
        updatedAt: T0 - 9 * DAY_MS, lastConfirmedAt: T0 - 9 * DAY_MS,
      }),
      entry('mem_superseded_hist', {
        text: '旧历史版本', status: 'superseded', halfLifeDays: undefined, sourceRefs: undefined,
      }),
      entry('mem_archived_hist', { text: '归档历史', status: 'archived', sourceRefs: undefined }),
      entry('mem_deleted_hist', { text: '软删历史', deletedAt: T0 - 2 * DAY_MS, halfLifeDays: undefined, sourceRefs: undefined }),
      entry('mem_ready', { text: '已完整条目', topicCategory: 'preference', topic: '旅行' }),
    ];
    writeHome(home, rows);
    const beforeById = new Map(entriesOf(home).map((row) => [row.id, row]));
    createBaseline({ home, at: T0, runId: 'mig-pass-base' });
    const doc = {
      schema: MIGRATION_SCHEMAS.proposals,
      runId: 'mig-pass-run',
      day: DAY,
      proposals: [
        { id: 'mem_backfill', action: 'update', reason: '补半衰期和 topic', confidence: 0.95, halfLifeDays: 45, topicCategory: 'preference', topic: '咖啡喜好' },
        { id: 'mem_legacy_dormant', action: 'update', reason: '旧休眠保持休眠并补半衰期', confidence: 0.95, halfLifeDays: 60 },
        { id: 'mem_open_loop', action: 'update', reason: '补 reviewAt', confidence: 0.95, reviewAt: '2026-12-20' },
        {
          id: 'mem_final', action: 'merge', mergeIds: ['mem_old_version'], reason: '形象组收敛到最终版', confidence: 0.98,
          needsOwnerReview: true, ownerApproved: true, halfLifeDays: 180, topicCategory: 'preference', topic: '第二版形象',
          text: '最终版形象设定：银发少女。',
        },
        {
          id: 'mem_scoped', action: 'scoped', reason: '旧造型适用范围不同', confidence: 0.92,
          needsOwnerReview: true, ownerApproved: true, topicCategory: 'preference', topic: '第二版形象', topicNote: '仅回忆场景使用',
        },
      ],
    };
    const result = await applyProposals({ home, proposals: doc, at: T0 });
    assert.equal(result.ok, true, JSON.stringify({ errors: result.errors, rejected: result.rejected }));
    assert.equal(result.complete, true);
    assert.equal(result.reviewCount, 0);
    assert.equal(result.rejected.length, 0);
    assert.ok(result.applied.some((item) => item.id === 'mem_backfill'));
    assert.ok(result.applied.some((item) => item.id === 'mem_old_version' && item.status === 'superseded'));
    assert.ok(result.applied.some((item) => item.id === `worklog:${DAY}`));
    assert.ok(result.reviewFile && fs.existsSync(result.reviewFile));
    assert.ok(result.applyFile && fs.existsSync(result.applyFile));
    assert.equal(JSON.parse(fs.readFileSync(result.reviewFile, 'utf8')).count, 0);

    const byId = new Map(entriesOf(home).map((row) => [row.id, row]));
    assert.equal(byId.get('mem_backfill').halfLifeDays, 45);
    assert.equal(byId.get('mem_backfill').topic, '咖啡喜好');
    assert.deepEqual(byId.get('mem_backfill').sourceRefs.map((ref) => ref.kind), ['migration']);
    assert.equal(byId.get('mem_backfill').sourceRefs[0].day, '2026-12-01', '已有 sourceDays 的日子沿用');
    assert.equal(byId.get('mem_backfill').updatedAt, beforeById.get('mem_backfill').updatedAt);
    assert.equal(byId.get('mem_backfill').lastConfirmedAt, beforeById.get('mem_backfill').lastConfirmedAt);
    assert.equal(byId.get('mem_backfill').validFrom, beforeById.get('mem_backfill').validFrom);
    assert.equal(byId.get('mem_backfill').createdAt, beforeById.get('mem_backfill').createdAt);

    assert.equal(byId.get('mem_legacy_dormant').status, 'dormant');
    assert.equal(byId.get('mem_legacy_dormant').meta?.dormant, undefined, '旧 meta.dormant 应迁走');
    assert.equal(byId.get('mem_legacy_dormant').halfLifeDays, 60);
    assert.equal(byId.get('mem_legacy_dormant').sourceRefs[0].kind, 'migration');
    assert.equal(byId.get('mem_legacy_dormant').sourceRefs[0].day, DAY, '无 sourceDays 时用迁移逻辑日');
    assert.equal(byId.get('mem_legacy_dormant').updatedAt, beforeById.get('mem_legacy_dormant').updatedAt);

    assert.equal(byId.get('mem_open_loop').reviewAt, '2026-12-20');

    assert.equal(byId.get('mem_final').status, 'active');
    assert.equal(byId.get('mem_final').topic, '第二版形象');
    assert.equal(byId.get('mem_final').halfLifeDays, 180);
    assert.equal(byId.get('mem_final').text, '最终版形象设定：银发少女。');
    assert.equal(byId.get('mem_final').updatedAt, beforeById.get('mem_final').updatedAt, '合并正文也不重置 updatedAt');
    assert.equal(byId.get('mem_final').lastConfirmedAt, beforeById.get('mem_final').lastConfirmedAt, '合并也不重置 lastConfirmedAt');
    assert.equal(byId.get('mem_old_version').status, 'superseded');
    assert.equal(byId.get('mem_old_version').supersededBy, 'mem_final');
    assert.ok(byId.get('mem_old_version').validTo > 0);
    assert.equal(byId.get('mem_old_version').text, '旧版形象设定：蓝发少年', '旧版文本不丢');
    assert.equal(byId.get('mem_old_version').updatedAt, beforeById.get('mem_old_version').updatedAt);
    assert.equal(byId.get('mem_old_version').sourceRefs[0].kind, 'migration');

    assert.equal(byId.get('mem_scoped').status, 'active');
    assert.equal(byId.get('mem_scoped').topicRole, 'scoped');
    assert.equal(byId.get('mem_scoped').topicNote, '仅回忆场景使用');
    assert.equal(byId.get('mem_scoped').supersededBy || undefined, undefined);

    const sys = byId.get(`worklog:${DAY}`);
    assert.equal(sys.halfLifeDays, 365, '系统条目 halfLifeDays 按配置固定');
    assert.equal(sys.topicCategory || '', '', '系统条目不要求 topic');
    assert.equal(sys.sourceRefs[0].kind, 'worklog');
    assert.equal(sys.sourceRefs[0].day, '2026-12-10');
    assert.equal(sys.updatedAt, beforeById.get(`worklog:${DAY}`).updatedAt);

    for (const id of ['mem_superseded_hist', 'mem_archived_hist', 'mem_deleted_hist']) {
      const current = byId.get(id);
      const original = beforeById.get(id);
      assert.equal(current.status, original.status, `${id} 状态保持`);
      assert.equal(current.text, original.text, `${id} 正文保持`);
      assert.equal(current.halfLifeDays ?? null, original.halfLifeDays ?? null, `${id} halfLife 不强填`);
      assert.deepEqual(current.sourceRefs || [], original.sourceRefs || [], `${id} 来源保持`);
      assert.equal(current.updatedAt, original.updatedAt, `${id} updatedAt 保持`);
      assert.equal(current.deletedAt, original.deletedAt ?? null, `${id} 软删状态保持`);
    }
    const ready = byId.get('mem_ready');
    const readyBefore = beforeById.get('mem_ready');
    assert.equal(ready.halfLifeDays, readyBefore.halfLifeDays);
    assert.equal(ready.topic, readyBefore.topic);
    assert.equal(ready.sourceRefs.length, readyBefore.sourceRefs.length);
    assert.equal(ready.updatedAt, readyBefore.updatedAt, '无缺口的条目不应被自动改写');
    assert.equal(entriesOf(home).length, rows.length, '总条目不减少');

    // 审计：每次迁移写入有 runId、actor=migration、before/after、migration 标记；旧版 supersededBy。
    const auditFile = path.join(home, 'memory', 'audit', 'changes.jsonl');
    const audit = fs.readFileSync(auditFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
    const appliedIds = ['mem_backfill', 'mem_legacy_dormant', 'mem_open_loop', 'mem_final', 'mem_old_version', 'mem_scoped', `worklog:${DAY}`];
    for (const id of appliedIds) {
      const row = audit.find((item) => item.targetId === id && item.op === 'update' && item.migration === true);
      assert.ok(row, `缺少 ${id} 的迁移审计`);
      assert.equal(row.runId, 'mig-pass-run');
      assert.equal(row.actor, 'migration');
      assert.equal(row.migrationRunId, 'mig-pass-run');
      assert.equal(row.migrationDay, DAY);
      assert.ok(row.before && row.after);
    }
    const supersededAudit = audit.find((item) => item.targetId === 'mem_old_version' && item.after?.status === 'superseded');
    assert.equal(supersededAudit.after.supersededBy, 'mem_final');
    assert.equal(audit.filter((item) => item.op === 'delete').length, 0, '迁移工具不产生 delete 审计');

    // validate 通过；评审无未决、无冲突。
    const validation = validateMigration({ home, runId: 'mig-pass-run', at: T0 });
    assert.equal(validation.passed, true, JSON.stringify({ gaps: validation.gaps, review: validation.reviewPending, timestamps: validation.timestampsChanged, conflicts: validation.conflicts, draft: validation.draftOrRejected }));
    assert.equal(validation.gapsCount, 0);
    assert.equal(validation.conflicts.length, 0);
    assert.equal(validation.timestampsChanged.length, 0);
    assert.equal(validation.reviewPending.count, 0);
    assert.equal(validation.totals.notDecreased, true);

    // 幂等重跑：同 proposals/runId 不再写入、不再长审计、时间戳不变。
    const auditCount = audit.length;
    const contentAfter = fs.readFileSync(entriesPath(home), 'utf8');
    const rerun = await applyProposals({ home, proposals: doc, at: T0 + DAY_MS });
    assert.equal(rerun.ok, true, JSON.stringify(rerun.rejected));
    assert.equal(rerun.applied.length, 0, '重复执行应无新写入');
    assert.equal(rerun.idempotent.length >= 1, true);
    assert.equal(fs.readFileSync(entriesPath(home), 'utf8'), contentAfter, '幂等重跑不改条目文件');
    assert.equal(fs.readFileSync(auditFile, 'utf8').trim().split('\n').filter(Boolean).length, auditCount, '幂等重跑不追加审计');
  });

  await test('review 分流：core/承诺/低置信/冲突组默认只进 review 清单，不替主人审批；未决 validate 不通过', async () => {
    const home = tempHome();
    writeHome(home, [
      entry('mem_core', { text: '身份：核心条目', tier: 'core', topicCategory: 'canon', topic: '身份', halfLifeDays: -1 }),
      entry('mem_commit', { text: '答应一直陪着主人', kind: 'commitment', topicCategory: 'commitment', topic: '陪伴', halfLifeDays: 90 }),
      entry('mem_low', { text: '低置信待确认事实', halfLifeDays: undefined }),
      entry('mem_group_final', { text: '最终版', topicCategory: 'preference', topic: '组主题' }),
      entry('mem_group_old', { text: '旧版', topicCategory: 'preference', topic: '组主题' }),
      entry('mem_explicit', { text: '显式标记需审', halfLifeDays: 30 }),
      entry('mem_auto', { text: '可直接补字段', halfLifeDays: undefined, topicCategory: 'preference', topic: '自动' }),
    ]);
    createBaseline({ home, at: T0 });
    const doc = {
      schema: MIGRATION_SCHEMAS.proposals,
      runId: 'mig-review-run',
      day: DAY,
      proposals: [
        { id: 'mem_core', action: 'update', reason: '核心补半衰期', confidence: 0.99, halfLifeDays: -1 },
        { id: 'mem_commit', action: 'update', reason: '承诺补半衰期', confidence: 0.99, halfLifeDays: 120 },
        { id: 'mem_low', action: 'update', reason: '低置信补半衰期', confidence: 0.4, halfLifeDays: 30 },
        { id: 'mem_group_final', action: 'merge', mergeIds: ['mem_group_old'], reason: '组收敛', confidence: 0.95, halfLifeDays: 90, topicCategory: 'preference', topic: '组主题' },
        { id: 'mem_explicit', action: 'update', reason: '主人要看一下', confidence: 0.95, needsOwnerReview: true, halfLifeDays: 30 },
        { id: 'mem_auto', action: 'update', reason: '可直接补', confidence: 0.95, halfLifeDays: 30 },
      ],
    };
    const result = await applyProposals({ home, proposals: doc, at: T0 });
    assert.equal(result.ok, true, JSON.stringify(result.rejected));
    assert.equal(result.complete, false);
    assert.equal(result.reviewCount, 5);
    assert.deepEqual(result.applied.map((item) => item.id), ['mem_auto']);
    const review = JSON.parse(fs.readFileSync(result.reviewFile, 'utf8'));
    assert.equal(review.schema, MIGRATION_SCHEMAS.review);
    assert.equal(review.count, 5);
    const reasonsById = new Map(review.items.map((item) => [item.id, item.reviewReasons]));
    assert.ok(reasonsById.get('mem_core').includes('core-boundary'));
    assert.ok(reasonsById.get('mem_commit').includes('commitment-boundary'));
    assert.ok(reasonsById.get('mem_low').includes('low-confidence'));
    assert.ok(reasonsById.get('mem_group_final').includes('conflict-or-version-cleanup'));
    assert.ok(reasonsById.get('mem_explicit').includes('needs-owner-review'));
    assert.ok(!reasonsById.has('mem_auto'));
    // 未批准项未落库；冲突仍存在。
    const rows = new Map(entriesOf(home).map((row) => [row.id, row]));
    assert.equal(rows.get('mem_core').halfLifeDays, -1);
    assert.equal(rows.get('mem_commit').halfLifeDays, 90);
    assert.equal(rows.get('mem_group_old').status, 'active');
    assert.equal(rows.get('mem_explicit').halfLifeDays, 30);
    assert.equal(rows.get('mem_auto').halfLifeDays, 30);
    // 未决项 + 缺口让 validate 不通过。
    const validation = validateMigration({ home, runId: 'mig-review-run', at: T0 });
    assert.equal(validation.passed, false);
    assert.equal(validation.reviewPending.count, 5);
    assert.ok(validation.gaps.some((gap) => gap.id === 'mem_low' && gap.issues.includes('halfLifeDays')));
    assert.ok(validation.conflicts.some((conflict) => conflict.entryIds.includes('mem_group_final')));
  });

  await test('无效 proposal / 历史/软删/draft 目标被拒或待裁，不改原条目；不产生 hardDelete', async () => {
    const home = tempHome();
    writeHome(home, [
      entry('mem_a', { text: '可迁移', halfLifeDays: undefined, topicCategory: 'preference', topic: '主题甲' }),
      entry('mem_draft', { text: '草稿', status: 'draft', halfLifeDays: undefined, topicCategory: 'other' }),
      entry('mem_sup', { text: '旧版', status: 'superseded', halfLifeDays: undefined, topicCategory: 'other' }),
      entry('mem_del', { text: '软删', deletedAt: T0 - DAY_MS, halfLifeDays: undefined, topicCategory: 'other' }),
      entry(`worklog:${DAY}`, { text: '系统', topicCategory: '', halfLifeDays: 365, sourceRefs: [{ day: DAY, kind: 'worklog' }] }),
    ]);
    createBaseline({ home, at: T0 });
    const before = fs.readFileSync(entriesPath(home), 'utf8');
    const result = await applyProposals({
      home,
      at: T0,
      proposals: {
        schema: MIGRATION_SCHEMAS.proposals,
        runId: 'mig-invalid-run',
        day: DAY,
        proposals: [
          { id: 'mem_a', action: 'update', reason: '缺置信', halfLifeDays: 30 },
          { id: 'mem_a', action: 'delete', reason: '想删条', confidence: 0.99 },
          { id: 'mem_missing', action: 'update', reason: '不存在', confidence: 0.99, halfLifeDays: 30 },
          { id: 'mem_draft', action: 'update', reason: '草稿不自动映射', confidence: 0.99, halfLifeDays: 30 },
          { id: 'mem_sup', action: 'update', reason: '历史保持原样', confidence: 0.99, halfLifeDays: 30 },
          { id: 'mem_del', action: 'update', reason: '软删保持原样', confidence: 0.99, halfLifeDays: 30 },
        ],
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.applied.length, 0);
    assert.equal(fs.readFileSync(entriesPath(home), 'utf8'), before, '无效/拒绝请求不能改条目');
    assert.ok(result.errors.some((line) => /confidence/.test(line)));
    assert.ok(result.rejected.some((item) => item.code === 'invalid-proposal' && /delete|action/.test(item.reason)));
    assert.ok(result.rejected.some((item) => item.id === 'mem_missing' && item.code === 'not-found'));
    assert.ok(result.rejected.some((item) => item.id === 'mem_sup' && item.code === 'historical-readonly'));
    assert.ok(result.rejected.some((item) => item.id === 'mem_del' && item.code === 'deleted-readonly'));
    assert.ok(result.skipped.some((item) => item.id === 'mem_draft'));
    assert.equal(result.reviewCount, 1, 'draft 应进待裁');
    const review = JSON.parse(fs.readFileSync(result.reviewFile, 'utf8'));
    assert.equal(review.items[0].id, 'mem_draft');
    assert.ok(review.items[0].reviewReasons.includes('draft-or-rejected-manual-review'));
    const validation = validateMigration({ home, runId: 'mig-invalid-run', at: T0 });
    assert.equal(validation.passed, false);
    assert.ok(validation.draftOrRejected.includes('mem_draft'));
    assert.ok(validation.gaps.some((gap) => gap.id === 'mem_a' && gap.issues.includes('halfLifeDays')));
  });

  await test('backup/restore：带时间戳目录 + manifest/sha256；restore 无 confirm 拒绝，确认后恢复；历史不丢', async () => {
    const home = tempHome();
    writeHome(home, [
      entry('mem_b1', { text: '备份前条目', updatedAt: T0 - 4 * DAY_MS }),
      entry('mem_b2', { text: '待改条目', halfLifeDays: 30 }),
    ]);
    createBaseline({ home, at: T0, runId: 'mig-backup-base' });
    const backup = backupMemory({ home, at: T0, label: 'before' });
    assert.equal(backup.ok, true);
    assert.ok(fs.existsSync(backup.manifestFile));
    assert.match(path.basename(backup.backupDir), /^2026-12-18T04-00-00-000Z-before$/);
    const manifest = JSON.parse(fs.readFileSync(backup.manifestFile, 'utf8'));
    assert.equal(manifest.schema, MIGRATION_SCHEMAS.backup);
    assert.ok(manifest.files.some((file) => file.path === 'memory/entries.jsonl' && /^[a-f0-9]{64}$/.test(file.sha256)));
    assert.ok(manifest.files.some((file) => file.path === 'memory/audit/migration-baseline.jsonl'));
    const original = fs.readFileSync(entriesPath(home), 'utf8');

    // 备份后修改条目并追加文件，模拟迁移/误操作。
    const rows = entriesOf(home);
    rows[0].text = '被改坏的条目';
    fs.writeFileSync(entriesPath(home), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
    fs.writeFileSync(path.join(home, 'memory', 'added-after-backup.txt'), 'extra', 'utf8');

    const noConfirm = restoreMemory({ home, backupDir: backup.backupDir, at: T0 + 1000 });
    assert.equal(noConfirm.ok, false);
    assert.match(noConfirm.error, /confirm/);
    assert.equal(JSON.parse(fs.readFileSync(entriesPath(home), 'utf8').trim().split('\n')[0]).text, '被改坏的条目', '无确认不能恢复');

    const restored = restoreMemory({ home, backupDir: backup.backupDir, confirm: true, at: T0 + 2000 });
    assert.equal(restored.ok, true, JSON.stringify(restored));
    assert.equal(restored.restored, true);
    assert.equal(fs.readFileSync(entriesPath(home), 'utf8'), original, '条目应恢复到备份时');
    assert.equal(fs.existsSync(path.join(home, 'memory', 'added-after-backup.txt')), false, '恢复应移除备份后新增文件');
    assert.equal(fs.existsSync(path.join(home, 'memory', 'audit', 'migration-baseline.jsonl')), true, '基线在备份内恢复');
    assert.ok(fs.existsSync(restored.restoreLog));
    assert.equal(verifyBackupProgrammatic(backup.backupDir), true);
  });

  await test('CLI --help 与只读 inventory：不创建目录/不改文件；输出结构化 JSON', async () => {
    const home = tempHome();
    writeHome(home, [
      entry('mem_cli', { text: 'CLI 只读清点条目', halfLifeDays: undefined, topicCategory: 'preference', topic: 'CLI 主题' }),
    ]);
    const before = fs.readFileSync(entriesPath(home), 'utf8');
    const script = path.join(PACKAGE_ROOT, 'scripts', 'memory-migrate.mjs');
    const help = spawnSync(process.execPath, [script, '--help'], { encoding: 'utf8', timeout: 60_000 });
    assert.equal(help.status, 0);
    assert.match(help.stdout, /inventory/);
    assert.match(help.stdout, /ownerApproved/);
    assert.match(help.stdout, /restore.*--confirm/);
    const run = spawnSync(process.execPath, [script, 'inventory', '--home', home, '--day', DAY], {
      encoding: 'utf8', timeout: 60_000,
    });
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    const report = JSON.parse(run.stdout);
    assert.equal(report.schema, MIGRATION_SCHEMAS.inventory);
    assert.equal(report.readOnly, true);
    assert.equal(report.entries.find((item) => item.id === 'mem_cli').missing.includes('halfLifeDays'), true);
    assert.equal(fs.readFileSync(entriesPath(home), 'utf8'), before);
    assert.equal(fs.existsSync(path.join(home, 'state')), false, 'CLI inventory 不创建 state');
    assert.equal(fs.existsSync(path.join(home, 'memory', 'audit')), false, 'CLI inventory 不创建 audit');
  });

  console.log(`✅ 记忆迁移工具测试通过（${passed} 项）`);
} finally {
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

function verifyBackupProgrammatic(backupDir) {
  const manifestFile = path.join(backupDir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  return manifest.schema === MIGRATION_SCHEMAS.backup && manifest.files.length > 0;
}
