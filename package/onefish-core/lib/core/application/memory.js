/**
 * 记忆用例：memory-space（core / active / knowledge）的领域门面。
 *
 * ADR-0011 第一阶段（存储/服务层地基）：
 *   - 所有写路径（add / update / supersede / reinforce / remove / restore / renew /
 *     旧 memory_consolidate_apply）统一在这里做来源、topic 槽位、相似三分、配额、
 *     状态与审计门禁；
 *   - 半衰期显式（halfLifeDays）；retention 读取时计算；不再自动 dormant；
 *   - status 四态：active / dormant / superseded / archived；开机包/召回只取 active，
 *     search/list 默认 active+dormant；
 *   - 审计逐条 append 到 <space>/audit/changes.jsonl，含完整 before/after。
 */
import { memoryScore, retentionOf, retentionStateOf } from '../domain/memory-score.js';
import { dayKeyOf, normalizeDayKey } from '../domain/day.js';
import { DEFAULT_CONFIG, normalizeConfig } from '../domain/config.js';
import {
  MEMORY_STATUSES,
  READABLE_MEMORY_STATUSES,
  MEMORY_TIERS,
  MEMORY_KINDS,
  TOPIC_ROLES,
  isStableTopicCategory,
  isTopicCategory,
  validateHalfLifeDays,
  normalizeTopic,
  normalizeTopicNote,
  normalizeSourceRefs,
  mergeSourceRefs,
  sourceRefsDays,
  sourceRefsKeys,
  isSystemEntry,
  entryChars,
  lexicalSimilarity,
  normalizeRelationType,
  rejection,
  publicCandidate,
  isValidDay,
} from '../domain/memory-rules.js';
import { isWorklogMemoryId } from '../domain/worklog-memory.js';
import {
  buildConsolidatePrompt,
  parseConsolidateOutput,
  validateConsolidateOps,
  dropWorklogOps,
} from './memory-consolidate.js';
import { MEMORY_ORGANIZER_MAX_DELETES_PER_DAY } from './memory-organizer.js';
import { createRetrievalEngine } from './memory-retrieval.js';

function safeLimit(value, fallback = 20, max = 100) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.round(n));
}

function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function clamp01(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(1, Math.max(0, n));
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function cleanText(value, max = 1200) {
  return String(value ?? '').replace(/\r\n/g, '\n').trim().slice(0, max);
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function uniqueDays(...groups) {
  const out = [];
  for (const group of groups) {
    for (const item of asArray(group)) {
      const day = String(item ?? '').trim();
      if (isValidDay(day) && !out.includes(day)) out.push(day);
    }
  }
  return out.slice(0, 30);
}

/**
 * 归一化服务运行的完整配置（ADR-0012）：召回 / 开机包 / 写前 / 写入闸门都要读，
 * 因此 createMemoryService 接收完整配置（也兼容只传 memory 段或 memory 选项对象）。
 */
function normalizeRuntimeOptions(config) {
  const input = isObject(config) ? config : {};
  const looksLikeRuntime = ['memory', 'recall', 'bootMemory', 'writePreflight', 'embedding', 'autoConsolidate', 'consolidateOnBootstrap', 'rolloverHour', 'timestamp', 'idleClock', 'work']
    .some((key) => key in input);
  return normalizeConfig(looksLikeRuntime ? input : { memory: input });
}

function generateMemoryId(at) {
  return `mem_${Number(at).toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function optionalDay(value, field) {
  if (value === undefined || value === null) return '';
  const text = String(value).trim();
  if (!text) return '';
  if (!isValidDay(text)) throw rejection(`${field} 必须是 YYYY-MM-DD（当前 ${value}）`, { code: 'date-invalid' });
  return text;
}

/** 归一化并校验 topic 相关字段；existing 用于 update 时继承没改的字段。 */
function resolveTopicFields({ categoryRaw, topicRaw, roleRaw, noteRaw, existing = {} }) {
  const category = categoryRaw !== undefined
    ? String(categoryRaw ?? '').trim()
    : String(existing.topicCategory ?? '').trim();
  if (category && !isTopicCategory(category)) {
    return { ok: false, error: `topicCategory 非法：${category}（只允许 ${['canon', 'preference', 'commitment', 'open_loop', 'decision', 'event', 'emotion', 'meme', 'slang', 'relation', 'scenario', 'other'].join('/')}）` };
  }
  const topic = normalizeTopic(topicRaw !== undefined ? topicRaw : existing.topic);
  const note = normalizeTopicNote(noteRaw !== undefined ? noteRaw : existing.topicNote);
  let role = '';
  const roleText = roleRaw === undefined || roleRaw === null ? '' : String(roleRaw).trim();
  if (roleText) {
    if (!TOPIC_ROLES.includes(roleText)) {
      return { ok: false, error: `topicRole 只接受 current / scoped（当前 ${roleText}）` };
    }
    if (!topic) return { ok: false, error: 'topicRole 需要非空 topic' };
    role = roleText;
  } else if (topic) {
    role = TOPIC_ROLES.includes(existing.topicRole) ? existing.topicRole : 'current';
  }
  if (role === 'scoped' && !note) {
    return { ok: false, error: 'topicRole=scoped 必须带非空 topicNote（说明适用范围）' };
  }
  return { ok: true, category, topic, role, note };
}

function publicStatusList(status) {
  if (status === undefined || status === null || String(status).trim() === '') return ['active', 'dormant'];
  if (status === 'all' || status === '*') return '';
  const list = (Array.isArray(status) ? status : [status])
    .map((item) => String(item ?? '').trim())
    .filter(Boolean);
  if (!list.length) return ['active', 'dormant'];
  for (const item of list) {
    if (!READABLE_MEMORY_STATUSES.includes(item)) {
      throw new Error(`status 非法：${item}（允许 ${READABLE_MEMORY_STATUSES.join('/')} 或 all）`);
    }
  }
  return [...new Set(list)];
}

/**
 * 兼容旧调用：core.memory.add 等此前是同步接口；ADR-0011 的相似候选要读向量索引
 * （async），因此写方法改为 async。读取方法仍可同步。
 */
export function createMemoryService({
  store,
  persona,
  logger = () => {},
  vectorFactory = null,
  now = () => Date.now(),
  rolloverHour = 4,
  config = {},
} = {}) {
  if (!store) throw new Error('memory store is required');
  const vectors = new Map();
  const runtimeConfig = normalizeRuntimeOptions(config);
  const options = runtimeConfig.memory;

  function vectorFor(s) {
    if (!vectorFactory) return null;
    let index = vectors.get(s.root);
    if (!index) {
      index = vectorFactory(s);
      vectors.set(s.root, index);
    }
    return index;
  }

  function resolveDirs() {
    const cur = persona?.current?.();
    return store.describe(cur?.id || '');
  }

  function space() {
    const cur = persona?.current?.();
    return store.getSpace(cur?.id || '').space;
  }

  function currentDay() {
    return dayKeyOf(now(), { rolloverHour });
  }

  function makeRunId(prefix = 'run') {
    return `${prefix}_${now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  }

  function resolveRunId(explicit, prefix = 'run') {
    const text = String(explicit ?? '').trim().slice(0, 120);
    return text || makeRunId(prefix);
  }

  function resolveActor(explicit, input = {}, fallback = 'agent') {
    const raw = String(explicit ?? input?.actor ?? input?.by ?? fallback).trim().toLowerCase();
    if (raw === 'owner' || raw === '主人') return 'owner';
    if (raw === 'consolidator' || raw === '整理分身') return 'consolidator';
    if (raw === 'system' || raw === '系统') return 'system';
    if (raw === 'review' || raw === '复审') return 'review';
    if (raw === 'migration' || raw === '迁移') return 'migration';
    if (raw === 'agent' || raw === '助手') return 'agent';
    return fallback;
  }

  function entryBy(actor) {
    if (actor === 'owner') return 'owner';
    if (actor === 'consolidator') return 'consolidator';
    return 'agent';
  }

  function auditChange(s, record) {
    try {
      s.auditChange({
        at: now(),
        day: currentDay(),
        schema: 'onefish-memory-change-v1',
        ...record,
      });
    } catch (error) {
      logger(`记忆变更审计写入失败：${error?.message ?? error}`);
    }
  }

  function publicRow(row) {
    return publicCandidate(row);
  }

  /** 调用方（memory_apply_ops / 旧整理入口）附带的审计上下文（清单项引用、批次等）。 */
  function auditExtra(opts) {
    return isObject(opts?.audit) ? { ...opts.audit } : {};
  }

  /** 某些明确拒绝路径已自行写过审计（系统条目只读等），包装层不要重复记。 */
  function markAudited(error) {
    if (error && typeof error === 'object') error.audited = true;
    return error;
  }

  /**
   * 服务层拒绝审计（ADR-0011 §9 质量度量）：主会话/HTTP/记忆整理共用的写门禁拒绝
   * 也要在 changes.jsonl 留下 op=reject，doctor 才能统计同 topic 候选被拒数。
   * apply_ops 传 noRejectAudit=true，由它自己带清单项/批次/尝试 op 统一审计。
   */
  function withRejectAudit(name, fn, { rawIndex, optsIndex, targetIndex = 0, defaultActor = 'agent' } = {}) {
    return async function auditedMemoryWrite(...args) {
      try {
        return await fn(...args);
      } catch (error) {
        if (error?.isMemoryRejection && !error.audited) {
          const raw = isObject(args[rawIndex]) ? args[rawIndex] : {};
          const opts = isObject(args[optsIndex]) ? args[optsIndex] : {};
          if (opts.noRejectAudit !== true) {
            try {
              const s = space();
              const targetId = name === 'add'
                ? String(raw.id ?? raw.targetId ?? '').trim()
                : String(args[targetIndex] ?? '').trim();
              auditChange(s, {
                runId: resolveRunId(opts.runId ?? raw.runId),
                actor: resolveActor(opts.actor ?? raw.actor ?? raw.by, raw, defaultActor),
                op: 'reject',
                targetId,
                code: error.code || 'memory-rejected',
                reason: String(error.message ?? error).slice(0, 500),
                candidates: asArray(error.candidates).slice(0, 5),
                ...auditExtra(opts),
              });
              error.audited = true;
            } catch (auditError) {
              logger(`记忆拒绝审计写入失败：${auditError?.message ?? auditError}`);
            }
          }
        }
        throw error;
      }
    };
  }

  /**
   * 记录被拒绝的写入（清单外 / 来源不符 / 业务门禁拒绝等）。
   * 不改条目，只追加一条 op=reject 的变更审计，供待裁清单与排障追溯。
   */
  function auditRejection(record = {}) {
    const s = space();
    const at = Number(record.at ?? now());
    auditChange(s, {
      at,
      runId: resolveRunId(record.runId),
      actor: resolveActor(record.actor, record, 'consolidator'),
      ...(isObject(record.audit) ? record.audit : {}),
      ...record,
      op: 'reject',
    });
  }

  /** 只读质量度量用：读取变更审计（append-only，按文件顺序）。 */
  function auditChanges() {
    try {
      const s = space();
      return typeof s.readChanges === 'function' ? s.readChanges() : [];
    } catch (error) {
      logger(`读取记忆变更审计失败：${error?.message ?? error}`);
      return [];
    }
  }

  /**
   * 粗筛相似候选：向量检索 + 文本/词面兜底。
   * 候选只用于让调用方判定关系，不能直接作为拒绝/合并/更新/reinforce 的依据。
   * 向量不可用/异常时标记 degraded，不静默跳过。
   */
  async function computeCandidates(s, text, { excludeIds = [], signal = null, timeoutMs = 0 } = {}) {
    const exclude = new Set(asArray(excludeIds).map(String));
    const rows = s.readEntries().filter((row) => (
      !row.deletedAt
      && !exclude.has(row.id)
      && !isSystemEntry(row)
      && ['active', 'dormant', 'archived'].includes(row.status)
    ));
    if (!rows.length) return { candidates: [], degraded: false, degradeReason: '' };
    const byId = new Map(rows.map((row) => [row.id, row]));
    const found = new Map();
    const add = (row, similarity, source) => {
      const current = found.get(row.id);
      const nextSimilarity = Math.max(current?.similarity || 0, similarity);
      found.set(row.id, publicCandidate(row, {
        similarity: nextSimilarity,
        source: current && current.source !== source ? 'hybrid' : source,
      }));
    };
    for (const row of rows) {
      const similarity = lexicalSimilarity(text, `${row.text} ${(row.tags || []).join(' ')}`);
      if (similarity >= options.similarity.lexicalMinScore) add(row, similarity, 'lexical');
    }
    let degraded = false;
    let degradeReason = '';
    const vector = vectorFor(s);
    if (!vector) {
      degraded = true;
      degradeReason = 'vector-unavailable';
    } else {
      let controller = null;
      let timer = null;
      let effectiveSignal = signal;
      const onAbort = () => { try { controller?.abort(); } catch {} };
      if (signal || Number(timeoutMs) > 0) {
        controller = new AbortController();
        if (signal) {
          if (signal.aborted) controller.abort();
          else signal.addEventListener('abort', onAbort, { once: true });
        }
        if (Number(timeoutMs) > 0) {
          timer = setTimeout(() => {
            try { controller.abort(); } catch {}
          }, Math.max(1, Number(timeoutMs)));
          if (typeof timer.unref === 'function') timer.unref();
        }
        effectiveSignal = controller.signal;
      }
      try {
        const hits = await vector.search(text, { k: Math.max(options.similarity.topK * 3, 8), now: now(), signal: effectiveSignal });
        if (effectiveSignal?.aborted) {
          const aborted = new Error('embedding aborted');
          aborted.name = 'AbortError';
          throw aborted;
        }
        const hashFallback = String(vector.modelName || '') === 'local-hash-256';
        if (hashFallback) {
          degraded = true;
          degradeReason = 'vector-fallback-hash';
        }
        for (const hit of asArray(hits)) {
          if (hashFallback) break;
          const row = byId.get(hit.id);
          if (!row) continue;
          const cos = Number(hit.cos);
          if (!Number.isFinite(cos) || cos < options.similarity.vectorMinCos) continue;
          add(row, cos, 'vector');
        }
      } catch (error) {
        degraded = true;
        degradeReason = effectiveSignal?.aborted
          ? 'aborted'
          : String(error?.message ?? error).slice(0, 160);
        logger(`写入候选向量检索降级（改用词面候选）：${degradeReason}`);
      } finally {
        if (timer) clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
      }
    }
    const statusRank = { active: 0, dormant: 1, archived: 2 };
    const all = [...found.values()].sort((a, b) => (
      (statusRank[a.status] - statusRank[b.status])
      || ((b.similarity || 0) - (a.similarity || 0))
    ));
    return { candidates: all.slice(0, Math.max(options.similarity.topK + 3, 5)), degraded, degradeReason };
  }

  /** 对外暴露粗筛候选（清单生成用；只给候选与分数，不替调用方判定关系）。 */
  async function findSimilar(text = '', { excludeIds = [], limit, signal = null, timeoutMs = 0 } = {}) {
    const result = await computeCandidates(space(), String(text ?? ''), { excludeIds, signal, timeoutMs });
    const cap = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.min(50, Math.round(Number(limit))) : result.candidates.length;
    return { ...result, candidates: result.candidates.slice(0, cap) };
  }

  /** ADR-0012 共享检索层：boot / recall / write 三种 policy。 */
  const retrieval = createRetrievalEngine({
    config: runtimeConfig,
    now,
    space,
    vectorFor,
    logger,
    computeCandidates,
  });

  function collectRelations(input, opts) {
    const list = [];
    const push = (value) => {
      if (value === undefined || value === null) return;
      if (Array.isArray(value)) {
        for (const item of value) push(item);
        return;
      }
      list.push(value);
    };
    push(input?.relations);
    push(input?.relation);
    push(opts?.relations);
    push(opts?.relation);
    return list;
  }

  function normalizeRelations(rawList, candidateList) {
    const byId = new Map(candidateList.map((candidate) => [candidate.id, candidate]));
    const map = new Map();
    for (const raw of rawList) {
      const item = typeof raw === 'string' ? { type: raw } : raw;
      if (!isObject(item)) {
        throw rejection('候选关系判定格式非法：需要 { candidateId, type, reason }', {
          code: 'invalid-relation',
          candidates: candidateList,
        });
      }
      const type = normalizeRelationType(item.type ?? item.relation ?? item.judgment ?? item.disposition);
      let candidateId = String(item.candidateId ?? item.targetId ?? item.id ?? '').trim();
      if (!candidateId && candidateList.length === 1) candidateId = candidateList[0].id;
      if (!candidateId) {
        throw rejection('候选关系判定缺少 candidateId（相似候选可能有多条）', {
          code: 'invalid-relation',
          candidates: candidateList,
        });
      }
      if (!byId.has(candidateId)) {
        throw rejection(`候选关系判定的 candidateId 不在本次候选里：${candidateId}`, {
          code: 'invalid-relation',
          candidates: candidateList,
        });
      }
      if (!type) {
        throw rejection(`候选关系判定非法：${String(item.type ?? item.relation ?? '(空)')}（只接受 entailment / contradiction / neutral）`, {
          code: 'invalid-relation',
          candidates: candidateList,
        });
      }
      map.set(candidateId, {
        candidateId,
        type,
        reason: String(item.reason ?? '').trim().slice(0, 300),
      });
    }
    return map;
  }

  /**
   * 关系门禁：
   *   - 强路径（五类稳定事实）：有 active 相似候选时必须逐条给判定；
   *   - 弱路径：相似不拒绝，只给合并建议；
   *   - 蕴含 → 不新增、改走 reinforce/合并；矛盾 → 不新增、改走 update/supersede；
   *   - 中立 → 必须写理由，才允许新增。
   */
  function evaluateRelationGate({ strong, candidates, relationMap, exemptIds = new Set(), implicitReason = '' }) {
    const active = candidates.filter((candidate) => candidate.status === 'active');
    const hints = candidates.filter((candidate) => candidate.status !== 'active');
    for (const rel of relationMap.values()) {
      if (rel.type === 'neutral' && !rel.reason) {
        throw rejection(`候选 ${rel.candidateId} 判为中立/声明不同事实时必须写理由（relation.reason）`, {
          code: 'neutral-reason-required',
          candidates,
        });
      }
    }
    if (strong) {
      // scoped + topicNote + reason 已显式声明「同 topic 不同适用范围」，同 topic 现行版
      // 候选不强制再给关系判定；其它 active 相似候选仍必须逐条判定。
      const missing = active.filter((candidate) => !relationMap.has(candidate.id) && !exemptIds.has(candidate.id));
      if (missing.length) {
        throw rejection(`存在相似候选，强路径必须逐条给出候选关系判定（蕴含/矛盾/中立）：${missing.map((c) => c.id).join(', ')}`, {
          code: 'relation-required',
          candidates,
        });
      }
    }
    for (const candidate of active) {
      const rel = relationMap.get(candidate.id);
      if (!rel) continue;
      if (rel.type === 'entailment') {
        throw rejection(`候选 ${candidate.id} 判定为蕴含/重复：不新增，请改用 reinforce（active 目标）或合并成更高阶条目`, {
          code: 'relation-entailment',
          candidates,
        });
      }
      if (rel.type === 'contradiction') {
        throw rejection(`候选 ${candidate.id} 判定为矛盾/改口/极性反转：不新增，请改用 update / supersede 处理现行版`, {
          code: 'relation-contradiction',
          candidates,
        });
      }
    }
    // dormant / archived 只作提示候选，不因相似自动复活；模型显式判定蕴含/矛盾时也不新增。
    for (const candidate of hints) {
      const rel = relationMap.get(candidate.id);
      if (!rel) continue;
      if (rel.type === 'entailment') {
        throw rejection(`候选 ${candidate.id} 是 ${candidate.status}，不能自动 reinforce/复活；请显式复审或 update / supersede`, {
          code: 'relation-inactive-candidate',
          candidates,
        });
      }
      if (rel.type === 'contradiction') {
        throw rejection(`候选 ${candidate.id}（${candidate.status}）被判为矛盾：不新增，请显式复审或 update / supersede`, {
          code: 'relation-inactive-candidate',
          candidates,
        });
      }
    }
    const relationRecords = [...relationMap.values()].map((rel) => {
      const candidate = candidates.find((item) => item.id === rel.candidateId);
      return {
        ...rel,
        candidate: candidate ? {
          id: candidate.id,
          status: candidate.status,
          topic: candidate.topic,
          text: candidate.text,
          similarity: candidate.similarity,
          source: candidate.source,
        } : null,
        disposition: rel.type === 'neutral' ? 'add' : (rel.type === 'entailment' ? 'reinforce' : 'update/supersede'),
      };
    });
    for (const candidate of active) {
      if (relationMap.has(candidate.id) || !exemptIds.has(candidate.id)) continue;
      relationRecords.push({
        candidateId: candidate.id,
        type: 'neutral',
        reason: implicitReason,
        implicit: 'scoped-coexist',
        disposition: 'add',
        candidate: {
          id: candidate.id,
          status: candidate.status,
          topic: candidate.topic,
          text: candidate.text,
          similarity: candidate.similarity,
          source: candidate.source,
        },
      });
    }
    const mergeSuggestions = strong ? [] : active
      .filter((candidate) => !relationMap.has(candidate.id))
      .map((candidate) => ({ ...candidate, suggestion: '可合并成更高阶条目，旧条 superseded 留档' }));
    return { relationRecords, mergeSuggestions };
  }

  /**
   * ADR-0012 §4.1：正文变更的 update / supersede 补相似候选门禁。
   * 与 add 使用同一 computeCandidates / evaluateRelationGate / memory.similarity.*；
   * target 排除；迁移 / 系统豁免；shadow 只算、只记、不拒。
   */
  async function evaluateUpdateSupersedeGate({ s, target, text, topic, raw, opts }) {
    const mode = runtimeConfig.memory.writeGate.updateSupersede;
    const base = {
      similarityGate: 'checked',
      similarityGateMode: mode,
      candidates: [],
      relations: [],
      mergeSuggestions: [],
      similarity: { degraded: false, reason: undefined },
    };
    if (opts?.merge === true) return { ...base, similarityGate: 'skipped:merge' };
    if (opts?.migration === true) return { ...base, similarityGate: 'skipped:migration' };
    if (opts?.system === true) return { ...base, similarityGate: 'skipped:system' };
    if (mode === 'off') return { ...base, similarityGate: 'skipped:disabled' };
    let similar;
    try {
      similar = await computeCandidates(s, text, {
        excludeIds: [target.id],
        signal: opts?.signal,
        timeoutMs: 2000,
      });
    } catch (error) {
      similar = {
        candidates: [],
        degraded: true,
        degradeReason: opts?.signal?.aborted ? 'aborted' : String(error?.message ?? error).slice(0, 160),
      };
    }
    const out = {
      ...base,
      candidates: similar.candidates,
      similarity: { degraded: Boolean(similar.degraded), reason: similar.degradeReason || undefined },
    };
    try {
      const relationList = collectRelations(raw, opts);
      const relationMap = normalizeRelations(relationList, similar.candidates);
      const strong = isStableTopicCategory(topic.category);
      const exemptIds = new Set();
      if (String(topic.role || '') === 'scoped') {
        const targetTopic = normalizeTopic(topic.topic);
        for (const candidate of similar.candidates) {
          if (candidate.status === 'active'
            && isStableTopicCategory(candidate.topicCategory)
            && normalizeTopic(candidate.topic) === targetTopic) exemptIds.add(candidate.id);
        }
      }
      const gate = evaluateRelationGate({
        strong,
        candidates: similar.candidates,
        relationMap,
        exemptIds,
        implicitReason: String(raw?.reason ?? opts?.reason ?? '').trim().slice(0, 300),
      });
      return {
        ...out,
        similarityGate: mode === 'shadow' ? 'shadow' : 'checked',
        relations: gate.relationRecords,
        mergeSuggestions: gate.mergeSuggestions,
      };
    } catch (error) {
      if (mode === 'shadow' && error?.isMemoryRejection) {
        logger(`写入门禁 shadow：正文变更本应拒绝 ${error.code || 'memory-rejected'}（未拒绝，仅审计）`);
        return {
          ...out,
          similarityGate: 'shadow-would-reject',
          wouldReject: {
            code: error.code || 'memory-rejected',
            message: String(error.message ?? error).slice(0, 500),
            candidates: asArray(error.candidates).slice(0, 10),
          },
        };
      }
      throw error;
    }
  }

  function slotConflictCandidates(s, { category, topic, status, role, excludeIds = [] }) {
    if (!isStableTopicCategory(category)) return [];
    if (String(status) !== 'active') return [];
    if (String(role || 'current') === 'scoped') return [];
    const key = normalizeTopic(topic);
    if (!key) return [];
    const exclude = new Set(asArray(excludeIds).map(String));
    return s.readEntries()
      .filter((row) => (
        !row.deletedAt
        && !exclude.has(row.id)
        && !isSystemEntry(row)
        && row.status === 'active'
        && isStableTopicCategory(row.topicCategory)
        && normalizeTopic(row.topic) === key
        && String(row.topicRole || 'current') === 'current'
      ))
      .map((row) => publicCandidate(row, { reason: '同 topic 已有 active 现行版' }));
  }

  function quotaSummary(rows) {
    const entries = rows.filter((row) => (
      !row.deletedAt
      && row.tier === 'active'
      && row.status === 'active'
      && !isSystemEntry(row)
    ));
    return {
      count: entries.length,
      chars: entries.reduce((sum, row) => sum + entryChars(row.text), 0),
      entries,
    };
  }

  function assertQuota(afterRows, beforeRows) {
    const before = quotaSummary(beforeRows);
    const after = quotaSummary(afterRows);
    const over = after.count > options.activeMaxEntries || after.chars > options.activeMaxChars;
    const netIncrease = after.count > before.count || after.chars > before.chars;
    if (over && netIncrease) {
      const candidates = [...after.entries]
        .sort((a, b) => memoryScore(a, { now: now() }) - memoryScore(b, { now: now() }))
        .slice(0, Math.max(1, options.similarity.topK))
        .map((row) => publicCandidate(row, { reason: '占用 active 配额；可归档/合并/转 dormant 腾出预算' }));
      throw rejection(
        `active 配额超限：条数 ${after.count}/${options.activeMaxEntries}、字数 ${after.chars}/${options.activeMaxChars}；本次使 active 净增，已拒绝（先归档/合并/转 dormant 腾出预算，不自动删除）`,
        { code: 'quota-exceeded', candidates },
      );
    }
    return { before, after };
  }

  function systemFields(raw, trustedSystem) {
    let meta = isObject(raw.meta) ? { ...raw.meta } : {};
    // 新流程不再写旧 meta.dormant 标记；历史值读取兼容在 normalizeSpaceEntry 做。
    delete meta.dormant;
    const id = String(raw.id ?? '').trim();
    const claimed = Boolean(
      !trustedSystem && (
        meta.systemEntry === true
        || meta.system === true
        || (meta.worklog === true && !isWorklogMemoryId(id))
      ),
    );
    if (!trustedSystem) {
      delete meta.systemEntry;
      delete meta.system;
      if (!isWorklogMemoryId(id)) delete meta.worklog;
    }
    if (trustedSystem && !isWorklogMemoryId(id)) meta.systemEntry = true;
    return { meta, claimed };
  }

  function relationInputRefs(input) {
    return normalizeSourceRefs(input?.sourceRefs, { required: true });
  }

  async function add(input = {}, opts = {}) {
    const s = space();
    const raw = isObject(input) ? input : {};
    const trustedSystem = opts.system === true;
    const at = Number(now());
    const runId = resolveRunId(opts.runId ?? raw.runId);
    let actor = resolveActor(opts.actor, raw, 'agent');
    if (trustedSystem && opts.actor === undefined && raw.actor === undefined && raw.by === undefined) actor = 'system';
    const rawId = String(raw.id ?? '').trim().slice(0, 120);
    const beforeRow = rawId ? s.get(rawId) : null;

    if (!trustedSystem && rawId && isWorklogMemoryId(rawId)) {
      const message = `普通写入不能使用系统条目 id：${rawId}（系统条目只能由系统代码生成）`;
      logger(`记忆写入被拒（系统条目冒用）：${message}`);
      auditChange(s, {
        runId, actor, op: 'reject', targetId: rawId, code: 'system-impersonation',
        reason: message, systemClaim: true,
      });
      throw markAudited(rejection(message, { code: 'system-impersonation' }));
    }
    if (beforeRow && !trustedSystem && isSystemEntry(beforeRow)) {
      const message = `系统条目只读，普通写入不能覆盖：${beforeRow.id}`;
      logger(`记忆写入被拒（覆盖系统条目）：${message}`);
      auditChange(s, {
        runId, actor, op: 'reject', targetId: beforeRow.id, code: 'system-entry-readonly',
        reason: message, before: clone(beforeRow), systemClaim: true,
      });
      throw markAudited(rejection(message, { code: 'system-entry-readonly' }));
    }

    // 来源必填并校验
    const sourceCheck = normalizeSourceRefs(raw.sourceRefs, { required: true });
    if (!sourceCheck.ok) throw rejection(sourceCheck.error, { code: 'source-refs-invalid' });
    const sourceRefs = sourceCheck.refs;
    if (!trustedSystem && sourceRefs.some((ref) => ref.kind === 'system')) {
      logger(`记忆写入来源自填 kind=system：${raw.text?.slice?.(0, 40) || rawId || '(无 id)'}（不获系统豁免）`);
    }

    // halfLifeDays：普通写入必填并校验；系统条目由配置固定值给
    let halfLifeDays;
    if (trustedSystem) {
      const configCheck = validateHalfLifeDays(options.systemHalfLifeDays);
      if (!configCheck.ok) throw new Error(`系统条目 halfLifeDays 配置非法：${configCheck.error}`);
      halfLifeDays = configCheck.value;
    } else {
      const halfCheck = validateHalfLifeDays(raw.halfLifeDays);
      if (!halfCheck.ok) throw rejection(halfCheck.error, { code: 'half-life-invalid' });
      halfLifeDays = halfCheck.value;
    }

    // topic 字段与五类稳定事实槽位前置字段
    let topicResolved;
    if (trustedSystem) {
      const category = isTopicCategory(raw.topicCategory) ? String(raw.topicCategory).trim() : '';
      const topic = normalizeTopic(raw.topic);
      const role = topic ? (TOPIC_ROLES.includes(raw.topicRole) ? raw.topicRole : 'current') : '';
      topicResolved = { ok: true, category, topic, role, note: normalizeTopicNote(raw.topicNote) };
    } else {
      if (raw.topicCategory === undefined || raw.topicCategory === null || String(raw.topicCategory).trim() === '') {
        throw rejection('topicCategory 必填（五类稳定事实：canon / preference / commitment / open_loop / decision；其他可用 other 或更细类别）', { code: 'topic-category-required' });
      }
      const category = String(raw.topicCategory).trim();
      if (!isTopicCategory(category)) {
        throw rejection(`topicCategory 非法：${category}（只允许 ${['canon', 'preference', 'commitment', 'open_loop', 'decision', 'event', 'emotion', 'meme', 'slang', 'relation', 'scenario', 'other'].join('/')}）`, { code: 'topic-category-invalid' });
      }
      const resolved = resolveTopicFields({
        categoryRaw: category,
        topicRaw: raw.topic,
        roleRaw: raw.topicRole,
        noteRaw: raw.topicNote,
      });
      if (!resolved.ok) throw rejection(resolved.error, { code: 'topic-invalid' });
      if (isStableTopicCategory(category) && !resolved.topic) {
        throw rejection(`topicCategory=${category} 属于五类稳定事实，必须带 topic`, { code: 'topic-required' });
      }
      if (resolved.role === 'scoped' && !String(raw.reason ?? opts.reason ?? '').trim()) {
        throw rejection('topicRole=scoped 并存必须写理由（reason）', { code: 'scoped-reason-required' });
      }
      topicResolved = resolved;
    }

    const statusRaw = raw.status === undefined || raw.status === null ? '' : String(raw.status).trim();
    let status = 'active';
    if (statusRaw) {
      if (!MEMORY_STATUSES.includes(statusRaw)) {
        throw rejection(`status 只接受 active / dormant / superseded / archived（当前 ${statusRaw}）`, { code: 'status-invalid' });
      }
      status = statusRaw;
    }
    const kind = raw.kind === undefined || raw.kind === null || String(raw.kind).trim() === ''
      ? 'fact'
      : String(raw.kind).trim();
    if (!MEMORY_KINDS.includes(kind)) throw rejection(`kind 非法：${kind}`, { code: 'kind-invalid' });
    const tierRaw = raw.tier === undefined || raw.tier === null ? '' : String(raw.tier).trim();
    const tier = tierRaw || 'active';
    if (!MEMORY_TIERS.includes(tier)) throw rejection(`tier 非法：${tier}`, { code: 'tier-invalid' });
    const occurredAt = optionalDay(raw.occurredAt, 'occurredAt');
    const reviewAt = raw.reviewAt !== undefined ? optionalDay(raw.reviewAt, 'reviewAt') : (beforeRow?.reviewAt || '');
    if (kind === 'open_loop' && !reviewAt) {
      throw rejection('kind=open_loop 必须带 reviewAt（YYYY-MM-DD）', { code: 'review-at-required' });
    }
    const text = cleanText(raw.text);
    if (!text) throw rejection('text 不能为空', { code: 'text-required' });

    const { meta, claimed } = systemFields(raw, trustedSystem);
    const systemClaim = claimed || (!trustedSystem && sourceRefs.some((ref) => ref.kind === 'system'));
    const sourceDays = uniqueDays(raw.sourceDays, sourceRefsDays(sourceRefs));
    const createdAt = Number(raw.createdAt) || at;
    const entryInput = {
      id: rawId || undefined,
      space: raw.space,
      kind,
      tier,
      status,
      text,
      tags: raw.tags,
      importance: tier === 'core' ? 5 : raw.importance,
      confidence: raw.confidence,
      sourceDays,
      sourceEventIds: raw.sourceEventIds,
      sourceRefs,
      occurredAt,
      halfLifeDays,
      topicCategory: topicResolved.category,
      topic: topicResolved.topic,
      topicRole: topicResolved.role,
      topicNote: topicResolved.note,
      reviewAt,
      supersedes: raw.supersedes,
      by: trustedSystem ? 'agent' : entryBy(actor),
      createdAt,
      updatedAt: at,
      lastConfirmedAt: at,
      useCount: 0,
      lastUsedAt: 0,
      mentionCount: 0,
      lastMentionedAt: 0,
      deletedAt: null,
      validFrom: Number(raw.validFrom) || at,
      validTo: 0,
      meta,
    };
    const preview = { id: rawId || '__new__', ...entryInput, meta };

    let gateInfo = { degraded: false, degradeReason: '', candidates: [], relations: [], mergeSuggestions: [] };
    if (!trustedSystem) {
      const rows = s.readEntries();
      const excludeIds = rawId ? [rawId] : [];
      const slotCandidates = slotConflictCandidates(s, {
        category: topicResolved.category,
        topic: topicResolved.topic,
        status,
        role: topicResolved.role,
        excludeIds,
      });
      if (slotCandidates.length) {
        throw rejection(
          `同 topic 已存在 active 现行版（topic=${topicResolved.topic}）：拒绝新增；请改为 update / supersede，或按 §2 用 topicRole=scoped + topicNote 显式并存（并给理由）`,
          { code: 'topic-slot-conflict', candidates: slotCandidates },
        );
      }
      const similar = await computeCandidates(s, text, { excludeIds });
      gateInfo = {
        degraded: similar.degraded,
        degradeReason: similar.degradeReason,
        candidates: similar.candidates,
        relations: [],
        mergeSuggestions: [],
      };
      const relationList = collectRelations(raw, opts);
      const relationMap = normalizeRelations(relationList, similar.candidates);
      const strong = isStableTopicCategory(topicResolved.category);
      const exemptIds = new Set();
      if (topicResolved.role === 'scoped') {
        for (const candidate of similar.candidates) {
          if (candidate.status === 'active'
            && isStableTopicCategory(candidate.topicCategory)
            && normalizeTopic(candidate.topic) === topicResolved.topic) exemptIds.add(candidate.id);
        }
      }
      const gate = evaluateRelationGate({
        strong,
        candidates: similar.candidates,
        relationMap,
        exemptIds,
        implicitReason: String(raw.reason ?? opts.reason ?? '').trim().slice(0, 300),
      });
      gateInfo.relations = gate.relationRecords;
      gateInfo.mergeSuggestions = gate.mergeSuggestions;
      if (gateInfo.degraded) logger(`写入相似候选降级（词面）：${gateInfo.degradeReason || 'vector-unavailable'}`);
      const afterRows = rows.filter((row) => row.id !== preview.id);
      afterRows.push(preview);
      assertQuota(afterRows, rows);
    }

    const saved = s.add(entryInput);
    vectorFor(s)?.invalidate();
    const reason = String(raw.reason ?? opts.reason ?? '').trim().slice(0, 300);
    const record = {
      runId,
      actor,
      op: 'add',
      targetId: saved.id,
      before: beforeRow ? clone(beforeRow) : null,
      after: clone(saved),
      overwrite: Boolean(beforeRow),
      sourceRefs,
      occurredAt: saved.occurredAt || undefined,
      reason,
      ...auditExtra(opts),
    };
    if (trustedSystem || isSystemEntry(saved)) {
      record.systemEntry = true;
      record.system = trustedSystem || undefined;
    } else {
      record.candidates = gateInfo.candidates;
      record.relations = gateInfo.relations;
      record.mergeSuggestions = gateInfo.mergeSuggestions;
      record.similarity = { degraded: gateInfo.degraded, reason: gateInfo.degradeReason || undefined };
      if (systemClaim) record.systemClaim = true;
    }
    auditChange(s, record);
    return {
      ...saved,
      gate: trustedSystem || isSystemEntry(saved)
        ? undefined
        : {
          degraded: gateInfo.degraded,
          degradeReason: gateInfo.degradeReason || undefined,
          candidates: gateInfo.candidates,
          relations: gateInfo.relations,
          mergeSuggestions: gateInfo.mergeSuggestions,
        },
    };
  }

  async function update(id, patch = {}, opts = {}) {
    const s = space();
    const key = String(id ?? '').trim();
    const existing = s.get(key);
    if (!existing) throw rejection(`没有找到记忆：${key}`, { code: 'not-found' });
    if (existing.deletedAt) throw rejection(`记忆已删除，先恢复再修改：${key}`, { code: 'deleted' });
    if (isSystemEntry(existing) && opts.system !== true) {
      const message = `系统条目只读，普通写入不能修改：${existing.id}`;
      logger(`记忆写入被拒（修改系统条目）：${message}`);
      auditChange(s, { runId: resolveRunId(opts.runId), actor: resolveActor(opts.actor, patch, 'agent'), op: 'reject', targetId: existing.id, code: 'system-entry-readonly', reason: message, before: clone(existing) });
      throw markAudited(rejection(message, { code: 'system-entry-readonly' }));
    }
    const raw = isObject(patch) ? patch : {};
    const trustedSystem = opts.system === true;
    const migrationMode = opts.migration === true;
    const at = Number(now());
    const runId = resolveRunId(opts.runId ?? raw.runId);
    const actor = resolveActor(opts.actor, raw, 'agent');
    const sourceInput = raw.sourceRefs !== undefined ? raw.sourceRefs : opts.sourceRefs;
    const sourceCheck = normalizeSourceRefs(sourceInput, { required: true });
    if (!sourceCheck.ok) throw rejection(sourceCheck.error, { code: 'source-refs-invalid' });
    const sourceRefs = sourceCheck.refs;

    const hasText = raw.text !== undefined;
    const nextText = cleanText(hasText ? raw.text : existing.text);
    if (hasText && !nextText) throw rejection('text 不能为空', { code: 'text-required' });
    const textChanged = nextText !== existing.text;

    let halfLifeDays = existing.halfLifeDays;
    if (raw.halfLifeDays !== undefined) {
      const halfCheck = validateHalfLifeDays(raw.halfLifeDays);
      if (!halfCheck.ok) throw rejection(halfCheck.error, { code: 'half-life-invalid' });
      halfLifeDays = halfCheck.value;
    }
    if (textChanged && raw.halfLifeDays === undefined && !migrationMode) {
      throw rejection('改写正文必须带 halfLifeDays（正整数或 -1，无默认档）', { code: 'half-life-required' });
    }

    if (textChanged && !existing.topicCategory && raw.topicCategory === undefined && !migrationMode) {
      throw rejection('改写正文需要带 topicCategory（存量条目先回填类别）', { code: 'topic-category-required' });
    }
    if (raw.topicCategory !== undefined && String(raw.topicCategory ?? '').trim() !== '' && !isTopicCategory(raw.topicCategory)) {
      throw rejection(`topicCategory 非法：${raw.topicCategory}`, { code: 'topic-category-invalid' });
    }
    const resolvedTopic = resolveTopicFields({
      categoryRaw: raw.topicCategory,
      topicRaw: raw.topic,
      roleRaw: raw.topicRole,
      noteRaw: raw.topicNote,
      existing,
    });
    if (!resolvedTopic.ok) throw rejection(resolvedTopic.error, { code: 'topic-invalid' });
    if (isStableTopicCategory(resolvedTopic.category) && !resolvedTopic.topic && !migrationMode) {
      throw rejection(`topicCategory=${resolvedTopic.category} 属于五类稳定事实，必须带 topic`, { code: 'topic-required' });
    }

    const kind = raw.kind !== undefined ? String(raw.kind).trim() : existing.kind;
    if (!MEMORY_KINDS.includes(kind)) throw rejection(`kind 非法：${kind}`, { code: 'kind-invalid' });
    const tierRaw = raw.tier !== undefined ? String(raw.tier ?? '').trim() : existing.tier;
    const tier = tierRaw || existing.tier;
    if (!MEMORY_TIERS.includes(tier)) throw rejection(`tier 非法：${tier}`, { code: 'tier-invalid' });
    let status = existing.status;
    if (raw.status !== undefined && raw.status !== null && String(raw.status).trim() !== '') {
      const statusRaw = String(raw.status).trim();
      if (!MEMORY_STATUSES.includes(statusRaw)) {
        throw rejection(`status 只接受 active / dormant / superseded / archived（当前 ${statusRaw}）`, { code: 'status-invalid' });
      }
      status = statusRaw;
    }
    const reviewAt = raw.reviewAt !== undefined ? optionalDay(raw.reviewAt, 'reviewAt') : existing.reviewAt;
    if (kind === 'open_loop' && !reviewAt && !migrationMode) {
      throw rejection('kind=open_loop 必须带 reviewAt（YYYY-MM-DD）', { code: 'review-at-required' });
    }
    const occurredAt = raw.occurredAt !== undefined ? optionalDay(raw.occurredAt, 'occurredAt') : existing.occurredAt;
    if (resolvedTopic.role === 'scoped' && existing.topicRole !== 'scoped'
      && !String(raw.reason ?? opts.reason ?? '').trim()) {
      throw rejection('切换为 topicRole=scoped 必须写理由（reason）', { code: 'scoped-reason-required' });
    }

    const { meta: sanitizedMeta } = systemFields({ ...raw, id: existing.id }, trustedSystem);
    const meta = { ...(existing.meta || {}), ...sanitizedMeta };
    const mergedRefs = mergeSourceRefs(existing.sourceRefs, sourceRefs);
    const sourceDays = uniqueDays(existing.sourceDays, raw.sourceDays, sourceRefsDays(sourceRefs));
    const sourceEventIds = [...new Set([...asArray(existing.sourceEventIds), ...asArray(raw.sourceEventIds)])].slice(0, 200);
    const tags = raw.tags !== undefined ? raw.tags : existing.tags;
    const importance = tier === 'core' ? 5 : (raw.importance !== undefined ? raw.importance : existing.importance);
    const next = {
      ...existing,
      kind,
      tier,
      status,
      text: nextText,
      tags,
      importance,
      confidence: raw.confidence !== undefined ? raw.confidence : existing.confidence,
      sourceDays,
      sourceEventIds,
      sourceRefs: mergedRefs,
      occurredAt,
      halfLifeDays,
      topicCategory: resolvedTopic.category,
      topic: resolvedTopic.topic,
      topicRole: resolvedTopic.role,
      topicNote: resolvedTopic.note,
      reviewAt,
      by: entryBy(actor),
      // 迁移专用模式（ADR-0011 §7）：回填不刷新 updatedAt / lastConfirmedAt / validFrom。
      updatedAt: migrationMode ? existing.updatedAt : at,
      lastConfirmedAt: migrationMode ? existing.lastConfirmedAt : (textChanged ? at : existing.lastConfirmedAt),
      ...(migrationMode ? {
        supersededBy: raw.supersededBy !== undefined
          ? (String(raw.supersededBy ?? '').trim().slice(0, 120) || existing.supersededBy || '')
          : existing.supersededBy,
        validTo: status === 'superseded'
          ? (Number(raw.validTo) > 0 ? Number(raw.validTo) : (Number(existing.validTo) > 0 ? existing.validTo : at))
          : existing.validTo,
      } : {}),
      meta,
    };

    const rows = s.readEntries();
    const slotCandidates = slotConflictCandidates(s, {
      category: resolvedTopic.category,
      topic: resolvedTopic.topic,
      status,
      role: resolvedTopic.role,
      excludeIds: [existing.id],
    });
    if (slotCandidates.length) {
      throw rejection(
        `同 topic 已存在另一条 active 现行版（topic=${resolvedTopic.topic}）：这次修改会造成槽位冲突；请先处理另一条或改用 scoped+topicNote`,
        { code: 'topic-slot-conflict', candidates: slotCandidates },
      );
    }
    assertQuota(rows.map((row) => (row.id === existing.id ? next : row)), rows);

    // ADR-0012 §4.1：只有正文实际变化才触发相似候选门禁；元数据变更不触发。
    const gateInfo = textChanged
      ? await evaluateUpdateSupersedeGate({ s, target: existing, text: nextText, topic: resolvedTopic, raw, opts })
      : {
        similarityGate: 'skipped:metadata-only',
        similarityGateMode: runtimeConfig.memory.writeGate.updateSupersede,
        candidates: [],
        relations: [],
        mergeSuggestions: [],
        similarity: { degraded: false, reason: undefined },
      };

    const updated = s.update(existing.id, next);
    vectorFor(s)?.invalidate();
    const reason = String(raw.reason ?? opts.reason ?? '').trim().slice(0, 300);
    const statusChanged = updated.status !== existing.status;
    auditChange(s, {
      runId,
      actor,
      op: 'update',
      targetId: existing.id,
      before: clone(existing),
      after: clone(updated),
      sourceRefs,
      occurredAt: updated.occurredAt || undefined,
      reason,
      textChanged,
      similarityGate: gateInfo.similarityGate,
      similarityGateMode: gateInfo.similarityGateMode,
      candidates: gateInfo.candidates,
      relations: gateInfo.relations,
      mergeSuggestions: gateInfo.mergeSuggestions,
      similarity: gateInfo.similarity,
      ...(gateInfo.wouldReject ? { wouldReject: gateInfo.wouldReject } : {}),
      migration: migrationMode ? true : undefined,
      migrationAction: migrationMode ? (String(opts.migrationAction ?? '').trim() || undefined) : undefined,
      statusChange: statusChanged ? { from: existing.status, to: updated.status } : undefined,
      topicChange: (existing.topic !== updated.topic || existing.topicRole !== updated.topicRole || existing.topicCategory !== updated.topicCategory)
        ? { from: { topicCategory: existing.topicCategory, topic: existing.topic, topicRole: existing.topicRole, topicNote: existing.topicNote }, to: { topicCategory: updated.topicCategory, topic: updated.topic, topicRole: updated.topicRole, topicNote: updated.topicNote } }
        : undefined,
      ...auditExtra(opts),
    });
    return updated;
  }

  async function supersede(id, patch = {}, opts = {}) {
    const s = space();
    const key = String(id ?? '').trim();
    const before = s.get(key);
    if (!before) throw rejection(`没有找到记忆：${key}`, { code: 'not-found' });
    if (before.deletedAt) throw rejection(`记忆已删除，不能 supersede：${key}`, { code: 'deleted' });
    if (isSystemEntry(before) && opts.system !== true) {
      const message = `系统条目只读，普通写入不能 supersede：${before.id}`;
      auditChange(s, { runId: resolveRunId(opts.runId), actor: resolveActor(opts.actor, patch, 'agent'), op: 'reject', targetId: before.id, code: 'system-entry-readonly', reason: message, before: clone(before) });
      throw markAudited(rejection(message, { code: 'system-entry-readonly' }));
    }
    if (before.status === 'superseded' || before.status === 'archived') {
      throw rejection(`条目已是 ${before.status}，不能再 supersede：${before.id}`, { code: 'status-invalid', candidates: [publicRow(before)] });
    }
    const raw = isObject(patch) ? patch : {};
    const at = Number(now());
    const runId = resolveRunId(opts.runId ?? raw.runId);
    const actor = resolveActor(opts.actor, raw, 'agent');
    const sourceCheck = normalizeSourceRefs(raw.sourceRefs !== undefined ? raw.sourceRefs : opts.sourceRefs, { required: true });
    if (!sourceCheck.ok) throw rejection(sourceCheck.error, { code: 'source-refs-invalid' });
    const sourceRefs = sourceCheck.refs;
    const text = cleanText(raw.text);
    if (!text) throw rejection('supersede 需要新正文 text', { code: 'text-required' });
    const trustedSystem = opts.system === true;
    let halfLifeDays;
    if (trustedSystem) halfLifeDays = options.systemHalfLifeDays;
    else {
      const halfCheck = validateHalfLifeDays(raw.halfLifeDays);
      if (!halfCheck.ok) throw rejection(halfCheck.error, { code: 'half-life-invalid' });
      halfLifeDays = halfCheck.value;
    }

    let category = raw.topicCategory !== undefined ? String(raw.topicCategory ?? '').trim() : before.topicCategory;
    if (!trustedSystem && !category) {
      throw rejection('supersede 需要 topicCategory（新条目不是存量回填，必须写明类别）', { code: 'topic-category-required' });
    }
    if (!trustedSystem && category && !isTopicCategory(category)) {
      throw rejection(`topicCategory 非法：${category}`, { code: 'topic-category-invalid' });
    }
    let resolvedTopic;
    if (trustedSystem) {
      const topic = normalizeTopic(raw.topic !== undefined ? raw.topic : before.topic);
      resolvedTopic = {
        ok: true,
        category: isTopicCategory(category) ? category : '',
        topic,
        role: topic ? (TOPIC_ROLES.includes(raw.topicRole) ? raw.topicRole : (TOPIC_ROLES.includes(before.topicRole) ? before.topicRole : 'current')) : '',
        note: normalizeTopicNote(raw.topicNote !== undefined ? raw.topicNote : before.topicNote),
      };
    } else {
      resolvedTopic = resolveTopicFields({
        categoryRaw: category,
        topicRaw: raw.topic !== undefined ? raw.topic : before.topic,
        roleRaw: raw.topicRole !== undefined ? raw.topicRole : before.topicRole,
        noteRaw: raw.topicNote !== undefined ? raw.topicNote : before.topicNote,
        existing: before,
      });
      if (!resolvedTopic.ok) throw rejection(resolvedTopic.error, { code: 'topic-invalid' });
      if (isStableTopicCategory(resolvedTopic.category) && !resolvedTopic.topic) {
        throw rejection(`topicCategory=${resolvedTopic.category} 属于五类稳定事实，必须带 topic`, { code: 'topic-required' });
      }
      if (resolvedTopic.role === 'scoped' && !String(raw.reason ?? opts.reason ?? '').trim()) {
        throw rejection('topicRole=scoped 并存必须写理由（reason）', { code: 'scoped-reason-required' });
      }
    }

    const kind = raw.kind !== undefined ? String(raw.kind).trim() : before.kind;
    if (!MEMORY_KINDS.includes(kind)) throw rejection(`kind 非法：${kind}`, { code: 'kind-invalid' });
    const tierRaw = raw.tier !== undefined ? String(raw.tier ?? '').trim() : before.tier;
    const tier = tierRaw || before.tier;
    if (!MEMORY_TIERS.includes(tier)) throw rejection(`tier 非法：${tier}`, { code: 'tier-invalid' });
    const reviewAt = raw.reviewAt !== undefined ? optionalDay(raw.reviewAt, 'reviewAt') : before.reviewAt;
    if (kind === 'open_loop' && !reviewAt) {
      throw rejection('kind=open_loop 必须带 reviewAt（YYYY-MM-DD）', { code: 'review-at-required' });
    }
    const occurredAt = raw.occurredAt !== undefined ? optionalDay(raw.occurredAt, 'occurredAt') : (before.occurredAt || '');
    const { meta: sanitizedMeta } = systemFields({ ...raw, id: '' }, trustedSystem);
    const meta = { ...(before.meta || {}), ...sanitizedMeta, supersededFrom: before.id };
    if (!trustedSystem) {
      delete meta.systemEntry;
      delete meta.system;
      delete meta.worklog;
      delete meta.dormant;
    }
    const mergedRefs = mergeSourceRefs(before.sourceRefs, sourceRefs);
    const sourceDays = uniqueDays(before.sourceDays, raw.sourceDays, sourceRefsDays(sourceRefs));
    const sourceEventIds = [...new Set([...asArray(before.sourceEventIds), ...asArray(raw.sourceEventIds)])].slice(0, 200);
    const tags = raw.tags !== undefined ? raw.tags : before.tags;
    let newId = '';
    do { newId = generateMemoryId(at); } while (s.get(newId));
    const replacement = {
      id: newId,
      space: raw.space !== undefined ? raw.space : before.space,
      kind,
      tier,
      status: 'active',
      text,
      tags,
      importance: tier === 'core' ? 5 : (raw.importance !== undefined ? raw.importance : before.importance),
      confidence: raw.confidence !== undefined ? raw.confidence : 0.8,
      sourceDays,
      sourceEventIds,
      sourceRefs: mergedRefs,
      occurredAt,
      halfLifeDays,
      topicCategory: resolvedTopic.category,
      topic: resolvedTopic.topic,
      topicRole: resolvedTopic.role,
      topicNote: resolvedTopic.note,
      reviewAt,
      supersedes: [before.id],
      by: entryBy(actor),
      createdAt: at,
      updatedAt: at,
      lastConfirmedAt: at,
      useCount: 0,
      lastUsedAt: 0,
      mentionCount: 0,
      lastMentionedAt: 0,
      deletedAt: null,
      validFrom: at,
      validTo: 0,
      meta,
    };
    const oldAfter = {
      ...before,
      status: 'superseded',
      supersededBy: newId,
      validTo: at,
      updatedAt: at,
    };

    const rows = s.readEntries();
    if (!trustedSystem) {
      const slotCandidates = slotConflictCandidates(s, {
        category: resolvedTopic.category,
        topic: resolvedTopic.topic,
        status: 'active',
        role: resolvedTopic.role,
        excludeIds: [before.id, newId],
      });
      if (slotCandidates.length) {
        throw rejection(
          `同 topic 已存在另一条 active 现行版（topic=${resolvedTopic.topic}）：supersede 会造成槽位冲突；请先处理另一条或改用 scoped+topicNote`,
          { code: 'topic-slot-conflict', candidates: slotCandidates },
        );
      }
      const afterRows = rows.map((row) => (row.id === before.id ? oldAfter : row));
      afterRows.push(replacement);
      assertQuota(afterRows, rows);
    }

    // ADR-0012 §4.1：supersede 每次都有新正文，排除 target 后走同一相似候选门禁。
    const gateInfo = await evaluateUpdateSupersedeGate({
      s,
      target: before,
      text,
      topic: resolvedTopic,
      raw,
      opts,
    });

    const savedReplacement = s.add(replacement);
    const savedOld = s.update(before.id, oldAfter);
    vectorFor(s)?.invalidate();
    const reason = String(raw.reason ?? opts.reason ?? '').trim().slice(0, 300);
    const common = {
      runId,
      actor,
      sourceRefs,
      occurredAt: savedReplacement.occurredAt || undefined,
      reason,
      similarityGate: gateInfo.similarityGate,
      similarityGateMode: gateInfo.similarityGateMode,
      candidates: gateInfo.candidates,
      relations: gateInfo.relations,
      mergeSuggestions: gateInfo.mergeSuggestions,
      similarity: gateInfo.similarity,
      ...(gateInfo.wouldReject ? { wouldReject: gateInfo.wouldReject } : {}),
      ...auditExtra(opts),
    };
    auditChange(s, {
      ...common,
      op: 'supersede',
      role: 'old',
      targetId: before.id,
      before: clone(before),
      after: clone(savedOld),
      replacementId: savedReplacement.id,
    });
    auditChange(s, {
      ...common,
      op: 'supersede',
      role: 'new',
      targetId: savedReplacement.id,
      before: null,
      after: clone(savedReplacement),
      supersedes: [before.id],
    });
    return { old: savedOld, replacement: savedReplacement };
  }

  async function remove(id, opts = {}) {
    const s = space();
    const key = String(id ?? '').trim();
    const existing = s.get(key);
    if (!existing) throw rejection(`没有找到记忆：${key}`, { code: 'not-found' });
    if (existing.deletedAt) throw rejection(`记忆已删除：${key}`, { code: 'deleted' });
    if (isSystemEntry(existing) && opts.system !== true) {
      const message = `系统条目只读，不能软删：${existing.id}`;
      auditChange(s, { runId: resolveRunId(opts.runId), actor: resolveActor(opts.actor, opts, 'owner'), op: 'reject', targetId: existing.id, code: 'system-entry-readonly', reason: message, before: clone(existing) });
      throw markAudited(rejection(message, { code: 'system-entry-readonly' }));
    }
    const at = Number(now());
    const runId = resolveRunId(opts.runId);
    const actor = resolveActor(opts.actor ?? 'owner', opts, 'owner');
    const sourceCheck = normalizeSourceRefs(opts.sourceRefs, { required: true });
    if (!sourceCheck.ok) throw rejection(sourceCheck.error, { code: 'source-refs-invalid' });
    const sourceRefs = sourceCheck.refs;
    const updated = s.update(existing.id, {
      deletedAt: at,
      by: entryBy(actor),
      updatedAt: at,
      sourceRefs: mergeSourceRefs(existing.sourceRefs, sourceRefs),
    });
    vectorFor(s)?.invalidate();
    auditChange(s, {
      runId,
      actor,
      op: 'delete',
      targetId: existing.id,
      before: clone(existing),
      after: clone(updated),
      sourceRefs,
      occurredAt: existing.occurredAt || undefined,
      reason: String(opts.reason ?? '').trim().slice(0, 300),
      ...auditExtra(opts),
    });
    return updated;
  }

  /**
   * 整理分身的软删入口（ADR-0011 §4）：core 也可软删，不再需要主人逐条批准；
   * active / knowledge 仍按逻辑日 04:00 换日、每日最多 5 条（core 不占该额度）。
   * 同时保留来源必填、审计、完整 before/after 与可恢复软删。
   */
  async function removeByConsolidator(id, opts = {}) {
    const s = space();
    const key = String(id ?? '').trim();
    const target = s.get(key);
    if (!target) return { ok: false, error: `没有找到记忆：${key}` };
    const targetCandidate = publicCandidate(target);
    if (target.deletedAt) return { ok: false, error: `记忆已删除：${key}`, candidates: [targetCandidate] };
    if (isSystemEntry(target)) return { ok: false, error: `系统条目只读，不能软删：${key}`, candidates: [targetCandidate] };
    const sourceCheck = normalizeSourceRefs(opts.sourceRefs, { required: true });
    if (!sourceCheck.ok) return { ok: false, error: sourceCheck.error, candidates: [targetCandidate] };
    const sourceRefs = sourceCheck.refs;

    const at = Number(now());
    const logicalDay = dayKeyOf(at, { rolloverHour });
    const usesDailyQuota = target.tier === 'active' || target.tier === 'knowledge';
    const used = s.list({ status: '', includeDeleted: true, limit: 0 }).filter((row) => (
      (row.tier === 'active' || row.tier === 'knowledge')
      && row.by === 'consolidator'
      && row.meta?.memoryOrganizer === true
      && Number(row.meta?.memoryOrganizerDeletedAt) > 0
      && dayKeyOf(Number(row.meta.memoryOrganizerDeletedAt), { rolloverHour }) === logicalDay
    )).length;
    if (usesDailyQuota && used >= MEMORY_ORGANIZER_MAX_DELETES_PER_DAY) {
      return {
        ok: false,
        error: `今天记忆整理最多软删 ${MEMORY_ORGANIZER_MAX_DELETES_PER_DAY} 条，今天的额度已用完`,
        candidates: [targetCandidate],
        code: 'delete-quota-exceeded',
      };
    }
    const runId = resolveRunId(opts.runId);
    const updated = s.update(key, {
      deletedAt: at,
      by: 'consolidator',
      updatedAt: at,
      sourceRefs: mergeSourceRefs(target.sourceRefs, sourceRefs),
      meta: {
        ...(target.meta || {}),
        memoryOrganizer: true,
        memoryOrganizerDeletedAt: at,
        memoryOrganizerDeletedDay: logicalDay,
      },
    });
    if (!updated) return { ok: false, error: `没有找到记忆：${key}` };
    vectorFor(s)?.invalidate();
    auditChange(s, {
      runId,
      actor: 'consolidator',
      op: 'delete',
      targetId: target.id,
      before: clone(target),
      after: clone(updated),
      sourceRefs,
      occurredAt: target.occurredAt || undefined,
      reason: String(opts.reason ?? '').trim().slice(0, 300),
      dailyLimit: MEMORY_ORGANIZER_MAX_DELETES_PER_DAY,
      deletedToday: usesDailyQuota ? used + 1 : used,
      ...auditExtra(opts),
    });
    return {
      ok: true,
      entry: updated,
      deletedToday: usesDailyQuota ? used + 1 : used,
      dailyLimit: MEMORY_ORGANIZER_MAX_DELETES_PER_DAY,
    };
  }

  async function restore(id, opts = {}) {
    const s = space();
    const key = String(id ?? '').trim();
    const existing = s.get(key);
    if (!existing) throw rejection(`没有找到记忆：${key}`, { code: 'not-found' });
    if (!existing.deletedAt) throw rejection(`记忆没有被删除，无需恢复：${key}`, { code: 'not-deleted' });
    if (isSystemEntry(existing) && opts.system !== true) {
      throw rejection(`系统条目只读，不能恢复：${existing.id}`, { code: 'system-entry-readonly' });
    }
    const sourceCheck = normalizeSourceRefs(opts.sourceRefs, { required: true });
    if (!sourceCheck.ok) throw rejection(sourceCheck.error, { code: 'source-refs-invalid' });
    const sourceRefs = sourceCheck.refs;
    const at = Number(now());
    const runId = resolveRunId(opts.runId);
    const actor = resolveActor(opts.actor ?? 'owner', opts, 'owner');
    const next = { ...existing, deletedAt: null, updatedAt: at, sourceRefs: mergeSourceRefs(existing.sourceRefs, sourceRefs) };
    const rows = s.readEntries();
    if (next.status === 'active') {
      const slotCandidates = slotConflictCandidates(s, {
        category: next.topicCategory,
        topic: next.topic,
        status: next.status,
        role: next.topicRole,
        excludeIds: [existing.id],
      });
      if (slotCandidates.length) {
        throw rejection(`恢复后会出现同 topic 多条 active 现行版：${next.topic}`, { code: 'topic-slot-conflict', candidates: slotCandidates });
      }
    }
    assertQuota(rows.map((row) => (row.id === existing.id ? next : row)), rows);
    const updated = s.update(existing.id, { deletedAt: null, updatedAt: at, sourceRefs: next.sourceRefs });
    vectorFor(s)?.invalidate();
    auditChange(s, {
      runId,
      actor,
      op: 'restore',
      targetId: existing.id,
      before: clone(existing),
      after: clone(updated),
      sourceRefs,
      occurredAt: updated.occurredAt || undefined,
      reason: String(opts.reason ?? '').trim().slice(0, 300),
      ...auditExtra(opts),
    });
    return updated;
  }

  /** 复审确认 / 续期：只刷新 lastConfirmedAt（保留正文、状态），并写审计。 */
  async function renew(id, opts = {}) {
    const s = space();
    const key = String(id ?? '').trim();
    const existing = s.get(key);
    if (!existing) throw rejection(`没有找到记忆：${key}`, { code: 'not-found' });
    if (existing.deletedAt) throw rejection(`记忆已删除：${key}`, { code: 'deleted' });
    if (existing.status !== 'active') {
      throw rejection(`只能续期 active 条目（当前 ${existing.status}）：${key}`, { code: 'status-invalid', candidates: [publicRow(existing)] });
    }
    if (isSystemEntry(existing)) throw rejection(`系统条目免复审，无需续期：${key}`, { code: 'system-entry-readonly' });
    const sourceCheck = normalizeSourceRefs(opts.sourceRefs, { required: true });
    if (!sourceCheck.ok) throw rejection(sourceCheck.error, { code: 'source-refs-invalid' });
    const sourceRefs = sourceCheck.refs;
    const at = Number(now());
    const runId = resolveRunId(opts.runId);
    const actor = resolveActor(opts.actor ?? 'review', opts, 'review');
    const updated = s.update(existing.id, {
      lastConfirmedAt: at,
      updatedAt: at,
      sourceRefs: mergeSourceRefs(existing.sourceRefs, sourceRefs),
    });
    vectorFor(s)?.invalidate();
    auditChange(s, {
      runId,
      actor,
      op: 'renew',
      targetId: existing.id,
      before: clone(existing),
      after: clone(updated),
      sourceRefs,
      occurredAt: updated.occurredAt || undefined,
      reason: String(opts.reason ?? '').trim().slice(0, 300),
      ...auditExtra(opts),
    });
    return updated;
  }

  /**
   * reinforce（蕴含/重复）：只作用于 active 目标，不新增、不改正文/useCount/lastUsedAt/topicRole，
   * mentionCount+1、lastMentionedAt=now、lastConfirmedAt=now。
   * 幂等键「目标 id + 来源 day/seq（非对话 day/kind）」持久化在 reinforce-keys.json；
   * 同一来源重放为 no-op，不重复 +1，不产生新的变更审计。
   */
  async function reinforce(id, opts = {}) {
    const s = space();
    const key = String(id ?? '').trim();
    const target = s.get(key);
    if (!target) throw rejection(`没有找到记忆：${key}`, { code: 'not-found' });
    if (target.deletedAt) throw rejection(`记忆已删除：${key}`, { code: 'deleted' });
    if (isSystemEntry(target)) throw rejection(`系统条目只读，不能 reinforce：${key}`, { code: 'system-entry-readonly' });
    if (target.status !== 'active') {
      throw rejection(`只能对 active 目标 reinforce（当前 ${target.status}）；不能借此复活 dormant / archived 或旧版：${key}`, {
        code: 'reinforce-inactive',
        candidates: [publicRow(target)],
      });
    }
    const sourceCheck = normalizeSourceRefs(opts.sourceRefs, { required: true });
    if (!sourceCheck.ok) throw rejection(sourceCheck.error, { code: 'source-refs-invalid' });
    const sourceRefs = sourceCheck.refs;

    const rawRelation = opts.relation;
    let relationType = '';
    let relationReason = '';
    let relationCandidate = '';
    if (typeof rawRelation === 'string') {
      relationType = normalizeRelationType(rawRelation);
    } else if (isObject(rawRelation)) {
      relationType = normalizeRelationType(rawRelation.type ?? rawRelation.relation ?? rawRelation.judgment ?? rawRelation.disposition);
      relationReason = String(rawRelation.reason ?? '').trim().slice(0, 300);
      relationCandidate = String(rawRelation.candidateId ?? rawRelation.targetId ?? '').trim();
    } else if (opts.relationType !== undefined) {
      relationType = normalizeRelationType(opts.relationType);
    } else if (opts.type !== undefined) {
      relationType = normalizeRelationType(opts.type);
    } else if (opts.judgment !== undefined) {
      relationType = normalizeRelationType(opts.judgment);
    }
    if (!relationType) {
      throw rejection('reinforce 需要候选关系判定：relation.type = entailment / duplicate（蕴含/重复）；矛盾或中立不能 reinforce', {
        code: 'relation-required',
        candidates: [publicRow(target)],
      });
    }
    if (relationType !== 'entailment') {
      throw rejection(
        relationType === 'contradiction'
          ? `目标 ${key} 被判定为矛盾/改口/极性反转，不得 reinforce；请改用 update / supersede`
          : `目标 ${key} 是中立判定，不构成本次 reinforce 的依据；请改用 update / supersede`,
        { code: relationType === 'contradiction' ? 'relation-contradiction' : 'relation-neutral-unsupported', candidates: [publicRow(target)] },
      );
    }
    if (relationCandidate && relationCandidate !== target.id) {
      throw rejection(`relation.candidateId=${relationCandidate} 与 reinforce 目标 ${target.id} 不一致`, {
        code: 'relation-target-mismatch',
        candidates: [publicRow(target)],
      });
    }

    // 不能绕过同 topic 槽位：存在多条现行版冲突时先按槽位/关系处理。
    if (target.topicCategory && target.topic) {
      const conflicts = slotConflictCandidates(s, {
        category: target.topicCategory,
        topic: target.topic,
        status: target.status,
        role: target.topicRole,
        excludeIds: [target.id],
      });
      if (conflicts.length) {
        throw rejection(`目标 ${target.id} 存在同 topic 多条现行版冲突（topic=${target.topic}），不能 reinforce/续期；先按槽位处理`, {
          code: 'topic-slot-conflict',
          candidates: conflicts,
        });
      }
    }

    const refKeys = sourceRefsKeys(sourceRefs).map((refKey) => `${target.id}|${refKey}`);
    const stored = s.readReinforceKeys();
    const unseen = refKeys.filter((refKey) => !stored[refKey]);
    if (!unseen.length) {
      logger(`记忆 reinforce 幂等跳过：${target.id}（来源 ${refKeys.join(', ')}）`);
      return {
        ...target,
        reinforce: { applied: false, noop: true, keys: refKeys },
      };
    }

    const at = Number(now());
    const runId = resolveRunId(opts.runId, 'reinforce');
    const actor = resolveActor(opts.actor, opts, 'agent');
    const updated = s.update(target.id, {
      mentionCount: (Number(target.mentionCount) || 0) + 1,
      lastMentionedAt: at,
      lastConfirmedAt: at,
      updatedAt: at,
      sourceRefs: mergeSourceRefs(target.sourceRefs, sourceRefs),
    });
    s.markReinforceKeys(refKeys, {
      targetId: target.id,
      runId,
      sourceRefs,
      relationType,
      at,
    });
    vectorFor(s)?.invalidate();
    auditChange(s, {
      runId,
      actor,
      op: 'reinforce',
      targetId: target.id,
      before: clone(target),
      after: clone(updated),
      sourceRefs,
      occurredAt: updated.occurredAt || undefined,
      reason: relationReason || String(opts.reason ?? '').trim().slice(0, 300),
      relation: {
        candidateId: target.id,
        type: relationType,
        reason: relationReason || String(opts.reason ?? '').trim().slice(0, 300),
      },
      idempotencyKeys: refKeys,
      ...auditExtra(opts),
    });
    return {
      ...updated,
      reinforce: { applied: true, noop: false, keys: refKeys },
    };
  }

  /**
   * merge（整理分身 apply_ops 的合并 op）：把一条或多条旧条目并入主条目，
   * 主条目按 update 门禁更新（正文改写仍需 halfLifeDays），其余条目一律转
   * superseded 留档（supersededBy=主条目），不硬删、不丢来源。
   */
  async function merge(primaryId, otherIds = [], patch = {}, opts = {}) {
    const s = space();
    const key = String(primaryId ?? '').trim();
    const primary = s.get(key);
    if (!primary) throw rejection(`没有找到记忆：${key}`, { code: 'not-found' });
    if (primary.deletedAt) throw rejection(`记忆已删除，不能 merge：${key}`, { code: 'deleted' });
    if (isSystemEntry(primary)) throw rejection(`系统条目只读，不能 merge：${primary.id}`, { code: 'system-entry-readonly' });
    if (primary.status === 'superseded' || primary.status === 'archived') {
      throw rejection(`主条目已是 ${primary.status}，不能 merge：${primary.id}`, { code: 'status-invalid', candidates: [publicRow(primary)] });
    }
    const others = [...new Set(asArray(otherIds).map((id) => String(id ?? '').trim()).filter(Boolean))]
      .filter((id) => id !== primary.id);
    if (!others.length) {
      throw rejection('merge 需要至少一个其它条目 id', { code: 'merge-ids-required' });
    }
    const otherRows = [];
    for (const id of others) {
      const row = s.get(id);
      if (!row || row.deletedAt) throw rejection(`merge 目标不存在或已删除：${id}`, { code: 'not-found', candidates: [publicRow(primary)] });
      if (isSystemEntry(row)) throw rejection(`系统条目只读，不能 merge：${row.id}`, { code: 'system-entry-readonly' });
      if (row.status === 'superseded' || row.status === 'archived') {
        throw rejection(`merge 目标已是 ${row.status}：${row.id}`, { code: 'status-invalid', candidates: [publicRow(row)] });
      }
      otherRows.push(row);
    }
    const raw = isObject(patch) ? patch : {};
    const sourceCheck = normalizeSourceRefs(raw.sourceRefs !== undefined ? raw.sourceRefs : opts.sourceRefs, { required: true });
    if (!sourceCheck.ok) throw rejection(sourceCheck.error, { code: 'source-refs-invalid' });
    const sourceRefs = sourceCheck.refs;
    const reason = String(raw.reason ?? opts.reason ?? '').trim().slice(0, 300);
    const tags = [...new Set([
      ...asArray(primary.tags),
      ...otherRows.flatMap((row) => asArray(row.tags)),
      ...asArray(raw.tags),
    ])].slice(0, 8);
    const sourceDays = uniqueDays(primary.sourceDays, ...otherRows.map((row) => row.sourceDays), raw.sourceDays, sourceRefsDays(sourceRefs));
    const sourceEventIds = [...new Set([
      ...asArray(primary.sourceEventIds),
      ...otherRows.flatMap((row) => asArray(row.sourceEventIds)),
      ...asArray(raw.sourceEventIds),
    ])].slice(0, 200);

    const updatedPrimary = await update(primary.id, {
      ...raw,
      tags,
      sourceDays,
      sourceEventIds,
      sourceRefs,
      reason,
    }, {
      ...opts,
      merge: true,
      audit: {
        ...(isObject(opts.audit) ? opts.audit : {}),
        mergeInto: primary.id,
        mergeFrom: others,
      },
    });

    const at = Number(now());
    const runId = resolveRunId(opts.runId ?? raw.runId);
    const actor = resolveActor(opts.actor ?? raw.actor, raw, 'agent');
    const superseded = [];
    for (const row of otherRows) {
      const saved = s.update(row.id, {
        status: 'superseded',
        supersededBy: primary.id,
        validTo: at,
        updatedAt: at,
        sourceRefs: mergeSourceRefs(row.sourceRefs, sourceRefs),
      });
      superseded.push(saved);
      auditChange(s, {
        runId,
        actor,
        op: 'merge',
        role: 'merged',
        targetId: row.id,
        before: clone(row),
        after: clone(saved),
        mergedInto: primary.id,
        sourceRefs,
        occurredAt: saved.occurredAt || undefined,
        reason,
        ...auditExtra(opts),
      });
    }
    vectorFor(s)?.invalidate();
    return { primary: updatedPrimary, superseded, primaryId: primary.id, mergedIds: others };
  }

  async function search(query = '', { tier = '', k = 8, status } = {}) {
    const q = String(query ?? '').trim();
    const limit = safeLimit(k, 8, 30);
    const statuses = publicStatusList(status);
    const statusOk = (row) => statuses === '' || statuses.includes(row.status);
    const s = space();
    const at = now();
    let rows = s.list({ tier, q, limit, status: statuses });
    // 中文/短语按整段匹配可能一条都命中不了；退回按词（空格/标点）OR 匹配。
    if (!rows.length && q) {
      const terms = q.split(/[\s,，。;；/、|]+/).map((term) => term.trim()).filter(Boolean);
      if (terms.length) {
        rows = s.list({ tier, limit: 1000, status: statuses })
          .filter((row) => terms.some((term) => row.text.includes(term) || row.tags.some((tag) => tag.includes(term))))
          .slice(0, limit);
      }
    }
    let vectorHits = [];
    if (q && (statuses === '' || statuses.includes('active') || statuses.includes('dormant'))) {
      const vector = vectorFor(s);
      if (vector) {
        try { vectorHits = await vector.search(q, { k: Math.max(limit * 2, 12), now: at }); } catch (error) {
          logger(`记忆向量检索失败：${error?.message ?? error}`);
        }
      }
    }
    // relevance only gates candidates; ranking blends relevance with memoryScore.
    // dormant 在 search/list 中权重更低（×0.5），但不改状态、不阻止检索命中。
    const terms = q.split(/[^\p{L}\p{N}]+/u).map((term) => term.trim()).filter(Boolean);
    const byId = new Map();
    const relevanceOf = (row) => {
      if (!terms.length) return 0;
      const haystack = `${row.text} ${(row.tags || []).join(' ')}`;
      const matched = terms.filter((term) => haystack.includes(term)).length;
      return matched / terms.length;
    };
    const addCandidate = (row, relevance, source) => {
      if (!statusOk(row)) return;
      const current = byId.get(row.id);
      const next = Math.max(current?.relevance || 0, relevance);
      const statusWeight = row.status === 'dormant' ? 0.5 : 1;
      byId.set(row.id, {
        id: row.id,
        tier: row.tier,
        status: row.status,
        kind: row.kind,
        topicCategory: row.topicCategory,
        topic: row.topic,
        topicRole: row.topicRole,
        halfLifeDays: row.halfLifeDays,
        text: row.text,
        tags: row.tags || [],
        importance: row.importance,
        updatedAt: row.updatedAt,
        retention: retentionOf(row, { now: at }),
        relevance: next,
        score: (0.6 * next + 0.4 * memoryScore(row, { now: at })) * statusWeight,
        source: current && current.source !== source ? 'hybrid' : source,
      });
    };
    for (const row of rows) addCandidate(row, relevanceOf(row), 'lexical');
    if (vectorHits.length) {
      const entriesById = new Map(s.list({ tier, limit: 0, status: statuses }).map((row) => [row.id, row]));
      for (const hit of vectorHits) {
        if (tier && hit.tier !== tier) continue;
        const row = entriesById.get(hit.id);
        if (row) addCandidate(row, Number(hit.cos) || 0, 'vector');
      }
    }
    return [...byId.values()].sort((a, b) => b.score - a.score).slice(0, limit);
  }

  /** 主会话/主人视角的单条读取，包含已删除与所有状态条目。 */
  function get(id) {
    const row = space().get(String(id || ''));
    if (!row) return null;
    return { ...row, retention: retentionOf(row, { now: now() }), score: memoryScore(row, { now: now() }) };
  }

  function list({ tier = '', q = '', limit = 30, includeDeleted = false, status, topic = '', topicCategory = '', ids = [] } = {}) {
    const statuses = publicStatusList(status);
    const at = now();
    return space().list({
      tier,
      q,
      includeDeleted,
      status: statuses,
      limit: safeLimit(limit, 30, 100),
      topic,
      topicCategory,
      ids,
    }).map((row) => ({
      ...row,
      retention: retentionOf(row, { now: at }),
      score: memoryScore(row, { now: at }),
    }));
  }

  /** 内部/清单生成用：按状态取全量（不截断），带 retention/score。 */
  function entries({ status = 'all', includeDeleted = false } = {}) {
    const statuses = publicStatusList(status);
    const at = now();
    return space().list({
      status: statuses,
      includeDeleted,
      limit: 0,
    }).map((row) => ({
      ...row,
      retention: retentionOf(row, { now: at }),
      score: memoryScore(row, { now: at }),
    }));
  }

  /** 自动召回用的候选池：只取 active（dormant / superseded / archived 不进开机包/每轮召回）。 */
  function recallCandidates({ tier = '' } = {}) {
    const at = now();
    return space().list({ tier, status: 'active', limit: 0 }).map((row) => ({
      ...row,
      retention: retentionOf(row, { now: at }),
      score: memoryScore(row, { now: at }),
    }));
  }

  async function maintain({ day = '', now: atInput } = {}) {
    // day 会进 audit 文件名：只接受 YYYY-MM-DD，别让调用方把路径带进来。
    let logicalDay = '';
    if (day) {
      try {
        logicalDay = normalizeDayKey(day);
      } catch {
        throw new Error('day 必须是 YYYY-MM-DD');
      }
    }
    const at = Number(atInput ?? now());
    const s = space();
    // 衰减计算改为读取时按 halfLifeDays/lastConfirmedAt 计算；维护不再改状态、不再自动置 dormant。
    const decayed = s.applyDecay({ now: at });
    // 自动精确去重停用：合并/软删必须走服务层门禁与审计（见 memory-space.dedupe 注释）。
    const deduped = { merged: 0, disabled: true };
    const vector = vectorFor(s);
    const indexed = vector ? await vector.build({ force: true, now: at }) : { total: 0, computed: 0, reused: 0 };
    const result = { ok: true, day: logicalDay, now: at, decayed, deduped, indexed };
    s.writeState({ lastMaintainedDay: logicalDay, lastMaintainedAt: at });
    s.audit(logicalDay || 'maintenance', { op: 'maintain', ...result });
    logger(`记忆维护：衰减计算改读时（不改状态）/ 去重停用 / 向量 ${indexed.total}`);
    return result;
  }

  function consolidationPrompt({ day = '', digest = '', events = [] } = {}) {
    const s = space();
    return buildConsolidatePrompt({
      day,
      digest,
      events,
      core: s.list({ tier: 'core', limit: 0 }),
      active: s.list({ tier: 'active', limit: 0 }),
      knowledge: s.list({ tier: 'knowledge', limit: 0 }),
    });
  }

  function orderOpsForQuota(s, ops) {
    const rank = (op) => {
      if (op.op === 'forget' || op.op === 'merge') return 0;
      const current = op.id ? s.get(op.id) : null;
      if (op.op === 'update' && current) {
        if (op.status && op.status !== 'active') return 0;
        if (op.tier && current.tier === 'active' && op.tier !== 'active') return 0;
        if (op.text && current.tier === op.tier && entryChars(op.text) < entryChars(current.text)) return 0;
        return 2;
      }
      if (op.op === 'pin') return 1;
      if (op.op === 'supersede') return 1;
      return 2;
    };
    return ops.map((op, index) => ({ op, index, rank: rank(op) }))
      .sort((a, b) => a.rank - b.rank || a.index - b.index)
      .map((item) => item.op);
  }

  /**
   * 旧 memory_consolidate_apply 手动入口：同样走服务层门禁与审计。
   * 校验层仍保留旧的置信度 / 敏感信息 / core 每日上限检查；落库统一调用
   * add / update / supersede / remove。
   */
  async function applyConsolidation({ day = '', ops = null, text = '', runId = '', actor = 'consolidator' } = {}) {
    const s = space();
    const parsed = Array.isArray(ops) ? ops : parseConsolidateOutput(text);
    // 系统条目（worklog:<day>）先摘掉：冲突时跳过，别连带丢掉同批正常 op。
    const split = dropWorklogOps(parsed);
    const checked = validateConsolidateOps(split.ops, { space: s, day });
    if (!checked.ok) {
      return { ok: false, errors: checked.errors, applied: [], skipped: split.skipped };
    }
    const batchRunId = resolveRunId(runId, `consolidate:${day || currentDay()}`);
    const ordered = orderOpsForQuota(s, checked.ops);
    const applied = [];
    const skipped = [];
    const at = Number(now());
    const pushSkip = (op, error) => {
      skipped.push({
        op: op.op,
        id: op.id || (op.ids && op.ids[0]) || '',
        reason: String(error?.message ?? error),
        code: error?.code,
        candidates: Array.isArray(error?.candidates) ? error.candidates : [],
      });
    };
    for (const op of ordered) {
      try {
        if (op.op === 'add') {
          const entry = await add({
            ...op,
            by: 'consolidator',
            reason: op.reason,
            sourceRefs: op.sourceRefs,
            relation: op.relation,
            relations: op.relations,
          }, { actor, runId: batchRunId, reason: op.reason });
          applied.push({ op: 'add', id: entry.id });
        } else if (op.op === 'update') {
          const patch = {
            importance: op.importance,
            confidence: op.confidence,
            sourceDays: op.sourceDays,
            sourceEventIds: op.sourceEventIds,
            sourceRefs: op.sourceRefs,
            reason: op.reason,
            meta: { consolidatedDay: day, consolidatedAt: at, reason: op.reason },
          };
          if (op.text) patch.text = op.text;
          if (op.tags && op.tags.length) patch.tags = op.tags;
          if (op.tier) patch.tier = op.tier;
          if (op.kind) patch.kind = op.kind;
          if (op.halfLifeDays !== undefined) patch.halfLifeDays = op.halfLifeDays;
          if (op.topicCategory !== undefined) patch.topicCategory = op.topicCategory;
          if (op.topic !== undefined) patch.topic = op.topic;
          if (op.topicRole !== undefined) patch.topicRole = op.topicRole;
          if (op.topicNote !== undefined) patch.topicNote = op.topicNote;
          if (op.occurredAt !== undefined) patch.occurredAt = op.occurredAt;
          if (op.reviewAt !== undefined) patch.reviewAt = op.reviewAt;
          if (op.status !== undefined) patch.status = op.status;
          const item = await update(op.id, patch, { actor, runId: batchRunId, reason: op.reason });
          applied.push({ op: 'update', id: item.id });
        } else if (op.op === 'merge') {
          const target = s.get(op.ids[0]);
          if (!target || target.deletedAt) throw rejection(`merge 目标不存在：${op.ids[0]}`, { code: 'not-found' });
          const restRows = op.ids.slice(1).map((rowId) => s.get(rowId));
          const rest = restRows.filter((row) => row && !row.deletedAt);
          if (rest.length !== op.ids.length - 1) throw rejection('merge 的 id 不存在', { code: 'not-found' });
          const mergedTags = [...new Set([
            ...(target.tags || []),
            ...rest.flatMap((row) => row.tags || []),
            ...(op.tags || []),
          ])].slice(0, 8);
          const updated = await update(target.id, {
            text: op.text,
            tags: mergedTags,
            importance: op.importance,
            confidence: op.confidence,
            sourceDays: uniqueDays(target.sourceDays, ...rest.map((row) => row.sourceDays), op.sourceDays, [day]),
            sourceEventIds: [...new Set([...asArray(target.sourceEventIds), ...rest.flatMap((row) => asArray(row.sourceEventIds)), ...asArray(op.sourceEventIds)])].slice(0, 200),
            halfLifeDays: op.halfLifeDays,
            sourceRefs: op.sourceRefs,
            reason: op.reason,
            meta: { consolidatedDay: day, consolidatedAt: at, reason: op.reason, mergedFrom: op.ids.slice(1) },
          }, { actor, runId: batchRunId, reason: op.reason, merge: true });
          const merged = [];
          for (const row of rest) {
            await remove(row.id, { actor, runId: batchRunId, sourceRefs: op.sourceRefs, reason: op.reason || 'merge' });
            merged.push(row.id);
          }
          applied.push({ op: 'merge', id: updated.id, merged });
        } else if (op.op === 'forget') {
          await remove(op.id, { actor, runId: batchRunId, sourceRefs: op.sourceRefs, reason: op.reason });
          applied.push({ op: 'forget', id: op.id });
        } else if (op.op === 'pin' || op.op === 'unpin') {
          const tier = op.op === 'pin' ? 'core' : 'active';
          const item = await update(op.id, {
            tier,
            importance: op.op === 'pin' ? 5 : (op.importance || 3),
            confidence: op.confidence || undefined,
            sourceDays: op.sourceDays,
            sourceEventIds: op.sourceEventIds,
            sourceRefs: op.sourceRefs,
            reason: op.reason,
            meta: { consolidatedDay: day, consolidatedAt: at, reason: op.reason, ...(tier === 'core' ? { pinnedAt: at } : { unpinnedAt: at }) },
          }, { actor, runId: batchRunId, reason: op.reason });
          applied.push({ op: op.op, id: item.id });
        } else if (op.op === 'supersede') {
          const result = await supersede(op.id, {
            text: op.text,
            halfLifeDays: op.halfLifeDays,
            tier: op.tier,
            kind: op.kind,
            tags: op.tags,
            importance: op.importance,
            confidence: op.confidence,
            sourceDays: op.sourceDays,
            sourceEventIds: op.sourceEventIds,
            sourceRefs: op.sourceRefs,
            occurredAt: op.occurredAt,
            reviewAt: op.reviewAt,
            topicCategory: op.topicCategory,
            topic: op.topic,
            topicRole: op.topicRole,
            topicNote: op.topicNote,
            reason: op.reason,
          }, { actor, runId: batchRunId, reason: op.reason });
          applied.push({ op: 'supersede', id: op.id, replacementId: result.replacement.id });
        } else {
          throw rejection(`未知 op：${op.op}`, { code: 'unsupported-op' });
        }
      } catch (error) {
        pushSkip(op, error);
      }
    }
    if (applied.length) vectorFor(s)?.invalidate();
    return {
      ok: true,
      errors: [],
      applied,
      skipped: [...split.skipped, ...skipped],
      rejected: skipped,
    };
  }

  async function consolidate({ day = '', digest = '', events = [], complete = null } = {}) {
    if (typeof complete !== 'function') throw new Error('memory.consolidate requires complete(prompt)');
    const prompt = consolidationPrompt({ day, digest, events });
    const answer = await complete(prompt);
    const applied = await applyConsolidation({ day, text: answer });
    logger(`模型记忆整理：${day} 应用 ${applied.applied.length} / 跳过 ${applied.skipped.length}`);
    return { ...applied, prompt, answer };
  }

  function stats() {
    const s = space();
    const vector = vectorFor(s);
    return { ...s.stats(), vector: vector ? vector.stats() : null };
  }

  /** 开机包记忆：共享候选引擎的 boot policy，单池 + 单预算 + 单块【长期记忆】。 */
  function bootPack() {
    const result = retrieval.retrieve({ purpose: 'boot' });
    return {
      text: result.diagnostics?.disabled ? '' : retrieval.renderBootBlock(result.items),
      items: result.items,
      diagnostics: result.diagnostics,
    };
  }

  /**
   * 旧的 memory.blocks() 只保留一个 memory 块字段（不再有 core / active 两个返回字段）；
   * 需要诊断时用 memory.bootPack() 或 memory.retrieve({ purpose: 'boot' })。
   */
  function blocks() {
    return { memory: bootPack().text };
  }

  function health() {
    try {
      const s = stats();
      return {
        total: s.live,
        core: s.core,
        active: s.active,
        knowledge: s.knowledge,
        dormant: s.dormant,
        superseded: s.superseded,
        archived: s.archived,
        dir: resolveDirs().spaceDir,
        vector: s.vector,
      };
    } catch (error) {
      return { error: String(error?.message ?? error) };
    }
  }

  return {
    resolveDirs, search,
    add: withRejectAudit('add', add, { rawIndex: 0, optsIndex: 1, defaultActor: 'agent' }),
    update: withRejectAudit('update', update, { rawIndex: 1, optsIndex: 2, targetIndex: 0, defaultActor: 'agent' }),
    remove: withRejectAudit('remove', remove, { rawIndex: 1, optsIndex: 1, targetIndex: 0, defaultActor: 'owner' }),
    removeByConsolidator, supersede: withRejectAudit('supersede', supersede, { rawIndex: 1, optsIndex: 2, targetIndex: 0, defaultActor: 'agent' }),
    merge: withRejectAudit('merge', merge, { rawIndex: 2, optsIndex: 3, targetIndex: 0, defaultActor: 'agent' }),
    get, list, entries,
    recallCandidates, findSimilar, auditRejection, auditChanges,
    retrieve: (input = {}) => retrieval.retrieve(input),
    preflight: (input = {}) => retrieval.preflight(input),
    bootPack,
    renderBootBlock: retrieval.renderBootBlock,
    renderRecallBlock: retrieval.renderRecallBlock,
    reinforce: withRejectAudit('reinforce', reinforce, { rawIndex: 1, optsIndex: 1, targetIndex: 0, defaultActor: 'review' }),
    renew: withRejectAudit('renew', renew, { rawIndex: 1, optsIndex: 1, targetIndex: 0, defaultActor: 'review' }),
    restore: withRejectAudit('restore', restore, { rawIndex: 1, optsIndex: 1, targetIndex: 0, defaultActor: 'owner' }),
    stats, blocks, health, maintain, consolidationPrompt, applyConsolidation, consolidate,
  };
}
