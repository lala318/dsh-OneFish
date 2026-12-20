#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { registerChildComponents } from '../lib/core/adapters/dsh/component-host.js';

const calls = [];
const logs = [];
const handles = [];
const entries = [
  { id: 'bili', url: 'bili-entry', factory: 'createBiliComponent' },
  { id: 'self-reminder', url: 'reminder-entry', factory: 'createSelfReminderComponent' },
  { id: 'broken', url: 'broken-entry', factory: 'createBrokenComponent' },
  { id: 'mislabeled', url: 'mislabeled-entry', factory: 'createMislabeledComponent' },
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
  importer: async (entry) => ({
    [entry.factory]: () => ({
      manifest: { id: entry.id === 'mislabeled' ? 'someone-else' : entry.id },
    }),
  }),
  logger: (line) => logs.push(line),
});
assert.deepEqual(calls, ['bili', 'self-reminder', 'broken'], '清单 id 不一致的组件不能注册');
assert.deepEqual(result.loaded, ['bili', 'self-reminder']);
assert.equal(result.failed.length, 2);
assert.deepEqual(result.failed[0], { id: 'broken', error: 'startup failed' });
assert.equal(result.failed[1].id, 'mislabeled');
assert.match(result.failed[1].error, /清单不一致/);
assert.equal(result.handles.length, 3);
assert.ok(logs.some((line) => line.includes('子组件已注册：bili')));
assert.ok(logs.some((line) => line.includes('子组件启动失败 broken')));

const unavailable = await registerChildComponents({ core: {}, entries: [entries[0]] });
assert.equal(unavailable.loaded.length, 0);
assert.equal(unavailable.failed.length, 1);

// 插件热重载后，组件入口文件变了，但 Node ESM 缓存按 URL 命中旧模块。
// 宿主要给每次注册的组件入口 URL 加独立 query，避免沿用上一代 manifest。
const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onefish-component-host-'));
try {
  const entryFile = path.join(cacheDir, 'cache-test.mjs');
  const writeVersion = (version) => fs.writeFileSync(
    entryFile,
    `export function createCacheTestComponent() {\n  return { manifest: { id: 'cache-test', version: '${version}' } };\n}\n`,
  );
  const seenVersions = [];
  const cacheCore = {
    components: {
      async register(component) {
        seenVersions.push(component.manifest.version);
        return { id: component.manifest.id, status: 'running' };
      },
    },
  };
  const cacheEntry = {
    id: 'cache-test',
    factory: 'createCacheTestComponent',
    url: pathToFileURL(entryFile).href,
  };

  writeVersion('0.1.0');
  await registerChildComponents({ core: cacheCore, entries: [cacheEntry] });
  writeVersion('0.2.0');
  const reloaded = await registerChildComponents({ core: cacheCore, entries: [cacheEntry] });
  assert.deepEqual(seenVersions, ['0.1.0', '0.2.0'], '组件重载必须读到磁盘上的新模块');
  assert.deepEqual(reloaded.loaded, ['cache-test']);
} finally {
  fs.rmSync(cacheDir, { recursive: true, force: true });
}
console.log('✅ OneFish Core 子组件装载测试通过');
