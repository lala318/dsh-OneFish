/**
 * 记忆整理分身的运行时工具面兜底（Host 层）。
 *
 * preset YAML 里只挂 persona + mcp-onefish-memory；但 DSH 的 dsh-mcp-resources 会
 * 给挂 MCP 的 preset 自动注入通用资源工具（list_mcp_resources 等）。本模块在
 * agent/created 和 tools/change 时按白名单算差集，用 agent.ctx.tools.restrict
 * 只摘「白名单外」的工具，保证 onefish-memory 运行时只剩 5 个记忆工具。
 *
 * DSH 0.2 有 `tools.definitions(scope)`，DSH 0.3 移除它、改用 `tools.getAll(scope)`；
 * 本模块按运行时 API 选择，且两种 API 都拿不到时显式 WARN，不能静默当作空清单。
 * DSH 0.3 的 `restrict` 不能写保留名 `run_code`，若 `getAll(agent)` 只返回它，说明
 * 选中了 PTC 根；OneFish 仅支持 Native 根，这里显式告警并跳过 restrict。
 *
 * 额外提供 `ctx.tools.guard` 执行期兜底（0.2/0.3 都有该 API）：即使可见性 API 失效，
 * onefish-memory 调用非白名单工具也会被拒绝。PTC 属于不支持范围，显式拒绝而不是
 * 静默放宽。
 *
 * 已知边界（DSH 0.3 Web 默认 profile）：CUA 集成会给每个 Agent 以 Agent-owned
 * scope 注册 `cua_run_code`；它不属于该 Agent 从上层继承的工具，agent scope 的
 * `restrict` 摘不掉（DSH 的 own registration 保持可见）。因此默认 Web profile 下
 * `getAll(agent)` 可能看到 5 个白名单之外的这个工具；executionGuard 会在执行期
 * 拒绝它。若要从模型工具目录里彻底移除，需要宿主层调整 CUA 或给 preset 加 native
 * allow；Onefish 不为此新增 DSH 包依赖。
 *
 * 只处理 onefish-memory；onefish-core / onefish-work 原样不动。和 work-sessions.js
 * 的 onefish-work 工具/MCP 隔离互不替代，各自有重入 guard 与回滚。
 */
import { MEMORY_ORGANIZER_SERVER } from './core/application/memory-organizer.js';
import {
  readVisibleToolNames,
  isPtcRootToolList,
} from './tools-compat.js';

const MEMORY_PRESET = 'onefish-memory';

const MEMORY_TOOL_NAMES = Object.freeze([
  'persona_get',
  'memory_day_read',
  'memory_search',
  'memory_list',
  'memory_apply_ops',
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
  const noticedByAgent = new WeakMap();
  const noticedGlobal = new Set();
  let sweeping = false;

  /** 同一个 agent 的工具 API 状态/PTC/空清单提示只打一次，避免工具变更刷屏。 */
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
   * 白名单外的工具名。只传 scope 会只得到全局层，必须把发起调用的 agent
   * 作为 ScopeKey：0.2 调 definitions(agent)，0.3 调 getAll(agent)。
   *
   * 返回 [] 有四种可能：API 不可用、API 调用失败、PTC 根（不支持），或确实没有
   * 非白名单工具。前三种会留下 WARN / 明确日志，前两种不会被当作「真的没有工具」。
   */
  function nonWhitelistedTools(tools, agent) {
    const read = readVisibleToolNames(tools, { scope: agent });
    const id = agent?.id || '未知会话';
    if (!read.api) {
      noteOnce(
        agent,
        'memory-tools-api-unavailable',
        `WARN 记忆整理分身工具清单 API 不可用：definitions 与 getAll 都不存在（会话 ${id}）；不能当作「当前没有工具」`,
      );
      return [];
    }
    if (read.error) {
      logger(`WARN 读取记忆整理会话工具清单失败：${read.error}（会话 ${id}）`);
      return [];
    }
    if (isPtcRootToolList(read)) {
      noteOnce(
        agent,
        'memory-ptc-root',
        `WARN 检测到 PTC 工具根（getAll(agent) 只列 run_code；会话 ${id}）：OneFish 仅支持 Native 根，PTC 暂不支持，跳过白名单 restrict`,
      );
      return [];
    }
    if (read.names.length === 0) {
      noteOnce(
        agent,
        'memory-tools-empty',
        `记忆整理分身工具清单为空：${read.api}() API 可用，当前确实没有可见工具（会话 ${id}）`,
      );
      return [];
    }
    const deny = new Set();
    for (const name of read.names) {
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

  /**
   * 执行期兜底（独立于可见性/restrict）：对所有工具调用检查 memory agent 的工具名。
   * guard API 在 0.2/0.3 都存在；0.3 的 restrict 失败或 PTC 情况下，它仍能拒绝
   * 非白名单调用。返回 denied 理由会作为工具错误交给模型。
   */
  function executionGuard(execution) {
    const agent = execution?.agent;
    if (!agent) return undefined;
    if (presetIdOf(agent) !== MEMORY_PRESET) return undefined;
    const name = String(execution?.name || '').trim();
    if (!name || WHITELIST.has(name)) return undefined;
    const id = agent?.id || '未知会话';
    noteOnce(agent, `memory-guard-denied:${name}`, `记忆整理分身执行期 guard 拒绝：${id} 调用 ${name}`);
    return `onefish-memory 只允许记忆整理白名单工具，拒绝调用 ${name}`;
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

    // 执行期 guard 与可见性 restrict 独立；只处理 memory agent（见 executionGuard）。
    const tools = ctx?.tools;
    if (typeof tools?.guard === 'function') {
      try {
        const off = tools.guard(executionGuard);
        if (typeof off === 'function') {
          disposers.push(off);
          logger('记忆整理分身执行期 guard 已启用');
        } else {
          logger('WARN 记忆整理分身执行期 guard 注册未返回 disposer');
        }
      } catch (error) {
        logger(`WARN 记忆整理分身执行期 guard 注册失败：${error?.message ?? error}`);
      }
    } else if (tools) {
      logger('WARN 记忆整理分身执行期 guard 未启用：ctx.tools.guard 不可用');
    }

    return () => {
      for (const off of disposers.splice(0)) {
        try { off?.(); } catch {}
      }
    };
  }

  return {
    register,
    _internal: { isolateMemoryAgent, sweepLiveAgents, nonWhitelistedTools, presetIdOf, executionGuard },
  };
}
