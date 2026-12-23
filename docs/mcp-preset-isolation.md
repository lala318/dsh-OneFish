# 把 MCP 客户端按 preset 挂：只读查证

调研日期：2026-12-05　分支：`self-reminders`　基线 commit：`00b84c0 docs(worklog): 工作记录设计草案`

本文只做调研：**没有**改 `package/` 下任何代码、**没有**改 profile、**没有**重载插件、**没有** commit / push、**没有**跑 `npm test`。唯一的写入是这份文档。

> **2026-12-17 状态更新（0.2.2 历史快照，先读）**：本文是 2026-12-05 的只读调研快照，文中的分支、基线 commit、行号和「未实测」均按当时口径保留；当时主线是 `main`。当时建议的迁移已完成：三条 `dsh-mcp-client` 已挂进 `onefish-core` preset（commit `3e8de28`，2026-12-10），profile 顶层三条已删除，setup 脚本只清理旧残留。2026-12-16 又新增 `onefish-memory` preset（`ONEFISH_MCP_PROFILE=memory`；当时记录 8 个记忆工具，现行 5 个）。当前实现细节见 `docs/HANDOFF.md` 与 `package/onefish-core/README.md`。
>
> **当前实现（2026-12-23，DSH 0.2.2-rc.3 + 0.3.x）**：下面正文的 `tools.definitions(...)` 和 0.2.2-rc.3 的行号是历史快照，不再作为现行接口依据。现行代码做双版本探测（注册时 `typeof ctx.tools?.definitions === 'function'`）：0.2 用 `definitions(scope)` + `register(definition, { when })`，0.3 用 `getAll(scope)` + 单参 `register(definition)`，并在 `agent/created`/`tools/change` 对所有 Agent 做 Agent-scope `restrict` 收工作工具。`onefish-memory` 现行白名单是 5 个（`persona_get`、`memory_day_read`、`memory_search`、`memory_list`、`memory_apply_ops`），不是正文 2026-12-17 观测时的 8 个；额外注册 `ctx.tools.guard` 执行期兜底。范围是默认 Native 根，PTC 暂不支持（`getAll(agent)` 只有 `run_code` 会显式告警）。仍零 `@deepseek-ai/*` 包依赖，不写 `engines.dsh`/peer。**0.3 Web 默认 profile 的 CUA 会给每个 Agent 以 Agent-owned scope 注册 `cua_run_code`，agent scope 的 `restrict` 摘不掉；memory 的 `getAll` 实测为 5 个白名单 + 该工具（guard 拒绝调用），详见 `docs/HANDOFF.md` 2026-12-23 节。** 实测结果见 `docs/HANDOFF.md` 与 `package/onefish-core/README.md`。
>
> 与本篇调研直接相关的旧事实（2026-12-17，0.2.2）：`tools.definitions(scope)` 省略 scope 只返回全局层，看不到 preset 作用域继承的工具；`onefish-memory` 的运行时 guard 当时必须传 `agent`（Agent 即 ScopeKey）。2026-12-17 实测 guard 摘 33 个、`memory-organize-2026-12-16` 会话的 `request/header` 只剩当时 8 个白名单工具（现行 5 个、0.3 用 `getAll(agent)`）。worker 的隔离仍由迁移后的 preset 作用域完成，`work-sessions.js` 的 MCP `restrict` 只留作兜底；0.3 的 8 个工作工具可见性另行用 `restrict` 收紧。

要回答的问题：工作会话（`onefish-work`）现在只被 `tools.restrict({deny})` 摘掉 MCP 工具，MCP 侧仍留在 profile 顶层、仍会连、仍会往系统提示词里写东西。能不能把三个 `dsh-mcp-client` 从 profile 顶层挪进 `onefish-core` preset，让 worker 根本不连、也根本看不到？

---

## 0. 证据口径

### 0.1 DSH 包源码位置

桌面版把运行时打进 `app.asar`。本文的包内路径都写成：

```
app.asar\dsh\node_modules\@deepseek-ai\<package>\src\<file>.ts:行号
```

- asar：`$env:USERPROFILE\AppData\Local\Programs\DeepSeek Harness\resources\app.asar`
- 解包副本（行号一致，方便复核）：`$env:USERPROFILE\AppData\Local\Temp\asarprobe\extracted\dsh\node_modules\@deepseek-ai\`
- 解包脚本：`$env:USERPROFILE\AppData\Local\Temp\asarprobe\asarprobe.mjs`（用法见 `docs/work-isolation-gaps.md` §0.1）
- 当时（2026-12-05 历史快照）的运行时版本：0.2.2-rc.3（`runtime.json` 的 `desktopVersion`，与上一份调研一致）

每个包同时有 `src/*.ts` 和 `lib/*.js`。语义以 `src` 为准；本文行号默认指 `src`，个别地方补充 `lib`。

### 0.2 OneFish 侧文件

- `package\onefish-core\lib\work-sessions.js`
- `package\onefish-core\presets\onefish-core.patch.yml`（176 行；`preset-onefish-core` 的 `plugins` 在第 14–88 行，`preset-onefish-work` 在第 97–176 行）
- `package\onefish-core\scripts\setup-dsh.mjs`（会往 profile 写 `mcp-onefish-core`）
- `components\bili\scripts\setup-dsh.mjs`、`components\self-reminder\scripts\setup-dsh.mjs`（各自往 profile 写自己的 MCP 段）
- profile：`$env:USERPROFILE\.dsh\profiles\desktop\cordis.patch.yml`（三个 MCP 条目在 129–143、145–158、174–186 行）

### 0.3 额外的实证证据（不是源码，但是本机真实运行结果）

历史会话日志（zstd 压缩的 JSONL）里有真实记录，能直接看到「尾巴」长什么样：

- `$env:USERPROFILE\.dsh\sessions\<workspace-slug>\<session-id>\session.v4.jsonl.zstd`（`onefish-work`）：
  - 第 11 条记录（0 基下标 10）是 `system/message`，5230 字符，**包含 `## MCP resource servers` 段**，原文列出 `["onefish-bili","onefish-core","onefish-self-reminder"]`，并让模型用 `list_mcp_resources` 等工具；
  - 同一个 `system/message` 里 **没有** `### MCP server:`（即没有服务器 instructions）；
  - 同一会话的 `request/header` 共 27 个工具，**0 个 `mcp__*`、0 个资源工具**。
- 扫描该 profile 下全部会话（39 个带 `system/message` 的会话）：
  - `onefish-work` 6/6 的 `system/message` 含 `## MCP resource servers`；
  - `onefish-core` 29/29 含；
  - `standard` 4/4 含；
  - 所有会话里 `### MCP server:` 出现 0 次。
- 工具面数据（同一次扫描）：
  - 一个 `onefish-core` 会话的 `request/header`：58 个工具，其中 30 个 `mcp__*` + 3 个资源工具；
  - 一个 `standard` 会话：80 个工具，其中 32 个 `mcp__*`；
  - 一个 `onefish-work` 会话：27 个工具，0 个 `mcp__*`（被 restrict 摘掉了）。
- OneFish 插件日志 `$env:USERPROFILE\.dsh\onefish-data\logs\plugin.log`：`工作会话 MCP 工具已隔离：…（本次 33 个，累计 33 个）`（33 = 30 个 `mcp__*` + 3 个资源工具）。

> 结论（先给一句）：**尾巴是真的，但当前尾巴的内容不是「服务器 instructions」，而是 `dsh-mcp-resources` 的服务器名单段**。三个 MCP server 都没有设置 `instructions`（`package/onefish-core/lib/mcp-core.mjs:19`、`components/bili/lib/mcp.mjs:96`、`components/self-reminder/lib/mcp.mjs:14` 的 `new McpServer({...})` 只传 `name`/`version`），所以 `mcp-client` 的 `### MCP server: <name>` 段从来没出现过。机制上如果哪个 server 以后发了 instructions，它会走同一条泄漏路径（§B.2）。

---

## 1. 结论摘要

| 问题 | 结论 | 一句话证据 |
|---|---|---|
| A. `dsh-mcp-client` 能挂进 preset 的 `plugins` 吗？ | **能**。它是普通 Cordis 插件（`name`/`inject`/`apply`），preset 的 `plugins` 就是普通 `EntryOptions` 行；官方 README 明确说「只属于一个 agent preset 的服务器继续用普通 `dsh-mcp-client` 行」 | `dsh-mcp-client\src\index.ts:40,43,203`；`dsh-agent-preset\src\index.ts:16-23`；`dsh-mcp-manager\README.zh.md:32` |
| A. 有没有服务依赖会失败？ | 硬依赖只有 `tools`（host 服务，preset 子树能解析）；`mcpResources` / `systemPrompt` 是可选 `ctx.inject`；它**不提供**任何服务，所以不触发 preset 的「服务泄漏」审计 | 同左 + `dsh-mcp-client\src\server-context.ts:28-39`；`dsh-agent-preset-registry\src\mount.ts:211-213` |
| B. 工具/instructions 落哪个 scope？ | 都落在**注册行所在的 preset scope**。agent 的 scope 父链决定可见性：只有该 preset 的 agent 看得到，`onefish-work` / `standard` 完全看不到（工具和提示词都是） | `dsh-tools\src\index.ts:148-152,199-227`；`dsh-system-prompt\src\index.ts:485-494,621-639`；`dsh-scope\src\store.ts:192-217` |
| C. 顶层 + preset 各挂一份会冲突吗？ | **不冲突，但没用**：`serverName` 按 scope 隔离、工具/段落同名跨层 shadow，不会报错；但全局那份仍然把尾巴送进 worker 的提示词，而且会多 3 个 MCP 进程、多一个 `createCore()` 实例 | `dsh-mcp-client\src\index.ts:55-58,212-233`；`dsh-tools\src\index.ts:202-218`；`dsh-system-prompt\src\index.ts:638` |
| C. 只挂 preset 会有什么后果？ | worker 尾巴消失；**`standard`（默认 preset）和以后默认新建的会话会失去全部 MCP 工具**；GUI 里三个 MCP 条目不再是 profile entry（设置表单/插件页看不到）；`mcp__` 命名不变；MCP 资源列表只在该 preset 的 agent 里出现 | `web-app\cordis.patch.yml:613-620`；`dsh\docs\subsystems\settings.zh.md:5-9`；实证 §0.3 |
| D. 有没有更轻的配置面？ | **没有**。`mcp-client` 的 config 里没有任何 allow/deny/按 preset 过滤/关 instructions 的字段；跟指令有关的只有 `maxInstructionBytes`，而且超限是让**连接失败**，不是静默丢弃 | `dsh-mcp-client\src\index.ts:161-190`；`src\connection.ts:316-319` |
| D. 那有没有更轻的替代？ | 有，但不是配置面：在 work agent 自己的 scope 里注册**同名空 section**，把全局的 `mcp:<server>` / `mcp-resource-servers` 影子盖掉。能消掉提示词尾巴，但连接还在 | `dsh-system-prompt\src\index.ts:414-422,485-494,638`；`dsh-agent\src\dispatch.ts:174-176` |
| E. 怎么验收？ | `npm test` 只能测 OneFish 自身结构；真正验收要**重载/重启**，再新开一个 `onefish-work` 和一个 `onefish-core`，读会话日志里的 `system/message` 与 `request/header`（§6 给清单和脚本） | `dsh-hmr\src\index.ts:384-407,930-976`；`dsh-app-boot\src\profile-context.ts:63-84` |

**推荐方案（细节见 §7）**：把三个 `dsh-mcp-client` 行整体移进 `preset-onefish-core.config.plugins`，删掉 profile 顶层三条，并同步改三个 setup 脚本；先「加 preset、留顶层」验证一轮，再「删顶层」切干净。同时把 `startupTimeoutMs` 设上、`failOnStartupError` 显式设 `false`。

**最坏情况（细节见 §7.3）**：preset 挂载失败 → GUI 里 OneFish Core 显示「加载失败」→ **新建不出一只 core 会话**，`work_start` 还能建 worker 但没人跟主人说话；或者切换瞬间所有已开 core 会话同时失去 MCP 工具（失忆），直到新开一个会话。

---

## 2. A. 挂载位置：它是不是普通插件？能不能挂进 preset？

### A.1 `dsh-mcp-client` 是普通 Cordis 插件，不是 bundle，也不是服务插件

- 包入口：`app.asar\dsh\node_modules\@deepseek-ai\dsh-mcp-client\package.json` 的 `"main": "lib/index.js"`、`exports["."] = ./lib/index.js`；`package.json` 里**没有** `dsh.bundle` / `dsh.client` 字段（对比 `onefish-core/package.json` 有 `dsh.bundle.patch`）。
- 插件三件套：

```ts
// app.asar\dsh\node_modules\@deepseek-ai\dsh-mcp-client\src\index.ts
40: export const name = 'mcp-client'
43: export const inject = ['tools']
203: export async function apply(ctx: Context, config: Config): Promise<void> {
```

  它是「命名空间插件」（只有具名导出、没有 default）；Loader 的 `unwrapExports()` 会取 `exports.default ?? exports`，所以这种模块会被当作带 `apply` 的插件对象挂载：
  - `app.asar\dsh\node_modules\@deepseek-ai\cordis-plugin-loader\src\index.ts:208-215`（`unwrapExports`）
  - `app.asar\dsh\node_modules\@deepseek-ai\cordis-plugin-loader\src\config\entry.ts:225-238`（`_init()` 里 `import` → `unwrapExports` → `registry.plugin`）
- 旁证：`dsh-mcp-manager` 就是把同一个命名空间当插件编程式挂载的：
  - `app.asar\dsh\node_modules\@deepseek-ai\dsh-mcp-manager\src\index.ts:24`（`import * as McpClient`）
  - 同文件 `:500`（`this.ownerContext.plugin(McpClient, this.toClientConfig(name, entry))`）

### A.2 preset 子树能挂哪些行：和 profile 一样是普通 Loader 行

- preset 的 `plugins` 类型就是 `EntryOptions[]` 的宽松版：
  - `app.asar\dsh\node_modules\@deepseek-ai\dsh-agent-preset\src\index.ts:16-23`（`Config` 只有 `id/name/description/order/plugins`）
  - `app.asar\dsh\node_modules\@deepseek-ai\dsh-agent-preset-registry\src\definition.ts:18-38`（`entryListProblem()` 只要求每行有非空 `name`，group 递归）
- 挂载实现：

```ts
// app.asar\dsh\node_modules\@deepseek-ai\dsh-agent-preset-registry\src\mount.ts
204: export async function mountPreset(ctx: Context, id: string, plugins: PresetDefinition['plugins']): Promise<PresetMount> {
205:   if (scopeOf(ctx) === undefined) throw new Error('agent-preset: mounting requires a scope')
206:   await ctx.fiber.await()
207:   const tree = new PresetTree(ctx)
209:   await tree.root.update(prepareProfileEntries(ctx, plugins as EntryOptions[], ctx.baseUrl))
210:   const audit = await auditRows(tree)
211:   const leaked = leakedServices(ctx, ctx.fiber)
```

  也就是说 preset 子树就是一个内存 `EntryTree`，每一行走和 profile 相同的 `prepareProfileEntries` + Loader 行路径。
- 解析基准也是同一个：`activate()` 把声明行的 `baseUrl` 带进 scope：

```ts
// app.asar\dsh\node_modules\@deepseek-ai\dsh-agent-preset-registry\src\index.ts
125:       const context = scope.ctx.extend({ baseUrl: record.context.baseUrl })
126:       const mount = await mountPreset(context, record.config.id, record.config.plugins)
```

  而 `EntryTree` 构造时 `this.ctx = ctx.extend({ baseUrl: ctx.baseUrl })`（`cordis-plugin-loader\src\config\tree.ts:52-57`），行导入统一走 `this.ctx.loader.internal.import(name, this.ctx.baseUrl!, {})`（同文件 `:191-192`）。
  因为 profile 顶层那三行**现在就能**解析 `@deepseek-ai/dsh-mcp-client`，而 preset 子树的 `baseUrl` 与 profile 行相同（`record.context` 是声明 preset 的 profile 行的 ctx），所以把同样的 `name` 搬进 preset 不会改变解析结果。这一点也可以拿现有 preset 旁证：`presets/onefish-core.patch.yml` 现在已经在 preset 里挂 `@deepseek-ai/dsh-persona`、`@deepseek-ai/dsh-tool-fs`、`@deepseek-ai/dsh-tool-web` 等（第 15、73、83 行），它们和 `dsh-mcp-client` 在同一安装树里。

### A.3 服务依赖会不会失败

- **硬依赖只有 `tools`**：`src\index.ts:43`；生成的配置目录也写着 `inject: tools`（`dsh\docs\config-catalog.zh.md:2475`）。`tools` 是 host 面服务（`dsh-web-app\cordis.patch.yml:497-506` 说明 agent 面才在 preset 里，`:523-534` 说明 jobs registry 这类服务留在宿主），preset 子树的 ctx 能解析根上注册的服务。
- **可选依赖**用 `ctx.inject` 拿，缺了就什么都不做，不会让插件失败：
  - `src\server-context.ts:28-39`：`inject(['mcpResources'])`、`inject(['systemPrompt'])`
  - `package.json` 的 `peerDependenciesMeta`：`dsh-mcp-resources` / `dsh-system-prompt` / `dsh-credentials` 都是 optional
  - 凭据只在 `expandTemplates` 时才查（`src\credentials.ts:23,62`），这三条配置没开。
- **它不提供任何服务**，所以不会触发 preset 的「服务必须 isolate」检查：
  - 审计判失败的两类：行导入/激活失败、根 realm 服务泄漏（`mount.ts:210-213`；`auditRows` 在 `:134-158`）
  - preset 文档：「preset 的服务提供方及其消费方必须共享同一个 `cordis:group` 隔离 realm」（`dsh-agent-preset-registry\README.zh.md:58`）。mcp-client 只是消费者，不适用。
- **连接失败会不会让 preset 挂不上？** 默认不会：
  - `failOnStartupError` 默认 `false`（`src\index.ts:173` stdio、`:186` http）；
  - `apply()` 等首次连接+工具同步（`:259`），失败且 `failOnStartupError=false` 时只记日志/进入重连，不抛错（`:260-262`；`README.zh.md:74`）。
  - 只有 `failOnStartupError: true` 才会拒绝激活 → 行激活失败 → preset 挂载失败。

### A.4 代价：preset 是「启动即挂载、挂不上就是终态」

- preset 在注册时就急切装载子树：`dsh-agent-preset-registry\src\index.ts:97-127`（`record.ready = this.activate(record)`，然后 `await record.ready`）。
- 挂载失败会记成 `broken` 并只 warn：`:133-137`（`logger.warn('agent preset <id>: ...')`）。
- `broken` 是**终态**：`:140-153` 的注释与 `diagnostic()`；`retain()` 对 broken 直接抛 `agent-preset/invalid`（`:248-264`）。
- 含义：顶层 MCP 行坏掉只是「这个 server 没工具」；preset 里的 MCP 行坏掉是「**这个 preset 不可用**」。这是风险面的根本变化（§7.3）。

**A 结论**：`@deepseek-ai/dsh-mcp-client` 是普通插件，preset 的 `plugins` 能挂；唯一硬服务依赖 `tools` 在 preset 子树可解析；它不提供 service，不会触发 isolate 审计。**但**挂载变「启动即决定、失败即终态」，所以 YAML/配置错误会直接毁掉 `onefish-core` preset。

> 未实测：我没有真的把行加进 preset 再重载，所以「能挂且连接成功」是代码/文档推导（§8）。

---

## 3. B. 作用域：工具、instructions、资源分别落在哪一层？

### B.1 工具：`tools.register()` 落在调用者 ctx 的 scope 层

- `ToolsService.register()`：

```ts
// app.asar\dsh\node_modules\@deepseek-ai\dsh-tools\src\index.ts
148:     return this.layers.effect(
149:       this.ctx,
150:       layer => layer.tools.insert(name, { definition, when: options.when }),
151:       { label: 'tools.register()' },
152:     )
```

  而 `ScopedLayers.effect()` 用 `scopeOf(ctx)` 决定写 global 还是某个 scope 的 overlay：

```ts
// app.asar\dsh\node_modules\@deepseek-ai\dsh-scope\src\store.ts
226:   effect(
231:     const scope = scopeOf(ctx)
236:       if (scope === undefined) {
237:         layer = this.global
238:       } else {
240:         if (existing === undefined) {
241:           layer = this.createLayer(scope)
242:           this.scoped.set(scope, layer)
```

- `mcp-client` 的工具注册点就是它的插件 ctx：`src\tools.ts:176-177`（`ctx.tools.register(definition)`），`ctx` 是 `syncTools(client, ctx, ...)` 传进来的插件上下文（`src\index.ts:241` → `startConnection(ctx, ...)`）。
- preset 子树的插件 ctx 带 preset 的 scope tag：
  - Tree 的 ctx 继承自 preset scope ctx（`tree.ts:52-57`），行的 ctx 再把原型接到 group ctx（`cordis-plugin-loader\src\config\entry.ts:101-112`：`Object.setPrototypeOf(this.ctx, this.parent.ctx)`），`scopeOf()` 沿原型链读 `kScope`（`dsh-scope\src\index.ts:154-156`）。
  - preset 文档也明说：「插件注册继承 preset scope，Agent scope 的父链接决定可见性」（`dsh-agent-preset-registry\README.zh.md:56`）。
- agent 的 scope 是 Agent 对象本身（`dsh-agent-loop\src\agent.ts:148-149`：`createScope(loopCtx, this)`），加入 preset 时把父链接指到 preset scope：
  - `dsh-agent-preset-registry\src\index.ts:281-290`（`bindScopeParent(key, generation.key)`）
  - `dsh-scope\src\index.ts:72-82`（绑定）、`:98-102`（`scopeChainOf` 从 key 一路到祖先）
- 读取时沿父链合并：`dsh-tools\src\index.ts:199-227` 的 `view()`：
  - `:200` `const layers = this.layers.chainLayers(scope)`
  - `:202-206` 全局层先铺上，再按「远→近」叠 scope 层（近者胜）
  - `:211-218` 过 restriction 后进入 `visible`
  - `chainLayers` 的定义：`dsh-scope\src\store.ts:192-199`（`scopeChainOf(scope).reverse()`，即最远祖先在前、自己最后）

**由此可得**：在 `onefish-core` preset 子树里注册的工具，只对「scope 父链里包含该 preset key」的 agent 可见。`onefish-work` / `standard` 的父链不包含它，所以在它们的 `view()` 里这些名字**根本不存在**（不是被 deny，是没注册到它们的链上）。

- 提示词里的工具声明也走同一份视图：`dsh-tools\src\index.ts:113-117`（`ctx.systemPrompt.tools(...)` → `this.definitions(scope, toolSet)`），所以「工具列表」和「可执行性」一起隔离。

### B.2 instructions：`systemPrompt.section()` 也按调用者 scope 落层

- 注入点：

```ts
// app.asar\dsh\node_modules\@deepseek-ai\dsh-mcp-client\src\server-context.ts
32:   ctx.inject(['systemPrompt'], (inner) => {
33:     inner.systemPrompt.section({
34:       name: `mcp:${server}`,
35:       order: inner.systemPrompt.getSectionOrder('MCP_SERVERS'),
36:       interpolate: false,
37:       text: () => connection.instructions(),
38:     })
39:   })
```

  `inner` 是 `ctx` 的 inject 子上下文，原型链继承同一个 scope tag；`SystemPrompt.section()` 用 `this.ctx`（被 Cordis 重绑为 use-site，见 §B.5）决定落哪层：

```ts
// app.asar\dsh\node_modules\@deepseek-ai\dsh-system-prompt\src\index.ts
485:   section(section: PromptSection): () => void {
489:     return this.layers.effect(
490:       this.ctx,
491:       layer => layer.sections.insert(section.name, section),
```

- 组装时按 agent 的 scope 合并：

```ts
// app.asar\dsh\node_modules\@deepseek-ai\dsh-agent\src\dispatch.ts
174: export function assembleContextFor(agent: Agent, signal?: AbortSignal): AssembleContext {
175:   return { agent, scope: agent, ...signal === undefined ? {} : { signal } }
```

```ts
// app.asar\dsh\node_modules\@deepseek-ai\dsh-agent-loop\src\agent.ts
298:     const toolSet = await this.loopCtx.tools.resolve({ agent: this, modelSelection: selection, signal })
300:       const assembly = await this.loopCtx.systemPrompt.assemble({ ...assembleContextFor(this, signal), modelSelection: selection, toolSet })
```

```ts
// app.asar\dsh\node_modules\@deepseek-ai\dsh-system-prompt\src\index.ts
621:   async assemble(context: AssembleContext = {}): Promise<PromptAssembly> {
622:     const scope = context.scope
623:     const scopeLayers = this.layers.chainLayers(scope)
638:     const sectionByName = this.layers.merge(scope, layer => layer.sections)
```

  `merge()` 的定义：`dsh-scope\src\store.ts:208-217`——先放全局，再按「远→近」覆盖同名，**近的 scope 胜**；所以 preset 里的 `mcp:<server>` 段会遮蔽同名的全局段（双挂时就是靠这个去重）。
- 空文本会被丢掉：`renderPrompt()` 只保留 `text.length > 0` 的段（`dsh-system-prompt\src\index.ts:297-302`）。

**结论**：preset 挂的 client 注册的 `mcp:<server>` 段，只出现在该 preset 的 agent 的 `system/message` 里；`onefish-work` / `standard` 的 assembly 不会看到它。

### B.3 资源工具与「服务器名单」段

`dsh-mcp-resources` 是**按 scope** 工作的：

- provider 注册在调用者 scope：

```ts
// app.asar\dsh\node_modules\@deepseek-ai\dsh-mcp-resources\src\index.ts
82:   register(server: string, provider: McpResourceProvider): () => void {
84:     const scope = scopeOf(ctx)
89:       yield this.layers.effect(ctx, (layer) => {
```

- 某个 scope 里出现第一个 provider 时，才在该 scope 注册三个共享工具；最后一个 provider 移除时一并移除：

```ts
 89:       yield this.layers.effect(ctx, (layer) => {
 90:         const first = layer.servers.isEmpty()
 91:         const remove = layer.servers.insert(server, provider)
 93:           if (first) layer.disposeTools = this.registerTools(scope)
...
110:   private registerTools(scope: ScopeKey | undefined): () => void | Promise<void> {
115:         const owned = createScope(ctx, scope)
119:       yield registerResourceTools(toolCtx, (server, request, exec) => this.request(server, request, exec))
```

- 服务器名单段按**读取者**的 scope 合并 provider：

```ts
 61:     ctx.inject(['systemPrompt'], (inner) => {
 62:       inner.systemPrompt.section({
 63:         name: 'mcp-resource-servers',
 64:         order: inner.systemPrompt.getSectionOrder('MCP_SERVERS'),
 66:         text: ({ scope }) => {
 67:           const names = [...this.layers.merge(scope, layer => layer.servers).keys()].sort()
 68:           return names.length === 0 ? '' : '## MCP resource servers\n\n' + ...
```

- 调用时也按 agent scope 解析服务器：`:124-127`（`this.layers.merge(exec.agent, ...).get(server)`，找不到就报「unavailable in this agent's scope」）。
- 三个工具名固定：`src\tools.ts:34,44,54`（`list_mcp_resources` / `list_mcp_resource_templates` / `read_mcp_resource`）。
- 官方文档把行为写得很直白：
  - 「调用方没有已配置 MCP 服务器时，在 native 或 PTC 模式下都看不到 MCP 提示词文本或资源工具」（`dsh-mcp-resources\README.zh.md:34`）
  - 「作用域中的首个提供方注册该作用域的共享工具；移除最后一个提供方会移除本地工具注册」（同文件 `:57`）
  - 「`tools.restrict()` … 注册在调用方自身作用域中的资源工具不受 allow/deny 掩码过滤」（同文件 `:121`）

**结论**：MCP client 只挂 `onefish-core` preset 时，资源工具和名单段只在该 preset 的 agent 里出现；worker 既没有资源工具，也没有名单段，连 `list_mcp_resources` 这个工具名都不存在。

### B.4 现有的尾巴：实测长什么样

§0.3 已经把数据列了，这里只给结论：

1. **工具已经摘干净了**：work 会话 `request/header` 里 0 个 `mcp__*`、0 个资源工具；插件日志记了 33 个 deny。
2. **提示词没摘干净**：同一个会话的 `system/message` 里有 `## MCP resource servers` 段，点名三个 server，并教模型用 `list_mcp_resources`——而模型手上没有这些工具。这就是「留了一个尾巴」的可观测形态。
3. **不是 instructions**：`### MCP server:` 在所有会话里出现 0 次。三个 server 的 `new McpServer({...})` 都没传 `instructions`（`mcp-core.mjs:19`、`bili/lib/mcp.mjs:96`、`self-reminder/lib/mcp.mjs:14`），`client.getInstructions()` 返回空，`connection.ts:316-317` 拼出来就是空串。
4. **如果以后有 server 发 instructions**：它会以 `mcp:<server>` 段进同一条 scope 链，漏的方式与名单段完全一样；preset 挂载同样能一次性堵住。

### B.5 为什么「service 方法里的 `this.ctx`」等于调用者 scope

这条容易看错，但它决定了 `systemPrompt.section()` 和 `mcpResources.register()` 的落层：

- Cordis 服务代理把方法包成影子方法，`this` 换成带 `ctx = useSite` 的影子对象：
  - `app.asar\dsh\node_modules\@deepseek-ai\cordis\src\utils.ts:158-165`（`createShadowMethod`，`if (thisArg === outer) thisArg = shadow`）
  - 同文件 `:170-203`（`createTraceable`，`:172` 求 `useSite`，`:177` `if (prop === tracker.property) return useSite`）
  - `app.asar\dsh\node_modules\@deepseek-ai\cordis\src\service.ts:42-58`（`tracker.property = 'ctx'`，`:53` `self.ctx = ctx`）

所以 `inner.systemPrompt.section(...)` / `inner.mcpResources.register(...)` 内部读到的 `this.ctx` 是 `inner`，`scopeOf(inner)` 就是预设 scope。

---

## 4. C. 重复挂载 / 共存：只挂 preset、顶层再留一份、或都留，会怎样？

### C.1 只挂 preset（顶层删除）

| 面 | 后果 | 证据 |
|---|---|---|
| worker 的工具面 | 现在：全局注册、被 `restrict` 摘掉；迁移后：这些名字根本不在它的 scope 链上，`mcpToolDenyList()` 算出空名单（`work-sessions.js:988-989`），什么也不用摘 | §3.1；`work-sessions.js:953-969` |
| worker 的提示词 | 名单段消失（merge 后为空 → 渲染时丢弃） | `dsh-mcp-resources\src\index.ts:66-71`；`dsh-system-prompt\src\index.ts:297-302` |
| `onefish-core` agent | 工具/资源/名单段都正常（scope 链命中 preset） | §3.1–3.3 |
| `standard`（默认 preset） | **失去全部 MCP 工具**：当前一个 standard 会话的 `request/header` 有 32 个 `mcp__*`，改后为 0 | `dsh-web-app\cordis.patch.yml:613-620`（`default: standard`）；§0.3 实测 |
| 迁移瞬间的旧 core 会话 | **失去 MCP 工具**：旧 generation 里没有 MCP 行，全局那份又被删；要等新开一个 core 会话才有 | `dsh-agent-preset-registry\README.zh.md:93`（已有 agent 保留旧组合）；§7.3 |
| `mcp__` 命名 | 不变。公开名是 `(serverName, rawName)` 的纯函数，和挂在哪无关 | `dsh-mcp-client\src\tools.ts:91-97` |
| MCP resources 列表 | 只在该 preset 的 agent 的名单段里出现；其它 agent 没有名单段、也没有资源工具。GUI 没有 MCP 资源列表（见下） | §3.3、`:66-71` |
| GUI 设置/插件页 | 三条 MCP 不再是 profile entry → 设置表单消失；「插件」页只管理 profile 的 bundle 与行，preset 内部行不可编辑 | `dsh\docs\subsystems\settings.zh.md:5-9`；`dsh-plugin-manager\README.zh.md:31` |
| mcp-manager 设置页/远程 | 本来就不管这三条：它只对账自己的 `config.servers`，且文档明说「管理器只治理全局面；只属于一个 agent preset 的 server 用普通 `dsh-mcp-client` 行」 | `dsh-mcp-manager\README.zh.md:32,114`；`src\index.ts:458-479` |

补充：本 build 的客户端包里**没有** MCP 专用设置页。对全部 `dsh-client-*` 包源码搜索 `mcpManager|mcp-manager|MCP server`，只命中 `dsh-api-remotes\src\client\index.ts:19,202`（把 `ctx.remote.mcpManager` 暴露给浏览器），没有页面消费它。所以「GUI 的 MCP 设置页」在本部署里实际就是 **Settings 里按 profile 条目 id 生成的通用表单**；把行搬进 preset 后，这三个表单会消失（不是坏掉，是没东西可编辑）。

### C.2 顶层 + preset 各挂一份

**不冲突**，理由三条：

1. `serverName` 保留是**按 scope** 的：

```ts
// app.asar\dsh\node_modules\@deepseek-ai\dsh-mcp-client\src\index.ts
55:  * Live `serverName` reservations per registration scope. Agent-scoped MCP
56:  * servers may reuse a namespace in another Agent, while global instances and
57:  * duplicates inside one Agent remain mutually exclusive.
59: const activeServerNames = new WeakMap<object, Set<string>>()
...
213:     const owner = scopeOf(ctx) ?? ctx.root
219:     if (names.has(config.serverName)) {
220:       throw new Error(`mcp-client: serverName "${config.serverName}" is already in use by another mcp-client instance — pick a unique serverName in cordis.yml`)
```

   顶层 → `scopeOf` 为 undefined → key 是 `ctx.root`；preset → key 是 preset scope 对象。**两个不同的 key，允许同名**。同一个 scope 内两条同名才会抛（`:219-222`），而这种抛错会让 preset 挂载失败。

2. 工具同名跨层是 shadow，不是冲突：
   - `dsh-tools\src\index.ts:199-227`：`inherited` 先用全局，再按远→近覆盖，**preset 层覆盖全局同名**；`NamedEntries.insert` 的重复报错只限同一 layer（`dsh-scope\src\store.ts:43-46`；`ToolLayer` 的报错在 `dsh-tools\src\index.ts:68-70`）。
   - 所以 core agent 调 `mcp__onefish-core__x` 会执行 **preset 那条连接**（近层胜）。
3. 提示词段同名也是 shadow：`dsh-system-prompt\src\index.ts:414-422`（重复检查带 scope 文案，只限同层）与 `:638`（`merge` 近者胜）。

**但代价和没用的地方**：

- **尾巴没解决**：work/standard 读的是全局层，全局那三个 client 仍然注册 `mcp-resource-servers` 的 provider（以及未来任何 instructions），worker 提示词照旧有名单段。
- **进程翻倍**：每台 server 两条连接 → 6 个 node 子进程（`onefish-core` / `bili` / `self-reminder` 各 2）。`mcp-core.mjs:17` 在模块顶层就 `createCore()`（`package/onefish-core/lib/core/index.js:36-155`：读 config、开 memory、persona、archive、idle、reminders、scheduler、embedding），即两个 `onefish-core` 实例。
- **状态写入有丢更新风险**：OneFish 的 memory 是「进程内内存态 → tmp+rename 整文件覆盖」（`package/onefish-core/lib/core/adapters/fs/memory-space.js:47-48,66-67`，`memory-store.js` 每进程缓存），没有跨进程锁；core 会话用 preset 副本、standard 会话用全局副本，两边同时 `memory_add` 会互相覆盖。reminder 有文件锁（`reminder-store.js:31-90`），相对安全；但两个实例的 idle/scheduler 各自算。
- **管理面更乱**：GUI 只能看到/管理 profile 行，preset 里那份对 manager 不可见（`restart`/`probe` 都够不着）。

**C 结论**：可以共存、不会因为「服务名/工具名撞车」报错，但**「顶层留一份当 fallback」不能作为方案**——它保留尾巴，还平白多一倍连接和状态副本。要回退就整体回退（把行搬回顶层、重载），而不是长期双挂。

### C.3 关于「MCP resources 列表」和资源工具名

- 三个资源工具是**按 scope 动态注册**的（§3.3），不是 base 固定常驻。因此：
  - 只挂 preset：`onefish-work` / `standard` 的工具表里连 `list_mcp_resources` 都不存在（现在 worker 是被 deny 摘掉的，worker 自己的 `view()` 里没有；standard 现在有）。
  - 双挂：全局层仍注册一份（`registerTools(undefined)`，`mcp-resources\src\index.ts:110-121`），preset 层再注册一份；core agent 里 preset 副本 shadow 全局副本，名字相同不重复。
- 名单段是「provider 名」的合并结果，按 name 去重（`merge` 是 `Map`，`store.ts:208-217`），不会出现同一 server 两个名字。
- GUI 侧没有 MCP 资源列表：资源是模型工具，不是客户端资源（客户端有独立的 `dsh-client-resources` 概念，与 MCP 无关）。

---

## 5. D. 更轻的配置面？`dsh-mcp-client` 的 config 逐字段

### 5.1 schema（两个 transport 的并集）

来源：`app.asar\dsh\node_modules\@deepseek-ai\dsh-mcp-client\src\index.ts:161-190`（`Config = z.union([stdio, streamable-http])`）；字段语义与默认值另有官方表格：`dsh-mcp-client\README.zh.md:55-70`；生成的目录：`dsh\docs\config-catalog.zh.md:2470-2558`。

| 字段 | 类型/默认 | 含义 | 源码行 |
|---|---|---|---|
| `transport` | `'stdio'` \| `'streamable-http'`，必填 | 选择子进程或 HTTP | `src\index.ts:163,178` |
| `serverName` | 必填，`[A-Za-z0-9_-]{1,32}` | 工具命名空间 `mcp__<serverName>__<raw>`；**同一注册 scope 内唯一** | `:164,179,52` |
| `command` | 必填（stdio） | 可执行文件 | `:165` |
| `args` | `string[]`，默认 `[]` | 参数，不经 shell | `:166` |
| `env` | `Record<string,string>`，默认 `{}` | 合并到清洗后的环境 | `:167` |
| `cwd` | `string`，默认 `''` | 子进程工作目录 | `:168` |
| `url` | 必填（http） | MCP endpoint | `:180` |
| `headers` | `Record<string,string>`，默认 `{}` | HTTP 头 | `:181` |
| `toolCallTimeoutMs` | 默认 60000 | 单次 `tools/call` 或资源请求超时 | `:169,182`（常量 `:46`） |
| `startupTimeoutMs` | 默认未设置 | 单次启动尝试（模板解析+协商+连接+首次工具同步）的预算 | `:170,183` |
| `closeTimeoutMs` | 默认 5000 | 传输关闭与本地清理预算 | `:171,184`（`:49`） |
| `expandTemplates` | 默认 false | 解析 `${credential:REF}` 并脱敏诊断 | `:172,185` |
| `failOnStartupError` | 默认 **false** | 首次连接/同步失败时是否拒绝插件激活 | `:173,186` |
| `maxInstructionBytes` | 默认 32768 | **服务器 instructions 的 UTF-8 字节上限** | `:174,187`（常量在 `src\connection.ts:54-55`） |
| `reconnect` | 对象，可选 | `enabled`(true) / `initialDelayMs`(500) / `maxDelayMs`(30000) / `maxAttempts`(10) | `src\index.ts:151-156,175,188` |

### 5.2 这些字段里，**没有**任何「按 preset 过滤 / 关指令 / allow/deny」的面

逐条排除：

- **没有工具 allow/deny/filter**：schema 全部字段见上表；`syncTools()` 无条件把所有 `tools/list` 结果注册（`src\tools.ts:134-177`），唯一的拒绝是「同一 server 内部重名」（`:140-144`）和「注册冲突整体回滚」（`:175-186`）。
- **没有 instructions 开关**：`connection.ts:316-319` 只在拿到非空文本时拼段并做字节上限检查；`server-context.ts:32-39` 无条件注册 section（`text` 返回当前 instructions，空串时渲染丢弃）。要「关掉」只能靠 scope（挂载位置）或同名 section shadow（§5.3）。
- **`maxInstructionBytes` 不是「截断/忽略」**：超限会抛 `McpLocalError`，走向连接失败/重连（`connection.ts:316-319` → `:330-342`），不会静默丢指令。设小它只会让连不上。
- **没有 preset/scope 字段**：`serverName` 的唯一性文档也写成「同一注册 scope」（`src\index.ts:55-58`），scope 由**挂载点**决定，不由配置决定。
- **`enabled` 不是 config 字段**：行是否启用是 Loader 行属性 `disabled`（`cordis-plugin-loader\src\config\entry.ts:75-85`），preset 行也支持（现有 preset 已用 `disabled: !!js process.platform === 'win32'`：`presets/onefish-core.patch.yml:145-151`）。它只能整条 server 开关，不能按 preset 过滤。

`dsh-mcp-manager` 的 config 也只有 `servers`（`src\index.ts:195-197`），没有过滤面；而且它明确只管全局（`README.zh.md:32`）。

**D 结论（回答「有没有更轻的配置面」）**：没有。决定 MCP 可见范围的唯一结构就是「这一行挂在谁的 scope 下」；instructions 也没有配置开关。想轻，只能改代码。

### 5.3 唯一更轻的替代（代码级，不是配置）：同名 section 影子

机制（全部有源码依据）：

- 提示词段按名字在 scope 链上 shadow，近者胜：`dsh-system-prompt\src\index.ts:638` + `dsh-scope\src\store.ts:208-217`；
- 同一层内才判重：`dsh-system-prompt\src\index.ts:414-422`；
- agent 的 assembly scope 就是 Agent 对象（`dsh-agent\src\dispatch.ts:174-176`；`dsh-agent-loop\src\agent.ts:148-149`），所以在 `agent.ctx` 上注册的段正好落在最内层；
- 空文本段会被渲染丢弃（`:297-302`）。

做法：OneFish 在 `isolateWorkAgent()` 里（或 `agent/created` 后），对 `onefish-work` 的 agent 执行：

```js
const sp = agent.ctx.systemPrompt;                 // 不存在就跳过
const order = sp.getSectionOrder('MCP_SERVERS');   // 3100
for (const name of ['mcp:onefish-core', 'mcp:onefish-bili', 'mcp:onefish-self-reminder', 'mcp-resource-servers']) {
  sp.section({ name, order, interpolate: false, text: '' });
}
```

效果与限制：

- 能消掉 work 会话 `system/message` 里的 MCP 尾巴（工具本来已被 restrict）。**不会**停止连接，也不满足「worker 根本不连」。
- 依赖两个内部命名：`mcp:<serverName>`（`server-context.ts:34`）和 `mcp-resource-servers`（`mcp-resources\src\index.ts:63`）。DSH 改名字就静默失效，属于「没有契约的补丁」。
- 每次 agent 创建注册一次，disposer 跟着 agent.ctx 的生命周期走，不需要记账。
- 测试好写：`test\work-sessions.test.mjs` 的假 ctx（`:129-131` 起，只有 `tools`/`get`/`on`）没有 `systemPrompt`，补一个记录用的假对象即可；但要防「systemPrompt 不存在」时不影响现有行为。
- 需要改 `package/onefish-core/lib/work-sessions.js`（本次任务不允许，故只作为备选）。

---

## 6. E. 验收方式

### 6.1 `npm test` 能覆盖什么、覆盖不了什么

能覆盖（都是读 `package/onefish-core` 的现有测试推出来的）：

- `test\preset-tools.test.mjs`：YAML 能解析、`onefish-core`/`onefish-work` 两个定义存在、**行 id 唯一**（`:32-35`）、必备行齐全（`:42,58,63-67`）、不该有的行不出现（`:38-40`）。往 `preset-onefish-core.plugins` 里加三行 MCP，只要 id 不重复就会通过；它**不**要求「行集合完全等于某个白名单」。
- `test\architecture.test.mjs:39-40`：只检查 preset 文本不含 QQ/`qq_send_message`/`onefish-qq`。
- `test\core.test.mjs:94-100`：只检查 preset YAML 的结构（第一个 insert、`config.id`、`plugins` 里有 `persona`）。
- `test\work-sessions.test.mjs`：用假 ctx 覆盖 restrict 的差集/重入/回滚（`:278-299,552-555,612-615`），**与真实 scope/挂载无关**。

覆盖不了：

- preset 子树能否真的解析并挂上 `@deepseek-ai/dsh-mcp-client`；
- preset scope 的继承、agent 父链、工具/段落的真实可见性；
- 连接、工具注册、instructions 消失、资源工具消失；
- GUI 的 preset 状态、设置表单。

所以 `npm test` 是「不回归」门槛，不是「功能验收」。

### 6.2 改完之后怎么让改动生效

先把事实说清：

- `presets/onefish-core.patch.yml` 是 **bundle patch 文件**，列在 `package/onefish-core/package.json` 的 `dsh.bundle.patch` 里（`./cordis.patch.yml`、`./presets/onefish-core.patch.yml`）。
- HMR 的配置监视只盯 `profile.cordis.patch.yml`、`~/.dsh/cordis.patch.yml` 和 profile 的 `package.json`（`dsh-hmr\src\index.ts:384-407`）；**不监视 bundle 的 patch 文件**。所以「只保存 preset YAML」不会自动触发重组。
- 但每次重组都会**重新从磁盘读 bundle patches**：`readProfilePatches()` = `readBundlePatches()` + profile patch + home patch + overlays（`dsh-app-boot\src\profile-context.ts:63-84`）；HMR 的重组路径是 `reconcileProfile()` → `readProfilePatches()`（`dsh-hmr\src\index.ts:930-976`，`:942`），再 `recomposeProfile()`（`:974`）。

因此有两条路：

1. **最稳：完全重启 DSH**（退出桌面进程再打开）。重启时 bundle patches 会重新从磁盘读取，preset 定义直接带上新行，不需要 HMR。
2. **不重启**：触发一次 profile 重组。前提是 HMR 行处于启用状态；`dsh-base\cordis.patch.yml:28-33` 默认挂 `dsh-hmr`，profile 没有覆盖它。可用的触发点：
   - GUI 侧边栏「插件」页把任一行关再开（走 `setPluginEnabled` → `reload()` → `hmr.reconcileProfile()`：`dsh-plugin-manager\src\index.ts:928-939`、`:1349-1358`）；
   - 或按 `docs/HANDOFF.md:133-138` 的 `plugin_manager set_plugin include:onefish-core enabled=false/true`（同样会 `reload()`）；
   - 注意：这两种「重载」都会走 `reload()` → `hmr.reconcileProfile()`，也就是**都会重新读 bundle patch**；本部署没有「只重启某个插件、不重读配置」的路径。真正不会生效的情况只有一种：**改了文件，但什么重载/重启都没做**。

### 6.3 最小验证清单

按顺序做，每一步都有可观察结果：

| # | 做什么 | 期望 | 怎么读 |
|---|---|---|---|
| 0 | 记录基线（可选） | 现有 work 会话 `system/message` 含 `## MCP resource servers`，`request/header` 0 个 `mcp__*` | §6.4 的脚本 |
| 1 | 改 YAML + 三个 setup 脚本；把顶层三行从 profile 删掉 | — | `git diff` 只涉及这些文件 |
| 2 | `npm test`（在 `package/onefish-core`） | 全绿；`preset-tools` / `architecture` / `core` 不回归 | 终端输出 |
| 3 | 重启 DSH（或触发 recompose） | 宿主正常起来 | GUI 可用 |
| 4 | 看 preset 状态 | 新建会话的 preset 选择器里 **OneFish Core 不出现「加载失败」徽标**（`dsh-client-ui-agent-preset\src\client\locales.ts:66,107`） | GUI |
| 5 | 新建一个 OneFish Core 会话 | 工具表里有 `mcp__onefish-core__persona_get` / `memory_search` / `mcp__onefish-self-reminder__self_reminder_list` / `mcp__onefish-bili__*` 和 3 个资源工具；`system/message` 含 `## MCP resource servers` 且列三个名字 | §6.4 脚本 / GUI 里让它调一次 |
| 6 | 让 OneFish 跑一个 `work_start`（或等一个 worker 起来） | worker 的 `system/message` **不含** `## MCP resource servers`；`request/header` 0 个 `mcp__*`、0 个资源工具 | §6.4 脚本 |
| 7 | 看 OneFish 插件日志 | 不再出现 `工作会话 MCP 工具已隔离`（因为全局已经没有 MCP 工具可摘；出现说明还有顶层残留） | `~\.dsh\onefish-data\logs\plugin.log` |
| 8 | 旧会话回归 | 迁移前就开着的 core 会话**失去** MCP 工具（旧 generation 没有 preset 内 MCP）；这是预期，不是新 bug | 让它调 persona_get 会 `UNKNOWN_TOOL` |
| 9 | 回退（如果 4/5 失败） | 把 preset 里的三行搬回 profile、恢复三个 setup 脚本、重启 | — |

### 6.4 读会话日志的最小脚本

会话日志是 zstd 压缩的 JSONL：`$env:USERPROFILE\.dsh\sessions\<workspace-slug>\<sessionId>\session.v4.jsonl.zstd`。Node 26 自带 `zlib.zstdDecompressSync`。把下面存成 `check-session.mjs`，传会话文件路径：

```js
import fs from 'node:fs';
import zlib from 'node:zlib';

const text = zlib.zstdDecompressSync(fs.readFileSync(process.argv[2])).toString('utf8');
for (const line of text.split('\n')) {
  if (!line.startsWith('{')) continue;
  let rec; try { rec = JSON.parse(line); } catch { continue; }
  if (rec.type === 'system/message') {
    const t = rec.data?.message?.content?.[0]?.text || '';
    console.log('system:', {
      resourceSection: t.includes('## MCP resource servers'),
      serverInstructions: t.includes('### MCP server:'),
      mcpNames: (t.match(/mcp__[A-Za-z0-9_-]+__/g) || []).length,
    });
  }
  if (rec.type === 'request/header') {
    const names = (rec.data?.header?.tools ?? rec.data?.tools ?? []).map(t => t.name);
    console.log('tools:', names.length,
      'mcp:', names.filter(n => String(n).startsWith('mcp__')).length,
      'resource:', names.filter(n => ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'].includes(n)).length);
  }
}
```

判读：

- worker：`system.resourceSection === false`，`tools.mcp === 0`，`tools.resource === 0`。
- core（新会话）：`resourceSection === true`，`tools.mcp > 0`，`tools.resource === 3`。
- 旧 core 会话：工具表 `tools.mcp === 0`（旧 generation 里没有 MCP 行，全局那份又被删）；`system.resourceSection` 也应为 `false`（provider 已随全局行销毁）。这一条就是 §7.3 的「断档」。

### 6.5 需要主人做什么

- 决定 `standard` 是否也要 MCP（见 §8 第 2 条）。如果也要，方案要变（把三行同时塞进 `preset-standard`，或用影子方案）。
- 改完在 GUI 里**重启 DSH**（或点插件页触发重组）；worker 没有插件管理工具，不能自己重载。
- 新建一个 OneFish Core 会话做 §6.3 的 5/6/8。
- 如果第 4 步看到「加载失败」：立刻回退（`git checkout -- package/onefish-core/presets/onefish-core.patch.yml` + 恢复 profile 三行 + 重启）。旧 generation 的会话不会因为回退文件而坏，但重启后它们会用旧文件建新 generation。

---

## 7. 推荐方案与风险

### 7.1 推荐：分两阶段迁移「先加 preset、再删顶层」

**阶段 A（加）**

在 `presets/onefish-core.patch.yml` 的 `preset-onefish-core.config.plugins`（第 14–88 行）末尾追加三条（路径改由 `DSH_HOME` / `USERPROFILE` 在加载时派生，不写死本机路径，只补加固字段）：

```yaml
          - id: mcp-onefish-core
            name: '@deepseek-ai/dsh-mcp-client'
            config:
              serverName: onefish-core
              transport: stdio
              command: node
              args:
                - !!js "(process.env.DSH_HOME || process.env.USERPROFILE + '/.dsh') + '/OneFish/package/onefish-core/lib/mcp-core.mjs'"
              toolCallTimeoutMs: 120000
              startupTimeoutMs: 30000        # 加固：卡死的 server 不会把 preset 挂载挂住
              failOnStartupError: false      # 显式：连接失败只少工具，不毁 preset
```

`mcp-onefish-bili`（带 `env` 两条）与 `mcp-onefish-self-reminder`（带 `env` 一条）同样搬。此时**先别删 profile 顶层**；重载后：

- 新开的 core 会话走 preset 版（工具/段落 shadow 全局）；
- 旧 core 会话和 standard 仍走全局版；
- 尾巴暂时还在（worker 读全局）；这一步只验证「preset 能挂」。

**阶段 B（删）**

验证阶段 A 通过后：

1. 删掉 profile `cordis.patch.yml` 的三个 MCP 段（129–143、145–158、174–186）；
2. 同步三个安装脚本，避免下次 setup 把顶层加回来：
   - `package\onefish-core\scripts\setup-dsh.mjs:159-200`（`patchProfileMcp()`：删掉写 `onefish-core` MCP 段的逻辑，或改成「检查 preset YAML 已有，不写 profile」）；
   - `components\bili\scripts\setup-dsh.mjs:156-159`；
   - `components\self-reminder\scripts\setup-dsh.mjs:86-89`。
3. `work-sessions.js` 的 restrict 逻辑可以保留（幂等、名单为空时直接 return，见 `:988-989`），但要知道它的日志会消失；也可以顺手删掉，减少代码面。
4. 重载/重启。

**为什么阶段 A 先做**：它把「preset 挂不上」的风险单独隔离出来——那时顶层还在，最坏也只是 worker 尾巴没消、多 3 个进程；确认 preset 稳定后再切，切的时候已经有一个带 preset MCP 的 core 会话可用，断档只影响「阶段 A 之前就开着的 core 会话」。

**不推荐「顶层 + preset 各留一份长期共存」**：见 §C.2，尾巴没消、进程翻倍、状态副本。

**如果主人不想动 preset（保守方案）**：只做 §5.3 的同名 section 影子（OneFish 代码，约 20–30 行）。它能消掉 worker 的提示词尾巴，风险只在 OneFish 内部；代价是 worker 仍然连着三个 MCP server（不是「根本不连」）。

### 7.2 迁移时顺手要做的加固

1. `startupTimeoutMs: 20000~30000`——否则 stdio server 卡住时，`apply()` 永远等 `connection.ready`（`src\index.ts:259`），`mountPreset` 的 `auditRows` 会一直等（`mount.ts:134-158`），preset 注册卡住，宿主启动也可能跟着卡。
2. `failOnStartupError: false` 显式写出来——默认就是 false，但写出来防止以后有人误改。
3. 三条行的 `id` 在 preset 内唯一（`entryListProblem` 不要求 id，但 `preset-tools.test.mjs:34` 要求 id 唯一；空 id 会被 Loader 随机生成，不利于诊断）。
4. 三个 `serverName` 在同一个 preset scope 内互不相同（`src\index.ts:219-222`），否则 preset 挂载直接失败。
5. 不要把 `mcp-manager` 的 `servers` 配上同名条目：manager 挂在 root scope，和 preset 不冲突，但 GUI 的 MCP 面板只会显示它自己那份（preset 里那份根本不在列表里），同名却「看不到、删不掉」，容易误判成没生效。

### 7.3 如果按推荐动手，最坏会坏成什么样（具体）

按严重度排：

1. **`onefish-core` preset 挂载失败 → OneFish 主会话建不出来。** 触发条件：preset YAML 里三行有任何导入/激活失败（包名拼错、行名写错、配置 schema 不合法、同一 preset 里 `serverName` 重复、`failOnStartupError` 被写成 true 且 MCP server 起不来）。后果链：`mountPreset` 抛错（`mount.ts:210-213`）→ `broken` 记录（`registry\src\index.ts:133-137`）→ `retain()` 抛 `agent-preset/invalid`（`:248-264`）→ GUI 里 OneFish Core 显示「加载失败」→ **点它新建会话失败**；**如果是重启后才发现 broken，已有 core 会话也无法恢复**（`dsh-api-session-controller\src\agent.ts:298-308`：恢复同样走 `composeAgent()`；同文件 `:261-272` 里 `presets.resolve()` 后 `presets.mount()` 会对 broken 抛 `agent-preset/invalid`）。此时：
   - `onefish-work` preset 本身没坏：如果还有旧 core agent 活着（不重启的 HMR 场景），它仍能调 `work_start` 建 worker；但如果连旧 core 会话都没有（重启场景），就没人发起任务，worker 等于没人用；
   - 不重启场景下，已经在跑的旧 core 会话还活着（旧 generation），但因为顶层 MCP 已删，它们**没有任何 MCP 工具**：人格卡读不出（`mcp__onefish-core__persona_get` 不存在）、记忆搜不到、bili/自用记事工具全没；而 persona 提示词还在教它调这些工具，模型会反复撞 `UNKNOWN_TOOL` 或改口说「工具不可用」；
   - 修复只能改文件 + 重启，worker 帮不上（它没有插件管理工具）。
2. **切换瞬间所有已开 core 会话「失忆」。** 只要按「一次改完 + 重启」而不是阶段 A/B：旧会话保留旧 preset generation（没有 MCP 行），全局 MCP 行又随重启消失（`registry\README.zh.md:93`；`dsh-agent-preset-registry\src\index.ts:164-168` 的 collect 只在 retired 且 users=0 时销毁）→ 主人当前那个 OneFish 会话从下一轮起失去 persona/memory/reminder/bili 工具。必须新开一个 core 会话才恢复。**这是最容易被当成「OneFish 坏了」的现象。**
3. **`standard` 会话永久失去 MCP 工具。** `standard` 是 `agent-preset-registry` 的默认 preset（`web-app\cordis.patch.yml:613-620`），现有 standard 会话实测有 32 个 `mcp__*` 工具；迁移后为 0。如果主人用 standard 做 DSH 开发，会突然发现「记忆/人格/记事工具没了」。同理，任何以后新建但不显式选 OneFish Core 的会话都没有这些工具。
4. **YAML 语法错 → 宿主启动失败。** bundle patch 在启动时解析，解析失败直接抛（`dsh-app-boot\src\index.ts:591-609`），宿主装了 fail-loud（同文件 `:899-948`，`fatal load failure`）→ 桌面版起不来，GUI 都没有，只能手改文件/`git checkout` 后重开。这比「preset broken」还重，因为连 worker 都没有。
5. **半新半旧：改了 YAML 但没触发 recompose。** 因为 HMR 不监视 bundle patch，只保存文件的话一切照旧——尾巴还在、连接还在，主人以为修好了。必须重启或手动触发一次重组（§6.2）。
6. **双挂（阶段 A 停留太久）。** 6 个 node 子进程、两个 `onefish-core` 实例读同一份 `onefish-data`；core 会话走 preset 副本、standard/旧会话走全局副本，双方同时写 memory 时是「内存态整文件覆盖」的 last-writer-wins（`memory-space.js:47-48,66-67`），可能丢一条记忆；reminder 有文件锁，问题小一些。尾巴也还在。
7. **GUI 管理面消失。** 三条 MCP 不再是 profile entry，Settings 里对应的配置表单没了；mcp-manager 页本来就不含它们。以后要改 server 的 command/env/超时，只能改 `presets/onefish-core.patch.yml` 并重载；`mcp-manager` 的 `restart`/`probe` 对它们无效。
8. **setup 脚本回写造成「复活」。** 如果只改 profile 不改三个 setup 脚本，下次跑 `setup-dsh.mjs`（或组件安装）会把顶层 MCP 段重新写回 profile（`setup-dsh.mjs:159-200`；bili `:156-159`；self-reminder `:86-89`），于是回到双挂状态：尾巴回来、进程翻倍，而且主人很难看出是哪次 setup 干的。

### 7.4 风险与收益对照

| 做法 | 尾巴 | 连接 | standard | 风险 | 可单测 |
|---|---|---|---|---|---|
| 现状（restrict） | 在 | 连着 | 有工具 | 低 | 是 |
| 只加 section 影子（§5.3） | 消 | 连着 | 有工具 | 低（只改 OneFish） | 是 |
| preset 挂 + 删顶层（推荐） | 消 | worker 不连 | **失去** | 中-高（preset broken / 断档） | 否（挂载没法单测） |
| 双挂 | 在 | 双份 | 有工具 | 中（进程/状态副本） | 否 |

---

## 8. 未确认项（没有实测，不当作结论）

1. **preset 里挂 `dsh-mcp-client` 的端到端**：能解析、能连、工具注册到 preset 层、调用能路由——全部是代码/文档推导，**没有重载实测**。这是 A/B 的核心假设，动手前应先在阶段 A 验证（§7.1）。
2. **主人当前 GUI 的默认 preset 是 `standard` 还是 `onefish-core`**：`web-app` 的 registry 默认是 `standard`（`:620`），profile 里没有找到 `selectedDefault` 的持久化覆盖；历史会话里 core 29 个、standard 4 个。所以「`standard` 失去 MCP」的影响面取决于 GUI 每次建会话是否都会带上一次的选择——未验证。
3. **HMR 是否会在 bundle patch 文件变化时自动重组**：代码显示配置监视只覆盖 profile patch / home patch / `package.json`（`dsh-hmr\src\index.ts:384-407`），但 `profileModules`/模块监视是否覆盖 `link:` 的仓库目录未实测。**保守按「不会自动生效」处理**。
4. **`mcpResources.register()` 在 preset 下 `this.ctx` 是否真的重绑到 use-site**：机制与 `tools.restrict()` 相同（`cordis\src\utils.ts:170-203`），文档也写「按 scope」（`mcp-resources\README.zh.md:12,57`），但没在 preset 场景实测。
5. **重载后旧 generation 的 MCP 进程释放时机**：`collect()` 要 `retired && users===0`（`agent-preset-registry\src\index.ts:164-168`）；在旧会话被销毁前，旧 generation 的插件树（如果它当时也挂了 MCP）不会释放。多次重载可能叠加多套 MCP 进程——未实测。
6. **有 instructions 的 MCP server 在 preset 下是否被正确隔离**：机制上会（`mcp:<server>` 段按 scope 注册），但当前三个 server 都不发 instructions，没有真实样本。
7. **`standard` 会话现在实际有 MCP 工具**：已从一条 standard 会话日志的 `request/header` 看到 32 个 `mcp__*`，但只抽查了 1 条；其它 standard 会话未逐条确认。
8. **GUI「加载失败」徽标**：客户端代码里有 `brokenBadge`（`dsh-client-ui-agent-preset\src\client\locales.ts:66`），但没在真实 broken 状态下看过。

---

## 9. 本次验证方式

- 只读：没有改 `package/`、没有改 profile、没有重载、没有 commit/push、没有跑 `npm test`。
- 源码：以 asar 内 0.2.2-rc.3 的 `src/*.ts` 为准，关键结论都落到 `文件:行号`；与 `lib` 产物抽查一致（如 `unwrapExports`、`tools.register`、`systemPrompt.section`）。上述为 2026-12-05 历史快照口径；2026-12-23 的现行双版本实现见顶部状态。
- 运行时实证：解压 39 个会话日志的 `system/message` / `request/header`，看到 worker 提示词含 `## MCP resource servers`、工具表 0 个 `mcp__*`；core/standard 有工具与段落；`### MCP server:` 全为 0（三个 server 都不发 instructions）。
- 文档旁证：DSH 自带的 `mcp-client` / `mcp-manager` / `mcp-resources` / `agent-preset-registry` README 与 `docs/subsystems/settings.zh.md`，都指向同一结论：scope 由挂载点决定，manager 只管全局。

`git status` 验收见交付汇报（工作区只多出本文件）。
