#!/usr/bin/env node
/**
 * 日终结论提炼回归（ADR-0010 §4.1 / §3.5 第 3 次调用）：
 *   - 有工作记录：分类 1 + 摘要 1 + 结论提炼 1 = 3 次调用，结论按「；」写进 worklog:<day>；
 *   - 无工作记录（或只有工作对话、没有 jsonl）：2 次调用，不跑提炼、不写条目；
 *   - 条数不足 / 非 JSON / 调用失败：降级为工作摘要规则压缩（200 字），当天仍
 *     consolidated，不 pending；单条超 60 字只按码点截断（末位「…」），不降级；
 *   - 摘要失败语义不变：摘要失败仍 pending、不提炼结论；
 *   - 同 id 幂等替换，只有一条。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCore } from '../lib/core/index.js';
import { DAILY_HEADING, WORK_HEADING } from '../lib/core/application/day-summary.js';
import {
  CONCLUSION_PROMPT_MARKER,
  buildConclusionPrompt,
  parseWorkConclusions,
} from '../lib/core/application/work-conclusions.js';
import {
  WORKLOG_CONCLUSIONS_MAX_CHARS,
  WORKLOG_CONCLUSION_MAX_CHARS,
  WORKLOG_MEMORY_MAX_CHARS,
  buildWorklogMemory,
  normalizeWorkConclusions,
} from '../lib/core/domain/worklog-memory.js';

const DAY1 = '2026-12-06';
const DAY2 = '2026-12-07';
const DAY1_TIME = new Date(2026, 11, 6, 12, 0, 0, 0).getTime();
const DAY2_TIME = new Date(2026, 11, 7, 12, 0, 0, 0).getTime();
const WORK_TITLE = 'Work · 补结论提炼';
const WORK_SUMMARY = 'OneFish 补了工作结论提炼，测试通过';
const CONCLUSIONS = ['测试统一用 npm，pnpm 未安装', '工作记录落 work/log/<day>.jsonl', '结论写进 worklog:<day> 的记忆条目'];
const tempDirs = [];

const DAILY_MESSAGES = [
  { event: { type: 'user/message', seq: 1, at: DAY1_TIME, data: { role: 'user', content: [{ type: 'text', text: '今天有点累，晚上想早点睡。' }] } } },
  { event: { type: 'assistant/message', seq: 2, at: DAY1_TIME, data: { message: { role: 'assistant', content: [{ type: 'text', text: '那就早点休息。' }] } } } },
];
const WORK_MESSAGES = [
  { event: { type: 'user/message', seq: 3, at: DAY1_TIME, data: { role: 'user', content: [{ type: 'text', text: '把 OneFish 的 commit abc123 跑一遍测试。' }] } } },
  { event: { type: 'assistant/message', seq: 4, at: DAY1_TIME, data: { message: { role: 'assistant', content: [{ type: 'text', text: '测试通过，Work · 补结论提炼 完成。' }] } } } },
];

function isWorkText(text) {
  return /OneFish|abc123|Work ·|commit|测试通过/.test(String(text));
}

function messageLines(prompt) {
  return String(prompt).split('\n')
    .map((line) => /^\[([^\]]+)\]\s*(主人|我)：(.*)$/.exec(line))
    .filter(Boolean)
    .map((match) => ({ id: match[1], text: match[3] }));
}

function classifyAnswer(prompt) {
  return JSON.stringify({
    messages: messageLines(prompt).map((line) => ({
      id: line.id,
      kind: isWorkText(line.text) ? 'work' : 'daily',
    })),
  });
}

function summaryAnswer() {
  return `${DAILY_HEADING}\n- 主人今天有点累\n\n${WORK_HEADING}\n- ${WORK_SUMMARY}`;
}

/**
 * 假模型：分类 / 摘要 / 结论三类都记账，可按需替换某一类的返回。
 */
function createRig({ messages = [...DAILY_MESSAGES, ...WORK_MESSAGES], conclusionAnswer = null, summaryAnswerOverride = null } = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'onefish-conclusions-'));
  tempDirs.push(temp);
  let now = DAY1_TIME;
  const calls = [];
  const adapter = {
    createCount: 0,
    async createDaily() {
      this.createCount += 1;
      return { sessionId: `conclusions-${this.createCount}`, workspaceAttached: true };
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
      const text = String(prompt);
      const kind = text.includes('【待分类消息】')
        ? 'classify'
        : (text.includes(CONCLUSION_PROMPT_MARKER) ? 'conclusion' : 'summary');
      calls.push({ kind, prompt: text });
      if (kind === 'classify') return classifyAnswer(text);
      if (kind === 'conclusion') {
        if (typeof conclusionAnswer === 'function') return conclusionAnswer(text);
        if (conclusionAnswer !== null) return conclusionAnswer;
        return JSON.stringify({ conclusions: CONCLUSIONS });
      }
      if (typeof summaryAnswerOverride === 'function') return summaryAnswerOverride(text);
      if (summaryAnswerOverride !== null) return summaryAnswerOverride;
      return summaryAnswer();
    },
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

  function appendWorkRecord() {
    return core.workLog.append({
      day: DAY1,
      at: DAY1_TIME,
      sessionId: 'work-session-1',
      turn: 1,
      title: WORK_TITLE,
      task: '补结论提炼',
      status: 'done',
      project: { name: 'OneFish', root: 'C:/repo/OneFish' },
      summary: '测试通过',
      commits: ['abc123'],
    });
  }

  return { core, calls, consolidate, appendWorkRecord, temp };
}

function worklogEntryOf(core, day = DAY1) {
  return core.memory.list({ tier: 'active', limit: 100 }).find((row) => row.id === `worklog:${day}`) || null;
}

function kindsOf(calls) {
  return calls.map((call) => call.kind);
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`✅ ${name}`);
}

try {
  await test('结论解析：3–5 条、超长单条截断到 60 字；围栏与前后废话可容忍', () => {
    assert.deepEqual(parseWorkConclusions(JSON.stringify({ conclusions: CONCLUSIONS })), CONCLUSIONS);
    assert.deepEqual(
      parseWorkConclusions('前置说明\n```json\n{"conclusions":["一","二","三","四","五"]}\n```\n结束'),
      ['一', '二', '三', '四', '五'],
    );
    // 超长单条不再抛错，解析层直接给出截断后的 60 字。
    assert.deepEqual(
      parseWorkConclusions(JSON.stringify({ conclusions: ['一', '长'.repeat(80), '三'] })),
      ['一', `${'长'.repeat(WORKLOG_CONCLUSION_MAX_CHARS - 1)}…`, '三'],
    );
    assert.throws(() => parseWorkConclusions(''), /空/);
    assert.throws(() => parseWorkConclusions('不是 JSON'), /结论提炼/);
    assert.throws(() => parseWorkConclusions('{"foo":[]}'), /结论提炼/);
  });

  await test('结论校验：条数不足 / 空项 / 非字符串不合格；超 60 字按码点截断成 60 字 + 「…」', () => {
    assert.equal(normalizeWorkConclusions(['一', '二']), null);
    assert.equal(normalizeWorkConclusions(['一', '二', '三', '四', '五', '六']), null);
    assert.equal(normalizeWorkConclusions(['一', '  ', '三']), null);
    assert.equal(normalizeWorkConclusions(['一', '二', 3]), null);
    assert.equal(normalizeWorkConclusions(null), null);
    assert.deepEqual(normalizeWorkConclusions([' 一 ', '二\n三', '四']), ['一', '二 三', '四']);

    // 超长不再整批否决：只把这一条截断成「前 59 个字 + …」，整批仍然可用。
    const overlong = '三'.repeat(WORKLOG_CONCLUSION_MAX_CHARS + 16);
    const clipped = normalizeWorkConclusions(['一', overlong, '四']);
    assert.notEqual(clipped, null, '单条超长必须截断保留，不能整批作废');
    assert.equal(clipped.length, 3);
    assert.equal(clipped[0], '一');
    assert.equal(clipped[2], '四');
    assert.equal(clipped[1], `${'三'.repeat(WORKLOG_CONCLUSION_MAX_CHARS - 1)}…`);
    assert.equal(clipped[1].length, WORKLOG_CONCLUSION_MAX_CHARS);
    assert.ok(clipped[1].endsWith('…'));

    // 按码点切：emoji（代理对）不能被切成半个残字。
    const emoji = '🏮'.repeat(WORKLOG_CONCLUSION_MAX_CHARS + 5);
    const emojiClipped = normalizeWorkConclusions(['一', '二', emoji]);
    assert.notEqual(emojiClipped, null);
    assert.equal(Array.from(emojiClipped[2]).length, WORKLOG_CONCLUSION_MAX_CHARS);
    assert.equal(emojiClipped[2], `${'🏮'.repeat(WORKLOG_CONCLUSION_MAX_CHARS - 1)}…`);
    assert.ok(Array.from(emojiClipped[2]).every((ch) => ch === '🏮' || ch === '…'), '不能留下半个代理对');
  });

  await test('buildWorklogMemory：合格结论用「；」连接并 ≤400 字，不合格退回 200 字规则压缩', () => {
    const withConclusions = buildWorklogMemory({ day: DAY1, text: `- ${WORK_SUMMARY}`, conclusions: CONCLUSIONS });
    assert.equal(withConclusions.text, CONCLUSIONS.join('；'));
    assert.ok(withConclusions.text.length <= WORKLOG_CONCLUSIONS_MAX_CHARS);
    assert.equal(withConclusions.id, `worklog:${DAY1}`);

    const fallback = buildWorklogMemory({ day: DAY1, text: `- ${WORK_SUMMARY}`, conclusions: ['只有两条', '不够'] });
    assert.equal(fallback.text, WORK_SUMMARY);
    assert.ok(fallback.text.length <= WORKLOG_MEMORY_MAX_CHARS);
  });

  await test('提示词含原始明细与工作摘要，要求 3–5 条结论', () => {
    const prompt = buildConclusionPrompt({
      day: DAY1,
      records: [{ title: WORK_TITLE, status: 'done', summary: '测试通过', files: ['a.js'] }],
      workSummary: `- ${WORK_SUMMARY}`,
    });
    assert.match(prompt, /【结论提炼】/);
    assert.match(prompt, /3–5 条/);
    assert.match(prompt, /≤60 字/);
    assert.match(prompt, new RegExp(WORK_SUMMARY));
    assert.match(prompt, new RegExp(WORK_TITLE));
    assert.match(prompt, /a\.js/);
    assert.match(prompt, /"conclusions"/);
  });

  await test('正常一天：3 次调用（分类 / 摘要 / 结论），条目为 3 条结论', async () => {
    const rig = createRig();
    await rig.appendWorkRecord();
    const result = await rig.consolidate();
    assert.equal(result.status, 'consolidated');
    assert.deepEqual(kindsOf(rig.calls), ['classify', 'summary', 'conclusion'], '调用顺序：分类 → 摘要 → 结论');
    assert.equal(rig.calls.length, 3, '有工作记录的天应恰好 3 次调用');

    const conclusionCall = rig.calls.find((call) => call.kind === 'conclusion');
    assert.match(conclusionCall.prompt, new RegExp(WORK_SUMMARY));
    assert.match(conclusionCall.prompt, new RegExp(WORK_TITLE));

    const entry = worklogEntryOf(rig.core);
    assert.ok(entry);
    assert.equal(entry.text, CONCLUSIONS.join('；'));
    assert.ok(entry.text.length <= WORKLOG_CONCLUSIONS_MAX_CHARS);
    assert.deepEqual(entry.tags, ['work', 'worklog']);
    assert.deepEqual(entry.meta, { worklog: true, day: DAY1, source: 'work-log' });
    assert.equal(entry.by, 'agent');
  });

  await test('无工作记录（只有日常）：2 次调用，不跑提炼、不写条目', async () => {
    const rig = createRig({ messages: DAILY_MESSAGES });
    const result = await rig.consolidate();
    assert.equal(result.status, 'consolidated');
    assert.deepEqual(kindsOf(rig.calls), ['classify', 'summary']);
    assert.equal(rig.calls.length, 2);
    assert.equal(worklogEntryOf(rig.core), null);
  });

  await test('有工作对话但没有 jsonl：2 次调用，不跑提炼、不写条目', async () => {
    const rig = createRig({ messages: [...DAILY_MESSAGES, ...WORK_MESSAGES] });
    const result = await rig.consolidate();
    assert.equal(result.status, 'consolidated');
    assert.deepEqual(kindsOf(rig.calls), ['classify', 'summary']);
    assert.equal(worklogEntryOf(rig.core), null);
  });

  await test('单条超 60 字：按码点截断写入条目，不降级、不 pending', async () => {
    const overlong = '三'.repeat(WORKLOG_CONCLUSION_MAX_CHARS + 16);
    const rig = createRig({
      conclusionAnswer: JSON.stringify({ conclusions: ['一', overlong, '四'] }),
    });
    await rig.appendWorkRecord();
    const result = await rig.consolidate();
    assert.equal(result.status, 'consolidated');
    assert.equal(result.incomplete ?? false, false, '超长结论不能 pending');
    assert.equal(result.lastError, '', '超长结论不能记失败');
    assert.ok(kindsOf(rig.calls).includes('conclusion'));

    const entry = worklogEntryOf(rig.core);
    assert.ok(entry, '应写入 worklog 条目');
    const expected = `一；${'三'.repeat(WORKLOG_CONCLUSION_MAX_CHARS - 1)}…；四`;
    assert.equal(entry.text, expected, '超长单条应截断，其余按「；」连接');
    assert.notEqual(entry.text, WORK_SUMMARY, '不能降级成工作摘要规则压缩');
    assert.ok(entry.text.length <= WORKLOG_CONCLUSIONS_MAX_CHARS);
  });

  await test('降级：条数不足 / 非 JSON / 调用抛错，都不 pending', async () => {
    const cases = [
      ['条数不足', JSON.stringify({ conclusions: ['一', '二'] })],
      ['条数过多', JSON.stringify({ conclusions: ['一', '二', '三', '四', '五', '六'] })],
      ['非 JSON', '这次就不给 JSON 了'],
      ['调用抛错', () => { throw new Error('模型超时'); }],
    ];
    for (const [label, answer] of cases) {
      const rig = createRig({ conclusionAnswer: answer });
      await rig.appendWorkRecord();
      const result = await rig.consolidate();
      assert.equal(result.status, 'consolidated', `${label}：当天仍应完成`);
      assert.equal(result.incomplete ?? false, false, `${label}：不能 pending`);
      assert.equal(result.lastError, '', `${label}：不该记失败`);
      assert.ok(kindsOf(rig.calls).includes('conclusion'), `${label}：应真的尝试过提炼`);
      const entry = worklogEntryOf(rig.core);
      assert.ok(entry, `${label}：应降级写入条目`);
      assert.equal(entry.text, WORK_SUMMARY, `${label}：降级为工作摘要规则压缩`);
      assert.ok(entry.text.length <= WORKLOG_MEMORY_MAX_CHARS);
    }
  });

  await test('摘要失败语义不变：不提炼结论、不写条目、当天 pending', async () => {
    const rig = createRig({ summaryAnswerOverride: `${DAILY_HEADING}\n- 只有日常段` });
    await rig.appendWorkRecord();
    const result = await rig.consolidate();
    assert.equal(result.incomplete, true);
    assert.match(result.lastError, /日摘要/);
    assert.equal(result.status, 'pending');
    assert.equal(kindsOf(rig.calls).includes('conclusion'), false, '摘要失败不能跑结论提炼');
    assert.equal(worklogEntryOf(rig.core), null);
  });

  await test('同 id 幂等：force 重跑后仍只有一条，并刷新条目', async () => {
    const rig = createRig();
    await rig.appendWorkRecord();
    await rig.consolidate();
    assert.ok(worklogEntryOf(rig.core));

    const before = rig.calls.length;
    const forced = await rig.core.session.consolidateDay(DAY1, { force: true });
    assert.equal(forced.status, 'consolidated');
    assert.deepEqual(kindsOf(rig.calls.slice(before)), ['classify', 'summary', 'conclusion'], 'force 重跑重做分类 / 摘要 / 结论');
    const rows = rig.core.memory.list({ tier: 'active', limit: 100 })
      .filter((row) => row.id === `worklog:${DAY1}`);
    assert.equal(rows.length, 1, 'worklog 条目不能重复');
    assert.equal(rows[0].text, CONCLUSIONS.join('；'));
  });

  console.log(`✅ 日终结论提炼测试全部通过（${passed} 项）`);
} finally {
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}
