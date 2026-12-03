#!/usr/bin/env node
/**
 * 日会话索引回归：同一天两条会话（回收后重建）、按会话更新、seal 不丢未整理条目。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSessionIndexStore } from '../lib/core/adapters/fs/session-index.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'onefish-session-index-'));
const paths = { sessionIndexFile: path.join(temp, 'state', 'session-index.json') };

try {
  const index = createSessionIndexStore({ paths });

  index.setActive({ day: '2026-12-03', sessionId: 's1', status: 'active' });
  index.sealActive({ status: 'retired' });
  index.setActive({ day: '2026-12-03', sessionId: 's2', status: 'active' });
  index.sealActive({ status: 'pending' });

  let state = index.read();
  assert.deepEqual(state.recent.map((row) => row.sessionId).sort(), ['s1', 's2'], '同一天两条都要保留');
  assert.equal(index.findBySession('s1').status, 'retired');
  assert.equal(index.findBySession('s2').status, 'pending');

  // 按 sessionId 精确更新，不会误伤同一天的另一条
  index.updateRecent('2026-12-03', { status: 'consolidated', consolidatedAt: 1 }, { sessionId: 's1' });
  assert.equal(index.findBySession('s1').status, 'consolidated');
  assert.equal(index.findBySession('s2').status, 'pending');

  // 已整理的同日旧条目可以清掉；未整理的必须留着
  index.setActive({ day: '2026-12-03', sessionId: 's3', status: 'active' });
  index.sealActive({ status: 'pending' });
  state = index.read();
  assert.equal(state.recent.some((row) => row.sessionId === 's1'), false, '已整理的同日旧条目可以丢');
  assert.equal(state.recent.some((row) => row.sessionId === 's2'), true, '未整理的同日旧条目不能丢');
  assert.equal(state.recent.some((row) => row.sessionId === 's3'), true);

  console.log('✅ 日会话索引测试通过');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
