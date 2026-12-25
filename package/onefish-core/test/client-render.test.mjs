#!/usr/bin/env node
/**
 * 设置页「有数据」渲染回归：把九个页签各渲染一次，确保真实数据形状下不抛异常。
 *
 * 做法：用一个极小的 React 替身，按 useState 的声明顺序注入假数据，
 * 然后切换 tab 值再渲染。这不能替代浏览器验收，但能挡住「某个页签一进就白屏」这类错误。
 *
 * ⚠️ 如果 client.js 里 useState 的顺序/数量变了，这里的 seedFor 顺序要同步改。
 * 配置中心的逐分组渲染 / 覆盖核对在 client-config.test.mjs 里做。
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { normalizeConfig } from '../lib/core/domain/config.js';

let seed = [];
let hookIndex = 0;
let inRender = false;

const fakeReact = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat() }),
  useState(initial) {
    assert.ok(inRender, 'useState 只能在渲染期调用');
    const index = hookIndex;
    hookIndex += 1;
    if (index in seed) return [seed[index], () => {}];
    return [typeof initial === 'function' ? initial() : initial, () => {}];
  },
  useCallback(fn) { return fn; },
  useEffect() {},
};

let loaded = null;
globalThis.window = {
  __ModuleLoader__: {
    load({ id, factory }) {
      loaded = { id, exports: factory(() => fakeReact) };
    },
  },
};

await import(pathToFileURL(path.join(import.meta.dirname, '..', 'lib', 'client.js')).href);
const { OneFishCoreSection } = loaded.exports;

const overview = {
  home: "C:/data",
  persona: { name: "测试角色", chars: 42, configured: true, preview: "# 测试" },
  session: { currentDay: "2026-11-24", workspaceTitle: "onefish", active: { sessionId: "s-1", bootPackAt: 1 } },
  memory: { total: 3, core: 1, active: 1, knowledge: 1 },
  archive: { days: 5 },
  components: [{ id: "bili", name: "B站", version: "0.1.0", status: "running", error: "", capabilities: ["dm", "comment"] }],
};

const persona = { name: "测试角色", source: "characters/c1/persona.md", text: "# 测试角色\n" };
const characters = { current: "c1", items: [{ id: "c1", name: "测试角色" }, { id: "c2", name: "备用" }] };
const memories = [
  { id: "m1", tier: "core", kind: "commit", text: "一条核心记忆", importance: 5 },
  { id: "m2", tier: "active", kind: "fact", text: "一条普通记忆", importance: 3 },
];
// 用真实 normalizeConfig 生成完整配置形状，避免假 fixture 漏段/带弃用键。
const config = normalizeConfig({
  rolloverHour: 4,
  workspacePath: "C:/ws",
  recall: { topK: 3 },
});
const idle = { enabled: false, active: true, idleMs: 15 * 60000, firedToday: 0, config: config.idleClock };
const workCatalog = {
  ok: true,
  unavailable: false,
  groups: [
    {
      id: "opencode-go",
      name: "OpenCode Go",
      models: [
        { id: "glm-5.3-flash", name: "GLM 5.3 Flash", reasoning: { efforts: [{ id: "low", name: "Low" }, { id: "max", name: "Max" }], defaultEffort: "low" } },
        { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", reasoning: { efforts: [{ id: "max", name: "Max" }], defaultEffort: "max" } },
      ],
    },
  ],
  routableProviders: ["opencode-go"],
  failures: [],
  providerCount: 1,
  modelCount: 2,
};
const sessions = {
  active: { sessionId: "s-1", bootPackAt: 1 },
  recent: [{ day: "2026-11-24", sessionId: "s-1", state: "active", archivePath: "x", consolidatedAt: 0 }],
  stats: { currentDay: "2026-11-24", workspaceTitle: "onefish", pending: 0 },
};
const diagnostics = {
  version: "0.1.0",
  node: "v26.13.0",
  platform: "win32 x64",
  home: "C:/data",
  configFile: "C:/data/config.json",
  checks: [
    { id: "node", title: "Node 运行时", status: "pass", detail: "v26.13.0", hint: "" },
    { id: "embedding", title: "向量检索", status: "warn", detail: "未就绪", hint: "装模型" },
    { id: "sessionAdapter", title: "DSH 会话适配器", status: "fail", detail: "不可用", hint: "重启 DSH" },
  ],
  summary: { pass: 1, warn: 1, fail: 1 },
};

// 与 client.js 里 useState 的声明顺序一一对应（当前共 40 个）。
function seedFor(tabName) {
  return {
    0: tabName,        // tab
    1: "",             // busy
    2: "",             // error
    3: "",             // notice
    4: [],             // warnings
    5: overview,       // overview
    6: diagnostics,    // diagnostics
    7: persona,        // persona
    8: persona.text,   // personaDraft
    9: characters,     // characters
    10: "",            // newCharId
    11: "",            // newCharName
    12: memories,      // memories
    13: overview.memory, // memoryStats
    14: "",            // memoryQuery
    15: "",            // memoryTier
    16: "",            // newText
    17: "active",      // newTier
    18: "",            // newHalfLife
    19: "other",       // newCategory
    20: "",            // newTopic
    21: config,        // config
    22: config,        // configDraft
    23: "C:/data/config.json", // configFile
    24: idle,          // idle
    25: "",            // idlePreview
    26: sessions,      // sessions
    27: "",            // bootPreview
    28: null,          // bootYesterday
    29: "",            // consolidateDay
    30: [],            // bootstrapActions
    31: "basic",       // configGroup
    32: "",            // configSearch
    33: {},            // configListDrafts
    34: {},            // configMapNew
    35: config.work,   // workDraft
    36: workCatalog,   // workCatalog
    37: "",            // workModelName
    38: [],            // workWarnings
    39: config.idleClock, // idleDraft
  };
}

function renderTab(tabName) {
  seed = seedFor(tabName);
  hookIndex = 0;
  inRender = true;
  try {
    return OneFishCoreSection();
  } finally {
    inRender = false;
  }
}

function flattenText(node, out = []) {
  if (node === null || node === undefined || node === false) return out;
  if (typeof node === "string" || typeof node === "number") { out.push(String(node)); return out; }
  if (Array.isArray(node)) { for (const child of node) flattenText(child, out); return out; }
  if (typeof node.type === "function") {
    // 自定组件（Row / Section / Field / Empty）：像 React 那样展开，children 走 props。
    const children = node.children.length === 1 ? node.children[0] : node.children;
    flattenText(node.type({ ...node.props, children }), out);
    return out;
  }
  if (node.children) flattenText(node.children, out);
  return out;
}

const tabs = [
  ["overview", "概览"],
  ["persona", "人格"],
  ["memory", "记忆"],
  ["idle", "空闲钟"],
  ["work", "工作"],
  ["config", "配置"],
  ["session", "会话"],
  ["components", "组件"],
  ["diag", "自检"],
];

for (const [id, label] of tabs) {
  const tree = renderTab(id);
  assert.ok(tree, `${label}：应返回元素`);
  const text = flattenText(tree).join(" ");
  assert.ok(text.length > 0, `${label}：应有文字内容`);
  assert.ok(text.includes("OneFish"), `${label}：应包含页面标题`);
  console.log(`✔ ${label} 页签渲染通过（${text.length} 字）`);
}

// 有数据时不该再显示「加载中…」
const overviewTree = flattenText(renderTab("overview")).join(" ");
assert.ok(!overviewTree.includes("加载中"), "数据已就绪时不应显示加载中");
assert.ok(overviewTree.includes("测试角色"), "概览应显示人格名");
assert.ok(overviewTree.includes("B站"), "概览应列出组件");

const diagText = flattenText(renderTab("diag")).join(" ");
assert.ok(diagText.includes("DSH 会话适配器"), "自检应列出会话适配器");
assert.ok(diagText.includes("不可用"), "自检应显示失败详情");

const cfgText = flattenText(renderTab("config")).join(" ");
assert.ok(cfgText.includes("配置中心"), "配置页应是配置中心");
assert.ok(cfgText.includes("配置文件：C:/data/config.json"), "配置页应显示配置文件路径");
assert.ok(cfgText.includes("基础与容量"), "配置页默认显示基础与容量分组");
assert.ok(cfgText.includes("日切小时"), "配置页应显示基础字段");
assert.ok(cfgText.includes("每轮召回") && cfgText.includes("开机包") && cfgText.includes("写入与记忆"), "配置页应有主题导航");
assert.ok(cfgText.includes("日终整理与质量") && cfgText.includes("向量模型"), "配置页应列出 6 个主题入口");
assert.ok(!cfgText.includes("工作会话"), "工作已独立成顶层页签，配置页不再有工作会话分组");
assert.ok(!cfgText.includes("work.models"), "配置页不应再出现 work.models");
assert.ok(cfgText.includes("空闲钟") && cfgText.includes("components"), "配置页应说明空闲钟与 components 的归属");
assert.ok(cfgText.includes("三处合计 127 项固定配置"), "配置页应说明 106 + 7 + 14 = 127 的覆盖关系");
assert.ok(cfgText.includes("已与磁盘一致"), "未改动时应显示已与磁盘一致");
assert.ok(!cfgText.includes("加载中"), "配置数据就绪时不应显示加载中");
assert.ok(!cfgText.includes("recall.minScore"), "弃用键 recall.minScore 不应出现在配置页");

const workText = flattenText(renderTab("work")).join(" ");
assert.ok(workText.includes("工作会话"), "工作页应有独立页头");
assert.ok(workText.includes("模型目录（DSH 实时）") && workText.includes("1 个提供方、2 个模型"), "工作页应显示模型目录来源");
assert.ok(workText.includes("当前 2 / 8 个档位") && workText.includes("添加档位"), "工作页应渲染 work.models 档位编辑");
assert.ok(workText.includes("保存工作配置") && workText.includes("已与磁盘一致"), "工作页应有独立保存/未保存状态");
assert.ok(workText.includes("需重启插件"), "工作页应说明保存后需重启生效");
assert.ok(!workText.includes("加载中"), "工作数据就绪时不应显示加载中");

const memoryText = flattenText(renderTab("memory")).join(" ");
assert.ok(memoryText.includes("一条核心记忆"), "记忆页应列出条目");

console.log("✅ 设置页有数据渲染回归通过（9 个页签）");
