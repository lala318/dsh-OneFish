# 工作会话 MCP 隔离：两个漏口的只读调研与方案

调研日期：2026-12-05　分支：`self-reminders`　基线 commit：`08e7912 feat(work): isolate MCP tools and resources from work agents`

本文只做调研，不改 `package/onefish-core` 任何代码、不改配置、不重载插件、不跑测试。

> **状态（2026-12-05）**：本文的 MCP 部分已被 `docs/mcp-preset-isolation.md` 复核更新。原文「MCP server 的 instructions 会进工作会话提示词」的结论不成立——那段提示词实际是 `dsh-mcp-resources` 的服务器名单段，三个 server 都未声明 instructions。下文相关两处已就地标注更正。
>
> **状态更新（2026-12-17，0.2.2 历史快照）**：本文是 2026-12-05 的调研快照，当时的当前主线为 `main`。三条 MCP 已于 2026-12-10（commit `3e8de28`）迁入 `onefish-core` preset，profile 顶层段已删除；worker 不再继承。`work-sessions.js` 的无参 `tools.definitions()` 按全局层摘工具的写法只适用于当时的旧布局，迁移后全局视图为空时自然 no-op。**不要把这段结论照抄到 `onefish-memory` guard**：preset 作用域的工具要用 `tools.definitions(agent)` 才读得到（Agent 即 ScopeKey）；2026-12-17 实测记忆整理 guard 摘 33 个、会话只剩当时的 8 个白名单工具（现行 5 个）。
>
> **当前实现（2026-12-23，DSH 0.2.2-rc.3 + 0.3.x）**：正文是 2026-12-05 的 **0.2.2-rc.3 历史快照**，其中 `tools.definitions(...)` 的接口/行号、worker 只摘 MCP 的描述和“只剩 8 个白名单”的数字都不是现行实现，保留用于对照原方案。现行分支 `dsh-0.3-compat` 的实现是：
> - 版本判别：注册时 `typeof ctx.tools?.definitions === 'function'`。0.2 用 `register(definition, { when })` + `definitions(scope)`；0.3 用单参 `register(definition)` + `getAll(scope)`。
> - 工作工具：0.3 在 `agent/created` 与 `tools/change` 对所有存活 Agent 做 Agent-scope `restrict`：非 `onefish-core` deny 8 个工作/会话工具；`onefish-core` 且 workflow 关闭时只留 `work_log`（deny 其余 7 个）。MCP 兜底继续保留。
> - 记忆整理：白名单现行 5 个（`persona_get`、`memory_day_read`、`memory_search`、`memory_list`、`memory_apply_ops`）；读 API 缺失会 WARN，空清单与 PTC 根分别有明确日志；额外注册 `ctx.tools.guard` 做执行期兜底。**0.3 Web 默认 profile 的 CUA 会以 Agent-owned scope 给每个 Agent 注册 `cua_run_code`，agent scope 的 `restrict` 摘不掉**，所以该 profile 下 memory 的 `getAll` 是 5 个白名单 + 这个工具；guard 会拒绝它。实机读数与待决项见 `docs/HANDOFF.md` 2026-12-23 节。
> - 范围：Default Native only；PTC 暂不支持。`getAll(agent)` 只返回 `run_code` 时显式告警，`run_code` 视为保留名，不交给 `restrict`。
> - 仍不依赖 `@deepseek-ai/*` 包、不设置 `engines.dsh`/peer。双版本测试与隔离实例结果见 `docs/HANDOFF.md` 与 `package/onefish-core/README.md`。下文历史快照中的 0.2.2/0.3.0 行号与结论请勿直接当现行接口依据。

---

## 0. 证据口径（重要）

### 0.1 DSH 包源码的真实根目录

桌面版把整个 DSH 运行时打进了一个 asar 包。**真实的包源码根目录是 asar 内的 `dsh/node_modules/`**：

```
$env:USERPROFILE\AppData\Local\Programs\DeepSeek Harness\resources\app.asar
  └── dsh\node_modules\@deepseek-ai\<package>\{src,lib}
```

- asar 文件本身：`$env:USERPROFILE\AppData\Local\Programs\DeepSeek Harness\resources\app.asar`（约 209 MB）
- `app.asar.unpacked\dsh\node_modules` 里只有原生模块（node-pty、koffi、fontkit 等），**没有** `dsh-tools` / `dsh-agent` 的 JS。
- 当时（2026-12-05 快照）的桌面运行时版本（`$env:USERPROFILE\.dsh\dsh-runtimes\dsh-primary-runtime\runtime.json`）：`desktopVersion 0.2.2-rc.3`。现行适配同时面向 0.2.2-rc.3 与 0.3.0-rc.5。
- 本机另一个 DSH 依赖树 `$env:USERPROFILE\.dsh\surfcore-repo\node_modules\@deepseek-ai` 是 **0.1.1-rc.2**，包结构已经不同（那里叫 `dsh-agent-presets`，新版叫 `dsh-agent-preset` + `dsh-agent-preset-registry`）。**本历史快照的所有结论以 0.2.2-rc.3 的 asar 为准，没有引用 surfcore-repo 的旧版。**

因为 PowerShell/read 工具都进不去 asar，我把需要的包解到了 `%TEMP%` 再阅读：

```
解包副本根：$env:USERPROFILE\AppData\Local\Temp\asarprobe\extracted\dsh\node_modules\@deepseek-ai\
解包脚本：  $env:USERPROFILE\AppData\Local\Temp\asarprobe\asarprobe.mjs
```

下文写法约定：

- `app.asar\dsh\node_modules\@deepseek-ai\<pkg>\src\x.ts:行号` = 权威路径 + 行号（asar 内路径）
- 括号里的 `(解包副本 ...:行号)` 是同一文件在 `%TEMP%` 的实际读取位置，行号一致
- 每个包同时有 `src/*.ts`（带完整 JSDoc 的原始源码）和 `lib/*.js`（真正被加载的产物）。语义以 `src` 为准；关键处我贴了 `lib` 的行号以便对照

复现解包（不需要任何依赖，纯 Node）：

```bash
node <上面那个 asarprobe.mjs> "$env:USERPROFILE\AppData\Local\Programs\DeepSeek Harness\resources\app.asar" \
  extract "dsh/node_modules/@deepseek-ai/(dsh-tools|dsh-agent|dsh-agent-preset|dsh-agent-preset-registry|dsh-mcp-client|dsh-mcp-manager|dsh-mcp-resources|dsh-scope)/.*" <输出目录>
```

（脚本内容：读 asar 头 8 字节 → `readUInt32LE(4)` 得 header pickle 长度 → header 缓冲区偏移 4 读字符串长度、偏移 8 起是 JSON → 文件数据位于 `8 + headerSize + offset`。注意字符串长度在 header 缓冲的**偏移 4**，正文从**偏移 8** 开始，这点错了会解析失败。）

### 0.2 OneFish 侧文件

- `$env:USERPROFILE\.dsh\OneFish\package\onefish-core\lib\work-sessions.js`
- `$env:USERPROFILE\.dsh\OneFish\package\onefish-core\lib\index.js`
- `$env:USERPROFILE\.dsh\OneFish\package\onefish-core\presets\onefish-core.patch.yml`
- `$env:USERPROFILE\.dsh\OneFish\package\onefish-core\test\work-sessions.test.mjs`
- `$env:USERPROFILE\.dsh\profiles\desktop\cordis.patch.yml`（profile 组合，MCP 行在这里）

另外确认了一条部署事实：profile 的 `package.json` 里 `onefish-core` 是 `link:<DSH_HOME>/plugins/onefish-core`，而该目录是 Junction，指向 `$env:USERPROFILE\.dsh\OneFish\package\onefish-core`。所以**改仓库 = 改插件本体**，重载插件后生效。

---

## 1. 结论摘要

| # | 方案 | 风险 | 堵漏口 1（插件加载前已存活的 agent） | 堵漏口 2（重连/后注册的新工具名） | 能否只用 `npm test` 验收 |
|---|------|------|--------------------------------------|-----------------------------------|--------------------------|
| 1 | `register()` 里用 `ctx.get('agents').list()` 回填一遍 | 低 | ✅ 能 | ❌ 不能 | ✅ 能 |
| 2 | 方案 1 + 订阅 `tools/change` 做增量补摘（**推荐**） | 低-中 | ✅ 能 | ✅ 能 | ✅ 能（重入/幂等都能用假 ctx 测） |
| 3 | 把 deny 提到 preset 作用域（preset 里挂一个隔离插件） | 中-高 | ✅ 能（且对同 preset 的**所有** agent 自动生效） | ✅ 能 | ⚠️ 只能测纯函数；scope 继承与挂载顺序无法在现有 harness 里测 |

关键事实速览：

- `tools.restrict()` 的 deny 是**精确名字集合、追加（取交集）语义**，不支持前缀/通配；被 deny 的工具**从工具表里消失**，硬调会得到 `UNKNOWN_TOOL`。
- DSH **有** `tools/change` 事件，注册/注销/restrict 变更都会发，且明确写着「scoped listeners receive changes from every scope」。这是堵漏口 2 的官方钩子。
- `restrict()` 会**校验名字必须存在**，还必须在 scoped 上下文里调用；这两点决定了改法的形状。
- preset 定义层**没有**任何工具过滤字段（只有 `id/name/description/order/plugins`），所以「在 preset 里声明不继承全局 MCP 工具」**做不到**；能做的是把 restrict 提前到 preset 作用域执行（因为 preset 作用域是 agent 作用域的祖先）。

---

## 2. A. `tools.restrict()` 的真实语义

### A.1 实现在哪里

方法本体（`dsh-tools` 的 `ToolsService`）：

- `app.asar\dsh\node_modules\@deepseek-ai\dsh-tools\src\index.ts:155-189`（`restrict`）
  - 解包副本：`$env:USERPROFILE\AppData\Local\Temp\asarprobe\extracted\dsh\node_modules\@deepseek-ai\dsh-tools\src\index.ts:155-189`
- 编译产物：同包 `lib\index.js:451-468`
- 类型/接口注释：同包 `README.zh.md:88`「对单个 agent 继承的全局工具应用允许或拒绝掩码；**掩码取交集**，作用域注册保持可见，限制在 dispose（资源释放）时解除」

```ts
// dsh-tools\src\index.ts:162-189（节选）
restrict(filter: ToolRestriction): () => void {
  const scope = scopeOf(this.ctx)
  if (scope === undefined) throw new Error('tools.restrict() requires a scoped context (agent.ctx): ...')
  const allow = filter.allow
  const deny = filter.deny
  if (allow === undefined && deny === undefined) throw new Error('tools.restrict({}) is a no-op: ...')
  const compiled: CompiledToolRestriction = {
    ...allow !== undefined ? { allow: new Set(allow) } : {},
    ...deny !== undefined ? { deny: new Set(deny) } : {},
  }
  ...
  const known = this.view(scope).restrictableNames
  const unknown = [...allow ?? [], ...deny ?? []].filter(name => !known.has(name))
  if (unknown.length > 0) throw new Error(`tools.restrict() names unknown global tool...`)
  return this.layers.effect(this.ctx, layer => layer.restrictions.append(compiled), { label: 'tools.restrict()' })
}
```

**为什么 `agent.ctx.tools.restrict()` 能拿到 agent 的 scope**（这条容易被误读：`this.ctx` 在 Service 构造时是 root）：Cordis 的服务代理会在**使用点**重绑 `ctx`。

- `app.asar\dsh\node_modules\@deepseek-ai\cordis\src\utils.ts:170-202`：`createTraceable()` 里 `if (prop === tracker.property) return useSite`（`tracker.property === 'ctx'`，见 `cordis\src\service.ts:46-55`），且普通方法包成 `createShadowMethod`，`this` 被替换成带 `ctx = useSite` 的影子对象。
- 所以 `agent.ctx.tools.restrict(...)` 内部 `scopeOf(this.ctx) === agent` 的 scope key。

### A.2 多次调用：追加还是覆盖？

**追加**（更准确说：一次性 append 一条 restriction，读取时**所有 restriction 取交集**）。

- `dsh-tools\src\index.ts:184-188` → `layer.restrictions.append(compiled)`
- `dsh-scope\src\store.ts:114-133`（`AnonymousEntries.append`）：每次 `append` 都 `new Symbol()` 作 key 再 `data.set`，**不去重、不覆盖**
- `dsh-tools\src\index.ts:78-85`（`ToolLayer.admits`）：遍历**所有** filter，

```ts
admits(name: string): boolean {
  for (const filter of this.restrictions.values()) {
    if ((filter.allow !== undefined && !filter.allow.has(name))
      || (filter.deny !== undefined && filter.deny.has(name))) return false
  }
  return true
}
```

即：`deny` 取**并集**（任一条 deny 命中就不可见），`allow` 取**交集**（任一条 allow 不含就不可见）。

> 对 OneFish 的直接影响：多次 `restrict({ deny })` 是安全的叠加，不会互相抵消；但也**不会**因为新调一次就重算旧名单——旧名单继续生效。

### A.3 匹配是精确名还是前缀/通配？

**精确工具名**，没有前缀、没有 glob。

- `dsh-tools\src\index.ts:172-175`：`new Set(deny)`，元素就是字符串本身
- `dsh-tools\src\index.ts:81-82`：`filter.deny.has(name)` —— 哈希成员判断，无任何 `startsWith`/正则
- 反过来，`dsh-tools\src\index.ts:179-183`：名字必须在 `restrictableNames`（当前全局/祖先作用域里真实存在的名字）里，否则**抛错**。所以传 `mcp__onefish-core__*` 这种通配会直接 throw，而不是匹配不到。

`restrictableNames` 的来源：`dsh-tools\src\index.ts:199-227`（`view()`），第 210-214 行先把每个继承来的名字无条件塞进 `knownNames`/`restrictableNames`，再用 `admits()` 决定是否进 `visible`。**注意它包含已经被 deny 掉的名字**，所以「对同一个名单再 restrict 一次」不会报 unknown（见 A.5）。

### A.4 被 deny 的工具：从列表消失，还是留着调用报错？

**从工具表消失**（模型根本看不到），而且硬调会得到 `UNKNOWN_TOOL`。

- 可见性：`dsh-tools\src\index.ts:211-218`，`admits()` 为 false 的名字不放进 `visible`/`registrations`。
- 模型看到什么：`dsh-tools\src\index.ts:305-307`（`definitions()` 只取 `view().visible`）、`:316-318`（`schemas()`）；系统提示词的工具段也走同一份 —— `dsh-tools\src\index.ts:113-117`（`ctx.systemPrompt.tools(...)` → `this.definitions(scope, toolSet)`）。
- 每步的工具集：`dsh-tools\src\index.ts:264-297`（`resolve()` 用 `view(agent)` 组装 `ResolvedToolSet`）。
- 硬调：`dsh-tools\src\pipeline.ts:73`（`this.tools.executable(name, scope, toolSet)`）→ `:278`/`:521`/`:590` `if (tool === undefined) throw new ToolNotFoundError(exec.name)`。
- 错误码：`dsh-tools\src\contracts.ts:286-308`（`ToolNotFoundError`，`code: 'UNKNOWN_TOOL'`）。

**边界（很重要）**：restrict 只能摘「继承来的全局 / 祖先作用域」工具，**摘不掉 agent 自己作用域里注册的工具**——`dsh-tools\src\index.ts:219-225` 里 `own` 层的注册直接进 `visible`，不经过 `admits()`；`README.zh.md:88` 也写着「作用域注册保持可见」。当前 OneFish 的三个 MCP client 都挂在 profile 根（`$env:USERPROFILE\.dsh\profiles\desktop\cordis.patch.yml:131-186`），是全局注册，所以在可摘范围内。

### A.5 对同一个 agent 重复 restrict 同名单：会报错吗？会清掉别的工具吗？

- **不会报错**：名字仍在 `restrictableNames` 里（A.3 已说明它包含已 deny 的名字）。
- **不会清掉别的工具**：deny 只影响名单内的精确名字；allow 才可能误伤，而 OneFish 只用 deny。
- **但会留下重复条目**：`AnonymousEntries.append` 每次 `new Symbol()`，同一名单重复调用会产生多条等价 restriction。OneFish 目前**丢弃了 `restrict()` 的返回值**（`work-sessions.js:767` 直接 `tools.restrict({ deny })`，不保存 disposer），所以这些条目直到 agent 的 ctx 被销毁才会解除。

会抛错的四种情况（都来自 `dsh-tools\src\index.ts:162-189`）：

1. **无 scope 调用**（`:163-166`）：`scopeOf(this.ctx) === undefined` → throw。
2. **空 filter**（`:169-171`）：`allow` 和 `deny` 都 undefined → throw（注意：`deny: []` **不是** undefined，会通过，但正好碰上下面的未知名检查——空数组没名字，所以安全通过）。
3. **名字未知**（`:179-183`）：名单里任何一个名字不在当前 `restrictableNames` → throw。
4. **`run_code`**（`:176-178`）：PTC 保留名。

> 第 3 条是这次改造的**主要时序风险**：`restrict()` 校验的是**调用那一刻**的全局工具表。如果先 `definitions()` 取名单、再调用 `restrict()`，中间某个 MCP 工具被注销（掉线/重连会先 dispose 旧一代再注册新一代，见 `dsh-mcp-client\src\tools.ts:173-178`），`restrict()` 就会整条抛错，而不是部分生效。必须 per-agent try/catch（现有代码在 `work-sessions.js:791-795` 已经兜住 `agent/created` 这一条路径）。

---

## 3. B. 有没有「工具注册/工具变更」类事件可订阅？

**有。`tools/change`。**

### B.1 权威事件名清单（类型定义）

`app.asar\dsh\node_modules\@deepseek-ai\dsh-tools\src\events.ts:50-56`（解包副本同上路径）：

```ts
/**
 * A tool was registered or unregistered, or a scoped restriction changed.
 * Unfiltered registry notification: scoped listeners receive changes from every
 * scope because a global contribution can affect every agent's next assembly.
 * @mode emit
 */
'tools/change'(): void
```

同一文件还定义了 `tools/pre-execute`（:18）、`tools/execute`（:29）、`tools/post-execute`（:41）、`tools/result`（:49），都不是注册类事件。

同包另有 `agent/*` 事件簇：`app.asar\dsh\node_modules\@deepseek-ai\dsh-agent\src\runtime-types.ts:276-430`，其中 `agent/created`（:291）、`agent/disposed`（:300）、`agent/status`（:310）等。**没有** `agent/preset-changed`。

### B.2 `tools/change` 的发射点与触发时机

- 挂载：`dsh-tools\src\index.ts:106`

```ts
private readonly layers = new ScopedLayers(scope => new ToolLayer(scope), () => { this.ctx.emit('tools/change') })
```

（编译产物 `dsh-tools\lib\index.js:411`：`this.ctx.emit("tools/change")`）

- 触发：`dsh-scope\src\store.ts:226-266`（`ScopedLayers.effect`）。注册（`tools.register()`）、限制（`tools.restrict()`）都走 `effect()`，`notify` 默认 true，所以：
  - 第 260 行：**dispose 时** `if (notify) this.onChange()`
  - 第 262 行：**注册时** `if (notify) this.onChange()`
- 也就是说：**MCP 每注册一个工具、每注销一个工具、每次 restrict 变化，都会发 `tools/change`。** 掉线重连正是「dispose 旧一代 + 注册新一代」（`dsh-mcp-client\src\tools.ts:173-178`），必然触发。
- 能否被订阅：能，且明确是「unfiltered registry notification」（`events.ts:52-53`）。Cordis 的分发逻辑在 `app.asar\dsh\node_modules\@deepseek-ai\cordis\src\events.ts:166-170`：`hook.global || !filter || filter.call(thisArg, hook.ctx)`；`ToolsService` 用自己（root）的 ctx 发射，未打 scope 标签的监听器一律收到。
- **注意重入**：`restrict()` 自己也会发 `tools/change`（store.ts:262）。如果监听器里再 `restrict()`，会在**同一次同步调用栈里**再次进入监听器。
  依据：Cordis 对 generator 形态的 effect 是**同步抽干**的 —— `app.asar\dsh\node_modules\@deepseek-ai\cordis\src\fiber.ts:381-388`：

  ```ts
  } else if (Symbol.iterator in effect) {
    const iter = effect[Symbol.iterator]()
    while (true) {
      const result = iter.next()
      safeCollect(result.value)
      if (result.done) return
    }
  }
  ```

  即 `yield` 之后那句 `if (notify) this.onChange()` 会在 `tools.register()/restrict()` 返回**之前**跑完。方案 2 必须处理这个重入。

### B.3 另一个相关事件（存在但不是「工具注册」）

`app.asar\dsh\node_modules\@deepseek-ai\dsh-mcp-manager\src\types.ts:33-47`：

```ts
'mcp-manager/status'(name: string, status: McpManagedServerStatus): void | Promise<void>
```

- 语义是「某个受管 MCP server 的状态迁移」（connected/disconnected/reconnecting/failed/...），`@mode parallel`。粒度为「服务器」，不是「工具」；它只能当「催一下」的信号，**不能替代 `tools/change`**。它相对「工具注册完成」的先后顺序我没有实测（见 §8.4）。
- 该插件在本部署里确实挂载：`app.asar\dsh\node_modules\@deepseek-ai\dsh-web-app\cordis.patch.yml:153-155`（`- id: mcp-manager`）。

### B.4 明确「没有」的

- **没有** `tool/registered`、`tools/changed`、`tool/added` 之类按工具粒度的旧名字。
- **没有** `mcp/...` 命名空间的事件。我把 `dsh-mcp-client\src\*.ts` 全部搜过 `ctx.emit`、`emit('`、`declare module '@deepseek-ai/cordis'`，**零命中**：
  - `dsh-mcp-client\src\index.ts`（263 行，插件主体）
  - `dsh-mcp-client\src\tools.ts`（537 行，工具桥）
  - `dsh-mcp-client\src\connection.ts`、`status.ts`、`probe.ts`、`templates.ts`、`server-context.ts`、`generation.ts`
- 也就是说：MCP 侧不发事件，**要靠 `dsh-tools` 的 `tools/change` 兜住**。

---

## 4. C. 能不能枚举当前存活的 agent？能否判断 `agentPreset === 'onefish-work'`？

### C.1 枚举：能，`ctx.get('agents').list()`

- 服务注册名：`app.asar\dsh\node_modules\@deepseek-ai\dsh-agent\src\index.ts:259-260`

```ts
constructor(ctx: Context) {
  super(ctx, 'agents')
```

（类名 `AgentRegistry`，注释在 `:234-245`「Agent service (`ctx.agents`): tracks live agents」）

- 枚举 API：`app.asar\dsh\node_modules\@deepseek-ai\dsh-agent\src\index.ts:584-590`

```ts
/**
 * All live agents, in registration order.
 * @returns a fresh array; mutating it does not affect the registry.
 */
list(): Agent[] {
  return [...this.store.values()].map(entry => entry.agent)
}
```

- 单个查：`dsh-agent\src\index.ts:575-582`（`get(id: SessionId): Agent | undefined`）
- 同步、非 async（`list()` 返回数组，不是 Promise）
- OneFish 已经有取服务的封装：`package\onefish-core\lib\work-sessions.js:78-80`

```js
const agents = () => {
  try { return ctx?.get?.('agents') ?? ctx?.agents ?? null; } catch { return null; }
};
```

（`ctx.get(name)` 是 Cordis 反射服务的能力：`app.asar\dsh\node_modules\@deepseek-ai\cordis\src\reflect.ts:19` 的 `get(name, strict?)`，实现 `:247`；`mount.ts:152` 也在用 `fiber.ctx.get(name)`。）

### C.2 `agent` 的字段形状

公共类型只有 `id`：`app.asar\dsh\node_modules\@deepseek-ai\dsh-agent\src\types.ts:15-19`

```ts
export interface Agent {
  /** Session-backed Agent identity. */
  readonly id: SessionId
}
```

运行时补全（同一模块声明合并）：`app.asar\dsh\node_modules\@deepseek-ai\dsh-agent\src\runtime-types.ts:190-203`

```ts
declare module './types.ts' {
  interface Agent {
    readonly options: AgentOptions
    readonly session: Session      // ← 判断 preset 用它
    readonly model: Model
    readonly inbox: Inbox
    readonly status: AgentStatus
    readonly ctx: Context          // ← 拿 per-agent tools 用它
    ...
```

所以 `agents.list()` 拿到的每一项都有 `id` / `session` / `ctx`，与 OneFish 现有 `isolateWorkAgent(agent)` 的用法（`work-sessions.js:752-771` 用 `agent.ctx.tools`、`agent.session`）完全一致。

### C.3 判断 `agentPreset === 'onefish-work'`：能，两条路

**路 1（现有代码已在用，推荐）**：`agentPresets.presetForSession(session)`

- 服务名：`app.asar\dsh\node_modules\@deepseek-ai\dsh-agent-preset-registry\src\index.ts:67-70`（`super(ctx, 'agentPresets')`）
- 实现：同文件 `:84-91`

```ts
presetForSession(session: Session): string | null {
  return this.agentPresetProjectionHandle.stateOf(session)
}
```

- OneFish 封装：`work-sessions.js:81-83` + `presetIdOf()` `:715-728`（投影优先，`session.header.agentPreset` 兜底）
- 兜底字段的权威定义：`app.asar\dsh\node_modules\@deepseek-ai\dsh-session\src\types.ts:129-135`

```ts
/**
 * Id of the agent preset this session's agent was composed from, when the
 * deployment composes per session. Durable because the preset decides the
 * session's tools and prompt...
 */
readonly agentPreset?: string
```

**路 2（更直接，但 OneFish 尚未用）**：`agentPresets.composedPreset(agent.ctx)`

- `app.asar\dsh\node_modules\@deepseek-ai\dsh-agent-preset-registry\src\index.ts:329-333`

```ts
/** Read the preset a live Agent uses. */
composedPreset(ctx: Context): string | undefined { return this.generationFor(ctx)?.mount.presetId }
```

它直接读 agent ctx 绑定的 preset generation，不依赖 session 投影是否已加载。**注意**：`composedPreset` 与 `presetForSession` 在「session 已提交但 generation 已 retired」时会不一致；本部署是单进程常驻，未观察到该情形（未确认，见 §8.2）。

### C.4 结论

「枚举存活 agent + 判 preset」这条能力**完全具备**，而且 OneFish 已经有全部取服务的封装（`agents()` / `agentPresets()`），漏口 1 的修复不需要引入任何新 API。

---

## 5. D. 能不能在 preset 定义层就不给 worker 挂 MCP？

### 5.1 `onefish-work` preset 的定义文件

`$env:USERPROFILE\.dsh\OneFish\package\onefish-core\presets\onefish-core.patch.yml:90-176`（`- id: preset-onefish-work` / `config.id: onefish-work`，行 90-96 起，`plugins:` 列表到 176 行结束）。

它通过 bundle 注册：`$env:USERPROFILE\.dsh\OneFish\package\onefish-core\package.json` 的 `dsh.bundle.patch` 含 `./presets/onefish-core.patch.yml`。

### 5.2 preset 支持哪些配置字段

`app.asar\dsh\node_modules\@deepseek-ai\dsh-agent-preset\lib\index.js:13-19`（这个包只有 29 行，全量贴）：

```js
static Config = z.object({
  id: z.string().required(),
  name: z.string(),
  description: z.string(),
  order: z.number(),
  plugins: z.array(z.any()).required()
});
```

类型定义一致：`app.asar\dsh\node_modules\@deepseek-ai\dsh-agent-preset-registry\src\definition.ts:4-11`

```ts
export interface PresetDefinition {
  readonly id: string
  readonly name?: string
  readonly description?: string
  readonly order?: number
  readonly plugins: readonly (Omit<EntryOptions,'id'|'disabled'> & { id?: string; disabled?: EntryOptions['disabled'] | JsExpr })[]
}
```

**只有 5 个字段：`id / name / description / order / plugins`。没有 `tools`、没有 `deny`、没有 `restrict`、没有 `inheritTools` 之类的任何工具面配置。**

### 5.3 能不能声明「不继承全局 MCP 工具」

**不能。** 原因是结构性的，不只是「没有这个字段」：

1. `plugins` 只决定**往该 agent 作用域里额外挂哪些插件**：`app.asar\dsh\node_modules\@deepseek-ai\dsh-agent-preset-registry\src\mount.ts:204-215`（`mountPreset()` → `prepareProfileEntries` → 子树），`:213` 还会因为「preset 服务泄漏到 root realm」直接抛错。
2. 全局工具是**另一条路径**注册的：profile 根行的 `dsh-mcp-client`（`$env:USERPROFILE\.dsh\profiles\desktop\cordis.patch.yml:131-186`，三个 server：`onefish-bili` / `onefish-self-reminder` / `onefish-core`）→ `app.asar\dsh\node_modules\@deepseek-ai\dsh-mcp-client\src\tools.ts:176-178` `ctx.tools.register(definition)`；root 上下文 ⇒ 落到 `ScopedLayers.global` 层（`dsh-scope\src\store.ts:236-237`）。
3. 读取时是**向下继承**：`dsh-tools\src\index.ts:200-218` 先把 global 层全部铺上，再叠作用域链；**preset 只能加，不能减**。
4. 资源类工具同理，这三个名字来自 `app.asar\dsh\node_modules\@deepseek-ai\dsh-mcp-resources\src\tools.ts:31-56`（`list_mcp_resources` / `list_mcp_resource_templates` / `read_mcp_resource`），插件挂在 base bundle：`app.asar\dsh\node_modules\@deepseek-ai\dsh-base\cordis.patch.yml:507-508`。

所以「比运行时 deny 更彻底的 preset 层隔离」，**在 0.2.2-rc.3 里没有声明式入口**。

### 5.4 但有一个「preset 作用域」的运行时入口（这是方案 3 的基础）

**preset 的 scope key 是 agent scope key 的祖先**：

- preset 子树在注册时 `createScope(this.owner, key)`：`app.asar\dsh\node_modules\@deepseek-ai\dsh-agent-preset-registry\src\index.ts:119-127`（`:121` `const scope = createScope(this.owner, key)`，`:126` `mountPreset(...)`）
- agent 的 ctx 加入该 generation：同文件 `:281-290`

```ts
private join(ctx: Context, key: ScopeKey, generation: Generation): void {
  const binding = { parent: bindScopeParent(key, generation.key), generation }
  ...
```

- 而 `ScopedLayers.chainLayers(scope)` 会沿 `scopeChainOf()` 把祖先层都取出来（`dsh-scope\src\store.ts:185-199`），`view()` 对链上每一层都跑 `admits()`（`dsh-tools\src\index.ts:214`）。

⇒ **在 preset 子树里调用 `restrict()`，限制会作用到该 preset 下所有现存和未来 agent。** 这是「一次覆盖、不用逐个 agent 记账」的唯一可用形态。

它仍然不是「声明式配置」：你要在 preset 的 `plugins:` 里挂一个**真正会执行 `ctx.tools.restrict()` 的插件**。可行性要点：

- 该插件 ctx 的 scope = preset key（因为整棵子树在 preset 的 scope ctx 下，`mount.ts:204-209`），所以满足 `restrict()` 的 scoped 要求；
- 但 preset 是**注册即热加载**（`index.ts:114` `record.ready = this.activate(record)`，`register()` 内 `await record.ready`：`:114-116`），启动早期 MCP 工具**很可能还没注册**。此时 `restrict()` 会因「unknown global tool」整条抛错（A.5 第 3 条），而 `mountPreset` 对失败行是**直接抛错**（`mount.ts:210-213`）⇒ preset 挂载失败 ⇒ worker 建不出来。所以这个插件**必须先判空、并且靠 `tools/change` 延迟补摘**，绝不能在第一版名单为空时硬调。
- 该路径还有一个未确认点：preset 行 `name` 要能解析到一个 OneFish 自有的子路径导出（例如把隔离逻辑作为 `onefish-core/work-isolation` 导出）。profile 用 `link:` 引 onefish-core（`$env:USERPROFILE\.dsh\profiles\desktop\package.json`），`prepareProfileEntries(ctx, plugins, ctx.baseUrl)` 以 profile 为解析基准（`mount.ts:209`），理论上可解析，但我**没有实地验证**（见 §8.1）。

---

## 6. E. 堵漏方案（按风险从低到高）

先明确现有实现的形状，方案都基于它：

```js
// work-sessions.js:731-746  —— 从「全局视图」拍一张名单快照
function mcpToolDenyList(tools) { /* tools.definitions() → 前缀/名单过滤 → string[] */ }

// work-sessions.js:752-771
function isolateWorkAgent(agent) {
  const tools = agent?.ctx?.tools;
  if (!tools || typeof tools.restrict !== 'function') return false;
  if (isolatedAgents.has(agent)) return false;          // ← :755 一次性标记
  const preset = presetIdOf(agent);
  ...
  const deny = mcpToolDenyList(tools);                   // ← :762 快照
  if (!deny.length) { logger('...没有可匹配的 MCP 工具...'); return false; }  // ← :763-766 直接放弃且不重试
  tools.restrict({ deny });
  isolatedAgents.add(agent);
  ...
}

// work-sessions.js:784-814
function register() {
  ...
  offAgentCreated = ctx.on('agent/created', ({ agent }) => { isolateWorkAgent(agent) });  // ← :789-795 唯一的入口
  ...
}
```

三个能解释漏口的点：

| 现象 | 代码位置 | 机制 |
|------|----------|------|
| 漏口 1：加载前已存活的 agent 不补摘 | `work-sessions.js:789` | 只有 `agent/created` 一个入口；插件重载时新生成了 `isolatedAgents = new WeakSet()`（`:95`），但没有历史 agent 的补摘循环 |
| 漏口 2a：MCP 掉线时建 agent | `work-sessions.js:763-766` | 名单为空 → `return false`，**既不标记也不重试**；等服务器起来，这个 agent 永远不隔离 |
| 漏口 2b：重连后出现**新工具名** | `work-sessions.js:762` | deny 是精确名字快照（A.3），新名字不在快照里；同名工具重注册反而仍是 deny 的（按名匹配），所以真正漏的是「新名字」和「名单为空时创建」两种情况 |

> 顺带纠正一个常见误解：MCP **掉线重连、工具名不变**时，旧 restriction 仍然生效（deny 按名字匹配，与注册实例无关），**不会漏**。会漏的是「新名字」和「建 agent 时名单是空的」。

---

### 方案 1（风险：低）——插件加载时回填一遍

**改哪里**：只改 `package\onefish-core\lib\work-sessions.js` 的 `register()`（`:784-814`）。

**改多大**：约 15-20 行。

```js
function sweepLiveAgents(reason) {
  const registry = agents();
  const live = typeof registry?.list === 'function' ? registry.list() : [];
  let isolated = 0;
  for (const agent of Array.isArray(live) ? live : []) {
    try { if (isolateWorkAgent(agent)) isolated += 1; }
    catch (error) { logger(`工作会话 MCP 补摘失败：${error?.message ?? error}`); }
  }
  if (isolated) logger(`工作会话 MCP 工具补摘：${isolated} 个会话（${reason}）`);
  return isolated;
}

// register() 里，agent/created 监听之后：
try { sweepLiveAgents('插件加载'); } catch (error) { logger(...); }
```

**时序 / 并发风险**：

- `agents.list()` 是同步快照（`dsh-agent\src\index.ts:588-590`），回填期间可能有 agent 正在被创建 —— 但那条路径由 `agent/created` 监听负责，`isolatedAgents`（`:95`/`:755`）保证同一 agent 只摘一次，不会双摘。
- 唯一的新风险是 `restrict()` 的 unknown-name 抛错（A.5-3）：回填时 MCP 可能正处在注册/注销中途。必须 per-agent try/catch（上面已写）；抛错只会让那个 agent 这一轮没摘上，不会伤到建会话。
- 不改任何语义，不动 `tools/change`，不会引入重入。

**能不能只靠单测验收**：能。`test\work-sessions.test.mjs` 的假 ctx 已经在 `:90-96` 提供了 `get('agents')`，只需把假 agents 对象补一个 `list()`（返回若干假 agent），就能断言「register() 之后存量 work agent 被 restrict、core agent 不被 restrict、不可用 `list` 时不炸」。`makeAgent()`（`:134-150`）已经能造带 preset/header/deny 记录的假 agent。

**需要主人做什么**：`npm test` 之后**重载 onefish-core 插件**（或重启 DSH），回填才会在这一刻的宿主上发生一次。

**残留**：只堵漏口 1。漏口 2 依旧（而且 2a 那种「名单为空」的 agent 还是永久不隔离）。

---

### 方案 2（风险：低-中）——方案 1 + 订阅 `tools/change` 增量补摘 ← **推荐**

**改哪里**：只改 `package\onefish-core\lib\work-sessions.js`。不碰 preset、不碰 profile、不碰依赖。

**改多大**：约 40-60 行（`isolatedAgents` 换成记账表 + `sweepLiveAgents` + 一个 `tools/change` 监听 + 重入保护）。

核心改动：

```js
const deniedByAgent = new WeakMap();   // 替换 :95 的 isolatedAgents
let sweeping = false;                  // 重入保护

function isolateWorkAgent(agent) {
  const tools = agent?.ctx?.tools;
  if (!tools || typeof tools.restrict !== 'function') return false;
  if (presetIdOf(agent) !== WORK_PRESET) return false;
  const all = mcpToolDenyList(ctx?.tools);        // 用全局视图算一次，所有 work agent 共享
  if (!all.length) return false;                  // 名单空 → 不改状态，等下次事件
  const seen = deniedByAgent.get(agent);
  const pending = seen ? all.filter((name) => !seen.has(name)) : all;
  if (!pending.length) return false;
  // 先记账再 restrict：restrict 会同步发 tools/change，重入时 pending 已为空
  deniedByAgent.set(agent, new Set(seen ? [...seen, ...pending] : pending));
  tools.restrict({ deny: pending });              // 抛错由调用方兜（并回滚记账）
  return true;
}

function sweepLiveAgents(reason) {
  if (sweeping) return 0;                         // 挡掉 restrict 触发的事件风暴
  sweeping = true;
  try { /* 同上：list() + per-agent try/catch */ } finally { sweeping = false; }
}

// register():
ctx.on('agent/created', ...);   // 原样保留
ctx.on('tools/change', () => { try { sweepLiveAgents('工具变更'); } catch {} });
sweepLiveAgents('插件加载');
```

**时序 / 并发风险**（这是本方案唯一需要认真对待的地方）：

1. **同步重入**：`restrict()` 在 `ScopedLayers.effect()` 里同步调 `onChange()`（`dsh-scope\src\store.ts:257-263`，且 Cordis 会同步抽干 generator effect：`cordis\src\fiber.ts:381-388`）⇒ 会同步回调我们的 `tools/change` 监听器。对策 = `sweeping` 标志 + **先记 `deniedByAgent` 再 restrict**（双保险：即使标志失效，第二次算出的 `pending` 也是空）。不做这两步会出现「监听器 → restrict → 监听器 → restrict …」的递归。
2. **unknown-name 抛错**：`tools/change` 的瞬间，`definitions()` 与 `restrict()` 之间工具可能被注销（MCP 重连先 dispose 后注册，`dsh-mcp-client\src\tools.ts:173-178`）。必须 per-agent try/catch，并在 catch 里**回滚** `deniedByAgent`（否则名字被记成「已摘」但实际没摘，永久漏）。也可以在调用前把 `pending` 与「刚刚拿到的全局名字集」再交集一次，减少抛错概率。
3. **事件频率**：`tools/change` 在启动时会密集触发（每个工具一次）。`sweepLiveAgents` 是 O(#存活 agent × 名字数)，本部署 agent 数量是个位数，且 `pending` 为空时很快返回；不加 debounce 也不至于卡。**不建议**为了性能引入 `setTimeout` 去抖——那会让「第一步的工具解析」有可能跑在补摘之前。
4. 不改 `restrict` 的调用语义，不持有 disposer（保持现状），所以与现有行为兼容。

**能不能只靠单测验收**：能，而且关键路径都能测。`test\work-sessions.test.mjs` 的假 ctx `ctx.on`（`:97-100`）以事件名为 key 存监听器，加一个 `tools/change` 不会冲突；把 `agents.list()` 补上即可断言：
- 插件加载时存量 work agent 被摘；
- 触发 `tools/change` 且全局多出一个 MCP 名字后，同一 agent 收到**第二条**只含新名字的 deny（不是重复全名单）；
- 连续触发不产生额外 restrict（重入/幂等）；
- 名单为空时不 restrict、不记账；之后 `tools/change` 带来名字时才摘（堵 2a）。

**需要主人做什么**：`npm test` 通过后**重载 onefish-core 插件**（或重启 DSH）。之后无需再手动干预：以后每个新 `onefish-work` agent、每次 MCP 换工具集，都会被自动补摘。

**残留**：仍不能摘 MCP 相关的提示词段（范围外）；仍不能摘 agent 作用域内注册的工具（A.4 边界，本部署不涉及）。（2026-12-05 复核：那段提示词实际是 `dsh-mcp-resources` 的服务器名单段，三个 server 都未声明 instructions，见 `docs/mcp-preset-isolation.md` §0.3）

---

### 方案 3（风险：中-高）——把 deny 提到 preset 作用域

**改哪里**：两处

1. 新增隔离插件（新文件，建议 `package\onefish-core\lib\work-isolation.js`），并从 `package\onefish-core\package.json` 的 `exports` 暴露一个子路径；
2. `$env:USERPROFILE\.dsh\OneFish\package\onefish-core\presets\onefish-core.patch.yml` 的 `onefish-work.plugins` 里加一行（现文件 `:97-176`），例如
   ```yaml
   - id: work-isolation
     name: 'onefish-core/work-isolation'
   ```
3. 视情况删除 `work-sessions.js` 里 `agent/created` 的隔离逻辑（或保留作双保险）。

**改多大**：新文件约 50-70 行；preset yml +3 行；`work-sessions.js` 可净减约 30 行。

原理（§5.4）：preset scope 是 agent scope 的祖先，一次 `restrict()` 覆盖该 preset 的全部 agent，**天然解决漏口 1**（不用枚举）；插件再订阅 `tools/change` 增量补摘，解决漏口 2。

**为什么风险高**：

1. **挂载顺序 + 失败即致命**：preset 注册时就热加载子树（`agent-preset-registry\src\index.ts:97-127`），`mountPreset` 对失败行直接抛错（`mount.ts:210-213`）。若隔离插件在 MCP 工具尚未注册时无脑 `restrict()`，会 `unknown global tool` 抛错 ⇒ **preset 挂载失败 ⇒ 所有 worker 会话建不出来**。必须写成「先判空、失败只记日志、靠 `tools/change` 补」——这跟方案 2 同样的谨慎度，但出错面更大。
2. **preset 行名解析未验证**：`name: 'onefish-core/work-isolation'` 能否在 profile 的解析基准下命中，我没实测（§7）。写错的话同样是「preset 挂不上」。
3. **影响面**：方案 2 出问题只影响隔离逻辑（最多日志报错）；方案 3 出问题会让 `onefish-work` 这个 preset 整体不可用。
4. **验收成本高**：worker 没有插件管理工具、不能重载插件，`npm test` 只能覆盖纯函数（`mcpToolDenyList`、待摘名字计算），**scope 继承、preset 挂载顺序、重载后 generation 退役**这些只能靠人工重载 + 观察日志。而且 `preset-tools.test.mjs:28-35` 会检查行 id 唯一并列出必备行，加行后需要顺带确认它不回归。

**能不能只靠单测验收**：**不能完整验收**。纯函数部分可以；「restrict 落在 preset scope 后对 agent 生效」需要真实 Cordis + dsh-scope，现有 harness 是手写假 ctx（`test\work-sessions.test.mjs:83-101`），没有真 scope 语义。

**需要主人做什么**：改完 → `npm test` → **重载 onefish-core 插件并使 preset 重新注册**（不是简单的 worker 重启，需要宿主层面重载）→ 然后必须**人工确认**：新建一个 `onefish-work` 会话，看日志有隔离记录、工具表里没有 `mcp__onefish-core__*`，并且 preset 没有 broken 状态。

**为什么不推荐现在做**：收益（少一次 `agents.list()` 遍历、省掉 per-agent 记账）远小于风险（preset 挂不上 = worker 全废），而方案 2 已经把两个漏口都堵上且可单测。等以后真的要「彻底隔离」（连 MCP 提示词段一起摘，需要按 preset 挂 MCP client）时，再一起做因果更划算。（2026-12-05 复核：那段提示词不是 server instructions，而是 `dsh-mcp-resources` 的服务器名单段，三个 server 都未声明 instructions，见 `docs/mcp-preset-isolation.md` §0.3）

---

## 7. 推荐方案

**推荐方案 2**（方案 1 回填 + `tools/change` 增量补摘）。

理由，按重要性：

1. **两个漏口一次堵完**：`agents.list()` 回填解决「加载前已存活」，`tools/change` 解决「新工具名」和「建 agent 时 MCP 还没起来」这两种 2a/2b。
2. **可单测**：所有新逻辑都发生在 `work-sessions.js` 内部，现有假 ctx 只需补 `list()` 一个方法；重入、幂等、名单为空、unknown-name 抛错回滚都能断言，符合「worker 不能重载插件、验收只能到 `npm test`」的约束。
3. **爆炸半径最小**：只改一个文件，不改 preset 组合、不改 profile、不新增包导出。出错最坏情况是「隔离没生效 + 日志报错」，不会让 worker 建不出来。
4. **复用现成能力**：`tools/change` 是 DSH 明确定义并文档化的事件（`events.ts:50-56`，明确说「scoped listeners receive changes from every scope」），`agents.list()` 是稳定公开 API（`dsh-agent\src\index.ts:584-590`），不是 hack。
5. 方案 3 的「自动化覆盖」优势（一次覆盖全部 agent），方案 2 用「每次事件扫一遍活 agent」等价获得，代价是 O(#agents)，在本部署可忽略。

实施顺序建议：先落方案 1 并测试（低风险、可独立验收），再叠 `tools/change`（重入保护 + 记账回滚单独测）。两步各自都可单独回退。

---

## 8. 未确认项（没有查实，不当作结论）

1. **preset 行能否解析到 `onefish-core` 的子路径导出**（方案 3 的前提）。profile 用 `link:<DSH_HOME>/plugins/onefish-core`（Junction → 仓库），`prepareProfileEntries(ctx, plugins, ctx.baseUrl)` 在 `mount.ts:209` 以 profile 目录为基准解析，理论上可命中 `exports`，但**我没有实测**；`prepareProfileEntries` 的内部解析实现（属 `@deepseek-ai/dsh-app-boot`）我也没有读，所以这只是推断。
2. **`composedPreset(agent.ctx)` 与 `presetForSession(agent.session)` 是否会返回不同结果**（preset generation 退役/切换的边界）。代码上两者读不同来源（`agent-preset-registry\src\index.ts:89-91` vs `:333`），未观察到不一致，但也**没有构造过退役场景**。
3. **插件重载后旧 preset generation 与已存活 agent 的绑定是否保留**。`bindings` 是 per-registry 的 `WeakMap`（`agent-preset-registry\src\index.ts:64`），registry 重载后是否会用新 generation 重绑旧 agent——没查实。这条只影响方案 3 的「重载后是否仍覆盖旧 agent」，不影响方案 1/2。
4. **`mcp-manager/status` 在本部署的实际触发频率与时刻**。只确认了插件挂载行存在（`dsh-web-app\cordis.patch.yml:153-155`）和事件签名（`dsh-mcp-manager\src\types.ts:33-47`），没有实测它在「重连 → 新工具可用」之间是否严格早于 `tools/change`。
5. **`ctx.get('agents')` 在 OneFish 插件的 ctx 上是否恒为同一实例**。代码路径上应当如此（服务按名注册在 root），但没有运行时验证。
6. **`dsh-tools` 的 `src/*.ts` 与 `lib/*.js` 是否逐行对应**。我核对过 `restrict`（src `:162-189` / lib `:451-468`）、`tools/change` 发射（src `:106` / lib `:411`）两处一致；其余引用若是 lib 行号我会另标，未逐条比对全文件。
7. **`agent/created` 之后 preset 投影是否一定已可读**。现有代码在拿不到 preset 时会记日志跳过（`work-sessions.js:756-760`），说明作者也认为存在窗口期；我没有实测该窗口长度。

---

## 9. 本次调研的验证方式

- 没有改任何代码/配置，没有跑 `npm test`，没有跑 `doctor`（按任务要求）。
- 采用「读源码 + 交叉引用」验证：
  - 每个语义结论都落到具体 `文件:行号`；
  - 关键机制做了双向确认（如 `restrict` 的 append 语义：`src/index.ts:186` 调用点 + `src/store.ts:122-133` 实现 + `src/index.ts:79-85` 读取时的交集判定）；
  - 版本对齐：以 asar 内 0.2.2-rc.3 为准，明确排除了 `surfcore-repo` 里 0.1.1-rc.2 的旧包结构。
- `git status` 验收见交付汇报（工作区只多出本文件）。
