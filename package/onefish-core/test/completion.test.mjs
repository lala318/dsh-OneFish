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
console.log('✅ DSH 记忆整理补全测试通过');
