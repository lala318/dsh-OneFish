#!/usr/bin/env node
/**
 * 日终对话分域（ADR-0010 §3.0）：
 *   - 正常产出日常 / 工作两个集合，按消息 id 回指；
 *   - 缺条、多条、kind 非法、非 JSON、未知 id、重复 id 一律失败；
 *   - 超过 chunkChars 时逐块分类，再按 id 合并；
 *   - 注入提示不参与分类；没有可用消息时不调模型。
 */
import assert from 'node:assert/strict';
import {
  assignMessageIds,
  chunkEntries,
  createDayClassifier,
} from '../lib/core/application/classify.js';

function linesOf(prompt) {
  return String(prompt).split('\n')
    .map((line) => /^\[([^\]]+)\]\s*(主人|我)：(.*)$/.exec(line))
    .filter(Boolean)
    .map((match) => ({ id: match[1], role: match[2], text: match[3] }));
}

function answerFor(prompt, decide) {
  return JSON.stringify({
    messages: linesOf(prompt).map((line) => ({ id: line.id, kind: decide(line) })),
  });
}

// 1) 正常：两个集合，按 id 回指原消息
{
  const messages = [
    { seq: 101, role: 'user', text: '今天有点累，想早点睡。' },
    { seq: 102, role: 'assistant', text: '那就早点休息，别熬夜。' },
    { seq: 103, role: 'user', text: '把 OneFish 仓库的 commit abc123 跑一遍测试。' },
    { seq: 104, role: 'assistant', text: '测试通过，Work · 补分域 完成。' },
  ];
  const prompts = [];
  const classifier = createDayClassifier({
    complete: async (prompt) => {
      prompts.push(prompt);
      return answerFor(prompt, (line) => (/OneFish|commit|Work ·|测试/.test(line.text) ? 'work' : 'daily'));
    },
  });

  const result = await classifier.classify({ day: '2026-12-06', messages });
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /【待分类消息】/);
  assert.match(prompts[0], /\[101\] 主人：今天有点累/);
  assert.match(prompts[0], /\[104\] 我：测试通过/);
  assert.deepEqual(result.dailyIds, ['101', '102']);
  assert.deepEqual(result.workIds, ['103', '104']);
  assert.deepEqual(result.daily.map((m) => m.seq), [101, 102]);
  assert.deepEqual(result.work.map((m) => m.seq), [103, 104]);
  assert.deepEqual(result.messages.map((row) => row.id), ['101', '102', '103', '104']);
}

// 2) seq 缺失 / 重复时退回下标 id
{
  assert.deepEqual(
    assignMessageIds([{ role: 'user', text: 'a' }, { role: 'user', text: 'b' }]).map((row) => row.id),
    ['m1', 'm2'],
  );
  assert.deepEqual(
    assignMessageIds([{ seq: 7, text: 'a' }, { seq: 7, text: 'b' }]).map((row) => row.id),
    ['m1', 'm2'],
    'seq 重复时不能拿重复 id 去分类',
  );
}

// 3) 注入提示不参与分类；没有可用消息不调模型
{
  let calls = 0;
  const classifier = createDayClassifier({ complete: async () => { calls += 1; return '{}'; } });
  const onlyInjected = await classifier.classify({
    day: '2026-12-06',
    messages: [
      { seq: 1, role: 'user', text: '【空闲】现在是 22:00' },
      { seq: 2, role: 'user', text: '<system-reminder>x</system-reminder>' },
      { seq: 3, role: 'user', text: '【工作会话完成】Work · 某任务' },
    ],
  });
  assert.equal(calls, 0);
  assert.deepEqual(onlyInjected.daily, []);
  assert.deepEqual(onlyInjected.work, []);

  let captured = '';
  const mixed = createDayClassifier({
    complete: async (prompt) => {
      captured = prompt;
      return answerFor(prompt, () => 'daily');
    },
  });
  const result = await mixed.classify({
    day: '2026-12-06',
    messages: [
      { seq: 1, role: 'user', text: '【空闲】现在是 22:00' },
      { seq: 2, role: 'user', text: '今天想吃火锅。' },
    ],
  });
  assert.equal(calls, 0);
  assert.doesNotMatch(captured, /空闲/);
  assert.deepEqual(result.dailyIds, ['2']);
}

// 4) 严格校验：非 JSON / 缺条 / 多条 / kind 非法 / 未知 id / 重复 id
{
  const messages = [
    { seq: 1, role: 'user', text: '日常一' },
    { seq: 2, role: 'user', text: '工作二' },
  ];
  const cases = [
    ['非 JSON', async () => '今天挺日常的。', /不是合法 JSON/],
    ['缺条', async () => JSON.stringify({ messages: [{ id: '1', kind: 'daily' }] }), /条数与输入不一致/],
    ['多条', async () => JSON.stringify({
      messages: [
        { id: '1', kind: 'daily' },
        { id: '2', kind: 'work' },
        { id: '3', kind: 'work' },
      ],
    }), /条数与输入不一致/],
    ['kind 非法', async () => JSON.stringify({
      messages: [{ id: '1', kind: 'daily' }, { id: '2', kind: 'mixed' }],
    }), /非法 kind/],
    ['未知 id', async () => JSON.stringify({
      messages: [{ id: '1', kind: 'daily' }, { id: '99', kind: 'work' }],
    }), /未知消息 id/],
    ['重复 id', async () => JSON.stringify({
      messages: [{ id: '1', kind: 'daily' }, { id: '1', kind: 'work' }],
    }), /消息 id 重复/],
    ['缺 messages 数组', async () => JSON.stringify({ daily: ['1'] }), /缺少 messages/],
  ];
  for (const [label, complete, pattern] of cases) {
    const classifier = createDayClassifier({ complete });
    await assert.rejects(
      () => classifier.classify({ day: '2026-12-06', messages }),
      pattern,
      label,
    );
  }
}

// 5) 分块：每块单独分类，再按 id 合并
{
  const messages = Array.from({ length: 8 }, (_, index) => ({
    seq: index + 1,
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `${index % 2 === 0 ? '生活' : '工作'} 第 ${index + 1} 条消息，内容稍长一些。`,
  }));
  const prompts = [];
  const classifier = createDayClassifier({
    chunkChars: 60,
    complete: async (prompt) => {
      prompts.push(prompt);
      return answerFor(prompt, (line) => (line.text.startsWith('工作') ? 'work' : 'daily'));
    },
  });
  const result = await classifier.classify({ day: '2026-12-06', messages });
  assert.ok(prompts.length > 1, `应分成多块，实际 ${prompts.length}`);
  assert.equal(result.daily.length, 4);
  assert.equal(result.work.length, 4);
  assert.deepEqual(result.dailyIds, ['1', '3', '5', '7']);
  assert.deepEqual(result.workIds, ['2', '4', '6', '8']);
  const chunked = chunkEntries(assignMessageIds(messages), 60);
  assert.equal(chunked.length, prompts.length, '每个块应调用一次模型');
}

console.log('✅ 日终对话分域测试通过');
