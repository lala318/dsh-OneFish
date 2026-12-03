# ADR-0009: 上下文注入走 agent/pre-step，不再用 developer/message

- 状态：Accepted
- 日期：2026-12-03
- 相关：ADR-0004、ADR-0006、ADR-0007

## 背景

开机包、每轮时间戳、每轮记忆召回原先都通过：

```js
session.append('developer/message', { turn, step, message: { role: 'developer', content: [...] } })
```

写进日会话。实际表现是：DSH 的上下文轨迹里能看到这些消息，但模型在请求里完全看不到。主人与模型实际对话确认了这一点。

根因在 DSH 的 LLM 投影层：`projectToolUpdates` 把 `developer/message` 当作**工具声明更新**的载体。

- 不在 `history.updates` 里的 developer 消息会被 `withoutDeveloperMessages()` 整体过滤；
- 路由不支持工具更新时，所有 developer 消息都会被过滤；
- 只有带 `tool-addition` / `tool-removal` 且能对上历史 request header 的消息才会保留。

因此「文本型 developer/message」在 DSH 里不是一条可用的模型上下文通道。另外，旧实现是在 `step/start` 或 `user/message` 事件之后才 append，即使消息可见，也赶不上本 step 的请求装配。

## 决策

**所有插件上下文在 `agent/pre-step` 瀑布里注入。**

- `await next()` 拿到本 step 的决策后，把上下文作为 `UserMessage` 前置到 `decision.messages`；
- 只对 `agentPresets.presetForSession(agent.session) === 'onefish-core'` 且是**当前活动日会话**生效；
- 只在每轮第一个 step（`step === 1`）注入，顺序固定为：**开机包 → 记忆召回 → 时间戳**（时间戳离用户消息最近）；
- 消息 `role: 'user'`，`source.kind` 分别是 `onefish-boot` / `onefish-recall` / `onefish-time`；文本前缀保持不变，日摘要/记忆提炼继续按 `domain/day-messages.js` 的注入前缀过滤；
- 状态仍然写在 `session-index.json`：
  - 开机包 `pending → injecting → injected`，在 `user/message`（source 为 `onefish-boot`）落盘后确认 `injected`；`injecting` 超过 1 分钟视为上次失败，可重来；
  - 时间戳记 `lastTimestampTurn` / `lastTimestampAt`；
  - 召回记 `lastRecallTurn` / `lastRecallAt` / `lastRecallChars` / `lastRecallError`；
  - `recall.skipFirstTurn` 现在真正生效（首轮不召回）。
- `session-adapter.injectContext()`（developer/message）标记 deprecated，只保留给未来真正需要工具更新块的调用方。

## 后果

### 正面

- 模型真的能看到开机包、时间和召回，轨迹与请求一致；
- 注入和用户消息在同一个 step 里，顺序确定，不用再等 `system/message` 或 open turn/step；
- 不再依赖「append 恰好赶在请求前」的时序。

### 负面 / 风险

- 注入消息以 **user 角色**出现在会话里（UI 和轨迹会看到一条用户消息）；这是 DSH 当前唯一稳定的动态上下文通道；
- 召回在 pre-step 里异步构建，最坏增加 `recall.timeoutMs`（默认 600ms）的首 step 延迟；
- 时间戳/召回状态是乐观写入：如果 step 在装配后失败，该轮的注入可能丢失，下一轮补；
- 其他插件如果继续写文本型 `developer/message`，仍然不会被模型看到，需要各自改用 pre-step 或 `agent.inject()`。

## 备选方案

### A. 继续用 developer/message，并伪造 tool-addition 块（否决）

必须对上历史 request header、伪造工具声明，会污染工具历史，且 deferred 工具激活有额外约束。

### B. 追加 system/message（否决）

会话 surface 要求 system 消息是受保护的首条；中途追加不是受支持的注入方式。

### C. `agent.inject()`（部分采用）

它是 DSH 推荐的异步上下文 API，但落在「下一个 step」，无法保证和当前用户消息同一个 step；召回又需要先拿到用户文本。pre-step 更确定。

### D. 直接 append `user/message`（否决）

`user/message` 事件不要求 open turn/step，但它只是写日志；在 `step/start` 之后追加赶不上本 step 的请求装配。

## 验收标准

- 新开的 `onefish-core` 会话第一轮，模型能看到开机包（含核心记忆/人格卡）；
- 每轮模型能看到 `【当前时间】`；
- 第二轮起模型能看到 `【记忆召回】`；
- 轨迹里对应消息的 `source.kind` 是 `onefish-*`，且日摘要/记忆提炼不会把它们当用户原话；
- 非 `onefish-core` 会话、非活动日会话不受影响；
- `context-injector` 测试覆盖：正常注入、非 OneFish、reject、空批次、取消、非活动会话、构建失败、开机包确认。
