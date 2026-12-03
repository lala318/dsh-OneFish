#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createComponentRegistry } from '../lib/core/application/components.js';

const submitted = [];
const scopeEvents = [];
const stateDirs = [];
const core = {
  session: {
    ensureToday: async () => ({ sessionId: 's1' }),
    current: () => ({ day: '2026-11-13', sessionId: 's1' }),
    status: () => ({ stats: { currentDay: '2026-11-13' } }),
  },
  persona: {
    get: () => ({ name: 'Test', text: 'persona' }),
    list: () => [],
    update: () => ({ updated: true }),
    block: () => 'persona block',
  },
  memory: {
    search: () => [],
    add: () => ({ added: true }),
    update: () => ({ updated: true }),
    remove: () => ({ removed: true }),
    list: () => [],
    blocks: () => ({ core: '', active: '' }),
  },
  bootPack: { build: () => 'boot' },
  reminders: { forComponent: (id) => ({ ownerId: id, status: () => ({ ownerId: id }) }) },
  config: { components: { demo: { x: 1, nested: { y: 2 } } } },
};
const componentStore = {
  ensure: (id) => { stateDirs.push(id); return `C:/state/${id}`; },
  dir: (id) => `C:/state/${id}`,
};

const registry = createComponentRegistry({ core, componentStore, config: core.config, version: '0.1.0' });
registry.setSubmit(async (componentId, envelope) => {
  submitted.push({ componentId, envelope });
  return { requestId: envelope.requestId, sessionId: 's1' };
});

let started = false;
const component = {
  manifest: {
    manifestVersion: 1,
    id: 'demo',
    name: 'Demo',
    version: '0.1.0',
    apiVersion: 1,
    core: '^0.1.0',
    capabilities: { channel: { inbound: true, outbound: 'auto' }, context: true },
    state: true,
  },
  async start(scope) {
    started = true;
    assert.equal(scope.id, 'demo');
    assert.deepEqual(scope.config, { x: 1, nested: { y: 2 } });
    assert.equal(scope.stateDir, 'C:/state/demo');
    assert.equal(scope.reminders, undefined, '未声明 jobs 能力时不暴露记事 API');
    // 人格/记忆只读：写接口不应存在
    assert.equal(typeof scope.persona.get, 'function');
    assert.equal(typeof scope.memory.search, 'function');
    assert.equal(scope.persona.update, undefined, '组件不能改人格');
    assert.equal(scope.memory.add, undefined, '组件不能加记忆');
    assert.equal(scope.memory.update, undefined);
    assert.equal(scope.memory.remove, undefined);
    scope.session.onOutbound((event) => scopeEvents.push(event));
    const result = await scope.session.submit({ channelKey: 'demo:test', requestId: 'r1', text: 'hi' });
    assert.equal(result.sessionId, 's1');
  },
  async stop() {},
  async health() { return { ok: true }; },
};

const handle = await registry.register(component);
assert.equal(started, true);
assert.equal(handle.id, 'demo');
assert.equal(handle.status, 'running');
assert.equal(submitted.length, 1);
assert.equal(submitted[0].componentId, 'demo');
assert.equal(registry.emitOutbound('demo', { text: 'ok' }), 1);
assert.equal(scopeEvents.length, 1);
assert.equal(registry.list().length, 1);
assert.equal(registry.health('demo').status, 'running');

// 配置是快照：组件改不到 Core 的实时配置
assert.equal(registry.get('demo').scope.config.nested.y, 2);
assert.throws(() => { registry.get('demo').scope.config.nested.y = 3; });

// 运行中重复注册要拒绝；停掉之后允许重新注册
await assert.rejects(() => registry.register(component), /already registered/);
assert.equal(await registry.stop('demo'), true);
assert.equal(registry.health('demo').status, 'stopped');
assert.equal(registry.emitOutbound('demo', { text: 'after-stop' }), 0, '停掉的组件不再收 outbound');
assert.equal(scopeEvents.length, 1);

const again = await registry.register(component);
assert.equal(again.status, 'running');
assert.equal(registry.list().length, 1, '重新注册替换原来的记录');

let scopedJobs = null;
const jobHandle = await registry.register({
  manifest: {
    manifestVersion: 1,
    id: 'job-demo',
    name: 'Job Demo',
    version: '0.1.0',
    apiVersion: 1,
    core: '^0.1.0',
    capabilities: { jobs: true },
    state: false,
  },
  async start(scope) {
    scopedJobs = scope.reminders;
    assert.equal(scope.stateDir, '', 'state:false 的组件不分配状态目录');
  },
});
assert.equal(jobHandle.status, 'running');
assert.equal(scopedJobs.status().ownerId, 'job-demo', 'jobs API 自动绑定组件所有权');
assert.equal(stateDirs.includes('job-demo'), false, 'state:false 不创建目录');
await jobHandle.stop();

console.log('✅ 组件注册表测试通过');
