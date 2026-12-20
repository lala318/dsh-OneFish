#!/usr/bin/env node
/**
 * 日会话生命周期回归：换日、封存、整理、幂等、归档。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCore } from '../lib/core/index.js';
import { dayKeyOf, dayStart } from '../lib/core/domain/day.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'onefish-session-test-'));
let now = new Date(2026, 10, 13, 12, 0, 0, 0).getTime();

const adapter = {
  createCount: 0,
  historyCalls: 0,
  archived: [],
  injected: [],
  workspaceCalls: 0,
  async ensureWorkspace({ path: workspacePath, title }) {
    this.workspaceCalls += 1;
    this.workspaceArgs = { workspacePath, title };
    return { workspaceId: 'workspace-onefish', workspaceTitle: title, workspacePath };
  },
  async createDaily({ preset, day, workspaceId }) {
    this.createCount += 1;
    this.lastWorkspaceId = workspaceId;
    return {
      sessionId: `session-test-${this.createCount}`,
      preset: preset || 'onefish-core',
      day,
      workspaceAttached: Boolean(workspaceId),
      workspaceAttachError: '',
    };
  },
  async injectContext(sessionId, text, options = {}) {
    this.injected.push({ sessionId, text, options });
    return { seq: this.injected.length };
  },
  async history() {
    this.historyCalls += 1;
    return [
      { event: { type: 'user/message', seq: 1, at: now - 1000, data: { role: 'user', content: [{ type: 'text', text: '今天聊了日会话。' }] } } },
      { event: { type: 'assistant/message', seq: 2, at: now, data: { message: { role: 'assistant', content: [{ type: 'text', text: '记下了。' }] } } } },
    ];
  },
  async archive(sessionId) {
    this.archived.push(sessionId);
  },
};

try {
  // 04:00 逻辑日
  assert.equal(dayKeyOf(new Date(2026, 10, 13, 3, 59).getTime()), '2026-11-12');
  assert.equal(dayKeyOf(new Date(2026, 10, 13, 4, 0).getTime()), '2026-11-13');
  assert.equal(dayStart('2026-11-13'), new Date(2026, 10, 13, 4, 0, 0, 0).getTime());

  const consolidatedCalls = [];
  const summaryPrompts = [];
  const classifyPrompts = [];
  const core = createCore({
    home: temp,
    repoRoot: path.resolve(import.meta.dirname, '../..'),
    sessionAdapter: adapter,
    memoryOrganizer: { organize: async ({ day, digest }) => { consolidatedCalls.push({ day, digest }); return '整理完成'; } },
    memoryComplete: async (prompt) => {
      const text = String(prompt);
      if (text.includes('【待分类消息】')) {
        classifyPrompts.push(text);
        const ids = [...text.matchAll(/^\[([^\]]+)\]/gm)].map((match) => match[1]);
        return JSON.stringify({ messages: ids.map((id) => ({ id, kind: 'daily' })) });
      }
      summaryPrompts.push(text);
      return '【日常对话摘要】\n- 今天聊了日会话\n\n【工作内容摘要】\n';
    },
    now: () => now,
    config: { autoConsolidate: false, consolidateOnBootstrap: false, rolloverHour: 4, workspacePath: temp, workspaceTitle: 'onefish' },
  });

  await core.memory.add({ text: '我是测试核心', tier: 'core', kind: 'fact', halfLifeDays: -1, topicCategory: 'other', sourceRefs: [{ day: '2026-11-13', kind: 'manual' }] });
  await core.memory.add({ text: '近期偏好是简洁', tier: 'active', kind: 'preference', halfLifeDays: 30, topicCategory: 'preference', topic: '回答风格', sourceRefs: [{ day: '2026-11-13', kind: 'manual' }] });

  const first = await core.session.ensureToday();
  assert.equal(first.day, '2026-11-13');
  assert.equal(first.sessionId, 'session-test-1');
  assert.equal(first.workspaceId, 'workspace-onefish');
  assert.equal(first.workspaceTitle, 'onefish');
  assert.equal(adapter.lastWorkspaceId, 'workspace-onefish');
  assert.equal(adapter.workspaceCalls, 1);
  assert.equal(first.bootPackAt, 0, '开机包应等待第一个 pre-step');
  assert.equal(first.bootPackStatus, 'pending');

  const prepared = await core.session.prepareContext({
    sessionId: 'session-test-1',
    turn: 1,
    step: 1,
    userText: '今天聊了日会话。',
    hasUserMessage: true,
  });
  assert.deepEqual(prepared.parts.map((part) => part.kind), ['boot', 'time']);
  const boot = prepared.parts.find((part) => part.kind === 'boot');
  assert.match(boot.text, /【OneFish 开机包】2026-11-13/);
  assert.match(boot.text, /我是测试核心/);
  assert.match(boot.text, /近期偏好是简洁/);
  assert.match(boot.text, /【人格卡】/);
  assert.match(prepared.parts.find((part) => part.kind === 'time').text, /【当前时间】/);
  assert.equal(core.session.current().bootPackStatus, 'injecting');
  assert.equal(core.session.current().lastTimestampTurn, 1);

  const confirmed = core.session.confirmBootPack({ sessionId: 'session-test-1', chars: boot.text.length });
  assert.equal(confirmed.bootPackStatus, 'injected');
  assert.ok(confirmed.bootPackAt > 0);
  assert.equal(confirmed.bootPackChars, boot.text.length);

  // 后续每一轮只准备时间戳；同一 turn 不重复。
  const timed = await core.session.prepareContext({
    sessionId: 'session-test-1',
    turn: 2,
    step: 1,
    userText: '再来一句',
    hasUserMessage: true,
  });
  assert.deepEqual(timed.parts.map((part) => part.kind), ['time']);
  assert.equal(core.session.current().lastTimestampTurn, 2);
  assert.equal(await core.session.prepareContext({
    sessionId: 'session-test-1',
    turn: 2,
    step: 1,
    userText: '再来一句',
    hasUserMessage: true,
  }), null);

  assert.equal(first.created, true);
  assert.equal(core.session.stats().active, true);
  assert.equal(core.session.current().status, 'active');
  assert.equal(core.session.stats().day, '2026-11-13');
  assert.equal(adapter.createCount, 1);

  const same = await core.session.ensureToday();
  assert.equal(same.reused, true);
  assert.equal(adapter.createCount, 1);

  // 上次进程死在注入中间：injecting 过期后要能回到 pending，而不是卡一整天
  const indexPath = path.join(temp, 'state', 'session-index.json');
  const brokenIndex = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  brokenIndex.active.bootPackStatus = 'injecting';
  brokenIndex.active.bootPackInjectingAt = now - 5 * 60_000;
  brokenIndex.active.bootPackAt = 0;
  brokenIndex.active.bootPackChars = 0;
  fs.writeFileSync(indexPath, `${JSON.stringify(brokenIndex, null, 2)}\n`, 'utf8');
  const recovered = await core.session.ensureToday();
  assert.equal(recovered.bootPackStatus, 'pending', 'stale injecting 要恢复成 pending');
  assert.equal(recovered.bootPackInjectingAt, 0);

  core.session.noteActivity('session-test-1', { type: 'user/message' });
  assert.equal(core.session.current().eventCount, 1);

  // 换日：旧会话封存，新会话创建
  now = new Date(2026, 10, 14, 12, 0, 0, 0).getTime();
  const second = await core.session.ensureToday();
  assert.equal(second.day, '2026-11-14');
  assert.equal(second.sessionId, 'session-test-2');
  assert.equal(second.bootPackStatus, 'pending');
  const secondPrepared = await core.session.prepareContext({
    sessionId: 'session-test-2',
    turn: 1,
    step: 1,
    userText: '新的一天。',
    hasUserMessage: true,
  });
  assert.deepEqual(secondPrepared.parts.map((part) => part.kind), ['boot', 'time']);
  assert.match(secondPrepared.parts[0].text, /【OneFish 开机包】2026-11-14/);
  core.session.confirmBootPack({ sessionId: 'session-test-2', chars: secondPrepared.parts[0].text.length });
  assert.equal(core.session.current().bootPackStatus, 'injected');
  assert.equal(core.session.stats().pending, 1);
  assert.equal(adapter.createCount, 2);
  assert.equal(core.session.stats().pending, 1);
  assert.equal(core.session.status().recent.find((item) => item.day === '2026-11-13').status, 'pending');

  // 整理旧会话：写档案 + 摘要
  const archived = await core.session.archiveDay('2026-11-13');
  assert.ok(archived.archivedAt);
  assert.deepEqual(adapter.archived, ['session-test-1']);
  const consolidated = await core.session.consolidateDay('2026-11-13');
  assert.equal(consolidated.count, 2);
  assert.equal(adapter.historyCalls, 1);
  assert.ok(fs.existsSync(consolidated.archivePath));
  assert.ok(fs.existsSync(consolidated.digestPath));
  assert.match(core.archive.readDigest('2026-11-13'), /今天聊了日会话/);
  const hits = core.archive.search('日会话');
  assert.ok(hits.some((hit) => hit.role === 'user' && /日会话/.test(hit.text)));
  assert.equal(core.session.stats().pending, 0);
  assert.equal(core.session.stats().consolidated, 1);
  assert.equal(core.memory.stats().lastMaintainedDay, '2026-11-13');
  assert.equal(consolidatedCalls.length, 1);
  assert.equal(consolidatedCalls[0].day, '2026-11-13');
  assert.match(consolidatedCalls[0].digest, /今天聊了日会话/);
  assert.deepEqual(core.archive.listDays(), ['2026-11-13']);
  // 日终压缩：生成当日要点并落盘，开机包会优先读它
  assert.equal(classifyPrompts.length, 1, '分类应先跑一次模型');
  assert.equal(summaryPrompts.length, 1, '日常 / 工作两段在一次摘要调用里完成');
  assert.equal(core.archive.readSummary('2026-11-13').text, '- 今天聊了日会话');

  // 幂等：不重复读历史，也不重复压缩
  const again = await core.session.consolidateDay('2026-11-13');
  assert.equal(again.skipped, true);
  assert.equal(adapter.historyCalls, 1);
  assert.equal(classifyPrompts.length, 1);
  assert.equal(summaryPrompts.length, 1);

  // 回收：归档当前会话，状态转 retired
  const retired = await core.session.retire('session-test-2');
  assert.equal(retired.status, 'retired');
  assert.deepEqual(adapter.archived, ['session-test-1', 'session-test-2']);
  assert.equal(core.session.stats().active, false);
  assert.equal(core.session.stats().retired, 1);

  // 回收不等于丢掉：补整理会把那天写进档案并跑完记忆/摘要
  await core.session.runPending();
  const retiredEntry = core.session.status().recent.find((item) => item.day === '2026-11-14');
  assert.equal(retiredEntry.status, 'consolidated');
  assert.ok(fs.existsSync(retiredEntry.archivePath), '回收后的那天也要有档案');
  assert.ok(retiredEntry.consolidatedAt > 0);
  assert.equal(core.session.stats().consolidated, 2);

  // 派生步骤失败：退回 pending 并允许重试（旧代码会永久标成已整理）
  const temp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'onefish-session-retry-'));
  let failConsolidate = true;
  const adapter2 = {
    createCount: 0,
    async createDaily() { this.createCount += 1; return { sessionId: `retry-${this.createCount}`, workspaceAttached: true }; },
    async injectContext() { return { seq: 1 }; },
    async history() {
      return [{ event: { type: 'user/message', seq: 1, at: now, data: { role: 'user', content: [{ type: 'text', text: '重试测试' }] } } }];
    },
    async archive() {},
  };
  try {
    now = new Date(2026, 10, 15, 12, 0, 0, 0).getTime();
    const retryCore = createCore({
      home: temp2,
      repoRoot: path.resolve(import.meta.dirname, '../..'),
      sessionAdapter: adapter2,
      memoryOrganizer: { organize: async () => { if (failConsolidate) throw new Error('model down'); return '整理完成'; } },
      now: () => now,
      config: { autoConsolidate: false, consolidateOnBootstrap: false, rolloverHour: 4, workspacePath: temp2, workspaceTitle: 'onefish' },
    });
    await retryCore.session.ensureToday();
    now = new Date(2026, 10, 16, 12, 0, 0, 0).getTime();
    await retryCore.session.ensureToday();
    const incomplete = await retryCore.session.consolidateDay('2026-11-15');
    assert.equal(incomplete.incomplete, true);
    assert.match(incomplete.failures.join(' '), /记忆整理/);
    assert.equal(retryCore.session.status().recent.find((item) => item.day === '2026-11-15').status, 'pending');

    failConsolidate = false;
    const retried = await retryCore.session.consolidateDay('2026-11-15');
    assert.equal(retried.status, 'consolidated');
    const retriedEntry = retryCore.session.status().recent.find((item) => item.day === '2026-11-15');
    assert.ok(retriedEntry.memoryConsolidatedAt > 0);
    assert.ok(retriedEntry.consolidatedAt > 0);
  } finally {
    fs.rmSync(temp2, { recursive: true, force: true });
  }

  console.log('✅ 日会话生命周期测试通过');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
