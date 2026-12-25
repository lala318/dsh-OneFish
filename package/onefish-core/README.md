# OneFish Core

当前版本：**v0.2.1**

最小可运行核心：人格 / 记忆 / 日会话生命周期，直接在 DSH 原生对话窗口里使用。

## 装什么

- 顶层 DSH 插件宿主：`onefish-core`（OneFish profile 中唯一的顶层 bundle）
- 内部子组件：Core 从 `components/*/lib/index.js` 装载B站与自用定时记事，并注册到 Core component registry；它们不是独立DSH bundle
- Core MCP server：`lib/mcp-core.mjs`（memory_* / memory_archive_search / memory_maintain / board_read / board_write / idle_* / persona_get / session_get；主会话另有只读 `memory_preflight`）；`ONEFISH_MCP_PROFILE=memory` 时只注册记忆整理工具集 5 个：`persona_get`、`memory_day_read`、`memory_search`、`memory_list`、`memory_apply_ops`（不含 preflight）
- B站与定时记事的 MCP 客户端也挂在 `onefish-core` preset 里；这不等于组件包进入 profile bundles。preset 里的 MCP `command` 用 PATH 中的 `node`，仓库/数据路径用 `!!js` 在加载时从 `DSH_HOME` / `USERPROFILE` 派生，不写死本机路径；`node` 不在 PATH 时 MCP 不会加载
- agent preset：`onefish-core`（对话/记忆/频道/编排）、`onefish-work`（执行：读写文件、命令、后台任务、完整 web）与 `onefish-memory`（日终记忆整理分身；新 preset 需重启/重载 DSH 才认）
- 工作会话工具 8 个：`session_list`、`work_start`、`work_send`、`work_status`、`work_read`、`work_stop`、`work_log`、`work_log_note`（只对 `onefish-core` preset 可见；`work.enabled=false` 时只有 `work_log` 保留）
- 记忆整理分身工具面兜底：0.2 用 `tools.definitions(agent)`，0.3 用 `tools.getAll(agent)` 读取当前 agent 作用域可见工具；再用 `tools.restrict` 只保留 5 个 `mcp__onefish-memory__*` 白名单工具，并用 `ctx.tools.guard` 做执行期兜底。只处理 `onefish-memory`，不影响 core/worker。2026-12-17 的 8 个工具计数是 0.2.2 旧版实测；现行白名单为 5 个，2026-12-23 起覆盖 0.2.2 与 0.3.x 双版本

## DSH 0.2.2-rc.3 / 0.3.x 双版本兼容（2026-12-23）

同一份 `onefish-core` 同时支持 DSH 0.2.2-rc.3（现役桌面）与 0.3.x（当前验证目标 `0.3.0-rc.5`）；不新增 `@deepseek-ai/*` 依赖、不写 `engines.dsh` 或 DSH `peerDependencies`。

- **版本判别**：注册时看 `typeof ctx.tools?.definitions === 'function'`。0.2 有 `definitions`，0.3 移除该 API、改用 `getAll`。
- **8 个工作/会话工具**：
  - 0.2：`register(definition, { when })` 保持原行为。
  - 0.3：`register(definition)` 单参；在 `agent/created` 与 `tools/change` 的 sweep 中，对每个存活 Agent 按 `visibleFor` 语义在 Agent scope 调 `restrict({ deny })`：非 `onefish-core` 摘全部 8 个；`onefish-core` 且 `work.enabled=false` 只保留 `work_log`（摘其余 7 个）；启用时全保留。
  - `requireMainCaller()` 执行期校验不变；增量 deny、重入保护、失败回滚与日志保留。
- **读可见工具**：0.2 用 `definitions(agent)`（work-sessions 的旧 MCP 兜底保留无 scope 的 `definitions()` 全局视图）；0.3 用 `getAll(agent)`。两个 API 都不存在时打 `WARN`；「API 可用但返回空」有独立日志，不再混淆。旧 MCP 兜底仍会在 `onefish-work` 上补摘三组 onefish MCP 与三个资源工具。
- **记忆整理分身**：白名单 5 个 `mcp__onefish-memory__*`；3.x 的 `getAll(agent)` 只返回 `run_code` 时判断为 PTC 根迹象，显式说明不支持且不把 `run_code` 交给 `restrict`。
- **Native only / PTC 暂不支持**：默认 `dsh-base` 使用 Native 根，OneFish 的可见性逻辑按 Native 实现。若检出 PTC 根（`getAll(agent)` 仅 `run_code`），日志明确写 `PTC 暂不支持`；执行期 guard 会拒绝 onefish-memory 的非白名单调用（包括 `run_code`），可见性不是 PTC 支持承诺。
- **已知边界（0.3 Web 默认 profile 的 CUA）**：宿主 CUA 集成以 Agent-owned scope 给每个 Agent 注册 `cua_run_code`；它不属于该 Agent 从上层继承的工具，`agent.ctx.tools.restrict` 摘不掉。因此 `onefish-memory` 的 `getAll(agent)` 在默认 Web profile 下是「5 个白名单 + `cua_run_code`」；执行期 `ctx.tools.guard` 会拒绝这个非白名单工具，但模型工具目录里仍看得到它。若要严格只显示 5 个，需要宿主层关闭/收敛 CUA，或给 preset 加 `tool-registry-native` allow（0.2.2 侧尚未验证，因此未在本次改动中加入）。
- **测试**：`npm test` 47 个测试文件，既有 0.2 `definitions` + `when` 用例，也有 0.3 单参 `register`、Agent scope `restrict` deny 集合、`getAll(agent)` 白名单、API 缺失 WARN、空清单、PTC 告警、guard 注销等用例。
- **隔离实测（2026-12-23，DSH 0.3.0-rc.5）**：用独立 `DSH_HOME`/profile/端口 `43124`、全新空 `ONEFISH_CORE_HOME`；插件从本工作树链接。0.3 路径激活、三个 preset 解析、日会话自动创建均成功；`getAll(agent)` 记录为 core 总 49（含 8 个工作工具）、work 总 13（0 个工作工具）、standard 总 33（0 个工作工具）、memory 总 6（5 个白名单 + 上述 `cua_run_code`，0 个工作工具）。实例在 **Node v26.13.0** 上启动成功，但该版本低于 0.3.0-rc.5 的 engines 要求（`^24.22.3 || >=26.13.1`），只能作非受支持环境的兼容性观察。详见 `docs/HANDOFF.md`。

## 暂不参与的组件

QQ、桌宠、语音、桥接、SnowLuma 当前不由 Core 装载。可选组件源码位于 `components/*`，由Core host的内部组件清单控制。

## 目录边界

```text
lib/core/
├─ domain/        # 纯规则：日切 / 摘要 / 配置归一化
├─ application/   # 用例：人格 / 记忆 / 日会话 / 开机包（不碰 fs）
├─ adapters/
│  ├─ fs/         # 文件存储 + persona/memory store
│  └─ dsh/        # DSH session / workspace
└─ index.js       # 组合根 / 公开出口
```

组件只应使用 `.`（`lib/core/index.js`）或后续公开 API，不要直接 import domain/application/adapters。

## 安装

```powershell
cd $env:USERPROFILE\.dsh\OneFish\package\onefish-core
npm install
npm run setup -- desktop --dry-run  # 预览：Core保留为顶层bundle，清理旧的组件顶层bundle
npm run setup -- desktop
# 完全退出 DSH 再打开
```

需要B站/定时记事工具时，再分别在对应 `components/<id>` 目录安装依赖并运行组件的 `setup`；组件安装器不再把 MCP 写进 profile，只处理自己的组件配置或旧残留清理；`mcp-onefish-bili` / `mcp-onefish-self-reminder` 已随 `onefish-core` preset 提供，不会把组件包加进顶层bundles。然后在 DSH 对话窗口选择 `OneFish Core` preset，或直接开始对话。

> Core 业务代码仍在 `lib/core/`，但 OneFish DSH host 会按内部组件清单导入同一仓库中的 `components/*` 工厂；Core MCP 依赖装在本包 `node_modules/`。

## 装完跑不通：先体检

```powershell
npm run doctor          # 只读检查，不动数据
npm run doctor -- --init   # 顺手补人格卡和 config.json
```

查的是：Node 版本、数据目录可写、配置文件、人格卡、记忆条数、**向量模型（真的去加载一次，不是看懒加载状态）**、档案天数，以及新装最容易漏的——插件有没有注册进 profile（`package.json` 的 dependency/bundles、`node_modules` 链接、preset 文件）和 `onefish-core` preset 里是否挂了三条 MCP（`onefish-core` / `onefish-bili` / `onefish-self-reminder`）。profile 顶层若还残留旧的 `mcp-onefish-*` 条目，会单独给提醒。每项给 `✔ / ! / ✘` 和一句下一步；有 `✘` 时退出码为 1。

> 2026-12-17 本机实测：**通过 12 · 提醒 0 · 异常 0**。

设置页「自检」页签查的是同一批东西（不含 profile 注册），适合已经打开 DSH 的时候看。

常见对应关系：

| 现象 | 多半是 | 怎么办 |
| --- | --- | --- |
| 设置里根本没出现 OneFish | 插件没注册进 profile | `npm run doctor` 看 profile / link / preset / MCP 四项，跑 `npm run setup`，然后**完全退出 DSH** 再开 |
| 页签空白或报「没加载成功」 | 客户端 bundle 还是旧的 | 重启 DSH（刷新页面不够） |
| 会话页一直「还没有日会话」 | 没拿到 DSH sessionController | 确认插件在 DSH 里加载；`npm run doctor` 里看宿主 |
| 召回不命中 | 向量模型没装，退化成词面匹配 | 能跑，但弱；要装模型就配 `embedding.runtimeDir/modelDir` |
| 保存配置后行为没变 | 只有 `idleClock` 立即生效 | 其余字段重启插件 |

## 新装一台，怎么自己跑起来

设置页「OneFish」→「自检」→ **一键初始化**（或 `POST /dsh-onefish-core/api/bootstrap`）。它会：

1. 补齐数据目录；
2. 没有人格卡时写一版**空壳**（不会覆盖已有的）；
3. 没有 `config.json` 时落一份默认配置；
4. 检查向量模型是否就绪（不会替你下载）；
5. 建今天的日会话（需要 DSH 的 sessionController；没有就如实报失败并给提示）。

跑完看「自检」页：每一项都有 `正常 / 注意 / 异常` 和一句下一步提示。能自动做的都做了，剩下的必须人来做（写人格、装模型、给权限），不会假装成功。

## 设置页

| 页签 | 能做什么 |
| --- | --- |
| 概览 | 数据目录 / 人格 / 会话 / 记忆层级 / 已登记组件；没配好时顶部出现「一键初始化」 |
| 人格 | 切换角色、新建角色；编辑并保存人格卡（下一轮生效），有未保存改动提示 |
| 记忆 | 按内容/层级搜索、写入、软删除、手动跑一次维护 |
| 空闲钟 | 启用、最小空闲、概率尺度/形状、冷却、检查间隔；预览 prompt、立即触发；自己的草稿，保存即生效 |
| 工作 | 独立承载 work 全量 14 项：8 个派工 / 会话参数 + work.models 档位（默认 quick/deep；provider/model/reasoningEffort 全部从 DSH 实时模型目录下拉选择，可增删自定义档位、最多 8 个，空 effort 省略；目录不可用时旧值标成「当前配置」保留、不退回文本输入）。自己的页头 / 草稿 / 保存 / 撤销 / 未保存提示，保存只提交 work 段，需重启插件生效 |
| 配置 | 配置中心：6 个主题分组（基础与容量 / 开机包 / 每轮召回 / 写入与记忆 / 日终整理与质量 / 向量模型）+ 搜索 + 组导航；覆盖 config.json 的 106 个固定叶子（另 idleClock 7 项在「空闲钟」页签、work 14 项在「工作」页签，三处合计 127）。权重表可增删自定义键；词表支持独立草稿、失焦后规范显示；保存一次提交改过的顶层段，逐项列出服务端 warnings，区分即时生效与需重启 |
| 会话 | 预览开机包、新建今日会话、按日期整理、让会话退役 |
| 组件 | 已登记组件的状态 / 版本 / 能力 / 启动错误（只读，启停归 DSH 加载流程） |
| 自检 | 环境检查清单 + 一键初始化结果 |

配置写入 `<数据根>/config.json`。**保存后能立即生效的只有 `idleClock`**（它有自己的 configure，只在「空闲钟」页签编辑），其余字段由各服务启动时快照，需要重启插件；保存结果会分开列出即时生效与需重启项。配置页覆盖 106 个固定叶子；`work` 14 项由独立「工作」页签管理（含 `work.models` 下拉）；`components` 是动态组件配置、没有固定叶子，仍在「组件」页签只读展示，不在配置页硬造字段。三处固定配置：106（配置）+ 7（空闲钟）+ 14（工作）= 127。顶栏顺序：概览 / 人格 / 记忆 / 空闲钟 / 工作 / 配置 / 会话 / 组件 / 自检。

> **token / 预算不在 core**：core 不计费、不记账（旧 SurfCore 那套 token 管理没有搬过来）。要按天限额度，那是宿主或组件侧的事，这里不假装有。

接口：

```text
GET  /dsh-onefish-core/api/config        # 当前配置 + 默认值 + liveKeys
POST /dsh-onefish-core/api/config        # { config: {...} } 归一化落盘，返回 warnings
GET  /dsh-onefish-core/api/work/model-catalog  # DSH 实时模型目录（provider → models → reasoning.efforts；不可用返回 unavailable + error）
GET  /dsh-onefish-core/api/diagnostics   # 自检清单
POST /dsh-onefish-core/api/bootstrap     # 一键初始化
GET  /dsh-onefish-core/api/characters    # 角色列表 + 当前角色
POST /dsh-onefish-core/api/characters    # { id, name } 新建角色（空壳人格）
POST /dsh-onefish-core/api/characters/switch  # { id } 只改当前角色
```

写接口都要求本机回环 Host、同源 Origin、`application/json`。

## 数据

- 核心数据根：`~/.dsh/onefish-data`（独立目录，**不读取旧 SurfCore 数据**）。可重装的向量运行时在 `~/.dsh/cache/onefish`。
- 需要指定别处：设置 `ONEFISH_CORE_HOME`。
- 人格：默认内置中性人格；在设置页保存后会写到 `~/.dsh/onefish-data/persona.md`；角色人格在 `~/.dsh/onefish-data/characters/<角色>/persona.md`。不自动继承旧 `roles/` 或旧角色包。
- 记忆：`~/.dsh/onefish-data/characters/<角色>/memory/entries.jsonl`（首次写入时创建）。
- 留言板：当前角色 `characters/<角色>/board.txt`（无当前角色时数据根 `board.txt`），整块 UTF-8 文本，写入上限 400 字；不是记忆/待办/提醒，不进检索和日终整理。
- 记忆向量索引：`~/.dsh/onefish-data/characters/<角色>/memory/vectors/index.jsonl`（默认 bge-small-zh-v1.5 ONNX；模型不可用时自动回退本地 hash）。
- 记忆整理：日终写 `state/memory-runs/<day>.input.jsonl`（只含日常原文）给 `onefish-memory` 分身读，结束时的小结存 `state/memory-runs/<day>.md`；旧的 JSON ops 通道保留但不再接日终路径。
- 空闲钟状态：`~/.dsh/onefish-data/state/idle-clock.json`。
- 工作会话登记：`~/.dsh/onefish-data/state/work-sessions.json`（归属、状态、最后通知的 turn）。
- 日会话索引：`~/.dsh/onefish-data/state/session-index.json`（不存消息正文；含 `bootPackMemoryIds` / `bootPackMemoryDropped` / `recallHistory` 等诊断）。
- 全量档案：`~/.dsh/onefish-data/archive/days/YYYY-MM-DD.jsonl`。
- 日摘要：`~/.dsh/onefish-data/archive/digests/YYYY-MM-DD.md`。

## 时间戳

每轮 user turn 的第一个 step，Core 通过 `agent/pre-step` 把 `【当前时间】` 作为 user 消息插到本轮消息前面；不修改用户正文，DSH 原生窗口直接对话也不会丢时间。

配置：

```json
{ "timestamp": { "enabled": true } }
```

## 空闲钟

空闲时钟来自旧版插件，Core 侧是：

- 纯概率曲线：空闲越久越可能触发，触发后随机冷却；
- 状态持久化到 `core/idle-clock.json`；
- 默认 `enabled: false`，启用后会向当前日会话发一条主动 prompt；
- 设置页「空闲钟」可直接配置启用、最小空闲、概率尺度/形状、冷却和检查间隔，保存后立即生效并写入 `core/config.json`；
- 「立即想一次」是调试动作：只发一条 prompt，**不吃当天额度、不进冷却**（`state.lastManualAt` 只作痕迹），不干扰真触发。
- 可配 `minIdleMs`、`scaleHours`、`shape`、`cooldownMinMs`、`cooldownMaxMs`。

```json
{
  "idleClock": {
    "enabled": true,
    "minIdleMs": 600000,
    "scaleHours": 3,
    "shape": 2
  }
}
```

接口：`GET /dsh-onefish-core/api/idle/status`、`GET /idle/preview`、`POST /idle/run`、`GET|POST /idle/config`。
MCP：`idle_status`、`idle_preview`。

## 记忆维护

- **遗忘曲线**：按重要度、使用次数、层级计算 stability / retention；retention 进入开机包 / 召回共用的 standing 排序（不再有独立 active 注入硬跳过）。
- **语义向量**：默认加载 `~/.dsh/cache/onefish/runtime/onnx-embed/model` 的 bge-small-zh-v1.5；`memory_search` 做 lexical + cosine 混合检索。模型/onnxruntime 不可用时自动回退本地 hash，并写入索引 model 标记。
- **夜间模型整理（2026-12-16 起）**：日终 consolidation 后，Core 开一个 `onefish-memory` preset 的独立 DSH 会话，让「记忆整理分身」用 `memory_day_read` 读当天日常原文、用 `memory_search` / `memory_list` 查旧记忆，自己 `memory_add` / `memory_update` / `memory_supersede` / `memory_delete`。分身只能软删 active / knowledge（core 需主人批准）、每天最多 5 条；旧 JSON ops 通道仅保留手动入口。
- **对话分域与真实日终（2026-12-17）**：分域失败时单块最多重试 3 次——只漏条时只补问遗漏 id，结构错误带原因重问整块，3 次仍失败才当天 `pending`；重试/终止日志写 `plugin.log`。2026-12-16 真实日终在 DSH 重启后自动重试成功：177 条→日常 144 / 工作 33，3 块；`memory-organize-2026-12-16` 会话创建，`session-index` 为 `consolidated` / `attempts=3`。
- **矛盾/过期**：`supersede` 用新事实替代旧事实；旧条目保留在 `meta`/`superseded`，不再进入默认检索和注入。
- 手动/调试入口：`memory_maintain`、`memory_consolidation_prompt`、`memory_consolidate_apply`、`memory_supersede` MCP；其中 `memory_consolidation_prompt` / `memory_consolidate_apply` 这组旧 JSON ops 通道仅保留手动入口，不接日终。

embedding 配置：

```json
{
  "embedding": {
    "runtimeDir": "~/.dsh/cache/onefish/runtime/onnx-embed",
    "modelDir": "~/.dsh/cache/onefish/runtime/onnx-embed/model"
  }
}
```

模型目录需要 `model.onnx`、`vocab.txt`、`tokenizer_config.json`；runtime 目录需要可用的 `onnxruntime-node`。未配置时按默认路径自动查找，仍失败则回退 hash。

## 记忆召回与开机包（ADR-0012）

2026-12-19 已实现阶段 0–3 并上线 shadow；2026-12-20 topic 分支纳入同口径证据护栏，并将 topic 语义下限校准到 0.67（N31–N36）；V1 已随 06:56:56Z 重载生效（`topicMatch` 证据只认当前消息，N37）；turn 18 后定 R1b：semantic 分支护栏启用时要求 `currentAnchors>=1`（N38；代码已实现、待下次重载）；阶段 4 的稳定化待补。当前线上 `recall.mode=shadow`、`memory.writeGate.updateSupersede=shadow`，未切 enforce（代码目标默认是 enforce）。

- **开机包**：core + active 合并成单个【长期记忆】块（不再有【核心记忆】/【主动记忆】），共用 standing 与单一预算 `bootMemory.maxItems=22` / `maxChars=2700`；整包总预算仍 `bootMaxChars=6000`，超出先按 standing 丢低分记忆，再走非记忆块降级。`session-index` 记录 `bootPackMemoryIds` 与 `bootPackMemoryDropped`（2026-12-20 首个新会话实测 18 条 / 5807 字，234 条按 `maxChars` 丢弃，18 条正文完整、无旧块、无截断）。
- **每轮召回**：共享 `memory.retrieve` 选候选；query 只含当前消息 + 最近 2 条用户原话（context ≤300 字、总长 ≤800 字，超限保留最新；注入前缀不进 query / `recentUserTexts`）。默认证据门 `semanticMinCos=0.72`、双通道 `dualChannelSemanticMinCos=0.55` + `lexicalMinScore=0.55`、topic `topicMatchMinSemantic=0.67` + `topicMatchTagMaxShare=0.05`、语义 / topic 共用护栏 `semanticGuardMinAnchors=2` 或 `semanticGuardMinLexical=0.15`、降级 lexical-only `lexicalOnlyMinScore=0.65` + anchors≥2。`topK=3` / `maxChars=600` / `maxItemChars=1200`；可见集 = boot ids + 12 轮冷却；硬超时 600ms；输出【记忆召回】+ `- [kind] 完整正文`。当前 shadow 只写诊断、不注入。`topicMatch` 证据只认当前消息；context 只用于语义 / 词面等其余部分（V1）。semantic 分支在护栏启用时另要求 `currentAnchors>=1`（只按当前消息计算；guard 全关跳过；R1b）。
- **写入候选**：主会话只读 `memory_preflight`（add / update / supersede 的 gate / topic / related，正文完整；仅提示，不强制门禁）；`memory_list` 增加 `topic` / `topicCategory` / `ids` 过滤（省略 `status` 仍返回 active + dormant）；`memory_update` / `memory_supersede` 接受 `relation` / `relations`。update / supersede 正文变更与 add 共用 `memory.similarity.*` 与 relation 三分；target 排除，迁移 / 系统 / merge 豁免，只改元数据不触发；`memory.writeGate.updateSupersede` 当前 shadow。
- **12-20 运行定案**：不重拍迁移 baseline（当前 782 条 / baseline 776；missing-baseline 6 条均为迁移后新增，46 条时间戳变化 / 43 个 id 属正常业务；`validate` 只作迁移时一次性对账）；writeGate 暂无正文变更 shadow 样本，继续 shadow；性能实测 recall 预热 p50/p95 40.5/44ms、冷首调 351ms，boot 预热 p95 17–20ms、冷首调 38–50ms（冷未达 <20ms 目标；一天一次，暂不优化）。详见 ADR-0011/0012 与 HANDOFF §4.7。
- **12-19 shadow 首日观察与 12-20 校准**：重载后至封存 turn 29–48 共 20 条决策 = no-hit 11 / ok 4（turn 40–43，本地 12-20 00:48–00:55）/ prefix 3 / short 1 / social 1；4 个 ok 轮共 6 个 would-inject id，其中 4 条为陈旧/无关噪声，2 条为弱相关/低价值旧事。12-20 第一轮先把 topic 分支纳入同口径证据护栏并补 N31–N34（合成 98/98、真实快照 6/6）；第二轮按新会话 turn 8/9 复核补 N35/N36，把 `topicMatchMinSemantic` 0.65→0.67（合成 100/100、真实快照 6/6），SP1 0.6934 与 token 0.6791 保留，turn 8「名字待定」、turn 9 B站存货 / 工作记录设计决策 / git 教训不选。旧会话回放残留 turn 40 旧卡、turn 42 core 与一条旧事件语义；仍 shadow。12-20 新会话截至 12:49（旧代码观测）：turn 8 ok `[mem_t89_name_pending]`、turn 9 ok `[mem_t89_bili_inventory, mem_t89_work_record, mem_t89_token_attitude]`、turn 10 工作通知前缀；18 个 boot 可见 id 已记录。第三轮（重载后 turn 13 / V1）：线上 `[mem_reload_authorization, mem_git_branch_lesson]` 中 git 教训的 tag `git` 来自 context，定 V1 后模拟只留 `mem_reload_authorization`，补 N37；合成 101/101、真实快照 6/6，既有 100+6 输出 0 差异，turn 8/9 与 12-19 四轮不变。V1 于 06:56:56Z 重载生效。第四轮（重载后 turn 18 / R1b）：线上 `[mem_bili_fish_account_loop, mem_swearing_pact]` 两条 semantic、全量 anchors 全来自 context、`currentAnchors=0`；定 R1b 后清空，补 N38；合成 102/102、真实快照 6/6，既有 101+6 输出 0 差异，turn 8/9/13/14 与 12-19 四轮不变；R1b 代码已实现、待下次重载。

关键默认配置（节选；未列出的键保持代码默认）：

```json
{
  "recall": {
    "mode": "enforce",
    "topK": 3,
    "maxChars": 600,
    "maxItemChars": 1200,
    "timeoutMs": 600,
    "maxQueryChars": 800,
    "contextTurns": 2,
    "contextMaxChars": 300,
    "semanticMinCos": 0.72,
    "dualChannelSemanticMinCos": 0.55,
    "lexicalMinScore": 0.55,
    "topicMatchMinSemantic": 0.67,
    "topicMatchTagMaxShare": 0.05,
    "semanticGuardMinAnchors": 2,
    "semanticGuardMinLexical": 0.15,
    "lexicalOnlyMinScore": 0.65,
    "skipPrefixes": ["【空闲】", "【开机包】", "【记忆召回】"]
  },
  "bootMemory": {
    "enabled": true,
    "maxItems": 22,
    "maxChars": 2700,
    "topicDedupe": true
  },
  "memory": {
    "writeGate": { "updateSupersede": "enforce" }
  }
}
```

2026-12-20 线上实际覆盖（`onefish-data/config.json`，继续 shadow）：

```json
{
  "recall": { "mode": "shadow" },
  "memory": { "writeGate": { "updateSupersede": "shadow" } }
}
```

## 工作会话

OneFish 自己不写文件、不执行命令、不跑后台任务。需要落地执行（读代码、改文件、跑命令、跑测试、操作电脑）时，用 `work_start` 把任务交给一个独立的工作会话；工作会话用 `onefish-work` preset，在指定目录里执行，结束后按固定格式汇报。

| 工具 | 作用 |
| --- | --- |
| `session_list` | 只读列会话：默认自己派出的工作会话，`scope=all` 看全部普通会话 |
| `work_start` | 建工作会话、起标题、把任务作为第一轮 prompt 投递；同一个调用 id 幂等 |
| `work_send` | 给自己的工作会话追加消息 |
| `work_status` | 查运行状态和最近输出；`waitMs` 可短等 |
| `work_read` | 读最近正文（条数和字数有上限） |
| `work_stop` | 取消当前 turn，可选归档隐藏 |

完成通知：工作会话 `turn/end` 后，Core 把最后一条助手正文截断，用 `agent.followup` 发回 OneFish，前缀 `【工作会话完成】`；同一 turn 只通知一次，OneFish 不在线时存成 pending，下一次 `work_status` 读取。

配置（`config.json`）：

```json
{
  "work": {
    "enabled": true,
    "preset": "onefish-work",
    "defaultCwd": "",
    "maxActive": 2,
    "resultMaxChars": 1200,
    "waitMaxMs": 90000,
    "notifyOwner": true
  }
}
```

`defaultCwd` 为空时用 `~/.dsh/OneFish-work`（不存在会创建）；`work_start` 的 `cwd` 可以覆盖。工作会话继承创建时的全局权限预设。

> preset 改动只影响新会话；已存在的日会话保留原来的工具集。工作会话配置在设置页独立「工作」页签（含 `work.models` 档位增删，最多 8 个；provider/model/reasoningEffort 只从 DSH 实时模型目录下拉选择，空 `reasoningEffort` 省略）；保存只提交 `work` 段，需重启插件生效，只影响之后新建的工作会话。

## 会话生命周期

DSH 拥有消息历史、上下文和会话 UI；Core 只管理日会话：

- 逻辑日默认 **04:00**（可在 `core/config.json` 改 `rolloverHour`）；
- 日会话放在专用 DSH workspace：默认标题 `onefish`，路径 `~/.dsh/OneFish`；
- 当天首次需要会话时创建 `onefish-core` preset 的 DSH session；
- 创建后准备**开机包**，在该轮第一个 step 通过 `agent/pre-step` 作为 user 消息前置注入（不额外产生 turn）：留言板（若有）、单个【长期记忆】（core + active 单池）、人格卡、昨日摘要、近期工作、近期档案、DSH 使用说明；
- 设置页可预览开机包；接口 `GET /dsh-onefish-core/api/session/bootpack`；
- 换日后封存旧会话，并异步整理进全量档案；
- 整理顺序：写档案 → 分域 → 记忆维护 → 记忆整理（`onefish-memory` 分身，只吃日常）→ 双段摘要 → 工作结论 → `worklog:<day>`；每步单独记账，全部成功才标记 `consolidated`；
- 任一步失败会退回 `pending`（下一步启动时只重跑没完成的那几步），失败原因写进 `lastError`；
- 旧版本遗留的“已整理但摘要失败”的天会自动补摘要（最多三次），不会重跑模型；
- “回收”使用 DSH archive，不删除历史；回收后仍会在后台补档案和记忆。

> DSH 会隐藏“空白会话”（还没有 turn 的 session）。今天的日会话已经在 `onefish` 工作区预建，
> 打开该工作区点“新建对话”就会复用这条会话；它不会作为空行出现在普通会话列表里。
