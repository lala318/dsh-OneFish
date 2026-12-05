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
  bootMaxChars: 5000,
  personaMaxChars: 2000,
  digestMaxChars: 1200,
  historyPageMessages: 200,
  historyMaxPages: 50,
  timestamp: { enabled: true },
  // 每轮自动召回：不等待向量模型，用本地词面匹配（中文按二元组），避免把回复拖慢。
  recall: {
    enabled: true,
    topK: 3,
    minScore: 0.6,
    minRelevance: 0.4,
    lexicalMinScore: 0.35,
    timeoutMs: 600,
    maxChars: 600,
    minQueryChars: 2,
    maxQueryChars: 800,
    skipPrefixes: ['【空闲】', '【开机包】', '【记忆召回】'],
    skipFirstTurn: true,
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
    recall: {
      ...DEFAULT_CONFIG.recall,
      ...(source.recall && typeof source.recall === 'object' ? source.recall : {}),
      enabled: !(source.recall && source.recall.enabled === false),
      topK: clampInt(source.recall?.topK, DEFAULT_CONFIG.recall.topK, 1, 6),
      minScore: (() => {
        const n = Number(source.recall?.minScore);
        return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : DEFAULT_CONFIG.recall.minScore;
      })(),
      lexicalMinScore: (() => {
        const n = Number(source.recall?.lexicalMinScore);
        return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : DEFAULT_CONFIG.recall.lexicalMinScore;
      })(),
      minRelevance: (() => {
        const n = Number(source.recall?.minRelevance);
        return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : DEFAULT_CONFIG.recall.minRelevance;
      })(),
      timeoutMs: clampInt(source.recall?.timeoutMs, DEFAULT_CONFIG.recall.timeoutMs, 100, 5000),
      maxChars: clampInt(source.recall?.maxChars, DEFAULT_CONFIG.recall.maxChars, 200, 2000),
      minQueryChars: clampInt(source.recall?.minQueryChars, DEFAULT_CONFIG.recall.minQueryChars, 2, 200),
      maxQueryChars: clampInt(source.recall?.maxQueryChars, DEFAULT_CONFIG.recall.maxQueryChars, 100, 4000),
      skipPrefixes: Array.isArray(source.recall?.skipPrefixes)
        ? source.recall.skipPrefixes.map((item) => String(item)).filter(Boolean).slice(0, 10)
        : DEFAULT_CONFIG.recall.skipPrefixes,
      skipFirstTurn: source.recall?.skipFirstTurn !== false,
    },
    embedding: {
      runtimeDir: typeof source.embedding?.runtimeDir === 'string' ? source.embedding.runtimeDir.trim() : '',
      modelDir: typeof source.embedding?.modelDir === 'string' ? source.embedding.modelDir.trim() : '',
    },
    idleClock: {
      ...DEFAULT_CONFIG.idleClock,
      ...(source.idleClock && typeof source.idleClock === 'object' ? source.idleClock : {}),
      enabled: source.idleClock?.enabled === true,
    },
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
