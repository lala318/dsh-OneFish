/**
 * 工作会话编排（Host 层）。
 *
 * OneFish 不再自己写文件/跑命令；需要落地执行时，用这里的工具把任务交给
 * 一个 `onefish-work` preset 的独立 DSH 会话。本模块负责：
 *   - 注册 work_* / session_list 工具（只对 onefish-core preset 可见）；
 *   - 创建、驱动、读取、停止工作会话；
 *   - 记录归属，防止 OneFish 操作别人创建的会话；
 *   - 监听工作会话的 turn/end，把结果摘要 followup 回创建者；
 *   - 把 MCP 工具从工作会话里摘掉（插件加载回填 + tools/change 增量补摘）。
 *
 * 不放进 core/domain 或 application：这里需要 DSH 的 sessionController / agents /
 * tools，属于宿主半边；也不做成 component —— component 的 scoped handle 碰不到这些服务。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { contentText } from './core/domain/consolidation.js';
import { usableMessages } from './core/domain/day-messages.js';
import { dayKeyOf, DEFAULT_ROLLOVER_HOUR } from './core/domain/day.js';
import { extractOpenItems } from './core/domain/work-log.js';
import {
  hasLegacyToolsApi,
  readVisibleToolNames,
  isPtcRootToolList,
} from './tools-compat.js';

const STATE_FILE = 'work-sessions.json';
const RESULT_DIR = 'work-results';
const MAX_ITEMS = 60;
const MAX_TASK_CHARS = 8000;
const MAX_MESSAGE_CHARS = 8000;
const MAX_NOTE_CHARS = 1200;
const ACTIVE_STATUSES = new Set(['starting', 'running']);
const GIT_COMMAND_TIMEOUT_MS = 1500;
const GIT_TOTAL_BUDGET_MS = 2000;
const WORK_LOG_FILES_MAX = 50;
const WORK_LOG_COMMITS_MAX = 20;
const WORK_LOG_TAGS_MAX = 8;
const WORK_LOG_TAG_CHARS = 20;

function clip(text, max) {
  const value = String(text ?? '').trim();
  if (!value || value.length <= max) return value;
  return `${value.slice(0, Math.max(0, max - 1))}…`;
}

function oneLine(text, max = 120) {
  return clip(String(text ?? '').replace(/\s+/g, ' '), max);
}

function deriveTitle(task) {
  const first = String(task ?? '').split(/\r?\n/).map((line) => line.trim()).find(Boolean) || '';
  return oneLine(first.replace(/^#+\s*/, ''), 40) || '未命名任务';
}

function messageText(event) {
  const data = event?.data && typeof event.data === 'object' ? event.data : {};
  const message = data.message && typeof data.message === 'object' ? data.message : data;
  return contentText(message.content ?? data.content ?? message.text ?? data.text).trim();
}

function eventOf(record) {
  return record && typeof record === 'object' && record.event && typeof record.event === 'object'
    ? record.event
    : record;
}

function abortFor(signal, timeoutMs) {
  const signals = [];
  if (signal) signals.push(signal);
  if (Number(timeoutMs) > 0) signals.push(AbortSignal.timeout(Math.max(1000, Number(timeoutMs))));
  if (!signals.length) return undefined;
  return signals.length === 1 ? signals[0] : AbortSignal.any(signals);
}

function statusLabel(status) {
  return ({ starting: '启动中', running: '运行中', done: '已完成', failed: '失败', stopped: '已停止' })[status] || status || '未知';
}

function uniqueStrings(values) {
  const out = [];
  const seen = new Set();
  for (const value of Array.isArray(values) ? values : []) {
    const text = String(value ?? '').trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

/** `git status --porcelain` 的一行 → 工作区相对路径（重命名取新名）。 */
function statusPath(line) {
  const text = String(line ?? '');
  if (text.length < 4) return '';
  const raw = text.slice(3).trim();
  if (!raw) return '';
  const arrow = raw.lastIndexOf(' -> ');
  return (arrow >= 0 ? raw.slice(arrow + 4) : raw).replace(/^"|"$/g, '').trim();
}

/**
 * git 探测（可注入 execFile，方便单测）。
 *
 * 单条命令超时 1.5 秒、总预算 2 秒；超时、非 git、命令不存在一律静默降级为空，
 * 绝不因探测失败影响记录写入。
 */
export function createGitProbe({
  execFile: execFileImpl = execFile,
  commandTimeoutMs = GIT_COMMAND_TIMEOUT_MS,
  totalBudgetMs = GIT_TOTAL_BUDGET_MS,
} = {}) {
  function run(args, timeoutMs) {
    const timeout = Math.max(0, Math.floor(Number(timeoutMs) || 0));
    if (!timeout) return Promise.resolve('');
    return new Promise((resolve) => {
      try {
        execFileImpl('git', args, { timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
          resolve(error ? '' : String(stdout ?? ''));
        });
      } catch {
        resolve('');
      }
    });
  }

  return async function probeGit(cwd, headBefore = '') {
    const dir = String(cwd ?? '').trim();
    const empty = {
      root: '',
      name: dir ? path.basename(dir) : '',
      files: [],
      commits: [],
    };
    if (!dir) return empty;
    const deadline = Date.now() + Math.max(0, Number(totalBudgetMs) || GIT_TOTAL_BUDGET_MS);
    const remaining = () => deadline - Date.now();
    const call = async (args) => {
      const left = remaining();
      if (left < 50) return '';
      return run(args, Math.min(Number(commandTimeoutMs) || GIT_COMMAND_TIMEOUT_MS, left));
    };

    const rootText = (await call(['-C', dir, 'rev-parse', '--show-toplevel'])).trim();
    if (!rootText) return empty;
    const root = rootText.split(/\r?\n/)[0].trim();
    const files = [];
    const commits = [];
    try {
      const status = await call(['-C', dir, 'status', '--porcelain']);
      for (const line of status.split(/\r?\n/)) {
        const value = statusPath(line);
        if (value) files.push(value);
      }
      const head = String(headBefore ?? '').trim();
      if (head) {
        const diff = await call(['-C', dir, 'diff', '--name-only', `${head}..HEAD`]);
        for (const line of diff.split(/\r?\n/)) {
          const value = line.trim();
          if (value) files.push(value);
        }
        const logged = await call(['-C', dir, 'log', '--format=%h', `${head}..HEAD`]);
        for (const line of logged.split(/\r?\n/)) {
          const value = line.trim();
          if (value) commits.push(value);
        }
      }
    } catch {
      // 静默降级：root 还留着，files/commits 空着
    }
    return {
      root,
      name: path.basename(root) || path.basename(dir),
      files: uniqueStrings(files).slice(0, WORK_LOG_FILES_MAX),
      commits: uniqueStrings(commits).slice(0, WORK_LOG_COMMITS_MAX),
    };
  };
}

export const probeGit = createGitProbe();

/** `work_start` 用的 best-effort HEAD 探测；失败/非 git 返回空串。 */
export function createGitHeadProbe({
  execFile: execFileImpl = execFile,
  timeoutMs = GIT_COMMAND_TIMEOUT_MS,
} = {}) {
  return function probeHead(cwd) {
    const dir = String(cwd ?? '').trim();
    if (!dir) return Promise.resolve('');
    return new Promise((resolve) => {
      try {
        execFileImpl('git', ['-C', dir, 'rev-parse', 'HEAD'], {
          timeout: Math.max(100, Number(timeoutMs) || GIT_COMMAND_TIMEOUT_MS),
          windowsHide: true,
        }, (error, stdout) => {
          if (error) { resolve(''); return; }
          resolve(String(stdout ?? '').split(/\r?\n/)[0].trim());
        });
      } catch {
        resolve('');
      }
    });
  };
}

export const probeGitHead = createGitHeadProbe();

/** tags = 仓库名 + 状态 + 汇报里出现的仓库相对路径前缀（最多 8 个、每个 20 字）。 */
function workLogTags(projectName, status, text) {
  const tags = [];
  const push = (value) => {
    const tag = String(value ?? '').trim().slice(0, WORK_LOG_TAG_CHARS);
    if (!tag) return;
    if (tags.some((item) => item.toLowerCase() === tag.toLowerCase())) return;
    if (tags.length < WORK_LOG_TAGS_MAX) tags.push(tag);
  };
  push(projectName);
  push(status);
  const pattern = /(?:[A-Za-z0-9_.@-]+\/)+[A-Za-z0-9_.@-]+/g;
  const found = String(text ?? '').match(pattern) || [];
  for (const value of found) {
    const parts = value.split('/').filter(Boolean);
    if (parts.length < 2) continue;
    const prefix = parts.length >= 3 && ['package', 'packages', 'components', 'apps', 'src'].includes(parts[0])
      ? `${parts[0]}/${parts[1]}`
      : parts[0];
    push(prefix);
    if (tags.length >= WORK_LOG_TAGS_MAX) break;
  }
  return tags;
}

/**
 * 读取 DSH 当前实际可用的模型目录（给设置页「工作」页的档位下拉用）。
 *
 * 形状对齐 DSH Models 设置页的 buildModelCatalog：listProviders → 每个 provider
 * listModels → 每个 model resolveModelInfo；只有成功且非空的 provider 进 groups，
 * 单个 provider 的临时异常收进 failures，不拖垮整页。
 * DSH llm 服务不可用（没注入 / 缺方法 / listProviders 整体失败）时返回可辨认的
 * { ok:false, unavailable:true, error }，不是空目录，也不抛 500。
 */
export async function readModelCatalog(service, { logger = () => {} } = {}) {
  const unavailable = (error) => ({
    ok: false,
    unavailable: true,
    error,
    groups: [],
    routableProviders: [],
    failures: [],
    providerCount: 0,
    modelCount: 0,
  });
  if (!service) return unavailable('DSH llm 服务不可用：ctx.llm 不存在');
  if (typeof service.listProviders !== 'function') return unavailable('DSH llm 服务不可用：缺少 listProviders');
  if (typeof service.listModels !== 'function') return unavailable('DSH llm 服务不可用：缺少 listModels');
  if (typeof service.resolveModelInfo !== 'function') {
    return unavailable('DSH llm 服务不可用：缺少 resolveModelInfo，无法读取思考档位');
  }

  let rawProviders;
  try {
    rawProviders = await service.listProviders();
  } catch (error) {
    const message = String(error?.message ?? error);
    logger(`读取模型 provider 列表失败：${message}`);
    return unavailable(`读取 provider 列表失败：${message}`);
  }
  if (!Array.isArray(rawProviders)) return unavailable('读取 provider 列表失败：listProviders 返回值不是数组');

  const providers = [];
  const seenProviders = new Set();
  for (const raw of rawProviders) {
    const id = String(typeof raw === 'string' ? raw : raw?.id ?? '').trim();
    if (!id || seenProviders.has(id)) continue;
    seenProviders.add(id);
    const name = String(typeof raw === 'string' ? raw : raw?.name ?? id).trim() || id;
    providers.push({ id, name });
  }

  const groups = [];
  const routableProviders = [];
  const failures = [];
  for (const provider of providers) {
    try {
      const rawModels = await service.listModels(provider.id);
      if (!Array.isArray(rawModels)) throw new Error('listModels 返回值不是数组');
      const models = [];
      const seenModels = new Set();
      for (const rawModel of rawModels) {
        const id = String(typeof rawModel === 'string' ? rawModel : rawModel?.id ?? '').trim();
        if (!id || seenModels.has(id)) continue;
        seenModels.add(id);
        const name = String(typeof rawModel === 'string' ? rawModel : rawModel?.name ?? id).trim() || id;
        const info = await service.resolveModelInfo(provider.id, id);
        const rawReasoning = info && typeof info === 'object' ? info.reasoning : null;
        const efforts = [];
        const seenEfforts = new Set();
        if (rawReasoning && Array.isArray(rawReasoning.efforts)) {
          for (const rawEffort of rawReasoning.efforts) {
            const effortId = String(typeof rawEffort === 'string' ? rawEffort : rawEffort?.id ?? '').trim();
            if (!effortId || seenEfforts.has(effortId)) continue;
            seenEfforts.add(effortId);
            const effortName = String(typeof rawEffort === 'string' ? rawEffort : rawEffort?.name ?? effortId).trim() || effortId;
            const effort = { id: effortId, name: effortName };
            if (typeof rawEffort?.description === 'string' && rawEffort.description.trim()) {
              effort.description = rawEffort.description.trim();
            }
            efforts.push(effort);
          }
        }
        const model = { id, name };
        if (efforts.length > 0) {
          const defaultEffort = String(rawReasoning?.defaultEffort ?? '').trim();
          model.reasoning = { efforts, ...(defaultEffort ? { defaultEffort } : {}) };
        }
        models.push(model);
      }
      if (models.length > 0) {
        groups.push({ id: provider.id, name: provider.name, models });
        routableProviders.push(provider.id);
      }
    } catch (error) {
      const message = String(error?.message ?? error);
      failures.push({ id: provider.id, name: provider.name, message });
      logger(`读取模型目录失败 provider=${provider.id}：${message}`);
    }
  }

  return {
    ok: true,
    unavailable: false,
    groups,
    routableProviders,
    failures,
    providerCount: groups.length,
    modelCount: groups.reduce((total, group) => total + group.models.length, 0),
    fetchedAt: Date.now(),
  };
}

export function createWorkSessionTools({
  core,
  ctx,
  sessionController = null,
  workspaceRegistry = null,
  now = () => Date.now(),
  logger = () => {},
  headProbe = probeGitHead,
  probeGit: gitProbe = probeGit,
} = {}) {
  const work = core?.config?.work || {};
  const workflowEnabled = work.enabled !== false;
  const stateDir = core?.paths?.stateDir || process.cwd();
  const file = path.join(stateDir, STATE_FILE);
  const agents = () => {
    try { return ctx?.get?.('agents') ?? ctx?.agents ?? null; } catch { return null; }
  };
  const agentPresets = () => {
    try { return ctx?.get?.('agentPresets') ?? ctx?.agentPresets ?? null; } catch { return null; }
  };
  const llm = () => {
    try { return ctx?.get?.('llm') ?? ctx?.llm ?? null; } catch { return null; }
  };
  const controller = () => sessionController || (() => {
    try { return ctx?.get?.('sessionController') ?? ctx?.sessionController ?? null; } catch { return null; }
  })();

  let queue = Promise.resolve();
  let trackedCache = null;
  const lastTexts = new Map(); // sessionId → 本 turn 按顺序到达的助手正文（string[]）
  const notifying = new Set();
  const WORK_PRESET = String(work.preset || 'onefish-work');
  const MAIN_PRESET = 'onefish-core';
  // 兜底：三条 MCP 已迁到 onefish-core preset（presets/onefish-core.patch.yml），
  // 全局不再注册，正常情况下 mcpToolDenyList() 扫不到任何名字，日志
  // 「工作会话 MCP 工具已隔离」今后不会再出现；一旦又出现，说明有东西
  // 把 MCP 挂回了 profile 顶层（例如旧 setup 脚本回写）。
  const MCP_TOOL_PREFIXES = ['mcp__onefish-core__', 'mcp__onefish-bili__', 'mcp__onefish-self-reminder__'];
  const MCP_RESOURCE_TOOLS = new Set(['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource']);
  const deniedByAgent = new WeakMap(); // agent → Set<已经提交给 restrict 的工具名>
  const noticedByAgent = new WeakMap(); // agent → Set<已经警示/提示过一次的工具状态>
  const noticedGlobal = new Set();
  let sweeping = false; // restrict 会同步发 tools/change，扫活 agent 时用它挡重入

  /** 同一 agent 的 API 缺失/PTC/空清单提示只打一次，避免每次 tools/change 刷屏。 */
  function noteOnce(agent, key, line) {
    if (agent && (typeof agent === 'object' || typeof agent === 'function')) {
      let seen = noticedByAgent.get(agent);
      if (!seen) {
        seen = new Set();
        noticedByAgent.set(agent, seen);
      }
      if (seen.has(key)) return false;
      seen.add(key);
    } else {
      const globalKey = `global:${key}`;
      if (noticedGlobal.has(globalKey)) return false;
      noticedGlobal.add(globalKey);
    }
    logger(line);
    return true;
  }

  /**
   * 统一描述一次工具清单读取：API 缺失、调用失败、PTC 根、真没有工具是四件事，
   * 不能都当空数组静默略过。
   */
  function noteToolRead(agent, read, label) {
    const id = agent?.id || '未知会话';
    if (!read.api) {
      noteOnce(
        agent,
        `${label}:tools-api-unavailable`,
        `WARN ${label}工具清单 API 不可用：definitions 与 getAll 都不存在，无法读取（会话 ${id}）；不能当作「当前没有工具」`,
      );
      return;
    }
    if (read.error) {
      logger(`WARN ${label}工具清单读取失败：${read.error}（会话 ${id}）`);
      return;
    }
    if (isPtcRootToolList(read)) {
      noteOnce(
        agent,
        `${label}:ptc-root`,
        `WARN 检测到 PTC 工具根（getAll(agent) 只列 run_code）：OneFish 仅适配 Native 根，PTC 暂不支持（会话 ${id}）`,
      );
      return;
    }
    if (read.names.length === 0) {
      noteOnce(
        agent,
        `${label}:tools-empty`,
        `${label}工具清单为空：${read.api}() API 可用，当前确实没有可见工具（会话 ${id}）`,
      );
    }
  }

  // ── 状态文件 ──────────────────────────────────────────────────
  function emptyState() {
    return { version: 1, items: [] };
  }

  function normalizeItem(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const id = String(raw.id || '').trim();
    if (!id) return null;
    return {
      id,
      ownerSessionId: String(raw.ownerSessionId || ''),
      callId: String(raw.callId || ''),
      title: String(raw.title || ''),
      cwd: String(raw.cwd || ''),
      workspaceId: String(raw.workspaceId || ''),
      preset: String(raw.preset || ''),
      /** work_start 时 best-effort 记下的 HEAD，用来算本 turn 新增的 commits / 改动。 */
      headBefore: String(raw.headBefore || '').trim().slice(0, 64),
      provider: String(raw.provider || ''),
      model: String(raw.model || ''),
      reasoningEffort: String(raw.reasoningEffort || ''),
      tier: String(raw.tier || '').slice(0, 40),
      task: String(raw.task || '').slice(0, 500),
      createdAt: Number(raw.createdAt) || 0,
      updatedAt: Number(raw.updatedAt) || 0,
      status: ['starting', 'running', 'done', 'failed', 'stopped'].includes(raw.status) ? raw.status : 'running',
      lastTurn: Number(raw.lastTurn) || 0,
      lastNotifiedTurn: Number(raw.lastNotifiedTurn) || 0,
      lastNotifiedAt: Number(raw.lastNotifiedAt) || 0,
      lastAssistant: String(raw.lastAssistant || '').slice(0, 4000),
      lastError: String(raw.lastError || '').slice(0, 500),
      pendingNotice: String(raw.pendingNotice || '').slice(0, 4000),
      archivedAt: Number(raw.archivedAt) || 0,
    };
  }

  function readState() {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      const items = Array.isArray(raw?.items) ? raw.items.map(normalizeItem).filter(Boolean) : [];
      return { version: 1, items };
    } catch {
      return emptyState();
    }
  }

  function writeState(state) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${now()}.tmp`;
    const kept = state.items.filter((item) => ACTIVE_STATUSES.has(item.status) || item.pendingNotice || !item.lastNotifiedAt);
    const finished = state.items
      .filter((item) => !kept.includes(item))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_ITEMS);
    const items = [...kept, ...finished].sort((a, b) => b.updatedAt - a.updatedAt);
    fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, items }, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, file);
    trackedCache = null;
    return { version: 1, items };
  }

  /** 串行化读-改-写，避免并发工具调用互相覆盖。 */
  function mutate(fn) {
    const run = queue.then(() => {
      const state = readState();
      const result = fn(state);
      writeState(state);
      return result;
    });
    queue = run.then(() => {}, () => {});
    return run;
  }

  function tracked() {
    if (!trackedCache) {
      trackedCache = new Set(readState().items.filter((item) => ACTIVE_STATUSES.has(item.status)).map((item) => item.id));
    }
    return trackedCache;
  }

  function findItem(id) {
    return readState().items.find((item) => item.id === id) || null;
  }

  function callerSession(exec) {
    const id = String(exec?.agent?.session?.id || '').trim();
    if (!id) throw new Error('无法确定当前会话，拒绝执行');
    return id;
  }

  /**
   * 管理权按身份判，不按会话 id：只有 onefish-core preset 的调用方能管理工作会话。
   * 工具可见性只对 onefish-core 放开，但执行时仍要再验一次，不能只靠可见性。
   */
  function requireMainCaller(exec) {
    const id = callerSession(exec);
    if (presetIdOf(exec?.agent) !== MAIN_PRESET) {
      throw new Error('只有 OneFish 主会话能管理工作会话');
    }
    return id;
  }

  /** 取工作会话；ownerSessionId 只表示出处，不参与鉴权。 */
  function managedItem(state, sessionId) {
    const id = String(sessionId || '').trim();
    if (!id) throw new Error('sessionId 不能为空');
    const item = state.items.find((row) => row.id === id);
    if (!item) throw new Error(`没有找到工作会话：${id}`);
    return item;
  }

  function activeCount(state) {
    return state.items.filter((item) => ACTIVE_STATUSES.has(item.status)).length;
  }

  function defaultCwd() {
    const configured = String(work.defaultCwd || '').trim();
    if (configured) return path.resolve(configured);
    const dshHome = path.dirname(core?.paths?.home || process.cwd());
    return path.join(dshHome, 'OneFish-work');
  }

  function resolveCwd(input) {
    const raw = String(input || '').trim();
    if (!raw) return defaultCwd();
    return path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(defaultCwd(), raw);
  }

  // ── 模型档位 ──────────────────────────────────────────────────
  // 只调 agent.model.select()，绝不用 sessionController.selectModel：
  // 后者会把选择写进 profile 的 agent-default-model（全局副作用，会让之后所有会话都跟着换模型）。

  function workModelTiers() {
    const models = work && typeof work.models === 'object' ? work.models : null;
    return models && typeof models === 'object' ? models : {};
  }

  function modelLabel(value) {
    const provider = String(value?.provider || '');
    const model = String(value?.model || '');
    if (!model) return '默认';
    const effort = String(value?.reasoningEffort || '');
    const route = provider ? `${provider}/${model}` : model;
    return effort ? `${route}（${effort}）` : route;
  }

  /**
   * 解析 work_start 的模型参数（纯函数，方便测）。
   *
   * - model 与 work.defaultModel 都为空 → null（不选模型，跟随全局默认）。
   * - 命中档位名 → 用档位的 provider/model/effort，显式参数可覆盖。
   * - 未命中 → 当精确模型 id，必须同时给 provider，否则抛错（带档位名与可用 provider）。
   */
  function resolveModelRequest(args, { tiers = {}, fallback = '', providers = [] } = {}) {
    const tierMap = tiers && typeof tiers === 'object' ? tiers : {};
    const tierNames = Object.keys(tierMap);
    const requested = String(args?.model || '').trim();
    const chosen = requested || String(fallback || '').trim();
    if (!chosen) return null;
    const rawProvider = String(args?.provider || '').trim();
    const rawEffort = String(args?.reasoningEffort || '').trim();
    const preset = tierMap[chosen];
    if (preset && typeof preset === 'object') {
      const provider = rawProvider || String(preset.provider || '').trim();
      const model = String(preset.model || '').trim();
      const effort = rawEffort || String(preset.reasoningEffort || '').trim();
      return { tier: chosen, provider, model, ...(effort ? { reasoningEffort: effort } : {}) };
    }
    if (!rawProvider) {
      const tierText = tierNames.length ? tierNames.join(' / ') : '（config.work.models 里没有配档位）';
      const providerText = providers.length ? providers.join(' / ') : '（ctx.llm 不可用，读不到）';
      throw new Error(
        `model「${chosen}」不是已配置的档位（可用档位：${tierText}）；`
        + `按精确模型 id 使用时必须同时给 provider（可用 provider：${providerText}）`,
      );
    }
    return { tier: '', provider: rawProvider, model: chosen, ...(rawEffort ? { reasoningEffort: rawEffort } : {}) };
  }

  /** 读可用 provider；返回 null 表示 ctx.llm 不可用（此时跳过所有模型校验）。 */
  async function modelProviders() {
    const service = llm();
    if (!service || typeof service.listProviders !== 'function') return null;
    try {
      const list = service.listProviders();
      return (Array.isArray(list) ? list : []).map((entry) => String(entry?.id || '')).filter(Boolean);
    } catch (error) {
      logger(`读取模型 provider 列表失败：${error?.message ?? error}`);
      return [];
    }
  }

  /**
   * 用 ctx.llm 校验 provider/model/effort 组合；必须在 sc.create() 之前调用，
   * 非法请求不能留下半个会话。ctx.llm 不可用时由调用方跳过。
   */
  async function assertModelAvailable(request, providers = []) {
    const service = llm();
    const route = `${request.provider}/${request.model}`;
    const providerText = providers.length ? providers.join(' / ') : '（无）';
    if (!providers.includes(request.provider)) {
      throw new Error(`provider「${request.provider}」当前不可用（模型「${route}」）；可用 provider：${providerText}`);
    }
    let models = [];
    try {
      models = await service.listModels(request.provider);
    } catch (error) {
      throw new Error(`校验模型「${route}」失败：读取该 provider 的模型列表出错（${error?.message ?? error}）`);
    }
    const ids = (Array.isArray(models) ? models : []).map((entry) => String(entry?.id || '')).filter(Boolean);
    if (!ids.includes(request.model)) {
      const shown = ids.slice(0, 12).join(', ') || '（无）';
      throw new Error(`模型「${route}」当前不可用；该 provider 下可用模型：${shown}；可用 provider：${providerText}`);
    }
    const effort = String(request.reasoningEffort || '');
    if (!effort) return;
    if (typeof service.resolveModelInfo !== 'function') {
      logger('工作会话 reasoningEffort 校验跳过：ctx.llm.resolveModelInfo 不可用');
      return;
    }
    let info = null;
    try {
      info = await service.resolveModelInfo(request.provider, request.model);
    } catch (error) {
      throw new Error(`校验模型「${route}」失败：读取模型能力出错（${error?.message ?? error}）`);
    }
    const efforts = ((info && info.reasoning && Array.isArray(info.reasoning.efforts)) ? info.reasoning.efforts : [])
      .map((entry) => String(entry?.id || '')).filter(Boolean);
    if (!efforts.includes(effort)) {
      throw new Error(`模型「${route}」不支持 reasoningEffort「${effort}」；可用：${efforts.join(', ') || '（该模型不支持思考档位，别传 reasoningEffort）'}`);
    }
  }

  async function ensureWorkspace(cwd) {
    if (!workspaceRegistry) return null;
    try {
      if (typeof workspaceRegistry.resolveByPath === 'function') {
        const found = await workspaceRegistry.resolveByPath(cwd);
        if (found) return found;
      }
      if (typeof workspaceRegistry.create === 'function') {
        return await workspaceRegistry.create(cwd, path.basename(cwd) || 'work');
      }
    } catch (error) {
      logger(`工作区准备失败 ${cwd}：${error?.message ?? error}`);
    }
    return null;
  }

  function parseMessages(records) {
    const rows = [];
    for (const record of Array.isArray(records) ? records : []) {
      const event = eventOf(record);
      const type = String(event?.type || '');
      if (type !== 'user/message' && type !== 'assistant/message') continue;
      const text = messageText(event);
      if (!text) continue;
      rows.push({
        role: type === 'user/message' ? '用户' : '助手',
        text,
        at: Number(event?.time || event?.data?.at || 0),
      });
    }
    return usableMessages(rows, {});
  }

  async function latestAssistant(sessionId) {
    const sc = controller();
    if (!sc || typeof sc.events !== 'function') return '';
    try {
      const page = await sc.events({
        address: { kind: 'session', sessionId },
        maxMessages: 50,
      }, AbortSignal.timeout(15000));
      const rows = parseMessages(page?.records).filter((row) => row.role === '助手');
      return rows.length ? rows[rows.length - 1].text : '';
    } catch (error) {
      logger(`读取工作会话输出失败 ${sessionId}：${error?.message ?? error}`);
      return '';
    }
  }

  function sessionRow(item) {
    return [
      item.id,
      item.title || '(无标题)',
      item.cwd || '',
      statusLabel(item.status),
      item.updatedAt ? new Date(item.updatedAt).toLocaleString() : '',
      item.lastAssistant ? oneLine(item.lastAssistant, 80) : '',
    ].filter(Boolean).join(' | ');
  }

  function buildNotice(item, status, text, resultPath = '') {
    return [
      `【工作会话完成】${item.title || item.id}`,
      `会话：${item.id}`,
      `状态：${statusLabel(status)}`,
      '',
      clip(text, Number(work.resultMaxChars) || 1200) || '（没有可读的助手输出）',
      '',
      '需要细节可以用 work_read 查看；需要继续就 work_send。',
      resultPath ? `完整输出（本 turn）：${resultPath}` : '',
    ].filter(Boolean).join('\n');
  }

  /** 把这个 turn 完整的最后助手输出落盘；失败只记日志，不影响通知。 */
  function persistResult(sessionId, turn, text) {
    const target = path.join(stateDir, RESULT_DIR, `${sessionId}-${turn || 0}.txt`);
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, text, 'utf8');
      return target;
    } catch (error) {
      logger(`工作会话完整输出落盘失败 ${sessionId}：${error?.message ?? error}`);
      return '';
    }
  }

  /** 当前活跃日会话的 id（core.session.current()），拿不到返回空串。 */
  function activeSessionId() {
    try {
      const active = core?.session?.current?.();
      return String(active?.sessionId || '').trim();
    } catch (error) {
      logger(`读取当前日会话失败：${error?.message ?? error}`);
      return '';
    }
  }

  /**
   * 通知投递目标：优先当前活跃日会话（agent 存活且 preset 是 onefish-core），
   * 其次回退出处会话（item.ownerSessionId），都不行返回 null（调用方写 pendingNotice）。
   * 旧日会话退场后，通知不会扔进一个关掉的会话。
   */
  function noticeTarget(ownerSessionId) {
    const registry = agents();
    if (!registry || typeof registry.get !== 'function') return null;
    const activeId = activeSessionId();
    if (activeId) {
      const active = registry.get(activeId);
      if (active && typeof active.followup === 'function' && presetIdOf(active) === MAIN_PRESET) {
        return { sessionId: activeId, agent: active, fallback: false };
      }
    }
    const ownerId = String(ownerSessionId || '').trim();
    if (ownerId) {
      const owner = registry.get(ownerId);
      if (owner && typeof owner.followup === 'function') {
        return { sessionId: ownerId, agent: owner, fallback: Boolean(activeId) };
      }
    }
    return null;
  }

  function deliver(ownerSessionId, text) {
    if (work.notifyOwner === false) return false;
    const target = noticeTarget(ownerSessionId);
    if (!target) return false;
    try {
      // followup 收的是完整 UserMessage：缺 id/role 的 user/message 在 append 时不报错，
      // 重载历史才报 corrupt；不要只传 content/source。
      target.agent.followup({
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text }],
        source: { kind: 'onefish-work' },
      });
      if (target.fallback) logger(`工作会话通知回退到出处会话：${target.sessionId}`);
      return true;
    } catch (error) {
      logger(`工作会话通知失败 ${target.sessionId}：${error?.message ?? error}`);
      return false;
    }
  }

  /** 写入时刻的逻辑日；rolloverHour 跟 Core 配置一致。 */
  function workLogDay(at) {
    const hour = Number(core?.config?.rolloverHour);
    return dayKeyOf(at, { rolloverHour: Number.isFinite(hour) ? hour : DEFAULT_ROLLOVER_HOUR });
  }

  /**
   * 把一个 turn 的结果落成一条工作记录。
   *
   * 调用方是 fire-and-forget：这里只负责组装字段和调用 workLog 端口，
   * 失败向上抛，由调用方 catch 后记日志，绝不影响通知回写与 worker 收尾。
   */
  async function recordWorkLog({ item, text, turn, resultPath, status }) {
    const log = core?.workLog;
    if (!log || typeof log.append !== 'function' || !item) return null;
    const at = now();
    const day = workLogDay(at);
    let git = null;
    if (typeof gitProbe === 'function') {
      try {
        git = await gitProbe(item.cwd, item.headBefore || '');
      } catch (error) {
        logger(`工作记录 git 探测失败 ${item.id}：${error?.message ?? error}`);
      }
    }
    const projectRoot = String(git?.root || '');
    const projectName = String(git?.name || '').trim()
      || (item.cwd ? path.basename(item.cwd) : '');
    const report = String(text || '');
    return log.append({
      id: `wl_${day}_${item.id}_${turn || 'x'}`,
      at,
      day,
      project: { name: projectName, root: projectRoot, cwd: String(item.cwd || '') },
      sessionId: item.id,
      turn: Number(turn) || 0,
      title: item.title || '',
      task: item.task || '',
      status,
      model: {
        tier: item.tier || '',
        provider: item.provider || '',
        model: item.model || '',
        reasoningEffort: item.reasoningEffort || '',
      },
      ownerSessionId: item.ownerSessionId || '',
      files: Array.isArray(git?.files) ? git.files : [],
      commits: Array.isArray(git?.commits) ? git.commits : [],
      summary: report,
      openItems: extractOpenItems(report),
      tags: workLogTags(projectName, status, report),
      resultPath: resultPath || '',
      source: 'auto',
    });
  }

  async function finalizeSession(sessionId, event) {
    const key = `${sessionId}:${event?.data?.turn ?? 'x'}`;
    if (notifying.has(key)) return;
    notifying.add(key);
    try {
      const turn = Number(event?.data?.turn) || 0;
      const reason = event?.data?.reason;
      const kind = typeof reason === 'string' ? reason : String(reason?.kind || '');
      const status = kind === 'completed' ? 'done' : kind === 'aborted' ? 'stopped' : 'failed';
      const collected = lastTexts.get(sessionId) || [];
      let text = collected.join('\n\n');
      if (!text) text = await latestAssistant(sessionId);
      const hasOutput = Boolean(text);
      if (!text) text = '（没有可读的助手输出）';

      const updated = await mutate((state) => {
        const item = state.items.find((row) => row.id === sessionId);
        if (!item) return null;
        if (turn && Number(item.lastNotifiedTurn || 0) >= turn) return null;
        item.status = status;
        item.updatedAt = now();
        item.lastTurn = turn || item.lastTurn;
        item.lastAssistant = clip(text, Number(work.resultMaxChars) || 1200);
        return { ...item };
      });
      if (!updated) {
        if (lastTexts.get(sessionId) === collected) lastTexts.delete(sessionId);
        return;
      }

      const resultPath = hasOutput ? persistResult(sessionId, turn, text) : '';
      const notice = buildNotice(updated, status, text, resultPath);
      const delivered = deliver(updated.ownerSessionId, notice);
      // 工作记录在通知投递之后写，且不 await：记录失败只记日志，不影响
      // lastNotifiedTurn / pendingNotice 的回写，也不让 worker 收尾报错。
      recordWorkLog({ item: updated, text: hasOutput ? text : '', turn, resultPath, status })
        .catch((error) => logger(`工作记录写入失败 ${sessionId}：${error?.message ?? error}`));
      if (lastTexts.get(sessionId) === collected) lastTexts.delete(sessionId);
      await mutate((state) => {
        const item = state.items.find((row) => row.id === sessionId);
        if (!item) return;
        item.lastNotifiedTurn = turn || Number(item.lastNotifiedTurn || 0) + 1;
        item.lastNotifiedAt = now();
        item.pendingNotice = delivered ? '' : notice;
      });
      logger(`工作会话结束：${sessionId}（${status}${delivered ? '，已通知' : '，待读取'}）`);
    } finally {
      notifying.delete(key);
    }
  }

  function handleEvent(session, event) {
    const ev = event?.event && typeof event.event === 'object' ? event.event : event;
    const sessionId = String(session?.id || ev?.sessionId || '').trim();
    if (!sessionId || !tracked().has(sessionId)) return;
    const type = String(ev?.type || '');
    if (type === 'assistant/message') {
      const text = messageText(ev);
      if (text) {
        // 每次写回新数组：finalize 在 await 期间收到的新段落不会跟着旧数组被清掉
        lastTexts.set(sessionId, [...(lastTexts.get(sessionId) || []), text]);
      }
      return;
    }
    if (type === 'turn/end') {
      return finalizeSession(sessionId, ev).catch((error) => logger(`工作会话通知失败：${error?.message ?? error}`));
    }
  }

  // ── 工具 ──────────────────────────────────────────────────────
  function textOut(value) {
    return { content: [{ type: 'text', text: String(value ?? '') }] };
  }

  function tool(name, description, parameters, required, run) {
    return {
      name,
      description,
      parameters: { type: 'object', properties: parameters, required: Array.isArray(required) ? required : [], additionalProperties: true },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => textOut(value).content,
      },
      async execute(args, exec) {
        return run(args && typeof args === 'object' ? args : {}, exec || {});
      },
    };
  }

  /** work_log 的一行输出；full=true 时带完整 summary 与 openItems，仍压成一行。 */
  function workLogLine(record, full = false) {
    const project = record?.project && typeof record.project === 'object' ? record.project : {};
    const model = record?.model && typeof record.model === 'object' ? record.model : {};
    const projectName = String(project.name || '').trim()
      || (project.root ? path.basename(String(project.root)) : '')
      || '-';
    // full 时用存盘全文（auto 500 / manual 1200），非 full 仍只给 120 字预览。
    const summary = (full
      ? String(record?.summary || '').trim()
      : clip(String(record?.summary || ''), 500)) || '-';
    const head = [
      record?.day || '',
      projectName,
      record?.title || '(无标题)',
      record?.status || '-',
      model.tier || model.model || '-',
      `files:${Array.isArray(record?.files) ? record.files.length : 0} commits:${Array.isArray(record?.commits) ? record.commits.length : 0}`,
      summary,
    ].join(' | ');
    const openItems = Array.isArray(record?.openItems) ? record.openItems : [];
    return openItems.length
      ? `${head} | open:${openItems.map((item) => clip(String(item), 200)).join('；')}`
      : head;
  }

  const definitions = [
    tool(
      'session_list',
      '列出会话。默认列出全部工作会话（OneFish 主会话可以管理所有 worker，不只自己派出的）；scope=all 只读列出全部普通会话（不含 subagent），只返回元数据，不读正文。',
      {
        scope: { type: 'string', description: "work（默认）或 all" },
        limit: { type: 'number', description: '最多返回几条，默认 10，最大 50' },
      },
      [],
      async (args, exec) => {
        requireMainCaller(exec);
        const limit = Math.max(1, Math.min(50, Number(args.limit) || 10));
        const scope = String(args.scope || 'work');
        if (scope === 'all') {
          const sc = controller();
          if (!sc || typeof sc.list !== 'function') throw new Error('会话列表不可用');
          const page = await sc.list({}, AbortSignal.timeout(15000));
          const rows = (Array.isArray(page?.items) ? page.items : [])
            .filter((row) => row?.origin !== 'subagent')
            .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
            .slice(0, limit);
          if (!rows.length) return '（没有会话）';
          return rows.map((row) => [
            row.sessionId,
            row.projections?.values?.title || '(无标题)',
            row.cwd || '',
            row.running ? '运行中' : '空闲',
            row.updatedAt ? new Date(row.updatedAt).toLocaleString() : '',
          ].filter(Boolean).join(' | ')).join('\n');
        }
        const state = readState();
        const rows = state.items
          .slice()
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .slice(0, limit);
        if (!rows.length) return '（还没有工作会话）';
        return rows.map((item) => `- ${sessionRow(item)}`).join('\n');
      },
    ),
    tool(
      'work_start',
      '把任务交给一个新的工作会话执行。工作会话看不到当前对话，task 必须写清工作目录、目标、验收标准。完成后会自动通知你。',
      {
        task: { type: 'string', description: '任务说明：目录、要做的事、验收标准（最多 8000 字）' },
        cwd: { type: 'string', description: '工作目录绝对路径；省略用 config.work.defaultCwd' },
        title: { type: 'string', description: '会话标题；省略从任务首行提取' },
        model: { type: 'string', description: '模型档位名：quick=弱模型低思考、deep=强模型高思考（或用 config.work.models 里配的任意档名）；也可直接填精确模型 id，但那时必须同时给 provider。不填则跟随全局默认' },
        provider: { type: 'string', description: '精确模型 id 的 provider（如 opencode-go）；填档位名时用它覆盖档位里的 provider' },
        reasoningEffort: { type: 'string', description: '覆盖档位里的思考档位（如 low / high / max；这些模型没有 off）' },
      },
      ['task'],
      async (args, exec) => {
        if (!workflowEnabled) throw new Error('工作会话未启用（config.work.enabled=false）');
        const owner = requireMainCaller(exec);
        const task = String(args.task || '').trim();
        if (!task) throw new Error('task 不能为空');
        if (task.length > MAX_TASK_CHARS) throw new Error(`task 不能超过 ${MAX_TASK_CHARS} 字`);
        const sc = controller();
        if (!sc || typeof sc.create !== 'function') throw new Error('DSH 会话控制器不可用');

        const callId = String(exec.callId || '').trim();
        const existing = callId
          ? readState().items.find((item) => item.callId === callId && item.ownerSessionId === owner)
          : null;
        if (existing) return `工作会话已存在：${existing.id}\n标题：${existing.title}`;

        // 模型参数先解析、先校验：非法请求不能留下半个会话，连目录都不该建。
        const providers = await modelProviders();
        const modelRequest = resolveModelRequest(args, {
          tiers: workModelTiers(),
          fallback: String(work.defaultModel || ''),
          providers: providers || [],
        });
        if (modelRequest && providers) {
          await assertModelAvailable(modelRequest, providers);
        } else if (modelRequest) {
          logger(`工作会话模型未校验：ctx.llm 不可用（${modelRequest.provider}/${modelRequest.model}）`);
        }

        const cwd = resolveCwd(args.cwd);
        fs.mkdirSync(cwd, { recursive: true });
        // best-effort 记下开工前的 HEAD：失败/非 git 存空串，绝不阻断建会话。
        let headBefore = '';
        try {
          headBefore = String(await headProbe(cwd) || '').trim().slice(0, 64);
        } catch (error) {
          logger(`工作会话 headBefore 探测失败 ${cwd}：${error?.message ?? error}`);
        }
        // 剥离调用方可能自带的 Work · 前缀，再统一加一个，保证标题只有一个前缀
        const rawTitle = oneLine(args.title || deriveTitle(task), 40);
        const title = `Work · ${rawTitle.replace(/^(?:Work\s*·\s*)+/i, '').trim() || '未命名任务'}`;

        const reservationId = `pending-${randomUUID()}`;
        await mutate((state) => {
          if (activeCount(state) >= (Number(work.maxActive) || 2)) {
            throw new Error(`同时进行的工作会话已达上限（${work.maxActive || 2}），先 work_stop 或等它完成`);
          }
          state.items.push({
            id: reservationId,
            ownerSessionId: owner,
            callId,
            title,
            cwd,
            headBefore,
            workspaceId: '',
            preset: String(work.preset || 'onefish-work'),
            provider: '',
            model: '',
            reasoningEffort: '',
            tier: '',
            task: task.slice(0, 500),
            createdAt: now(),
            updatedAt: now(),
            status: 'starting',
            lastTurn: 0,
            lastNotifiedTurn: 0,
            lastNotifiedAt: 0,
            lastAssistant: '',
            lastError: '',
            pendingNotice: '',
            archivedAt: 0,
          });
        });

        try {
          const workspace = await ensureWorkspace(cwd);
          const workspaceId = String(workspace?.id || workspace?.workspaceId || '');
          const created = await sc.create({
            agentPreset: String(work.preset || 'onefish-work'),
            ...(workspaceId ? { workspaceId } : { cwd }),
          });
          const sessionId = String(created?.sessionId || '').trim();
          if (!sessionId) throw new Error('DSH 建会话没有返回 sessionId');

          if (typeof sc.rename === 'function') {
            try { await sc.rename({ sessionId, title }); } catch (error) {
              logger(`工作会话重命名失败 ${sessionId}：${error?.message ?? error}`);
            }
          }

          // 模型在第一步之前生效。只用 agent.model.select()：
          // sessionController.selectModel 会把选择写进 profile 的 agent-default-model（全局副作用），所以不用它。
          // 失败不许让任务失败：记录 + 回填到返回值，任务照常 prompt。
          let appliedModel = null;
          let modelError = '';
          if (modelRequest) {
            try {
              const agent = agents()?.get?.(sessionId);
              if (!agent || typeof agent.model?.select !== 'function') throw new Error('agent.model.select 不可用');
              agent.model.select({
                provider: modelRequest.provider,
                model: modelRequest.model,
                ...(modelRequest.reasoningEffort ? { reasoningEffort: modelRequest.reasoningEffort } : {}),
              });
              appliedModel = modelRequest;
            } catch (error) {
              modelError = String(error?.message ?? error);
              logger(`工作会话模型未生效 ${sessionId}：${modelError}`);
            }
          }

          if (typeof sc.prompt !== 'function') throw new Error('DSH 会话控制器不支持 prompt');
          await sc.prompt({
            sessionId,
            requestId: randomUUID(),
            mode: 'queue',
            content: [{ type: 'text', text: task }],
          }, abortFor(exec.signal, 120_000));

          await mutate((state) => {
            const item = state.items.find((row) => row.id === reservationId);
            if (!item) return;
            item.id = sessionId;
            item.workspaceId = workspaceId;
            item.status = 'running';
            item.provider = appliedModel?.provider || '';
            item.model = appliedModel?.model || '';
            item.reasoningEffort = appliedModel?.reasoningEffort || '';
            item.tier = appliedModel?.tier || '';
            item.updatedAt = now();
          });
          logger(`工作会话已创建：${sessionId} @ ${cwd}`);
          const modelNote = appliedModel
            ? `模型：${modelLabel(appliedModel)}${appliedModel.tier ? `（档位 ${appliedModel.tier}）` : ''}`
            : modelRequest
              ? `模型：未生效（${modelError}），本次用默认`
              : '模型：默认';
          return [
            '已创建工作会话',
            `会话：${sessionId}`,
            `标题：${title}`,
            `目录：${cwd}`,
            modelNote,
            '状态：运行中；完成后会自动通知你',
          ].join('\n');
        } catch (error) {
          await mutate((state) => {
            const index = state.items.findIndex((row) => row.id === reservationId);
            if (index >= 0) state.items.splice(index, 1);
          });
          throw error;
        }
      },
    ),
    tool(
      'work_send',
      '给一个工作会话追加消息（排队投递，不会打断正在跑的 turn）。OneFish 主会话可以管理所有工作会话。',
      {
        sessionId: { type: 'string', description: '工作会话 id' },
        message: { type: 'string', description: '追加的要求或补充信息（最多 8000 字）' },
      },
      ['sessionId', 'message'],
      async (args, exec) => {
        requireMainCaller(exec);
        const sessionId = String(args.sessionId || '').trim();
        const message = String(args.message || '').trim();
        if (!message) throw new Error('message 不能为空');
        if (message.length > MAX_MESSAGE_CHARS) throw new Error(`message 不能超过 ${MAX_MESSAGE_CHARS} 字`);
        const state = readState();
        managedItem(state, sessionId);
        const sc = controller();
        if (!sc || typeof sc.prompt !== 'function') throw new Error('DSH 会话控制器不可用');
        await sc.prompt({
          sessionId,
          requestId: randomUUID(),
          mode: 'queue',
          content: [{ type: 'text', text: message }],
        }, abortFor(exec.signal, 120_000));
        await mutate((draft) => {
          const item = draft.items.find((row) => row.id === sessionId);
          if (!item) return;
          item.status = 'running';
          item.updatedAt = now();
          item.pendingNotice = '';
        });
        return `已投递到 ${sessionId}`;
      },
    ),
    tool(
      'work_status',
      '查看工作会话状态；省略 sessionId 时列出全部工作会话（OneFish 主会话可以管理所有 worker）。waitMs>0 时最多等待这么久（上限见配置）。',
      {
        sessionId: { type: 'string', description: '工作会话 id；省略则列出全部' },
        waitMs: { type: 'number', description: '最多等待毫秒数，默认 0' },
      },
      [],
      async (args, exec) => {
        requireMainCaller(exec);
        const sessionId = String(args.sessionId || '').trim();
        const state = readState();
        if (!sessionId) {
          const rows = state.items.slice().sort((a, b) => b.updatedAt - a.updatedAt);
          if (!rows.length) return '（还没有工作会话）';
          return rows.map((item) => `- ${sessionRow(item)}${item.pendingNotice ? ' | 有未读通知' : ''}`).join('\n');
        }
        const item = managedItem(state, sessionId);
        const sc = controller();
        let running = ACTIVE_STATUSES.has(item.status);
        let live = '';
        try {
          if (sc && typeof sc.state === 'function') {
            const current = await sc.state({ sessionId }, AbortSignal.timeout(10000));
            running = Boolean(current?.running);
          }
        } catch (error) {
          live = String(error?.message ?? error);
        }

        const waitMs = Math.max(0, Math.min(Number(work.waitMaxMs) || 90000, Number(args.waitMs) || 0));
        let waitReason = '';
        let text = item.lastAssistant;
        if (waitMs > 0 && sc && typeof sc.wait === 'function') {
          try {
            const waited = await sc.wait({
              sessionId,
              timeoutMs: waitMs,
              maxMessages: 20,
            }, abortFor(exec.signal, waitMs + 5000));
            waitReason = String(waited?.reason || '');
            const rows = parseMessages(waited?.output?.records).filter((row) => row.role === '助手');
            if (rows.length) text = rows[rows.length - 1].text;
            running = Boolean(waited?.state?.running);
          } catch (error) {
            waitReason = `wait-failed: ${String(error?.message ?? error)}`;
          }
        }

        const notice = item.pendingNotice;
        if (notice) {
          await mutate((draft) => {
            const row = draft.items.find((entry) => entry.id === sessionId);
            if (row) row.pendingNotice = '';
          });
        }
        return [
          `会话：${item.id}`,
          `标题：${item.title}`,
          `目录：${item.cwd}`,
          `状态：${running ? '运行中' : statusLabel(item.status)}`,
          `模型：${modelLabel(item)}`,
          `最近输出：${clip(text || '（还没有输出）', Number(work.resultMaxChars) || 1200)}`,
          waitReason ? `等待：${waitReason}` : '',
          live ? `状态读取失败：${live}` : '',
          notice ? `\n${notice}` : '',
        ].filter(Boolean).join('\n');
      },
    ),
    tool(
      'work_read',
      '分页读工作会话的正文消息（过滤注入内容和工具噪声）。单次最多 maxChars 字，末尾给出 totalChars 和 nextOffset；下一次用 nextOffset 继续，nextOffset 为 null 表示已读到末尾。只能读自己派出的会话。',
      {
        sessionId: { type: 'string', description: '工作会话 id' },
        limit: { type: 'number', description: '读最近几条消息，默认 6，最大 40；分页时各页保持一致' },
        maxChars: { type: 'number', description: '本次返回正文的字数上限，默认 4000，最大 32000' },
        offset: { type: 'number', description: '字符偏移，默认 0；从上次返回的 nextOffset 接着读' },
      },
      ['sessionId'],
      async (args, exec) => {
        requireMainCaller(exec);
        const sessionId = String(args.sessionId || '').trim();
        managedItem(readState(), sessionId);
        const limit = Math.max(1, Math.min(40, Number(args.limit) || 6));
        const maxChars = Math.max(500, Math.min(32000, Number(args.maxChars) || 4000));
        const offset = Math.max(0, Math.trunc(Number(args.offset) || 0));
        const sc = controller();
        if (!sc || typeof sc.events !== 'function') throw new Error('DSH 会话历史不可用');
        const page = await sc.events({
          address: { kind: 'session', sessionId },
          maxMessages: 120,
        }, abortFor(exec.signal, 20000));
        const rows = parseMessages(page?.records).slice(-limit);
        if (!rows.length) return '（没有可读的正文；可能还在运行）';
        const full = rows.map((row) => `[${row.role}] ${row.text}`).join('\n\n');
        const totalChars = full.length;
        const start = Math.min(offset, totalChars);
        const end = Math.min(totalChars, start + maxChars);
        const nextOffset = end < totalChars ? end : null;
        const footer = [
          '[work_read 分页]',
          `totalChars: ${totalChars}`,
          `nextOffset: ${nextOffset === null ? 'null' : nextOffset}`,
        ].join('\n');
        const body = full.slice(start, end);
        return body ? `${body}\n\n${footer}` : footer;
      },
    ),
    tool(
      'work_stop',
      '取消工作会话当前的 turn，可选把它归档隐藏。OneFish 主会话可以管理所有工作会话。',
      {
        sessionId: { type: 'string', description: '工作会话 id' },
        archive: { type: 'boolean', description: '是否同时归档隐藏，默认 false' },
      },
      ['sessionId'],
      async (args, exec) => {
        requireMainCaller(exec);
        const sessionId = String(args.sessionId || '').trim();
        managedItem(readState(), sessionId);
        const sc = controller();
        let cancelError = '';
        if (sc && typeof sc.cancel === 'function') {
          try { await sc.cancel({ sessionId }); } catch (error) {
            cancelError = String(error?.message ?? error);
          }
        }
        let archived = false;
        if (args.archive === true && workspaceRegistry && typeof workspaceRegistry.archiveSession === 'function') {
          try {
            await workspaceRegistry.archiveSession(sessionId, { stopActivity: true });
            archived = true;
          } catch (error) {
            cancelError = cancelError || String(error?.message ?? error);
          }
        }
        await mutate((state) => {
          const item = state.items.find((row) => row.id === sessionId);
          if (!item) return;
          item.status = 'stopped';
          item.updatedAt = now();
          if (archived) item.archivedAt = now();
        });
        return [`已停止 ${sessionId}${archived ? '，并已归档' : ''}`, cancelError ? `（控制器返回：${cancelError}）` : ''].filter(Boolean).join('\n');
      },
    ),
    tool(
      'work_log',
      '检索历史工作记录（跨人格共享的 work/log 数据）。按日期/仓库/关键词/状态/标签过滤，按时间倒序返回一行一条；只读，不改任何状态，也不碰记忆。',
      {
        day: { type: 'string', description: '精确某天（YYYY-MM-DD）' },
        since: { type: 'string', description: '起始日（含）YYYY-MM-DD；与 until 组成区间' },
        until: { type: 'string', description: '结束日（含）YYYY-MM-DD' },
        repo: { type: 'string', description: '匹配 project.name 或 project.root（忽略大小写）' },
        q: { type: 'string', description: '关键词，匹配 title/task/summary/openItems/tags' },
        status: { type: 'string', description: 'done / failed / stopped' },
        tag: { type: 'string', description: '标签精确匹配（忽略大小写）' },
        limit: { type: 'number', description: '最多返回几条，默认 20，最大 100' },
        full: { type: 'boolean', description: 'true 时附 summary 全文与 openItems' },
      },
      [],
      async (args, exec) => {
        requireMainCaller(exec);
        const log = core?.workLog;
        if (!log || typeof log.read !== 'function') throw new Error('工作记录不可用');
        const rows = await log.read({
          day: args.day,
          since: args.since,
          until: args.until,
          repo: args.repo,
          q: args.q,
          status: args.status,
          tag: args.tag,
          limit: args.limit,
          full: args.full === true,
        });
        if (!Array.isArray(rows) || !rows.length) return '（没有匹配的工作记录）';
        const full = args.full === true;
        return rows.map((record) => workLogLine(record, full)).join('\n');
      },
    ),
    tool(
      'work_log_note',
      '手动补一条工作记录（source=manual），用于补记结论、遗留项或 worker 没写清的事。只写工作记录，不写人格记忆。',
      {
        sessionId: { type: 'string', description: '可选；能对上工作会话时补 project/title/task/status/model/owner' },
        text: { type: 'string', description: '记录正文（最多 1200 字）' },
        openItems: { type: 'array', items: { type: 'string' }, description: '遗留项，最多 5 条（每条 200 字）' },
        tags: { type: 'array', items: { type: 'string' }, description: '标签，最多 8 个（每个 20 字）' },
      },
      ['text'],
      async (args, exec) => {
        requireMainCaller(exec);
        const log = core?.workLog;
        if (!log || typeof log.append !== 'function') throw new Error('工作记录不可用');
        const text = String(args.text || '').trim();
        if (!text) throw new Error('text 不能为空');
        if (text.length > MAX_NOTE_CHARS) throw new Error(`text 不能超过 ${MAX_NOTE_CHARS} 字`);
        const sessionId = String(args.sessionId || '').trim();
        const item = sessionId ? findItem(sessionId) : null;
        const at = now();
        const day = workLogDay(at);
        const cwd = String(item?.cwd || '');
        const record = {
          id: `wl_${day}_manual_${randomUUID()}`,
          at,
          day,
          project: { name: cwd ? path.basename(cwd) : '', root: '', cwd },
          sessionId,
          turn: item ? Number(item.lastTurn) || 0 : 0,
          title: item?.title || '',
          task: item?.task || '',
          status: item?.status || '',
          model: item ? {
            tier: item.tier || '',
            provider: item.provider || '',
            model: item.model || '',
            reasoningEffort: item.reasoningEffort || '',
          } : {},
          ownerSessionId: item?.ownerSessionId || '',
          files: [],
          commits: [],
          summary: text,
          openItems: Array.isArray(args.openItems) ? args.openItems : [],
          tags: Array.isArray(args.tags) ? args.tags : [],
          resultPath: '',
          source: 'manual',
        };
        const appended = await log.append(record);
        return `已记录 ${day} 工作日志：${appended?.record?.id || record.id}`;
      },
    ),
  ];

  /** 8 个工作/会话工具的名字；0.3 没有 `when`，据此在 Agent scope 上做 deny。 */
  const WORK_TOOL_NAMES = definitions.map((definition) => definition.name);

  /** preset 投影优先、session header 兜底；都拿不到返回 null。 */
  function presetIdOf(agent) {
    try {
      const presets = agentPresets();
      const projected = presets && typeof presets.presetForSession === 'function'
        ? presets.presetForSession(agent?.session)
        : null;
      if (typeof projected === 'string' && projected) return projected;
    } catch (error) {
      logger(`读取工作会话 preset 失败：${error?.message ?? error}`);
    }
    const header = agent?.session?.header?.agentPreset;
    return typeof header === 'string' && header ? header : null;
  }

  /** 从工具清单里挑出要摘的 MCP 资源与三组 onefish MCP 工具。 */
  function mcpDenyNames(toolNames) {
    const names = Array.isArray(toolNames) ? toolNames : [];
    const deny = new Set();
    for (const name of names) {
      if (MCP_RESOURCE_TOOLS.has(name) || MCP_TOOL_PREFIXES.some((prefix) => name.startsWith(prefix))) deny.add(name);
    }
    return [...deny];
  }

  /**
   * 读工作会话可见工具：0.2 保留历史的无 scope `definitions()` 全局视图；0.3 用
   * `getAll(agent)` 以包含 Agent 继承工具。读不到 API 与 API 返回空清单是不同情况。
   */
  function mcpToolDenyList(tools, agent, modern, existingRead = null) {
    const read = existingRead
      || readVisibleToolNames(tools, modern ? { scope: agent } : { legacyUnscoped: true });
    if (!existingRead) {
      if (modern) {
        noteToolRead(agent, read, '工作会话');
      } else if (!read.api) {
        noteOnce(
          agent,
          'work-mcp-tools-api-unavailable',
          `WARN 工作会话 MCP 工具清单 API 不可用：agent.ctx.tools.definitions 不存在（会话 ${agent?.id || '未知会话'}）`,
        );
      } else if (read.error) {
        logger(`读取全局工具清单失败：${read.error}`);
      }
    }
    return mcpDenyNames(read.names);
  }

  function workToolDenyList(agent) {
    return WORK_TOOL_NAMES.filter((name) => !visibleFor(agent, name));
  }

  /**
   * 只把「这次新增」的名字交给 restrict（restriction 是追加语义，重发全名单只会留重复条目）；
   * 先记账再 restrict —— restrict 会同步发 tools/change，重入时算出的待摘名单已经为空。
   * restrict 抛错（名单里的名字登记表可能刚好被注销）时回滚这一批，等下一次事件重试。
   * 0.3 会把 8 个工作工具与工作会话 MCP 兜底名单合并成一次 restrict。
   */
  function applyAgentDeny(agent, tools, { workDeny = [], mcpDeny = [] } = {}) {
    const workSet = new Set(workDeny);
    const mcpSet = new Set(mcpDeny);
    const denied = deniedByAgent.get(agent);
    const pendingSet = new Set();
    const pendingWork = [];
    const pendingMcp = [];
    for (const name of [...workSet, ...mcpSet]) {
      if (!name || pendingSet.has(name) || denied?.has(name)) continue;
      pendingSet.add(name);
      if (workSet.has(name)) pendingWork.push(name);
      else pendingMcp.push(name);
    }
    if (!pendingSet.size) return false;
    const pending = [...pendingSet];
    const next = new Set(denied || []);
    for (const name of pending) next.add(name);
    deniedByAgent.set(agent, next);
    try {
      tools.restrict({ deny: pending });
    } catch (error) {
      // 不回滚会把这个 agent 永久记成「已摘」，之后就再也不会重试。
      for (const name of pending) next.delete(name);
      if (!next.size) deniedByAgent.delete(agent);
      throw error;
    }
    const id = agent?.id || '未知会话';
    if (pendingMcp.length) {
      const mcpTotal = [...next].filter((name) => mcpSet.has(name)).length;
      logger(`工作会话 MCP 工具已隔离：${id}（本次 ${pendingMcp.length} 个，累计 ${mcpTotal} 个）`);
    }
    if (pendingWork.length) {
      const workTotal = [...next].filter((name) => workSet.has(name)).length;
      logger(`工作会话工具可见性已收紧：${id}（本次工作工具 ${pendingWork.length} 个，累计 ${workTotal} 个）`);
    }
    return true;
  }

  /**
   * 按 DSH tools API 版本收紧传入 agent 的工具面：
   * - 0.2（root ctx.tools 有 definitions）：用 register(definition, { when }) 控制可见性；
   *   这里保留原 onefish-work MCP 兜底；
   * - 0.3（无 definitions，使用 getAll）：register(definition) 单参，按 visibleFor 语义在
   *   Agent scope 上 restrict；非 onefish-core 摘 8 个，主会话 workflow 关闭时只留 work_log。
   *   读取 getAll(agent) 时若只看到 run_code，显式记录 PTC 不支持；Native 默认路径支持。
   */
  function isolateWorkAgent(agent) {
    const tools = agent?.ctx?.tools;
    const modern = !hasLegacyToolsApi(ctx?.tools);
    if (!tools || typeof tools.restrict !== 'function') {
      if (modern) {
        noteOnce(
          agent,
          'work-restrict-unavailable',
          `WARN 工作会话工具面隔离 API 不可用：agent.ctx.tools.restrict 不存在（会话 ${agent?.id || '未知会话'}）`,
        );
      }
      return false;
    }
    const preset = presetIdOf(agent);

    if (!modern) {
      if (!preset) {
        logger(`工作会话 MCP 隔离跳过：无法确定 preset（${agent?.id || '未知会话'}）`);
        return false;
      }
      if (preset !== WORK_PRESET) return false;
      const mcpDeny = mcpToolDenyList(tools, agent, false);
      if (!mcpDeny.length) return false;
      return applyAgentDeny(agent, tools, { mcpDeny });
    }

    // 0.3：每个 Agent（不论 preset）都可能继承根作用域注册的 8 个工作工具。
    const read = readVisibleToolNames(tools, { scope: agent });
    noteToolRead(agent, read, '工作会话');
    if (!preset) {
      noteOnce(
        agent,
        'work-preset-unknown',
        `WARN 工作会话 preset 无法确定（会话 ${agent?.id || '未知会话'}）：8 个工作工具按非 onefish-core 摘除，MCP 兜底跳过`,
      );
    }
    const workDeny = workToolDenyList(agent);
    const mcpDeny = preset === WORK_PRESET
      ? mcpToolDenyList(tools, agent, true, read)
      : [];
    return applyAgentDeny(agent, tools, { workDeny, mcpDeny });
  }

  /**
   * 扫一遍存活 agent：0.2 只补摘 onefish-work 的 MCP；0.3 还要按 preset 收紧所有
   * agent 的 8 个工作工具可见性。单个 agent 的异常只记日志。
   *
   * 两个入口共用：插件加载时的回填（等不到 agent/created 的存量会话）和
   * tools/change（MCP 重连后新注册的工具名、以及建会话时 MCP 还没起来的情况）。
   */
  function sweepLiveAgents(reason) {
    if (sweeping) return 0;
    const registry = agents();
    if (!registry || typeof registry.list !== 'function') return 0;
    let live = [];
    try {
      live = registry.list();
    } catch (error) {
      logger(`读取存活会话失败：${error?.message ?? error}`);
      return 0;
    }
    if (!Array.isArray(live) || !live.length) return 0;
    const modern = !hasLegacyToolsApi(ctx?.tools);
    sweeping = true;
    let isolated = 0;
    try {
      for (const agent of live) {
        try {
          if (isolateWorkAgent(agent)) isolated += 1;
        } catch (error) {
          logger(`工作会话工具面隔离失败：${error?.message ?? error}`);
        }
      }
    } finally {
      sweeping = false;
    }
    if (isolated) {
      logger(modern
        ? `工作会话工具可见性补收紧：${isolated} 个会话（${reason}）`
        : `工作会话 MCP 工具补摘：${isolated} 个会话（${reason}）`);
    }
    return isolated;
  }

  /** preset 是否 onefish-core（主会话才能管理/查看工作数据）。 */
  function isMainPreset(agent) {
    try {
      const presets = agentPresets();
      if (!presets || typeof presets.presetForSession !== 'function') return false;
      return presets.presetForSession(agent?.session) === MAIN_PRESET;
    } catch {
      return false;
    }
  }

  /**
   * 工具可见性：work_log 只读历史记录，只要主会话就能看，不受 config.work.enabled 影响；
   * 其余 work_* 跟工作流开关走（enabled=false 时整组隐藏）。
   */
  function visibleFor(agent, toolName = '') {
    if (!isMainPreset(agent)) return false;
    return toolName === 'work_log' ? true : workflowEnabled;
  }

  function register() {
    const tools = ctx?.tools;
    let offAgentCreated = null;
    let offToolsChange = null;
    if (typeof ctx?.on === 'function') {
      try {
        offAgentCreated = ctx.on('agent/created', ({ agent } = {}) => {
          try {
            isolateWorkAgent(agent);
          } catch (error) {
            logger(`工作会话 MCP 隔离失败：${error?.message ?? error}`);
          }
        });
      } catch (error) {
        logger(`工作会话 MCP 隔离监听注册失败：${error?.message ?? error}`);
      }
      // 工具注册/注销/限制变化：MCP 重连后新出现的名字、以及建会话时 MCP 还没起来的情况都靠这里补。
      try {
        offToolsChange = ctx.on('tools/change', () => {
          try {
            sweepLiveAgents('工具变更');
          } catch (error) {
            logger(`工作会话 MCP 隔离失败：${error?.message ?? error}`);
          }
        });
      } catch (error) {
        logger(`工作会话 MCP 工具变更监听注册失败：${error?.message ?? error}`);
      }
    }
    // 插件加载前就活着的 onefish-work 会话不会再收到 agent/created，这里回填一次。
    // 订阅先于回填：回填期间新建的会话仍会走 agent/created，不会漏。
    try {
      sweepLiveAgents('插件加载');
    } catch (error) {
      logger(`工作会话 MCP 隔离失败：${error?.message ?? error}`);
    }
    const disposeListeners = () => {
      try { offAgentCreated?.(); } catch {}
      try { offToolsChange?.(); } catch {}
    };
    if (!tools || typeof tools.register !== 'function') {
      logger('工作会话工具未注册：ctx.tools 不可用');
      return disposeListeners;
    }
    const legacyVisibility = hasLegacyToolsApi(tools);
    const disposers = legacyVisibility
      ? definitions.map((definition) => tools.register(definition, {
        when: ({ agent }) => visibleFor(agent, definition.name),
      }))
      : definitions.map((definition) => tools.register(definition));
    logger(`工作会话工具已注册：${definitions.map((definition) => definition.name).join(', ')}（${legacyVisibility ? 'definitions/when 兼容路径' : 'getAll/restrict 0.3 路径，Native'}）`);
    return () => {
      for (const dispose of disposers) {
        try { dispose?.(); } catch {}
      }
      disposeListeners();
    };
  }

  /** 设置页模型档位下拉的数据源：DSH ctx.llm 的实时目录（不读 config 猜测）。 */
  async function modelCatalog() {
    return readModelCatalog(llm(), { logger });
  }

  return {
    register,
    handleEvent,
    definitions,
    stateFile: file,
    modelCatalog,
    // 测试入口
    _internal: { readState, writeState, visibleFor, parseMessages, resolveModelRequest, modelLabel },
  };
}
