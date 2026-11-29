#!/usr/bin/env node
import assert from 'node:assert/strict';
import { registerChildComponents } from '../lib/core/adapters/dsh/component-host.js';

const calls = [];
const logs = [];
const handles = [];
const entries = [
  { id: 'bili', url: 'bili-entry', factory: 'createBiliComponent' },
  { id: 'self-reminder', url: 'reminder-entry', factory: 'createSelfReminderComponent' },
  { id: 'broken', url: 'broken-entry', factory: 'createBrokenComponent' },
];
const core = {
  components: {
    async register(component) {
      const id = component.manifest.id;
      calls.push(id);
      const handle = { id, status: id === 'broken' ? 'failed' : 'running', stop: async () => {} };
      handles.push(handle);
      return handle;
    },
    get(id) { return id === 'broken' ? { error: 'startup failed' } : null; },
  },
};
const result = await registerChildComponents({
  core,
  entries,
  importer: async (entry) => ({ [entry.factory]: () => ({ manifest: { id: entry.id } }) }),
  logger: (line) => logs.push(line),
});
assert.deepEqual(calls, ['bili', 'self-reminder', 'broken']);
assert.deepEqual(result.loaded, ['bili', 'self-reminder']);
assert.deepEqual(result.failed, [{ id: 'broken', error: 'startup failed' }]);
assert.equal(result.handles.length, 3);
assert.ok(logs.some((line) => line.includes('子组件已注册：bili')));
assert.ok(logs.some((line) => line.includes('子组件启动失败 broken')));

const unavailable = await registerChildComponents({ core: {}, entries: [entries[0]] });
assert.equal(unavailable.loaded.length, 0);
assert.equal(unavailable.failed.length, 1);
console.log('✅ OneFish Core 子组件装载测试通过');
