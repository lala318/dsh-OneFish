#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createDshComponentBroker } from '../lib/core/adapters/dsh/component-broker.js';

const prompts = [];
const outbound = [];
const sessionController = {
  async prompt(request) {
    prompts.push(request);
    return { accepted: true };
  },
};
const core = {
  session: {
    async ensureToday() { return { sessionId: 's1' }; },
    current() { return { sessionId: 's1' }; },
  },
};
const components = {
  get(id) {
    return id === 'echo' ? {
      manifest: { id: 'echo', capabilities: { channel: { outbound: 'auto' }, context: true } },
      component: { renderPrompt: (envelope) => `echo:${envelope.channelKey}` },
    } : null;
  },
  emitOutbound(id, event) { outbound.push({ id, event }); },
};

const broker = createDshComponentBroker({ core, sessionController, components });
const accepted = await broker.submit('echo', {
  channelKey: 'echo:test',
  requestId: 'r1',
  text: 'hello',
  replyTo: 'm0',
});
assert.equal(accepted.sessionId, 's1');
assert.equal(prompts.length, 1);
assert.match(prompts[0].content[0].text, /【频道】echo:test/);
assert.match(prompts[0].content[0].text, /echo:echo:test/);
assert.match(prompts[0].content[0].text, /【消息】hello/);

broker.handleEvent({ id: 's1' }, { type: 'turn/start', data: { turnId: 't1' } });
broker.handleEvent({ id: 's1' }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'ok' }] } } });
broker.handleEvent({ id: 's1' }, { type: 'turn/end' });
assert.equal(outbound.length, 1);
assert.equal(outbound[0].id, 'echo');
assert.equal(outbound[0].event.text, 'ok');
assert.equal(outbound[0].event.replyTo, 'm0');

// 第二个请求排队，turn/end 后才发下一条 prompt
await broker.submit('echo', { channelKey: 'echo:test', requestId: 'r2', text: 'second' });
assert.equal(prompts.length, 2);
broker.handleEvent({ id: 's1' }, { type: 'turn/start', data: { turnId: 't2' } });
broker.handleEvent({ id: 's1' }, { type: 'turn/end' });
assert.equal(outbound.length, 2);

// tool 模式：submit 等待 DSH admission，成功后才返回 accepted。
const toolPrompts = [];
const toolBroker = createDshComponentBroker({
  core,
  sessionController: {
    async prompt(request) {
      toolPrompts.push(request);
      return { accepted: true };
    },
  },
  components: {
    get(id) {
      return id === 'qq' ? {
        manifest: { id: 'qq', capabilities: { channel: { outbound: 'tool' } } },
        component: { renderPrompt: (envelope) => `qq:${envelope.channelKey}` },
      } : null;
    },
    emitOutbound() {},
  },
});
const q1 = await toolBroker.submit('qq', { channelKey: 'private:1', requestId: 'q1', text: '第一条' });
const q2 = await toolBroker.submit('qq', { channelKey: 'private:1', requestId: 'q2', text: '第二条' });
assert.equal(q1.accepted, true);
assert.equal(q2.accepted, true);
assert.equal(toolPrompts.length, 2);
assert.equal(toolPrompts[0].requestId, 'q1');
assert.equal(toolPrompts[1].requestId, 'q2');

// tool 模式 prompt 失败必须 reject，不能静默接受。
let failNext = true;
const failBroker = createDshComponentBroker({
  core,
  sessionController: {
    async prompt() {
      if (failNext) throw new Error('prompt rejected');
      return { accepted: true };
    },
  },
  components: {
    get(id) {
      return id === 'qq' ? {
        manifest: { id: 'qq', capabilities: { channel: { outbound: 'tool' } } },
        component: {},
      } : null;
    },
    emitOutbound() {},
  },
});
await assert.rejects(
  () => failBroker.submit('qq', { channelKey: 'private:1', requestId: 'fail-1', text: '会失败' }),
  /prompt rejected/,
);
failNext = false;
const recovered = await failBroker.submit('qq', { channelKey: 'private:1', requestId: 'retry-1', text: '重试' });
assert.equal(recovered.accepted, true);

// 组件 body 只能作为附加块；Core 始终保留频道/来源/用户/消息。
const compactPrompts = [];
const compactBroker = createDshComponentBroker({
  core,
  sessionController: {
    async prompt(request) {
      compactPrompts.push(request);
      return { accepted: true };
    },
  },
  components: {
    get(id) {
      return id === 'qq' ? {
        manifest: { id: 'qq', capabilities: { channel: { outbound: 'tool' }, context: true } },
        component: { renderPrompt: () => '【QQ 私聊 1｜未读 1】' },
      } : null;
    },
    emitOutbound() {},
  },
});
await compactBroker.submit('qq', {
  channelKey: 'private:1',
  requestId: 'compact-1',
  text: 'hi',
  meta: { promptOwnMessage: true },
});
assert.match(compactPrompts[0].content[0].text, /【频道】private:1/);
assert.match(compactPrompts[0].content[0].text, /【来源】qq/);
assert.match(compactPrompts[0].content[0].text, /【QQ 私聊 1｜未读 1】/);
assert.match(compactPrompts[0].content[0].text, /【消息】hi/);

// 同一个 requestId 重复提交只投递一次
const dedupePrompts = [];
const dedupeOutbound = [];
const dedupeBroker = createDshComponentBroker({
  core,
  sessionController: { async prompt(request) { dedupePrompts.push(request); return { accepted: true }; } },
  components: {
    get: () => ({ manifest: { id: 'e', capabilities: { channel: { outbound: 'auto' } } }, component: {} }),
    emitOutbound: (id, event) => dedupeOutbound.push(event),
  },
});
const d1 = await dedupeBroker.submit('e', { channelKey: 'c', requestId: 'dup-1', text: '一次' });
const d2 = await dedupeBroker.submit('e', { channelKey: 'c', requestId: 'dup-1', text: '一次' });
assert.deepEqual(d1, d2);
assert.equal(dedupePrompts.length, 1, '重复 requestId 不能再发一条 prompt');
dedupeBroker.handleEvent({ id: 's1' }, { type: 'turn/start' });
dedupeBroker.handleEvent({ id: 's1' }, { type: 'turn/end' });

// 用户自己在界面里发的 turn：不能算成组件的回复
const externalPrompts = [];
const externalOutbound = [];
const externalBroker = createDshComponentBroker({
  core,
  sessionController: { async prompt(request) { externalPrompts.push(request); return { accepted: true }; } },
  components: {
    get: () => ({ manifest: { id: 'e', capabilities: { channel: { outbound: 'auto' } } }, component: {} }),
    emitOutbound: (id, event) => externalOutbound.push(event),
  },
});
await externalBroker.submit('e', { channelKey: 'c', requestId: 'ext-1', text: '组件发的' });
const sentText = externalPrompts[0].content[0].text;
// 用户插话：splice 里不是我们刚发的 prompt
externalBroker.handleEvent({ id: 's1' }, {
  type: 'agent/inbox/spliced',
  data: { target: 'next-turn', inserted: [{ content: [{ type: 'text', text: '用户自己敲的话' }] }] },
});
externalBroker.handleEvent({ id: 's1' }, { type: 'turn/start' });
externalBroker.handleEvent({ id: 's1' }, {
  type: 'assistant/message',
  data: { message: { content: [{ type: 'text', text: '用户那轮的回复' }] } },
});
externalBroker.handleEvent({ id: 's1' }, { type: 'turn/end' });
assert.equal(externalOutbound.length, 0, '用户自己的 turn 不能发给频道');

// 队列没被卡住：下一条组件消息还能发
await externalBroker.submit('e', { channelKey: 'c', requestId: 'ext-2', text: '再来一条' });
assert.equal(externalPrompts.length, 2);
assert.match(sentText, /【消息】组件发的/);

// 匹配 splice 时正常认领这一轮
externalBroker.handleEvent({ id: 's1' }, {
  type: 'agent/inbox/spliced',
  data: { target: 'next-turn', inserted: [{ content: [{ type: 'text', text: externalPrompts[1].content[0].text }] }] },
});
externalBroker.handleEvent({ id: 's1' }, { type: 'turn/start' });
externalBroker.handleEvent({ id: 's1' }, {
  type: 'assistant/message',
  data: { message: { content: [{ type: 'text', text: '给频道的回复' }] } },
});
externalBroker.handleEvent({ id: 's1' }, { type: 'turn/end' });
assert.equal(externalOutbound.length, 1);
assert.equal(externalOutbound[0].text, '给频道的回复');

// 看门狗：等不到 turn/end 时回一条 error 并让队列继续
const timeoutPrompts = [];
const timeoutOutbound = [];
const timeoutBroker = createDshComponentBroker({
  core,
  sessionController: { async prompt(request) { timeoutPrompts.push(request); return { accepted: true }; } },
  components: {
    get: () => ({ manifest: { id: 'e', capabilities: { channel: { outbound: 'auto' } } }, component: {} }),
    emitOutbound: (id, event) => timeoutOutbound.push(event),
  },
  autoTimeoutMs: 20,
});
await timeoutBroker.submit('e', { channelKey: 'c', requestId: 'wd-1', text: '没人收尾' });
await new Promise((resolve) => setTimeout(resolve, 60));
assert.equal(timeoutOutbound.length, 1);
assert.equal(timeoutOutbound[0].kind, 'error');
assert.match(timeoutOutbound[0].text, /超时/);
await timeoutBroker.submit('e', { channelKey: 'c', requestId: 'wd-2', text: '下一条' });
assert.equal(timeoutPrompts.length, 2, '超时后队列还能继续');

console.log('✅ 组件消息 broker 测试通过');
