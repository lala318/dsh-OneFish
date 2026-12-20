#!/usr/bin/env node
/**
 * ADR-0012 记忆召回重做回归：
 *   - 配置默认值 / 旧键弃用；
 *   - 整句社交硬跳过（机械断言）；
 *   - 共享候选引擎：boot / recall / write preflight；
 *   - memory_list 过滤、update / supersede 正文变更门禁与审计；
 *   - session-index 可见集 / 冷却 / recentUserTexts；
 *   - 600ms 硬超时 AbortSignal。
 *
 * 所有数据根都是临时目录；embedding 在本测试里走 hash 回退（按语义降级处理），
 * 语义通道路径另用假向量索引验证。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'onefish-recall-rework-'));
process.env.DSH_HOME = path.join(temp, 'dsh');
process.env.ONEFISH_CORE_HOME = '';
process.on('exit', () => {
  try { fs.rmSync(temp, { recursive: true, force: true }); } catch {}
});

const { createCore } = await import('../lib/core/index.js');
const { createMemoryStore } = await import('../lib/core/adapters/fs/memory-store.js');
const { createMemoryService } = await import('../lib/core/application/memory.js');
const { createRecallService } = await import('../lib/core/application/recall.js');
const { normalizeConfig, configDeprecationWarnings, DEFAULT_CONFIG } = await import('../lib/core/domain/config.js');
const { socialSentenceResult } = await import('../lib/core/domain/memory-retrieval.js');
const { composeRecallQuery } = await import('../lib/core/application/memory-retrieval.js');
const { FIXTURES, CASES, NOW, makeEntry, SHADOW_CASE_TEXTS, SHADOW_ENTRY_IDS, TURN89_ENTRY_IDS, TURN13_ENTRY_IDS, TURN18_ENTRY_IDS } = await import('./fixtures/recall-rework-cases.mjs');

const ROOT = path.resolve(import.meta.dirname, '..');

function deepMerge(base, patch) {
  const out = { ...(base && typeof base === 'object' && !Array.isArray(base) ? base : {}) };
  for (const [key, value] of Object.entries(patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {})) {
    out[key] = value && typeof value === 'object' && !Array.isArray(value) && out[key] && typeof out[key] === 'object' && !Array.isArray(out[key])
      ? deepMerge(out[key], value)
      : value;
  }
  return out;
}

function seedHome(entries, prefix = 'home') {
  const home = fs.mkdtempSync(path.join(temp, `${prefix}-`));
  const charDir = path.join(home, 'characters', 'char01');
  fs.mkdirSync(path.join(charDir, 'memory'), { recursive: true });
  fs.writeFileSync(path.join(home, 'characters', 'current.json'), JSON.stringify({ version: 1, id: 'char01', name: '回放角色', epoch: 1 }), 'utf8');
  fs.writeFileSync(path.join(charDir, 'character.json'), JSON.stringify({ name: '回放角色' }), 'utf8');
  fs.writeFileSync(path.join(charDir, 'persona.md'), '# 回放角色\n\n简洁。\n', 'utf8');
  fs.writeFileSync(path.join(charDir, 'memory', 'entries.jsonl'), entries.map((row) => JSON.stringify(row)).join('\n') + (entries.length ? '\n' : ''), 'utf8');
  fs.writeFileSync(path.join(charDir, 'memory', 'state.json'), JSON.stringify({ version: 1, lastConsolidatedDay: '', lastConsolidatedAt: 0, migratedAt: 0 }), 'utf8');
  return home;
}

function makeCore(entries, config = {}, prefix = 'core', now = () => NOW) {
  const home = seedHome(entries, prefix);
  const core = createCore({
    home,
    repoRoot: ROOT,
    now,
    config: deepMerge({
      autoConsolidate: false,
      consolidateOnBootstrap: false,
      workspacePath: home,
      workspaceTitle: 'onefish',
      embedding: {
        runtimeDir: path.join(home, 'no-runtime'),
        modelDir: path.join(home, 'no-model'),
      },
    }, config),
  });
  return { home, core };
}

function fakeVector(cosById) {
  const rows = () => Object.entries(cosById).map(([id, cos]) => ({ id, cos, score: cos })).sort((a, b) => b.cos - a.cos);
  return {
    get modelName() { return 'bge-small-zh-v1.5'; },
    async resolveModelName() { return 'bge-small-zh-v1.5'; },
    async search(_query, { k = 8 } = {}) { return rows().slice(0, k); },
    async searchByCosine() { return rows(); },
    async ensure() { return {}; },
    async build() { return { total: 0, computed: 0, reused: 0 }; },
    stats() { return { model: 'bge-small-zh-v1.5' }; },
    invalidate() {},
  };
}

function makeService(entries, config, vectorFactory) {
  const seed = makeCore(entries, {}, 'service-seed');
  const store = createMemoryStore({ paths: seed.core.paths });
  return createMemoryService({
    store,
    persona: { current: () => ({ id: 'char01' }) },
    now: () => NOW,
    vectorFactory,
    config,
  });
}

test('坏例集覆盖 N1–N5 / P1–P5 / B1–B4 / W1–W8 且至少 60 条', () => {
  assert.ok(CASES.length >= 60, `坏例集至少 60 条，当前 ${CASES.length}`);
  const ids = new Set(CASES.map((row) => row.id));
  for (const id of ['N1', 'N2', 'N3', 'N4a', 'N4e', 'N4g', 'N5a', 'N5b', 'N6', 'N7', 'N8', 'N9', 'N10', 'N26', 'N27', 'N28', 'N29', 'N30', 'N31', 'N32', 'N33', 'N34', 'N35', 'N36', 'N37', 'N38', 'P1', 'P2a', 'P3', 'P4a', 'P5', 'B1', 'B2', 'B3', 'B4', 'W1', 'W2', 'W3-preflight', 'W4', 'W5a', 'W5b', 'W5c', 'W5d', 'W5e', 'W6a', 'W6b', 'W6c', 'W7a', 'W7b', 'W7c', 'W8a', 'W8b']) {
    assert.ok(ids.has(id), `坏例集缺少 ${id}`);
  }
  assert.equal(new Set(CASES.map((row) => row.id)).size, CASES.length, '坏例集 id 不重复');
  const byId = new Map(CASES.map((row) => [row.id, row]));
  assert.deepEqual(byId.get('N26')?.input, SHADOW_CASE_TEXTS.turn10, 'N26 来源 turn10 工作通知（脱敏等价）');
  assert.deepEqual(byId.get('N27')?.context, [SHADOW_CASE_TEXTS.turn9, SHADOW_CASE_TEXTS.turn10], 'N27 来源 turn11 及其真实前置 context');
  assert.deepEqual(byId.get('N28')?.context, [SHADOW_CASE_TEXTS.turn10, SHADOW_CASE_TEXTS.turn11], 'N28 来源 turn12');
  assert.deepEqual(byId.get('N29')?.context, [SHADOW_CASE_TEXTS.turn11, SHADOW_CASE_TEXTS.turn12], 'N29 来源 turn13');
  assert.deepEqual(byId.get('N30')?.context, [SHADOW_CASE_TEXTS.turn17, '👅👅'], 'N30 来源 turn20');
  assert.deepEqual(byId.get('N31')?.context, [SHADOW_CASE_TEXTS.turn38, SHADOW_CASE_TEXTS.turn39], 'N31 来源 turn40');
  assert.deepEqual(byId.get('N32')?.context, [SHADOW_CASE_TEXTS.turn39, SHADOW_CASE_TEXTS.turn40], 'N32 来源 turn41');
  assert.deepEqual(byId.get('N33')?.context, [SHADOW_CASE_TEXTS.turn40, SHADOW_CASE_TEXTS.turn41], 'N33 来源 turn42');
  assert.deepEqual(byId.get('N34')?.context, [SHADOW_CASE_TEXTS.turn41, SHADOW_CASE_TEXTS.turn42], 'N34 来源 turn43');
  assert.deepEqual(byId.get('N35')?.context, [SHADOW_CASE_TEXTS.newSessionTurn4, SHADOW_CASE_TEXTS.newSessionTurn5], 'N35 来源 turn8');
  assert.deepEqual(byId.get('N36')?.context, [SHADOW_CASE_TEXTS.newSessionTurn5, SHADOW_CASE_TEXTS.newSessionTurn8], 'N36 来源 turn9');
  assert.deepEqual(byId.get('N37')?.context, [SHADOW_CASE_TEXTS.newSessionTurn8, SHADOW_CASE_TEXTS.newSessionTurn9], 'N37 来源 turn13');
  assert.deepEqual(byId.get('N38')?.context, [SHADOW_CASE_TEXTS.newSessionTurn18Context14, SHADOW_CASE_TEXTS.newSessionTurn18Context15], 'N38 来源 turn18');
});

test('配置默认值与旧键弃用：新键生效、旧键不保留行为', () => {
  const defaults = normalizeConfig({});
  assert.equal(defaults.recall.mode, 'enforce');
  assert.equal(defaults.recall.minContentChars, 3);
  assert.equal(defaults.recall.maxItemChars, 1200);
  assert.equal(defaults.recall.lexicalMinScore, 0.55);
  assert.equal(defaults.recall.semanticMinCos, 0.72);
  assert.equal(defaults.recall.topicMatchMinSemantic, 0.67, '12-20 N35/N36 后 topic 阈值校准为 0.67');
  assert.equal(defaults.recall.semanticGuardMinAnchors, 2);
  assert.equal(defaults.recall.semanticGuardMinLexical, 0.15);
  assert.equal(defaults.recall.topicMatchTagMaxShare, 0.05);
  assert.equal(defaults.recall.worklogBoost, -0.05);
  assert.equal(defaults.bootMemory.maxItems, 22);
  assert.equal(defaults.bootMemory.maxChars, 2700);
  assert.equal(defaults.bootMemory.topicDedupe, true);
  assert.equal(defaults.writePreflight.limit, 20);
  assert.equal(defaults.writePreflight.maxChars, 12000);
  assert.equal(defaults.memory.retrieval.candidateK, 20);
  assert.equal(defaults.memory.writeGate.updateSupersede, 'enforce');
  assert.deepEqual(defaults.memory.similarity, { topK: 5, vectorMinCos: 0.62, lexicalMinScore: 0.5 });

  const raw = {
    recall: { minScore: 0.9, minRelevance: 0.2, minQueryChars: 5, mode: 'shadow' },
    bootMemory: { core: true, coreWarnChars: 100, activeMaxItems: 3, activeMaxChars: 4, dedupeAgainstCore: true, coreOverflow: 'x', maxItems: 9 },
    memory: { similarity: { lexicalMinScore: 0.5 } },
  };
  const normalized = normalizeConfig(raw);
  assert.equal(normalized.recall.mode, 'shadow');
  assert.equal(normalized.recall.minContentChars, 5, 'minQueryChars 作为兼容别名');
  assert.equal('minScore' in normalized.recall, false);
  assert.equal('minRelevance' in normalized.recall, false);
  assert.equal('minQueryChars' in normalized.recall, false);
  assert.equal(normalized.bootMemory.maxItems, 9);
  assert.equal(normalized.bootMemory.maxChars, 2700);
  for (const key of ['core', 'coreWarnChars', 'activeMaxItems', 'activeMaxChars', 'dedupeAgainstCore', 'coreOverflow']) {
    assert.equal(key in normalized.bootMemory, false, `旧 bootMemory.${key} 不应保留`);
  }
  assert.equal(normalized.memory.similarity.lexicalMinScore, 0.5, '写入 similarity 阈值不受召回配置影响');

  const warnings = configDeprecationWarnings(raw);
  assert.ok(warnings.some((line) => line.includes('recall.minScore')));
  assert.ok(warnings.some((line) => line.includes('recall.minRelevance')));
  assert.ok(warnings.some((line) => line.includes('recall.minQueryChars')));
  assert.ok(warnings.some((line) => line.includes('bootMemory.core')));
  assert.ok(warnings.some((line) => line.includes('bootMemory.activeMaxItems')));
  assert.deepEqual(configDeprecationWarnings({}), []);
});

test('整句社交硬跳过：N1/N4 机械断言（默认词表 + addressWords=鱼鱼）', () => {
  const options = {
    socialWords: DEFAULT_CONFIG.recall.socialWords,
    socialParticles: DEFAULT_CONFIG.recall.socialParticles,
    addressWords: ['鱼鱼'],
    socialMaxChars: 20,
  };
  for (const text of ['早上好呀鱼鱼👅', '哈哈哈', '在吗在吗', '好的好的', '嗯', '好的', '在吗', '早上好', '你好', '没问题', '哈哈']) {
    assert.equal(socialSentenceResult(text, options).remaining, '', `${text} 删除后应为空`);
    assert.equal(socialSentenceResult(text, options).skip, true, `${text} 应为整句社交句`);
  }
  const notSocial = socialSentenceResult('没问题，你先拿证据', options);
  assert.equal(notSocial.skip, false);
  assert.equal(notSocial.remaining, '你先拿证据');
  assert.equal(socialSentenceResult('早上好呀鱼鱼👅', { ...options, addressWords: [] }).skip, false, '称呼不在词表时不冒充社交句');
});

test('开机包：单池单块【长期记忆】、current/text 去重、预算整条取舍、fallback 与空池', async () => {
  const { core } = makeCore(FIXTURES.boot.entries, {});
  const detailed = core.bootPack.buildDetailed({ day: '2026-12-19' });
  const text = detailed.text;
  assert.equal(text.split(/\r?\n/).filter((line) => line.trim() === '【长期记忆】').length, 1);
  assert.doesNotMatch(text, /【核心记忆】|【主动记忆】/);
  assert.doesNotMatch(text, /\[(core|active)\]/);
  assert.match(text, /^- \[[a-z_]+\] /m);
  for (const id of ['mem_boot_core', 'mem_boot_pref', 'mem_boot_cur_new', 'mem_boot_scoped', 'mem_boot_dupe1', 'mem_boot_long', 'mem_boot_missing_half', 'mem_boot_notopic_a']) {
    assert.ok(detailed.memoryIds.includes(id), `应注入 ${id}`);
  }
  for (const id of ['mem_boot_cur_old', 'mem_boot_dupe2', 'mem_boot_notopic_b', 'worklog:2026-12-18', 'mem_boot_knowledge', 'mem_boot_dormant', 'mem_boot_superseded', 'mem_boot_legacy']) {
    assert.ok(!detailed.memoryIds.includes(id), `不应注入 ${id}`);
  }
  const droppedReasons = new Map(detailed.memoryDropped.map((row) => [row.id, row.reason]));
  assert.equal(droppedReasons.get('mem_boot_cur_old'), 'current-dedupe');
  assert.equal(droppedReasons.get('mem_boot_dupe2'), 'text-dedupe');
  assert.equal(droppedReasons.get('mem_boot_notopic_b'), 'text-dedupe');
  assert.ok(detailed.retentionFallbackIds?.includes('mem_boot_missing_half') || detailed.items.some((row) => row.id === 'mem_boot_missing_half' && row.retentionFallback === true));
  const longItem = detailed.items.find((row) => row.id === 'mem_boot_long');
  assert.ok(longItem && longItem.text.length > 160);
  assert.ok(text.includes(longItem.text.replace(/\s+/g, ' ').trim()), '长正文完整注入');
  assert.ok(detailed.memoryChars <= 2700);
  assert.ok(detailed.memoryIds.length <= 22);
  const blocks = core.memory.blocks();
  assert.deepEqual(Object.keys(blocks), ['memory']);
  assert.match(blocks.memory, /【长期记忆】/);

  // B2：第一条太长放不下，整条丢掉，第二条短条目仍被选中。
  const budget = makeCore(FIXTURES.bootBudget.entries, { bootMemory: { maxChars: 100 } });
  const budgetBuilt = budget.core.bootPack.buildDetailed({ day: '2026-12-19' });
  assert.ok(budgetBuilt.memoryIds.includes('mem_budget_small'));
  assert.ok(!budgetBuilt.memoryIds.includes('mem_budget_big'));
  assert.equal(budgetBuilt.memoryDropped.find((row) => row.id === 'mem_budget_big')?.reason, 'maxChars');
  assert.ok(!budgetBuilt.text.includes('长'.repeat(150)), '不切正文也不注入放不下的长条');

  // B4：没有可注入条目时不输出【长期记忆】标题行。
  const empty = makeCore(FIXTURES.empty.entries, {});
  const emptyBuilt = empty.core.bootPack.buildDetailed({ day: '2026-12-19' });
  assert.equal(emptyBuilt.memoryIds.length, 0);
  assert.equal(emptyBuilt.text.split(/\r?\n/).some((line) => line.trim() === '【长期记忆】'), false);

  // B12：30 条候选只取 22 条。
  const many = makeCore(FIXTURES.bootMany.entries, {});
  const manyBuilt = many.core.bootPack.buildDetailed({ day: '2026-12-19' });
  assert.equal(manyBuilt.memoryIds.length, 22);

  // 整包超 bootMaxChars：先从 memory 池按 standing 从低到高整条丢，仍超才走旧截断。
  const tight = makeCore(FIXTURES.boot.entries, { bootMaxChars: 1000 });
  const tightBuilt = tight.core.bootPack.buildDetailed({ day: '2026-12-19' });
  assert.ok(tightBuilt.text.length <= 1000);
  assert.ok(tightBuilt.memoryIds.length < detailed.memoryIds.length, '整包预算应先丢 memory 条目');
  assert.ok(tightBuilt.memoryDropped.some((row) => row.reason === 'bootMaxChars'));
});

test('每轮召回：负例硬跳过、正例词面降级召回、可见集/冷却、整条预算与 shadow/off', async () => {
  const config = deepMerge(FIXTURES.recall.config, {});
  const { core } = makeCore(FIXTURES.recall.entries, config);

  assert.equal(core.recall.skipReason('早上好呀鱼鱼👅'), 'social');
  assert.equal(core.recall.skipReason('嗯'), 'short');
  assert.match(core.recall.skipReason('【空闲】现在是 2026-11-19 22:50'), /^prefix:/);
  assert.equal(core.recall.skipReason('没问题，你先拿证据'), '');

  const n1 = await core.recall.build({ text: '早上好呀鱼鱼👅' });
  assert.equal(n1.reason, 'social');
  assert.equal(n1.text, '');
  const n2 = await core.recall.build({ text: '没问题，你先拿证据' });
  assert.equal(n2.text, '');
  const n3 = await core.recall.build({ text: '验收看了，展开讲讲记忆质量' });
  assert.ok(!n3.items.some((row) => ['mem_git_identity', 'mem_bs_confession', 'mem_irrelevant_core'].includes(row.id)));

  const p1 = await core.recall.build({ text: '考研数一 2027 还剩多少时间' });
  assert.ok(p1.items.some((row) => row.id === 'mem_exam'));
  assert.equal(p1.degraded, true, 'hash 回退按语义降级，词面仍工作');
  assert.match(p1.text, /【记忆召回】/);
  assert.match(p1.text, /^- \[[a-z_]+\] /m);
  assert.doesNotMatch(p1.text, /- \[(core|active|knowledge|dormant|superseded|archived)\] /);
  const p5 = await core.recall.build({ text: '长正文记忆测试' });
  assert.equal(p5.reason, 'ok');
  const longText = FIXTURES.recall.entries.find((row) => row.id === 'mem_long').text;
  assert.ok(p5.text.includes(longText), '长正文完整注入，不截断');
  assert.ok(p5.diagnostics.candidates.find((row) => row.id === 'mem_long')?.gateVia === 'lexical-only');

  // 可见集：开机包注入过的 id / 冷却名单中的 id 不再召回。
  const p2 = await core.recall.build({
    text: '你记得我答应过什么吗',
    context: ['我答应过你，重装系统前先告诉你一声'],
    visibleIds: ['mem_promise'],
  });
  assert.ok(!p2.items.some((row) => row.id === 'mem_promise'));
  const p11 = await core.recall.build({ text: '无糖乌龙茶', seen: ['mem_tea'] });
  assert.ok(!p11.items.some((row) => row.id === 'mem_tea'));

  // shadow：不注入但记录本来会选的 ids；off：禁用。
  const shadowCore = makeCore(FIXTURES.recall.entries, deepMerge(config, { recall: { mode: 'shadow' } }));
  const shadow = await shadowCore.core.recall.build({ text: '无糖乌龙茶' });
  assert.equal(shadow.text, '');
  assert.equal(shadow.shadow, true);
  assert.ok(shadow.items.some((row) => row.id === 'mem_tea'));
  assert.match(shadow.wouldText, /【记忆召回】/);
  const offCore = makeCore(FIXTURES.recall.entries, deepMerge(config, { recall: { mode: 'off' } }));
  const off = await offCore.core.recall.build({ text: '无糖乌龙茶' });
  assert.equal(off.reason, 'disabled');

  // 整条预算：首条超过 maxChars 但不超过 maxItemChars 时只注入它一条。
  const longEntry = {
    ...FIXTURES.recall.entries.find((row) => row.id === 'mem_long'),
    id: 'mem_solo', text: `超长单条：${'甲'.repeat(80)}`, importance: 5, halfLifeDays: 365, lastConfirmedAt: NOW - 1000, updatedAt: NOW - 1000,
  };
  const soloCore = makeCore([longEntry], { recall: { maxChars: 50, maxItemChars: 150, topK: 3 } });
  const solo = await soloCore.core.recall.build({ text: '超长单条' });
  assert.equal(solo.reason, 'ok');
  assert.equal(solo.items.length, 1);
  assert.equal(solo.items[0].id, 'mem_solo');
  assert.ok(solo.text.includes(longEntry.text), '单条完整注入');
  // 超过 maxItemChars：整条跳过，不切正文。
  const hugeEntry = { ...longEntry, id: 'mem_huge', text: `超长单条：${'甲'.repeat(200)}` };
  const hugeCore = makeCore([hugeEntry], { recall: { maxChars: 50, maxItemChars: 100, topK: 3 } });
  const huge = await hugeCore.core.recall.build({ text: '超长单条' });
  assert.equal(huge.text, '');
  assert.ok(huge.diagnostics.dropped.some((row) => row.id === 'mem_huge' && row.reason === 'maxItemChars'));
});

test('每轮召回：语义通道证据门（假向量索引）走 semantic / dual-channel', async () => {
  const entries = FIXTURES.recall.entries;
  const config = normalizeConfig({});
  const memory = makeService(entries, config, () => fakeVector({ mem_tea: 0.72 }));
  const recall = createRecallService({ memory, config });
  const semantic = await recall.build({ text: '无糖乌龙茶' });
  assert.equal(semantic.reason, 'ok');
  assert.ok(semantic.items.some((row) => row.id === 'mem_tea'));
  assert.equal(semantic.diagnostics.candidates.find((row) => row.id === 'mem_tea')?.gateVia, 'semantic');
  assert.equal(semantic.degraded, false);

  const dualMemory = makeService(entries, normalizeConfig({}), () => fakeVector({ mem_tea: 0.56 }));
  const dualRecall = createRecallService({ memory: dualMemory, config: normalizeConfig({}) });
  const dual = await dualRecall.build({ text: '无糖乌龙茶' });
  assert.ok(dual.items.some((row) => row.id === 'mem_tea'));
  assert.equal(dual.diagnostics.candidates.find((row) => row.id === 'mem_tea')?.gateVia, 'dual-channel');
});

test('注入前缀统一（A）与 query 截断（B）：通知硬跳过、context 保留最新', async () => {
  const config = normalizeConfig({});
  const opts = config.recall;
  // contextMaxChars 超长时保留尾部（最新），不保留最旧前缀。
  assert.equal(composeRecallQuery('当前', ['旧'.repeat(300), '新'.repeat(300)], opts), `当前\n${'新'.repeat(300)}`);
  // 注入消息先剔除，且不占用“最近 2 条”名额。
  const filtered = composeRecallQuery('当前', ['用户原话', SHADOW_CASE_TEXTS.turn10, '最新原话'], opts);
  assert.equal(filtered, '当前\n用户原话\n最新原话');
  assert.ok(!filtered.includes('【工作会话完成】'));
  // 当前消息很长：为最近上下文留尾部，不再出现 context 全没。
  const long = composeRecallQuery('甲'.repeat(1000), ['乙'.repeat(300)], opts);
  assert.equal(Array.from(long).length, 800);
  assert.ok(long.startsWith(`${'甲'.repeat(499)}\n`));
  assert.ok(long.endsWith('乙'.repeat(300)));
  // 当前消息能完整放下时优先保当前消息，context 取尾部。
  const mid = composeRecallQuery('甲'.repeat(700), ['乙'.repeat(300)], opts);
  assert.equal(Array.from(mid).length, 800);
  assert.ok(mid.startsWith('甲'.repeat(700)));
  assert.ok(mid.endsWith('乙'.repeat(99)));

  const { core } = makeCore(FIXTURES.recall.entries, {});
  for (const text of [
    SHADOW_CASE_TEXTS.turn10,
    '【当前时间】 2026-12-19 12:00',
    '【长期记忆】旧块',
    '【定时记事】提醒',
    '【记忆召回】旧内容',
    '【空闲】现在是 2026-12-19 17:40',
  ]) {
    assert.match(core.recall.skipReason(text), /^prefix:/, `注入消息应硬跳过：${text.slice(0, 20)}`);
  }
  assert.equal(core.recall.skipReason('普通用户消息'), '');
  const built = await core.recall.build({
    text: '普通用户消息',
    context: [SHADOW_CASE_TEXTS.turn9, SHADOW_CASE_TEXTS.turn10],
  });
  assert.ok(!built.diagnostics.query.includes('【工作会话完成】'), 'context 中的工作通知应被过滤');
  assert.ok(built.diagnostics.query.includes(SHADOW_CASE_TEXTS.turn9), '保留真实用户 context');
});

test('泛化 tag 过滤（D1）：低/中频保留、超频忽略、显式 topic 不受限', async () => {
  const entries = [
    makeEntry('mem_tag_low', '这是一条用于频率测试的普通正文', { tags: ['低频标签'] }),
    makeEntry('mem_tag_mid_1', '这是一条用于频率测试的普通正文', { tags: ['中频标签'] }),
    makeEntry('mem_tag_mid_2', '这是一条用于频率测试的普通正文', { tags: ['中频标签'] }),
    makeEntry('mem_tag_high_1', '这是一条用于频率测试的普通正文', { tags: ['高频标签'] }),
    makeEntry('mem_tag_high_2', '这是一条用于频率测试的普通正文', { tags: ['高频标签'] }),
    makeEntry('mem_tag_high_3', '这是一条用于频率测试的普通正文', { tags: ['高频标签'] }),
    makeEntry('mem_tag_owner_topic', '门外适合散步，窗外也有一些声响', { tags: ['主人'], topic: '主人', topicCategory: 'other' }),
    makeEntry('mem_tag_owner_1', '这是一条用于频率测试的普通正文', { tags: ['主人'] }),
    makeEntry('mem_tag_owner_2', '这是一条用于频率测试的普通正文', { tags: ['主人'] }),
    makeEntry('mem_tag_exam', '这是一条用于频率测试的普通正文', { tags: ['考研', '数一'] }),
  ];
  while (entries.length < 40) {
    entries.push(makeEntry(`mem_tag_fill_${entries.length}`, `填充条目 ${entries.length}`, {}));
  }
  // 活跃池 40 条：低频 1/40=2.5%，中频 2/40=5%（等于阈值不算超），高频 3/40=7.5%，主人 3/40=7.5%。
  // 语义统一给 0.68（> 当前 topic 阈值 0.67），仍低于纯语义门槛 0.72，确保 D1 只由 tag 门决定。
  const cos = {
    mem_tag_low: 0.68,
    mem_tag_mid_1: 0.68,
    mem_tag_high_1: 0.68,
    mem_tag_owner_topic: 0.7169,
    mem_tag_owner_1: 0.7169,
    mem_tag_owner_2: 0.6633,
    mem_tag_exam: 0.68,
  };
  const config = normalizeConfig({});
  const recall = createRecallService({
    memory: makeService(entries, config, () => fakeVector(cos)),
    config,
  });
  const dilution = '窗外下雨了今天的天气真不错适合散步';
  const low = await recall.build({ text: `低频标签 ${dilution}` });
  assert.ok(low.items.some((row) => row.id === 'mem_tag_low'), '2.5% 低频 tag 保留');
  assert.equal(low.diagnostics.candidates.find((row) => row.id === 'mem_tag_low')?.gateVia, 'topic');
  const mid = await recall.build({ text: `中频标签 ${dilution}` });
  assert.ok(mid.items.some((row) => row.id === 'mem_tag_mid_1'), '恰好 5% 中频 tag 保留');
  const high = await recall.build({ text: `高频标签 ${dilution}` });
  assert.ok(!high.items.some((row) => row.id === 'mem_tag_high_1'), '7.5% 高频 tag 被忽略');
  const owner = await recall.build({ text: `主人 ${dilution}` });
  assert.ok(owner.items.some((row) => row.id === 'mem_tag_owner_topic'), '显式 topic 仍可命中');
  assert.ok(!owner.items.some((row) => row.id === 'mem_tag_owner_1'), '0.7169 的泛化 tag 不再放行');
  assert.ok(!owner.items.some((row) => row.id === 'mem_tag_owner_2'), '0.6633 的泛化 tag 不再放行');
  const exam = await recall.build({ text: `考研数一 ${dilution}` });
  assert.ok(exam.items.some((row) => row.id === 'mem_tag_exam'), 'SP1 的低频 考研/数一 tag 仍通过');
  assert.equal(exam.diagnostics.candidates.find((row) => row.id === 'mem_tag_exam')?.gateVia, 'topic');

  // 参数可配：出现率上限放宽到 10% 后，7.5% 的 tag 重新参与 topicMatch。
  const relaxedConfig = normalizeConfig({ recall: { topicMatchTagMaxShare: 0.1 } });
  const relaxedRecall = createRecallService({
    memory: makeService(entries, relaxedConfig, () => fakeVector(cos)),
    config: relaxedConfig,
  });
  const highRelaxed = await relaxedRecall.build({ text: `高频标签 ${dilution}` });
  assert.ok(highRelaxed.items.some((row) => row.id === 'mem_tag_high_1'), 'maxShare 放宽后 tag 可用');
});

test('纯语义门护栏（D3）：0.7229 无证据被挡，0.7362/0.7906 有证据通过', async () => {
  const config = normalizeConfig({});
  const cos = { mem_irrelevant_core: 0.7229, mem_promise: 0.7362, mem_exam: 0.7906 };
  const recall = createRecallService({
    memory: makeService(FIXTURES.recall.entries, config, () => fakeVector(cos)),
    config,
  });

  const blocked = await recall.build({
    text: SHADOW_CASE_TEXTS.turn20,
    context: [SHADOW_CASE_TEXTS.turn17, '👅👅'],
  });
  const blockedCandidate = blocked.diagnostics.candidates.find((row) => row.id === 'mem_irrelevant_core');
  assert.ok(blockedCandidate, '0.7229 候选应进入候选池');
  assert.ok(blockedCandidate.semantic >= 0.72);
  assert.equal(blockedCandidate.gate, false, 'anchors<2 且 lexical<0.15 时纯语义门应拦截');
  assert.ok(!blocked.items.some((row) => row.id === 'mem_irrelevant_core'));

  const promise = await recall.build({
    text: '你记得我答应过什么吗',
    context: ['我答应过你，重装系统前先告诉你一声'],
  });
  const promiseCandidate = promise.diagnostics.candidates.find((row) => row.id === 'mem_promise');
  assert.ok(promiseCandidate && promiseCandidate.anchors >= 2 && promiseCandidate.lexical >= 0.15);
  assert.equal(promiseCandidate.gateVia, 'semantic', 'SP2 的 0.7362 仍通过');
  assert.ok(promise.items.some((row) => row.id === 'mem_promise'));

  const high = await recall.build({ text: '考研数一 2027 还剩多少时间' });
  assert.equal(high.diagnostics.candidates.find((row) => row.id === 'mem_exam')?.gateVia, 'semantic', '0.7906 有证据仍通过');
  assert.ok(high.items.some((row) => row.id === 'mem_exam'));

  // 护栏参数可配：都设为 0 时，0.7229 可以重新走语义门。
  const relaxedConfig = normalizeConfig({ recall: { semanticGuardMinAnchors: 0, semanticGuardMinLexical: 0 } });
  const relaxedRecall = createRecallService({
    memory: makeService(FIXTURES.recall.entries, relaxedConfig, () => fakeVector(cos)),
    config: relaxedConfig,
  });
  const relaxed = await relaxedRecall.build({
    text: SHADOW_CASE_TEXTS.turn20,
    context: [SHADOW_CASE_TEXTS.turn17, '👅👅'],
  });
  assert.ok(relaxed.items.some((row) => row.id === 'mem_irrelevant_core'));
});

test('topic 分支同口径护栏（N32–N34）：低证据 topic 被挡、context 残噪不再放行', async () => {
  const config = normalizeConfig({});
  const byId = new Map(CASES.map((row) => [row.id, row]));
  const entries = FIXTURES.shadow.entries;
  const recallFor = (id, cfg = config) => {
    const caseDef = byId.get(id);
    const recall = createRecallService({
      memory: makeService(entries, cfg, () => fakeVector(caseDef.vectorScores || {})),
      config: cfg,
    });
    return { caseDef, build: () => recall.build({
      text: caseDef.input,
      context: caseDef.context || [],
      visibleIds: caseDef.visibleIds || [],
      seen: caseDef.seen || [],
    }) };
  };

  const n31 = recallFor('N31').build();
  assert.equal((await n31).reason, 'no-hit', '已归档旧 QQ 卡不再进活跃池');
  const n32 = await recallFor('N32').build();
  assert.ok(!n32.items.some((row) => row.id === SHADOW_ENTRY_IDS.improveLoop));
  const n32Candidate = n32.diagnostics.candidates.find((row) => row.id === SHADOW_ENTRY_IDS.improveLoop);
  assert.ok(n32Candidate?.topicMatch);
  assert.equal(n32Candidate.gate, false);
  assert.ok(n32Candidate.anchors < 2 && n32Candidate.lexical < 0.15);

  const n33 = await recallFor('N33').build();
  assert.ok(!n33.items.some((row) => row.id === SHADOW_ENTRY_IDS.recallValidation));
  const n33Topic = n33.diagnostics.candidates.find((row) => row.id === SHADOW_ENTRY_IDS.recallValidation);
  assert.ok(n33Topic?.topicMatch);
  assert.equal(n33Topic.gate, false);

  const n34 = await recallFor('N34').build();
  assert.equal(n34.reason, 'no-hit');
  const n34Candidate = n34.diagnostics.candidates.find((row) => row.id === SHADOW_ENTRY_IDS.logIncident);
  assert.equal(n34Candidate?.topicMatch, false, 'context 中的 bug 不再作为 topicMatch 证据');
  assert.equal(n34Candidate?.gate, false);

  const relaxedConfig = normalizeConfig({ recall: { semanticGuardMinAnchors: 0, semanticGuardMinLexical: 0 } });
  const relaxed = await recallFor('N32', relaxedConfig).build();
  assert.ok(relaxed.items.some((row) => row.id === SHADOW_ENTRY_IDS.improveLoop), '护栏阈值归零时 topic 分支可关闭护栏');
});

test('12-20 turn 8/9 新坏例（N35/N36）：名字待定不选，token 保留，B站 / 工作记录 / git 教训不选', async () => {
  const config = normalizeConfig({});
  const byId = new Map(CASES.map((row) => [row.id, row]));
  const entries = FIXTURES.turn89.entries;
  const recallFor = (id, cfg = config) => {
    const caseDef = byId.get(id);
    const recall = createRecallService({
      memory: makeService(entries, cfg, () => fakeVector(caseDef.vectorScores || {})),
      config: cfg,
    });
    return recall.build({
      text: caseDef.input,
      context: caseDef.context || [],
      visibleIds: caseDef.visibleIds || [],
      seen: caseDef.seen || [],
    });
  };

  const n35 = await recallFor('N35');
  assert.equal(n35.reason, 'no-hit', 'turn8 名字待定噪声不应命中');
  const nameCandidate = n35.diagnostics.candidates.find((row) => row.id === TURN89_ENTRY_IDS.namePending);
  assert.ok(nameCandidate?.topicMatch);
  assert.equal(nameCandidate.gate, false);
  assert.ok(nameCandidate.anchors < 2 && nameCandidate.lexical < 0.15);

  const n36 = await recallFor('N36');
  assert.deepEqual(n36.items.map((row) => row.id), [TURN89_ENTRY_IDS.tokenAttitude], 'turn9 只保留 token 态度');
  for (const id of [TURN89_ENTRY_IDS.biliInventory, TURN89_ENTRY_IDS.workRecord, TURN89_ENTRY_IDS.gitLesson]) {
    assert.ok(!n36.items.some((row) => row.id === id), `${id} 不应保留`);
  }
  const tokenCandidate = n36.diagnostics.candidates.find((row) => row.id === TURN89_ENTRY_IDS.tokenAttitude);
  assert.equal(tokenCandidate?.gate, true);
  assert.equal(tokenCandidate?.gateVia, 'topic');
  const gitCandidate = n36.diagnostics.candidates.find((row) => row.id === TURN89_ENTRY_IDS.gitLesson);
  assert.ok(gitCandidate?.topicMatch);
  assert.equal(gitCandidate.gate, false);
  assert.ok(gitCandidate.semantic < config.recall.topicMatchMinSemantic, 'git 教训靠 0.67 阈值挡住');
  assert.ok(gitCandidate.anchors >= 2 || gitCandidate.lexical >= 0.15, 'git 教训在新阈值前走 topic 护栏可通过');
});

test('12-20 turn 13 新坏例（N37）：topicMatch 只认当前消息，context 里的 git 不再带入', async () => {
  const config = normalizeConfig({});
  const byId = new Map(CASES.map((row) => [row.id, row]));
  const entries = FIXTURES.turn13.entries;
  const recallFor = (id, cfg = config) => {
    const caseDef = byId.get(id);
    const recall = createRecallService({
      memory: makeService(entries, cfg, () => fakeVector(caseDef.vectorScores || {})),
      config: cfg,
    });
    return recall.build({
      text: caseDef.input,
      context: caseDef.context || [],
      visibleIds: caseDef.visibleIds || [],
      seen: caseDef.seen || [],
    });
  };

  const n37 = await recallFor('N37');
  assert.deepEqual(n37.items.map((row) => row.id), [TURN13_ENTRY_IDS.authReload], 'turn13 只保留重载授权记忆');
  const auth = n37.diagnostics.candidates.find((row) => row.id === TURN13_ENTRY_IDS.authReload);
  assert.equal(auth?.gateVia, 'semantic');
  assert.equal(auth?.topicMatch, false);
  assert.ok(auth.anchors >= 2);
  const git = n37.diagnostics.candidates.find((row) => row.id === TURN13_ENTRY_IDS.gitLesson);
  assert.ok(git, 'git 候选仍可进入候选集');
  assert.equal(git?.topicMatch, false, 'context 中的 git 不再作为 topicMatch 证据');
  assert.equal(git?.gate, false);
  assert.ok(git.semantic < config.recall.semanticMinCos);
  assert.ok(git.anchors >= 2);
});

test('12-20 turn 18 新坏例（N38）：semantic 护栏要求至少一个当前消息 anchor，纯 context 命中被挡', async () => {
  const config = normalizeConfig({});
  const byId = new Map(CASES.map((row) => [row.id, row]));
  const entries = FIXTURES.turn18.entries;
  const recallFor = (id, cfg = config) => {
    const caseDef = byId.get(id);
    const recall = createRecallService({
      memory: makeService(entries, cfg, () => fakeVector(caseDef.vectorScores || {})),
      config: cfg,
    });
    return recall.build({
      text: caseDef.input,
      context: caseDef.context || [],
      visibleIds: caseDef.visibleIds || [],
      seen: caseDef.seen || [],
    });
  };

  const n38 = await recallFor('N38');
  assert.equal(n38.reason, 'no-hit', '纯 context 的两条噪声在默认护栏下都不选');
  for (const id of [TURN18_ENTRY_IDS.biliFishLoop, TURN18_ENTRY_IDS.swearingPact]) {
    const candidate = n38.diagnostics.candidates.find((row) => row.id === id);
    assert.ok(candidate, `${id} 候选仍可进入候选集`);
    assert.ok(candidate.semantic >= config.recall.semanticMinCos, `${id} 语义分达到 0.72`);
    assert.ok(candidate.anchors >= config.recall.semanticGuardMinAnchors, `${id} 全量 anchors 由 context 凑够`);
    assert.equal(candidate.lexical < config.recall.semanticGuardMinLexical, true);
    assert.equal(candidate.currentAnchors, 0, `${id} 当前消息没有内容 anchor`);
    assert.equal(candidate.topicMatch, false);
    assert.equal(candidate.gate, false, `${id} 被 semantic 护栏挡下`);
  }

  const relaxedConfig = normalizeConfig({ recall: { semanticGuardMinAnchors: 0, semanticGuardMinLexical: 0 } });
  const relaxed = await recallFor('N38', relaxedConfig);
  assert.deepEqual(
    relaxed.items.map((row) => row.id).sort(),
    [TURN18_ENTRY_IDS.biliFishLoop, TURN18_ENTRY_IDS.swearingPact].sort(),
    'guard 全关时跳过 currentAnchors 要求',
  );
});

test('2026-12-19 shadow 五条真实场景的语义分固化成 fake-vector 回归', async () => {
  const entries = [
    makeEntry('mem_fake_mcp', '重载 日志 摘要 进程 记录', { tags: ['主人'] }),
    makeEntry('mem_fake_adr', '重载 日志 摘要 进程 记录', { tags: ['主人'] }),
    makeEntry('mem_fake_mcp2', '重载 日志 摘要 进程 记录', { tags: ['主人'] }),
    makeEntry('mem_fake_image', '形象第三版修改', { tags: ['主人'] }),
    makeEntry('mem_fake_core', '不许脑补，不清楚就说不清楚', { tier: 'core', importance: 5 }),
  ];
  while (entries.length < 20) {
    entries.push(makeEntry(`mem_fake_fill_${entries.length}`, `填充条目 ${entries.length}`, {}));
  }
  // 真实通知 context 下今日五条记录的高分；通知被过滤/无 context 时回到低分。
  const makeTodayVector = () => ({
    get modelName() { return 'bge-small-zh-v1.5'; },
    async resolveModelName() { return 'bge-small-zh-v1.5'; },
    async searchByCosine(query) {
      const notice = String(query || '').includes('【工作会话完成】');
      return [
        { id: 'mem_fake_mcp', cos: notice ? 0.7906 : 0.5194 },
        { id: 'mem_fake_adr', cos: notice ? 0.7986 : 0.2 },
        { id: 'mem_fake_mcp2', cos: notice ? 0.7915 : 0.2 },
        { id: 'mem_fake_image', cos: 0.6633 },
        { id: 'mem_fake_core', cos: 0.7229 },
      ].map((row) => ({ ...row, score: row.cos }));
    },
    async search() { return []; },
    async ensure() { return {}; },
    async build() { return { total: 0, computed: 0, reused: 0 }; },
    stats() { return { model: 'bge-small-zh-v1.5' }; },
    invalidate() {},
  });
  const config = normalizeConfig({});
  const memory = makeService(entries, config, () => makeTodayVector());
  const recall = createRecallService({ memory, config });

  // 若 A 没过滤通知，context 会让 mem_fake_adr/mcp2 变成 0.79+ 并通过语义门。
  const turn11 = await recall.build({
    text: SHADOW_CASE_TEXTS.turn11,
    context: [SHADOW_CASE_TEXTS.turn9, SHADOW_CASE_TEXTS.turn10],
  });
  assert.ok(turn11.items.every((row) => !String(row.id).startsWith('mem_fake_mcp')));
  const turn12 = await recall.build({
    text: SHADOW_CASE_TEXTS.turn12,
    context: [SHADOW_CASE_TEXTS.turn10, SHADOW_CASE_TEXTS.turn11],
  });
  assert.ok(turn12.items.every((row) => !['mem_fake_adr', 'mem_fake_mcp2'].includes(row.id)));

  // 0.6633 + 泛化 tag「主人」：D1 忽略 tag 后不能靠 topic 门。
  const turn13 = await recall.build({
    text: SHADOW_CASE_TEXTS.turn13,
    context: [SHADOW_CASE_TEXTS.turn11, SHADOW_CASE_TEXTS.turn12],
  });
  assert.ok(!turn13.items.some((row) => row.id === 'mem_fake_image'));

  // 0.7229 无 anchors/lexical 证据：D3 拦截。
  const turn20 = await recall.build({
    text: SHADOW_CASE_TEXTS.turn20,
    context: [SHADOW_CASE_TEXTS.turn17, '👅👅'],
  });
  const coreCandidate = turn20.diagnostics.candidates.find((row) => row.id === 'mem_fake_core');
  assert.ok(coreCandidate && coreCandidate.semantic >= 0.72);
  assert.equal(coreCandidate.gate, false);
  assert.ok(!turn20.items.some((row) => row.id === 'mem_fake_core'));
});

test('写前候选 preflight：topic 全貌、gate 同源、related、正文完整、只读与 memory_list 过滤', async () => {
  const { home, core } = makeCore(FIXTURES.write.entries, {});
  const beforeEntries = JSON.stringify(core.memory.entries({ status: 'all' }));
  const beforeAudit = core.memory.auditChanges().length;

  const w1 = await core.memory.preflight({
    op: 'add', draft: '第二版专属形象：深海蓝长发、鲸鱼发饰', topicCategory: 'canon', topic: '专属形象', kind: 'fact',
  });
  assert.deepEqual(w1.topic.current.map((row) => row.id), ['mem_w_image_cur']);
  assert.deepEqual(w1.topic.scoped.map((row) => row.id), ['mem_w_image_scoped']);
  assert.deepEqual(w1.topic.history.map((row) => row.id), ['mem_w_image_hist']);
  assert.equal(w1.topic.current[0].text, FIXTURES.write.entries.find((row) => row.id === 'mem_w_image_cur').text, '候选正文完整');
  assert.ok(w1.gate.every((row) => row.text.length > 0));
  assert.ok(w1.counts.gate + w1.counts.current + w1.counts.scoped + w1.counts.history + w1.counts.related === w1.counts.total);

  const w1b = await core.memory.preflight({
    op: 'update', targetId: 'mem_w_image_cur', draft: '第二版专属形象：深海蓝长发、鲸鱼发饰',
    topicCategory: 'canon', topic: '专属形象', kind: 'fact',
  });
  assert.ok(!w1b.gate.some((row) => row.id === 'mem_w_image_cur'), 'update 的 gate 排除 target');
  const w2 = await core.memory.preflight({
    op: 'add', draft: '主人不喜欢喝咖啡', topicCategory: 'preference', topic: '咖啡喜好', kind: 'preference',
  });
  const anywhere = [
    ...w2.gate, ...w2.related, ...w2.topic.current, ...w2.topic.scoped, ...w2.topic.history,
  ].map((row) => row.id);
  assert.ok(anywhere.includes('mem_w_like'), '极性反转草稿能看到旧条');

  // preflight 只读：不改条目、不写审计。
  assert.equal(JSON.stringify(core.memory.entries({ status: 'all' })), beforeEntries);
  assert.equal(core.memory.auditChanges().length, beforeAudit);

  // preflight 的 gate 与真实 add 门禁候选是同一集合（同阈值、同 computeCandidates）。
  const pre = await core.memory.preflight({
    op: 'add', draft: '主人非常喜欢喝咖啡，每天都要喝', topicCategory: 'preference', topic: '咖啡态度新', kind: 'preference',
  });
  const rejected = await core.memory.add({
    text: '主人非常喜欢喝咖啡，每天都要喝', tier: 'active', halfLifeDays: 30,
    topicCategory: 'preference', topic: '咖啡态度新', sourceRefs: [{ day: '2026-12-19', kind: 'manual' }],
  }).catch((error) => error);
  assert.equal(rejected.code, 'relation-required');
  assert.deepEqual(
    (rejected.candidates || []).map((row) => row.id),
    pre.gate.map((row) => row.id),
    'preflight gate 与 add 拒绝候选同源',
  );

  // memory_list 过滤：默认 active+dormant；显式 status 才能看 superseded/archived/all。
  const defaults = core.memory.list({ limit: 100 });
  assert.ok(defaults.some((row) => row.id === 'mem_w_like'));
  assert.ok(defaults.some((row) => row.id === 'mem_w_dormant'));
  assert.ok(!defaults.some((row) => row.id === 'mem_w_history'));
  assert.ok(!defaults.some((row) => row.id === 'mem_w_archived'));
  const all = core.memory.list({ status: 'all', limit: 100 });
  assert.ok(all.some((row) => row.id === 'mem_w_history'));
  const topicDefault = core.memory.list({ topic: '咖啡喜好', limit: 100 }).map((row) => row.id);
  assert.deepEqual(topicDefault.sort(), ['mem_w_like', 'mem_w_scoped'].sort());
  const topicAll = core.memory.list({ topic: ' 咖啡喜好 ', status: 'all', limit: 100 }).map((row) => row.id);
  assert.ok(topicAll.includes('mem_w_history'));
  const category = core.memory.list({ topicCategory: 'canon', status: 'all', limit: 100 }).map((row) => row.id);
  assert.ok(category.includes('mem_w_image_hist') && !category.includes('mem_w_like'));
  const byIds = core.memory.list({ ids: ['mem_w_like', 'mem_w_history'], status: 'all', limit: 100 }).map((row) => row.id);
  assert.deepEqual(byIds.sort(), ['mem_w_history', 'mem_w_like']);
  assert.ok(core.memory.list({ ids: ['mem_w_history'], limit: 100 }).length === 0, '默认状态口径不变');

  // writePreflight.enabled=false → 停用。
  const disabled = makeCore(FIXTURES.write.entries, { writePreflight: { enabled: false } });
  const off = await disabled.core.memory.preflight({ op: 'add', draft: 'x', topicCategory: 'other' });
  assert.equal(off.disabled, true);
  assert.equal(off.degradeReason, 'disabled');
});

test('update / supersede 正文变更相似门禁：强/弱路径、target 排除、元数据不触发、shadow / off / 迁移 / 系统豁免', async () => {
  const newText = '主人不喜欢喝咖啡了';
  const basePatch = {
    text: newText, halfLifeDays: 30,
    sourceRefs: [{ day: '2026-12-19', kind: 'manual' }], reason: '改口',
  };
  const scratch = (config = {}) => makeCore(FIXTURES.write.entries, config).core;

  // W5a：缺 relation → 拒绝并带候选（排除 target）。
  let core = scratch();
  let error = await core.memory.update('mem_w_like', basePatch).catch((e) => e);
  assert.equal(error.code, 'relation-required');
  assert.ok(error.candidates.some((row) => row.id === 'mem_w_like_other'));
  assert.ok(!error.candidates.some((row) => row.id === 'mem_w_like'));

  // W5b：neutral + reason 通过。
  core = scratch();
  const passed = await core.memory.update('mem_w_like', {
    ...basePatch,
    relation: { candidateId: 'mem_w_like_other', type: 'neutral', reason: '不同范围' },
  });
  assert.equal(passed.text, newText);
  const updateAudit = core.memory.auditChanges().filter((row) => row.op === 'update' && row.targetId === 'mem_w_like').at(-1);
  assert.equal(updateAudit.similarityGate, 'checked');
  assert.ok(updateAudit.candidates.some((row) => row.id === 'mem_w_like_other'));
  assert.equal(updateAudit.relations[0].type, 'neutral');

  // W5c：entailment → 拒绝并提示 reinforce / merge。
  core = scratch();
  error = await core.memory.update('mem_w_like', {
    ...basePatch,
    relation: { candidateId: 'mem_w_like_other', type: 'entailment', reason: '重复' },
  }).catch((e) => e);
  assert.equal(error.code, 'relation-entailment');

  // W5d：只改元数据不触发相似检查，审计显式 skipped:metadata-only。
  core = scratch();
  const meta = await core.memory.update('mem_w_like', {
    tags: ['只改标签'], sourceRefs: [{ day: '2026-12-19', kind: 'manual' }], reason: '元数据',
  });
  assert.deepEqual(meta.tags, ['只改标签']);
  const metaAudit = core.memory.auditChanges().filter((row) => row.op === 'update' && row.targetId === 'mem_w_like').at(-1);
  assert.equal(metaAudit.similarityGate, 'skipped:metadata-only');
  assert.equal(metaAudit.candidates.length, 0);

  // W5e：shadow 不拒绝，但审计标记本来会拒绝。
  core = scratch({ memory: { writeGate: { updateSupersede: 'shadow' } } });
  const shadowed = await core.memory.update('mem_w_like', basePatch);
  assert.equal(shadowed.text, newText);
  const shadowAudit = core.memory.auditChanges().filter((row) => row.op === 'update' && row.targetId === 'mem_w_like').at(-1);
  assert.equal(shadowAudit.similarityGate, 'shadow-would-reject');
  assert.ok(shadowAudit.wouldReject?.code === 'relation-required');

  // off：只关闭新增门禁。
  core = scratch({ memory: { writeGate: { updateSupersede: 'off' } } });
  const off = await core.memory.update('mem_w_like', basePatch);
  assert.equal(off.text, newText);
  assert.equal(core.memory.auditChanges().filter((row) => row.op === 'update' && row.targetId === 'mem_w_like').at(-1).similarityGate, 'skipped:disabled');

  // W6a：supersede 正文变更拒绝；候选不含 target、旧 target 与 superseded 历史。
  core = scratch();
  const supPatch = {
    text: '主人不喜欢喝咖啡了', halfLifeDays: 30, topicCategory: 'preference', topic: '咖啡喜好',
    sourceRefs: [{ day: '2026-12-19', kind: 'manual' }], reason: '改口',
  };
  error = await core.memory.supersede('mem_w_like', supPatch).catch((e) => e);
  assert.equal(error.code, 'relation-required');
  assert.ok(error.candidates.some((row) => row.id === 'mem_w_like_other'));
  assert.ok(!error.candidates.some((row) => ['mem_w_like', 'mem_w_history'].includes(row.id)));

  // W6b：supersede neutral + reason 通过；旧 target 转 superseded；审计含候选/关系。
  core = scratch();
  const sup = await core.memory.supersede('mem_w_like', {
    ...supPatch,
    relation: { candidateId: 'mem_w_like_other', type: 'neutral', reason: '不同范围' },
  });
  assert.equal(sup.old.status, 'superseded');
  assert.equal(sup.replacement.status, 'active');
  const supAudit = core.memory.auditChanges().filter((row) => row.op === 'supersede' && row.role === 'new').at(-1);
  assert.ok(supAudit.candidates.some((row) => row.id === 'mem_w_like_other'));
  assert.ok(!supAudit.candidates.some((row) => ['mem_w_like', 'mem_w_history'].includes(row.id)));
  assert.equal(supAudit.relations[0].type, 'neutral');

  // W6c：supersede entailment → 拒绝。
  core = scratch();
  error = await core.memory.supersede('mem_w_like', {
    ...supPatch,
    relation: { candidateId: 'mem_w_like_other', type: 'entailment', reason: '重复' },
  }).catch((e) => e);
  assert.equal(error.code, 'relation-entailment');

  // W7a：迁移模式豁免。
  core = scratch();
  const migrated = await core.memory.update('mem_w_like', {
    text: '迁移回填正文', halfLifeDays: 30,
    sourceRefs: [{ day: '2026-12-19', kind: 'migration' }], reason: '迁移',
  }, { migration: true });
  assert.equal(migrated.text, '迁移回填正文');
  assert.equal(core.memory.auditChanges().filter((row) => row.op === 'update' && row.targetId === 'mem_w_like').at(-1).similarityGate, 'skipped:migration');

  // W7b：可信系统写入豁免（worklog 系统条目）。
  core = scratch();
  await core.memory.add({
    id: 'worklog:2026-12-19', text: '工作日志测试原文', tier: 'active', kind: 'fact',
    topicCategory: 'other', sourceDays: ['2026-12-19'], sourceRefs: [{ day: '2026-12-19', kind: 'worklog' }],
    meta: { worklog: true, day: '2026-12-19', source: 'work-log' },
  }, { system: true, actor: 'system' });
  const sysUpdated = await core.memory.update('worklog:2026-12-19', {
    text: '系统改写工作日志', halfLifeDays: 365,
    sourceRefs: [{ day: '2026-12-19', kind: 'system' }], reason: '系统',
  }, { system: true });
  assert.equal(sysUpdated.text, '系统改写工作日志');
  assert.equal(core.memory.auditChanges().filter((row) => row.op === 'update' && row.targetId === 'worklog:2026-12-19').at(-1).similarityGate, 'skipped:system');

  // W7c：普通写入自填系统标记不能冒用豁免。
  core = scratch();
  error = await core.memory.update('mem_w_like', {
    ...basePatch, meta: { systemEntry: true, system: true },
  }).catch((e) => e);
  assert.equal(error.code, 'relation-required');
});

test('memory_apply_ops：update 正文变更带 relation 通过，不带则 rejected 可在同 turn 修正', async () => {
  const day = '2026-12-19';
  const runId = 'run-w8';
  const setup = () => {
    const { home, core } = makeCore(FIXTURES.write.entries, {});
    const runsDir = path.join(home, 'state', 'memory-runs');
    fs.mkdirSync(runsDir, { recursive: true });
    fs.writeFileSync(path.join(runsDir, `${day}.input.jsonl`), `${JSON.stringify({ day, seq: 1, role: 'user', text: '今天聊了咖啡。' })}\n`, 'utf8');
    fs.writeFileSync(path.join(runsDir, `${day}.manifest.json`), JSON.stringify({
      day, runId, sourceHash: 'h-w8', generatedAt: NOW, messageSeqs: [1],
      items: [{ id: 'msg:1', type: 'new-message', seq: 1, role: 'user', text: '今天聊了咖啡。', entryIds: ['mem_w_like'] }],
    }, null, 2), 'utf8');
    core.memoryApply.begin({ day, runId });
    return core;
  };
  const op = (extra = {}) => ({
    op: 'update', id: 'mem_w_like', manifestItemId: 'msg:1', reason: '整理更新',
    text: '主人不喜欢喝咖啡了', halfLifeDays: 30, sourceRefs: [{ day, seq: 1 }],
    ...extra,
  });

  let core = setup();
  const accepted = await core.memoryApply.apply({ day, runId, ops: [op({ relation: { candidateId: 'mem_w_like_other', type: 'neutral', reason: '不同范围' } })] });
  assert.equal(accepted.accepted.length, 1);
  assert.equal(core.memory.get('mem_w_like').text, '主人不喜欢喝咖啡了');

  core = setup();
  const rejected = await core.memoryApply.apply({ day, runId, ops: [op()] });
  assert.equal(rejected.rejected.length, 1);
  assert.equal(rejected.rejected[0].code, 'relation-required');
  assert.ok(rejected.rejected[0].candidates.some((row) => row.id === 'mem_w_like_other'));
  const retried = await core.memoryApply.apply({
    day, runId, batchId: 'retry',
    ops: [op({ relation: { candidateId: 'mem_w_like_other', type: 'neutral', reason: '不同范围' } })],
  });
  assert.equal(retried.accepted.length, 1);
  assert.ok(!core.memoryApply.pending(day).some((row) => row.code === 'relation-required'), '修正后 pending 消除');
});

test('会话状态：bootPackMemoryIds / recallHistory / 12 轮冷却 / recentUserTexts 只存用户原话', async () => {
  const makeAdapter = () => ({
    async ensureWorkspace({ path: workspacePath, title }) {
      return { workspaceId: 'workspace-onefish', workspaceTitle: title, workspacePath };
    },
    async createDaily({ preset, day }) {
      return { sessionId: 'session-rework-1', preset: preset || 'onefish-core', day, workspaceAttached: true, workspaceAttachError: '' };
    },
    async injectContext() { return { seq: 1 }; },
    async history() { return []; },
    async archive() {},
  });
  const home = seedHome([], 'session');
  const core = createCore({
    home,
    repoRoot: ROOT,
    sessionAdapter: makeAdapter(),
    now: () => NOW,
    config: {
      autoConsolidate: false, consolidateOnBootstrap: false, rolloverHour: 4,
      workspacePath: home, workspaceTitle: 'onefish',
      bootMemory: { maxItems: 1 },
      embedding: { runtimeDir: path.join(home, 'no-rt'), modelDir: path.join(home, 'no-model') },
    },
  });
  const bootVisible = await core.memory.add({
    text: '身份：我是测试角色', tier: 'core', kind: 'fact', halfLifeDays: -1,
    topicCategory: 'other', sourceRefs: [{ day: '2026-12-18', kind: 'manual' }],
  });
  const lower = await core.memory.add({
    text: '主人 2027 年 12 月参加考研数一', tier: 'active', kind: 'fact', halfLifeDays: 30,
    topicCategory: 'other', sourceRefs: [{ day: '2026-12-18', kind: 'manual' }],
  });
  const entry = await core.session.ensureToday();
  const sessionId = entry.sessionId;
  const first = await core.session.prepareContext({
    sessionId, turn: 1, step: 1, userText: '2027 年 12 月考研', hasUserMessage: true,
  });
  assert.deepEqual(first.parts.map((part) => part.kind), ['boot', 'time']);
  let current = core.session.current();
  assert.deepEqual(current.bootPackMemoryIds, [bootVisible.id], '开机包只注入 maxItems=1 的最高 standing 条目');
  assert.ok(Array.isArray(current.bootPackMemoryDropped) && current.bootPackMemoryDropped.some((row) => row.id === lower.id));
  core.session.confirmBootPack({ sessionId, chars: first.parts[0].text.length });

  const second = await core.session.prepareContext({
    sessionId, turn: 2, step: 1, userText: '2027 年 12 月考研数一', hasUserMessage: true,
  });
  assert.ok(second.parts.some((part) => part.kind === 'recall'));
  current = core.session.current();
  assert.equal(current.lastRecallTurn, 2);
  assert.equal(current.lastRecallDecision, 'ok');
  assert.equal(current.recallHistory.at(-1).turn, 2);
  assert.ok(current.recallHistory.at(-1).ids.includes(lower.id));
  assert.equal(Object.hasOwn(current.recallHistory.at(-1), 'text'), false, 'recallHistory 不存消息原文');
  assert.deepEqual(current.recentUserTexts, ['2027 年 12 月考研', '2027 年 12 月考研数一']);
  assert.equal(JSON.stringify(current).includes('2027 年 12 月考研'), true, 'recentUserTexts 是本地上下文状态');

  // 同一 id 冷却 12 轮：turn 3 不再召回。
  const third = await core.session.prepareContext({
    sessionId, turn: 3, step: 1, userText: '2027 年 12 月考研数一', hasUserMessage: true,
  });
  assert.equal(third.parts.some((part) => part.kind === 'recall'), false);
  assert.ok(['no-hit', 'degraded'].includes(core.session.current().lastRecallDecision));
  // 12 轮冷却边界：turn 2 召回，turn 14 仍在冷却；turn 15 解禁。
  const at14 = await core.session.prepareContext({
    sessionId, turn: 14, step: 1, userText: '2027 年 12 月考研数一', hasUserMessage: true,
  });
  assert.equal(at14.parts.some((part) => part.kind === 'recall'), false);
  const at15 = await core.session.prepareContext({
    sessionId, turn: 15, step: 1, userText: '2027 年 12 月考研数一', hasUserMessage: true,
  });
  assert.ok(at15.parts.some((part) => part.kind === 'recall'), '冷却期满后允许再次召回');

  // recentUserTexts 最多 2 条、每条 300 字；开机包注入前缀不写入用户原话。
  const longUser = '长'.repeat(400);
  await core.session.prepareContext({ sessionId, turn: 16, step: 1, userText: longUser, hasUserMessage: true });
  current = core.session.current();
  assert.equal(current.recentUserTexts.length, 2);
  assert.ok(current.recentUserTexts.every((text) => Array.from(text).length <= 300));
  const ignored = await core.session.prepareContext({ sessionId, turn: 17, step: 1, userText: '【记忆召回】不应进原话', hasUserMessage: true });
  assert.ok(ignored);
  assert.ok(!core.session.current().recentUserTexts.includes('【记忆召回】不应进原话'));

  // 工作会话完成通知：硬跳过、不进 recentUserTexts（A 的 session 侧）。
  const recentBeforeWork = [...core.session.current().recentUserTexts];
  const workNotice = await core.session.prepareContext({
    sessionId, turn: 18, step: 1, userText: SHADOW_CASE_TEXTS.turn10, hasUserMessage: true,
  });
  assert.ok(workNotice);
  current = core.session.current();
  assert.deepEqual(current.recentUserTexts, recentBeforeWork, '工作通知不进入 recentUserTexts');
  assert.ok(!current.recentUserTexts.some((text) => text.startsWith('【工作会话完成】')));
  assert.match(String(current.recallHistory.at(-1)?.reason || ''), /^prefix:【工作会话完成】/);
});

test('超时：600ms 硬超时用 AbortSignal 取消，安静跳过并记 timeout', async () => {
  let aborted = false;
  const hangingMemory = {
    retrieve({ signal }) {
      return new Promise(() => {
        signal?.addEventListener('abort', () => { aborted = true; });
      });
    },
  };
  const config = normalizeConfig({ recall: { timeoutMs: 100 } });
  const recall = createRecallService({ memory: hangingMemory, config, logger: () => {} });
  const started = Date.now();
  const built = await recall.build({ text: '这条消息会超时' });
  const elapsed = Date.now() - started;
  assert.equal(built.reason, 'timeout');
  assert.equal(built.decision, 'timeout');
  assert.equal(built.text, '');
  assert.equal(aborted, true, '超时后必须 abort signal');
  assert.ok(elapsed < 1000, `应在超时附近返回（实际 ${elapsed}ms）`);
});

test('旧实现兼容：memory.blocks() 只有一个 memory 字段、旧配置加载告警一次', async () => {
  const { core } = makeCore([], {});
  assert.deepEqual(Object.keys(core.memory.blocks()), ['memory']);
  const warnings = [];
  const home = seedHome([], 'warn');
  createCore({
    home, repoRoot: ROOT, now: () => NOW,
    logger: (...args) => warnings.push(args.join(' ')),
    config: {
      autoConsolidate: false, consolidateOnBootstrap: false,
      recall: { minScore: 0.8, minRelevance: 0.2 },
      bootMemory: { core: true, activeMaxChars: 100 },
    },
  });
  assert.ok(warnings.some((line) => line.includes('recall.minScore')));
  assert.ok(warnings.some((line) => line.includes('bootMemory.core')));
  assert.ok(warnings.filter((line) => line.includes('recall.minScore')).length === 1, '告警只记一次');
});
