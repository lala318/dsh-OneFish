# ADR-0011：记忆空间质量提升（第一阶段）

- 状态：Accepted（2026-12-18 主人拍板；2026-12-18 已实现并完成真实迁移（23:21）；2026-12-20 核对当前状态见实施记录）
- 日期：2026-12-18
- 相关：ADR-0003、ADR-0004、ADR-0006、ADR-0007、ADR-0010
- 取代/修订：修订 ADR-0006 §3、§5、§6；补充 ADR-0003；修订 ADR-0006、ADR-0010 的 2026-12-17 日终整理分身约定。未整体取代任何既有 ADR。

## 实施记录（2026-12-20 核对）

- 2026-12-18 已实现本 ADR 的代码与写入硬约束；真实迁移于 2026-12-18 23:21 执行，迁移时 baseline 776 条（与《ADR-0012》记录一致）。
- **不重拍 baseline**：当前 782 条，baseline 的 776 个 id 全部仍在；`missing-baseline` 6 条均为迁移后新增——`mem_mxt6oiv3n1uf`、`mem_mxtfagcr93cs`、`worklog:2026-12-18`，以及 12-19 日终的 `mem_mxuumbrz24um`、`mem_mxuunlqnpz1n`、`worklog:2026-12-19`。
- 另 46 条时间戳变化（43 个 id：`updatedAt` 43 条、`lastConfirmedAt` 3 条）均晚于 baseline，属迁移后正常业务变更；`validate` 是迁移时一次性对账，不作常规体检。详细只读核对见 `docs/HANDOFF.md` §4.7。

## 背景

2026-12-18 抽检 12-16 / 12-17 的日终整理，问题不在“有没有记”，而在“记进去以后没人管”：

- 同主题重复/冲突：第二版形象有 3 条 active 并存；12-10 的旧造型仍 active，与最终版冲突；
- 过期/已完成条目没人回头收，缺少到期复审与完成闭环；
- active 已积到 623 条，写入只靠提示词和整理分身的自觉，没有服务端门槛。

提示词约束不了“唯一现行版”“必须 merge / supersede”“到期必须复审”：整理分身每天只看当天素材，无法保证旧条目被回头处理，冲突会持续累积。本阶段把这些约束放到存储/服务层，并给存量数据一条可核验的迁移路径。

主人已拍板的边界：

- 本阶段只做**记忆空间质量**；开机包、每轮召回是第二阶段；
- 摘要与分类一致性问题（例如重试后摘要沿用旧分类）后置，不算本次；
- 工作/生活二分模糊不算问题，不做改造；
- 个别天整理失败等系统修好后再补；
- 本 ADR 当时只定方案边界；实际实现与真实迁移随即于 2026-12-18 执行，见上方实施记录。

## 与现有 ADR 的取代/修订关系

- **ADR-0003**：分层、日终顺序、幂等、全量档案不动；本 ADR 只给 memory-space 的写入、来源、状态、审计加硬约束。
- **ADR-0006**：
  - 修订 §3「记忆遗忘曲线」：不再由 importance / useCount / tier 推导 `stabilityDays`，改用显式 `halfLifeDays`；基准改为最后确认时间；不再自动按 retention 置 dormant。
  - 修订 §5「夜间模型整理」：日终整理改为清单驱动 + 结构化 ops，由代码硬校验；原来「人工只保留删除和手动添加，不做逐条审计」改为完整 append-only 审计。每晚确定性维护仍有衰减计算与向量重建，但衰减不再改状态。
  - 修订 §6 末条：撤掉 core 自动 forget 必须主人批准的硬闸（见 §4）。
  - 修订其 2026-12-17 补充里「记忆整理分身通过 8 个记忆工具自主增删改」：日终写路径按本 ADR §8 收口为清单驱动，由 `memory_apply_ops` 一次批量提交；`onefish-memory` 预设只保留 4 个只读工具（`persona_get` / `memory_day_read` / `memory_search` / `memory_list`）和这一个写工具。
- **ADR-0010**：日常/工作分域、工作记录落盘、`worklog:<day>` 系统条目均不改；整理器仍只吃日常集合；其 2026-12-17 补充里「分身通过 8 个记忆工具自主增删改」的日终写路径同样按 §8 收口。
- **ADR-0004 / ADR-0007**：不改开机包内容与每轮召回策略；但 §5 的状态语义生效后，core 的「全量注入」只对 active core 成立，dormant / superseded / archived 的 core 也不再注入。本阶段只让非 active 状态不进现有注入路径、让半衰期参与现有排序权重。第二阶段方向见 §10。

## 决策

### 1. 显式半衰期

普通记忆条目在写入时由写入模型填 `halfLifeDays`：

- 取值：正整数，或 `-1`（永不衰减）。代码只校验格式（缺省、0、除 `-1` 外的负整数、非整数直接拒绝），**不设默认档表，不卡取值区间**；写入提示里可以给参考天数，但只是建议，不成为代码默认值。
- 新建、改写正文（update / supersede 产生的新条）都必须带该字段；存量数据见 Migration。
- 系统条目（`worklog:<day>` 等，由系统代码生成并带系统标记）不按上述规则由写入模型逐条判断：`halfLifeDays` 由系统配置的固定值给，不由模型另判；其他系统条目同理。系统条目的定义与豁免见 §2、§3、§6、§7、§8。
- `-1` 不参与半衰期衰减，也不进入半衰期复审；其他字段（如 open_loop 的 `reviewAt`）照常。

衰减与续期（最简可行方案）：

- 基准：`lastConfirmedAt`。新写入时置为写入时间；改写正文 / 复审确认 / 判重蕴含并走 `reinforce` 时刷新；仅改标签、层级、类别、topic 标注等元数据不刷新；检索命中、`useCount` / `lastUsedAt` 不刷新。迁移回填沿用原 `lastConfirmedAt`，不重置为迁移当天（见 Migration）。
- 公式：`halfLifeDays > 0` 时 `retention = 2^(-ageDays / halfLifeDays)`，`ageDays` 从 `lastConfirmedAt` 起算；`-1` 时 `retention = 1`；年龄满一个半衰期时 retention 为 0.5。
- 不再按 importance / useCount / tier 推导衰减速度，也不按 tier 豁免；core 想永不衰减就显式填 `-1`。`importance` / `useCount` 仍可保留在 `memoryScore` 的其他项中参与排序，但不再决定衰减速度。
- 衰减只影响注入/排序/召回权重，不删除条目，不改变注入资格（状态变化只由复审、主人或新事实闭环决定，见 §5、§6）；低权重条目仍可被检索。
- 现有按 retention 自动置 dormant 的逻辑停用；半衰期到期只进入复审清单（§6），由复审决定续期、替换或转 dormant / archived。
- 再次陈述与检索使用分开计数：新增 `mentionCount` / `lastMentionedAt` 记录「被再次陈述」（`reinforce`），初始 `mentionCount = 0`、`lastMentionedAt = 0`；每次有效 reinforce +1 并刷新 `lastMentionedAt`。现有 `useCount` / `lastUsedAt` 继续只表示检索使用；两组字段不复用、不混计。reinforce 同时刷新 `lastConfirmedAt`，按确认续期。

对现有字段的处理：

| 字段 | 处理 |
| --- | --- |
| `stabilityDays` | 不再推导、不再作为评分输入；历史值保留，不做清洗 |
| `retention` | 读取时按 `halfLifeDays` / `lastConfirmedAt` 计算；历史缓存值不再作为权威值 |
| `lastDecayAt` | 只保留为维护运行的时间/诊断信息，不参与 aging；逐条历史值可留档 |
| `meta.dormant` | 迁移为 `status: 'dormant'`（见 Migration）；新流程不再写 |

### 2. 主题槽位（topic）

**设计原则：语义 / 情景分治。** 五类稳定事实（`canon` / `preference` / `commitment` / `open_loop` / `decision`）走强约束：强 topic 槽位 + 强去重（强制对相似候选做判定并硬校验）；情景、事件、情绪、梗等走弱约束：弱去重（相似度只出合并建议；同一事件碎片可合并成更高阶条目、旧条 `superseded` 留档）+ 半衰期 + 复审归档。强 / 弱指门禁强度，不改变模型判定为蕴含 / 矛盾后的语义处置（蕴含 → 不新增、优先 reinforce；矛盾 → update / supersede）。不做 HDBSCAN / 离线聚类；情景碎片默认不占 topic 槽位。§3 的写入判定和 §8 的清单都按此分治。

**需要 topic 的类别**（属于其中任何一类就必须带 topic）：

| `topicCategory` | 含义 |
| --- | --- |
| `canon` | 定稿 / 设定 |
| `preference` | 偏好 |
| `commitment` | 承诺 / 边界 |
| `open_loop` | 待办（与 `kind: 'open_loop'` 对应） |
| `decision` | 决定 |

其他类别（随笔、事件、情绪、梗、黑话等）不强制 topic，情景碎片默认不占 topic 槽位；写入时仍应给出类别，可用 `other` 或更细的值，具体枚举实现时定。`kind` 保留原来的语义，`topicCategory` 是新增分类字段，用于判断是否必须有 topic；不能只靠 `kind`（「定稿/设定」「决定」没有对应的旧 kind）。

系统条目（`worklog:<day>` 等，由系统代码生成并带系统标记）不要求 `topicCategory` / `topic`，也不占 topic 槽位；其他系统条目同理。

**槽位规则**：

- 对五类稳定事实，同一 topic（归一化后的文本，去首尾空白、合并连续空白、统一大小写；第一阶段暂不做同义/别名）在同一个角色空间内，默认只允许 1 条 active 的现行版（`status: 'active'` 且 `topicRole: 'current'`）；槽位跨 tier 生效，不按 core / active / knowledge 分开算。
- 只有五类稳定事实的 topic 构成槽位；其他类别（情景 / 事件 / 情绪 / 梗等）默认不占 topic 槽位，其 `topic`（如有）只作标注，不参与唯一现行版检查。
- 五类稳定事实的 `topicRole` 默认 `current`；唯一可并存的额外 active 条目是 `topicRole: 'scoped'`（适用范围），必须带非空 `topicNote`；这种条目仍算 active，计入配额，也会出现在质量报告中。
- 旧版一律转 `superseded` 留档，不在 active 并存；只有确需保留不同适用范围时才用 `scoped` 并存，不是常规整理手段。
- 五类稳定事实的新信息到来必须 `update` 现行版或 `supersede` 现行版，不得默认 `add`；命中槽位时拒绝并返回候选，见 §3。
- 写入提示和清单必须先把相关的既有 topic 候选（含现行版）摆给模型看，让它在既有槽位里选 `update` / `supersede`，确需新建时才新建，避免随手造新槽。第一期不做别名 / 同义归一；质量报告看新 topic 数量和同 topic 候选被拒数，若分裂多后续再定别名或归一规则。
- 情景 / 事件 / 情绪 / 梗等：不设唯一现行版槽位；弱去重不因相似度命中拒绝新增，只出合并建议（§3）；同类碎片可由整理模型合并成更高阶条目，旧条 `superseded` 留档。若模型判定为蕴含 / 重复，仍按 §3 不新增、优先 reinforce；相似度本身不构成拒绝理由。
- 改写 topic 标注、从 `current` 改 `scoped`、清理 topic 都要走审计。

### 3. 写入硬约束（服务端，不靠提示词）

**生效点**：所有经服务层的写入路径（主会话 `memory.add/update/supersede` 与 `memory_add/update/supersede/delete`、HTTP / 设置页、旧 `memory_consolidate_apply` 手动入口、整理分身的 `memory_apply_ops`）都走同一套门禁；模型提示词只是引导，正常写入路径没有绕过开关。迁移工具按 Migration 的专用模式执行（为旧条补齐字段，不受新条目必填规则拒绝），但同样写审计、不能无记录直写文件。

**写入前检查**：

1. **来源必填**：用 `sourceRefs` 记录；对话来源为 `[{day, seq}]`，必须给真实消息 seq；非对话来源固定为 `[{day, kind: 'manual'|'review'|'migration'|'worklog'|'system'}]`，`kind` 必填、`seq` 可无（主人手动 / 复审确认 / 迁移 / 系统生成）。现有 `sourceDays` / `sourceEventIds` 保留作检索与兼容。add / update / supersede 以及 ops 的 reinforce / merge / 软删 / 恢复都要带来源，缺来源拒绝。
   系统条目的豁免只认系统代码生成的固定标记（如 `worklog:<day>` 固定 id 或内部系统标记）；写入模型不能靠自填 `sourceRefs.kind = 'system'` 冒用系统条目，否则按普通条目处理或拒绝，并记审计。
2. **同 topic 现行版（五类稳定事实）**：命中时拒绝并返回候选（id、topic、正文摘要、状态、原因）；必须改成 `update` / `supersede`，或按 §2 显式 `scoped` 并存（+ `topicNote` + 理由）。情景等弱路径不检查此项。
3. **相似度只做粗筛，判定三分**：向量相似度只负责捞候选（阈值可配置，取法偏向召回）；候选和分数不能直接当结论，代码不得仅凭相似分拒绝、合并、更新或自动 reinforce。写入 / 整理模型对候选关系做判定：
   - **蕴含 / 重复**：不新增条目；五类稳定事实允许并优先对目标走 `reinforce`（见本节下方），情景等弱路径优先合并成更高阶条目或走 reinforce（旧条 `superseded` 留档）；相似度本身不构成拒绝理由。
   - **矛盾 / 改口 / 极性反转**：五类稳定事实必须 `update` 或 `supersede` 现行版，不默认新增；情景等按模型判定走 update / supersede 或合并建议，不因相似直接拒绝。高相似不代表蕴含（如「喜欢 X」与「不喜欢 X」、旧规则与新规则），必须由模型判成矛盾，不能当成重复 reinforce；判定写审计。
   - **中立 / 新信息**：新增（视为声明与候选是不同事实，理由进审计）；五类仍受 §2 槽位与 §7 配额，情景等受 §7 配额。
   - **强路径（仅五类稳定事实）**：模型没给判定、或判定后没有合法处置、或同 topic 槽位冲突时，仍拒绝该写入并返回候选，必须 update / supersede、或显式声明不同事实 / 按 §2 `scoped` 并存（带理由）；这是原有「拒并给候选」路径，拒绝依据是槽位或判定缺失，不是向量分数。
   - **弱路径（情景 / 事件 / 情绪 / 梗等）**：相似命中只出合并建议，不构成拒绝理由；不设唯一现行版槽位，模型未判定时也可新增，但一旦判定为蕴含 / 矛盾，仍按上面三分处置。
   - 候选检索：以现行 active 为主；`superseded`、软删不作为候选或拦截依据；dormant / archived 只作提示候选，不因向量命中自动恢复。向量不可用时不得静默跳过候选检查：退回规范化文本精确匹配 + 词面候选，并在报告中标记降级；同 topic 槽位和关系门禁不受影响。
4. **同 id 覆盖写入**：已有 id 的 `add` 视为覆盖写，不能绕过门禁和审计；必须拿到旧值并在审计里留下完整 before / after。
5. **配额**：见 §7。
6. **open_loop 的 `reviewAt`**：见 §6。

**双时态最小版**：`sourceDays` / `sourceRefs` 记录来源与整理时间；新增可选字段 `occurredAt`（`YYYY-MM-DD`，格式与 `sourceDays` 一致）记录事件实际发生日期。只在记忆描述过去发生的事时由写入模型填写；允许为空，不强制，也不要求存量回填。有值时校验日期格式；before / after 审计照常包含它。两者可以相同也可以不同。`occurredAt` 只作事件时间，不参与 retention 基准，也不替代 `lastConfirmedAt` / `sourceRefs`。

**reinforce（蕴含 / 重复）**：

- 写入判重命中「蕴含 / 重复」时不新增条目，允许并优先走 reinforce：对目标更新 `mentionCount + 1`、`lastMentionedAt = now`、`lastConfirmedAt = now`（retention 回 1）；`useCount` / `lastUsedAt` 不变，正文不变。五类稳定事实按强路径执行；情景等弱路径若模型判定为蕴含 / 重复，同样不新增、优先用 reinforce 或合并成更高阶条目，但相似度本身不构成拒绝理由。
- reinforce 只作用于 active 目标；不改变 `topicRole`，不能借它把旧版升为 current、复活 dormant / archived 或绕过同 topic 槽位；存在多条现行版冲突时先按槽位 / 关系处理，不能批量续期。
- 幂等：幂等键取「目标 id + 来源 day/seq」（或该次 op 的等价幂等标识）并持久化；同一天 / 同一 run 重跑同一来源命中，返回 no-op / skip，不重复 +1；同一目标同一来源最多 +1，不同来源消息的再次陈述才计新的一次。
- 审计：实际发生 reinforce 时必须记完整 before / after（至少 `mentionCount`、`lastMentionedAt`、`lastConfirmedAt`）以及目标、来源、`runId`、蕴含判定和理由；重放无状态变化时不产生新的变更审计，但计入日志 / 跳过统计以便观测。
- 模型判为矛盾（改口 / 极性反转）时不得走 reinforce，必须 update / supersede；蕴含或矛盾判定都进审计。

**审计**：

- 每次创建、修改、supersede、merge、reinforce、状态变化、软删、恢复、续期、迁移都追加一条审计；append-only，不覆盖、不删除。
- 每条至少包含：`at`、`runId`、`actor`（主人 / agent / 整理分身 / 系统 / 迁移）、操作、目标 id、完整旧值（`before`）、完整新值（`after`）、来源 `sourceRefs`、`occurredAt`（若有）、原因；相似候选还要记关系判定（候选 id、蕴含 / 矛盾 / 中立、处置、理由）；整理分身提交的 op 还带清单项引用。`before` / `after` 必须足以还原覆盖写，不能只存 diff 摘要或截断后的文本。
- 正式状态以 `entries.jsonl` + 审计为准；`state/memory-runs/<day>.md` 仍可作为整理流程的人工小结 / 完成记录（ADR-0010 的完成语义不变），但记忆内容 / 审计 / 恢复只认审计与条目数据，markdown 不能作为恢复依据。
- 现有 `audit/*.jsonl` 的维护/整理记录保留；逐条变更审计是新增/扩展，不拿旧日志拼凑历史。存量数据的起点由 Migration 的基线快照补。

**删除**：记忆空间条目的日常写入路径只能软删（`deletedAt`），可恢复；`hardDelete` 不用于本次任何质量流程。恢复也走审计。

**被拒写入**：调用方必须收到可读错误和候选，不能只返回「写入失败」；整理分身路径通过 `memory_apply_ops` 的逐条 accepted / rejected 返回，最终未修正或非法的 op 还要落主人待裁清单（§8）。

### 4. core 交模型判断

撤掉 ADR-0006 §6 的「core 的自动 forget 仍要求明确 owner 请求」硬闸，以及旧整理路径 `memory_delete` 对 core 的固定拒绝（原文「core 删除需主人批准，请让主人/主会话决定」）。整理分身现在通过 `memory_apply_ops` 提交 soft-delete op，core 不再需要主人逐条批准。

- core 的 add / update / supersede / 软删 op 回到模型判断，和 active / knowledge 一样走 §3 的门禁与审计，不再需要主人逐条批准。
- 保留软要求：提示词里仍写明「core 少动、每天最多一两条」；这是引导，代码不设硬上限、不因超过条数拒绝。
- 审计和可恢复软删是本条的安全网：core 的每次变更都进审计，删除可恢复；恢复同样留审计。
- 其他层现有的整理分身软删额度（active / knowledge 每日 5 条）不在本条调整范围，保持现状；`memory_apply_ops` 的软删 op 同样计入。

原 `memory-organizer.test.mjs` 里断言 core 删除被拒的用例，改为断言 `memory_apply_ops` 的 core 软删 op 可通过、有审计、可恢复；提示词仍包含软要求。

### 5. 状态显式化

`status` 使用四个生效状态（不再把 dormant 藏在 `meta.dormant`）：

| 状态 | 含义 | 注入 / 召回 | 检索 | 说明 |
| --- | --- | --- | --- | --- |
| `active` | 生效 | 可进开机包 / 每轮召回 | 默认检索 | 含现行版与显式并存版；受槽位和配额约束 |
| `dormant` | 休眠 | 不进开机包 / 每轮召回 | 可检索（权重低） | 保留，可复审续期回 active；不等于删除 |
| `superseded` | 被替代 | 不进 | 默认检索不返回，可显式查看 | 留档，带 `supersededBy` / `validTo` |
| `archived` | 归档 | 不进 | 默认检索不返回，可显式查看 | 不再作为现行事实，保留可查；不自动删 |

- `deletedAt` 与状态正交：软删条目不因上述状态自动清理，可恢复。
- 状态变化（active ↔ dormant、→ superseded、→ archived、恢复）都必须留审计。
- 存量 `meta.dormant` 迁为 `status: 'dormant'` 后先保持，不批量进首批复审；doctor 报数量；先抽样 / 按需恢复，要做专项清理时另起一轮 dormant 审；检索照常可用。
- `dormant`「可检索」指 `memory_search` 的普通检索能命中；开机包和每轮召回只取 active。`superseded` / `archived` 不参与默认召回/检索，只能显式按状态查看或走审计。
- 现有 `draft` / `rejected` 不在本 ADR 四态内；迁移遇到时保持原样并列入待裁，不自动归类。

### 6. 复审与待办闭环

- `kind: 'open_loop'` 的写入必须带 `reviewAt`（`YYYY-MM-DD`，逻辑日；到期日直接写在这里）；缺 `reviewAt` 拒绝。存量 open_loop 的迁移见 Migration。
- 代码每天生成复审清单，不依赖模型主动想起：
  - 到期/超期的 open_loop：`reviewAt <= 今天`；
  - 半衰期到期条目：`status: active` 且 `halfLifeDays > 0`、距 `lastConfirmedAt` 已满 `halfLifeDays`（`-1` 不列入）；
  - 已超期待办、强路径的相似/冲突候选（需模型三分）与弱路径的同事件碎片合并建议一并给整理分身（§8）。
  - 只包含 active 条目；系统条目（`worklog:<day>` 等）不进清单；迁移来的 dormant 不批量进首批复审（要做专项清理时另起一轮 dormant 审）。
- 首批 / 批量复审按到期时间排序、分批交付给整理分身，不一次性全塞；回填完成前不启用新衰减与复审。
- 被新事实判定完成：新写入 / 复审 op 显式引用旧 open_loop 为「已完成」时，服务端自动把旧条转 `superseded`（记 `supersededBy`、`validTo`、来源和审计），不要求再单独调一次 supersede。
- 半衰期到期只进复审，不自动改状态；复审结果三种：
  - 确认仍有效 → 续期：刷新 `lastConfirmedAt`（审计），retention 回到 1；只改确认时间，不改正文；
  - 变了 → supersede：旧条 superseded，新条按新事实与新的半衰期写入；
  - 过期/不再需要 → `dormant` 或 `archived`（复审 op 必须明确选一个并给理由，不得默删）。
- 到期/超期项若本轮没有被处理，保持原状态，下一次复审清单继续出现，并在质量报告中计数；不会因为没人理就自动转 dormant、归档或删除。
- 复审确认、变更、归档同样是写入，走 §3 的门禁、审计与配额。

### 7. 配额

- 对 `tier: 'active'` 且 `status: 'active'` 的非系统条目设置条数与字数上限（正文按字符/码点计），具体数值实现时定、走配置；本 ADR 不写死数字。dormant / superseded / archived / 软删不计入；系统条目不计入（见下）。
- 到线或已超线时，任何使条数或字数**净增**的新增/更新都拒绝；必须先合并、归档、supersede 或转 dormant 腾出预算。同一批 ops 可以「先减后增」，按最终状态判定；只在最终净额下降或不超过上限时放行。
- 上限不靠自动删达成：代码只拒绝和提示，删 / 合并由主人或复审完成，并留审计。
- 目的：防止 active 再回到 623 条式的膨胀；迁移阶段先清理存量，再按配置的上限启用门禁。
- 配额只约束 active 层；core / knowledge 不在此配额内。系统条目（`worklog:<day>` 等，由系统代码生成并带系统标记）不计入 active 条数 / 字数配额；其他系统条目同理。

### 8. 整理分身按代码生成的清单干活

日终整理不再让分身自己决定「今天查哪些旧条、改哪些条」。代码先生成清单，分身按清单产出结构化 ops，代码校验后落库。

**清单至少包含**：

- 今日新消息（仍只来自 `state/memory-runs/<day>.input.jsonl` 的日常集合，工作集合不进）；
- 既有 topic 候选：与今日消息相关的已有 topic 及现行版（必须显式摆给模型，避免随手造新槽；第一期不做别名 / 同义归一）；
- 相关旧条：与今日消息同 topic 或向量相似度高的现行 / 复审目标；五类稳定事实带需要三分的相似候选（含候选 id、正文摘要、分数），情景等带同事件碎片 / 合并建议候选；
- 到期复审项：半衰期到期（§6）；
- 超期 / 到期 open_loop；
- 重复 / 冲突候选：五类稳定事实的同 topic 多 active、语义相似 / 矛盾候选；情景等的事件碎片相似对与合并建议候选。

**分工与校验**：

- 分身的写路径统一走专用工具 `memory_apply_ops`：一次提交一批结构化 ops（操作类型 + 目标 id + 字段 + 清单项引用 + 来源 + 理由；涉及相似候选时带蕴含 / 矛盾 / 中立判定与目标）。ops 类型包括 add / update / supersede / reinforce / merge / 状态复审 / 软删等；不直接自由写库。读仍可用清单与只读工具。
- `onefish-memory` 预设只保留 4 个只读工具（`persona_get`、`memory_day_read`、`memory_search`、`memory_list`）+ `memory_apply_ops` 这一个写工具；原 `memory_add/update/supersede/delete` 从 memory 预设撤掉，预设 YAML 与运行时 guard 白名单一致。主会话的 `memory_*` 工具保留，但同样走 §3 门禁与审计。
- 服务端逐条校验：服务层 §3 门禁 + 清单校验（引用 id 必须存在、必须对应当前清单项；来源 day/seq 能对上今日消息，或使用允许的非对话来源记号；清单外目标、编造 id 一律拒绝）。每次 `memory_apply_ops` 返回每条的 accepted / rejected + 原因 + 候选；accepted 立即落库，rejected 不落库。
- 分身在同一个整理 turn 内可以按 rejected 的反馈修正后再次调用 `memory_apply_ops`。强路径（五类稳定事实）的相似候选未判定、判定不合法或同 topic 槽位冲突时该 op 被拒并返回候选；弱路径（情景等）的相似候选只作合并建议，不因此拒绝，模型可提交 merge 把同一事件碎片合并成更高阶条目、旧条 `superseded` 留档。
- 清单外 / 非法 op 仍进**主人待裁清单**；被业务门禁拒绝、到本次整理结束仍未修正的 op 也进待裁清单（持久化保存：尝试的 op、原因、候选、建议）。每次 rejected 都回传整理分身并记日志，不静默丢失；accepted 的变更按 §3 写审计；日终报告和 doctor 给出待裁条数。
- 单条 op 被业务门禁挡下不等于整理流程系统失败；它可同轮修正，最终未解决的进待裁，其余合法 op 照常生效。整理分身本身失败 / 超时 / 未交小结时，仍按 ADR-0010 的整天 `pending` 语义，不改变。
- 清单由代码生成并留存，审计可回溯「这个 op 是根据清单哪一项提交的」。
- 现有边界不变：整理器仍只吃日常集合；`worklog:<day>` 等系统条目只读，不进可写清单和复审清单；整理分身不能改它。工作记录与 `work_log` 不受影响。

### 9. 质量度量

`doctor` 和日终报告输出至少这些只读指标（阈值 / 取样口径实现时配置）：

- 近重复数（同一阈值，和 §3 粗筛候选一致；强 / 弱类别分开看）；
- 新 topic 数量（报告期内首次出现的 topic 数；第一期不做别名 / 同义归一，用它发现槽位分裂）；
- 同 topic 候选被拒数（因槽位 / 关系门禁被拒的写入）；同 topic 冲突数（仅五类稳定事实、违反槽位规则的现行 active；显式 `scoped` 并存单独列出）；
- 超期 open_loop 数（含缺 `reviewAt` 的异常数）；
- 各 tier 用量：core / active / knowledge 的条数与 active 层字数、相对配额；
- 复审到期数（半衰期到期 + `reviewAt` 到期，分开计数）；
- dormant 条数（含 `meta.dormant` 迁入与复审转 dormant；doctor 报数量）；
- 主人待裁清单条数。

指标只告警，不自动删除、合并或改状态；处理仍走复审 / 主人 / 整理分身。质量报告不替代审计。

### 10. 第二阶段钩子（本阶段不实现）

以下只是第二阶段的方向，本 ADR 不实施：

- 开机包只取 active（非 dormant），五类稳定事实按 topic 去重；
- 开机包正文用完整句，不截断；
- 每轮召回再调阈值、排除已在开机包里的条目、按 kind 配权。

本阶段已经准备好它们需要的字段和状态：`halfLifeDays` / `retention`、`topic` / `topicRole`、`status`、`reviewAt`。**除 §5 的状态排除和 §1 的 retention 权重外，本阶段不改开机包和每轮召回的挑选 / 去重 / 截断 / 阈值 / 配权**；§5 的 dormant 排除必须现在生效，否则状态只是摆设。

## 后果

### 正面

- 同一 topic 有唯一现行版；旧版有 `superseded` 留档，冲突和重复不再默认堆积；
- 相似度只做候选粗筛，蕴含 / 矛盾 / 中立由模型判定；重复陈述走 reinforce 并与检索使用分开计数；双时态保留事件日期（`occurredAt`），情景碎片不被强槽位误伤；
- 半衰期由写入时显式给出，不再按 tier 套固定档位；永不衰减可显式 `-1`；
- 每次写入有来源、有完整审计，软删可恢复，core 也可由模型整理而不必等主人逐条批；
- 整理分身拿到完整清单（旧条、复审、超期、重复候选），不再只靠当天会话记忆；
- active 有了条数 / 字数上限，623 条式膨胀有硬门禁；
- 状态显式后，dormant / superseded / archived 的注入语义和第二阶段去重有据可依。

### 负面 / 风险

- **模型乱填半衰期**：天数太短会频繁进复审，太长或 `-1` 会长期不处理。代码只校验格式，不设区间；缓解：提示给参考、复审清单和 doctor 暴露到期分布、可用审计回改；不因半衰期自动删条目。这是有意接受的风险，不用隐式默认档掩盖。
- **槽位冲突与分类规避**：同义 topic 未归一（如「第二版形象」/「第二版造型」）会占两个槽；模型把稳定事实归为「情景 / 事件」可绕开 topic 槽位和强去重。缓解：写入提示 / 清单先把既有 topic 候选摆给模型，精确 topic + 相似候选 / 合并建议，报告新 topic 数、同 topic 候选被拒数和近重复数；第一期不做别名 / 归一，分裂多后续再定规则；待裁清单兜底。
- **写入被拒的摩擦**：整理分身可能频繁撞上槽位 / 未完成关系判定 / 配额，导致待裁清单积压。缓解：拒绝时给候选与 update / supersede / 合并路径，同批允许先减后增，单条被拒不使整天失败；不静默失败。
- **相似度误判 / 极性反转**：高相似可能是相反态度（「喜欢 X」/「不喜欢 X」、旧规则 / 新规则），不能自动合并或 reinforce；向量只捞候选，模型判矛盾时必须 update / supersede，判定进审计。模型仍可能误判，靠质量度量、复审与待裁兜底。
- **reinforce 重放与重复计数**：同一天 / 同一 run 重跑可能虚增 `mentionCount`；以「目标 + 来源 day/seq」幂等键 + before/after 审计防重，重放应为 no-op；同一目标同一来源最多 +1，不同来源消息才计新的一次。
- **弱路径会留下情景重复**：情景 / 事件 / 情绪 / 梗不因相似度被拒，碎片可能短期堆积；这是有意的取舍，靠合并建议、半衰期、复审归档和配额处理，不做 HDBSCAN / 离线聚类。
- **双时态字段缺失或误填**：`occurredAt` 可选、不强制回填；缺失时只能看到记录时间，误填靠来源与审计暴露；不因为字段存在就自动推断事件日期。
- **范围并存仍可能进注入**：`scoped` 仍是 active，且只有不同适用范围才允许；第二阶段做 topic 去重之前，它仍可能进开机包 / 召回。缓解：旧版一律 superseded、`scoped` 只作例外并出现在质量报告；第二阶段处理。
- **写工具收口的适配**：`onefish-memory` 只剩 1 个写工具（4 个只读 + `memory_apply_ops`），模型可能不熟批量格式或需要多轮修正。缓解：逐条 accepted / rejected 带原因与候选，同轮可重试；预设 / guard 白名单与主会话工具保留有测试；拒绝记日志 / 待裁，不静默。
- **系统条目豁免被冒用**：`worklog:<day>` 等系统条目免 topic、免配额、免复审、半衰期由配置固定；若模型自填 `kind: 'system'` 就能冒用会绕过质量门禁。缓解：豁免只认系统代码生成的固定标记，普通写入冒用拒绝或按普通条目处理并审计；测试覆盖。
- **core 交给模型删改的风险**：撤掉硬闸后模型可能动 core；缓解：提示软要求 1–2 条 / 日、完整审计、可恢复软删、主人可回滚；本次接受该风险，后续可通过质量度量发现异常删除。
- **配额误伤**：上限设置过低会挡住正常新记忆，偏高则不起作用。缓解：上限可配置，迁移后按真实用量设定；到线只拒绝净增，不自动清理；由合并 / 归档腾预算。
- **存量迁移成本**：草案估算 767 条（实际迁移时 776 条）要补 `halfLifeDays` / `topic` / `reviewAt`，缺乏来源的还要处理；不能默认套档。缓解：整理分身一次性批量给每条建议值，主人只审冲突组、core / 承诺边界与低置信清单，其余默认通过；保留原 `lastConfirmedAt` / `validFrom` / `updatedAt`，按条目年龄给半衰期，避免老条目上线即集体到期；备份、dry-run、基线审计、分批复审、可重跑；详见 Migration。
- **审计体积只增不减**：完整 before / after 会持续增长；本期不做轮转 / 清理，长期需留意存储。
- **向量不可用**：相似候选召回退化为文本 / 词面匹配，回忆面变窄；槽位与判定门禁本身不受影响。缓解：报告标记降级、不静默跳过，迁移 / 上线前先确认向量索引可用。

## 备选方案

### A. 只靠提示词 / 整理分身自觉（否决）

抽检的冲突与堆积正是提示词约束不足的结果。提示词无法保证唯一现行版、必须先 merge / supersede、到期必须复审；没有服务端拒绝与审计，也没有证据证明旧条会被回头处理。换一版提示词仍会漂移，无法作为质量底线。

### B. 全局统一半衰期（否决）

一个全局天数对身份/边界、偏好、一次性事件、梗是同一种速度：要么把该长期保留的记忆衰减得太快，要么让短期杂物永远不衰减。按 tier 固定档位同样是一刀切。让写入模型按条目给 `halfLifeDays`、用 `-1` 显式表达永不衰减，才不需要维护隐式档表。

### C. 直接删旧条（否决）

删除无法回溯「为什么后来变成这样」，也不能恢复被误删的身份 / 承诺；新旧冲突可能必须并存（不同适用范围）。改用 superseded 留档、软删可恢复、完整审计，删除不是质量整理的前提。

### D. 只加配额和事后去重，不做槽位（否决）

配额只让库变小，不解决同主题冲突；现有去重只处理文本完全相同，处理不了「第二版形象 3 条」和「旧造型与最终版矛盾」。没有 topic / 版本关系，模型仍可以不断新增；而配额到线后只会逼出删旧条，方向反了。

### E. 保留 core「删除需主人批准」硬闸（否决）

那会让 core 的日常整理卡在主人身上；主会话 / 主人不便逐条审批，最终要么搁置，要么绕开。用软要求 + 完整审计 + 可恢复软删替代硬闸，风险可见、可回滚。

### F. 继续用当前自动衰减置 dormant（否决）

隐藏的自动状态变化会绕过复审；一条仍有效但低 retention 的记忆会被静默踢出注入。新方案中半衰期只触发复审，状态变化必须由复审或主人显式决定。

### G. 情景 / 事件也设唯一槽位、强制去重（否决）

事件天然碎片多：同一件事有经过、补充、事后感受；强槽位会把不同侧面挤成「只能留一条」，强去重会把细节当重复吞掉。情景类改为弱去重（相似度只出合并建议，同一事件可合成更高阶条目、旧条 superseded）+ 半衰期 + 复审归档，不做 HDBSCAN / 离线聚类。

### H. 用向量相似分数直接判重 / 判矛盾（否决）

相似度对否定、极性反转、时间变化不敏感：分数高可能是「喜欢 X」和「不喜欢 X」、旧规则和新规则，直接拿来做 reinforce / 合并会强化错的东西。向量只负责捞候选，蕴含 / 矛盾 / 中立必须由写入 / 整理模型判定，判定和处置进审计。

## Migration（方案；实际迁移已于 2026-12-18 执行）

目标：把抽检时约 767 条存量（实际迁移时用 doctor 取数 776 条）在**不丢原文、不新增硬删**的前提下，为非系统条目补齐 `halfLifeDays` / `topicCategory` + `topic` / `status` / `reviewAt`，清理形象类重复与冲突，并留下可审计的起始状态。

### 0. 前置

- 备份整个记忆目录：`entries.jsonl`、`state.json`、`audit/`、`vectors/`；记录 doctor 前后快照（总数、各 tier / status、active 条数与字数、open_loop 数）。
- 只读清点：缺 `halfLifeDays`、缺必需 topic、`meta.dormant=true`、缺 `reviewAt` 的 active open_loop、缺来源、`draft` / `rejected`（若有）、近重复与同 topic 多 active 组。写入迁移报告，不直接改。
- 迁移工具使用独立 `runId`、幂等、可重跑；所有写入经服务层 / 等价审计，不能直接改 JSONL 后不留记录。
- `occurredAt` 不强制回填（缺失不算迁移失败）；存量 `mentionCount` / `lastMentionedAt` 从 0 起算，不伪造历史 reinforce；情景碎片的历史合并只在有明确收益时按弱路径建议处理，不作为迁移完成条件。
- **回填方式**：整理分身一次性批量给每条建议值（`halfLifeDays`、五类类别的 `topicCategory` + `topic`、open_loop 的 `reviewAt`，每条带理由与置信度）；主人只审冲突组、core / 承诺边界与低置信清单，其余默认按建议通过，不逐条签字。未能解决的条目留在报告里，回填完成前不启用新衰减与复审。
- **启用顺序**：先备份和清点 → 基线快照 → 批量回填 / 清理 → 启用新的半衰期、复审、配额和新写入门禁；迁移期间具体灰度顺序实现时定，但回填完成前不启用新衰减与复审。

### 1. 基线快照

现有审计只有维护 / 整理记录，不足以还原逐条历史。迁移开始时为每条存量追加一条基线快照（当前完整条目），作为之后每次变更的 before 起点；不改原条目内容。没有基线的条目禁止被新流程覆盖。

### 2. halfLifeDays 回填

- 对所有仍可生效 / 可检索的非系统条目（active 层与 core / knowledge 的 live 条、dormant 条）回填；superseded / archived / 软删历史条目保留原样，恢复前必须补齐。系统条目（`worklog:<day>` 等）的 `halfLifeDays` 由系统配置固定值给，不由整理分身另判，也不要求补 topic。
- 值由整理分身按 §1 的规则逐条给出建议、理由与置信度，不能套统一档位；`-1` 也必须显式。core 若希望永不衰减，必须明确填 `-1`。建议必须结合条目实际年龄，避免老条目一上线集体到期。
- 回填沿用原 `lastConfirmedAt` / `validFrom` / `updatedAt`，不重置为迁移当天；半衰期由此从原确认时间起算。
- 首批复审按到期时间排序、分批处理，不一次性全塞给整理分身。

### 3. topic / 类别回填

- 只对需要 topic 的五类稳定事实强制；按现有 kind 和内容由整理分身 / 迁移工具提议 `topicCategory` 与 `topic`：`preference` / `commitment` / `open_loop` 可直接沿用现有 kind 映射，`canon` / `decision` 需要判断；其他类别不强填；系统条目（`worklog:<day>` 等）不要求 `topicCategory` / `topic`。
- 同 topic 归组：先按词面 / topic 名精确，再用向量相似把候选组给主人看；一组内选定最终版（形象类以最终定稿为准），其余默认 superseded；确属不同适用范围才按 §2 显式 `scoped` + `topicNote` 并存，旧版不在 active 并存。
- 无主 / 无法判断归属的，不硬分组，进待裁；冲突组按 §0 的批量回填方式交主人审阅。

### 4. 状态迁移与 open_loop

- `meta.dormant === true` → `status: 'dormant'`，记录已迁移；不再保留双重来源（历史 meta 可留档，但以 status 为准）。迁移来的 dormant 先保持，不批量进首批复审；doctor 报数量；先抽样 / 按需恢复，要做专项清理时另起一轮 dormant 审；检索照常可用。
- 现有 `superseded` 保持；active 保持；软删保持。
- `draft` / `rejected` 若发现，保持原样，列出待裁，不自动映射。
- 所有 active open_loop 补 `reviewAt`：可从原文 / 来源日推断的给建议并进低置信清单，由主人审阅；已完成的按 §6 走 supersede（新事实）或由主人确认归档；不允许长期无 `reviewAt`。

### 5. 形象类重复 / 冲突清理

- 以「第二版形象」组为例：把所有与第二版形象同主题的 active 条目归一成一个 topic，选最终版为 active current；3 条中其余合并（信息并入最终版）或标 superseded，不再保留多条 current；12-10 旧造型若与最终版冲突，转 superseded，并在审计中记 `supersededBy` 指向最终版；若旧造型仍有独立适用范围，则标 scoped + `topicNote`，不冒充 current。
- 处理前先把组内条目、差异和「哪条是最终版」交主人确认；合并时保留来源，不丢旧文本；不新增硬删。
- 其他重复 / 冲突组复用同一流程；旧版一律 superseded 留档，只有不同适用范围可 `scoped` 并存；所有旧条保留可查（superseded / 显式查看）；每个变化有 `runId`、操作者、理由、before / after。

### 6. 来源缺口

能回溯到当天消息的补 `[{day, seq}]`；回溯不到的用固定记号 `[{day, kind: 'migration'}]` 原样保留（已有 day 沿用；没有 day 的以迁移逻辑日记录并在报告标明），不伪造 seq，不冻结、不隐藏，列入迁移报告。系统条目的来源按 `worklog` / `system` 记号补齐；新写入不受影响；缺来源不自动删除 / 隐藏。

### 7. 验证与回滚

- 迁移前后用同一清点口径对账：总条目不减少、软删 / 历史不丢、无新增 `hardDelete`；所有适用新规则的 active 非系统条目有 `halfLifeDays` 与必要 topic；系统条目有系统配置的 `halfLifeDays` 且不要求 topic；所有 active open_loop 有 `reviewAt`；需要 topic 的类别无缺 topic 的 active 条目；同 topic 最多 1 条 active current（仅 `scoped` 并存例外），旧版均为 superseded。
- 回填条目保持原 `lastConfirmedAt` / `validFrom` / `updatedAt`，不重置为迁移当天；缺来源条目保留 `migration` 记号，不被冻结 / 隐藏；迁移来的 dormant 数量与 doctor 报告一致，且未批量进入首批复审。
- 首批复审按到期时间排序、分批执行；迁移后跑一次 doctor 与质量度量；重复执行迁移工具结果一致（幂等）。备份可用于回滚。
- 主人驳回 / 低置信未定等未解决项不假装完成，留在报告里；不因为迁移而自动删条目或自动转 dormant。

## Non-goals

- 第二阶段：开机包 / 每轮召回的重新设计（五类稳定事实按 topic 去重、完整句不截断、召回阈值 / 排除已在包中 / 按 kind 配权）；本阶段只设字段 / 状态、按状态排除非 active、按半衰期影响现有权重。§10 只是方向。
- 摘要 / 分类一致性（重试后摘要沿用旧分类等）后置。
- 工作 / 生活二分模糊不算问题，不做改造。
- 个别天整理失败（如缺摘要 / 整理失败）的补账等系统修好后再处理。
- 不改 ADR-0003 的档案层、ADR-0010 的工作记录与日终两段摘要流程；不改 `space` 的既有语义。
- 不把质量度量做成自动清理；不新增硬删；不实现第二阶段阈值 / 配权。
- 不做 HDBSCAN / 离线聚类，不用向量相似分自动判重 / 判矛盾；强槽位和强制判定只用于五类稳定事实，不扩到情景类。
- 本阶段不处理 topic 同义 / 别名归一（第一期按精确 topic + 既有 topic 候选前置；报告新 topic 数、同 topic 候选被拒数与近重复数，分裂多再定规则）。

## 验收标准

实现完成后（单测 + 迁移 dry-run）：

**半衰期**

- 新增 / update / supersede 缺 `halfLifeDays`、为 0、`-2`、`1.5` 时被拒；任意正整数、`-1` 通过；没有按 tier / kind 的默认值。
- 同一条记忆在 `now - lastConfirmedAt` 等于 `halfLifeDays` 天时 retention 为 0.5；`-1` 时为 1；正文更新 / 复审确认 / reinforce 后回到 1；仅改标签 / importance 或检索命中不续期；衰减不改变 status、不删条目，低 retention 仍能 `memory_search` 命中。
- 评分不再使用 `stabilityDays` / 旧 `retention`；半衰期到期的条目只进复审，不自动 dormant。

**重复判定与 reinforce**

- 向量相似度只捞候选：仅凭相似分不得拒绝、合并、update、supersede 或 reinforce；五类稳定事实必须由模型给候选判定，情景等可只出合并建议。判定后的语义处置为：蕴含 → 不新增、优先 reinforce；矛盾（含极性反转）→ update / supersede；中立 → 新增；判定与处置进审计。
- 极性反转用例（如「喜欢 X」与「不喜欢 X」、旧规则与新规则）必须判为矛盾，不走 reinforce、不自动合并。
- 五类稳定事实（强路径）：相似候选未判定、判定无合法处置或同 topic 槽位冲突时，写入被拒并返回候选；原有 update / supersede 或显式声明不同事实 / 并存路径仍可用；拒绝依据不是向量分数。
- 情景等（弱路径）：相似命中不拒绝新增，只出合并建议；同一事件碎片可 merge 成更高阶条目、旧条 superseded 留档；不占 topic 槽位。模型判定为蕴含时不新增、优先 reinforce。
- reinforce 行为：`mentionCount + 1`、`lastMentionedAt = now`、`lastConfirmedAt = now`（retention 回 1）；`useCount` / `lastUsedAt` 与正文不变；仅作用 active 目标，不改 `topicRole`，不能复活 dormant / archived 或绕过同 topic 槽位；审计记录完整 before / after、来源、`runId`、判定与理由。
- 幂等：同一目标 + 同一来源（day/seq）最多 +1；同一天 / 同一 run 重放为 no-op，不产生新的变更审计；不同来源消息的再次陈述才 +1。

**topic 槽位**

- 五类强制类别缺 topic 的 add / update 被拒；其他类别不带 topic 可写；五类带 topic 受槽位约束，情景等即使有 topic 也不占槽位。
- 同 topic 两个 active current：第二条被拒并返回候选；改成 update / supersede 后旧条 superseded；仅 `scoped` + `topicNote`（且适用范围不同）允许并存；旧版一律 superseded、不以 active 并存；跨 tier 也生效；情景 / 事件等不触发这条。
- `topicRole` 只接受 `current` / `scoped`；写入提示 / 清单先列既有 topic 候选，再让模型在既有槽位里选 update / supersede 或新建。

**写入门禁与审计**

- 同 topic 现行版（五类）命中时返回候选，按 §2 槽位处置；向量相似命中本身不再自动拒绝，按「重复判定与 reinforce」三分处置；中立新增 / `scoped` 并存带理由，声明进审计；无旧版 active 并存。
- 无来源的写入被拒；来源写入审计；软删后可恢复；审计包含完整 before / after、`runId`、`actor`、来源、`occurredAt`（若有）、候选关系判定；同 id 覆盖后能从审计还原旧条；merge / reinforce 的 before / after 完整；md 不参与恢复。
- 主会话 MCP / `memory_apply_ops` / HTTP / 设置页 / 旧 `memory_consolidate_apply` 都走同一门禁（测试至少覆盖主会话 MCP 与整理分身）；迁移工具走专用补齐模式，但同样写审计。

**非对话来源与系统条目**

- `sourceRefs` 对话来源 `[{day, seq}]`（缺 seq 拒绝）；非对话来源 `[{day, kind: 'manual'|'review'|'migration'|'worklog'|'system'}]`，`kind` 必填、`seq` 可无；非法 kind / 缺 day 拒绝；现有 `sourceDays` / `sourceEventIds` 保留兼容。
- `worklog:<day>` 等系统条目（系统代码生成、带系统标记）：不要求 `topicCategory` / `topic`；不计入 active 配额；不进整理分身复审清单且只读；`halfLifeDays` 由系统配置固定值给，不由模型另判；其他系统条目同理。
- 普通写入自填 `sourceRefs.kind: 'system'` 不获得系统豁免，应按普通条目处理或拒绝并记审计。

**双时态**

- `occurredAt` 可选：不带也能写，缺省 / 空值不算错误；提供时必须是 `YYYY-MM-DD`，非法格式拒绝；`sourceDays` / `sourceRefs` 仍是记录时间，两者可不同；审计 before / after 包含 `occurredAt`；迁移不强制回填。

**core**

- 整理分身可软删 core（不再有「需主人批准」错误），有审计且可恢复；提示词仍含「少动、每天最多一两条」软要求；没有按此条数拒绝的硬上限。

**状态**

- dormant 不进开机包和每轮召回、能被 `memory_search` 检索到；superseded / archived 不进默认注入 / 检索、可按状态显式查看；质量流程不 `hardDelete`。

**复审与 open_loop**

- `kind: 'open_loop'` 写入缺 `reviewAt` 被拒；`reviewAt <= 今天` 的条目出现在次日代码生成的复审清单；超期 open_loop 在 doctor 计数。
- 新事实完成旧 open_loop 时，旧条自动变 superseded 并记 `supersededBy`；半衰期到期条目进复审；确认后续期、变化后 supersede、过期转 dormant / archived 各有用例；未处理则仍在清单 / 报告里。
- 复审清单只包含 active 候选；系统条目（`worklog:<day>` 等）不进清单；迁移来的 dormant 不批量进首批复审（专项清理另起一轮）；首批复审按到期时间排序、分批交付。

**配额**

- 用低配上限的测试环境：active 条数或字数净增被拒；同批归档 / 合并后放行；dormant / superseded / archived / 软删不占额；core / knowledge 不受此限额。
- 系统条目（`worklog:<day>` 等）不计入 active 条数 / 字数配额；主会话的普通写入仍计入。

**清单驱动的整理分身**

- 清单包含今日新消息、既有 topic 候选、相关旧条、到期复审、超期 open_loop、五类稳定事实的相似 / 冲突候选与情景的同事件合并建议；强路径候选必须带判定，弱路径相似不拒绝新增；引用不存在或不在清单的 op 被拒；合法 op（含 reinforce / merge）落库；清单外 / 非法 op 进入主人待裁清单且可见，不静默丢弃。
- `onefish-memory` 预设工具恰为 `persona_get`、`memory_day_read`、`memory_search`、`memory_list` + `memory_apply_ops`；`memory_add/update/supersede/delete` 不在 memory 预设；主会话的 `memory_*` 工具保留并同样走门禁。
- `memory_apply_ops` 每批逐条返回 accepted / rejected + 原因 + 候选；accepted 立即落库、rejected 不落库；分身在同一整理 turn 内可据反馈修正后再次提交；最终未修正的业务拒绝也进待裁清单；单条被拒不使整天失败；整理分身失败 / 超时仍按既有语义 pending。
- 清单 / 写入提示先列既有 topic 候选；情景碎片合并成高阶条目时，旧条 superseded 留档；不占 topic 槽位，也不触发强槽位门禁。
- 工作集合仍不进整理器；`worklog:<day>` 等系统条目仍只读，不进可写清单和复审清单。既有 `day-worklog-memory` / `memory-organizer` 相关断言保持。

**质量度量**

- doctor 与日终报告输出近重复数、新 topic 数量、同 topic 候选被拒数、五类同 topic 冲突数、超期 open_loop、各 tier 用量、复审到期数、dormant 条数；这些数字只告警，不触发删改。

**迁移（实际迁移已于 2026-12-18 执行；以下保留迁移套件 / 核对口径）**

- 以迁移时基线（776 条，12-18 23:21；或实施时 doctor 快照）跑 dry-run 能列出每条的 `halfLifeDays` / topic / status / `reviewAt` / `sourceRefs` 缺口，重复执行同一输入结果一致；`occurredAt` 不要求回填，缺失不算缺口；缺来源条目以 `kind: 'migration'` 保留，不冻结、不隐藏。
- 回填批次把冲突组、core / 承诺边界、低置信清单单列给主人审，其余默认按建议通过，不逐条签字；每条建议带理由与置信度；回填完成前不启用新衰减与复审。
- 回填保留原 `lastConfirmedAt` / `validFrom` / `updatedAt`，不重置为迁移当天；以原确认时间计算年龄，半衰期建议结合条目年龄；首批复审按到期时间排序、分批交付。
- 迁移来的 dormant（原 `meta.dormant`）保持 `dormant`，不批量进首批复审；doctor 报告数量；检索可用；抽样 / 按需恢复，专项清理另起一轮。
- 系统条目（`worklog:<day>` 等）`halfLifeDays` 按系统配置固定值，不由模型判定；不要求 topic；不计入 active 配额；不进复审清单；普通写入自填系统标记不获得豁免。
- 迁移后条目不减少、软删 / 历史不丢；每条变更有审计和 `runId`；所有 active 非系统条目有 `halfLifeDays` 与必要 topic，系统条目有系统配置的 `halfLifeDays` 且不要求 topic；所有 active open_loop 有 `reviewAt`；形象组只保留 1 条 active 现行版，其余 superseded（仅不同适用范围可 `scoped`），旧 12-10 造型不再以 active current 存在；旧版均 superseded、无旧版 active 并存；存量 `mentionCount` / `lastMentionedAt` 从 0 起算，不补写 reinforce。
- 备份可恢复；迁移后 doctor 的前后计数可对账；不新增 `hardDelete`。

**回归**

- `cd package/onefish-core && npm test` 全绿；新增门禁 / 审计 / 状态 / 复审 / 配额 / 清单 / 相似三分 / reinforce 幂等 / 双时态 / 非对话来源 / 系统条目 / `memory_apply_ops` 工具面与反馈测试。
