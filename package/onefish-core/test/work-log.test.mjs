#!/usr/bin/env node
/**
 * 工作记录（ADR-0010 第一批）回归：
 *   - 数据层：字段白名单/幂等/并发/过滤/full/摘要原子写；
 *   - 纯函数：summarize / extractOpenItems / matchesFilter；
 *   - 自动写入：work_start 的 headBefore、finalize 的记录字段、git 降级、失败隔离；
 *   - 工具：work_log / work_log_note 的权限与 source=manual。
 *
 * 不启动 DSH：用假的 core / ctx / sessionController 顶住，数据写临时目录。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  createWorkLog,
  normalizeRecord,
  matchesFilter,
  summarize,
  extractOpenItems,
  WORK_LOG_LIMITS,
} from '../lib/core/adapters/fs/work-log.js';
import {
  createWorkSessionTools,
  createGitProbe,
  createGitHeadProbe,
  probeGit,
  probeGitHead,
} from '../lib/work-sessions.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'onefish-work-log-'));
const harnessDirs = [];
const FIXED_NOW = new Date(2026, 11, 6, 12, 0, 0, 0).getTime();
const DAY6 = '2026-12-06';
const DAY5 = '2026-12-05';

function atOf(day) {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d, 12, 0, 0, 0).getTime();
}

function readJsonl(dir, day) {
  try {
    const raw = fs.readFileSync(path.join(dir, `${day}.jsonl`), 'utf8');
    return raw.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

async function waitFor(fn, label = '', timeoutMs = 4000) {
  const start = Date.now();
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error(`等待超时：${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function sessionIdOf(text) {
  return /会话：(\S+)/.exec(String(text))?.[1] || '';
}

/** 假宿主：够 work_start / finalize / work_log 跑起来的最小集合。 */
function createHarness({
  workLog = null,
  headProbe = async () => '',
  probeGit: gitProbe = null,
  now = () => FIXED_NOW,
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onefish-work-log-int-'));
  harnessDirs.push(dir);
  const stateDir = path.join(dir, 'state');
  const dataHome = path.join(dir, 'data');
  fs.mkdirSync(stateDir, { recursive: true });

  const followups = [];
  const logs = [];
  const owner = {
    session: { id: 'owner-1', preset: 'onefish-core' },
    followup(message) { followups.push(message); },
  };
  const agents = new Map([['owner-1', owner]]);
  const workAgents = new Map();
  let created = 0;
  const sessionController = {
    async create() {
      created += 1;
      const sessionId = `session-w-${created}`;
      workAgents.set(sessionId, { id: sessionId, model: { select() {} } });
      return { sessionId };
    },
    async rename() { return {}; },
    async prompt() { return { accepted: true }; },
    async events() { return { records: [] }; },
    async state() { return { running: false }; },
    async wait() { return { reason: 'idle', state: { running: false }, output: { records: [] } }; },
    async cancel() { return {}; },
    async list() { return { items: [] }; },
  };
  const agentPresets = { presetForSession: (session) => session?.preset || '' };
  const ctx = {
    tools: { register() { return () => {}; } },
    on() { return () => {}; },
    get(name) {
      if (name === 'agents') {
        return { get: (id) => workAgents.get(id) || agents.get(id) || null, list: () => [] };
      }
      if (name === 'agentPresets') return agentPresets;
      if (name === 'sessionController') return sessionController;
      return undefined;
    },
  };
  const core = {
    config: {
      rolloverHour: 4,
      work: {
        enabled: true,
        preset: 'onefish-work',
        defaultCwd: path.join(dir, 'work'),
        maxActive: 5,
        resultMaxChars: 1200,
        waitMaxMs: 1000,
        notifyOwner: true,
        models: {},
        defaultModel: '',
      },
    },
    paths: { home: dataHome, stateDir },
    session: { current: () => null },
    workLog,
    log() {},
  };
  const service = createWorkSessionTools({
    core,
    ctx,
    sessionController,
    workspaceRegistry: null,
    now,
    logger: (line) => logs.push(String(line)),
    headProbe,
    ...(gitProbe ? { probeGit: gitProbe } : {}),
  });
  service.register();
  const definitions = new Map(service.definitions.map((definition) => [definition.name, definition]));
  const exec = (preset = 'onefish-core') => ({
    agent: { session: { id: 'owner-1', preset } },
    callId: randomUUID(),
    signal: undefined,
  });
  const readState = () => JSON.parse(fs.readFileSync(service.stateFile, 'utf8'));
  return { dir, stateDir, dataHome, logs, followups, service, definitions, exec, readState, core };
}

try {
  // ── 1. normalizeRecord：字段白名单 + 截断 ─────────────────────────────
  {
    const rich = normalizeRecord({
      id: 'wl_fixture',
      at: 1000,
      day: DAY5,
      project: { name: 'OneFish', root: 'C:/repo/OneFish', cwd: 'C:/repo/OneFish', evil: 'x' },
      sessionId: 's1',
      turn: 2,
      title: 'Work · 测试',
      task: 'a'.repeat(600),
      status: 'done',
      model: { tier: 'quick', provider: 'p', model: 'm', reasoningEffort: 'low', evil: 1 },
      ownerSessionId: 'owner-1',
      files: Array.from({ length: 60 }, (_, i) => `f${i}.js`),
      commits: Array.from({ length: 25 }, (_, i) => `c${i}`),
      summary: 'b'.repeat(1500),
      openItems: Array.from({ length: 8 }, (_, i) => `item-${i}-${'x'.repeat(300)}`),
      tags: Array.from({ length: 10 }, (_, i) => `tag${i}-${'y'.repeat(30)}`),
      resultPath: 'C:/results/1.txt',
      source: 'manual',
      unknown: 'should-drop',
      secret: { nested: true },
    }, { now: () => FIXED_NOW, rolloverHour: 4 });

    assert.deepEqual(Object.keys(rich).sort(), [
      'id', 'at', 'day', 'project', 'sessionId', 'turn', 'title', 'task', 'status',
      'model', 'ownerSessionId', 'files', 'commits', 'summary', 'openItems', 'tags',
      'resultPath', 'source',
    ].sort(), '只允许白名单字段');
    assert.equal('unknown' in rich, false);
    assert.equal('secret' in rich, false);
    assert.deepEqual(Object.keys(rich.project).sort(), ['name', 'root', 'cwd'].sort());
    assert.deepEqual(Object.keys(rich.model).sort(), ['tier', 'provider', 'model', 'reasoningEffort'].sort());
    assert.equal(rich.task.length, WORK_LOG_LIMITS.task);
    assert.equal(rich.summary.length, WORK_LOG_LIMITS.summaryManual, 'manual 记录摘要上限按 1200 截');
    assert.ok(rich.summary.endsWith('…'));
    assert.equal(WORK_LOG_LIMITS.summaryManual, 1200, '与 work_log_note 的 text 校验对齐');
    assert.equal(rich.files.length, WORK_LOG_LIMITS.files);
    assert.equal(rich.commits.length, WORK_LOG_LIMITS.commits);
    assert.equal(rich.openItems.length, WORK_LOG_LIMITS.openItems);
    assert.ok(rich.openItems.every((item) => item.length <= WORK_LOG_LIMITS.openItemChars));
    assert.equal(rich.tags.length, WORK_LOG_LIMITS.tags);
    assert.ok(rich.tags.every((tag) => tag.length <= WORK_LOG_LIMITS.tagChars));
    assert.equal(rich.source, 'manual');

    // auto 记录仍按 500 截；manual 在 1200 以内原样保留
    const autoRich = normalizeRecord({ summary: 'b'.repeat(600) }, { now: () => FIXED_NOW, rolloverHour: 4 });
    assert.equal(autoRich.summary.length, WORK_LOG_LIMITS.summary, 'auto 记录摘要仍是 500');
    assert.equal(autoRich.source, 'auto');
    const noteText = 'n'.repeat(WORK_LOG_LIMITS.summaryManual);
    const manualFull = normalizeRecord({ source: 'manual', summary: noteText }, { now: () => FIXED_NOW, rolloverHour: 4 });
    assert.equal(manualFull.summary, noteText, '1200 以内的 manual 正文完整保留');

    const minimal = normalizeRecord({}, { now: () => FIXED_NOW, rolloverHour: 4 });
    assert.equal(minimal.day, DAY6, '缺 day 时按写入时刻的逻辑日补');
    assert.equal(minimal.at, FIXED_NOW);
    assert.equal(minimal.id, `wl_${DAY6}_unknown_x`, 'turn 未知时 id 末段用 x');
    assert.equal(minimal.source, 'auto');
    assert.equal(normalizeRecord({ status: 'running' }).status, '', '非法状态丢弃');
    assert.equal(normalizeRecord({ turn: -1 }).turn, 0);
  }

  // ── 2. summarize / extractOpenItems ───────────────────────────────────
  {
    assert.equal(summarize('短句', 10), '短句');
    const clipped = summarize('x'.repeat(100), 20);
    assert.equal(clipped.length, 20);
    assert.ok(clipped.endsWith('…'));
    assert.equal(summarize('## 标题\n- 甲\n- 乙', 500), '## 标题；甲；乙');
    assert.equal(summarize('', 500), '');

    assert.deepEqual(
      extractOpenItems('完成。\n## 遗留\n- 甲\n- 乙\n\n## 下一步\n- 丙'),
      ['甲', '乙'],
      '只抽「遗留」小节，遇到下一个标题停',
    );
    assert.deepEqual(extractOpenItems('### TODO\n1. 修 A\n2. 修 B', { maxItems: 1 }), ['修 A']);
    assert.deepEqual(extractOpenItems('没有小节，只有正文。'), []);
    assert.deepEqual(extractOpenItems('## 遗留\n- ' + 'x'.repeat(300)).map((item) => item.length), [WORK_LOG_LIMITS.openItemChars]);
    assert.deepEqual(
      extractOpenItems('## 遗留\n- A\n- B\n- C\n- D\n- E\n- F\n- G'),
      ['A', 'B', 'C', 'D', 'E'],
      'openItems 最多 5 条',
    );
  }

  // ── 3. append：同 id 幂等、并发两行都在 ──────────────────────────────
  {
    const home = path.join(temp, 'append');
    const log = createWorkLog({ paths: { home }, now: () => FIXED_NOW, rolloverHour: 4 });
    const base = {
      day: DAY5,
      at: FIXED_NOW,
      sessionId: 's1',
      turn: 1,
      title: 'Work · 幂等',
      status: 'done',
      summary: '第一次',
    };
    const first = await log.append({ ...base, id: 'wl_idem' });
    assert.equal(first.skipped, false);
    const second = await log.append({ ...base, id: 'wl_idem', summary: '第二次' });
    assert.equal(second.skipped, true, '同 id 第二次应跳过');
    const idemRows = readJsonl(log.logDir, DAY5);
    assert.equal(idemRows.length, 1);
    assert.equal(idemRows[0].summary, '第一次', '首次写入为准');

    await Promise.all([
      log.append({ ...base, id: 'wl_conc_a', sessionId: 's2', summary: '并发一' }),
      log.append({ ...base, id: 'wl_conc_b', sessionId: 's3', summary: '并发二' }),
    ]);
    const rows = readJsonl(log.logDir, DAY5);
    assert.equal(rows.length, 3, '并发两个不同 id 都要落盘');
    assert.deepEqual(rows.map((row) => row.summary).sort(), ['并发一', '并发二', '第一次'].sort());

    // 并发同 id：只落一条
    await Promise.all([
      log.append({ ...base, id: 'wl_same', sessionId: 's4' }),
      log.append({ ...base, id: 'wl_same', sessionId: 's4' }),
    ]);
    assert.equal(readJsonl(log.logDir, DAY5).filter((row) => row.id === 'wl_same').length, 1);
  }

  // ── 3b. append 串行化：注入异步 appendFile，观察开始/结束顺序 ─────────
  {
    // 假 appendFile：真落盘（等价 appendFileSync 的效果），完成时机由测试手动放行。
    // 开始/结束都记进 events，用来断言队列严格串行。
    const makeAsyncAppendFile = (events, pending) => (file, text) => {
      const id = JSON.parse(text).id;
      events.push(`start:${id}`);
      fs.appendFileSync(file, text, 'utf8');
      return new Promise((resolve) => {
        pending.push(() => {
          events.push(`end:${id}`);
          resolve();
        });
      });
    };
    const releaseOne = (pending) => {
      const release = pending.shift();
      assert.ok(release, '没有待放行的写操作');
      release();
    };
    const base = { day: DAY5, at: FIXED_NOW, sessionId: 's1', turn: 1, status: 'done' };

    // 不同 id 并发：第二条必须等第一条 resolve 后才开始
    const events = [];
    const pending = [];
    const log = createWorkLog({
      paths: { home: path.join(temp, 'append-serial') },
      now: () => FIXED_NOW,
      rolloverHour: 4,
      appendFile: makeAsyncAppendFile(events, pending),
    });
    const first = log.append({ ...base, id: 'wl_serial_a', summary: '串行一' });
    const second = log.append({ ...base, id: 'wl_serial_b', summary: '串行二' });
    await Promise.resolve();
    assert.deepEqual(events, ['start:wl_serial_a'], '第一条排到队首并开始写');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(events, ['start:wl_serial_a'], '第一条未完成前，第二条不能开始写');
    releaseOne(pending);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(
      events,
      ['start:wl_serial_a', 'end:wl_serial_a', 'start:wl_serial_b'],
      '第一条 resolve 之后第二条才开始写',
    );
    releaseOne(pending);
    await Promise.all([first, second]);
    assert.deepEqual(events, [
      'start:wl_serial_a',
      'end:wl_serial_a',
      'start:wl_serial_b',
      'end:wl_serial_b',
    ], '两条不同 id 的 append 严格串行');
    assert.deepEqual(
      readJsonl(log.logDir, DAY5).map((row) => row.id),
      ['wl_serial_a', 'wl_serial_b'],
      '落盘顺序与开始顺序一致',
    );

    // 同 id 并发：第二次排在第一次之后，看到 id 已存在直接跳过
    const sameEvents = [];
    const samePending = [];
    const sameLog = createWorkLog({
      paths: { home: path.join(temp, 'append-serial-same') },
      now: () => FIXED_NOW,
      rolloverHour: 4,
      appendFile: makeAsyncAppendFile(sameEvents, samePending),
    });
    const sameFirst = sameLog.append({ ...base, id: 'wl_same_serial', sessionId: 's9', summary: '首次' });
    const sameSecond = sameLog.append({ ...base, id: 'wl_same_serial', sessionId: 's9', summary: '第二次' });
    await Promise.resolve();
    assert.deepEqual(sameEvents, ['start:wl_same_serial'], '同 id 的第一条先写');
    releaseOne(samePending);
    const [r1, r2] = await Promise.all([sameFirst, sameSecond]);
    assert.equal(r1.skipped, false);
    assert.equal(r2.skipped, true, '同 id 并发的第二条应看到第一条已落盘并跳过');
    assert.deepEqual(sameEvents, ['start:wl_same_serial', 'end:wl_same_serial'], '同 id 只进一次写文件');
    assert.equal(
      readJsonl(sameLog.logDir, DAY5).filter((row) => row.id === 'wl_same_serial').length,
      1,
      '同 id 并发只落一条',
    );
  }

  // ── 4. read：过滤 / full / limit / 扫描顺序 ───────────────────────────
  {
    const home = path.join(temp, 'read');
    const log = createWorkLog({ paths: { home }, now: () => FIXED_NOW, rolloverHour: 4 });
    const make = (day, overrides = {}) => ({
      id: `wl_${day}_${overrides.sessionId || 's'}`,
      day,
      at: atOf(day),
      sessionId: overrides.sessionId || 's',
      turn: 1,
      title: overrides.title || 'Work · 任务',
      task: overrides.task || '做点事',
      status: overrides.status || 'done',
      project: overrides.project || { name: 'OneFish', root: 'C:/repo/OneFish', cwd: 'C:/repo/OneFish' },
      summary: overrides.summary || '完成',
      openItems: overrides.openItems || [],
      tags: overrides.tags || [],
    });
    await log.append(make(DAY6, {
      sessionId: 'a', title: 'Work · 补管理权测试', summary: 's'.repeat(400), openItems: ['真机验证'], tags: ['tests'],
    }));
    await log.append(make(DAY5, {
      sessionId: 'b', status: 'failed', summary: 'CSS 修复失败', project: { name: 'Another', root: 'C:/repo/Another', cwd: 'C:/repo/Another' },
    }));
    await log.append(make('2026-12-01', { sessionId: 'c', status: 'stopped', summary: '旧任务停了' }));
    await log.append(make('2026-11-20', { sessionId: 'd', summary: '太早了' }));

    assert.equal(log.read({ day: DAY6 }).length, 1, 'day 精确匹配');
    assert.equal(log.read({ since: DAY5, until: DAY5 }).length, 1, 'since/until 区间');
    assert.equal(log.read({ repo: 'another' }).length, 1, 'repo 忽略大小写，匹配 project.name');
    assert.equal(log.read({ repo: 'C:/repo/OneFish' }).length, 2, '默认窗口内按 project.root 匹配');
    assert.equal(log.read({ q: '管理权' }).length, 1, 'q 匹配 title');
    assert.equal(log.read({ q: '真机验证' }).length, 1, 'q 匹配 openItems');
    assert.equal(log.read({ status: 'failed' }).length, 1);
    assert.equal(log.read({ tag: 'TESTS' }).length, 1, 'tag 忽略大小写');
    assert.equal(log.read({ repo: 'OneFish', status: 'done' }).length, 1, '组合取交集');

    const recent = log.read({});
    assert.equal(recent.length, 3, '默认最近 7 天（不含 11-20）');
    assert.deepEqual(recent.map((row) => row.day), [DAY6, DAY5, '2026-12-01'], '按 at 倒序');
    assert.equal(log.read({ limit: 2 }).length, 2);
    assert.equal(log.read({ limit: 2 })[0].day, DAY6);

    const preview = log.read({ day: DAY6 })[0];
    assert.equal(preview.summary.length, 120, '非 full 只给预览摘要');
    assert.deepEqual(preview.openItems, []);
    assert.equal(preview.openItemsCount, 1);
    const full = log.read({ day: DAY6, full: true })[0];
    assert.equal(full.summary.length, 400, 'full 给完整摘要');
    assert.deepEqual(full.openItems, ['真机验证']);

    assert.throws(() => log.read({ day: '2026/12/06' }), /invalid dayKey/);
    assert.equal(log.read({ day: '2020-01-01' }).length, 0);
    assert.equal(matchesFilter(preview, { q: '不存在的词' }), false);
  }

  // ── 5. 工作摘要：原子写 / 覆盖 / 状态 ────────────────────────────────
  {
    const home = path.join(temp, 'summary');
    const log = createWorkLog({ paths: { home }, now: () => FIXED_NOW, rolloverHour: 4 });
    assert.deepEqual(log.summaryStatus(DAY6), { status: 'none' });
    assert.equal(log.readSummary(DAY6), null);

    log.writeSummary(DAY6, { text: '- 改了 A\n- 测了 B', sourceHash: 'hash-1' });
    assert.deepEqual(log.readSummary(DAY6), {
      text: '- 改了 A\n- 测了 B',
      sourceHash: 'hash-1',
    });
    assert.deepEqual(log.summaryStatus(DAY6), {
      status: 'done',
      chars: '- 改了 A\n- 测了 B'.length,
      sourceHash: 'hash-1',
    });
    const leftovers = fs.readdirSync(log.logDir).filter((name) => name.endsWith('.tmp'));
    assert.deepEqual(leftovers, [], '原子写不能留下临时文件');

    log.writeSummary(DAY6, { text: '覆盖后的摘要', sourceHash: 'hash-2' });
    assert.deepEqual(log.readSummary(DAY6), { text: '覆盖后的摘要', sourceHash: 'hash-2' });
    assert.throws(() => log.writeSummary('bad-day', { text: 'x' }), /invalid dayKey/);
  }

  // ── 6. git 探测：非 git / 失败降级 / 字段解析 ────────────────────────
  {
    const notRepo = path.join(temp, 'not-a-repo');
    fs.mkdirSync(notRepo, { recursive: true });
    const emptyDegraded = { root: '', name: path.basename(notRepo), files: [], commits: [] };

    /**
     * 探测失败必须是 resolve 降级，不是 throw。
     *
     * 用 try/catch 把「降级被改成抛错」变成断言失败：否则 await 直接 reject，
     * 测试进程只留下未捕获异常栈，分不清是断言失败还是测试自己崩了。
     */
    async function assertDegrades(label, promise, expected) {
      let value;
      try {
        value = await promise;
      } catch (error) {
        assert.fail(`${label}：探测应静默降级，实际抛错 ${error?.message ?? error}`);
      }
      assert.deepEqual(value, expected, `${label}：降级结果`);
    }

    await assertDegrades(
      'execFile 回调报错',
      createGitProbe({ execFile: (file, args, options, callback) => callback(new Error('git timeout')) })(notRepo, 'head123'),
      emptyDegraded,
    );
    await assertDegrades(
      'execFile 同步抛错',
      createGitProbe({ execFile: () => { throw new Error('git missing'); } })(notRepo, 'head123'),
      emptyDegraded,
    );
    await assertDegrades(
      'HEAD 探测回调报错',
      createGitHeadProbe({ execFile: (file, args, options, callback) => callback(new Error('git missing')) })(notRepo),
      '',
    );
    await assertDegrades(
      'HEAD 探测 execFile 同步抛错',
      createGitHeadProbe({ execFile: () => { throw new Error('git missing'); } })(notRepo),
      '',
    );
    await assertDegrades('非 git 目录', probeGit(notRepo, ''), emptyDegraded);
    await assertDegrades('非 git 目录 HEAD', probeGitHead(notRepo), '');

    const fake = createGitProbe({
      execFile: (file, args, options, callback) => {
        const command = args.join(' ');
        if (command.includes('rev-parse --show-toplevel')) { callback(null, 'C:/repo\n'); return; }
        if (command.includes('status --porcelain')) { callback(null, ' M a.js\n?? dir/b.md\n'); return; }
        if (command.includes('diff --name-only')) { callback(null, 'c.js\n'); return; }
        if (command.includes('log --format=%h')) { callback(null, 'abc123\ndef456\n'); return; }
        callback(new Error(`unexpected: ${command}`));
      },
    });
    const probed = await fake('C:/repo/sub', 'head123');
    assert.equal(probed.root, 'C:/repo');
    assert.equal(probed.name, 'repo');
    assert.deepEqual(probed.files, ['a.js', 'dir/b.md', 'c.js'], 'status + diff 去重合并');
    assert.deepEqual(probed.commits, ['abc123', 'def456']);

    const noHead = await fake('C:/repo/sub', '');
    assert.deepEqual(noHead.files, ['a.js', 'dir/b.md'], '没有 headBefore 时只收 git status');
    assert.deepEqual(noHead.commits, []);
  }

  // ── 7. work_start 记 headBefore（失败不阻断建会话）────────────────────
  {
    const h = createHarness({ headProbe: async () => 'head-abc123' });
    const started = await h.definitions.get('work_start').execute(
      { task: '记 headBefore', title: '记 headBefore' },
      h.exec(),
    );
    const sessionId = sessionIdOf(started);
    assert.ok(sessionId, '应建出工作会话');
    const item = h.readState().items.find((row) => row.id === sessionId);
    assert.equal(item.headBefore, 'head-abc123');
    assert.equal(item.tier, '');

    const broken = createHarness({ headProbe: async () => { throw new Error('git missing'); } });
    const stillStarted = await broken.definitions.get('work_start').execute(
      { task: 'head 探测失败也要能建会话' },
      broken.exec(),
    );
    const brokenId = sessionIdOf(stillStarted);
    assert.ok(brokenId, 'headBefore 探测失败不能阻断建会话');
    assert.equal(broken.readState().items.find((row) => row.id === brokenId).headBefore, '');
    assert.ok(broken.logs.some((line) => line.includes('headBefore 探测失败')));
  }

  // ── 8. finalizeSession → 自动写记录（字段 / 幂等 / 状态映射）───────────
  const h = createHarness({
    headProbe: async () => 'head-abc123',
    probeGit: async () => ({
      root: 'C:/repo/OneFish',
      name: 'OneFish',
      files: ['package/onefish-core/lib/work-sessions.js'],
      commits: ['abc123'],
    }),
  });
  const log = createWorkLog({ paths: { home: h.dataHome }, now: () => FIXED_NOW, rolloverHour: 4 });
  h.core.workLog = log;

  const started = await h.definitions.get('work_start').execute(
    { task: '补工作记录测试', title: '补工作记录测试' },
    h.exec(),
  );
  const sessionId = sessionIdOf(started);
  assert.ok(sessionId);

  const report = [
    '## 做了什么',
    '- 改了 package/onefish-core/lib/work-sessions.js',
    '- 测试通过',
    '',
    '## 遗留',
    '- 真实宿主验证一次',
  ].join('\n');
  await h.service.handleEvent(
    { id: sessionId },
    { type: 'assistant/message', data: { message: { content: report } } },
  );
  await h.service.handleEvent(
    { id: sessionId },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  );

  const rows = await waitFor(
    () => (readJsonl(log.logDir, DAY6).length ? readJsonl(log.logDir, DAY6) : null),
    '自动写入工作记录',
  );
  const record = rows[0];
  assert.equal(record.id, `wl_${DAY6}_${sessionId}_1`);
  assert.equal(record.source, 'auto');
  assert.equal(record.day, DAY6);
  assert.equal(record.sessionId, sessionId);
  assert.equal(record.turn, 1);
  assert.equal(record.title, 'Work · 补工作记录测试');
  assert.equal(record.task, '补工作记录测试');
  assert.equal(record.status, 'done');
  assert.deepEqual(record.project, {
    name: 'OneFish',
    root: 'C:/repo/OneFish',
    cwd: path.join(h.dir, 'work'),
  });
  assert.deepEqual(record.model, { tier: '', provider: '', model: '', reasoningEffort: '' });
  assert.equal(record.ownerSessionId, 'owner-1');
  assert.deepEqual(record.files, ['package/onefish-core/lib/work-sessions.js']);
  assert.deepEqual(record.commits, ['abc123']);
  assert.match(record.summary, /改了 package\/onefish-core\/lib\/work-sessions\.js/);
  assert.deepEqual(record.openItems, ['真实宿主验证一次']);
  assert.deepEqual(record.tags, ['OneFish', 'done', 'package/onefish-core']);
  assert.equal(record.resultPath, path.join(h.stateDir, 'work-results', `${sessionId}-1.txt`));
  assert.ok(fs.existsSync(record.resultPath));
  assert.equal(h.followups.length, 1, '通知照常投递');
  assert.equal(h.readState().items.find((row) => row.id === sessionId).status, 'done');

  // 重复 turn/end：不通知、也不重复写记录
  await h.service.handleEvent(
    { id: sessionId },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  );
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(readJsonl(log.logDir, DAY6).length, 1, '同一 sessionId:turn 只写一条');
  assert.equal(h.followups.length, 1);

  // aborted → stopped
  const started2 = await h.definitions.get('work_start').execute({ task: '第二个任务' }, h.exec());
  const sessionId2 = sessionIdOf(started2);
  await h.service.handleEvent(
    { id: sessionId2 },
    { type: 'assistant/message', data: { message: { content: '中途停下来了。' } } },
  );
  await h.service.handleEvent(
    { id: sessionId2 },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } },
  );
  const rows2 = await waitFor(
    () => (readJsonl(log.logDir, DAY6).length >= 2 ? readJsonl(log.logDir, DAY6) : null),
    '第二条工作记录',
  );
  assert.equal(rows2.find((row) => row.sessionId === sessionId2)?.status, 'stopped', 'aborted 映射成 stopped');

  // ── 9. work_log_note / work_log 工具 + 权限 ──────────────────────────
  const note = await h.definitions.get('work_log_note').execute(
    { text: '补记：a.js 已验证', openItems: ['真机复验'], tags: ['tests'] },
    h.exec(),
  );
  assert.match(note, /已记录 2026-12-06 工作日志/);
  const rows3 = await waitFor(
    () => (readJsonl(log.logDir, DAY6).length >= 3 ? readJsonl(log.logDir, DAY6) : null),
    '手动补充记录',
  );
  const manual = rows3.find((row) => row.source === 'manual');
  assert.ok(manual, '应写入 source=manual 的记录');
  assert.match(manual.id, /^wl_2026-12-06_manual_[0-9a-f-]+$/);
  assert.equal(manual.summary, '补记：a.js 已验证');
  assert.deepEqual(manual.files, []);
  assert.deepEqual(manual.commits, []);
  assert.deepEqual(manual.openItems, ['真机复验']);
  assert.deepEqual(manual.tags, ['tests']);

  // manual 正文 ≤1200 应完整存进 summary，不被 500 砍半
  const longNoteText = '长'.repeat(1100);
  await h.definitions.get('work_log_note').execute({ text: longNoteText }, h.exec());
  const rowsLong = await waitFor(
    () => readJsonl(log.logDir, DAY6).find((row) => row.summary === longNoteText),
    '长 manual 记录',
  );
  assert.equal(rowsLong.summary.length, 1100, 'manual 记录不按 500 截断');
  assert.equal(rowsLong.source, 'manual');

  const listed = await h.definitions.get('work_log').execute({ day: DAY6 }, h.exec());
  assert.match(listed, /2026-12-06 \| OneFish \| Work · 补工作记录测试 \| done \| - \| files:1 commits:1 \|/);
  assert.match(listed, /补记：a\.js 已验证/);
  assert.doesNotMatch(listed, /open:/, '非 full 不附 openItems');
  assert.ok(listed.includes(`${'长'.repeat(119)}…`), '非 full 的 manual 摘要只给 120 字预览');
  assert.equal(listed.includes(longNoteText), false, '非 full 不返回完整 manual 正文');

  const full = await h.definitions.get('work_log').execute({ day: DAY6, full: true }, h.exec());
  assert.match(full, /open:真实宿主验证一次/);
  assert.match(full, /open:真机复验/);
  assert.ok(full.includes(longNoteText), 'full=true 应完整返回 manual 的 1100 字 summary（不再 500 截断）');

  const empty = await h.definitions.get('work_log').execute({ day: '2020-01-01' }, h.exec());
  assert.match(empty, /没有匹配的工作记录/);

  for (const toolName of ['work_log', 'work_log_note']) {
    await assert.rejects(
      () => h.definitions.get(toolName).execute(
        toolName === 'work_log_note' ? { text: '越权' } : {},
        h.exec('onefish-work'),
      ),
      /只有 OneFish 主会话能管理工作会话/,
      `${toolName} 应拒绝非 onefish-core 调用`,
    );
  }
  await assert.rejects(
    () => h.definitions.get('work_log_note').execute({ text: 'x'.repeat(1201) }, h.exec()),
    /不能超过 1200 字/,
  );
  await assert.rejects(
    () => h.definitions.get('work_log_note').execute({ text: '   ' }, h.exec()),
    /text 不能为空/,
  );

  // ── 10. 记录写失败不影响通知与状态 ────────────────────────────────────
  {
    const broken = createHarness({
      workLog: { append: async () => { throw new Error('模拟磁盘满了'); } },
      probeGit: async () => ({ root: '', name: '', files: [], commits: [] }),
    });
    const startedText = await broken.definitions.get('work_start').execute(
      { task: '记录会失败的任务' },
      broken.exec(),
    );
    const brokenId = sessionIdOf(startedText);
    await broken.service.handleEvent(
      { id: brokenId },
      { type: 'assistant/message', data: { message: { content: '工作完成。' } } },
    );
    await broken.service.handleEvent(
      { id: brokenId },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    );
    await new Promise((resolve) => setTimeout(resolve, 120));

    assert.equal(broken.followups.length, 1, '记录失败不影响通知');
    const item = broken.readState().items.find((row) => row.id === brokenId);
    assert.equal(item.status, 'done');
    assert.equal(item.lastNotifiedTurn, 1, '记录失败不影响通知投递回写');
    assert.equal(item.pendingNotice, '');
    assert.ok(broken.logs.some((line) => line.includes('工作记录写入失败')), '记录失败要记日志');
  }

  console.log('✅ 工作记录数据层与自动写入测试通过');
} finally {
  for (const dir of harnessDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
  fs.rmSync(temp, { recursive: true, force: true });
}
