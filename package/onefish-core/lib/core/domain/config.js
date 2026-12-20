/**
 * Core 配置规则：默认值 + 纯归一化，不读文件。
 *
 * 文件读取在 adapters/fs/config.js；这样 application 不依赖 fs。
 */
import { DEFAULT_ROLLOVER_HOUR } from './day.js';

export const DEFAULT_CONFIG = Object.freeze({
  rolloverHour: DEFAULT_ROLLOVER_HOUR,
  preset: 'onefish-core',
  titlePrefix: 'OneFish',
  workspaceTitle: 'onefish',
  workspacePath: '',
  autoConsolidate: true,
  consolidateOnBootstrap: true,
  bootMaxChars: 6000,
  personaMaxChars: 2000,
  digestMaxChars: 1200,
  historyPageMessages: 200,
  historyMaxPages: 50,
  timestamp: { enabled: true },
  // 每轮自动召回（ADR-0012）：模式 + 硬跳过 + 证据门 + 整条预算；旧 minScore / minRelevance 不再参与。
  recall: {
    enabled: true,
    mode: 'enforce',
    topK: 3,
    maxChars: 600,
    maxItemChars: 1200,
    timeoutMs: 600,
    maxQueryChars: 800,
    minContentChars: 3,
    socialWords: [
      '早上好', '早安', '你好', '在吗', '晚上好', '晚安', '嗯', '哦', '好', '好的',
      '行', '可以', '收到', '谢谢', '哈哈', '没问题',
    ],
    addressWords: [],
    socialParticles: ['呀', '啊', '呢', '吧', '啦', '嘛', '哈', '哟', '喔'],
    socialMaxChars: 20,
    contextTurns: 2,
    contextMaxChars: 300,
    // ADR-0012 初始值 0.70 / 0.60；12-19 用真实冻结快照 N2/N3 校准 semanticMinCos=0.72、
    // topicMatchMinSemantic=0.65；12-20 再按新会话 turn 8/9（N35/N36）将 topicMatchMinSemantic
    // 校准到 0.67（N2 无关短句 semantic 0.707；N3 仅靠 tag=记忆 的候选 semantic 0.621）。
    semanticMinCos: 0.72,
    dualChannelSemanticMinCos: 0.55,
    lexicalMinScore: 0.55,
    topicMatchMinSemantic: 0.67,
    // 纯语义门的额外证据护栏：锚点数达到下限，或词面分达到下限，二者满足其一。
    semanticGuardMinAnchors: 2,
    semanticGuardMinLexical: 0.15,
    // 泛化 tag 过滤：tag 在当前 active core+active 池的出现率超过此值时，不作为 topicMatch 证据。
    // 显式 topic 不受影响；1 表示不启用该过滤。
    topicMatchTagMaxShare: 0.05,
    lexicalOnlyMinScore: 0.65,
    excludeBootMemory: true,
    repeatCooldownTurns: 12,
    skipPrefixes: ['【空闲】', '【开机包】', '【记忆召回】'],
    skipFirstTurn: true,
    kindBoost: { commitment: 0.05, open_loop: 0.05 },
    worklogBoost: -0.05,
  },
  // 开机包记忆池（ADR-0012）：core + active 合成一个池，单块【长期记忆】。
  bootMemory: {
    enabled: true,
    maxItems: 22,
    maxChars: 2700,
    priorityByTopicCategory: {
      commitment: 1.0, open_loop: 1.0,
      canon: 0.8, preference: 0.8, decision: 0.8,
      fact: 0.6,
      relation: 0.5, event: 0.5, emotion: 0.5, scenario: 0.5,
      meme: 0.4, slang: 0.4, other: 0.4,
    },
    priorityByKindFallback: {
      commitment: 1.0, open_loop: 1.0,
      preference: 0.8,
      fact: 0.6,
      relation: 0.5,
      meme: 0.4, slang: 0.4, sticker: 0.4, other: 0.4,
    },
    topicDedupe: true,
  },
  // 写前只读候选工具（memory_preflight，ADR-0012 §4）。
  writePreflight: {
    enabled: true,
    limit: 20,
    minSemantic: 0.55,
    minLexical: 0.4,
    includeTopicHistory: true,
    timeoutMs: 2000,
    maxChars: 12000,
  },
  embedding: { runtimeDir: '', modelDir: '' },
  idleClock: {
    enabled: false,
    checkIntervalMs: 5 * 60 * 1000,
    minIdleMs: 10 * 60 * 1000,
    scaleHours: 3,
    shape: 2,
    cooldownMinMs: 45 * 60 * 1000,
    cooldownMaxMs: 90 * 60 * 1000,
  },
  components: {},
  // 记忆空间质量（ADR-0011）：active 层配额、系统条目固定半衰期、相似粗筛阈值。
  // 配额默认给宽松初值（线上 2026-12-17 快照 active 623 条），避免一上线挡住正常写入；
  // 迁移清理存量后再按真实用量下调。测试里用低值验证净增拒绝。
  memory: {
    activeMaxEntries: 1200,
    activeMaxChars: 240000,
    // 系统条目（worklog:<day> 等）不由模型判半衰期，统一由配置给固定值（正整数或 -1）。
    systemHalfLifeDays: 365,
    similarity: {
      topK: 5,
      // 真实 bge 模型下无关短句约 0.3~0.5；0.62 偏向召回但避免把无关条都塞给模型判定。
      vectorMinCos: 0.62,
      lexicalMinScore: 0.5,
    },
    // 共享候选引擎（ADR-0012）：每通道候选上限；写入闸门阈值仍用上面 similarity.*。
    retrieval: { candidateK: 20 },
    // 正文变更的 update / supersede 相似门禁灰度：off / shadow / enforce。
    writeGate: { updateSupersede: 'enforce' },
    // 阶段 2 清单驱动整理：
    reviewBatchLimit: 20, // 到期复审项每批最多交付多少条（按到期时间排序）
    manifestTopicLimit: 40, // 清单里既有 topic 候选上限
    manifestRelatedLimit: 30, // 清单里相关旧条上限
    manifestDuplicateLimit: 20, // 清单里重复/冲突候选上限
    applyMaxOps: 50, // 单次 memory_apply_ops 最多接受多少条 op
    // 日终整理里的一次性模型调用；completionTimeoutMs 只作用于日摘要，
    // 分类/结论仍用补全适配器默认 180s，整理分身的 15 分钟上限不受影响。
    consolidation: {
      completionTimeoutMs: 600_000,
    },
    // 阶段 3 质量度量（只读、只告警；阈值默认宽松，可按真实盘面调整）：
    quality: {
      periodDays: 0, // doctor 的新 topic / 拒绝统计窗口；0=全部（日终报告固定按当日 1 天）
      duplicateSeedLimit: 12, // 近重复向量抽样 seeds 上限；0=只用词面粗筛
      duplicateListLimit: 20, // 报告内近重复/冲突明细上限
      // 告警阈值（超过才 warn，不自动清理/合并/改状态）
      warnNearDuplicateStrong: 100,
      warnNearDuplicateWeak: 200,
      warnNewTopics: 100,
      warnSameTopicRejected: 50,
      warnConflicts: 10,
      warnOverdueOpenLoops: 50,
      warnMissingReviewAt: 10,
      warnActiveEntryRatio: 0.9,
      warnActiveCharRatio: 0.9,
      warnReviewDue: 100,
      warnDormant: 500,
      warnPending: 20,
    },
  },
  // 工作会话编排：OneFish 不直接干活，通过 work_* 工具把任务交给 onefish-work 会话。
  work: {
    enabled: true,
    preset: 'onefish-work',
    defaultCwd: '',
    maxActive: 2,
    resultMaxChars: 1200,
    waitMaxMs: 90000,
    notifyOwner: true,
    // 模型档位：work_start 的 model 参数按档位名取一组 { provider, model, reasoningEffort }。
    // 注意 deepseek-v4.1-flash / glm-5.3-flash 都没有 off 档，最低是 low。
    models: {
      quick: { provider: 'opencode-go', model: 'glm-5.3-flash', reasoningEffort: 'low' },
      deep: { provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' },
    },
    // 空 = 不覆盖，跟随 agent 的全局默认模型（agent-default-model）。
    defaultModel: '',
  },
});

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isInteger(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

const MAX_WORK_MODELS = 8;
const RECALL_MODES = Object.freeze(['off', 'shadow', 'enforce']);
const WRITE_GATE_MODES = Object.freeze(['off', 'shadow', 'enforce']);
const BOOT_MEMORY_LEGACY_KEYS = Object.freeze([
  'core', 'coreWarnChars', 'activeMaxItems', 'activeMaxChars', 'dedupeAgainstCore', 'coreOverflow',
]);

function clampNumber(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function normalizeStringList(value, fallback, { maxItems = 100, maxChars = 60 } = {}) {
  if (!Array.isArray(value)) return [...(fallback || [])];
  const out = [];
  for (const item of value) {
    const text = String(item ?? '').replace(/\s+/g, ' ').trim().slice(0, maxChars);
    if (text && !out.includes(text)) out.push(text);
    if (out.length >= maxItems) break;
  }
  return out;
}

function normalizePriorityMap(value, fallback) {
  const out = { ...fallback };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [key, raw] of Object.entries(value)) {
    const name = String(key ?? '').trim();
    const n = Number(raw);
    if (!name || !Number.isFinite(n)) continue;
    out[name] = Math.max(0, Math.min(1, n));
  }
  return out;
}

/** 归一化每轮召回配置（ADR-0012）：旧 minScore / minRelevance 不再进入归一化结果。 */
function normalizeRecallConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const base = DEFAULT_CONFIG.recall;
  const mode = RECALL_MODES.includes(String(src.mode ?? '').trim()) ? String(src.mode).trim() : base.mode;
  const minContentRaw = src.minContentChars !== undefined ? src.minContentChars : src.minQueryChars;
  const kindBoost = { ...base.kindBoost };
  if (src.kindBoost && typeof src.kindBoost === 'object' && !Array.isArray(src.kindBoost)) {
    for (const [key, value] of Object.entries(src.kindBoost)) {
      const n = Number(value);
      if (Number.isFinite(n)) kindBoost[String(key).trim()] = Math.max(0, Math.min(1, n));
    }
  }
  return {
    enabled: src.enabled !== false,
    mode,
    topK: clampInt(src.topK, base.topK, 1, 6),
    maxChars: clampInt(src.maxChars, base.maxChars, 100, 4000),
    maxItemChars: clampInt(src.maxItemChars, base.maxItemChars, 100, 8000),
    timeoutMs: clampInt(src.timeoutMs, base.timeoutMs, 100, 5000),
    maxQueryChars: clampInt(src.maxQueryChars, base.maxQueryChars, 100, 4000),
    minContentChars: clampInt(minContentRaw, base.minContentChars, 1, 200),
    socialWords: normalizeStringList(src.socialWords, base.socialWords, { maxItems: 80, maxChars: 40 }),
    addressWords: normalizeStringList(src.addressWords, base.addressWords, { maxItems: 80, maxChars: 40 }),
    socialParticles: normalizeStringList(src.socialParticles, base.socialParticles, { maxItems: 80, maxChars: 10 }),
    socialMaxChars: clampInt(src.socialMaxChars, base.socialMaxChars, 1, 200),
    contextTurns: clampInt(src.contextTurns, base.contextTurns, 0, 10),
    contextMaxChars: clampInt(src.contextMaxChars, base.contextMaxChars, 20, 4000),
    semanticMinCos: clampNumber(src.semanticMinCos, base.semanticMinCos, 0, 1),
    dualChannelSemanticMinCos: clampNumber(src.dualChannelSemanticMinCos, base.dualChannelSemanticMinCos, 0, 1),
    lexicalMinScore: clampNumber(src.lexicalMinScore, base.lexicalMinScore, 0, 1),
    topicMatchMinSemantic: clampNumber(src.topicMatchMinSemantic, base.topicMatchMinSemantic, 0, 1),
    semanticGuardMinAnchors: clampInt(src.semanticGuardMinAnchors, base.semanticGuardMinAnchors, 0, 50),
    semanticGuardMinLexical: clampNumber(src.semanticGuardMinLexical, base.semanticGuardMinLexical, 0, 1),
    topicMatchTagMaxShare: clampNumber(src.topicMatchTagMaxShare, base.topicMatchTagMaxShare, 0, 1),
    lexicalOnlyMinScore: clampNumber(src.lexicalOnlyMinScore, base.lexicalOnlyMinScore, 0, 1),
    excludeBootMemory: src.excludeBootMemory !== false,
    repeatCooldownTurns: clampInt(src.repeatCooldownTurns, base.repeatCooldownTurns, 0, 1000),
    skipPrefixes: normalizeStringList(src.skipPrefixes, base.skipPrefixes, { maxItems: 10, maxChars: 60 }),
    skipFirstTurn: src.skipFirstTurn !== false,
    kindBoost,
    worklogBoost: clampNumber(src.worklogBoost, base.worklogBoost, -1, 1),
  };
}

function normalizeBootMemoryConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const base = DEFAULT_CONFIG.bootMemory;
  return {
    enabled: src.enabled !== false,
    maxItems: clampInt(src.maxItems, base.maxItems, 1, 200),
    maxChars: clampInt(src.maxChars, base.maxChars, 100, 100000),
    priorityByTopicCategory: normalizePriorityMap(src.priorityByTopicCategory, base.priorityByTopicCategory),
    priorityByKindFallback: normalizePriorityMap(src.priorityByKindFallback, base.priorityByKindFallback),
    topicDedupe: src.topicDedupe !== false,
  };
}

function normalizeWritePreflightConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const base = DEFAULT_CONFIG.writePreflight;
  return {
    enabled: src.enabled !== false,
    limit: clampInt(src.limit, base.limit, 1, 100),
    minSemantic: clampNumber(src.minSemantic, base.minSemantic, 0, 1),
    minLexical: clampNumber(src.minLexical, base.minLexical, 0, 1),
    includeTopicHistory: src.includeTopicHistory !== false,
    timeoutMs: clampInt(src.timeoutMs, base.timeoutMs, 100, 30000),
    maxChars: clampInt(src.maxChars, base.maxChars, 100, 200000),
  };
}

/**
 * 配置弃用告警（纯函数）：旧 recall 键与开机包旧键不再保留行为，只读入兼容并提示一次。
 * 由 createCore 在配置加载时调用并写日志。
 */
export function configDeprecationWarnings(raw = {}) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = [];
  const recall = source.recall && typeof source.recall === 'object' && !Array.isArray(source.recall) ? source.recall : null;
  if (recall) {
    if (recall.minScore !== undefined) out.push('recall.minScore 已弃用：旧召回总分门槛不再参与自动召回判定');
    if (recall.minRelevance !== undefined) out.push('recall.minRelevance 已弃用：旧相关度门槛不再参与自动召回判定');
    if (recall.minQueryChars !== undefined) out.push('recall.minQueryChars 已由 recall.minContentChars 取代（旧键仍按兼容别名读取）');
  }
  const boot = source.bootMemory && typeof source.bootMemory === 'object' && !Array.isArray(source.bootMemory) ? source.bootMemory : null;
  if (boot) {
    for (const key of BOOT_MEMORY_LEGACY_KEYS) {
      if (boot[key] !== undefined) out.push(`bootMemory.${key} 已弃用：开机包改为 core + active 单池、单预算（maxItems / maxChars）`);
    }
  }
  return out;
}

/**
 * 净化 work.models：只保留 provider/model 都是非空字符串的条目（effort 可选），
 * 非法条目直接丢弃；键名 trim，最多保留 8 个。纯函数，不读文件。
 */
function normalizeWorkModels(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw)) {
    if (Object.keys(out).length >= MAX_WORK_MODELS) break;
    const name = String(key ?? '').trim();
    if (!name || !value || typeof value !== 'object') continue;
    const provider = typeof value.provider === 'string' ? value.provider.trim() : '';
    const model = typeof value.model === 'string' ? value.model.trim() : '';
    if (!provider || !model) continue;
    const effort = typeof value.reasoningEffort === 'string' ? value.reasoningEffort.trim() : '';
    out[name] = effort ? { provider, model, reasoningEffort: effort } : { provider, model };
  }
  return out;
}

/** 归一化记忆质量度量配置；阈值/取样口径可配，非法值回退默认。 */
function normalizeQualityConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const base = DEFAULT_CONFIG.memory.quality;
  const ratio = (value, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : fallback;
  };
  return {
    periodDays: clampInt(src.periodDays, base.periodDays, 0, 3650),
    duplicateSeedLimit: clampInt(src.duplicateSeedLimit, base.duplicateSeedLimit, 0, 200),
    duplicateListLimit: clampInt(src.duplicateListLimit, base.duplicateListLimit, 1, 200),
    warnNearDuplicateStrong: clampInt(src.warnNearDuplicateStrong, base.warnNearDuplicateStrong, 0, 10_000_000),
    warnNearDuplicateWeak: clampInt(src.warnNearDuplicateWeak, base.warnNearDuplicateWeak, 0, 10_000_000),
    warnNewTopics: clampInt(src.warnNewTopics, base.warnNewTopics, 0, 10_000_000),
    warnSameTopicRejected: clampInt(src.warnSameTopicRejected, base.warnSameTopicRejected, 0, 10_000_000),
    warnConflicts: clampInt(src.warnConflicts, base.warnConflicts, 0, 10_000_000),
    warnOverdueOpenLoops: clampInt(src.warnOverdueOpenLoops, base.warnOverdueOpenLoops, 0, 10_000_000),
    warnMissingReviewAt: clampInt(src.warnMissingReviewAt, base.warnMissingReviewAt, 0, 10_000_000),
    warnActiveEntryRatio: ratio(src.warnActiveEntryRatio, base.warnActiveEntryRatio),
    warnActiveCharRatio: ratio(src.warnActiveCharRatio, base.warnActiveCharRatio),
    warnReviewDue: clampInt(src.warnReviewDue, base.warnReviewDue, 0, 10_000_000),
    warnDormant: clampInt(src.warnDormant, base.warnDormant, 0, 10_000_000),
    warnPending: clampInt(src.warnPending, base.warnPending, 0, 10_000_000),
  };
}

/** 归一化日终补全配置：范围 60s–1800s，非法/越界回退或夹紧到合法值。 */
function normalizeConsolidationConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const base = DEFAULT_CONFIG.memory.consolidation;
  return {
    completionTimeoutMs: clampInt(src.completionTimeoutMs, base.completionTimeoutMs, 60_000, 1_800_000),
  };
}

/** 归一化记忆质量配置；非法/缺失值回退默认，不设隐含半衰期档位。 */
function normalizeMemoryConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const base = DEFAULT_CONFIG.memory;
  const sim = src.similarity && typeof src.similarity === 'object' && !Array.isArray(src.similarity)
    ? src.similarity
    : {};
  const retrieval = src.retrieval && typeof src.retrieval === 'object' && !Array.isArray(src.retrieval)
    ? src.retrieval
    : {};
  const writeGate = src.writeGate && typeof src.writeGate === 'object' && !Array.isArray(src.writeGate)
    ? src.writeGate
    : {};
  const halfLifeRaw = src.systemHalfLifeDays;
  const systemHalfLifeDays = (halfLifeRaw === -1 || (Number.isInteger(halfLifeRaw) && halfLifeRaw > 0))
    ? halfLifeRaw
    : DEFAULT_CONFIG.memory.systemHalfLifeDays;
  const vectorMinCos = Number(sim.vectorMinCos);
  const lexicalMinScore = Number(sim.lexicalMinScore);
  const gateMode = String(writeGate.updateSupersede ?? '').trim();
  return {
    activeMaxEntries: clampInt(src.activeMaxEntries, DEFAULT_CONFIG.memory.activeMaxEntries, 1, 10_000_000),
    activeMaxChars: clampInt(src.activeMaxChars, DEFAULT_CONFIG.memory.activeMaxChars, 1, 100_000_000),
    systemHalfLifeDays,
    similarity: {
      topK: clampInt(sim.topK, DEFAULT_CONFIG.memory.similarity.topK, 1, 30),
      vectorMinCos: Number.isFinite(vectorMinCos) ? Math.max(0, Math.min(1, vectorMinCos)) : DEFAULT_CONFIG.memory.similarity.vectorMinCos,
      lexicalMinScore: Number.isFinite(lexicalMinScore) ? Math.max(0, Math.min(1, lexicalMinScore)) : DEFAULT_CONFIG.memory.similarity.lexicalMinScore,
    },
    retrieval: {
      candidateK: clampInt(retrieval.candidateK, base.retrieval.candidateK, 1, 200),
    },
    writeGate: {
      updateSupersede: WRITE_GATE_MODES.includes(gateMode) ? gateMode : base.writeGate.updateSupersede,
    },
    reviewBatchLimit: clampInt(src.reviewBatchLimit, DEFAULT_CONFIG.memory.reviewBatchLimit, 1, 200),
    manifestTopicLimit: clampInt(src.manifestTopicLimit, DEFAULT_CONFIG.memory.manifestTopicLimit, 1, 500),
    manifestRelatedLimit: clampInt(src.manifestRelatedLimit, DEFAULT_CONFIG.memory.manifestRelatedLimit, 1, 200),
    manifestDuplicateLimit: clampInt(src.manifestDuplicateLimit, DEFAULT_CONFIG.memory.manifestDuplicateLimit, 1, 200),
    applyMaxOps: clampInt(src.applyMaxOps, DEFAULT_CONFIG.memory.applyMaxOps, 1, 200),
    consolidation: normalizeConsolidationConfig(src.consolidation),
    quality: normalizeQualityConfig(src.quality),
  };
}

/** 把任意 JSON 对象归一化成合法 Core 配置；纯函数。 */
export function normalizeConfig(raw = {}) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    ...DEFAULT_CONFIG,
    ...source,
    rolloverHour: clampInt(source.rolloverHour, DEFAULT_CONFIG.rolloverHour, 0, 23),
    historyPageMessages: clampInt(source.historyPageMessages, DEFAULT_CONFIG.historyPageMessages, 1, 1000),
    historyMaxPages: clampInt(source.historyMaxPages, DEFAULT_CONFIG.historyMaxPages, 1, 200),
    preset: typeof source.preset === 'string' && source.preset.trim() ? source.preset.trim() : DEFAULT_CONFIG.preset,
    titlePrefix: typeof source.titlePrefix === 'string' && source.titlePrefix.trim() ? source.titlePrefix.trim() : DEFAULT_CONFIG.titlePrefix,
    workspaceTitle: typeof source.workspaceTitle === 'string' && source.workspaceTitle.trim() ? source.workspaceTitle.trim() : DEFAULT_CONFIG.workspaceTitle,
    workspacePath: typeof source.workspacePath === 'string' && source.workspacePath.trim() ? source.workspacePath.trim() : DEFAULT_CONFIG.workspacePath,
    bootMaxChars: clampInt(source.bootMaxChars, DEFAULT_CONFIG.bootMaxChars, 1000, 12000),
    personaMaxChars: clampInt(source.personaMaxChars, DEFAULT_CONFIG.personaMaxChars, 200, 6000),
    digestMaxChars: clampInt(source.digestMaxChars, DEFAULT_CONFIG.digestMaxChars, 200, 4000),
    autoConsolidate: source.autoConsolidate !== false,
    consolidateOnBootstrap: source.consolidateOnBootstrap !== false,
    timestamp: {
      ...DEFAULT_CONFIG.timestamp,
      ...(source.timestamp && typeof source.timestamp === 'object' ? source.timestamp : {}),
      enabled: !(source.timestamp && source.timestamp.enabled === false),
    },
    recall: normalizeRecallConfig(source.recall),
    bootMemory: normalizeBootMemoryConfig(source.bootMemory),
    writePreflight: normalizeWritePreflightConfig(source.writePreflight),
    embedding: {
      runtimeDir: typeof source.embedding?.runtimeDir === 'string' ? source.embedding.runtimeDir.trim() : '',
      modelDir: typeof source.embedding?.modelDir === 'string' ? source.embedding.modelDir.trim() : '',
    },
    idleClock: {
      ...DEFAULT_CONFIG.idleClock,
      ...(source.idleClock && typeof source.idleClock === 'object' ? source.idleClock : {}),
      enabled: source.idleClock?.enabled === true,
    },
    memory: normalizeMemoryConfig(source.memory),
    work: {
      ...DEFAULT_CONFIG.work,
      ...(source.work && typeof source.work === 'object' ? source.work : {}),
      enabled: source.work?.enabled !== false,
      preset: typeof source.work?.preset === 'string' && source.work.preset.trim()
        ? source.work.preset.trim()
        : DEFAULT_CONFIG.work.preset,
      defaultCwd: typeof source.work?.defaultCwd === 'string' ? source.work.defaultCwd.trim() : '',
      maxActive: clampInt(source.work?.maxActive, DEFAULT_CONFIG.work.maxActive, 1, 5),
      resultMaxChars: clampInt(source.work?.resultMaxChars, DEFAULT_CONFIG.work.resultMaxChars, 200, 4000),
      waitMaxMs: clampInt(source.work?.waitMaxMs, DEFAULT_CONFIG.work.waitMaxMs, 5000, 90000),
      notifyOwner: source.work?.notifyOwner !== false,
      models: normalizeWorkModels(source.work?.models ?? DEFAULT_CONFIG.work.models),
      defaultModel: typeof source.work?.defaultModel === 'string' && source.work.defaultModel.trim()
        ? source.work.defaultModel.trim()
        : '',
    },
  };
}
