#!/usr/bin/env node
/**
 * B2 回归：开机包【昨日工作】一行 + 主动记忆跳过 worklog 条目（ADR-0010 §4.2）。
 *
 *   - 数据源只有 work/log/<yesterday>.jsonl，不读工作摘要全文；
 *   - 位置在【昨天】之后、【近期档案】之前；整行 ≤80 字，超长截断加「…」；
 *   - 昨天没有工作记录时一个块都不 push（不多行、不多空行）；
 *   - 【主动记忆】不渲染 meta.worklog 条目，但它仍在 list / search / 召回里。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCore } from '../lib/core/index.js';
import { yesterdayWorkLine } from '../lib/core/application/boot-pack.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'onefish-boot-workline-'));
const AT = (day, hour) => new Date(2026, 11, day, hour, 0, 0, 0).getTime();
const WORKLOG_TEXT = 'OneFish 补了开机包工作行；遗留真机验证';

function workRecord(fields) {
  return {
    sessionId: 'work-session-1',
    turn: 1,
    task: '补开机包工作行',
    project: { name: 'OneFish', root: 'C:/repo/OneFish' },
    summary: '测试通过',
    ...fields,
  };
}

try {
  const core = createCore({
    home: temp,
    repoRoot: path.resolve(import.meta.dirname, '../..'),
    config: { autoConsolidate: false, consolidateOnBootstrap: false, rolloverHour: 4 },
  });

  // 普通主动记忆 + 一条 worklog 系统条目（模拟日终写入的结果）。
  core.memory.add({ text: '偏好：先给结论再补理由', tier: 'active', kind: 'preference', importance: 4 });
  core.memory.add({
    id: 'worklog:2026-12-05',
    text: WORKLOG_TEXT,
    tier: 'active',
    kind: 'fact',
    importance: 3,
    tags: ['work', 'worklog'],
    sourceDays: ['2026-12-05'],
    meta: { worklog: true, day: '2026-12-05', source: 'work-log' },
    by: 'agent',
  });

  // 近期档案：造 12-01 一天，让【近期档案】段出现。
  core.archive.consolidateDay({
    day: '2026-12-01',
    sessionId: 'session-1201',
    records: [
      { event: { type: 'user/message', seq: 1, at: AT(1, 12), data: { role: 'user', content: [{ type: 'text', text: '十二月初的一句话。' }] } } },
    ],
  });
  // 昨天的日常摘要：用于验证【昨日工作】排在【昨天】之后。
  core.archive.writeSummary('2026-12-05', { text: '- 主人昨天聊了天', sourceHash: 'daily-hash' });
  // 工作摘要全文：开机包不应读它（只读 jsonl 明细）。
  core.workLog.writeSummary('2026-12-05', { text: '- 工作摘要全文独有串 WORKSUM_XYZ', sourceHash: 'work-hash' });

  await core.workLog.append(workRecord({
    day: '2026-12-05',
    at: AT(5, 10),
    title: 'Work · 补开机包',
    status: 'done',
  }));
  await core.workLog.append(workRecord({
    day: '2026-12-05',
    at: AT(5, 11),
    title: 'Work · 补测试',
    status: 'failed',
    turn: 2,
  }));
  await core.workLog.append(workRecord({
    day: '2026-12-05',
    at: AT(5, 12),
    title: 'Work · 收尾',
    status: 'stopped',
    turn: 3,
  }));

  const text = core.bootPack.build({ day: '2026-12-06' });
  const lines = text.split('\n');
  const workLineIndex = lines.findIndex((line) => line.startsWith('【昨日工作】'));
  assert.ok(workLineIndex >= 0, '有工作记录时应有【昨日工作】行');
  const workLine = lines[workLineIndex];
  assert.equal(
    workLine,
    '【昨日工作】3 个 worker（done 1 / failed 1 / stopped 1），最后：Work · 收尾',
    '格式应含 count、状态分布与最后一条标题',
  );
  assert.ok(workLine.length <= 80, '整行应 ≤80 字');
  assert.ok(text.indexOf('【昨天 2026-12-05】') < text.indexOf('【昨日工作】'), '应排在【昨天】之后');
  assert.ok(text.indexOf('【昨日工作】') < text.indexOf('【近期档案】'), '应排在【近期档案】之前');
  assert.doesNotMatch(text, /WORKSUM_XYZ/, '开机包不读工作摘要全文');
  assert.equal(lines.filter((line) => line.startsWith('【昨日工作】')).length, 1, '恰好一行');

  // 【主动记忆】跳过 worklog 条目，普通条目照常。
  assert.match(text, /【主动记忆】/);
  assert.match(text, /偏好：先给结论再补理由/);
  assert.doesNotMatch(text, /补了开机包工作行/);
  const activeBlock = core.memory.blocks().active;
  assert.match(activeBlock, /偏好：先给结论再补理由/);
  assert.doesNotMatch(activeBlock, /补了开机包工作行/);

  // 只跳过渲染，不改读取 / 检索：list、search、每轮召回候选都还有它。
  const entry = core.memory.list({ tier: 'active', limit: 100 }).find((row) => row.id === 'worklog:2026-12-05');
  assert.ok(entry, 'memory_list 仍应看到 worklog 条目');
  assert.deepEqual(entry.meta, { worklog: true, day: '2026-12-05', source: 'work-log' });
  const hits = await core.memory.search('真机验证', { k: 5 });
  assert.ok(hits.some((hit) => hit.id === 'worklog:2026-12-05'), 'memory_search 仍应命中 worklog 条目');
  assert.ok(core.memory.recallCandidates().some((row) => row.id === 'worklog:2026-12-05'), '每轮召回候选仍有它');

  // 昨天没有工作记录：不 push 任何块，不多空行、不多标题。
  const quiet = core.bootPack.build({ day: '2026-12-07' });
  assert.doesNotMatch(quiet, /【昨日工作】/);
  assert.doesNotMatch(quiet, /\n\n\n/);
  assert.doesNotMatch(quiet, /WORKSUM_XYZ/);

  // 超长标题：整行压到 ≤80 并加「…」。
  await core.workLog.append(workRecord({
    day: '2026-12-08',
    at: AT(8, 12),
    title: `Work · ${'很长的标题'.repeat(20)}`,
    status: 'done',
  }));
  const longLine = core.bootPack.build({ day: '2026-12-09' })
    .split('\n')
    .find((line) => line.startsWith('【昨日工作】'));
  assert.ok(longLine, '超长标题也应有这一行');
  assert.ok(longLine.length <= 80, `整行应 ≤80 字（实际 ${longLine.length}）`);
  assert.ok(longLine.endsWith('…'), '超长应截断加「…」');

  // 纯函数：没有记录返回空串。
  assert.equal(yesterdayWorkLine([]), '');
  assert.equal(yesterdayWorkLine([{ status: 'done', at: 1, title: 'x' }], { maxChars: 30 }).length <= 30, true);

  console.log('✅ 开机包昨日工作行 + 主动记忆跳过测试通过');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
