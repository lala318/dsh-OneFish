#!/usr/bin/env node
/**
 * ADR-0011 阶段 2：代码生成清单 + memory_apply_ops + 待裁清单。
 * 全部使用临时 home。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCore } from '../lib/core/index.js';
import { createMemoryStore } from '../lib/core/adapters/fs/memory-store.js';
import { createMemoryManifestService } from '../lib/core/application/memory-manifest.js';

const ROOT = path.resolve(import.meta.dirname, '../..');
const DAY = '2026-12-18';
const DAY_MS = 86400000;
const T0 = new Date(2026, 11, 18, 12, 0, 0, 0).getTime();
const tempDirs = [];

function tempHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onefish-mq2-'));
  tempDirs.push(dir);
  return dir;
}

function writeInput(home, rows = []) {
  const dir = path.join(home, 'state', 'memory-runs');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, `${DAY}.input.jsonl`),
    rows.map((row) => JSON.stringify({ day: DAY, ...row })).join('\n') + '\n',
    'utf8',
  );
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
      ...extra,
    },
  });
}

const SRC = [{ day: DAY, kind: 'manual' }];
const REVIEW = [{ day: DAY, kind: 'review' }];

function auditRows(home) {
  const file = path.join(home, 'memory', 'audit', 'changes.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function pendingRows(home) {
  const file = path.join(home, 'state', 'memory-runs', `${DAY}.pending.jsonl`);
  if (!fs.existsSync(file)) return [];
  const raw = fs.readFileSync(file, 'utf8');
  return raw ? raw.split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
}

function rawEntry(id, { text, topic, tier = 'active', kind = 'preference', topicCategory = 'preference', status = 'active', extra = {} } = {}) {
  return {
    id,
    space: 'master',
    text,
    tier,
    kind,
    status,
    topicCategory,
    topic,
    topicRole: 'current',
    halfLifeDays: 30,
    sourceRefs: SRC,
    sourceDays: [],
    sourceEventIds: [],
    tags: [],
    importance: 3,
    lastConfirmedAt: T0,
    createdAt: T0,
    updatedAt: T0,
    meta: {},
    ...extra,
  };
}

function addRaw(home, core, rows) {
  const store = createMemoryStore({ paths: core.paths });
  const space = store.getSpace('').space;
  for (const row of rows) space.add(row);
}

/** 检查是否含孤立 UTF-16 代理码元（合法 emoji 代理对不算）。 */
function hasLoneSurrogate(text) {
  const value = String(text ?? '');
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (i + 1 >= value.length || next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`✅ ${name}`);
}

try {
  await test('清单：五类内容、到期排序/分批、强弱区分、幂等、系统条目不入清单', async () => {
    const home = tempHome();
    const clock = { value: T0 };
    writeInput(home, [
      { seq: 1, role: 'user', text: '今天聊了主人喜欢咖啡，项目使用 Vue 做前端，今天在公园散步，还聊了摸鱼头的表情语义。' },
      { seq: 2, role: 'assistant', text: '记下了。' },
    ]);
    const core = makeCore(home, clock, {
      memory: { reviewBatchLimit: 2, manifestTopicLimit: 20, manifestRelatedLimit: 20, manifestDuplicateLimit: 20 },
    });
    const add = (fields) => core.memory.add({ sourceRefs: SRC, ...fields });
    const pref = await add({ text: '主人喜欢咖啡', tier: 'active', kind: 'preference', halfLifeDays: 30, topicCategory: 'preference', topic: '咖啡喜好' });
    const projectA = await add({ text: '项目使用 Vue 做前端', tier: 'active', kind: 'fact', halfLifeDays: 30, topicCategory: 'preference', topic: '技术栈A' });
    const projectB = await add({
      text: '项目使用 Vue 做前端了', tier: 'active', kind: 'fact', halfLifeDays: 30, topicCategory: 'preference', topic: '技术栈B',
      relation: { candidateId: projectA.id, type: 'neutral', reason: '不同适用范围' },
    });
    const walkA = await add({ text: '今天在公园散步', tier: 'active', kind: 'fact', halfLifeDays: 30, topicCategory: 'event', topic: '公园' });
    const walkB = await add({ text: '今天在公园散步了', tier: 'active', kind: 'fact', halfLifeDays: 30, topicCategory: 'event', topic: '公园' });
    const open = await add({
      text: '周末要去取快递', tier: 'active', kind: 'open_loop', halfLifeDays: 30,
      topicCategory: 'open_loop', topic: '取快递', reviewAt: DAY,
    });
    const due1 = await add({ text: '到期条目一', tier: 'active', kind: 'fact', halfLifeDays: 1, topicCategory: 'other' });
    const due2 = await add({ text: '到期条目二', tier: 'active', kind: 'fact', halfLifeDays: 2, topicCategory: 'other' });
    const identity = await add({ text: '身份：我是 OneFish', tier: 'core', kind: 'fact', halfLifeDays: -1, topicCategory: 'canon', topic: '身份' });
    // 非 stable-topic、无 topic 的 knowledge/other 旧条：不应被 topic 候选占满 related。
    const sticker = await add({
      text: '摸鱼头的表情语义', tier: 'knowledge', kind: 'sticker', halfLifeDays: 30, topicCategory: 'other',
    });
    const system = await core.memory.add({
      id: `worklog:${DAY}`, text: '系统工作条目只读', tier: 'active', kind: 'fact',
      sourceRefs: [{ day: DAY, kind: 'worklog' }],
      meta: { worklog: true, day: DAY, source: 'work-log' },
    }, { system: true, actor: 'system' });
    // 同 topic 两条 active current（绕过服务层门禁的存量夹具），用于清单冲突项。
    addRaw(home, core, [
      rawEntry('mem_dup_cafe', { text: '主人喜欢喝咖啡', topic: '咖啡喜好' }),
    ]);
    clock.value += 3 * DAY_MS;
    const manifest = await core.memoryManifest.generate({ day: DAY, sourceHash: 'h-manifest' });
    const file = path.join(home, 'state', 'memory-runs', `${DAY}.manifest.json`);
    assert.ok(fs.existsSync(file));
    assert.equal(manifest.runId, `memory-run:${DAY}:h-manifest`);
    assert.deepEqual(manifest.messageSeqs, [1, 2]);
    assert.equal(manifest.inputFile, `state/memory-runs/${DAY}.input.jsonl`);
    const items = manifest.items;
    const byId = new Map(items.map((item) => [item.id, item]));
    assert.ok(byId.get('msg:1')?.type === 'new-message' && Array.isArray(byId.get('msg:1').entryIds));
    assert.ok(byId.get('msg:2'));
    assert.ok(byId.get(`topic:咖啡喜好`)?.entryIds.includes(pref.id));
    assert.ok(byId.get(`topic:咖啡喜好`)?.entryIds.includes('mem_dup_cafe'));
    assert.ok(byId.get('topic:身份')?.entryIds.includes(identity.id));
    assert.ok(byId.get('topic:取快递')?.entryIds.includes(open.id));

    // 相关旧条：已在 topic 段的条目不重复进 related；无 topic 的非稳定类别旧条应能进 related。
    const topicEntryIds = new Set(items.filter((item) => item.type === 'topic').flatMap((item) => item.entryIds));
    const relatedItems = items.filter((item) => item.type === 'related');
    const stickerRelated = relatedItems.find((item) => item.entryIds.includes(sticker.id));
    assert.ok(stickerRelated, '无 topic 的 knowledge/other 语义相关旧条应出现在 related');
    assert.equal(stickerRelated.strong, false);
    assert.ok(!relatedItems.some((item) => item.entryIds.includes(pref.id)), '已在 topic 段的条目不应重复出现在 related');
    assert.ok(
      relatedItems.every((item) => item.entryIds.every((id) => !topicEntryIds.has(id))),
      'related 与 topic 段不能有重复 entryIds',
    );

    // 到期复审：按到期时间排序，上限 2；本批只含 open_loop(reviewAt) 与 halfLife=1，due2 被截断。
    const reviews = items.filter((item) => item.type === 'review');
    assert.deepEqual(reviews.map((item) => item.id), [`review:${open.id}`, `review:${due1.id}`]);
    assert.ok(reviews[0].dueAt <= reviews[1].dueAt);
    assert.ok(reviews[0].dueReasons.includes('reviewAt'));
    assert.ok(reviews[1].dueReasons.includes('half-life'));
    assert.equal(byId.get(`review:${due2.id}`), undefined, '超出本批复审上限的条目不应出现');
    assert.deepEqual(manifest.reviewBatch, { limit: 2, total: 3, included: 2, truncated: true });

    // 强/弱冲突与近重复
    const conflict = byId.get('conflict:咖啡喜好');
    assert.ok(conflict && conflict.strong === true);
    assert.ok(conflict.entryIds.includes(pref.id) && conflict.entryIds.includes('mem_dup_cafe'));
    const projectDup = items.find((item) => item.type === 'duplicate' && item.entryIds.includes(projectA.id) && item.entryIds.includes(projectB.id));
    assert.ok(projectDup, '强路径近重复候选应出现');
    assert.equal(projectDup.strong, true);
    const walkDup = items.find((item) => item.type === 'duplicate' && item.entryIds.includes(walkA.id) && item.entryIds.includes(walkB.id));
    assert.ok(walkDup, '弱路径近重复候选应出现');
    assert.equal(walkDup.strong, false);

    // 系统条目只读：不进任何清单项 entryIds。
    const allEntryIds = new Set(items.flatMap((item) => item.entryIds || []));
    assert.ok(!allEntryIds.has(system.id), 'worklog 系统条目不能进整理清单');
    assert.ok(!items.some((item) => item.id.includes('worklog')));

    // 幂等重生成：同 day/sourceHash 复用，不重写文件。
    const before = fs.readFileSync(file, 'utf8');
    const again = await core.memoryManifest.generate({ day: DAY, sourceHash: 'h-manifest' });
    assert.equal(again.reused, true);
    assert.equal(again.runId, manifest.runId);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    const other = await core.memoryManifest.generate({ day: DAY, sourceHash: 'h-other' });
    assert.notEqual(other.runId, manifest.runId);
    assert.equal(other.reused, false);
  });

  await test('memory_apply_ops：逐条 accepted/rejected、清单/来源/理由/关系校验、审计与重交消除', async () => {
    const home = tempHome();
    const clock = { value: T0 };
    writeInput(home, [
      { seq: 1, role: 'user', text: '今天聊了主人喜欢咖啡。' },
      { seq: 2, role: 'assistant', text: '记下了。' },
    ]);
    const core = makeCore(home, clock);
    const pref = await core.memory.add({
      text: '主人喜欢咖啡', tier: 'active', kind: 'preference', halfLifeDays: 30,
      topicCategory: 'preference', topic: '咖啡喜好', sourceRefs: SRC,
    });
    const manifest = await core.memoryManifest.generate({ day: DAY, sourceHash: 'h-apply' });
    core.memoryApply.begin({ day: DAY, runId: manifest.runId });
    clock.value += 5 * DAY_MS;

    const ops = [
      { op: 'add', text: '缺清单引用', halfLifeDays: 30, topicCategory: 'other', sourceRefs: [{ day: DAY, seq: 1 }], reason: 'x' },
      { op: 'add', manifestItemId: 'msg:999', text: '编造清单项', halfLifeDays: 30, topicCategory: 'other', sourceRefs: [{ day: DAY, seq: 1 }], reason: 'x' },
      { op: 'add', manifestItemId: 'msg:1', text: '来源对不上', halfLifeDays: 30, topicCategory: 'other', sourceRefs: [{ day: DAY, seq: 99 }], reason: 'x' },
      { op: 'update', id: pref.id, manifestItemId: 'msg:1', tags: ['x'], sourceRefs: REVIEW, reason: 'x' },
      { op: 'add', manifestItemId: 'msg:1', text: '主人不喜欢喝咖啡', tier: 'active', kind: 'preference', halfLifeDays: 30, topicCategory: 'preference', topic: '咖啡态度', sourceRefs: [{ day: DAY, seq: 1 }], reason: '新增态度' },
      { op: 'add', manifestItemId: 'msg:1', text: '缺理由', halfLifeDays: 30, topicCategory: 'other', sourceRefs: [{ day: DAY, seq: 1 }] },
      { op: 'add', manifestItemId: 'msg:1', text: '非法来源', halfLifeDays: 30, topicCategory: 'other', sourceRefs: [{ day: DAY, kind: 'system' }], reason: 'x' },
      { op: 'bogus', manifestItemId: 'msg:1', reason: 'x' },
      { op: 'add', manifestItemId: 'msg:1', text: '整理新增：周末想去公园', tier: 'active', kind: 'fact', halfLifeDays: 30, topicCategory: 'other', sourceRefs: [{ day: DAY, seq: 1 }], reason: '值得记' },
      { op: 'update', id: pref.id, manifestItemId: 'topic:咖啡喜好', tags: ['咖啡'], sourceRefs: REVIEW, reason: '补标签' },
      { op: 'reinforce', id: pref.id, manifestItemId: 'topic:咖啡喜好', sourceRefs: [{ day: DAY, seq: 1 }], reason: '再次陈述', relation: { candidateId: pref.id, type: 'entailment', reason: '重复陈述' } },
    ];
    const result = await core.memoryApply.apply({ day: DAY, runId: manifest.runId, batchId: 'b1', ops });
    assert.equal(result.ok, true);
    assert.equal(result.total, ops.length);
    assert.deepEqual(result.results.map((row) => row.index), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const codes = result.rejected.map((row) => [row.index, row.code]);
    assert.deepEqual(codes, [
      [0, 'manifest-item-required'],
      [1, 'manifest-item-unknown'],
      [2, 'source-mismatch'],
      [3, 'manifest-target-mismatch'],
      [4, 'relation-required'],
      [5, 'reason-required'],
      [6, 'source-kind-not-allowed'],
      [7, 'unknown-op'],
    ]);
    const relationRejected = result.rejected.find((row) => row.index === 4);
    assert.ok(relationRejected.candidates.some((candidate) => candidate.id === pref.id));
    assert.ok(relationRejected.suggestion.includes('relation'));
    assert.ok(result.rejected.every((row) => row.reason && row.suggestion !== undefined));
    assert.deepEqual(result.accepted.map((row) => row.index), [8, 9, 10]);
    const added = result.accepted.find((row) => row.index === 8);
    assert.ok(added.result?.id && added.result.text === '整理新增：周末想去公园');
    const updated = result.accepted.find((row) => row.index === 9);
    assert.deepEqual(updated.result.tags, ['咖啡']);
    const reinforced = result.accepted.find((row) => row.index === 10);
    assert.equal(reinforced.result.mentionCount, 1);
    assert.equal(core.memory.get(pref.id).mentionCount, 1);
    assert.equal(core.memory.get(pref.id).lastConfirmedAt, clock.value, 'reinforce 续期');

    // 应用可重跑幂等：同一 run 内重复提交完全相同的 add → no-op accepted，同 id、不重复落库/审计。
    const entriesBeforeReplay = core.memory.entries({ status: 'all' }).length;
    const addAuditBefore = auditRows(home).filter((row) => row.op === 'add').length;
    const replay = await core.memoryApply.apply({
      day: DAY, runId: manifest.runId, batchId: 'replay-b1', ops: [ops[8]],
    });
    assert.equal(replay.accepted.length, 1);
    assert.equal(replay.accepted[0].idempotent, true);
    assert.equal(replay.accepted[0].result.id, added.result.id);
    assert.equal(core.memory.entries({ status: 'all' }).length, entriesBeforeReplay);
    assert.equal(auditRows(home).filter((row) => row.op === 'add').length, addAuditBefore);

    // 审计：accepted 带清单项引用；rejected 记 op=reject + 尝试的 op/原因/候选。
    const audit = auditRows(home);
    const updateAudit = audit.find((row) => row.op === 'update' && row.targetId === pref.id && row.applyOp === 'update');
    assert.ok(updateAudit);
    assert.deepEqual(updateAudit.manifestItemIds, ['topic:咖啡喜好']);
    assert.equal(updateAudit.batchId, 'b1');
    assert.equal(updateAudit.before.lastConfirmedAt, T0, '元数据更新不刷新 lastConfirmedAt');
    assert.equal(updateAudit.after.lastConfirmedAt, T0);
    const reinforceAudit = audit.find((row) => row.op === 'reinforce' && row.targetId === pref.id);
    assert.ok(reinforceAudit && reinforceAudit.after.lastConfirmedAt === clock.value);
    assert.deepEqual(reinforceAudit.manifestItemIds, ['topic:咖啡喜好']);
    const addAudit = audit.find((row) => row.op === 'add' && row.targetId === added.result.id);
    assert.ok(addAudit);
    assert.deepEqual(addAudit.manifestItemIds, ['msg:1']);
    const rejectAudits = audit.filter((row) => row.op === 'reject');
    assert.ok(rejectAudits.length >= 8);
    assert.ok(rejectAudits.some((row) => row.code === 'manifest-item-unknown' && row.manifestItemIds.includes('msg:999')));
    assert.ok(rejectAudits.some((row) => row.code === 'relation-required' && row.actor === 'consolidator' && row.applyDay === DAY));

    // 未修正的 rejected 落 pending；目标后来被接受的 rejected（idx3）视为已修正。
    const pending = core.memoryApply.pending(DAY);
    assert.ok(pending.some((row) => row.code === 'relation-required' && row.attemptedOp.text === '主人不喜欢喝咖啡'));
    assert.ok(!pending.some((row) => row.code === 'manifest-target-mismatch'), '同一目标的后续成功操作应消除已修正拒绝');
    assert.ok(pending.every((row) => row.reason && row.suggestion && Array.isArray(row.candidates)));

    // 修正后重交：同一 add（同清单项+同正文）补上 relation 后被接受，pending 中对应拒绝消失。
    const beforePending = pending.length;
    const retry = await core.memoryApply.apply({
      day: DAY,
      runId: manifest.runId,
      batchId: 'b2',
      ops: [{
        op: 'add', manifestItemId: 'msg:1', text: '主人不喜欢喝咖啡', tier: 'active', kind: 'preference',
        halfLifeDays: 30, topicCategory: 'preference', topic: '咖啡态度',
        sourceRefs: [{ day: DAY, seq: 1 }], reason: '新增不同事实',
        relation: { candidateId: pref.id, type: 'neutral', reason: '与喜好条目是不同事实' },
      }],
    });
    assert.equal(retry.accepted.length, 1);
    const afterPending = core.memoryApply.pending(DAY);
    assert.equal(afterPending.length, beforePending - 1);
    assert.ok(!afterPending.some((row) => row.code === 'relation-required'));
    const final = core.memoryApply.finalize({ day: DAY });
    assert.equal(final.pending, afterPending.length);
    assert.deepEqual(pendingRows(home), afterPending);
  });

  await test('待裁清单固化：修正前持久化、修正后消除、再次拒绝仍进清单', async () => {
    const home = tempHome();
    const clock = { value: T0 };
    writeInput(home, [{ seq: 1, role: 'user', text: '今天聊了咖啡。' }]);
    const core = makeCore(home, clock);
    const pref = await core.memory.add({
      text: '主人喜欢咖啡', tier: 'active', kind: 'preference', halfLifeDays: 30,
      topicCategory: 'preference', topic: '咖啡喜好', sourceRefs: SRC,
    });
    const manifest = await core.memoryManifest.generate({ day: DAY, sourceHash: 'h-pending' });
    core.memoryApply.begin({ day: DAY, runId: manifest.runId });
    const bad = await core.memoryApply.apply({
      day: DAY, runId: manifest.runId, ops: [{
        op: 'update', id: pref.id, manifestItemId: 'topic:咖啡喜好',
        text: '主人更喜欢咖啡', sourceRefs: REVIEW, reason: '改写缺半衰期',
      }],
    });
    assert.equal(bad.rejected.length, 1);
    assert.equal(bad.rejected[0].code, 'half-life-required');
    const firstPending = pendingRows(home);
    assert.equal(firstPending.length, 1);
    assert.equal(firstPending[0].op, 'update');
    assert.equal(firstPending[0].attemptedOp.text, '主人更喜欢咖啡');
    assert.equal(firstPending[0].reason, '改写正文必须带 halfLifeDays（正整数或 -1，无默认档）');
    assert.ok(Array.isArray(firstPending[0].candidates));
    assert.ok(firstPending[0].suggestion);
    const finalized = core.memoryApply.finalize({ day: DAY });
    assert.equal(finalized.pending, 1);
    assert.equal(pendingRows(home).length, 1);

    // 修正后重交：同目标成功更新，消除待裁。
    const fixed = await core.memoryApply.apply({
      day: DAY, runId: manifest.runId, batchId: 'fix', ops: [{
        op: 'update', id: pref.id, manifestItemId: 'topic:咖啡喜好',
        text: '主人更喜欢咖啡', halfLifeDays: 30, sourceRefs: REVIEW, reason: '改写补半衰期',
      }],
    });
    assert.equal(fixed.accepted.length, 1);
    assert.equal(core.memoryApply.pending(DAY).length, 0);
    assert.equal(pendingRows(home).length, 0);
    assert.equal(fs.readFileSync(path.join(home, 'state', 'memory-runs', `${DAY}.pending.jsonl`), 'utf8'), '');

    // 新的未修正拒绝再次进待裁，finalize 固化。
    const bad2 = await core.memoryApply.apply({
      day: DAY, runId: manifest.runId, ops: [{
        op: 'dormant', id: pref.id, manifestItemId: 'topic:咖啡喜好',
        sourceRefs: REVIEW, reason: '复审转休眠',
      }],
    });
    // dormant 本身合法；这里用非法 review 决策制造新的未修正拒绝。
    assert.equal(bad2.accepted.length, 1);
    const bad3 = await core.memoryApply.apply({
      day: DAY, runId: manifest.runId, ops: [{
        op: 'review', id: pref.id, manifestItemId: 'msg:1', decision: 'whatever',
        sourceRefs: REVIEW, reason: '非法判定',
      }],
    });
    assert.equal(bad3.rejected[0].code, 'manifest-target-mismatch');
    core.memoryApply.finalize({ day: DAY });
    const finalPending = pendingRows(home);
    assert.equal(finalPending.length, 1);
    assert.equal(finalPending[0].code, 'manifest-target-mismatch');
    assert.equal(finalPending[0].runId, manifest.runId);
  });

  await test('回执：manifest-target-mismatch 指向应引用清单项；找不到包含项保持原提示；pending 保留字段', async () => {
    const home = tempHome();
    const clock = { value: T0 };
    writeInput(home, [{ seq: 1, role: 'user', text: '今天聊了咖啡，也聊了摸鱼头的表情语义。' }]);
    const core = makeCore(home, clock);
    await core.memory.add({
      text: '主人喜欢咖啡', tier: 'active', kind: 'preference', halfLifeDays: 30,
      topicCategory: 'preference', topic: '咖啡喜好', sourceRefs: SRC,
    });
    const sticker = await core.memory.add({
      text: '摸鱼头的表情语义', tier: 'knowledge', kind: 'sticker', halfLifeDays: 30,
      topicCategory: 'other', sourceRefs: SRC,
    });
    const manifest = await core.memoryManifest.generate({ day: DAY, sourceHash: 'h-receipt-hints' });
    core.memoryApply.begin({ day: DAY, runId: manifest.runId });
    const expectedStickerRefs = manifest.items
      .filter((item) => (item.entryIds || []).includes(sticker.id))
      .map((item) => item.id);
    assert.ok(expectedStickerRefs.includes(`related:${sticker.id}`), '回执应能指向含该非 topic 旧条的 related 项');
    assert.ok(expectedStickerRefs.every((id) => id !== 'msg:1'));

    const wrongRef = await core.memoryApply.apply({
      day: DAY, runId: manifest.runId, batchId: 'wrong-ref', ops: [
        {
          op: 'update', id: sticker.id, manifestItemId: 'msg:1', text: '摸鱼头的表情语义（新）',
          halfLifeDays: 30, sourceRefs: REVIEW, reason: '误引新消息项',
        },
        {
          op: 'update', id: 'mem_not_in_manifest_anywhere', manifestItemId: 'msg:1',
          text: '不存在于清单的旧条', halfLifeDays: 30, sourceRefs: REVIEW, reason: '没有包含项',
        },
      ],
    });
    assert.equal(wrongRef.rejected.length, 2, JSON.stringify(wrongRef));
    const [stickerReject, missingReject] = wrongRef.rejected;
    assert.equal(stickerReject.code, 'manifest-target-mismatch');
    assert.ok(stickerReject.suggestion.includes(`应引用：${expectedStickerRefs.join('、')}`), stickerReject.suggestion);
    assert.deepEqual(stickerReject.suggestedManifestItemIds, expectedStickerRefs);
    assert.equal(missingReject.code, 'manifest-target-mismatch');
    assert.ok(!missingReject.suggestion.includes('应引用：'), '无包含项时保持原提示，不编造应引用项');
    assert.equal('suggestedManifestItemIds' in missingReject, false);

    const finalized = core.memoryApply.finalize({ day: DAY });
    assert.equal(finalized.pending, 2);
    const pending = pendingRows(home);
    const pendingSticker = pending.find((row) => row.attemptedOp?.id === sticker.id);
    const pendingMissing = pending.find((row) => row.attemptedOp?.id === 'mem_not_in_manifest_anywhere');
    assert.ok(pendingSticker && pendingMissing);
    assert.ok(pendingSticker.suggestion.includes(`应引用：${expectedStickerRefs.join('、')}`));
    assert.deepEqual(pendingSticker.suggestedManifestItemIds, expectedStickerRefs);
    assert.ok(!pendingMissing.suggestion.includes('应引用：'));
    assert.equal('suggestedManifestItemIds' in pendingMissing, false);

    // 按回执改正 manifestItemId 后重交 → accepted，同目标拒绝从待裁消除。
    const fixed = await core.memoryApply.apply({
      day: DAY, runId: manifest.runId, batchId: 'fixed-ref', ops: [{
        op: 'update', id: sticker.id, manifestItemId: `related:${sticker.id}`,
        text: '摸鱼头的表情语义（新）', halfLifeDays: 30, sourceRefs: REVIEW, reason: '按回执改引正确清单项',
      }],
    });
    assert.equal(fixed.accepted.length, 1, JSON.stringify(fixed.rejected));
    assert.equal(core.memoryApply.pending(DAY).length, 1, '已修正的拒绝应消除，仅留无包含项的那条');
  });

  await test('apply_ops：merge / dormant / archived / activate / renew，正文与旧版处置正确', async () => {
    const home = tempHome();
    const clock = { value: T0 };
    writeInput(home, [{ seq: 1, role: 'user', text: '今天聊了项目技术栈。' }]);
    const core = makeCore(home, clock);
    const a = await core.memory.add({
      text: '项目使用 Vue 做前端', tier: 'active', kind: 'fact', halfLifeDays: 30,
      topicCategory: 'preference', topic: '主题甲', sourceRefs: SRC,
    });
    const b = await core.memory.add({
      text: '项目改用 React 做前端', tier: 'active', kind: 'fact', halfLifeDays: 30,
      topicCategory: 'preference', topic: '主题乙', sourceRefs: SRC,
      relation: { candidateId: a.id, type: 'neutral', reason: '不同版本' },
    });
    const c = await core.memory.add({
      text: '周末想去电影院看新片', tier: 'active', kind: 'fact', halfLifeDays: 30,
      topicCategory: 'preference', topic: '休眠目标', sourceRefs: SRC,
    });
    const d = await core.memory.add({
      text: '旧的项目地址已经不用了', tier: 'active', kind: 'fact', halfLifeDays: 30,
      topicCategory: 'preference', topic: '归档目标', sourceRefs: SRC,
    });
    const e = await core.memory.add({
      text: '晚上吃面不放香菜', tier: 'active', kind: 'fact', halfLifeDays: 30,
      topicCategory: 'preference', topic: '续期目标', sourceRefs: SRC,
    });
    const manifest = await core.memoryManifest.generate({ day: DAY, sourceHash: 'h-ops' });
    core.memoryApply.begin({ day: DAY, runId: manifest.runId });
    clock.value += 10 * DAY_MS;

    const merged = await core.memoryApply.apply({
      day: DAY, runId: manifest.runId, ops: [{
        op: 'merge', id: a.id, ids: [b.id], manifestItemIds: ['topic:主题甲', 'topic:主题乙'],
        text: '项目前后端技术栈统一', halfLifeDays: 60, topicCategory: 'preference', topic: '项目技术栈',
        sourceRefs: REVIEW, reason: '合并两版旧事实',
      }],
    });
    assert.equal(merged.accepted.length, 1, JSON.stringify(merged.rejected));
    const afterMerge = core.memory.get(a.id);
    const oldB = core.memory.get(b.id);
    assert.equal(afterMerge.text, '项目前后端技术栈统一');
    assert.equal(afterMerge.halfLifeDays, 60);
    assert.equal(afterMerge.topic, '项目技术栈');
    assert.equal(afterMerge.lastConfirmedAt, clock.value, '合并改写正文刷新 lastConfirmedAt');
    assert.equal(oldB.status, 'superseded');
    assert.equal(oldB.supersededBy, a.id);
    const mergeAudit = auditRows(home).find((row) => row.op === 'merge' && row.targetId === b.id);
    assert.ok(mergeAudit && mergeAudit.mergedInto === a.id);
    assert.deepEqual(mergeAudit.manifestItemIds, ['topic:主题甲', 'topic:主题乙']);

    const statusResult = await core.memoryApply.apply({
      day: DAY, runId: manifest.runId, ops: [
        { op: 'dormant', id: c.id, manifestItemId: 'topic:休眠目标', sourceRefs: REVIEW, reason: '复审后过期' },
        { op: 'archived', id: d.id, manifestItemId: 'topic:归档目标', sourceRefs: REVIEW, reason: '不再需要' },
        { op: 'review', id: e.id, decision: 'renew', manifestItemId: 'topic:续期目标', sourceRefs: REVIEW, reason: '复审确认仍有效' },
        { op: 'activate', id: c.id, manifestItemId: 'topic:休眠目标', sourceRefs: REVIEW, reason: '复审恢复 active' },
      ],
    });
    assert.equal(statusResult.accepted.length, 4, JSON.stringify(statusResult.rejected));
    assert.equal(core.memory.get(c.id).status, 'active');
    assert.equal(core.memory.get(d.id).status, 'archived');
    assert.equal(core.memory.get(e.id).status, 'active');
    assert.equal(core.memory.get(e.id).lastConfirmedAt, clock.value, 'renew 刷新 lastConfirmedAt');
    const renewAudit = auditRows(home).find((row) => row.op === 'renew' && row.targetId === e.id);
    assert.ok(renewAudit && renewAudit.manifestItemIds.includes('topic:续期目标'));
    const statusAudit = auditRows(home).find((row) => row.op === 'update' && row.targetId === d.id && row.after?.status === 'archived');
    assert.ok(statusAudit && statusAudit.manifestItemIds.includes('topic:归档目标'));
  });

  await test('apply_ops 配额：同批先减后增；core 软删不占额度且可恢复；active/knowledge 每天 5 条', async () => {
    // a) 同批先减后增
    {
      const home = tempHome();
      const clock = { value: T0 };
      writeInput(home, [{ seq: 1, role: 'user', text: '今天聊了配额。' }]);
      const core = makeCore(home, clock, { memory: { activeMaxEntries: 1, activeMaxChars: 10000, systemHalfLifeDays: 365 } });
      const a = await core.memory.add({
        text: '批次旧条目', tier: 'active', kind: 'fact', halfLifeDays: 30,
        topicCategory: 'preference', topic: '配额甲', sourceRefs: SRC,
      });
      const manifest = await core.memoryManifest.generate({ day: DAY, sourceHash: 'h-quota-batch' });
      core.memoryApply.begin({ day: DAY, runId: manifest.runId });
      const result = await core.memoryApply.apply({
        day: DAY, runId: manifest.runId, ops: [
          {
            op: 'add', manifestItemId: 'msg:1', text: '批次新条目', tier: 'active', kind: 'fact',
            halfLifeDays: 30, topicCategory: 'other', sourceRefs: [{ day: DAY, seq: 1 }], reason: '新增',
          },
          {
            op: 'delete', id: a.id, manifestItemId: 'topic:配额甲',
            sourceRefs: REVIEW, reason: '旧条不再需要',
          },
        ],
      });
      assert.equal(result.accepted.length, 2, JSON.stringify(result.rejected));
      assert.equal(result.accepted[0].op, 'add', 'accepted 结果按原始 index 返回');
      assert.equal(result.accepted[1].op, 'delete');
      assert.ok(core.memory.get(a.id).deletedAt > 0);
      assert.ok(core.memory.list({ status: 'active', limit: 10 }).some((row) => row.text === '批次新条目'));
    }

    // b) core 可软删且不占 active/knowledge 额度；active/knowledge 第 6 条拒绝；可恢复
    {
      const home = tempHome();
      const clock = { value: T0 };
      writeInput(home, [{ seq: 1, role: 'user', text: '今天聊了配额与核心。' }]);
      const core = makeCore(home, clock);
      const coreEntry = await core.memory.add({
        text: '身份：我是 OneFish', tier: 'core', kind: 'fact', halfLifeDays: -1,
        topicCategory: 'canon', topic: '身份', sourceRefs: SRC,
      });
      addRaw(home, core, Array.from({ length: 6 }, (_, index) => rawEntry(`mem_quota_${index + 1}`, {
        text: `配额条目${index + 1}`,
        topic: `配额${index + 1}`,
      })));
      const system = await core.memory.add({
        id: `worklog:${DAY}`, text: '系统条目只读', tier: 'active', kind: 'fact',
        sourceRefs: [{ day: DAY, kind: 'worklog' }],
        meta: { worklog: true, day: DAY, source: 'work-log' },
      }, { system: true, actor: 'system' });
      const manifest = await core.memoryManifest.generate({ day: DAY, sourceHash: 'h-quota-delete' });
      assert.ok(!manifest.items.some((item) => (item.entryIds || []).includes(system.id)));
      core.memoryApply.begin({ day: DAY, runId: manifest.runId });
      const ops = [
        ...Array.from({ length: 5 }, (_, index) => ({
          op: 'delete', id: `mem_quota_${index + 1}`, manifestItemId: `topic:配额${index + 1}`,
          sourceRefs: REVIEW, reason: '复审清理',
        })),
        { op: 'delete', id: coreEntry.id, manifestItemId: 'topic:身份', sourceRefs: REVIEW, reason: 'core 确已过时' },
        { op: 'delete', id: 'mem_quota_6', manifestItemId: 'topic:配额6', sourceRefs: REVIEW, reason: '第 6 条应被额度拒绝' },
      ];
      const result = await core.memoryApply.apply({ day: DAY, runId: manifest.runId, ops });
      assert.equal(result.accepted.length, 6, JSON.stringify(result.rejected));
      assert.equal(result.rejected.length, 1);
      assert.equal(result.rejected[0].code, 'delete-quota-exceeded');
      assert.equal(result.rejected[0].targetId, 'mem_quota_6');
      assert.ok(result.rejected[0].candidates.some((candidate) => candidate.id === 'mem_quota_6'));
      assert.ok(core.memory.get(coreEntry.id).deletedAt > 0, 'core 软删走 apply_ops，不再需主人逐条批准');
      assert.equal(core.memory.get(coreEntry.id).by, 'consolidator');
      assert.equal(core.memory.get('mem_quota_6').deletedAt, null);
      const deleteAudit = auditRows(home).find((row) => row.op === 'delete' && row.targetId === coreEntry.id);
      assert.ok(deleteAudit && deleteAudit.before && deleteAudit.after && deleteAudit.sourceRefs);
      assert.deepEqual(deleteAudit.manifestItemIds, ['topic:身份']);

      // 恢复 core 与一条 active：不占删除额度，走审计。
      const restored = await core.memoryApply.apply({
        day: DAY, runId: manifest.runId, ops: [
          { op: 'restore', id: coreEntry.id, manifestItemId: 'topic:身份', sourceRefs: REVIEW, reason: '误删恢复' },
          { op: 'restore', id: 'mem_quota_1', manifestItemId: 'topic:配额1', sourceRefs: REVIEW, reason: '恢复一条' },
          { op: 'delete', id: system.id, manifestItemId: 'topic:身份', sourceRefs: REVIEW, reason: '系统条目应只读' },
        ],
      });
      assert.equal(restored.accepted.length, 2, JSON.stringify(restored.rejected));
      assert.equal(restored.rejected.length, 1);
      assert.equal(core.memory.get(coreEntry.id).deletedAt, null);
      assert.equal(core.memory.get('mem_quota_1').deletedAt, null);
      assert.equal(core.memory.get(system.id).deletedAt, null);
      const rejectAudit = auditRows(home).find((row) => row.op === 'reject' && row.attempted?.id === system.id);
      assert.ok(rejectAudit, '拒绝写入应审计');

      // 幂等重放：之前成功过的 core 删除 op 再提交是 no-op，不会把已恢复的 core 再删掉。
      const replayDelete = await core.memoryApply.apply({
        day: DAY, runId: manifest.runId, batchId: 'replay-core-delete',
        ops: [{ op: 'delete', id: coreEntry.id, manifestItemId: 'topic:身份', sourceRefs: REVIEW, reason: 'core 确已过时' }],
      });
      assert.equal(replayDelete.accepted.length, 1);
      assert.equal(replayDelete.accepted[0].idempotent, true);
      assert.equal(core.memory.get(coreEntry.id).deletedAt, null, '重复提交同一已成功 delete 不应再删');
    }
  });

  await test('清单：逐条消息检索并集 + knowledge 弹性名额，related 仍受上限约束', async () => {
    const manifestDay = '2026-12-23';
    const fixedAt = new Date(2026, 11, 23, 12, 0, 0, 0).getTime();
    const mkRow = (id, text, extra = {}) => ({
      id, tier: 'active', status: 'active', kind: 'fact', topicCategory: 'other',
      topic: '', topicRole: '', text, tags: [], importance: 3, halfLifeDays: 30,
      lastConfirmedAt: fixedAt, updatedAt: fixedAt, reviewAt: '',
      ...extra,
    });
    const topicRow = mkRow('mem_topic_cafe', '主人喜欢咖啡', { topicCategory: 'preference', topic: '咖啡喜好', kind: 'preference' });
    const competitors = Array.from({ length: 24 }, (_, index) => mkRow(`mem_comp_${index}`, `竞争者条目${index}`, { topicCategory: 'event' }));
    const sticker = mkRow('mem_sticker_low', '表情语义：摸鱼头', {
      tier: 'knowledge', kind: 'sticker', topicCategory: 'other',
    });
    const rows = [topicRow, ...competitors, sticker];
    const messages = [
      { seq: 1, role: 'user', text: '今天聊了咖啡。' },
      { seq: 2, role: 'user', text: '没有，我在字面意思上的摸鱼' },
    ];
    const saved = { manifest: null };
    const runStore = {
      readManifest() { return saved.manifest; },
      writeManifest(day, manifest) { saved.manifest = manifest; },
      writePending() {},
      readPending() { return []; },
    };
    const findSimilarCalls = [];
    const memory = {
      entries() { return rows; },
      async findSimilar(text, { excludeIds = [] } = {}) {
        findSimilarCalls.push({ text, excludeIds });
        // 模拟 findSimilar 单次只回少量候选：
        // 整日 query 只命中 topic 段条目 + 高相似竞争者，绝不含 sticker；
        // 单条“摸鱼” query 才命中 sticker（低相似 knowledge/other 候选）。
        if (String(text).includes('摸鱼')) {
          return { degraded: false, candidates: [{ id: sticker.id, similarity: 0.6338, source: 'vector' }] };
        }
        if (String(text).includes('今天聊了咖啡') && !excludeIds.length) {
          return {
            degraded: false,
            candidates: [
              { id: topicRow.id, similarity: 0.93, source: 'vector' },
              ...competitors.slice(0, 8).map((row, index) => ({ id: row.id, similarity: 0.9 - index * 0.01, source: 'vector' })),
            ],
          };
        }
        return { degraded: false, candidates: [] };
      },
    };
    const service = createMemoryManifestService({
      memory,
      memoryDay: { all() { return messages; } },
      runStore,
      config: { memory: { manifestRelatedLimit: 8, manifestTopicLimit: 10, manifestDuplicateLimit: 20, reviewBatchLimit: 20 } },
      now: () => fixedAt,
    });
    const manifest = await service.generate({ day: manifestDay, sourceHash: 'h-fake-related' });
    const byId = new Map(manifest.items.map((item) => [item.id, item]));
    assert.ok(byId.get('topic:咖啡喜好')?.entryIds.includes(topicRow.id));
    const related = manifest.items.filter((item) => item.type === 'related');
    assert.equal(related.length, 8, 'related 仍受 manifestRelatedLimit 上限约束');
    assert.ok(
      related.some((item) => item.id === `related:${sticker.id}`),
      '整日 query 搜不到时，逐条消息 query 的并集 + knowledge 弹性名额应让低相似无 topic 旧条进入 related',
    );
    assert.ok(!related.some((item) => item.entryIds.includes(topicRow.id)), '已在 topic 段的条目不能在 related 重复占位');
    assert.ok(findSimilarCalls.some((call) => call.text === messages[1].text), '应按单条消息做相似检索');
  });

  await test('清单/检索 Unicode 截断：160、80 与 query 均按码点裁剪，不产生孤立代理', async () => {
    const manifestDay = '2026-12-23';
    const fixedAt = new Date(2026, 11, 23, 12, 0, 0, 0).getTime();
    const mkRow = (id, text, extra = {}) => ({
      id, tier: 'active', status: 'active', kind: 'fact', topicCategory: 'other',
      topic: '', topicRole: '', text, tags: [], importance: 3, halfLifeDays: 30,
      lastConfirmedAt: fixedAt, updatedAt: fixedAt, reviewAt: '',
      ...extra,
    });
    const topicText = `${'b'.repeat(159)}😀TAIL`;
    const msgText = `${'c'.repeat(79)}😀TAIL`;
    const queryText = `${'d'.repeat(599)}😀TAIL`;
    const topicRow = mkRow('mem_emoji160', topicText, {
      topicCategory: 'preference', topic: '表情', kind: 'preference',
    });
    const messages = [
      { seq: 1, role: 'user', text: msgText },
      { seq: 2, role: 'user', text: queryText },
    ];
    const seenQueries = [];
    const memory = {
      entries() { return [topicRow]; },
      async findSimilar(text) {
        seenQueries.push(String(text));
        return { degraded: false, candidates: [] };
      },
    };
    const runStore = {
      readManifest() { return null; },
      writeManifest() {},
      writePending() {},
      readPending() { return []; },
    };
    const service = createMemoryManifestService({
      memory,
      memoryDay: { all() { return messages; } },
      runStore,
      config: { memory: { manifestRelatedLimit: 30, manifestTopicLimit: 10, manifestDuplicateLimit: 20, reviewBatchLimit: 20 } },
      now: () => fixedAt,
    });
    const manifest = await service.generate({ day: manifestDay, sourceHash: 'h-unicode' });
    const topicItem = manifest.items.find((item) => item.type === 'topic');
    assert.equal(topicItem.entries[0].text, `${'b'.repeat(159)}😀…`);
    assert.equal(hasLoneSurrogate(topicItem.entries[0].text), false, '清单 compact text(160) 不能切出孤立代理');
    const msgItem = manifest.items.find((item) => item.id === 'msg:1');
    assert.equal(msgItem.text, `${'c'.repeat(79)}😀…`);
    assert.equal(hasLoneSurrogate(msgItem.text), false, '清单 msg text(80) 不能切出孤立代理');
    assert.ok(seenQueries.length >= 3, '整日 + 单条消息都应有相似检索 query');
    assert.ok(seenQueries.includes(`${'d'.repeat(599)}😀`), '单条 query 按 600 码点裁剪应保留完整 emoji');
    for (const query of seenQueries) {
      assert.equal(hasLoneSurrogate(query), false, '相似检索 query 不能含孤立代理');
      assert.equal(Buffer.from(query, 'utf8').toString('utf8'), query);
    }
    assert.equal(hasLoneSurrogate(JSON.stringify(manifest)), false, '整份清单 JSON 不应含孤立代理');
  });

  console.log(`✅ 记忆整理清单 + memory_apply_ops 测试通过（${passed} 项）`);
} finally {
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}
