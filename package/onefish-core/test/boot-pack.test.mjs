#!/usr/bin/env node
/**
 * 开机包内容回归：人格卡 / core / active / 昨日摘要 / DSH 使用说明。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCore } from '../lib/core/index.js';
import { boardSection, distillDay } from '../lib/core/application/boot-pack.js';
import { usableMessages } from '../lib/core/domain/day-messages.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'onefish-boot-pack-test-'));
const previousHome = process.env.ONEFISH_CORE_HOME;
process.env.ONEFISH_CORE_HOME = temp;
try {
  const core = createCore({ home: temp, repoRoot: path.resolve(import.meta.dirname, '../..') });
  core.persona.update('# 测试人格\n\n说话简短。\n');
  await core.memory.add({ text: '身份：我是测试核心', tier: 'core', kind: 'fact', halfLifeDays: -1, topicCategory: 'other', sourceRefs: [{ day: '2026-12-18', kind: 'manual' }] });
  await core.memory.add({ text: '偏好：先给结论', tier: 'active', kind: 'preference', halfLifeDays: 30, topicCategory: 'preference', topic: '回答方式', sourceRefs: [{ day: '2026-12-18', kind: 'manual' }] });

  core.archive.consolidateDay({
    day: '2026-11-12',
    sessionId: 'session-yesterday',
    records: [
      { event: { type: 'user/message', seq: 1, data: { role: 'user', content: '昨天在重构。' } } },
      { event: { type: 'assistant/message', seq: 2, data: { message: { role: 'assistant', content: '记下了。' } } } },
    ],
  });

  const text = core.bootPack.build({
    day: '2026-11-13',
    workspace: { workspaceTitle: 'onefish', workspacePath: 'C:/work/OneFish' },
  });

  assert.match(text, /【OneFish 开机包】2026-11-13/);
  assert.match(text, /【工作区】onefish/);
  assert.match(text, /【长期记忆】\n/);
  assert.match(text, /身份：我是测试核心/);
  assert.match(text, /【人格卡】/);
  assert.match(text, /说话简短/);
  assert.match(text, /偏好：先给结论/);
  assert.doesNotMatch(text, /【核心记忆】|【主动记忆】/, '开机包只保留单块【长期记忆】');
  assert.match(text, /【昨天 2026-11-12】/);
  assert.match(text, /昨天在重构/);
  assert.match(text, /【使用方式】/);
  assert.doesNotMatch(text, /【留言板】/, '空留言板不出段');
  assert.ok(text.length >= 200);
  assert.match(text, /消息可能来自 DSH 原生对话窗口或频道组件/);
  assert.match(text, /使用当前可用的频道发送工具/);

  // 昨天很长：大量寒暄 + 一句靠后的要紧话，开机包应挑出要紧话，而不是只取开头。
  const busy = [];
  for (let i = 0; i < 60; i += 1) {
    busy.push({ event: { type: 'user/message', seq: 10 + i, data: { role: 'user', content: i % 2 ? '哈哈哈哈哈哈哈' : `闲聊第 ${i} 句，随便说点别的事情吧` } } });
  }
  busy.push({ event: { type: 'user/message', seq: 100, data: { role: 'user', content: '我决定了，下周五前把召回门槛那个问题修完并提交' } } });
  busy.push({ event: { type: 'assistant/message', seq: 101, data: { message: { role: 'assistant', content: '记下了，周五前我会提醒你。' } } } });
  core.archive.consolidateDay({ day: '2026-11-14', sessionId: 'session-busy', records: busy });
  const busyText = core.bootPack.build({ day: '2026-11-15' });
  assert.match(busyText, /【昨天 2026-11-14】/);
  assert.match(busyText, /我决定了，下周五前把召回门槛/);
  assert.match(busyText, /共 62 条消息/);
  assert.doesNotMatch(busyText, /哈哈哈哈哈哈哈/, '寒暄不该占开机包');
  assert.equal(distillDay([{ role: 'user', text: '嗯' }, { role: 'user', text: '好的' }]), '');
  assert.deepEqual(
    usableMessages([
      { role: 'user', text: '【当前时间】2026-12-03 12:00:00 周四' },
      { role: 'user', text: '【记忆召回】可能相关的旧记忆' },
      { role: 'user', text: '真正的话' },
    ]).map((message) => message.text),
    ['真正的话'],
    '时间戳/召回这类注入消息不能被当成用户原话',
  );

  // 有压缩稿时，开机包用压缩稿，不再挑原文。
  core.archive.writeSummary('2026-11-14', { text: '- 主人决定周五前修完召回门槛\n- 助手答应周五前提醒进度', sourceHash: 'abc' });
  assert.deepEqual(core.archive.readSummary('2026-11-14'), { text: '- 主人决定周五前修完召回门槛\n- 助手答应周五前提醒进度', sourceHash: 'abc' });
  const summaryText = core.bootPack.build({ day: '2026-11-15' });
  assert.match(summaryText, /【昨天 2026-11-14】\n- 主人决定周五前修完召回门槛/);
  assert.doesNotMatch(summaryText, /共 62 条消息/, '有压缩稿时不该再用规则挑重点');
  assert.equal(core.archive.readSummary('2026-11-30'), null);
  // 设置页要看的状态：有压缩稿 → source=summary；压缩失败 → 带原因；成功后失败记录被清掉
  assert.deepEqual(core.bootPack.describe({ day: '2026-11-15' }).source, 'summary');
  assert.equal(core.bootPack.describe({ day: '2026-11-15' }).summary.status, 'done');
  core.archive.writeSummaryError('2026-11-19', 'model timeout');
  const failed = core.bootPack.describe({ day: '2026-11-20' });
  assert.equal(failed.summary.status, 'failed');
  assert.equal(failed.summary.error, 'model timeout');
  assert.notEqual(failed.source, 'summary');
  core.archive.writeSummary('2026-11-19', { text: '- 补上了', sourceHash: 'def' });
  assert.equal(core.archive.summaryStatus('2026-11-19').status, 'done');
  assert.equal(core.bootPack.describe({ day: '2026-11-30' }).summary.status, 'none');

  // 留言板：有内容时在【时间】之后、【长期记忆】之前，原文照搬并保留内部换行。
  core.board.write({ text: '昨天没说完的话\n  今天打算碰的话题' });
  const withBoard = core.bootPack.build({ day: '2026-11-15' });
  const timeAt = withBoard.indexOf('【时间】');
  const boardAt = withBoard.indexOf('【留言板】');
  const coreMemoryAt = withBoard.indexOf('【长期记忆】\n');
  assert.ok(timeAt >= 0 && boardAt > timeAt && coreMemoryAt > boardAt, '【留言板】应在【时间】之后、【长期记忆】之前');
  assert.equal(
    withBoard.slice(boardAt, coreMemoryAt),
    '【留言板】\n昨天没说完的话\n  今天打算碰的话题\n\n',
    '留言板原文照搬（含内部换行和缩进），紧跟长期记忆',
  );
  assert.match(withBoard, /人格卡和【长期记忆】已经在本开机包里；【长期记忆】里的 \[kind\] 只表示类别，不是优先级；需要更多时用 mcp__onefish-core__memory_search。/);
  assert.match(withBoard, /留言板用 mcp__onefish-core__board_read \/ board_write 读写。/);
  assert.equal(boardSection(''), '', '空文本不出段');
  assert.equal(boardSection('   \n '), '', '纯空白不出段');

  const emojiBoard = boardSection('😀'.repeat(400));
  assert.ok(emojiBoard.includes('😀'.repeat(400)), '开机包不能按 UTF-16 截断 emoji 留言');
  assert.equal(Array.from(emojiBoard).length, 406);

  // 异常超长：整段兜底 420 字（按码点计），截断加「…」。
  const capped = boardSection('长'.repeat(500));
  assert.equal(Array.from(capped).length, 420);
  assert.equal(capped.length, 420);
  assert.ok(capped.endsWith('…'));
  assert.match(capped, /^【留言板】\n长长/);

  console.log('✅ 开机包测试通过');
} finally {
  if (previousHome === undefined) delete process.env.ONEFISH_CORE_HOME;
  else process.env.ONEFISH_CORE_HOME = previousHome;
  fs.rmSync(temp, { recursive: true, force: true });
}
