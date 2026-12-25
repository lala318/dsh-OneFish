/**
 * OneFish Core —— DSH 宿主半边（MVP）。
 *
 * 只做三件事：
 *   1. 启动核心服务（人格 / 记忆 / 日会话生命周期）；
 *   2. 暴露最小设置页 API；
 *   3. 订阅 DSH 会话事件，更新日会话活跃时间。
 *
 * 不加载具体频道组件；那些以后作为可选组件接入。
 */
import path from 'node:path';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createCore } from './core/index.js';
import { DEFAULT_CONFIG, normalizeConfig, normalizeDayKey, dayKeyOf } from './core/index.js';
import { createDshSessionAdapter } from './core/adapters/dsh/session-adapter.js';
import { createDshCompletion } from './core/adapters/dsh/completion.js';
import { createDshMemoryOrganizer } from './core/adapters/dsh/memory-organizer.js';
import { createDshComponentBroker } from './core/adapters/dsh/component-broker.js';
import { registerChildComponents } from './core/adapters/dsh/component-host.js';
import { createWorkSessionTools } from './work-sessions.js';
import { createMemoryToolGuard } from './memory-tool-guard.js';
import { createContextInjector } from './context-injector.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const ONEFISH_ROOT = path.resolve(__dirname, '../../..');
const API_PREFIX = '/dsh-onefish-core/api';
const VERSION = '0.2.1';

export const name = 'onefish-core';
export const inject = ['webServer', 'connection', 'sessionController', 'tools'];

/**
 * DSH 0.2.x 的 sessionController.prompt(request, signal) 要求显式 AbortSignal；
 * Core broker 只传 request 会得到 "Cannot read properties of undefined (reading 'throwIfAborted')"。
 * 在宿主边界补一个 admission 超时信号，不改 lib/core/**。
 */
export function createBrokerSessionController(sessionController, { timeoutMs = 120_000 } = {}) {
  if (!sessionController) return null;
  return {
    prompt: (request) => sessionController.prompt(request, AbortSignal.timeout(Math.max(1000, Number(timeoutMs) || 120_000))),
  };
}

export async function apply(ctx) {
  // completion / organizer / session 适配器在 core 之前创建；等 core 就绪后把日志桥到
  // core.log（写 plugin.log），避免这些关键路径只输出 console.log。
  let coreLog = null;
  const toPluginLog = (...args) => {
    if (coreLog) { coreLog(...args); return; }
    console.log('[onefish-core]', ...args);
  };
  let sessionAdapter = null;
  let workspaceRegistry = null;
  try {
    try {
      workspaceRegistry = ctx.get?.('workspaceRegistry') ?? ctx.workspaceRegistry ?? null;
    } catch {}
    sessionAdapter = createDshSessionAdapter({
      sessionController: ctx.sessionController,
      workspaceRegistry,
      logger: toPluginLog,
    });
  } catch (error) {
    console.log(`[onefish-core] 会话适配器不可用：${error?.message ?? error}`);
  }

  const memoryCompletion = createDshCompletion({
    sessionController: ctx.sessionController,
    workspaceRegistry,
    preset: 'onefish-core',
    cwd: REPO_ROOT,
    logger: toPluginLog,
  });

  // 日终记忆整理改走 onefish-memory 分身会话；分类/摘要/工作结论仍用 core preset
  // 的一次性补全（memoryCompletion），两者互不替代。
  const memoryOrganizer = ctx.sessionController
    ? createDshMemoryOrganizer({
      sessionController: ctx.sessionController,
      workspaceRegistry,
      preset: 'onefish-memory',
      cwd: REPO_ROOT,
      logger: toPluginLog,
    })
    : null;

  let core;
  core = createCore({
    repoRoot: REPO_ROOT,
    logger: (...args) => console.log('[onefish-core]', ...args),
    sessionAdapter,
    memoryOrganizer,
    memoryComplete: memoryCompletion ? memoryCompletion.complete : null,
    idlePrompt: ctx.sessionController
      ? async ({ sessionId, text, requestId = randomUUID() }) => {
        const controller = createBrokerSessionController(ctx.sessionController);
        return controller.prompt({
          sessionId,
          requestId,
          mode: 'queue',
          content: [{ type: 'text', text }],
        });
      }
      : null,
  });
  coreLog = (...args) => core.log(args.map((arg) => String(arg)).join(' '));
  const disposers = [];
  const componentHandles = [];

  // 配置里的分页参数要真正用上；适配器先建后配，避免启动顺序耦合。
  if (sessionAdapter && typeof sessionAdapter.configure === 'function') {
    sessionAdapter.configure({
      historyPageMessages: core.config.historyPageMessages,
      historyMaxPages: core.config.historyMaxPages,
    });
  }

  let componentBroker = null;
  if (ctx.sessionController) {
    componentBroker = createDshComponentBroker({
      core,
      sessionController: createBrokerSessionController(ctx.sessionController),
      components: core.components,
      logger: (...args) => core.log(...args),
    });
    core.components.setSubmit((componentId, envelope) => componentBroker.submit(componentId, envelope));
    core.log('组件 broker 已启用（DSH prompt AbortSignal 适配）');
  }

  // 组件不再作为 Cordis 插件注册，也不需要对外暴露 onefishCore 服务；
  // 装载由下面的内部组件清单完成。

  if (sessionAdapter) {
    const childComponents = [
      { id: 'bili', factory: 'createBiliComponent', path: path.join(ONEFISH_ROOT, 'components', 'bili', 'lib', 'index.js') },
      { id: 'self-reminder', factory: 'createSelfReminderComponent', path: path.join(ONEFISH_ROOT, 'components', 'self-reminder', 'lib', 'index.js') },
    ].filter((entry) => core.config.components?.[entry.id]?.enabled !== false && fs.existsSync(entry.path))
      .map(({ path: entryPath, ...entry }) => ({ ...entry, url: pathToFileURL(entryPath).href }));
    const componentLoad = await registerChildComponents({
      core,
      entries: childComponents,
      logger: (...args) => core.log(...args),
    });
    componentHandles.push(...componentLoad.handles);
  }

  // 工作会话编排：工具只对 onefish-core preset 可见（运行时按 agent 记录判断）。
  const workTools = createWorkSessionTools({
    core,
    ctx,
    sessionController: ctx.sessionController,
    workspaceRegistry,
    logger: (...args) => core.log(...args),
  });
  const disposeWorkTools = workTools.register();

  // 记忆整理分身的运行时工具面兜底：DSH 的 mcp-resources 会自动注入通用资源工具，
  // 这里在 agent/created / tools/change 时把白名单外的工具摘掉（只处理 onefish-memory）。
  const memoryToolGuard = createMemoryToolGuard({
    ctx,
    logger: (...args) => core.log(...args),
  });
  const disposeMemoryToolGuard = memoryToolGuard.register();

  // 开机包 / 时间戳 / 记忆召回在 agent/pre-step 里作为 user 消息注入：
  // developer/message 会被 DSH 的 projectToolUpdates 丢弃，模型看不到。
  const contextInjector = createContextInjector({
    core,
    ctx,
    logger: (...args) => core.log(...args),
  });
  const disposeContextInjector = contextInjector.register();

  function json(res, code, value) {
    try {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(value));
    } catch {}
  }

  function readConfigFile() {
    try {
      return JSON.parse(fs.readFileSync(core.paths.configFile, 'utf8')) || {};
    } catch {
      return {};
    }
  }

  function writeIdleConfig(idleClock) {
    const file = core.paths.configFile;
    const current = readConfigFile();
    const next = { ...current, idleClock };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, file);
    return next;
  }

  // ── 配置：读 / 归一化写 / 差异回报 ───────────────────────────────
  /** 改完立即生效的字段；其余要重启插件（各服务启动时快照配置）。 */
  const CONFIG_LIVE_KEYS = ['idleClock'];

  function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  }

  function deepMerge(base, patch) {
    const out = { ...(isPlainObject(base) ? base : {}) };
    for (const [key, value] of Object.entries(patch || {})) {
      out[key] = isPlainObject(value) && isPlainObject(out[key]) ? { ...out[key], ...value } : value;
    }
    return out;
  }

  function flattenLeaves(value, prefix = '', out = {}) {
    if (isPlainObject(value)) {
      for (const [key, child] of Object.entries(value)) flattenLeaves(child, prefix ? `${prefix}.${key}` : key, out);
      return out;
    }
    out[prefix] = Array.isArray(value) ? JSON.stringify(value) : value;
    return out;
  }

  /** 把「请求里的值」和「归一化后的值」逐项对比，告诉设置页哪些被夹紧/丢弃了。 */
  function configWarnings(requested, normalized) {
    const want = flattenLeaves(requested);
    const got = flattenLeaves(normalized);
    const warnings = [];
    for (const [key, value] of Object.entries(want)) {
      if (value === undefined || value === null) continue;
      if (!(key in got)) {
        warnings.push({ path: key, requested: value, applied: undefined, reason: '未知配置项，已忽略' });
        continue;
      }
      if (String(got[key]) !== String(value)) {
        warnings.push({ path: key, requested: value, applied: got[key], reason: '已按取值范围修正' });
      }
    }
    return warnings;
  }

  function writeConfigFile(config) {
    const file = core.paths.configFile;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, file);
  }

  function configSnapshot() {
    return {
      ok: true,
      file: core.paths.configFile,
      config: core.config,
      defaults: DEFAULT_CONFIG,
      liveKeys: CONFIG_LIVE_KEYS,
    };
  }

  function applyConfigPatch(patch) {
    if (!isPlainObject(patch)) throw new Error('配置必须是 JSON 对象');
    const allowed = Object.keys(DEFAULT_CONFIG);
    const accepted = {};
    for (const [key, value] of Object.entries(patch)) {
      if (allowed.includes(key)) accepted[key] = value;
    }
    const requested = deepMerge(core.config, patch);
    const normalized = normalizeConfig(deepMerge(core.config, accepted));
    writeConfigFile(normalized);
    Object.assign(core.config, normalized);
    // 空闲钟有自己的 configure，能立即生效；其余服务是启动时快照，只能等重启。
    try { core.idle.configure(normalized.idleClock); } catch {}
    if (accepted.idleClock) scheduleIdleTimer();
    return {
      ok: true,
      config: core.config,
      applied: {
        live: CONFIG_LIVE_KEYS.filter((key) => key in accepted),
        restart: Object.keys(accepted).filter((key) => !CONFIG_LIVE_KEYS.includes(key)),
      },
      warnings: configWarnings(requested, normalized),
    };
  }

  // ── 首次使用：能自动补的都补上，补不了的说清楚 ───────────────────
  const STARTER_PERSONA = [
    '# 新角色',
    '',
    '## 你是谁',
    '- 名字：还没定，先把这里改成你自己想要的。',
    '- 一句话：这张卡是空壳，写满了才算有个人。',
    '',
    '## 你怎么说话',
    '- 短句、直接、不客套；不知道就说不知道。',
    '',
    '## 边界',
    '- 不装懂，不编造查不到的东西。',
    '',
  ].join('\n');

  async function bootstrap() {
    const actions = [];
    const push = (id, title, status, detail, hint = '') => actions.push({ id, title, status, detail, hint });

    let dirsOk = true;
    let dirsError = '';
    for (const dir of [core.paths.home, core.paths.charactersDir, core.paths.stateDir, core.paths.logsDir, core.paths.archiveDir, core.paths.componentsDir]) {
      try { fs.mkdirSync(dir, { recursive: true }); } catch (error) { dirsOk = false; dirsError = String(error?.message ?? error); }
    }
    push('dirs', '数据目录', dirsOk ? 'done' : 'failed', dirsOk ? core.paths.home : dirsError,
      dirsOk ? '' : '确认这个路径可写，或用 ONEFISH_CORE_HOME 换一个');

    let personaStatus = 'skipped';
    let personaDetail = '已有人格卡，没有覆盖';
    try {
      const health = core.persona.health();
      const configured = health.hasCharacter || fs.existsSync(core.paths.fallbackPersona);
      if (!configured) {
        core.persona.update(STARTER_PERSONA);
        personaStatus = 'done';
        personaDetail = '写了一版空壳人格卡，去「人格」页改成你想要的';
      } else {
        personaDetail = `${health.name || '未命名'} · ${health.chars} 字`;
      }
    } catch (error) {
      personaStatus = 'failed';
      personaDetail = String(error?.message ?? error);
    }
    push('persona', '人格卡', personaStatus, personaDetail, personaStatus === 'done' ? '这条只是占位，写得越具体越不像客服' : '');

    let configStatus = 'skipped';
    let configDetail = '配置文件已存在，没有动它';
    try {
      if (!fs.existsSync(core.paths.configFile)) {
        writeConfigFile(normalizeConfig(core.config));
        configStatus = 'done';
        configDetail = core.paths.configFile;
      } else {
        configDetail = core.paths.configFile;
      }
    } catch (error) {
      configStatus = 'failed';
      configDetail = String(error?.message ?? error);
    }
    push('config', '配置文件', configStatus, configDetail);

    let embeddingStatus = 'skipped';
    let embeddingDetail = '向量模型未就绪，召回先用词面匹配';
    try {
      const status = typeof core.embedding.probe === 'function'
        ? await core.embedding.probe({ timeoutMs: 6000 })
        : core.embedding.status();
      if (status?.ready) {
        embeddingStatus = 'done';
        embeddingDetail = `已就绪（${status.backend || status.model || 'onnx'}）`;
      } else if (status?.error) {
        embeddingDetail = `未就绪：${status.error}`;
      }
    } catch (error) {
      embeddingDetail = String(error?.message ?? error);
    }
    push('embedding', '向量模型', embeddingStatus, embeddingDetail,
      embeddingStatus === 'done' ? '' : '这一步需要本地模型文件，不能替你下载；装好后重启或重新自检');

    if (!sessionAdapter) {
      push('session', '今日会话', 'failed', '没有 sessionController，建不了日会话',
        '确认插件在 DSH 里正常加载，注入项齐全后重启');
    } else {
      try {
        const result = await core.session.ensureToday();
        push('session', '今日会话', 'done', result?.created === false ? '今天的日会话已经在了' : '已建立今日日会话');
      } catch (error) {
        push('session', '今日会话', 'failed', String(error?.message ?? error), '在 DSH 里随便发一条消息也会自动建');
      }
    }

    const done = actions.filter((item) => item.status === 'done').length;
    return { ok: actions.every((item) => item.status !== 'failed'), actions, done, total: actions.length };
  }

  // ── 自检：给「别人装一台」用，能自己看出哪儿不对 ────────────────
  async function diagnostics() {
    const checks = [];
    const add = (id, title, status, detail, hint = '') => checks.push({ id, title, status, detail, hint });

    add('node', 'Node 运行时', Number(process.versions.node.split('.')[0]) >= 22 ? 'pass' : 'warn',
      `v${process.versions.node}`, '需要 Node ≥ 22.13');

    let homeWritable = false;
    let homeError = '';
    try {
      const probe = path.join(core.paths.stateDir, `.write-probe-${process.pid}`);
      fs.writeFileSync(probe, 'ok', 'utf8');
      fs.rmSync(probe, { force: true });
      homeWritable = true;
    } catch (error) {
      homeError = String(error?.message ?? error);
    }
    add('home', '数据目录可写', homeWritable ? 'pass' : 'fail', homeWritable ? core.paths.home : homeError,
      homeWritable ? '' : '检查目录权限，或用 ONEFISH_CORE_HOME 指到可写位置');

    const configExists = fs.existsSync(core.paths.configFile);
    add('config', '配置文件', configExists ? 'pass' : 'warn',
      configExists ? core.paths.configFile : '还没有 config.json（使用默认值）',
      configExists ? '' : '在「配置」页保存一次就会生成');

    const persona = core.persona.health();
    const personaConfigured = persona.hasCharacter || fs.existsSync(core.paths.fallbackPersona);
    add('persona', '人格卡', personaConfigured ? 'pass' : 'warn',
      personaConfigured ? `${persona.name || '未命名'} · ${persona.chars || 0} 字` : '还是内置的中性人格',
      personaConfigured ? '' : '点「一键初始化」写一版空壳，或去「人格」页写下它是什么人');

    const memory = core.memory.health();
    add('memory', '记忆', memory.total > 0 ? 'pass' : 'warn', `共 ${memory.total || 0} 条`,
      memory.total > 0 ? '' : '记几条事实，召回才有东西可挑');

    let embedding = { ready: false, backend: 'none' };
    try {
      embedding = typeof core.embedding.probe === 'function'
        ? await core.embedding.probe({ timeoutMs: 6000 })
        : core.embedding.status();
    } catch (error) {
      embedding = { ready: false, backend: 'error', error: String(error?.message ?? error) };
    }
    add('embedding', '向量检索', embedding?.ready ? 'pass' : 'warn',
      embedding?.ready ? `已就绪（${embedding.model || embedding.backend || 'onnx'}）` : (embedding?.error ? `未就绪：${embedding.error}` : '未就绪，召回退化为词面匹配'),
      embedding?.ready ? '' : '装 onnxruntime + bge 模型，或在「配置」里指定 runtimeDir / modelDir');

    add('sessionAdapter', 'DSH 会话适配器', sessionAdapter ? 'pass' : 'fail',
      sessionAdapter ? '可用' : '不可用：没有拿到 sessionController',
      sessionAdapter ? '' : '确认插件在 DSH 里加载，且注入项 webServer / connection / sessionController 齐全');

    const stats = core.session.stats();
    add('session', '今日会话', stats.active ? 'pass' : 'warn',
      stats.active ? `${stats.currentDay} · ${stats.active.sessionId}` : '今天还没有日会话',
      stats.active ? '' : '在 DSH 里发一条消息，或点「新建今日会话」');

    add('archive', '档案', 'pass', `${core.archive.listDays().length} 天`, '');

    const components = core.components.list();
    add('components', '频道组件', components.length > 0 ? 'pass' : 'warn',
      components.length > 0 ? `${components.length} 个已登记` : '还没有登记任何组件',
      components.length > 0 ? '' : '装好组件后重启，它们会出现在「概览」里');

    const failed = checks.filter((item) => item.status === 'fail').length;
    const warned = checks.filter((item) => item.status === 'warn').length;
    return {
      ok: true,
      version: VERSION,
      node: process.version,
      platform: `${process.platform} ${process.arch}`,
      home: core.paths.home,
      configFile: core.paths.configFile,
      checks,
      summary: { pass: checks.length - failed - warned, warn: warned, fail: failed },
      embedding,
      components,
      memory,
      persona,
      session: stats,
    };
  }

  function isLoopback(req) {
    // ① socket 远端地址必须是回环：127.0.0.0/8（含 ::ffff:127.*）或 ::1。
    //    缺失 / 非法值 / 没有 socket 的 fake req 一律按非回环处理。
    const remote = typeof req?.socket?.remoteAddress === 'string'
      ? req.socket.remoteAddress.trim().toLowerCase().split('%')[0]
      : '';
    if (!remote) return false;
    if (remote !== '::1') {
      const mapped = remote.startsWith('::ffff:') ? remote.slice('::ffff:'.length) : remote;
      if (mapped.includes(':')) {
        // ::ffff:7f00:1 —— IPv4-mapped 的十六进制写法，首段 7f00~7fff 即 127.*
        const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(mapped);
        if (!hex || (Number.parseInt(hex[1], 16) & 0xff00) !== 0x7f00) return false;
      } else {
        const parts = mapped.split('.');
        if (parts.length !== 4 || !parts.every((part) => /^\d{1,3}$/.test(part))) return false;
        const octets = parts.map((part) => Number.parseInt(part, 10));
        if (octets.some((octet) => octet > 255) || octets[0] !== 127) return false;
      }
    }
    // ② Host 头仍必须是回环形态（防 DNS rebinding / 非浏览器伪造）。
    const host = String(req.headers?.host ?? '').trim().toLowerCase();
    if (!host) return false;
    const name = host.startsWith('[')
      ? (host.includes(']') ? host.slice(0, host.indexOf(']') + 1) : '')
      : host.split(':')[0];
    return name === '127.0.0.1' || name === 'localhost' || name === '[::1]' || host === '::1';
  }

  function sameOrigin(req) {
    const origin = req.headers?.origin;
    if (!origin) return true;
    try { return new URL(String(origin)).host.toLowerCase() === String(req.headers?.host ?? '').toLowerCase(); }
    catch { return false; }
  }

  function readBody(req, limit = 512 * 1024) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > limit) { reject(new Error('请求体过大')); req.destroy(); return; }
        chunks.push(chunk);
      });
      req.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        try { resolve(text ? JSON.parse(text) : {}); } catch { reject(new Error('JSON 格式错误')); }
      });
      req.on('error', reject);
    });
  }

  // ── 记忆写接口的输入白名单 ──────────────────────────────────────
  /** 设置页能写的字段；id / status / space / supersedes / by 等一律由 Core 决定。 */
  const MEMORY_WRITE_KEYS = [
    'tier', 'kind', 'tags', 'importance', 'halfLifeDays', 'topicCategory', 'topic', 'topicRole',
    'topicNote', 'sourceRefs', 'sourceDays', 'sourceEventIds', 'occurredAt', 'reviewAt', 'reason',
  ];

  function memoryCreateInput(body) {
    const source = isPlainObject(body) ? body : {};
    const input = { text: typeof source.text === 'string' ? source.text : '' };
    for (const key of MEMORY_WRITE_KEYS) {
      if (source[key] !== undefined) input[key] = source[key];
    }
    return input;
  }

  /** 设置页/主人路径没有对话 seq：允许按非对话来源 kind=manual 记（ADR-0011 §3）。 */
  function withOwnerSourceRefs(payload) {
    if (Array.isArray(payload?.sourceRefs) && payload.sourceRefs.length) return payload;
    return {
      ...payload,
      sourceRefs: [{ day: dayKeyOf(Date.now(), { rolloverHour: core.config.rolloverHour }), kind: 'manual' }],
    };
  }

  function route(kind, pathname, handler) {
    if (!ctx.webServer?.register) return;
    disposers.push(ctx.webServer.register({
      kind,
      path: pathname,
      handler: async (req, res) => {
        if (!isLoopback(req)) { json(res, 403, { ok: false, error: '只接受本机回环访问' }); return; }
        if (req.method !== 'GET' && !sameOrigin(req)) { json(res, 403, { ok: false, error: '跨站请求被拒绝' }); return; }
        if (req.method !== 'GET' && !String(req.headers['content-type'] ?? '').toLowerCase().includes('application/json')) {
          json(res, 415, { ok: false, error: '写操作必须是 application/json' });
          return;
        }
        try {
          const conn = ctx.get?.('connection');
          if (conn && typeof conn.requestRejection === 'function') {
            const code = conn.requestRejection(req);
            if (code !== undefined && code !== null && code !== false) {
              res.statusCode = typeof code === 'number' ? code : 403;
              res.end();
              return;
            }
          }
          await handler(req, res);
        } catch (error) {
          core.log(`API 失败：${error?.message ?? error}`);
          try { json(res, 500, { ok: false, error: String(error?.message ?? error) }); } catch {}
        }
      },
    }));
  }

  function overview() {
    const persona = core.persona.get();
    return {
      ok: true,
      name: 'OneFish Core',
      version: VERSION,
      home: core.paths.home,
      persona: {
        ...core.persona.health(),
        configured: core.persona.health().hasCharacter || fs.existsSync(core.paths.fallbackPersona),
        preview: String(persona.text || '').split('\n').slice(0, 3).join('\n'),
      },
      memory: core.memory.health(),
      session: core.session.stats(),
      currentSession: core.session.current(),
      recentSessions: core.session.list({ limit: 8 }),
      archive: { days: core.archive.listDays().length },
      components: core.components.list(),
      recentMemories: core.memory.list({ limit: 8 }),
    };
  }

  route('exact', '/dsh-onefish-core/health', async (req, res) => {
    json(res, 200, core.health());
  });

  route('prefix', API_PREFIX, async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const pathname = url.pathname;
    if (pathname === `${API_PREFIX}/overview` && req.method === 'GET') {
      json(res, 200, overview());
      return;
    }
    if (pathname === `${API_PREFIX}/config`) {
      if (req.method === 'GET') {
        json(res, 200, configSnapshot());
        return;
      }
      if (req.method === 'POST') {
        const body = await readBody(req);
        let patch = body;
        if (isPlainObject(body) && 'config' in body) patch = body.config;
        else if (isPlainObject(body) && 'patch' in body) patch = body.patch;
        let result;
        try {
          result = applyConfigPatch(patch || {});
        } catch (error) {
          json(res, 400, { ok: false, error: String(error?.message ?? error) });
          return;
        }
        core.log(`配置已更新：live=${result.applied.live.join(',') || '-'} restart=${result.applied.restart.join(',') || '-'}`);
        json(res, 200, result);
        return;
      }
    }
    if (pathname === `${API_PREFIX}/work/model-catalog` && req.method === 'GET') {
      try {
        json(res, 200, await workTools.modelCatalog());
      } catch (error) {
        // 目录读取失败是数据源不可用，不是服务崩溃：保持 200 + unavailable，设置页显示错误与重试。
        json(res, 200, {
          ok: false,
          unavailable: true,
          error: String(error?.message ?? error),
          groups: [],
          routableProviders: [],
          failures: [],
          providerCount: 0,
          modelCount: 0,
        });
      }
      return;
    }
    if (pathname === `${API_PREFIX}/diagnostics` && req.method === 'GET') {
      json(res, 200, await diagnostics());
      return;
    }
    if (pathname === `${API_PREFIX}/bootstrap` && req.method === 'POST') {
      json(res, 200, await bootstrap());
      return;
    }
    if (pathname === `${API_PREFIX}/persona`) {
      if (req.method === 'GET') {
        const persona = core.persona.get();
        json(res, 200, { ok: true, ...persona });
        return;
      }
      if (req.method === 'POST') {
        const body = await readBody(req);
        const text = String(body?.text ?? '');
        if (!text.trim()) { json(res, 400, { ok: false, error: '人格卡不能为空' }); return; }
        const saved = core.persona.update(text);
        core.log('人格卡已保存');
        json(res, 200, { ok: true, ...saved });
        return;
      }
    }
    if (pathname === `${API_PREFIX}/characters` && req.method === 'GET') {
      const current = core.persona.current();
      json(res, 200, { ok: true, current: current?.id || '', name: current?.name || '', items: core.persona.list() });
      return;
    }
    if (pathname === `${API_PREFIX}/characters` && req.method === 'POST') {
      const body = await readBody(req);
      try {
        const created = core.persona.create({ id: body?.id, name: body?.name });
        json(res, 200, { ok: true, created });
      } catch (error) {
        json(res, 400, { ok: false, error: String(error?.message ?? error) });
      }
      return;
    }
    if (pathname === `${API_PREFIX}/characters/switch` && req.method === 'POST') {
      const body = await readBody(req);
      try {
        const persona = core.persona.switchTo(body?.id);
        json(res, 200, { ok: true, ...persona });
      } catch (error) {
        json(res, 400, { ok: false, error: String(error?.message ?? error) });
      }
      return;
    }
    if (pathname === `${API_PREFIX}/memory` && req.method === 'GET') {
      const tier = String(url.searchParams.get('tier') ?? '');
      const q = String(url.searchParams.get('q') ?? '');
      const status = String(url.searchParams.get('status') ?? '') || undefined;
      const limit = Number(url.searchParams.get('limit') ?? 30);
      json(res, 200, { ok: true, entries: core.memory.list({ tier, q, limit, status }), stats: core.memory.stats() });
      return;
    }
    if (pathname === `${API_PREFIX}/memory` && req.method === 'POST') {
      const body = await readBody(req);
      const input = memoryCreateInput(body);
      if (!input.text.trim()) { json(res, 400, { ok: false, error: '记忆内容不能为空' }); return; }
      try {
        const entry = await core.memory.add(withOwnerSourceRefs({ ...input, by: 'owner' }), { actor: 'owner' });
        json(res, 200, { ok: true, entry });
      } catch (error) {
        json(res, 400, { ok: false, error: String(error?.message ?? error), candidates: error?.candidates || [] });
      }
      return;
    }
    if (pathname === `${API_PREFIX}/memory/update` && req.method === 'POST') {
      const body = await readBody(req);
      try {
        const patch = memoryCreateInput(body);
        const patchInput = isPlainObject(body) && body.text === undefined ? { ...patch, text: undefined } : patch;
        // 保留 update 可能带的 status（设置页/主会话显式状态变化，走服务层审计）。
        if (isPlainObject(body) && body.status !== undefined) patchInput.status = body.status;
        if (isPlainObject(body) && body.meta !== undefined) patchInput.meta = body.meta;
        const entry = body?.id ? await core.memory.update(String(body.id), withOwnerSourceRefs(patchInput), { actor: 'owner' }) : null;
        if (!entry) { json(res, 404, { ok: false, error: '没有找到记忆' }); return; }
        json(res, 200, { ok: true, entry });
      } catch (error) {
        json(res, 400, { ok: false, error: String(error?.message ?? error), candidates: error?.candidates || [] });
      }
      return;
    }
    if (pathname === `${API_PREFIX}/memory/delete` && req.method === 'POST') {
      const body = await readBody(req);
      try {
        const entry = body?.id
          ? await core.memory.remove(String(body.id), withOwnerSourceRefs({ sourceRefs: body?.sourceRefs, reason: body?.reason, actor: 'owner' }))
          : null;
        if (!entry) { json(res, 404, { ok: false, error: '没有找到记忆' }); return; }
        json(res, 200, { ok: true, entry });
      } catch (error) {
        json(res, 400, { ok: false, error: String(error?.message ?? error), candidates: error?.candidates || [] });
      }
      return;
    }
    if (pathname === `${API_PREFIX}/memory/maintain` && req.method === 'POST') {
      const body = await readBody(req);
      const raw = String(body?.day ?? '').trim();
      const currentDay = String(core.session.stats().currentDay || '');
      let day = currentDay;
      if (raw) {
        try {
          day = normalizeDayKey(raw);
        } catch {
          json(res, 400, { ok: false, error: 'day 必须是 YYYY-MM-DD' });
          return;
        }
      }
      json(res, 200, await core.memory.maintain({ day }));
      return;
    }
    if (pathname === `${API_PREFIX}/session/bootpack` && req.method === 'GET') {
      const active = core.session.current();
      if (!active) { json(res, 404, { ok: false, error: '今天还没有日会话' }); return; }
      const text = core.bootPack.build({ day: active.day, workspace: active });
      json(res, 200, { ok: true, day: active.day, sessionId: active.sessionId, workspaceTitle: active.workspaceTitle, injectedAt: active.bootPackAt, chars: text.length, text, yesterday: core.bootPack.describe({ day: active.day }) });
      return;
    }
    if (pathname === `${API_PREFIX}/sessions` && req.method === 'GET') {
      const status = core.session.status();
      const bootYesterday = core.bootPack.describe({ day: status.stats?.currentDay || status.active?.day || '' });
      json(res, 200, { ok: true, ...status, current: status.active, bootYesterday });
      return;
    }
    if (pathname === `${API_PREFIX}/idle/status` && req.method === 'GET') {
      json(res, 200, core.idle.status());
      return;
    }
    if (pathname === `${API_PREFIX}/idle/config` && req.method === 'GET') {
      json(res, 200, { ok: true, idleClock: core.idle.config });
      return;
    }
    if (pathname === `${API_PREFIX}/idle/config` && req.method === 'POST') {
      const body = await readBody(req);
      const patch = body?.idleClock && typeof body.idleClock === 'object' ? body.idleClock : body;
      const result = core.idle.configure(patch || {});
      writeIdleConfig(result.config);
      // 设置页两个页签共用这份配置：不写回 core.config，配置页保存时会把它改回旧值。
      core.config.idleClock = result.config;
      scheduleIdleTimer();
      core.log(`空闲钟配置已更新：enabled=${result.config.enabled}`);
      json(res, 200, { ok: true, ...result.status });
      return;
    }
    if (pathname === `${API_PREFIX}/idle/preview` && req.method === 'GET') {
      json(res, 200, core.idle.preview());
      return;
    }
    if (pathname === `${API_PREFIX}/idle/run` && req.method === 'POST') {
      json(res, 200, await core.scheduler.check({ allowIdle: true, manualIdle: true }));
      return;
    }
    if (pathname === `${API_PREFIX}/session/ensure` && req.method === 'POST') {
      const result = await core.session.ensureToday();
      json(res, 200, { ok: true, ...result });
      return;
    }
    if (pathname === `${API_PREFIX}/session/consolidate` && req.method === 'POST') {
      const body = await readBody(req);
      const day = String(body?.day || '').trim();
      if (!day) { json(res, 400, { ok: false, error: 'day 不能为空' }); return; }
      const result = await core.session.consolidateDay(day, { force: body?.force === true });
      json(res, 200, { ok: true, ...result });
      return;
    }
    if (pathname === `${API_PREFIX}/session/retire` && req.method === 'POST') {
      const body = await readBody(req);
      const sessionId = String(body?.sessionId || '').trim();
      if (!sessionId) { json(res, 400, { ok: false, error: 'sessionId 不能为空' }); return; }
      const result = await core.session.retire(sessionId);
      json(res, 200, { ok: true, ...result });
      return;
    }
    json(res, 404, { ok: false, error: '未知接口' });
  });

  let off = null;
  try {
    if (typeof ctx.on === 'function') {
      off = ctx.on('session/event', (session, event) => {
        try {
          const sessionId = session?.id || event?.sessionId || event?.session_id || '';
          if (sessionId) core.session.noteActivity(sessionId, event || {});
          componentBroker?.handleEvent(session, event || {});
          workTools.handleEvent(session, event || {});
          contextInjector.handleEvent(session, event || {});
        } catch (error) {
          core.log(`会话事件处理失败：${error?.message ?? error}`);
        }
      });
    }
  } catch (error) {
    core.log(`会话事件监听注册失败：${error?.message ?? error}`);
  }

  let bootstrapTimer = null;
  let dayTimer = null;
  let idleTimer = null;
  let reminderTimer = null;

  function scheduleIdleTimer() {
    try { if (idleTimer) clearInterval(idleTimer); } catch {}
    idleTimer = null;
    if (!sessionAdapter) return;
    const interval = Math.max(30_000, Number(core.idle.config.checkIntervalMs) || 5 * 60 * 1000);
    idleTimer = setInterval(() => {
      core.scheduler.check({ allowIdle: true }).catch((error) => core.log(`空闲钟检查失败：${error?.message ?? error}`));
    }, interval);
    idleTimer.unref?.();
  }

  function scheduleReminderTimer() {
    try { if (reminderTimer) clearInterval(reminderTimer); } catch {}
    reminderTimer = null;
    if (!sessionAdapter) return;
    reminderTimer = setInterval(() => {
      core.scheduler.check({ allowIdle: false }).catch((error) => core.log(`定时记事检查失败：${error?.message ?? error}`));
    }, 15_000);
    reminderTimer.unref?.();
  }

  if (sessionAdapter) {
    bootstrapTimer = setTimeout(() => {
      core.session.bootstrap().catch((error) => core.log(`启动日会话失败：${error?.message ?? error}`));
    }, 1200);
    bootstrapTimer.unref?.();
    dayTimer = setInterval(() => {
      core.session.ensureToday().catch((error) => core.log(`日会话检查失败：${error?.message ?? error}`));
    }, 5 * 60 * 1000);
    dayTimer.unref?.();
    scheduleIdleTimer();
    scheduleReminderTimer();
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      try { off?.(); } catch {}
      try { if (bootstrapTimer) clearTimeout(bootstrapTimer); } catch {}
      try { if (dayTimer) clearInterval(dayTimer); } catch {}
      try { if (idleTimer) clearInterval(idleTimer); } catch {}
      try { if (reminderTimer) clearInterval(reminderTimer); } catch {}
      for (const handle of componentHandles.splice(0)) {
        try { Promise.resolve(handle?.stop?.()).catch((error) => core.log(`子组件停止失败：${error?.message ?? error}`)); } catch {}
      }
      try { disposeWorkTools?.(); } catch {}
      try { disposeMemoryToolGuard?.(); } catch {}
      try { disposeContextInjector?.(); } catch {}
      for (const dispose of disposers.splice(0)) { try { dispose?.(); } catch {} }
    });
  }

  core.log(`OneFish Core 已激活 v${VERSION}；home=${core.paths.home}；sessionAdapter=${Boolean(sessionAdapter)}`);
}

export default { name, inject, apply };
