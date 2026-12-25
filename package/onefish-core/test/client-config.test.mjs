#!/usr/bin/env node
/**
 * 配置中心回归：覆盖 120 个叶子、弃用键、work.models 增删/空 effort、数组草稿、dirty/保存 payload。
 *
 * 不装 React / 不起 DSH：用极小 React 替身按 loader 形式加载 client.js，
 * 配置页纯视图 __buildConfigPage 可以直接按 draft 渲染任意分组；
 * 最后一段用 seed 的 OneFishCoreSection 走一遍真实「保存配置」按钮 → fetch payload → 服务器返回值。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DEFAULT_CONFIG, normalizeConfig } from "../lib/core/domain/config.js";

let hookSeed = [];
let hookCursor = 0;
let hookUpdates = [];
let inRender = false;

const fakeReact = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat() }),
  useState(initial) {
    assert.ok(inRender, "useState 只能在渲染期调用");
    const index = hookCursor;
    hookCursor += 1;
    const hasSeed = index in hookSeed;
    const value = hasSeed ? hookSeed[index] : (typeof initial === "function" ? initial() : initial);
    return [value, (next) => {
      const prev = index in hookSeed ? hookSeed[index] : value;
      const resolved = typeof next === "function" ? next(prev) : next;
      hookUpdates.push({ index, value: resolved });
    }];
  },
  useCallback(fn) { return fn; },
  useEffect() {},
};

let loaded = null;
globalThis.window = {
  __ModuleLoader__: {
    load({ id, factory }) {
      loaded = { id, exports: factory((name) => {
        assert.equal(name, "react", "client 只应 require('react')");
        return fakeReact;
      }) };
    },
  },
};
const clientFile = path.join(import.meta.dirname, "..", "lib", "client.js");
await import(pathToFileURL(clientFile).href);
const ex = loaded.exports;
const fields = ex.__configFields;
const groups = ex.__configGroups;
const maps = ex.__configMaps;
const workMeta = ex.__configWorkModels;
const buildConfigPage = ex.__buildConfigPage;
const H = ex.__configHelpers;
const fieldByPath = new Map(fields.map((field) => [field.path, field]));
const defaultConfig = normalizeConfig({});

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function setRawPath(root, dotted, value) {
  const parts = dotted.split(".");
  let cursor = root;
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (!cursor[parts[i]] || typeof cursor[parts[i]] !== "object" || Array.isArray(cursor[parts[i]])) cursor[parts[i]] = {};
    cursor = cursor[parts[i]];
  }
  cursor[parts[parts.length - 1]] = value;
  return root;
}

function flattenLeaves(value, prefix = "", out = []) {
  if (Array.isArray(value) || value === null || typeof value !== "object") {
    if (prefix) out.push(prefix);
    return out;
  }
  for (const key of Object.keys(value)) {
    flattenLeaves(value[key], prefix ? `${prefix}.${key}` : key, out);
  }
  return out;
}

function walkTree(node, fn) {
  if (node === null || node === undefined || node === false) return;
  if (Array.isArray(node)) { for (const child of node) walkTree(child, fn); return; }
  if (typeof node !== "object") return;
  if (typeof node.type === "function") {
    const children = node.children.length === 1 ? node.children[0] : node.children;
    walkTree(node.type({ ...node.props, children }), fn);
    return;
  }
  fn(node);
  if (node.children) walkTree(node.children, fn);
}

function textOf(node) {
  const out = [];
  (function walk(current) {
    if (current === null || current === undefined || current === false) return;
    if (typeof current === "string" || typeof current === "number") { out.push(String(current)); return; }
    if (Array.isArray(current)) { for (const child of current) walk(child); return; }
    if (typeof current !== "object") return;
    if (typeof current.type === "function") {
      const children = current.children.length === 1 ? current.children[0] : current.children;
      walk(current.type({ ...current.props, children }));
      return;
    }
    if (current.children) walk(current.children);
  })(node);
  return out.join(" ");
}

function collectInputs(tree) {
  const out = [];
  walkTree(tree, (node) => {
    if ((node.type === "input" || node.type === "select" || node.type === "textarea") && node.props && node.props["data-config-path"]) {
      out.push({ path: node.props["data-config-path"], node });
    }
  });
  return out;
}

function collectNodes(tree, predicate) {
  const out = [];
  walkTree(tree, (node) => { if (predicate(node)) out.push(node); });
  return out;
}

function findPathInput(tree, dataPath) {
  return collectInputs(tree).filter((item) => item.path === dataPath)[0]?.node || null;
}

function findButton(tree, label) {
  return collectNodes(tree, (node) => node.type === "button" && node.children && textOf(node).trim() === label)[0] || null;
}

function pathsForGroup(group) {
  const out = [];
  for (const section of group.sections) {
    out.push(...(section.fields || []));
    for (const mapPath of section.maps || []) {
      const map = maps.find((item) => item.path === mapPath);
      assert.ok(map, `分组引用了不存在的权重表 ${mapPath}`);
      for (const item of map.keys) out.push(`${mapPath}.${item.key}`);
    }
    if (section.models) {
      for (const tier of workMeta.defaultTiers) for (const prop of workMeta.props) out.push(`work.models.${tier.name}.${prop.prop}`);
    }
  }
  return out;
}

function baseView(overrides = {}) {
  const config = normalizeConfig({});
  return {
    draft: config,
    saved: config,
    file: "C:/data/config.json",
    busy: "",
    warnings: [],
    activeGroup: "basic",
    search: "",
    listDrafts: {},
    mapNew: {},
    modelName: "",
    handlers: {},
    ...overrides,
  };
}

function seedMain(overrides = {}) {
  const seed = [];
  seed[0] = "config";
  seed[1] = "";
  seed[2] = "";
  seed[3] = "";
  seed[4] = [];
  seed[21] = normalizeConfig({});
  seed[22] = clone(seed[21]);
  seed[23] = "C:/data/config.json";
  seed[31] = "basic";
  seed[32] = "";
  seed[33] = {};
  seed[34] = {};
  seed[35] = "";
  for (const [index, value] of Object.entries(overrides)) seed[Number(index)] = value;
  return seed;
}

function renderMain(seed) {
  hookSeed = seed;
  hookCursor = 0;
  hookUpdates = [];
  inRender = true;
  try {
    return ex.OneFishCoreSection();
  } finally {
    inRender = false;
  }
}

const tests = [];
function test(title, fn) { tests.push({ title, fn }); }

// ── a) 120/120 覆盖、分组与逐组渲染 ──────────────────────────────────
test("元数据与 DEFAULT_CONFIG 逐叶对应：127 = 120（本页）+ 7（idleClock），无重复无遗漏", () => {
  const allLeaves = flattenLeaves(DEFAULT_CONFIG);
  assert.equal(allLeaves.length, 127, "DEFAULT_CONFIG 应有 127 个叶子");
  const idleLeaves = allLeaves.filter((item) => item.startsWith("idleClock."));
  assert.equal(idleLeaves.length, 7);
  const expected = allLeaves.filter((item) => !item.startsWith("idleClock."));
  assert.equal(expected.length, 120);

  const paths = fields.map((field) => field.path);
  assert.equal(paths.length, 120, "字段元数据应为 120 项");
  assert.equal(new Set(paths).size, 120, "字段元数据不能重复");
  assert.deepEqual([...paths].sort(), [...expected].sort(), "120 个非 idleClock 叶子必须一一对应");
  assert.equal(paths.some((item) => item.startsWith("idleClock.")), false, "配置页不应重复 idleClock");
  assert.equal(paths.some((item) => item === "components" || item.startsWith("components.")), false, "components 是动态配置，不硬造字段");

  for (const field of fields) {
    assert.equal(typeof field.label, "string", `${field.path} 缺中文标签`);
    assert.ok(field.label.trim().length > 0, `${field.path} 中文标签不能为空`);
    assert.equal(typeof field.hint, "string", `${field.path} 缺说明`);
    assert.ok(field.hint.trim().length > 0, `${field.path} 说明不能为空`);
    assert.ok(H.deepEqual(H.getPath(DEFAULT_CONFIG, field.path), field.default), `${field.path} 元数据默认值应与 DEFAULT_CONFIG 一致`);
    assert.ok(["int", "number", "bool", "string", "select", "list"].includes(field.type), `${field.path} 未知控件类型 ${field.type}`);
    if (field.type === "int" || field.type === "number") {
      assert.ok(Number.isFinite(field.step) && field.step > 0, `${field.path} 缺合法 step`);
      if (field.type === "int") assert.ok(Number.isInteger(field.step), `${field.path} 整数控件 step 应为整数`);
      if (field.path === "memory.systemHalfLifeDays") {
        assert.equal(field.min, -1);
        assert.equal(field.max, undefined, "systemHalfLifeDays 后端无上限，不应假造 max");
        assert.match(field.rangeText, /正整数或 -1/);
      } else {
        assert.ok(Number.isFinite(field.min) && Number.isFinite(field.max), `${field.path} 缺 min/max`);
        assert.ok(field.min <= field.max, `${field.path} min 应不大于 max`);
      }
    }
    if (field.type === "select") {
      assert.ok(Array.isArray(field.options) && field.options.length >= 2, `${field.path} 枚举选项不足`);
      assert.ok(field.options.some((option) => option.value === field.default), `${field.path} 默认值不在选项里`);
      for (const option of field.options) assert.ok(option.label && typeof option.label === "string");
    }
    if (field.type === "list") {
      assert.ok(Array.isArray(field.default));
      assert.ok(Number.isInteger(field.list.maxItems) && field.list.maxItems > 0);
      assert.ok(Number.isInteger(field.list.maxChars) && field.list.maxChars > 0);
    }
  }

  const grouped = groups.flatMap(pathsForGroup);
  assert.equal(grouped.length, 120, "分组应引用恰好 120 个叶子");
  assert.equal(new Set(grouped).size, 120, "分组引用不能重复");
  assert.deepEqual([...grouped].sort(), [...expected].sort(), "分组引用的叶子必须等于 DEFAULT_CONFIG 的非 idleClock 叶子");
  assert.deepEqual(groups.map((group) => group.id), ["basic", "boot", "recall", "memory", "quality", "work", "embedding"]);
  assert.equal(groups.length, 7);
  let total = 0;
  for (const group of groups) {
    assert.equal(ex.__configGroupCounts[group.id], pathsForGroup(group).length, `${group.title} 计数应与实际叶子一致`);
    assert.ok(group.desc && group.desc.length > 0);
    for (const section of group.sections) assert.ok(section.title && section.title.length > 0);
    total += ex.__configGroupCounts[group.id];
  }
  assert.equal(total, 120);
});

test("配置页能渲染全部 7 个分组，分组内每个叶子都有唯一可编辑控件", () => {
  const config = normalizeConfig({});
  for (const group of groups) {
    const tree = buildConfigPage(baseView({ activeGroup: group.id }));
    const expected = pathsForGroup(group);
    const inputs = collectInputs(tree);
    assert.deepEqual(inputs.map((item) => item.path).sort(), [...expected].sort(), `${group.title}：渲染出的控件应与本组叶子一一对应`);
    const text = textOf(tree);
    assert.ok(text.includes(group.title), `${group.title}：应显示分组标题`);
    assert.ok(text.includes("保存配置") && text.includes("撤销改动"), `${group.title}：应保留保存/撤销动作`);
    assert.ok(text.includes("已与磁盘一致"), `${group.title}：未改动状态应正确`);
    // 120 个叶子的完整路径都必须作为可见文字出现（映射行 / 模型档位属性也一样）。
    for (const dataPath of expected) assert.ok(text.includes(dataPath), `${group.title}：页面应可见原 key/路径 ${dataPath}`);
    // 普通字段（非映射/非模型）的中文标签和原 key 必须在页面上可见。
    for (const section of group.sections) {
      for (const dataPath of section.fields || []) {
        const field = fieldByPath.get(dataPath);
        assert.ok(field, `${group.title} 引用了不存在的字段 ${dataPath}`);
        assert.ok(text.includes(field.label), `${group.title}：应显示中文标签「${field.label}」`);
        assert.ok(text.includes(field.path), `${group.title}：应显示原 key ${field.path}`);
      }
      for (const mapPath of section.maps || []) {
        const map = maps.find((item) => item.path === mapPath);
        assert.ok(text.includes(map.title), `${group.title}：应显示权重表标题 ${map.title}`);
        assert.ok(text.includes(map.path), `${group.title}：应显示权重表路径 ${map.path}`);
        for (const item of map.keys) assert.ok(text.includes(item.key) && text.includes(item.label), `${map.title}：应显示键名与中文名`);
      }
      if (section.models) {
        assert.ok(text.includes("work.models"));
        assert.ok(text.includes("默认档位") && text.includes("opencode-go"));
        for (const prop of workMeta.props) assert.ok(text.includes(prop.prop), `模型档位应显示 ${prop.prop}`);
      }
    }
    // 每个分组的导航里都列出全部 7 个主题入口。
    for (const other of groups) assert.ok(text.includes(other.title), `${group.title} 视图应保留主题入口「${other.title}」`);
  }
  // 默认分组 basic 只有 13 个控件，不会一屏渲染 120 个输入框。
  assert.equal(collectInputs(buildConfigPage(baseView())).length, 13);
});

test("搜索能跨分组定位，并能清空回到当前主题", () => {
  const config = normalizeConfig({});
  const hit = buildConfigPage(baseView({ activeGroup: "basic", search: "复审到期" }));
  const hitPaths = collectInputs(hit).map((item) => item.path);
  assert.ok(hitPaths.includes("memory.quality.warnReviewDue"), "搜索应命中“复审到期数量阈值”");
  assert.ok(!hitPaths.includes("rolloverHour"), "搜索不应显示无关的基础字段");
  assert.ok(textOf(hit).includes("日终整理与质量"), "跨组搜索结果应带分组标题");
  assert.ok(findButton(hit, "清空搜索"), "非空搜索应提供清空按钮");

  const modelsHit = buildConfigPage(baseView({ activeGroup: "basic", search: "work.models" }));
  const modelTreeText = textOf(modelsHit);
  assert.ok(modelTreeText.includes("添加档位"), "搜索 work.models 应显示档位表");
  assert.ok(collectInputs(modelsHit).some((item) => item.path === "work.models.quick.provider"));

  const miss = buildConfigPage(baseView({ search: "不存在的配置词xyz" }));
  assert.equal(collectInputs(miss).length, 0);
  assert.ok(textOf(miss).includes("没有匹配"), "无结果应给出清楚空状态");
  assert.ok(textOf(miss).includes("120"), "搜索框提示应显示总项数");

  // 点击分组入口会切组；按钮 aria-pressed 反映当前分组。
  let selected = "";
  const nav = buildConfigPage(baseView({ handlers: { onSelectGroup: (id) => { selected = id; } } }));
  const workPill = collectNodes(nav, (node) => node.type === "button" && node.children && textOf(node).startsWith("工作会话"))[0];
  assert.ok(workPill, "应有工作会话入口");
  workPill.props.onClick();
  assert.equal(selected, "work");
  const activePill = collectNodes(nav, (node) => node.type === "button" && node.props["aria-pressed"] === true);
  assert.equal(activePill.length, 1);
  assert.ok(textOf(activePill[0]).startsWith("基础与容量"));
});

// ── 默认值 / 范围 / 选项 / 词表限制与 normalizeConfig 对齐 ─────────────
test("默认值、数值范围、枚举与词表限制与 normalizeConfig 完全一致", () => {
  for (const field of fields) {
    assert.ok(H.deepEqual(H.getPath(DEFAULT_CONFIG, field.path), field.default), `${field.path} 默认值不一致`);
    if (field.type === "int" && field.path !== "memory.systemHalfLifeDays") {
      const low = normalizeConfig(setRawPath({}, field.path, field.min - 1));
      const high = normalizeConfig(setRawPath({}, field.path, field.max + 1));
      assert.equal(H.getPath(low, field.path), field.min, `${field.path}：低于 min 应被归一化到 min=${field.min}`);
      assert.equal(H.getPath(high, field.path), field.max, `${field.path}：高于 max 应被归一化到 max=${field.max}`);
    }
    if (field.type === "number") {
      const low = normalizeConfig(setRawPath({}, field.path, field.min - 0.5));
      const high = normalizeConfig(setRawPath({}, field.path, field.max + 0.5));
      assert.ok(Math.abs(H.getPath(low, field.path) - field.min) < 1e-9, `${field.path}：低于 min 应被夹紧`);
      assert.ok(Math.abs(H.getPath(high, field.path) - field.max) < 1e-9, `${field.path}：高于 max 应被夹紧`);
    }
    if (field.type === "select") {
      for (const option of field.options) {
        const normalized = normalizeConfig(setRawPath({}, field.path, option.value));
        assert.equal(H.getPath(normalized, field.path), option.value, `${field.path} 应接受选项 ${option.value}`);
      }
      const invalid = normalizeConfig(setRawPath({}, field.path, "__not_a_mode__"));
      assert.equal(H.getPath(invalid, field.path), field.default, `${field.path} 非法枚举应回退默认`);
    }
    if (field.type === "list") {
      const many = Array.from({ length: field.list.maxItems + 3 }, (_, index) => `x${index}`);
      const truncated = H.getPath(normalizeConfig(setRawPath({}, field.path, many)), field.path);
      assert.equal(truncated.length, field.list.maxItems, `${field.path} 后端最多保留 ${field.list.maxItems} 项`);
      const longItem = "a".repeat(field.list.maxChars + 5);
      const clipped = H.getPath(normalizeConfig(setRawPath({}, field.path, [longItem])), field.path);
      assert.equal(clipped[0].length, field.list.maxChars, `${field.path} 单项最多 ${field.list.maxChars} 字`);
    }
  }
  // systemHalfLifeDays 是“正整数或 -1”，不是连续区间，后端对 0 等非法值回退默认。
  assert.equal(normalizeConfig({ memory: { systemHalfLifeDays: -1 } }).memory.systemHalfLifeDays, -1);
  assert.equal(normalizeConfig({ memory: { systemHalfLifeDays: 1 } }).memory.systemHalfLifeDays, 1);
  assert.equal(normalizeConfig({ memory: { systemHalfLifeDays: 0 } }).memory.systemHalfLifeDays, 365);
  assert.equal(normalizeConfig({ memory: { systemHalfLifeDays: 1.5 } }).memory.systemHalfLifeDays, 365);
  const halfLife = H.getPath(DEFAULT_CONFIG, "memory.systemHalfLifeDays");
  assert.equal(halfLife, 365);
  assert.match(fieldByPath.get("memory.systemHalfLifeDays").hint, /正整数，或 -1/);
});

// ── b) 弃用键不复活 ────────────────────────────────────────────────
test("弃用字段不出现在元数据、规范分组视图或 client.js 的字段表里", () => {
  const legacy = [
    "recall.minScore",
    "recall.minRelevance",
    "recall.minQueryChars",
    "bootMemory.core",
    "bootMemory.coreWarnChars",
    "bootMemory.activeMaxItems",
    "bootMemory.activeMaxChars",
    "bootMemory.dedupeAgainstCore",
    "bootMemory.coreOverflow",
  ];
  const metadataText = JSON.stringify({ fields, groups, maps });
  for (const key of legacy) assert.ok(!metadataText.includes(key), `元数据不应再出现弃用键 ${key}`);
  const source = fs.readFileSync(clientFile, "utf8");
  for (const key of legacy) assert.ok(!source.includes(key), `client.js 不应再出现弃用键 ${key}`);

  for (const group of groups) {
    const tree = buildConfigPage(baseView({ activeGroup: group.id }));
    const text = textOf(tree);
    const inputPaths = collectInputs(tree).map((item) => item.path);
    for (const key of legacy) {
      assert.ok(!text.includes(key), `${group.title} 视图文字不应出现弃用键 ${key}`);
      assert.equal(inputPaths.some((item) => item === key || item.startsWith(`${key}.`)), false, `${group.title} 不应渲染弃用键 ${key}`);
    }
  }
});

// ── c) work.models 增删 / 空 effort / 上限 8 ─────────────────────────
test("work.models：添加/删除自定义档位、最多 8 个、空 effort 省略且 UI 接线正确", () => {
  const base = clone(DEFAULT_CONFIG.work.models);
  assert.deepEqual(
    Object.fromEntries(workMeta.defaultTiers.map((tier) => [tier.name, {
      provider: tier.provider, model: tier.model, reasoningEffort: tier.reasoningEffort,
    }])),
    DEFAULT_CONFIG.work.models,
    "工作档位默认表应与 DEFAULT_CONFIG.work.models 一致",
  );
  assert.equal(workMeta.max, 8);
  assert.equal(ex.__configGroupCounts.work, 8 + 6);

  const added = H.addWorkModel(base, "  custom  ");
  assert.equal(added.ok, true);
  assert.deepEqual(Object.keys(added.models), ["quick", "deep", "custom"]);
  assert.deepEqual(added.models.custom, { provider: "", model: "" }, "新档位从空 provider/model 开始，不应带 reasoningEffort");
  assert.deepEqual(base, DEFAULT_CONFIG.work.models, "纯函数不能改原对象");
  assert.equal(H.addWorkModel(base, "quick").reason, "duplicate");
  assert.equal(H.addWorkModel(base, "   ").reason, "empty");
  assert.equal(H.addWorkModel(base, "quick").ok, false);

  let eight = {};
  for (let i = 0; i < 8; i += 1) {
    const result = H.addWorkModel(eight, `tier${i}`);
    assert.equal(result.ok, true, `第 ${i + 1} 个档位应能添加`);
    eight = result.models;
  }
  const ninth = H.addWorkModel(eight, "tier8");
  assert.equal(ninth.ok, false);
  assert.equal(ninth.reason, "limit");
  assert.equal(Object.keys(ninth.models).length, 8);

  const without = H.removeWorkModel(added.models, "custom");
  assert.deepEqual(Object.keys(without), ["quick", "deep"]);
  assert.ok("custom" in added.models, "删除返回新对象，不改原对象");

  const cleared = H.setWorkModelField(base, "quick", "reasoningEffort", "");
  assert.equal("reasoningEffort" in cleared.quick, false, "空 effort 必须省略 key");
  assert.equal(cleared.quick.provider, "opencode-go");
  assert.equal(cleared.quick.model, "glm-5.3-flash");
  assert.equal(base.quick.reasoningEffort, "low", "原对象不变");
  const blank = H.setWorkModelField(base, "quick", "reasoningEffort", "   ");
  assert.equal("reasoningEffort" in blank.quick, false, "纯空白 effort 也省略 key");
  const high = H.setWorkModelField(base, "quick", "reasoningEffort", "high");
  assert.equal(high.quick.reasoningEffort, "high");
  const providerChanged = H.setWorkModelField(base, "quick", "provider", "other-provider");
  assert.equal(providerChanged.quick.provider, "other-provider");
  assert.equal(providerChanged.quick.reasoningEffort, "low", "改 provider 不应丢掉 effort");

  // UI 接线：默认档位 + 自定义档位渲染成 3×N 个输入框；空 effort 的 input value 为空；
  // onChange 会走 setWorkModelField，删除按钮会走 removeWorkModel。
  let draft = clone(normalizeConfig({}));
  let models = H.setWorkModelField(draft.work.models, "quick", "reasoningEffort", "");
  models = H.addWorkModel(models, "custom").models;
  draft.work = { ...draft.work, models };
  const updates = [];
  const tree = buildConfigPage(baseView({
    draft,
    saved: defaultConfig,
    activeGroup: "work",
    handlers: { onSetValue: (dataPath, value) => updates.push({ dataPath, value }) },
  }));
  const workInputs = collectInputs(tree).filter((item) => item.path.startsWith("work.models."));
  assert.equal(workInputs.length, 9, "quick/deep/custom 三个档位 × 三个属性");
  assert.deepEqual(workInputs.map((item) => item.path).sort(), [
    "work.models.custom.model", "work.models.custom.provider", "work.models.custom.reasoningEffort",
    "work.models.deep.model", "work.models.deep.provider", "work.models.deep.reasoningEffort",
    "work.models.quick.model", "work.models.quick.provider", "work.models.quick.reasoningEffort",
  ]);
  const quickEffort = findPathInput(tree, "work.models.quick.reasoningEffort");
  assert.equal(quickEffort.props.value, "", "被省略的 effort 输入框应为空串");
  assert.equal(findPathInput(tree, "work.models.quick.provider").props.value, "opencode-go");
  assert.equal(findPathInput(tree, "work.models.quick.model").props.value, "glm-5.3-flash");
  assert.equal(findPathInput(tree, "work.models.deep.reasoningEffort").props.value, "max");
  assert.equal(findPathInput(tree, "work.models.custom.provider").props.value, "");
  quickEffort.props.onChange({ target: { value: "high" } });
  assert.equal(updates.at(-1).dataPath, "work.models");
  assert.equal(updates.at(-1).value.quick.reasoningEffort, "high");
  assert.equal(updates.at(-1).value.quick.provider, "opencode-go");
  quickEffort.props.onChange({ target: { value: "" } });
  assert.equal("reasoningEffort" in updates.at(-1).value.quick, false, "清空 effort 后 draft 里应省略 key");

  const removeCustom = collectNodes(tree, (node) => node.type === "button" && node.props["data-remove-model"] === "custom")[0];
  assert.ok(removeCustom, "自定义档位应有删除按钮");
  removeCustom.props.onClick();
  assert.equal(updates.at(-1).dataPath, "work.models");
  assert.equal("custom" in updates.at(-1).value, false);
  assert.ok("quick" in updates.at(-1).value && "deep" in updates.at(-1).value);

  let addCalled = 0;
  const addView = buildConfigPage(baseView({ draft, saved: defaultConfig, activeGroup: "work", modelName: "fresh", handlers: { onModelAdd: () => { addCalled += 1; } } }));
  const addButton = findButton(addView, "添加档位");
  assert.ok(addButton && addButton.props.disabled === false, "合法新档位名应可添加");
  addButton.props.onClick();
  assert.equal(addCalled, 1);
  for (const badName of ["", "quick", "  quick  "]) {
    const badTree = buildConfigPage(baseView({ draft, saved: defaultConfig, activeGroup: "work", modelName: badName }));
    const button = findButton(badTree, "添加档位");
    assert.equal(button.props.disabled, true, `档位名「${badName}」不应允许添加`);
  }
  let full = {};
  for (let i = 0; i < 8; i += 1) full = H.addWorkModel(full, `tier${i}`).models;
  const fullTree = buildConfigPage(baseView({ draft: { ...draft, work: { ...draft.work, models: full } }, saved: defaultConfig, activeGroup: "work", modelName: "tier8" }));
  assert.equal(findButton(fullTree, "添加档位").props.disabled, true, "满 8 个档位后不能添加");
  assert.ok(textOf(fullTree).includes("8 / 8"));
});

// ── d) 数组词表输入不吞分隔符 ───────────────────────────────────────
test("数组词表：原始分隔草稿保留逗号/最后一项，失焦后显示规范列表", () => {
  assert.deepEqual(H.parseListInput("早上好, 你好，在吗\n晚安\r\n谢谢"), ["早上好", "你好", "在吗", "晚安", "谢谢"]);
  assert.deepEqual(H.parseListInput("早上好,"), ["早上好"], "尾随逗号不应变成空项");
  assert.deepEqual(H.parseListInput("早上好, 早"), ["早上好", "早"], "正在输入的最后一项必须保留");
  assert.deepEqual(H.parseListInput("  , ,"), []);
  assert.deepEqual(H.parseListInput(""), []);
  assert.equal(H.formatListInput(["早上好", "你好"]), "早上好, 你好");
  assert.equal(H.formatListInput([]), "");
  assert.equal(H.formatListInput(null), "");

  const listPath = "recall.socialWords";
  let drafts = {};
  let raw = "早";
  drafts = H.updateListDraft(drafts, listPath, raw);
  assert.equal(H.getListInputValue(drafts, listPath, H.parseListInput(raw)), "早", "只输入一个字时不应被吞");
  raw = "早上好,";
  drafts = H.updateListDraft(drafts, listPath, raw);
  assert.equal(H.getListInputValue(drafts, listPath, H.parseListInput(raw)), "早上好,", "逗号必须留在输入草稿里");
  raw = "早上好,早";
  drafts = H.updateListDraft(drafts, listPath, raw);
  assert.equal(H.getListInputValue(drafts, listPath, H.parseListInput(raw)), "早上好,早", "逗号后继续输入不能丢字");
  assert.deepEqual(H.parseListInput(raw), ["早上好", "早"]);
  raw = "早上好，早安,";
  drafts = H.updateListDraft(drafts, listPath, raw);
  assert.deepEqual(H.parseListInput(raw), ["早上好", "早安"], "中文逗号也是分隔符，尾项为空忽略");
  assert.equal(H.getListInputValue(drafts, listPath, H.parseListInput(raw)), "早上好，早安,");
  // 失焦（clearListDraft）后回落到由配置数组生成的规范文本。
  const committed = H.parseListInput(raw);
  drafts = H.clearListDraft(drafts, listPath);
  assert.equal(H.getListInputValue(drafts, listPath, committed), "早上好, 早安");
  const untouched = {};
  assert.equal(H.getListInputValue(untouched, listPath, ["早上好", "你好"]), "早上好, 你好");

  // UI 接线：listDrafts 里有原文时 input.value 使用原文，onChange/onBlur 传递路径和原文。
  const config = normalizeConfig({});
  config.recall.socialWords = ["早上好", "你好"];
  const calls = [];
  const tree = buildConfigPage(baseView({
    draft: config, saved: defaultConfig, activeGroup: "recall",
    listDrafts: { [listPath]: "早上好," },
    handlers: {
      onListInput: (dataPath, value) => calls.push(["input", dataPath, value]),
      onListCommit: (dataPath) => calls.push(["commit", dataPath]),
    },
  }));
  const input = findPathInput(tree, listPath);
  assert.ok(input, "应渲染社交句词表输入框");
  assert.equal(input.props.value, "早上好,", "列表输入框应显示独立草稿而不是即时 join 后的结果");
  input.props.onChange({ target: { value: "早上好,早" } });
  assert.deepEqual(calls.at(-1), ["input", listPath, "早上好,早"]);
  input.props.onBlur();
  assert.deepEqual(calls.at(-1), ["commit", listPath]);
  for (const dataPath of ["recall.socialWords", "recall.addressWords", "recall.socialParticles", "recall.skipPrefixes"]) {
    const item = findPathInput(buildConfigPage(baseView({ activeGroup: "recall" })), dataPath);
    assert.ok(item, `${dataPath} 应使用多行文本域输入词表`);
    assert.equal(item.type, "textarea", "词表用 textarea，逗号和换行都能自然输入");
    assert.equal(item.props.value.length >= 0, true);
  }
});

// ── e) dirty / 补丁 / 保存 payload / 告警展示 ─────────────────────────
test("dirty 与保存补丁：结构相等忽略键序；只提交改过的顶层段；空 effort 已被省略", () => {
  const saved = normalizeConfig({});
  assert.equal(H.isConfigDirty(saved, clone(saved)), false);
  const reordered = {};
  for (const key of Object.keys(saved).reverse()) reordered[key] = saved[key];
  assert.equal(H.isConfigDirty(saved, reordered), false, "对象键顺序不同不应算 dirty");
  assert.equal(H.deepEqual({ a: [1, 2] }, { a: [2, 1] }), false, "数组顺序不同应算不同");
  assert.equal(H.deepEqual({ a: { x: 1, y: 2 } }, { a: { y: 2, x: 1 } }), true);

  const draft = clone(saved);
  draft.recall.topK = 99;
  draft.work.models = H.setWorkModelField(draft.work.models, "quick", "reasoningEffort", "");
  draft.work.models = H.addWorkModel(draft.work.models, "custom").models;
  draft.work.models = H.setWorkModelField(draft.work.models, "custom", "provider", "opencode-go");
  draft.work.models = H.setWorkModelField(draft.work.models, "custom", "model", "some-model");
  assert.equal(H.isConfigDirty(saved, draft), true);
  const patch = H.buildConfigPatch(saved, draft);
  assert.deepEqual(Object.keys(patch).sort(), ["recall", "work"], "只提交发生变化的顶层段");
  assert.deepEqual(patch.recall, draft.recall);
  assert.deepEqual(patch.work, draft.work);
  assert.equal(patch.work.models.quick.reasoningEffort, undefined);
  assert.equal("reasoningEffort" in patch.work.models.quick, false, "补丁里空 effort 不应出现");
  assert.deepEqual(patch.work.models.custom, { provider: "opencode-go", model: "some-model" });
  assert.equal("idleClock" in patch, false, "没改的 idleClock 不应混进补丁");
  assert.equal("memory" in patch, false);

  const normalized = normalizeConfig(draft);
  assert.equal(normalized.recall.topK, 6);
  assert.equal(H.isConfigDirty(saved, normalized), true);
  assert.equal(H.isConfigDirty(normalized, normalized), false);
});

test("服务端 applied 提示区分即时生效与需重启；warnings 带中文标签、路径与原值/实际值", () => {
  const both = H.describeConfigApplied({ live: ["idleClock"], restart: ["recall", "work"] });
  assert.deepEqual(both.live, ["空闲钟"]);
  assert.deepEqual(both.restart, ["每轮召回", "工作会话"]);
  assert.match(both.text, /已立即生效：空闲钟/);
  assert.match(both.text, /需重启插件后生效：每轮召回、工作会话/);
  const restartOnly = H.describeConfigApplied({ live: [], restart: ["recall", "work"] });
  assert.ok(!restartOnly.text.includes("立即生效"), "只有重启项时不能写成即时生效");
  assert.match(restartOnly.text, /需重启插件后生效/);
  const liveOnly = H.describeConfigApplied({ live: ["idleClock"], restart: [] });
  assert.match(liveOnly.text, /已立即生效：空闲钟/);
  assert.equal(liveOnly.text.includes("重启"), false);

  const config = normalizeConfig({});
  const warnings = [
    { path: "recall.topK", requested: 99, applied: 6, reason: "已按取值范围修正" },
    { path: "work.models.custom.provider", requested: "", applied: undefined, reason: "未知配置项，已忽略" },
    { path: "bootMemory.priorityByTopicCategory.canon", requested: 2, applied: 1, reason: "已按取值范围修正" },
  ];
  const tree = buildConfigPage(baseView({ draft: config, saved: config, warnings }));
  const text = textOf(tree);
  assert.ok(text.includes("保存结果：服务端修正了 3 项"));
  assert.ok(text.includes("每轮最多召回条数") && text.includes("recall.topK"));
  assert.ok(text.includes("填 99 → 实际 6；已按取值范围修正"));
  assert.ok(text.includes("工作档位 custom · 提供方 Provider") && text.includes("work.models.custom.provider"));
  assert.ok(text.includes("填 “” → 实际 （未保留）；未知配置项，已忽略"));
  assert.ok(text.includes("开机包 topic 优先级 · 设定 / 正典") && text.includes("bootMemory.priorityByTopicCategory.canon"));
  assert.equal(H.formatWarningValue(["早上好", "你好"]), "[早上好、你好]");
  assert.equal(H.formatWarningValue("[\"a\",\"b\"]"), "[a、b]");
  assert.equal(H.formatWarningValue(false), "关");
  assert.equal(H.formatWarningValue(""), "“”");
  assert.equal(H.formatWarningValue(undefined), "（未保留）");
});

test("真实「保存配置」按钮：POST payload 是改过的顶层段，成功后回写并清 dirty，提示照实区分", async () => {
  const saved = normalizeConfig({});
  const draft = clone(saved);
  draft.recall.topK = 99; // 服务端会夹到 6，并回报 warning
  draft.work.models = H.setWorkModelField(draft.work.models, "quick", "reasoningEffort", "");
  draft.work.models = H.addWorkModel(draft.work.models, "custom").models;
  draft.work.models = H.setWorkModelField(draft.work.models, "custom", "provider", "opencode-go");
  draft.work.models = H.setWorkModelField(draft.work.models, "custom", "model", "some-model");

  // 改过的草稿 → 保存按钮可用、dirty 文案出现。
  const dirtyTree = renderMain(seedMain({ 21: saved, 22: draft }));
  const dirtyText = textOf(dirtyTree);
  assert.ok(dirtyText.includes("有未保存的改动"));
  const dirtySaveButtons = collectNodes(dirtyTree, (node) => node.type === "button" && node.children && textOf(node).trim() === "保存配置");
  assert.equal(dirtySaveButtons.length, 2, "顶部与底部各一个保存按钮");
  for (const button of dirtySaveButtons) assert.equal(button.props.disabled, false);

  const returnedConfig = normalizeConfig(draft);
  const returnedWarnings = [{ path: "recall.topK", requested: 99, applied: 6, reason: "已按取值范围修正" }];
  const requests = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    requests.push({ url, init, body: JSON.parse(init.body) });
    return {
      ok: true, status: 200,
      json: async () => ({
        ok: true,
        config: returnedConfig,
        applied: { live: [], restart: ["recall", "work"] },
        warnings: returnedWarnings,
      }),
    };
  };
  try {
    await dirtySaveButtons[0].props.onClick();
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "/dsh-onefish-core/api/config");
  assert.equal(requests[0].init.method, "POST");
  assert.equal(requests[0].init.headers["content-type"], "application/json");
  assert.deepEqual(Object.keys(requests[0].body.config).sort(), ["recall", "work"]);
  assert.equal(requests[0].body.config.recall.topK, 99);
  assert.equal(requests[0].body.config.work.models.quick.reasoningEffort, undefined);
  assert.equal("reasoningEffort" in requests[0].body.config.work.models.quick, false);
  assert.deepEqual(requests[0].body.config.work.models.custom, { provider: "opencode-go", model: "some-model" });

  const lastUpdate = (index) => hookUpdates.filter((item) => item.index === index).at(-1);
  assert.deepEqual(lastUpdate(4).value, returnedWarnings, "warnings 应保存到页面状态并展示在配置页");
  assert.equal(lastUpdate(21).value, returnedConfig, "保存成功后 config 应回写服务端归一化结果");
  assert.equal(lastUpdate(22).value, returnedConfig, "保存成功后 configDraft 应回写服务端归一化结果");
  assert.deepEqual(lastUpdate(33).value, {}, "保存后清空数组输入草稿");
  assert.deepEqual(lastUpdate(34).value, {});
  assert.equal(lastUpdate(35).value, "");
  const notice = lastUpdate(3).value;
  assert.match(notice, /^配置已保存/);
  assert.match(notice, /需重启插件后生效：每轮召回、工作会话/);
  assert.match(notice, /服务端修正了 1 项，详见配置页/);
  assert.ok(!notice.includes("已立即生效"), "本次没有 idleClock 改动，不能提示即时生效");

  // 服务端返回后应用相同结果再渲染：dirty 应清掉、保存/撤销都应禁用。
  const cleanTree = renderMain(seedMain({ 21: returnedConfig, 22: clone(returnedConfig) }));
  const cleanText = textOf(cleanTree);
  assert.ok(cleanText.includes("已与磁盘一致"));
  assert.ok(!cleanText.includes("有未保存的改动"));
  const cleanButtons = collectNodes(cleanTree, (node) => node.type === "button" && node.children && textOf(node).trim() === "保存配置");
  for (const button of cleanButtons) assert.equal(button.props.disabled, true);
  const resetButtons = collectNodes(cleanTree, (node) => node.type === "button" && node.children && textOf(node).trim() === "撤销改动");
  assert.equal(resetButtons.length, 2);
  for (const button of resetButtons) assert.equal(button.props.disabled, true);

  // 警告卡也应实际出现在配置页里（含中文标签 + 路径 + 原因）。
  const warningText = textOf(renderMain(seedMain({ 4: returnedWarnings, 21: returnedConfig, 22: clone(returnedConfig) })));
  assert.ok(warningText.includes("保存结果：服务端修正了 1 项"));
  assert.ok(warningText.includes("每轮最多召回条数") && warningText.includes("recall.topK"));
  assert.ok(warningText.includes("填 99 → 实际 6；已按取值范围修正"));
});

test("主组件的列表输入走独立草稿：显示原文，同时提交解析后的数组；保存 payload 带解析结果", async () => {
  const saved = normalizeConfig({});
  const draft = clone(saved);
  draft.recall.socialWords = ["早上好"];
  const tree = renderMain(seedMain({
    21: saved, 22: draft, 31: "recall", 33: { "recall.socialWords": "早上好," },
  }));
  const input = findPathInput(tree, "recall.socialWords");
  assert.ok(input, "主组件配置页应渲染词表输入");
  assert.equal(input.props.value, "早上好,", "主组件渲染时使用 configListDrafts 原文");

  // 模拟 onChange：主组件的 setConfigListInput 会把原文写入 configListDrafts、把解析结果写进 configDraft。
  // 这里用 fakeReact 的 setState 只记录更新、不重渲染；确认它按约定发出两项更新。
  input.props.onChange({ target: { value: "早上好,早" } });
  const listDraftUpdate = hookUpdates.filter((item) => item.index === 33).at(-1);
  const configDraftUpdate = hookUpdates.filter((item) => item.index === 22).at(-1);
  assert.equal(listDraftUpdate.value["recall.socialWords"], "早上好,早");
  assert.deepEqual(configDraftUpdate.value.recall.socialWords, ["早上好", "早"]);

  const patch = H.buildConfigPatch(saved, configDraftUpdate.value);
  assert.deepEqual(patch.recall.socialWords, ["早上好", "早"]);
});

test("主组件：添加自定义档位 / 自定义权重键都直接进入 configDraft，相关输入草稿随之清空", () => {
  const saved = normalizeConfig({});
  const tree = renderMain(seedMain({ 21: saved, 22: clone(saved), 31: "work", 35: "fast" }));
  const addButton = findButton(tree, "添加档位");
  assert.ok(addButton && addButton.props.disabled === false);
  addButton.props.onClick();
  const afterAddModel = hookUpdates.filter((item) => item.index === 22).at(-1).value;
  assert.deepEqual(afterAddModel.work.models.fast, { provider: "", model: "" });
  assert.equal("reasoningEffort" in afterAddModel.work.models.fast, false);
  assert.equal(hookUpdates.filter((item) => item.index === 35).at(-1).value, "", "添加后新档位名输入框应清空");

  const bootTree = renderMain(seedMain({
    21: saved, 22: clone(saved), 31: "boot",
    34: { "bootMemory.priorityByTopicCategory": "project" },
  }));
  const mapInput = findPathInput(bootTree, "bootMemory.priorityByTopicCategory.commitment");
  assert.ok(mapInput, "权重表的默认键应渲染成数字输入");
  assert.equal(mapInput.props.type, "number");
  assert.equal(mapInput.props.min, 0);
  assert.equal(mapInput.props.max, 1);
  mapInput.props.onChange({ target: { value: "0.9" } });
  const afterMapEdit = hookUpdates.filter((item) => item.index === 22).at(-1).value;
  assert.equal(afterMapEdit.bootMemory.priorityByTopicCategory.commitment, 0.9);
  assert.equal(afterMapEdit.bootMemory.priorityByTopicCategory.canon, 0.8, "改一个键不能丢其他默认键");

  // 真实 React 会在 onChange 后重渲染，闭包里的 configDraft 已是改过的版本；这里用新 seed 模拟那次重渲染。
  const bootTreeAfterEdit = renderMain(seedMain({
    21: saved, 22: afterMapEdit, 31: "boot",
    34: { "bootMemory.priorityByTopicCategory": "project" },
  }));
  const addMapButton = findButton(bootTreeAfterEdit, "添加键");
  assert.ok(addMapButton && addMapButton.props.disabled === false);
  addMapButton.props.onClick();
  const afterMapAdd = hookUpdates.filter((item) => item.index === 22).at(-1).value;
  assert.equal(afterMapAdd.bootMemory.priorityByTopicCategory.project, 0.5, "新键用该表的初始权重");
  assert.equal(afterMapAdd.bootMemory.priorityByTopicCategory.commitment, 0.9, "新增键不应覆盖用户刚改的权重");
  assert.equal(hookUpdates.filter((item) => item.index === 34).at(-1).value["bootMemory.priorityByTopicCategory"], "");
});

test("清空数字 / 非法数字输入不会崩：草稿写空串或原文，后端归一化后照实警告", () => {
  const calls = [];
  const tree = buildConfigPage(baseView({
    activeGroup: "recall",
    handlers: { onSetValue: (dataPath, value) => calls.push([dataPath, value]) },
  }));
  const topK = findPathInput(tree, "recall.topK");
  assert.equal(topK.props.type, "number");
  assert.equal(topK.props.min, 1);
  assert.equal(topK.props.max, 6);
  assert.equal(topK.props.step, 1);
  topK.props.onChange({ target: { value: "" } });
  assert.deepEqual(calls.at(-1), ["recall.topK", ""], "清空数字输入应写空串交给后端归一化");
  assert.equal(normalizeConfig({ recall: { topK: "" } }).recall.topK, 1, "空串在后端 Number('')=0 后被夹到 min 1");
  topK.props.onChange({ target: { value: "not-a-number" } });
  assert.deepEqual(calls.at(-1), ["recall.topK", "not-a-number"], "非有限数字不变成 NaN，保留原文让后端回退默认并 warning");
  assert.equal(normalizeConfig({ recall: { topK: "not-a-number" } }).recall.topK, 3, "非法值在后端回退默认 3");
  // 空串在文本输入里直接是空串，渲染时不会崩。
  const clearedString = buildConfigPage(baseView({ draft: { ...normalizeConfig({}), work: { ...normalizeConfig({}).work, preset: "" } }, activeGroup: "work" }));
  assert.equal(findPathInput(clearedString, "work.preset").props.value, "");
});

const failed = [];
for (const { title, fn } of tests) {
  try {
    await fn();
    console.log(`✔ ${title}`);
  } catch (error) {
    failed.push({ title, error });
    console.error(`✘ ${title}\n  ${error?.stack || error}`);
  }
}
if (failed.length) {
  console.error(`\n${failed.length} 项失败`);
  process.exit(1);
}
console.log(`✅ 配置中心回归通过（${tests.length} 项：覆盖 120/120、弃用键、work.models、数组草稿、dirty/保存）`);
