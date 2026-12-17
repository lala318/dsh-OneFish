#!/usr/bin/env node
/**
 * 记忆整理分身运行时工具面兜底：
 *   - onefish-memory 只保留白名单 8 个 mcp__onefish-memory__ 工具；
 *   - 通用资源工具 / 其它工具全部摘掉，白名单不误伤；
 *   - tools/change 增量补摘、重入 guard、restrict 失败回滚；
 *   - 插件加载时补摘存量记忆会话；
 *   - onefish-core / onefish-work / standard 不受影响。
 */
import assert from 'node:assert/strict';
import {
  MEMORY_TOOL_WHITELIST,
  createMemoryToolGuard,
} from '../lib/memory-tool-guard.js';

const RESOURCE_TOOLS = [
  'list_mcp_resources',
  'list_mcp_resource_templates',
  'read_mcp_resource',
];
const ALLOWED = [...MEMORY_TOOL_WHITELIST].sort();
const EXTRA_TOOLS = [
  ...RESOURCE_TOOLS,
  'read',
  'pwsh',
  'todo',
  'mcp__onefish-core__memory_search',
  'mcp__onefish-bili__bili_status',
  'mcp__onefish-self-reminder__self_reminder_add',
  'mcp__other-server__tool',
];

const presets = { presetForSession: (session) => session?.preset || '' };

/** 假 agent：session.preset 模拟 DSH 的 preset 投影，header.agentPreset 模拟兜底。 */
function makeAgent(id, preset, names, {
  throwOnRestrict = false,
  headerPreset = preset,
  onRestrict = null,
} = {}) {
  const calls = [];
  const definitionScopes = [];
  const shouldThrow = () => (typeof throwOnRestrict === 'function' ? throwOnRestrict() : throwOnRestrict);
  const tools = {
    calls,
    names,
    definitionScopes,
    // DSH 真实语义：省略 scope 是全局视图，看不到 preset 作用域的工具。
    definitions: (scope) => {
      definitionScopes.push(scope);
      return scope === undefined ? [] : names.map((name) => ({ name }));
    },
    restrict(filter) {
      calls.push(filter);
      onRestrict?.(filter);
      if (shouldThrow()) throw new Error('restrict boom');
      return () => {};
    },
  };
  const header = headerPreset === undefined ? {} : { agentPreset: headerPreset };
  return {
    agent: { id, session: { ...(preset ? { preset } : {}), header }, ctx: { tools } },
    tools,
  };
}

/** 独立 harness：自己的 ctx / 监听表 / 存活 agent 列表。 */
function createHarness({ live = [] } = {}) {
  const handlers = new Map();
  const liveAgents = [...live];
  const harnessLogs = [];
  const harnessCtx = {
    tools: { register: () => () => {} },
    on(event, handler) {
      handlers.set(event, handler);
      return () => { if (handlers.get(event) === handler) handlers.delete(event); };
    },
    get(name) {
      if (name === 'agents') return { list: () => liveAgents, get: () => null };
      if (name === 'agentPresets') return presets;
      return undefined;
    },
  };
  const guard = createMemoryToolGuard({
    ctx: harnessCtx,
    logger: (line) => harnessLogs.push(String(line)),
  });
  return {
    handlers,
    liveAgents,
    logs: harnessLogs,
    register: () => guard.register(),
    agentCreated: (agent) => handlers.get('agent/created')({ agent }),
    toolsChange: () => handlers.get('tools/change')(),
  };
}

// 白名单本身：正好 8 个，且都带 onefish-memory 的 MCP 前缀。
  assert.equal(MEMORY_TOOL_WHITELIST.length, 8);
  assert.deepEqual([...MEMORY_TOOL_WHITELIST].sort(), [
    'mcp__onefish-memory__memory_add',
    'mcp__onefish-memory__memory_day_read',
    'mcp__onefish-memory__memory_delete',
    'mcp__onefish-memory__memory_list',
    'mcp__onefish-memory__memory_search',
    'mcp__onefish-memory__memory_supersede',
    'mcp__onefish-memory__memory_update',
    'mcp__onefish-memory__persona_get',
  ]);
  assert.ok(MEMORY_TOOL_WHITELIST.every((name) => name.startsWith('mcp__onefish-memory__')));

  // agent/created：memory agent 只剩白名单 8 个（至少三个通用资源工具必摘）。
  {
    const harness = createHarness({ live: [] });
    harness.register();
    const names = [...ALLOWED, ...EXTRA_TOOLS];
    const agent = makeAgent('agent-memory-1', 'onefish-memory', names);
    harness.liveAgents.push(agent.agent);
    harness.agentCreated(agent.agent);

    assert.equal(agent.tools.calls.length, 1, '记忆整理会话应被 restrict 一次');
    assert.ok(agent.tools.definitionScopes.length > 0, '必须按 agent scope 读取可见工具');
    assert.ok(
      agent.tools.definitionScopes.every((scope) => scope === agent.agent),
      'definitions(scope) 必须传入发起调用的 agent（DSH ScopeKey）',
    );
    const deny = agent.tools.calls[0].deny;
    const expectedDeny = EXTRA_TOOLS.slice().sort();
    assert.deepEqual(deny.slice().sort(), expectedDeny, '只摘白名单外的工具');
    for (const allowed of ALLOWED) assert.ok(!deny.includes(allowed), `白名单工具不能被摘：${allowed}`);
    for (const resource of RESOURCE_TOOLS) assert.ok(deny.includes(resource), `通用资源工具必须被摘：${resource}`);
    const remaining = names.filter((name) => !deny.includes(name)).sort();
    assert.deepEqual(remaining, ALLOWED, '运行时只剩白名单 8 个工具');
    assert.ok(harness.logs.some((line) => line.includes('记忆整理分身工具面已收紧') && line.includes('agent-memory-1')));
  }

  // onefish-core / onefish-work / standard 完全不受影响。
  {
    const harness = createHarness({ live: [] });
    harness.register();
    for (const preset of ['onefish-core', 'onefish-work', 'standard']) {
      const agent = makeAgent(`agent-${preset}`, preset, [...ALLOWED, ...EXTRA_TOOLS]);
      harness.liveAgents.push(agent.agent);
      harness.agentCreated(agent.agent);
      harness.toolsChange();
      assert.equal(agent.tools.calls.length, 0, `${preset} 不应被记忆整理工具面兜底 restrict`);
    }
  }

  // 只有白名单工具时不要画蛇添足，也不能摘到白名单。
  {
    const harness = createHarness({ live: [] });
    harness.register();
    const agent = makeAgent('agent-memory-clean', 'onefish-memory', [...ALLOWED]);
    harness.liveAgents.push(agent.agent);
    harness.agentCreated(agent.agent);
    assert.equal(agent.tools.calls.length, 0, '没有白名单外工具时不应 restrict');
  }

  // tools/change：新出现的白名单外工具增量补摘；新出现的白名单工具不摘。
  {
    const harness = createHarness({ live: [] });
    harness.register();
    const names = [...ALLOWED.slice(0, 7), ...RESOURCE_TOOLS]; // 故意缺最后一个白名单工具
    const agent = makeAgent('agent-memory-inc', 'onefish-memory', names);
    harness.liveAgents.push(agent.agent);
    harness.agentCreated(agent.agent);
    assert.equal(agent.tools.calls.length, 1);
    assert.deepEqual(agent.tools.calls[0].deny.slice().sort(), RESOURCE_TOOLS.slice().sort());

    const missingAllowed = ALLOWED[ALLOWED.length - 1];
    agent.tools.names.push('mcp__other-server__late');
    agent.tools.names.push(missingAllowed);
    harness.toolsChange();
    assert.equal(agent.tools.calls.length, 2, '新出现的白名单外工具应补摘一次');
    assert.deepEqual(agent.tools.calls[1].deny, ['mcp__other-server__late']);
    assert.ok(!agent.tools.calls[1].deny.includes(missingAllowed));

    harness.toolsChange();
    assert.equal(agent.tools.calls.length, 2, '没有新工具时不应重复 restrict');
  }

  // 重入 guard：restrict 同步触发 tools/change，不能递归/重复 restrict。
  {
    let harness = null;
    const liveAgent = makeAgent(
      'agent-memory-reentry',
      'onefish-memory',
      [...ALLOWED, ...EXTRA_TOOLS],
      { onRestrict: () => harness.toolsChange() },
    );
    harness = createHarness({ live: [liveAgent.agent] });
    harness.register(); // 插件加载回填，sweep 期间 restrict 同步触发 tools/change
    assert.equal(liveAgent.tools.calls.length, 1, '回填时同步 tools/change 不能让 restrict 重入');
    harness.toolsChange();
    assert.equal(liveAgent.tools.calls.length, 1, '已摘过的工具不再重复 restrict');

    const created = makeAgent(
      'agent-memory-reentry-created',
      'onefish-memory',
      [...ALLOWED, ...EXTRA_TOOLS],
      { onRestrict: () => harness.toolsChange() },
    );
    harness.liveAgents.push(created.agent);
    harness.agentCreated(created.agent);
    assert.equal(created.tools.calls.length, 1, 'agent/created 同步 tools/change 也不能重入');
  }

  // restrict 抛错：回滚这一批，下一次事件重试成功。
  {
    const harness = createHarness({ live: [] });
    harness.register();
    let shouldThrow = true;
    const agent = makeAgent(
      'agent-memory-rollback',
      'onefish-memory',
      [...ALLOWED, ...EXTRA_TOOLS],
      { throwOnRestrict: () => shouldThrow },
    );
    harness.liveAgents.push(agent.agent);
    assert.doesNotThrow(() => harness.agentCreated(agent.agent), 'restrict 抛错不能拖垮建会话');
    assert.equal(agent.tools.calls.length, 1);
    assert.ok(harness.logs.some((line) => line.includes('记忆整理分身工具面收紧失败')), '失败应记日志');

    shouldThrow = false;
    harness.agentCreated(agent.agent);
    assert.equal(agent.tools.calls.length, 2, '回滚后下一次事件应重试');
    assert.equal(agent.tools.calls[1].deny.length, EXTRA_TOOLS.length, '重试应重新摘掉完整差集');
  }

  // header.agentPreset 兜底；投影拿不到也能识别 memory 会话。
  {
    const harness = createHarness({ live: [] });
    harness.register();
    const agent = makeAgent(
      'agent-memory-header',
      '',
      [...ALLOWED, ...RESOURCE_TOOLS],
      { headerPreset: 'onefish-memory' },
    );
    harness.agentCreated(agent.agent);
    assert.equal(agent.tools.calls.length, 1);
    assert.deepEqual(agent.tools.calls[0].deny.slice().sort(), RESOURCE_TOOLS.slice().sort());
  }

console.log('✅ 记忆整理分身运行时工具面兜底测试通过');
