#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createReminderStore } from '../lib/core/adapters/fs/reminder-store.js';
import { createReminderService } from '../lib/core/application/reminders.js';
import { createPromptScheduler, buildReminderPrompt } from '../lib/core/application/prompt-scheduler.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'onefish-prompt-scheduler-'));
let now = Date.parse('2026-11-29T12:00:00Z');
const paths = { reminderFile: path.join(temp, 'state', 'self-reminders.json') };
const reminders = createReminderService({ store: createReminderStore({ paths }), now: () => now });
const own = reminders.forComponent('self-reminder');
const prompts = [];
let activityAt = now - 2 * 60_000;
let idleChecks = 0;
let releasePrompt;
let markPromptEntered;
const promptGate = new Promise((resolve) => { releasePrompt = resolve; });
const promptEntered = new Promise((resolve) => { markPromptEntered = resolve; });

try {
  assert.match(buildReminderPrompt([{ dueAt: now, text: '继续分析' }]), /不要把这条记事当成需要主动通知主人的要求/);
  assert.match(buildReminderPrompt([{ dueAt: now, text: '继续分析' }]), /继续分析/);
  await own.add({ dueAt: now, text: '继续实现定时记事' });

  const scheduler = createPromptScheduler({
    reminders,
    idle: { async check() { idleChecks += 1; return { fired: true, manual: true }; } },
    session: { current: () => ({ sessionId: 's1', lastActivityAt: activityAt }) },
    now: () => now,
    prompt: async (request) => {
      prompts.push(request);
      markPromptEntered();
      await promptGate;
      return { accepted: true };
    },
  });

  const active = await scheduler.check({ allowIdle: true });
  assert.equal(active.reason, 'conversation-active');
  assert.equal(active.quietForMs, 2 * 60_000);
  assert.equal(idleChecks, 0, '有待处理记事时不与空闲提醒竞争');
  assert.equal(prompts.length, 0);

  now += 60_000;
  activityAt = now - 3 * 60_000;
  const firstRun = scheduler.check({ allowIdle: true });
  await promptEntered;
  const overlap = await scheduler.check({ allowIdle: true });
  assert.equal(overlap.reason, 'busy');
  assert.equal(prompts.length, 1, '共享互斥保证只有一个并行投递');
  assert.equal(prompts[0].sessionId, 's1');
  assert.equal(prompts[0].reason, 'self-reminder');
  assert.ok(prompts[0].requestId);
  assert.match(prompts[0].text, /继续实现定时记事/);
  releasePrompt();
  const sent = await firstRun;
  assert.equal(sent.fired, true);
  assert.equal(sent.kind, 'reminder');
  assert.equal(sent.count, 1);
  assert.equal(idleChecks, 0, '投递记事的本轮跳过空闲提醒');
  assert.equal(own.list().length, 0);

  const idle = await scheduler.check({ allowIdle: true, manualIdle: true });
  assert.equal(idle.manual, true);
  assert.equal(idleChecks, 1, '没有待处理记事时才评估空闲提醒');

  const noPromptReminder = await own.add({ dueAt: now, text: '保留待发送' });
  const noPromptScheduler = createPromptScheduler({
    reminders,
    idle: { async check() { throw new Error('不应先触发空闲'); } },
    session: { current: () => ({ sessionId: 's1', lastActivityAt: 0 }) },
    now: () => now,
    prompt: async () => { throw new Error('连接断开'); },
  });
  const failed = await noPromptScheduler.check({ allowIdle: true });
  assert.equal(failed.reason, 'prompt-failed');
  assert.equal(own.list().some((item) => item.id === noPromptReminder.id), true, '失败后记事仍可重试');

  // 投递成功、记账失败：不能把已经发出去的记事退回重发
  const flakyStore = createReminderStore({ paths: { reminderFile: path.join(temp, 'state', 'flaky.json') } });
  const flaky = createReminderService({ store: flakyStore, now: () => now });
  await flaky.forComponent('self-reminder').add({ dueAt: now, text: '记账会失败' });
  const flakyDelivered = [];
  const flakyScheduler = createPromptScheduler({
    reminders: { ...flaky, markDelivered: async () => { throw new Error('lock timeout'); } },
    idle: { async check() { throw new Error('不应先触发空闲'); } },
    session: { current: () => ({ sessionId: 's1', lastActivityAt: 0 }) },
    now: () => now,
    prompt: async (request) => { flakyDelivered.push(request); return { accepted: true }; },
  });
  const bookkeepingFailed = await flakyScheduler.check({ allowIdle: false });
  assert.equal(bookkeepingFailed.fired, true, '投递本身成功');
  assert.equal(bookkeepingFailed.bookkeepingError, 'lock timeout');
  assert.equal(flakyDelivered.length, 1);

  const secondTry = await flakyScheduler.check({ allowIdle: false });
  assert.equal(secondTry.fired, false);
  assert.equal(secondTry.reason, 'reminders-backoff');
  assert.equal(flakyDelivered.length, 1, '记账失败不能让同一条再发一次');

  // 退避/租约中的记事不能把空闲钟挡在门外
  const idleRan = [];
  const idleScheduler = createPromptScheduler({
    reminders: flaky,
    idle: { async check() { idleRan.push(1); return { fired: true, kind: 'idle' }; } },
    session: { current: () => ({ sessionId: 's1', lastActivityAt: 0 }) },
    now: () => now,
    prompt: async () => ({ accepted: true }),
  });
  const idleFired = await idleScheduler.check({ allowIdle: true });
  assert.equal(idleFired.fired, true, '到期但还在租约里的事项不应阻塞空闲钟');
  assert.equal(idleRan.length, 1);

  console.log('✅ 共享提示调度测试通过');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
