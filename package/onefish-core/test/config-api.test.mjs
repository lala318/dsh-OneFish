#!/usr/bin/env node
/**
 * 设置页后端接口回归：配置读写、自检、一键初始化。
 *
 * 不起 DSH：用一个假 ctx 顶住 webServer / effect，直接调路由处理器。
 * ONEFISH_CORE_HOME 指到临时目录，绝不碰真实数据。
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { normalizeConfig } from '../lib/core/domain/config.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'onefish-core-api-'));
process.env.ONEFISH_CORE_HOME = temp;
process.env.DSH_HOME = path.join(temp, 'dsh');

const API = '/dsh-onefish-core/api';
let failed = 0;

async function test(title, fn) {
  try {
    await fn();
    console.log(`✔ ${title}`);
  } catch (error) {
    failed += 1;
    console.error(`✘ ${title}\n  ${error?.message || error}`);
  }
}

function createCtx() {
  const routes = new Map();
  const cleanups = [];
  const ctx = {
    routes,
    cleanups,
    llm: null,
    webServer: {
      register({ kind, path: routePath, handler }) {
        routes.set(`${kind}:${routePath}`, handler);
        return () => {};
      },
    },
    get(name) { return name === 'llm' ? (ctx.llm ?? undefined) : undefined; },
    provide() { return () => {}; },
    on() { return () => {}; },
    effect(fn) {
      try {
        const dispose = fn();
        if (typeof dispose === 'function') cleanups.push(dispose);
      } catch {}
    },
  };
  return ctx;
}

/**
 * remoteAddress 默认是回环（跟真实本机请求一致）；传 `null` 表示没有 socket，
 * 用来验证「fake req / 缺 socket 按非回环拒绝」。
 */
function fakeReq({ method = 'GET', url = API, body, headers = {}, remoteAddress = '127.0.0.1' } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = { host: '127.0.0.1:12345', 'content-type': 'application/json', ...headers };
  if (remoteAddress !== null) req.socket = { remoteAddress };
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
    headers: {},
    chunks: [],
    writeHead(code, headers) {
      res.statusCode = code;
      Object.assign(res.headers, headers || {});
    },
    end(chunk) {
      if (chunk) res.chunks.push(Buffer.from(chunk));
      res.finished = true;
    },
    get body() { return Buffer.concat(res.chunks).toString('utf8'); },
    get json() { try { return JSON.parse(res.body); } catch { return null; } },
  };
  return res;
}

async function call(handler, options = {}) {
  const res = fakeRes();
  await handler(fakeReq(options), res);
  return res;
}

/** 递归列出临时数据根下的所有文件，用来断言“被拒的请求没留下东西”。 */
function listFiles(root) {
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(full);
    }
  };
  walk(root);
  return out.sort();
}

try {
  const moduleUrl = pathToFileURL(path.join(import.meta.dirname, '..', 'lib', 'index.js')).href;
  const plugin = await import(moduleUrl);
  const ctx = createCtx();
  await plugin.apply(ctx);
  const api = ctx.routes.get(`prefix:${API}`);
  const configFile = path.join(temp, 'config.json');
  const personaFile = path.join(temp, 'persona.md');

  await test('GET /config：返回当前配置、默认值和可即时生效的键', async () => {
    assert.ok(api, '应注册 API 前缀路由');
    const res = await call(api, { url: `${API}/config` });
    assert.equal(res.statusCode, 200);
    const data = res.json;
    assert.equal(data.ok, true);
    assert.equal(typeof data.config.recall.topK, 'number');
    assert.equal(data.config.memory.consolidation.completionTimeoutMs, 600_000, '日摘要补全超时默认 600s');
    assert.ok(data.liveKeys.includes('idleClock'));
    assert.equal(data.file, configFile);
  });

  await test('配置归一化：日摘要补全超时默认 600s，夹紧在 60s–1800s，非法值回退默认', async () => {
    assert.equal(normalizeConfig({}).memory.consolidation.completionTimeoutMs, 600_000);
    assert.equal(
      normalizeConfig({ memory: { consolidation: { completionTimeoutMs: 1000 } } }).memory.consolidation.completionTimeoutMs,
      60_000,
    );
    assert.equal(
      normalizeConfig({ memory: { consolidation: { completionTimeoutMs: 9_999_999 } } }).memory.consolidation.completionTimeoutMs,
      1_800_000,
    );
    assert.equal(
      normalizeConfig({ memory: { consolidation: { completionTimeoutMs: 'not-a-number' } } }).memory.consolidation.completionTimeoutMs,
      600_000,
    );
  });

  await test('POST /config：日摘要补全超时越界被夹紧，改完要重启', async () => {
    const res = await call(api, {
      method: 'POST',
      url: `${API}/config`,
      body: { config: { memory: { consolidation: { completionTimeoutMs: 120_000 } } } },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json.config.memory.consolidation.completionTimeoutMs, 120_000);
    assert.deepEqual(res.json.warnings, [], '合法值不应产生修正告警');
    assert.ok(res.json.applied.restart.includes('memory'), '非 idleClock 配置要重启生效');

    const clamped = await call(api, {
      method: 'POST',
      url: `${API}/config`,
      body: { config: { memory: { consolidation: { completionTimeoutMs: 10_000 } } } },
    });
    assert.equal(clamped.json.config.memory.consolidation.completionTimeoutMs, 60_000);
    assert.ok(
      clamped.json.warnings.some((item) => item.path === 'memory.consolidation.completionTimeoutMs'),
      '被夹紧的字段要逐项回报',
    );

    // 恢复默认值，避免影响后续接口测试读取到的配置。
    const reset = await call(api, {
      method: 'POST',
      url: `${API}/config`,
      body: { config: { memory: { consolidation: { completionTimeoutMs: 600_000 } } } },
    });
    assert.equal(reset.json.config.memory.consolidation.completionTimeoutMs, 600_000);
  });

  await test('POST /config：超范围的值被夹紧，并逐项回报', async () => {
    const res = await call(api, {
      method: 'POST',
      url: `${API}/config`,
      body: { config: { recall: { topK: 99 }, bootMaxChars: 999999 } },
    });
    assert.equal(res.statusCode, 200);
    const data = res.json;
    assert.equal(data.config.recall.topK, 6, 'topK 上限 6');
    assert.equal(data.config.bootMaxChars, 12000);
    const paths = data.warnings.map((item) => item.path);
    assert.ok(paths.includes('recall.topK'), '应回报 recall.topK 被修正');
    assert.ok(paths.includes('bootMaxChars'), '应回报 bootMaxChars 被修正');
    assert.ok(data.applied.restart.includes('recall'), '召回要重启生效');
  });

  await test('POST /config：未知配置项被忽略并写进 warnings，不落进文件', async () => {
    const res = await call(api, { method: 'POST', url: `${API}/config`, body: { config: { foo: 'bar' } } });
    assert.equal(res.statusCode, 200);
    assert.ok(res.json.warnings.some((item) => item.path === 'foo'));
    const saved = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    assert.equal('foo' in saved, false, '未知键不该写进 config.json');
  });

  await test('POST /config：非对象直接 400，不写文件', async () => {
    const before = fs.readFileSync(configFile, 'utf8');
    const res = await call(api, { method: 'POST', url: `${API}/config`, body: { config: 'nope' } });
    assert.equal(res.statusCode, 400);
    assert.equal(fs.readFileSync(configFile, 'utf8'), before);
  });

  await test('GET /work/model-catalog：真实 ctx.llm 形状全量 → groups/reasoning 原样返回', async () => {
    ctx.llm = {
      listProviders: () => [{ id: 'alpha', name: 'Alpha' }, { id: 'beta', name: 'Beta' }],
      async listModels(providerId) {
        return providerId === 'alpha'
          ? [{ id: 'alpha-1', name: 'Alpha One' }, { id: 'alpha-2', name: 'Alpha Two' }]
          : [{ id: 'beta-1', name: 'Beta One' }];
      },
      async resolveModelInfo(providerId, modelId) {
        if (providerId === 'alpha' && modelId === 'alpha-1') {
          return { reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' } };
        }
        if (providerId === 'beta') return { reasoning: { efforts: [{ id: 'max', name: 'Max' }], defaultEffort: 'max' } };
        return {};
      },
    };
    const res = await call(api, { url: `${API}/work/model-catalog` });
    assert.equal(res.statusCode, 200);
    const data = res.json;
    assert.equal(data.ok, true);
    assert.equal(data.unavailable, false);
    assert.equal(data.providerCount, 2);
    assert.equal(data.modelCount, 3);
    assert.deepEqual(data.groups.map((group) => group.id), ['alpha', 'beta']);
    assert.deepEqual(data.routableProviders, ['alpha', 'beta']);
    assert.deepEqual(data.failures, []);
    assert.deepEqual(data.groups[0].models[0].reasoning, {
      efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
      defaultEffort: 'low',
    });
    assert.equal('reasoning' in data.groups[0].models[1], false, '不支持思考的模型不带 reasoning');
  });

  await test('GET /work/model-catalog：部分 provider 失败 → 成功的仍在 groups，失败的进 failures，不 500', async () => {
    ctx.llm = {
      listProviders: () => [{ id: 'alpha', name: 'Alpha' }, { id: 'broken', name: 'Broken' }],
      async listModels(providerId) {
        if (providerId === 'broken') throw new Error('list down');
        return [{ id: 'm1', name: 'M1' }];
      },
      async resolveModelInfo() { return {}; },
    };
    const res = await call(api, { url: `${API}/work/model-catalog` });
    assert.equal(res.statusCode, 200);
    const data = res.json;
    assert.equal(data.ok, true);
    assert.equal(data.unavailable, false);
    assert.deepEqual(data.groups.map((group) => group.id), ['alpha']);
    assert.deepEqual(data.routableProviders, ['alpha']);
    assert.deepEqual(data.failures, [{ id: 'broken', name: 'Broken', message: 'list down' }]);
  });

  await test('GET /work/model-catalog：llm 不可用 / 缺 listModels → 200 + unavailable + error，不假装空目录', async () => {
    ctx.llm = { listProviders: () => [{ id: 'alpha', name: 'Alpha' }], resolveModelInfo: async () => ({}) };
    let res = await call(api, { url: `${API}/work/model-catalog` });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json.ok, false);
    assert.equal(res.json.unavailable, true);
    assert.match(res.json.error, /缺少 listModels/);
    assert.deepEqual(res.json.groups, []);
    assert.deepEqual(res.json.failures, []);

    ctx.llm = null;
    res = await call(api, { url: `${API}/work/model-catalog` });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json.ok, false);
    assert.equal(res.json.unavailable, true);
    assert.match(res.json.error, /ctx\.llm/);
    assert.deepEqual(res.json.groups, []);
  });

  await test('GET /diagnostics：关键检查项齐全，缺 sessionController 能报出来', async () => {
    const res = await call(api, { url: `${API}/diagnostics` });
    assert.equal(res.statusCode, 200);
    const data = res.json;
    const ids = data.checks.map((item) => item.id);
    for (const id of ['node', 'home', 'config', 'persona', 'memory', 'embedding', 'sessionAdapter', 'session']) {
      assert.ok(ids.includes(id), `缺少检查项：${id}`);
    }
    const sessionCheck = data.checks.find((item) => item.id === 'sessionAdapter');
    assert.equal(sessionCheck.status, 'fail', '没有 sessionController 时应判失败');
    assert.match(sessionCheck.detail, /sessionController/);
    assert.equal(data.home, temp);
  });

  await test('POST /bootstrap：空目录能补出人格卡和配置，且可重复执行', async () => {
    fs.rmSync(personaFile, { force: true });
    const first = await call(api, { method: 'POST', url: `${API}/bootstrap` });
    assert.equal(first.statusCode, 200);
    const actions = first.json.actions;
    assert.equal(actions.find((item) => item.id === 'dirs').status, 'done');
    assert.equal(actions.find((item) => item.id === 'persona').status, 'done');
    assert.ok(fs.existsSync(configFile), '应写出配置文件');
    assert.match(fs.readFileSync(personaFile, 'utf8'), /新角色/);

    const second = await call(api, { method: 'POST', url: `${API}/bootstrap` });
    assert.equal(second.json.actions.find((item) => item.id === 'persona').status, 'skipped', '不该覆盖已有人格');
  });

  await test('POST /bootstrap：没 sessionController 时如实报失败并给提示', async () => {
    const res = await call(api, { method: 'POST', url: `${API}/bootstrap` });
    const session = res.json.actions.find((item) => item.id === 'session');
    assert.equal(session.status, 'failed');
    assert.ok(session.hint, '失败项要给下一步提示');
  });

  await test('POST /idle/config：写入的 idleClock 必须同步回 /config', async () => {
    const saved = await call(api, {
      method: 'POST',
      url: `${API}/idle/config`,
      body: { idleClock: { enabled: true, minIdleMs: 600_000, scaleHours: 4 } },
    });
    assert.equal(saved.statusCode, 200);
    assert.equal(saved.json.config.enabled, true);
    assert.equal(saved.json.config.minIdleMs, 600_000);

    const config = await call(api, { url: `${API}/config` });
    assert.equal(config.json.config.idleClock.enabled, true, '配置页不能把空闲钟设置改回旧值');
    assert.equal(config.json.config.idleClock.minIdleMs, 600_000);

    const idle = await call(api, { url: `${API}/idle/config` });
    assert.equal(idle.json.idleClock.enabled, true);
    assert.equal(typeof idle.json.idleClock.scaleHours, 'number');
  });

  await test('GET /idle/status：返回今日触发次数', async () => {
    const res = await call(api, { url: `${API}/idle/status` });
    assert.equal(res.statusCode, 200);
    assert.equal(typeof res.json.firedToday, 'number');
  });

  await test('POST /memory：id/status/space/supersedes 等字段不透传，id 由 Core 生成', async () => {
    const res = await call(api, {
      method: 'POST',
      url: `${API}/memory`,
      body: {
        text: '白名单用例：只允许可写字段进入记忆',
        id: 'mem_hijack',
        tier: 'core',
        importance: 1,
        status: 'draft',
        space: 'legacy',
        supersedes: ['mem_other'],
        by: 'agent',
        halfLifeDays: 365,
        topicCategory: 'other',
      },
    });
    assert.equal(res.statusCode, 200);
    const entry = res.json.entry;
    assert.notEqual(entry.id, 'mem_hijack', '客户端不能指定 id');
    assert.equal(entry.text, '白名单用例：只允许可写字段进入记忆');
    assert.equal(entry.tier, 'core');
    assert.equal(entry.importance, 5, 'core 的 importance 固定为 5');
    assert.equal(entry.status, 'active', 'status 不能被客户端指定');
    assert.equal(entry.space, 'master', 'space 不能被客户端指定');
    assert.deepEqual(entry.supersedes, [], 'supersedes 不能被客户端指定');
    assert.equal(entry.by, 'owner');
    assert.equal(entry.halfLifeDays, 365, 'halfLifeDays 走白名单');
    assert.deepEqual(entry.sourceRefs.map((ref) => ref.kind), ['manual'], '设置页缺省按 manual 来源记');
  });

  await test('POST /memory：带已存在 id 不会覆盖旧条目，返回新 id', async () => {
    const first = await call(api, {
      method: 'POST',
      url: `${API}/memory`,
      body: { text: '旧条目：写入后不允许被覆盖', halfLifeDays: 30, topicCategory: 'other' },
    });
    const oldId = first.json.entry.id;
    const second = await call(api, {
      method: 'POST',
      url: `${API}/memory`,
      body: { id: oldId, text: '新条目：应该单独存在', tier: 'active', halfLifeDays: 30, topicCategory: 'other' },
    });
    assert.equal(second.statusCode, 200);
    assert.notEqual(second.json.entry.id, oldId, '应返回新 id');

    const list = await call(api, { url: `${API}/memory?limit=100` });
    const rows = list.json.entries;
    assert.equal(rows.find((row) => row.id === oldId)?.text, '旧条目：写入后不允许被覆盖', '旧条目必须原样保留');
    assert.ok(rows.some((row) => row.text === '新条目：应该单独存在'));
  });

  await test('POST /memory/maintain：非法 day 返回 400，且不在 audit 之外落文件', async () => {
    const before = listFiles(temp);
    const res = await call(api, { method: 'POST', url: `${API}/memory/maintain`, body: { day: '../../x' } });
    assert.equal(res.statusCode, 400);
    assert.match(res.json.error, /YYYY-MM-DD/);
    assert.ok(!fs.existsSync(path.join(temp, 'x.jsonl')), '不能写出数据根');
    assert.deepEqual(listFiles(temp), before, '被拒的请求不应留下任何文件');
  });

  await test('POST /memory/maintain：合法 day 原样使用，缺省用当前逻辑日', async () => {
    const sessions = await call(api, { url: `${API}/sessions` });
    const expected = sessions.json.stats.currentDay;

    const explicit = await call(api, { method: 'POST', url: `${API}/memory/maintain`, body: { day: '2026-11-15' } });
    assert.equal(explicit.statusCode, 200);
    assert.equal(explicit.json.day, '2026-11-15');

    const implicit = await call(api, { method: 'POST', url: `${API}/memory/maintain`, body: {} });
    assert.equal(implicit.statusCode, 200);
    assert.equal(implicit.json.day, expected, '没给 day 时用当前逻辑日');
  });

  await test('角色：新建 → 切换 → 人格正文跟着换，重复/非法直接拒绝', async () => {
    const created = await call(api, { method: 'POST', url: `${API}/characters`, body: { id: 'char-a', name: '角色A' } });
    assert.equal(created.statusCode, 200);
    assert.equal(created.json.created.id, 'char-a');

    const list = await call(api, { url: `${API}/characters` });
    assert.ok(list.json.items.some((item) => item.id === 'char-a'), '列表里应出现新角色');

    const switched = await call(api, { method: 'POST', url: `${API}/characters/switch`, body: { id: 'char-a' } });
    assert.equal(switched.statusCode, 200);
    const persona = await call(api, { url: `${API}/persona` });
    assert.match(persona.json.text, /还没写/, '切过去后拿到的应是新角色的空壳人格');

    const duplicate = await call(api, { method: 'POST', url: `${API}/characters`, body: { id: 'char-a' } });
    assert.equal(duplicate.statusCode, 400);

    const missing = await call(api, { method: 'POST', url: `${API}/characters/switch`, body: { id: 'nope' } });
    assert.equal(missing.statusCode, 400);
    assert.match(missing.json.error, /没有角色/);

    const badId = await call(api, { method: 'POST', url: `${API}/characters`, body: { id: '../evil' } });
    assert.equal(badId.statusCode, 400, '路径穿越形态的 id 必须被拒');
  });

  await test('非回环 Host 直接 403', async () => {
    const res = await call(api, { url: `${API}/config`, headers: { host: 'evil.example.com' } });
    assert.equal(res.statusCode, 403);
  });

  await test('非回环 remoteAddress 即使 Host 伪造为回环也 403', async () => {
    const res = await call(api, { url: `${API}/config`, remoteAddress: '192.168.1.5' });
    assert.equal(res.statusCode, 403);
  });

  await test('回环 remoteAddress + 回环 Host 正常通过', async () => {
    const res = await call(api, { url: `${API}/config`, remoteAddress: '127.0.0.1' });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json.ok, true);
  });

  await test('IPv4-mapped 回环地址 ::ffff:127.0.0.1 通过', async () => {
    const res = await call(api, { url: `${API}/config`, remoteAddress: '::ffff:127.0.0.1' });
    assert.equal(res.statusCode, 200);
  });

  await test('没有 socket 的 fake req 按非回环 403，且不抛异常', async () => {
    const res = await call(api, { url: `${API}/config`, remoteAddress: null });
    assert.equal(res.statusCode, 403);
  });

  await test('跨站写操作被拒绝', async () => {
    const res = await call(api, {
      method: 'POST',
      url: `${API}/config`,
      body: { config: { bootMaxChars: 5000 } },
      headers: { origin: 'https://evil.example.com' },
    });
    assert.equal(res.statusCode, 403);
  });
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}

if (failed > 0) {
  console.error(`\n${failed} 项失败`);
  process.exit(1);
}
console.log('✅ 设置页 API 测试通过');

