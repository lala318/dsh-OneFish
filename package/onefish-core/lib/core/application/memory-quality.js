/**
 * 记忆质量度量（ADR-0011 §9，阶段 3）：只读，供 doctor 与日终质量报告共用。
 *
 * 只计算与告警，不删除、不合并、不改状态；处理仍走复审 / 主人 / 整理分身。
 * 所有指标从两侧读取：
 *   - memory.entries：当前条目盘面（近重复、冲突、tier、复审、超期、dormant）；
 *   - memory.auditChanges：changes.jsonl（新 topic 首次出现、拒绝计数）；
 *   - memory run store：主人待裁清单（日终按当日文件，doctor 汇总全部天）。
 *
 * 口径（实现时配置，默认宽松，见 config.memory.quality）：
 *   - 近重复：active 非系统条目两两词面相似 >= similarity.lexicalMinScore，
 *     加最多 duplicateSeedLimit 个 seed 的 memory.findSimilar 向量候选；
 *     同一阈值与 §3 粗筛一致；按「至少一边是五类稳定事实」分强/弱；计数是去重 pair 数。
 *   - 新 topic：changes.jsonl 里 add/update/supersede/merge 落库后的 topic 首次出现时间；
 *     没有审计的存量条目退回 createdAt；按报告期过滤（日终报告固定当日 1 天）。
 *   - 同 topic 候选被拒：op=reject 审计中 code 为槽位/关系门禁的条数（另给拒绝总数和 code 分布）。
 *   - 同 topic 冲突：五类稳定事实的 active current 同 topic > 1 的组数；scoped 并存单独列。
 *   - 超期 open_loop：active open_loop 中 reviewAt < 今天（严格早于今天）的条数 +
 *     缺/非法 reviewAt 的异常数（total = overdue + missingReviewAt）；reviewAt=今天单列 dueToday。
 *   - 复审到期：active 中半衰期按 lastConfirmedAt + halfLifeDays 已到期，与 reviewAt<=今天
 *     的 open_loop 分开计数；total 为去重条目数。
 *   - tier 用量：live 非系统 active 条数；active 层字数口径与配额一致（按码点）。
 *   - pending：日终报告取 <day>.pending.jsonl；doctor 汇总全部 pending 文件。
 */
import { dayKeyOf, dayStart, dayEnd, shiftDay, normalizeDayKey } from '../domain/day.js';
import { DEFAULT_CONFIG } from '../domain/config.js';
import {
  isStableTopicCategory,
  isSystemEntry,
  entryChars,
  isValidDay,
  lexicalSimilarity,
  normalizeTopic,
} from '../domain/memory-rules.js';

const DAY_MS = 86400000;

/** 槽位 / 关系门禁拒绝码（同 topic 候选被拒口径；可随新增 code 扩展）。 */
export const SLOT_RELATION_REJECT_CODES = Object.freeze([
  'topic-slot-conflict',
  'scoped-reason-required',
  'relation-required',
  'relation-entailment',
  'relation-contradiction',
  'relation-inactive-candidate',
  'relation-target-mismatch',
  'neutral-reason-required',
  'invalid-relation',
]);

const SLOT_RELATION_SET = new Set(SLOT_RELATION_REJECT_CODES);
const ACCEPTED_TOPIC_OPS = new Set(['add', 'update', 'supersede', 'merge']);

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function round4(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Number(n.toFixed(4)) : 0;
}

function clip(value, max = 120) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function resolveOptions(config) {
  const base = DEFAULT_CONFIG.memory.quality;
  const source = isObject(config?.memory) ? config.memory : {};
  const q = isObject(source.quality) ? source.quality : base;
  const sim = isObject(source.similarity) ? source.similarity : {};
  const positive = (value, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? fallback : Math.max(0, Number.isFinite(n) ? Math.round(n) : fallback);
  };
  const int = (value, fallback, min = 0) => {
    const n = Number(value);
    if (!Number.isInteger(n)) return fallback;
    return Math.max(min, n);
  };
  const ratio = (value, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : fallback;
  };
  return {
    rolloverHour: Number.isInteger(config?.rolloverHour) ? config.rolloverHour : 4,
    similarity: {
      topK: int(sim.topK, DEFAULT_CONFIG.memory.similarity.topK, 1),
      lexicalMinScore: Number.isFinite(Number(sim.lexicalMinScore))
        ? Math.max(0, Math.min(1, Number(sim.lexicalMinScore)))
        : DEFAULT_CONFIG.memory.similarity.lexicalMinScore,
    },
    quality: {
      periodDays: int(q.periodDays, base.periodDays, 0),
      duplicateSeedLimit: int(q.duplicateSeedLimit, base.duplicateSeedLimit, 0),
      duplicateListLimit: int(q.duplicateListLimit, base.duplicateListLimit, 1),
      warnNearDuplicateStrong: int(q.warnNearDuplicateStrong, base.warnNearDuplicateStrong, 0),
      warnNearDuplicateWeak: int(q.warnNearDuplicateWeak, base.warnNearDuplicateWeak, 0),
      warnNewTopics: int(q.warnNewTopics, base.warnNewTopics, 0),
      warnSameTopicRejected: int(q.warnSameTopicRejected, base.warnSameTopicRejected, 0),
      warnConflicts: int(q.warnConflicts, base.warnConflicts, 0),
      warnOverdueOpenLoops: int(q.warnOverdueOpenLoops, base.warnOverdueOpenLoops, 0),
      warnMissingReviewAt: int(q.warnMissingReviewAt, base.warnMissingReviewAt, 0),
      warnActiveEntryRatio: ratio(q.warnActiveEntryRatio, base.warnActiveEntryRatio),
      warnActiveCharRatio: ratio(q.warnActiveCharRatio, base.warnActiveCharRatio),
      warnReviewDue: int(q.warnReviewDue, base.warnReviewDue, 0),
      warnDormant: int(q.warnDormant, base.warnDormant, 0),
      warnPending: int(q.warnPending, base.warnPending, 0),
    },
  };
}

function buildPeriod({ day = '', periodDays, at, rolloverHour, defaultPeriodDays }) {
  const hour = { rolloverHour };
  if (day) {
    let days = Number(periodDays);
    if (!Number.isFinite(days) || days < 1) days = 1;
    days = Math.max(1, Math.floor(days));
    const fromDay = shiftDay(day, -(days - 1), hour);
    return {
      kind: days === 1 ? 'day' : 'window',
      from: fromDay,
      to: day,
      days,
      fromAt: dayStart(fromDay, hour),
      toAt: dayEnd(day, hour),
    };
  }
  let days = Number(periodDays);
  if (!Number.isFinite(days) || days < 0) days = 0;
  if (days === 0 && Number(defaultPeriodDays) > 0) days = Math.floor(Number(defaultPeriodDays));
  const currentDay = dayKeyOf(at, hour);
  if (days > 0) {
    const fromDay = shiftDay(currentDay, -(days - 1), hour);
    return {
      kind: 'window',
      from: fromDay,
      to: currentDay,
      days,
      fromAt: dayStart(fromDay, hour),
      toAt: dayEnd(currentDay, hour),
    };
  }
  return {
    kind: 'all',
    from: '',
    to: currentDay,
    days: 0,
    fromAt: 0,
    toAt: Number.MAX_SAFE_INTEGER,
  };
}

function recordDay(row, rolloverHour) {
  const day = String(row?.day ?? '').trim();
  if (isValidDay(day)) return day;
  const at = Number(row?.at);
  return Number.isFinite(at) && at > 0 ? dayKeyOf(at, { rolloverHour }) : '';
}

function inPeriodDay(period, day) {
  if (period.kind === 'all') return true;
  return Boolean(day) && day >= period.from && day <= period.to;
}

function inPeriodAt(period, at) {
  if (period.kind === 'all') return true;
  return Number(at) >= period.fromAt && Number(at) < period.toAt;
}

/** 人读的一行摘要（doctor 与 plugin.log 共用）。 */
export function formatQualitySummary(report) {
  const m = report?.metrics || {};
  const nd = m.nearDuplicates || {};
  const nt = m.newTopics || {};
  const rej = m.rejections || {};
  const conflicts = m.conflicts || {};
  const five = conflicts.fiveCategory || {};
  const scoped = conflicts.scoped || {};
  const open = m.overdueOpenLoops || {};
  const tiers = m.tiers || {};
  const core = tiers.core || {};
  const active = tiers.active || {};
  const knowledge = tiers.knowledge || {};
  const reviewDue = m.reviewDue || {};
  const dormant = m.dormant || {};
  const pending = m.pending || {};
  const period = report?.period || {};
  const day = report?.day || report?.asOfDay || '当前';
  const periodLabel = period.kind === 'all'
    ? '全部'
    : (period.kind === 'day' ? period.from : `${period.from}..${period.to}`);
  return [
    `记忆质量报告 ${day}（报告期 ${periodLabel}）`,
    `近重复 强${Number(nd.strong) || 0}/弱${Number(nd.weak) || 0}`,
    `新 topic ${Number(nt.count) || 0}`,
    `同 topic 候选被拒 ${Number(rej.sameTopic) || 0}（拒绝共 ${Number(rej.total) || 0}）`,
    `同 topic 冲突 ${Number(five.count) || 0} 组`,
    `显式 scoped 并存 ${Number(scoped.coexistGroups) || 0} 组/${Number(scoped.count) || 0} 条`,
    `超期 open_loop ${Number(open.overdue) || 0}（缺 reviewAt ${Number(open.missingReviewAt) || 0}，合计 ${Number(open.total) || 0}）`,
    `复审到期 ${Number(reviewDue.total) || 0}（half-life ${Number(reviewDue.halfLifeDue) || 0}/reviewAt ${Number(reviewDue.reviewAtDue) || 0}）`,
    `dormant ${Number(dormant.count) || 0}`,
    `tier core ${Number(core.count) || 0}/active ${Number(active.count) || 0}（${Number(active.chars) || 0}/${Number(active.maxChars) || 0} 字，配额 ${Number(active.count) || 0}/${Number(active.maxEntries) || 0}）/knowledge ${Number(knowledge.count) || 0}`,
    `待裁 ${Number(pending.count) || 0}`,
  ].join('；');
}

export function createMemoryQualityService({
  memory,
  runStore = null,
  config = {},
  now = () => Date.now(),
  logger = () => {},
  logLine = null,
} = {}) {
  if (!memory) throw new Error('memory is required');
  const options = resolveOptions(config);
  const qopts = options.quality;

  function safeEntries() {
    try {
      return asArray(memory.entries({ status: 'all' })).filter((row) => row && !row.deletedAt);
    } catch (error) {
      logger(`质量度量读取条目失败：${error?.message ?? error}`);
      return [];
    }
  }

  function safeAudit() {
    try {
      return asArray(typeof memory.auditChanges === 'function' ? memory.auditChanges() : [])
        .filter((row) => isObject(row));
    } catch (error) {
      logger(`质量度量读取审计失败：${error?.message ?? error}`);
      return [];
    }
  }

  function readPending(day = '') {
    if (!runStore) return { rows: [], byDay: [] };
    try {
      if (day && typeof runStore.readPending === 'function') {
        const rows = asArray(runStore.readPending(day)).map((row) => ({ day, ...row }));
        return { rows, byDay: [{ day, count: rows.length }] };
      }
      if (typeof runStore.readAllPending === 'function') {
        const rows = asArray(runStore.readAllPending());
        const map = new Map();
        for (const row of rows) {
          const key = String(row?.day || '');
          map.set(key, (map.get(key) || 0) + 1);
        }
        return {
          rows,
          byDay: [...map.entries()].map(([key, count]) => ({ day: key, count })).sort((a, b) => a.day.localeCompare(b.day)),
        };
      }
    } catch (error) {
      logger(`质量度量读取待裁清单失败：${error?.message ?? error}`);
    }
    return { rows: [], byDay: [] };
  }

  function newTopicMetric(rows, audit, period) {
    // 优先审计：add/update/supersede/merge 落库后的 topic 首次出现时间。
    const firstSeen = new Map();
    for (const row of audit) {
      if (!ACCEPTED_TOPIC_OPS.has(String(row.op || ''))) continue;
      const after = row.after;
      if (!after || isSystemEntry(after)) continue;
      const topic = normalizeTopic(after.topic);
      if (!topic) continue;
      const at = Number(row.at);
      if (!Number.isFinite(at) || at <= 0) continue;
      const current = firstSeen.get(topic);
      if (current === undefined || at < current) firstSeen.set(topic, at);
    }
    // 没有审计的存量条目（迁移前/直接写入）退回 createdAt；已有审计的 topic 不用 createdAt 倒填。
    for (const row of rows) {
      if (isSystemEntry(row)) continue;
      const topic = normalizeTopic(row.topic);
      if (!topic || firstSeen.has(topic)) continue;
      const at = Number(row.createdAt) || Number(row.updatedAt) || 0;
      if (at > 0) firstSeen.set(topic, at);
    }
    const items = [...firstSeen.entries()]
      .filter(([, at]) => inPeriodAt(period, at))
      .sort((a, b) => (a[1] - b[1]) || a[0].localeCompare(b[0]))
      .map(([topic, at]) => ({ topic, firstSeen: at, day: dayKeyOf(at, { rolloverHour: options.rolloverHour }) }));
    return {
      count: items.length,
      topics: items.map((item) => item.topic).slice(0, 200),
      items: items.slice(0, qopts.duplicateListLimit),
    };
  }

  function rejectionMetric(audit, period) {
    const rejectRows = audit.filter((row) => String(row.op || '') === 'reject');
    const inPeriod = rejectRows.filter((row) => inPeriodDay(period, recordDay(row, options.rolloverHour)));
    const byCode = {};
    let sameTopic = 0;
    for (const row of inPeriod) {
      const code = String(row.code || 'unknown');
      byCode[code] = (byCode[code] || 0) + 1;
      if (SLOT_RELATION_SET.has(code)) sameTopic += 1;
    }
    return {
      total: inPeriod.length,
      sameTopic,
      other: inPeriod.length - sameTopic,
      byCode,
      codes: Object.keys(byCode).sort(),
    };
  }

  function conflictMetric(rows) {
    const stable = rows.filter((row) => (
      row.status === 'active'
      && row.topic
      && isStableTopicCategory(row.topicCategory)
      && !isSystemEntry(row)
    ));
    const groups = new Map();
    for (const row of stable) {
      const topic = normalizeTopic(row.topic);
      if (!topic) continue;
      if (!groups.has(topic)) groups.set(topic, { current: [], scoped: [] });
      const group = groups.get(topic);
      if (String(row.topicRole || 'current') === 'scoped') group.scoped.push(row);
      else group.current.push(row);
    }
    const conflictGroups = [];
    const scopedGroups = [];
    let scopedCount = 0;
    for (const [topic, group] of groups) {
      if (group.current.length > 1) {
        conflictGroups.push({
          topic,
          count: group.current.length,
          extraEntries: group.current.length - 1,
          entryIds: group.current.map((row) => row.id),
        });
      }
      if (group.scoped.length) {
        scopedCount += group.scoped.length;
        scopedGroups.push({
          topic,
          count: group.scoped.length,
          coexist: group.current.length + group.scoped.length > 1,
          currentIds: group.current.map((row) => row.id),
          scopedIds: group.scoped.map((row) => row.id),
        });
      }
    }
    conflictGroups.sort((a, b) => b.extraEntries - a.extraEntries || a.topic.localeCompare(b.topic));
    scopedGroups.sort((a, b) => a.topic.localeCompare(b.topic));
    return {
      fiveCategory: {
        count: conflictGroups.length,
        extraEntries: conflictGroups.reduce((sum, item) => sum + item.extraEntries, 0),
        groups: conflictGroups.slice(0, qopts.duplicateListLimit),
      },
      scoped: {
        count: scopedCount,
        groups: scopedGroups.length,
        coexistGroups: scopedGroups.filter((item) => item.coexist).length,
        items: scopedGroups.slice(0, qopts.duplicateListLimit),
      },
    };
  }

  function openLoopMetric(rows, at) {
    const today = dayKeyOf(at, { rolloverHour: options.rolloverHour });
    const overdueItems = [];
    const missingItems = [];
    const dueTodayItems = [];
    for (const row of rows) {
      if (row.status !== 'active' || row.kind !== 'open_loop') continue;
      const reviewAt = String(row.reviewAt ?? '').trim();
      if (!isValidDay(reviewAt)) {
        missingItems.push(row);
      } else if (reviewAt < today) {
        overdueItems.push(row);
      } else if (reviewAt === today) {
        dueTodayItems.push(row);
      }
    }
    const compact = (row) => ({ id: row.id, text: clip(row.text), reviewAt: row.reviewAt || '' });
    return {
      total: overdueItems.length + missingItems.length,
      overdue: overdueItems.length,
      missingReviewAt: missingItems.length,
      dueToday: dueTodayItems.length,
      items: [...overdueItems, ...missingItems].slice(0, qopts.duplicateListLimit).map(compact),
    };
  }

  function reviewDueMetric(rows, at) {
    const today = dayKeyOf(at, { rolloverHour: options.rolloverHour });
    const halfLifeIds = new Set();
    const reviewAtIds = new Set();
    for (const row of rows) {
      if (row.status !== 'active' || isSystemEntry(row)) continue;
      if (Number.isInteger(row.halfLifeDays) && row.halfLifeDays > 0) {
        const dueAt = (Number(row.lastConfirmedAt) || 0) + row.halfLifeDays * DAY_MS;
        if (dueAt <= at) halfLifeIds.add(row.id);
      }
      if (row.kind === 'open_loop') {
        const reviewAt = String(row.reviewAt ?? '').trim();
        if (isValidDay(reviewAt) && reviewAt <= today) reviewAtIds.add(row.id);
      }
    }
    const totalIds = new Set([...halfLifeIds, ...reviewAtIds]);
    let both = 0;
    for (const id of halfLifeIds) if (reviewAtIds.has(id)) both += 1;
    return {
      total: totalIds.size,
      halfLifeDue: halfLifeIds.size,
      reviewAtDue: reviewAtIds.size,
      both,
    };
  }

  async function nearDuplicateMetric(rows) {
    const activeRows = rows.filter((row) => row.status === 'active' && !isSystemEntry(row));
    const pairMap = new Map();
    const addPair = (left, right, similarity, source) => {
      if (!left || !right || left.id === right.id) return;
      if (left.status !== 'active' || right.status !== 'active') return;
      const [leftId, rightId] = [left.id, right.id].sort();
      const key = `${leftId}+${rightId}`;
      const score = Number(similarity) || 0;
      const existing = pairMap.get(key);
      if (existing && existing.similarity >= score) return;
      pairMap.set(key, {
        entryIds: [leftId, rightId],
        similarity: round4(score),
        source,
        strong: isStableTopicCategory(left.topicCategory) || isStableTopicCategory(right.topicCategory),
      });
    };
    const rowText = (row) => `${row.text} ${asArray(row.tags).join(' ')}`.trim();
    for (let i = 0; i < activeRows.length; i += 1) {
      for (let j = i + 1; j < activeRows.length; j += 1) {
        const similarity = lexicalSimilarity(rowText(activeRows[i]), rowText(activeRows[j]));
        if (similarity >= options.similarity.lexicalMinScore) {
          addPair(activeRows[i], activeRows[j], similarity, 'lexical');
        }
      }
    }
    let degraded = false;
    let degradeReason = '';
    const byId = new Map(activeRows.map((row) => [row.id, row]));
    if (qopts.duplicateSeedLimit > 0 && typeof memory.findSimilar === 'function') {
      const seeds = activeRows.slice(0, qopts.duplicateSeedLimit);
      for (const seed of seeds) {
        try {
          const similar = await memory.findSimilar(rowText(seed), {
            excludeIds: [seed.id],
            limit: Math.max(options.similarity.topK + 3, 5),
          });
          if (similar?.degraded) {
            degraded = true;
            degradeReason = similar.degradeReason || degradeReason || 'vector-unavailable';
          }
          for (const candidate of asArray(similar?.candidates)) {
            const other = byId.get(candidate.id);
            if (!other) continue;
            addPair(seed, other, candidate.similarity, candidate.source || 'similar');
          }
        } catch (error) {
          degraded = true;
          degradeReason = String(error?.message ?? error).slice(0, 160);
        }
      }
    } else if (typeof memory.findSimilar !== 'function') {
      degraded = true;
      degradeReason = 'find-similar-unavailable';
    }
    const pairs = [...pairMap.values()].sort((a, b) => (b.similarity - a.similarity) || a.entryIds.join('+').localeCompare(b.entryIds.join('+')));
    const entries = new Set();
    for (const pair of pairs) for (const id of pair.entryIds) entries.add(id);
    return {
      degraded,
      degradeReason,
      metric: {
        total: pairs.length,
        strong: pairs.filter((pair) => pair.strong).length,
        weak: pairs.filter((pair) => !pair.strong).length,
        entries: entries.size,
        pairs: pairs.slice(0, qopts.duplicateListLimit),
      },
    };
  }

  function tierMetric(rows) {
    const live = rows.filter((row) => !isSystemEntry(row));
    const quotaRows = live.filter((row) => row.tier === 'active' && row.status === 'active');
    const chars = quotaRows.reduce((sum, row) => sum + entryChars(row.text), 0);
    const maxEntries = Number(config?.memory?.activeMaxEntries) || DEFAULT_CONFIG.memory.activeMaxEntries;
    const maxChars = Number(config?.memory?.activeMaxChars) || DEFAULT_CONFIG.memory.activeMaxChars;
    const countOf = (tier) => live.filter((row) => row.tier === tier && row.status === 'active').length;
    const totalOf = (tier) => live.filter((row) => row.tier === tier).length;
    return {
      core: { count: countOf('core'), total: totalOf('core') },
      active: {
        count: quotaRows.length,
        chars,
        total: totalOf('active'),
        maxEntries,
        maxChars,
        remainingEntries: Math.max(0, maxEntries - quotaRows.length),
        remainingChars: Math.max(0, maxChars - chars),
        entryRatio: maxEntries > 0 ? round4(quotaRows.length / maxEntries) : 0,
        charRatio: maxChars > 0 ? round4(chars / maxChars) : 0,
        overEntries: quotaRows.length > maxEntries,
        overChars: chars > maxChars,
      },
      knowledge: { count: countOf('knowledge'), total: totalOf('knowledge') },
    };
  }

  function warningsFor(metrics) {
    const warnings = [];
    const add = (metric, value, threshold, label) => {
      if (Number(value) > Number(threshold)) {
        warnings.push({
          metric,
          value: Number(value),
          threshold: Number(threshold),
          message: `${label} ${value} 超过阈值 ${threshold}`,
        });
      }
    };
    add('nearDuplicates.strong', metrics.nearDuplicates.strong, qopts.warnNearDuplicateStrong, '近重复（强）');
    add('nearDuplicates.weak', metrics.nearDuplicates.weak, qopts.warnNearDuplicateWeak, '近重复（弱）');
    add('newTopics.count', metrics.newTopics.count, qopts.warnNewTopics, '新 topic');
    add('rejections.sameTopic', metrics.rejections.sameTopic, qopts.warnSameTopicRejected, '同 topic 候选被拒');
    add('conflicts.fiveCategory.count', metrics.conflicts.fiveCategory.count, qopts.warnConflicts, '同 topic 冲突组');
    add('overdueOpenLoops.total', metrics.overdueOpenLoops.total, qopts.warnOverdueOpenLoops, '超期 open_loop（含缺 reviewAt）');
    add('overdueOpenLoops.missingReviewAt', metrics.overdueOpenLoops.missingReviewAt, qopts.warnMissingReviewAt, '缺 reviewAt 的 open_loop');
    add('tiers.active.entryRatio', metrics.tiers.active.entryRatio, qopts.warnActiveEntryRatio, 'active 条数配额占比');
    add('tiers.active.charRatio', metrics.tiers.active.charRatio, qopts.warnActiveCharRatio, 'active 字数配额占比');
    add('reviewDue.total', metrics.reviewDue.total, qopts.warnReviewDue, '复审到期');
    add('dormant.count', metrics.dormant.count, qopts.warnDormant, 'dormant');
    add('pending.count', metrics.pending.count, qopts.warnPending, '主人待裁');
    return warnings;
  }

  async function compute({ day = '', at: atInput, periodDays } = {}) {
    const at = Number(atInput ?? now());
    const reportDay = day ? normalizeDayKey(day) : '';
    const period = buildPeriod({
      day: reportDay,
      periodDays,
      at,
      rolloverHour: options.rolloverHour,
      defaultPeriodDays: qopts.periodDays,
    });
    const allRows = safeEntries();
    const rows = allRows.filter((row) => !row.deletedAt);
    const audit = safeAudit();
    const pending = readPending(reportDay);

    const near = await nearDuplicateMetric(rows);
    const metrics = {
      nearDuplicates: near.metric,
      newTopics: newTopicMetric(rows, audit, period),
      rejections: rejectionMetric(audit, period),
      conflicts: conflictMetric(rows),
      overdueOpenLoops: openLoopMetric(rows, at),
      tiers: tierMetric(rows),
      reviewDue: reviewDueMetric(rows, at),
      dormant: { count: rows.filter((row) => row.status === 'dormant').length },
      pending: {
        count: pending.rows.length,
        days: pending.byDay.slice(0, qopts.duplicateListLimit),
      },
    };
    const report = {
      schema: 'onefish-memory-quality-v1',
      version: 1,
      readOnly: true,
      day: reportDay,
      generatedAt: at,
      asOfDay: dayKeyOf(at, { rolloverHour: options.rolloverHour }),
      period,
      similarity: { degraded: near.degraded, reason: near.degradeReason || undefined },
      sampling: {
        duplicateSeedLimit: qopts.duplicateSeedLimit,
        duplicateListLimit: qopts.duplicateListLimit,
      },
      thresholds: {
        nearDuplicateStrong: qopts.warnNearDuplicateStrong,
        nearDuplicateWeak: qopts.warnNearDuplicateWeak,
        newTopics: qopts.warnNewTopics,
        sameTopicRejected: qopts.warnSameTopicRejected,
        conflicts: qopts.warnConflicts,
        overdueOpenLoops: qopts.warnOverdueOpenLoops,
        missingReviewAt: qopts.warnMissingReviewAt,
        activeEntryRatio: qopts.warnActiveEntryRatio,
        activeCharRatio: qopts.warnActiveCharRatio,
        reviewDue: qopts.warnReviewDue,
        dormant: qopts.warnDormant,
        pending: qopts.warnPending,
      },
      metrics,
      warnings: [],
    };
    report.warnings = warningsFor(metrics);
    return report;
  }

  function summary(report) {
    return formatQualitySummary(report);
  }

  async function report({ day = '', at: atInput } = {}) {
    const key = normalizeDayKey(day);
    // 日终报告固定按该逻辑日 1 天作为新 topic / 拒绝统计窗口；其余指标为生成时点快照。
    const value = await compute({ day: key, at: atInput, periodDays: 1 });
    const file = runStore && typeof runStore.writeQuality === 'function'
      ? runStore.writeQuality(key, value)
      : '';
    const line = summary(value);
    try {
      if (typeof logLine === 'function') logLine(line);
      else logger(line);
    } catch {}
    if (file) {
      try { logger(`记忆质量报告已写入：${file}`); } catch {}
    }
    return { ...value, file };
  }

  function read(day = '') {
    if (!runStore || typeof runStore.readQuality !== 'function') return null;
    try { return runStore.readQuality(normalizeDayKey(day)); } catch { return null; }
  }

  return { compute, report, summary, read, options };
}
