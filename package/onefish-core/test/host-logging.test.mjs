#!/usr/bin/env node
/**
 * 宿主日志接线回归：plugin.apply 装配的 completion / memoryOrganizer / 各 service
 * 产生的关键路径日志必须落到 plugin.log，而不只是 console.log。
 *
 * 不起 DSH：用假 ctx / sessionController，ONEFISH_CORE_HOME 指临时目录。
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DAY = '2026-12-18';
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'onefish-host-logging-'));
process.env.ONEFISH_CORE_HOME = temp;
process.env.DSH_HOME = path.join(temp, 'dsh');

// 不让启动补整理在测试期间并发重跑同一个 pending 天。
fs.mkdirSync(temp, { recursive: true });
fs.writeFileSync(path.join(temp, 'config.json'), JSON.stringify({
  autoConsolidate: false,
  consolidateOnBootstrap: false,
  rolloverHour: 4,
  workspacePath: temp,
  workspaceTitle: 'onefish',
  components: { bili: { enabled: false }, 'self-reminder': { enabled: false } },
}, null, 2));

const messages = [
  {
    event: {
      type: 'user/message',
      seq: 1,
      at: Date.now() - 2000,
      data: { role: 'user', content: [{ type: 'text', text: '今天有点累，想早点睡。' }] },
    },
  },
  {
    event: {
      type: 'assistant/message',
      seq: 2,
      at: Date.now() - 1000,
      data: { message: { role: 'assistant', content: [{ type: 'text', text: '好，早点休息。' }] } },
    },
  },
];

// 预置 12-18 的 pending 记录：记忆维护/整理已完成记账，只需重跑分类 + 日摘要。
fs.mkdirSync(path.join(temp, 'state'), { recursive: true });
fs.writeFileSync(path.join(temp, 'state', 'session-index.json'), JSON.stringify({
  version: 1,
  active: null,
  recent: [{
    day: DAY,
    sessionId: 'day-session-1',
    preset: 'onefish-core',
    status: 'pending',
    sealedAt: Date.now(),
    memoryMaintainedAt: 1,
    memoryConsolidatedAt: 0,
    summaryAt: 0,
    consolidatedAt: 0,
    archivePath: '',
    attempts: 0,
  }],
}, null, 2));

let sessionSeq = 0;
let classifyReadFailed = false;
const sessionPrompts = new Map();

const sessionController = {
  async create(request) {
    sessionSeq += 1;
    const sessionId = `host-session-${sessionSeq}`;
    sessionPrompts.set(sessionId, { preset: request.agentPreset, text: '' });
    return { sessionId, agentPreset: request.agentPreset };
  },
  async rename() {},
  async prompt(request) {
    const state = sessionPrompts.get(request.sessionId) || { preset: '', text: '' };
    state.text = request.content?.[0]?.text || '';
    sessionPrompts.set(request.sessionId, state);
  },
  async events(request) {
    const sessionId = request?.address?.sessionId || '';
    if (sessionId === 'day-session-1') return { records: messages };
    const state = sessionPrompts.get(sessionId) || { preset: '', text: '' };
    if (state.preset === 'onefish-memory') {
      return {
        records: [
          {
            event: {
              type: 'assistant/message',
              data: { message: { role: 'assistant', content: [{ type: 'text', text: '- 整理小结：无变更' }] } },
            },
          },
          { event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } },
        ],
      };
    }
    if (state.text.includes('【待分类消息】')) {
      if (!classifyReadFailed) {
        classifyReadFailed = true;
        // 第一次读取失败：completion 适配器应通过宿主 bridge 把失败写进 plugin.log。
        throw new Error('模拟补全事件读取失败');
      }
      const ids = [...state.text.matchAll(/^\[([^\]]+)\]/gm)].map((match) => match[1]);
      return {
        records: [{
          event: {
            type: 'assistant/message',
            data: {
              message: {
                role: 'assistant',
                content: [{ type: 'text', text: JSON.stringify({ messages: ids.map((id) => ({ id, kind: 'daily' })) }) }],
              },
            },
          },
        }],
      };
    }
    if (state.text.includes('【日常素材】')) {
      return {
        records: [{
          event: {
            type: 'assistant/message',
            data: {
              message: {
                role: 'assistant',
                content: [{ type: 'text', text: '【日常对话摘要】\n- 主人今天有点累\n\n【工作内容摘要】\n' }],
              },
            },
          },
        }],
      };
    }
    return { records: [] };
  },
  async closeSession() {},
};

function createCtx() {
  const routes = new Map();
  const cleanups = [];
  return {
    routes,
    cleanups,
    sessionController,
    webServer: {
      register({ kind, path: routePath, handler }) {
        routes.set(`${kind}:${routePath}`, handler);
        return () => {};
      },
    },
    get() { return undefined; },
    on() { return () => {}; },
    effect(fn) {
      try {
        const dispose = fn();
        if (typeof dispose === 'function') cleanups.push(dispose);
      } catch {}
    },
  };
}

function fakeReq({ method = 'GET', url, body } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = { host: '127.0.0.1:12345', 'content-type': 'application/json' };
  req.socket = { remoteAddress: '127.0.0.1' };
  req.destroy = () => {};
  setImmediate(() => {
    if (body !== undefined) req.emit('data', Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)));
    req.emit('end');
  });
  return req;
}

function fakeRes() {
  const res = {
    statusCode: 200,
    chunks: [],
    writeHead(code) { res.statusCode = code; },
    end(chunk) { if (chunk) res.chunks.push(Buffer.from(chunk)); },
    get json() { try { return JSON.parse(Buffer.concat(res.chunks).toString('utf8')); } catch { return null; } },
  };
  return res;
}

try {
  const moduleUrl = pathToFileURL(path.join(import.meta.dirname, '..', 'lib', 'index.js')).href;
  const plugin = await import(moduleUrl);
  const ctx = createCtx();
  await plugin.apply(ctx);
  const api = ctx.routes.get('prefix:/dsh-onefish-core/api');
  assert.ok(api, '应注册 API 前缀路由');

  const res = fakeRes();
  await api(fakeReq({
    method: 'POST',
    url: '/dsh-onefish-core/api/session/consolidate',
    body: { day: DAY },
  }), res);
  assert.equal(res.statusCode, 200, `补跑接口应成功，实际 ${res.statusCode} ${JSON.stringify(res.json)}`);
  assert.equal(res.json?.ok, true);
  assert.equal(res.json?.status, 'consolidated', `应完成 12-18 整理：${res.json?.lastError || ''}`);

  const pluginLog = fs.readFileSync(path.join(temp, 'logs', 'plugin.log'), 'utf8');
  assert.match(pluginLog, /记忆整理会话读取失败：模拟补全事件读取失败/, 'completion 适配器失败应写入 plugin.log');
  assert.match(pluginLog, new RegExp(`记忆整理会话已创建：host-session-\\d+（${DAY}，preset=onefish-memory）`), '整理会话创建应写入 plugin.log');
  assert.match(pluginLog, /记忆整理会话结束：host-session-\d+/, '整理会话结束应写入 plugin.log');
  assert.match(pluginLog, new RegExp(`对话分域：${DAY}`), '分类阶段日志应写入 plugin.log');
  assert.match(pluginLog, new RegExp(`记忆整理清单已生成：${DAY}`), '整理清单日志应写入 plugin.log');
  assert.match(pluginLog, new RegExp(`记忆整理完成：${DAY}`), '整理完成日志应写入 plugin.log');
  assert.match(pluginLog, new RegExp(`日摘要压缩：${DAY}`), '摘要阶段日志应写入 plugin.log');
  assert.match(pluginLog, new RegExp(`日终整理完成：${DAY}`), '日终完成日志应写入 plugin.log');

  for (const dispose of ctx.cleanups) {
    try { dispose(); } catch {}
  }
  console.log('✅ 宿主日志接线测试通过');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
