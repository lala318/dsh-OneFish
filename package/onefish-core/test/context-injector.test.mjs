#!/usr/bin/env node
/**
 * 上下文注入回归：agent/pre-step 把开机包/召回/时间戳作为 user 消息插到本轮前面。
 *
 * 背景：DSH 会丢弃非工具更新的 developer/message，文本上下文必须走 pre-step。
 */
import assert from 'node:assert/strict';
import { createContextInjector } from '../lib/context-injector.js';

const preparedCalls = [];
const confirmCalls = [];
const core = {
  session: {
    current: () => ({ sessionId: 'owner-1' }),
    async prepareContext(input) {
      preparedCalls.push(input);
      return {
        parts: [
          { kind: 'boot', text: 'BOOT' },
          { kind: 'recall', text: 'RECALL' },
          { kind: 'time', text: 'TIME' },
        ],
      };
    },
    confirmBootPack(input) {
      confirmCalls.push(input);
      return {};
    },
  },
};

const listeners = new Map();
const presets = { presetForSession: (session) => session?.preset || '' };
const ctx = {
  get(name) {
    if (name === 'agentPresets') return presets;
    return undefined;
  },
  on(event, handler) {
    listeners.set(event, handler);
    return () => listeners.delete(event);
  },
};

const injector = createContextInjector({ core, ctx, logger: () => {} });
injector.register();
assert.ok(listeners.has('agent/pre-step'), '应注册 agent/pre-step 监听');

const userMessage = (text) => ({
  id: `m-${text}`,
  role: 'user',
  content: [{ type: 'text', text }],
  source: { kind: 'user' },
});
const next = (messages) => async () => ({ kind: 'enter', messages });

const original = userMessage('hello');
const payload = {
  agent: { session: { id: 'owner-1', preset: 'onefish-core' } },
  messages: [original],
  turn: 2,
  step: 1,
  signal: { aborted: false },
};
const listener = listeners.get('agent/pre-step');

const decision = await listener(payload, next([original]));
assert.equal(decision.kind, 'enter');
assert.equal(decision.messages.length, 4, '三个上下文片段 + 原用户消息');
assert.deepEqual(decision.messages.slice(0, 3).map((message) => message.source.kind), [
  'onefish-boot', 'onefish-recall', 'onefish-time',
]);
assert.deepEqual(decision.messages.slice(0, 3).map((message) => message.content[0].text), ['BOOT', 'RECALL', 'TIME']);
assert.equal(decision.messages[3], original, '原用户消息原样保留在最后');
assert.deepEqual(preparedCalls.at(-1), {
  sessionId: 'owner-1', turn: 2, step: 1, userText: 'hello', hasUserMessage: true,
});

// 非 onefish-core：原样放行（worker / 记忆整理分身都不能拿到开机包或召回）
const workDecision = await listener(
  { ...payload, agent: { session: { id: 'owner-1', preset: 'onefish-work' } } },
  next([original]),
);
assert.deepEqual(workDecision.messages, [original]);
const memoryDecision = await listener(
  { ...payload, agent: { session: { id: 'owner-1', preset: 'onefish-memory' } } },
  next([original]),
);
assert.deepEqual(memoryDecision.messages, [original], '记忆整理分身不能注入开机包/召回/时间戳');
assert.equal(preparedCalls.length, 1, '非 OneFish 主会话不应调用 prepareContext');

// 拒绝 / 空批次 / 已取消：原样放行
assert.deepEqual(await listener(payload, async () => ({ kind: 'reject' })), { kind: 'reject' });
assert.deepEqual((await listener({ ...payload, messages: [] }, next([]))).messages, []);
assert.deepEqual((await listener({ ...payload, signal: { aborted: true } }, next([original]))).messages, [original]);

// 非活动日会话：原样放行
core.session.current = () => ({ sessionId: 'other' });
assert.deepEqual((await listener(payload, next([original]))).messages, [original]);
core.session.current = () => ({ sessionId: 'owner-1' });

// 构建失败：不影响这一轮
const prepare = core.session.prepareContext;
core.session.prepareContext = async () => { throw new Error('boom'); };
assert.deepEqual((await listener(payload, next([original]))).messages, [original]);
core.session.prepareContext = prepare;

// 开机包落盘后确认状态
injector.handleEvent(
  { id: 'owner-1' },
  { type: 'user/message', data: { source: { kind: 'onefish-boot' }, content: [{ type: 'text', text: '12345' }] } },
);
assert.deepEqual(confirmCalls.at(-1), { sessionId: 'owner-1', chars: 5 });
injector.handleEvent(
  { id: 'owner-1' },
  { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'x' }] } },
);
assert.equal(confirmCalls.length, 1, '普通用户消息不触发开机包确认');

console.log('✅ 上下文注入测试通过');
