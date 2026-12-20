#!/usr/bin/env node
/**
 * B2 回归：整理器只吃日常集合 + worklog 记忆条目（ADR-0010 §4.1 / §4.3）。
 *
 *   - 整理器收到的 events 只含分类为「日常」的消息，digest 由这些 events 重拼，
 *     工作对话、work/log/<day>.jsonl 都不进整理器；
 *   - 整理 prompt 写明工作事实归 `worklog:<day>`；校验 / 落库都拒绝改写系统条目；
 *   - 日终把工作摘要压成 ≤200 字一条 `worklog:<day>` 记忆，幂等替换；
 *   - 当天没有工作记录不写；写入失败当天 pending，下次只补这条。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCore } from '../lib/core/index.js';
import { createMemorySpace } from '../lib/core/adapters/fs/memory-space.js';
import { DAILY_HEADING, WORK_HEADING } from '../lib/core/application/day-summary.js';
import {
  buildConsolidatePrompt,
  validateConsolidateOps,
  applyConsolidateOps,
} from '../lib/core/application/memory-consolidate.js';
import {
  WORKLOG_CONCLUSIONS_MAX_CHARS,
  WORKLOG_MEMORY_MAX_CHARS,
  buildWorklogMemory,
} from '../lib/core/domain/worklog-memory.js';
import { CONCLUSION_PROMPT_MARKER } from '../lib/core/application/work-conclusions.js';

const DAY1 = '2026-12-06';
const DAY2 = '2026-12-07';
const DAY1_TIME = new Date(2026, 11, 6, 12, 0, 0, 0).getTime();
const DAY2_TIME = new Date(2026, 11, 7, 12, 0, 0, 0).getTime();
const WORK_TITLE = 'Work · 补工作记忆';
const WORK_SUMMARY = 'OneFish 补了工作摘要记忆，测试通过';
const CONCLUSIONS = ['补了工作摘要记忆', '测试统一用 npm', '工作记录已落盘'];
const tempDirs = [];

const DAILY_MESSAGES = [
  { event: { type: 'user/message', seq: 1, at: DAY1_TIME, data: { role: 'user', content: [{ type: 'text', text: '今天有点累，晚上想早点睡。' }] } } },
  { event: { type: 'assistant/message', seq: 2, at: DAY1_TIME, data: { message: { role: 'assistant', content: [{ type: 'text', text: '那就早点休息。' }] } } } },
];
const WORK_MESSAGES = [
  { event: { type: 'user/message', seq: 3, at: DAY1_TIME, data: { role: 'user', content: [{ type: 'text', text: '把 OneFish 的 commit abc123 跑一遍测试。' }] } } },
  { event: { type: 'assistant/message', seq: 4, at: DAY1_TIME, data: { message: { role: 'assistant', content: [{ type: 'text', text: '测试通过，Work · 补工作记忆 完成。' }] } } } },
];

function messageLines(prompt) {
  return String(prompt).split('\n')
    .map((line) => /^\[([^\]]+)\]\s*(主人|我)：(.*)$/.exec(line))
    .filter(Boolean)
    .map((match) => ({ id: match[1], text: match[3] }));
}

function isWorkText(text) {
  return /OneFish|abc123|Work ·|commit|测试通过/.test(String(text));
}

/** 默认假模型：分类按关键词；摘要固定两段；结论提炼返回 3 条。 */
function defaultComplete(prompt) {
  const text = String(prompt);
  if (text.includes('【待分类消息】')) {
    return JSON.stringify({
      messages: messageLines(text).map((line) => ({
        id: line.id,
        kind: isWorkText(line.text) ? 'work' : 'daily',
      })),
    });
  }
  if (text.includes(CONCLUSION_PROMPT_MARKER)) {
    return JSON.stringify({ conclusions: CONCLUSIONS });
  }
  return `${DAILY_HEADING}\n- 主人今天有点累，想早点睡\n\n${WORK_HEADING}\n- ${WORK_SUMMARY}`;
}

function createRig({ messages, complete = defaultComplete } = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'onefish-worklog-memory-'));
  tempDirs.push(temp);
  let now = DAY1_TIME;
  const prompts = [];
  const memoryCalls = [];
  const adapter = {
    createCount: 0,
    async createDaily() {
      this.createCount += 1;
      return { sessionId: `worklog-${this.createCount}`, workspaceAttached: true };
    },
    async history() { return messages; },
    async injectContext() { return { seq: 1 }; },
    async archive() {},
  };
  const core = createCore({
    home: temp,
    repoRoot: path.resolve(import.meta.dirname, '../..'),
    sessionAdapter: adapter,
    memoryComplete: async (prompt) => {
      prompts.push(String(prompt));
      return complete(String(prompt));
    },
    memoryOrganizer: { organize: async (input) => { memoryCalls.push(input); return '整理完成'; } },
    now: () => now,
    config: {
      autoConsolidate: false,
      consolidateOnBootstrap: false,
      rolloverHour: 4,
      workspacePath: temp,
      workspaceTitle: 'onefish',
    },
  });

  async function consolidate() {
    await core.session.ensureToday();
    now = DAY2_TIME;
    await core.session.ensureToday();
    return core.session.consolidateDay(DAY1);
  }

  return { core, temp, prompts, memoryCalls, consolidate };
}

function appendWorkRecord(core) {
  return core.workLog.append({
    day: DAY1,
    at: DAY1_TIME,
    sessionId: 'work-session-1',
    turn: 1,
    title: WORK_TITLE,
    task: '补工作记忆条目',
    status: 'done',
    project: { name: 'OneFish', root: 'C:/repo/OneFish' },
    summary: '测试通过',
    commits: ['abc123'],
  });
}

function worklogEntryOf(core, day = DAY1) {
  return core.memory.list({ tier: 'active', limit: 100 }).find((row) => row.id === `worklog:${day}`) || null;
}

let passed = 0;
function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed += 1; console.log(`✅ ${name}`); })
    .catch((error) => { console.error(`❌ ${name}`); throw error; });
}

try {
  await test('整理器只收到日常 events，digest 由日常 events 重拼', async () => {
    const rig = createRig({ messages: [...DAILY_MESSAGES, ...WORK_MESSAGES] });
    await appendWorkRecord(rig.core);
    const result = await rig.consolidate();

    assert.equal(result.status, 'consolidated');
    assert.equal(rig.memoryCalls.length, 1, '整理器应只跑一次');
    const input = rig.memoryCalls[0];
    assert.equal(input.day, DAY1);
    assert.ok(Array.isArray(input.events));
    assert.equal(input.events.length, 2, '工作消息不能进整理器');
    assert.ok(input.events.every((event) => !isWorkText(event.text)), 'events 里不能有工作独有串');
    assert.ok(input.events.every((event) => event.id), 'events 应带分类使用的消息 id');
    assert.ok(!input.events.some((event) => String(event.text).includes(WORK_TITLE)), '工作记录标题不能进整理器');

    assert.match(input.digest, /今天有点累/, 'digest 应含日常消息');
    assert.match(input.digest, /早点休息/);
    // buildDigest 的标题固定是「# OneFish <day>」，只断言工作对话/工作摘要没混进来。
    assert.doesNotMatch(input.digest, /abc123|Work ·|把 OneFish|测试通过|补工作记忆/, 'digest 不能含工作独有串');
    assert.equal(input.digest.includes(WORK_SUMMARY), false, 'digest 不能含工作摘要');
  });

  await test('整理 prompt 写明工作事实归 worklog:<day>、系统条目只读', () => {
    const { system } = buildConsolidatePrompt({ day: DAY1, digest: '- 日常', events: [] });
    assert.match(system, /worklog:<day>/);
    assert.match(system, /不要从对话里重复提炼工作内容/);
    assert.match(system, /只读/);
    assert.match(system, /update \/ forget/);
  });

  await test('校验层拒绝 update / forget worklog 系统条目', async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'onefish-worklog-space-'));
    tempDirs.push(temp);
    const space = createMemorySpace({ memoryDir: path.join(temp, 'memory') });
    space.add({
      id: `worklog:${DAY1}`,
      text: '工作摘要原文',
      tier: 'active',
      kind: 'fact',
      importance: 3,
      tags: ['work', 'worklog'],
      sourceDays: [DAY1],
      meta: { worklog: true, day: DAY1, source: 'work-log' },
      by: 'agent',
    });

    for (const op of [
      { op: 'update', id: `worklog:${DAY1}`, text: '改写工作摘要', confidence: 0.9 },
      { op: 'forget', id: `worklog:${DAY1}`, confidence: 0.9 },
      { op: 'supersede', id: `worklog:${DAY1}`, text: '替换工作摘要', confidence: 0.9 },
      { op: 'pin', id: `worklog:${DAY1}`, confidence: 0.9 },
      { op: 'merge', ids: [`worklog:${DAY1}`, 'normal_entry'], text: '合并工作摘要', confidence: 0.9 },
    ]) {
      const checked = validateConsolidateOps([op], { space, day: DAY1 });
      assert.equal(checked.ok, false, `${op.op} 应被拒绝`);
      assert.match(checked.errors.join(' '), /系统条目|id 不存在/);
      assert.equal(checked.ops.length, 0);
    }

    // 整理器整批里混入一条改写：跳过它，正常 op 照常落库。
    const core = createCore({ home: temp, repoRoot: path.resolve(import.meta.dirname, '../..') });
    await core.memory.add({
      id: `worklog:${DAY1}`,
      text: '工作摘要原文',
      tier: 'active',
      kind: 'fact',
      sourceDays: [DAY1],
      sourceRefs: [{ day: DAY1, kind: 'worklog' }],
      meta: { worklog: true, day: DAY1, source: 'work-log' },
    }, { system: true, actor: 'system' });
    const applied = await core.memory.applyConsolidation({
      day: DAY1,
      ops: [
        { op: 'update', id: `worklog:${DAY1}`, text: '改写工作摘要', confidence: 0.9 },
        {
          op: 'add', text: '主人今天想要早点睡', tier: 'active', kind: 'fact', confidence: 0.9,
          halfLifeDays: 30, topicCategory: 'other', sourceRefs: [{ day: DAY1, kind: 'manual' }],
        },
      ],
    });
    assert.equal(applied.ok, true);
    assert.equal(applied.applied.length, 1, '同批正常 op 仍应落库');
    assert.equal(applied.skipped.length, 1);
    assert.equal(applied.skipped[0].reason, 'worklog-entry-readonly');
    assert.equal(worklogEntryOf(core).text, '工作摘要原文', '系统条目不能被改写');
  });

  await test('落库层兜底：直接 apply 也不改写 worklog 条目', async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'onefish-worklog-apply-'));
    tempDirs.push(temp);
    const space = createMemorySpace({ memoryDir: path.join(temp, 'memory') });
    space.add({
      id: `worklog:${DAY1}`,
      text: '工作摘要原文',
      tier: 'active',
      kind: 'fact',
      sourceDays: [DAY1],
      meta: { worklog: true, day: DAY1, source: 'work-log' },
    });

    // 绕过 validate，直接调用落库层。
    const result = applyConsolidateOps(space, [
      { op: 'forget', id: `worklog:${DAY1}`, confidence: 0.9 },
      { op: 'update', id: `worklog:${DAY1}`, text: '改写', confidence: 0.9 },
    ], { day: DAY1 });
    assert.equal(result.applied.length, 0);
    assert.deepEqual(result.skipped.map((row) => row.reason), ['worklog-entry-readonly', 'worklog-entry-readonly']);
    assert.equal(space.get(`worklog:${DAY1}`).deletedAt, null, '系统条目不能被 forget');
    assert.equal(space.get(`worklog:${DAY1}`).text, '工作摘要原文');
  });

  await test('日终写入 worklog:<day> 记忆条目，字段与结论口径正确', async () => {
    const rig = createRig({ messages: [...DAILY_MESSAGES, ...WORK_MESSAGES] });
    const { core } = rig;
    await appendWorkRecord(core);
    const result = await rig.consolidate();
    assert.equal(result.status, 'consolidated');

    const entry = worklogEntryOf(core);
    assert.ok(entry, '应写入 worklog 记忆条目');
    assert.equal(entry.id, `worklog:${DAY1}`);
    assert.equal(entry.space, 'master');
    assert.equal(entry.tier, 'active');
    assert.equal(entry.kind, 'fact');
    assert.equal(entry.importance, 3);
    assert.deepEqual(entry.tags, ['work', 'worklog']);
    assert.deepEqual(entry.sourceDays, [DAY1]);
    assert.deepEqual(entry.meta, { worklog: true, day: DAY1, source: 'work-log' });
    assert.equal(entry.by, 'agent');
    assert.equal(entry.text, CONCLUSIONS.join('；'), '文本由结论按「；」连接');
    assert.ok(entry.text.length <= WORKLOG_CONCLUSIONS_MAX_CHARS);
    assert.doesNotMatch(entry.text, /^- |\n/);

    // 同 id 重复写入是替换：force 重跑会重写摘要，记忆条目跟着刷新，仍只有一条。
    let addCalls = 0;
    const originalAdd = core.memory.add;
    core.memory.add = (input, ...rest) => { addCalls += 1; return originalAdd(input, ...rest); };
    let forced;
    try {
      forced = await core.session.consolidateDay(DAY1, { force: true });
    } finally {
      core.memory.add = originalAdd;
    }
    assert.equal(forced.status, 'consolidated');
    assert.equal(addCalls, 1, 'force 重跑应刷新记忆条目');
    const rows = core.memory.list({ tier: 'active', limit: 100 }).filter((row) => row.id === `worklog:${DAY1}`);
    assert.equal(rows.length, 1, 'worklog 条目不能重复');
    assert.equal(rows[0].text, CONCLUSIONS.join('；'));
  });

  await test('当天没有工作记录不写 worklog 条目', async () => {
    const rig = createRig({ messages: DAILY_MESSAGES });
    const result = await rig.consolidate();
    assert.equal(result.status, 'consolidated');
    assert.equal(worklogEntryOf(rig.core), null);
    assert.equal(rig.core.memory.list({ tier: 'active', limit: 100 }).some((row) => String(row.id).startsWith('worklog:')), false);
  });

  await test('条目写入失败：当天 pending，下次只补条目、不重写摘要', async () => {
    const rig = createRig({ messages: [...DAILY_MESSAGES, ...WORK_MESSAGES] });
    const { core, prompts } = rig;
    await appendWorkRecord(core);
    const originalAdd = core.memory.add;
    core.memory.add = () => { throw new Error('模拟记忆写入失败'); };
    const failed = await rig.consolidate();
    assert.equal(failed.incomplete, true);
    assert.equal(failed.status, 'pending');
    assert.match(failed.lastError, /工作记忆/);
    assert.ok(failed.summaryAt > 0, '摘要已写成功，失败只影响记忆条目');
    assert.equal(worklogEntryOf(core), null);

    core.memory.add = originalAdd;
    const summaryCalls = prompts.filter((prompt) => prompt.includes('【日常素材】')).length;
    const retried = await core.session.consolidateDay(DAY1);
    assert.equal(retried.status, 'consolidated');
    assert.ok(retried.workMemoryAt > 0);
    assert.equal(prompts.filter((prompt) => prompt.includes('【日常素材】')).length, summaryCalls, '补条目不应重写摘要');
    assert.ok(worklogEntryOf(core), '重跑后应补上 worklog 条目');
  });

  await test('分类失败：不调用整理器、不写 worklog 条目', async () => {
    const rig = createRig({
      messages: [...DAILY_MESSAGES, ...WORK_MESSAGES],
      complete: (prompt) => {
        if (String(prompt).includes('【待分类消息】')) throw new Error('分类模型挂了');
        return defaultComplete(prompt);
      },
    });
    await appendWorkRecord(rig.core);
    const result = await rig.consolidate();
    assert.equal(result.incomplete, true);
    assert.match(result.lastError, /对话分域/);
    assert.equal(rig.memoryCalls.length, 0);
    assert.equal(worklogEntryOf(rig.core), null);
  });

  await test('规则压缩与幂等：≤200 字、行并成「；」、同 id 替换', async () => {
    const longText = Array.from({ length: 60 }, (_, index) => `- 第 ${index + 1} 条工作事实，写得比较长一些`).join('\n');
    const entry = buildWorklogMemory({ day: DAY1, text: longText });
    assert.ok(entry);
    assert.equal(entry.text.length, WORKLOG_MEMORY_MAX_CHARS);
    assert.ok(entry.text.endsWith('…'));
    assert.doesNotMatch(entry.text, /^- /);

    const compact = buildWorklogMemory({ day: DAY1, text: '- 补了 A\n\n- 修了 B\n' });
    assert.equal(compact.text, '补了 A；修了 B');
    assert.equal(buildWorklogMemory({ day: DAY1, text: '' }), null);
    assert.equal(buildWorklogMemory({ day: DAY1, text: '  \n\n ' }), null);
    assert.equal(buildWorklogMemory({ day: 'bad-day', text: '有内容' }), null);

    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'onefish-worklog-idem-'));
    tempDirs.push(temp);
    const core = createCore({ home: temp, repoRoot: path.resolve(import.meta.dirname, '../..') });
    await core.memory.add(buildWorklogMemory({ day: DAY1, text: '- 第一版' }), { system: true, actor: 'system' });
    await core.memory.add(buildWorklogMemory({ day: DAY1, text: '- 第二版' }), { system: true, actor: 'system' });
    const rows = core.memory.list({ tier: 'active', limit: 100 }).filter((row) => row.id === `worklog:${DAY1}`);
    assert.equal(rows.length, 1, '同 id 写入应替换而不是新增');
    assert.equal(rows[0].text, '第二版');
  });

  console.log(`✅ 整理器收口 + worklog 记忆条目测试通过（${passed} 项）`);
} finally {
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}
