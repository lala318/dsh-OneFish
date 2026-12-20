/**
 * ADR-0011 阶段 4：记忆迁移工具（独立 CLI 模块，不是 MCP 工具）。
 *
 * 命令对应 scripts/memory-migrate.mjs：
 *   inventory  纯只读清点（无任何文件写入；不创建目录、不加载向量模型）
 *   baseline   为每条存量写基线快照到 <space>/audit/migration-baseline.jsonl
 *   backup     备份整个记忆目录到 state/memory-migrations/backups/<时间戳>/
 *   restore    显式给备份目录 + confirm 后恢复（默认拒绝）
 *   apply      按 proposals JSON 回填/清理；所有写入走 memory service 门禁与审计
 *   validate   迁移后对账；缺口不假装完成
 *
 * 安全约束：
 *   - 没有基线的条目禁止被迁移工具覆盖；
 *   - 不 hardDelete、不自动删条目；历史 / 软删 / draft / rejected 原样保留；
 *   - 迁移写入不刷新 lastConfirmedAt / validFrom / updatedAt（沿用原值）；
 *   - 系统条目只按配置固定 halfLifeDays，不要求 topic；不交给模型判；
 *   - 需主人审的项（显式 flag、低置信、core/承诺边界、冲突/旧版清理、归档、
 *     激活 dormant、draft/rejected）默认不生效，进入 review 清单；只有 proposals
 *     里显式 ownerApproved:true 才应用（工具不替主人审批）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createCorePaths } from './core/adapters/fs/paths.js';
import { createMemoryStore } from './core/adapters/fs/memory-store.js';
import { normalizeSpaceEntry } from './core/adapters/fs/memory-space.js';
import { createPersonaStore } from './core/adapters/fs/persona-store.js';
import { createPersonaService } from './core/application/persona.js';
import { createMemoryService } from './core/application/memory.js';
import { loadConfig } from './core/adapters/fs/config.js';
import { DEFAULT_CONFIG, normalizeConfig } from './core/domain/config.js';
import { dayKeyOf, normalizeDayKey } from './core/domain/day.js';
import {
  TOPIC_ROLES,
  isSystemEntry,
  isTopicCategory,
  isStableTopicCategory,
  isValidDay,
  normalizeTopic,
  normalizeTopicNote,
  normalizeSourceRefs,
  sourceRefsKeys,
  validateHalfLifeDays,
  lexicalSimilarity,
} from './core/domain/memory-rules.js';
import { isWorklogMemoryId } from './core/domain/worklog-memory.js';

export const MIGRATION_SCHEMAS = Object.freeze({
  inventory: 'onefish-memory-migration-inventory-v1',
  baseline: 'onefish-memory-migration-baseline-v1',
  backup: 'onefish-memory-migration-backup-v1',
  proposals: 'onefish-memory-migration-proposals-v1',
  apply: 'onefish-memory-migration-apply-v1',
  review: 'onefish-memory-migration-review-v1',
  validate: 'onefish-memory-migration-validation-v1',
});

const DAY_MS = 86400000;
const DEFAULT_MIN_CONFIDENCE = 0.8;
const ALLOWED_ACTIONS = new Set(['update', 'supersede', 'merge', 'scoped', 'archive']);
const PROPOSAL_ACTION_ALIASES = {
  update: 'update',
  backfill: 'update',
  supersede: 'supersede',
  superseded: 'supersede',
  merge: 'merge',
  mergeinto: 'merge',
  scoped: 'scoped',
  archive: 'archive',
  archived: 'archive',
};

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function clamp(value, min, max, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
}

function round4(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Number(n.toFixed(4)) : 0;
}

function clip(value, max = 160) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

export function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  if (isObject(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

export function hashText(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

function readJsonFile(file) {
  const raw = readText(file);
  if (!raw) return null;
  try { return JSON.parse(raw.replace(/^\uFEFF/, '')); } catch { return null; }
}

function readJsonl(file) {
  const raw = readText(file);
  if (!raw) return { rows: [], malformed: 0 };
  const rows = [];
  let malformed = 0;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line);
      if (isObject(value)) rows.push(value);
      else malformed += 1;
    } catch {
      malformed += 1;
    }
  }
  return { rows, malformed };
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
  return file;
}

function safeRunKey(runId) {
  return String(runId || 'migration').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 120) || 'migration';
}

function migrationRunDir(home, runId) {
  return path.join(createCorePaths({ home }).stateDir, 'memory-migrations', safeRunKey(runId));
}

function writeMigrationRunState(home, runId, name, value) {
  return writeJsonAtomic(path.join(migrationRunDir(home, runId), `${name}.json`), value);
}

function loadMigrationConfig(paths, override = {}) {
  const base = loadConfig(paths.configFile);
  const source = isObject(override) ? override : {};
  const merged = { ...base, ...source };
  if (isObject(base.memory) || isObject(source.memory)) {
    merged.memory = {
      ...(isObject(base.memory) ? base.memory : {}),
      ...(isObject(source.memory) ? source.memory : {}),
      similarity: {
        ...(isObject(base.memory?.similarity) ? base.memory.similarity : {}),
        ...(isObject(source.memory?.similarity) ? source.memory.similarity : {}),
      },
      quality: {
        ...(isObject(base.memory?.quality) ? base.memory.quality : {}),
        ...(isObject(source.memory?.quality) ? source.memory.quality : {}),
      },
    };
  }
  return normalizeConfig(merged);
}

function migrationOptions(config, { now = () => Date.now() } = {}) {
  const memory = config?.memory || {};
  const rolloverHour = Number.isInteger(config?.rolloverHour) ? config.rolloverHour : 4;
  const rawSystemHalfLife = memory.systemHalfLifeDays;
  const systemHalfLifeDays = (rawSystemHalfLife === -1 || (Number.isInteger(rawSystemHalfLife) && rawSystemHalfLife > 0))
    ? rawSystemHalfLife
    : DEFAULT_CONFIG.memory.systemHalfLifeDays;
  return {
    now,
    rolloverHour,
    systemHalfLifeDays,
    lexicalMinScore: clamp(memory.similarity?.lexicalMinScore, 0, 1, DEFAULT_CONFIG.memory.similarity.lexicalMinScore),
    duplicateListLimit: Math.max(1, Number.isInteger(Number(memory.quality?.duplicateListLimit)) ? Number(memory.quality.duplicateListLimit) : DEFAULT_CONFIG.memory.quality.duplicateListLimit),
  };
}

/** 只读解析当前角色与记忆目录：不 mkdir、不创建 core、不加载模型。 */
export function resolveMigrationTarget({ home = '' } = {}) {
  const paths = createCorePaths({ home });
  const personaStore = createPersonaStore({ paths });
  const persona = createPersonaService({ store: personaStore, logger: () => {} });
  const characterId = persona.current()?.id || '';
  const memoryStore = createMemoryStore({ paths, logger: () => {} });
  const dirs = memoryStore.describe(characterId);
  return { paths, characterId, dirs };
}

/** 读取 entries.jsonl（只读）并给出 raw + 规范化快照；raw 保留 meta.dormant 等原貌。 */
export function readEntryState(dirs) {
  const file = path.join(dirs.spaceDir, 'entries.jsonl');
  const parsed = readJsonl(file);
  const entries = parsed.rows.map((raw, index) => {
    const fallbackId = `__missing_id_${index + 1}`;
    const id = String(raw.id ?? '').trim() || fallbackId;
    const row = normalizeSpaceEntry(raw, { id });
    return { id, raw: { ...raw, id }, row, rawIdMissing: !String(raw.id ?? '').trim() };
  });
  return {
    file,
    entries,
    rawRows: entries.map((item) => item.raw),
    rows: entries.map((item) => item.row),
    malformedLines: parsed.malformed,
  };
}

export function readBaseline(dirs) {
  const file = path.join(dirs.spaceDir, 'audit', 'migration-baseline.jsonl');
  const parsed = readJsonl(file);
  const records = parsed.rows.filter((row) => row?.entryId && isObject(row.entry));
  const byId = new Map();
  for (const row of records) if (!byId.has(String(row.entryId))) byId.set(String(row.entryId), row);
  return { file, records, byId, malformedLines: parsed.malformed };
}

function markerSourceRef(row, day, kind) {
  const sourceDays = asArray(row.sourceDays).filter(isValidDay);
  return [{ day: sourceDays[0] || day, kind }];
}

function halfLifeValid(value) {
  return value === -1 || (Number.isInteger(value) && value > 0);
}

function rowTextForSimilarity(row) {
  return `${row.text || ''} ${asArray(row.tags).join(' ')}`.trim();
}

function inventoryFromState({
  entries,
  baseline,
  options,
  day,
  at,
  target,
  malformedLines = 0,
}) {
  const baselineIds = new Set(readBaselineMapFromRecords(baseline).keys());
  const outEntries = [];
  const systemEntries = [];
  const draftOrRejected = [];
  const conflicts = new Map();
  const baselineMissingIds = [];
  const activeForPairs = [];
  const counts = {
    totalEntries: entries.length,
    liveEntries: 0,
    deletedEntries: 0,
    applicableEntries: 0,
    missingHalfLifeDays: 0,
    missingHalfLifeApplicable: 0,
    missingHalfLifeHistorical: 0,
    missingTopicCategory: 0,
    missingTopic: 0,
    legacyDormant: 0,
    activeOpenLoopsMissingReviewAt: 0,
    missingSourceRefs: 0,
    systemEntries: 0,
    systemMissingFields: 0,
    systemMissingHalfLifeDays: 0,
    systemMissingSourceRefs: 0,
    draftOrRejected: 0,
    conflictGroups: 0,
    conflictEntries: 0,
    nearDuplicatePairs: 0,
    baselineCount: baselineIds.size,
    baselineMissing: 0,
    baselineMissingApplicable: 0,
  };
  const missingById = new Map();
  for (const item of entries) {
    const { id, row, raw } = item;
    const system = isSystemEntry(row);
    const deleted = Boolean(row.deletedAt);
    const historical = row.status === 'superseded' || row.status === 'archived';
    const isDraftRejected = row.status === 'draft' || row.status === 'rejected';
    const applicable = !deleted && !system && !historical && !isDraftRejected && (row.status === 'active' || row.status === 'dormant');
    const legacyDormant = raw?.meta?.dormant === true;
    const missing = [];
    const suggested = [];
    let legacyDormantFlag = false;
    let draftFlag = false;
    if (!deleted) counts.liveEntries += 1;
    else counts.deletedEntries += 1;
    if (deleted) {
      // 软删历史保持原样：不列入迁移缺口。
    } else if (system) {
      counts.systemEntries += 1;
      if (row.halfLifeDays !== options.systemHalfLifeDays) {
        missing.push('halfLifeDays');
        suggested.push('set-system-halfLifeDays');
      }
      if (!asArray(row.sourceRefs).length) {
        missing.push('sourceRefs');
        suggested.push('set-system-sourceRefs');
      }
      if (missing.length) {
        counts.systemMissingFields += 1;
        if (missing.includes('halfLifeDays')) counts.systemMissingHalfLifeDays += 1;
        if (missing.includes('sourceRefs')) counts.systemMissingSourceRefs += 1;
        systemEntries.push({ id, missing: [...missing], suggestedActions: [...suggested], expectedHalfLifeDays: options.systemHalfLifeDays });
      }
    } else {
      if (applicable) counts.applicableEntries += 1;
      if (!halfLifeValid(row.halfLifeDays)) {
        missing.push('halfLifeDays');
        suggested.push(applicable ? 'backfill-halfLifeDays' : 'propose-or-owner-review');
        counts.missingHalfLifeDays += 1;
        if (applicable) counts.missingHalfLifeApplicable += 1;
        else counts.missingHalfLifeHistorical += 1;
      }
      const category = String(row.topicCategory || '').trim();
      if (!category) {
        missing.push('topicCategory');
        suggested.push(applicable ? 'backfill-topicCategory' : 'owner-review');
        counts.missingTopicCategory += 1;
      } else if (isStableTopicCategory(category) && !normalizeTopic(row.topic)) {
        missing.push('topic');
        suggested.push(applicable ? 'backfill-topic' : 'owner-review');
        counts.missingTopic += 1;
      }
      if (applicable && row.kind === 'open_loop' && row.status === 'active' && !isValidDay(String(row.reviewAt || '').trim())) {
        missing.push('reviewAt');
        suggested.push('fill-reviewAt-or-supersede-archive');
        counts.activeOpenLoopsMissingReviewAt += 1;
      }
      if (row.topicRole === 'scoped' && !normalizeTopicNote(row.topicNote)) {
        missing.push('topicNote');
        suggested.push('fill-topicNote');
      }
      if (!asArray(row.sourceRefs).length) {
        missing.push('sourceRefs');
        suggested.push('backfill-sourceRefs-migration-marker');
        counts.missingSourceRefs += 1;
      }
      if (legacyDormant) {
        legacyDormantFlag = true;
        counts.legacyDormant += 1;
        suggested.push('migrate-meta-dormant-to-status-dormant');
      }
      if (isDraftRejected) {
        draftFlag = true;
        counts.draftOrRejected += 1;
        suggested.push('owner-review-keep-unchanged');
        draftOrRejected.push(id);
      }
      if (applicable && row.status === 'active' && isStableTopicCategory(category) && row.topicRole !== 'scoped' && normalizeTopic(row.topic)) {
        const topic = normalizeTopic(row.topic);
        if (!conflicts.has(topic)) conflicts.set(topic, []);
        conflicts.get(topic).push(id);
      }
      if (row.status === 'active') {
        activeForPairs.push(row);
      }
    }
    if (!deleted && !baselineIds.has(id)) {
      counts.baselineMissing += 1;
      if (applicable || system) counts.baselineMissingApplicable += 1;
      baselineMissingIds.push(id);
      suggested.push('create-baseline');
    }
    const itemMissing = [...new Set(missing)];
    missingById.set(id, itemMissing);
    const info = {
      id,
      tier: row.tier,
      kind: row.kind,
      status: row.status,
      system,
      deleted,
      historical,
      draftOrRejected: draftFlag,
      legacyDormant: legacyDormantFlag,
      applicable,
      baseline: baselineIds.has(id),
      missing: itemMissing,
      suggestedActions: [...new Set(suggested)],
    };
    outEntries.push(info);
  }

  const conflictGroups = [];
  for (const [topic, ids] of [...conflicts.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (ids.length > 1) {
      conflictGroups.push({ topic, entryIds: ids.slice().sort(), count: ids.length, suggestedAction: 'owner-review-final-version-scoped-or-superseded' });
    }
  }
  counts.conflictGroups = conflictGroups.length;
  counts.conflictEntries = conflictGroups.reduce((sum, group) => sum + group.count, 0);
  for (const group of conflictGroups) {
    for (const id of group.entryIds) {
      const entry = outEntries.find((item) => item.id === id);
      if (entry && !entry.suggestedActions.includes('owner-review-topic-slot-conflict')) entry.suggestedActions.push('owner-review-topic-slot-conflict');
    }
  }

  // 近重复：与 §3 粗筛相同阈值/词面口径；inventory 纯只读，不加载向量模型。
  const pairMap = new Map();
  for (let i = 0; i < activeForPairs.length; i += 1) {
    for (let j = i + 1; j < activeForPairs.length; j += 1) {
      const left = activeForPairs[i];
      const right = activeForPairs[j];
      if (left.id === right.id) continue;
      const similarity = lexicalSimilarity(rowTextForSimilarity(left), rowTextForSimilarity(right));
      if (similarity < options.lexicalMinScore) continue;
      const [leftId, rightId] = [left.id, right.id].sort();
      const key = `${leftId}+${rightId}`;
      const existing = pairMap.get(key);
      if (existing && existing.similarity >= similarity) continue;
      pairMap.set(key, {
        entryIds: [leftId, rightId],
        similarity: round4(similarity),
        strong: isStableTopicCategory(left.topicCategory) || isStableTopicCategory(right.topicCategory),
      });
    }
  }
  const pairsAll = [...pairMap.values()].sort((a, b) => (b.similarity - a.similarity) || a.entryIds.join('+').localeCompare(b.entryIds.join('+')));
  counts.nearDuplicatePairs = pairsAll.length;
  for (const pair of pairsAll) {
    for (const id of pair.entryIds) {
      const entry = outEntries.find((item) => item.id === id);
      if (entry && !entry.suggestedActions.includes('owner-review-near-duplicate')) entry.suggestedActions.push('owner-review-near-duplicate');
    }
  }

  return {
    schema: MIGRATION_SCHEMAS.inventory,
    version: 1,
    generatedAt: at,
    day,
    readOnly: true,
    target: {
      characterId: target.characterId,
      memoryDir: target.dirs.memoryDir,
      spaceDir: target.dirs.spaceDir,
    },
    baselineFile: baseline.file,
    malformedLines,
    counts,
    entries: outEntries,
    systemEntries,
    conflictGroups,
    nearDuplicates: {
      total: pairsAll.length,
      method: 'lexical-coarse (no vector/model loaded)',
      pairs: pairsAll.slice(0, options.duplicateListLimit),
      truncated: pairsAll.length > options.duplicateListLimit,
    },
    draftOrRejected,
    baseline: {
      count: counts.baselineCount,
      missingIds: baselineMissingIds,
      missingApplicableIds: baselineMissingIds.filter((id) => {
        const row = entries.find((item) => item.id === id)?.row;
        return row && (!Boolean(row.deletedAt) && (isSystemEntry(row) || (!['superseded', 'archived', 'draft', 'rejected'].includes(row.status) && (row.status === 'active' || row.status === 'dormant'))));
      }),
    },
  };
}

function readBaselineMapFromRecords(baseline) {
  const byId = new Map();
  const records = isObject(baseline) ? asArray(baseline.records) : asArray(baseline);
  for (const record of records) {
    if (!record || !record.entryId) continue;
    const id = String(record.entryId);
    if (!byId.has(id)) byId.set(id, record);
  }
  return byId;
}

/** 纯只读 inventory：不创建目录、不写任何文件、不加载向量模型。 */
export function inventory({ home = '', day = '', at = Date.now(), config: configOverride = null } = {}) {
  const target = resolveMigrationTarget({ home });
  const config = loadMigrationConfig(target.paths, configOverride || {});
  const options = migrationOptions(config, { now: () => at });
  const dayKey = day ? normalizeDayKey(day) : dayKeyOf(at, { rolloverHour: options.rolloverHour });
  const state = readEntryState(target.dirs);
  const baseline = readBaseline(target.dirs);
  return inventoryFromState({
    entries: state.entries,
    baseline,
    options,
    day: dayKey,
    at,
    target,
    malformedLines: state.malformedLines,
  });
}

/** 为每条存量追加基线快照（第一条为永久 before 起点；不改条目；重跑跳过已建项）。 */
export function createBaseline({ home = '', runId = '', day = '', at = Date.now(), config: configOverride = null } = {}) {
  const target = resolveMigrationTarget({ home });
  const config = loadMigrationConfig(target.paths, configOverride || {});
  const options = migrationOptions(config, { now: () => at });
  const dayKey = day ? normalizeDayKey(day) : dayKeyOf(at, { rolloverHour: options.rolloverHour });
  const effectiveRunId = String(runId || '').trim() || `memory-migration-baseline:${dayKey}:${at}`;
  const state = readEntryState(target.dirs);
  const baseline = readBaseline(target.dirs);
  const existingIds = new Set(baseline.records.map((record) => String(record.entryId)));
  const newRecords = [];
  for (const item of state.entries) {
    if (existingIds.has(item.id)) continue;
    const snapshot = { ...item.row };
    // 完整规范化当前条目；retention/score 这类读取派生值不进基线。
    delete snapshot.retention;
    delete snapshot.score;
    const record = {
      schema: MIGRATION_SCHEMAS.baseline,
      runId: effectiveRunId,
      at,
      day: dayKey,
      entryId: item.id,
      entry: snapshot,
      raw: item.raw,
      hash: hashText(stableStringify(snapshot)),
    };
    newRecords.push(record);
    existingIds.add(item.id);
  }
  if (newRecords.length) {
    fs.mkdirSync(path.dirname(baseline.file), { recursive: true });
    fs.appendFileSync(baseline.file, `${newRecords.map((record) => JSON.stringify(record)).join('\n')}\n`, 'utf8');
  }
  return {
    ok: true,
    schema: MIGRATION_SCHEMAS.baseline,
    runId: effectiveRunId,
    day: dayKey,
    at,
    file: baseline.file,
    added: newRecords.length,
    skipped: state.entries.length - newRecords.length,
    baselineCount: existingIds.size,
  };
}

// ── backup / restore ──────────────────────────────────────────────────────

function listFilesRecursive(rootDir) {
  const files = [];
  if (!fs.existsSync(rootDir)) return files;
  const walk = (dir, rel) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const relPath = rel ? `${rel}/${name}` : name;
      const stat = fs.lstatSync(full);
      if (stat.isDirectory()) walk(full, relPath);
      else if (stat.isFile()) files.push(relPath.replace(/\\/g, '/'));
    }
  };
  walk(rootDir, '');
  return files;
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** 备份整个记忆目录到带时间戳的目录，写 manifest + sha256。 */
export function backupMemory({ home = '', at = Date.now(), label = '' } = {}) {
  const target = resolveMigrationTarget({ home });
  const { paths, dirs } = target;
  const stamp = new Date(at).toISOString().replace(/[:.]/g, '-');
  const root = path.join(paths.stateDir, 'memory-migrations', 'backups');
  fs.mkdirSync(root, { recursive: true });
  let name = stamp;
  if (label) name = `${stamp}-${String(label).replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 40)}`;
  let backupDir = path.join(root, name);
  let suffix = 1;
  while (fs.existsSync(backupDir)) {
    backupDir = path.join(root, `${name}-${suffix}`);
    suffix += 1;
  }
  fs.mkdirSync(backupDir, { recursive: true });
  const includeSpaceSeparately = path.resolve(dirs.spaceDir) !== path.resolve(dirs.memoryDir);
  fs.cpSync(dirs.memoryDir, path.join(backupDir, 'memory'), { recursive: true, force: true });
  if (includeSpaceSeparately) fs.cpSync(dirs.spaceDir, path.join(backupDir, 'space'), { recursive: true, force: true });
  const files = [];
  const dirsToWalk = includeSpaceSeparately ? ['memory', 'space'] : ['memory'];
  for (const sub of dirsToWalk) {
    if (!fs.existsSync(path.join(backupDir, sub))) continue;
    for (const rel of listFilesRecursive(path.join(backupDir, sub))) {
      const backupFile = path.join(backupDir, sub, ...rel.split('/'));
      const stat = fs.statSync(backupFile);
      files.push({ path: `${sub}/${rel}`, size: stat.size, sha256: sha256File(backupFile) });
    }
  }
  const manifest = {
    schema: MIGRATION_SCHEMAS.backup,
    version: 1,
    createdAt: at,
    label: String(label || '').slice(0, 80),
    home: paths.home,
    characterId: target.characterId,
    originalDirs: { memoryDir: dirs.memoryDir, spaceDir: dirs.spaceDir },
    files,
    totals: {
      fileCount: files.length,
      bytes: files.reduce((sum, file) => sum + file.size, 0),
    },
  };
  const manifestFile = path.join(backupDir, 'manifest.json');
  writeJsonAtomic(manifestFile, manifest);
  return {
    ok: true,
    schema: MIGRATION_SCHEMAS.backup,
    backupDir,
    manifestFile,
    files: files.length,
    bytes: manifest.totals.bytes,
    createdAt: at,
  };
}

export function verifyBackup({ backupDir = '' } = {}) {
  const dir = String(backupDir || '').trim();
  if (!dir) return { ok: false, error: '缺少 backupDir' };
  const manifestFile = path.join(dir, 'manifest.json');
  const manifest = readJsonFile(manifestFile);
  if (!manifest || manifest.schema !== MIGRATION_SCHEMAS.backup) {
    return { ok: false, error: `不是有效备份目录（缺 ${manifestFile}）`, manifestFile };
  }
  const errors = [];
  for (const record of asArray(manifest.files)) {
    const file = path.join(dir, ...String(record.path || '').split('/'));
    if (!fs.existsSync(file)) {
      errors.push(`缺少文件：${record.path}`);
      continue;
    }
    const stat = fs.statSync(file);
    if (stat.size !== record.size) errors.push(`大小不符：${record.path}`);
    if (sha256File(file) !== record.sha256) errors.push(`sha256 不符：${record.path}`);
  }
  return { ok: errors.length === 0, errors, manifest, manifestFile };
}

/**
 * 从备份恢复。必须显式给 backupDir + confirm === true；默认不动作。
 * 校验 manifest 后恢复整个记忆目录（含 audit/vectors/state.json）；恢复动作写 state 迁移日志。
 */
export function restoreMemory({ home = '', backupDir = '', confirm = false, at = Date.now() } = {}) {
  if (confirm !== true) {
    return {
      ok: false,
      error: 'restore 需要显式确认参数 confirm=true（CLI 用 --confirm）；未做任何修改',
      restored: false,
    };
  }
  const verified = verifyBackup({ backupDir });
  if (!verified.ok) return { ok: false, error: verified.errors.join('；') || verified.error || '备份校验失败', restored: false };
  const target = resolveMigrationTarget({ home });
  const { paths, dirs } = target;
  const backupMemoryDir = path.join(backupDir, 'memory');
  if (!fs.existsSync(backupMemoryDir)) return { ok: false, error: '备份缺少 memory/ 目录', restored: false };
  fs.rmSync(dirs.memoryDir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(dirs.memoryDir), { recursive: true });
  fs.cpSync(backupMemoryDir, dirs.memoryDir, { recursive: true, force: true });
  if (path.resolve(dirs.spaceDir) !== path.resolve(dirs.memoryDir)) {
    const backupSpace = path.join(backupDir, 'space');
    if (!fs.existsSync(backupSpace)) return { ok: false, error: '备份缺少 legacy space/ 目录，已恢复 memory 但未完成', restored: false };
    fs.rmSync(dirs.spaceDir, { recursive: true, force: true });
    fs.cpSync(backupSpace, dirs.spaceDir, { recursive: true, force: true });
  }
  const log = {
    schema: 'onefish-memory-migration-restore-v1',
    restoredAt: at,
    backupDir: path.resolve(backupDir),
    memoryDir: dirs.memoryDir,
    spaceDir: dirs.spaceDir,
    manifest: verified.manifestFile,
  };
  const logFile = writeJsonAtomic(path.join(paths.stateDir, 'memory-migrations', `restore-${new Date(at).toISOString().replace(/[:.]/g, '-')}.json`), log);
  return { ok: true, restored: true, backupDir, memoryDir: dirs.memoryDir, restoreLog: logFile, at };
}

// ── apply / validate ──────────────────────────────────────────────────────

function normalizeProposalAction(value) {
  const raw = String(value ?? 'update').trim().toLowerCase().replace(/[\s_-]+/g, '');
  return PROPOSAL_ACTION_ALIASES[raw] || '';
}

function validationError(message) {
  const error = new Error(message);
  error.code = 'invalid-proposal';
  return error;
}

function normalizeProposalFields(proposal) {
  const action = normalizeProposalAction(proposal.action);
  if (!action) throw validationError(`action 非法：${proposal.action ?? '(空)'}（只允许 update / supersede / merge / scoped / archive；不支持删条）`);
  const reason = String(proposal.reason ?? '').trim().slice(0, 300);
  if (!reason) throw validationError('缺少 reason（每条建议必须说明理由）');
  const confidence = Number(proposal.confidence);
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    throw validationError('confidence 必填且必须是 0~1 的数字');
  }
  const out = { action, reason, confidence, needsOwnerReview: proposal.needsOwnerReview === true, ownerApproved: proposal.ownerApproved === true, groupId: String(proposal.groupId || '').trim().slice(0, 80) };
  if (proposal.halfLifeDays !== undefined) {
    const check = validateHalfLifeDays(proposal.halfLifeDays);
    if (!check.ok) throw validationError(`halfLifeDays 非法：${check.error || proposal.halfLifeDays}`);
    out.halfLifeDays = check.value;
  }
  if (proposal.topicCategory !== undefined) {
    const category = String(proposal.topicCategory ?? '').trim();
    if (category && !isTopicCategory(category)) throw validationError(`topicCategory 非法：${category}`);
    out.topicCategory = category;
  }
  if (proposal.topic !== undefined) out.topic = normalizeTopic(proposal.topic);
  if (proposal.topicRole !== undefined) {
    const role = String(proposal.topicRole ?? '').trim();
    if (role && !TOPIC_ROLES.includes(role)) throw validationError(`topicRole 非法：${role}`);
    out.topicRole = role;
  }
  if (proposal.topicNote !== undefined) out.topicNote = normalizeTopicNote(proposal.topicNote);
  if (proposal.reviewAt !== undefined) {
    const reviewAt = String(proposal.reviewAt ?? '').trim();
    if (reviewAt && !isValidDay(reviewAt)) throw validationError(`reviewAt 非法：${reviewAt}`);
    out.reviewAt = reviewAt;
  }
  if (proposal.sourceRefs !== undefined) {
    const check = normalizeSourceRefs(proposal.sourceRefs, { required: true });
    if (!check.ok) throw validationError(`sourceRefs 非法：${check.error}`);
    out.sourceRefs = check.refs;
  }
  if (proposal.status !== undefined) {
    const status = String(proposal.status ?? '').trim();
    if (!['active', 'dormant', 'archived'].includes(status)) {
      throw validationError(`proposal.status 只接受 active/dormant/archived（superseded 用 action=supersede/merge）`);
    }
    out.status = status;
  }
  if (proposal.text !== undefined) {
    const text = String(proposal.text ?? '').replace(/\r\n/g, '\n').trim().slice(0, 1200);
    if (!text) throw validationError('text 不能为空');
    out.text = text;
  }
  if (proposal.tags !== undefined) {
    if (!Array.isArray(proposal.tags)) throw validationError('tags 必须是数组');
    out.tags = [...new Set(proposal.tags.map((tag) => String(tag ?? '').trim().slice(0, 20)).filter(Boolean))].slice(0, 8);
  }
  if (action === 'supersede') {
    const into = String(proposal.supersededBy ?? proposal.into ?? '').trim();
    if (!into) throw validationError('action=supersede 必须给 supersededBy（最终版 id）');
    out.supersededBy = into;
  }
  if (action === 'merge') {
    const ids = [...new Set(asArray(proposal.mergeIds).map((id) => String(id ?? '').trim()).filter(Boolean))];
    if (!ids.length) throw validationError('action=merge 必须给 mergeIds（被并入旧版 id 数组）');
    out.mergeIds = ids;
  }
  if (action === 'scoped') {
    out.topicRole = 'scoped';
    if (proposal.topicNote === undefined) out.topicNote = '';
  }
  if (action === 'archive') out.status = 'archived';
  return out;
}

function proposalReviewReasons(proposal, targetRow, opts) {
  const reasons = [];
  if (proposal.needsOwnerReview) reasons.push('needs-owner-review');
  if (proposal.confidence < opts.minConfidence) reasons.push('low-confidence');
  if (targetRow?.tier === 'core' || proposal.tier === 'core') reasons.push('core-boundary');
  if (targetRow?.kind === 'commitment' || targetRow?.topicCategory === 'commitment'
    || proposal.kind === 'commitment' || proposal.topicCategory === 'commitment') {
    reasons.push('commitment-boundary');
  }
  if (opts.conflictGroup) reasons.push('conflict-group');
  if (proposal.action === 'merge' || proposal.action === 'supersede' || proposal.action === 'scoped'
    || proposal.action === 'archive' || proposal.supersededBy || asArray(proposal.mergeIds).length) {
    reasons.push('conflict-or-version-cleanup');
  }
  if (proposal.action === 'archive') reasons.push('archive-owner-review');
  if (targetRow && targetRow.status === 'dormant' && proposal.status === 'active') reasons.push('dormant-reactivation');
  return [...new Set(reasons)];
}

function normalizeProposalDoc(doc) {
  if (!isObject(doc)) throw new Error('proposals 文件必须是 JSON 对象');
  if (doc.schema && doc.schema !== MIGRATION_SCHEMAS.proposals) throw new Error(`proposals schema 不支持：${doc.schema}`);
  if (!Array.isArray(doc.proposals)) throw new Error('proposals 文件缺少 proposals 数组');
  return doc;
}

function compareUpdateFields(existing, desired) {
  const patch = {};
  if (desired.halfLifeDays !== undefined && desired.halfLifeDays !== existing.halfLifeDays) patch.halfLifeDays = desired.halfLifeDays;
  if (desired.topicCategory !== undefined && String(desired.topicCategory) !== String(existing.topicCategory || '')) patch.topicCategory = desired.topicCategory;
  if (desired.topic !== undefined && normalizeTopic(desired.topic) !== normalizeTopic(existing.topic)) patch.topic = desired.topic;
  if (desired.topicRole !== undefined && String(desired.topicRole || '') !== String(existing.topicRole || '')) patch.topicRole = desired.topicRole;
  if (desired.topicNote !== undefined && normalizeTopicNote(desired.topicNote) !== normalizeTopicNote(existing.topicNote)) patch.topicNote = desired.topicNote;
  if (desired.reviewAt !== undefined && String(desired.reviewAt || '') !== String(existing.reviewAt || '')) patch.reviewAt = desired.reviewAt;
  if (desired.status !== undefined && desired.status !== existing.status) patch.status = desired.status;
  if (desired.supersededBy !== undefined && String(desired.supersededBy || '') !== String(existing.supersededBy || '')) patch.supersededBy = desired.supersededBy;
  if (desired.text !== undefined && desired.text !== existing.text) patch.text = desired.text;
  if (desired.tags !== undefined && stableStringify(desired.tags) !== stableStringify(existing.tags)) patch.tags = desired.tags;
  if (desired.sourceRefs !== undefined) {
    const existingKeys = new Set(sourceRefsKeys(existing.sourceRefs));
    const missing = desired.sourceRefs.some((ref) => !existingKeys.has(JSON.stringify(ref)));
    if (missing) patch.sourceRefs = desired.sourceRefs;
  }
  return patch;
}

function cloneProposalForReview(proposal) {
  return {
    id: proposal.id,
    action: proposal.action,
    groupId: proposal.groupId || undefined,
    reason: proposal.reason,
    confidence: proposal.confidence,
    needsOwnerReview: proposal.needsOwnerReview === true,
    ownerApproved: proposal.ownerApproved === true,
    reviewReasons: proposal.reviewReasons,
    fields: {
      halfLifeDays: proposal.halfLifeDays,
      topicCategory: proposal.topicCategory,
      topic: proposal.topic,
      topicRole: proposal.topicRole,
      topicNote: proposal.topicNote,
      reviewAt: proposal.reviewAt,
      status: proposal.status,
      supersededBy: proposal.supersededBy,
      mergeIds: proposal.mergeIds,
      sourceRefs: proposal.sourceRefs,
    },
  };
}

function openMemoryContext({ home = '', config: configOverride = null, now = () => Date.now() } = {}) {
  const paths = createCorePaths({ home });
  const config = loadMigrationConfig(paths, configOverride || {});
  const personaStore = createPersonaStore({ paths });
  const persona = createPersonaService({ store: personaStore, logger: () => {} });
  const store = createMemoryStore({ paths, logger: () => {} });
  const memory = createMemoryService({
    store,
    persona,
    logger: () => {},
    now,
    rolloverHour: config.rolloverHour,
    config,
    vectorFactory: null,
  });
  return { paths, config, memory };
}

function readLatestRunState(home, requestedRunId = '') {
  const base = path.join(createCorePaths({ home }).stateDir, 'memory-migrations');
  let runId = String(requestedRunId || '').trim();
  if (!runId) {
    try {
      const dirs = fs.readdirSync(base).filter((name) => {
        const dir = path.join(base, name);
        return fs.statSync(dir).isDirectory() && (fs.existsSync(path.join(dir, 'apply.json')) || fs.existsSync(path.join(dir, 'review.json')));
      }).map((name) => {
        const dir = path.join(base, name);
        const mtime = Math.max(
          fs.existsSync(path.join(dir, 'apply.json')) ? fs.statSync(path.join(dir, 'apply.json')).mtimeMs : 0,
          fs.existsSync(path.join(dir, 'review.json')) ? fs.statSync(path.join(dir, 'review.json')).mtimeMs : 0,
        );
        return { name, mtime };
      }).sort((a, b) => b.mtime - a.mtime || b.name.localeCompare(a.name));
      if (dirs.length) {
        const latest = dirs[0].name;
        const review = readJsonFile(path.join(base, latest, 'review.json'));
        const apply = readJsonFile(path.join(base, latest, 'apply.json'));
        runId = String(apply?.runId || review?.runId || latest);
      }
    } catch {}
  }
  const dir = path.join(base, safeRunKey(runId));
  return {
    runId,
    review: readJsonFile(path.join(dir, 'review.json')),
    apply: readJsonFile(path.join(dir, 'apply.json')),
  };
}

/**
 * 应用 proposals。典型格式：
 * {
 *   schema: 'onefish-memory-migration-proposals-v1',
 *   runId?: string, day?: 'YYYY-MM-DD', minAutoConfidence?: 0.8,
 *   proposals: [{
 *     id, action?: 'update'|'supersede'|'merge'|'scoped'|'archive',
 *     reason, confidence, needsOwnerReview?, ownerApproved?,
 *     halfLifeDays?, topicCategory?, topic?, topicRole?, topicNote?, reviewAt?,
 *     sourceRefs?, status?, text?, tags?, supersededBy?, mergeIds?
 *   }]
 * }
 */
export async function applyProposals({
  home = '',
  proposals = null,
  proposalsPath = '',
  runId = '',
  day = '',
  at = Date.now(),
  minAutoConfidence = null,
  config: configOverride = null,
  now = null,
} = {}) {
  let doc = proposals;
  let sourceFile = '';
  if (!doc && proposalsPath) {
    sourceFile = path.resolve(proposalsPath);
    const parsed = readJsonFile(sourceFile);
    if (!parsed) throw new Error(`无法读取 proposals JSON：${sourceFile}`);
    doc = parsed;
  }
  doc = normalizeProposalDoc(doc);
  const target = resolveMigrationTarget({ home });
  const config = loadMigrationConfig(target.paths, configOverride || {});
  const options = migrationOptions(config, { now: () => at });
  const atNow = Number.isFinite(Number(at)) ? Number(at) : Date.now();
  const effectiveDay = normalizeDayKey(day || (doc.day ? String(doc.day).trim() : dayKeyOf(atNow, { rolloverHour: options.rolloverHour })));
  const minConfidence = clamp(
    minAutoConfidence ?? doc.minAutoConfidence,
    0,
    1,
    DEFAULT_MIN_CONFIDENCE,
  );
  const normalizedRunId = String(runId || doc.runId || '').trim()
    || `memory-migration:${hashText(stableStringify({ day: effectiveDay, proposals: doc.proposals })).slice(0, 16)}`;
  const clockNow = () => (now ? Number(now()) : atNow);
  const ctx = openMemoryContext({ home, config: configOverride, now: clockNow });
  const memory = ctx.memory;
  const state = readEntryState(target.dirs);
  const normalizedRows = memory.entries({ status: 'all', includeDeleted: true });
  const normalizedById = new Map(normalizedRows.map((row) => [String(row.id), row]));
  const rawById = new Map(state.entries.map((item) => [item.id, item.raw]));
  const baseline = readBaseline(target.dirs);
  const baselineIds = new Set(baseline.records.map((record) => String(record.entryId)));
  const opts = { minConfidence };

  const errors = [];
  const rejected = [];
  const skipped = [];
  const review = [];
  const applied = [];
  const idempotent = [];
  const planMap = new Map();
  const proposalIds = new Set();
  const proposalItems = [];

  function reject(id, action, code, message, extra = {}) {
    rejected.push({ id, action, code, reason: message, ...extra });
  }

  function ensurePlan(id, action, reason) {
    if (!planMap.has(id)) planMap.set(id, { id, desired: {}, actions: [], reasons: [], reason });
    const plan = planMap.get(id);
    if (action && !plan.actions.includes(action)) plan.actions.push(action);
    if (reason && !plan.reasons.includes(reason)) plan.reasons.push(reason);
    return plan;
  }

  function setDesired(plan, desired) {
    for (const [key, value] of Object.entries(desired)) {
      if (value === undefined) continue;
      plan.desired[key] = value;
    }
  }

  // 1) 校验并逐条分流 proposals。
  for (let index = 0; index < doc.proposals.length; index += 1) {
    const rawProposal = doc.proposals[index];
    const inputId = isObject(rawProposal) && String(rawProposal.id ?? '').trim() ? String(rawProposal.id).trim() : `#${index}`;
    let proposal;
    try {
      if (!isObject(rawProposal)) throw validationError('proposal 必须是对象');
      if (!String(rawProposal.id ?? '').trim()) throw validationError('缺少 id');
      proposal = { ...normalizeProposalFields(rawProposal), id: String(rawProposal.id).trim(), index };
    } catch (error) {
      errors.push(`proposal#${index} ${inputId}: ${error.message}`);
      reject(inputId, rawProposal?.action || '', error.code || 'invalid-proposal', error.message);
      continue;
    }
    if (proposalIds.has(proposal.id)) {
      const message = `同一 proposals 文件中重复 id：${proposal.id}`;
      errors.push(`proposal#${index} ${proposal.id}: ${message}`);
      reject(proposal.id, proposal.action, 'duplicate-proposal', message);
      continue;
    }
    proposalIds.add(proposal.id);
    const row = normalizedById.get(proposal.id);
    if (!row) {
      reject(proposal.id, proposal.action, 'not-found', `条目不存在：${proposal.id}`);
      continue;
    }
    if (row.deletedAt) {
      reject(proposal.id, proposal.action, 'deleted-readonly', `软删历史条目保持原样，不迁移：${proposal.id}`);
      continue;
    }
    if (isSystemEntry(row)) {
      skipped.push({ id: proposal.id, action: proposal.action, code: 'system-managed', reason: '系统条目由配置固定 halfLifeDays / 来源记号自动处理，不采用模型建议' });
      continue;
    }
    if (row.status === 'draft' || row.status === 'rejected') {
      proposal.reviewReasons = ['draft-or-rejected-manual-review'];
      review.push(cloneProposalForReview(proposal));
      skipped.push({ id: proposal.id, action: proposal.action, code: 'draft-or-rejected-hold', reason: 'draft/rejected 保持原样，列主人待裁' });
      continue;
    }
    if (row.status === 'superseded' || row.status === 'archived') {
      reject(proposal.id, proposal.action, 'historical-readonly', `历史条目保持原样（当前 ${row.status}）：${proposal.id}`);
      continue;
    }
    if (planMap.has(proposal.id) && planMap.get(proposal.id).fromMerge) {
      reject(proposal.id, proposal.action, 'conflicting-proposals', `同一条目已被前一条 merge 清理引用，不能再单独提交 proposal：${proposal.id}`);
      continue;
    }
    // 仅 active / dormant 非系统是迁移回填对象。
    const raw = rawById.get(proposal.id) || {};
    const targetTopic = normalizeTopic(row.topic);
    const conflictGroup = row.status === 'active'
      && row.topicRole !== 'scoped'
      && isStableTopicCategory(row.topicCategory)
      && Boolean(targetTopic)
      && [...normalizedById.values()].some((other) => (
        other.id !== row.id
        && !other.deletedAt
        && !isSystemEntry(other)
        && other.status === 'active'
        && other.topicRole !== 'scoped'
        && isStableTopicCategory(other.topicCategory)
        && normalizeTopic(other.topic) === targetTopic
      ));
    const reasons = proposalReviewReasons(proposal, row, { ...opts, conflictGroup });
    if (proposal.ownerApproved !== true && reasons.length) {
      proposal.reviewReasons = reasons;
      review.push(cloneProposalForReview(proposal));
      skipped.push({ id: proposal.id, action: proposal.action, code: 'review-pending', reason: `需主人审：${reasons.join(', ')}` });
      continue;
    }
    if (!baselineIds.has(proposal.id)) {
      reject(proposal.id, proposal.action, 'baseline-missing', `没有基线快照，拒绝迁移覆盖：${proposal.id}`);
      continue;
    }

    // 动作与目标校验；merge/supersede 的旧版/最终版也在此检查，避免半应用。
    const desired = {};
    for (const key of ['halfLifeDays', 'topicCategory', 'topic', 'topicRole', 'topicNote', 'reviewAt', 'sourceRefs', 'status', 'text', 'tags']) {
      if (proposal[key] !== undefined) desired[key] = proposal[key];
    }
    if (proposal.action === 'archive') desired.status = 'archived';
    if (proposal.action === 'scoped') {
      desired.topicRole = 'scoped';
      if (!proposal.topicNote && !normalizeTopicNote(row.topicNote)) {
        reject(proposal.id, proposal.action, 'topic-note-required', 'action=scoped 需要 topicNote（适用范围）');
        continue;
      }
    }
    if (proposal.action === 'update' || proposal.action === 'scoped' || proposal.action === 'archive') {
      if (row.status === 'dormant' && desired.status === 'active') {
        // 已经由 reviewReasons 走审批；ownerApproved 后可显式激活。
      }
      const plan = ensurePlan(proposal.id, proposal.action, proposal.reason);
      setDesired(plan, desired);
      if (raw?.meta?.dormant === true) {
        plan.forceLegacyDormant = true;
        plan.desired.status = 'dormant';
      }
    } else if (proposal.action === 'supersede') {
      const intoId = String(proposal.supersededBy || '').trim();
      if (intoId === proposal.id) {
        reject(proposal.id, proposal.action, 'invalid-supersede', 'supersededBy 不能指向自己');
        continue;
      }
      const intoRow = normalizedById.get(intoId);
      if (!intoRow || intoRow.deletedAt || isSystemEntry(intoRow)) {
        reject(proposal.id, proposal.action, 'invalid-supersede', `supersededBy 目标不存在/不可用：${intoId}`);
        continue;
      }
      const already = row.status === 'superseded' && String(row.supersededBy || '') === intoId;
      const plan = ensurePlan(proposal.id, proposal.action, proposal.reason);
      if (already) {
        plan.alreadyApplied = true;
      } else {
        if (row.status === 'superseded' || row.status === 'archived') {
          reject(proposal.id, proposal.action, 'status-invalid', `目标已是 ${row.status}，不能迁移为 superseded：${proposal.id}`);
          planMap.delete(proposal.id);
          continue;
        }
        setDesired(plan, desired);
        plan.desired.status = 'superseded';
        plan.desired.supersededBy = intoId;
      }
    } else if (proposal.action === 'merge') {
      const mergeIds = asArray(proposal.mergeIds).map(String);
      if (mergeIds.includes(proposal.id)) {
        reject(proposal.id, proposal.action, 'invalid-merge', 'mergeIds 不能包含主条目自身');
        continue;
      }
      if (row.status !== 'active' && !(row.status === 'dormant' && proposal.status === 'active')) {
        reject(proposal.id, proposal.action, 'status-invalid', `merge 主条目必须是 active（当前 ${row.status}）`);
        continue;
      }
      const oldRows = [];
      let mergeInvalid = '';
      for (const oldId of mergeIds) {
        const oldRow = normalizedById.get(oldId);
        if (!oldRow) { mergeInvalid = `merge 目标不存在：${oldId}`; break; }
        if (oldRow.deletedAt) { mergeInvalid = `merge 目标已软删：${oldId}`; break; }
        if (isSystemEntry(oldRow)) { mergeInvalid = `merge 目标为系统条目：${oldId}`; break; }
        if (oldRow.status === 'superseded' && String(oldRow.supersededBy || '') === proposal.id) { oldRows.push(oldRow); continue; }
        if (oldRow.status !== 'active' && oldRow.status !== 'dormant') {
          mergeInvalid = `merge 目标已是 ${oldRow.status}，不能并入：${oldId}`;
          break;
        }
        oldRows.push(oldRow);
      }
      if (mergeInvalid) {
        reject(proposal.id, proposal.action, 'invalid-merge', mergeInvalid);
        continue;
      }
      const missingBaseline = [proposal.id, ...mergeIds].filter((id) => !baselineIds.has(id));
      if (missingBaseline.length) {
        reject(proposal.id, proposal.action, 'baseline-missing', `没有基线快照，拒绝合并清理：${missingBaseline.join(', ')}`, { targetIds: missingBaseline });
        continue;
      }
      const primaryPlan = ensurePlan(proposal.id, proposal.action, proposal.reason);
      primaryPlan.desired.status = primaryPlan.desired.status || 'active';
      setDesired(primaryPlan, desired);
      if (raw?.meta?.dormant === true) {
        primaryPlan.forceLegacyDormant = true;
        primaryPlan.desired.status = 'dormant';
      }
      for (const oldId of mergeIds) {
        if (proposalIds.has(oldId) && oldId !== proposal.id) {
          // 后续同 id proposal 出现时拒绝，避免同一条目两套动作。
        }
        const oldPlan = ensurePlan(oldId, 'merge-supersede', proposal.reason);
        if (oldPlan.fromProposal) {
          reject(proposal.id, proposal.action, 'conflicting-proposals', `同一条目同时被其它 proposal 修改：${oldId}`);
          reject(oldId, oldPlan.actions.join('+'), 'conflicting-proposals', `同一条目同时被 merge 与其它 proposal 修改：${oldId}`);
          planMap.delete(oldId);
          continue;
        }
        const oldRow = normalizedById.get(oldId);
        if (!(oldRow.status === 'superseded' && String(oldRow.supersededBy || '') === proposal.id)) {
          oldPlan.desired.status = 'superseded';
          oldPlan.desired.supersededBy = proposal.id;
          oldPlan.fromMerge = true;
          // 旧版当时若缺来源，补 migration 记号；其余字段保持原样（历史保留）。
          if (!asArray(oldRow.sourceRefs).length) {
            oldPlan.desired.sourceRefs = markerSourceRef(oldRow, effectiveDay, 'migration');
          }
        } else {
          oldPlan.alreadyApplied = true;
        }
      }
      primaryPlan.fromProposal = true;
    }
    if (planMap.has(proposal.id)) planMap.get(proposal.id).fromProposal = true;
    proposalItems.push(proposal);
  }

  // 2) 自动/确定性迁移（不依赖模型建议、不需要审批，但同样需要基线）：
  //    - legacy meta.dormant → status dormant（同时去掉旧 meta 标记）
  //    - 缺来源 → migration / worklog / system 记号（已有 day 沿用）
  //    - 系统条目 halfLifeDays → 配置固定值
  for (const item of state.entries) {
    const { id, raw, row } = item;
    if (row.deletedAt) continue;
    if (isSystemEntry(row)) {
      const plan = planMap.get(id) || ensurePlan(id, 'migration-system', '系统条目固定半衰期与来源记号');
      plan.actions.push('migration-system');
      if (row.halfLifeDays !== options.systemHalfLifeDays) plan.desired.halfLifeDays = options.systemHalfLifeDays;
      if (!asArray(row.sourceRefs).length) {
        plan.desired.sourceRefs = markerSourceRef(row, effectiveDay, isWorklogMemoryId(id) ? 'worklog' : 'system');
      }
      if (Object.keys(plan.desired).length) plan.fromAuto = true;
      else if (!plan.fromProposal) planMap.delete(id);
      continue;
    }
    if (!['active', 'dormant'].includes(row.status)) continue;
    if (row.status === 'draft' || row.status === 'rejected') continue;
    const plan = planMap.get(id) || ensurePlan(id, 'migration-auto', '迁移自动补齐');
    if (raw?.meta?.dormant === true) {
      plan.forceLegacyDormant = true;
      plan.desired.status = 'dormant';
      plan.actions.push('migrate-legacy-dormant');
    }
    const approvedSourceRefs = plan.desired.sourceRefs;
    if (!asArray(row.sourceRefs).length && !asArray(approvedSourceRefs).length) {
      plan.desired.sourceRefs = markerSourceRef(row, effectiveDay, 'migration');
      plan.actions.push('migration-source-marker');
    }
    if (Object.keys(plan.desired).length) plan.fromAuto = true;
    else if (!plan.fromProposal) planMap.delete(id);
  }

  // 3) 计算实际差异 + 基线复核；没有基线不能覆盖。
  const updatePlans = [];
  for (const plan of [...planMap.values()].sort((a, b) => a.id.localeCompare(b.id))) {
    const row = normalizedById.get(plan.id);
    if (!row || row.deletedAt) {
      if (plan.fromProposal) reject(plan.id, plan.actions.join('+'), 'not-found', `条目不存在：${plan.id}`);
      continue;
    }
    if (isSystemEntry(row)) {
      // 系统条目自动计划允许；proposal 已被跳过。
    }
    if (!baselineIds.has(plan.id)) {
      if (plan.fromProposal || plan.fromAuto) reject(plan.id, plan.actions.join('+'), 'baseline-missing', `没有基线快照，拒绝迁移覆盖：${plan.id}`);
      continue;
    }
    const desired = { ...plan.desired };
    if (plan.forceLegacyDormant) desired.status = 'dormant';
    if (plan.alreadyApplied) {
      if (plan.fromProposal) idempotent.push({ id: plan.id, action: plan.actions.join('+'), code: 'already-applied' });
      continue;
    }
    const patch = compareUpdateFields(row, desired);
    if (plan.forceLegacyDormant) {
      // 即使 status 已经是 dormant，也要写一次以移除 raw meta.dormant。
      patch.status = 'dormant';
    }
    if (Object.keys(patch).length === 0) {
      if (plan.fromProposal) idempotent.push({ id: plan.id, action: plan.actions.join('+'), code: 'already-applied' });
      continue;
    }
    const sourceRefs = patch.sourceRefs || row.sourceRefs;
    if (!asArray(sourceRefs).length) {
      // 兼容性兜底：任何将被修改的条目都要带来源。
      patch.sourceRefs = markerSourceRef(row, effectiveDay, isSystemEntry(row) ? (isWorklogMemoryId(row.id) ? 'worklog' : 'system') : 'migration');
    }
    updatePlans.push({
      id: plan.id,
      action: plan.actions.filter(Boolean).join('+') || 'update',
      reason: plan.reasons.join('；') || '迁移回填',
      patch,
      system: isSystemEntry(row),
      groupId: '',
    });
  }

  // 4) 先降级旧版（superseded）再更新最终版/其它，避免同 topic 槽位门禁把合法清理挡住。
  updatePlans.sort((a, b) => {
    const rank = (plan) => (
      plan.patch.status === 'superseded'
      || plan.patch.status === 'archived'
      || plan.patch.status === 'dormant'
      || plan.patch.topicRole === 'scoped'
    ) ? 0 : 1;
    return (rank(a) - rank(b)) || a.id.localeCompare(b.id);
  });
  for (const plan of updatePlans) {
    const row = normalizedById.get(plan.id);
    const patch = { ...plan.patch };
    const callSourceRefs = patch.sourceRefs || row?.sourceRefs || markerSourceRef(plan.system ? { sourceDays: [] } : row || {}, effectiveDay, plan.system ? (isWorklogMemoryId(plan.id) ? 'worklog' : 'system') : 'migration');
    if (!patch.sourceRefs && !asArray(row?.sourceRefs).length) patch.sourceRefs = callSourceRefs;
    const audit = {
      migration: true,
      migrationRunId: normalizedRunId,
      migrationDay: effectiveDay,
      migrationAction: plan.action,
      migrationSource: 'memory-migrate',
    };
    try {
      const updated = await memory.update(plan.id, patch, {
        actor: 'migration',
        runId: normalizedRunId,
        sourceRefs: callSourceRefs,
        reason: plan.reason,
        migration: true,
        migrationAction: plan.action,
        system: plan.system === true,
        audit,
      });
      applied.push({
        id: plan.id,
        action: plan.action,
        changed: Object.keys(patch),
        status: updated.status,
        updatedAt: updated.updatedAt,
        lastConfirmedAt: updated.lastConfirmedAt,
        supersededBy: updated.supersededBy || undefined,
        system: plan.system === true,
      });
    } catch (error) {
      reject(plan.id, plan.action, error?.code || 'apply-failed', String(error?.message ?? error));
    }
  }

  const reviewPayload = {
    schema: MIGRATION_SCHEMAS.review,
    version: 1,
    runId: normalizedRunId,
    day: effectiveDay,
    generatedAt: atNow,
    readOnly: true,
    ownerApprovalNote: '本清单需主人审阅；工具不会自动批准。主人在 proposals 对应项显式写 ownerApproved:true 后重新执行 apply。',
    count: review.length,
    items: review,
  };
  const applyPayload = {
    schema: MIGRATION_SCHEMAS.apply,
    version: 1,
    runId: normalizedRunId,
    day: effectiveDay,
    generatedAt: atNow,
    sourceFile: sourceFile || undefined,
    minAutoConfidence: minConfidence,
    ok: errors.length === 0 && rejected.length === 0,
    complete: errors.length === 0 && rejected.length === 0 && review.length === 0,
    applied,
    idempotent,
    skipped,
    rejected,
    reviewCount: review.length,
    errors,
    baseline: { count: baselineIds.size, missing: rejected.filter((item) => item.code === 'baseline-missing').map((item) => item.id) },
    reviewFile: migrationRunDir(home, normalizedRunId) + '/review.json',
    applyFile: migrationRunDir(home, normalizedRunId) + '/apply.json',
  };
  writeMigrationRunState(home, normalizedRunId, 'review', reviewPayload);
  writeMigrationRunState(home, normalizedRunId, 'apply', applyPayload);
  return applyPayload;
}

function baselineEntryRawOwned(record, field) {
  // 只比较原条目里真实存在且有值的原始时间字段；缺失字段在规范化时会被填成当前时间，不参与对账。
  if (isObject(record?.raw)) return Object.prototype.hasOwnProperty.call(record.raw, field) && Number(record.raw[field]) > 0;
  return isObject(record?.entry) && Object.prototype.hasOwnProperty.call(record.entry, field) && Number(record.entry[field]) > 0;
}

function buildValidationReport({ home = '', runId = '', at = Date.now(), day = '', config: configOverride = null } = {}) {
  const target = resolveMigrationTarget({ home });
  const config = loadMigrationConfig(target.paths, configOverride || {});
  const options = migrationOptions(config, { now: () => at });
  const dayKey = day ? normalizeDayKey(day) : dayKeyOf(at, { rolloverHour: options.rolloverHour });
  const state = readEntryState(target.dirs);
  const baseline = readBaseline(target.dirs);
  const baselineById = baseline.byId;
  const rows = state.entries;
  const rowById = new Map(rows.map((item) => [item.id, item]));
  const currentIds = new Set(rows.map((item) => item.id));
  const nowState = readLatestRunState(home, runId);
  const gaps = [];
  const issuesById = new Map();
  const hardDeleteSuspects = [];
  const missingBaselineIds = [];
  const draftOrRejected = [];
  const legacyDormantRemaining = [];
  const timestampChanges = [];
  const addIssue = (id, issue, detail = '') => {
    if (!issuesById.has(id)) issuesById.set(id, { id, issues: [], detail: [] });
    const entry = issuesById.get(id);
    if (!entry.issues.includes(issue)) entry.issues.push(issue);
    if (detail) entry.detail.push(detail);
  };

  for (const baselineId of baselineById.keys()) {
    if (!currentIds.has(baselineId)) {
      hardDeleteSuspects.push(baselineId);
      addIssue(baselineId, 'hard-delete-suspected', `基线快照存在但当前 entries.jsonl 找不到：${baselineId}`);
    }
  }

  for (const item of rows) {
    const { id, raw, row } = item;
    const system = isSystemEntry(row);
    const deleted = Boolean(row.deletedAt);
    const historical = row.status === 'superseded' || row.status === 'archived';
    const isDraftRejected = row.status === 'draft' || row.status === 'rejected';
    const applicable = !deleted && !system && !historical && !isDraftRejected && (row.status === 'active' || row.status === 'dormant');
    if (!deleted && !baselineById.has(id)) {
      missingBaselineIds.push(id);
      addIssue(id, 'baseline-missing', '当前存量没有基线快照');
    }
    const baselineRecord = baselineById.get(id);
    if (baselineRecord && !deleted) {
      for (const field of ['createdAt', 'updatedAt', 'lastConfirmedAt', 'validFrom']) {
        if (!baselineEntryRawOwned(baselineRecord, field)) continue;
        if (Number(row[field]) !== Number(baselineRecord.entry?.[field])) {
          addIssue(id, `timestamp-changed:${field}`, `基线 ${baselineRecord.entry?.[field]} → 当前 ${row[field]}`);
          if (!timestampChanges.some((entry) => entry.id === id && entry.field === field)) {
            timestampChanges.push({ id, field, baseline: baselineRecord.entry?.[field], current: row[field] });
          }
        }
      }
    }
    if (raw?.meta?.dormant === true) {
      legacyDormantRemaining.push(id);
      addIssue(id, 'legacy-meta-dormant', '旧 meta.dormant 尚未迁为 status=dormant 并移除');
    }
    if (deleted) continue;
    if (isDraftRejected) {
      draftOrRejected.push(id);
      continue;
    }
    if (system) {
      if (row.halfLifeDays !== options.systemHalfLifeDays) {
        addIssue(id, 'system-halfLifeDays', `系统条目 halfLifeDays=${row.halfLifeDays}，应为配置 ${options.systemHalfLifeDays}`);
      }
      if (!asArray(row.sourceRefs).length) addIssue(id, 'sourceRefs', '系统条目缺来源（worklog/system 记号）');
      continue;
    }
    if (historical) {
      if (row.status === 'superseded' && row.supersededBy) {
        const targetRow = rowById.get(String(row.supersededBy));
        if (!targetRow) addIssue(id, 'supersededBy-missing-target', `supersededBy 指向不存在条目：${row.supersededBy}`);
      }
      continue;
    }
    if (!applicable) continue;
    if (!halfLifeValid(row.halfLifeDays)) addIssue(id, 'halfLifeDays', '缺合法 halfLifeDays（正整数或 -1）');
    if (!asArray(row.sourceRefs).length) addIssue(id, 'sourceRefs', '缺 sourceRefs（应至少 ∪ migration 记号）');
    const category = String(row.topicCategory || '').trim();
    if (!category) {
      addIssue(id, 'topicCategory', '缺 topicCategory');
    } else if (isStableTopicCategory(category) && !normalizeTopic(row.topic)) {
      addIssue(id, 'topic', `类别 ${category} 属于五类稳定事实，缺 topic`);
    }
    if (row.kind === 'open_loop' && row.status === 'active' && !isValidDay(String(row.reviewAt || '').trim())) {
      addIssue(id, 'reviewAt', 'active open_loop 缺合法 reviewAt');
    }
    if (row.topicRole === 'scoped' && !normalizeTopicNote(row.topicNote)) addIssue(id, 'topicNote', 'scoped 缺 topicNote');
    if (row.status === 'active' && row.supersededBy) addIssue(id, 'superseded-by-active', 'active 条目不应带 supersededBy');
  }

  // 同 topic 多 active current（scoped 例外）。
  const conflictMap = new Map();
  for (const item of rows) {
    const row = item.row;
    if (row.deletedAt || isSystemEntry(row) || row.status !== 'active') continue;
    if (!isStableTopicCategory(row.topicCategory) || !normalizeTopic(row.topic) || row.topicRole === 'scoped') continue;
    const topic = normalizeTopic(row.topic);
    if (!conflictMap.has(topic)) conflictMap.set(topic, []);
    conflictMap.get(topic).push(row.id);
  }
  const conflicts = [];
  for (const [topic, entryIds] of conflictMap) {
    if (entryIds.length > 1) {
      conflicts.push({ topic, entryIds: entryIds.slice().sort() });
      for (const id of entryIds) addIssue(id, 'topic-slot-conflict', `同 topic 多条 active current：${topic}`);
    }
  }

  for (const entry of issuesById.values()) {
    gaps.push(entry);
  }
  const reviewPending = asArray(nowState.review?.items);
  const baselineCount = baselineById.size;
  const totalNotDecreased = rows.length >= baselineCount;
  const passed = gaps.length === 0
    && hardDeleteSuspects.length === 0
    && draftOrRejected.length === 0
    && legacyDormantRemaining.length === 0
    && totalNotDecreased
    && reviewPending.length === 0;
  return {
    schema: MIGRATION_SCHEMAS.validate,
    version: 1,
    generatedAt: at,
    day: dayKey,
    readOnly: true,
    runId: String(nowState.runId || runId || ''),
    passed,
    ok: passed,
    baseline: { count: baselineCount, file: baseline.file },
    totals: { currentEntries: rows.length, baselineEntries: baselineCount, notDecreased: totalNotDecreased },
    hardDeleteSuspects,
    totalNotDecreased,
    missingBaselineIds,
    gaps,
    gapsCount: gaps.length,
    conflicts,
    draftOrRejected,
    legacyDormantRemaining,
    dormantCount: rows.filter((item) => !item.row.deletedAt && item.row.status === 'dormant').length,
    timestampsChanged: timestampChanges,
    reviewPending: {
      runId: nowState.runId || '',
      count: reviewPending.length,
      items: reviewPending.map((item) => ({ id: item.id, action: item.action, reviewReasons: item.reviewReasons })),
    },
    oldestOpenLoopDue: rows
      .filter((item) => !item.row.deletedAt && !isSystemEntry(item.row) && item.row.status === 'active' && item.row.kind === 'open_loop' && isValidDay(String(item.row.reviewAt || '').trim()))
      .map((item) => ({ id: item.id, reviewAt: item.row.reviewAt, dueAt: Date.parse(`${item.row.reviewAt}T00:00:00`) }))
      .sort((a, b) => a.dueAt - b.dueAt || a.id.localeCompare(b.id))
      .slice(0, 10),
  };
}

export function validateMigration({ home = '', runId = '', at = Date.now(), day = '', config: configOverride = null } = {}) {
  return buildValidationReport({ home, runId, at, day, config: configOverride });
}

/** 给 CLI doctor 汇总用：读取当前迁移状态摘要（只读）。 */
export function migrationStatus({ home = '', runId = '' } = {}) {
  const latest = readLatestRunState(home, runId);
  return {
    runId: latest.runId,
    reviewCount: asArray(latest.review?.items).length,
    apply: latest.apply ? { ok: latest.apply.ok, appliedCount: asArray(latest.apply.applied).length, rejectedCount: asArray(latest.apply.rejected).length, reviewCount: asArray(latest.review?.items).length } : null,
  };
}
