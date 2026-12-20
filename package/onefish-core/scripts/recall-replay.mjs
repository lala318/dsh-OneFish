#!/usr/bin/env node
/**
 * ADR-0012 离线回放：支持旧 / 新实现、合成坏例集与真实快照（只读复制）。
 *
 * 用法：
 *   node scripts/recall-replay.mjs --impl <onefish-core 目录> --suite synthetic --embedding hash
 *   node scripts/recall-replay.mjs --impl <onefish-core 目录> --suite snapshot --snapshot <冻结快照目录> --embedding real
 *   node scripts/recall-replay.mjs --impl ... --cases N1,P1,W5a --json out.json
 *
 * 快照副本只落在系统临时目录；脚本不会写回 --snapshot 源目录，也不会碰真实数据根。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { CASES, FIXTURES, NOW, makeEntry, SNAPSHOT_CASES } from '../test/fixtures/recall-rework-cases.mjs';

const DAY = 86400000;
const scriptDir = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

function fail(message) {
  console.error(`recall-replay: ${message}`);
  process.exit(2);
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) fail(`无法识别的参数：${arg}`);
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[key] = true;
    else { out[key] = next; i += 1; }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const implDir = path.resolve(args.impl || path.join(scriptDir, '..'));
const suite = args.suite || (args.snapshot ? 'snapshot' : 'synthetic');
const embeddingMode = args.embedding || (suite === 'snapshot' ? 'real' : 'hash');
const selected = args.cases ? new Set(String(args.cases).split(',').map((x) => x.trim()).filter(Boolean)) : null;
const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'onefish-adr0012-replay-'));
const dshHome = path.join(workRoot, 'dsh-home');
fs.mkdirSync(dshHome, { recursive: true });
if (embeddingMode === 'hash') process.env.DSH_HOME = dshHome;
process.env.ONEFISH_CORE_HOME = '';

function deepMerge(base, patch) {
  const out = { ...(base && typeof base === 'object' && !Array.isArray(base) ? base : {}) };
  for (const [key, value] of Object.entries(patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {})) {
    out[key] = value && typeof value === 'object' && !Array.isArray(value) && out[key] && typeof out[key] === 'object' && !Array.isArray(out[key])
      ? deepMerge(out[key], value)
      : value;
  }
  return out;
}

function normalizeWs(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

function cleanHome(prefix) {
  const home = fs.mkdtempSync(path.join(workRoot, `${prefix}-`));
  return home;
}

function seedCharacter(home, entries, { nowMs = NOW, characterId = 'char01' } = {}) {
  const charDir = path.join(home, 'characters', characterId);
  fs.mkdirSync(path.join(charDir, 'memory'), { recursive: true });
  fs.writeFileSync(path.join(home, 'characters', 'current.json'), JSON.stringify({ version: 1, id: characterId, name: '回放角色', epoch: 1 }), 'utf8');
  fs.writeFileSync(path.join(charDir, 'character.json'), JSON.stringify({ name: '回放角色' }), 'utf8');
  fs.writeFileSync(path.join(charDir, 'persona.md'), '# 回放角色\n\n简洁。\n', 'utf8');
  const lines = entries.map((row) => JSON.stringify(row)).join('\n');
  fs.writeFileSync(path.join(charDir, 'memory', 'entries.jsonl'), lines ? `${lines}\n` : '', 'utf8');
  fs.writeFileSync(path.join(charDir, 'memory', 'state.json'), JSON.stringify({ version: 1, lastConsolidatedDay: '', lastConsolidatedAt: 0, migratedAt: 0 }), 'utf8');
  return charDir;
}

function baseConfig(fixtureConfig, caseConfig) {
  return deepMerge(deepMerge({}, fixtureConfig || {}), caseConfig || {});
}

let createCore = null;
let createMemoryStore = null;
let createMemoryService = null;
let createRecallService = null;

async function loadImpl() {
  const mod = (rel) => import(pathToFileURL(path.join(implDir, rel)).href);
  const core = await mod('lib/core/index.js');
  createCore = core.createCore;
  const storeMod = await mod('lib/core/adapters/fs/memory-store.js');
  createMemoryStore = storeMod.createMemoryStore;
  const memoryMod = await mod('lib/core/application/memory.js');
  createMemoryService = memoryMod.createMemoryService;
  const recallMod = await mod('lib/core/application/recall.js');
  createRecallService = recallMod.createRecallService;
}

function syntheticConfigFor(fixture, caseDef) {
  const merged = baseConfig(fixture.config, caseDef.config);
  return deepMerge({
    autoConsolidate: false,
    consolidateOnBootstrap: false,
    embedding: {
      runtimeDir: path.join(workRoot, 'no-runtime'),
      modelDir: path.join(workRoot, 'no-model'),
    },
  }, merged);
}

function entriesFor(fixture, caseDef) {
  const entries = [...(fixture.entries || [])];
  if (caseDef.fixtureEntry) entries.push(caseDef.fixtureEntry);
  return entries;
}

function itemIdsOf(result) {
  return Array.isArray(result?.items) ? result.items.map((row) => String(row.id)) : [];
}

function summarizeRecall(result) {
  const items = Array.isArray(result?.items) ? result.items : [];
  const wouldItems = Array.isArray(result?.wouldItems) ? result.wouldItems : [];
  return {
    injected: Boolean(result?.text),
    text: String(result?.text || ''),
    wouldText: result?.wouldText ? String(result.wouldText) : '',
    itemIds: items.map((row) => String(row.id)),
    itemTexts: Object.fromEntries(items.map((row) => [String(row.id), String(row.text ?? '')])),
    wouldItemIds: wouldItems.map((row) => String(row.id)),
    retentionFallbackIds: items.filter((row) => row?.retentionFallback === true).map((row) => String(row.id)),
    reason: String(result?.reason || ''),
    decision: String(result?.decision || result?.reason || ''),
    degraded: Boolean(result?.degraded ?? result?.diagnostics?.degraded),
    shadow: result?.shadow === true,
    source: String(result?.source || result?.diagnostics?.source || ''),
    diagnostics: result?.diagnostics || null,
  };
}

function summarizeBoot(detailed, fallbackText) {
  const text = String(detailed?.text ?? detailed ?? fallbackText ?? '');
  const memoryIds = Array.isArray(detailed?.memoryIds) ? detailed.memoryIds.map(String) : null;
  const items = Array.isArray(detailed?.items) ? detailed.items : [];
  return {
    text,
    memoryIds,
    memoryChars: typeof detailed?.memoryChars === 'number' ? detailed.memoryChars : null,
    memoryDropped: Array.isArray(detailed?.memoryDropped) ? detailed.memoryDropped : [],
    retentionFallbackIds: items.filter((row) => row?.retentionFallback === true).map((row) => String(row.id)),
    diagnostics: detailed?.diagnostics || null,
  };
}

async function runRecall(core, caseDef) {
  const result = await core.recall.build({
    text: caseDef.input,
    context: caseDef.context || [],
    visibleIds: caseDef.visibleIds || [],
    seen: caseDef.seen || [],
    turn: caseDef.turn ?? 2,
  });
  return { kind: 'recall', ...summarizeRecall(result) };
}

async function runBoot(core, caseDef) {
  const day = caseDef.day || '2026-12-19';
  if (typeof core.bootPack.buildDetailed === 'function') {
    const detailed = core.bootPack.buildDetailed({ day });
    return { kind: 'boot', ...summarizeBoot(detailed) };
  }
  const text = core.bootPack.build({ day });
  return { kind: 'boot', ...summarizeBoot(null, text) };
}

async function runPreflight(core, caseDef) {
  if (typeof core.memory?.preflight !== 'function') {
    return { kind: 'preflight', unsupported: true };
  }
  try {
    const result = await core.memory.preflight(caseDef.input || {});
    return { kind: 'preflight', result };
  } catch (error) {
    return { kind: 'preflight', error: String(error?.message ?? error), code: error?.code };
  }
}

function lastAuditFor(core, { op, targetIds = [], role = '' } = {}) {
  try {
    const rows = typeof core.memory.auditChanges === 'function' ? core.memory.auditChanges() : [];
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const row = rows[i];
      if (!row || (op && row.op !== op)) continue;
      if (role && row.role !== role) continue;
      if (targetIds.length && !targetIds.includes(String(row.targetId))) continue;
      return row;
    }
  } catch {}
  return null;
}

async function runAction(core, caseDef, { home } = {}) {
  const action = caseDef.action;
  const input = { ...(caseDef.input || {}) };
  const opts = { ...(caseDef.opts || {}) };
  const targetId = caseDef.targetId;
  if (action === 'update' || action === 'supersede') {
    try {
      const result = action === 'update'
        ? await core.memory.update(targetId, input, opts)
        : await core.memory.supersede(targetId, input, opts);
      const audit = action === 'supersede'
        ? lastAuditFor(core, { op: 'supersede', role: 'new' })
        : lastAuditFor(core, { op: 'update', targetIds: [String(result?.id ?? targetId)] });
      return {
        kind: 'action', action, accepted: true, result, audit,
        candidates: [], code: '', message: '',
      };
    } catch (error) {
      return {
        kind: 'action', action, accepted: false, code: String(error?.code || ''),
        message: String(error?.message ?? error),
        candidates: Array.isArray(error?.candidates) ? error.candidates : [],
        audit: lastAuditFor(core, { op: 'reject', targetIds: [String(targetId)] }),
      };
    }
  }
  if (action === 'applyOpsUpdate') {
    const day = caseDef.day || '2026-12-19';
    const runId = 'replay-run';
    const runsDir = path.join(home, 'state', 'memory-runs');
    fs.mkdirSync(runsDir, { recursive: true });
    fs.writeFileSync(path.join(runsDir, `${day}.input.jsonl`), `${JSON.stringify({ day, seq: 1, role: 'user', text: '今天聊了咖啡。' })}\n`, 'utf8');
    fs.writeFileSync(path.join(runsDir, `${day}.manifest.json`), JSON.stringify({
      day, runId, sourceHash: 'replay', generatedAt: NOW, messageSeqs: [1],
      items: [{
        id: 'msg:1', type: 'new-message', seq: 1, role: 'user', text: '今天聊了咖啡。', entryIds: [targetId],
      }],
    }, null, 2), 'utf8');
    try {
      core.memoryApply.begin({ day, runId });
      const result = await core.memoryApply.apply({
        day, runId, batchId: 'replay', ops: [{
          op: 'update', id: targetId, ...input,
        }],
      });
      const rejected = Array.isArray(result?.rejected) ? result.rejected[0] : null;
      const accepted = Array.isArray(result?.accepted) ? result.accepted[0] : null;
      return {
        kind: 'action', action, accepted: Boolean(accepted), rejected: Boolean(rejected),
        code: String(rejected?.code || ''),
        message: String(rejected?.reason || ''),
        candidates: Array.isArray(rejected?.candidates) ? rejected.candidates : [],
        result: accepted?.result || null,
        audit: lastAuditFor(core, { op: 'update', targetIds: [String(accepted?.result?.id ?? targetId)] }),
        raw: result,
      };
    } catch (error) {
      return { kind: 'action', action, accepted: false, code: String(error?.code || ''), message: String(error?.message ?? error), candidates: Array.isArray(error?.candidates) ? error.candidates : [], audit: null };
    }
  }
  return { kind: 'action', action, accepted: false, code: 'unsupported-action', message: `unknown action ${action}`, candidates: [], audit: null };
}

async function runDegradedCase(caseDef, fixture, mergedConfig, entries) {
  const home = cleanHome('degraded');
  const charDir = seedCharacter(home, entries);
  const seedCore = createCore({ home, repoRoot: implDir, now: () => NOW, config: mergedConfig });
  const store = createMemoryStore({ paths: seedCore.paths });
  const memory = createMemoryService({
    store,
    persona: { current: () => ({ id: 'char01' }) },
    now: () => NOW,
    vectorFactory: null,
    config: mergedConfig,
  });
  if (caseDef.purpose === 'preflight') {
    if (typeof memory.preflight !== 'function') return { kind: 'preflight', unsupported: true };
    const result = await memory.preflight(caseDef.input || {});
    return { kind: 'preflight', result, degradedService: true };
  }
  const recall = createRecallService({ memory, config: mergedConfig });
  const result = await recall.build({
    text: caseDef.input,
    context: caseDef.context || [],
    visibleIds: caseDef.visibleIds || [],
    seen: caseDef.seen || [],
    turn: caseDef.turn ?? 2,
  });
  return { kind: 'recall', ...summarizeRecall(result), degradedService: true, home, charDir };
}

function fakeVector(cosById) {
  const rows = () => Object.entries(cosById || {})
    .map(([id, cos]) => ({ id, cos: Number(cos), score: Number(cos) }))
    .filter((row) => Number.isFinite(row.cos))
    .sort((a, b) => b.cos - a.cos);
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

async function runVectorCase(caseDef, fixture, mergedConfig, entries) {
  const home = cleanHome('vector');
  seedCharacter(home, entries);
  const seedCore = createCore({ home, repoRoot: implDir, now: () => NOW, config: mergedConfig });
  const store = createMemoryStore({ paths: seedCore.paths });
  const memory = createMemoryService({
    store,
    persona: { current: () => ({ id: 'char01' }) },
    now: () => NOW,
    vectorFactory: () => fakeVector(caseDef.vectorScores),
    config: mergedConfig,
  });
  const recall = createRecallService({ memory, config: mergedConfig });
  const result = await recall.build({
    text: caseDef.input,
    context: caseDef.context || [],
    visibleIds: caseDef.visibleIds || [],
    seen: caseDef.seen || [],
    turn: caseDef.turn ?? 2,
  });
  return { kind: 'recall', ...summarizeRecall(result), vectorScores: caseDef.vectorScores || {} };
}

async function runSyntheticCase(caseDef) {
  const fixture = FIXTURES[caseDef.fixture] || { entries: [], config: {} };
  const mergedConfig = syntheticConfigFor(fixture, caseDef);
  const entries = entriesFor(fixture, caseDef);
  if (caseDef.vectorScores) return runVectorCase(caseDef, fixture, mergedConfig, entries);
  if (caseDef.degraded === true) return runDegradedCase(caseDef, fixture, mergedConfig, entries);

  const home = cleanHome('case');
  seedCharacter(home, entries);
  let core;
  try {
    core = createCore({ home, repoRoot: implDir, now: () => NOW, config: mergedConfig });
  } catch (error) {
    return { kind: 'error', error: String(error?.stack ?? error) };
  }
  try {
    if (caseDef.purpose === 'recall') return await runRecall(core, caseDef);
    if (caseDef.purpose === 'boot') return await runBoot(core, caseDef);
    if (caseDef.purpose === 'preflight') return await runPreflight(core, caseDef);
    if (caseDef.purpose === 'action') return await runAction(core, caseDef, { home });
    return { kind: 'error', error: `unknown purpose ${caseDef.purpose}` };
  } catch (error) {
    return { kind: 'error', error: String(error?.stack ?? error) };
  }
}

function copySnapshot(source) {
  const target = path.join(workRoot, 'snapshot-work');
  fs.cpSync(source, target, { recursive: true });
  return target;
}

async function runSnapshotCase(caseDef, snapshotWork, snapshotEntriesById) {
  const config = deepMerge({ autoConsolidate: false, consolidateOnBootstrap: false }, caseDef.config || {});
  const core = createCore({ home: snapshotWork, repoRoot: implDir, now: () => NOW, config });
  if (caseDef.purpose === 'recall') return await runRecall(core, caseDef);
  if (caseDef.purpose === 'boot') return await runBoot(core, caseDef);
  if (caseDef.purpose === 'preflight') return await runPreflight(core, caseDef);
  return { kind: 'error', error: `unknown purpose ${caseDef.purpose}` };
}

function loadSnapshotEntries(snapshotDir) {
  const target = path.join(snapshotDir, 'characters');
  const out = new Map();
  if (!fs.existsSync(target)) return out;
  for (const name of fs.readdirSync(target)) {
    const file = path.join(target, name, 'memory', 'entries.jsonl');
    if (!fs.existsSync(file)) continue;
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { const row = JSON.parse(line); if (row?.id) out.set(String(row.id), row); } catch {}
    }
  }
  return out;
}

function fixtureEntryIndex(suiteName, snapshotEntries) {
  const map = new Map(snapshotEntries || []);
  if (suiteName === 'synthetic') {
    for (const fixture of Object.values(FIXTURES)) {
      for (const row of fixture.entries || []) map.set(String(row.id), row);
    }
  }
  return map;
}

function fullTextFails(actual, expectedIds, entriesById, where) {
  const failures = [];
  const sources = actual.kind === 'recall'
    ? [{ prefix: 'item', texts: actual.itemTexts, ids: actual.itemIds }]
    : actual.kind === 'boot'
      ? [{ prefix: 'boot', text: actual.text, ids: actual.memoryIds || [] }]
      : [];
  for (const id of expectedIds || []) {
    const source = entriesById.get(String(id));
    if (!source) continue;
    const full = normalizeWs(source.text);
    if (actual.kind === 'boot') {
      if (!normalizeWs(actual.text).includes(full)) failures.push(`${where}: boot 缺少完整正文 ${id}`);
    } else if (actual.kind === 'recall') {
      if (!normalizeWs(actual.text).includes(full)) failures.push(`${where}: 召回缺少完整正文 ${id}`);
    }
  }
  return failures;
}

function evaluateCase(caseDef, actual, entriesById) {
  const expected = caseDef.expected || {};
  const failures = [];
  const unsupported = actual?.unsupported === true;
  if (actual?.kind === 'error') return { failures: [`执行出错：${actual.error}`] };

  if (unsupported) {
    if (Object.keys(expected).length) failures.push('实现不支持该工具 / 动作');
    return { failures };
  }

  const ids = actual.kind === 'recall'
    ? actual.itemIds
    : actual.kind === 'boot' && Array.isArray(actual.memoryIds) ? actual.memoryIds : null;
  const text = String(actual.text || '');
  const hasId = (id) => (ids ? ids.includes(String(id)) : normalizeWs(text).includes(normalizeWs(entriesById.get(String(id))?.text || '')));
  const excludesId = (id) => {
    if (ids) return !ids.includes(String(id));
    const full = normalizeWs(entriesById.get(String(id))?.text || '');
    return !full || !normalizeWs(text).includes(full);
  };

  if (expected.mustNotInject && actual.kind === 'recall' && actual.injected) failures.push('不应注入但注入了');
  if (expected.mustIncludeIds) for (const id of expected.mustIncludeIds) if (!hasId(id)) failures.push(`缺少应注入 ${id}`);
  if (expected.mustIncludeAnyOf) if (!expected.mustIncludeAnyOf.some((id) => hasId(id))) failures.push(`应命中任一：${expected.mustIncludeAnyOf.join('/')}`);
  if (expected.mustExcludeIds) for (const id of expected.mustExcludeIds) if (!excludesId(id)) failures.push(`不应注入 ${id}`);
  if (expected.mustBeFullText) {
    const expectedIds = expected.mustIncludeIds || actual.itemIds || actual.memoryIds || [];
    failures.push(...fullTextFails(actual, expectedIds, entriesById, caseDef.id));
    if (actual.kind === 'preflight' && actual.result) {
      const buckets = ['gate', 'related', ...Object.values(actual.result.topic || {}).filter(Array.isArray)];
      for (const list of buckets) {
        for (const item of list) {
          const source = entriesById.get(String(item.id));
          if (source && String(item.text ?? '') !== String(source.text ?? '')) failures.push(`preflight 候选正文不完整：${item.id}`);
        }
      }
    }
  }
  if (expected.socialSkip) {
    if (actual.kind === 'recall' && actual.decision !== 'social' && actual.reason !== 'social') failures.push(`应走整句社交硬跳过，实际 ${actual.decision || actual.reason}`);
  }
  if (expected.decision && actual.kind === 'recall' && actual.decision !== expected.decision) failures.push(`决策应为 ${expected.decision}，实际 ${actual.decision}`);
  if (expected.shadow && actual.kind === 'recall' && !actual.shadow) failures.push('应为 shadow 模式');
  if (expected.wouldIncludeIds) {
    const would = actual.wouldItemIds || actual.itemIds || [];
    for (const id of expected.wouldIncludeIds) if (!would.includes(String(id))) failures.push(`shadow 本应选中 ${id}`);
  }
  if (expected.retentionFallbackIds) {
    const fallback = actual.kind === 'recall' ? actual.retentionFallbackIds : (actual.retentionFallbackIds || []);
    for (const id of expected.retentionFallbackIds) if (!fallback.includes(String(id))) failures.push(`应标 retentionFallback：${id}`);
  }
  if (expected.mustIncludeIds && actual.kind === 'boot' && actual.retentionFallbackIds && expected.retentionFallbackIds) {
    // handled above
  }
  if (expected.maxItems !== undefined && actual.kind === 'boot' && Array.isArray(actual.memoryIds) && actual.memoryIds.length > expected.maxItems) {
    failures.push(`开机包条数 ${actual.memoryIds.length} > ${expected.maxItems}`);
  }
  if (expected.maxChars !== undefined && actual.kind === 'boot' && typeof actual.memoryChars === 'number' && actual.memoryChars > expected.maxChars) {
    failures.push(`开机包字数 ${actual.memoryChars} > ${expected.maxChars}`);
  }
  if (expected.expectedItemCount !== undefined && actual.kind === 'boot' && Array.isArray(actual.memoryIds) && actual.memoryIds.length !== expected.expectedItemCount) {
    failures.push(`开机包条数应为 ${expected.expectedItemCount}，实际 ${actual.memoryIds.length}`);
  }
  if (expected.singleBlock && actual.kind === 'boot') {
    const count = text.split(/\r?\n/).filter((line) => line.trim() === '【长期记忆】').length;
    if (count !== 1) failures.push(`【长期记忆】应恰好 1 块，实际 ${count}`);
  }
  if (expected.noOldBlocks && actual.kind === 'boot') {
    if (text.includes('【核心记忆】') || text.includes('【主动记忆】')) failures.push('仍出现旧【核心记忆】/【主动记忆】块');
  }
  if (expected.noMemoryBlock && actual.kind === 'boot'
    && text.split(/\r?\n/).some((line) => line.trim() === '【长期记忆】')) failures.push('无条目时不应输出【长期记忆】块');
  if (expected.noTierTag) {
    if (/\[(core|active)\]/.test(text)) failures.push('输出仍带 [core]/[active] tier 标注');
  }
  if (expected.formatKindLine) {
    const lines = text.split(/\r?\n/).filter((line) => line.startsWith('- '));
    if (!lines.length || !lines.every((line) => /^- \[[a-z_]+\] \S/.test(line))) failures.push('输出条目格式不是 - [kind] 完整正文');
  }
  if (expected.droppedReasons) {
    const dropped = actual.kind === 'boot' ? actual.memoryDropped : (actual.diagnostics?.dropped || []);
    for (const [id, reason] of Object.entries(expected.droppedReasons)) {
      const hit = (Array.isArray(dropped) ? dropped : []).find((row) => String(row?.id) === String(id));
      if (!hit) failures.push(`缺少 dropped 记录：${id}`);
      else if (reason && String(hit.reason || '') !== String(reason)) failures.push(`dropped ${id} 原因应为 ${reason}，实际 ${hit.reason}`);
    }
  }

  if (actual.kind === 'boot' && expected.mustBeFullText) {
    // fullTextFails 只检查 mustIncludeIds；这里把开机包里包含的 id 全部核一遍。
    const included = actual.memoryIds || [];
    failures.push(...fullTextFails(actual, included, entriesById, caseDef.id));
  }

  if (actual.kind === 'preflight') {
    const result = actual.result || {};
    if (expected.preflightTopic) {
      for (const key of ['current', 'scoped', 'history']) {
        const wanted = expected.preflightTopic[key] || [];
        const got = Array.isArray(result.topic?.[key]) ? result.topic[key].map((row) => String(row.id)) : [];
        for (const id of wanted) if (!got.includes(String(id))) failures.push(`preflight topic.${key} 缺少 ${id}（实际 ${got.join(',')}）`);
      }
    }
    if (expected.preflightGateIds) {
      const got = Array.isArray(result.gate) ? result.gate.map((row) => String(row.id)) : [];
      for (const id of expected.preflightGateIds) if (!got.includes(String(id))) failures.push(`preflight gate 缺少 ${id}（实际 ${got.join(',')}）`);
    }
    if (expected.gateExcludeIds) {
      const got = Array.isArray(result.gate) ? result.gate.map((row) => String(row.id)) : [];
      for (const id of expected.gateExcludeIds) if (got.includes(String(id))) failures.push(`preflight gate 不应包含 ${id}`);
    }
    if (expected.preflightAnywhereIds) {
      const bucketIds = [
        ...(Array.isArray(result.gate) ? result.gate : []),
        ...(Array.isArray(result.related) ? result.related : []),
        ...['current', 'scoped', 'history'].flatMap((key) => (Array.isArray(result.topic?.[key]) ? result.topic[key] : [])),
      ].map((row) => String(row.id));
      for (const id of expected.preflightAnywhereIds) if (!bucketIds.includes(String(id))) failures.push(`preflight 各桶都未包含 ${id}`);
    }
    if (expected.degraded !== undefined && Boolean(result.degraded) !== Boolean(expected.degraded)) {
      failures.push(`preflight degraded 应为 ${expected.degraded}，实际 ${result.degraded}`);
    }
    if (expected.mustBeFullText) {
      const buckets = [
        ...(Array.isArray(result.gate) ? result.gate : []),
        ...(Array.isArray(result.related) ? result.related : []),
        ...['current', 'scoped', 'history'].flatMap((key) => (Array.isArray(result.topic?.[key]) ? result.topic[key] : [])),
      ];
      for (const item of buckets) {
        const source = entriesById.get(String(item.id));
        if (source && String(item.text ?? '') !== String(source.text ?? '')) failures.push(`preflight 候选正文不完整：${item.id}`);
      }
    }
  }

  if (actual.kind === 'action') {
    if (expected.accepted === true && !actual.accepted) failures.push(`应接受，实际拒绝 ${actual.code}: ${actual.message}`);
    if (expected.accepted === false && actual.accepted) failures.push('应拒绝，实际接受');
    if (expected.rejectedCode && actual.accepted) failures.push(`应拒绝 ${expected.rejectedCode}，实际接受`);
    if (expected.rejectedCode && !actual.accepted && actual.code !== expected.rejectedCode) failures.push(`拒绝码应为 ${expected.rejectedCode}，实际 ${actual.code}`);
    const candidateIds = (actual.candidates || []).map((row) => String(row.id));
    if (expected.candidateIdsInclude) for (const id of expected.candidateIdsInclude) if (!candidateIds.includes(String(id))) failures.push(`拒绝候选缺少 ${id}（实际 ${candidateIds.join(',')}）`);
    if (expected.candidateIdsExclude) for (const id of expected.candidateIdsExclude) if (candidateIds.includes(String(id))) failures.push(`拒绝候选不应包含 ${id}`);
    const audit = actual.audit || {};
    if (expected.auditSimilarityGate && audit.similarityGate !== expected.auditSimilarityGate) failures.push(`审计 similarityGate 应为 ${expected.auditSimilarityGate}，实际 ${audit.similarityGate}`);
    if (expected.auditSimilarityShadowWouldReject && !(audit.similarityGate === 'shadow-would-reject' || audit.wouldReject || audit.similarityGateMode === 'shadow-would-reject')) failures.push('审计应标记 shadow 本应拒绝');
    if (expected.auditHasCandidates && !(Array.isArray(audit.candidates) && audit.candidates.length > 0)) failures.push('审计缺少 candidates');
    if (expected.auditCandidateIdsExclude) {
      const auditIds = (audit.candidates || []).map((row) => String(row.id));
      for (const id of expected.auditCandidateIdsExclude) if (auditIds.includes(String(id))) failures.push(`审计 candidates 不应包含 ${id}`);
    }
    if (expected.supersededId) {
      if (!actual.result?.old || actual.result.old.status !== 'superseded' || String(actual.result.old.id) !== String(expected.supersededId)) failures.push(`supersede 未把 ${expected.supersededId} 转 superseded`);
    }
  }
  return { failures };
}

function summarizeForReport(actual) {
  if (!actual) return null;
  if (actual.kind === 'recall') {
    return {
      kind: 'recall', injected: actual.injected, reason: actual.reason, decision: actual.decision,
      degraded: actual.degraded, shadow: actual.shadow, itemIds: actual.itemIds, wouldItemIds: actual.wouldItemIds,
      text: actual.text,
    };
  }
  if (actual.kind === 'boot') {
    return {
      kind: 'boot', memoryIds: actual.memoryIds, memoryChars: actual.memoryChars,
      dropped: actual.memoryDropped, text: actual.text,
    };
  }
  if (actual.kind === 'preflight') {
    const r = actual.result || {};
    const ids = (list) => (Array.isArray(list) ? list.map((x) => x.id) : []);
    return {
      kind: 'preflight', error: actual.error, unsupported: actual.unsupported,
      degraded: r.degraded, degradeReason: r.degradeReason,
      topic: r.topic ? { current: ids(r.topic.current), scoped: ids(r.topic.scoped), history: ids(r.topic.history), preferredCurrentId: r.topic.preferredCurrentId } : null,
      gate: ids(r.gate), related: ids(r.related), dropped: r.dropped, counts: r.counts,
    };
  }
  if (actual.kind === 'action') {
    return {
      kind: 'action', action: actual.action, accepted: actual.accepted, code: actual.code, message: actual.message,
      candidates: (actual.candidates || []).map((x) => x.id),
      audit: actual.audit ? { op: actual.audit.op, role: actual.audit.role, similarityGate: actual.audit.similarityGate, similarityGateMode: actual.audit.similarityGateMode, wouldReject: actual.audit.wouldReject } : null,
    };
  }
  return actual;
}

async function main() {
  await loadImpl();
  let cases;
  let snapshotWork = null;
  let snapshotEntries = null;
  if (suite === 'snapshot') {
    if (!args.snapshot || !fs.existsSync(args.snapshot)) fail('snapshot 套件需要 --snapshot <目录>');
    snapshotEntries = loadSnapshotEntries(args.snapshot);
    snapshotWork = copySnapshot(args.snapshot);
    cases = SNAPSHOT_CASES;
  } else {
    cases = CASES;
  }
  const picked = selected ? cases.filter((item) => selected.has(item.id)) : cases;
  const entriesById = fixtureEntryIndex(suite, snapshotEntries);
  const results = [];
  for (const caseDef of picked) {
    let actual;
    if (suite === 'snapshot') actual = await runSnapshotCase(caseDef, snapshotWork, snapshotEntries);
    else actual = await runSyntheticCase(caseDef);
    const { failures } = evaluateCase(caseDef, actual, entriesById);
    results.push({
      id: caseDef.id, purpose: caseDef.purpose, input: caseDef.input ?? null,
      passed: failures.length === 0, failures, actual: summarizeForReport(actual),
    });
  }
  const passed = results.filter((row) => row.passed).length;
  const report = {
    meta: {
      implDir, suite, embedding: embeddingMode, snapshot: args.snapshot || null,
      generatedAt: new Date().toISOString(), now: NOW, workRoot,
    },
    summary: { total: results.length, passed, failed: results.length - passed },
    results,
  };
  if (args.json) {
    const outFile = path.resolve(args.json);
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(`报告已写入：${outFile}`);
  }
  console.log(`suite=${suite} impl=${implDir} embedding=${embeddingMode}`);
  console.log(`cases=${results.length} passed=${passed} failed=${results.length - passed}`);
  if (args.verbose || args['show-fail']) {
    for (const row of results) {
      if (row.passed && !args.verbose) continue;
      console.log(`\n[${row.passed ? 'PASS' : 'FAIL'}] ${row.id} ${row.purpose}`);
      if (row.failures.length) for (const failure of row.failures) console.log(`  - ${failure}`);
      if (args.verbose) console.log(`  actual: ${JSON.stringify(row.actual)}`);
      else if (row.actual?.text) console.log(`  text: ${JSON.stringify(String(row.actual.text).slice(0, 260))}`);
      else if (row.actual?.kind === 'action' || row.actual?.kind === 'preflight') console.log(`  actual: ${JSON.stringify({ accepted: row.actual.accepted, code: row.actual.code, gate: row.actual.gate, topic: row.actual.topic, degraded: row.actual.degraded })}`);
    }
  }
  try { fs.rmSync(workRoot, { recursive: true, force: true }); } catch {}
  process.exit(results.every((row) => row.passed) ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  try { fs.rmSync(workRoot, { recursive: true, force: true }); } catch {}
  process.exit(2);
});
