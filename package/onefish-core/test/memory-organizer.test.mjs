#!/usr/bin/env node
/**
 * 日终记忆整理（agent 式）回归：
 *   - 提示词软约束 / 只整理日常；
 *   - state/memory-runs/<day>.input.jsonl 只写日常、过滤 onefish-* 注入，可分页读；
 *   - 记忆整理分身的删除硬权限（core 拒绝、每天 5 条、按 04:00 换日、owner 不占额度）；
 *   - 假 sessionController：onefish-memory 会话、prompt、等 turn/end、小结落盘、失败/超时 pending；
 *   - 无日常素材不调用整理分身；日终顺序不回退。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCore } from '../lib/core/index.js';
import { createDshMemoryOrganizer } from '../lib/core/adapters/dsh/memory-organizer.js';
import {
  MEMORY_ORGANIZER_MAX_DELETES_PER_DAY,
  buildMemoryOrganizerPrompt,
  renderManifestForPrompt,
} from '../lib/core/application/memory-organizer.js';
import { DAILY_HEADING, WORK_HEADING } from '../lib/core/application/day-summary.js';
import { CONCLUSION_PROMPT_MARKER } from '../lib/core/application/work-conclusions.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const DAY1 = '2026-12-16';
const DAY2 = '2026-12-17';
const DAY1_TIME = new Date(2026, 11, 16, 12, 0, 0, 0).getTime();
const DAY2_TIME = new Date(2026, 11, 17, 12, 0, 0, 0).getTime();

const DAILY_MESSAGES = [
  { event: { type: 'user/message', seq: 1, at: DAY1_TIME, data: { role: 'user', content: [{ type: 'text', text: '今天有点累，晚上想早点睡，顺便聊聊周末去哪。' }] } } },
  { event: { type: 'assistant/message', seq: 2, at: DAY1_TIME, data: { message: { role: 'assistant', content: [{ type: 'text', text: '那就早点休息，周末我陪你出去走走。' }] } } } },
];
const WORK_MESSAGES = [
  { event: { type: 'user/message', seq: 3, at: DAY1_TIME, data: { role: 'user', content: [{ type: 'text', text: '把 OneFish 仓库的 commit abc123 跑一遍测试。' }] } } },
  { event: { type: 'assistant/message', seq: 4, at: DAY1_TIME, data: { message: { role: 'assistant', content: [{ type: 'text', text: '测试通过，Work · 整理测试 完成。' }] } } } },
];
const INJECTED_MESSAGES = [
  { event: { type: 'user/message', seq: 5, at: DAY1_TIME, data: { role: 'user', content: [{ type: 'text', text: '【开机包】2026-12-16 注入内容' }] } } },
  { event: { type: 'user/message', seq: 6, at: DAY1_TIME, data: { role: 'user', content: [{ type: 'text', text: '【工作会话完成】Work · 不该进记忆' }] } } },
];

const tempDirs = [];
function tempDir(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `onefish-${name}-`));
  tempDirs.push(dir);
  return dir;
}

function messageLines(prompt) {
  return String(prompt).split('\n')
    .map((line) => /^\[([^\]]+)\]\s*(主人|我)：(.*)$/.exec(line))
    .filter(Boolean)
    .map((match) => ({ id: match[1], text: match[3] }));
}

function isWorkText(text) {
  return /OneFish|abc123|commit|测试通过|Work ·/.test(String(text));
}

/** 检查是否含孤立 UTF-16 代理码元（合法 emoji 代理对不算）。 */
function hasLoneSurrogate(text) {
  const value = String(text ?? '');
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (i + 1 >= value.length || next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function defaultComplete(prompt) {
  const text = String(prompt);
  if (text.includes('【待分类消息】')) {
    return JSON.stringify({
      messages: messageLines(text).map((line) => ({
        id: line.id,
        kind: isWorkText(line.text) ? 'work' : 'daily',
      })),
    });
  }
  if (text.includes(CONCLUSION_PROMPT_MARKER)) {
    return JSON.stringify({ conclusions: ['结论一', '结论二', '结论三'] });
  }
  return `${DAILY_HEADING}\n- 主人今天有点累\n\n${WORK_HEADING}\n- 工作测试通过`;
}

const FINAL_SUMMARY = '新增 1 条 active：主人今天有点累想早点睡；没有更新、替代或软删。';
const INTERIM_TEXT = '我先读一下当天原文，再查一下旧记忆。';

/**
 * 建一个日终 rig：
 *   - 假日会话适配器（history 给测试消息）；
 *   - 假 sessionController 给 createDshMemoryOrganizer 用（记录 preset / prompt / cleanup）；
 *   - memoryComplete 假模型管分类、摘要、结论（不经过 DSH completion）。
 */
function createRig({ messages = [...DAILY_MESSAGES, ...WORK_MESSAGES, ...INJECTED_MESSAGES], organizerMode = 'success' } = {}) {
  const temp = tempDir('memory-organizer');
  let now = DAY1_TIME;
  const order = [];
  const trace = {
    create: [],
    rename: [],
    prompt: [],
    archived: [],
    eventsCalls: new Map(),
  };

  const sessionAdapter = {
    createCount: 0,
    async createDaily() {
      this.createCount += 1;
      return { sessionId: `daily-${this.createCount}`, workspaceAttached: true };
    },
    async history() { return messages; },
    async archive() {},
  };

  const organizerSessions = new Map();
  const sessionController = {
    async create(request) {
      trace.create.push(request);
      const sessionId = `organizer-${trace.create.length}`;
      organizerSessions.set(sessionId, { eventsCalls: 0 });
      return { sessionId, agentPreset: request.agentPreset };
    },
    async rename(request) { trace.rename.push(request); return {}; },
    async prompt(request) {
      trace.prompt.push({ sessionId: request.sessionId, text: request.content?.[0]?.text || '' });
      order.push('organize');
      return { accepted: true };
    },
    async events(request) {
      const sessionId = request?.address?.sessionId || '';
      const state = organizerSessions.get(sessionId);
      if (state) {
        state.eventsCalls += 1;
        trace.eventsCalls.set(sessionId, state.eventsCalls);
      }
      const calls = state?.eventsCalls || 1;
      const interim = { event: { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: '先想一下' }, { type: 'text', text: INTERIM_TEXT }] } } } };
      const final = { event: { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: FINAL_SUMMARY }] } } } };
      if (organizerMode === 'abort') {
        return { records: [interim, final, { event: { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } } }] };
      }
      if (organizerMode === 'timeout') return { records: [interim] };
      // 默认成功：第一次只看到过渡话，没有 turn/end；第二次才看到最终小结和 turn/end。
      if (calls <= 1) return { records: [interim] };
      return {
        records: [
          interim,
          { event: { type: 'tool/call', data: { name: 'mcp__onefish-memory__memory_day_read' } } },
          final,
          { event: { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } },
        ],
      };
    },
  };

  const workspace = {
    id: 'ws-memory-test',
    path: temp,
    title: 'onefish-memory',
    sessionIds: [],
    async attachSession(sessionId) { this.sessionIds.push(sessionId); },
  };
  const workspaceRegistry = {
    async resolveByPath() { return workspace; },
    async archiveSession(sessionId, options) {
      trace.archived.push({ sessionId, options });
    },
  };

  // 真实适配器返回 { organize } 对象，直接交给 core；这里不再包成函数。
  const memoryOrganizer = createDshMemoryOrganizer({
    sessionController,
    workspaceRegistry,
    preset: 'onefish-memory',
    cwd: temp,
    logger: () => {},
    timeoutMs: organizerMode === 'timeout' ? 40 : 5_000,
    pollMs: 5,
  });

  const complete = async (prompt) => {
    const text = String(prompt);
    if (text.includes('【待分类消息】')) order.push('classify');
    else if (text.includes(CONCLUSION_PROMPT_MARKER)) order.push('conclusion');
    else order.push('summary');
    return defaultComplete(text);
  };

  const core = createCore({
    home: temp,
    repoRoot: ROOT,
    sessionAdapter,
    memoryOrganizer,
    memoryComplete: complete,
    now: () => now,
    config: {
      autoConsolidate: false,
      consolidateOnBootstrap: false,
      rolloverHour: 4,
      workspacePath: temp,
      workspaceTitle: 'onefish',
    },
  });

  const originalArchive = core.archive.consolidateDay.bind(core.archive);
  core.archive.consolidateDay = (input) => { order.push('archive'); return originalArchive(input); };
  const originalMaintain = core.memory.maintain.bind(core.memory);
  core.memory.maintain = async (input) => { order.push('maintain'); return originalMaintain(input); };
  const originalAdd = core.memory.add.bind(core.memory);
  core.memory.add = (input, ...rest) => {
    if (String(input?.id || '').startsWith('worklog:')) order.push('worklog');
    return originalAdd(input, ...rest);
  };

  async function consolidate() {
    await core.session.ensureToday();
    now = DAY2_TIME;
    await core.session.ensureToday();
    return core.session.consolidateDay(DAY1);
  }

  return { core, temp, trace, order, memoryOrganizer, consolidate, organizerSessions };
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`✅ ${name}`);
}

try {
  await test('整理提示词：日期、只整理日常、清单与 memory_apply_ops 规则齐全', () => {
    const prompt = buildMemoryOrganizerPrompt({ day: DAY1 });
    assert.match(prompt, /^帮我整理 2026-12-16 的记忆。/);
    assert.match(prompt, /mcp__onefish-memory__persona_get/);
    assert.match(prompt, /mcp__onefish-memory__memory_day_read/);
    assert.match(prompt, /mcp__onefish-memory__memory_search/);
    assert.match(prompt, /mcp__onefish-memory__memory_list/);
    assert.match(prompt, /mcp__onefish-memory__memory_apply_ops/);
    assert.match(prompt, /宁缺毋滥/);
    assert.match(prompt, /core 只收身份、边界、长期承诺、不可逆事实/);
    assert.match(prompt, /0–2 条/);
    assert.match(prompt, /3 条也可以/);
    assert.match(prompt, /只整理日常，工作串一律不进记忆/);
    assert.match(prompt, /worklog:.*只读/);
    assert.match(prompt, /不记密码、令牌/);
    assert.match(prompt, /别写日志流水账/);
    assert.match(prompt, /最多 5 条/);
    assert.match(prompt, /core.*软删|delete 软删/);
    assert.match(prompt, /简短小结/);
    assert.match(prompt, /manifestItemId/);
    assert.match(prompt, /rejected/);
    assert.ok(prompt.includes('目标 id 必须落在所引用的 topic:/related:/duplicate: 等候选项的 entryIds 里'));
    assert.ok(prompt.includes('msg:*` 是新消息项，entryIds 为空，不能拿来做改动旧条的依据'));
    assert.ok(prompt.includes('`sourceRefs` 才写消息 seq'));
    assert.ok(prompt.includes('应引用：xxx'));
    assert.throws(() => buildMemoryOrganizerPrompt({ day: 'bad' }), /day/);
  });

  await test('清单提示词：每个候选项展示 manifestItemId 与 entryIds 对应关系，msg:* 明确空 entryIds', () => {
    const manifest = {
      day: DAY1,
      runId: 'memory-run:2026-12-16:test',
      inputFile: `state/memory-runs/${DAY1}.input.jsonl`,
      reviewBatch: { total: 1, truncated: false },
      items: [
        { id: 'msg:7', type: 'new-message', seq: 7, entryIds: [] },
        {
          id: 'topic:咖啡喜好', type: 'topic', topicCategory: 'preference', entryIds: ['mem_a', 'mem_a2'],
          entries: [
            { id: 'mem_a', tier: 'active', status: 'active', topicRole: 'current', topic: '咖啡喜好', text: '喜欢咖啡' },
            { id: 'mem_a2', tier: 'active', status: 'active', topicRole: 'current', topic: '咖啡喜好', text: '也爱喝茶' },
          ],
        },
        {
          id: 'related:mem_b', type: 'related', strong: false, entryIds: ['mem_b'],
          entries: [{ id: 'mem_b', tier: 'knowledge', status: 'active', text: '表情语义' }],
        },
        {
          id: 'review:mem_c', type: 'review', strong: true, dueReasons: ['half-life'], entryIds: ['mem_c'],
          entries: [{ id: 'mem_c', tier: 'active', status: 'active', topic: '待复审', text: '旧承诺' }],
        },
        {
          id: 'conflict:咖啡喜好', type: 'conflict', strong: true, entryIds: ['mem_a', 'mem_a3'],
          entries: [
            { id: 'mem_a', tier: 'active', status: 'active', topic: '咖啡喜好', text: '喜欢咖啡' },
            { id: 'mem_a3', tier: 'active', status: 'active', topic: '咖啡喜好', text: '咖啡喜好二版' },
          ],
        },
        {
          id: 'duplicate:mem_a+mem_b', type: 'duplicate', strong: false, similarity: 0.82,
          entryIds: ['mem_a', 'mem_b'],
          entries: [{ id: 'mem_a', text: '喜欢咖啡' }, { id: 'mem_b', text: '表情语义' }],
        },
      ],
    };
    const text = renderManifestForPrompt(manifest).join('\n');
    assert.ok(text.includes('manifestItemId=msg:7｜entryIds=[]'));
    assert.ok(text.includes('manifestItemId=topic:咖啡喜好｜entryIds=[mem_a, mem_a2]'));
    assert.ok(text.includes('manifestItemId=related:mem_b｜entryIds=[mem_b]'));
    assert.ok(text.includes('manifestItemId=review:mem_c｜entryIds=[mem_c]'));
    assert.ok(text.includes('manifestItemId=conflict:咖啡喜好｜entryIds=[mem_a, mem_a3]'));
    assert.ok(text.includes('manifestItemId=duplicate:mem_a+mem_b｜entryIds=[mem_a, mem_b]'));
    assert.ok(text.includes('目标 id 必须落在所引用的 topic:/related:/duplicate: 等候选项的 entryIds 里'));
    assert.ok(text.includes('msg:* 是今日新消息项，entryIds 为空，不能拿来做改动旧条的依据'));
    assert.ok(text.includes('消息 seq 只写进 sourceRefs'));
    const prompt = buildMemoryOrganizerPrompt({ day: DAY1, manifest });
    assert.ok(prompt.includes('manifestItemId=topic:咖啡喜好｜entryIds=[mem_a, mem_a2]'));
    assert.ok(prompt.includes('msg:*` 是新消息项，entryIds 为空，不能拿来做改动旧条的依据'));
  });

  await test('清单提示词 Unicode 截断：entryLine(90) 按码点截断，不产生孤立代理码元', () => {
    const boundary = `${'a'.repeat(89)}😀TAIL`;
    const loneInput = 'prefix\ud83csuffix';
    const manifest = {
      day: DAY1,
      runId: 'memory-run:2026-12-16:unicode',
      inputFile: `state/memory-runs/${DAY1}.input.jsonl`,
      items: [
        {
          id: 'related:mem_emoji90', type: 'related', strong: false, entryIds: ['mem_emoji90'],
          entries: [{ id: 'mem_emoji90', tier: 'knowledge', status: 'active', text: boundary }],
        },
        {
          id: 'related:mem_lone', type: 'related', strong: false, entryIds: ['mem_lone'],
          entries: [{ id: 'mem_lone', tier: 'knowledge', status: 'active', text: loneInput }],
        },
      ],
    };
    const output = renderManifestForPrompt(manifest).join('\n');
    assert.equal(hasLoneSurrogate(output), false, '提示词不能含孤立代理码元');
    assert.equal(Buffer.from(output, 'utf8').toString('utf8'), output, 'UTF-8 往返不能出现替换字符');
    assert.ok(output.includes(`${'a'.repeat(89)}😀…`), '第 90 个码点应保留完整 emoji 后再加省略号');
    assert.ok(output.includes('prefix\uFFFDsuffix'), '输入里的孤立代理应被 well-formed 防御替换');
    assert.ok(!output.includes(boundary), '超出 90 码点的 TAIL 应被截掉');
  });

  await test('memory_day_read 输入：只留日常、过滤注入、分页稳定', () => {
    const temp = tempDir('memory-day');
    const core = createCore({ home: temp, repoRoot: ROOT });
    const prepared = core.memoryDay.prepareInput({
      day: DAY1,
      events: [
        { seq: 1, role: 'user', text: '今天有点累，晚上想早点睡。' },
        { seq: 2, role: 'assistant', text: '【开机包】不该出现的内容' },
        { seq: 3, role: 'assistant', text: '【工作会话完成】Work · 不该出现' },
        { seq: 4, role: 'assistant', text: '那就早点休息。', source: { kind: 'onefish-recall' } },
        { seq: 5, role: 'user', text: '周末去哪？' },
      ],
    });
    assert.equal(prepared.count, 2);
    const file = path.join(temp, 'state', 'memory-runs', `${DAY1}.input.jsonl`);
    assert.equal(prepared.inputPath, file);
    assert.ok(fs.existsSync(file));
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(lines.length, 2);
    assert.ok(!lines.some((line) => /开机包|Work ·|onefish/.test(line.text)), '注入消息不能进输入文件');

    const first = core.memoryDay.read({ day: DAY1, offset: 0, limit: 1 });
    assert.equal(first.total, 2);
    assert.equal(first.offset, 0);
    assert.equal(first.limit, 1);
    assert.equal(first.nextOffset, 1);
    assert.equal(first.records.length, 1);
    assert.deepEqual(first.records[0], { seq: 1, role: 'user', text: '今天有点累，晚上想早点睡。' });
    const second = core.memoryDay.read({ day: DAY1, offset: 1, limit: 1 });
    assert.equal(second.nextOffset, null);
    assert.equal(second.records.length, 1);
    assert.deepEqual(second.records[0], { seq: 5, role: 'user', text: '周末去哪？' });

    // 读路径兜底：手工往文件里塞注入行，也读不出来。
    fs.appendFileSync(file, `${JSON.stringify({ day: DAY1, seq: 99, role: 'user', text: '【记忆召回】不该读' })}\n`, 'utf8');
    const guarded = core.memoryDay.read({ day: DAY1, offset: 0, limit: 10 });
    assert.equal(guarded.total, 2);
    assert.ok(!guarded.records.some((row) => /记忆召回/.test(row.text)));

    assert.throws(() => core.memoryDay.read({ day: 'bad' }), /day 必须是/);
    assert.throws(() => core.memoryDay.read({ day: DAY2 }), /没有.*日常原文输入/);
  });

  await test('整理分身删除硬约束：core 可软删且有审计可恢复、active/knowledge 每天 5 条', async () => {
    const temp = tempDir('memory-delete');
    let clock = new Date(2026, 11, 17, 3, 59, 0, 0).getTime();
    const core = createCore({
      home: temp,
      repoRoot: ROOT,
      now: () => clock,
      config: { rolloverHour: 4 },
    });
    const add = (text, tier, kind = 'fact') => core.memory.add({
      text, tier, kind, importance: tier === 'core' ? 5 : 3,
      halfLifeDays: tier === 'core' ? -1 : 30,
      topicCategory: 'other',
      sourceRefs: [{ day: DAY2, kind: 'manual' }],
    });
    const src = [{ day: DAY2, kind: 'manual' }];
    const coreEntry = await add('身份：我是测试角色', 'core');
    const active = [await add('偏好一', 'active', 'preference'), await add('偏好二', 'active', 'preference')];
    const knowledge = await add('黑话一', 'knowledge', 'slang');

    // core 不再需要主人逐条批准：整理分身可软删，留审计、可恢复，且不占 active/knowledge 额度。
    const coreDeleted = await core.memory.removeByConsolidator(coreEntry.id, { sourceRefs: src, reason: '复核后移除' });
    assert.equal(coreDeleted.ok, true);
    assert.ok(coreDeleted.entry.deletedAt > 0);
    assert.equal(coreDeleted.entry.by, 'consolidator');
    const auditFile = path.join(temp, 'memory', 'audit', 'changes.jsonl');
    const auditRows = fs.readFileSync(auditFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const delAudit = auditRows.filter((row) => row.op === 'delete' && row.targetId === coreEntry.id).at(-1);
    assert.ok(delAudit && delAudit.before && delAudit.after && delAudit.sourceRefs);
    assert.equal(core.memory.get(coreEntry.id).deletedAt > 0, true);
    const restored = await core.memory.restore(coreEntry.id, { sourceRefs: src, actor: 'consolidator', reason: '恢复' });
    assert.equal(restored.deletedAt, null);
    assert.ok(auditRows.concat().length >= 2);

    const first = await core.memory.removeByConsolidator(active[0].id, { sourceRefs: src });
    assert.equal(first.ok, true);
    assert.equal(first.deletedToday, 1, 'core 删除不占 5 条额度');
    assert.equal(first.entry.by, 'consolidator');
    assert.equal(first.entry.meta.memoryOrganizer, true);
    assert.equal((await core.memory.removeByConsolidator(knowledge.id, { sourceRefs: src })).ok, true, 'knowledge 可删');
    assert.equal((await core.memory.remove(active[1].id, { sourceRefs: src, actor: 'owner' })).by, 'owner', 'owner 删除走原语义');
    assert.equal((await core.memory.removeByConsolidator(active[1].id, { sourceRefs: src })).ok, false, '已经由 owner 删掉的条目不能再删');

    // 再删 2 条凑满 5 条整理额度。
    const extra = [await add('偏好三', 'active', 'preference'), await add('偏好四', 'active', 'preference')];
    assert.equal((await core.memory.removeByConsolidator(extra[0].id, { sourceRefs: src })).deletedToday, 3);
    assert.equal((await core.memory.removeByConsolidator(extra[1].id, { sourceRefs: src })).deletedToday, 4);
    const fifth = await add('偏好五', 'active', 'preference');
    assert.equal((await core.memory.removeByConsolidator(fifth.id, { sourceRefs: src })).deletedToday, 5);

    const sixth = await add('偏好六', 'active', 'preference');
    const over = await core.memory.removeByConsolidator(sixth.id, { sourceRefs: src });
    assert.equal(over.ok, false);
    assert.match(over.error, new RegExp(`最多软删 ${MEMORY_ORGANIZER_MAX_DELETES_PER_DAY} 条`));
    assert.equal(core.memory.get(sixth.id).deletedAt, null, '第 6 条拒绝不能落盘');
    assert.ok(core.memory.list({ tier: 'active', limit: 100 }).some((row) => row.id === sixth.id), '第 6 条仍在 active');

    // 04:00 换逻辑日后额度重置。
    clock = new Date(2026, 11, 17, 4, 0, 0, 0).getTime();
    const nextDay = await core.memory.removeByConsolidator(sixth.id, { sourceRefs: src });
    assert.equal(nextDay.ok, true);
    assert.equal(nextDay.deletedToday, 1);
  });

  await test('回归：真实 createDshMemoryOrganizer 直连 core，consolidateDay 不把对象当函数调用', async () => {
    const rig = createRig();
    assert.equal(typeof rig.memoryOrganizer, 'object', '适配器应返回 { organize } 对象');
    assert.equal(typeof rig.memoryOrganizer.organize, 'function');
    assert.notEqual(typeof rig.memoryOrganizer, 'function', '回归场景要求不包函数包装器');
    const result = await rig.consolidate();
    assert.equal(result.status, 'consolidated');
    assert.equal(result.incomplete, undefined);
    const entry = rig.core.session.status().recent.find((item) => item.day === DAY1);
    assert.doesNotMatch(String(entry.lastError || ''), /memoryOrganizer is not a function/);
    assert.equal(entry.lastError, '');
    assert.equal(rig.trace.create.length, 1);
    assert.equal(rig.trace.create[0].agentPreset, 'onefish-memory');
    assert.ok(fs.existsSync(path.join(rig.temp, 'state', 'memory-runs', `${DAY1}.md`)), '真实整理器的小结应落盘');
  });

  await test('日终编排：创建 onefish-memory 会话、prompt 带日期、等 turn/end、记成功', async () => {
    const rig = createRig();
    const { core, temp, trace } = rig;
    const result = await rig.consolidate();

    assert.equal(result.status, 'consolidated');
    assert.ok(result.memoryConsolidatedAt > 0);
    const entry = core.session.status().recent.find((item) => item.day === DAY1);
    assert.equal(entry.status, 'consolidated');
    assert.ok(entry.memoryConsolidatedAt > 0);

    assert.equal(trace.create.length, 1);
    assert.equal(trace.create[0].agentPreset, 'onefish-memory');
    assert.deepEqual(trace.rename, [{ sessionId: 'organizer-1', title: `memory-organize-${DAY1}` }]);
    assert.equal(trace.prompt.length, 1);
    assert.match(trace.prompt[0].text, /^帮我整理 2026-12-16 的记忆。/);
    assert.match(trace.prompt[0].text, /只整理日常/);
    assert.match(trace.prompt[0].text, /memory_apply_ops/);
    assert.match(trace.prompt[0].text, /清单 runId：memory-run:2026-12-16:/);
    assert.match(trace.prompt[0].text, /msg:1/);
    assert.ok(fs.existsSync(path.join(temp, 'state', 'memory-runs', `${DAY1}.manifest.json`)), '清单应在创建整理会话前落盘');
    assert.ok(fs.existsSync(path.join(temp, 'state', 'memory-runs', `${DAY1}.pending.jsonl`)), '整理收尾应落待裁清单文件');
    assert.equal(fs.readFileSync(path.join(temp, 'state', 'memory-runs', `${DAY1}.pending.jsonl`), 'utf8'), '');
    assert.ok(trace.eventsCalls.get('organizer-1') >= 2, '要先看到过渡话再等到 turn/end');
    assert.deepEqual(trace.archived.map((item) => item.sessionId), ['organizer-1'], '整理结束要归档会话');

    // 输入文件只含分类后的日常，工作与注入都不进。
    const inputFile = path.join(temp, 'state', 'memory-runs', `${DAY1}.input.jsonl`);
    const input = fs.readFileSync(inputFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(input.length, 2, '只应有 2 条日常消息');
    assert.ok(input.some((row) => /有点累/.test(row.text)));
    assert.ok(!input.some((row) => /OneFish|abc123|commit|测试通过|Work ·/.test(row.text)), '工作串不能进整理输入');
    assert.ok(!input.some((row) => /开机包|工作会话完成/.test(row.text)), 'onefish-* 注入不能进整理输入');

    // 小结取最终助手正文，不取过渡话，且落盘。
    const summary = fs.readFileSync(path.join(temp, 'state', 'memory-runs', `${DAY1}.md`), 'utf8').trim();
    assert.equal(summary, FINAL_SUMMARY);
    assert.doesNotMatch(summary, /我先读一下/);
    assert.equal(core.memoryDay.readSummary(DAY1), FINAL_SUMMARY);

    // 阶段 3：日终流程同时生成只读质量报告，摘要 md 语义不变；plugin.log 写一行摘要。
    const qualityFile = path.join(temp, 'state', 'memory-runs', `${DAY1}.quality.json`);
    assert.ok(fs.existsSync(qualityFile), '日终应生成 <day>.quality.json');
    const quality = JSON.parse(fs.readFileSync(qualityFile, 'utf8'));
    assert.equal(quality.schema, 'onefish-memory-quality-v1');
    assert.equal(quality.readOnly, true);
    assert.equal(quality.day, DAY1);
    assert.ok(quality.metrics && quality.metrics.tiers && quality.metrics.conflicts);
    assert.equal(fs.readFileSync(path.join(temp, 'state', 'memory-runs', `${DAY1}.md`), 'utf8').trim(), FINAL_SUMMARY);
    const pluginLog = fs.readFileSync(path.join(temp, 'logs', 'plugin.log'), 'utf8');
    assert.match(pluginLog, new RegExp(`记忆质量报告 ${DAY1}`));
    assert.match(pluginLog, new RegExp(`记忆整理清单已生成：${DAY1}`), '整理清单生成日志应写入 plugin.log');
    assert.match(pluginLog, new RegExp(`记忆整理完成：${DAY1}`), '整理完成日志应写入 plugin.log');
    assert.match(pluginLog, new RegExp(`日终整理完成：${DAY1}`), '日终完成日志应写入 plugin.log');
  });

  await test('日终失败：整理会话 turn/end=aborted → failures → pending，会话仍归档', async () => {
    const rig = createRig({ organizerMode: 'abort' });
    const result = await rig.consolidate();
    assert.equal(result.incomplete, true);
    assert.equal(result.status, 'pending');
    assert.match(result.failures.join(' '), /记忆整理：.*aborted/);
    assert.equal(result.memoryConsolidatedAt ?? 0, 0);
    assert.equal(rig.core.session.status().recent.find((item) => item.day === DAY1).status, 'pending');
    assert.equal(fs.existsSync(path.join(rig.temp, 'state', 'memory-runs', `${DAY1}.md`)), false);
    // 整理失败也生成只读质量报告（记录失败后的盘面/待裁），只记日志不改变 pending 语义。
    assert.ok(fs.existsSync(path.join(rig.temp, 'state', 'memory-runs', `${DAY1}.quality.json`)), '整理失败也应落只读质量报告');
    const pluginLog = fs.readFileSync(path.join(rig.temp, 'logs', 'plugin.log'), 'utf8');
    assert.match(pluginLog, new RegExp(`记忆质量报告 ${DAY1}`));
    assert.match(pluginLog, new RegExp(`日终整理未完成：${DAY1}`), '日终失败应写入 plugin.log');
    assert.deepEqual(rig.trace.archived.map((item) => item.sessionId), ['organizer-1']);
  });

  await test('日终超时：整理会话没有 turn/end → failures → pending', async () => {
    const rig = createRig({ organizerMode: 'timeout' });
    const result = await rig.consolidate();
    assert.equal(result.incomplete, true);
    assert.equal(result.status, 'pending');
    assert.match(result.failures.join(' '), /记忆整理：.*超时/);
    assert.equal(result.memoryConsolidatedAt ?? 0, 0);
    assert.deepEqual(rig.trace.archived.map((item) => item.sessionId), ['organizer-1']);
    const pluginLog = fs.readFileSync(path.join(rig.temp, 'logs', 'plugin.log'), 'utf8');
    assert.match(pluginLog, /记忆整理会话超时：organizer-1/, '超时原因应写入 plugin.log');
    assert.match(pluginLog, new RegExp(`日终整理未完成：${DAY1}`), '日终失败应写入 plugin.log');
  });

  await test('整理会话超时日志：适配器的 logger 收到带时长超时行', async () => {
    const logs = [];
    const controller = {
      async create() { return { sessionId: 'timeout-organizer-1' }; },
      async rename() {},
      async prompt() {},
      async events() { return { records: [] }; },
      async closeSession() {},
    };
    const organizer = createDshMemoryOrganizer({
      sessionController: controller,
      logger: (line) => logs.push(String(line)),
      timeoutMs: 40,
      pollMs: 5,
    });
    await assert.rejects(
      () => organizer.organize({ day: DAY1, prompt: '整理记忆' }),
      /记忆整理会话超时：timeout-organizer-1/,
    );
    assert.ok(
      logs.some((line) => line.includes('记忆整理会话超时：timeout-organizer-1（40ms）')),
      '超时日志应带会话 id 和实际超时值',
    );
  });

  await test('整理分身失败但已提交的 rejected op 仍固化进主人待裁清单', async () => {
    const rig = createRig();
    const { core, temp } = rig;
    rig.memoryOrganizer.organize = async (input) => {
      // 会话在清单生成后调用 organize：这里模拟分身提交了一条被拒 op，然后会话失败。
      const applied = await core.memoryApply.apply({
        day: input.day,
        runId: input.runId,
        ops: [{
          op: 'add', manifestItemId: 'msg:999', text: '失败日被拒条目', tier: 'active', kind: 'fact',
          halfLifeDays: 30, topicCategory: 'other', sourceRefs: [{ day: DAY1, seq: 1 }], reason: '测试',
        }],
      });
      assert.equal(applied.rejected.length, 1);
      throw new Error('organizer failed after reject');
    };
    const result = await rig.consolidate();
    assert.equal(result.status, 'pending');
    assert.match(result.failures.join(' '), /organizer failed after reject/);
    const pendingFile = path.join(temp, 'state', 'memory-runs', `${DAY1}.pending.jsonl`);
    assert.ok(fs.existsSync(pendingFile), '失败也要落待裁清单');
    const rows = fs.readFileSync(pendingFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].code, 'manifest-item-unknown');
    assert.equal(rows[0].attemptedOp.text, '失败日被拒条目');
    assert.ok(rows[0].reason && rows[0].suggestion);
  });

  await test('无日常素材：不调用整理分身，直接记完成', async () => {
    const rig = createRig({ messages: [...WORK_MESSAGES, ...INJECTED_MESSAGES] });
    const result = await rig.consolidate();
    assert.equal(result.status, 'consolidated');
    assert.ok(result.memoryConsolidatedAt > 0);
    assert.equal(rig.trace.create.length, 0, '没有日常素材不应创建整理会话');
    assert.equal(fs.existsSync(path.join(rig.temp, 'state', 'memory-runs', `${DAY1}.input.jsonl`)), false);
  });

  await test('日终顺序不回退：归档 → 分域 → 维护 → 整理分身 → 摘要 → 结论 → worklog', async () => {
    const rig = createRig();
    rig.core.workLog.append({
      day: DAY1,
      at: DAY1_TIME,
      sessionId: 'work-session-1',
      turn: 1,
      title: 'Work · 顺序测试',
      task: '顺序测试',
      status: 'done',
      project: { name: 'OneFish', root: 'C:/repo/OneFish' },
      summary: '顺序测试完成',
      commits: ['abc123'],
    });
    const result = await rig.consolidate();
    assert.equal(result.status, 'consolidated');
    assert.deepEqual(rig.order, ['archive', 'classify', 'maintain', 'organize', 'summary', 'conclusion', 'worklog']);
    const worklog = rig.core.memory.list({ tier: 'active', limit: 100 }).find((row) => row.id === `worklog:${DAY1}`);
    assert.ok(worklog, 'worklog 条目仍应在最后写入');
  });

  await test('接线检查：分类/摘要/结论仍是 core completion，日终整理只走 onefish-memory', () => {
    const source = fs.readFileSync(path.join(ROOT, 'lib', 'index.js'), 'utf8');
    assert.match(source, /createDshCompletion\(\{[\s\S]*?preset: 'onefish-core'/);
    assert.match(source, /createDshMemoryOrganizer\(\{[\s\S]*?preset: 'onefish-memory'/);
    assert.doesNotMatch(source, /memory\.consolidate\(/, '旧 JSON 整理路径不能再接回日终');
  });

  console.log(`✅ 记忆整理（agent 式）测试通过（${passed} 项）`);
} finally {
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}
