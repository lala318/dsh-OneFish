# OneFish 交接说明（2026-12-17；2026-12-20 补记 ADR-0012；2026-12-23 补 DSH 0.3 双版本适配）

> 给下一个接手的人或模型：先读这一页，再动代码。所有结论都在这台机器上验证过。

## 1. 基本盘

| 项 | 值 |
| --- | --- |
| 仓库 | `$env:USERPROFILE\.dsh\OneFish` |
| 版本 | `v0.2.0` |
| 分支 | `dsh-0.3-compat`（基于 `main` `7b57e01`；工作树 `OneFish-work/wt-dsh-03`；验收后才会考虑合回 main，见 2026-12-23 节） |
| 数据根 | `$env:USERPROFILE\.dsh\onefish-data` |
| 插件日志 | `~/.dsh/onefish-data/logs/plugin.log` |
| DSH 会话 | `$env:USERPROFILE\.dsh\sessions` |
| DSH profile | `$env:USERPROFILE\.dsh\profiles\desktop` |
| 运行时 | Node v26.13.0 |
| 包管理 | 只装了 npm；pnpm 未安装（测试统一用 npm） |

```powershell
cd $env:USERPROFILE\.dsh\OneFish\package\onefish-core
npm test          # 47 个测试文件
npm run doctor    # 线上体检
```

架构分层（改代码前先认路）：

```text
package/onefish-core/lib/
  index.js                 # 唯一顶层 DSH 插件：API、MCP、生命周期、子组件清单
  work-sessions.js         # 工作会话编排（work_* 工具 + 完成通知）
  context-injector.js      # 开机包/时间戳/召回的 agent/pre-step 注入
  core/domain/             # 纯规则：日切、摘要、配置、manifest、reminder
  core/application/        # 用例：session / memory / idle / scheduler / components
  core/adapters/fs/        # 文件：archive、session-index、reminders、memory-space
  core/adapters/dsh/       # DSH：session-adapter、completion、component-host、component-broker
  core/index.js            # 组合根 createCore()
components/<id>/lib/       # 内部子组件（不是 DSH 插件）
```

## 2. 当前状态（已验证）

- `npm run doctor`：2026-12-17 实测**通过 12 / 提醒 0 / 异常 0**。MCP 项核对 `onefish-core` preset 里的三条 `dsh-mcp-client`（`onefish-core` / `onefish-bili` / `onefish-self-reminder`）；profile 顶层旧 `mcp-onefish-*` 残留会单独提醒。
- `npm test`：**47 个文件全绿**（2026-12-23 本机实测；含 `memory-organizer` / `memory-organizer-mcp` / `memory-tool-guard` / `day-worklog-memory` / `boot-work-line` / `work-conclusions`；新增 DSH 0.3 API 路径用例）。0.2.2 桌面仍是现役生产版本；0.3.0-rc.5 的隔离实例验证结果见 2026-12-23 节。
- 记忆/档案：以 `npm run doctor` 输出为准。2026-12-17 快照：记忆共 734 条（core 16 / active 623 / knowledge 79）、档案 34 天。
- 会话索引：active day `2026-12-17`，34 条 recent 全部 `consolidated`（2026-12-16 为 `attempts=3`，见下）。
- 日摘要：`2026-11-30` ~ `2026-12-03` 有；`11-28`、`11-29` 没有（见 §4.2）。
- 日终分域与工作记录（2026-12-06，单测覆盖）：日终先按条分「日常/工作」，整理器只吃日常集合，摘要一次调用产出两段并先写工作摘要；工作摘要再过一次结论提炼，写成 `worklog:<day>` 一条 active 记忆（3–5 条结论、≤400 字，失败降级规则压缩）；开机包在【昨天】后加一段 `【近期工作】`（最近 7 天、≤250 字）。**2026-12-16 起「记忆整理」一步改成 `onefish-memory` 分身会话，只吃 `state/memory-runs/<day>.input.jsonl` 里的日常原文**（见下）。详见 ADR-0010 与 §4.5。**2026-12-17 已用真实日终验证**：2026-12-16 在 DSH 重启后自动重试成功，详情见下节与 §4.5。
- 上下文注入：**已线上验证**。12-04 日会话日志实测 `{"onefish-boot":1,"onefish-time":20,"onefish-recall":17,"onefish-work":8}`（计数随会话继续增长，以 §6 的 zstd 脚本实测为准）。
- 工作会话：**已实际派工**——`Work · 派工链路验证（只读）` 完成并通知；registry 在 `state/work-sessions.json`。`config.json` 没有显式 `work` 段，跑默认值（enabled / maxActive=2 / waitMaxMs=90000 / notifyOwner=true）。
- 线上组件：`bili`、`self-reminder` 作为**子组件**装载成功。
- preset：`onefish-core`（对话/编排）、`onefish-work`（执行）、`onefish-memory`（日终记忆整理分身）都已注册在 `presets/onefish-core.patch.yml`；`onefish-memory` 已于 2026-12-17 实机创建 `memory-organize-2026-12-16` 会话验证（新 preset 仍需 DSH 重启/重载后才会被新会话认到）。
- MCP 条目（挂在 `onefish-core` preset 的 `plugins` 里，profile 顶层已无 MCP 段）：`onefish-core`、`onefish-bili`、`onefish-self-reminder`（自定义 web-search MCP 已删除）；worker 与 memory preset 都不挂这三条。
- QQ：组件 bundle `disabled: true`，MCP 已移除，状态文件仅留档。

### DSH 0.2.2-rc.3 / 0.3.x 双版本适配（2026-12-23）

- 实现（分支 `dsh-0.3-compat`，工作树 `OneFish-work/wt-dsh-03`）：新增 `lib/tools-compat.js`（无 DSH 依赖）做运行时探测；`work-sessions.js` 在 0.2 保持 `register(definition, {when})`，在 0.3 改为 `register(definition)` 并在 `agent/created` / `tools/change` 对所有 Agent 按 `visibleFor` 语义在 Agent scope `restrict`（非 `onefish-core` 摘 8 个工作/会话工具；core 且 workflow 关闭只留 `work_log`）。`memory-tool-guard.js` 改为 0.2 `definitions(agent)` / 0.3 `getAll(agent)` 双路，读 API 缺失 WARN、空清单与 PTC 根分别记日志，并注册 `ctx.tools.guard` 执行期兜底；白名单 5 个。没有新增 `@deepseek-ai/*` 依赖、`engines.dsh` 或 peerDependencies。`session-adapter.injectContext` 与 `lib/index.js` 的 `sessions` 捕获已删除。
- 测试：`npm test` 47 个文件全绿（2026-12-23）；新增 0.3 单参注册、`restrict` deny 集合、`getAll(agent)` 5 工具、API 缺失 WARN、空清单、PTC 告警、执行期 guard 注销/拒绝等用例；0.2 旧用例保留。
- **隔离 0.3 实例（2026-12-23，DSH 0.3.0-rc.5）**：
  - 测试环境（最终一轮）：`DSH_HOME=OneFish-work/dsh-03-final-home`，`USERPROFILE=OneFish-work/dsh-03-final/userprofile`，`ONEFISH_CORE_HOME=OneFish-work/dsh-03-final/onefish-data`（全新空目录），独立 profile `onefish-test`、端口 `43124`、工作区 `OneFish-work/dsh-03-final/workspace`；`DSH_HOME/OneFish` 和 profile 的 `node_modules/onefish-core` 都链接到工作树；没有复用主 `C:\Users\lala\.dsh` 的会话/profile/onefish-data。DSH 0.3.0-rc.5 装在 `OneFish-work/dsh-03-tooling`。
  - 环境限制：npm 安装和被启动的 DSH 都处在 **Node v26.13.0**，而 0.3.0-rc.5 的 engines 要求 `^24.22.3 || >=26.13.1`；npm 报 `EBADENGINE`。实例仍实际启动成功，但没有改系统 Node。后续应在受支持 Node 上复跑。
  - 插件激活：`工作会话工具已注册：…（getAll/restrict 0.3 路径，Native）`、`记忆整理分身执行期 guard 已启用`、`OneFish Core 已激活 v0.2.0；sessionAdapter=true`；`--dump-config` 含 `onefish-core` 行和三个 preset，无字段/包解析错误。
  - 日会话：启动后自动创建并加入 workspace（`日会话已创建：2026-12-23 / session-71d44487-c242-4388-aef8-7e6a233315fd @ onefish`，`session-index.json` 中 active，`workspaceAttached=true`）。
  - 工具可见性（测试专用 overlay 插件在 `agent/created`/`tools/change` 后防抖、另有 2 秒轮询，调 `agent.ctx.tools.getAll(agent)` 记录；非仓库文件）：**onefish-core 总 49、含 8 个工作工具；onefish-work 总 13、含 0 个工作工具；standard 总 33、含 0 个工作工具；onefish-memory 总 6 = 5 个白名单记忆工具 + `cua_run_code`、含 0 个工作工具**。`getAll` 读数为 DSH 0.3 原生 API。
  - **已知边界：`onefish-memory` 的“仅 5 个”在默认 Web profile 下不是严格成立**。DSH 0.3 的 CUA 集成以 Agent-owned scope 给每个 Agent 注册 `cua_run_code`；它不是该 Agent 从上层继承的工具，agent scope 的 `restrict` 摘不掉（DSH 文档：own registrations/inclusions stay visible）。Onefish 的 `ctx.tools.guard` 会在执行期拒绝它（单测覆盖），但模型仍会在工具目录看到它；实机日志未发起实际 `cua_run_code` 调用来验证拒绝。本次未给 `onefish-memory` 加 `tool-registry-native` allow 根：0.2.2 的 preset/依赖未验证该独立包且现有 preset 不使用它，避免破坏双版本兼容。**需主人决定**：接受 5 个白名单 + 1 个被 guard 拒绝的宿主工具，或在 0.3 部署层禁用/收敛 CUA。
  - 错误检查：DSH server 日志和 Onefish `plugin.log` 扫描无 error/warn/失败；唯一启动提示是空数据缺少本地 embedding 模型（回退 hash），与 0.3 兼容层无关。
  - PTC 未做实机运行（默认 profile 是 Native）；其检测/告警逻辑由单测覆盖。本次未改系统 Node、未触碰主 `.dsh` 生产数据。

### 记忆召回重做（ADR-0012；2026-12-19 上线 shadow，2026-12-20 核查）

- 2026-12-19 阶段 0–3 已实现并随 18:40 重载上线；阶段 4 的稳定化 / 后续上下文压缩信号待补（12-20 已有首轮性能实测，见 §4.7）；真实 `config.json` 的 `recall.mode` 与 `memory.writeGate.updateSupersede` 均显式保持 `shadow`，未切 `enforce`（代码目标默认仍是 `enforce`）。
- 开机包记忆改为单个【长期记忆】块（core + active 单池，`bootMemory.maxItems=22` / `maxChars=2700`，缺 `halfLifeDays` 时 retention=1 标 fallback，整条预算）；`session-index` 记录 `bootPackMemoryIds` / `bootPackMemoryDropped`；整包总预算 `bootMaxChars=6000`，超出先丢低 standing 记忆再走非记忆块降级。
- 每轮召回由共享 `memory.retrieve` 选候选，证据门默认：`semanticMinCos=0.72`、双通道 `0.55` + `lexical 0.55`、topic `topicMatchMinSemantic=0.67` + `topicMatchTagMaxShare=0.05`、语义 / topic 共用护栏 `semanticGuardMinAnchors=2` 或 `semanticGuardMinLexical=0.15`、降级 lexical-only `0.65` + anchors≥2；单轮 `topK=3` / `maxChars=600` / `maxItemChars=1200`，可见集 = `bootPackMemoryIds` + 12 轮冷却；query = 当前消息 + 最近 2 条用户原话（context ≤300 字、总长 ≤800 字，超限保留最新；注入前缀不参与、不进 `recentUserTexts`），硬超时 600ms。输出 `【记忆召回】` + `- [kind] 完整正文`；`topicMatch` 证据只认当前消息；context 只用于语义 / 词面等其余部分（V1，2026-12-20 定案）；semantic 分支在护栏启用时另要求 `currentAnchors >= 1`（只按当前消息计算，guard 全关跳过；R1b）；线上 shadow 只写诊断、不注入。
- 主会话新增只读 `memory_preflight`（add / update / supersede 的 gate / topic / related，正文完整）；`memory_list` 增加 `topic` / `topicCategory` / `ids` 过滤，默认仍 active + dormant；`onefish-memory` 工具面现为 5 个白名单（2026-12-23 起按 0.2 `definitions(agent)` / 0.3 `getAll(agent)` 双路读取；旧的 8 个为 0.2.2 早期版本口径）。update / supersede 正文变更与 add 共用 `memory.similarity.*`、relation 三分；target 排除，迁移 / 系统 / merge 豁免，只改元数据不触发；线上门禁仍 shadow。
- 12-19 日终：`status=consolidated`、`attempts=1`、`summaryAt=1797711319232` / `workMemoryAt=1797711402167` / `consolidatedAt=1797711405036` 均非 0、`lastError=""`；`worklog:2026-12-19` 唯一 active、含 5 条结论。3 条未修正 rejected op 留在 `state/memory-runs/2026-12-19.pending.jsonl`（均为清单校验拒绝，无非法写入；玩闹已由另一条新增记录，旧关系合并与「主动追问」偏好续期未生效）。
- 12-20 首个新会话 boot 已验证：`bootPackStatus=injected`、`bootPackChars=5807`、18 个 `bootPackMemoryIds`（含 `mem_mwcbtwbv0jwn`）、`bootPackMemoryDropped=234` 全因 `maxChars`；单个【长期记忆】块、无旧【核心记忆】/【主动记忆】、无「已截断」，18 条正文均完整（2 条内部换行按单行渲染折成空格），在 6000 字总预算内。12-19 旧会话已封存归档。
- 12-19 shadow 首日（重载后 turn 29–48）复盘：20 条决策 = `no-hit` 11 / `ok` 4（turn 40–43，本地 12-20 00:48–00:55）/ `prefix` 3 / `short` 1 / `social` 1；全程 `degraded=false`、无 timeout/error。4 个 `ok` 轮共 6 个 would-inject id，其中 4 条为陈旧/无关噪声，另 2 条为弱相关/低价值旧事。
- 2026-12-20 重载前两轮校准（N31–N36）：topic 分支与纯语义共用护栏，`topicMatchMinSemantic=0.67`、`topicMatchTagMaxShare=0.05`；补 N31–N36。第一轮 N31–N34 消掉低证据 topic / context 噪声，第二轮 N35/N36 按新会话 turn 8/9 的「待定」、B站存货、工作记录设计决策、git 教训校准到 0.67；合成 100/100、真实快照 6/6，SP1 0.6934 与 token 0.6791 保留，turn 8 不再选名字待定、turn 9 只留 token 态度。旧会话回放残留 turn 40 旧 QQ 卡（当前 archived）、turn 42 core（旧会话 `visibleIds=[]`，12-20 boot ids 已含）和一条旧事件语义条目。**仍 shadow，不切 enforce。**
- 12-20 新会话截至 12:49（旧代码 shadow 观测）：turn 2 定时记事前缀、turn 3 工作通知前缀、turn 4/5 `no-hit`、turn 6/7 工作通知前缀、turn 8 `ok` `[mem_t89_name_pending]`、turn 9 `ok` `[mem_t89_bili_inventory, mem_t89_work_record, mem_t89_token_attitude]`、turn 10 工作通知前缀；18 个 boot 可见 id，全程 `degraded=false`。
- 12-20 V1 定案复核（turn 13；06:11:29Z 重载加载 0.67 后，V1 尚未上线）：首轮 turn 13（06:11:54Z）`ok` → `[mem_reload_authorization, mem_git_branch_lesson]`。前者 sem 0.7248 / anchors2 / semantic（相关授权）；后者 sem 0.6770 / anchors2 / topic，tag `git` 只来自 context turn 9「有 git 兜底」，判噪声。定案 V1：`topicMatch` 证据只认当前消息（显式 topic 与 tag 都限当前消息）；context 只用于语义 / 词面 / anchors 等其余部分。模拟后 turn 13 只留 `mem_reload_authorization`；补 N37；合成 101/101、真实快照 6/6，既有 100+6 输出 0 差异，turn 8/9 与 12-19 四轮不变。**V1 提交后于 06:56:56Z 随重载生效；仍 shadow，不切 enforce。**
- 12-20 重载后 turn 18 复核（V1 已生效；07:00:56Z）：`ok` → `[mem_bili_fish_account_loop, mem_swearing_pact]`；两条均 semantic 门、`topicMatch=false`、`currentAnchors=0`，anchors4/2 全来自 context（T14 下午/午我/汇报/追问；T14 下午/家教），判纯 context 噪声。定 R1b：semantic 分支在护栏启用时要求 `currentAnchors>=1`（只按当前消息；guard 全关跳过），全量 anchors/lexical 与其它分支不变；补 N38。回放后 T18 清空，T8/9/13/14 与 12-19 四轮不变；合成 102/102、真实快照 6/6，既有 101+6 输出 0 差异。**仍 shadow；R1b 已提交、待下次重载。**
- 12-20 07:01:06.762Z 日志见一条 `session-index` EPERM（rename `.tmp` → `session-index.json`）：与上一轮读取 `session-index.json` 的 tool/result 事件毫秒级重叠（tool/call 07:01:06.746Z / result .766Z），Windows 读者占用使 rename 失败；同型 12-08、12-17、12-18 已有 3 次，属已知老问题。失败写入只留下 `session-index.json.7112.1797750066761.tmp`（其中 recallHistory 已含 turn18），当前索引继续推进，未见状态回退/召回丢失；暂不修。

### 留言板（2026-12-16）

- 定位：日会话里「我」自己的草稿区，只写昨天没说完的话、答应过的事、今天打算碰的话题；**不是记忆/待办/提醒**，不进检索、遗忘曲线、日终整理。
- 数据位置：当前角色 `<数据根>/characters/<角色id>/board.txt`（无当前角色时放 `<数据根>/board.txt`）；UTF-8 纯文本，整块文件就是全文，不分条目、不保存 id/day/createdAt。
- 工具：`mcp__onefish-core__board_read`（返回 `text` / `used` / `limit`）与 `mcp__onefish-core__board_write`（整块覆盖，写空串清空）（`lib/mcp-core.mjs`；worker 的 MCP 已摘，只有 core 会话能用）。
- 上限：整块 400 字，按码点计（含内部换行）。写入前 CRLF 归一成 LF、去掉首尾空白，内部内容原样保留；超过 400 字直接报错（带当前字数和上限），不自动截断、不落盘。不自动加日期、不自动过期。
- 开机包：【时间】之后、【长期记忆】之前，格式为 `【留言板】\n<原文照搬，保留内部换行>`；空板不出段；整段兜底 420 字，异常超长截断加 `…`；【使用方式】里有一行工具提示。测试见 `test/board.test.mjs`。

### 日终记忆整理分身（2026-12-16）

- 定位：日终「记忆整理」从「一次性 JSON 补全 + 校验」改成 agent 式：新建 `onefish-memory` preset 会话，让带人格卡的「记忆整理分身」自己读当天原文、查旧记忆、增删改，最后交小结。**旧 `memory.consolidate` / `memory-consolidate` 代码保留，但不再接日终路径**（只留在手动 MCP 与 `memory.test`）。
- preset：`preset-onefish-memory`（id `onefish-memory`，order 22）写在 `package/onefish-core/presets/onefish-core.patch.yml`；只装 `persona` 与 `mcp-onefish-memory` 两行。persona 写明「记忆整理分身、先 persona_get、不是陪聊、只交小结」与边界。
- MCP profile：`lib/mcp-core.mjs` 读 `ONEFISH_MCP_PROFILE`；`memory` 时只注册 5 个工具（`persona_get`、`memory_day_read`、`memory_search`、`memory_list`、`memory_apply_ops`），serverName 用 `onefish-memory`，工具全名是 `mcp__onefish-memory__<raw>`。不设 env 的 core profile 仍是原工具面（含写工具和只读 `memory_preflight`；不新增 `memory_day_read`）。DSH 的 `dsh-mcp-resources` 会给挂 MCP 的 preset 自动注入通用资源工具（`list_mcp_resources` 等）；宿主侧 `lib/memory-tool-guard.js` 在 `agent/created` / `tools/change` / 插件加载回填时，0.2 用 `tools.definitions(agent)`、0.3 用 `tools.getAll(agent)` 读发起调用的 agent 作用域里的可见工具，再按白名单用 `agent.ctx.tools.restrict` 摘掉非白名单工具，并用 `ctx.tools.guard` 注册执行期兜底；只处理 `onefish-memory`，`onefish-core` / `onefish-work` / `standard` 原样不动；有重入 guard 与失败回滚。读 API 不可用 / 可用但为空 / PTC 根分别有明确日志，见 2026-12-23 节。
- 读取素材：`consolidateDay` 分类后把日常集合写成 `state/memory-runs/<day>.input.jsonl`（只含日常，排除 onefish-* 注入消息）；`memory_day_read` 只读这个文件，`day` 必填，`offset`/`limit` 分页（默认 10、最大 50，返回 `total / offset / limit / nextOffset / records[{seq,role,text}]`）。**不回退读 archive**——没准备输入文件就报错，避免把工作串带进记忆。
- 日终编排（`session.consolidateDay` + `core/adapters/dsh/memory-organizer.js`）：维护之后、双段摘要之前，用 DSH 创建 `preset=onefish-memory` 的会话（标题 `memory-organize-<day>`），发 `buildMemoryOrganizerPrompt({day})`；**等整个 turn 到 `turn/end`** 才取最后一条助手正文，不拿中间过渡话；成功写 `state/memory-runs/<day>.md` 后才记 `memoryConsolidatedAt`；失败/超时（15 分钟）进 `failures`、整天 `pending`；无论成败都按 completion 的做法归档/关闭会话，不留活会话。无日常素材时不建会话、直接记完成。inflight 守卫沿用。
- 删除硬权限：`memory_delete` 在 memory profile 里走 `memory.removeByConsolidator()`：只能软删 active / knowledge；目标是 core 直接拒绝（原文 `core 删除需主人批准，请让主人/主会话决定`）；按逻辑日 04:00 换日每天最多 5 条；删除条目 `by=consolidator` 且带 `meta.memoryOrganizer` 标记，用于审计与计数；主会话/owner 的 `remove()` 不改语义、不占额度。add/update/supersede 不设硬上限，只在提示词里软要求（core 0–2 条、确实需要 3 条也可以）。
- 测试：`test/memory-organizer.test.mjs`（提示词、输入过滤/分页、删除硬规则、假 sessionController 的成功/失败/超时/无日常/顺序）、`test/memory-organizer-mcp.test.mjs`（memory profile 5 工具名单、`memory_day_read`、删除额度、主会话路径）与 `test/memory-tool-guard.test.mjs`（运行时只留 5 个白名单、资源工具被摘、core/work 不受影响、增量补摘、重入/回滚；2026-12-23 增加 0.3 `getAll(agent)`、API 不可用 WARN、空清单、PTC 告警、执行期 guard 用例）为新增；`preset-tools` / `mcp` / `work-sessions` / `context-injector` 跟着补断言。分类/摘要/结论仍由 `createDshCompletion`（preset `onefish-core`）提供；整理的 DSH 适配器是独立的 `createDshMemoryOrganizer`。

### 2026-12-17：契约修复、分类重试与真实验收

- **`memoryOrganizer` 契约**：适配器返回 `{ organize }` 对象，`session.consolidateDay` 之前误把它当函数调用，导致记忆整理步报 `memoryOrganizer is not a function`。现改为 `await memoryOrganizer.organize({...})`（`application/session.js`）；回归测试把**真实** `createDshMemoryOrganizer()` 的返回值直接接进 `createCore`（不再用 async 函数假包装），断言不再出现该 TypeError。
- **对话分域有限重试**：单块最多 3 次。首次只是漏条时保留已通过校验的 id→kind、**只补问漏掉的条目**；结构错误（非法 JSON、重复/未知 id、非法 kind、补分类与已分类冲突）带原因和 id 重问整块；3 次仍不通过才整天 `pending`。重试/终止日志经 `core.log` 落 `plugin.log`；`对话分域：对话分域：` 的重复前缀已修掉。`day-classify.test.mjs` 覆盖 78→77 补问成功、结构错误重问、3 次上限终止和模型调用抛错重试。
- **工具 guard 作用域（2026-12-17，0.2.2 实测）**：DSH 0.2 的 `tools.definitions(scope)` 省略 scope 只返回全局层，看不到 preset 作用域继承的工具；`lib/memory-tool-guard.js` 当时改为 `tools.definitions(agent)`（Agent 本身是 ScopeKey）。旧实现 `definitions()` 实际只能看到全局层，`onefish-memory` 的白名单当时并未真正生效。**2026-12-23 更新**：已扩展为 `definitions(agent)` / `getAll(agent)` 双路，0.3 没有 `definitions`，不再用无 scope 读全局视图；见 2026-12-23 节。
- **今日真实验收（2026-12-17 14:17–14:18，DSH 重启后自动重试）**：2026-12-16 共 177 条消息 → 日常 144 / 工作 33，3 块；创建 `memory-organize-2026-12-16` 会话（preset `onefish-memory`，turn 正常结束），其 `request/header` 当时只有 8 个白名单工具（2026-12-23 起现行白名单为 5 个）；`plugin.log` 记录 guard 本次摘 33 个、累计 33 个；生成 `state/memory-runs/2026-12-16.md`；`session-index.json` 中 12-16 为 `status=consolidated`、`attempts=3`、`lastError` 为空。重启前 attempts=2 时曾因第 1 块 78→77 漏 id 642 失败，这次是修复后的自动重试。重试后 `worklog:2026-12-16` 仍只有一条（同 id 替换），12-16 的日常/工作摘要文件未被重写。

## 3. 最近这轮做了什么

| commit | 内容 |
| --- | --- |
| `1f63b66` | `feat(onefish)`：日终记忆整理改走 `onefish-memory` 分身、新增留言板；含 `memoryOrganizer` 契约修复、对话分域有限重试、guard 按 agent scope 取工具清单及回归测试。提交时 37 files changed, +2610/−87；`main` 相对 `origin/main` ahead 1、未 push、工作区干净。 |
| `de35b91` | `docs(mcp)`：按 preset 挂 MCP 的可行性查证与风险清单 |
| `00b84c0` | `docs(worklog)`：工作记录设计草案（方案 A/B/C、四个待拍板项） |
| `a06fde9` | `fix(work)`：`deliver()` 的 followup payload 补 `id`/`role`（缺字段的 user/message 重载才报 corrupt）；管理权改按 preset 判（`onefish-core` 可管全部 worker），`ownerSessionId` 降为出处；完成通知优先投当前活跃日会话 |
| `f1e9bbb` | `work_start` 按档位选模型（`config.work.models` 的 quick/deep），走会话级 `agent.model.select()`，不碰全局默认 |
| `fd980ac` | 工作会话隔离补漏：加载时回填存量 worker + 订阅 `tools/change` 增量补摘 MCP（接 `08e7912`），带重入 guard 与记账回滚 |
| `2cadd66` | 把 `【当前时间】` 加进注入前缀表，避免时间戳被当成主人原话写进摘要/记忆 |
| `b3aca62` | ADR-0009：记录 developer/message 被 DSH 丢弃、上下文改走 agent/pre-step |
| `9a6a489` | 上下文注入改走 `agent/pre-step`：开机包/时间戳/召回不再写 `developer/message`（会被 DSH 丢弃），模型现在真的能看到 |
| `aab4091` | HANDOFF/README 记录工作会话上线 |
| `16a1046` | 工作会话：preset 拆成 `onefish-core` / `onefish-work`，新增 `lib/work-sessions.js` 与 6 个 `work_*` 工具；移除执行类工具；删除 web-search 组件与 MCP 条目 |
| `744f624` | ADR-0008 保留 `read_image` |
| `469269d` | 新增 ADR-0008：OneFish 只对话，执行交给工作会话 |
| `7fa1240` | 记忆接口加固：`maintain` 的 `day` 只认 `YYYY-MM-DD`（缺省用当前逻辑日），`POST /memory` 只透传白名单字段 |
| `7161bde` | 清掉 echo 残留的 DSH bundle 声明，修文档里的旧数据根 |
| `1bf243f` | 组件只作为 OneFish 子组件注册，删除 `onefishCore` 服务和 `componentApi` |
| `352a4ca` | 回收未知会话时不再拿“今天”去整理 |
| `0c61ead` | SDK 与 Core 的 caret 版本语义对齐（`^0.1.0` 不再接受 `0.2.0`）+ 交叉测试 |
| `e9a390f` | `/idle/config` 回写 `core.config`、分页配置生效、`readDay` 读最新 revision、`【定时记事】`过滤、记事退避不挡空闲钟、client 三处显示 |
| `9b7fb45` | broker：`agent/inbox/spliced` 归属校验、180s 看门狗、requestId 去重、外部 turn 不转发 |
| `111f476` | 能力边界：persona/memory 只读、`context` 门控 `renderPrompt`、`state:false` 不建目录、深冻结 config、id 一致性校验 |
| `66e77f3` | 缺失摘要视为未完成（修 12-01/12-02 补不出来） |
| `587057a` | completion 只取 `text` part，忽略 reasoning；摘要补跑只回看 3 天 |
| `0587826` | 旧数据补摘要失败不降级 `consolidated` |
| `6dfb94c` | P0：`complete()` 接受字符串；`consolidated` 最后写、失败退回 pending、回收后台补整理 |

## 4. 下一回合待办

### 4.1 P1（已完成 2026-12-04）

- 现状：`isLoopback` 现在是「socket `remoteAddress` + Host 头」双条件（`127.0.0.0/8`、`::1`、`::ffff:127.*`，缺 socket 按非回环），任一不满足即 403。
- 函数在 `lib/index.js:466`，测试在 `test/config-api.test.mjs`。
- 仍需确认 DSH 只听回环。

### 4.2 P2：摘要回填 `11-28` / `11-29`（可选）

- 现状：这两天被旧代码写脏后删掉了摘要，按“只回看最近 3 天”的策略没有自动补；boot pack 会退到规则提炼。`12-03` 已在新会话里正常补出摘要，只有这两天还缺。
- 如果确实要补：临时把 `lib/core/application/session.js` 里 `summaryCutoff` 的 `-3` 放宽到 `-6`，重载插件跑完再改回；不要直接手写 `.summary.md`（`sourceHash` 对不上会被覆盖）。
- 优先级低：boot pack 只读“昨天”，这两天不会再用到。

### 4.3 P2：QQ 组件残留（未跟踪，disabled）

- `components/qq/` 仍是旧模型：导出 `apply` / `inject`、`package.json` 里有 `dsh.bundle`、README 提 `ctx.onefishCore.components.register`。
- 该目录**不在 git 里**、bundle 已 `disabled: true`；只有恢复 QQ 线时才需要按子组件模型改写（参照 `components/bili`）。

### 4.4 P3：其他

- `docs/reviews/*` 里的 `~/.dsh/onefish-core` 是历史评审快照，**不要改**。
- 子组件清单硬编码在 `lib/index.js:135-138`：新增组件要同时改清单 + 文档，这是有意的（见 §5）。
- `components/self-reminder` 的 MCP 进程通过 junction 引用 `package/onefish-core`（`npm ls` 里是 Junction），改 Core 后 MCP 进程要重启才生效。
- `core/adapters/dsh/session-adapter.js` 的 `injectContext()` 已于 2026-12-23 删除（文本型 developer/message 模型看不到；对应测试一并删除）。文本上下文统一走 `lib/context-injector.js` 的 `agent/pre-step` 注入；不要再恢复用 `sessions.get().append('developer/message', ...)` 的旧注入路径。

### 4.5 P2：工作会话的后续

- **已完成（2026-12-04 09:59）**：实测 `work_start → 完成通知 → work_read` 全通。
- **work_read 分页与完整输出（2026-12-04）**：`work_read` 支持 `offset` / `totalChars` / `nextOffset` 分页，单条不再截断到 1200 字，`maxChars` 上限 32000；工作会话结束时把本 turn 全部助手输出落到 `state/work-results/<sessionId>-<turn>.txt`，完成通知里附「完整输出（本 turn）：<路径>」。
- **设置页**：v1 只有 `config.json` 的 `work` 段（`defaultCwd` / `maxActive` / `waitMaxMs` / `notifyOwner`），当时没有 UI。2026-12-25 重做配置页后按反馈独立成顶层「工作」页签（顶栏顺序：概览 / 人格 / 记忆 / 空闲钟 / 工作 / 配置 / 会话 / 组件 / 自检）：页面承载 `work` 全量 14 项（8 个派工 / 会话参数 + `work.models` 默认 quick/deep 的 6 个属性），provider / model / reasoningEffort 只从 DSH 实时模型目录下拉选择（新只读 API `GET /dsh-onefish-core/api/work/model-catalog`，等价于 DSH Models 页 catalog；llm 不可用返回 `unavailable + error`；旧配置值不在目录时标成「当前配置」保留，目录不可用时不退回文本输入）；档位最多 8 个可增删、空 `reasoningEffort` 省略；保存只提交 `work` 段，成功后同步 config/workDraft 并合并回 configDraft，需重启插件生效。配置页缩为 6 组 106 项：127 = 106（配置）+ 7（空闲钟）+ 14（工作）。
- **逐 agent 隔离（已实现 2026-12-04；2026-12-23 扩到 0.3 工作工具）**：`work-sessions.js` 的 `register()` 监听 `agent/created`，0.2 对 `onefish-work` 用 `agent.ctx.tools.restrict({ deny })` 摘掉 `mcp__onefish-core__` / `mcp__onefish-bili__` / `mcp__onefish-self-reminder__` 前缀工具和 `list_mcp_resources` / `list_mcp_resource_templates` / `read_mcp_resource`；per-agent try/catch，WeakMap 去重；preset 投影优先、`session.header.agentPreset` 兜底。**0.3 没有 `definitions`，`register` 改为单参；除上述 MCP 兜底外，还对所有存活 Agent 在 Agent scope 对 8 个工作工具做 deny（非 `onefish-core` 全摘；`onefish-core` 且 `work.enabled=false` 只留 `work_log`）**。
- **隔离边界与风险**：`restrict` 只摘工具、摘不掉提示词。三条 MCP 已于 2026-12-10（commit `3e8de28`）迁入 `onefish-core` preset，profile 顶层段已删除；新 worker 不再继承 MCP 工具与 `dsh-mcp-resources` 的服务器名单段。`work-sessions.js` 的 `restrict` 保留作存量会话和旧配置回流兜底，全局视图为空时自然不命中；0.3 下它还是 8 个工作工具可见性的唯一限制路径。原先的两个漏口（重载前已存活的会话不补摘、MCP 重连后的新工具名不在 deny 快照里）已于 2026-12-05 修掉，见下一条。
- **补漏（已实现 2026-12-05；2026-12-08 插件日志已见回填 20 个存量 worker）**：`register()` 订阅 `tools/change`，并对 `ctx.agents.list()` 里命中 `onefish-work` 的存量 agent 回填一次（堵「加载前已存活」）；每次只把**新增**的工具名交给 `restrict`（差集，不重发全名单），MCP 重连后新注册的名字由下一次工具事件补摘（堵「新工具漏出」）；`sweeping` 挡住 `restrict` 自己触发的同步重入，先记账再 `restrict`、抛错时回滚这一批以便下次事件重试；0.2 下非 `onefish-work` 会话连工具清单都不读；**0.3 下为判断 PTC/空清单并对所有 Agent 摘工作工具，会读 `getAll(agent)`，但非主会话仍会被摘 8 个工具**。机制、源码行号、方案对比与未确认项见 `docs/work-isolation-gaps.md`。
- **管理权（2026-12-05）**：`requireMainCaller()` 按 `presetIdOf(exec.agent) === 'onefish-core'` 验身份，不再要求 `ownerSessionId` 相同；`work_status` / `session_list` 无参时列全部 worker；`noticeTarget()` 的回退链是「当前活跃日会话 → 出处会话 → pendingNotice」。插件已重载并实际派工使用 `work_*`；跨会话管理由单测覆盖，未单独做线上验证。测试见 `test/work-sessions.test.mjs` 的管理权段。
- **模型选择（已实现 2026-12-05；2026-12-17 核对 `state/work-sessions.json` 有 quick 7 / deep 21 条真实 worker 记到不同 model/provider/reasoningEffort）**：`work_start` 新增 `model` / `provider` / `reasoningEffort` 三个可选参数；档位配在 `config.work.models`（默认 `quick` = `opencode-go/glm-5.3-flash` / `low`，`deep` = `opencode-go/deepseek-v4.1-flash` / `max`），`config.work.defaultModel` 为空则跟随全局默认。**不使用 `sessionController.selectModel`**：它在写会话之外还会把选择持久化成全局默认（`dsh-api-session-controller/src/commands.ts:180-184` → `dsh-agent-default-model` 的 `saveSelection` → `config-editor` 写 `profileContext.patchPath` 里 `agent-default-model` 那一行），一次轻活的选择会连带改掉之后所有会话的默认模型。改用 `agents.get(id).model.select()`：只 append 一条会话级 `model/selection`，不碰 profile；代价是它不做校验（`dsh-agent/src/runtime-types.ts:63-71` 写明由调用方负责可用性与能力校验），因此在 `sc.create()` 之前先用 `ctx.llm` 校验 provider/model/effort，非法请求不建会话、不建目录。选模型发生在 `create` 之后、`prompt` 之前；`select` 失败不影响任务，只记日志、返回值写明「未生效」、状态按默认记录。
- **工作记录（已实现 2026-12-06，单测覆盖）**：设计见 `docs/adr/0010-work-log-and-split-summary.md`。明细落 `<数据根>/work/log/<day>.jsonl`（append-only；规则在 `lib/core/domain/work-log.js`，读写在 `lib/core/adapters/fs/work-log.js`），日终工作摘要写同目录 `<day>.summary.md`；`work_log` / `work_log_note` 只对 `onefish-core` 可见。
- **日终顺序（已实现 2026-12-06；2026-12-16 起记忆整理一步改为分身会话）**：分类（`application/classify.js`）→ 记忆维护 → 记忆整理（`onefish-memory` 会话，只吃 `state/memory-runs/<day>.input.jsonl` 的日常原文，等 turn/end 后存 `<day>.md`）→ 双段摘要（一次调用，先写工作摘要后写日常）→ 结论提炼（`application/work-conclusions.js`，completion 通道的第 3 次调用）→ 写 `worklog:<day>` 一条 active 记忆（3–5 条结论、「；」连接、≤400 字；提炼失败/输出不合格降级为工作摘要规则压缩 200 字、不 pending）。条目写失败只让当天 `pending`，下次重跑不重写摘要、只补条目（索引 `workMemoryAt` 记账）。completion 通道仍有工作记录 3 次调用、无记录 2 次，另加一次记忆整理分身会话。
- **开机包（已实现 2026-12-06）**：【昨天】之后加一段 `【近期工作】`：最近 7 天（含昨天、昨天在最上）有记录的天一天一行 `MM-DD · N 个 worker（done a / failed b / stopped c[，+ manual m]）· 最后：<标题>`；最多 7 行，整段含标题 ≤250 字，超长从最旧的行砍、只剩一行仍超长则截断加「…」；数据只读 `<day>.jsonl`。`N` 按 `sessionId` 归并（同一 worker 多 turn 只算一个，状态/标题取最新 turn），`source=manual` 或无 `sessionId` 的记录单列 `+ manual m`、不进三个桶；无记录不 push。开机包记忆单池跳过 `meta.worklog === true` / `worklog:<day>` 的条目（旧 `activeBlock` 已由单块【长期记忆】取代；boot 按条目身份排除），该条目仍进 list / `memory_search` / 每轮召回。
- **已验证（2026-12-17）**：真实日终在 DSH 重启后自动重试完成（2026-12-16：分类 177 条→日常 144 / 工作 33、`memory-organize-2026-12-16` 会话、`state/memory-runs/2026-12-16.md`、`session-index` `consolidated`/`attempts=3`）。12-17 05:53 的开机包也已整段注入（5535 字，含【留言板】【昨天 2026-12-16】【近期工作】【主动记忆】）。跨角色查历史目前仍只有 `work_log` 工具，没有 UI；分域与结论质量仍需人工抽检。

### 4.6 P2：ADR-0012 shadow 首日残噪（topic 护栏校准；语义残留待下轮）

- 2026-12-19 重载后至 12-19 封存（12-20 早间复盘；`ok` 的 turn 40–43 在本地 12-20 00:48–00:55）：4 轮 `ok` / 6 个 would-inject id，其中 4 条为陈旧/无关噪声（3 条经 topic 低配 tag / anchors=2 边缘语义门放行，含旧会话 boot 可见集为空的那条 core 重复；1 条由前两轮 context 带入相关词后走 topic 门），2 条为弱相关/低价值旧事。**12-20 两轮校准：先由 topic 分支共用护栏并补 N31–N34（98/98、快照 6/6）；再按新会话 turn 8/9 补 N35/N36、把 `topicMatchMinSemantic` 0.65→0.67（100/100、快照 6/6；SP1 0.6934、token 0.6791 保留）；仍 shadow，不切 enforce。** 旧会话回放残留 turn 40 旧 QQ 卡（当前 archived）、turn 42 core（新会话 boot 已含）和一条旧事件语义条目；turn 41 / turn 42 topic / turn 43 / 12-20 turn 8「名字待定」/ turn 9 B站·工作记录·git 教训的命中均不再保留。12-20 新会话截至 12:49 的旧代码观测：turn 8 ok `[mem_t89_name_pending]`、turn 9 ok `[mem_t89_bili_inventory, mem_t89_work_record, mem_t89_token_attitude]`、turn 10 工作通知前缀；18 个 boot 可见 id，可见集已记录。
- 12-20 重载后 turn 13 又见 context 的 tag `git` 带入旧教训；定 V1 收窄 `topicMatch` 证据只认当前消息（N37；模拟后只留 `mem_reload_authorization`，合成 101/101、快照 6/6，既有 100+6 输出 0 差异，turn 8/9 与 12-19 四轮不变）。V1 于 06:56:56Z 重载生效；turn 18 又见两条纯 context 噪声（`mem_bili_fish_account_loop` B站鱼群 + `mem_swearing_pact` 骂人约定；semantic、全量 anchors 来自 context、`currentAnchors=0`），定 R1b：semantic 护栏启用时至少一个当前消息 anchor，补 N38（回放后 T18 清空，T8/9/13/14 与 12-19 四轮不变；合成 102/102、快照 6/6，既有 101+6 输出 0 差异）。仍 shadow；R1b 代码已实现、待下次重载。

### 4.7 2026-12-20 运行定案（baseline / writeGate / 性能）

- **Baseline 不重拍**：当前 782 条 vs 迁移时 baseline 776 条；baseline 的 776 个 id 全在。`missing-baseline` 6 条均为迁移后新增——`mem_<新增1>`、`mem_<新增2>`、`worklog:2026-12-18`（12-19 早间 / 日终前），`mem_<新增3>`、`mem_<新增4>`、`worklog:2026-12-19`（12-19 日终，12-20 凌晨补齐）。另 46 条时间戳变化（43 个 id：`updatedAt` 43、`lastConfirmedAt` 3）均晚于 baseline，属迁移后正常业务；`validate` 是迁移时一次性对账，不作常规体检。已只读核对，不重拍 baseline、不写数据。
- **WriteGate shadow 继续**：audit `changes.jsonl` 中 shadow 记录 21 条，全部为 metadata-only（`similarityGate="skipped:metadata-only"`、`candidates=0`）；正文变更 `update` / `supersede` 进入 shadow 门禁的记录 0 条，`wouldReject` 0 条。当前无样本可评估误拒率，继续 shadow，待真实正文变更样本再考虑 enforce。
- **性能实测（2026-12-20，临时副本）**：条件为当前 782 条、498 条 active core+active、真实 bge-small-zh-v1.5、Node v26.13.0、配置 shadow。recall 预热 p50 40.50ms / p95 44.00ms（4 query × 10 次，max 47.56ms），冷首调 351.39ms（decision=ok、degraded=false），预热 p95 ≤120ms 目标达标且冷调用在 600ms 硬超时内；boot 预热 p95 16.98–20.04ms（两次运行，p50 16.05–17.48ms），冷首调 38.40–50.13ms（独立 fresh-process 为 50.13ms）。**boot 冷启动未达 <20ms 目标**；开机包一天一次，暂不优化，保留实测记录。详见 ADR-0012「性能与延迟」。

## 5. 不要踩的坑

1. **组件是子组件，不是 DSH 插件**：`onefish-core` 是唯一顶层 bundle；组件由 `registerChildComponents` 动态 import 工厂。不要恢复 `ctx.onefishCore` / `apply` / `inject` / `dsh.bundle`。
2. **记忆整理状态机**：`consolidated` 只在档案、对话分域、记忆维护、记忆整理（`onefish-memory` 会话）、双段摘要和 `worklog:<day>` 工作记忆条目都成功后写；任一步失败退回 `pending` + `lastError`。**结论提炼失败/输出不合格只降级，不算失败**（#18）。旧的“已整理但摘要失败”天只补摘要，不重跑模型。
3. **自动补摘要只回看 3 天**：`runPending` 的 `summaryCutoff`，避免每次启动重跑历史模型调用。
4. **completion 只取 `text` part**：`assistant/message` 里混着 `reasoning`，取错就会把思考过程写进摘要。
5. **broker 归属**：靠 `agent/inbox/spliced` 的正文匹配，用户自己在界面发的 turn 不能转发给频道；auto 模式 180s 看门狗；同一 `requestId` 只投递一次。
6. **DSH 事件契约**：`developer/message` 只用于工具声明更新块，且必须落在 open turn/step；纯文本上下文不要走它（见 #11）。`session/event` 回调里 append 要 `queueMicrotask` 延后。
7. **回收（retire）不等于丢掉**：归档后后台补 `archiveDay` + `consolidateDay`，仅 `autoConsolidate` 时执行。
8. **不要动**：`components/qq/`（未跟踪、disabled）、`scripts/`（git 忽略）、profile 的 `cordis.patch.yml`（三条 MCP 已迁入 `onefish-core` preset，setup 脚本只清理旧残留，别再往 profile 顶层写 MCP）。
9. **工作会话是 Host 模块，不是 component**：`lib/work-sessions.js` 需要 `sessionController` / `agents` / `tools` / `workspaceRegistry`，component 的 scoped handle 拿不到；不要为了“统一组件模型”把它塞进 `components/`。
10. **work_* 的可见性与管理权都按 preset 判**：0.2 可见性靠 `agentPresets.presetForSession(session) === 'onefish-core'`（preset 改动只影响新会话，12-04 起的新日会话已带 `work_*`）；0.3 改为 `register(definition)` 单参后，在 `agent/created`/`tools/change` 对 Agent scope 做 `restrict`，规则相同（非 core 摘 8 个，core 且 workflow 关闭只留 `work_log`）。管理权在执行时再验一次身份：凡是 `onefish-core` 调用方都能管理**所有** worker，非 core 一律拒绝——所以「昨天的 worker 今天管不了」不会再出现。`ownerSessionId` 只是**出处**，不决定谁能操作；它同时是完成通知的兜底地址（优先投当前活跃日会话 `core.session.current()`，见 §4.5「管理权」）。
11. **`developer/message` 不能传文本上下文**：DSH 的 `projectToolUpdates` 只保留工具声明更新，文本型 `developer/message` 在轨迹里可见但不会进入模型请求。开机包/时间戳/召回统一走 `lib/context-injector.js` 的 `agent/pre-step` 注入（ADR-0009）；`session-adapter.injectContext` 已于 2026-12-23 删除。12-04 的会话日志已确认 1 条 boot / 8 条 time / 5 条 recall / 2 条 work 通知，均为 `user/message`（source kind `onefish-*`）。
12. **`agent.followup()` 必须传完整 `UserMessage`**：`id` + `role: 'user'` + `content` + `source`。缺 `role` 的 `user/message` 在 append 时不报错（`dsh-session` 只在加载/adopt 时校验消息形态），重载会话才报 `stored session … failed validation: message must have role "user"`；profile 里的 `dsh-context` 只会补 `id`、不补 `role`，别依赖。**DSH 的 `followup` README 示例只写 `content/source`，不要照抄**；按 `lib/context-injector.js` 的 `contextMessage()` 造型写，`test/work-sessions.test.mjs` 有 payload 断言。
13. **`space` 不参与注入过滤**：往记忆里写非 `master` 空间的条目，只要 `tier` 是 `core`/`active`，照样进开机包和每轮召回。要隔离得改读路径，别指望 `space` 字段。
14. **MCP 迁移已完成**：三条 MCP 已挂在 `onefish-core` preset 的 `plugins` 里（commit `3e8de28`），profile 顶层不再有 MCP 段；worker 不再继承，`standard` 也不再获得这三条。`work-sessions.js` 的 `restrict` 保留作存量会话/旧配置回流兜底；别把 MCP 挂回 profile 顶层。preset 挂载失败是终态，改 preset 前仍先看 `docs/mcp-preset-isolation.md` 的风险说明。
15. **日终整理器只吃日常集合**：`consolidateDay` 按分类结果（逐条 id / `dailyIds`）过滤 events；2026-12-16 起整理器换成 `onefish-memory` 分身，素材写成 `state/memory-runs/<day>.input.jsonl`（只写日常、过滤 onefish-* 注入），提示词也写死只整理日常。工作对话与 `work/log/<day>.jsonl` 都不进整理器；`memory_day_read` 只读这个输入文件，**没有 archive 回退**。分类单块最多尝试 3 次：只漏条只补问缺的、结构错误带原因重问整块，3 次仍失败才让整理分身与摘要一起跳过并 `pending`；日志进 `plugin.log`。改分域或整理器输入时别把工作集合漏回去（`test/day-worklog-memory.test.mjs` / `test/memory-organizer.test.mjs` 有断言）。
16. **`worklog:<day>` 是系统条目**：日终写入（`domain/worklog-memory.js`），id 固定、同 id 写入即替换；正文优先用结论提炼的 3–5 条结论（「；」连接、≤400 字），提炼失败/不合格才降级成工作摘要规则压缩 200 字。开机包记忆单池跳过 `meta.worklog === true` / `worklog:<day>`（旧 `activeBlock()` 已由【长期记忆】单池取代），但它仍进 list / `memory_search` / 每轮召回。整理器对 `worklog:` 前缀只读：`validateConsolidateOps` 拒绝、`applyConsolidateOps` 与 `memory.applyConsolidation` 跳过（`worklog-entry-readonly`）。写记忆时别把 `meta` 丢了，否则结论清单会重新挤进【长期记忆】。
17. **开机包【近期工作】只读 jsonl 明细**：不要改成读 `<day>.summary.md`（会撑掉 250 字和 `bootMaxChars` 预算），也不读 `worklog:` 记忆条目，更不要按 `state/work-sessions.json` 统计（有 60 条裁剪）。段落由 `application/boot-pack.js` 的 `recentWorkSection` 生成：最近 7 天（含昨天，昨天在最上）有记录的天各一行、最多 7 行、整段含标题 ≤250 字，超长从最旧的行砍、只剩一行仍超长才截断加「…」；无记录不 push。**计数按 `sessionId` 归并**：一条记录只是一个 worker 的一个 turn，同一 worker 多轮不能重复计数；`source=manual` / 无 `sessionId` 单列 `+ manual m`，不进 done/failed/stopped。
18. **结论提炼是 completion 通道的第 3 次调用**：位置在双段摘要写成功之后、写 `worklog:<day>` 条目之前（`application/work-conclusions.js`，`complete` 通道与分类/摘要共用；与记忆整理分身会话是两条线）。输出必须 3–5 条、每条 ≤60 字；解析或调用失败**只降级**成规则压缩，不能进 `failures`、不能让当天 `pending`（`test/work-conclusions.test.mjs` 有断言）。别把它挪到摘要之前或并进摘要调用：摘要失败语义必须保持 `pending`，无工作记录的天不跑这次调用（completion 调用次数：有记录 3 / 无记录 2）。
19. **记忆整理分身工具面是双保险**：preset YAML 只挂 `persona` + `mcp-onefish-memory`，运行时 `lib/memory-tool-guard.js` 还会按白名单只保留 5 个 `mcp__onefish-memory__*` 工具，摘掉包括 DSH 自动注入的 `list_mcp_resources` 在内的所有非白名单工具；并用 `ctx.tools.guard` 增加执行期兜底。该 guard 只认 `onefish-memory`，不要扩展到 `onefish-core` / `onefish-work`；它和 `work-sessions.js` 的 worker 工具隔离各自独立记账、各自重入 guard。`memory-tool-guard.test.mjs` 覆盖只留 5 个、core/work/standard 不受影响、增量补摘、重入与回滚，以及 0.3 `getAll`/API 缺失/空清单/PTC/执行期 guard；`work-sessions.test.mjs` 另覆盖 0.3 单参注册与所有 Agent 的 deny 集合。
20. **读 agent 可见工具必须传 scope，且 API 随 DSH 版本变化**：DSH 0.2 的 `tools.definitions(scope)` 省略 scope 只返回全局层，必须 `definitions(agent)` 才能看到 preset 作用域继承的工具；DSH 0.3 移除了 `definitions`，改调 `getAll(agent)`（Agent 本身是 ScopeKey），否则白名单/隔离读不到 preset 继承工具。`work-sessions.js` 的 0.2 旧 MCP 兜底仍刻意使用无参 `definitions()` 读全局（兼容旧布局），0.3 则用 `getAll(agent)`；两者不要互相照抄。两个 API 都缺失时必须 WARN，不能当作「真的没有工具」。2026-12-17 的 0.2.2 实测（摘 33 个、只剩当时 8 个工具）是历史记录；现行白名单为 5 个，0.3 适配见 2026-12-23 节。

## 6. 验证与排查

重载插件（不重启 DSH）：

```text
plugin_manager set_plugin include:onefish-core enabled=false
plugin_manager set_plugin include:onefish-core enabled=true
```

> **新 preset `onefish-memory` 不会自动生效**：`presets/onefish-core.patch.yml` 是 bundle patch，HMR 只盯 profile patch，不盯 bundle patch。必须**完全重启 DSH**，或用上面 `plugin_manager` 关开一次触发 profile 重组，才认这个 preset；只保存文件不会生效。已有 core/worker 会话保留旧工具面，新的整理会话才会用新 preset。若整理会话创建失败，先看 DSH 日志里 `agent preset onefish-memory` 是否 broken。

只读核对（不需要 DSH 鉴权）：

```powershell
# 摘要与索引
Get-ChildItem $env:USERPROFILE\.dsh\onefish-data\archive\digests -Filter *.summary.md
Get-Content $env:USERPROFILE\.dsh\onefish-data\state\session-index.json -TotalCount 40

# 插件日志
Get-Content $env:USERPROFILE\.dsh\onefish-data\logs\plugin.log -Tail 20

# 记忆整理分身的输入/小结（2026-12-17 已生成 2026-12-16 的真实输入/小结；不要手改输入文件）
Get-ChildItem $env:USERPROFILE\.dsh\onefish-data\state\memory-runs -Filter *.input.jsonl
Get-ChildItem $env:USERPROFILE\.dsh\onefish-data\state\memory-runs -Filter *.md
```

验证记忆整理改动（不触发真实日终、不碰真实数据，全部用临时 home）：

```powershell
cd $env:USERPROFILE\.dsh\OneFish\package\onefish-core
node test/memory-organizer.test.mjs       # 提示词/输入过滤分页/删除硬规则/假会话编排
node test/memory-organizer-mcp.test.mjs   # memory profile 工具名单/memory_day_read/删除额度
node test/memory-tool-guard.test.mjs      # 运行时工具面白名单/按 agent scope 取工具清单/core+work 不受影响
npm test                                  # 47 个文件
```

只读 Node 检查（在 `package/onefish-core` 下）：

```js
node --input-type=module -e "
import { createCore } from './lib/core/index.js';
const core = createCore({ home: process.env.USERPROFILE + '/.dsh/onefish-data', repoRoot: process.env.USERPROFILE + '/.dsh/OneFish' });
console.log(core.idle.status().firedToday, core.reminders.pendingDue({ at: Date.now() }));
"
```

核对上下文注入是否真的落盘（会话日志是 zstd）：

```js
node --input-type=module -e "
import fs from 'node:fs';
import zlib from 'node:zlib';
const file = process.argv[1];
const text = zlib.zstdDecompressSync(fs.readFileSync(file)).toString('utf8');
const counts = {};
for (const line of text.split('\n')) {
  if (!line) continue;
  const row = JSON.parse(line);
  const event = row.event || row;
  const kind = event?.data?.source?.kind || '';
  if (kind.startsWith('onefish-')) counts[kind] = (counts[kind] || 0) + 1;
}
console.log(counts);
" "$env:USERPROFILE\.dsh\sessions\<workspace-slug>\session-<id>\session.v4.jsonl.zstd"
```

> 注意：`http://127.0.0.1:<port>/dsh-onefish-core/api/*` 需要 DSH 的登录态，`curl` 会 401；验证接口用设置页或直接调 Core。

症状 → 入口：

| 症状 | 先看 |
| --- | --- |
| 摘要没生成 | `archive/digests/*.summary.error.md`；`session-index.json` 的 `summaryAt` / `lastError` |
| 开机包没注入 | 索引 `bootPackStatus`（`pending` 等下一次 pre-step；`injecting` 超过 1 分钟会被恢复）；`plugin.log` 里的上下文注入失败日志 |
| 组件没起来 | `plugin.log` 的“子组件加载失败/启动失败”；`GET /api/components` 或设置页组件页 |
| 定时记事不发 | `reminders.json` 的 `retryAt` / `leaseUntil`；`pendingDue().claimable` |
| 记忆维护报错 | `audit/` 下当天文件；`plugin.log` 的“记忆维护” |
| 工作会话没建起来 / 没通知 | `plugin.log` 的“工作会话”行；`state/work-sessions.json` 的 `status` / `pendingNotice`；`config.work.enabled` 与 profile 里 `preset-onefish-work` 是否 active |
| 记忆整理分身没跑起来 / 当天 pending | `plugin.log` 的“对话分域重试/失败”与“记忆整理分身工具面已收紧”行（适配器自身的会话日志走宿主 console，不落 `plugin.log`）；`state/memory-runs/<day>.input.jsonl` 与 `<day>.md`；`state/session-index.json` 的 `memoryConsolidatedAt` / `lastError` / `attempts`；确认已重启/重载 DSH 认到 `onefish-memory` preset |
| 模型看不到开机包/时间戳/召回 | 用上面的 zstd 脚本确认日志里 `source.kind` 是否为 `onefish-*`；再看 `plugin.log` 的“上下文注入已启用”和失败日志；确认会话 preset 是 `onefish-core` 且是活动日会话 |

## 7. 加一个新组件的步骤

1. `components/<id>/lib/index.js` 导出 `MANIFEST`（用 `@onefish/component-sdk` 的 `validateManifest`）和 `create<X>Component()`。
2. 在 `package/onefish-core/lib/index.js:135` 的子组件清单里登记 `{ id, factory, path }`。
3. 如果需要 MCP 工具，单独写 `lib/mcp.mjs`；MCP 条目挂进 `presets/onefish-core.patch.yml` 的对应 preset（**不要**往 profile 顶层写），并让该组件 setup 脚本只清理旧 MCP 残留——**不要**加 `dsh.bundle`。
4. `components/<id>/cordis.patch.yml` 只写“这不是独立 bundle”的注释（照抄 bili）。
5. 测试：组件自己的 `npm test` + Core 的 `npm test`。
