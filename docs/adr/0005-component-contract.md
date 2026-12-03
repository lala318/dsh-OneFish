# ADR-0005: Component Contract v1

- 状态：Accepted
- 日期：2026-11-13
- 相关：ADR-0001、ADR-0002

## 背景

Core 已经能独立运行：人格、记忆、日会话、开机包、归档。下一步要接 QQ / B站 / 桌宠，但当前没有组件边界：

- 没有 manifest / 生命周期；
- 没有 Core 对组件的公开 API；
- 没有入站/出站消息协议；
- 没有组件状态、配置、失败隔离；
- 组件可能直接 import core 内部，或直接调 DSH session。

先定契约，再接真实频道。

## 决策

### 1. 组件是 onefish-core 管理的内部子组件（2026-11-29 修订）

```text
OneFish/
├─ package/onefish-core/      # profile中唯一的OneFish顶层DSH bundle
├─ packages/component-sdk/
└─ components/
   ├─ bili/                   # Core内部注册的OneFish组件
   ├─ self-reminder/
   └─ echo/ / qq/             # 其他组件源码/测试
```

- 子组件有自己的 `package.json`，但不声明 `dsh.bundle.patch`，也不进入profile的 `dsh.profile.bundles`；
- Core 通过内部组件清单动态导入工厂，并调用自己的组件注册表；
- 子组件本身不导出Cordis `name` / `inject` / `apply`；
- 不直接调用 DSH `sessionController` 或 `/dsh-onefish-core/api/*`；
- MCP server 可以单独注册为工具入口，但这不把组件包变成顶层DSH bundle。

### 2. Core 暴露 scoped handle

Core 在加载组件工厂后调用内部注册表；`start(scope)` 获得绑定组件 ID 的受限 handle：

```js
const component = {
  manifest,
  async start(scope) {
    scope.session.ensureToday();
    scope.session.current();
    scope.session.submit(envelope);
    scope.session.onOutbound(handler);
    scope.reminders.add({ dueAt, text }); // 仅 jobs 能力；所有权绑定组件 ID
    scope.reminders.list();
    scope.reminders.cancel(id);
    scope.persona.get();
    scope.memory.search();
    scope.bootPack.preview();
    scope.stateDir;
    scope.config;
  },
  async stop() {},
};
```

`componentId` 由 Core 自动绑定，组件不能伪造或指定其他组件的记事所有权。

### 3. Manifest

```js
{
  manifestVersion: 1,
  id: 'bili',
  name: 'Bilibili',
  version: '0.1.0',
  apiVersion: 1,
  core: '^0.1.0',
  capabilities: {
    channel: { inbound: true, outbound: 'auto' },
    tools: false,
    jobs: false,
    context: true,
  },
  state: true,
  configSchema: {}
}
```

`channel.outbound`：

- `auto`：Core 在 `turn/end` 把 assistant 文本交给组件，组件负责发送；B站/桌宠；
- `tool`：模型调用组件自己的 MCP 工具发送，Core 不自动转发；QQ；
- `none`：只入站。

### 4. 消息信封

Inbound：

```js
{
  channelKey,
  requestId,
  messageId,
  user: { id, name },
  text,
  attachments,
  replyTo,
  receivedAt,
  meta
}
```

Outbound：

```js
{
  componentId,
  channelKey,
  requestId,
  turnId,
  kind: 'assistant' | 'error',
  text,
  replyTo,
  at
}
```

### 5. Core 是唯一 prompt/reply broker

组件不直接调用 DSH `sessionController.prompt`。

- Core 负责 `ensureToday()`、FIFO 队列、prompt 包装；
- `turn/start` 绑定当前请求；
- `assistant/message` 累积文本；
- `turn/end` 发出 outbound；
- `outbound: auto` 才自动发给组件；
- DSH 窗口里用户自己发起的 turn 不进入组件队列；
- 同一日会话同一时间只允许一个 active turn；
- `jobs: true` 只授予组件所有权范围内的单次自用记事 API；Core 持久化并统一调度，最近会话活动后安静 3 分钟才按 `mode: queue` 送入当前助手会话，不走频道 outbound。

### 6. 状态和配置

- 组件状态：`~/.dsh/onefish-data/components/<id>/`；声明 `state: false` 的组件不分配目录，`scope.stateDir` 为 `''`；
- 组件配置：组件自己的 `<stateDir>/config.json`（Core 不代管）；`scope.config` 是深冻结的只读快照；
- 组件对 core 的 persona / memory 只有只读接口（`get` / `list` / `block` / `search` / `blocks`），没有写入接口；session-index / archive 完全不开放。

### 7. 版本和隔离

- `apiVersion: 1`，破坏性变更才升 2；
- `core: '^0.1.0'` 做兼容检查；
- 组件启动失败只记录 health，不阻塞 core；
- 组件可禁用；
- 组件 outbound handler 抛错不传播给其他组件。

## 实现状态

实现指南：[COMPONENT-INTEGRATION.md](../guides/COMPONENT-INTEGRATION.md)。

| 部分 | 状态 |
| --- | --- |
| `packages/component-sdk` | 已实现 manifest / envelope 校验 |
| `components/echo` | 已实现，作为契约假组件 |
| Core component registry | 已实现 manifest / lifecycle / scoped handle |
| Core 内部组件宿主 | 已实现：`registerChildComponents` 动态导入工厂，不再是 Cordis 插件 |
| DSH component broker | 已实现 FIFO / turn 聚合 / tool admission / outbound |
| Core 组件设置 UI | v1 不提供；组件自己管理配置 |
| echo 安装到 live DSH | 未安装；先用单元测试验证 |
| QQ/B站/桌宠 | QQ 组件已实现，待边界收口；B站/桌宠未接入 |

当前 broker 是 MVP：

- `auto` 模式按 FIFO 聚合 turn；
- `tool` 模式等待 `sessionController.prompt` admission，失败 reject；
- 不存在 `promptOwnMessage` 旁路，Core 始终拼频道/来源/用户/消息；
- DSH 窗口用户自己发起的 turn 通过 active turn 检测忽略，但不做严格来源标记；
- 流式输出先按 `turn/end` 批量发出，不逐 token 推送。

## v1 补充（2026-11-14）

- Core 不内建具体组件设置页；`components.<id>` 仍是配置命名空间，但设置由组件自己管理；
- 组件 `submit` 在 tool 模式返回 admission 结果，失败必须 reject；
- archive/consolidation 对 `token="..."` 等 secret 做脱敏；
- 组件 MCP 只能拿 opaque env：`ONEFISH_COMPONENT_STATE_DIR`、`ONEFISH_COMPONENT_CONFIG_FILE`；
- Core host / preset / boot pack 不得出现具体组件 id 特化。

## 后果

### 正面

- 组件不需要碰 core 内部；
- 入站/出站、状态、配置、版本都有明确契约；
- QQ 的 tool 模式和 B站/桌宠的 auto 模式可共存；
- 可以先接一个假组件验证，再接真实频道。

### 负面 / 风险

- broker 的 turn 归属依赖 DSH 事件顺序，复杂并发需要进一步加 request 标记；
- 组件仍可能违反契约直接 import，需要静态检查；
- Core 和组件都要跟随 DSH 内部 session 接口变化；
- `tool` 模式依赖模型正确调用组件工具。

## 备选方案

### A. 组件直接调 DSH sessionController（否决）

队列、回复路由、错误隔离会散到每个组件。

### B. 每个频道独立日会话（否决）

破坏“每天一个共享日会话”的设定；记忆统一但上下文不统一。

### C. 组件放在 core 包内（否决）

无法独立安装/禁用，失败隔离和版本边界都会变差。

## 验收标准

- `echo` 能注册、start、stop、health；
- `echo.submit()` 能进入 core 队列；
- `turn/end` 后 `outbound:auto` 组件收到文本；
- `tool` 模式组件不会自动收到转发；
- 组件状态在 `components/<id>/`；
- 组件启动失败不影响 core；
- 组件不 import core 内部；
- Core 仍能在无组件时正常对话。
