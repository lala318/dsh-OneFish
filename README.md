# OneFish

当前版本：**v0.2.1**

dsh-OneFish 插件：由 SurfCore 修改重构而来，目前只还原最小核心。插件功能还不够完善

- **DSH 兼容**：同一分支同时支持现役 `0.2.2-rc.3` 与 `0.3.x`（验证目标 `0.3.0-rc.5`），按运行时 API 探测，不新增 DSH 包依赖；Native 根支持，PTC 暂不支持。细节见 [package/onefish-core/README.md](package/onefish-core/README.md)。

```text
OneFish/
├─ package/
│  └─ onefish-core/        # DSH 插件包（自包含）
│     ├─ lib/
│     │  ├─ index.js       # DSH 宿主
│     │  ├─ client.js      # 设置页
│     │  ├─ mcp-core.mjs   # MCP server
│     │  ├─ work-sessions.js # 工作会话编排（work_* 工具）
│     │  ├─ memory-tool-guard.js # 记忆整理分身工具面隔离
│     │  └─ core/
│     │     ├─ domain/     # 纯规则：日切 / 摘要 / 配置归一化
│     │     ├─ application/# 用例：人格 / 记忆 / 日会话 / 开机包
│     │     ├─ adapters/
│     │     │  ├─ fs/      # 文件存储
│     │     │  └─ dsh/     # DSH session/workspace/broker
│     │     └─ index.js    # Core 组合根 / 公开出口
│     ├─ presets/
│     ├─ scripts/setup-dsh.mjs
│     ├─ test/
│     └─ package.json
├─ packages/
│  └─ component-sdk/       # 组件契约 v1
├─ components/
│  ├─ bili/                # B站 组件 + bili_* MCP
│  └─ echo/                # 契约假组件
```

## 架构决策

- [ADR-0001：Core is DSH-first](docs/adr/0001-core-is-dsh-first.md)
- [ADR-0002：会话运行时归 DSH，生命周期归 Core](docs/adr/0002-session-ownership.md)
- [ADR-0003：全量记忆与 memory-space 分层，日终整理](docs/adr/0003-memory-layers-and-consolidation.md)
- [ADR-0004：日会话首轮注入开机包](docs/adr/0004-boot-pack.md)
- [ADR-0005：Component Contract v1](docs/adr/0005-component-contract.md)
- [ADR-0006：对话节奏、空闲钟与记忆维护](docs/adr/0006-rhythm-and-memory.md)
- [ADR-0007：每轮记忆召回](docs/adr/0007-memory-recall.md)
- [ADR-0008：OneFish 只对话，执行交给工作会话](docs/adr/0008-work-sessions.md)
- [ADR-0009：上下文注入走 agent/pre-step](docs/adr/0009-context-injection.md)
- [ADR-0010：工作记录独立落盘，日终摘要拆成「日常 / 工作」两段](docs/adr/0010-work-log-and-split-summary.md)
- [ADR-0012：记忆召回重做（开机包 / 每轮召回 / 写入候选共用检索层）](docs/adr/0012-memory-recall-rework.md)
- [组件接入规范](docs/guides/COMPONENT-INTEGRATION.md)

## 安装 / 注册

```powershell
cd $env:USERPROFILE\.dsh\OneFish\package\onefish-core
npm install
npm run setup
# 完全退出 DSH 再打开
```

## 数据

核心数据独立在 `~/.dsh/onefish-data`（不读取旧 `~/.dsh/surfcore` 的人格/记忆）；可重装的向量运行时单独放在 `~/.dsh/cache/onefish`，删了能重建。

- 人格：`~/.dsh/onefish-data/characters/<角色>/persona.md`
- 记忆：`~/.dsh/onefish-data/characters/<角色>/memory/entries.jsonl`
- 留言板：`~/.dsh/onefish-data/characters/<角色>/board.txt`（整块文本；不是记忆/待办/提醒）
- 日会话索引：`~/.dsh/onefish-data/state/session-index.json`（不含消息正文；含开机/召回诊断 ids）
- 日终记忆整理输入/小结：`~/.dsh/onefish-data/state/memory-runs/<day>.input.jsonl` / `<day>.md`
- 全量档案：`~/.dsh/onefish-data/archive/days/*.jsonl`
- 日摘要：`~/.dsh/onefish-data/archive/digests/*.md`
- 组件状态与凭据：`~/.dsh/onefish-data/components/<组件>/`

## 会话生命周期

- **消息历史、上下文、会话 UI 归 DSH**；
- Core 只负责：每天新建日会话、封存旧日会话、把旧会话整理进全量档案；
- 日会话默认放在 DSH 工作区 `onefish`（路径 `~/.dsh/OneFish`）；
- 创建日会话后准备**开机包**，在该轮第一个 step 通过 `agent/pre-step` 注入：留言板（若有）、单个【长期记忆】（core + active 单池，22 条 / 2700 字记忆预算，缺 `halfLifeDays` 时 retention=1 fallback）、人格卡、昨日摘要、近期工作、近期档案、DSH 使用说明；
- 开机包作为 user 消息前置注入（`source.kind=onefish-boot`），不额外产生 turn；设置页可预览；
- 每轮 user turn 自动注入 `【当前时间】`，DSH 原生窗口直聊也保留时间；
- 每轮用户消息由共享检索层按证据门（语义 / topic 分支共用 anchors / lexical 护栏）、boot 可见集与 12 轮冷却最多准备 3 条旧记忆（【记忆召回】），首轮/短消息/整句社交/空闲等注入前缀跳过；topic 语义下限当前为 0.67（12-20 按新会话 turn 8/9 校准，N31–N38）；`topicMatch` 证据只认当前消息；context 只用于语义/词面等其余部分（V1）；semantic 分支护栏启用时另要求至少一个当前消息 anchor（`currentAnchors>=1`，R1b；代码已实现、待下次重载）；当前线上 `recall.mode=shadow`，只记录候选与诊断，不实际注入；
- 空闲钟：按空闲时长与随机冷却触发主动 prompt（默认关闭，可在 `core/config.json` 开启）；
- 工作会话：OneFish 自己不写文件、不跑命令；需要执行时用 `work_start` 交给 `onefish-work` 会话，完成后自动通知，细节用 `work_read` 查、`work_stop` 停止；
- 记忆：遗忘曲线衰减、bge-small-zh-v1.5 语义向量；`memory_preflight` 提供写前只读候选，`memory_list` 支持 `topic` / `topicCategory` / `ids` 过滤；update / supersede 正文变更走相似候选门禁（当前 shadow）；日终先做对话分域，再由 `onefish-memory` 分身会话整理记忆（核心/主动/知识分层），输入/小结写在 `state/memory-runs/<day>.*`；模型自动管理，人工只删除/手动添加；
- 留言板：当前角色的一段纯文本草稿（上限 400 字），开机包最前面显示；不是记忆/待办/提醒，不进检索和日终整理；
- 逻辑日默认 **04:00**；
- “回收”是归档/隐藏，不删除历史。

> DSH 会隐藏空白会话。今天的日会话已经预建在 `onefish` 工作区；打开该工作区点“新建对话”会复用它。

## 开发

```powershell
cd $env:USERPROFILE\.dsh\OneFish\package\onefish-core
npm test
```

当前包含 Core MVP：人格 / 记忆 / 日会话，以及可选的 B站 组件。组件配置由组件自己的安装/配置流程管理；Core 不内建组件设置页。
