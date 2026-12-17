# 工作记录（work log）设计草案

状态：**已由 ADR-0010 采纳并实现**（2026-12-17 更新；原文为 2026-12-05 草案）　日期：2026-12-05　作者：OneFish 工作会话

本文只讨论设计，不含实现。所有「挂在哪」的结论都给了文件:行号；查不实的地方单独列在 §9。

> 2026-12-17 注：以下保留原始草案正文；文中的文件:行号是 2026-12-05 的代码快照，不再代表当前实现。实现与后续修订见 ADR-0010 和 `docs/HANDOFF.md`。

---

## 1. 要解决的问题

**场景 A：跨日问「这个仓库最近改了什么」**
现在得同时翻三处：`state/work-sessions.json` 只有状态和标题（`work-sessions.js:108-135` 的 item 字段里没有文件/commit）；`state/work-results/<sessionId>-<turn>.txt` 只有最后一段输出，而且文件名是 sessionId，看名字不知道对应哪个仓库；私人记忆里混着偏好和闲聊，检索出来一半是「主人喜欢先给结论」。**没有一处能按仓库+日期直接查到「改了哪些文件、哪些 commit」。**

**场景 B：跨 worker 问「还有什么没做」**
遗留项散在各次汇报的正文里。`work_read` 只能按 session 分页读（`work-sessions.js:860`），`work_status` 只有一行 `lastAssistant` 摘要（`:499` 的 `clip(text, resultMaxChars)`，默认 1200 字，`config.js:53`）。要回答「上周那个重构还有哪几块没做完」，只能一个个 worker 去翻。

**场景 C：一天结束做复盘 / 写 HANDOFF**
HANDOFF 记的是主线决策，不记流水。今天改了什么、哪个 commit、哪个任务留了尾巴——这些细节在会话结束后就只剩 `work-results` 的纯文本，人肉 grep。

**场景 D：工作细节污染人格记忆**
如果直接把工作细节写进 `master` 空间的 `active`，它会进开机包（`boot-pack.js:121-129` 注入 `memory.blocks().active`）和每轮召回（`recall.js:58-60` 只按 tier 过滤）。偏好/身份那几条核心记忆会被项目细节挤掉，而召回 `maxChars` 只有 600（`config.js:30`）。

---

## 2. 数据模型

一条工作记录 = **一个 worker 的一个 turn 结束**（与 `finalizeSession` 的粒度对齐，见 §3）。

```jsonc
{
  "id": "wl_2026-12-05_session-abc_3",   // day + sessionId + turn，天然幂等键
  "at": 1764942000000,                    // 写入时刻（epoch ms）
  "day": "2026-12-05",                    // 逻辑日（rolloverHour 之后算次日，见 session.js:41-43）
  "project": {
    "name": "OneFish",                    // git 仓库名 / 目录名
    "root": "<USERPROFILE>\\.dsh\\OneFish", // git rev-parse --show-toplevel
    "cwd": "<USERPROFILE>\\.dsh\\OneFish"   // worker 的 item.cwd
  },
  "sessionId": "session-…",               // worker 会话 id
  "turn": 3,                              // event.data.turn
  "title": "Work · 补管理权测试",          // item.title
  "task": "…",                            // item.task（已截 500 字）
  "status": "done",                       // done | failed | stopped（finalizeSession:485 的映射）
  "model": { "tier": "quick", "provider": "opencode-go",
             "model": "glm-5.3-flash", "reasoningEffort": "low" },
  "ownerSessionId": "…",                  // 出处（哪个日会话派出的），只作出处
  "files": ["package/onefish-core/lib/work-sessions.js"],
  "commits": ["00c2763"],
  "summary": "补管理权测试，3 条断言…",     // 规则截断或 LLM 摘要，见 §8 决策 2
  "openItems": ["真实宿主验证：跨日 current() 取值"],
  "tags": ["work", "onefish-core", "tests"],
  "resultPath": "…/state/work-results/session-abc-3.txt",
  "source": "auto"                        // auto | manual（手动补充时记 manual）
}
```

| 字段 | 从哪来 | 谁填 |
|---|---|---|
| `id` / `day` / `at` | `finalizeSession` 的 `now()` + `core.session.current()?.day`，或本地 `dayKeyOf` | 自动 |
| `project.root` / `name` | `git -C <cwd> rev-parse --show-toplevel` + `--show-prefix`；失败退回 `item.cwd` 的 basename | 自动 |
| `sessionId` / `turn` | `finalizeSession(sessionId, event)` 的入参（`work-sessions.js:477-483`） | 自动 |
| `title` / `task` / `status` | `updated` 快照（`:492-501`）+ `:485` 的状态映射 | 自动 |
| `model` | `item.provider` / `item.model` / `item.reasoningEffort`（`work_start` 已记录，`normalizeItem:120-122`） | 自动 |
| `ownerSessionId` | `item.ownerSessionId`（出处语义，见 `HANDOFF.md` §5 第 10 条） | 自动 |
| `files` / `commits` | `git status --porcelain`（未提交）+ `git diff --name-only <headBefore>..HEAD` + `git log --format=%h <headBefore>..HEAD` | 自动（`work_start` 记 `headBefore`） |
| `summary` | `text`（`finalizeSession:487-490` 聚合的本 turn 全文）截断到 N 字 | 自动 |
| `openItems` | 从 `text` 里按小节标题正则抽（`/遗留|待办|未完成|TODO/`），抽不到就空数组 | 自动（见 §8 决策 4） |
| `tags` | `project.name` + `status` + 汇报里出现的仓库相对路径前缀 | 自动，可手动补 |
| `source` | 写入路径 | 自动 |

**为什么不存全文**：全文已经在 `work-results/<sessionId>-<turn>.txt`（`persistResult:408`），记录里只存 `resultPath` 指针 + 摘要，避免两处各存一份。

---

## 3. 落点

### 3.1 自动写入：`finalizeSession()`

选它是因为这里已经把手头需要的东西凑齐了，而且天然幂等：

- `work-sessions.js:477` `async function finalizeSession(sessionId, event)`
- `:480` `notifying` 去重集合 —— 同一个 `sessionId:turn` 不会重复处理
- `:487-490` `text`：本 turn 聚合的助手全文（`lastTexts` 或 `latestAssistant`）
- `:492-501` `updated`：item 的完整快照（含 cwd/title/task/status/model/owner）
- `:507` `resultPath`
- `:509` `deliver(updated.ownerSessionId, notice)`

**建议插入点：`:509` 之后、`:511` 的 `mutate` 之前**，调用 `recordWorkLog({ item: updated, text, turn, resultPath })`：

- 与通知投递解耦——通知失败（写 `pendingNotice`）不该影响工作记录；
- 仍在 `notifying` 的 try 块内，天然防重；
- 异步 fire-and-forget + `try/catch` 只记日志，绝不影响 worker 的收尾（与 `persistResult:408-419` 的失败策略一致）。

**不建议挂在 `handleEvent`**（`:524`）：那里只处理单条事件，没有聚合后的 `text`，也拿不到 `updated` 快照；而且 `turn/end` 可能被重复投递。

### 3.2 手动补充

新增工具 `work_log_note`（挂在 `work-sessions.js` 的 `definitions` 数组里，与 `work_send:757` 同级），参数：

```
sessionId（可选，省略则只写一条不带 turn 的记录）
text     必填，≤1200 字
openItems 可选，数组
tags     可选
```

- 权限复用 `requireMainCaller`（`work-sessions.js:195`），只对 `onefish-core` 开放；
- **不复用 `memory_add`**：那条路径写的是人格记忆（`mcp-core.mjs:62`），而工作记录要带 session/turn/project 这些结构化字段，塞进记忆文本会污染检索（见 §1 场景 D）。

### 3.3 为什么不写进 `work-sessions.json`

那个文件是**状态**（`normalizeItem:108-135`，有 `MAX_ITEMS = 60` 的裁剪，`work-sessions.js:23`），会随 `work_stop`/归档被裁掉；工作记录是**历史**，需要长期留存、可查询。两者生命周期不同。

---

## 4. 存储方案对比

### 方案 A：独立流水 `onefish-data/work/log.jsonl` + 只读检索工具

- 位置：`<数据根>/work/log.jsonl`（数据根见 `paths.js:43-50`，`stateDir` 在 `:47`）。
- 写入：`appendFileSync` 一行一条（与 `memory-space.js:149-155` 的 audit 写法同款）。
- 读取：全量 `readJsonl` + 内存过滤（`memory-space.js:51-61` 有现成的行式读法可抄）。
- **成本**：新增 1 个 adapter（~100 行）+ 1 个工具（~80 行）+ 单测。不动任何现有读路径。
- **风险**：① 没有向量检索，只能词面/字段过滤；② 需要自己管上限与轮转（建议按天分文件 `work/log/<day>.jsonl`，或单文件 + 超过 N MB 归档）；③ 和现有 `stateDir` 的备份/清理策略要对齐。
- **取舍**：隔离最干净，跨角色共享（放 `paths.stateDir` 而不是 `<角色>/`），完全不碰开机包和召回。

### 方案 B：复用记忆空间，`space: 'work'`

`memory-space.js` 的 entry 确实有 `space` 字段（`normalizeSpaceEntry:91`，默认 `master`，`DEFAULT_SPACE:23`），`list()` 也支持按 space 过滤（`:166`）。看起来只差一个参数——**但注入路径根本不看 space**：

| 读取方 | 是否按 space 过滤 | 证据 |
|---|---|---|
| `coreBlock()`（进开机包） | ❌ 只按 `tier:'core'` | `memory-space.js:240-248` |
| `activeBlock()`（进开机包） | ❌ 只排除 `space !== 'legacy'` | `memory-space.js:251-254` |
| `memory.search()` | ❌ `s.list({ tier, q, limit })` | `memory.js:45-49` |
| `memory.list()` | ❌ 不传 space | `memory.js:161-166` |
| `recallCandidates()` | ❌ 不传 space | `memory.js:175-181` |
| 每轮召回 `allowed()` | ❌ 只按 `tier === 'core' \|\| 'active'` | `recall.js:58-60` |
| `memory_search` / `memory_list` MCP 工具 | ❌ 参数只有 tier/kind/q/k | `mcp-core.mjs:48-56`、`:116-124` |
| 开机包注入 | — | `boot-pack.js:121-129` |

**结论：把 `space:'work'` 的条目写成 `tier:'active'`，今天就会被开机包和每轮召回带上**，等于把工作流水灌进人格记忆，正是 §1 场景 D 要避免的。

- **成本**：想真正隔离，至少要改 5 处（`memory.js` 的 search/list/recallCandidates、`coreBlock`/`activeBlock`、`mcp-core.mjs` 两个工具、可能还有 `recall.js`），每处都有回归面。
- **绕开的办法**：写成 `tier:'knowledge'` —— 不进 core/active 块、不进召回（`recall.js:58-60`），只能显式 `memory_search({tier:'knowledge'})` 或 `memory_list` 查到。**零代码改动即可用**，但：① 和黑话/梗混在一个 tier，`memory_search` 不传 tier 时会一起返回；② 语义错位（knowledge 的定位是「梗、黑话、表情语义」，`memory-space.js:10`）；③ 记忆是**按角色**存的（`memory-store.js:25-44`，路径 `<charactersDir>/<角色>/memory/`），换角色就看不到历史工作记录。
- **收益**：白拿向量检索、`markUsed` 使用计数、软删除、审计。
- **取舍**：省事但语义不对、跨角色会丢；要隔离就得动 5 处核心读路径。

### 方案 C（推荐）：jsonl 为源 + 每天一条提炼进记忆

- **细节全部进 `work/log.jsonl`**（同方案 A，可 grep/jq、跨角色共享、不碰注入）；
- **每天结束时，把当天的工作记录压成 1 条**（`kind:'open_loop'` 或 `fact`，`space:'master'`，`tier:'active'`，≤200 字），走现有 `memory.add`（`memory.js:106-116`，注意它会把 `input` 原样透传给 `space().add`，所以 `space` 能传进去）。

好处：

- 开机包天然带一行「昨天做了什么」（`boot-pack.js:121-129` 已经在注入 active 块，不用改注入代码）；
- 召回只会碰到这一条高度浓缩的摘要，不会被 20 条「改了 xxx.js」挤掉偏好；
- 明细仍可按需用 `work_log` 查。

代价：两条链路要对齐（日终只写一条，靠 `id` 幂等：`worklog:<day>`）；多一次日终写入。

### 对比小结

| | 隔离性 | 检索能力 | 改动量 | 跨角色 | 主要风险 |
|---|---|---|---|---|---|
| A | 完全隔离 | 字段 + 词面 | 中（新 adapter + 工具） | ✅ | 自己管轮转 |
| B | **默认不隔离** | 向量 + 词面 | 小（但真隔离要改 5 处） | ❌ 按角色 | 灌进人格记忆 |
| B′（tier:knowledge） | 隔离 | 向量 + 词面 | **零** | ❌ 按角色 | 与黑话混层、语义错位 |
| **C** | 明细隔离 | 明细：字段+词面；摘要：向量 | 中（A + 一条日终写入） | ✅ | 两条链路对齐 |

---

## 5. 检索与注入

### 5.1 检索

新增只读工具 **`work_log`**（不叫 `work_read`，避免和工作会话正文读混）：

```
work_log(
  since?: 'YYYY-MM-DD', until?: 'YYYY-MM-DD', day?: 'YYYY-MM-DD',
  repo?: 'OneFish',           // 匹配 project.name 或 project.root
  q?: '关键词',                // 匹配 title/task/summary/openItems/tags
  status?: 'done'|'failed'|'stopped',
  tag?: 'tests',
  limit?: 20,                 // 默认 20，上限 100
  full?: false                // true 时附 summary 全文 + openItems
)
```

返回按 `at` 倒序的一行一条：`2026-12-05 | OneFish | Work · 补管理权测试 | done | quick | files:1 commits:1 | 摘要…`

- 权限：`requireMainCaller`（`work-sessions.js:195`），只对 `onefish-core` 可见/可调；
- 不给 `memory_search` 加 `space` 参数：那会把改动扩散到 `memory.js` 的三个读方法（§4 表），为一个查询能力不值得。

### 5.2 注入建议

| 去处 | 建议 | 理由 |
|---|---|---|
| 每轮召回（`recall.js`） | **不进** | 召回是 `topK=3` + `maxChars=600`（`config.js:25-30`），工作细节会把偏好/身份挤掉；而且工作记录是「想查才查」的信息，不需要被动塞进来。 |
| 开机包（`boot-pack.js:121-129`） | **只加一行索引**，例如 `【昨日工作】3 个 worker（2 done / 1 failed），最后：Work · 补管理权测试` | 开机包有 `bootMaxChars` 6000 的上限（`config.js:16`），一行可控；让 OneFish 知道「有工作记录可查」，细节走 `work_log`。 |
| 人格记忆 | 只放 §4-C 那一条日终摘要 | 见上。 |

---

## 6. 和现有东西的分工

| 载体 | 管什么 | 粒度 | 谁读 |
|---|---|---|---|
| `archive/days/*.jsonl` + `digests/*.md` | 原始会话全文 + 日摘要（`paths.js:64-66`、`archive.js:46-91`） | 一天一段对话 | `memory_archive_search`（`mcp-core.mjs:130`）、日终整理 |
| `state/work-sessions.json` | 工作会话**当前状态**（在跑/完成/停止、最后一段输出） | 一个 worker | `work_status`、`work_stop`；`MAX_ITEMS=60` 会裁旧 |
| `state/work-results/<sid>-<turn>.txt` | 某个 worker 某个 turn 的**完整输出** | 一个 turn 一份 | `work_read` 的「完整输出」路径、人肉查 |
| `docs/HANDOFF.md` | **人读的主线决策**（为什么这么做、坑在哪） | 一次改动 | 人和下一个会话 |
| 私人记忆（`master` 空间） | 偏好、身份、承诺、黑话 | 一条事实 | 开机包 + 每轮召回 |
| **工作记录（本文）** | **可检索的工作事实**：哪天、哪个仓库、哪个 worker、改了什么、什么状态、留了什么 | 一个 turn 一条 | `work_log` 工具 + 日终摘要 |

避免重复的三条规矩：

1. **工作记录不写偏好/人设**——那是记忆的事；
2. **HANDOFF 不写流水**——它只写「为什么」，流水由 `work_log` 承载，HANDOFF 需要时引用日期；
3. **`work-results` 是全文兜底**——工作记录只存指针 + 摘要，不复制正文。

---

## 7. 实施步骤与测试清单

### 步骤 1：数据层（可独立验收）

- 新增 `lib/core/adapters/fs/work-log.js`：`append(record)`、`read({since,until,repo,q,status,tag,limit})`、`normalizeRecord()`（纯函数，字段白名单 + 截断）。
- 纯函数先行，便于单测：`normalizeRecord` / `matchesFilter` / `summarize(text, max)` / `extractOpenItems(text)`。
- **验收**：单测覆盖字段补全、非法输入丢弃、过滤组合、`id` 幂等（同 `id` 覆盖不重复）。

### 步骤 2：自动写入（可独立验收）

- `work_start` 里记录 `repoHead`（`git rev-parse HEAD`，best-effort，失败存空串）——挂在 `work-sessions.js:652` 的 item 构造附近；
- `finalizeSession` 的 `:509` 之后调 `recordWorkLog(...)`；
- git 探测抽成可注入的 `probeGit(cwd, headBefore)`（测试传假探针，避免单测依赖真实仓库）；
- **验收**：单测断言「一个 turn 结束 → 恰好一条记录」「重复 `turn/end` 不重复写」「git 不可用时 `files/commits` 为空且不抛」「记录写失败不影响通知与状态」。

### 步骤 3：`work_log` 工具（可独立验收）

- 注册进 `definitions`，`requireMainCaller` 守卫，`when` 复用 `visibleFor`（只对 `onefish-core` 可见）；
- **验收**：单测断言过滤（日期/仓库/关键词/状态）、权限（非 core 拒绝）、空结果文案。

### 步骤 4：开机包一行 + 手动补充（可选，可独立验收）

- `boot-pack.js:121-129` 的 blocks 里加一行「昨日工作」（读步骤 1 的 `read({day: yesterday})`，只取计数 + 最后一条标题，限 80 字）；
- `work_log_note` 工具（§3.2）；
- 日终一条摘要写入记忆（§4-C）；
- **验收**：开机包在无记录时不多出空行；有记录时恰好一行且不超过 80 字；`work_log_note` 写入的 `source` 为 `manual`。

### 测试清单（跨步骤）

1. 记录字段完整性（§2 表每个字段都有来源）。
2. `id` 幂等：同一 `sessionId+turn` 重复 finalize 只一条。
3. 并发：两个 worker 同时结束 → 两行都在，不互相覆盖（append 语义）。
4. 降级：非 git 目录 / git 超时 → `files/commits` 空，其他字段照常。
5. 过滤：日期区间、仓库、关键词、状态、标签各自生效，组合取交集。
6. 权限：非 `onefish-core` 调 `work_log` 被拒（复用 `requireMainCaller` 的同一错误文案）。
7. 上限：单条 `summary` 截断、`openItems` 最多 N 条、查询 `limit` 生效。
8. 注入隔离：`work/log.jsonl` 的内容**不出现在**开机包与召回里（回归断言：`boot-pack` 输出不含记录里的独有串）。

---

## 8. 需要主人拍板的点

**决策 1：存储方案（A / B / C）**
推荐 **C**：明细进 `work/log.jsonl`（隔离、可查、跨角色），每天再压一条进记忆（开机包天然有上下文）。B 的「`space:'work'`」看起来最省，但查实了注入路径完全不看 space（§4 表），直接用会把流水灌进人格记忆。

**决策 2：摘要怎么来**
推荐 **规则截断（默认）+ 可选 LLM（默认关）**。规则版零成本、确定性好；LLM 版每次 worker 结束多一次模型调用（可复用 `memoryComplete` 那条链路，`lib/index.js:66-89`），质量更好但延迟和费用不可控。建议先上规则版，观察一两天再决定要不要开 LLM。

**决策 3：要不要进开机包**
推荐 **只进一行**（昨日条数 + 最后一条标题，≤80 字）。全量不进，明细靠 `work_log`。理由：`bootMaxChars` 6000（`config.js:16`）要留给人格卡和记忆。

**决策 4：`openItems` 从哪来**
推荐 **约定汇报格式 + 正则抽**（worker 的 persona 已经要求写「遗留问题/需要主人决定的事」）。比 LLM 抽取便宜、可预测；抽不到就留空，不猜。备选是让 worker 在汇报末尾输出一行机器可读标记（如 `[open] …`），更可靠但要在 persona 里加约束。

---

## 9. 未确认项（没有查实，不当作结论）

1. **git 探测的成本与边界**：大仓库 `git status` 在 Windows 上可能几百毫秒；`cwd` 可能是仓库子目录，也可能是非 git 目录。`work_start` 里加一次 `rev-parse`、`finalize` 里加两次探测，实际耗时**没有测过**。实现时要给 1–2 秒超时并在超时后静默降级。
2. **worker 汇报格式的稳定性**：现有 persona 要求写「遗留问题」，但模型不一定会写固定小节；`openItems` 的抽取命中率**没有统计过**。这也是决策 4 要拍板的原因。
3. **`core.session.current()?.day` 与逻辑日的关系**：`prepareContext` 用的是 `active.day`（`session.js:156`），但跨日切换瞬间 `current()` 的取值我没在真机观察过（与上一轮通知投递的未确认项同源）。
4. **多角色场景**：记忆按角色存（`memory-store.js:25-44`），`work/log.jsonl` 如果放 `stateDir` 则跨角色共享。这是有意的设计选择，但**主人是否希望不同角色看到彼此的工作记录，没问过**。
5. **日终一条摘要的触发点**：`consolidateDay`（`session.js:407`）是现成的日终钩子，但它在「没有消息」时提前返回（`:467-470`）。工作记录可能在没有对话的日子里也存在（比如只跑了 worker），那时摘要会不会漏写，需要在实现时确认。
