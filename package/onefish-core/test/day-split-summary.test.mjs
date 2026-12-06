#!/usr/bin/env node
/**
 * 双段摘要（ADR-0010 §3.1–§3.6）单元测试：
 *   - 两段标题严格解析：缺标题 / 重复 / 顺序 / 标题前多余内容都失败；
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
    ['日常标题重复', `${DAILY_HEADING}\n- a\n${DAILY_HEADING}\n- b\n${WORK_HEADING}\n- c`, /段标题重复/],
    ['工作标题重复', `${DAILY_HEADING}\n- a\n${WORK_HEADING}\n- b\n${WORK_HEADING}\n- c`, /段标题重复/],
    ['顺序反了', `${WORK_HEADING}\n- a\n${DAILY_HEADING}\n- b`, /顺序不对/],
    ['标题前有解释', `好的，结果如下：\n${DAILY_HEADING}\n- a\n${WORK_HEADING}\n- b`, /标题前有多余内容/],
    ['空输出', '   ', /模型返回为空/],
  ];
  for (const [label, text, pattern] of badCases) {
    assert.throws(() => parseSplitSummary(text), pattern, label);
  }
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
