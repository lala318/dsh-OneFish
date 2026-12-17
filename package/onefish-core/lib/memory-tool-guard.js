/**
 * 记忆整理分身的运行时工具面兜底（Host 层）。
 *
 * preset YAML 里只挂 persona + mcp-onefish-memory；但 DSH 的 dsh-mcp-resources 会
 * 给挂 MCP 的 preset 自动注入通用资源工具（list_mcp_resources 等）。本模块在
 * agent/created 和 tools/change 时按白名单算差集，用 agent.ctx.tools.restrict
 * 只摘「白名单外」的工具，保证 onefish-memory 运行时只剩 8 个记忆工具。
 *
 * 只处理 onefish-memory；onefish-core / onefish-work 原样不动。和 work-sessions.js
 * 的 onefish-work MCP 隔离互不替代，各自有重入 guard 与回滚。
 */
import { MEMORY_ORGANIZER_SERVER } from './core/application/memory-organizer.js';

const MEMORY_PRESET = 'onefish-memory';

const MEMORY_TOOL_NAMES = Object.freeze([
  'persona_get',
  'memory_day_read',
  'memory_search',
  'memory_list',
  'memory_add',
  'memory_update',
  'memory_supersede',
  'memory_delete',
]);

/** 允许留在 onefish-memory 会话里的完整工具名（带 DSH 的 MCP 前缀）。 */
export const MEMORY_TOOL_WHITELIST = Object.freeze(
  MEMORY_TOOL_NAMES.map((name) => `mcp__${MEMORY_ORGANIZER_SERVER}__${name}`),
);
const WHITELIST = new Set(MEMORY_TOOL_WHITELIST);

export function createMemoryToolGuard({ ctx, logger = () => {} } = {}) {
  const agents = () => {
    try { return ctx?.get?.('agents') ?? ctx?.agents ?? null; } catch { return null; }
  };
  const agentPresets = () => {
    try { return ctx?.get?.('agentPresets') ?? ctx?.agentPresets ?? null; } catch { return null; }
  };

  const deniedByAgent = new WeakMap();
  let sweeping = false;

  /** preset 投影优先、session header 兜底；都拿不到返回 null。 */
  function presetIdOf(agent) {
    try {
      const presets = agentPresets();
      const projected = presets && typeof presets.presetForSession === 'function'
        ? presets.presetForSession(agent?.session)
        : null;
      if (typeof projected === 'string' && projected) return projected;
    } catch (error) {
      logger(`读取记忆整理会话 preset 失败：${error?.message ?? error}`);
    }
    const header = agent?.session?.header?.agentPreset;
    return typeof header === 'string' && header ? header : null;
  }

  /**
   * 白名单外的工具名；definitions 是 dsh-tools 的 public 方法。
   *
   * DSH 的 tools.definitions(scope) 省略 scope 只看全局层，看不到 preset 作用域
   * 继承下来的 MCP / 资源工具；必须显式传发起调用的 agent（它本身是 ScopeKey）。
   */
  function nonWhitelistedTools(tools, agent) {
    let definitions = [];
    try {
      definitions = typeof tools?.definitions === 'function' ? tools.definitions(agent) : [];
    } catch (error) {
      logger(`读取记忆整理会话工具清单失败：${error?.message ?? error}`);
      return [];
    }
    const deny = new Set();
    for (const definition of Array.isArray(definitions) ? definitions : []) {
      const name = String(definition?.name || '');
      if (!name) continue;
      if (!WHITELIST.has(name)) deny.add(name);
    }
    return [...deny];
  }

  /**
   * 只作用于传入的 onefish-memory agent：把白名单外的工具逐个补摘。
   *
   * restrict 是追加语义：只发本次新增的名字；先记账再 restrict，因为 restrict 会
   * 同步发 tools/change，重入时待摘名单已经为空。restrict 抛错（名字刚好注销）时
   * 回滚这一批，等下一次事件重试。调用方负责兜异常。
   */
  function isolateMemoryAgent(agent) {
    const tools = agent?.ctx?.tools;
    if (!tools || typeof tools.restrict !== 'function') return false;
    if (presetIdOf(agent) !== MEMORY_PRESET) return false;
    const deny = nonWhitelistedTools(tools, agent);
    if (!deny.length) return false;
    const denied = deniedByAgent.get(agent);
    const pending = denied ? deny.filter((name) => !denied.has(name)) : deny;
    if (!pending.length) return false;
    const next = new Set(denied || []);
    for (const name of pending) next.add(name);
    deniedByAgent.set(agent, next);
    try {
      tools.restrict({ deny: pending });
    } catch (error) {
      for (const name of pending) next.delete(name);
      if (!next.size) deniedByAgent.delete(agent);
      throw error;
    }
    logger(`记忆整理分身工具面已收紧：${agent?.id || '未知会话'}（本次摘 ${pending.length} 个，累计 ${next.size} 个）`);
    return true;
  }

  /** 扫一遍存活 agent，只处理 onefish-memory；单个 agent 的异常只记日志。 */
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
    sweeping = true;
    let isolated = 0;
    try {
      for (const agent of live) {
        try {
          if (isolateMemoryAgent(agent)) isolated += 1;
        } catch (error) {
          logger(`记忆整理分身工具面收紧失败：${error?.message ?? error}`);
        }
      }
    } finally {
      sweeping = false;
    }
    if (isolated) logger(`记忆整理分身工具面补摘：${isolated} 个会话（${reason}）`);
    return isolated;
  }

  function register() {
    const disposers = [];
    if (typeof ctx?.on === 'function') {
      try {
        const off = ctx.on('agent/created', ({ agent } = {}) => {
          try {
            isolateMemoryAgent(agent);
          } catch (error) {
            logger(`记忆整理分身工具面收紧失败：${error?.message ?? error}`);
          }
        });
        if (typeof off === 'function') disposers.push(off);
      } catch (error) {
        logger(`记忆整理分身工具面监听注册失败：${error?.message ?? error}`);
      }
      try {
        const off = ctx.on('tools/change', () => {
          try {
            sweepLiveAgents('工具变更');
          } catch (error) {
            logger(`记忆整理分身工具面收紧失败：${error?.message ?? error}`);
          }
        });
        if (typeof off === 'function') disposers.push(off);
      } catch (error) {
        logger(`记忆整理分身工具面变更监听注册失败：${error?.message ?? error}`);
      }
    }
    // 插件加载前就活着的 onefish-memory 会话不会再收到 agent/created，这里回填一次。
    // 订阅先于回填：回填期间新建的会话仍会走 agent/created，不会漏。
    try {
      sweepLiveAgents('插件加载');
    } catch (error) {
      logger(`记忆整理分身工具面收紧失败：${error?.message ?? error}`);
    }
    return () => {
      for (const off of disposers.splice(0)) {
        try { off?.(); } catch {}
      }
    };
  }

  return {
    register,
    _internal: { isolateMemoryAgent, sweepLiveAgents, nonWhitelistedTools, presetIdOf },
  };
}
