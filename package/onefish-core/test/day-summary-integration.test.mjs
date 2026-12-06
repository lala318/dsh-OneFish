#!/usr/bin/env node
/**
 * 日摘要接线回归：真实的 createDshCompletion + createDaySummarizer 必须能跑通。
 *
 * 之前的 bug：day-summary 传字符串、completion 只认 {system,user}，于是每次
 * 日终都发出一条空白 prompt，DSH 拒绝，摘要永远生不出来。这个测试把两边按
 * 生产接线接在一起，防止再退化。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCore } from '../lib/core/index.js';
import { createDshCompletion } from '../lib/core/adapters/dsh/completion.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'onefish-day-summary-integration-'));
let now = new Date(2026, 11, 1, 12, 0, 0, 0).getTime();

const prompts = [];
let activePrompt = '';
const sessionController = {
  async create() { return { sessionId: `summary-${prompts.length + 1}` }; },
  async rename() {},
  async prompt(request) {
    const text = request.content?.[0]?.text || '';
    assert.ok(text.trim(), 'prompt 不能是空白');
    activePrompt = text;
    prompts.push(text);
  },
  async events() {
    let answer = '【日常对话摘要】\n- 今天定下了召回方案\n\n【工作内容摘要】\n';
    if (activePrompt.includes('【待分类消息】')) {
      const ids = [...activePrompt.matchAll(/^\[([^\]]+)\]/gm)].map((match) => match[1]);
      answer = JSON.stringify({ messages: ids.map((id) => ({ id, kind: 'daily' })) });
    }
    return {
      records: [{
        event: {
          type: 'assistant/message',
          data: { message: { role: 'assistant', content: [{ type: 'text', text: answer }] } },
        },
      }],
    };
  },
};

const archived = [];
const workspaceRegistry = {
  async resolveByPath() { return { id: 'ws-summary' }; },
  async archiveSession(sessionId) { archived.push(sessionId); },
};

const adapter = {
  createCount: 0,
  async createDaily() { this.createCount += 1; return { sessionId: `daily-${this.createCount}`, workspaceAttached: true }; },
  async injectContext() { return { seq: 1 }; },
  async history() {
    return [
      { event: { type: 'user/message', seq: 1, at: now, data: { role: 'user', content: [{ type: 'text', text: '我们定一下召回方案。' }] } } },
      { event: { type: 'assistant/message', seq: 2, at: now, data: { message: { role: 'assistant', content: [{ type: 'text', text: '行，先做词面兜底。' }] } } } },
    ];
  },
  async archive() {},
};

try {
  const completion = createDshCompletion({
    sessionController,
    workspaceRegistry,
    cwd: temp,
    logger: () => {},
  });

  const core = createCore({
    home: temp,
    repoRoot: path.resolve(import.meta.dirname, '../..'),
    sessionAdapter: adapter,
    memoryComplete: completion.complete,
    now: () => now,
    config: { autoConsolidate: false, consolidateOnBootstrap: false, rolloverHour: 4, workspacePath: temp, workspaceTitle: 'onefish' },
  });

  await core.session.ensureToday(); // 2026-12-01
  now = new Date(2026, 11, 2, 12, 0, 0, 0).getTime();
  await core.session.ensureToday(); // 封存 12-01

  const result = await core.session.consolidateDay('2026-12-01');
  assert.equal(result.status, 'consolidated');

  assert.equal(prompts.length, 2, '一次分类 + 一次双段摘要');
  assert.match(prompts[0], /【待分类消息】/);
  assert.match(prompts[1], /【日常素材】/);
  assert.match(prompts[1], /我们定一下召回方案/);

  const summary = core.archive.readSummary('2026-12-01');
  assert.equal(summary?.text, '- 今天定下了召回方案');
  assert.equal(core.archive.summaryStatus('2026-12-01').status, 'done');
  assert.equal(fs.existsSync(path.join(temp, 'archive', 'digests', '2026-12-01.summary.error.md')), false);

  // 档案有 revision 时，readDay 要读最新那份，而不是永远读 base
  core.archive.consolidateDay({
    day: '2026-12-01',
    sessionId: 'daily-1',
    records: [
      { type: 'user/message', data: { message: { role: 'user', content: [{ type: 'text', text: '补了一句话' }] } } },
    ],
  });
  const latest = core.archive.readDay('2026-12-01');
  assert.equal(latest.length, 1);
  assert.match(JSON.stringify(latest[0]), /补了一句话/, 'readDay 应读到最新 revision');

  console.log('✅ 日摘要接线测试通过');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
