#!/usr/bin/env node
/**
 * 每轮记忆召回回归：打分兜底、跳过规则、注入时机与去重。
 * 用真实 core（临时 home）+ 假 DSH 适配器，不联网。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createCore } from '../lib/core/index.js';
import { queryTokens, lexicalRelevance, userMessageText } from '../lib/core/application/recall.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'onefish-recall-test-'));
process.on('exit', () => {
  try { fs.rmSync(temp, { recursive: true, force: true }); } catch {}
});
const now = new Date(2026, 10, 19, 22, 50, 0, 0).getTime();
const memoryBase = { halfLifeDays: 30, topicCategory: 'other', sourceRefs: [{ day: '2026-11-19', kind: 'manual' }] };

function makeAdapter() {
  return {
    injected: [],
    async ensureWorkspace({ path: workspacePath, title }) {
      return { workspaceId: 'workspace-onefish', workspaceTitle: title, workspacePath };
    },
    async createDaily({ preset, day }) {
      return { sessionId: 'session-recall-1', preset: preset || 'onefish-core', day, workspaceAttached: true, workspaceAttachError: '' };
    },
    async injectContext(sessionId, text, options = {}) {
      this.injected.push({ sessionId, text, options });
      return { seq: this.injected.length };
    },
    async history() { return []; },
    async archive() {},
  };
}

let coreCase = 0;
function createTestCore(adapter, config = {}) {
  // 每个用例独立的数据根：session-index 会记 lastTimestampTurn / lastRecallTurn，
  // 共用目录会让后面的用例误以为“这一轮已经注入过”。
  coreCase += 1;
  const home = path.join(temp, `case-${coreCase}`);
  fs.mkdirSync(home, { recursive: true });
  return createCore({
    home,
    repoRoot: path.resolve(import.meta.dirname, '../..'),
    sessionAdapter: adapter,
    now: () => now,
    config: {
      autoConsolidate: false,
      consolidateOnBootstrap: false,
      rolloverHour: 4,
      workspacePath: home,
      workspaceTitle: 'onefish',
      ...config,
    },
  });
}

test('词面兜底打分：中文二元组 + 英文词，标签也算命中', () => {
  const tokens = queryTokens('考研数一 2027');
  assert.ok(tokens.includes('考研'));
  assert.ok(tokens.includes('数一'));
  assert.ok(tokens.includes('2027'));

  const hit = lexicalRelevance(tokens, { text: '2027 年 12 月考研，数学考数一', tags: ['考研'] });
  assert.ok(hit > 0.5, `相关记忆得分应该够高，实际 ${hit}`);
  const miss = lexicalRelevance(tokens, { text: '今天中午吃的是西红柿炒鸡蛋', tags: ['吃饭'] });
  assert.equal(miss, 0);
});

test('userMessageText：从 DSH user/message data 取文本', () => {
  assert.equal(userMessageText({ data: { role: 'user', content: [{ type: 'text', text: '早上好' }] } }), '早上好');
  assert.equal(userMessageText({ data: { content: [{ type: 'text', text: 'A' }, { type: 'image' }, { type: 'text', text: 'B' }] } }), 'A\nB');
  assert.equal(userMessageText({}), '');
});

test('召回服务：命中注入、短消息/空闲前缀不注入', async () => {
  const adapter = makeAdapter();
  const core = createTestCore(adapter);
  await core.memory.add({ text: '主人 2027 年 12 月参加考研，考数一，学校还没定', tier: 'active', kind: 'fact', tags: ['考研', '学业'], ...memoryBase });
  await core.memory.add({ text: '今天中午吃的是西红柿炒鸡蛋', tier: 'active', kind: 'fact', tags: ['吃饭'], ...memoryBase });
  // 让 tag 出现率低于默认的泛化 tag 阈值（1/20 = 5% 不超阈值），模拟真实活跃池。
  for (let index = 0; index < 18; index += 1) {
    await core.memory.add({
      text: `无关填充条目 ${index + 1}`,
      tier: 'active', kind: 'fact',
      ...memoryBase,
    });
  }

  const ok = await core.recall.build({ text: '考研数一 2027 还剩多少时间' });
  assert.equal(ok.reason, 'ok');
  assert.match(ok.text, /【记忆召回】/);
  assert.match(ok.text, /2027 年 12 月/);
  assert.ok(ok.items.length <= 3);
  assert.ok(!ok.text.includes('西红柿炒鸡蛋'), '无关记忆不该被召回');

  assert.equal((await core.recall.build({ text: '嗯' })).reason, 'short');
  const brief = await core.recall.build({ text: '考研数一' });
  assert.equal(brief.reason, 'ok', '4 字短消息也应能触发召回');
  assert.match(brief.text, /考研/);
  assert.match((await core.recall.build({ text: '【空闲】现在是 2026-11-19 22:50' })).reason, /^prefix:/);
});

test('召回服务：关闭后不产出', async () => {
  const adapter = makeAdapter();
  const core = createTestCore(adapter, { recall: { enabled: false } });
  await core.memory.add({ text: '主人 2027 年 12 月参加考研', tier: 'active', kind: 'fact', ...memoryBase });
  const built = await core.recall.build({ text: '考研的事，2027 年才考对吧' });
  assert.equal(built.reason, 'disabled');
  assert.equal(built.text, '');
});

test('召回服务：词面兜底阈值太高时不注入', async () => {
  const adapter = makeAdapter();
  const core = createTestCore(adapter, { recall: { lexicalMinScore: 0.99, minScore: 0.99 } });
  await core.memory.add({ text: '主人 2027 年 12 月参加考研，考数一', tier: 'active', kind: 'fact', ...memoryBase });
  const built = await core.recall.build({ text: '考研数一 2027 还剩多少时间' });
  assert.equal(built.reason, 'no-hit');
});

test('会话注入：首轮不召回，第二轮注入一次，同轮不重复', async () => {
  const adapter = makeAdapter();
  const core = createTestCore(adapter);
  await core.memory.add({ text: '主人 2027 年 12 月参加考研，数学考数一', tier: 'active', kind: 'fact', tags: ['考研'], ...memoryBase });
  const entry = await core.session.ensureToday();
  const id = entry.sessionId;

  const first = await core.session.prepareContext({
    sessionId: id, turn: 1, step: 1, userText: '考研数一 2027 怎么安排', hasUserMessage: true,
  });
  assert.deepEqual(first.parts.map((part) => part.kind), ['boot', 'time'], '首轮只有开机包和时间戳');
  core.session.confirmBootPack({ sessionId: id, chars: first.parts[0].text.length });
  // 首轮开机包里的条目本会话不再召回；这里再加一条没进 boot 的相关记忆验证召回。
  await core.memory.add({
    text: '主人 2027 年 12 月参加考研，数学考数一，第二轮复习', tier: 'active', kind: 'fact', tags: ['考研', '复习'], ...memoryBase,
  });

  const second = await core.session.prepareContext({
    sessionId: id, turn: 2, step: 1, userText: '考研数一 2027 怎么安排', hasUserMessage: true,
  });
  assert.deepEqual(second.parts.map((part) => part.kind), ['recall', 'time']);
  assert.match(second.parts[0].text, /【记忆召回】/);
  assert.match(second.parts[0].text, /2027 年 12 月/);
  assert.equal(core.session.current().lastRecallTurn, 2);

  const again = await core.session.prepareContext({
    sessionId: id, turn: 2, step: 1, userText: '2027 考研数一真题什么时候开始刷', hasUserMessage: true,
  });
  assert.equal(again, null, '同一轮只召回一次');
});

test('会话注入：非活动会话、非首 step、短消息/前缀不召回', async () => {
  const adapter = makeAdapter();
  const core = createTestCore(adapter);
  await core.memory.add({ text: '主人 2027 年 12 月参加考研，数学考数一', tier: 'active', kind: 'fact', tags: ['考研'], ...memoryBase });
  const entry = await core.session.ensureToday();
  const id = entry.sessionId;
  const first = await core.session.prepareContext({
    sessionId: id, turn: 1, step: 1, userText: '第一天', hasUserMessage: true,
  });
  core.session.confirmBootPack({ sessionId: id, chars: first.parts[0].text.length });

  assert.equal(await core.session.prepareContext({
    sessionId: 'another-session', turn: 2, step: 1, userText: '考研数一 2027', hasUserMessage: true,
  }), null, '非活动日会话不注入');
  assert.equal(await core.session.prepareContext({
    sessionId: id, turn: 2, step: 2, userText: '考研数一 2027', hasUserMessage: true,
  }), null, '只在本轮第一个 step 注入');

  const short = await core.session.prepareContext({
    sessionId: id, turn: 2, step: 1, userText: '嗯', hasUserMessage: true,
  });
  assert.deepEqual(short.parts.map((part) => part.kind), ['time'], '短消息只补时间戳');

  const prefixed = await core.session.prepareContext({
    sessionId: id, turn: 3, step: 1, userText: '【空闲】现在是 2026-11-19 22:50', hasUserMessage: true,
  });
  assert.deepEqual(prefixed.parts.map((part) => part.kind), ['time'], '注入前缀不触发召回');
});

test('会话注入：召回构建失败只记录，不影响时间戳', async () => {
  const adapter = makeAdapter();
  const core = createTestCore(adapter);
  await core.memory.add({ text: '主人 2027 年 12 月参加考研，数学考数一', tier: 'active', kind: 'fact', tags: ['考研'], ...memoryBase });
  const entry = await core.session.ensureToday();
  const first = await core.session.prepareContext({
    sessionId: entry.sessionId, turn: 1, step: 1, userText: '第一天', hasUserMessage: true,
  });
  core.session.confirmBootPack({ sessionId: entry.sessionId, chars: first.parts[0].text.length });
  core.recall.build = async () => { throw new Error('recall failed'); };
  const prepared = await core.session.prepareContext({
    sessionId: entry.sessionId, turn: 2, step: 1, userText: '考研数一 2027 怎么安排', hasUserMessage: true,
  });
  assert.deepEqual(prepared.parts.map((part) => part.kind), ['time']);
  assert.match(String(core.session.current().lastRecallError || ''), /recall failed/);
});
