#!/usr/bin/env node
/**
 * B2 回归：开机包【近期工作】段 + 主动记忆跳过 worklog 条目（ADR-0010 §4.2）。
 *
 *   - 最近 7 天（含昨天，昨天在最上）里有记录的天，一天一行；最多 7 行；
 *   - 整段含标题 ≤250 字，超长从最旧的行开始砍，只剩一行仍超长则截断加「…」；
 *   - 计数按 worker（sessionId）去重，同一 worker 多个 turn 只算一个、取最新 turn；
 *   - manual 记录（source=manual 或没有 sessionId）单列 `+ manual m`，不进三个桶；
 *   - 位置在【昨天】之后、【近期档案】之前；无记录不 push；不再有【昨日工作】；
 *   - 【主动记忆】不渲染 meta.worklog 条目，但它仍在 list / search / 召回里。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCore } from '../lib/core/index.js';
import {
  recentWorkSection,
  summarizeWorkDay,
  workDayLine,
} from '../lib/core/application/boot-pack.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'onefish-recent-work-'));
const AT = (day, hour) => new Date(2026, 11, day, hour, 0, 0, 0).getTime();
const WORKLOG_TEXT = 'OneFish 补了开机包近期工作段；遗留真机验证';

function workRecord(fields) {
  return {
    sessionId: 'work-session-1',
    turn: 1,
    task: '补开机包近期工作段',
    project: { name: 'OneFish', root: 'C:/repo/OneFish' },
    summary: '测试通过',
    ...fields,
  };
}

function sectionLines(text) {
  const start = text.indexOf('【近期工作】');
  if (start < 0) return [];
  const body = text.slice(start + '【近期工作】'.length).replace(/^\n/, '').split('\n\n')[0];
  return body.split('\n').filter(Boolean);
}

try {
  const core = createCore({
    home: temp,
    repoRoot: path.resolve(import.meta.dirname, '../..'),
    config: { autoConsolidate: false, consolidateOnBootstrap: false, rolloverHour: 4 },
  });

  // 普通主动记忆 + 一条 worklog 系统条目（模拟日终写入的结果；系统条目走可信写入）。
  await core.memory.add({
    text: '偏好：先给结论再补理由', tier: 'active', kind: 'preference', importance: 4,
    halfLifeDays: 30, topicCategory: 'preference', topic: '回答方式',
    sourceRefs: [{ day: '2026-12-05', kind: 'manual' }],
  });
  await core.memory.add({
    id: 'worklog:2026-12-05',
    text: WORKLOG_TEXT,
    tier: 'active',
    kind: 'fact',
    importance: 3,
    tags: ['work', 'worklog'],
    sourceDays: ['2026-12-05'],
    sourceRefs: [{ day: '2026-12-05', kind: 'worklog' }],
    meta: { worklog: true, day: '2026-12-05', source: 'work-log' },
    by: 'agent',
  }, { system: true, actor: 'system' });

  // 近期档案：造 12-01 一天，让【近期档案】段出现（也证明日期范围可重叠）。
  core.archive.consolidateDay({
    day: '2026-12-01',
    sessionId: 'session-1201',
    records: [
      { event: { type: 'user/message', seq: 1, at: AT(1, 12), data: { role: 'user', content: [{ type: 'text', text: '十二月初的一句话。' }] } } },
    ],
  });
  // 昨天的日常摘要：用于验证【近期工作】排在【昨天】之后。
  core.archive.writeSummary('2026-12-05', { text: '- 主人昨天聊了天', sourceHash: 'daily-hash' });
  // 工作摘要全文：开机包不应读它（只读 jsonl 明细）。
  core.workLog.writeSummary('2026-12-05', { text: '- 工作摘要全文独有串 WORKSUM_XYZ', sourceHash: 'work-hash' });

  // 12-05：3 个不同 worker + 2 条 manual（manual 更晚，但「最后」仍取最新 worker）。
  await core.workLog.append(workRecord({
    day: '2026-12-05', at: AT(5, 10), sessionId: 'work-session-a', title: 'Work · 补开机包', status: 'done',
  }));
  await core.workLog.append(workRecord({
    day: '2026-12-05', at: AT(5, 11), sessionId: 'work-session-b', title: 'Work · 补测试', status: 'failed', turn: 2,
  }));
  await core.workLog.append(workRecord({
    day: '2026-12-05', at: AT(5, 12), sessionId: 'work-session-c', title: 'Work · 收尾', status: 'stopped', turn: 3,
  }));
  await core.workLog.append(workRecord({
    day: '2026-12-05', at: AT(5, 13), sessionId: 'work-session-manual', turn: 1,
    title: 'Work · 手动补记', status: 'done', source: 'manual',
  }));
  await core.workLog.append(workRecord({
    day: '2026-12-05', at: AT(5, 14), sessionId: '', turn: 2,
    title: 'Work · 无会话补记', status: 'failed', source: 'manual',
  }));

  // 12-04：同一个 worker 三个 turn，只算 1 个，状态/标题取最新 turn。
  const MULTI = 'work-session-multi';
  await core.workLog.append(workRecord({
    day: '2026-12-04', at: AT(4, 9), sessionId: MULTI, turn: 1, title: 'Work · 第一轮', status: 'done',
  }));
  await core.workLog.append(workRecord({
    day: '2026-12-04', at: AT(4, 10), sessionId: MULTI, turn: 2, title: 'Work · 第二轮', status: 'failed',
  }));
  await core.workLog.append(workRecord({
    day: '2026-12-04', at: AT(4, 11), sessionId: MULTI, turn: 3, title: 'Work · 第三轮', status: 'stopped',
  }));

  // 12-03 有记录；12-02 无记录；12-01 / 11-30 / 11-29 在 7 天窗口内。
  await core.workLog.append(workRecord({
    day: '2026-12-03', at: AT(3, 12), sessionId: 'work-session-1203', title: 'Work · 短', status: 'done',
  }));
  await core.workLog.append(workRecord({
    day: '2026-12-01', at: AT(1, 12), sessionId: 'work-session-1201', title: 'Work · 十二月一', status: 'failed',
  }));
  await core.workLog.append(workRecord({
    day: '2026-11-30', at: new Date(2026, 10, 30, 12).getTime(), sessionId: 'work-session-1130', title: 'Work · 三十', status: 'done',
  }));
  await core.workLog.append(workRecord({
    day: '2026-11-29', at: new Date(2026, 10, 29, 12).getTime(), sessionId: 'work-session-1129', title: 'Work · 二九', status: 'done',
  }));

  const text = core.bootPack.build({ day: '2026-12-06' });
  const lines = text.split('\n');
  assert.equal(lines.some((line) => line.startsWith('【昨日工作】')), false, '不再输出【昨日工作】');
  const sectionIndex = lines.findIndex((line) => line === '【近期工作】');
  assert.ok(sectionIndex >= 0, '有记录时应有【近期工作】段');
  const workLines = sectionLines(text);
  assert.ok(workLines.length >= 1 && workLines.length <= 7, `最多 7 行（实际 ${workLines.length}）`);
  assert.equal(
    workLines[0],
    '12-05 · 3 个 worker（done 1 / failed 1 / stopped 1，+ manual 2）· 最后：Work · 收尾',
    '昨天在最上；不同 sessionId 分别计；manual 单列；标题取最新 worker',
  );
  assert.equal(
    workLines[1],
    '12-04 · 1 个 worker（done 0 / failed 0 / stopped 1）· 最后：Work · 第三轮',
    '同一 worker 多 turn 只计 1 个，状态与标题取最新 turn',
  );
  assert.match(workLines[2], /^12-03 · 1 个 worker（done 1 \/ failed 0 \/ stopped 0）· 最后：Work · 短$/);
  assert.equal(workLines.some((line) => line.startsWith('12-02')), false, '无记录的天不占行');
  assert.equal(workLines.some((line) => line.startsWith('12-01')), false, '超 250 字时从最旧的行开始砍');
  assert.equal(workLines.some((line) => line.startsWith('11-30')), false);
  assert.equal(workLines.some((line) => line.startsWith('11-29')), false);
  const sectionText = text.slice(text.indexOf('【近期工作】'), text.indexOf('【近期工作】') + 250);
  assert.ok(sectionText.length > 0);
  assert.ok(
    text.slice(text.indexOf('【近期工作】')).split('\n\n')[0].length <= 250,
    '整段含标题 ≤250 字',
  );
  assert.ok(text.indexOf('【昨天 2026-12-05】') < text.indexOf('【近期工作】'), '应排在【昨天】之后');
  assert.ok(text.indexOf('【近期工作】') < text.indexOf('【近期档案】'), '应排在【近期档案】之前');
  assert.doesNotMatch(text, /WORKSUM_XYZ/, '开机包不读工作摘要全文');
  assert.equal(lines.filter((line) => line === '【近期工作】').length, 1, '恰好一段');

  // 【长期记忆】跳过 worklog 条目，普通条目照常。
  assert.match(text, /【长期记忆】\n/);
  assert.match(text, /偏好：先给结论再补理由/);
  assert.doesNotMatch(text, /补了开机包近期工作段/);
  const memoryBlock = core.memory.blocks().memory;
  assert.match(memoryBlock, /偏好：先给结论再补理由/);
  assert.doesNotMatch(memoryBlock, /补了开机包近期工作段/);

  // 只跳过渲染，不改读取 / 检索：list、search、每轮召回候选都还有它。
  const entry = core.memory.list({ tier: 'active', limit: 100 }).find((row) => row.id === 'worklog:2026-12-05');
  assert.ok(entry, 'memory_list 仍应看到 worklog 条目');
  assert.deepEqual(entry.meta, { worklog: true, day: '2026-12-05', source: 'work-log' });
  const hits = await core.memory.search('真机验证', { k: 5 });
  assert.ok(hits.some((hit) => hit.id === 'worklog:2026-12-05'), 'memory_search 仍应命中 worklog 条目');
  assert.ok(core.memory.recallCandidates().some((row) => row.id === 'worklog:2026-12-05'), '每轮召回候选仍有它');

  // 最近 7 天没有工作记录：不 push 任何块，不多空行、不多标题。
  const quiet = core.bootPack.build({ day: '2027-01-10' });
  assert.doesNotMatch(quiet, /【近期工作】/);
  assert.doesNotMatch(quiet, /\n\n\n/);

  // 7 天窗口：8 个有记录的天，段落最多取 7 行。
  const DAY0 = new Date(2026, 11, 5);
  const dayKey = (offset) => {
    const date = new Date(DAY0);
    date.setDate(date.getDate() - offset);
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  };
  const eightDays = Array.from({ length: 8 }, (_, index) => ({
    day: dayKey(index),
    records: [{ sessionId: `w${index}`, at: AT(5, 12), status: 'done', title: 'W' }],
  }));
  const capped = recentWorkSection(eightDays, { maxChars: 5000 });
  assert.equal(capped.split('\n').length - 1, 7, '最多 7 行');
  assert.match(capped.split('\n')[1], /^12-05 · /, '继续以昨天在最上');

  // 只剩一行仍超长：对那一行截断加「…」。
  const single = recentWorkSection([{
    day: '2026-12-05',
    records: [{ sessionId: 's', at: 1, status: 'done', title: '标题' }],
  }], { maxChars: 40 });
  assert.ok(single.length <= 40, `单行截断后仍 ≤40（实际 ${single.length}）`);
  assert.ok(single.endsWith('…'), '单行超长要加「…」');

  // 纯函数：计数、manual、空记录、标题截 60。
  const summary = summarizeWorkDay([
    { sessionId: 'a', at: 1, status: 'done', title: 'A' },
    { sessionId: 'a', at: 2, status: 'failed', title: 'A2' },
    { sessionId: 'b', at: 3, status: 'stopped', title: 'B' },
    { sessionId: '', at: 4, status: 'failed', source: 'manual', title: 'M' },
    { sessionId: 'c', at: 5, status: 'done', source: 'manual', title: 'M2' },
  ]);
  assert.deepEqual(
    { workers: summary.workers, done: summary.done, failed: summary.failed, stopped: summary.stopped, manual: summary.manual },
    { workers: 2, done: 0, failed: 1, stopped: 1, manual: 2 },
  );
  assert.equal(workDayLine('2026-12-05', []), '');
  assert.equal(
    workDayLine('2026-12-05', [{ sessionId: '', at: 1, status: 'failed', source: 'manual', title: 'M' }]),
    '12-05 · 0 个 worker（done 0 / failed 0 / stopped 0，+ manual 1）· 最后：M',
  );
  const longTitle = workDayLine('2026-12-05', [{
    sessionId: 's', at: 1, status: 'done', title: '标题'.repeat(40),
  }]);
  const titlePart = longTitle.slice(longTitle.indexOf('最后：') + '最后：'.length);
  assert.equal(titlePart.length, 60, '标题截 60 字');

  console.log('✅ 开机包近期工作段 + 主动记忆跳过测试通过');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
