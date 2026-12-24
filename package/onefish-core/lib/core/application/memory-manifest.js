/**
 * 日终整理清单（ADR-0011 §8，阶段 2）。
 *
 * 代码在创建整理分身会话之前生成清单，落盘 state/memory-runs/<day>.manifest.json，
 * 并被 memory MCP 进程读取（校验 memory_apply_ops 的清单项引用/来源）。清单只做
 * 「把材料摆给模型」：候选/相似度不是结论，关系判定仍由整理模型在 op 里给出。
 *
 * 清单至少包含：
 *   - 今日新消息项（按 seq 引用 memory_day_read 的 daily input）
 *   - 既有 topic 候选（现行版/并存版）
 *   - 相关旧条（同 topic / 向量或词面相似候选）
 *   - 到期复审项（半衰期到期 + reviewAt 到期/超期 open_loop；按到期时间排序、分批上限可配）
 *   - 重复/冲突候选（同 topic 多 active current、近重复；强弱区分）
 *
 * 清单生成是幂等的：同一 day + sourceHash（无则按当日输入 hash）得到同一 runId，
 * 内容一致时不重写文件。
 */
import { dayKeyOf, dayStart, normalizeDayKey } from '../domain/day.js';
import { DEFAULT_CONFIG } from '../domain/config.js';
import {
  isStableTopicCategory,
  isSystemEntry,
  lexicalSimilarity,
  normalizeTopic,
} from '../domain/memory-rules.js';
import { retentionOf } from '../domain/memory-score.js';

const DAY = 86400000;
/**
 * related 检索/名额预算：
 *   - findSimilar 单次内部按 topK 截断（默认约 8 条），整日长文还会稀释
 *     「只在某条消息里出现」的语义（如贴纸/动作梗），因此整日查一次后再按单条消息
 *     补查取并集（同 id 取最高相似度，来源合并为 hybrid）。
 *   - 查询次数/长度封顶，最终 related 条数仍由 manifestRelatedLimit 封顶，不放大清单。
 */
const RELATED_MESSAGE_QUERY_LIMIT = 160;
const RELATED_MESSAGE_QUERY_MAX_CHARS = 600;
/** related 总上限内给无 topic 的 knowledge/非稳定类别候补留的弹性名额比例。 */
const RELATED_ELASTIC_QUOTA_DIVISOR = 3;
/** 近重复比对池上限（沿用原值：related + 到期 + 冲突 + topic 现行版）。 */
const DUPLICATE_POOL_LIMIT = 40;

function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

/** 先做 well-formed 防御：运行时支持 toWellFormed 就用，否则替换孤立代理码元。 */
function wellFormedText(text) {
  const value = String(text ?? '');
  if (typeof value.toWellFormed === 'function') return value.toWellFormed();
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (Number.isInteger(next) && next >= 0xdc00 && next <= 0xdfff) {
        out += value[i] + value[i + 1];
        i += 1;
      } else {
        out += '\uFFFD';
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += '\uFFFD';
    } else {
      out += value[i];
    }
  }
  return out;
}

/** 按码点截断（不追加省略号），用于相似检索 query / 错误摘要等纯文本裁剪。 */
function sliceCodePoints(value, max) {
  const chars = Array.from(wellFormedText(value));
  return chars.length > max ? chars.slice(0, max).join('') : chars.join('');
}

/** 按码点截断，绝不切在 UTF-16 代理对中间；长度语义仍是最多 max 个码点 + …。 */
function clip(text, max = 140) {
  const value = wellFormedText(text).replace(/\s+/g, ' ').trim();
  const chars = Array.from(value);
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : value;
}

function hashText(text) {
  let h = 2166136261;
  const src = String(text ?? '');
  for (let i = 0; i < src.length; i += 1) {
    h ^= src.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

function resolveOptions(config) {
  const base = DEFAULT_CONFIG.memory;
  const source = config && typeof config === 'object' && config.memory && typeof config.memory === 'object'
    ? config.memory
    : (config && typeof config === 'object' ? config : {});
  const sim = source.similarity && typeof source.similarity === 'object' ? source.similarity : {};
  return {
    rolloverHour: Number.isInteger(config?.rolloverHour) ? config.rolloverHour : 4,
    reviewBatchLimit: positiveInt(source.reviewBatchLimit, base.reviewBatchLimit),
    manifestTopicLimit: positiveInt(source.manifestTopicLimit, base.manifestTopicLimit),
    manifestRelatedLimit: positiveInt(source.manifestRelatedLimit, base.manifestRelatedLimit),
    manifestDuplicateLimit: positiveInt(source.manifestDuplicateLimit, base.manifestDuplicateLimit),
    similarity: {
      lexicalMinScore: Number.isFinite(Number(sim.lexicalMinScore)) ? Number(sim.lexicalMinScore) : base.similarity.lexicalMinScore,
    },
  };
}

export function createMemoryManifestService({
  memory,
  memoryDay,
  runStore,
  config = {},
  now = () => Date.now(),
  logger = () => {},
} = {}) {
  if (!memory) throw new Error('memory is required');
  if (!runStore) throw new Error('memory run store is required');
  const opts = resolveOptions(config);

  function compact(row, textMax = 160) {
    return {
      id: String(row.id),
      tier: row.tier,
      status: row.status,
      kind: row.kind,
      topicCategory: row.topicCategory || '',
      topic: row.topic || '',
      topicRole: row.topicRole || '',
      text: clip(row.text, textMax),
      importance: row.importance,
      halfLifeDays: row.halfLifeDays,
      lastConfirmedAt: row.lastConfirmedAt,
      updatedAt: row.updatedAt,
      reviewAt: row.reviewAt || '',
      retention: typeof row.retention === 'number' ? Number(row.retention.toFixed(6)) : Number(retentionOf(row, { now: now() }).toFixed(6)),
      tags: asArray(row.tags).slice(0, 8),
    };
  }

  async function generate({ day = '', sourceHash = '', now: atInput } = {}) {
    const key = normalizeDayKey(day);
    const at = Number(atInput ?? now());
    const messages = typeof memoryDay?.all === 'function' ? memoryDay.all(key) : [];
    const sourceKey = String(sourceHash ?? '').trim() || hashText(JSON.stringify(messages));
    const runId = `memory-run:${key}:${sourceKey}`;
    const allRows = memory.entries({ status: 'all' });
    const live = allRows.filter((row) => !row.deletedAt);
    const byId = new Map(live.map((row) => [row.id, row]));
    const active = live.filter((row) => row.status === 'active');
    const activeNonSystem = active.filter((row) => !isSystemEntry(row));
    const today = dayKeyOf(at, { rolloverHour: opts.rolloverHour });
    const items = [];
    const messageSeqs = [];
    const seenSeq = new Set();
    for (const message of messages) {
      const seq = Number(message?.seq);
      if (!Number.isSafeInteger(seq) || seq <= 0 || seenSeq.has(seq)) continue;
      seenSeq.add(seq);
      messageSeqs.push(seq);
      items.push({
        id: `msg:${seq}`,
        type: 'new-message',
        seq,
        role: String(message.role || ''),
        text: clip(message.text, 80),
        entryIds: [],
      });
    }
    const todayText = sliceCodePoints(
      messages.map((message) => String(message?.text ?? '')).join('\n'),
      4000,
    );

    // ── 既有 topic 候选 ───────────────────────────────────────────
    const stableActive = activeNonSystem.filter((row) => isStableTopicCategory(row.topicCategory) && row.topic);
    const topicGroups = new Map();
    for (const row of stableActive) {
      const topic = normalizeTopic(row.topic);
      if (!topic) continue;
      if (!topicGroups.has(topic)) topicGroups.set(topic, []);
      topicGroups.get(topic).push(row);
    }
    const relevanceOfRows = (rows) => Math.max(0, ...rows.map((row) => (
      todayText ? lexicalSimilarity(todayText, `${row.text} ${asArray(row.tags).join(' ')}`) : 0
    )));
    const sortedTopics = [...topicGroups.entries()]
      .map(([topic, rows]) => ({ topic, rows, relevance: relevanceOfRows(rows) }))
      .sort((a, b) => (b.relevance - a.relevance) || a.topic.localeCompare(b.topic))
      .slice(0, opts.manifestTopicLimit);
    for (const group of sortedTopics) {
      const rows = group.rows.slice().sort((a, b) => (
        (b.topicRole === 'current' ? 1 : 0) - (a.topicRole === 'current' ? 1 : 0)
        || (b.importance || 0) - (a.importance || 0)
        || String(a.id).localeCompare(String(b.id))
      ));
      items.push({
        id: `topic:${group.topic}`,
        type: 'topic',
        topic: group.topic,
        topicCategory: rows[0]?.topicCategory || '',
        strong: true,
        relevance: Number(group.relevance.toFixed(4)),
        entryIds: rows.map((row) => row.id),
        entries: rows.map((row) => compact(row)),
        reason: '既有 topic 候选（现行版/并存版）：优先在既有槽位里 update / supersede；确属不同适用范围才 scoped + topicNote + reason',
      });
    }

    // ── 相关旧条（今日消息相似；已在 topic 段的条目不重复占额度）────
    // 只在 topic 候选项里出现一次的旧条，不再塞回 related；related 只留真正由今日
    // 消息相似检索召回的候选。整日查一次 + 按单条消息补查取并集，阈值配置不变。
    const topicCoveredIds = new Set(sortedTopics.flatMap((group) => group.rows.map((row) => row.id)));
    const semanticMap = new Map();
    let similarityDegraded = false;
    let degradeReason = '';
    const mergeSimilar = (candidates) => {
      for (const candidate of asArray(candidates)) {
        const row = byId.get(candidate.id);
        if (!row) continue;
        const similarity = Number(candidate.similarity) || 0;
        const source = String(candidate.source || 'similar');
        const existing = semanticMap.get(row.id);
        if (!existing) {
          semanticMap.set(row.id, {
            row,
            similarity,
            source,
            reason: '今日消息向量/词面相似候选',
          });
          continue;
        }
        if (similarity > existing.similarity) existing.similarity = similarity;
        if (existing.source !== source) existing.source = 'hybrid';
      }
    };
    const collectSimilar = async (query, limit) => {
      if (!query || !query.trim() || typeof memory.findSimilar !== 'function') return;
      try {
        const similar = await memory.findSimilar(query, { limit });
        if (similar.degraded) {
          similarityDegraded = true;
          if (!degradeReason) degradeReason = similar.degradeReason || '';
        }
        mergeSimilar(similar.candidates);
      } catch (error) {
        similarityDegraded = true;
        if (!degradeReason) degradeReason = sliceCodePoints(error?.message ?? error, 160);
      }
    };
    if (todayText.trim() && typeof memory.findSimilar === 'function') {
      await collectSimilar(todayText, Math.max(opts.manifestRelatedLimit * 2, 10));
      // 单条消息可能很短但指向明确（如动作/贴纸/专名）；整日拼接会把它稀释。
      // findSimilar 单次候选有限，逐条补查取并集；重复文本只查一次，次数/长度封顶。
      const messageQueries = [];
      const seenQuery = new Set();
      for (const message of messages) {
        const raw = String(message?.text ?? '').replace(/\s+/g, ' ').trim();
        if (!raw) continue;
        const query = sliceCodePoints(raw, RELATED_MESSAGE_QUERY_MAX_CHARS);
        if (seenQuery.has(query)) continue;
        seenQuery.add(query);
        messageQueries.push(query);
      }
      const queryCount = Math.min(messageQueries.length, RELATED_MESSAGE_QUERY_LIMIT);
      const step = queryCount ? messageQueries.length / queryCount : 1;
      for (let i = 0; i < queryCount; i += 1) {
        const query = messageQueries[Math.min(messageQueries.length - 1, Math.floor(i * step))];
        await collectSimilar(query, Math.max(opts.manifestRelatedLimit * 2, 10));
      }
    }
    const statusRank = { active: 0, dormant: 1, archived: 2, superseded: 3 };
    const compareRelated = (a, b) => (
      (statusRank[a.row.status] ?? 9) - (statusRank[b.row.status] ?? 9)
      || (Number(b.similarity) || 0) - (Number(a.similarity) || 0)
      || String(a.row.id).localeCompare(String(b.row.id))
    );
    const semanticCandidates = [...semanticMap.values()]
      .filter((item) => !topicCoveredIds.has(item.row.id))
      .sort(compareRelated);
    // 弹性名额：无 topic 的 knowledge 层（黑话/梗/表情语义）文本短、相似度天然偏低，
    // 容易被高频专名/长叙事挤光。在 manifestRelatedLimit 总上限内先保底 knowledge
    // 候选，名额有剩再给其它非 stable-topic 候补；未用满的名额照常还给全局排序。
    const relatedLimit = opts.manifestRelatedLimit;
    const elasticQuota = relatedLimit >= RELATED_ELASTIC_QUOTA_DIVISOR
      ? Math.max(1, Math.floor(relatedLimit / RELATED_ELASTIC_QUOTA_DIVISOR))
      : 0;
    const elasticCandidates = [
      ...semanticCandidates.filter((item) => item.row.tier === 'knowledge'),
      ...semanticCandidates.filter((item) => (
        item.row.tier !== 'knowledge'
        && !isStableTopicCategory(item.row.topicCategory)
        && !item.row.topic
      )),
    ];
    const selectedRelated = new Map();
    for (const item of elasticCandidates.slice(0, elasticQuota)) {
      selectedRelated.set(item.row.id, item);
    }
    for (const item of semanticCandidates) {
      if (selectedRelated.size >= relatedLimit) break;
      if (!selectedRelated.has(item.row.id)) selectedRelated.set(item.row.id, item);
    }
    const related = [...selectedRelated.values()].sort(compareRelated);
    for (const item of related) {
      items.push({
        id: `related:${item.row.id}`,
        type: 'related',
        entryIds: [item.row.id],
        strong: isStableTopicCategory(item.row.topicCategory),
        similarity: item.similarity,
        source: item.source,
        entries: [compact(item.row)],
        reason: item.reason,
      });
    }

    // ── 到期复审（半衰期到期 + reviewAt 到期/超期 open_loop）──────
    const due = [];
    for (const row of activeNonSystem) {
      const dueReasons = [];
      let dueAt = 0;
      if (Number.isInteger(row.halfLifeDays) && row.halfLifeDays > 0) {
        const dueTime = (Number(row.lastConfirmedAt) || 0) + row.halfLifeDays * DAY;
        if (dueTime <= at) {
          dueReasons.push('half-life');
          dueAt = dueAt ? Math.min(dueAt, dueTime) : dueTime;
        }
      }
      if (row.kind === 'open_loop' && row.reviewAt && String(row.reviewAt) <= today) {
        let reviewTime = 0;
        try { reviewTime = dayStart(String(row.reviewAt), { rolloverHour: opts.rolloverHour }); } catch { reviewTime = 0; }
        dueReasons.push('reviewAt');
        dueAt = dueAt ? Math.min(dueAt, reviewTime) : reviewTime;
      }
      if (dueReasons.length) due.push({ row, dueAt, dueReasons });
    }
    due.sort((a, b) => (a.dueAt - b.dueAt) || String(a.row.id).localeCompare(String(b.row.id)));
    const dueIncluded = due.slice(0, opts.reviewBatchLimit);
    for (const item of dueIncluded) {
      items.push({
        id: `review:${item.row.id}`,
        type: 'review',
        entryIds: [item.row.id],
        dueAt: item.dueAt,
        dueDate: item.dueAt ? new Date(item.dueAt).toISOString().slice(0, 10) : '',
        dueReasons: item.dueReasons,
        strong: isStableTopicCategory(item.row.topicCategory),
        entries: [compact(item.row)],
        reason: '到期复审：确认续期（renew）/ 变化后 supersede / 过期转 dormant 或 archived（必须明确选一个并给理由）',
      });
    }

    // ── 同 topic 多 active current 冲突 ───────────────────────────
    const conflicts = [];
    for (const [topic, rows] of topicGroups) {
      const current = rows.filter((row) => String(row.topicRole || 'current') === 'current');
      if (current.length > 1) conflicts.push({ topic, rows: current });
    }
    conflicts.sort((a, b) => a.topic.localeCompare(b.topic));
    const conflictIncluded = conflicts.slice(0, opts.manifestDuplicateLimit);
    for (const conflict of conflictIncluded) {
      items.push({
        id: `conflict:${conflict.topic}`,
        type: 'conflict',
        topic: conflict.topic,
        strong: true,
        entryIds: conflict.rows.map((row) => row.id),
        candidateIds: conflict.rows.map((row) => row.id),
        entries: conflict.rows.map((row) => compact(row)),
        reason: `同 topic 多条 active 现行版（${conflict.rows.length} 条）：必须 update / supersede 收敛为 1 条 current，其余 superseded 留档`,
      });
    }

    // ── 近重复候选（词面 + 向量粗筛；强/弱区分）──────────────────
    const pairMap = new Map();
    const addPair = (leftRow, rightRow, similarity, source) => {
      if (!leftRow || !rightRow || leftRow.id === rightRow.id) return;
      if (leftRow.status !== 'active' || rightRow.status !== 'active') return;
      if (isSystemEntry(leftRow) || isSystemEntry(rightRow)) return;
      const [leftId, rightId] = [leftRow.id, rightRow.id].sort();
      const key = `${leftId}+${rightId}`;
      const score = Number(similarity) || 0;
      const existing = pairMap.get(key);
      if (existing && existing.similarity >= score) return;
      pairMap.set(key, {
        id: `duplicate:${key}`,
        type: 'duplicate',
        strong: isStableTopicCategory(leftRow.topicCategory) || isStableTopicCategory(rightRow.topicCategory),
        entryIds: [leftId, rightId],
        candidateIds: [leftId, rightId],
        similarity: Number(score.toFixed(6)),
        source,
        entries: [compact(leftRow), compact(rightRow)],
        reason: '近重复/相似候选（仅粗筛，不是结论）：蕴含/重复→reinforce 或 merge；矛盾/极性反转→update/supersede；中立→写理由新增；情景等弱路径可 merge 成更高阶条目，旧条 superseded 留档',
      });
    };
    const poolMap = new Map();
    for (const item of related) if (item.row.status === 'active') poolMap.set(item.row.id, item.row);
    for (const item of dueIncluded) if (item.row.status === 'active') poolMap.set(item.row.id, item.row);
    for (const conflict of conflicts) for (const row of conflict.rows) poolMap.set(row.id, row);
    // related 不再重复 topic 段条目；显式把 topic 段的 active 现行版补进对照池，
    // 否则同 topic/跨 topic 的近重复候选会因 related 改版消失。追加在 related/due/
    // conflict 之后，池总上限不变，语义候选优先入池。
    for (const group of sortedTopics) {
      for (const row of group.rows) {
        if (row.status === 'active') poolMap.set(row.id, row);
      }
    }
    const pool = [...poolMap.values()].slice(0, DUPLICATE_POOL_LIMIT);
    for (let i = 0; i < pool.length; i += 1) {
      for (let j = i + 1; j < pool.length; j += 1) {
        const similarity = lexicalSimilarity(
          `${pool[i].text} ${asArray(pool[i].tags).join(' ')}`,
          `${pool[j].text} ${asArray(pool[j].tags).join(' ')}`,
        );
        if (similarity >= opts.similarity.lexicalMinScore) addPair(pool[i], pool[j], similarity, 'lexical');
      }
    }
    const seeds = [...poolMap.values()].slice(0, 12);
    if (typeof memory.findSimilar === 'function') {
      for (const seed of seeds) {
        try {
          const similar = await memory.findSimilar(seed.text, { excludeIds: [seed.id], limit: 3 });
          if (similar.degraded) {
            similarityDegraded = true;
            degradeReason = similar.degradeReason || degradeReason;
          }
          for (const candidate of asArray(similar.candidates)) {
            const other = byId.get(candidate.id);
            addPair(seed, other, candidate.similarity, candidate.source || 'similar');
          }
        } catch (error) {
          similarityDegraded = true;
          degradeReason = sliceCodePoints(error?.message ?? error, 160);
        }
      }
    }
    const duplicates = [...pairMap.values()]
      .sort((a, b) => b.similarity - a.similarity || a.id.localeCompare(b.id))
      .slice(0, opts.manifestDuplicateLimit);
    for (const item of duplicates) items.push(item);

    const manifest = {
      version: 1,
      day: key,
      runId,
      sourceHash: sourceKey,
      generatedAt: at,
      inputFile: `state/memory-runs/${key}.input.jsonl`,
      messageSeqs,
      reviewBatch: {
        limit: opts.reviewBatchLimit,
        total: due.length,
        included: dueIncluded.length,
        truncated: due.length > dueIncluded.length,
      },
      similarity: { degraded: similarityDegraded, reason: degradeReason || undefined },
      counts: {
        messages: messages.length,
        topics: sortedTopics.length,
        related: related.length,
        reviewDue: due.length,
        reviewIncluded: dueIncluded.length,
        conflicts: conflictIncluded.length,
        duplicates: duplicates.length,
        items: items.length,
      },
      items,
    };
    const comparable = (value) => JSON.stringify({
      version: value.version,
      day: value.day,
      runId: value.runId,
      sourceHash: value.sourceHash,
      inputFile: value.inputFile,
      messageSeqs: value.messageSeqs,
      reviewBatch: value.reviewBatch,
      similarity: value.similarity,
      counts: value.counts,
      items: value.items,
    });
    const existing = typeof runStore.readManifest === 'function' ? runStore.readManifest(key) : null;
    if (existing && comparable(existing) === comparable(manifest)) {
      logger(`记忆整理清单命中缓存（幂等重生成）：${key}（${runId}）`);
      return { ...existing, reused: true };
    }
    runStore.writeManifest(key, manifest);
    logger(`记忆整理清单已生成：${key}（items=${items.length} / review=${dueIncluded.length}/${due.length} / runId=${runId}）`);
    return { ...manifest, reused: false };
  }

  function read(day) {
    return runStore.readManifest(normalizeDayKey(day));
  }

  return { generate, read, options: opts };
}
