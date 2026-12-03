#!/usr/bin/env node
/**
 * Component Contract v1 有两份实现：Core 侧和 SDK 侧。两份必须给出同一个结论，
 * 否则组件作者本地校验通过、装进 Core 却失败。
 */
import assert from 'node:assert/strict';
import { validateComponentManifest } from '../lib/core/domain/component-manifest.js';
import { validateManifest, coreVersionSatisfies } from '../../../packages/component-sdk/src/index.js';

const base = {
  manifestVersion: 1,
  id: 'demo',
  name: 'Demo',
  version: '0.1.0',
  apiVersion: 1,
  core: '^0.1.0',
  capabilities: { channel: { inbound: true, outbound: 'auto' }, tools: false, jobs: true, context: true },
  state: false,
};

const fixtures = {
  合法清单: base,
  缺名字: { ...base, name: '   ' },
  id非法: { ...base, id: 'Demo_1' },
  manifestVersion错: { ...base, manifestVersion: 2 },
  apiVersion错: { ...base, apiVersion: 2 },
  outbound非法: { ...base, capabilities: { channel: { outbound: 'push' } } },
  没有capabilities: { ...base, capabilities: undefined },
  缺core: { ...base, core: '' },
  null输入: null,
};

function capture(fn) {
  try {
    return { ok: true, value: fn() };
  } catch (error) {
    return { ok: false, error };
  }
}

for (const [label, manifest] of Object.entries(fixtures)) {
  const coreResult = capture(() => validateComponentManifest(manifest));
  const sdkResult = capture(() => validateManifest(manifest));
  assert.equal(coreResult.ok, sdkResult.ok, `${label}：两侧结论应一致`);
  if (!coreResult.ok) continue;
  assert.equal(coreResult.value.id, sdkResult.value.id, label);
  assert.equal(coreResult.value.state, sdkResult.value.state, `${label}：state 默认值一致`);
  assert.deepEqual(coreResult.value.capabilities, sdkResult.value.capabilities, `${label}：能力归一化一致`);
}

assert.equal(coreVersionSatisfies('0.1.0', '^0.1.0'), true);
assert.equal(coreVersionSatisfies('0.1.5', '^0.1.0'), true);
assert.equal(coreVersionSatisfies('0.2.0', '^0.1.0'), false, 'caret 0.x 不能跨次版本');
assert.equal(coreVersionSatisfies('1.9.0', '^1.2.0'), true);
assert.equal(coreVersionSatisfies('2.0.0', '^1.2.0'), false);
assert.equal(coreVersionSatisfies('0.0.3', '^0.0.3'), true);
assert.equal(coreVersionSatisfies('0.0.4', '^0.0.3'), false);
assert.equal(coreVersionSatisfies('1.0.0', ''), true);

console.log('✅ 组件契约一致性测试通过');
