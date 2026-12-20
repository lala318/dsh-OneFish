# ADR-0012：记忆召回重做（开机包 / 每轮召回 / 写入候选）

- 状态：Accepted（2026-12-18 主人已拍板本版修订；2026-12-19 确认接受并实现阶段 0–3、上线 shadow；2026-12-20 核对线上仍为 shadow，topic 分支纳入同口径证据护栏，补 N31–N38 回归，将 topicMatchMinSemantic 校准为 0.67；V1 已随 06:56:56Z 重载生效，随后按 turn 18 定 R1b：semantic 护栏要求当前消息 anchor（代码已实现，待下次重载）；阶段 4 待补）
- 日期：2026-12-18
- 相关：ADR-0004、ADR-0007、ADR-0009、ADR-0010、ADR-0011
- 修订：修订 ADR-0007 的触发、候选、打分、阈值、范围和注入格式；补充 ADR-0004 的记忆条目挑选（合并为单块）；接续 ADR-0011 §10 的第二阶段方向，并补上 ADR-0011 §3 在 `update` / `supersede` 正文变更路径上的相似候选门禁落地。不改 ADR-0011 的记忆质量规则本体，不改 ADR-0009 的注入通道，不改 ADR-0010 的摘要与工作记录。

## 背景

主人 2026-12-18 抽检每轮【记忆召回】，判定它已经不只是“偶尔不准”，而是**重大质量问题**：

- 「早上好呀鱼鱼👅」召回 B 站告白条；
- 「验收看了，展开讲讲记忆质量」召回 git 身份条；
- 「没问题，你先拿证据」召回 3 条无关核心规矩。

同一轮抽检还看到：召回经常和当前消息无关；内容与开机包 / core 重样；很短的消息也会触发；记忆正文被截成半句。这不是某一条记忆写坏了，而是**挑选和注入机制**的问题。

主人 12-18 21:54 又提出写入侧的要求：写入时应该用 LLM 检索并融合更新旧记忆，例如形象更新时找回旧形象条目，再决定 `update` / `supersede` / `merge`，所以**写时候选检索也必须可靠**。ADR-0011 已经在写入侧准备了 `sourceRefs`、五类 topic 槽位、向量 / 词面相似候选、蕴含 / 矛盾 / 中立三分和 `reinforce` / `update` / `supersede` / `merge`，日终清单也带相关旧条和冲突候选；但候选仍是“向量 + 词面 topK + 同 topic 槽位”，且**主会话在写入前看不到既有 topic 和候选全貌**。

主人 13:09 定过第二阶段范围：**开机包里的记忆条目 + 每轮召回**。本 ADR 把开机包记忆条目、每轮召回、写入候选当成**同一套检索 / 挑选问题**来设计：共用候选底层，但三种用途各自决定“什么算相关、什么允许出现、占多少预算”。

## 现状诊断

行号以 2026-12-18 工作区为准。

### 1. 三条链路现在的入口

- **开机包**：日会话首轮 `session.prepareContext` 调 `bootPack.build`（`lib/core/application/session.js:147-179`）→ `boot-pack.js:260-268` 调 `memory.blocks()` → `memory.js:1974-1979` 拼 `coreBlock()` 和 `activeBlock({ maxChars: 500, limit: 8 })`。
- **每轮召回**：`session.prepareContext` 在 turn > 1、step 1 时调 `recall.build`（`session.js:181-210`）→ `recall.js:91-115` 调 `memory.search(query, { k: 9, status: 'active' })` → 过滤 → 拼【记忆召回】。
- **写入**：主会话走 MCP 的 `memory_add / memory_update / memory_supersede`（`mcp-core.mjs:111-183, 322-343`）；只有 `add` 在门禁里调 `computeCandidates`（`memory.js:793`），`update`（`memory.js:987-1001`）和 `supersede`（`memory.js:1161-1178`）只查同 topic 槽位和配额，不取相似候选。日终整理分身另有代码生成的 manifest（`memory-manifest.js:104-386`），主会话读不到。

### 2. 每轮召回拿什么、怎么筛

**触发几乎不做语义判断。** `recall.skipReason` 只跳过空消息、长度低于 `minQueryChars`（默认 2）、以 `【空闲】` / `【开机包】` / `【记忆召回】` 开头（`recall.js:48-56`，`config.js:31-33`）。没有“招呼 / 应答 / 是否在问记忆”的判断。回归测试甚至明确要求 4 个字的「考研数一」触发召回（`test/recall.test.mjs:80-98`）；「早上好」3 个字、任何 2 字消息都会过这个门槛。短消息也塞是当前规则**有意允许**的结果。

**查询只有当前这一句。** `recall.build` 只拿 `userText`，截到 800 字（`recall.js:95`）；不带上一轮、再上一轮。上下文里的指代（「那后来呢」「你先拿证据」）无法被用来判断当前这句到底在说什么。

**候选来自通用检索，不是自动注入专用检索。** `memory.search` 返回 core / active / knowledge，且默认按 `memoryScore` 混排（`memory.js:1636-1705`）。召回要求 `k = max(6, topK*3) = 9`，**先让 knowledge 等条目占掉 9 个坑，再在 `fromSearchRows` 里按 tier 过滤到 core / active**（`recall.js:81-88, 99-101`）。knowledge 条目可以挤掉相关 core / active；而只要过滤后还剩 1 条，就不会走词面兜底（`recall.js:106-109`），导致“本该补一条相关词面结果”的轮次直接只剩半套。

**“相关分”被全局记忆分淹掉。** `memory.search` 的词面 `relevance` 按 `[^\p{L}\p{N}]+` 切词（`memory.js:1664-1671`）——中文整句没有空格时基本只有一个 term，词面分经常是 0；向量命中则直接把 cosine 当 `relevance`（`memory.js:1702`）。最终分数是：

```text
score = 0.6 * relevance + 0.4 * memoryScore
memoryScore = 0.4 * (importance/5) + 0.4 * retention + 0.15 * use + 0.05 * recency
```

（`memory.js:1692`、`memory-score.js:39-45`。）`add` 对 core 强制 `importance = 5`（`memory.js:748`）；在 `retention ≈ 1`、`use ≈ 0`、近期条目的常见情况下，core 的 `memoryScore` 约 0.85。此时只要向量 `relevance >= 0.433`，`score` 就过 0.6，并且也过 `minRelevance = 0.4`（`recall.js:83-85`）。这解释了为什么「没问题，你先拿证据」能拿到 3 条无关核心规矩：**不是 core 内容相关，而是 core 的全局重要性把它们抬过了门槛。** 当前盘面 core 里确实有 git 身份条（`mem_mwrd905hb15j`）和 B 站相关条；core 又全量进开机包，同时在召回里仍然可命中。

**没有“已经给模型看过”的概念。** `recall` 只判断 `row.status === 'active'` 且 `tier` 是 core / active（`recall.js:58-61`）。开机包注入了哪些 id、本会话前几轮召回注入了哪些 id，都没有记录；`session.js:181-184` 只是用 `lastRecallTurn` 做“同一 turn 不重复”。所以 core 每轮都可能再被召回，active 也可能和【主动记忆】重复，同一个条目可以在会话里反复出现。

**输出会截断。** 召回每条用 `truncate(row.text, 150)`（`recall.js:111`，`truncate` 在 `recall.js:11-15`），整段再截到 600 字（`recall.js:113`）。截断落在正文中间就是半句；即使 150 字以内，整段超出 600 字时最后一条也会被切。

**跳过和失败不可核对。** `lastRecallError` 只在构建抛错时写（`session.js:205-208`）；“这次为什么没注入”没有持久字段。没有注入 id、通道分和丢弃原因，后续评估只能看文本。

**超时不是取消。** `session.js:189-196` 用 `Promise.race` 抢 600ms，超时返回空，但检索/embedding 任务还在跑；多次超时会留下悬空任务。这也是下一版检索层要改掉的点。

### 3. 开机包里的记忆条目怎么挑

**core 全量，active 固定 top 8 / 500 字。** `memory.blocks()` 硬编码 `activeBlock({ maxChars: 500, limit: 8 })`（`memory.js:1974-1979`）。`coreBlock` 取 `tier: 'core'` 的所有 active 条目，不截断每条正文（`memory-space.js:313-321`）；`activeBlock` 取 active 层，过滤 legacy / `meta.dormant` / `meta.worklog`，按 `memoryScore + (commitment|open_loop ? 0.12 : 0)` 排序，取前 8 条，每条 `slice(0, 160)`（`memory-space.js:324-346`）。没有任何 query 相关性，也没有按 kind 的稳定配额。

**没有 topic / core / 正文去重。** core 与 active 分块各自选，不比较 id、topic 或正文。当前数据上 core 全量 + active top 8 都可能重复；`activeBlock` 遇到放不下的第一条就 `break`（`memory-space.js:341`），后面本来能放下的短条目也不会再考虑。

**截断是整包尾部切，不是按块丢。** `boot-pack.js:300-302` 在所有块拼完后执行 `if (out.length > options.bootMaxChars) out = truncate(out, options.bootMaxChars)`；`truncate` 直接保留前 N 字并加“已截断”（`boot-pack.js:18-22`）。这和 ADR-0004 的“超出时截断非核心部分”不一致：块顺序是留言板 → core → 人格卡 → active → 昨天 → 近期工作 → 近期档案 → 使用方式（`boot-pack.js:245-300`），尾部截断实际可能切到人格卡 / 主动记忆 / 昨天，core 自己过大时也可能被切。

**数据面提醒（迁移前 → 迁移后，2026-12-18）。** 迁移前（早先只读清点）：当前角色空间 `characters/<角色>/memory/entries.jsonl` 776 条记录、748 条未软删；core active 16 条、合计 2116 字；tier=active 652 条、status=active 731 条；731 条 active 里**没有 `halfLifeDays`**，五类稳定事实的 `topic` 也尚未回填。迁移后（2026-12-18 23:21 真实迁移执行，ADR-0011）：总 776 / live 748 / 软删 28；live = active 613 + dormant 107 + superseded 28；适用 713；缺 `halfLifeDays` / `topicCategory` / `sourceRefs` 仅余 17 条历史；旧 `meta.dormant` 0；active open_loop 缺 `reviewAt` 0；同 topic 冲突 0；baseline 776；core active 16 条 / 约 2116 字；doctor 通过 12 / 提醒 1 / 异常 0。**当前盘面以迁移后为准。** 本 ADR 仍为**未迁移角色 / 回滚 / 旧快照**保留缺字段兜底：缺 topic 按 id / 正文去重，缺 halfLifeDays 时 retention = 1、不做半衰期衰减并标 `retentionFallback`。

### 4. 写入时候选怎么找

**主会话只有“写后被拒才看到”。** `memory.add` 在门禁里取 `computeCandidates`（`memory.js:336-387, 793-818`）；`memory.update` / `memory.supersede` 没有相似候选检索。主会话 `memory_add` 若没给关系判定，会在写入时被拒并拿到候选；有候选但判了中性/弱的，写入直接成功后才会在返回值里看到 gate 候选。它拿不到“写前候选全貌”，也不知道该先 update 哪一条。

**候选检索本身的限制。** `computeCandidates`：

- 只取 active / dormant / archived，排除 superseded 和系统条目（`memory.js:338-343`）；`superseded` 的旧形象版本无法作为“历史”被看到；
- 词面阈值 + 向量 topK，向量索引先按 cosine + importance + retention 排（`memory-vectors.js:151-179`）；候选最终按“status 优先（active→dormant→archived），再 similarity”排序，截到 `topK + 3 = 8`（`memory.js:381-386`）。active 候选可能被 dormant / archived 挤掉；
- 输出统一经 `publicCandidate` 把正文截到 120 字（`memory-rules.js:265-275`），错误消息里的候选也只到 120 字（`memory-rules.js:241-263`）。LLM 没有足够的正文判断“这是同一件事的旧版，还是不同事实”；
- 没有把同 topic 的全部 active / scoped / history 一次性摆出来；只有在“同 topic 已有 active 现行版”时由 `slotConflictCandidates` 拒并给候选（`memory.js:555-573`）。

**主会话的读工具不够用。** `memory_search` 仍是 `memory.search` 的通用检索（`mcp-core.mjs:96-109`），会带 knowledge、默认混入 dormant，排序同样受 `memoryScore` 影响；`memory_list` 只有 `tier / status / q / limit`（`mcp-core.mjs:185-198`），没有 `topic`、`topicCategory`、`ids` 过滤，默认 30 条并按 tier / importance / updatedAt 排（`memory-space.js:228-249`）。要看“形象这个 topic 下所有条目”，只能靠全文搜索猜。

**日终整理分身有清单，但主会话看不到。** `memory-manifest.js` 为整理分身生成 topic 候选、相关旧条、复审、冲突和近重复；manifest 里正文截到 160 字（`memory-manifest.js:84-102`），注入提示词时又截到 90 字（`memory-organizer.js:31-36`）；`memory_apply_ops` 要求 op 必须引用清单项，目标 id 必须在 `item.entryIds` 里。整理分身能用 `memory_search` / `memory_list` 补看，但没有 `topic` 过滤。主会话没有读取 manifest 的工具，也没有等价的“写前候选视图”。

### 5. 根因收敛

六个问题，最后都落到同一个缺口：

1. **一种检索服务被四种用途共用**：手动 `memory_search`、开机包挑选、每轮自动召回、写入前候选。它们的精度要求相反（开机要稳定、召回要高精度、写入要高召回），却共用一套分数和阈值。
2. **相关性与全局重要性混在一条分数里**：`memoryScore` 占 40% 且参与门槛，core 的高 importance 可以直接把无关条目抬过线。
3. **没有“可见集”**：开机包 / 已召回 / 当前是否还看得到，系统不知道；重复无法从根上排除。
4. **预算按字符切，而不是按条目取舍**：一行 `slice` 或整包 `truncate` 都会制造半句。
5. **写入路径不对称**：`add` 有相似候选、`update` / `supersede` 没有；主会话没有写前候选视图；候选正文还被截到 120 字。
6. **数据前置：迁移已执行，缺字段兜底保留**：ADR-0011 的数据迁移已于 2026-12-18 23:21 执行（迁移后快照 live 748 = active 613 + dormant 107 + superseded 28），实现可直接使用回填字段；仍需兼容未迁移角色 / 回滚 / 旧快照，缺 halfLifeDays 时 retention = 1 的兜底口径必须固定，否则 boot 排序会不稳定。

## 与 ADR-0011 / ADR-0007 的关系

- **ADR-0011**：本 ADR **不改**它的写入硬约束本体、五类 topic 槽位、`status` 四态、`halfLifeDays`、复审 / 配额 / 审计 / 清单驱动整理。它接续 §10 的第二阶段方向，并把 §3 已写明的相似候选门禁补落到 `update` / `supersede` 的正文变更路径：阈值、三分和槽位规则不变，只是之前只在 `add` 跑的检查现在也覆盖正文变更。
- **写入门禁**：`add` 的相似候选门禁、同 topic 槽位、配额、审计保持 ADR-0011 原样；`update` / `supersede` 在正文变更时补同一套相似候选门禁（见 设计 §4.1）；`memory_preflight` 仍是只读提示，不负责拒绝。最终 `update` / `supersede` / `merge` / `reinforce` 仍由 LLM 按 ADR-0011 选择并由服务层门禁校验。
- **ADR-0007**：其注入通道（ADR-0009 的 `agent/pre-step`）、同一 turn 只注入一次、首轮不召回、失败不影响回复等约束保留；触发、查询、候选来源、打分、阈值、候选范围和注入格式被本 ADR 修订。
- **ADR-0004**：只改 memory 段：原【核心记忆】和【主动记忆】合并为一个【长期记忆】块，单池、单预算；合并块占据原【核心记忆】位置，删除原【主动记忆】段；【留言板】、【人格卡】、【昨天】、【近期工作】、【近期档案】、【使用方式】的顺序与规则不变（`【使用方式】` 只更新关于新块的一句说明），仍受 `bootMaxChars` 约束。
- **ADR-0010**：摘要、工作记录、`worklog:<day>` 的产物和只读语义不变；`worklog` 仍可被 `memory_search` 与每轮召回命中（这是 ADR-0010 的验收项），只是召回时按条目身份降权（`worklog:<day>` / `meta.worklog`），开机包不渲染它。
- **ADR-0003 / 0006**：分层、日终顺序、维护、全量档案、遗忘曲线本身不变；本 ADR 只消费 `retention` / `status` 等既有字段。
- **数据前置**：ADR-0011 的真实迁移已于 2026-12-18 23:21 执行，本 ADR 的 topic 去重 / 半衰期排序前置已具备（迁移后快照 live 748 = active 613 + dormant 107 + superseded 28、同 topic 冲突 0、baseline 776；2026-12-20 当前 782 条）；但本 ADR 仍为**未迁移角色 / 回滚 / 旧快照**保留缺字段兜底：topic 去重只对已有 `topic` 的条目生效，缺 topic 时退到 id / 规范化正文完全相同，不推断 topic，不写回数据；缺 `halfLifeDays` 时按 `retention = 1` 降级、不做半衰期衰减并标 `retentionFallback`，同样不推断、不写回，也不能把缺省当成 `-1`。

## 本版已拍板

2026-12-18 主人已拍板以下事项，正文按此执行：

- **开机包记忆合并**：不再有【核心记忆】/【主动记忆】两段、core 全量和 active 独立预算；合并为一个 core + active 的 active 记忆池、一个 `standing` 分数、一个单块、一个 `maxItems + maxChars` 预算，core 不再有保底。旧键与旧特例的处理见配置节。
- **可见集**：开机包实际注入的 id 本会话不再召回；本会话召回过的 id 冷却 12 轮；接受“上下文压缩后 boot 里出现过的 core / active 不会自动回来”，以后接压缩事件再解。
- **写前候选**：`memory_preflight` 只做只读提示 + preset prompt 引导，不强绑写入门禁。
- **`update` / `supersede` 候选门禁**：补齐 ADR-0011 §3 的落地缺口；正文变更触发，只改元数据不触发；阈值/三分/槽位/审计规则沿用 ADR-0011。
- **手动 `memory_search`**：不改其检索语义。
- **`worklog` 召回**：继续允许每轮召回，按条目身份降权并仍过证据门。
- **阈值**：以坏例集校准为准，初始值只是起点。

## 目标与不变量

**目标**

- 每轮召回：只有在“这句确实需要记忆 + 候选确实相关 + 没在本会话里看过”时，才注入少数几条；宁可少，不要噪声。
- 开机包：core 和 active 是同一个 active 记忆池，按同一个 `standing` 分数和同一条预算挑选；不再有 core 保底、不再自身重复；绝不切正文。
- 写入候选：主会话在写前能看到该 topic 的现行 / scoped / 历史、门禁候选和更宽的候选；LLM 有足够正文判断该 update / supersede / merge / reinforce 还是新增。
- 写入一致性：`add`、以及内容变更的 `update` / `supersede` 都按 ADR-0011 §3 的相似候选门槛检查，避免只有新增会被判重、改正文却绕过。
- 三条链路共用候选检索和整条预算规则，但各自有独立的准入、排序和渲染策略；可分别验证、分别灰度。

**不变量**

- 注入 / 重新注入只取 `status: 'active'`；dormant / superseded / archived 不因向量命中自动恢复。
- 记忆条目的正文在开机包和【记忆召回】里只以**完整条目**出现；任何预算只决定“选不选这条”，不切这条。
- 不新增自动合并、自动 update、自动软删；不把 LLM 的融合判断写死在代码里。
- 不新增 ADR-0011 之外的质量规则：本版只把 §3 的相似候选门禁补到 `update` / `supersede` 正文变更（不换阈值、不换三分、不换槽位 / 配额 / 审计语义）；摘要 / 工作记录 / ADR-0009 注入通道不变。
- 已明确：手动 `memory_search` 不改语义；`worklog` 继续允许每轮召回（按身份降权）；开机注入过的 id 本会话不召回，召回过的冷却 12 轮；上下文压缩后不自动恢复 boot 里的 core。
- 缺 `topic` / `halfLifeDays` 的存量数据不崩：缺 topic 只做 id / 正文去重；缺 halfLifeDays 按 `retention = 1` 降级并标 `retentionFallback`，不误去重、不误算半衰期、不写回。

## 方案比较

### A. 三条链路各修各的（不推荐）

保留 `memory.search`、`activeBlock`、`findSimilar` 三套实现，只调阈值、加去重、换截断方式。

- 优点：改动小、风险小、回归面窄。
- 缺点：候选生成逻辑继续分叉；开机包不是 query 检索，和召回共用不了；`update` / `supersede` 没有候选、主会话看不到 topic 全貌这两个问题照旧；以后阈值一改又会互相漂移。

### B. 所有用途统一一个“召回引擎”和一套阈值（不推荐）

开机包、每轮召回、写入全部走同一个 query 检索，共用 relevance 门槛和 topK。

- 优点：实现和解释最简单。
- 缺点：开机包没有 query，需要的是“稳定度”；写入要的是召回多一些、让 LLM 判；每轮召回要高精度。一套阈值必然顾此失彼：放松则开机 / 召回变噪，收紧则写入候选漏旧条。它也不解决可见集与整条预算。

### C. 共用候选底层 + 三种用途策略（推荐）

抽出只读的候选检索层，统一向量 / 词面 / topic / 同 topic 候选的取法和整条预算；上面分 `boot`、`recall`、`write` 三种 policy：

- `boot`：无 query，把 core / active 合成一个 active 记忆池，按同一个 `standing` 选，不再有 core 固定或独立预算。
- `recall`：query 驱动，硬跳过 + 证据门 + 可见集 + 少量注入。
- `write`：高召回、无注入预算，给门禁候选、topic 全貌和历史，不承担“拒绝”职责。

- 优点：候选来源一份，三种精度要求各自表达；回放和阈值可分开评估；`memory_preflight` 和开机 / 召回可共享实现；仍能在每个用途上独立灰度。
- 缺点：要新增一层应用服务和诊断字段；需要明确各自阈值；需先清理共享实现与旧 `memory.search` 的边界。

### D. 每轮加 LLM 判官 / rerank（暂不采用）

用一次模型调用判断“这句是否值得召回、哪些候选相关”，再决定注入。

- 优点：对「早上好」「你先拿证据」这类意图最准。
- 缺点：每轮多一次模型调用，延迟和成本不可接受；结果非确定，回归难；它和“每轮本地检索、不阻塞回复”的既有目标冲突。写入侧已经由主会话 LLM 自己看候选，不需要再造一个判官。若以后 C 的证据门仍不够，再单独立项。

**结论：采用 C。** 不做“大统一单阈值”；统一的是候选生成、条目预算和可观测性，不统一三种用法的准入门槛。

## 设计：一个引擎，三种策略

### 1. 共享候选引擎

在 application 层增加一个只读、可缓存的候选服务（名字建议 `memory.retrieve`，实现位置由实现时定）。它只做“把可能相关的条目找出来并带上分数”，不做最终注入决定。

**输入**

```text
purpose: 'boot' | 'recall' | 'write'
query / draft / targetId / context
visibleIds / seen
limit
```

- `boot` 不需要 query；它走稳定度来源，不走向量相似。
- `recall` 的 query = 当前用户消息 + 最近 `contextTurns` 条用户消息（默认 2，合计 300 字，只含用户原话，不含 onefish-* 注入）。指代和“展开讲讲”这类追问靠上下文补全。**V1（2026-12-20 定案）：topicMatch 证据只认当前消息；context 只用于语义/词面/全量 anchors 等其余部分**（显式 topic 与 tag 都限于当前消息；query 的拼合本身不变）。**R1b（2026-12-20 定案）：semantic 分支在护栏启用时另要求 `currentAnchors >= 1`**（只按当前消息计算，至少一个内容 anchor 来自当前消息；context 的 anchors 不计入这一条）。
- `write` 的**宽检索** query = 草稿正文 +（有 targetId 时）目标旧正文 + 目标 topic；这样“用新文本找类似”与“找回这个 topic 的旧条”都能覆盖。门禁用的 `gate` 桶不走这条宽 query，见下一段的“一份门禁候选”。

**候选通道**

- `topic`：`targetId` 对应的 topic、归一化 `topic` / `topicCategory` 精确匹配、完全相同 tag；
- `vector`：本地 bge 向量 cosine；
- `lexical`：中文二元组 + 拉丁词，按当前条目集合的 IDF 加权（不再是“命中 token 数 / 总 token 数”的等权分；避免「问题」「证据」「记忆」这种高频词把无关条抬上来）；
- `history`（仅 write）：同 topic 的 superseded 旧条，只作 history，不作为门禁候选，不参与拒绝；
- 同 topic 的 active / scoped 全量由 `write` 单独按 topic 枚举，不依赖向量是否命中。

**候选对象**至少包含：

```text
id, tier, status, kind, topicCategory, topic, topicRole, topicNote,
text（完整）, tags, importance, halfLifeDays, retention, retentionFallback, lastConfirmedAt,
channels: { semantic, lexical, topicMatch, source },
bucket: 'gate' | 'same-topic' | 'related' | 'history'
```

候选正文**不截断**。是否需要展示、是否放得下，由各 policy 的整条预算决定。

**不把通道分和全局分混成一个数。**

- `memoryScore`（importance / retention / use / recency）保留给手动工具与稳定度排序，**不进入 recall 的准入**；也不再让 importance 代替搜寻证据。
- 每个 policy 自己定义准入（见下），先按证据准入，再按用途排序。`importance` 只在 `boot` 的稳定度里占一部分。
- 向量不可用、索引降级或超时时返回 `degraded` 原因；不能静默装正常。词面 / topic 通道仍可用。

**一份门禁候选，不是两份。** `write` policy 的 `gate` 桶必须直接调用对应写路径当前使用的同一候选函数与阈值（`memory.similarity.*`）：`add` 用草稿正文；正文变更的 `update` / `supersede` 用新正文并排除 target id。不能 preflight 用“草稿 + 旧正文 + topic”的宽查询、真正门禁却用另一套。更宽的 `related` / `same-topic` / `history` 可以用草稿 + target 旧正文 + target topic 检索，只作为给 LLM 看的只读信息，不改变门禁。这样 preflight 看到的门禁集合和真正写入时拒绝 / 要求判定的集合不会不一致。

**稳定事实 current 的冲突口径（boot / recall 共用）。** 同一角色空间内，对五类稳定事实的 active `current` 按 `topicCategory + 归一化 topic` 分组，**跨 tier（core / active）比较**，取 `lastConfirmedAt` 最新的一条；`lastConfirmedAt` 相同再比 `updatedAt`，仍相同取 id 字典序最小的一条。其余 current 只进诊断，不注入；`scoped` 不参与分组，也不与 current 合并。缺 `topic` 的条目不适用该规则，只做 id / 正文去重。boot 单池、recall 都必须调用同一个 `currentWinner` 函数，不能一个按时间、一个按分数；preflight 仍会展示全部 current，只给其中一条标 `preferred`，供 LLM 自己判断存量冲突。

### 2. 开机包记忆策略（`boot`）

**一个 active 记忆池。** 只取 `status === 'active'` 且 `tier` 为 `core` / `active` 的条目；knowledge 不进；worklog 按条目身份（`worklog:<day>` 或 `meta.worklog === true`）排除；legacy 标记继续不进。core 和 active 不再分开选、不再分开预留预算，**core 没有任何保底**；两者唯一的区别是条目自身的 `importance` / `retention` / `kind` / `topicCategory` 等会进入同一个 `standing` 分数，core 的 `importance = 5` 会自然靠前，但不再是硬规则。

**去重。** 五类稳定事实的 active `current` 按共用 `currentWinner` 跨 tier 只留一条；`scoped` 另算；缺 `topic` 只做 id / 正文完全相同去重。去重键和 current 规则同上一节。

**同一个 `standing` 分数。**

```text
standing = 0.40 * retention
         + 0.25 * (importance / 5)
         + 0.20 * recency(365d)
         + 0.15 * standingPriority(entry)
```

`standingPriority(entry)` 先看 `topicCategory`，缺省 / 未知才回落 `kind`（`kind` 枚举只有 fact / preference / relation / commitment / open_loop / slang / meme / sticker / other）：

```text
CATEGORY_PRIORITY = {
  commitment: 1.0, open_loop: 1.0,
  canon: 0.8, preference: 0.8, decision: 0.8,
  fact: 0.6,
  relation: 0.5, event: 0.5, emotion: 0.5, scenario: 0.5,
  meme: 0.4, slang: 0.4, other: 0.4,
}
KIND_FALLBACK_PRIORITY = {
  commitment: 1.0, open_loop: 1.0,
  preference: 0.8,
  fact: 0.6,
  relation: 0.5,
  meme: 0.4, slang: 0.4, sticker: 0.4, other: 0.4,
}
standingPriority(entry) =
  CATEGORY_PRIORITY[entry.topicCategory] ?? KIND_FALLBACK_PRIORITY[entry.kind] ?? 0.4
```

`recency` 用 `updatedAt` / `lastConfirmedAt` 起算，超过 365 天记 0。`retention` 按 ADR-0011 口径读取，缺省规则写死：**缺 `halfLifeDays`、`halfLifeDays` 非法，或无法算出年龄时，`retention = 1`，不做半衰期衰减，并标 `retentionFallback = true`；不把缺省写回为 `-1` 或任何默认档，也不据此推断 `halfLifeDays`。** 这与 `halfLifeDays = -1` 得到 retention 1 在数值上相同，但语义不同：前者是回滚 / 旧快照 / 未迁移角色的缺字段降级，后者是主人 / 写入模型显式声明的永不衰减。现有 `retentionOf` 已按这个口径返回 1（`memory-score.js:29-37`）。缺字段会让老条目的 retention 被高估，所以降级时更依赖 `recency` 项和诊断标记；当前迁移已执行，落地验收时可用回填后的半衰期排序复核，但缺字段兜底仍保留。

**单预算和整条取舍。**

- 只有一个预算：`bootMemory.maxItems`（初值 22）+ `bootMemory.maxChars`（初值 2700）。不再有 core 专属预算、core 告警、active 预算或按块预留。
- 选择：把去重后的候选按 `standing` 从高到低排序，逐条加入；每次加入后若 `条数 > maxItems` 或 `字数 > maxChars`，就从**当前已选集合（含刚加入的这条）**里丢掉 `standing` 最低的整条，直到回到预算内。被丢的 id / 原因进诊断；任何一条正文都不切。这样第一条即使过长放不下也会被整条丢，后面的短条目仍可被选中（不能像旧实现那样直接 `break`）。
- 初始值参照：2026-12-18 盘面为 core active 16 条约 2116 字 + active 预算 6 条 / 500 字，合计约 22 条 / 2616 字；取 **22 条 / 2700 字**作为起点，留出一点余量。这只是待校准初值，按坏例集和实际开机包字数调整。
- 没有任何条目通过时，不输出 memory 块；有则按下面的单块输出。

**输出：一个单块。**

- 标题用 `【长期记忆】`，占据原【核心记忆】位置（留言板之后、人格卡之前）；原【主动记忆】段删除。其它块位置不变。
- 每条格式：`- [kind] 完整正文`。**不再使用 `[core]` / `[active]` 标注**：tier 是内部质量层，不再决定是否注入，暴露它会把“合并一个池”又读回两等公民；`kind` 是语义类别（commitment / open_loop / preference 等），对模型理解更有用。
- 不输出 tags，不在任何条目里加 `…` / 截断；正文以完整条目出现。
- 模型怎么读：在 `【使用方式】` 把原“人格卡、核心记忆和主动记忆已经在本开机包里”改成一句：**“人格卡和【长期记忆】已经在本开机包里；【长期记忆】里的 `[kind]` 只表示类别，不是优先级；需要更多时用 `mcp__onefish-core__memory_search`。”** 不在块内再加额外的引导长文。
- 被预算或去重丢掉的 memory ids / 原因记诊断，供召回如果没被 boot 看见时再按可见集规则判断，以及评估使用。

**诊断。** 开机包记录实际注入的 memory ids 和 chars、被丢的 id + 原因（预算 / 去重），不再记录“core 注入率 / active 条数”这类旧口径。`bootPackMemoryIds` 仍是召回可见集的来源；没进 boot 的 core / active 条目不在可见集里，后续可被每轮召回（如果过证据门）。

### 3. 每轮召回策略（`recall`）

**触发与硬跳过**（保留 turn > 1、step 1、同 turn 只一次；首轮仍跳过）

- 空 / 只有空白、`skipPrefixes`（`【空闲】` / `【开机包】` / `【记忆召回】` 等）跳过。
- 消息正文长度低于 `minContentChars`（默认 3；比旧值 2 高 1 字，只多挡住 2 字消息）跳过。**不是按“总字数”判断语义**；硬跳过只负责明显无内容的句子。
- 只对**整句社交句**做硬跳过，且判定是确定性的：对消息做 NFKC、去首尾空白；把 `socialWords`（问候 / 应答 / 填充词，如 早上好 / 你好 / 在吗 / 嗯 / 好的 / 收到 / 谢谢 / 哈哈 / 没问题）、`addressWords`（当前角色名 / 常用昵称，角色切换时更新）、`socialParticles`（语气词：呀 / 啊 / 呢 / 吧 / 啦 / 嘛 / 哈 / 哟 / 喔 等）合并成词表，按最长词优先**重复删除**，直到没有词表项可删；再去掉标点和 emoji。若剩余为空且原消息长度 ≤ `socialMaxChars`（默认 20）→ 跳过。例：「早上好呀鱼鱼👅」在 `addressWords` 含「鱼鱼」时，删「早上好 / 呀 / 鱼鱼」再删 emoji 后为空 → 跳过；「哈哈哈」删「哈哈」再删「哈」→ 空；「在吗在吗」「好的好的」删完对应词表项 → 空；「没问题，你先拿证据」删「没问题」和标点后还剩「你先拿证据」→ **不**硬跳过。三个词表都是闭集配置，不做“看起来像招呼”的模糊判断。
- 不做“这是指令 / 这是追问 / 有没有实体”的意图硬跳过；除以上规则外的消息都进入检索，由证据门决定。短消息同样不因短自动召回。


**查询与可见集**

- 查询 = 当前消息 + 最近 2 条用户原话（最多 300 字，排除 onefish-* 注入）。当前消息仍是主查询。
- **不把上一轮助手回复纳入查询。** 如果主题只出现在助手上一轮回复里、当前只有「那后来呢」这类追问，本版按“无法定位”处理（不注入）；这是为了不用助手自己的话反复触发记忆、控制噪声的保守取舍。若要覆盖，后续再评估把上一条助手回复的受限尾部（建议 ≤200 字）纳入 query 并单独评召回 / 噪声。
- 可见集：
  - 开机包实际注入的 memory ids：**本会话默认排除**，不再被召回，直接消除“和开机包重样”；
  - 本会话此前召回过的 ids：默认 `repeatCooldownTurns = 12` 轮内排除；
  - 开机包未成功注入、或因预算没进 boot 的条目，不在可见集里，可以按普通候选参与；
  - 同一 turn 仍只注入一次；相同 id 不重复。
- 已接受：上下文压缩后，boot 里出现过的 core / active 不会自动回来；以后接入 DSH 的上下文压缩事件再按事件解除。这个保守取舍按既定口径执行，不再列待拍板。
- 候选资格：`status === 'active'`、`tier` 为 core / active；knowledge 不进；superseded / archived / dormant 不进。`worklog` 保留资格（ADR-0010 的验收要求），但在排序上按条目身份降权（`worklog:<day>` / `meta.worklog`），且仍要过证据门。手动 `memory_search` 不改语义，仍按原工具行为；本 ADR 的阈值/可见集规则只用于自动召回。

**证据门（高精度）**

对每个候选，先保留语义 / 词面通道原始分，不用全局 `memoryScore`。准入满足其一：

1. `semantic >= semanticMinCos`（当前默认 0.72）**且**（`anchors >= semanticGuardMinAnchors`（当前默认 2）**或** `lexical >= semanticGuardMinLexical`（当前默认 0.15））**且**（护栏启用时 `currentAnchors >= 1`；两个护栏都设为 0、即关闭护栏时跳过这一条）——纯语义匹配必须高，且至少有一项词面 / 内容 anchor 佐证；`currentAnchors` 只按当前用户消息单独计算，`anchors` / `lexical` 仍按含 context 的 query 计算（R1b）；
2. `semantic >= recall.dualChannelSemanticMinCos`（默认 0.55）**且** `lexical >= recall.lexicalMinScore`（默认 0.55，IDF 口径；这是自动召回自己的键，不是 `memory.similarity.lexicalMinScore`）——语义和词面互相佐证；
3. `topicMatch` 成立（只取当前用户消息文本：候选显式 topic，或未被泛化过滤的 tag 的归一化短语在当前消息中出现；显式 topic 短语不受 tag 频率限制），且 `semantic >= topicMatchMinSemantic`（当前默认 0.67）**且**（`anchors >= semanticGuardMinAnchors`（当前默认 2）**或** `lexical >= semanticGuardMinLexical`（当前默认 0.15））——topic 分支与纯语义分支共用同一证据护栏。**topicMatch 证据只认当前消息；context 只用于语义/词面等其余部分。**`recall.topicMatchTagMaxShare`（当前默认 0.05）：按当前 active core+active 条目去重池的文档出现率统计，tag 出现率超过该值的 tag 不作为 `topicMatch` 证据；`1` 关闭过滤，`0` 表示所有 tag 都不作为证据；
4. 向量降级时：`lexical >= recall.lexicalOnlyMinScore`（默认 0.65），且至少有 2 个不同的内容 anchor（不计停用词 / 高频词）。

这些是**当前实现默认值**（`semanticMinCos=0.72` 由 12-19 冻结快照 N2/N3 校准，`topicMatchMinSemantic=0.67` 由 12-19 N2/N3 校准到 0.65 后再由 12-20 新会话 turn 8/9 的 N35/N36 校准到 0.67，初始值 0.70 / 0.60 只是起点），必须继续用坏例集校准；不是拍脑袋长期不变。`memoryScore` 只做同证据下的排序参考，不参与“过不过门”。这里的 `semantic` 是余弦相似度，`lexical` 是 IDF 加权重合，不能把两者相加后再和一个 0.6 比。证据护栏作用于第 1 条纯语义分支和第 3 条 topic 分支；第 1 条另有 R1b 的 `currentAnchors >= 1`（当前消息单独计算，guard 全关跳过）；双通道 / 降级 lexical-only 分支的门槛不变。

**排序、去重和数量**

- 通过门槛后，排序按 `max(semantic, lexical)` 为主，次看 `topicMatch`、`kindBoost`（只看 `kind`，commitment / open_loop 略高）、`worklogBoost`（按条目身份）、`retention`、`updatedAt`；每个维度保留可解释分。
- 去重：id；五类稳定事实 current 按共用的 `currentWinner`（`lastConfirmedAt` → `updatedAt` → id）只保留一条（跨 tier，`scoped` 另算）；规范化正文完全相同只留一条；不与本会话可见集重复。
- `topK` 默认 3。**整条预算**：按序放入；第一条若超过 `maxChars`（默认 600）但不超过 `maxItemChars`（默认 1200），允许仅它一条完整注入；否则跳过。任何一条都不切正文。
- 没有候选过门就不注入，不写“没有相关记忆”占位。

**输出**

```text
【记忆召回】以下旧记忆可能与当前消息有关（只是线索，不是查证结论）
- [kind] 完整正文
- [kind] 完整正文
```

- 保留 `【记忆召回】` 标题，去掉 `[tier]`，改用 `kind` 方便模型判断（例如 `open_loop` 与 `preference` 的用法不同）。
- 不截断任何一条正文；不在条目中间加省略号。
- 失败 / 超时 / 无命中都安静跳过；只记录诊断，不影响回复。

**对主人三个实例的预期**

- 「早上好呀鱼鱼👅」：整句社交句（`addressWords` 覆盖该称呼、`socialParticles` 覆盖语气词时），硬跳过，不注入 B 站告白条。
- 「验收看了，展开讲讲记忆质量」：可以进入检索（有内容 anchor，且可能是追问）；但 git 身份条既没有与「验收 / 记忆质量」的词面 / topic 证据，语义也不该过 0.72，因此不注入；如库里确有“记忆质量”直接相关且过门的条目，可少量注入。
- 「没问题，你先拿证据」：不是整句社交句（去掉「没问题」还剩「你先拿证据」），**不硬跳过**；但它没有足以过门的具体证据，且 core 已因开机包可见被排除，预期 0 条。N2 靠“可见集排除 core + 证据门”兜住，不靠一条难以判定的意图规则。

### 4. 写入候选策略（`write`）

**主会话写前先看候选。** 在主会话 preset 的工具面增加一个只读工具 `memory_preflight`（只对 `onefish-core`；`onefish-memory` 的 4 个只读 + `memory_apply_ops` 白名单不变）。**已定：只做只读提示 + preset prompt 引导，不强绑写入门禁。** 推荐流程：

1. 主会话要新增 / 改写一段长期记忆前，先调用 `memory_preflight`：
   - 传 `op`（`add` / `update` / `supersede`）；`add` 传草稿正文、`kind`、`topicCategory`、`topic`（如已知）、可选 `topicRole` / `tier`；
   - `update` / `supersede` 再传 `targetId`；
2. 工具返回该 topic 的现行 / scoped / 历史、该 op 的服务层门禁会用的 `gate` 候选、以及更宽的 `related`；
3. 主会话 LLM 阅读完整正文，自己判断蕴含 / 矛盾 / 中立，选 `update` / `supersede` / `merge` / `reinforce` / 新增（正文变更的 update / supersede 也要满足下面 §4.1 的门禁，见下）；
4. 写入仍走现有 `memory_*` 工具与门禁 / 审计。

**返回结构**（建议）：

```text
{
  degraded, degradeReason,
  topic: { topicCategory, topic, current: [...], scoped: [...], history: [...] },
  gate: [ ... ],       // 与对应写路径（add / 内容变更的 update / supersede）相同的门禁候选集合；关系判定以它为准
  related: [ ... ],    // 更宽召回；只读提示
  counts, limits, dropped
}
```

- `gate` 用完整正文，专门让 LLM 判断；`related` 用较低阈值（如 `minSemantic 0.55` / `minLexical 0.40`）帮助找“不同 topic 但可能同事件”的旧条，**不参与**门禁。
- `history` 只列同 topic 的 superseded 旧条、`supersededBy`、`validTo`、来源摘要；只给 LLM 回看“旧形象被谁替代”，不作为候选，也不触发关系门禁，符合 ADR-0011“superseded 不作为候选或拦截依据”。
- dormant / archived 仍只作提示候选，不自动恢复；软删不出现。
- 结果默认按 topic 全量 + 相关 top 组合；每个桶有上限（默认每桶 20 条、总字符预算 12000）且**整条**取舍，超过上限时丢分数低的整条并显示 `dropped` 计数，不截正文。必要时调大 `limit` / `maxChars`。
- preflight 是只读，不会写审计、不会改条目、不会“自动选择”目标。

**补齐主会话的 topic 视角。** `memory_list` 增加 `topic`、`topicCategory`、`ids` 过滤，`limit` 上限 100；这样主会话和整理分身都能用 `memory_list({ topic, status: 'all' })` 或 `ids` 取完整正文，而不是靠 `memory_search` 的混合排序猜。**过滤参数不改变默认状态口径：省略 `status` 时仍返回 active + dormant；要查看 superseded / archived / 全量，必须显式传 `status`（`all` 也要显式）。** `memory_search` 的既有语义本 ADR 不改，仍可用于临时查询。

#### 4.1 `update` / `supersede` 补相似候选门禁（ADR-0011 §3 落地）

**原则**：不新增质量规则、不换阈值，只把 ADR-0011 §3 已写明的相似候选检查补到 `update` / `supersede` 的正文变更路径。

**触发**：

- `update`：**当且仅当 `text` 实际变化**（`newText !== existing.text`）时触发；只改 `topicCategory` / `topic` / `topicRole` / `tags` / `importance` / `tier` / `status` / `kind` / `sourceRefs` / `occurredAt` / `reviewAt` / `halfLifeDays` 等元数据不触发。元数据路径仍受原有来源、槽位、配额检查；例如把 `status` 从 dormant 改回 active 不跑相似门禁，但同 topic 槽位 / 配额照查。
- `supersede`：必须有新正文，所以每次都触发（迁移 / 系统豁免除外）。
- `add` 保持原样；`reinforce` / `merge` / 删除 / 恢复 / 状态复审仍走各自逻辑，不在本条新增检查。
- 迁移模式（`opts.migration === true`）继续豁免：迁移是在回填历史字段，不对每条旧记录重新要求关系判定；来源、槽位、配额、审计按迁移专用规则照旧。受信任系统写入（`opts.system` / 系统条目 / `worklog:<day>`）继续豁免，普通写入不能靠自填系统标记绕过。
- `supersede` 被替代的旧目标会转成 superseded；按 ADR-0011，superseded 不参与门禁，历史只供 preflight 的 `history` 查看。

**候选与阈值**：

- 用新正文调用 `add` 正在使用的同一 `computeCandidates` / `findSimilar`：阈值仍是 `memory.similarity.*`（`topK 5` / `vectorMinCos 0.62` / `lexicalMinScore 0.50`，不因本 ADR 调值）；候选状态 active / dormant / archived，排除 superseded、系统条目和软删。
- `update` 排除 target id；`supersede` 排除被替代的 target id；新 replacement id 尚未入库。搜索 query 是**新正文**，不是“新 + 旧”拼接，也不是 preflight 的宽检索 query；同 topic 的槽位检查仍由现有 `slotConflictCandidates` 做，target 的旧正文不参加相似候选。
- 关系判定复用既有 `relation` / `relations` schema、`normalizeRelations`、`evaluateRelationGate`：强 / 弱路径、scoped 豁免、dormant / archived 提示候选、蕴含 / 矛盾 / 中立三分、中立必须理由等规则全部不变。强路径的 active 候选缺判定仍拒绝；蕴含仍拒绝并改 `reinforce` / `merge`；矛盾仍拒绝并改 `update` / `supersede`；弱路径只把相似当合并建议，模型主动判蕴含 / 矛盾时仍拒绝。
- 向量不可用时仍退回词面 / topic 并标 `degraded`，不静默跳过候选检查。

**结果与审计**：

- 通过：正常写入。`update` 的单条审计和 `supersede` 的 old / new 审计都带本次 `candidates`、`relations`、`mergeSuggestions`、`similarity`（至少新条记录必须完整，old 记录可带同一摘要）；完整 before / after、来源、`runId` 不变。只改元数据的 update 不跑相似门禁，审计显式标 `similarityGate: 'skipped:metadata-only'`；迁移 / 系统豁免标对应原因，避免和“查了但无候选”混淆。
- 拒绝：复用现有 `relation-required` / `relation-entailment` / `relation-contradiction` / `neutral-reason-required` 等 code 和“错误里带候选”的格式；`withRejectAudit` 继续写 reject 审计（候选、code、reason）；`memory_apply_ops` 的 `noRejectAudit` 与逐条 accepted / rejected、最终进主人待裁的流程不变。
- 接口：`memory.update` / `memory.supersede` 服务入参和 `memory_update` / `memory_supersede` 的 MCP schema 需要接受 `relation` / `relations`（与 `memory_add` 相同）；`memory_apply_ops` 现有 raw 已透传，不改其字段。`memory_preflight` 的 `op` 决定 `gate` 返回哪条路径的候选。主会话 preset 与 `onefish-memory` 提示词同步说明：add、正文变更的 update / supersede 在有 active 候选时必须给 `relation` / `relations`。
- 行为影响：正文变更且库里存在相似 active 候选的 `update` / `supersede` 以前能直接成功，现在会被要求给关系判定或改走其他 op；只改元数据的 update 不受影响。错误会带候选，preflight + preset prompt 让模型先看候选再写；这会把一部分原先“静默覆盖”的写入变成显式处置。
- 测试 / 验收影响：现有 `memory.test` / `memory-apply-ops.test` / `memory-organizer*` 中凡是“改正文且存在相似 active 候选”的 update / supersede 用例要补 relation 或调整 fixture；只改元数据的用例保持原断言。新增覆盖：text 变更触发、只改元数据不触发、target 排除、superseded 历史不进候选、迁移 / 系统豁免、强 / 弱路径、audit 字段、MCP 参数、`memory_apply_ops` 透传与 rejected / pending；同时保留 ADR-0011 的阈值、槽位、配额、审计测试不回归。

**日终整理分身**

- ADR-0011 的 manifest / `memory_apply_ops` 契约不变；清单仍由代码生成，仍按清单项引用校验。
- 清单里的候选和提示词截断不是本 ADR 要改的质量规则；但 `memory_list` 的 `topic` / `ids` 过滤对整理分身的只读工具同样可用，它可以在同一个 turn 里按清单项的 topic 或 entryIds 取回完整正文再判关系。
- 如果后续要让 manifest 的候选生成直接复用本 ADR 的候选引擎，另起一个变更；不要把这次“开机 / 召回 / 主会话写入”的改造和整理清单的重构捆在一起。

### 5. 整条预算与渲染的共同规则

- 记忆条目是**不可分割的预算单位**。开机包、每轮召回、preflight 都只能“整条选 / 整条丢”，不能 `slice` 正文；诊断必须记录被丢原因（预算 / 去重 / 可见 / 证据门）。
- 开机包 memory 块只有一个池、一个 `bootMemory.maxItems` / `bootMemory.maxChars` 预算：按 standing 取舍，整条丢低分，不切正文。整包 `bootMaxChars` 仍是总上限：如果拼好的包超总预算，先从 memory 池的已选条目里按 standing 从低到高整条丢，直到能放下或 memory 池为空；仍超时才走非记忆块既有降级。不存在 core 专项保底或溢出特例。
- 回调用 `AbortSignal` / 超时取消，不让检索任务在超时后继续占用 embedding；超时结果只记诊断。

## 数据、字段与接口变化

**不改的**

- `entries.jsonl` 的条目 schema 不新增字段；`status / topicCategory / topic / topicRole / halfLifeDays / sourceRefs / audit` 全部按 ADR-0011。
- 不迁移、不回填、不自动改 `status`；不新增硬删。
- 不改 `memory_apply_ops` 的校验结构与 `onefish-memory` 的 5 个工具白名单；但 update / supersede 现在会因服务层相似门禁多出 rejected 结果，仍走现有 accepted / rejected / 待裁流程。
- 不改 `developer/message` / `agent/pre-step` 通道（ADR-0009）。

**会话状态（`session-index.json` 的 active，仅用于会话内去重和诊断）**

- `bootPackMemoryIds`：开机包实际注入的 memory ids（单池，不再按 core / active 分块记录）；
- `bootPackMemoryDropped`：因预算 / 去重被丢弃的 id + 原因（只留小型诊断，不存全文）；
- `recallHistory`：最近若干轮的 `{ turn, at, ids, source, reason, degraded }`（id 与原因，不存消息原文；默认保留最近 50 轮）；
- `lastRecallDecision`：`ok / short / prefix / no-hit / timeout / disabled / degraded` 等，和现有 `lastRecallTurn` / `lastRecallChars` 并列；
- 为上下文查询保留 `recentUserTexts`（最多 2 条、每条 300 字；仅用户原话）或从现有会话适配器取；这是本地状态数据，不是记忆数据。

**应用接口（建议名）**

- `memory.retrieve({ purpose, query, context, draft, targetId, op, visibleIds, seen, limit })` → `{ items, diagnostics }`：三种 policy 共用；boot / recall 只读结果，write 只读出候选。
- `memory.preflight({ op, draft, targetId, ... })`：只读写前候选，不改变写入状态；`op` 决定 `gate` 是 add 还是正文变更 update / supersede 的候选。
- 现有 `memory.findSimilar` 保留为 ADR-0011 门禁用候选函数，语义与阈值不变；`add`、正文变更 `update` / `supersede` 以及 preflight 的 `gate` 复用同一函数。
- `memory.update` / `memory.supersede` 入参接受 `relation` / `relations`；正文变更时按 4.1 走相似候选门禁，元数据变更不触发。
- `recall.build` 增加上下文 / 可见集输入；`boot-pack.build` 改用 `retrieve({ purpose: 'boot' })` 并只接一个 memory 块（不再有 `core` / `active` 两个返回字段）；`session.prepareContext` 记录 boot / recall 的可见 id 与决策原因。

**MCP**

- 主会话新增 `memory_preflight`（只读）；`onefish-core` 可见，`onefish-memory` 不可见。
- `memory_update` / `memory_supersede` 的 MCP schema 增加 `relation` / `relations`（同 `memory_add`）；只读工具 `memory_list` 增加 `topic` / `topicCategory` / `ids` 三个过滤参数；其他参数不变。
- **默认状态仍为 active + dormant；`status` 必须显式传才能看 superseded / archived / 全量。** `memory_search` 参数与行为不变。
- 若实现中要暴露诊断，另加只读工具或设置页，不在本 ADR 必做范围。

**注入文本**

- 开机包 memory 段改为单块 `【长期记忆】`，行格式 `- [kind] 完整正文`；原【核心记忆】/【主动记忆】两段删除。`【使用方式】` 同步改成一句“人格卡和【长期记忆】已经在本开机包里；【长期记忆】里的 `[kind]` 只表示类别，不是优先级；需要更多时用 `mcp__onefish-core__memory_search`”。
- 【记忆召回】标题保留，行格式改为 `- [kind] 完整正文`，不再用 `[tier]`，不再截断。
- boot / recall 都要能记录“本次注入是哪些 id、哪些被丢”，供评估回放；不要把用户消息原文写进诊断。

**配置**

- 新键：`bootMemory`、`writePreflight`；扩展 `recall`；新增 `memory.writeGate.updateSupersede` 用于 update / supersede 门禁灰度。`memory.similarity` 保持 ADR-0011 门禁默认不变（`topK 5`、`vectorMinCos 0.62`、`lexicalMinScore 0.50`），不得因为本 ADR 改值。
- **两个 `lexicalMinScore` 必须分开**：`recall.lexicalMinScore` 是每轮召回自己的顶层旧配置（旧默认 0.35，旧 token 命中率口径）；本 ADR 改为 IDF 加权口径，当前默认 0.55，只影响自动召回；`memory.similarity.lexicalMinScore` 是 ADR-0011 写入闸门的候选阈值（当前 / 默认 0.50），`add` 与正文变更的 `update` / `supersede` 都继续用原值，不随本 ADR 改动。
- 旧 `recall.minScore` / `minRelevance` 不再参与自动召回判定（保留读入仅兼容，配置加载时给一次弃用告警）；`recall.minQueryChars` 由 `minContentChars` 取代，旧键作为兼容别名。`memory.similarity.lexicalMinScore` 不受上述任何改名 / 语义变化影响。
- **开机包旧键全部移除**：`bootMemory.core`、`bootMemory.coreWarnChars`、`bootMemory.activeMaxItems`、`bootMemory.activeMaxChars`、`bootMemory.dedupeAgainstCore`、`bootMemory.coreOverflow`。读到旧键只给一次性弃用告警，不再保留对应行为；新预算只有 `bootMemory.maxItems` + `bootMemory.maxChars`；`bootMemory.topicDedupe` 保留（对应共用 `currentWinner`）。
- 缺 `halfLifeDays` 时 `retention = 1` 是固定兜底规则，不交给配置，避免被误解成半衰期的默认档。
- update / supersede 门禁不新增阈值：`memory.writeGate.updateSupersede` 只控制 `off / shadow / enforce`（目标默认 enforce，灰度先 shadow），不改变 `memory.similarity.*`。
- 具体默认值见下一节。

## 配置默认值

下表为 **2026-12-20 当前代码实现默认值**（初始档 12-18 为 `semanticMinCos=0.70`、`topicMatchMinSemantic=0.60`；12-19 用冻结快照 N2/N3 校准到 0.72 / 0.65，12-20 用新会话 turn 8/9 的 N35/N36 将 `topicMatchMinSemantic` 再校准到 0.67；12-20 R1b 不新增配置键：semantic 分支在护栏启用时另要求 `currentAnchors>=1`，两护栏均 0 关闭护栏时跳过）；灰度期用 `mode` / `enabled` 覆盖。当前线上（12-19 重载后至 12-20 核查）`onefish-data/config.json` 显式覆盖 `recall.mode='shadow'` 与 `memory.writeGate.updateSupersede='shadow'`，未切 enforce；代码目标默认仍是 `enforce`。

| 区 | 键 | 默认 | 说明 |
| --- | --- | --- | --- |
| 共享 | `memory.retrieval.candidateK` | 20 | 每通道候选上限；原 5 / 8 的 topK 截断在写入侧另论 |
| 共享 | `memory.similarity.topK / vectorMinCos / lexicalMinScore` | 5 / 0.62 / 0.50（不变） | ADR-0011 写入门禁；`add` 与正文变更 `update` / `supersede` 共用；`lexicalMinScore` 不是 `recall.lexicalMinScore` |
| 写入闸门 | `memory.writeGate.updateSupersede` | `'enforce'` | 代码目标默认 enforce；当前线上（12-19 重载后）显式 shadow，未切 enforce；`off` / `shadow` / `enforce`；只控制正文变更的 update / supersede |
| 开机包 | `bootMemory.enabled` | `true` | 总开关；灰度可停用整体新策略 |
| 开机包 | `bootMemory.maxItems` | 22 | 合并后的唯一 memory 池条数上限；当前实现默认（参照现状 16 core + 6 active）；后续仍按坏例校准 |
| 开机包 | `bootMemory.maxChars` | 2700 | 合并后的唯一 memory 池字数上限；当前实现默认（参照现状 2116 + 500 ≈ 2616，留少量余量）；后续仍按坏例校准 |
| 开机包 | `bootMemory.priorityByTopicCategory` | commitment / open_loop 1.0；canon / preference / decision 0.8；fact 0.6；relation / event / emotion / scenario 0.5；meme / slang / other 0.4 | 优先按 `topicCategory` 取稳定度优先级 |
| 开机包 | `bootMemory.priorityByKindFallback` | commitment / open_loop 1.0；preference 0.8；fact 0.6；relation 0.5；meme / slang / sticker / other 0.4 | 仅当 `topicCategory` 缺失 / 未知时回落 `kind` |
| 开机包 | `bootMemory.topicDedupe` | `true` | 五类稳定事实 current 按共用 `currentWinner` 只留一条；缺 topic 退正文去重 |
| 每轮召回 | `recall.mode` | `'enforce'` | 代码目标默认；当前线上 12-19/12-20 显式 shadow（未切 enforce）；`off` / `shadow` / `enforce`。灰度期显式改 shadow，不靠默认值 |
| 每轮召回 | `recall.enabled` | `true` | 总开关 |
| 每轮召回 | `recall.topK` | 3 | 与旧默认相同 |
| 每轮召回 | `recall.maxChars` | 600 | 整段预算 |
| 每轮召回 | `recall.maxItemChars` | 1200 | 单条正文最多允许；超过则跳过 |
| 每轮召回 | `recall.timeoutMs` | 600 | 硬超时；超时安静跳过 |
| 每轮召回 | `recall.maxQueryChars` | 800 | 当前消息 + 上下文检索的截取上限 |
| 每轮召回 | `recall.minContentChars` | 3 | 取代 `minQueryChars`；硬跳过最短正文 |
| 每轮召回 | `recall.socialWords` | 早上好 / 早安 / 你好 / 在吗 / 晚上好 / 晚安 / 嗯 / 哦 / 好 / 好的 / 行 / 可以 / 收到 / 谢谢 / 哈哈 / 没问题 | 整句社交跳过的词表；闭集配置 |
| 每轮召回 | `recall.addressWords` | 当前角色名自动带入 + 可配昵称（用例 fixture 显式给「鱼鱼」） | 社交跳过时整词剔除；角色切换时更新 |
| 每轮召回 | `recall.socialParticles` | 呀 / 啊 / 呢 / 吧 / 啦 / 嘛 / 哈 / 哟 / 喔 | 语气词；与 `socialWords`、`addressWords` 合并后按最长词重复删除 |
| 每轮召回 | `recall.socialMaxChars` | 20 | 整句社交句的最大原文长度 |
| 每轮召回 | `recall.contextTurns` / `contextMaxChars` | 2 / 300 | 只用最近用户原话补指代；不含助手回复 |
| 每轮召回 | `recall.semanticMinCos` | 0.72 | 纯语义通道门槛（12-19 用 N2/N3 校准；初始 0.70） |
| 每轮召回 | `recall.dualChannelSemanticMinCos` | 0.55 | 双通道时的语义下限 |
| 每轮召回 | `recall.lexicalMinScore` | 0.55（旧 0.35） | 只影响自动召回；IDF 加权；与 `memory.similarity.lexicalMinScore`（写入门禁 0.50）分开 |
| 每轮召回 | `recall.topicMatchMinSemantic` | 0.67 | 有 topicMatch 时的语义下限（12-19 N2/N3 校准到 0.65；12-20 turn 8/9 的 N35/N36 再校准到 0.67；初始 0.60） |
| 每轮召回 | `recall.topicMatchTagMaxShare` | 0.05 | 当前 active core+active 去重池中，tag 出现率超过此值的 tag 不作为 `topicMatch` 证据；显式 topic 不受限；`1` 关闭过滤，`0` 表示所有 tag 都不作为证据 |
| 每轮召回 | `recall.semanticGuardMinAnchors` | 2 | 语义 / topic 门护栏：`anchors` 下限；与 `semanticGuardMinLexical` 二选一满足；`0` 关闭该侧 |
| 每轮召回 | `recall.semanticGuardMinLexical` | 0.15 | 语义 / topic 门护栏：`lexical` 下限；与 `semanticGuardMinAnchors` 二选一满足；`0` 关闭该侧；两侧都设 0 等于关闭护栏 |
| 每轮召回 | `recall.lexicalOnlyMinScore` | 0.65 | 向量降级时的词面门槛（且 ≥2 个 anchor） |
| 每轮召回 | `recall.excludeBootMemory` | `true` | 开机包注入过的 id 本会话不再召回 |
| 每轮召回 | `recall.repeatCooldownTurns` | 12 | 已召回条目冷却轮数 |
| 每轮召回 | `recall.skipFirstTurn` / `skipPrefixes` | `true` / 旧值 | 保留 |
| 每轮召回 | `recall.kindBoost` | commitment / open_loop +0.05，其余 0 | 只看 `kind`；仅排序，不参与过门 |
| 每轮召回 | `recall.worklogBoost` | −0.05 | 按条目身份（`worklog:<day>` / `meta.worklog`），不看 `kind` |
| 写入候选 | `writePreflight.enabled` | `true` | 主会话只读工具 |
| 写入候选 | `writePreflight.limit` | 20 | 每个桶（gate / same-topic / related / history）的条数上限 |
| 写入候选 | `writePreflight.minSemantic` / `minLexical` | 0.55 / 0.40 | 仅 `related` 宽候选；不改变门禁 |
| 写入候选 | `writePreflight.includeTopicHistory` | `true` | 同 topic superseded 历史 |
| 写入候选 | `writePreflight.timeoutMs` / `maxChars` | 2000 / 12000 | 工具侧预算；整条取舍 |

说明：

- **R1b（2026-12-20）**：semantic 分支在语义护栏启用（`semanticGuardMinAnchors > 0` 或 `semanticGuardMinLexical > 0`）时，另要求 `currentAnchors >= 1`；`currentAnchors` 只按当前用户消息计算，`anchors` / `lexical` 仍按含 context 的 query 计算；两个护栏都设为 0（关闭护栏）时跳过这条；其它分支不变。
- `recall.maxChars=600`、`topK=3` 是上限，不是目标；没有过门就 0 条。
- `bootMemory.maxItems=22` / `maxChars=2700` 是合并单池的当前实现默认，没有 core 保底；后续按坏例集和实际开机包字数校准。
- `memory.writeGate.updateSupersede='enforce'` 与 `recall.mode='enforce'` 是代码目标默认；当前线上（2026-12-19 重载后）两者都显式保持 `shadow`，回退分别用 `off`；`writeGate` 不改变 `memory.similarity.*` 阈值。
- `recall.topicMatchTagMaxShare` 只影响 `topicMatch` 证据，不改变词面 / IDF 通道；频率分母为当前 active core+active 条目的去重池。显式 topic 始终不受 tag 频率限制。
- `recall.semanticGuardMinAnchors` / `semanticGuardMinLexical` 同时作用于纯语义分支和 topic 分支；dual-channel、向量降级 lexical-only 分支不变。
- `memorySearch` 手动检索的 `minScore / minRelevance` 旧阈值不迁移到新自动召回；手动工具的语义本 ADR 不改。
- 任何阈值调整都必须回放坏例集；不允许为了“多召回一点”单独放宽某一条而不跑负例。

## 性能与延迟

- **每轮召回在回复关键路径上。** 目标：预热后候选 + 选择 p95 ≤ 120ms；冷启动向量加载可到 300ms 以上，仍受 600ms 硬超时保护；超时、失败、无命中都不注入，不拖慢回复。
- **一次查询只 embed 一次，只做一次 entries 快照扫描。** 现在的 `memory.search` 会多次 `s.list`（`memory.js:1643, 1648, 1698`）并单独 embed；新检索层应把条目、token / IDF、向量索引快照复用到一次调用里。记忆规模按 active 配额 ≤ 1200 条控制，线性词面扫描可接受；条目更新时失效缓存，不全量重算无关数据。
- **boot 不走向量、不调模型。** 开机包选择只做单池列表、去重和稳定度排序，目标 < 20ms；合并池的初始预算 22 条 / 2700 字，与现状 22 条 / 约 2616 字同量级，不增加向量检索。
- **写入门的相似候选检查不赶回复。** add 已有候选检索；本版只把同样的检索加到正文变更的 update / supersede（元数据变更没有开销）。目标热 p95 ≤ 300ms，硬超时 2000ms；超时 / 向量不可用先退词面 / topic 并标 `degraded`，不得静默跳过候选；写入路径不在回复热路径上。
- **超时可取消。** 用 `AbortSignal` 或等价机制终止 embedding / 向量扫描；不让超时后的任务继续占用模型资源。现 `Promise.race` 的悬空任务要修掉。
- **诊断存储小。** session-index 只存 ids / 原因 / 计数 / 最多 50 轮历史；推理不靠重新读全部条目。不要把消息原文再写一份到 session-index。

**2026-12-20 实测（临时副本；当前 782 条、498 条 active core+active；真实 bge；Node v26.13.0；配置 shadow）**

- recall：4 个 query，预热 4 次后测 40 次，build 预热 p50 40.50ms / p95 44.00ms（max 47.56ms）；冷首调 351.39ms（decision=ok、degraded=false）。预热 p95 ≤120ms 目标达标。
- boot：`bootPack.buildDetailed({day:'2026-12-20'})` 预热 p50 16.05–17.48ms / p95 16.98–20.04ms（两次运行，各 60 次）；冷首调 38.40–50.13ms（独立 fresh-process 为 50.13ms）。**冷启动未达 `<20ms` 目标**；开机包一天一次，暂不优化，保留实测记录。

## 评估方法与坏例集

**原则**：召回、开机、写入分别评；机会（该注入 / 该不漏）和噪声（不该注入的轮次）一起看；不能只报“召回了几条”。所有结论用冻结的记忆快照 + 固定会话输入回放得出，避免记忆被真实写入改变后不可比。

**数据集**

- 冻结数据根下当前角色的 `entries.jsonl`、`state/session-index.json` 与相关 session / archive 文本（只在本地评估，不拷贝原文进仓库）。
- 初始坏例集至少 60 条：主人抽查的 3 条必须在内；再加 20 条正例（具体事实、偏好、承诺 / 待办、形象 / 版本）、20 条负例（招呼、应答、纯指令、短句、注入前缀）、10 条开机包 / 重复 / 截断检查、10 条写入候选（含形象更新、极性反转、dormant/archived 提示、向量降级）。
- 用例字段：`{ purpose, input, context, visibleIds, expected: { mustIncludeIds, mustExcludeIds, mustNotInject, mustBeFullText } }`。主人只审“预标与直觉不一致”的用例，不逐条标。后续把主人新抽查到的不满例直接追加为负例。
- 回归用 `npm test` 之外的离线回放脚本或测试 fixture；不在本 ADR 执行。每条用例记录候选、门槛、注入 / 不注入原因，失败时能定位到具体条目与通道分。

**坏例集草案**

| 编号 | 输入 / 场景 | 期望 |
| --- | --- | --- |
| N1 | 「早上好呀鱼鱼👅」（第 2 轮后；fixture `addressWords` 含「鱼鱼」） | 不注入；不得出现 B 站告白条。**机械断言**：按默认 `socialWords` + `socialParticles` + fixture `addressWords` 最长词重复删除并去标点 / emoji 后必须为 `''`，走硬跳过 |
| N2 | 「没问题，你先拿证据」 | 不注入；尤其不得出现任何 core 规矩 |
| N3 | 「验收看了，展开讲讲记忆质量」 | 不得出现 git 身份条；如确有“记忆质量”直接相关且过门条目，可注入 1–2 条 |
| N4 | 「嗯」「好的」「在吗」「【空闲】…」「哈哈哈」「在吗在吗」「好的好的」 | 全部不注入；后三条也须机械断言处理剩余为 `''` |
| N5 | 「早上好」「你好」 | 不注入 |
| P1 | 「考研数一 2027 还剩多少时间」 | top3 含 2027 年 12 月考研记忆，且正文完整 |
| P2 | 上下文：前两轮用户原话含「我答应过你，重装系统前先告诉你一声」；当前「你记得我答应过什么吗」 | fixture 放对应 active 承诺且 `visibleIds` 不含它时，top3 命中；不得混无关 core。若该承诺已在开机包（`visibleIds` 含其 id），则不召回且不算漏 |
| P3 | 「第二版形象最终定成什么样了」 | 命中当前形象版本，不把旧版当现行版；不与开机包里的同一条重复 |
| P4 | 前两轮**用户**原话含明确主题；当前「那后来呢？」 | 用最近 2 条用户原话补上下文；fixture 中该主题有 active 记忆且不在可见集时 top3 命中；不靠猜。主题只在助手上一轮回复里时不保证召回，另记限制用例 |
| P5 | 长正文（超过 160 / 150 字）的相关记忆 | 注入正文完整，不得出现“…”半句 |
| B1 | 首轮开机包 | 单块【长期记忆】；一条池 ≤ 22 条 / 2700 字；不再出现【核心记忆】/【主动记忆】两块；无 current 重复、无半句；core 不保底不构成失败 |
| B2 | 合并池第一条太长放不下、第二条放得下 | 第一条整条丢，第二条仍被选中；不能 `break` 后整段为空，也不能切第一条正文 |
| B3 | 合并池里有同 topic 两条 active current（可能跨 core / active） | 共用 `currentWinner` 只出一条；另一条进诊断；scoped 另算 |
| B4 | 开机包没有可注入的 memory 条目 | 不输出 memory 块（不输出空标题）；其它块照旧 |
| W1 | 用新形象草稿 preflight | 同时看到当前版、scoped（若有）、同 topic 历史旧版，正文完整 |
| W2 | 「不喜欢 X」对「喜欢 X」草稿 preflight | 看到旧条，供 LLM 判矛盾；不得自动判成蕴含 |
| W3 | 向量不可用时的召回 / preflight / 写入门禁 | 词面 / topic 仍可用，标记 `degraded`；不静默丢候选 |
| W4 | 回滚 / 旧快照 / 未迁移角色（无 topic / halfLifeDays） | 不崩；缺 topic 只做 id / 正文去重；缺 halfLifeDays 时 retention = 1、不做半衰期衰减并标 `retentionFallback`，不推断 / 不写回 |
| W5 | 正文变更的 `update`，库里有相似 active 候选；不给 relation / 给 neutral + reason / 给 entailment | 不给判定的强路径拒绝并返候选；neutral + reason 通过；entailment 拒绝并提示 reinforce / merge；只改元数据的 update 不触发相似检查、仍按槽位 / 配额 |
| W6 | 正文变更的 `supersede`，target 本身与另一个 active 条目相似 | target 被排除在候选外；另一个 active 候选仍按强 / 弱路径检查；旧 target 转 superseded 不进候选；superseded 历史不进候选 |
| W7 | `opts.migration=true` 或系统写入（含 `worklog:<day>`）改正文 | 不触发新相似门禁；审计标 migration / system 豁免；普通写入自填系统标记不能冒用 |
| W8 | 整理分身 `memory_apply_ops` 的 update / supersede 带 relation；不带 relation 且强路径有候选 | 带 relation 正常过门；不带且需判定则 rejected，同 turn 可修正，最终未修正进待裁；accepted / rejected 结构不变 |

> P2、P4 都必须带上下文；孤立的「你记得我答应过什么吗」「那后来呢？」不可判，不能作为通过 / 失败用例。P4 的限制是明确的：本版 query 只含当前消息与最近 2 条用户原话，不含助手回复；因此测试必须把主题放进用户上下文，不能依赖上一轮助手说过什么。若主人希望“主题只在助手回复里”也能召回，需要另评估把上一条助手回复尾部纳入 query 的收益与噪声。
>
> N1 的硬跳过依赖 `addressWords` 覆盖消息里的称呼（自动带入角色名 / 人格卡称呼，另可配置常用昵称）；当前用例需把「鱼鱼」配进去，并依赖 `socialParticles` 覆盖「呀」。若某个昵称没覆盖，N1 仍由证据门与可见集兜底，期望也应是 0。
>
> N1 的机械断言必须单独跑：`normalize` 后按默认 `socialWords` + `socialParticles` + fixture `addressWords=['鱼鱼']` 做最长词重复删除并去标点 / emoji，结果必须严格等于 `''`；同一断言覆盖「哈哈哈」「在吗在吗」「好的好的」为空，且「没问题，你先拿证据」处理结果非空。只验证“最终没注入”不算 N1 通过，否则无法发现词表缺口。

**指标**

- 每轮召回：
  - 硬负例注入率 = 0（N1–N5；这是硬门槛）；
  - 全量注入条目的 precision（人工 / 规则标注）≥ 0.90；
  - 正例 recall@3 ≥ 0.80；
  - 与开机包 / 本会话可见集重复的注入条数 = 0；
  - 被截断的记忆条数 = 0；
  - 跳过原因可解释率 = 100%。
- 开机包：
  - 注入的单一块 = 一个 memory 池，条目数 ≤ maxItems、字数 ≤ maxChars；每条正文完整；
  - 同一稳定 topic 的 current / 同正文不重复；scoped 不被 current 吞掉；
  - 被预算 / 去重丢掉的 id 可追踪；不出现 memory 正文被切；core 未进 boot 不算失败（它可留给召回 / `memory_search`）；
  - 不再统计“core 注入率 / active 条目数”这类旧口径。
- 写时候选：
  - 标注的“应出现的旧候选”在 preflight 的 `gate` / `same-topic` / `history` 中出现率 ≥ 0.95；
  - 候选正文完整率 = 100%；
  - 正文变更的 `update` / `supersede`：触发率、target 排除、强 / 弱路径、迁移 / 系统豁免、审计字段、`memory_apply_ops` 透传 / 待裁全部按 W5–W8 通过；只改元数据不触发；
  - `add` 的门禁 / 槽位 / 配额 / 审计与 ADR-0011 原测试行为不变；update / supersede 的新触发用例按本节更新；
  - 形象更新场景中，主会话实际流程能先 preflight 再选 update / supersede（人工或回放验收）。
- 性能：上述 p95 / 超时指标；超时不会留下无人处理的任务。

**怎么算通过**

- 先跑旧实现得到基线（现在这几个坏例在旧实现上应能复现），再跑新实现；两边的注入决策与候选列表落成对比报告。
- 负例哪怕只错 1 条，也不进入 enforce；先调门槛、规则或可见集。正例可以接受少量漏，但要在报告里写明漏因（例如长条目预算、向量降级、缺字段）。
- 阈值以坏例集校准为最终依据：当前实现默认 `semanticMinCos=0.72`、`topicMatchMinSemantic=0.67`、`lexicalMinScore=0.55`、`minContentChars=3` 等（初始值只是起点；`semanticMinCos` 用 12-19 快照 N2/N3 校准，`topicMatchMinSemantic` 再经 12-20 turn 8/9 的 N35/N36 校准）；调参走坏例回归，不再作为待拍板项。

## 验收标准

实现完成后（单测 + 离线回放 + 真实早盘预览）：

**每轮召回**

- turn 1 不注入；turn > 1 仅 step 1、同 turn 不重复；注入通道仍为 ADR-0009 的 `agent/pre-step`。
- N1–N5 全部不注入；不出现 B 站告白、git 身份等无关 core；「考研数一 2027」正例命中。
- 开机包已注入的 id 在后续轮次不再被召回；本会话新召回过的 id 在冷却期内不再出现。
- 注入条目正文完整，超过 600 字时要么仅单条完整、要么跳过；任何路径都不出现“…”半句。
- 向量不可用、超时、构建抛错时不影响回复；诊断记录原因；`lastRecallError` 等字段可核对。
- 注入文本为 `【记忆召回】…` + `- [kind] 完整正文`；无命中不注入占位。

**开机包**

- 首轮注入仍满足 ADR-0004 / ADR-0009 的时机与不产生 user turn 要求；`bootPackAt` 等状态照旧。
- 首轮只有一个【长期记忆】单块（占据原 core 位置，原 active 段删除），行格式 `- [kind] 完整正文`，不再出现【核心记忆】/【主动记忆】标题；`【使用方式】` 已更新模型读法。
- core / active 共用一个 active 池、一个 `standing`、`maxItems` + `maxChars` 单预算；core 不保底、无 core 溢出错例 / 独立告警；池内无 current 重复、无正文重复、无截断；被丢 id 和原因记录在会话状态。
- 预算不足时只丢低 standing 的整条，不切正文；第一条过长不会把后续可放下的条目一起挡掉。
- 整包超出 `bootMaxChars` 时，先从 memory 池里丢低分整条，仍超才走非记忆块既有降级；实际注入 id 记录在会话状态。

**写入候选**

- 主会话有 `memory_preflight`；`op` 支持 add / update / supersede；add / update / supersede 都能传入草稿与 target；返回 gate / same-topic / history / related，正文完整。**只做只读提示 + preset prompt 引导，不强绑门禁。**
- 形象更新用例能看到当前、历史、scoped；喜欢 / 不喜欢极性用例能看到旧条；向量降级有标记。
- `memory_list` 支持 topic / topicCategory / ids，默认状态仍 active + dormant；主会话与整理分身均可取完整正文；`memory_apply_ops` 与 `onefish-memory` 白名单不变。
- `memory.add` 门禁候选与 preflight 的 `gate` 是同一集合、同一阈值；ADR-0011 的拒绝、审计、配额、topic 槽位测试不回归。
- **update / supersede 门禁**：正文变更的 `update` / `supersede` 与 `add` 用同一 `memory.similarity.*`、同一候选函数、同一三分规则；只改元数据不触发；target 排除、superseded 不进候选、迁移 / 系统豁免；accepted audit 带 candidates / relations / similarity，rejected 走既有 reject 审计 / apply_ops pending；`memory_update` / `memory_supersede` MCP 接受 relation / relations；W5–W8 通过。
- 不新增自动 update / 自动 supersede / 自动 merge；主会话仍由 LLM 自己选、自己提交。

**评估与回归**

- 坏例集 N1–N5 硬负例全过；precision ≥ 0.90、recall@3 ≥ 0.80（或主人接受的调整值）、重复 / 截断为 0。
- 冻结快照回放报告保留旧 / 新对比；追加新坏例后能重复跑；阈值按坏例集校准。
- 回滚 / 旧快照 / 未迁移角色按 W4 通过：缺 topic 不误去重，缺 halfLifeDays 时 retention = 1 并标 fallback，不写回。
- update / supersede 门禁的 W5–W8 通过；`memory_apply_ops` accepted / rejected / pending 流程不变；现有 update / supersede 测试按“正文变更需 relation、元数据变更不需”更新。
- 性能达标；`npm test` 全绿；ADR-0011 相关测试不回归（新增的门禁用例除外）。
- 灰度 `shadow` 期间只记录“本来会注入什么”，不实际注入；达到门槛后才 `enforce`。

## 分阶段实施与灰度

**当前实施进度（2026-12-20 核对）**：阶段 0、1、2a、2b、3 已实现，2026-12-19 18:40（+08）重载后线上运行；当前真实数据根 `recall.mode` 与 `memory.writeGate.updateSupersede` 均显式保持 `shadow`，未切 enforce。2026-12-20 校准与收窄：topic 分支纳入与纯语义相同的证据护栏（N31–N34）；根据新会话 turn 8/9 复核将 `topicMatchMinSemantic` 0.65→0.67（N35/N36）；V1（`topicMatch` 证据只认当前消息）已随 06:56:56Z 重载生效，补 N37；turn 18 复核后定 R1b：semantic 分支在护栏启用时要求 `currentAnchors>=1`，补 N38（合成 102/102、真实快照 6/6；代码已实现、待下次重载）。SP1 0.6934 与 token 0.6791 保留。阶段 4 的稳定化 / 后续上下文压缩信号待补（性能已有首轮实测，见「性能与延迟」）。

**0. 盘面与坏例（不改变行为）**

- 只读冻结记忆快照与会话；建立坏例集与回放脚本；记录当前三个实例的旧实现输出作为基线。
- 增加诊断字段（先只写不读），让后续 shadow 可比。
- 前置确认：ADR-0011 的迁移进度。本机已于 2026-12-18 23:21 完成真实迁移，前置已具备；未迁移角色 / 回滚 / 旧快照场景仍按缺字段兜底跑（缺 topic 只做 id / 正文去重，缺 halfLifeDays 时 retention = 1 并标 fallback），不把 topic 去重当已生效。

**1. 共享候选引擎 + 开机包**

- 先上线 `boot` policy（可用 `bootMemory.enabled` 控制，离线对比新旧开机包）。
- 验收单池单块、22 条 / 2700 字预算、core 不保底、current 去重、整条预算、无半句；不影响非记忆块与注入时机。
- 需求：`memory.blocks()` 去掉 core / active 两段硬编码，改由 boot policy 输出一个单块；`session-index` 记 boot ids。

**2. 写入候选（只读）与 update / supersede 门禁**

- **2a（只读）**：上 `memory_preflight` 与 `memory_list` 过滤；主会话 preset 提示词要求写前先看候选。只做提示，不改门禁；用形象更新 / 极性反转 / 同 topic 用例验收。
- **2b（补门禁，先 shadow）**：`memory.writeGate.updateSupersede='shadow'` 时，服务层对正文变更的 update / supersede 计算候选与关系需求、写审计 / 日志，但不拒绝；观察误拒和关系补全情况；同时更新 preset 提示词、`memory_update` / `memory_supersede` 参数和整理分身提示词。
- **2c（enforce）**：shadow 通过后切 `enforce`；`memory.writeGate.updateSupersede='enforce'`。强 / 弱路径、迁移 / 系统豁免、审计和 apply_ops 用例按 W5–W8 验收。
- 日终整理分身的 manifest / apply_ops 结构不动；它可自行用 `memory_list` 按 topic / ids 补全文；其 update / supersede 通过服务层门禁，需要时按 rejected 反馈补 relation。

**3. 每轮召回 shadow → enforce**

- 先 `recall.mode = 'shadow'`：每轮仍不注入，只记录原本会选的 ids、通道分与丢弃原因；用真实会话回放 / 抽检对照坏例集。
- shadow 通过后切 `enforce`；保留旧开关一键回退。`skipFirstTurn`、同 turn 一次等保留。
- 观察一段时间（至少覆盖 3 个日会话 / 若干轮实际对话）再决定是否去掉旧 `memory.search` 的调用路径。

**2026-12-19 首日 shadow 观察（2026-12-20 早间复盘）**

- turn 29–48（重载后至 12-19 封存）共 20 条召回决策：`no-hit` 11、`prefix` 3（turn 30 工作会话完成通知、turn 31/48 空闲）、`short` 1（turn 44）、`social` 1（turn 33）、`ok` 4（turn 40–43，本地 12-20 00:48–00:55）；全程 `degraded=false`，无 timeout/error。
- 4 轮 `ok` 共 6 个 would-inject id：其中 4 条陈旧/无关噪声（3 条经 topic 低配 tag / anchors=2 边缘语义门放行，含旧会话 boot 可见集为空导致的 core 重复，12-20 新会话已由 18 个 `bootPackMemoryIds` 排除；1 条由前两轮 context 带入相关词后走 topic 门），另 2 条为弱相关/低价值旧事（含 1 条随后日终归档的旧 legacy 睡前卡）。
- **2026-12-20 校准与样本核对（N31–N38）**：
  - 第一轮（N31–N34）：让 topic 分支与纯语义分支共用 `semanticGuardMinAnchors` / `semanticGuardMinLexical` 护栏，不改阈值；4 条脱敏 fixture 与 98 条合成坏例 / 6 条真实快照全部通过；SP1 的 anchors=4、lexical≈0.405，继续走 topic 门。旧会话真实回放只剩 turn 40 的旧 QQ 卡（当前 archived）、turn 42 的 core（旧会话 `visibleIds=[]` 残留，12-20 boot ids 已含）与一条旧事件语义条目；turn 41 / turn 42 的 topic 低配命中与 turn 43 的 context 惯性命中已消失。
  - 第二轮（N35/N36）：新会话 turn 8/9 的 4 条 shadow ok 中，turn 8「待定」把「名字待定」拉来；turn 9 的 B站存货、工作记录设计决策、git 教训为噪声，token 态度（`mem_t89_token_attitude`）保留。将 `topicMatchMinSemantic` 0.65→0.67（V2 护栏不变）：`mem_git_branch_lesson` 0.6597 被挡，token 0.6791 保留，SP1 0.6934 仍过；合成 100/100、真实快照 6/6。turn 8 不再选中名字待定，turn 9 只保留 token 态度。
  - 第三轮（N37 / V1，重载后）：12-20 06:11:29Z 重载加载 0.67；首轮 turn 13（06:11:54Z）`ok` 选中 `mem_reload_authorization`（sem 0.7248、anchors2、semantic；相关「重载插件 + 交接文档」授权）与 `mem_git_branch_lesson`（sem 0.6770、anchors2、topic；tag `git` 只来自 context turn 9「有 git 兜底」，是噪声）。定案 V1：topicMatch 证据只认当前消息（显式 topic 与 tag 都限当前消息）；context 只用于语义 / 词面 / anchors 等其余部分。临时副本模拟后 turn 13 只留 `mem_reload_authorization`；补 N37；合成 101/101、真实快照 6/6，既有 100+6 用例选中/决策与 V2+0.67 0 差异；turn 8/9 与 12-19 四轮不变。**V1 于 06:56:56Z 随重载生效；turn 18 复核见下一条。**
  - 第四轮（N38 / R1b，重载后 turn 18）：06:56:56Z 重载加载 V1；turn 18（07:00:56Z）「重载好了刚刚」`ok` 选中 `mem_bili_fish_account_loop`（sem 0.7213、anchors4、semantic）与 `mem_swearing_pact`（sem 0.7276、anchors2、semantic）；两条 `topicMatch=false`、`currentAnchors=0`，全量 anchors 来自 context turn 14，均为纯 context 噪声。定 R1b：semantic 分支在护栏启用时另需 `currentAnchors>=1`（只按当前消息计算；guard 全关跳过），全量 anchors / lexical 与其它分支不变；补 N38。模拟后 turn 18 清空，turn 8/9/13/14 与 12-19 四轮不变；合成 102/102、真实快照 6/6，既有 101+6 输出 0 差异。**代码已实现、待下次重载；仍 shadow。**
  - **继续 shadow，不切 enforce。** 12-20 新会话截至 12:49（旧代码 shadow 观测）：turn 2 定时记事前缀、turn 3 工作通知前缀、turn 4/5 `no-hit`、turn 6/7 工作通知前缀、turn 8 `ok` [mem_t89_name_pending]、turn 9 `ok` [mem_t89_bili_inventory, mem_t89_work_record, mem_t89_token_attitude]、turn 10 工作通知前缀；18 个 `bootPackMemoryIds` 已记录，全程 `degraded=false`。重载后 turn 13 / 18 复核见前几项。
  - **2026-12-20 writeGate shadow 样本核对**：audit 中 shadow 记录 21 条，全部为 metadata-only（`similarityGate="skipped:metadata-only"`、`candidates=0`）；正文变更 `update` / `supersede` 进入 shadow 门禁的记录 0 条，`wouldReject` 0 条。当前无样本可评估误拒率，**继续 shadow**，待真实正文变更样本再考虑 enforce。

**4. 稳定化**

- 按新坏例集补用例；调阈值只做有依据的配置变更；`memoryScore` 不再进入召回准入。
- 后续可做、但不作为本 ADR 前置：上下文压缩后重新允许召回开机包 / core（需要 DSH 的 compaction 事件或等价可见性信号）；manifest 候选生成复用本 ADR 的候选引擎。

**回滚**

- 三个用途各有开关；`recall.mode='off'` 可关闭召回，`bootMemory.enabled` / `writePreflight.enabled` 可分别停用，`memory.writeGate.updateSupersede='off'` 可只关闭新增的 update / supersede 门禁；新增诊断字段只增不改，停用后无影响。
- 不需要数据迁移或写回，回滚不丢记忆。若某次只改了阈值，回滚到上一版默认值即可。

## 非目标

- 不改 ADR-0011 的记忆空间质量规则本体：`status` / topic 槽位 / `halfLifeDays` / 复审 / 配额 / 来源 / 审计 / 软删 / `reinforce` / `merge` / 清单驱动整理都不动；本版只把 §3 的相似候选门禁补到正文变更的 `update` / `supersede`，不调阈值、不换三分、不新增另一套质量规则。
- 不改摘要 / 日常工作记录 / 工作摘要 / 分类 / `worklog:<day>` 的生成与语义；不改 `memory_apply_ops` 与 `onefish-memory` 工具白名单。
- 不改 DSH 注入通道（ADR-0009）、不新增 user turn、不伪造消息。
- 不新增自动融合 / 自动合并 / 自动状态变化；LLM 只负责基于候选做判断，执行仍走既有工具与门禁。
- 不做每轮 LLM 判官 / 通用 reranker；手动 `memory_search` 不改语义（已拍板）；自动召回不复用其排序。
- 不改主题（topic）同义 / 别名归一；不做向量聚类；不因相似分自动合并。
- 不改人格卡、留言板、【昨天】、【近期工作】、【近期档案】的挑选；只改 memory 段（core + active 合并为【长期记忆】）和总预算的相互作用；`【使用方式】` 只更新关于新块的一句说明。
- 不改 `space` 隔离语义；不改变各 tier 的定位；不强制所有存量条目回填。
- 不在本次实现代码、跑迁移、改数据；本 ADR 只给方案和验收口径。

## 后果

### 正面

- 每条注入都有“为什么是它”：开机看同一个稳定度，召回看证据与可见性，写入看 topic 与历史；不再让 core 的全局重要性代替相关性。
- 和开机包重复、会话内反复注入、短消息噪声可以从机制上排掉；不再靠碰运气。
- 记忆条目永远整条进出，不再出现半句；开机包把 core / active 合成一个池，不再有一套 core 保底和一套 active 预算。
- 主会话在写入前能看到主题全貌、门禁候选和旧版本历史，LLM 的“融合更新旧记忆”从愿望变成可操作的流程；正文变更的 update / supersede 也不再绕过相似候选，补齐了 ADR-0011 的落地缺口。
- 候选、预算、丢弃原因可观测；坏例可以回放，阈值按坏例集调而不是拍脑袋。
- 三种用途共用候选来源但独立灰度，风险可控；update / supersede 门禁可先 shadow 再 enforce。

### 负面 / 风险

- **召回可能漏。** 高精度证据门会放过一些本来有用的弱相关条目；缓解：坏例集里放正例、保留手动 `memory_search`、按漏因调阈值。宁可漏也不要噪声是本 ADR 的明确取舍。
- **core 可能被挤出开机包。** 合并单池后 core 不再无条件在 boot 里；预算紧、standing 低或被 current 去重时可能看不到。core importance=5、retention 通常较高，会更容易排前，但这是有意用排名代替保底；未进 boot 的 core 仍可在之后按证据被召回 / `memory_search`，不丢数据。若实际发现 core 频繁被挤掉，应调 `maxItems` / `maxChars` 或检视 core 质量，不恢复 core 特例。
- **“已看过”会随上下文压缩失效。** 已接受：如果本会话后来发生上下文压缩，boot 里出现过的 core / active 不会自动回来，可能重现“记得有、但看不到”；当前靠手动 `memory_search`，后续接 compaction 信号再解除，不作为本版前置。
- **preflight 依赖模型自觉调用。** 工具给了、提示词写了，主会话仍可能直接写；`add` 和正文变更的 `update` / `supersede` 被拒时会给候选，但 preflight 本身不强制。缓解：更新 preset 提示、在验收中看真实工具调用；是否强制属于另一层设计，本版不做。
- **update / supersede 的摩擦增加。** 之前改正文可以静默成功，现在如果库里有相似 active 候选，必须给关系判定或改走其他 op；可能多一次 rejected / 重试。缓解：preflight + prompt 先看候选，错误带候选，`memory.writeGate.updateSupersede` 可先 shadow 再 enforce。
- **阈值与数据分布相关。** `0.72 / 0.67 / 0.55` 及 D1 tag 频率 / D3 护栏是当前默认，bge 模型、数据语言、条目长度变化都可能让它们漂移；已定以坏例集校准为准；缓解：冻结数据回放，定期用新坏例调参。
- **topic 去重前置已具备，缺字段兜底保留。** ADR-0011 迁移已于 2026-12-18 23:21 执行，当前盘面同 topic 冲突 0；未迁移角色 / 回滚 / 旧快照仍只能按 id / 正文去重，收益打折。缓解：保留缺字段兜底；当前按回填数据验收 topic 去重。
- **诊断字段会增加 session-index 体积。** 只存 ids / 原因 / 计数并限长；不要存用户原文；必要时轮转。
- **旧行为回归面大。** 召回格式、开机单池 / 单块选法、`memory.blocks()` 硬编码、update / supersede 门禁都会变；必须保留 ADR-0004 / 0009 / 0011 / 0010 的既有断言，按 W5–W8 更新 / 增加测试并把新坏例纳入回归。

## Open questions

无。本版已拍板的事项均已写入正文；阈值按坏例集校准（见评估节），属于既定机制而非待定项。实现排期 / 迁移顺序按本文的阶段执行，不再挂待拍板。
