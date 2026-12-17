# ADR-0006: 对话节奏与记忆维护

- 状态：Accepted（时间戳注入通道见 ADR-0009；夜间模型整理改为 agent 会话，见 2026-12-17 补充）
- 日期：2026-11-15
- 相关：ADR-0004、ADR-0005

## 背景

旧版插件已有空闲钟、记忆遗忘/向量/夜间整理；Core 拆分后这些能力没有完整迁入。同时，DSH 原生窗口里的用户消息不携带时间，模型容易丢失“现在几点/隔了多久”。

## 决策

### 1. 每轮自动注入时间戳

在活动日会话每轮的第一个 `step/start`，Core 用 `developer/message` 注入一次：

```text
【当前时间】2026-11-15 17:00:00 周六
```

- 不改用户正文；
- 和开机包共用 open turn/step 注入路径；
- `timestamp.enabled=false` 可关闭；
- DSH UI 直聊也覆盖（只要属于 Core 的活动日会话）。

### 2. 空闲钟

- 纯概率/节流逻辑放在 `domain/idle-clock.js`；
- 状态放 `core/idle-clock.json`；
- 默认关闭；开启后按 `minIdleMs`、`scaleHours`、`shape`、随机 cooldown 触发；
- 触发时向当前日会话发一条“这是你自己的时间”的主动 prompt；
- 有 `idle_status` / `idle_preview` MCP 和 `/idle/status|preview|run` HTTP 接口。

### 3. 记忆遗忘曲线

- stability 由 importance、useCount、tier 决定；
- retention = `exp(-ageDays / stabilityDays)`；
- activeBlock 使用 memoryScore，不再用固定 90 天衰减；
- 夜间维护把 retention/stability/dormant 写入 `meta`，不删除原文；
- dormant 记忆不自动进主动注入，但仍可搜索/恢复。

### 4. 向量索引

- 索引路径：`memory/vectors/index.jsonl`；
- 默认 embedding：`bge-small-zh-v1.5` ONNX（512 维，模型/runtime 可配置）；
- 模型不可用时回退本地 hash 向量（256 维），索引 meta 记录 model/dim；
- `textHash` 增量复用，模型变化自动重建；
- `memory_search` 做 lexical + cosine 混合排序。

### 5. 夜间模型整理

日终 consolidation 成功后：

1. 确定性 `memory.maintain`：衰减、去重、向量重建；
2. 用一个独立 DSH 会话让模型读取日摘要/现有记忆，输出严格 JSON ops；
3. `memory-consolidate` 校验配额、id、置信度、core 上限、敏感信息、重复；
4. 自动落库 `add/update/merge/forget/pin/unpin/supersede`；
5. 人工只保留删除和手动添加，不做逐条审计；
6. 模型失败不影响确定性维护，下一日可重试。

手动入口：`memory_maintain`、`memory_consolidation_prompt`、`memory_consolidate_apply`、`memory_supersede` MCP / `POST /api/memory/maintain`。

### 6. 记忆质量

- `sourceDays` / `sourceEventIds` / `confidence` / `lastConfirmedAt`；
- `superseded` 状态、`supersededBy`、`validTo`；
- `supersede` 用新事实替代旧事实，旧内容保留在 `meta`，不再默认检索/注入；
- core 的自动 forget 仍要求明确 owner 请求，防止模型误删身份/长期承诺。

## 后果

- 时间在每轮都可见，不再依赖消息正文携带；
- 空闲钟是可配置的，不默认打扰；
- 记忆衰减可解释、可恢复，不直接丢原文；
- 语义向量依赖本地 ONNX 模型；模型缺失时自动回退 hash，仍可工作但语义能力下降；

## 验收

- 每轮 step/start 后出现一次时间 developer/message；
- `memory_search` 可返回 vector/hybrid 结果；
- `memory_maintain` 产生 vector index / retention；
- 空闲钟默认 disabled，开启后 status/check 可用。

## 2026-12-17 补充：夜间模型整理改为记忆整理分身

§5 中的「独立 DSH 会话输出 JSON ops → `memory-consolidate` 校验落库」已不再是日终路径：2026-12-16 起改为新建 `onefish-memory` preset 的 `memory-organize-<day>` 会话，分身通过 8 个记忆工具自主读当天日常原文、查旧记忆、增删改；等整个 turn 到 `turn/end`、成功写 `state/memory-runs/<day>.md` 后才记 `memoryConsolidatedAt`，失败/超时整天 pending。`memory.consolidate` / `memory-consolidate` 仅保留手动 MCP 入口。2026-12-17 真实日终验证通过。
