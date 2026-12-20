#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createDshCompletion } from '../lib/core/adapters/dsh/completion.js';

const archived = [];
const prompts = [];
const controller = {
  async create() { return { sessionId: 'memory-session-1' }; },
  async rename() {},
  async prompt(request) {
    prompts.push(request.content[0].text);
    assert.equal(request.sessionId, 'memory-session-1');
  },
  async events() {
    return {
      records: [{
        event: {
          type: 'assistant/message',
          data: {
            message: {
              role: 'assistant',
              content: [
                // reasoning 不能被当成结果
                { type: 'reasoning', text: '我应该先调用 persona_get，然后再输出。' },
                { type: 'text', text: '{"ops":[]}' },
              ],
            },
          },
        },
      }],
    };
  },
};
const workspaceRegistry = {
  async resolveByPath() { return { id: 'ws-1' }; },
  async archiveSession(sessionId) { archived.push(sessionId); },
};
const completion = createDshCompletion({ sessionController: controller, workspaceRegistry, cwd: 'C:/tmp', logger: () => {} });

// 对象形式（记忆提炼）
const text = await completion.complete({ system: '你是记忆整理器', user: '整理今天' });
assert.equal(text, '{"ops":[]}', 'reasoning 不能混进结果');
assert.doesNotMatch(text, /persona_get/);
assert.equal(prompts[0], '你是记忆整理器\n\n整理今天');

// 字符串形式（日摘要）：必须被当成 user，而不是解构成两个空字段
const stringText = await completion.complete('把下面这段压成要点\n\n--- 原文开始 ---\n主人：今天聊了召回\n--- 原文结束 ---');
assert.equal(stringText, '{"ops":[]}');
assert.doesNotMatch(stringText, /persona_get/);
assert.match(prompts[1], /^把下面这段压成要点\n\n--- 原文开始 ---/);

// 空白 prompt 直接拒绝，不去建会话
await assert.rejects(() => completion.complete('   \n  '), /prompt is empty/);
assert.equal(prompts.length, 2, '空 prompt 不应发起任何 prompt');

assert.deepEqual(archived, ['memory-session-1', 'memory-session-1']);

// 每次调用可单独指定超时：prompt 的 AbortSignal 与 waitForAnswer 的 deadline 必须用同一个值。
{
  const originalNow = Date.now;
  const originalTimeout = AbortSignal.timeout;
  const seenTimeouts = [];
  let fakeNow = 1_000_000;
  Date.now = () => fakeNow;
  AbortSignal.timeout = (ms) => {
    seenTimeouts.push(ms);
    return originalTimeout.call(AbortSignal, ms);
  };
  try {
    const logs = [];
    let eventsCalls = 0;
    const timeoutController = {
      async create() { return { sessionId: 'timeout-session-1' }; },
      async rename() {},
      async prompt(request) {
        assert.equal(request.content[0].text, '摘要 prompt');
      },
      async events() {
        eventsCalls += 1;
        // 模拟逻辑时间一次走过 60 秒（不真等 60s）。
        fakeNow += 60_000;
        return { records: [] };
      },
    };
    const completionWithTimeout = createDshCompletion({
      sessionController: timeoutController,
      timeoutMs: 180_000,
      pollMs: 250,
      logger: (line) => logs.push(String(line)),
    });
    await assert.rejects(
      () => completionWithTimeout.complete('摘要 prompt', { timeoutMs: 60_000 }),
      /记忆整理会话超时：timeout-session-1/,
    );
    assert.equal(seenTimeouts[0], 60_000, 'prompt 的 AbortSignal 应使用本次调用的 60s');
    assert.equal(eventsCalls, 1, 'deadline 必须同用 60s；若仍用 180s 会继续轮询');
    assert.ok(
      logs.some((line) => line.includes('记忆整理会话超时：timeout-session-1（60000ms）')),
      '超时要通过注入的 logger 记录（宿主接 plugin.log）',
    );

    // 不传 timeoutMs 的调用（分类/结论）仍走适配器默认 180s，不受日摘要配置影响。
    seenTimeouts.length = 0;
    const defaultAnswer = createDshCompletion({
      sessionController: {
        async create() { return { sessionId: 'default-timeout-1' }; },
        async rename() {},
        async prompt() {},
        async events() {
          return {
            records: [{
              event: {
                type: 'assistant/message',
                data: { message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } },
              },
            }],
          };
        },
      },
      timeoutMs: 180_000,
      logger: () => {},
    });
    assert.equal(await defaultAnswer.complete('普通调用'), 'ok');
    assert.equal(seenTimeouts[0], 180_000, '未指定 timeoutMs 时保持默认 180s');
  } finally {
    Date.now = originalNow;
    AbortSignal.timeout = originalTimeout;
  }
}

console.log('✅ DSH 记忆整理补全测试通过');
