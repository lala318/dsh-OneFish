#!/usr/bin/env node
/**
 * 日终分域 + 双段摘要端到端（ADR-0010 §3.0–§3.6）：
 *   - 分类结果分别喂给日常 / 工作摘要，工作独有串不进日常摘要；
 *   - 工作摘要先写、日常摘要后写；
 *   - 分类 / 摘要解析失败：不写任何摘要文件、状态 pending、不提炼记忆；
 *   - 无工作素材不写工作文件；无日常素材写固定占位；
 *   - 重跑幂等覆盖，已 consolidated 的历史天不重跑。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCore } from '../lib/core/index.js';
import {
  DAILY_HEADING,
  DAILY_PLACEHOLDER,
  WORK_HEADING,
} from '../lib/core/application/day-summary.js';

const DAY1 = '2026-12-06';
const DAY2 = '2026-12-07';
const DAY1_TIME = new Date(2026, 11, 6, 12, 0, 0, 0).getTime();
const DAY2_TIME = new Date(2026, 11, 7, 12, 0, 0, 0).getTime();
const WORK_TITLE = 'Work · 补分域';
const tempDirs = [];

const DAILY_MESSAGES = [
  { event: { type: 'user/message', seq: 1, at: DAY1_TIME, data: { role: 'user', content: [{ type: 'text', text: '今天有点累，晚上想早点睡，顺便聊聊周末去哪。' }] } } },
  { event: { type: 'assistant/message', seq: 2, at: DAY1_TIME, data: { message: { role: 'assistant', content: [{ type: 'text', text: '那就早点休息，周末我陪你出去走走。' }] } } } },
];
const WORK_MESSAGES = [
  { event: { type: 'user/message', seq: 3, at: DAY1_TIME, data: { role: 'user', content: [{ type: 'text', text: '把 OneFish 仓库的 commit abc123 跑一遍测试。' }] } } },
  { event: { type: 'assistant/message', seq: 4, at: DAY1_TIME, data: { message: { role: 'assistant', content: [{ type: 'text', text: '测试通过，Work · 补分域 完成。' }] } } } },
];

function sectionOf(prompt, heading, nextHeading) {
  // prompt 的规则行里也会提到素材名，真正的小节在最后，取最后一次出现。
  const start = prompt.lastIndexOf(heading);
  if (start < 0) return '';
  const from = start + heading.length;
  const end = nextHeading ? prompt.indexOf(nextHeading, from) : prompt.length;
  return prompt.slice(from, end < 0 ? prompt.length : end);
}

function messageLines(prompt) {
  return String(prompt).split('\n')
    .map((line) => /^\[([^\]]+)\]\s*(主人|我)：(.*)$/.exec(line))
    .filter(Boolean)
    .map((match) => ({ id: match[1], text: match[3] }));
}

function isWorkText(text) {
  return /OneFish|abc123|Work ·|commit|测试通过/.test(String(text));
}

/** 默认假模型：分类按关键词，摘要按两域素材里实际出现的串生成。 */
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
  const dailySection = sectionOf(text, '【日常素材】', '【工作素材】');
  const workSection = sectionOf(text, '【工作素材】');
  const daily = /有点累/.test(dailySection) ? '- 主人今天有点累，想早点睡' : '';
  const workBits = [];
  if (/OneFish/.test(workSection)) workBits.push('OneFish 仓库');
  if (/abc123/.test(workSection)) workBits.push('commit abc123');
  if (/Work ·/.test(workSection)) workBits.push(`${WORK_TITLE} 完成`);
  if (/真机验证/.test(workSection)) workBits.push('遗留：真机验证');
  const work = workBits.length ? `- ${workBits.join('；')}，测试通过` : '';
  return `${DAILY_HEADING}\n${daily}\n\n${WORK_HEADING}\n${work}`;
}

function createRig({ messages, complete = defaultComplete } = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'onefish-split-day-'));
  tempDirs.push(temp);
  let now = DAY1_TIME;
  const prompts = [];
  const memoryCalls = [];
  const adapter = {
    createCount: 0,
    async createDaily() {
      this.createCount += 1;
      return { sessionId: `split-${this.createCount}`, workspaceAttached: true };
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

  const order = [];
  const originalArchiveWrite = core.archive.writeSummary.bind(core.archive);
  core.archive.writeSummary = (day, payload) => {
    order.push('daily');
    return originalArchiveWrite(day, payload);
  };
  const originalWorkWrite = core.workLog.writeSummary.bind(core.workLog);
  core.workLog.writeSummary = (day, payload) => {
    order.push('work');
    return originalWorkWrite(day, payload);
  };

  async function consolidate() {
    await core.session.ensureToday();
    now = DAY2_TIME;
    await core.session.ensureToday();
    return core.session.consolidateDay(DAY1);
  }

  return { core, temp, prompts, memoryCalls, order, consolidate };
}

function appendWorkRecord(core) {
  return core.workLog.append({
    day: DAY1,
    at: DAY1_TIME,
    sessionId: 'work-session-1',
    turn: 1,
    title: WORK_TITLE,
    task: '补分域与双段摘要',
    status: 'done',
    project: { name: 'OneFish', root: 'C:/repo/OneFish' },
    summary: '测试通过',
    openItems: ['真机验证'],
    commits: ['abc123'],
    files: ['package/onefish-core/lib/core/application/day-summary.js'],
  });
}

try {
  // ── 1. 正常一天：两段摘要分域，先工作后日常，重跑幂等 ──────────────
  {
    const rig = createRig({ messages: [...DAILY_MESSAGES, ...WORK_MESSAGES] });
    const { core, prompts, order } = rig;
    await appendWorkRecord(core);
    const jsonlBefore = fs.readFileSync(path.join(core.workLog.logDir, `${DAY1}.jsonl`), 'utf8');
    const result = await rig.consolidate();

    assert.equal(result.status, 'consolidated', '整理应完成');
    assert.ok(result.summaryAt > 0, '两段都写成功后才置 summaryAt');
    assert.deepEqual(order, ['work', 'daily'], '先写工作摘要，后写日常摘要');

    const classifyCalls = prompts.filter((prompt) => prompt.includes('【待分类消息】'));
    const summaryCalls = prompts.filter((prompt) => prompt.includes('【日常素材】'));
    assert.equal(classifyCalls.length, 1, '分域应只调一次模型');
    assert.equal(summaryCalls.length, 1, '摘要应只调一次模型');

    const daily = core.archive.readSummary(DAY1);
    const work = core.workLog.readSummary(DAY1);
    assert.ok(daily, '应写日常摘要');
    assert.ok(work, '应写工作摘要');
    assert.match(daily.text, /有点累/);
    assert.doesNotMatch(daily.text, /OneFish|abc123|Work ·|commit|测试通过/, '日常摘要不能含工作独有串');
    assert.match(work.text, /OneFish|abc123|Work ·|测试通过/, '工作摘要应含工作事实');
    assert.doesNotMatch(work.text, /有点累/, '工作摘要不能含日常独有串');
    assert.equal(work.sourceHash, daily.sourceHash, '两段 sourceHash 一致');
    assert.equal(daily.sourceHash, result.sourceHash);
    assert.equal(core.workLog.summaryStatus(DAY1).status, 'done');
    assert.equal(core.archive.summaryStatus(DAY1).status, 'done');
    assert.equal(rig.memoryCalls.length, 1, '分类成功后记忆提炼照常跑');

    // 同一份输入重跑：没有 force 就跳过，不重写、不重复调模型
    const promptCount = prompts.length;
    const again = await core.session.consolidateDay(DAY1);
    assert.equal(again.skipped, true, '已 consolidated 的天不应重跑');
    assert.equal(prompts.length, promptCount);
    assert.deepEqual(order, ['work', 'daily'], '跳过后不应再写摘要');

    // force 重跑：两段原子覆盖，jsonl 不增加行
    const forced = await core.session.consolidateDay(DAY1, { force: true });
    assert.equal(forced.status, 'consolidated');
    assert.deepEqual(order, ['work', 'daily', 'work', 'daily'], 'force 重跑仍先工作后日常');
    assert.equal(core.archive.readSummary(DAY1).text, daily.text, '重跑不重复段落');
    assert.equal(core.workLog.readSummary(DAY1).text, work.text);
    assert.equal(
      fs.readFileSync(path.join(core.workLog.logDir, `${DAY1}.jsonl`), 'utf8'),
      jsonlBefore,
      '重跑摘要不能改工作记录 jsonl',
    );
  }

  // ── 2. 无工作素材：只写日常摘要，不生成工作摘要文件 ────────────────
  {
    const rig = createRig({ messages: DAILY_MESSAGES });
    const { core, order } = rig;
    const result = await rig.consolidate();
    assert.equal(result.status, 'consolidated');
    assert.deepEqual(order, ['daily'], '没有工作素材时只写日常摘要');
    assert.ok(core.archive.readSummary(DAY1));
    assert.equal(core.workLog.readSummary(DAY1), null);
    assert.equal(
      fs.existsSync(path.join(core.workLog.logDir, `${DAY1}.summary.md`)),
      false,
      '无工作素材不生成工作摘要文件',
    );
  }

  // ── 3. 无日常素材但有工作：日常段写固定占位，工作摘要照常 ──────────
  {
    const rig = createRig({ messages: WORK_MESSAGES });
    const { core, order } = rig;
    await appendWorkRecord(core);
    const result = await rig.consolidate();
    assert.equal(result.status, 'consolidated');
    assert.deepEqual(order, ['work', 'daily']);
    assert.equal(core.archive.readSummary(DAY1).text, DAILY_PLACEHOLDER, '无日常素材写固定占位');
    assert.match(core.workLog.readSummary(DAY1).text, /OneFish|abc123/);
  }

  // ── 4. 分类失败：不写摘要、不提炼记忆、状态 pending ────────────────
  {
    const rig = createRig({
      messages: [...DAILY_MESSAGES, ...WORK_MESSAGES],
      complete: (prompt) => {
        // 分类校验失败（模型输出缺少 messages 数组）；错误信息已带「对话分域：」前缀。
        if (prompt.includes('【待分类消息】')) return '{}';
        return defaultComplete(prompt);
      },
    });
    const { core, prompts, temp } = rig;
    await appendWorkRecord(core);
    const result = await rig.consolidate();
    assert.equal(result.incomplete, true);
    assert.match(result.failures.join(' '), /对话分域/);
    assert.match(result.failures.join(' '), /缺少 messages/);
    assert.doesNotMatch(result.failures.join(' '), /对话分域：对话分域：/, '分类错误前缀不能重复');
    assert.match(result.lastError, /对话分域/);
    assert.doesNotMatch(result.lastError, /对话分域：对话分域：/, 'lastError 不能出现重复前缀');
    assert.equal(result.status, 'pending');
    const pluginLog = fs.readFileSync(path.join(temp, 'logs', 'plugin.log'), 'utf8');
    assert.match(pluginLog, /对话分域重试/, '分类重试应写入 plugin.log');
    assert.match(pluginLog, /对话分域失败/, '分类终止应写入 plugin.log');
    assert.match(pluginLog, /日终整理未完成：2026-12-06/, '日终失败应写入 plugin.log');
    assert.equal(core.session.status().recent.find((item) => item.day === DAY1).status, 'pending');
    assert.equal(core.archive.readSummary(DAY1), null, '分类失败不能写日常摘要');
    assert.equal(core.workLog.readSummary(DAY1), null, '分类失败不能写工作摘要');
    assert.equal(rig.memoryCalls.length, 0, '分类失败不能提炼记忆');
    assert.equal(prompts.filter((prompt) => prompt.includes('【日常素材】')).length, 0, '分类失败不发起摘要调用');
  }

  // ── 5. 摘要缺段：已有摘要保持原样，不半份覆盖 ──────────────────────
  {
    const rig = createRig({
      messages: [...DAILY_MESSAGES, ...WORK_MESSAGES],
      complete: (prompt) => {
        if (prompt.includes('【待分类消息】')) return defaultComplete(prompt);
        // 只输出日常段，工作段缺失
        return `${DAILY_HEADING}\n- 新日常`;
      },
    });
    const { core, prompts } = rig;
    core.archive.writeSummary(DAY1, { text: '- 旧日常摘要', sourceHash: 'old' });
    core.workLog.writeSummary(DAY1, { text: '- 旧工作摘要', sourceHash: 'old' });
    const result = await rig.consolidate();
    assert.equal(result.incomplete, true);
    assert.match(result.failures.join(' '), /日摘要/);
    assert.match(result.lastError, /缺少段标题/);
    assert.equal(result.status, 'pending');
    assert.equal(core.archive.readSummary(DAY1).text, '- 旧日常摘要', '解析失败不能覆盖旧日常摘要');
    assert.equal(core.workLog.readSummary(DAY1).text, '- 旧工作摘要', '解析失败不能覆盖旧工作摘要');
    assert.equal(prompts.filter((prompt) => prompt.includes('【日常素材】')).length, 1);
    assert.equal(
      fs.existsSync(path.join(rig.temp, 'archive', 'digests', `${DAY1}.summary.error.md`)),
      true,
      '失败原因应落 summary.error',
    );
    const pluginLog = fs.readFileSync(path.join(rig.temp, 'logs', 'plugin.log'), 'utf8');
    assert.match(pluginLog, /日摘要压缩失败 2026-12-06/, '摘要失败原因应写入 plugin.log');
    assert.match(pluginLog, /日终整理未完成：2026-12-06/, '日终失败应写入 plugin.log');
  }

  // ── 6. 工作段解析失败（工作素材非空但工作段为空）：summaryAt 不能置位 ──
  {
    const rig = createRig({
      messages: [...DAILY_MESSAGES, ...WORK_MESSAGES],
      complete: (prompt) => {
        if (prompt.includes('【待分类消息】')) return defaultComplete(prompt);
        // 两段标题都在，但工作素材非空、工作段为空 → 摘要解析失败
        return `${DAILY_HEADING}\n- 有新日常\n\n${WORK_HEADING}\n`;
      },
    });
    const { core } = rig;
    await appendWorkRecord(core);
    const result = await rig.consolidate();
    assert.equal(result.incomplete, true);
    assert.match(result.lastError, /工作素材非空但工作段为空/);
    assert.equal(result.status, 'pending');
    assert.equal(result.summaryAt ?? 0, 0, '解析失败不能置 summaryAt');
    const entry = core.session.status().recent.find((item) => item.day === DAY1);
    assert.equal(entry.summaryAt ?? 0, 0, '索引里的 summaryAt 也不能置位');
    assert.equal(core.archive.readSummary(DAY1), null, '解析失败不能写日常摘要');
    assert.equal(core.workLog.readSummary(DAY1), null, '解析失败不能写工作摘要');
  }

  // ── 7. 工作摘要落盘失败：summaryAt 不置位、当天 pending ──────────────
  {
    const rig = createRig({ messages: [...DAILY_MESSAGES, ...WORK_MESSAGES] });
    const { core } = rig;
    await appendWorkRecord(core);
    core.workLog.writeSummary = () => { throw new Error('模拟工作摘要写失败'); };
    const result = await rig.consolidate();
    assert.equal(result.incomplete, true);
    assert.match(result.lastError, /模拟工作摘要写失败/);
    assert.equal(result.status, 'pending');
    assert.equal(result.summaryAt ?? 0, 0, '落盘失败不能置 summaryAt');
    const entry = core.session.status().recent.find((item) => item.day === DAY1);
    assert.equal(entry.summaryAt ?? 0, 0, '索引里的 summaryAt 也不能置位');
    assert.equal(core.archive.readSummary(DAY1), null, '工作摘要失败时日常摘要也不能写');
    assert.equal(core.workLog.readSummary(DAY1), null, '失败时不能留下工作摘要');
  }

  console.log('✅ 日终分域 + 双段摘要端到端测试通过');
} finally {
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}
