/**
 * OneFish 最小核心入口。
 *
 * 宿主（DSH 插件、MCP server）只通过这里访问核心，不直接碰文件。
 *
 * 职责：
 *   persona  人格
 *   memory   记忆
 *   session  日会话生命周期（会话运行时归 DSH）
 *   archive  全量档案
 */
import fs from 'node:fs';
import { createCorePaths, ensureCoreDirs } from './adapters/fs/paths.js';
import { createPersonaStore } from './adapters/fs/persona-store.js';
import { createMemoryStore } from './adapters/fs/memory-store.js';
import { createMemoryVectorIndex } from './adapters/fs/memory-vectors.js';
import { createBoardStore } from './adapters/fs/board-store.js';
import { createMemoryRunStore } from './adapters/fs/memory-run-store.js';
import { createEmbeddingProvider } from './adapters/embeddings/index.js';
import { createSessionIndexStore } from './adapters/fs/session-index.js';
import { createPersonaService } from './application/persona.js';
import { createMemoryService } from './application/memory.js';
import { createSessionService } from './application/session.js';
import { createDayClassifier } from './application/classify.js';
import { createDaySummarizer } from './application/day-summary.js';
import { createWorkConclusionExtractor } from './application/work-conclusions.js';
import { createArchiveService } from './adapters/fs/archive.js';
import { createWorkLog } from './adapters/fs/work-log.js';
import { createComponentStore } from './adapters/fs/component-store.js';
import { createIdleStore } from './adapters/fs/idle-store.js';
import { createBootPackService } from './application/boot-pack.js';
import { createBoardService } from './application/board.js';
import { createMemoryDayService } from './application/memory-day.js';
import { createMemoryManifestService } from './application/memory-manifest.js';
import { createMemoryApplyService } from './application/memory-apply-ops.js';
import { createMemoryQualityService } from './application/memory-quality.js';
import { createRecallService } from './application/recall.js';
import { createComponentRegistry } from './application/components.js';
import { createIdleClockService } from './application/idle.js';
import { createReminderService } from './application/reminders.js';
import { createPromptScheduler } from './application/prompt-scheduler.js';
import { createReminderStore } from './adapters/fs/reminder-store.js';
import { DEFAULT_CONFIG, normalizeConfig, configDeprecationWarnings } from './domain/config.js';
import { readConfigRaw } from './adapters/fs/config.js';

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function mergeConfig(base, patch) {
  const out = { ...(isPlainObject(base) ? base : {}) };
  for (const [key, value] of Object.entries(isPlainObject(patch) ? patch : {})) {
    out[key] = isPlainObject(value) && isPlainObject(out[key]) ? mergeConfig(out[key], value) : value;
  }
  return out;
}

export function createCore({
  home = '',
  repoRoot = process.cwd(),
  logger = () => {},
  sessionAdapter = null,
  now = () => Date.now(),
  config: configOverride = {},
  idlePrompt = null,
  memoryOrganizer = null,
  memoryComplete = null,
} = {}) {
  const paths = createCorePaths({ home, repoRoot });
  ensureCoreDirs(paths);

  const rawConfig = mergeConfig(readConfigRaw(paths.configFile), configOverride);
  for (const warning of configDeprecationWarnings(rawConfig)) logger(`配置弃用告警：${warning}`);
  const config = normalizeConfig(rawConfig);
  if (!config.workspacePath) config.workspacePath = paths.workspacePath;
  const personaStore = createPersonaStore({ paths });
  const memoryStore = createMemoryStore({ paths, logger });
  const embedding = createEmbeddingProvider({
    runtimeDir: config.embedding?.runtimeDir || '',
    modelDir: config.embedding?.modelDir || '',
    logger,
  });
  const sessionIndex = createSessionIndexStore({ paths });

  const persona = createPersonaService({ store: personaStore, logger });
  const memory = createMemoryService({
    store: memoryStore,
    persona,
    logger,
    now,
    rolloverHour: config.rolloverHour,
    config,
    vectorFactory: (space) => createMemoryVectorIndex({
      space,
      embedding,
      logger: (...args) => logger('[memory-vectors]', ...args),
    }),
  });
  const memoryRunStore = createMemoryRunStore({ paths, logger });
  const memoryDay = createMemoryDayService({ store: memoryRunStore, logger: log });
  const memoryManifest = createMemoryManifestService({
    memory,
    memoryDay,
    runStore: memoryRunStore,
    config,
    now,
    logger: log,
  });
  const memoryApply = createMemoryApplyService({
    memory,
    runStore: memoryRunStore,
    config,
    now,
    logger: log,
  });
  const memoryQuality = createMemoryQualityService({
    memory,
    runStore: memoryRunStore,
    config,
    now,
    logger: log,
    // 日终质量摘要固定写一行到 plugin.log（与 doctor 共用同一份度量/格式）。
    logLine: (...args) => log(...args),
  });
  const archive = createArchiveService({ paths, logger: log });
  const workLog = createWorkLog({
    paths,
    logger: log,
    now,
    rolloverHour: config.rolloverHour,
  });
  const board = createBoardService({
    store: createBoardStore({ paths }),
    persona,
  });
  const bootPack = createBootPackService({ persona, memory, archive, workLog, board, config, now });
  const recall = createRecallService({ memory, persona, config, logger });
  // 预热 embedding：第一次向量检索要加载本地模型，放到后台，别等第一轮召回时才卡。
  try {
    const warm = setTimeout(() => {
      Promise.resolve(memory.search('预热', { k: 1 })).catch(() => {});
    }, 2000);
    if (typeof warm.unref === 'function') warm.unref();
  } catch {}
  // 分类重试/终止日志走 core.log，落 plugin.log 便于日终排障。
  const dayClassifier = typeof memoryComplete === 'function'
    ? createDayClassifier({ complete: memoryComplete, logger: log })
    : null;
  const session = createSessionService({
    sessionIndex,
    adapter: sessionAdapter,
    archive,
    bootPack,
    recall,
    workLog,
    memoryMaintenance: ({ day }) => memory.maintain({ day }),
    memoryOrganizer,
    memoryDay,
    memoryManifest,
    memoryApply,
    memoryQuality,
    // worklog:<day> 记忆条目直接走当前当值角色的记忆空间（ADR-0010 §4.1）。
    // 日终系统代码生成，带可信 system 标记（ADR-0011：免 topic / 配额 / 相似门禁，
    // halfLifeDays 由 memory.systemHalfLifeDays 配置固定给）；普通写入走不到这里。
    memoryAdd: (entry, options = {}) => memory.add(entry, { ...options, system: true, actor: options.actor || 'system' }),
    dayClassifier,
    daySummarizer: typeof memoryComplete === 'function'
      ? createDaySummarizer({
        complete: memoryComplete,
        maxChars: config.digestMaxChars,
        timeoutMs: config.memory?.consolidation?.completionTimeoutMs || 0,
        logger: log,
      })
      : null,
    // 日终第 3 次调用：工作记录 + 工作摘要 → 3–5 条项目级结论（ADR-0010 §3.5 / §4.1）。
    workConclusionExtractor: typeof memoryComplete === 'function'
      ? createWorkConclusionExtractor({ complete: memoryComplete, logger: log })
      : null,
    config,
    logger: log,
    now,
  });
  const idle = createIdleClockService({
    store: createIdleStore({ paths }),
    session: { current: () => session.current() },
    config,
    prompt: idlePrompt,
    logger,
    now,
  });
  const reminders = createReminderService({
    store: createReminderStore({ paths }),
    logger,
    now,
  });
  const scheduler = createPromptScheduler({
    reminders,
    idle,
    session: { current: () => session.current() },
    prompt: idlePrompt,
    logger,
    now,
  });
  const componentStore = createComponentStore({ paths });
  const components = createComponentRegistry({
    core: { session, persona, memory, bootPack, reminders, config },
    componentStore,
    version: '0.2.0',
    logger,
    config,
  });
  // 组件只作为 OneFish Core 的内部子组件装载，不再有对外注册入口；
  // broker 的 setSubmit 和未脱敏的 record 都留在 Core 内部。

  function health() {
    return {
      ok: true,
      name: 'OneFish Core',
      version: '0.2.0',
      home: paths.home,
      persona: persona.health(),
      memory: memory.health(),
      session: session.stats(),
      archive: { days: archive.listDays().length },
      idle: idle.status(),
      scheduler: scheduler.status(),
      embedding: embedding.status(),
      components: components.list(),
    };
  }

  function log(line) {
    try {
      fs.mkdirSync(paths.logsDir, { recursive: true });
      fs.appendFileSync(paths.pluginLog, `[${new Date().toISOString()}] ${line}\n`, 'utf8');
    } catch {}
    try { logger(line); } catch {}
  }

  return { paths, config, persona, memory, memoryDay, memoryManifest, memoryApply, memoryQuality, board, session, archive, workLog, bootPack, recall, idle, reminders, scheduler, embedding, components, health, log };
}

export { createCorePaths, resolveCoreHome } from './adapters/fs/paths.js';
export { dayKeyOf, dayStart, dayEnd, normalizeDayKey } from './domain/day.js';
export { DEFAULT_CONFIG, normalizeConfig } from './domain/config.js';
