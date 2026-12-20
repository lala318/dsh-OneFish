/**
 * 共享候选检索层（ADR-0012 §1）：memory.retrieve / memory.preflight 的实现。
 *
 * 三种用途共用一个只读入口，但各自 policy：
 *   - boot：无 query，core + active 单池，按 standing + 整条预算；
 *   - recall：query 驱动，证据门 + 可见集 + 冷却 + 整条预算；
 *   - write：给写前候选（gate / topic current / scoped / history / related）。
 *
 * 这里不写数据、不改状态；向量不可用 / 超时一律标 degraded，词面 / topic 仍工作。
 */
import { DEFAULT_CONFIG } from '../domain/config.js';
import { INJECTED_PREFIXES } from '../domain/day-messages.js';
import { retentionStateOf } from '../domain/memory-score.js';
import {
  isStableTopicCategory,
  isSystemEntry,
  normalizeTopic,
  entryChars,
} from '../domain/memory-rules.js';
import { isWorklogMemoryId } from '../domain/worklog-memory.js';
import {
  queryTokens,
  normalizeBodyText,
  normalizeQueryText,
  buildIdf,
  idfLexicalScore,
  contentAnchorCount,
  topicMatchesQuery,
  stableCurrentKey,
  pickCurrentWinners,
  compareCurrentWinner,
  standingOf,
  selectWithinBudget,
  memoryTextChars,
  renderBootBlock,
  renderRecallBlock,
} from '../domain/memory-retrieval.js';

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function idOf(value) {
  if (value && typeof value === 'object') return String(value.id ?? '').trim();
  return String(value ?? '').trim();
}

function idSet(values) {
  const out = new Set();
  for (const value of asArray(values)) {
    const id = idOf(value);
    if (id) out.add(id);
  }
  return out;
}

function clip(text, max = 160) {
  return String(text ?? '').slice(0, max);
}

function isWorklogRow(row) {
  return isWorklogMemoryId(row?.id) || row?.meta?.worklog === true;
}

/**
 * 语义通道是否真正可用：本地 hash 回退不是语义 embedding，按降级处理，
 * 让证据门走 lexical-only，而不是拿伪余弦冒充语义相关。
 */
async function semanticVector(vector, { now: at = Date.now(), signal = null } = {}) {
  if (!vector || typeof vector.searchByCosine !== 'function') return { ok: false, reason: 'vector-unavailable' };
  let model = String(vector.modelName || '').trim();
  if (typeof vector.resolveModelName === 'function') {
    try {
      model = String(await vector.resolveModelName({ now: at, signal }) || '').trim();
    } catch (error) {
      return {
        ok: false,
        reason: error?.name === 'AbortError' || signal?.aborted ? 'aborted' : clip(String(error?.message ?? error), 160),
      };
    }
  }
  if (!model || model === 'local-hash-256' || model === 'unloaded' || model === 'unknown') {
    return { ok: false, reason: model === 'local-hash-256' ? 'vector-fallback-hash' : 'vector-unavailable' };
  }
  return { ok: true, reason: '' };
}

function truncateChars(value, max) {
  const chars = Array.from(String(value ?? ''));
  return chars.length <= max ? chars.join('') : chars.slice(0, max).join('');
}

function truncateCharsTail(value, max) {
  const limit = Math.max(0, Number(max) || 0);
  if (!limit) return '';
  const chars = Array.from(String(value ?? ''));
  return chars.length <= limit ? chars.join('') : chars.slice(chars.length - limit).join('');
}

/**
 * 召回查询：当前消息（主查询）+ 最近 contextTurns 条真实用户原话。
 *
 * 口径：
 *   - context 先剔除 INJECTED_PREFIXES / skipPrefixes 注入消息，再取最近 contextTurns 条；
 *   - 上下文超 contextMaxChars 时保留尾部（最新的内容），不保留最旧前缀；
 *   - 总长超 maxQueryChars 时当前消息优先；当前消息已占满预算时仍为最近上下文留出
 *     最多 contextMaxChars 的尾部，避免“先截 current 再拼”把 context 全部挤掉。
 */
export function composeRecallQuery(text, context = [], options = {}) {
  const maxQueryChars = Math.max(1, Number(options.maxQueryChars) || 800);
  const maxContextChars = Math.max(0, Number(options.contextMaxChars) || 0);
  const turns = Math.max(0, Math.min(10, Number(options.contextTurns) || 0));
  const prefixList = [...new Set([
    ...INJECTED_PREFIXES,
    ...(Array.isArray(options.skipPrefixes) ? options.skipPrefixes : []),
  ])].map((prefix) => String(prefix ?? '').trim()).filter(Boolean);
  const recent = asArray(context)
    .map((item) => String(item && typeof item === 'object' ? (item.text ?? item.content ?? '') : (item ?? '')).trim())
    .filter(Boolean)
    .filter((item) => !prefixList.some((prefix) => item.startsWith(prefix)))
    .slice(-turns);
  const contextText = truncateCharsTail(recent.join('\n'), maxContextChars);
  const current = String(text ?? '').trim();
  if (!current) return truncateCharsTail(contextText, maxQueryChars);
  if (!contextText) return truncateChars(current, maxQueryChars);

  const both = `${current}\n${contextText}`;
  if (Array.from(both).length <= maxQueryChars) return both;

  const currentChars = Array.from(current).length;
  // 当前消息优先：只要还能给 context 留至少 1 字，就保留完整当前消息，context 取尾部。
  if (currentChars + 2 <= maxQueryChars) {
    return `${current}\n${truncateCharsTail(contextText, maxQueryChars - currentChars - 1)}`;
  }
  // 当前消息本身就要占满上限：为最近上下文留出尾部，再按剩余额度保留当前消息头部。
  const reserve = Math.min(Array.from(contextText).length, Math.max(1, maxQueryChars - 2));
  const currentBudget = Math.max(1, maxQueryChars - 1 - reserve);
  const currentText = truncateChars(current, currentBudget);
  const contextBudget = Math.max(0, maxQueryChars - 1 - Array.from(currentText).length);
  return [currentText, truncateCharsTail(contextText, contextBudget)].filter(Boolean).join('\n');
}

export function createRetrievalEngine({
  config = DEFAULT_CONFIG,
  now = () => Date.now(),
  space,
  vectorFor,
  logger = () => {},
  computeCandidates,
} = {}) {
  if (typeof space !== 'function') throw new Error('retrieval engine requires space()');
  const recallOptions = { ...DEFAULT_CONFIG.recall, ...(config.recall || {}) };
  const bootOptions = { ...DEFAULT_CONFIG.bootMemory, ...(config.bootMemory || {}) };
  const preflightOptions = { ...DEFAULT_CONFIG.writePreflight, ...(config.writePreflight || {}) };
  const memoryOptions = {
    ...DEFAULT_CONFIG.memory,
    ...(config.memory || {}),
    similarity: { ...DEFAULT_CONFIG.memory.similarity, ...(config.memory?.similarity || {}) },
    retrieval: { ...DEFAULT_CONFIG.memory.retrieval, ...(config.memory?.retrieval || {}) },
    writeGate: { ...DEFAULT_CONFIG.memory.writeGate, ...(config.memory?.writeGate || {}) },
  };
  const candidateK = Math.max(1, Math.min(200, Number(memoryOptions.retrieval.candidateK) || 20));

  function retentionFields(row, at) {
    const state = retentionStateOf(row, { now: at });
    return { retention: state.retention, retentionFallback: state.retentionFallback };
  }

  /** 候选对象的统一完整投影（正文完整、不截断）。 */
  function candidateOf(row, {
    now: at = now(),
    bucket = 'related',
    channels = {},
    extra = {},
  } = {}) {
    const retention = retentionFields(row, at);
    return {
      id: String(row.id),
      tier: row.tier,
      status: row.status,
      kind: row.kind,
      topicCategory: row.topicCategory || '',
      topic: row.topic || '',
      topicRole: row.topicRole || '',
      topicNote: row.topicNote || '',
      text: String(row.text ?? ''),
      tags: asArray(row.tags),
      importance: Number(row.importance) || 3,
      halfLifeDays: row.halfLifeDays ?? null,
      retention: retention.retention,
      retentionFallback: retention.retentionFallback,
      lastConfirmedAt: Number(row.lastConfirmedAt) || 0,
      updatedAt: Number(row.updatedAt) || 0,
      createdAt: Number(row.createdAt) || 0,
      channels: {
        semantic: Number(channels.semantic) || 0,
        lexical: Number(channels.lexical) || 0,
        topicMatch: Boolean(channels.topicMatch),
        source: channels.source || 'none',
      },
      bucket,
      ...extra,
    };
  }

  function bootEligible(row) {
    return row
      && !row.deletedAt
      && row.status === 'active'
      && (row.tier === 'core' || row.tier === 'active')
      && row.tier !== 'knowledge'
      && !isWorklogRow(row)
      && row.space !== 'legacy'
      && row.meta?.legacyMemoryCard !== true;
  }

  // ── boot policy（同步，无向量） ───────────────────────────────────────
  function retrieveBoot(input = {}) {
    const at = Number(now());
    const rows = space().readEntries();
    const eligible = rows.filter((row) => bootEligible(row));
    const dropped = [];
    if (bootOptions.enabled === false) {
      return {
        items: [],
        diagnostics: {
          purpose: 'boot', enabled: false, disabled: true, degraded: false, degradeReason: '',
          counts: { eligible: eligible.length, deduped: 0, selected: 0, chars: 0 },
          dropped: eligible.map((row) => ({ id: row.id, reason: 'disabled' })),
          selectedIds: [], selectedChars: 0,
        },
      };
    }

    // 1) id 去重
    const byId = new Map();
    for (const row of eligible) {
      if (byId.has(row.id)) {
        dropped.push({ id: row.id, reason: 'id-dedupe' });
        continue;
      }
      byId.set(row.id, row);
    }
    let pool = [...byId.values()];

    // 2) 五类稳定事实 active current 跨 tier 共用 currentWinner
    if (bootOptions.topicDedupe !== false) {
      const winners = pickCurrentWinners(pool);
      const filtered = [];
      for (const row of pool) {
        const key = stableCurrentKey(row);
        if (!key) { filtered.push(row); continue; }
        const winner = winners.get(key);
        if (winner && winner.id !== row.id) {
          dropped.push({ id: row.id, reason: 'current-dedupe', winnerId: winner.id });
          continue;
        }
        filtered.push(row);
      }
      pool = filtered;
    }

    // 3) standing（含 retentionFallback）
    const scored = pool.map((row) => {
      const ret = retentionFields(row, at);
      return {
        row,
        retention: ret.retention,
        retentionFallback: ret.retentionFallback,
        standing: standingOf(row, {
          now: at,
          retention: ret.retention,
          priorityByTopicCategory: bootOptions.priorityByTopicCategory,
          priorityByKindFallback: bootOptions.priorityByKindFallback,
        }),
      };
    }).sort((a, b) => (b.standing - a.standing)
      || (Number(b.row.updatedAt) - Number(a.row.updatedAt))
      || String(a.row.id).localeCompare(String(b.row.id)));

    // 4) 规范化正文完全相同只留一条（保留 standing 高的）
    const seenText = new Map();
    const deduped = [];
    for (const item of scored) {
      const textKey = normalizeBodyText(item.row.text);
      if (textKey && seenText.has(textKey)) {
        dropped.push({ id: item.row.id, reason: 'text-dedupe', winnerId: seenText.get(textKey).row.id });
        continue;
      }
      if (textKey) seenText.set(textKey, item);
      deduped.push(item);
    }

    // 5) 整条预算
    const selection = selectWithinBudget(deduped, {
      maxItems: Number(bootOptions.maxItems) || 22,
      maxChars: Number(bootOptions.maxChars) || 2700,
      charsOf: (item) => memoryTextChars(item.row.text),
      scoreOf: (item) => item.standing,
      idOf: (item) => item.row.id,
    });
    for (const drop of selection.dropped) dropped.push(drop);
    const items = selection.selected.map((item) => candidateOf(item.row, {
      now: at,
      bucket: 'boot',
      channels: { source: 'standing' },
      extra: {
        standing: item.standing,
        retention: item.retention,
        retentionFallback: item.retentionFallback,
      },
    }));
    const totalChars = items.reduce((sum, item) => sum + memoryTextChars(item.text), 0);
    const diagnostics = {
      purpose: 'boot', enabled: true, degraded: false, degradeReason: '',
      counts: {
        eligible: eligible.length,
        afterCurrentDedupe: pool.length,
        afterDedupe: deduped.length,
        selected: items.length,
        chars: totalChars,
        dropped: dropped.length,
      },
      dropped,
      selectedIds: items.map((item) => item.id),
      selectedChars: totalChars,
      retentionFallbackIds: items.filter((item) => item.retentionFallback).map((item) => item.id),
      thresholds: {
        maxItems: Number(bootOptions.maxItems) || 22,
        maxChars: Number(bootOptions.maxChars) || 2700,
      },
    };
    return { items, diagnostics };
  }

  // ── recall policy ────────────────────────────────────────────────────
  function recallGate(score, { degraded }) {
    const semantic = Number(score?.semantic) || 0;
    const lexical = Number(score?.lexical) || 0;
    const topicMatch = Boolean(score?.topicMatch);
    const anchors = Number(score?.anchors) || 0;
    const currentAnchors = Number(score?.currentAnchors) || 0;
    const guardAnchors = Math.max(0, Number(recallOptions.semanticGuardMinAnchors ?? 2));
    const guardLexical = Math.max(0, Number(recallOptions.semanticGuardMinLexical ?? 0.15));
    // R1b（2026-12-20）：语义护栏启用时，至少一个内容 anchor 必须来自当前消息；
    // 两个护栏都为 0（关闭护栏）时跳过这条。全量 anchors / lexical 与其它证据门不变。
    const semanticGuardEnabled = guardAnchors > 0 || guardLexical > 0;
    if (semantic >= recallOptions.semanticMinCos
      && (anchors >= guardAnchors || lexical >= guardLexical)
      && (!semanticGuardEnabled || currentAnchors >= 1)) {
      return { pass: true, via: 'semantic' };
    }
    if (semantic >= recallOptions.dualChannelSemanticMinCos && lexical >= recallOptions.lexicalMinScore) {
      return { pass: true, via: 'dual-channel' };
    }
    if (topicMatch && semantic >= recallOptions.topicMatchMinSemantic
      && (anchors >= guardAnchors || lexical >= guardLexical)) {
      return { pass: true, via: 'topic' };
    }
    if (degraded && lexical >= recallOptions.lexicalOnlyMinScore && anchors >= 2) {
      return { pass: true, via: 'lexical-only' };
    }
    return { pass: false, via: '' };
  }

  function topicIgnoredTagSet(rows) {
    const maxShare = Number(recallOptions.topicMatchTagMaxShare);
    if (!(maxShare >= 0) || maxShare >= 1) return new Set();
    const byId = new Map();
    for (const row of asArray(rows)) {
      if (!row || row.deletedAt) continue;
      if (row.status !== 'active' || (row.tier !== 'core' && row.tier !== 'active') || row.tier === 'knowledge') continue;
      const id = String(row.id ?? '');
      if (!byId.has(id)) byId.set(id, row);
    }
    const pool = [...byId.values()];
    if (!pool.length) return new Set();
    const counts = new Map();
    for (const row of pool) {
      const seen = new Set();
      for (const rawTag of asArray(row.tags)) {
        const phrase = normalizeQueryText(rawTag);
        if (!phrase || Array.from(phrase).length < 2 || seen.has(phrase)) continue;
        seen.add(phrase);
        counts.set(phrase, (counts.get(phrase) || 0) + 1);
      }
    }
    const ignored = new Set();
    for (const [phrase, count] of counts) {
      if (count / pool.length > maxShare) ignored.add(phrase);
    }
    return ignored;
  }

  async function retrieveRecall(input = {}) {
    const at = Number(now());
    const text = String(input.query ?? input.text ?? '').trim();
    const query = composeRecallQuery(text, input.context, recallOptions);
    const baseDiagnostics = {
      purpose: 'recall',
      query,
      queryChars: Array.from(query).length,
      degraded: false,
      degradeReason: '',
      thresholds: {
        semanticMinCos: recallOptions.semanticMinCos,
        dualChannelSemanticMinCos: recallOptions.dualChannelSemanticMinCos,
        lexicalMinScore: recallOptions.lexicalMinScore,
        topicMatchMinSemantic: recallOptions.topicMatchMinSemantic,
        topicMatchTagMaxShare: recallOptions.topicMatchTagMaxShare,
        semanticGuardMinAnchors: recallOptions.semanticGuardMinAnchors,
        semanticGuardMinLexical: recallOptions.semanticGuardMinLexical,
        lexicalOnlyMinScore: recallOptions.lexicalOnlyMinScore,
        topK: recallOptions.topK,
        maxChars: recallOptions.maxChars,
        maxItemChars: recallOptions.maxItemChars,
      },
    };
    if (!query) {
      return {
        items: [],
        diagnostics: { ...baseDiagnostics, counts: { eligible: 0, selected: 0, chars: 0 }, candidates: [], dropped: [], visibleExcluded: [], selectedIds: [] },
      };
    }

    const rows = space().readEntries().filter((row) => (
      row && !row.deletedAt && row.status === 'active' && (row.tier === 'core' || row.tier === 'active') && row.tier !== 'knowledge'
    ));
    const topicIgnoredTags = topicIgnoredTagSet(rows);
    // IDF 按当前 active 条目集合（可见集 / current 去重之前）计算，保持同会话轮次间稳定。
    const allDocTokens = new Map(rows.map((row) => [row.id, new Set(queryTokens(`${row.text} ${asArray(row.tags).join(' ')}`))]));
    const idf = buildIdf([...allDocTokens.values()]);
    const dropped = [];
    const visibleExcluded = [];

    // id 去重
    const byId = new Map();
    for (const row of rows) {
      if (!byId.has(row.id)) byId.set(row.id, row);
    }
    let pool = [...byId.values()];

    // 五类稳定事实 current：跨 tier 共用 currentWinner（scoped 不参与）
    const winners = pickCurrentWinners(pool);
    pool = pool.filter((row) => {
      const key = stableCurrentKey(row);
      if (!key) return true;
      const winner = winners.get(key);
      if (winner && winner.id !== row.id) {
        dropped.push({ id: row.id, reason: 'current-dedupe', winnerId: winner.id });
        return false;
      }
      return true;
    });

    // 可见集：开机包注入 / 本会话召回冷却
    const bootVisible = recallOptions.excludeBootMemory !== false ? idSet(input.visibleIds) : new Set();
    const seen = idSet(input.seen);
    pool = pool.filter((row) => {
      if (bootVisible.has(row.id)) {
        visibleExcluded.push({ id: row.id, reason: 'visible:boot' });
        return false;
      }
      if (seen.has(row.id)) {
        visibleExcluded.push({ id: row.id, reason: 'visible:cooldown' });
        return false;
      }
      return true;
    });

    const docTokens = allDocTokens;
    const qTokens = queryTokens(query);
    // R1b：当前消息单独的内容 token；只用于 currentAnchors，不替代含 context 的 qTokens。
    const currentQTokens = queryTokens(text);

    let degraded = false;
    let degradeReason = '';
    const semanticById = new Map();
    const vector = typeof vectorFor === 'function' ? vectorFor(space()) : null;
    const semanticChannel = await semanticVector(vector, { now: at, signal: input.signal });
    if (!semanticChannel.ok) {
      degraded = true;
      degradeReason = semanticChannel.reason;
      if (input.signal?.aborted) {
        return {
          items: [],
          diagnostics: {
            ...baseDiagnostics,
            degraded: true,
            degradeReason: 'aborted',
            counts: { eligible: rows.length, selected: 0, chars: 0 },
            candidates: [], dropped, visibleExcluded, selectedIds: [],
          },
        };
      }
    } else {
      try {
        const hits = await vector.searchByCosine(query, { now: at, signal: input.signal });
        for (const hit of asArray(hits)) {
          if (hit && Number.isFinite(Number(hit.cos))) semanticById.set(String(hit.id), Number(hit.cos));
        }
      } catch (error) {
        if (input.signal?.aborted) {
          return {
            items: [],
            diagnostics: {
              ...baseDiagnostics,
              degraded: true,
              degradeReason: 'aborted',
              counts: { eligible: rows.length, selected: 0, chars: 0 },
              candidates: [], dropped, visibleExcluded, selectedIds: [],
            },
          };
        }
        degraded = true;
        degradeReason = clip(String(error?.message ?? error), 160);
        logger(`召回向量检索降级：${degradeReason}`);
      }
    }

    const scores = new Map();
    for (const row of pool) {
      const tokens = docTokens.get(row.id) || new Set();
      const lexical = idfLexicalScore(qTokens, tokens, idf);
      const semantic = degraded ? 0 : (semanticById.get(row.id) ?? 0);
      // V1（2026-12-20）：topicMatch 证据只认当前消息（显式 topic 与 tag 都限于当前消息）；
      // context 只通过 query 用于 semantic / lexical / anchors 等其余部分。
      const topicMatch = topicMatchesQuery(text, row, { ignoredTags: topicIgnoredTags });
      const anchors = contentAnchorCount(qTokens, tokens, idf);
      // currentAnchors 只按当前消息计算；全量 anchors / lexical 仍含 context。
      const currentAnchors = contentAnchorCount(currentQTokens, tokens, idf);
      const worklog = isWorklogRow(row);
      const kindBoost = Number(recallOptions.kindBoost?.[row.kind]) || 0;
      const worklogBoost = worklog ? (Number(recallOptions.worklogBoost) || 0) : 0;
      const base = Math.max(semantic, lexical);
      const rankScore = base + (topicMatch ? 0.02 : 0) + kindBoost + worklogBoost;
      scores.set(row.id, {
        semantic, lexical, topicMatch, anchors, currentAnchors, worklog, kindBoost, worklogBoost, base, rankScore,
      });
    }

    // 每通道候选上限 candidateK
    const byRow = new Map(pool.map((row) => [row.id, row]));
    const vectorTop = degraded ? [] : [...pool]
      .filter((row) => (semanticById.get(row.id) ?? 0) >= 0.18)
      .sort((a, b) => (semanticById.get(b.id) ?? 0) - (semanticById.get(a.id) ?? 0) || String(a.id).localeCompare(String(b.id)))
      .slice(0, candidateK);
    const lexicalTop = [...pool]
      .filter((row) => (scores.get(row.id)?.lexical || 0) > 0)
      .sort((a, b) => (scores.get(b.id).lexical - scores.get(a.id).lexical) || String(a.id).localeCompare(String(b.id)))
      .slice(0, candidateK);
    const topicTop = [...pool]
      .filter((row) => scores.get(row.id)?.topicMatch)
      .sort((a, b) => (scores.get(b.id).semantic - scores.get(a.id).semantic) || (scores.get(b.id).lexical - scores.get(a.id).lexical) || String(a.id).localeCompare(String(b.id)))
      .slice(0, candidateK);
    const unionIds = [...new Set([...vectorTop, ...lexicalTop, ...topicTop].map((row) => row.id))];

    const candidates = [];
    const passed = [];
    for (const id of unionIds) {
      const row = byRow.get(id);
      const score = scores.get(id);
      if (!row || !score) continue;
      const gate = recallGate(score, { degraded });
      const channels = {
        semantic: score.semantic,
        lexical: score.lexical,
        topicMatch: score.topicMatch,
        source: [
          vectorTop.some((item) => item.id === id) ? 'vector' : '',
          lexicalTop.some((item) => item.id === id) ? 'lexical' : '',
          topicTop.some((item) => item.id === id) ? 'topic' : '',
        ].filter(Boolean).join('+') || 'none',
      };
      const candidate = candidateOf(row, {
        now: at,
        bucket: 'recall',
        channels,
        extra: {
          semantic: score.semantic,
          lexical: score.lexical,
          topicMatch: score.topicMatch,
          anchors: score.anchors,
          currentAnchors: score.currentAnchors,
          worklog: score.worklog,
          kindBoost: score.kindBoost,
          worklogBoost: score.worklogBoost,
          rankBase: score.base,
          rankScore: score.rankScore,
          gate: gate.pass,
          gateVia: gate.via,
          gateReason: gate.pass ? '' : 'evidence-gate',
          selected: false,
        },
      });
      candidates.push(candidate);
      if (gate.pass) {
        passed.push(candidate);
      } else {
        dropped.push({ id, reason: 'gate', gateVia: gate.via || '' });
      }
    }

    passed.sort((a, b) => (b.rankScore - a.rankScore)
      || (b.rankBase - a.rankBase)
      || ((b.topicMatch ? 1 : 0) - (a.topicMatch ? 1 : 0))
      || (b.retention - a.retention)
      || (b.updatedAt - a.updatedAt)
      || String(a.id).localeCompare(String(b.id)));

    // 规范化正文去重（保留排在前面的）
    const textWinners = new Map();
    const uniquePassed = [];
    for (const candidate of passed) {
      const key = normalizeBodyText(candidate.text);
      if (key && textWinners.has(key)) {
        dropped.push({ id: candidate.id, reason: 'text-dedupe', winnerId: textWinners.get(key) });
        continue;
      }
      if (key) textWinners.set(key, candidate.id);
      uniquePassed.push(candidate);
    }

    // 整条预算：topK / maxChars；第一条（且仅它）允许超过 maxChars 但不超过 maxItemChars。
    const selected = [];
    let chars = 0;
    let solo = false;
    const maxItems = Math.max(1, Number(recallOptions.topK) || 3);
    const maxChars = Math.max(1, Number(recallOptions.maxChars) || 600);
    const maxItemChars = Math.max(1, Number(recallOptions.maxItemChars) || 1200);
    for (const candidate of uniquePassed) {
      const len = memoryTextChars(candidate.text);
      if (len > maxItemChars) {
        dropped.push({ id: candidate.id, reason: 'maxItemChars' });
        continue;
      }
      if (!selected.length && len > maxChars) {
        selected.push(candidate);
        chars = len;
        solo = true;
        candidate.selected = true;
        continue;
      }
      if (solo) {
        dropped.push({ id: candidate.id, reason: 'solo-item-budget' });
        continue;
      }
      if (selected.length >= maxItems) {
        dropped.push({ id: candidate.id, reason: 'topK' });
        continue;
      }
      if (chars + len > maxChars) {
        dropped.push({ id: candidate.id, reason: 'maxChars' });
        continue;
      }
      selected.push(candidate);
      chars += len;
      candidate.selected = true;
    }

    const diagnostics = {
      ...baseDiagnostics,
      degraded,
      degradeReason,
      counts: {
        eligible: rows.length,
        afterDedupe: pool.length,
        candidates: candidates.length,
        passed: uniquePassed.length,
        selected: selected.length,
        chars,
      },
      dropped,
      visibleExcluded,
      candidates,
      selectedIds: selected.map((item) => item.id),
      selectedChars: chars,
      retainedIds: selected.map((item) => item.id),
    };
    return { items: selected, diagnostics };
  }

  // ── write policy / preflight ─────────────────────────────────────────
  function rowsById() {
    const map = new Map();
    for (const row of space().readEntries()) {
      if (row && !row.deletedAt) map.set(String(row.id), row);
    }
    return map;
  }

  function effectiveTopic(input = {}, target = null) {
    const category = String(input.topicCategory ?? target?.topicCategory ?? '').trim();
    const topic = normalizeTopic(input.topic !== undefined ? input.topic : (target?.topic || ''));
    return { category, topic };
  }

  function matchesTopic(row, { category, topic }, { role = '', status = 'active' } = {}) {
    if (!row || !topic) return false;
    if (String(row.status) !== status) return false;
    if (normalizeTopic(row.topic) !== topic) return false;
    if (category && String(row.topicCategory || '') !== category) return false;
    if (role) return String(row.topicRole || 'current') === role;
    return true;
  }

  function historyCandidate(row, at, bucket = 'history') {
    return candidateOf(row, {
      now: at,
      bucket,
      channels: { topicMatch: true, source: 'topic' },
      extra: {
        supersededBy: row.supersededBy || '',
        validTo: Number(row.validTo) || 0,
        sourceRefs: asArray(row.sourceRefs),
        sourceDays: asArray(row.sourceDays),
        sourceSummary: asArray(row.sourceRefs).slice(0, 5).map((ref) => (ref.kind ? `${ref.day}#${ref.kind}` : `${ref.day}#seq:${ref.seq}`)),
      },
    });
  }

  async function retrieveWrite(input = {}) {
    const at = Number(now());
    const rows = rowsById();
    const target = input.targetId ? rows.get(String(input.targetId)) : null;
    const op = ['add', 'update', 'supersede'].includes(String(input.op || '')) ? String(input.op) : (target ? 'update' : 'add');
    const draft = String(input.draft ?? input.query ?? '').trim();
    const effective = effectiveTopic(input, target);
    const dropped = [];
    const bucketDropped = { gate: [], current: [], scoped: [], history: [], related: [] };

    // gate：与真实写路径同一 computeCandidates / memory.similarity.*；正文完整展示。
    let gateCandidates = [];
    let gateDegraded = false;
    let gateDegradeReason = '';
    let similarityGate = 'checked';
    const excludeIds = target ? [target.id] : [];
    const metadataOnly = op === 'update' && target && (!draft || draft === String(target.text ?? '').trim());
    if (metadataOnly) {
      similarityGate = 'skipped:metadata-only';
    } else if (draft && typeof computeCandidates === 'function') {
      try {
        const result = await computeCandidates(space(), draft, {
          excludeIds,
          signal: input.signal,
          timeoutMs: input.timeoutMs,
        });
        gateCandidates = asArray(result.candidates);
        gateDegraded = Boolean(result.degraded);
        gateDegradeReason = String(result.degradeReason || '');
      } catch (error) {
        if (input.signal?.aborted) {
          gateDegraded = true;
          gateDegradeReason = 'aborted';
        } else {
          gateDegraded = true;
          gateDegradeReason = clip(String(error?.message ?? error), 160);
        }
      }
    } else if (!draft) {
      similarityGate = 'skipped:no-draft';
    }
    const gate = [];
    const gateIds = new Set();
    for (const candidate of gateCandidates) {
      const id = String(candidate?.id ?? '');
      const row = rows.get(id);
      if (!row) continue;
      gateIds.add(id);
      gate.push(candidateOf(row, {
        now: at,
        bucket: 'gate',
        channels: {
          semantic: /vector/.test(String(candidate.source || '')) ? Number(candidate.similarity) || 0 : 0,
          lexical: /lexical/.test(String(candidate.source || '')) ? Number(candidate.similarity) || 0 : 0,
          topicMatch: false,
          source: String(candidate.source || 'gate'),
        },
        extra: {
          similarity: Number(candidate.similarity) || 0,
          source: String(candidate.source || ''),
          gate: true,
        },
      }));
    }

    // topic：现行 / scoped / 历史（按 topicCategory + 归一化 topic 精确匹配；缺 topic 为空）
    const liveRows = [...rows.values()].filter((row) => !isSystemEntry(row));
    const currentRows = effective.topic
      ? liveRows.filter((row) => matchesTopic(row, effective, { role: 'current', status: 'active' }))
      : [];
    const scopedRows = effective.topic
      ? liveRows.filter((row) => matchesTopic(row, effective, { role: 'scoped', status: 'active' }))
      : [];
    const historyRows = (effective.topic && preflightOptions.includeTopicHistory !== false)
      ? liveRows.filter((row) => matchesTopic(row, effective, { status: 'superseded' }))
      : [];
    const currentWinners = pickCurrentWinners(currentRows);
    const preferredIds = new Set();
    const winnerRows = [...currentWinners.values()].sort(compareCurrentWinner);
    if (winnerRows.length) preferredIds.add(winnerRows[0].id);
    const current = [...currentRows].sort((a, b) => (
      (Number(preferredIds.has(b.id)) - Number(preferredIds.has(a.id)))
      || ((Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
      || compareCurrentWinner(a, b)
    )).map((row) => candidateOf(row, {
      now: at,
      bucket: 'same-topic',
      channels: { topicMatch: true, source: 'topic' },
      extra: { preferred: preferredIds.has(row.id) },
    }));
    const scoped = [...scopedRows].sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
      .map((row) => candidateOf(row, {
        now: at,
        bucket: 'same-topic',
        channels: { topicMatch: true, source: 'topic' },
        extra: { preferred: false },
      }));
    const history = [...historyRows].sort((a, b) => (Number(b.validTo) || Number(b.updatedAt) || 0) - (Number(a.validTo) || Number(a.updatedAt) || 0))
      .map((row) => historyCandidate(row, at));
    const preferredCurrentId = current.find((item) => item.preferred)?.id || '';

    // related：宽 query = 草稿 +（target 旧正文）+ target topic；低阈值，只读提示，不参与门禁。
    const excludedFromRelated = new Set([
      ...(target ? [target.id] : []),
      ...gateIds,
      ...current.map((item) => item.id),
      ...scoped.map((item) => item.id),
      ...history.map((item) => item.id),
    ]);
    const relatedPool = [...rows.values()].filter((row) => (
      row.status === 'active' || row.status === 'dormant' || row.status === 'archived'
    ) && !isSystemEntry(row) && !excludedFromRelated.has(row.id));
    const wideQuery = [draft, target?.text || '', effective.topic || ''].filter(Boolean).join('\n');
    const topicIgnoredTags = topicIgnoredTagSet([...rows.values()]);
    let related = [];
    let relatedDegraded = false;
    let relatedDegradeReason = '';
    if (wideQuery && relatedPool.length) {
      const semanticById = new Map();
      const vector = typeof vectorFor === 'function' ? vectorFor(space()) : null;
      const semanticChannel = await semanticVector(vector, { now: at, signal: input.signal });
      if (!semanticChannel.ok) {
        relatedDegraded = true;
        relatedDegradeReason = semanticChannel.reason;
      } else {
        try {
          const hits = await vector.searchByCosine(wideQuery, { now: at, signal: input.signal });
          for (const hit of asArray(hits)) {
            if (hit && Number.isFinite(Number(hit.cos))) semanticById.set(String(hit.id), Number(hit.cos));
          }
        } catch (error) {
          relatedDegraded = true;
          relatedDegradeReason = input.signal?.aborted ? 'aborted' : clip(String(error?.message ?? error), 160);
          if (!input.signal?.aborted) logger(`写前候选向量降级：${relatedDegradeReason}`);
        }
      }
      const relatedTokens = new Map(relatedPool.map((row) => [row.id, new Set(queryTokens(`${row.text} ${asArray(row.tags).join(' ')}`))]));
      const idf = buildIdf([...relatedTokens.values()]);
      const qTokens = queryTokens(wideQuery);
      const minSemantic = Number(preflightOptions.minSemantic) || 0.55;
      const minLexical = Number(preflightOptions.minLexical) || 0.4;
      for (const row of relatedPool) {
        const semantic = relatedDegraded ? 0 : (semanticById.get(row.id) ?? 0);
        const lexical = idfLexicalScore(qTokens, relatedTokens.get(row.id) || new Set(), idf);
        const topicMatch = topicMatchesQuery(wideQuery, row, { ignoredTags: topicIgnoredTags });
        if (!(semantic >= minSemantic || lexical >= minLexical)) continue;
        related.push(candidateOf(row, {
          now: at,
          bucket: 'related',
          channels: {
            semantic,
            lexical,
            topicMatch,
            source: [
              semantic >= minSemantic ? 'vector' : '',
              lexical >= minLexical ? 'lexical' : '',
            ].filter(Boolean).join('+') || 'none',
          },
          extra: {
            semantic,
            lexical,
            topicMatch,
            similarity: Math.max(semantic, lexical),
            rankScore: Math.max(semantic, lexical) + (topicMatch ? 0.02 : 0),
          },
        }));
      }
      related.sort((a, b) => (b.rankScore - a.rankScore) || (b.similarity - a.similarity) || String(a.id).localeCompare(String(b.id)));
    }

    // 每桶 limit + 总 maxChars；整条取舍，不切正文。
    const limit = Math.max(1, Math.min(100, Number(input.limit ?? preflightOptions.limit) || 20));
    const maxChars = Math.max(100, Math.min(200000, Number(input.maxChars ?? preflightOptions.maxChars) || 12000));
    const bucketLists = { gate, current, scoped, history, related };
    for (const key of Object.keys(bucketLists)) {
      const list = bucketLists[key];
      if (list.length > limit) {
        for (const item of list.slice(limit)) {
          bucketDropped[key].push({ id: item.id, bucket: item.bucket, reason: 'bucket-limit' });
        }
        bucketLists[key] = list.slice(0, limit);
      }
    }
    let usedChars = 0;
    const finalBuckets = { gate: [], current: [], scoped: [], history: [], related: [] };
    for (const key of ['gate', 'current', 'scoped', 'history', 'related']) {
      for (const item of bucketLists[key]) {
        const len = entryChars(item.text);
        if (usedChars + len > maxChars) {
          bucketDropped[key].push({ id: item.id, bucket: item.bucket, reason: 'maxChars' });
          continue;
        }
        finalBuckets[key].push(item);
        usedChars += len;
      }
    }
    for (const key of Object.keys(bucketDropped)) dropped.push(...bucketDropped[key]);

    const counts = {
      gate: finalBuckets.gate.length,
      current: finalBuckets.current.length,
      scoped: finalBuckets.scoped.length,
      history: finalBuckets.history.length,
      related: finalBuckets.related.length,
      total: finalBuckets.gate.length + finalBuckets.current.length + finalBuckets.scoped.length
        + finalBuckets.history.length + finalBuckets.related.length,
      dropped: dropped.length,
    };
    const degraded = gateDegraded || relatedDegraded;
    const degradeReason = gateDegradeReason || relatedDegradeReason || '';
    const diagnostics = {
      purpose: 'write',
      op,
      targetId: target?.id || String(input.targetId || ''),
      similarityGate,
      degraded,
      degradeReason,
      topic: {
        topicCategory: effective.category,
        topic: effective.topic,
        current: finalBuckets.current,
        scoped: finalBuckets.scoped,
        history: finalBuckets.history,
        preferredCurrentId,
      },
      gate: finalBuckets.gate,
      related: finalBuckets.related,
      counts,
      limits: { limit, maxChars },
      dropped,
      bucketDropped,
    };
    const items = [
      ...finalBuckets.gate,
      ...finalBuckets.current,
      ...finalBuckets.scoped,
      ...finalBuckets.history,
      ...finalBuckets.related,
    ];
    return { items, diagnostics };
  }

  async function preflight(input = {}) {
    if (preflightOptions.enabled === false) {
      return {
        ok: false,
        disabled: true,
        op: input.op || 'add',
        degraded: false,
        degradeReason: 'disabled',
        topic: { topicCategory: '', topic: '', current: [], scoped: [], history: [], preferredCurrentId: '' },
        gate: [],
        related: [],
        counts: { gate: 0, current: 0, scoped: 0, history: 0, related: 0, total: 0, dropped: 0 },
        limits: { limit: preflightOptions.limit, maxChars: preflightOptions.maxChars },
        dropped: { total: 0, byBucket: {}, items: [] },
      };
    }
    const timeoutMs = Math.max(100, Math.min(30000, Number(input.timeoutMs ?? preflightOptions.timeoutMs) || 2000));
    const controller = new AbortController();
    let timer = null;
    let outerSignal = input.signal;
    const onAbort = () => controller.abort();
    if (outerSignal) {
      if (outerSignal.aborted) controller.abort();
      else outerSignal.addEventListener('abort', onAbort, { once: true });
    }
    timer = setTimeout(() => controller.abort(), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    try {
      const result = await retrieveWrite({
        ...input,
        signal: controller.signal,
        timeoutMs,
      });
      const d = result.diagnostics;
      return {
        ok: true,
        op: d.op,
        targetId: d.targetId,
        similarityGate: d.similarityGate,
        degraded: d.degraded,
        degradeReason: d.degradeReason,
        topic: d.topic,
        gate: d.gate,
        related: d.related,
        counts: d.counts,
        limits: d.limits,
        dropped: {
          total: d.dropped.length,
          byBucket: Object.fromEntries(Object.entries(d.bucketDropped).map(([key, list]) => [key, list.length])),
          items: d.dropped,
        },
      };
    } finally {
      clearTimeout(timer);
      if (outerSignal) outerSignal.removeEventListener('abort', onAbort);
    }
  }

  /** 共用入口：boot 同步返回（无向量）；recall / write 返回 Promise。 */
  function retrieve(input = {}) {
    const purpose = String(input.purpose || '').trim();
    if (purpose === 'boot') return retrieveBoot(input);
    if (purpose === 'recall') return retrieveRecall(input);
    if (purpose === 'write') return retrieveWrite(input);
    throw new Error(`memory.retrieve 未知 purpose：${purpose || '(空)'}`);
  }

  return {
    retrieve,
    retrieveBoot,
    retrieveRecall,
    retrieveWrite,
    preflight,
    composeRecallQuery,
    renderBootBlock,
    renderRecallBlock,
    options: {
      recall: recallOptions,
      bootMemory: bootOptions,
      writePreflight: preflightOptions,
      memory: memoryOptions,
      candidateK,
    },
  };
}
