#!/usr/bin/env node
/**
 * preset 工具面回归：
 *   - onefish-core 不再带执行类工具，只留只读 fs + search-only web；
 *   - onefish-work 带齐读写/命令/web；
 *   - 两个 preset 的 id 与行 id 不重复。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import yaml from 'js-yaml';

const jsExprType = new yaml.Type('tag:yaml.org,2002:js', { kind: 'scalar', construct: (data) => data });
const dshSchema = yaml.DEFAULT_SCHEMA.extend([jsExprType]);

const root = path.resolve(import.meta.dirname, '..');
const file = path.join(root, 'presets', 'onefish-core.patch.yml');
const rows = yaml.load(fs.readFileSync(file, 'utf8'), { schema: dshSchema })?.[0]?.insert || [];
const definitions = new Map(rows.map((row) => [row.config?.id, row.config]));

const core = definitions.get('onefish-core');
const work = definitions.get('onefish-work');
assert.ok(core, '缺少 onefish-core preset');
assert.ok(work, '缺少 onefish-work preset');
assert.notEqual(core.id, work.id);
assert.ok(Number(work.order) > Number(core.order), '工作 preset 应排在后面');

function idsOf(preset) {
  return new Set((preset.plugins || []).map((row) => row.id));
}

const coreIds = idsOf(core);
const workIds = idsOf(work);
assert.equal(coreIds.size, (core.plugins || []).length, 'onefish-core 的行 id 必须唯一');
assert.equal(workIds.size, (work.plugins || []).length, 'onefish-work 的行 id 必须唯一');

// OneFish：不再有执行类工具
for (const removed of ['tool-bash', 'tool-pwsh', 'tool-fs-search', 'tool-jobs', 'tool-subagent', 'tool-subagent-control']) {
  assert.ok(!coreIds.has(removed), `onefish-core 不应再包含 ${removed}`);
}
assert.ok(!(core.plugins || []).some((row) => row.name === '@deepseek-ai/dsh-tool-subagent'), '不应再挂 subagent');
assert.ok(coreIds.has('tool-web'), 'onefish-core 保留 tool-web（search-only）');

// OneFish：fs 只读
const coreFs = core.plugins.find((row) => row.id === 'tool-fs');
assert.equal(coreFs?.config?.read, true);
assert.equal(coreFs?.config?.readImage, true);
assert.equal(coreFs?.config?.write, false);
assert.equal(coreFs?.config?.edit, false);
assert.equal(coreFs?.config?.applyPatch, false);

// OneFish：web 只搜索
const coreWeb = core.plugins.find((row) => row.id === 'tool-web');
assert.equal(coreWeb?.config?.search, true);
assert.equal(coreWeb?.config?.fetch, false);

// OneFish：保留对话类
for (const kept of ['persona', 'tool-ask-user', 'tool-todo', 'compaction']) {
  assert.ok(coreIds.has(kept), `onefish-core 应保留 ${kept}`);
}

// 三条 MCP 只挂 core preset；worker 不挂（全局也不再注册）。
const mcpIds = ['mcp-onefish-core', 'mcp-onefish-bili', 'mcp-onefish-self-reminder'];
for (const id of mcpIds) {
  assert.ok(coreIds.has(id), `onefish-core 应包含 ${id}`);
  assert.ok(!workIds.has(id), `onefish-work 不应包含 ${id}`);
}
const coreServers = core.plugins
  .filter((row) => row.name === '@deepseek-ai/dsh-mcp-client')
  .map((row) => row.config?.serverName);
assert.deepEqual(coreServers.sort(), ['onefish-bili', 'onefish-core', 'onefish-self-reminder']);

// 工作会话：执行类齐全，不带 ask-user
for (const needed of ['persona', 'tool-fs', 'tool-fs-search', 'tool-jobs', 'tool-todo', 'tool-web', 'compaction']) {
  assert.ok(workIds.has(needed), `onefish-work 缺少 ${needed}`);
}
assert.ok(workIds.has('tool-bash') || workIds.has('tool-pwsh'), '工作会话需要命令工具');
assert.ok(!workIds.has('tool-ask-user'), '工作会话不应直接找主人');

const workFs = work.plugins.find((row) => row.id === 'tool-fs');
assert.notEqual(workFs?.config?.write, false, '工作会话需要写文件');
const workWeb = work.plugins.find((row) => row.id === 'tool-web');
assert.equal(workWeb?.config?.fetch, true, '工作会话要能抓网页');

// 两份 persona 文案要区分职责
const corePersona = core.plugins.find((row) => row.id === 'persona');
const workPersona = work.plugins.find((row) => row.id === 'persona');
assert.match(String(corePersona?.config?.prefix || ''), /work_start/);
assert.match(String(workPersona?.config?.prefix || ''), /工作会话/);
assert.match(String(workPersona?.config?.prefix || ''), /汇报/);

// 交付自查只属于 worker：三条要点必须齐，主会话提示词不得被注入
const workPrompt = String(workPersona?.config?.prefix || '');
const corePrompt = String(corePersona?.config?.prefix || '');
assert.match(workPrompt, /【交付自查】/, 'worker 提示词缺少交付自查');
assert.match(workPrompt, /验收标准/, '交付自查缺少逐条核对验收标准');
assert.match(workPrompt, /未交/, '交付自查缺少「未交」标记');
assert.match(workPrompt, /推断/, '交付自查缺少「推断」标记');
assert.doesNotMatch(corePrompt, /交付自查/, 'onefish-core 主会话提示词不得出现交付自查');

console.log('✅ preset 工具面测试通过');
