# ADR-0008: OneFish 只对话，执行交给工作会话

- 状态：Accepted（2026-12-17 实现状态补充见文末）
- 日期：2026-12-03
- 相关：ADR-0001、ADR-0002、ADR-0005、ADR-0007

## 背景

OneFish 现在同时承担两种角色：

1. 和主人说话的那个角色：人格、长期记忆、频道消息、定时记事；
2. 干活的那个角色：读文件、写代码、跑命令、管理后台任务、抓网页。

两件事混在同一个 preset 里，带来四个问题：

- **职责不清**：人格卡要求“像一个人一样说话”，工具却要求它盯终端、改文件；上下文里一半是工具输出，记忆提炼也会把这些过程当素材。
- **权限面过大**：OneFish 会读网页、读频道消息，这些内容不可信；同一个会话又能直接执行命令，等于把“读到不可信内容”和“能执行任意操作”接在了一起。
- **长任务占住对话**：一次编码/排障任务可能跑几分钟到几十分钟，期间日会话的 turn 一直被占着，主人发消息只能排队。
- **工作现场不持久**：终端输出、diff、测试日志留在日会话里，第二天封存后很难再翻；工作结果反而没有独立的会话可回头查看。

DSH 已经提供了拆分所需的能力：

- `sessionController` 可以创建、驱动、读取、取消、等待任意会话；
- 预设（preset）按会话选择，不同会话可以有完全不同的工具集；
- `Agent.followup()` 可以向会话投递一条下一轮消息并唤醒它；
- 工具可以按 agent 的 preset 条件注册（`when`）。

## 决策

### 1. 两个 preset，两种职责

| preset | 角色 | 工具面 |
| --- | --- | --- |
| `onefish-core` | 对话、记忆、频道、记事、编排 | 人格、记忆、频道、记事、待办、询问主人、压缩、**只读 `read` / `read_image`**、联网搜索、**会话编排工具** |
| `onefish-work` | 执行主人交代的具体任务 | 人格（工作版）、压缩、`read` / `write` / `edit`、`glob` / `grep`、`pwsh` / `bash`、后台任务、完整 web、待办 |

原则：

- **OneFish 不做执行**：不写文件、不跑命令、不管理后台任务、不派生 subagent。
- **工作会话不做对话**：没有长期记忆和频道工具，不接待主人；需要决策时把问题写进汇报，由 OneFish 转述。
- 两者共享同一个 DSH profile，但互不继承对方的能力。
- 记忆/频道 MCP 工具由 profile 全局注册，工作会话同样可见；v1 不做逐 agent 隔离（见「负面 / 风险」）。

### 2. OneFish 的工具面

保留：

- `persona`、`tool-ask-user`、`tool-todo`、compaction 组；
- 三个 MCP：`onefish-core`（记忆/人格/会话状态）、`onefish-bili`、`onefish-self-reminder`；
- 联网搜索：DSH 原生 `tool-web`，只开 `search`、关掉 `fetch`；
- `tool-fs` 的 **`read` + `read_image`**（`write` / `edit` / `apply_patch` 全部关闭）；
- 新增的会话编排工具（见 §4）。

移除：

- `tool-fs-search`（`glob` / `grep`）；
- `tool-pwsh` / `tool-bash`；
- `tool-jobs`；
- `tool-subagent` / `tool-subagent-control`；
- 整个 `components/web-search` 组件与 profile 里的 `mcp-onefish-web-search` 条目（见 §5）。

保留 `read` / `read_image` 的理由：回答“这个文件里写了什么”“这张图是什么”这类对话级问题，不值得开一个工作会话；只读也不破坏“OneFish 不动手”的边界。两者拿到的内容仍然只是原文/图片，不因此获得写权限；`read_image` 需要当前模型声明图像输入且挂载了附件存储。

### 3. 工作会话的定位

- 使用 `onefish-work` preset，由 OneFish 通过会话编排工具创建；
- 固定在某个工作目录对应的 DSH workspace 里，侧栏可见、可手动打开、可归档；
- 标题格式 `Work · <任务摘要>`，与日会话 `OneFish <日期>` 区分；
- 一个任务一个会话；后续追加用同一个会话（`work_send`），不另起炉灶；
- 不装 `tool-ask-user`：工作会话不能直接找主人，遇到需要决策的地方写进汇报；
- 默认最多同时存在 2 个未完成的工作会话，超出时拒绝并要求先停止/等待。

### 4. 会话编排工具

工具只在 `onefish-core` preset 里可见（见 §6），共 6 个：

| 工具 | 作用 |
| --- | --- |
| `session_list` | 只读列出会话：自己派出的工作会话（默认），或全部非 subagent 会话（`scope: 'all'`） |
| `work_start` | 用 `onefish-work` 建一个工作会话，起标题，把任务作为第一轮 prompt 发进去，返回 `sessionId` |
| `work_send` | 给自己的工作会话追加一条消息（排队投递） |
| `work_status` | 查状态：运行中/结束、最近一条助手输出、是否有未读完成通知；可带 `waitMs` 短等 |
| `work_read` | 读最近若干条正文（过滤注入前缀和工具噪声，条数和字数有上限） |
| `work_stop` | 取消当前 turn，可选归档隐藏 |

约束：

- `work_*` 只允许操作**自己创建的**工作会话（按创建者的 sessionId 归属校验）；`session_list` 对其他会话只返回元数据，非自己创建的工作会话不接受 `work_send` / `work_stop` / `work_read`。
- 所有输出有界：状态里的助手输出默认 1200 字，`work_read` 默认 6 条 / 4000 字。
- `work_start` 用调用 id 做幂等，重复调用不会建出两个会话。

### 5. web 工具与 §4.1

- 采用 DSH 原生 web：OneFish 的 `tool-web` 只开 `search`、关掉 `fetch`；工作会话的 `tool-web` 两个都开。
- 删除整个 `components/web-search` 组件（含 `web_fetch` 的 SSRF 代码）与它在 profile 里的 `mcp-onefish-web-search` 条目，搜索不再保留第二条 MCP 路径。
- 选择原生的理由：工具按 preset 隔离、结果带 summary/日期且支持多 query、跟随 DSH 升级；代价是搜索走 DeepSeek Search API 计费，且账号无凭据时 `web_search` 会从该步工具列表消失。
- HANDOFF §4.1 记录的 SSRF 代码随组件删除；若以后重新给 OneFish 开抓取，按 §4.1 的方案实现（协议白名单、IP 校验、逐跳重定向复检、体积上限、超时）。

### 6. 归属、可见性与权限

- **编排能力放在 Core 的 Host 层**：新增 `lib/work-sessions.js`，由 `lib/index.js` 装配。不做成 `components/*` 内部组件：component 按 ADR-0005 只拿 scoped handle，不能访问 `sessionController` / `agents` / `tools`，做不成这件事；硬做需要把组件契约升到 v2 并让 Core 代注册工具，只是多一层。也不新增第二个顶层 bundle。
- 工具由 Host 插件注册，用 `when` 判断当前 agent 记录的 preset 是否为 `onefish-core`；标准会话和工作会话都看不到。
- 工作会话由 Core 通过 `sessionController.create({ agentPreset: 'onefish-work', workspaceId })` 创建，随后 `rename` + `prompt`。
- 工作会话的权限继承创建时的全局默认（当前是 `danger-full-access` / `never`）。这是本决策最大的风险：OneFish 读到不可信内容后可以指挥一个全权限的编码 agent。缓解措施：
  - OneFish 的提示词要求破坏性操作（删除、重装、推送、改系统配置）先向主人确认；
  - `work_start` 的 `task` 必须写清目录和验收标准，工作会话只在这个目录里工作；
  - 主人可以随时把全局默认改成 `workspace-write`；OneFish 已无 shell 工具，不受影响。
- preset 改动只影响**新 Agent**：`work_*` 是 Host 工具，重载后会立即出现在现有 OneFish 会话里；但 `read` 保留、`write` / `edit` / `pwsh` 移除属于 preset 内改动，要等新日会话才按新工具面运行。

### 7. 完成通知

- 监听工作会话的 `turn/end`，把最后一条助手正文截断后通过 `agent.followup()` 发回创建者会话，前缀 `【工作会话完成】`。
- 同一 turn 只通知一次；OneFish 不在线时存为 pending，等下一次 `work_status` 读取。
- 通知不进入 OneFish 的长期记忆和日摘要：它与 `【定时记事】` 一样属于注入内容，实现时把 `【工作会话完成】` 加进 `domain/day-messages.js` 的注入前缀表。

### 8. 配置

新增 `work` 配置段，至少包含：

```json
{
  "work": {
    "preset": "onefish-work",
    "defaultCwd": "",
    "maxActive": 2,
    "resultMaxChars": 1200,
    "waitMaxMs": 90000,
    "notifyOwner": true
  }
}
```

`defaultCwd` 为空时使用 `~/.dsh/OneFish-work`（不存在则创建）；主人点名目录时由 `work_start` 的 `cwd` 覆盖。

## 后果

### 正面

- 职责单一：人格/记忆和终端/diff 不再互相污染；
- 权限面收窄：OneFish 只能读、搜、记、说，不能直接执行；
- 长任务不占对话：工作会话异步跑，完成后通知；
- 工作现场独立：每个任务有自己的会话、标题和归档，事后可查；
- 工作会话可以按任务选目录，不再是“只有 onefish 工作区”。

### 负面 / 风险

- 一次任务多一轮编排成本和一次模型调用；短任务反而更慢，OneFish 要学会判断什么值得派活；
- 工作会话的权限默认很宽，提示词层面的“先确认”不是硬约束；
- 记忆/频道 MCP 是全局工具，工作会话也能调用（可以写记忆、发 B站消息）；v1 没有逐 agent 隔离，恢复 QQ 线或做安全收口时要处理；
- 编排工具是 Host 侧自研代码，需要自己维护 registry、归属校验和通知去重；
- `session_list` 和 `work_status` 依赖 DSH 的会话列表/状态接口，DSH 升级时要复查；
- 已存在的日会话不会立刻失去写工具，过渡期两种能力并存。

## 备选方案

### A. 只加 `tool-subagent` + 工作 preset（否决）

`tool-subagent` 支持 `agentPreset`，能一行配置就把活派给独立 preset 的子 agent，改动最小。但子会话不在普通会话列表里（在 subagent 目录），生命周期挂在父 agent 上、不能跨 turn 长期跟踪，也不满足“管理其他会话”的诉求。保留为将来的轻量委派选项，不作为主线。

### B. 保留执行工具，只加会话工具（否决）

职责仍然混在一起，权限面没有变化，长任务依旧占住对话。

### C. 会话工具做成 MCP server（否决）

MCP 进程拿不到 `sessionController`，只能走 HTTP/鉴权或直接改会话文件；前者需要 DSH 登录态，后者绕过 DSH 的事件校验。Host 插件是唯一干净的入口。

### D. OneFish 连 `read` 也不要（否决）

回答文件内容或图片这类问题必须开工作会话，成本和延迟都不划算；只读本身不破坏“不动手”的边界。

## 验收标准

- `onefish-core` 的 preset 里不再出现 `glob` / `grep` / `pwsh` / `bash` / `job_*` / `subagent`，只保留 `read` / `read_image` 和 search-only 的 `tool-web`；
- 新开的 OneFish 会话看不到写文件和执行命令的工具，看得到 `work_*`；
- 标准 preset 和工作会话看不到 `work_*`；
- `work_start` 能建出 `Work · …` 会话、在指定目录里跑 `onefish-work`，并把任务送进去；
- 工作会话完成后，OneFish 只收到一条 `【工作会话完成】` 通知，重复 `turn/end` 不会重复通知；
- `work_stop` 能取消；`work_read` 只返回正文且有上限；
- 已存在的日会话在过渡期仍可用，新日会话起按新工具面运行；
- 自定义 `components/web-search` 已删除，profile 不再有 `mcp-onefish-web-search` 条目；
- `npm test` 通过，`npm run doctor` 无异常。

## 实现状态

已实现（2026-12-03）：preset 拆分、`lib/work-sessions.js`、6 个工具、完成通知、`work` 配置、web-search 组件删除、测试与线上重载。

落点：

- preset：[`presets/onefish-core.patch.yml`](../../package/onefish-core/presets/onefish-core.patch.yml) 同时声明 `onefish-core` 与 `onefish-work`；
- 编排：[`lib/work-sessions.js`](../../package/onefish-core/lib/work-sessions.js)，工具用 `when` + `agentPresets.presetForSession()` 限定到 `onefish-core`；
- 状态：`~/.dsh/onefish-data/state/work-sessions.json`；
- 通知前缀 `【工作会话完成】` 已加入 `domain/day-messages.js` 的注入前缀表；
- 测试：`test/work-sessions.test.mjs`、`test/preset-tools.test.mjs`。

限制：

- preset 只影响新 Agent；现有日会话仍带旧工具集，需等新会话才按新工具面运行；
- 工作会话端到端（真实建会话、跑任务、通知）需要在新开的 `onefish-core` 会话里验证；
- v1 没有工作会话设置页和逐 agent 的 MCP 隔离。

## 2026-12-17 补充：MCP 迁移与逐 agent 隔离现状

- 三条 MCP（`onefish-core` / `onefish-bili` / `onefish-self-reminder`）已于 2026-12-10（commit `3e8de28`）迁入 `onefish-core` preset，profile 顶层三条已删除；新 worker 不再继承 MCP 工具与资源名单段。`work-sessions.js` 的 `restrict` 保留作存量会话/旧配置回流兜底，全局视图为空时自然 no-op。
- 2026-12-05 起已有逐 agent MCP 隔离（`agent/created` + `tools/change` + 插件加载回填、失败回滚）；上文「限制」里的「v1 没有逐 agent 的 MCP 隔离」已过期。
- 2026-12-16 起新增 `onefish-memory` preset（8 个记忆工具）供日终记忆整理使用。它的运行时 guard 必须用 `tools.definitions(agent)` 读 preset 作用域工具；无参 `definitions()` 只看全局层。详见 `docs/HANDOFF.md`。
