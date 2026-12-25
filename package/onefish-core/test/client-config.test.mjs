#!/usr/bin/env node
/**
 * 配置中心 + 独立「工作」页签回归。
 *
 * 覆盖：127 = 106（配置页 6 组）+ 7（idleClock）+ 14（工作页）逐叶对应与渲染；
 * 弃用键；work.models 增删与 DSH 实时目录下拉（级联、旧值/不可用兜底、空 effort 省略）；
 * 数组草稿；dirty / 保存 payload / warnings；工作页与配置中心草稿互不覆盖；顶层页签顺序。
 *
 * 不装 React / 不起 DSH：极小 React 替身按 loader 形式加载 client.js；
 * 纯视图 __buildConfigPage / __buildWorkPage 可直接按 draft 渲染；
 * 最后用 seed 的 OneFishCoreSection 走真实按钮 → fetch payload → 服务器返回值。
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
const centerFields = ex.__configCenterFields;
const workFields = ex.__workFields;
const groups = ex.__configGroups;
const maps = ex.__configMaps;
const workMeta = ex.__configWorkModels;
const buildConfigPage = ex.__buildConfigPage;
const buildWorkPage = ex.__buildWorkPage;
const H = ex.__configHelpers;
const fieldByPath = new Map(fields.map((field) => [field.path, field]));
const defaultConfig = normalizeConfig({});

// 测试用 DSH 实时目录：默认 quick/deep 在目录里，另一个 provider 有同名模型/不同 effort，broken 是失败 provider。
const WORK_CATALOG = {
  ok: true,
  unavailable: false,
  groups: [
    {
      id: "opencode-go",
      name: "OpenCode Go",
      models: [
        { id: "glm-5.3-flash", name: "GLM 5.3 Flash", reasoning: { efforts: [{ id: "low", name: "Low" }, { id: "high", name: "High" }], defaultEffort: "low" } },
        { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", reasoning: { efforts: [{ id: "max", name: "Max" }, { id: "high", name: "High" }], defaultEffort: "max" } },
        { id: "plain-model", name: "Plain Model" },
      ],
    },
    {
      id: "other",
      name: "Other Provider",
      models: [
        { id: "glm-5.3-flash", name: "GLM on Other", reasoning: { efforts: [{ id: "high", name: "High" }], defaultEffort: "high" } },
        { id: "other-model", name: "Other Model" },
      ],
    },
  ],
  routableProviders: ["opencode-go", "other"],
  failures: [{ id: "broken", name: "Broken Provider", message: "timeout" }],
  providerCount: 2,
  modelCount: 5,
};
const UNAVAILABLE_CATALOG = {
  ok: false,
  unavailable: true,
  error: "DSH llm 服务不可用：ctx.llm 不存在",
  groups: [],
  routableProviders: [],
  failures: [],
  providerCount: 0,
  modelCount: 0,
};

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
    handlers: {},
    ...overrides,
  };
}

function baseWorkView(overrides = {}) {
  const config = normalizeConfig({});
  return {
    draft: config.work,
    saved: config.work,
    catalog: WORK_CATALOG,
    file: "C:/data/config.json",
    busy: "",
    warnings: [],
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
  seed[21] = defaultConfig;
  seed[22] = clone(defaultConfig);
  seed[23] = "C:/data/config.json";
  seed[31] = "basic";
  seed[32] = "";
  seed[33] = {};
  seed[34] = {};
  seed[35] = clone(defaultConfig.work);
  seed[36] = clone(WORK_CATALOG);
  seed[37] = "";
  seed[38] = [];
  seed[39] = clone(defaultConfig.idleClock);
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

function lastUpdate(index) {
  return hookUpdates.filter((item) => item.index === index).at(-1);
}

function optionsOf(selectNode) {
  return (selectNode.children || []).filter((child) => child && child.type === "option").map((child) => ({
    value: child.props.value,
    label: textOf(child),
    disabled: child.props.disabled === true,
  }));
}

const tests = [];
function test(title, fn) { tests.push({ title, fn }); }

// ── a) 127 = 106 + 7 + 14 覆盖与分组 ────────────────────────────────
test("元数据与 DEFAULT_CONFIG 逐叶对应：127 = 106（配置页）+ 7（idleClock）+ 14（work），无重叠无遗漏", () => {
  const allLeaves = flattenLeaves(DEFAULT_CONFIG);
  assert.equal(allLeaves.length, 127, "DEFAULT_CONFIG 应有 127 个叶子");
  const idleLeaves = allLeaves.filter((item) => item.startsWith("idleClock."));
  assert.equal(idleLeaves.length, 7);
  const nonIdle = allLeaves.filter((item) => !item.startsWith("idleClock."));
  const workLeafPaths = nonIdle.filter((item) => item === "work" || item.startsWith("work."));
  const centerLeaves = nonIdle.filter((item) => item !== "work" && !item.startsWith("work."));
  assert.equal(centerLeaves.length, 106);
  assert.equal(workLeafPaths.length, 14);

  assert.equal(fields.length, 120);
  const paths = fields.map((field) => field.path);
  assert.equal(new Set(paths).size, 120, "字段元数据不能重复");
  assert.deepEqual([...paths].sort(), [...nonIdle].sort(), "120 个非 idleClock 叶子一一对应");
  assert.equal(paths.some((item) => item.startsWith("idleClock.")), false, "配置元数据不重复 idleClock");

  const centerPaths = centerFields.map((field) => field.path);
  const workPaths = workFields.map((field) => field.path);
  assert.equal(centerFields.length, 106);
  assert.equal(workFields.length, 14);
  assert.equal(ex.__configCenterCount, 106);
  assert.equal(ex.__workCount, 14);
  assert.equal(centerPaths.length, 106);
  assert.equal(workPaths.length, 14);
  assert.equal(centerPaths.some((item) => item === "work" || item.startsWith("work.")), false, "配置页元数据不能有 work 字段");
  assert.equal(workPaths.every((item) => item.startsWith("work.")), true);
  assert.deepEqual([...centerPaths, ...workPaths].sort(), [...nonIdle].sort(), "中心 106 + 工作 14 应恰好等于 120");
  assert.equal(paths.some((item) => item === "components" || item.startsWith("components.")), false, "components 不硬造字段");

  for (const field of fields) {
    assert.equal(typeof field.label, "string", `${field.path} 缺中文标签`);
    assert.ok(field.label.trim().length > 0, `${field.path} 中文标签不能为空`);
    assert.equal(typeof field.hint, "string", `${field.path} 缺说明`);
    assert.ok(field.hint.trim().length > 0, `${field.path} 说明不能为空`);
    assert.ok(H.deepEqual(H.getPath(DEFAULT_CONFIG, field.path), field.default), `${field.path} 默认值应与 DEFAULT_CONFIG 一致`);
    assert.ok(["int", "number", "bool", "string", "select", "list"].includes(field.type), `${field.path} 未知控件类型 ${field.type}`);
    if (field.type === "int" || field.type === "number") {
      assert.ok(Number.isFinite(field.step) && field.step > 0, `${field.path} 缺合法 step`);
      if (field.type === "int") assert.ok(Number.isInteger(field.step), `${field.path} 整数控件 step 应为整数`);
      if (field.path === "memory.systemHalfLifeDays") {
        assert.equal(field.min, -1);
        assert.equal(field.max, undefined, "systemHalfLifeDays 后端无上限，不应假造 max");
      } else {
        assert.ok(Number.isFinite(field.min) && Number.isFinite(field.max), `${field.path} 缺 min/max`);
      }
    }
    if (field.type === "select") {
      assert.ok(field.options.length >= 2 && field.options.some((option) => option.value === field.default), `${field.path} 枚举选项/默认值不合法`);
    }
    if (field.type === "list") {
      assert.ok(Array.isArray(field.default) && field.list.maxItems > 0 && field.list.maxChars > 0);
    }
  }

  assert.deepEqual(groups.map((group) => group.id), ["basic", "boot", "recall", "memory", "quality", "embedding"]);
  assert.equal(groups.length, 6);
  const grouped = groups.flatMap(pathsForGroup);
  assert.equal(grouped.length, 106, "6 个分组应合计 106 个叶子");
  assert.equal(new Set(grouped).size, 106, "分组引用不能重复");
  assert.deepEqual([...grouped].sort(), [...centerPaths].sort(), "分组叶子必须等于配置页 106 个叶子");
  assert.equal(grouped.some((item) => item.startsWith("work.")), false);
  assert.equal(ex.__configGroupCounts.basic, 13);
  assert.equal(ex.__configGroupCounts.boot, 26);
  assert.equal(ex.__configGroupCounts.recall, 29);
  assert.equal(ex.__configGroupCounts.memory, 15);
  assert.equal(ex.__configGroupCounts.quality, 21);
  assert.equal(ex.__configGroupCounts.embedding, 2);
  assert.equal(Object.values(ex.__configGroupCounts).reduce((sum, count) => sum + count, 0), 106);
  for (const group of groups) assert.equal(ex.__configGroupCounts[group.id], pathsForGroup(group).length, `${group.title} 计数应对`);
});

test("配置页 6 组渲染无 work 字段；工作页 14 叶子全部可编辑且模型三项为下拉", () => {
  for (const group of groups) {
    const tree = buildConfigPage(baseView({ activeGroup: group.id }));
    const expected = pathsForGroup(group);
    const inputs = collectInputs(tree);
    assert.deepEqual(inputs.map((item) => item.path).sort(), [...expected].sort(), `${group.title}：控件应与本组叶子一一对应`);
    assert.equal(inputs.some((item) => item.path === "work" || item.path.startsWith("work.")), false, `${group.title} 不应渲染 work 字段`);
    const text = textOf(tree);
    assert.ok(text.includes(group.title));
    assert.ok(text.includes("保存配置") && text.includes("撤销改动") && text.includes("已与磁盘一致"));
    assert.ok(!text.includes("work.models"), `${group.title} 不应显示 work.models`);
    for (const dataPath of expected) assert.ok(text.includes(dataPath), `${group.title}：应可见完整路径 ${dataPath}`);
    for (const section of group.sections) {
      for (const dataPath of section.fields || []) {
        const field = fieldByPath.get(dataPath);
        assert.ok(field, `${group.title} 引用了不存在的字段 ${dataPath}`);
        assert.ok(text.includes(field.label), `${group.title}：应显示中文标签「${field.label}」`);
      }
      for (const mapPath of section.maps || []) {
        const map = maps.find((item) => item.path === mapPath);
        assert.ok(text.includes(map.title) && text.includes(map.path));
        for (const item of map.keys) assert.ok(text.includes(item.key) && text.includes(item.label));
      }
    }
    for (const other of groups) assert.ok(text.includes(other.title), `${group.title} 视图应保留主题入口「${other.title}」`);
    assert.ok(!text.includes("工作会话"), "配置页不再有工作会话分组/入口");
  }
  assert.equal(collectInputs(buildConfigPage(baseView())).length, 13);
  assert.ok(textOf(buildConfigPage(baseView())).includes("三处合计 127 项固定配置"));

  const workTree = buildWorkPage(baseWorkView());
  const workInputs = collectInputs(workTree);
  assert.equal(workInputs.length, 14, "工作页默认应渲染 14 个可编辑叶子");
  assert.deepEqual(workInputs.map((item) => item.path).sort(), workFields.map((field) => field.path).sort());
  for (const field of workFields) {
    const node = findPathInput(workTree, field.path);
    assert.ok(node, `工作页缺少 ${field.path}`);
    if (field.path.startsWith("work.models.")) assert.equal(node.type, "select", `${field.path} 必须是下拉，不能再是文本框`);
    if (field.path === "work.defaultModel") assert.equal(node.type, "select", "默认模型从当前档位名下拉选择");
  }
  assert.equal(findPathInput(workTree, "work.models.quick.provider").props.value, "opencode-go");
  assert.equal(findPathInput(workTree, "work.models.quick.model").props.value, "glm-5.3-flash");
  assert.equal(findPathInput(workTree, "work.models.quick.reasoningEffort").props.value, "low");
  assert.equal(findPathInput(workTree, "work.models.deep.reasoningEffort").props.value, "max");
  const workText = textOf(workTree);
  assert.ok(workText.includes("工作会话") && workText.includes("工作范围") && workText.includes("本页管理 work 全量 14 项"));
  assert.ok(workText.includes("当前 2 / 8 个档位") && workText.includes("添加档位"));
  assert.ok(workText.includes("模型目录（DSH 实时）"));
  assert.ok(workText.includes("目录来源：DSH 当前可用 2 个提供方、5 个模型。"));
  assert.ok(workText.includes("Broken Provider（broken）：timeout"), "应列出失败的 provider 与错误");
  assert.ok(workText.includes("保存工作配置") && workText.includes("撤销改动") && workText.includes("已与磁盘一致"));
  assert.ok(workText.includes("保存后需重启插件"));
  for (const field of workFields) assert.ok(workText.includes(field.path), `工作页应可见完整路径 ${field.path}`);
});

test("配置页搜索仍只搜 106 项；工作字段搜不到；主题导航 6 组", () => {
  const hit = buildConfigPage(baseView({ activeGroup: "basic", search: "复审到期" }));
  const hitPaths = collectInputs(hit).map((item) => item.path);
  assert.ok(hitPaths.includes("memory.quality.warnReviewDue"));
  assert.ok(!hitPaths.includes("rolloverHour"));
  assert.ok(textOf(hit).includes("日终整理与质量"));
  assert.ok(findButton(hit, "清空搜索"));

  const missWork = buildConfigPage(baseView({ search: "work.models" }));
  assert.equal(collectInputs(missWork).length, 0, "配置页不应搜到 work.models");
  assert.ok(textOf(missWork).includes("没有匹配"));
  assert.ok(textOf(missWork).includes("没有匹配“work.models”"));
  assert.ok(collectNodes(buildConfigPage(baseView()), (node) => node.type === "input" && node.props.placeholder).some((node) => node.props.placeholder.includes("搜索 106 项配置")));

  let selected = "";
  const nav = buildConfigPage(baseView({ handlers: { onSelectGroup: (id) => { selected = id; } } }));
  const pills = collectNodes(nav, (node) => node.type === "button" && node.props["aria-pressed"] !== undefined);
  assert.equal(pills.length, 6, "配置页导航应只有 6 个主题入口");
  assert.equal(pills.some((pill) => textOf(pill).includes("工作会话")), false);
  const bootPill = pills.find((pill) => textOf(pill).startsWith("开机包"));
  assert.ok(bootPill);
  bootPill.props.onClick();
  assert.equal(selected, "boot");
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
  assert.equal(normalizeConfig({ memory: { systemHalfLifeDays: -1 } }).memory.systemHalfLifeDays, -1);
  assert.equal(normalizeConfig({ memory: { systemHalfLifeDays: 1 } }).memory.systemHalfLifeDays, 1);
  assert.equal(normalizeConfig({ memory: { systemHalfLifeDays: 0 } }).memory.systemHalfLifeDays, 365);
  assert.equal(normalizeConfig({ memory: { systemHalfLifeDays: 1.5 } }).memory.systemHalfLifeDays, 365);
  assert.match(fieldByPath.get("memory.systemHalfLifeDays").hint, /正整数，或 -1/);
});

// ── b) 弃用键不复活 ────────────────────────────────────────────────
test("弃用字段不出现在元数据、配置页/工作页视图或 client.js 源码里", () => {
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

  const views = groups.map((group) => buildConfigPage(baseView({ activeGroup: group.id })));
  views.push(buildWorkPage(baseWorkView()));
  for (const tree of views) {
    const text = textOf(tree);
    const inputPaths = collectInputs(tree).map((item) => item.path);
    for (const key of legacy) {
      assert.ok(!text.includes(key), `视图文字不应出现弃用键 ${key}`);
      assert.equal(inputPaths.some((item) => item === key || item.startsWith(`${key}.`)), false, `不应渲染弃用键 ${key}`);
    }
  }
});

// ── c) work.models：增删 / 空 effort / 8 上限 / 目录下拉级联 / 旧值兜底 ─
test("work.models helper：添加/删除/上限 8、空 effort 省略，默认档位元数据一致", () => {
  const base = clone(DEFAULT_CONFIG.work.models);
  assert.deepEqual(
    Object.fromEntries(workMeta.defaultTiers.map((tier) => [tier.name, {
      provider: tier.provider, model: tier.model, reasoningEffort: tier.reasoningEffort,
    }])),
    DEFAULT_CONFIG.work.models,
    "工作档位默认表应与 DEFAULT_CONFIG.work.models 一致",
  );
  assert.equal(workMeta.max, 8);
  assert.equal(ex.__workCount, 14);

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
  assert.equal("reasoningEffort" in H.setWorkModelField(base, "quick", "reasoningEffort", "   ").quick, false);
  assert.equal(H.setWorkModelField(base, "quick", "reasoningEffort", "high").quick.reasoningEffort, "high");
});

test("work.models 目录下拉级联：改 provider/model 时保留同 id 合法值，否则清空待选/清掉 effort", () => {
  const base = clone(defaultConfig.work.models);
  assert.deepEqual(H.workCatalogInfo(WORK_CATALOG).groups.map((group) => group.id), ["opencode-go", "other"]);
  assert.equal(H.workCatalogInfo(WORK_CATALOG).providerCount, 2);
  assert.equal(H.workCatalogInfo(WORK_CATALOG).modelCount, 5);

  // quick: opencode-go / glm-5.3-flash / low → 改到 other：同 id 模型存在，但 other 的 glm 只支持 high，low 清掉。
  let next = H.changeWorkTierSelection(base, "quick", "provider", "other", WORK_CATALOG);
  assert.deepEqual(next.quick, { provider: "other", model: "glm-5.3-flash" });
  assert.equal("reasoningEffort" in next.quick, false, "清掉不支持的 effort key，而不是留空串");
  assert.equal(base.quick.reasoningEffort, "low", "原对象不变");

  // deep: opencode-go / deepseek-v4.1-flash / max → 改到 other：没有该模型，model 清空待选，effort 清掉。
  next = H.changeWorkTierSelection(base, "deep", "provider", "other", WORK_CATALOG);
  assert.deepEqual(next.deep, { provider: "other", model: "" });

  // 保留同 id 且 effort 仍合法：quick 的 glm 支持 high，other 的 glm 也支持 high。
  const quickHigh = clone(base);
  quickHigh.quick.reasoningEffort = "high";
  next = H.changeWorkTierSelection(quickHigh, "quick", "provider", "other", WORK_CATALOG);
  assert.deepEqual(next.quick, { provider: "other", model: "glm-5.3-flash", reasoningEffort: "high" });

  // 改 model：low 不在 plain-model 的支持列表 → 删 effort；deep max 改 glm 也不支持 max → 删 effort。
  next = H.changeWorkTierSelection(base, "quick", "model", "plain-model", WORK_CATALOG);
  assert.deepEqual(next.quick, { provider: "opencode-go", model: "plain-model" });
  next = H.changeWorkTierSelection(base, "deep", "model", "glm-5.3-flash", WORK_CATALOG);
  assert.deepEqual(next.deep, { provider: "opencode-go", model: "glm-5.3-flash" });

  // 改 model 到仍支持当前 effort 的模型：deep max 改 deepseek 本身不触发；用 quick high 改 plain? 测一个保留：
  const quickMax = clone(base);
  quickMax.deep.reasoningEffort = "high";
  next = H.changeWorkTierSelection(quickMax, "deep", "model", "glm-5.3-flash", WORK_CATALOG);
  assert.deepEqual(next.deep, { provider: "opencode-go", model: "glm-5.3-flash", reasoningEffort: "high" });

  // effort 选择：空值删除 key，非空写入。
  next = H.changeWorkTierSelection(base, "quick", "reasoningEffort", "", WORK_CATALOG);
  assert.equal("reasoningEffort" in next.quick, false);
  next = H.changeWorkTierSelection(base, "quick", "reasoningEffort", "high", WORK_CATALOG);
  assert.equal(next.quick.reasoningEffort, "high");
});

test("工作页模型下拉：选项只来自目录；空 effort 省略；新增/删除档位按钮接线正确", () => {
  let draft = clone(defaultConfig.work);
  let models = H.setWorkModelField(draft.models, "quick", "reasoningEffort", "");
  models = H.addWorkModel(models, "custom").models;
  draft = { ...draft, models };
  const updates = [];
  const tree = buildWorkPage(baseWorkView({
    draft,
    handlers: { onSetValue: (relativePath, value) => updates.push({ relativePath, value }) },
  }));
  const modelInputs = collectInputs(tree).filter((item) => item.path.startsWith("work.models."));
  assert.equal(modelInputs.length, 9, "quick/deep/custom 三个档位 × 三个属性");
  for (const item of modelInputs) assert.equal(item.node.type, "select", `${item.path} 应为 select`);

  const quickProvider = findPathInput(tree, "work.models.quick.provider");
  const quickModel = findPathInput(tree, "work.models.quick.model");
  const quickEffort = findPathInput(tree, "work.models.quick.reasoningEffort");
  assert.equal(quickProvider.props.value, "opencode-go");
  assert.equal(quickModel.props.value, "glm-5.3-flash");
  assert.equal(quickEffort.props.value, "", "被省略的 effort 下拉应为空值表示不指定");
  assert.deepEqual(optionsOf(quickProvider).map((item) => item.value), ["", "opencode-go", "other"]);
  assert.deepEqual(optionsOf(quickModel).map((item) => item.value), ["", "glm-5.3-flash", "deepseek-v4.1-flash", "plain-model"]);
  assert.deepEqual(optionsOf(quickEffort).map((item) => item.value), ["", "low", "high"]);
  assert.equal(optionsOf(quickProvider)[0].disabled, true, "请选择提供方占位不可选");
  assert.equal(optionsOf(quickModel)[0].disabled, true, "请选择模型占位不可选");
  assert.equal(optionsOf(quickEffort)[0].disabled, false, "「不指定」可主动选回空 effort");
  assert.equal(optionsOf(quickEffort).some((item) => item.value === "max"), false, "不能出现该模型不支持的思考档位");

  quickEffort.props.onChange({ target: { value: "high" } });
  assert.equal(updates.at(-1).relativePath, "models");
  assert.equal(updates.at(-1).value.quick.reasoningEffort, "high");
  quickEffort.props.onChange({ target: { value: "" } });
  assert.equal("reasoningEffort" in updates.at(-1).value.quick, false, "选不指定后应删除 key");

  quickProvider.props.onChange({ target: { value: "other" } });
  assert.equal(updates.at(-1).value.quick.provider, "other");
  assert.equal(updates.at(-1).value.quick.model, "glm-5.3-flash", "同 id 模型可保留");
  assert.equal("reasoningEffort" in updates.at(-1).value.quick, false, "旧 effort 不在新 provider 的模型支持列表则清掉");

  const removeCustom = collectNodes(tree, (node) => node.type === "button" && node.props["data-remove-model"] === "custom")[0];
  assert.ok(removeCustom, "自定义档位应有删除按钮");
  removeCustom.props.onClick();
  assert.equal(updates.at(-1).relativePath, "models");
  assert.equal("custom" in updates.at(-1).value, false);

  let addCalled = 0;
  const addView = buildWorkPage(baseWorkView({ draft, modelName: "fresh", handlers: { onModelAdd: () => { addCalled += 1; } } }));
  const addButton = findButton(addView, "添加档位");
  assert.ok(addButton && addButton.props.disabled === false, "合法新档位名应可添加");
  addButton.props.onClick();
  assert.equal(addCalled, 1);
  for (const badName of ["", "quick", "  quick  "]) {
    const badTree = buildWorkPage(baseWorkView({ draft, modelName: badName }));
    assert.equal(findButton(badTree, "添加档位").props.disabled, true, `档位名「${badName}」不应允许添加`);
  }
  let full = clone(draft.models);
  for (let i = Object.keys(full).length; i < 8; i += 1) full = H.addWorkModel(full, `tier${i}`).models;
  const fullTree = buildWorkPage(baseWorkView({ draft: { ...draft, models: full }, modelName: "tier8" }));
  assert.equal(findButton(fullTree, "添加档位").props.disabled, true, "满 8 个档位后不能添加");
  assert.ok(textOf(fullTree).includes("8 / 8"));
});

test("旧值/失败 provider/目录不可用兜底：不丢值、标成「当前配置」、不退回自由文本、仍可保存未改动的旧档位", () => {
  const savedWithLegacy = normalizeConfig({
    work: {
      models: {
        ...clone(defaultConfig.work.models),
        legacy: { provider: "old-provider", model: "old-model", reasoningEffort: "old-effort" },
      },
    },
  }).work;
  let draft = clone(savedWithLegacy);
  draft.maxActive = 3; // 只改一个标量；旧模型值保持原样，应允许保存（目录不硬拒旧值）。
  const tree = buildWorkPage(baseWorkView({ draft, saved: savedWithLegacy, catalog: WORK_CATALOG }));
  const provider = findPathInput(tree, "work.models.legacy.provider");
  const model = findPathInput(tree, "work.models.legacy.model");
  const effort = findPathInput(tree, "work.models.legacy.reasoningEffort");
  assert.equal(provider.props.value, "old-provider");
  assert.equal(model.props.value, "old-model");
  assert.equal(effort.props.value, "old-effort");
  const providerOptions = optionsOf(provider);
  assert.ok(providerOptions.some((item) => item.value === "old-provider" && item.label.includes("当前配置") && item.label.includes("不在 DSH 目录")));
  const modelOptions = optionsOf(model);
  assert.ok(modelOptions.some((item) => item.value === "old-model" && item.label.includes("当前配置")));
  const effortOptions = optionsOf(effort);
  assert.ok(effortOptions.some((item) => item.value === "old-effort" && item.label.includes("当前配置")));
  assert.ok(textOf(tree).includes("兼容保留"), "应给旧值兼容提示");
  assert.deepEqual(H.workModelSelectionIssues(draft.models, savedWithLegacy.models, WORK_CATALOG), []);
  assert.equal(findButton(tree, "保存工作配置").props.disabled, false, "旧档位未变、只改标量应可保存");

  // 失败的 provider：标成「该 provider 当前不可用」。
  const info = H.workCatalogInfo(WORK_CATALOG);
  assert.ok(H.workLegacyProviderLabel(info, "broken").includes("该 provider 当前不可用"));
  assert.ok(H.workLegacyModelLabel(info, "old-provider", "old-model").includes("不在 DSH 目录"));
  const brokenDraft = { ...clone(defaultConfig.work), models: { brokenTier: { provider: "broken", model: "x", reasoningEffort: "low" } } };
  const brokenSaved = normalizeConfig({ work: { models: brokenDraft.models } }).work;
  const brokenTree = buildWorkPage(baseWorkView({ draft: brokenDraft, saved: brokenSaved }));
  assert.ok(optionsOf(findPathInput(brokenTree, "work.models.brokenTier.provider")).some((item) => item.label.includes("该 provider 当前不可用")));

  // 目录整页不可用：不显示错误自由文本；旧值仍可见，未改旧档位可保存标量改动；不能新增/改成未知新值。
  const unavailableTree = buildWorkPage(baseWorkView({ draft, saved: savedWithLegacy, catalog: UNAVAILABLE_CATALOG }));
  const unavailableText = textOf(unavailableTree);
  assert.ok(unavailableText.includes("DSH 模型目录不可用：DSH llm 服务不可用：ctx.llm 不存在"));
  for (const item of collectInputs(unavailableTree).filter((entry) => entry.path.startsWith("work.models."))) {
    assert.equal(item.node.type, "select", "目录不可用时也不能退回自由文本");
  }
  assert.equal(findPathInput(unavailableTree, "work.models.legacy.provider").props.value, "old-provider");
  assert.ok(optionsOf(findPathInput(unavailableTree, "work.models.legacy.provider")).some((item) => item.label.includes("当前配置")));
  assert.equal(findButton(unavailableTree, "添加档位").props.disabled, true, "目录不可用时不能新增档位");
  assert.equal(findButton(unavailableTree, "保存工作配置").props.disabled, false, "旧档位原样 + 标量改动仍可保存");
  assert.deepEqual(H.workModelSelectionIssues(draft.models, savedWithLegacy.models, UNAVAILABLE_CATALOG), []);

  // 未保存过的目录外值（或新档位没选全）必须阻止保存。
  const badDraft = clone(defaultConfig.work);
  badDraft.models.custom = { provider: "unknown-x", model: "x", reasoningEffort: "high" };
  const badIssues = H.workModelSelectionIssues(badDraft.models, savedWithLegacy.models, WORK_CATALOG);
  assert.ok(badIssues.some((item) => item.includes("不在 DSH 目录") || item.includes("不在提供方")));
  const badTree = buildWorkPage(baseWorkView({ draft: badDraft, saved: savedWithLegacy, catalog: WORK_CATALOG }));
  assert.ok(textOf(badTree).includes("还不能保存"));
  assert.equal(findButton(badTree, "保存工作配置").props.disabled, true);
  const incomplete = clone(defaultConfig.work);
  incomplete.models.newtier = { provider: "", model: "" };
  assert.ok(H.workModelSelectionIssues(incomplete.models, savedWithLegacy.models, WORK_CATALOG).some((item) => item.includes("还没有选全")));
  assert.equal(findButton(buildWorkPage(baseWorkView({ draft: incomplete, saved: savedWithLegacy })), "保存工作配置").props.disabled, true);

  // 目录不可用时不能把旧档位改成目录外的新 provider。
  const changedWhileUnavailable = clone(savedWithLegacy);
  changedWhileUnavailable.models.legacy.provider = "another-old";
  assert.ok(H.workModelSelectionIssues(changedWhileUnavailable.models, savedWithLegacy.models, UNAVAILABLE_CATALOG).length > 0);

  // effort 旧值：同档位旧 effort 原样保留可保存；改成一个不受支持的新 effort 不可保存。
  const legacyEffortSaved = normalizeConfig({ work: { models: {
    quick: { provider: "opencode-go", model: "glm-5.3-flash", reasoningEffort: "legacy-effort" },
  } } }).work;
  assert.deepEqual(H.workModelSelectionIssues(legacyEffortSaved.models, legacyEffortSaved.models, WORK_CATALOG), []);
  const effortTree = buildWorkPage(baseWorkView({ draft: legacyEffortSaved, saved: legacyEffortSaved }));
  const effortSelect = findPathInput(effortTree, "work.models.quick.reasoningEffort");
  assert.equal(effortSelect.props.value, "legacy-effort");
  assert.ok(optionsOf(effortSelect).some((item) => item.value === "legacy-effort" && item.label.includes("当前配置")));
  const effortChanged = clone(legacyEffortSaved);
  effortChanged.models.quick.reasoningEffort = "bogus-effort";
  assert.ok(H.workModelSelectionIssues(effortChanged.models, legacyEffortSaved.models, WORK_CATALOG).some((item) => item.includes("不被模型")));
});

test("work.defaultModel 从当前档位名下拉；失效值标出并提示但不硬改", () => {
  const tree = buildWorkPage(baseWorkView());
  const select = findPathInput(tree, "work.defaultModel");
  assert.equal(select.type, "select");
  assert.deepEqual(optionsOf(select).map((item) => item.value), ["", "quick", "deep"]);
  assert.ok(optionsOf(select)[0].label.includes("跟随全局默认模型"));
  const current = { ...clone(defaultConfig.work), defaultModel: "ghost" };
  const ghostTree = buildWorkPage(baseWorkView({ draft: current, saved: { ...clone(defaultConfig.work), defaultModel: "ghost" } }));
  const ghostSelect = findPathInput(ghostTree, "work.defaultModel");
  assert.equal(ghostSelect.props.value, "ghost");
  assert.ok(optionsOf(ghostSelect).some((item) => item.value === "ghost" && item.label.includes("当前配置")));
  assert.ok(textOf(ghostTree).includes("默认模型指向「ghost」"));
  assert.ok(textOf(ghostTree).includes("保存会保留原值"));
});

// ── d) 数组词表输入不吞分隔符 ───────────────────────────────────────
test("数组词表：原始分隔草稿保留逗号/最后一项，失焦后显示规范列表", () => {
  assert.deepEqual(H.parseListInput("早上好, 你好，在吗\n晚安\r\n谢谢"), ["早上好", "你好", "在吗", "晚安", "谢谢"]);
  assert.deepEqual(H.parseListInput("早上好,"), ["早上好"]);
  assert.deepEqual(H.parseListInput("早上好, 早"), ["早上好", "早"]);
  assert.deepEqual(H.parseListInput("  , ,"), []);
  assert.equal(H.formatListInput(["早上好", "你好"]), "早上好, 你好");
  assert.equal(H.formatListInput([]), "");
  assert.equal(H.formatListInput(null), "");

  const listPath = "recall.socialWords";
  let drafts = {};
  let raw = "早上好,";
  drafts = H.updateListDraft(drafts, listPath, raw);
  assert.equal(H.getListInputValue(drafts, listPath, H.parseListInput(raw)), "早上好,", "逗号必须留在输入草稿里");
  raw = "早上好,早";
  drafts = H.updateListDraft(drafts, listPath, raw);
  assert.equal(H.getListInputValue(drafts, listPath, H.parseListInput(raw)), "早上好,早", "逗号后继续输入不能丢字");
  assert.deepEqual(H.parseListInput(raw), ["早上好", "早"]);
  const committed = H.parseListInput(raw);
  drafts = H.clearListDraft(drafts, listPath);
  assert.equal(H.getListInputValue(drafts, listPath, committed), "早上好, 早");

  const config = normalizeConfig({});
  config.recall.socialWords = ["早上好", "你好"];
  const calls = [];
  const tree = buildConfigPage(baseView({
    draft: config, activeGroup: "recall", listDrafts: { [listPath]: "早上好," },
    handlers: {
      onListInput: (dataPath, value) => calls.push(["input", dataPath, value]),
      onListCommit: (dataPath) => calls.push(["commit", dataPath]),
    },
  }));
  const input = findPathInput(tree, listPath);
  assert.ok(input);
  assert.equal(input.type, "textarea");
  assert.equal(input.props.value, "早上好,", "列表输入框应显示独立草稿而不是即时 join 后的结果");
  input.props.onChange({ target: { value: "早上好,早" } });
  assert.deepEqual(calls.at(-1), ["input", listPath, "早上好,早"]);
  input.props.onBlur();
  assert.deepEqual(calls.at(-1), ["commit", listPath]);
  for (const dataPath of ["recall.socialWords", "recall.addressWords", "recall.socialParticles", "recall.skipPrefixes"]) {
    const node = findPathInput(buildConfigPage(baseView({ activeGroup: "recall" })), dataPath);
    assert.equal(node.type, "textarea", `${dataPath} 用 textarea 支持逗号和换行`);
  }
});

// ── e) dirty / 补丁 / 保存 payload / 告警展示 ─────────────────────────
test("dirty 与补丁：配置中心只算自己的段、工作页独立；空 effort 补丁省略", () => {
  const saved = normalizeConfig({});
  const draft = clone(saved);
  draft.recall.topK = 99;
  draft.work.models = H.setWorkModelField(draft.work.models, "quick", "reasoningEffort", "");
  draft.work.models = H.addWorkModel(draft.work.models, "custom").models;
  draft.idleClock.enabled = true;
  assert.equal(H.isConfigCenterDirty(saved, draft), true);
  const centerPatch = H.buildConfigCenterPatch(saved, draft);
  assert.deepEqual(Object.keys(centerPatch), ["recall"], "配置中心忽略 work 与 idleClock");
  assert.equal(centerPatch.recall.topK, 99);
  assert.equal("work" in centerPatch, false);
  assert.equal("idleClock" in centerPatch, false);
  assert.equal(H.buildConfigCenterPatch(saved, { ...clone(saved), work: draft.work, idleClock: draft.idleClock }).recall, undefined);
  assert.equal(H.isConfigCenterDirty(saved, { ...clone(saved), work: draft.work, idleClock: draft.idleClock }), false, "其他独立草稿变化不应算配置中心 dirty");

  // 通用 buildConfigPatch 仍是整份顶层 diff（保留旧测试钩子语义）。
  const general = H.buildConfigPatch(saved, draft);
  assert.deepEqual(Object.keys(general).sort(), ["idleClock", "recall", "work"]);

  const draftWork = { ...clone(saved.work), maxActive: 4 };
  assert.equal(H.isWorkDirty(saved, draftWork), true);
  assert.equal(H.isWorkDirty(saved, saved.work), false);
  const noEffortWork = { ...clone(saved.work), models: H.setWorkModelField(saved.work.models, "quick", "reasoningEffort", "") };
  assert.equal(H.isWorkDirty(saved, noEffortWork), true, "清空 effort 应算工作草稿有改动");
  assert.equal("reasoningEffort" in noEffortWork.models.quick, false);

  // 键序无关、数组顺序有关。
  const reordered = {};
  for (const key of Object.keys(saved).reverse()) reordered[key] = saved[key];
  assert.equal(H.isConfigDirty(saved, reordered), false);
  assert.equal(H.deepEqual({ a: [1, 2] }, { a: [2, 1] }), false);
  assert.equal(H.deepEqual({ a: { x: 1, y: 2 } }, { a: { y: 2, x: 1 } }), true);
});

test("服务端 applied 提示区分即时生效与需重启；warnings 带中文标签、路径与原值/实际值（配置页/工作页）", () => {
  const both = H.describeConfigApplied({ live: ["idleClock"], restart: ["recall", "work"] });
  assert.deepEqual(both.live, ["空闲钟"]);
  assert.deepEqual(both.restart, ["每轮召回", "工作会话"]);
  assert.match(both.text, /已立即生效：空闲钟/);
  assert.match(both.text, /需重启插件后生效：每轮召回、工作会话/);
  const restartOnly = H.describeConfigApplied({ live: [], restart: ["recall", "work"] });
  assert.ok(!restartOnly.text.includes("立即生效"));
  assert.match(restartOnly.text, /需重启插件后生效/);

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
  assert.equal(H.formatWarningValue(undefined), "（未保留）");

  const workTree = buildWorkPage(baseWorkView({
    warnings: [{ path: "work.waitMaxMs", requested: 999999, applied: 90000, reason: "已按取值范围修正" }],
  }));
  const workText = textOf(workTree);
  assert.ok(workText.includes("保存结果：服务端修正了 1 项"));
  assert.ok(workText.includes("work_status 最长等待") && workText.includes("work.waitMaxMs"));
  assert.ok(workText.includes("填 999999 → 实际 90000；已按取值范围修正"));
});

// ── 主组件集成：保存 payload / 草稿互不覆盖 / 页签顺序 ───────────────
test("真实「保存配置」按钮：配置中心只提交自己的改动段，成功后回写并清 dirty，不冲掉工作/空闲草稿", async () => {
  const saved = normalizeConfig({});
  const draft = clone(saved);
  draft.recall.topK = 99;
  draft.work = { ...clone(saved.work), maxActive: 5 }; // configDraft 里残留的 work 改动，配置中心保存不应提交/同步
  draft.idleClock = { ...clone(saved.idleClock), scaleHours: 9 };
  const workDraftBefore = { ...clone(saved.work), maxActive: 4 }; // 工作页未保存草稿（独立状态）
  const idleDraftBefore = { ...clone(saved.idleClock), enabled: true };

  const dirtyTree = renderMain(seedMain({
    21: saved, 22: draft, 35: workDraftBefore, 39: idleDraftBefore,
  }));
  const dirtyText = textOf(dirtyTree);
  assert.ok(dirtyText.includes("有未保存的改动"));
  const dirtySaveButtons = collectNodes(dirtyTree, (node) => node.type === "button" && node.children && textOf(node).trim() === "保存配置");
  assert.equal(dirtySaveButtons.length, 2);
  for (const button of dirtySaveButtons) assert.equal(button.props.disabled, false);

  const returnedConfig = normalizeConfig({ ...saved, recall: draft.recall });
  const returnedWarnings = [{ path: "recall.topK", requested: 99, applied: 6, reason: "已按取值范围修正" }];
  const requests = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    requests.push({ url, init, body: JSON.parse(init.body) });
    return {
      ok: true, status: 200,
      json: async () => ({ ok: true, config: returnedConfig, applied: { live: [], restart: ["recall"] }, warnings: returnedWarnings }),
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
  assert.deepEqual(Object.keys(requests[0].body.config), ["recall"], "配置中心只提交改过的非 work/idle 段");
  assert.equal(requests[0].body.config.recall.topK, 99);
  assert.equal("work" in requests[0].body.config, false);
  assert.equal("idleClock" in requests[0].body.config, false);

  assert.deepEqual(lastUpdate(4).value, returnedWarnings);
  assert.equal(lastUpdate(21).value, returnedConfig);
  assert.equal(lastUpdate(22).value, returnedConfig);
  assert.equal(hookUpdates.some((item) => item.index === 35), false, "配置中心保存不应写 workDraft");
  assert.equal(hookUpdates.some((item) => item.index === 39), false, "配置中心保存不应写 idleDraft");
  const notice = lastUpdate(3).value;
  assert.match(notice, /^配置已保存/);
  assert.match(notice, /需重启插件后生效：每轮召回/);
  assert.match(notice, /服务端修正了 1 项，详见配置页/);
  assert.ok(!notice.includes("已立即生效"));

  // 重新按返回结果渲染：配置中心 dirty 清掉，但独立的工作/空闲草稿仍是未保存状态。
  const afterSaveTree = renderMain(seedMain({
    4: returnedWarnings, 21: returnedConfig, 22: clone(returnedConfig), 35: workDraftBefore, 38: [], 39: idleDraftBefore,
  }));
  const cleanText = textOf(afterSaveTree);
  assert.ok(cleanText.includes("已与磁盘一致"));
  assert.ok(!cleanText.includes("有未保存的改动"));
  const cleanButtons = collectNodes(afterSaveTree, (node) => node.type === "button" && node.children && textOf(node).trim() === "保存配置");
  for (const button of cleanButtons) assert.equal(button.props.disabled, true);
  const cleanWorkTree = renderMain(seedMain({
    0: "work", 21: returnedConfig, 22: clone(returnedConfig), 35: workDraftBefore, 39: idleDraftBefore,
  }));
  assert.ok(textOf(cleanWorkTree).includes("有未保存的改动"), "工作页未保存草稿应保留");
  assert.equal(findButton(cleanWorkTree, "保存工作配置").props.disabled, false);
});

test("真实「保存工作配置」按钮：只发 work 段；成功后同步 config/workDraft 并合并回 configDraft，保留配置中心未保存草稿", async () => {
  const saved = normalizeConfig({});
  const configDraftBefore = clone(saved);
  configDraftBefore.recall.topK = 5; // 配置中心未保存草稿
  const workDraftBefore = clone(saved.work);
  workDraftBefore.maxActive = 3;
  workDraftBefore.waitMaxMs = 123456; // 会被服务端夹紧到 90000，用于验证 warnings/同步
  const idleDraftBefore = { ...clone(saved.idleClock), enabled: true };

  const tree = renderMain(seedMain({
    0: "work", 21: saved, 22: configDraftBefore, 35: workDraftBefore, 39: idleDraftBefore,
  }));
  const workText = textOf(tree);
  assert.ok(workText.includes("有未保存的改动"));
  const saveButtons = collectNodes(tree, (node) => node.type === "button" && node.children && textOf(node).trim() === "保存工作配置");
  assert.equal(saveButtons.length, 2);
  for (const button of saveButtons) assert.equal(button.props.disabled, false);

  const returnedConfig = normalizeConfig({ ...saved, work: workDraftBefore });
  const returnedWarnings = [{ path: "work.waitMaxMs", requested: 123456, applied: 90000, reason: "已按取值范围修正" }];
  const requests = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    requests.push({ url, init, body: JSON.parse(init.body) });
    return {
      ok: true, status: 200,
      json: async () => ({ ok: true, config: returnedConfig, applied: { live: [], restart: ["work"] }, warnings: returnedWarnings }),
    };
  };
  try {
    await saveButtons[0].props.onClick();
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "/dsh-onefish-core/api/config");
  assert.equal(requests[0].init.method, "POST");
  assert.deepEqual(Object.keys(requests[0].body.config), ["work"], "工作页保存只能提交 work 段");
  assert.deepEqual(requests[0].body.config.work, workDraftBefore);
  assert.equal("recall" in requests[0].body.config, false);
  assert.equal("idleClock" in requests[0].body.config, false);

  assert.equal(lastUpdate(21).value, returnedConfig);
  assert.equal(lastUpdate(35).value, returnedConfig.work);
  const mergedDraft = lastUpdate(22).value;
  assert.equal(mergedDraft.recall.topK, 5, "工作页保存必须保留配置中心未保存的草稿");
  assert.deepEqual(mergedDraft.work, returnedConfig.work, "只把 work 合并回 configDraft");
  assert.deepEqual(mergedDraft.idleClock, configDraftBefore.idleClock);
  assert.equal(hookUpdates.some((item) => item.index === 39), false, "工作页保存不应写 idleDraft");
  assert.deepEqual(lastUpdate(38).value, returnedWarnings);
  assert.equal(lastUpdate(37).value, "");
  const notice = lastUpdate(3).value;
  assert.match(notice, /^工作配置已保存/);
  assert.match(notice, /需重启插件后生效：工作会话/);
  assert.match(notice, /服务端修正了 1 项，详见工作页/);
  assert.ok(!notice.includes("已立即生效"), "工作配置没有即时生效项");

  // 返回后再渲染：工作页 dirty 清掉，配置中心因 recall.topK=5 仍未保存；目录下拉仍是目录值。
  const afterTree = renderMain(seedMain({
    0: "work", 21: returnedConfig, 22: mergedDraft, 35: returnedConfig.work, 38: returnedWarnings, 39: idleDraftBefore,
  }));
  assert.ok(textOf(afterTree).includes("已与磁盘一致"));
  assert.equal(findButton(afterTree, "保存工作配置").props.disabled, true);
  const configAgain = renderMain(seedMain({
    0: "config", 21: returnedConfig, 22: mergedDraft, 35: returnedConfig.work, 39: idleDraftBefore,
  }));
  assert.ok(textOf(configAgain).includes("有未保存的改动"), "配置中心未保存改动仍应在");
  const cfgButtons = collectNodes(configAgain, (node) => node.type === "button" && node.children && textOf(node).trim() === "保存配置");
  assert.equal(cfgButtons[0].props.disabled, false);
});

test("工作页新增档位 & 配置页新增权重键：主组件状态接线正确；目录不可用/未选全时不能保存", async () => {
  const saved = normalizeConfig({});
  const workTree = renderMain(seedMain({ 0: "work", 35: clone(saved.work), 36: clone(WORK_CATALOG), 37: "fast" }));
  const addButton = findButton(workTree, "添加档位");
  assert.ok(addButton && addButton.props.disabled === false);
  addButton.props.onClick();
  const afterAddModel = lastUpdate(35).value;
  assert.deepEqual(afterAddModel.models.fast, { provider: "", model: "" });
  assert.equal("reasoningEffort" in afterAddModel.models.fast, false);
  assert.equal(lastUpdate(37).value, "", "添加后新档位名输入框应清空");

  // 新增后未选全 provider/model：保存按钮禁用，主组件 saveWork 也不会发请求。
  const incompleteSeed = seedMain({ 0: "work", 35: afterAddModel, 37: "" });
  const incompleteTree = renderMain(incompleteSeed);
  const blockedButtons = collectNodes(incompleteTree, (node) => node.type === "button" && node.children && textOf(node).trim() === "保存工作配置");
  for (const button of blockedButtons) assert.equal(button.props.disabled, true);
  assert.ok(textOf(incompleteTree).includes("还不能保存"));

  // 目录不可用时添加按钮禁用。
  const noCatalogTree = renderMain(seedMain({ 0: "work", 35: clone(saved.work), 36: UNAVAILABLE_CATALOG, 37: "fast" }));
  assert.equal(findButton(noCatalogTree, "添加档位").props.disabled, true);

  // 配置页权重表新增自定义键仍走原状态。
  const bootTree = renderMain(seedMain({
    0: "config", 31: "boot", 34: { "bootMemory.priorityByTopicCategory": "project" },
  }));
  const mapInput = findPathInput(bootTree, "bootMemory.priorityByTopicCategory.commitment");
  assert.equal(mapInput.props.type, "number");
  assert.equal(mapInput.props.min, 0);
  assert.equal(mapInput.props.max, 1);
  mapInput.props.onChange({ target: { value: "0.9" } });
  assert.equal(lastUpdate(22).value.bootMemory.priorityByTopicCategory.commitment, 0.9);
  assert.equal(lastUpdate(22).value.bootMemory.priorityByTopicCategory.canon, 0.8, "改一个键不能丢其他默认键");
  const afterMapEdit = lastUpdate(22).value;
  const bootTreeAfterEdit = renderMain(seedMain({
    0: "config", 22: afterMapEdit, 31: "boot", 34: { "bootMemory.priorityByTopicCategory": "project" },
  }));
  const addMapButton = findButton(bootTreeAfterEdit, "添加键");
  assert.ok(addMapButton && addMapButton.props.disabled === false);
  addMapButton.props.onClick();
  const afterMapAdd = lastUpdate(22).value;
  assert.equal(afterMapAdd.bootMemory.priorityByTopicCategory.project, 0.5);
  assert.equal(afterMapAdd.bootMemory.priorityByTopicCategory.commitment, 0.9);
});

test("主组件的列表输入走独立草稿：显示原文，同时提交解析后的数组；保存 payload 带解析结果", () => {
  const saved = normalizeConfig({});
  const draft = clone(saved);
  draft.recall.socialWords = ["早上好"];
  const tree = renderMain(seedMain({
    21: saved, 22: draft, 31: "recall", 33: { "recall.socialWords": "早上好," },
  }));
  const input = findPathInput(tree, "recall.socialWords");
  assert.ok(input);
  assert.equal(input.props.value, "早上好,", "主组件渲染时使用 configListDrafts 原文");
  input.props.onChange({ target: { value: "早上好,早" } });
  const listDraftUpdate = lastUpdate(33);
  const configDraftUpdate = lastUpdate(22);
  assert.equal(listDraftUpdate.value["recall.socialWords"], "早上好,早");
  assert.deepEqual(configDraftUpdate.value.recall.socialWords, ["早上好", "早"]);
  const patch = H.buildConfigCenterPatch(saved, configDraftUpdate.value);
  assert.deepEqual(patch.recall.socialWords, ["早上好", "早"]);
});

test("空闲钟保存不再 loadConfig 冲草稿：只同步 idleClock，保留配置中心和工作页未保存草稿", async () => {
  const saved = normalizeConfig({});
  const configDraftBefore = clone(saved);
  configDraftBefore.recall.topK = 5;
  const workDraftBefore = clone(saved.work);
  workDraftBefore.maxActive = 3;
  const idleDraftBefore = { ...clone(saved.idleClock), enabled: true, scaleHours: 4 };
  const normalizedIdle = normalizeConfig({ idleClock: idleDraftBefore }).idleClock;

  const tree = renderMain(seedMain({
    0: "idle", 21: saved, 22: configDraftBefore, 35: workDraftBefore, 39: idleDraftBefore,
  }));
  const saveIdleButton = findButton(tree, "保存空闲钟配置");
  assert.ok(saveIdleButton);
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url, method: init.method || "GET", body: init.body ? JSON.parse(init.body) : null });
    if (String(url).endsWith("/idle/config") && (init.method || "GET") === "POST") {
      return { ok: true, status: 200, json: async () => ({ ok: true, enabled: true, active: true, idleMs: 900000, firedToday: 0 }) };
    }
    if (String(url).endsWith("/idle/config")) {
      return { ok: true, status: 200, json: async () => ({ ok: true, idleClock: normalizedIdle }) };
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  try {
    await saveIdleButton.props.onClick();
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(calls.length, 2);
  assert.equal(calls[0].method, "POST");
  assert.deepEqual(calls[0].body, { idleClock: idleDraftBefore });
  assert.equal(calls[1].method, "GET");
  assert.equal(hookUpdates.some((item) => item.index === 35), false, "空闲钟保存不应写 workDraft");
  const lastDraft = lastUpdate(22).value;
  assert.equal(lastDraft.recall.topK, 5, "配置中心未保存草稿应保留");
  assert.deepEqual(lastDraft.idleClock, normalizedIdle, "只把 idleClock 同步回 configDraft");
  assert.deepEqual(lastUpdate(39).value, normalizedIdle);
  assert.equal(lastUpdate(35), undefined);
  assert.match(lastUpdate(3).value, /空闲钟配置已保存，立即生效/);
});

test("顶层页签顺序：概览/人格/记忆/空闲钟/工作/配置/会话/组件/自检", () => {
  const tree = renderMain(seedMain({ 0: "overview" }));
  const expected = ["概览", "人格", "记忆", "空闲钟", "工作", "配置", "会话", "组件", "自检"];
  const buttons = collectNodes(tree, (node) => node.type === "button" && node.children && expected.includes(textOf(node).trim()));
  assert.deepEqual(buttons.map((button) => textOf(button).trim()), expected, "顶层页签顺序应与要求一致");
  assert.ok(expected.indexOf("空闲钟") < expected.indexOf("工作") && expected.indexOf("工作") < expected.indexOf("配置"));
  assert.ok(expected.indexOf("配置") < expected.indexOf("会话") && expected.indexOf("会话") < expected.indexOf("组件"));

  // 切到「工作」页签的按钮确实存在，点击会 setTab("work")。
  const workButton = buttons.find((button) => textOf(button).trim() === "工作");
  assert.ok(workButton);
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
  assert.deepEqual(calls.at(-1), ["recall.topK", ""]);
  assert.equal(normalizeConfig({ recall: { topK: "" } }).recall.topK, 1);
  topK.props.onChange({ target: { value: "not-a-number" } });
  assert.deepEqual(calls.at(-1), ["recall.topK", "not-a-number"]);
  assert.equal(normalizeConfig({ recall: { topK: "not-a-number" } }).recall.topK, 3);

  // 工作页数字输入同样把空串交给后端归一化。
  const workCalls = [];
  const workTree = buildWorkPage(baseWorkView({
    handlers: { onSetValue: (relativePath, value) => workCalls.push([relativePath, value]) },
  }));
  const maxActive = findPathInput(workTree, "work.maxActive");
  assert.equal(maxActive.props.type, "number");
  assert.equal(maxActive.props.min, 1);
  assert.equal(maxActive.props.max, 5);
  maxActive.props.onChange({ target: { value: "" } });
  assert.deepEqual(workCalls.at(-1), ["maxActive", ""]);
  assert.equal(normalizeConfig({ work: { maxActive: "" } }).work.maxActive, 1);
  const clearedWorkTree = buildWorkPage(baseWorkView({ draft: { ...normalizeConfig({}).work, preset: "" } }));
  assert.equal(findPathInput(clearedWorkTree, "work.preset").props.value, "");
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
console.log(`✅ 配置中心 + 工作页回归通过（${tests.length} 项：覆盖 127 = 106 + 7 + 14、目录下拉、草稿隔离、保存）`);
