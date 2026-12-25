#!/usr/bin/env node
/**
 * DSH 实时模型目录读取（readModelCatalog）回归。
 * 形状对齐 DSH Models 设置页 buildModelCatalog：listProviders → listModels → resolveModelInfo；
 * 单 provider 失败进 failures 不拖垮整页；ctx.llm 不可用返回 unavailable + error（不是假装空目录）。
 */
import assert from "node:assert/strict";
import { readModelCatalog } from "../lib/work-sessions.js";

const tests = [];
function test(title, fn) { tests.push({ title, fn }); }

function makeService(overrides = {}) {
  const calls = [];
  const providers = [
    { id: "alpha", name: "Alpha" },
    { id: "beta", name: "Beta" },
  ];
  const models = {
    alpha: [
      { id: "a1", name: "Alpha One" },
      { id: "a2", name: "Alpha Two" },
    ],
    beta: [
      { id: "b1", name: "Beta One" },
    ],
  };
  const infos = {
    "alpha/a1": {
      reasoning: {
        efforts: [
          { id: "low", name: "Low", description: "  快一点  " },
          { id: "high", name: "High" },
        ],
        defaultEffort: "low",
      },
    },
    "alpha/a2": {},
    "beta/b1": { reasoning: { efforts: [{ id: "max", name: "Max" }], defaultEffort: "max" } },
  };
  const service = {
    listProviders() { calls.push(["listProviders"]); return providers; },
    async listModels(providerId) { calls.push(["listModels", providerId]); return models[providerId] ?? []; },
    async resolveModelInfo(providerId, modelId) { calls.push(["resolveModelInfo", providerId, modelId]); return infos[`${providerId}/${modelId}`] ?? {}; },
    ...overrides,
  };
  return { service, calls };
}

test("真实 ctx.llm 形状全量：listProviders → listModels → resolveModelInfo，reasoning 原样带出", async () => {
  const { service } = makeService();
  const result = await readModelCatalog(service);
  assert.equal(result.ok, true);
  assert.equal(result.unavailable, false);
  assert.deepEqual(result.groups.map((group) => [group.id, group.name]), [["alpha", "Alpha"], ["beta", "Beta"]]);
  assert.deepEqual(result.routableProviders, ["alpha", "beta"]);
  assert.deepEqual(result.failures, []);
  assert.equal(result.providerCount, 2);
  assert.equal(result.modelCount, 3);
  assert.equal(typeof result.fetchedAt, "number");

  const alpha = result.groups[0];
  assert.deepEqual(alpha.models.map((model) => model.id), ["a1", "a2"]);
  assert.deepEqual(alpha.models[0], {
    id: "a1",
    name: "Alpha One",
    reasoning: {
      efforts: [
        { id: "low", name: "Low", description: "快一点" },
        { id: "high", name: "High" },
      ],
      defaultEffort: "low",
    },
  });
  assert.equal("reasoning" in alpha.models[1], false, "模型不支持思考时不带 reasoning");
  const beta = result.groups[1];
  assert.deepEqual(beta.models[0].reasoning, { efforts: [{ id: "max", name: "Max" }], defaultEffort: "max" });
  assert.equal(result.error, undefined);
});

test("部分 provider 失败：listModels 异常与 resolveModelInfo 异常都进 failures，成功 provider 照常返回", async () => {
  let failResolve = true;
  const { service } = makeService({
    listProviders() { return [{ id: "good", name: "Good" }, { id: "bad-list", name: "Bad List" }, { id: "bad-info", name: "Bad Info" }]; },
    async listModels(providerId) {
      if (providerId === "bad-list") throw new Error("list boom");
      if (providerId === "bad-info") return [{ id: "x1", name: "X1" }];
      return [{ id: "g1", name: "G1" }];
    },
    async resolveModelInfo(providerId, modelId) {
      if (providerId === "bad-info" && failResolve) throw new Error("resolve boom");
      if (providerId === "good") return { reasoning: { efforts: [{ id: "low", name: "Low" }] } };
      return {};
    },
  });
  const result = await readModelCatalog(service);
  assert.equal(result.ok, true);
  assert.equal(result.unavailable, false);
  assert.deepEqual(result.groups.map((group) => group.id), ["good"]);
  assert.deepEqual(result.routableProviders, ["good"]);
  assert.deepEqual(result.failures.map((item) => [item.id, item.message]), [
    ["bad-list", "list boom"],
    ["bad-info", "resolve boom"],
  ]);
  assert.equal(result.providerCount, 1);
  assert.equal(result.modelCount, 1);

  // resolveModelInfo 的临时异常只影响那一个 provider；再次读取时恢复，provider 回到 groups。
  failResolve = false;
  const again = await readModelCatalog(service);
  assert.deepEqual(again.groups.map((group) => group.id), ["good", "bad-info"]);
  assert.deepEqual(again.failures.map((item) => item.id), ["bad-list"]);
});

test("成功但为空的 provider 不进 groups；空 listProviders 是正常空目录而不是 unavailable", async () => {
  const { service } = makeService({
    listProviders() { return [{ id: "empty", name: "Empty" }, { id: "ok", name: "Ok" }]; },
    async listModels(providerId) { return providerId === "empty" ? [] : [{ id: "m1", name: "M1" }]; },
    async resolveModelInfo() { return {}; },
  });
  const result = await readModelCatalog(service);
  assert.equal(result.ok, true);
  assert.equal(result.unavailable, false);
  assert.deepEqual(result.groups.map((group) => group.id), ["ok"]);
  assert.deepEqual(result.failures, []);
  assert.deepEqual(result.routableProviders, ["ok"]);

  const empty = await readModelCatalog({ listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) });
  assert.equal(empty.ok, true);
  assert.equal(empty.unavailable, false);
  assert.deepEqual(empty.groups, []);
  assert.deepEqual(empty.failures, []);
  assert.equal(empty.providerCount, 0);
  assert.equal(empty.modelCount, 0);
});

test("DSH llm 不可用：null / 缺 listModels / 缺 resolveModelInfo / listProviders 抛错都返回 unavailable + error", async () => {
  for (const [service, pattern] of [
    [null, /ctx\.llm/],
    [{ listProviders: () => [] }, /缺少 listModels/],
    [{ listProviders: () => [], listModels: async () => [] }, /缺少 resolveModelInfo/],
    [{ listProviders: () => { throw new Error("providers boom"); }, listModels: async () => [], resolveModelInfo: async () => ({}) }, /providers boom/],
    [{ listProviders: () => "not-an-array", listModels: async () => [], resolveModelInfo: async () => ({}) }, /不是数组/],
  ]) {
    const result = await readModelCatalog(service);
    assert.equal(result.ok, false, `应判不可用：${pattern}`);
    assert.equal(result.unavailable, true);
    assert.match(result.error, pattern);
    assert.deepEqual(result.groups, []);
    assert.deepEqual(result.routableProviders, []);
    assert.deepEqual(result.failures, []);
    assert.equal(result.providerCount, 0);
    assert.equal(result.modelCount, 0);
  }
});

test("provider/model/effort 字段清洗：字符串 provider、重复 id、无效 effort/空 id 被过滤，description 裁剪", async () => {
  const warnings = [];
  const service = {
    listProviders: () => ["str-provider", { id: "dup", name: "Dup" }, { id: "dup", name: "Dup Again" }, { id: "", name: "none" }],
    async listModels(providerId) {
      if (providerId === "str-provider") return ["m1", { id: "m1", name: "dupe" }, { id: "", name: "none" }, { id: "m2" }];
      return [];
    },
    async resolveModelInfo(providerId, modelId) {
      return {
        reasoning: {
          efforts: ["low", { id: "low", name: "Low again" }, { id: "high", name: "", description: "  d  " }, { id: "", name: "none" }],
          defaultEffort: "low",
        },
      };
    },
  };
  const result = await readModelCatalog(service, { logger: (line) => warnings.push(line) });
  assert.equal(result.ok, true);
  assert.deepEqual(result.groups.map((group) => group.id), ["str-provider"]);
  assert.equal(result.groups[0].name, "str-provider");
  assert.deepEqual(result.groups[0].models.map((model) => model.id), ["m1", "m2"]);
  assert.equal(result.groups[0].models[0].name, "m1");
  assert.deepEqual(result.groups[0].models[0].reasoning, {
    efforts: [
      { id: "low", name: "low" },
      { id: "high", name: "high", description: "d" },
    ],
    defaultEffort: "low",
  });
  assert.deepEqual(warnings, []);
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
console.log(`✅ 工作模型目录读取回归通过（${tests.length} 项）`);
