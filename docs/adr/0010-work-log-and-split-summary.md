# ADR-0010：工作记录独立落盘，日终摘要拆成「日常 / 工作」两段

- 状态：Accepted（2026-12-17 实现状态补充见文末）
- 日期：2026-12-06
- 相关：ADR-0003、ADR-0004、ADR-0007、ADR-0008、ADR-0009

## 背景

[`docs/work-log-design.md`](../work-log-design.md)（2026-12-05）已经盘过现状：工作会话（ADR-0008）把执行从对话里拆了出去，但**工作产生的事实没有独立的归处**：

- `state/work-sessions.json` 是状态不是历史：只存标题/状态/最后一段输出，且有 `MAX_ITEMS = 60` 的裁剪，旧记录会被挤掉；
- `state/work-results/<sessionId>-<turn>.txt` 只有全文，文件名是会话 id，看不出仓库、日期、改了什么；
- 跨日问「这个仓库最近改了什么」、跨 worker 问「还有什么没做」，只能翻会话和纯文本；
- 更麻烦的是**污染**：工作过程混在日摘要和人格记忆里。日摘要是第二天开机时读给人看的浓缩，如果里面全是仓库名、commit、测试和部署，生活、情绪、偏好就会被挤掉；如果把工作明细再写进 `active` 记忆，它还会进开机包和每轮召回（ADR-0004、ADR-0007）。草案查实：注入路径根本不看 `space`，`space: 'work'` 并不能把工作条目挡在人格记忆之外。

2026-12-06 主人拍板（不再重新讨论）：

1. 存储走 **C 方案**：明细 jsonl + 日终一条进记忆；
2. 每条记录的摘要默认**规则截断**，不默认调模型；
3. 开机包**只加一行**（后按 §4.2 升级为「近期工作」一段）；
4. `openItems` 用汇报小节**正则抽取**，抽不到就空着；
5. 工作记录**跨人格共享**，放共享数据区，不按角色分；
6. 追加要求：**日终摘要机制整体改造**——「日常对话摘要」剔除所有工作相关内容，与工作有关的全部走新的「工作内容摘要」。

本文只固化已拍板的决策与边界，不写实现。草案 §9 里未查实的点，在本文里按决策给出确定做法。

## 决策

### 1. 工作记录：数据模型与落点

**落点（草案方案 C 的明细层）：`<数据根>/work/log/<day>.jsonl`，一天一个文件，UTF-8，一行一条 JSON。**

- `<数据根>` 指 `paths.home`（默认 `~/.dsh/onefish-data`，可用 `ONEFISH_CORE_HOME` 覆盖）；
- 目录是**跨人格共享区**：它与 `paths.stateDir` 同属所有角色共用的宿主数据（`stateDir` 是 `<数据根>/state`；本目录按拍板放在 `<数据根>/work/log/`），**不在** `characters/<角色>/` 下，也不按角色分文件；
- 这是主人明确批准的：**工作事实不是某个角色的隐私**。记录本身只存工作事实、摘要和指针，不存对话原文、偏好、人设或角色私密；
- jsonl 只追加，不做读改写；只有摘要 Markdown 用「临时文件 + rename」原子覆盖。

**一条记录 = 一个 worker 的一个 turn 结束**，字段白名单如下（未列出的字段一律丢弃，不接受调用方自定义字段）：

```jsonc
{
  "id": "wl_2026-12-05_session-abc_3",   // day + sessionId + turn，幂等键
  "at": 1764942000000,                    // 写入时刻（epoch ms）
  "day": "2026-12-05",                    // 逻辑日（rolloverHour 之后算次日）
  "project": {
    "name": "OneFish",                    // git 仓库名；非 git 时用 cwd 的 basename
    "root": "<USERPROFILE>\\.dsh\\OneFish", // git rev-parse --show-toplevel；失败为空串
    "cwd": "<USERPROFILE>\\.dsh\\OneFish"   // work_start 的 item.cwd
  },
  "sessionId": "session-…",
  "turn": 3,
  "title": "Work · 补管理权测试",          // item.title
  "task": "…",                            // item.task（已截 500 字）
  "status": "done",                       // done | failed | stopped
  "model": { "tier": "quick", "provider": "opencode-go",
             "model": "glm-5.3-flash", "reasoningEffort": "low" },
  "ownerSessionId": "…",                  // 出处，只作出处，不参与鉴权
  "files": ["package/onefish-core/lib/work-sessions.js"],
  "commits": ["00c2763"],
  "summary": "补管理权测试，3 条断言…",     // 规则截断，auto 500 字 / manual 1200 字
  "openItems": ["真实宿主验证：跨日 current() 取值"],
  "tags": ["OneFish", "done", "tests"],
  "resultPath": "…/state/work-results/session-abc-3.txt",
  "source": "auto"                        // auto | manual
}
```

字段来源：

| 字段 | 来源 | 谁填 |
| --- | --- | --- |
| `id` / `at` / `day` | 写入时的 `now()` + 逻辑日；`day` 用 `dayKeyOf(now, rolloverHour)`，不依赖 `session.current()` | 自动 |
| `project.root` / `name` | `git -C <cwd> rev-parse --show-toplevel`；失败退回 cwd 的 basename | 自动 |
| `sessionId` / `turn` / `ownerSessionId` | `finalizeSession` 的入参与 item 快照 | 自动 |
| `title` / `task` / `status` / `model` | `updated` 快照；`status` 按 `completed → done`、`aborted → stopped`、其余 `failed` 映射 | 自动 |
| `files` / `commits` | `git status --porcelain`（未提交）+ `git diff --name-only <headBefore>..HEAD` + `git log --format=%h <headBefore>..HEAD` | 自动 |
| `summary` | 本 turn 聚合的助手全文，规则截断 | 自动 |
| `openItems` | 从全文按小节标题正则抽（`/^(?:#+\s*)?(?:遗留|待办|未完成|TODO)/`），抽不到空数组 | 自动 |
| `tags` | `project.name` + `status` + 汇报里出现的仓库相对路径前缀 | 自动，可手动补 |
| `resultPath` | `persistResult` 返回的路径 | 自动 |
| `source` | 写入路径 | 自动 / 手动 |

约束：

- **id / 幂等**：自动记录 `wl_<day>_<sessionId>_<turn>`；同 day 文件里已有同 id 就跳过，**首次写入为准**，不重写历史行。`turn` 未知时记 0，id 末段用 `x`。`work_log_note` 用 `wl_<day>_manual_<uuid>`，永不复用自动 id；
- **append 语义**：只追加，不读改写整个文件；两个 worker 同时结束就是两行，互不覆盖。重复 `turn/end` 由 `finalizeSession` 的 `notifying` 去重兜第一层，id 去重兜第二层；
- **上限**：`summary` 默认 500 字（**auto 记录 500 字；manual 记录——即 `work_log_note` 写入——1200 字**，与该工具 `text` 的入参上限对齐，不静默砍半）、`task` 500 字、`files` 50 条、`commits` 20 条、`openItems` 5 条（每条 200 字）、`tags` 8 个（每个 20 字）；超限按规则截断，不抛错；
- **不存全文**：全文已经在 `state/work-results/<sessionId>-<turn>.txt`，记录只存 `resultPath` 指针 + 摘要，避免两处各存一份；
- **不放 `work-sessions.json`**：那是状态，会随 `work_stop`/归档被裁掉；工作记录是历史，生命周期不同。

### 2. 写入时机与降级

自动写入挂在 `finalizeSession(sessionId, event)`，位置固定在 **turn/end 聚合完成、`deliver()` 通知投递之后**：

- 拿到的就是 `updated` 快照（cwd/title/task/status/model/owner）、本 turn 聚合的 `text`、`resultPath`，不需要重新读会话；
- 调用是**异步 fire-and-forget**：`recordWorkLog(...)` 不 await，内部 `try/catch`，失败只写插件日志。通知已经投递完，记录失败不能影响 `lastNotifiedTurn` / `pendingNotice` 的回写，也不能让 worker 收尾报错；
- 通知投递失败（`pendingNotice`）同样不影响记录；两者解耦；
- 同一 `sessionId:turn` 的 `notifying` 去重仍在，重复 `turn/end` 不会写出第二条；
- 记录只对 `updated` 存在的会话写；item 已被裁掉或找不到时直接跳过。

**`headBefore`**：

- `work_start` 在解析出 `cwd` 之后、创建会话之前，best-effort 记一次 `git rev-parse HEAD`，存进 item 的 `headBefore`（`normalizeItem` 保留该字段）；失败或非 git 存空串，不阻断建会话；
- 旧 item 没有 `headBefore` 时按空串处理：只收 `git status`，`commits` 为空。

**git 探测**：

- 抽成可注入的 `probeGit(cwd, headBefore)`，单条命令超时 1.5 秒、总预算 2 秒；超时、非 git、命令不存在一律**静默降级为空**，绝不让探测失败影响记录写入；
- `files` = `git status --porcelain` 的路径 + `git diff --name-only <headBefore>..HEAD`（`headBefore` 为空时跳过后者），去重、相对 `project.root`、最多 50 条；
- `commits` = `git log --format=%h <headBefore>..HEAD`，最多 20 条；
- 非 git 目录：`project.root` 为空、`project.name` 用 cwd 的 basename，`files`/`commits` 空，其他字段照常。

写入失败（磁盘、权限、序列化）只记日志；记录的缺失由 `work_log` 的日期过滤体现，不补写、不回填。

### 3. 日终摘要拆域

日终整理仍由 `consolidateDay` 驱动，但摘要从「一份」变成「两段」：摘要调用仍是一次、产出两段后分别落盘（分域另有一次前置分类调用，见 3.0 与 3.5）。

#### 3.0 对话分域（日常 / 工作）

两段摘要与记忆整理都建立在一个前置步骤上：先把当天对话**按条分成「日常」「工作」两个集合**，后续各取所需，不再各自判断一次。

- **对象**：当天 `usableMessages` 过滤后的对话**逐条分类**，产出「日常」「工作」两个集合；一条消息只进一个集合，不做重复收录。`work/log/<day>.jsonl` 不参与分类——它是工作侧的事实来源，天然属于工作；
- **用途**：
  - 日常集合 → **记忆整理器的输入** + **日常摘要的唯一素材**；
  - 工作集合 + 当天 `work/log/<day>.jsonl`（含 `openItems`）→ **工作摘要的素材**；
- **实现建议**：分类是**独立的前置模型调用**——一次调用、输入当天全部 `usableMessages`、只输出逐条分类结果（每条消息的 id → 日常 / 工作；id 用归档消息里的 `seq`，同一天一个会话内唯一），不产出摘要文本。**这是主方案**，不把分类并进摘要调用：并进去就等于让摘要模型先看到混合素材，日常段「只拿日常集合」立刻失守，给工作内容渗漏留了门。分类输出很短（只有 id 列表），成本可控；当天对话放不进一次输入时按块分类、再按消息 id 合并，块数沿用现有上限（见 3.5）；
  **硬约束：分域新增的调用固定为 1 次**（分块放大只随现有块数变化）；
- **分类失败/缺失**（调用报错、超时、返回条数与消息数对不上、集合为空但当天有消息）：当天按 `pending` 处理，**不写摘要、不提炼记忆**，下次重跑重新分类；
- **历史天不重做**：已 `consolidated` 的天不重新分类、不改写已有摘要与记忆；分域只对当天与 `pending` 的天生效；
- **与 3.1 的关系**：分类先独立跑完，摘要调用拿到的就已经是两个分开的集合；工作素材不再和日常素材同处一个输入，日常段没有「混合素材」可渗漏；
- **执行顺序**（按现有代码确认，不重排）：`consolidateDay` 现在是「写档案 / digest（`package/onefish-core/lib/core/application/session.js:477`）→ 分类（`:494`–`:513`）→ 记忆维护（`memoryMaintenance`，`:522`）→ 记忆整理器（`memoryConsolidator`，`:530`）→ 双段摘要（`daySummarizer.summarizeSplit`，`:573`）→ 写 `worklog:<day>` 记忆条目（`:604`）」，整理器本来就在摘要之前。本次只在摘要之后加一步结论提炼（4.1），最终是**分类 → 记忆维护 → 记忆整理器（只吃日常集合）→ 双段摘要 → 结论提炼 → 写 `worklog:<day>` 条目**。

#### 3.1 输入

摘要调用（3.0 之后的那一次）**只拿到两个已经分开的集合**，不再看原始混合对话：

- **日常段输入 = 只有日常集合**（`usableMessages` 里被分类为「日常」的消息）。这是日常段**唯一允许引用的内容**：日常段不读 `<day>.jsonl`，也不读工作集合；
- **工作段输入 = 工作集合 + 当天 `<数据根>/work/log/<day>.jsonl` 的全部记录**（含 `openItems`）。工作段只从这两份里取材，不读日常集合；
- 两份素材在同一次调用的 prompt 里按域分开标注（如「【日常素材】」「【工作素材】」），模型按域各写一段，不跨域取材；
- **分块压缩按集合分别进行**：日常集合按 `chunkChars`（默认 6000 字）单独切块，工作集合 + jsonl 单独切块；合并轮也各自合并，块数与轮数沿用现有上限（最多 4 轮）。**不在原始混合文本上分块**——一刀切下去一块里既有日常又有工作，分域就失效了；
- 当天没有工作记录、也分不出工作集合时，工作段输入为空：prompt 里写明「工作素材为空」，模型照常输出两段标题、工作段留空，解析允许该段为空（见 3.6），落盘按 3.4 不写工作摘要文件；当天没有日常集合时，日常段按 3.3 的占位规则处理。

#### 3.2 输出协议

模型必须在同一个响应里输出两段，标题固定、各出现一次：

```text
【日常对话摘要】
- …

【工作内容摘要】
- …
```

- 允许 Markdown 代码围栏，解析前剥掉；除这两段外不接受第三段或解释文字；
- 每条以 `- ` 开头；日常段保持第一人称「我 / 主人」，工作段用工作记录口吻，不扮演人格；
- 解析在内存里完成，**先解析校验、后落盘**，不边解析边写。

#### 3.3 日常对话摘要

- 落点与格式**完全不变**：`archive/digests/<day>.summary.md`，首行 `<!-- source:<hash> -->`，正文 `- ` 列表；`readSummary`、开机包、设置页预览都不改；
- 字数上限仍是 `digestMaxChars`（默认 1200 字）；
- **剔除口径**（一条都不写）：派活/委派、工作会话完成通知、代码与文件路径、commit/hash、测试/构建/部署/配置变更、preset/工具名、仓库名与项目名（作为工作对象时）、worker 标题、模型档位、排障过程、后台任务；
- **只保留**：主人的生活、情绪、偏好、边界、约定、承诺、日常聊天，以及和工作无关的计划；主人在工作讨论里说的、关于「怎么相处/怎么汇报」的偏好归这里，关于任务本身的技术决定不归这里；
- 当天只有工作、没有日常内容时，写一条固定占位 `- 这一天没有需要记住的日常对话。`，避免开机包因为摘要缺失而回退到含工作内容的规则提炼；当天完全没有消息时沿用现有「空白天不生成摘要」逻辑；
- **不回填历史**：已 `consolidated` 的历史天不重跑、不改写已有 `.summary.md`。

#### 3.4 工作内容摘要

- 落点：`<数据根>/work/log/<day>.summary.md`，与明细同目录；首行同样记 `<!-- source:<hash> -->`，正文 `- ` 列表，`sourceHash` 与当天日常摘要一致；
- 内容：当天有哪些 worker/任务、仓库与目录、改了哪些文件/模块、commit、测试/构建/部署结果、最终状态、遗留项，以及工作决策与理由；
- 不写：主人的生活、情绪、闲聊、偏好（除非是工作约定），不写人格口吻；
- 字数上限 600 字；更细的内容仍在 `<day>.jsonl` 和 `work-results`，`work_log` 按需查；
- 当天既没有 `<day>.jsonl`、也没有分类为工作的对话时，不生成该文件；素材非空而工作段为空，按「缺段」处理（见 3.6）。

#### 3.5 调用次数

本方案每天固定是**三次调用**（有工作记录的天）：分类 1 次（3.0）+ 双段摘要 1 次（3.1）+ 结论提炼 1 次（4.1）。这三项是**基座**，不因为「想省一点」就砍掉任何一项；没有工作记录的天按 4.1 不跑结论提炼，是 2 次。

- 当天对话不超过一个分块、且有工作记录时：**分类 1 + 摘要 1 + 结论提炼 1 = 3 次**；摘要那一次仍然同时返回两段；
- 老实现只有摘要 1 次；拆域后双段摘要也仍是同一次调用（`consolidateDay` 里的 `daySummarizer.summarizeSplit`，`package/onefish-core/lib/core/application/session.js:573`）。所以相对老实现**净增 2 次，不翻倍**——多出来的是分类（只输出消息 id）和结论提炼（只输出 3–5 条短结论），都不是第二份摘要；
- 分块场景按块数放大：分类逐块分类、再按消息 id 合并；摘要对日常集合与工作集合（+ jsonl）各走一遍现有切块 / 合并，块数与合并轮数沿用现有上限（`chunkChars` 默认 6000 字、最多 4 轮）。放大的只是「每类的块数」，基座仍是这三类调用，不会因为拆域加结论就变成六类；
- **与备选 C 的区别**：备选 C 是**把摘要拆成两次调用**——日常一次、工作一次，两段各自独立生成，摘要成本真的翻倍，两段口径也更容易漂；本方案是**一次分类 + 一次双段摘要 + 一次结论提炼**，摘要仍是一次生成，另两次调用都不生成摘要正文；
- 主人已明确：**「记忆维护不省调用，质量优先」**。结论提炼用模型产出、不把规则压缩当常态；规则压缩只在模型失败或输出不合格时兜底（4.1），不为了少一次调用把质量让掉。

#### 3.6 失败与补跑

- **解析失败**：模型报错/超时、缺标题、标题重复、无法切出两段，任何一段应非空却为空——一律抛错，**一个摘要文件都不写**；
- **落盘失败**：解析通过后按「**工作摘要先写、日常摘要后写**」的顺序落盘，工作摘要走 `workLog.writeSummary`、日常摘要走 `archive.writeSummary`，各自「临时文件 + rename」原子写；两个文件在两个目录、两次 rename，不追求整体原子，按失败点处理：
  - **工作摘要写失败**：日常摘要不写，当天 `pending`；
  - **工作摘要成功、日常摘要写失败**：当天 `pending`；已写出的工作摘要本身是完整的，不会留下残缺内容，下次重跑两段一起原子覆盖；
  - 总体口径：**不会留下内容残缺的文件；最坏情况是当天只有工作摘要、状态 `pending`，重跑时补全**；
- **状态**：抛错由 `consolidateDay` 的现有失败处理接住——`writeSummaryError` 记录原因、`failures` 进 `lastError`、状态退回 `pending`（旧版本已 `consolidated` 的天保持原状态），不写 `consolidated`；
- **`summaryAt`**：两段文件都写成功后才置位；工作记忆条目写入失败时不重写摘要，只让该天 `pending`，下次只补记忆条目（结论提炼本身失败或输出不合格会降级，不属于这一类，不 `pending`，见 4.1）；
- **补跑**：`runPending` / `force` 重跑时，两段按 `day` 一起重写（原子覆盖，`sourceHash` 更新），同样**先写工作摘要再写日常**，保证「状态 pending 的天不会出现只有日常、没有工作」的中间态；同一份输入重复跑不会产生重复段落，也不改 `<day>.jsonl`；
- **完整性检查**：`summaryNeeded` 同时看日常摘要与工作摘要的状态和 `sourceHash`；只有一份存在、另一份缺失时，按「两份都缺」重新生成，避免长期半套；
- 历史摘要文件保持原样，不做迁移、不做批量重写。

### 4. 记忆与开机包

#### 4.1 进记忆的只有一条工作结论清单

- 日终**写完两段摘要之后**，再发**一次**结论提炼调用（每天第 3 次调用，见 3.5）：输入 = 当天 `work/log/<day>.jsonl` 明细 + 当天工作摘要；输出 **3–5 条项目级结论**，每条 ≤60 字，结论式陈述、不是流水账（例：「测试统一用 npm，pnpm 未安装」）；
- 结论按「；」连接，写进**一条** `active` 记忆，id 固定 `worklog:<day>`，text 上限 **400 字**（不是 200）；同 id 重复写入是替换，天然幂等；
- 字段不变：`space: 'master'`、`tier: 'active'`、`kind: 'fact'`、`importance: 3`、`tags: ['work', 'worklog']`、`sourceDays: [day]`、`meta: { worklog: true, day, source: 'work-log' }`、`by: 'agent'`；
- **降级**：提炼失败或输出不合格（条数不在 3–5、单条超 60 字、空输出、解析不出列表）时，退回「工作摘要规则压缩到 200 字」的规则路径（`buildWorklogMemory`），照常写条目；**不阻断当天整理、不 `pending`**；
- 当天没有工作记录就不写；日常摘要**不进记忆**，也不为日常摘要单独建条目；
- 记忆本身按角色存（ADR-0003），所以这条落在**整理时当值角色**的空间里；明细跨人格共享，换角色后靠 `work_log` 查；
- **来源**：这条是**日终流程产出的记忆条目**，不是记忆整理器提炼的；§4.3 的整理器输入收口不变，整理器仍只吃日常集合，也不对该条目做 `update` / `forget`（系统条目约束见 4.3）；
- 结论条目要能被 `memory_search` 和每轮召回命中（它就在当值角色的 `active` 空间、tags 带 `work` / `worklog`）；主动记忆块渲染仍跳过 `meta.worklog === true` 的条目（见 4.2），避免同一份结论在开机包里再出现一遍。

#### 4.2 开机包加一段「近期工作」

- 位置不变：在【昨天 `<day>`】段之后、【近期档案】之前，插入**一段**【近期工作】；
- 数据源只有 `work/log/<day>.jsonl` 的记录，不读工作摘要全文，也不读 `worklog:` 记忆条目；
- 内容：最近 7 天（含昨天，即昨天、前天……往前共 7 天）里**有工作记录的天**，一天一行，**昨天在最上**（按日期从新到旧，没有记录的天不占行）；
- 行格式：`MM-DD · N 个 worker（done a / failed b / stopped c[，+ manual m]）· 最后：<最后一条标题>`；
  计数口径不变：N 按 `sessionId` 归并成 worker（一条记录 = 一个 worker 的一个 turn，同一个 worker 多个 turn 只算一个，状态与标题取该 worker 最新 turn），`source: 'manual'` 或没有 `sessionId` 的记录不进三个桶、单列 `+ manual m`（m=0 时这段不出现）；「最后」取当天最新的 worker 记录，只有 manual 记录时退回最新 manual；标题截 60 字；
- **最多 7 行**；整段（含 `【近期工作】` 标题行）**≤250 字**，超长时**从最旧的行开始砍**，砍到 ≤250 为止；只剩一行仍超长时对那一行截断加「…」；
- 计入 `bootMaxChars`，细节一律用 `work_log` 查；
- 最近 7 天没有任何工作记录时**不 push 任何块**：不多出空行、不多出标题；
- 不再单独输出【昨日工作】行：昨天那一行就是本段第一行；【主动记忆】渲染时跳过 `meta.worklog === true` 的条目，否则同一份工作结论清单会在主动记忆块里再出现一次，白占 active 块预算（结论本身仍留给 `memory_search` 与每轮召回）；

#### 4.3 记忆整理器只吃日常对话

- **输入收口**：`memoryConsolidator` 的输入从「当天原始事件 + 确定性 digest」（`{ day, digest, events }`）改为**只含日常集合的输入**——它就是 `consolidateDay` 里 `package/onefish-core/lib/core/application/session.js:530` 那一步，排在分类之后、摘要之前；`events` 按 3.0 的分类结果（消息 id）过滤，`digest` 由过滤后的日常 `events` 用现有纯函数 `buildDigest` 重新拼，不再读整天 digest 文件。工作集合与 `work/log/<day>.jsonl` 都不进整理器；
- **工作对话不进整理器输入**：prompt 里注明工作事实由 §4.1 的 `worklog:<day>` 结论清单承载，整理器不要从对话里重复提炼工作内容；碰到工作串只忽略，不新建、不改写条目；
- **保留 §4.1 的约束**：整理器对 `worklog:` 前缀的条目**不 `update` / `forget`**，出现冲突时跳过而不是改写；
- **失败语义与摘要一致**：分域失败 / 缺失的当天按 `pending`，**不提炼记忆**，与两段摘要一起在下一次重跑时补；已 `consolidated` 的历史天不回补；
- 本小节只改整理器的**输入**，不改记忆的写入规则、`tier` 与按角色存放的空间；日常摘要本身仍不进记忆。

### 5. 检索与补充工具

两个工具都注册在 `lib/work-sessions.js` 的 `definitions`（与 `work_*` 同一层），用现有的 `when` + `visibleFor` 限定为 **仅 `onefish-core` 可见**，执行时再用 `requireMainCaller` 校验身份；工作会话和标准会话都看不到。

#### 5.1 `work_log`（只读）

```text
work_log(
  day?: 'YYYY-MM-DD',
  since?: 'YYYY-MM-DD', until?: 'YYYY-MM-DD',
  repo?: 'OneFish',        // 匹配 project.name 或 project.root
  q?: '关键词',            // 匹配 title/task/summary/openItems/tags
  status?: 'done' | 'failed' | 'stopped',
  tag?: 'tests',
  limit?: 20,              // 默认 20，上限 100
  full?: false             // true 时附 summary 全文 + openItems
)
```

- 只读：不写、不改、不删，不触碰记忆空间和 `work-sessions.json`；
- 过滤后按 `at` 倒序，一行一条：`2026-12-05 | OneFish | Work · 补管理权测试 | done | quick | files:1 commits:1 | 摘要…`；
- `day` 精确匹配；只给 `since`/`until` 时按区间；都不给默认最近 7 天，按天文件从新到旧扫描，凑够 `limit` 即停；
- 不做向量检索：字段过滤 + 词面匹配足够回答「哪天、哪个仓库、哪个 worker、什么状态、留了什么」；不因此改 `memory.js` 的 `space`/`tier` 读取路径。

#### 5.2 `work_log_note`（手动补充）

```text
work_log_note(
  sessionId?: '…',         // 可选；能对上 tracked item 时补 project/title/task/status/model/owner
  text: '…',               // 必填，≤1200 字
  openItems?: ['…'],
  tags?: ['…']
)
```

- 追加一条 `source: 'manual'` 的记录，id `wl_<day>_manual_<uuid>`，`summary` 就是 `text`；
- `files` / `commits` 为空，不伪造 git 结果；`day` 用写入时的逻辑日；
- 不复用 `memory_add`：那条路径写的是按角色存的人格记忆，没有 session/turn/project 这些结构化字段，塞进去会污染检索（见背景）。

#### 5.3 实现落点

- 新增 `lib/core/adapters/fs/work-log.js`：`append(record)`、`read({day,since,until,repo,q,status,tag,limit,full})`、`writeSummary(day,{text,sourceHash})`、`readSummary(day)`、`summaryStatus(day)`；纯文件读写 + 过滤，字段归一化/截断是纯函数，便于单测；
- `createCore` 用 `paths` 构造它，作为 `core.workLog` 暴露；`lib/work-sessions.js`、`boot-pack.js`、`session.js` 都通过这个端口读写，不各自拼路径；
- 不新开 component，也不新开 MCP：与 ADR-0008 §6 一致，工作记录属于 Core/Host 的编排能力。

### 6. 口径边界

两段摘要的分界线是**主语**，不是话题：

| 内容 | 归日常 | 归工作 |
| --- | --- | --- |
| 主人的生活、情绪、偏好、边界、承诺、日常聊天 | ✅ | ❌ |
| 主人在工作讨论里说的「以后汇报先给结论」「别用缩写」 | ✅（关于主人） | ❌ |
| 当天派了哪些活、worker 标题、仓库/目录 | ❌ | ✅ |
| 改了什么文件、commit、测试/构建/部署结果 | ❌ | ✅ |
| 技术选型、模块拆分、验收标准的决定与理由 | ❌ | ✅ |
| 遗留项、卡点、待主人决定的事 | ❌ | ✅（`openItems`） |
| 主人对某个技术方案的情绪（担心/满意） | ✅（情绪） | ✅（作为结果背景，一句带过） |

- 同一句话既有人的部分又有技术的部分时，拆开写：人话进日常，技术事实进工作；不把同一句原样抄进两段；
- `【工作会话完成】` 等注入内容永远不进日常摘要；它们是工作记录的来源之一，不是主人的原话；
- 工作记录、工作摘要都不写偏好/人设；日常摘要、日常记忆都不写仓库名、commit、worker 标题这类工作独有串。

## 后果

### 正面

- 工作事实有了可查的历史：按日期、仓库、状态、标签、关键词都能回答「哪天、谁、改了什么、留了什么」，不再依赖会话列表和纯文本结果；
- 明细跨人格共享，且不受 `work-sessions.json` 的 60 条裁剪影响；换角色、会话归档都不丢；
- 日摘要回归「人的生活记录」，人格记忆和开机包不再被工作细节挤占；主人读日摘要时不会被 commit 和部署干扰；
- 每天固定三次调用（分类 / 摘要 / 结论提炼），相对老实现净增 2 次、不翻倍；`openItems` 用正则抽取，便宜且可预测；
- 开机包最多多一段（≤7 行、≤250 字）、有硬上限，`bootMaxChars` 不会被工作流水吃掉；
- 工作结论清单有一条 ≤400 字的记忆条目，召回能命中，又不会把 20 条「改了 xxx.js」灌进人格记忆；
- 记录与 `work-results` 分工明确：记录存事实和指针，全文仍在原处，不重复存储。

### 负面 / 风险

- **git 探测在 Windows 上可能慢**：大仓库的 `git status` 可能几百毫秒到数秒，1.5 秒/2 秒预算会静默降级为空，记录可能缺 `files`/`commits`；
- **`openItems` 依赖汇报格式**：worker 不写「遗留/待办」小节就抽不到，只能空着或靠 `work_log_note` 手补；
- **两段摘要的一致性成本**：两个文件 + 一个记忆条目，摘要任一环节失败都要退回 `pending` 重跑（结论提炼失败例外：降级为规则压缩，不 `pending`）；实现要小心「先解析后写」「两份都写成功才置 `summaryAt`」，否则会出现半套；
- **jsonl 无轮转**：一天一个文件、append-only，长期会累积；v1 不做压缩/归档，需要时按天文件删旧或另做轮转；
- **共享的代价**：任何角色都能读所有历史工作记录（已批准）；记录里可能含内部路径、仓库名、commit，跨角色可见，不做逐角色过滤；
- **记忆条目仍占 active 槽位**：上限从 200 提到 400 字，会让 active 块少一条偏好/近况；如果当天结论清单质量差，还会在无关话题里被召回，形成噪声；
- **日常摘要的剔除靠模型执行**：prompt 和验收串能挡住已知泄漏，但模型仍可能把「仓库名」换一种说法写进日常；需要定期抽检，不能假设 100% 干净；
- **多了一条注入规则**：`activeBlock` 要跳过 `meta.worklog` 条目，否则结论清单会在【主动记忆】里重复出现；这是实现时必须记得的配套改动；
- **记忆整理器可能碰到旧 `worklog:` 条目**：若整理器对它做 `update`/`forget`，结论清单会被改坏；需要在 prompt/校验层标成系统条目；
- **分域质量取决于分类准确率**：误判会把日常内容漏进工作摘要，或反过来把工作内容漏进日常摘要与日常记忆（进而经开机包和每轮召回污染人格记忆）；代码只能保证「分类失败就 pending」，保证不了分类本身对。抽检方式：**人工抽查**——按天对照原文，看日常摘要/日常记忆里有没有工作独有串、工作摘要里有没有生活内容，发现误判就记录并调整分类 prompt；**摘要断言**——回归测试里对固定样例断言工作独有串只出现在工作摘要与 `<day>.jsonl`、日常独有串只出现在日常摘要，防止误判随模型或 prompt 漂移而无人发现；
- **拆分协议对模型有要求**：不会按标题输出两段的模型会让当天一直 `pending`；长期不稳定时切到备选 C（两次调用）。

## 备选方案

### A. 只做 jsonl，不拆摘要（否决）

明细落盘能解决「查不到」，但工作内容仍然留在日摘要里，污染照旧：开机包读到的还是混着 commit、测试、worker 标题的「昨天」，人格记忆的素材也没变干净。拆域是这次追加要求的核心，不能只做一半。

### B. 用记忆空间 `space: 'work'`（否决）

看起来只差一个参数：`memory-space` 的条目有 `space` 字段，`list()` 也支持按它过滤。但**注入路径根本不看 space**：`coreBlock()` 只看 `tier: 'core'`，`activeBlock()` 只排除 legacy 标记，`memory.search()` / `list()` / `recallCandidates()` 都不传 space，两个 MCP 工具的参数里也没有 space。把工作记录写成 `tier: 'active'`，今天就会被开机包和每轮召回带上，等于把流水灌进人格记忆——正是要避免的事。要真正隔离，至少得改 5 处核心读路径，回归面太大，为一个查询能力不值得。

### B′. 复用记忆空间，写成 `tier: 'knowledge'`（否决）

零代码改动就能不进 core/active 块、不进召回，只能显式检索，看似划算。但：语义错位（knowledge 的定位是黑话、梗、表情语义）；和黑话混在一个 tier，`memory_search` 不传 tier 时会一起返回；记忆按角色存，换角色就看不到历史工作记录。工作记录要的是「跨角色、可长期查」，这三点全不满足。

### C. 拆成两次模型调用（保留为回退）

日常一次、工作一次，各自提示词更短、解析更简单、失败互不牵连。代价是每天多一次模型调用，费用和延迟都翻倍；而且两段来自两次独立生成，口径更容易漂。**保留为回退方案**：如果模型长期不能稳定地一次输出两段，或当天原文长到一次响应放不下两段，就切到两次调用；存储结构不变，只换摘要生成方式。

### D. 摘要一份不拆，靠 `work_log` 检索补偿（否决）

检索解决的是「想查的时候查得到」，解决不了「每天读到的摘要里有工作」。日摘要是给人（和开机时的 OneFish）读的浓缩，不是索引；工作内容混在里面，主人读起来是噪声，开机包也会被工作细节占预算。检索替代不了摘要的分域。

### E. 复用 `work-sessions.json` / `work-results` 作为唯一来源（否决）

`work-sessions.json` 是状态，有 60 条上限，会随归档/停止被裁；`work-results` 是全文，文件名只有 sessionId，没有仓库、日期、状态字段，无法按仓库+日期查，也无法跨 worker 汇总。把历史塞进状态文件会同时破坏两者。

## 验收标准

- `cd package/onefish-core && npm test` 全绿；
- 一次整理后，`archive/digests/<day>.summary.md` 不含工作独有串（测试用的仓库名、commit、worker 标题）；
- `<数据根>/work/log/<day>.summary.md` 存在，且包含当天的工作事实（仓库、改动、测试结果或遗留项）；
- 模型输出缺一段时，该天状态仍为 `pending`，不新写出任何一份摘要文件（首次整理时两份都不存在；已有文件不会被半份覆盖），`lastError` 有记录；
- 同一天重跑整理，两段都被覆盖、不重复；`worklog:<day>` 记忆条目仍只有一条；`<day>.jsonl` 不因重跑摘要而增加行；
- 开机包【近期工作】段：只列最近 7 天（含昨天）有记录的天、最多 7 行且昨天在最上；整段（含标题行）≤250 字，超长时从最旧的行开始砍；最近 7 天无记录时不多出任何块（不多出空行，也不多出标题）；
- 已 `consolidated` 的历史摘要文件未被改写（内容与修改时间不变）；
- 同一 `sessionId:turn` 的 `turn/end` 重复投递只产生一条 jsonl 记录；非 git 目录或 git 超时仍能写出记录，`files`/`commits` 为空且不抛错；
- `work_log` 的日期/仓库/关键词/状态/标签过滤生效，非 `onefish-core` 调用被拒；`work_log_note` 写入的记录 `source` 为 `manual`；
- 日常摘要文件格式不变（首行 `<!-- source:… -->`，正文 `- ` 列表），历史 `readSummary` / 开机包读取路径不需要迁移；
- **记忆整理器的输入里不含工作对话**：用带工作独有串（仓库名、commit、worker 标题）的对话跑整理，断言整理器实际收到的输入集与提炼出的 ops 里都不出现该串，也不产生 `worklog:` 之外的工作记忆条目；
- **分域后归属正确**：同一份同时含工作独有串与日常独有串的对话跑完日终，工作独有串只出现在工作摘要与 `<day>.jsonl` 里，日常摘要与日常记忆里没有；日常独有串不出现在工作摘要里；
- **`worklog:<day>` 结论条目**：text 含 3–5 条结论、≤400 字；提炼失败或输出不合格时降级为规则压缩的 200 字条目，当天仍 `consolidated`（不 `pending`）；同一天重跑同 id 仍只有一条（替换而非新增）；
- **结论条目可检索、不进主动记忆块**：`memory_search` 与每轮召回能命中 `worklog:<day>`，但开机包【主动记忆】块里不出现该条目。

## 实现状态

**已实现（2026-12-06），并通过单测：`cd package/onefish-core && npm test` 36 个测试文件全绿；已重载插件并线上验证首条工作记录写入。本次新增两条（§4.2【近期工作】段、§4.1 结论提炼）也已实现并有单测覆盖；真实日终的 3 次调用与次日开机包整段待真机验证。**

- §1–§2 工作记录落盘 / 写入时机：`lib/core/domain/work-log.js`、`lib/core/adapters/fs/work-log.js`；`work_log` / `work_log_note` 只对 `onefish-core` 可见（§5）；
- §3 日终分域与双段摘要：`application/classify.js`、`application/day-summary.js`，`consolidateDay` 分类后各取所需，先写工作摘要后写日常；
- §4.1 工作记忆条目：`domain/worklog-memory.js`（id `worklog:<day>`、同 id 替换；写入失败只让当天 `pending`，下次只补条目）。结论提炼在 `application/work-conclusions.js`：3–5 条、每条 ≤60 字、≤400 字，失败/不合格降级为规则压缩 200 字；
- §4.2 开机包【近期工作】段 + 主动记忆跳过 `meta.worklog`：`application/boot-pack.js`、`adapters/fs/memory-space.js`（最近 7 天有记录的天逐行，≤7 行、含标题 ≤250 字，超长从最旧砍）；
- §4.3 整理器输入收口 + `worklog:` 系统条目只读：`application/session.js`、`application/memory-consolidate.js`、`application/memory.js`。

相关 commit（`self-reminders` 分支，均未 push）：

| commit | 内容 |
| --- | --- |
| `f6a3da2` / `8a6e91f` / `1267ced` | 工作记录数据层与 `work_log*` 工具（§1–§2、§5） |
| `015ef82` | 日终对话分域（§3.0） |
| `29bbcb4` | 日终摘要拆成日常 / 工作双段（§3.1–§3.6） |
| `4913ef2` / `69abac8` | 分域、双段摘要与 `summaryAt` 失败路径回归 |
| `d788e32` | 整理器对 `worklog:` 系统条目只读（§4.1 / §4.3） |
| `53c7b5c` | 整理器只吃日常集合 + 日终写 `worklog:<day>` 记忆条目（§4.1 / §4.3） |
| `cd96624` | 开机包【昨日工作】一行 + 主动记忆跳过 `meta.worklog`（§4.2） |
| `616e6cc` | force 重跑时刷新 `worklog` 记忆条目 |
| `ea48fa1` | 【昨日工作】按 worker 去重计数（被 `dcc93e8` 取代） |
| `dcc93e8` | 开机包【近期工作】段替代【昨日工作】一行（§4.2） |
| `c792303` | 日终结论提炼（第 3 次调用，§4.1 / §3.5） |

未验证 / 遗留：真实日终的 3 次模型调用、`worklog:<day>` 结论条目与次日开机包整段仍待真机验证（首条记录写入已验证）；分域与结论质量仍需人工抽检（见上文「负面 / 风险」）。

## 2026-12-17 补充：日终记忆整理改走分身，真实日终已验证

- 原「记忆整理器」位置现由 `onefish-memory` preset 的 `memory-organize-<day>` 会话承担：`consolidateDay` 分类后先写 `state/memory-runs/<day>.input.jsonl`，等整个 turn 到 `turn/end`，成功写 `<day>.md` 才记 `memoryConsolidatedAt`；旧 `memory.consolidate` JSON ops 通道只留手动入口。`memoryOrganizer` 是 `{ organize }` 适配器对象，`consolidateDay` 按 `await memoryOrganizer.organize({...})` 调用（2026-12-17 修复；真实 `createDshMemoryOrganizer` 直连 core 的回归测试断言不再出现 `memoryOrganizer is not a function`）。
- 分类增加有限重试：单块最多 3 次；只漏条补问漏条，结构错误带原因重问整块；3 次仍失败才 pending；日志落 `plugin.log`，重复的 `对话分域：` 前缀已修。
- 2026-12-17 真实日终（DSH 重启后自动重试）完成 2026-12-16：177 条→日常 144 / 工作 33，3 块；`memory-organize-2026-12-16` 会话创建；`state/memory-runs/2026-12-16.md` 生成；`session-index` `consolidated`、`attempts=3`、`lastError` 空。guard 按 agent scope 摘 33 个非白名单工具，整理会话 `request/header` 只剩 8 个。原「未验证/遗留」中的真实日终与次日开机包整段已验证；跨角色历史查询仍只有 `work_log`，分域与结论质量仍需抽检。全量 `npm test` 41 个文件通过（原实现状态里的 36 个为 2026-12-06 当时快照）。
- 当前主线 `main`；本轮提交 `104828b`（37 files changed, +2610/−87；ahead `origin/main` 1，未 push）。早期 `self-reminders` 分支相关 commit 保留为历史。
