/**
 * memory_apply_ops（ADR-0011 §8，阶段 2）：整理分身的唯一写入口。
 *
 * 一次提交一批结构化 ops，逐条校验并立即落库 accepted，rejected 不落库；
 * 同一整理 turn 内可据回执修正后再次提交。每条 op 必须：
 *   - 引用清单项（manifestItemId / manifestItemIds），且目标 id 在该清单项 entryIds 里；
 *   - 带 sourceRefs（对话 day/seq 必须对上今日日常消息；非对话只允许 manual / review）；
 *   - 带非空 reason；
 *   - 相似候选关系判定由 op 的 relation / relations 给出，仍走阶段 1 服务层门禁。
 *
 * 被拒绝的尝试持久化到 <day>.apply.json；最终未修正的 rejected op 写到
 * state/memory-runs/<day>.pending.jsonl（主人待裁清单）。同一批允许先减后增。
 */
import { normalizeDayKey } from '../domain/day.js';
import { DEFAULT_CONFIG } from '../domain/config.js';
import { normalizeSourceRefs, rejection } from '../domain/memory-rules.js';

const DEFAULT_REVIEW_REASON = '整理分身复审';

function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clip(value, max = 300) {
  return String(value ?? '').trim().slice(0, max);
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  if (isObject(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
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

const IDEMPOTENCY_SKIP_KEYS = new Set([
  'reason', 'manifestItemId', 'manifestItemIds', 'itemId', 'itemIds', 'runId', 'batchId',
]);

/**
 * memory_apply_ops 幂等键：runId + 清单项引用 + op 语义（去掉理由/控制字段后的规范 JSON）。
 * 同一清单 run 内重复提交完全相同的 op 不再落库/再 supersede/再续期/再删。
 */
function opFingerprint(runId, itemIds, opName, raw) {
  const clean = {};
  if (isObject(raw)) {
    for (const [key, value] of Object.entries(raw)) {
      if (IDEMPOTENCY_SKIP_KEYS.has(key)) continue;
      clean[key] = value;
    }
  }
  return `${runId}|${[...itemIds].sort().join(',')}|${opName}|${hashText(stableStringify(clean))}`;
}

function resolveOptions(config) {
  const base = DEFAULT_CONFIG.memory;
  const source = config && typeof config === 'object' && config.memory && typeof config.memory === 'object'
    ? config.memory
    : (config && typeof config === 'object' ? config : {});
  return {
    applyMaxOps: positiveInt(source.applyMaxOps, base.applyMaxOps),
  };
}

function normalizeOpName(value) {
  const raw = String(value ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  const aliases = {
    add: 'add',
    update: 'update',
    supersede: 'supersede',
    reinforce: 'reinforce',
    merge: 'merge',
    delete: 'delete',
    softdelete: 'delete',
    soft_delete: 'delete',
    forget: 'delete',
    remove: 'delete',
    restore: 'restore',
    renew: 'renew',
    dormant: 'dormant',
    archive: 'archived',
    archived: 'archived',
    activate: 'activate',
    active: 'activate',
    status: 'status',
    review: 'review',
  };
  return aliases[raw] || '';
}

function normalizeManifestItemRefs(raw) {
  const out = [];
  const push = (value) => {
    if (value === undefined || value === null) return;
    if (Array.isArray(value)) {
      for (const item of value) push(item);
      return;
    }
    const text = String(value).trim();
    if (text && !out.includes(text)) out.push(text);
  };
  push(raw.manifestItemIds);
  push(raw.manifestItemId);
  push(raw.itemIds);
  push(raw.itemId);
  return out;
}

/** 目标 id 若其实落在同清单其它项的 entryIds 里，找出所有包含它的清单项 id。 */
function targetHintsFor(manifestItems, targetIds) {
  const items = asArray(manifestItems);
  const wanted = [...new Set(asArray(targetIds).map((id) => String(id ?? '').trim()).filter(Boolean))];
  const hints = [];
  for (const targetId of wanted) {
    const manifestItemIds = [];
    for (const item of items) {
      if (!isObject(item) || item.id === undefined || item.id === null) continue;
      if (!asArray(item.entryIds).map(String).includes(targetId)) continue;
      const itemId = String(item.id);
      if (!manifestItemIds.includes(itemId)) manifestItemIds.push(itemId);
    }
    if (manifestItemIds.length) hints.push({ targetId, manifestItemIds });
  }
  return hints;
}

function suggestionFor(code, opName, details = {}) {
  switch (String(code || '')) {
    case 'manifest-item-required':
    case 'manifest-item-unknown':
      return '每个 op 必须引用当前清单里的 manifestItemId；从提示词/清单文件里复制清单项 id，不要编造。';
    case 'manifest-target-mismatch': {
      const base = '目标 id 必须在所引用清单项的 entryIds 里；换引用对应清单项，或先通过合法 op 建立关联。';
      const hints = asArray(details?.targetHints).filter((hint) => asArray(hint?.manifestItemIds).length);
      if (!hints.length) return base;
      const parts = hints.map((hint) => `应引用：${asArray(hint.manifestItemIds).join('、')}（目标 ${hint.targetId}）`);
      return `${parts.join('；')}。${base}`;
    }
    case 'manifest-run-mismatch':
      return '用当前清单的 runId 重新提交。';
    case 'source-refs-invalid':
    case 'source-mismatch':
    case 'source-kind-not-allowed':
      return '来源用今日日常消息的 {day,seq}，或非对话 {day,kind:"review"|"manual"}；对话 seq 必须来自今天的 memory_day_read。';
    case 'reason-required':
      return '每个 op 都写 reason（为什么这么改）。';
    case 'relation-required':
      return '为候选逐条补 relation：蕴含/重复→reinforce 或 merge；矛盾→update/supersede；中立→带理由新增。';
    case 'relation-entailment':
      return '蕴含/重复：不要 add；改用 reinforce 目标，或 merge 成更高阶条目。';
    case 'relation-contradiction':
      return '矛盾/极性反转：不要 add/reinforce；改用 update 或 supersede 现行版。';
    case 'topic-slot-conflict':
      return '同 topic 只能有 1 条 active current：改为 update / supersede 现行版，或 scoped + topicNote + reason 并存。';
    case 'scoped-reason-required':
    case 'neutral-reason-required':
      return '补非空理由（reason / relation.reason）。';
    case 'quota-exceeded':
      return '先在同一批里减少 active 配额占用（归档/转 dormant/合并/软删）再新增；配额不会自动清理。';
    case 'delete-quota-exceeded':
      return '今天 active/knowledge 软删额度已用完；改用合并/更新/归档等，或留待下个逻辑日。';
    case 'half-life-invalid':
    case 'half-life-required':
      return '新建/改写正文必须给 halfLifeDays：正整数或 -1（永不衰减）。';
    case 'topic-category-required':
    case 'topic-category-invalid':
    case 'topic-required':
    case 'topic-invalid':
      return '五类稳定事实必须带 topicCategory + topic；其他类别也要给 topicCategory（可用 other）。';
    case 'review-at-required':
      return 'kind=open_loop 必须带 reviewAt（YYYY-MM-DD）。';
    case 'status-invalid':
      return '复审结论三选一：renew（续期）/ supersede（变化）/ dormant 或 archived（过期）；必须明确并写理由。';
    case 'system-entry-readonly':
      return '系统条目（worklog:<day> 等）只读，不能改/删；清单里也不应出现。';
    default:
      return opName ? '按 rejected 的原因与候选修正后重新提交该 op。' : '按 rejected 的原因修正后重新提交。';
  }
}

export function createMemoryApplyService({
  memory,
  runStore,
  config = {},
  now = () => Date.now(),
  logger = () => {},
} = {}) {
  if (!memory) throw new Error('memory is required');
  if (!runStore) throw new Error('memory run store is required');
  const options = resolveOptions(config);

  function readManifest(day) {
    return runStore.readManifest(day);
  }

  function loadOrInitState(day, runId) {
    const existing = runStore.readApplyState(day);
    if (existing && existing.runId === runId && Array.isArray(existing.attempts)) {
      return {
        ...existing,
        batchSeq: Number(existing.batchSeq) || 0,
        applied: isObject(existing.applied) ? existing.applied : {},
      };
    }
    return {
      version: 1,
      day,
      runId,
      batchSeq: 0,
      attempts: [],
      applied: {},
    };
  }

  function pendingRecords(state) {
    return asArray(state?.attempts)
      .filter((attempt) => !attempt.resolved)
      .map((attempt) => ({
        at: attempt.at,
        day: state.day,
        runId: state.runId,
        batchId: attempt.batchId,
        index: attempt.index,
        manifestItemIds: attempt.manifestItemIds,
        op: attempt.op,
        attemptedOp: attempt.attemptedOp,
        reason: attempt.reason,
        code: attempt.code,
        candidates: attempt.candidates,
        suggestion: attempt.suggestion,
        ...(asArray(attempt.suggestedManifestItemIds).length
          ? { suggestedManifestItemIds: attempt.suggestedManifestItemIds }
          : {}),
      }));
  }

  function persistPending(day, state) {
    const records = pendingRecords(state);
    try { runStore.writePending(day, records); } catch (error) {
      logger(`记忆待裁清单写入失败 ${day}：${error?.message ?? error}`);
    }
    return records;
  }

  /** 一次整理会话开始：清单已生成；同一 runId 的可重跑不重置已记录的拒绝尝试。 */
  function begin({ day = '', runId = '' } = {}) {
    const key = normalizeDayKey(day);
    const manifest = readManifest(key);
    if (!manifest) throw new Error(`没有 ${key} 的整理清单，无法开始整理`);
    const wanted = clip(runId, 160);
    if (wanted && wanted !== manifest.runId) {
      throw new Error(`清单 runId 不匹配：${wanted} != ${manifest.runId}`);
    }
    const state = loadOrInitState(key, manifest.runId);
    if (!runStore.readApplyState(key) || state.runId !== manifest.runId) {
      runStore.writeApplyState(key, state);
    }
    return { day: key, runId: manifest.runId };
  }

  function resolveKey(targetIds, itemIds, opName = '', raw = {}) {
    const targets = [...new Set(targetIds.map((id) => String(id)).filter(Boolean))].sort();
    if (targets.length) return `t:${targets.join('|')}`;
    const items = [...new Set(itemIds.map((id) => String(id)).filter(Boolean))].sort();
    // 无目标 id 的新增（add）：同一清单项 + 同一正文才算同一尝试，修正字段/关系后重交可消除；
    // 同清单项下换了正文的另一条新增不算修正。
    const textKey = opName === 'add' ? `|add:${clip(raw?.text, 200)}` : (opName ? `|op:${opName}` : '');
    return `m:${items.join('|')}${textKey}`;
  }

  function orderRawOps(rawOps) {
    const rank = (raw) => {
      const name = normalizeOpName(raw?.op);
      if (!name) return 3;
      if (name === 'delete' || name === 'merge') return 0;
      if (name === 'supersede') return 1;
      if (name === 'update' || name === 'status' || name === 'dormant' || name === 'archived' || name === 'activate') {
        const status = String(raw?.status ?? '').trim();
        if (status && status !== 'active') return 0;
        if (String(raw?.tier ?? '').trim() && String(raw.tier).trim() !== 'active') return 0;
        return 2;
      }
      return 2;
    };
    return rawOps
      .map((raw, index) => ({ raw, index, rank: rank(raw) }))
      .sort((a, b) => a.rank - b.rank || a.index - b.index);
  }

  async function apply({ day = '', runId = '', batchId = '', ops = [] } = {}) {
    const key = normalizeDayKey(day);
    const manifest = readManifest(key);
    if (!manifest || !Array.isArray(manifest.items)) {
      throw new Error(`没有 ${key} 的整理清单，不能应用 ops`);
    }
    const requestedRunId = String(runId ?? '').trim();
    if (requestedRunId && requestedRunId !== manifest.runId) {
      return {
        ok: false,
        error: `清单 runId 不匹配：${requestedRunId}（当前清单 ${manifest.runId}）`,
        day: key,
        runId: manifest.runId,
        requestedRunId,
        total: 0,
        accepted: [],
        rejected: [],
        results: [],
      };
    }
    const rawOps = asArray(ops);
    if (!rawOps.length) throw new Error('memory_apply_ops 至少需要 1 条 op');
    if (rawOps.length > options.applyMaxOps) {
      throw new Error(`memory_apply_ops 单次最多 ${options.applyMaxOps} 条 op（当前 ${rawOps.length} 条），请分批提交`);
    }
    const itemsById = new Map(manifest.items.map((item) => [String(item.id), item]));
    const messageSeqSet = new Set(asArray(manifest.messageSeqs).map((seq) => Number(seq)));
    const state = loadOrInitState(key, manifest.runId);
    state.batchSeq = (Number(state.batchSeq) || 0) + 1;
    const batchIdFinal = clip(batchId, 120) || `batch-${state.batchSeq}`;
    const batchAt = Number(now());
    const results = new Array(rawOps.length);

    async function processOp(raw, index, info) {
      if (!isObject(raw)) {
        throw rejection('op 必须是对象', { code: 'invalid-op' });
      }
      const opName = normalizeOpName(raw.op);
      info.op = opName || String(raw.op ?? '');
      if (!opName) throw rejection(`未知 op：${String(raw.op ?? '') || '(空)'}`, { code: 'unknown-op' });

      const itemIds = normalizeManifestItemRefs(raw);
      info.manifestItemIds = itemIds;
      if (!itemIds.length) {
        throw rejection('缺少清单项引用 manifestItemId（每个 op 必须对应当前清单项）', { code: 'manifest-item-required' });
      }
      const unknownItems = itemIds.filter((id) => !itemsById.has(id));
      if (unknownItems.length) {
        throw rejection(`清单项不存在（不能编造/使用清单外引用）：${unknownItems.join(', ')}`, { code: 'manifest-item-unknown' });
      }
      const allowedIds = new Set();
      for (const itemId of itemIds) {
        for (const entryId of asArray(itemsById.get(itemId)?.entryIds)) allowedIds.add(String(entryId));
      }

      const id = String(raw.id ?? raw.targetId ?? '').trim();
      let targetIds = [];
      let primaryId = '';
      let otherIds = [];
      if (opName === 'add') {
        if (id) targetIds = [id];
      } else if (opName === 'merge') {
        primaryId = id || String(asArray(raw.ids)[0] ?? '').trim();
        otherIds = [...new Set(asArray(raw.ids).map((value) => String(value ?? '').trim()).filter(Boolean))]
          .filter((value) => value !== primaryId);
        if (!primaryId) throw rejection('merge 缺少主条目 id', { code: 'merge-ids-required' });
        if (!otherIds.length) throw rejection('merge 需要至少一个其它条目 id（ids）', { code: 'merge-ids-required' });
        targetIds = [primaryId, ...otherIds];
      } else {
        if (!id) throw rejection(`${opName} 缺少目标 id`, { code: 'id-required' });
        targetIds = [id];
      }
      info.targetIds = targetIds;
      info.resolutionKey = resolveKey(targetIds, itemIds, opName, raw);
      const missingTargets = targetIds.filter((targetId) => !allowedIds.has(targetId));
      if (missingTargets.length) {
        const targetHints = targetHintsFor([...itemsById.values()], missingTargets);
        const suggestedManifestItemIds = [...new Set(targetHints.flatMap((hint) => hint.manifestItemIds))];
        throw rejection(
          `目标 id 不在引用的清单项里：${missingTargets.join(', ')}（清单项：${itemIds.join(', ')}）`,
          { code: 'manifest-target-mismatch', details: { targetHints, suggestedManifestItemIds } },
        );
      }

      const reason = clip(raw.reason, 300);
      if (!reason) throw rejection('缺少 reason（每个 op 必须说明理由）', { code: 'reason-required' });

      const sourceCheck = normalizeSourceRefs(raw.sourceRefs, { required: true });
      if (!sourceCheck.ok) throw rejection(sourceCheck.error, { code: 'source-refs-invalid' });
      const sourceRefs = sourceCheck.refs;
      for (const ref of sourceRefs) {
        if (ref.kind) {
          if (!['manual', 'review'].includes(ref.kind)) {
            throw rejection(`整理分身不允许使用来源 kind=${ref.kind}（只允许今日对话 day/seq，或 manual / review 非对话来源）`, {
              code: 'source-kind-not-allowed',
            });
          }
        } else if (ref.day !== manifest.day || !messageSeqSet.has(Number(ref.seq))) {
          throw rejection(`来源 day/seq 对不上今日日常消息：${ref.day}#${ref.seq}`, { code: 'source-mismatch' });
        }
      }

      const audit = {
        manifestItemIds: itemIds,
        manifestRunId: manifest.runId,
        batchId: batchIdFinal,
        batchIndex: index,
        applyDay: key,
        applyOp: opName,
      };
      const serviceOpts = { actor: 'consolidator', runId: manifest.runId, reason, audit, noRejectAudit: true };

      // 幂等重放：同一 run 内完全相同的 op 已经成功过 → no-op accepted，不再落库/审计。
      const idempotencyKey = opFingerprint(manifest.runId, itemIds, opName, raw);
      info.idempotencyKey = idempotencyKey;
      const priorApplied = state.applied?.[idempotencyKey];
      if (priorApplied) {
        return {
          targetId: priorApplied.targetId,
          result: priorApplied.result,
          idempotent: true,
        };
      }

      if (opName === 'add') {
        const entry = await memory.add({ ...raw, by: 'consolidator', reason }, serviceOpts);
        return { targetId: entry.id, result: entry };
      }
      if (opName === 'update') {
        const entry = await memory.update(id, { ...raw, reason }, serviceOpts);
        return { targetId: entry.id, result: entry };
      }
      if (opName === 'supersede') {
        const result = await memory.supersede(id, { ...raw, reason }, serviceOpts);
        return { targetId: result.replacement?.id || id, result };
      }
      if (opName === 'reinforce') {
        let relation = raw.relation;
        if (relation === undefined && Array.isArray(raw.relations)) {
          relation = raw.relations.find((item) => String(item?.candidateId ?? item?.id ?? '').trim() === id) || raw.relations[0];
        }
        const result = await memory.reinforce(id, {
          sourceRefs,
          relation,
          reason: clip(raw.relation?.reason ?? reason, 300) || reason,
          actor: 'consolidator',
          runId: manifest.runId,
          audit,
          noRejectAudit: true,
        });
        return { targetId: id, result };
      }
      if (opName === 'merge') {
        const result = await memory.merge(primaryId, otherIds, { ...raw, sourceRefs, reason }, serviceOpts);
        return { targetId: result.primaryId || primaryId, result };
      }
      if (opName === 'delete') {
        const result = await memory.removeByConsolidator(id, {
          sourceRefs, reason, actor: 'consolidator', runId: manifest.runId, audit,
        });
        if (!result?.ok) {
          throw rejection(result?.error || '软删失败', {
            code: result?.code || 'delete-rejected',
            candidates: result?.candidates || [],
          });
        }
        return { targetId: id, result };
      }
      if (opName === 'restore') {
        const entry = await memory.restore(id, { sourceRefs, reason, actor: 'consolidator', runId: manifest.runId, audit, noRejectAudit: true });
        return { targetId: entry.id, result: entry };
      }
      if (opName === 'renew') {
        const entry = await memory.renew(id, { sourceRefs, reason, actor: 'consolidator', runId: manifest.runId, audit, noRejectAudit: true });
        return { targetId: entry.id, result: entry };
      }
      if (opName === 'review') {
        const decision = String(raw.decision ?? raw.result ?? raw.outcome ?? '').trim().toLowerCase();
        if (decision === 'renew' || decision === 'confirm') {
          const entry = await memory.renew(id, { sourceRefs, reason, actor: 'consolidator', runId: manifest.runId, audit, noRejectAudit: true });
          return { targetId: entry.id, result: entry };
        }
        if (decision === 'dormant' || decision === 'archived' || decision === 'archive' || decision === 'active') {
          const status = decision === 'archive' ? 'archived' : (decision === 'dormant' ? 'dormant' : (decision === 'active' ? 'active' : 'archived'));
          const entry = await memory.update(id, { status, sourceRefs, reason }, serviceOpts);
          return { targetId: entry.id, result: entry };
        }
        if (decision === 'supersede') {
          throw rejection('review 决定为 supersede 时请提交 supersede op 并提供新事实正文', { code: 'invalid-review-decision' });
        }
        throw rejection('复审 op 必须明确 decision=renew / dormant / archived', { code: 'invalid-review-decision' });
      }
      let targetStatus = '';
      if (opName === 'dormant') targetStatus = 'dormant';
      else if (opName === 'archived') targetStatus = 'archived';
      else if (opName === 'activate') targetStatus = 'active';
      else if (opName === 'status') {
        const statusRaw = String(raw.status ?? '').trim();
        if (statusRaw === 'superseded') {
          throw rejection('status=superseded 请使用 supersede op（需提供新事实正文并留旧版）', { code: 'invalid-status-op' });
        }
        if (!['active', 'dormant', 'archived'].includes(statusRaw)) {
          throw rejection('status op 只接受 active / dormant / archived（superseded 用 supersede op）', { code: 'invalid-status-op' });
        }
        targetStatus = statusRaw;
      }
      if (targetStatus) {
        const entry = await memory.update(id, { status: targetStatus, sourceRefs, reason }, serviceOpts);
        return { targetId: entry.id, result: entry };
      }
      throw rejection(`未知 op：${opName}`, { code: 'unknown-op' });
    }

    for (const { raw, index } of orderRawOps(rawOps)) {
      const info = {
        index,
        raw,
        op: '',
        manifestItemIds: [],
        targetIds: [],
        resolutionKey: resolveKey([], normalizeManifestItemRefs(isObject(raw) ? raw : {}), '', isObject(raw) ? raw : {}),
      };
      try {
        const outcome = await processOp(raw, index, info);
        info.op = info.op || normalizeOpName(raw?.op) || String(raw?.op ?? '');
        const keyName = info.resolutionKey || resolveKey(info.targetIds, info.manifestItemIds);
        if (!outcome.idempotent) {
          // 成功处置了同一目标/同一新增尝试：消除此前（含本批执行顺序在前的）未修正拒绝。
          // 执行顺序在后的拒绝不会被此前的成功误消（拒绝只在 catch 里即时入账）。
          for (const attempt of state.attempts) {
            if (attempt.resolved || attempt.resolutionKey !== keyName) continue;
            attempt.resolved = true;
            attempt.resolvedAt = batchAt;
            attempt.resolvedByBatchId = batchIdFinal;
          }
          if (info.idempotencyKey) {
            state.applied[info.idempotencyKey] = {
              at: batchAt,
              batchId: batchIdFinal,
              index,
              op: info.op,
              targetId: outcome.targetId,
              result: outcome.result,
            };
          }
        }
        results[index] = {
          index,
          status: 'accepted',
          idempotent: outcome.idempotent === true,
          op: info.op,
          manifestItemIds: info.manifestItemIds,
          targetId: outcome.targetId,
          result: outcome.result,
        };
      } catch (error) {
        const code = error?.code || 'op-rejected';
        const candidates = Array.isArray(error?.candidates) ? error.candidates : [];
        const details = isObject(error?.details) ? error.details : {};
        const reason = String(error?.message ?? error);
        const suggestion = suggestionFor(code, info.op, details);
        const suggestedManifestItemIds = asArray(details.suggestedManifestItemIds)
          .map((id) => String(id ?? '').trim())
          .filter(Boolean);
        const item = {
          index,
          status: 'rejected',
          op: info.op || String(raw?.op ?? ''),
          manifestItemIds: info.manifestItemIds,
          targetId: info.targetIds[0] || '',
          reason,
          code,
          candidates,
          suggestion,
          ...(suggestedManifestItemIds.length ? { suggestedManifestItemIds } : {}),
        };
        results[index] = item;
        logger(`memory_apply_ops 拒绝 op#${index}（${item.op || '?'}）：${reason}`);
        try {
          memory.auditRejection({
            at: batchAt,
            runId: manifest.runId,
            actor: 'consolidator',
            manifestItemIds: info.manifestItemIds,
            batchId: batchIdFinal,
            batchIndex: index,
            applyDay: key,
            attemptedOp: info.op || String(raw?.op ?? ''),
            targetIds: info.targetIds,
            code,
            reason,
            candidates,
            suggestion,
            attempted: isObject(raw) ? raw : { value: raw },
          });
        } catch (auditError) {
          logger(`memory_apply_ops 拒绝审计失败：${auditError?.message ?? auditError}`);
        }
        state.attempts.push({
          attemptId: `${batchIdFinal}#${index}`,
          at: batchAt,
          batchId: batchIdFinal,
          index,
          op: item.op,
          attemptedOp: isObject(raw) ? raw : { value: raw },
          manifestItemIds: info.manifestItemIds,
          targetIds: info.targetIds,
          resolutionKey: info.resolutionKey,
          code,
          reason,
          candidates,
          suggestion,
          ...(suggestedManifestItemIds.length ? { suggestedManifestItemIds } : {}),
          resolved: false,
        });
      }
    }

    runStore.writeApplyState(key, state);
    persistPending(key, state);

    const ordered = results.map((item, index) => item || {
      index,
      status: 'rejected',
      op: String(rawOps[index]?.op ?? ''),
      reason: 'op 未处理',
      code: 'not-processed',
      candidates: [],
    });
    const accepted = ordered.filter((item) => item.status === 'accepted');
    const rejected = ordered.filter((item) => item.status === 'rejected');
    logger(`memory_apply_ops：${key} batch=${batchIdFinal} 接受 ${accepted.length} / 拒绝 ${rejected.length}`);
    return {
      ok: true,
      day: key,
      runId: manifest.runId,
      batchId: batchIdFinal,
      total: ordered.length,
      accepted,
      rejected,
      results: ordered,
    };
  }

  /** 整理 turn 结束（成功/失败/超时）：把仍未修正的 rejected op 固化到主人待裁清单。 */
  function finalize({ day = '' } = {}) {
    const key = normalizeDayKey(day);
    const state = runStore.readApplyState(key);
    if (!state) {
      try { runStore.writePending(key, []); } catch (error) { logger(`记忆待裁清单写入失败 ${key}：${error?.message ?? error}`); }
      return { ok: true, day: key, pending: 0, items: [] };
    }
    const items = persistPending(key, state);
    logger(`记忆整理收尾：${key} 未修正 rejected op ${items.length} 条`);
    return { ok: true, day: key, pending: items.length, items };
  }

  function pending(day = '') {
    const key = normalizeDayKey(day);
    return runStore.readPending(key);
  }

  return { begin, apply, finalize, pending, readManifest, options };
}
