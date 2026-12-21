#!/usr/bin/env node
/**
 * 双段摘要（ADR-0010 §3.1–§3.6）单元测试：
 *   - 必填段标题严格解析：有素材缺标题 / 顺序 / 标题前多余内容都失败；同域重复标题按序合并；
 *   - 空域标题可省略（daily-only / work-only 及分块路径）；
 *   - 日常素材与工作素材在 prompt 里分域标注，普通一天只调一次模型；
 *   - 两域各自切块、各自合并，任何一次调用都不混入另一域原文；
 *   - 无工作素材时不写工作段（文本为空）；无日常素材但有工作时写固定占位。
 */
import assert from 'node:assert/strict';
import {
  DAILY_HEADING,
  DAILY_PLACEHOLDER,
  WORK_HEADING,
  createDaySummarizer,
  parseSplitSummary,
  splitSummaryPrompt,
} from '../lib/core/application/day-summary.js';

function sectionOf(prompt, heading, nextHeading) {
  // prompt 的规则行里也会提到素材名，真正的小节在最后，取最后一次出现。
  const start = prompt.lastIndexOf(heading);
  if (start < 0) return '';
  const from = start + heading.length;
  const end = nextHeading ? prompt.indexOf(nextHeading, from) : prompt.length;
  return prompt.slice(from, end < 0 ? prompt.length : end);
}

// 1) 两段解析
{
  const parsed = parseSplitSummary([
    '```text',
    `${DAILY_HEADING}`,
    '- 主人最近睡眠不好',
    '',
    `${WORK_HEADING}`,
    '- OneFish 仓库完成 commit abc123',
    '```',
  ].join('\n'));
  assert.equal(parsed.dailyText, '- 主人最近睡眠不好');
  assert.equal(parsed.workText, '- OneFish 仓库完成 commit abc123');
}

// 2) 解析失败场景
{
  const badCases = [
    ['缺工作段', `${DAILY_HEADING}\n- 只有日常`, /缺少段标题/],
    ['缺日常段', `${WORK_HEADING}\n- 只有工作`, /缺少段标题/],
    ['没有标题', '- 没有任何段标题', /缺少段标题/],
    ['顺序反了', `${WORK_HEADING}\n- a\n${DAILY_HEADING}\n- b`, /顺序不对/],
    ['标题前有解释', `好的，结果如下：\n${DAILY_HEADING}\n- a\n${WORK_HEADING}\n- b`, /标题前有多余内容/],
    ['空输出', '   ', /模型返回为空/],
  ];
  for (const [label, text, pattern] of badCases) {
    assert.throws(() => parseSplitSummary(text), pattern, label);
  }
}

// 2b) 空域标题可省略；有素材的必需标题仍严格
{
  assert.deepEqual(
    parseSplitSummary(`${DAILY_HEADING}\n- 只回日常`, { requireDaily: true, requireWork: false }),
    { dailyText: '- 只回日常', workText: '' },
  );
  assert.deepEqual(
    parseSplitSummary(`${WORK_HEADING}\n- 只回工作`, { requireDaily: false, requireWork: true }),
    { dailyText: '', workText: '- 只回工作' },
  );
  assert.throws(
    () => parseSplitSummary(`${DAILY_HEADING}\n- 只有日常`),
    /缺【工作内容摘要】/,
    '默认仍要求两段标题，要报出缺工作标题',
  );
  assert.throws(
    () => parseSplitSummary(`${WORK_HEADING}\n- 只有工作`),
    /缺【日常对话摘要】/,
    '默认仍要求两段标题，要报出缺日常标题',
  );
  assert.throws(
    () => parseSplitSummary(`${DAILY_HEADING}\n- 只有日常`, { requireDaily: true, requireWork: true }),
    /缺【工作内容摘要】/,
    '显式启用双标题时仍缺工作标题',
  );
}

// 2c) 同域标题重复：按出现顺序合并正文（12-21 实际坏例：日常 1 / 工作 2）
{
  const parsed = parseSplitSummary([
    DAILY_HEADING,
    '- 日常只有一段',
    '',
    WORK_HEADING,
    '- 工作第一段',
    '',
    WORK_HEADING,
    '- 工作第二段',
  ].join('\n'));
  assert.equal(parsed.dailyText, '- 日常只有一段');
  assert.equal(parsed.workText, '- 工作第一段\n- 工作第二段');

  const dailyTwice = parseSplitSummary([
    DAILY_HEADING,
    '- 日常第一段',
    DAILY_HEADING,
    '- 日常第二段',
    WORK_HEADING,
    '- 工作只有一段',
  ].join('\n'));
  assert.equal(dailyTwice.dailyText, '- 日常第一段\n- 日常第二段');
  assert.equal(dailyTwice.workText, '- 工作只有一段');

  assert.deepEqual(
    parseSplitSummary([
      WORK_HEADING,
      '- 工作一',
      WORK_HEADING,
      '- 工作二',
    ].join('\n'), { requireDaily: false, requireWork: true }),
    { dailyText: '', workText: '- 工作一\n- 工作二' },
  );

  assert.throws(
    () => parseSplitSummary(`${WORK_HEADING}\n- 工作一\n${WORK_HEADING}\n- 工作二`),
    /缺【日常对话摘要】/,
    '重复的工作标题不能代替必填的日常标题',
  );
  assert.throws(
    () => parseSplitSummary(`${DAILY_HEADING}\n- 日常一\n${DAILY_HEADING}\n- 日常二`),
    /缺【工作内容摘要】/,
    '重复的日常标题不能代替必填的工作标题',
  );
}

// 3) 普通一天：一次调用同时输出两段，素材分域
{
  const prompts = [];
  const summarizer = createDaySummarizer({
    complete: async (prompt) => {
      prompts.push(prompt);
      return `${DAILY_HEADING}\n- 主人最近睡眠不好\n\n${WORK_HEADING}\n- OneFish 仓库完成 commit abc123`;
    },
  });
  const result = await summarizer.summarizeSplit({
    day: '2026-12-06',
    dailyMessages: [
      { role: 'user', text: '最近总失眠，今天心情还可以。' },
      { role: 'assistant', text: '那早点睡，我陪你聊两句。' },
    ],
    workMessages: [
      { role: 'user', text: '把 OneFish 仓库的 commit abc123 测一下。' },
    ],
    workRecords: [{
      title: 'Work · 补分域',
      status: 'done',
      project: { name: 'OneFish', root: 'C:/repo/OneFish' },
      summary: '测试通过',
      openItems: ['真机验证'],
    }],
  });
  assert.equal(prompts.length, 1, '普通一天只应有一次摘要调用');
  assert.match(prompts[0], /【日常素材】/);
  assert.match(prompts[0], /【工作素材】/);
  assert.match(sectionOf(prompts[0], '【日常素材】', '【工作素材】'), /最近总失眠/);
  assert.doesNotMatch(sectionOf(prompts[0], '【日常素材】', '【工作素材】'), /OneFish|abc123/);
  assert.match(sectionOf(prompts[0], '【工作素材】'), /OneFish|abc123/);
  assert.match(sectionOf(prompts[0], '【工作素材】'), /真机验证/);
  assert.equal(result.dailyText, '- 主人最近睡眠不好');
  assert.match(result.workText, /OneFish/);
}

// 3b) 12-21 回归：模型重复工作标题时，单次调用也能合并两段
{
  const summarizer = createDaySummarizer({
    complete: async () => [
      DAILY_HEADING,
      '- 日常只有一段',
      '',
      WORK_HEADING,
      '- 工作第一段',
      '',
      WORK_HEADING,
      '- 工作第二段',
    ].join('\n'),
  });
  const result = await summarizer.summarizeSplit({
    day: '2026-12-21',
    dailyMessages: [{ role: 'user', text: '今天的日常。' }],
    workMessages: [{ role: 'user', text: '今天的工作。' }],
  });
  assert.equal(result.dailyText, '- 日常只有一段');
  assert.equal(result.workText, '- 工作第一段\n- 工作第二段');
}

// 4) 没有工作素材：工作段留空，不报错
{
  const prompts = [];
  const summarizer = createDaySummarizer({
    complete: async (prompt) => {
      prompts.push(prompt);
      return `${DAILY_HEADING}\n- 主人想吃火锅\n\n${WORK_HEADING}\n`;
    },
  });
  const result = await summarizer.summarizeSplit({
    day: '2026-12-06',
    dailyMessages: [{ role: 'user', text: '今天想吃火锅。' }],
  });
  assert.equal(prompts.length, 1);
  assert.match(sectionOf(prompts[0], '【工作素材】'), /空：当天没有工作素材/);
  assert.equal(result.dailyText, '- 主人想吃火锅');
  assert.equal(result.workText, '');
}

// 4b) 没有工作素材且模型只回日常标题：空域标题省略也成功
{
  const prompts = [];
  const summarizer = createDaySummarizer({
    complete: async (prompt) => {
      prompts.push(prompt);
      return `${DAILY_HEADING}\n- 主人想吃火锅`;
    },
  });
  const result = await summarizer.summarizeSplit({
    day: '2026-12-06',
    dailyMessages: [{ role: 'user', text: '今天想吃火锅。' }],
  });
  assert.equal(prompts.length, 1);
  assert.equal(result.dailyText, '- 主人想吃火锅');
  assert.equal(result.workText, '');
}

// 5) 没有日常素材但有工作：日常段写固定占位
{
  const summarizer = createDaySummarizer({
    complete: async () => `${DAILY_HEADING}\n\n${WORK_HEADING}\n- OneFish 完成测试`,
  });
  const result = await summarizer.summarizeSplit({
    day: '2026-12-06',
    workMessages: [{ role: 'user', text: 'OneFish 的测试跑完了。' }],
  });
  assert.equal(result.dailyText, DAILY_PLACEHOLDER);
  assert.match(result.workText, /OneFish/);
}

// 5b) 没有日常素材且模型只回工作标题：空域标题省略也成功
{
  const summarizer = createDaySummarizer({
    complete: async () => `${WORK_HEADING}\n- OneFish 完成测试`,
  });
  const result = await summarizer.summarizeSplit({
    day: '2026-12-06',
    workMessages: [{ role: 'user', text: 'OneFish 的测试跑完了。' }],
  });
  assert.equal(result.dailyText, DAILY_PLACEHOLDER);
  assert.equal(result.workText, '- OneFish 完成测试');
}

// 6) 素材非空但对应段为空：失败
{
  const workEmpty = createDaySummarizer({
    complete: async () => `${DAILY_HEADING}\n- 有日常\n\n${WORK_HEADING}\n`,
  });
  await assert.rejects(
    () => workEmpty.summarizeSplit({
      day: '2026-12-06',
      workMessages: [{ role: 'user', text: 'OneFish 的工作。' }],
    }),
    /工作素材非空但工作段为空/,
  );

  const dailyEmpty = createDaySummarizer({
    complete: async () => `${DAILY_HEADING}\n\n${WORK_HEADING}\n- 有工作`,
  });
  await assert.rejects(
    () => dailyEmpty.summarizeSplit({
      day: '2026-12-06',
      dailyMessages: [{ role: 'user', text: '今天的日常。' }],
      workMessages: [{ role: 'user', text: 'OneFish 的工作。' }],
    }),
    /日常素材非空但日常段为空/,
  );
}

// 6b) 有素材但缺所需标题：仍然失败，并指出缺哪个标题
{
  const bothMissingWork = createDaySummarizer({
    complete: async () => `${DAILY_HEADING}\n- 只有日常`,
  });
  await assert.rejects(
    () => bothMissingWork.summarizeSplit({
      day: '2026-12-06',
      dailyMessages: [{ role: 'user', text: '今天的日常。' }],
      workMessages: [{ role: 'user', text: 'OneFish 的工作。' }],
    }),
    /缺【工作内容摘要】/,
  );

  const dailyOnlyMissingDaily = createDaySummarizer({
    complete: async () => `${WORK_HEADING}\n- 只有工作`,
  });
  await assert.rejects(
    () => dailyOnlyMissingDaily.summarizeSplit({
      day: '2026-12-06',
      dailyMessages: [{ role: 'user', text: '今天的日常。' }],
    }),
    /缺【日常对话摘要】/,
  );

  const workOnlyMissingWork = createDaySummarizer({
    complete: async () => `${DAILY_HEADING}\n- 只有日常`,
  });
  await assert.rejects(
    () => workOnlyMissingWork.summarizeSplit({
      day: '2026-12-06',
      workMessages: [{ role: 'user', text: 'OneFish 的工作。' }],
    }),
    /缺【工作内容摘要】/,
  );

  const repeatedWorkMissingDaily = createDaySummarizer({
    complete: async () => `${WORK_HEADING}\n- 工作一\n${WORK_HEADING}\n- 工作二`,
  });
  await assert.rejects(
    () => repeatedWorkMissingDaily.summarizeSplit({
      day: '2026-12-06',
      dailyMessages: [{ role: 'user', text: '今天的日常。' }],
      workMessages: [{ role: 'user', text: 'OneFish 的工作。' }],
    }),
    /缺【日常对话摘要】/,
    '重复工作标题不能代替缺失的日常标题',
  );
}

// 7) 分块：两域各自切块、各自合并，不在混合原文上切
{
  const DAILY_TOKEN = '日常独有串-柑橘';
  const WORK_TOKEN = '工作独有串-OneFish-abc123';
  const prompts = [];
  const summarizer = createDaySummarizer({
    chunkChars: 80,
    maxChars: 400,
    workMaxChars: 400,
    complete: async (prompt) => {
      prompts.push(prompt);
      const dailySection = sectionOf(prompt, '【日常素材】', '【工作素材】');
      const workSection = sectionOf(prompt, '【工作素材】');
      assert.ok(
        !(dailySection.includes(DAILY_TOKEN) && workSection.includes(WORK_TOKEN)),
        '同一次调用不能同时拿到两域原文',
      );
      const daily = dailySection.includes(DAILY_TOKEN) || dailySection.includes('日常要点')
        ? '- 日常要点：柑橘'
        : '';
      const work = workSection.includes(WORK_TOKEN) || workSection.includes('工作要点')
        ? '- 工作要点：OneFish abc123'
        : '';
      return `${DAILY_HEADING}\n${daily}\n\n${WORK_HEADING}\n${work}`;
    },
  });

  const dailyMessages = Array.from({ length: 5 }, (_, index) => ({
    role: 'user',
    text: `${DAILY_TOKEN} 第 ${index + 1} 条日常消息，内容够长才能切块。`,
  }));
  const workMessages = Array.from({ length: 3 }, (_, index) => ({
    role: 'user',
    text: `${WORK_TOKEN} 第 ${index + 1} 条工作消息，内容够长才能切块。`,
  }));

  const result = await summarizer.summarizeSplit({
    day: '2026-12-06',
    dailyMessages,
    workMessages,
    workRecords: [{
      title: `Work · 分块`,
      project: { name: 'OneFish' },
      summary: `${WORK_TOKEN} 的记录`,
      files: ['package/onefish-core/lib/core/application/day-summary.js'],
    }],
  });

  assert.ok(prompts.length > 2, `应分块并合并，实际调用 ${prompts.length} 次`);
  assert.ok(prompts.every((prompt) => !(prompt.includes(DAILY_TOKEN) && prompt.includes(WORK_TOKEN))),
    '任何一次 prompt 都不能同时出现两域原文');
  assert.match(result.dailyText, /日常要点|柑橘/);
  assert.match(result.workText, /工作要点|OneFish/);
}

// 7b) 分块路径：空域标题省略也能成功（对应 12-20 的 summarizeDomain 场景）
{
  const dailyPrompts = [];
  const dailyOnly = createDaySummarizer({
    chunkChars: 80,
    maxChars: 400,
    complete: async (prompt) => {
      dailyPrompts.push(prompt);
      return `${DAILY_HEADING}\n- 日常要点：柑橘`;
    },
  });
  const dailyMessages = Array.from({ length: 5 }, (_, index) => ({
    role: 'user',
    text: `日常分块独有-柑橘 第 ${index + 1} 条，内容够长才能切块。`,
  }));
  const dailyResult = await dailyOnly.summarizeSplit({ day: '2026-12-06', dailyMessages });
  assert.ok(dailyPrompts.length > 1, `日常应分块/合并，实际调用 ${dailyPrompts.length} 次`);
  assert.match(dailyResult.dailyText, /柑橘/);
  assert.equal(dailyResult.workText, '');

  const workPrompts = [];
  const workOnly = createDaySummarizer({
    chunkChars: 80,
    maxChars: 400,
    workMaxChars: 400,
    complete: async (prompt) => {
      workPrompts.push(prompt);
      return `${WORK_HEADING}\n- 工作要点：OneFish abc123`;
    },
  });
  const workMessages = Array.from({ length: 5 }, (_, index) => ({
    role: 'user',
    text: `工作分块独有-OneFish 第 ${index + 1} 条，内容够长才能切块。`,
  }));
  const workResult = await workOnly.summarizeSplit({ day: '2026-12-06', workMessages });
  assert.ok(workPrompts.length > 1, `工作应分块/合并，实际调用 ${workPrompts.length} 次`);
  assert.equal(workResult.dailyText, DAILY_PLACEHOLDER);
  assert.match(workResult.workText, /OneFish/);

  const missingDaily = createDaySummarizer({
    chunkChars: 80,
    complete: async () => `${WORK_HEADING}\n- 只有工作`,
  });
  await assert.rejects(
    () => missingDaily.summarizeSplit({
      day: '2026-12-06',
      dailyMessages: Array.from({ length: 5 }, (_, index) => ({
        role: 'user',
        text: `日常分块缺标题 第 ${index + 1} 条，内容够长才能切块。`,
      })),
    }),
    /缺【日常对话摘要】/,
  );
}

// 7c) 分块/合并路径：同域标题重复不报错，分段内容都保留
{
  const dailyPrompts = [];
  const dailyOnly = createDaySummarizer({
    chunkChars: 80,
    maxChars: 500,
    complete: async (prompt) => {
      dailyPrompts.push(prompt);
      return `${DAILY_HEADING}\n- 日常一：柑橘\n${DAILY_HEADING}\n- 日常二：柑橘`;
    },
  });
  const dailyMessages = Array.from({ length: 5 }, (_, index) => ({
    role: 'user',
    text: `日常分块重复标题 第 ${index + 1} 条，内容够长才能切块。`,
  }));
  const dailyResult = await dailyOnly.summarizeSplit({ day: '2026-12-06', dailyMessages });
  assert.ok(dailyPrompts.length > 1, `日常应分块/合并，实际调用 ${dailyPrompts.length} 次`);
  assert.match(dailyResult.dailyText, /日常一：柑橘[\s\S]*日常二：柑橘/);
  assert.equal(dailyResult.workText, '');

  const workPrompts = [];
  const workOnly = createDaySummarizer({
    chunkChars: 80,
    maxChars: 500,
    workMaxChars: 500,
    complete: async (prompt) => {
      workPrompts.push(prompt);
      return `${WORK_HEADING}\n- 工作一：OneFish\n${WORK_HEADING}\n- 工作二：abc123`;
    },
  });
  const workMessages = Array.from({ length: 5 }, (_, index) => ({
    role: 'user',
    text: `工作分块重复标题 第 ${index + 1} 条，内容够长才能切块。`,
  }));
  const workResult = await workOnly.summarizeSplit({ day: '2026-12-06', workMessages });
  assert.ok(workPrompts.length > 1, `工作应分块/合并，实际调用 ${workPrompts.length} 次`);
  assert.equal(workResult.dailyText, DAILY_PLACEHOLDER);
  assert.match(workResult.workText, /工作一：OneFish[\s\S]*工作二：abc123/);
}

// 8) prompt 协议本身：两段标题各出现一次，素材分域
{
  const prompt = splitSummaryPrompt({
    day: '2026-12-06',
    dailyTranscript: '主人：今天想休息',
    workTranscript: '- 标题：Work · x；commit：abc123',
  });
  assert.equal(prompt.split(DAILY_HEADING).length - 1, 4, '规则两行 + 段标题一行 + 输出格式一行');
  assert.equal(prompt.split(WORK_HEADING).length - 1, 4);
  assert.match(prompt, /【日常素材】\n主人：今天想休息/);
  assert.match(prompt, /【工作素材】\n- 标题：Work · x/);
}

console.log('✅ 双段摘要单元测试通过');
