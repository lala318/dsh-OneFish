# OneFish 交接说明（2026-12-03）

> 给下一个接手的人或模型：先读这一页，再动代码。所有结论都在这台机器上验证过。

## 1. 基本盘

| 项 | 值 |
| --- | --- |
| 仓库 | `C:\Users\lala\.dsh\OneFish` |
| 分支 | `self-reminders`（工作区干净；HEAD 以 `git log -1` 为准） |
| 数据根 | `C:\Users\lala\.dsh\onefish-data` |
| 插件日志 | `~/.dsh/onefish-data/logs/plugin.log` |
| DSH 会话 | `C:\Users\lala\.dsh\sessions` |
| DSH profile | `C:\Users\lala\.dsh\profiles\desktop` |
| 运行时 | Node v26.13.0 |

```powershell
cd C:\Users\lala\.dsh\OneFish\package\onefish-core
npm test          # 26 个测试文件
npm run doctor    # 线上体检
```

架构分层（改代码前先认路）：

```text
package/onefish-core/lib/
  index.js                 # 唯一顶层 DSH 插件：API、MCP、生命周期、子组件清单
  core/domain/             # 纯规则：日切、摘要、配置、manifest、reminder
  core/application/        # 用例：session / memory / idle / scheduler / components
  core/adapters/fs/        # 文件：archive、session-index、reminders、memory-space
  core/adapters/dsh/       # DSH：session-adapter、completion、component-host、component-broker
  core/index.js            # 组合根 createCore()
components/<id>/lib/       # 内部子组件（不是 DSH 插件）
```

## 2. 当前状态（已验证）

- `npm run doctor`：**11 通过 / 0 异常**。
- `npm test`：**26 个文件全绿**。
- 记忆：**612 条**（core 10 / active 531 / knowledge 60）；档案 **20 天**。
- 会话索引：active day `2026-12-03`，20 条 recent 全部 `consolidated`。
- 日摘要：`2026-11-30`、`2026-12-01`、`2026-12-02` 有；`11-28`、`11-29` 没有（见 §4.4）。
- 线上组件：`bili`、`self-reminder` 作为**子组件**装载成功。
- MCP 条目：`onefish-core`、`onefish-bili`、`onefish-self-reminder`、`onefish-web-search`。
- QQ：组件 bundle `disabled: true`，MCP 已移除，状态文件仅留档。

## 3. 最近这轮做了什么

| commit | 内容 |
| --- | --- |
| `27b0661` | 清掉 echo 残留的 DSH bundle 声明，修文档里的旧数据根 |
| `4817903` | 组件只作为 OneFish 子组件注册，删除 `onefishCore` 服务和 `componentApi` |
| `7f6cdff` | 回收未知会话时不再拿“今天”去整理 |
| `5708d27` | SDK 与 Core 的 caret 版本语义对齐（`^0.1.0` 不再接受 `0.2.0`）+ 交叉测试 |
| `5998cf3` | `/idle/config` 回写 `core.config`、分页配置生效、`readDay` 读最新 revision、`【定时记事】`过滤、记事退避不挡空闲钟、client 三处显示 |
| `afa259a` | broker：`agent/inbox/spliced` 归属校验、180s 看门狗、requestId 去重、外部 turn 不转发 |
| `175d9e5` | 能力边界：persona/memory 只读、`context` 门控 `renderPrompt`、`state:false` 不建目录、深冻结 config、id 一致性校验 |
| `38b15d5` | 缺失摘要视为未完成（修 12-01/12-02 补不出来） |
| `9804ab3` | completion 只取 `text` part，忽略 reasoning；摘要补跑只回看 3 天 |
| `0e4e153` | 旧数据补摘要失败不降级 `consolidated` |
| `1119c1e` | P0：`complete()` 接受字符串；`consolidated` 最后写、失败退回 pending、回收后台补整理 |

## 4. 下一回合待办

### 4.1 P0：`web_fetch` 的 SSRF（owner 说安全往后放，但这是剩余里风险最高的）

- 位置：`components/web-search/lib/mcp.mjs:24`（`fetchText`）、`:98`（`web_fetch` 工具）。
- 现状：`z.string().url()` 只校验格式；不拦内网/回环/link-local、不限制重定向、`response.text()` 全量读入内存。
- 建议：协议白名单 http/https → 解析主机 → DNS 解析后校验 IP（IPv4/IPv6 私网段、`::1`、`169.254.0.0/16`、`fc00::/7`）→ 手动 `redirect: 'manual'` 逐跳复检（最多 5 跳）→ 按 `content-length` + 流式读取限制 2 MB → 超时。
- 验收：单测覆盖 `127.0.0.1`、`10.0.0.1`、`[::1]`、`file://`、跳转到内网、超大响应。该组件目前**没有测试文件**，可新建 `components/web-search/test/mcp.test.mjs`。

### 4.2 P0：`POST /memory/maintain` 的 `day` 未校验

- 位置：`package/onefish-core/lib/index.js:627` → `core.memory.maintain({ day })`。
- 现状：`day` 原样进入 `s.audit(day, ...)`（`lib/core/application/memory.js:190`），最终拼成 `audit/<day>.jsonl`，可路径穿越。
- 建议：用 `normalizeDayKey` 校验，非法直接 400；或干脆忽略客户端 `day`，用当前逻辑日。
- 验收：`{"day":"../../x"}` 返回 400，且 `audit/` 外无新文件。

### 4.3 P0：`POST /memory` 全量透传 body

- 位置：`package/onefish-core/lib/index.js:606` → `core.memory.add({ ...body, by: 'owner' })`。
- 现状：调用方可以带 `id`、`tier`、`importance`、`supersedes` 等任意字段；带已有 `id` 时会覆盖既有记忆（设置页只发 `text`，所以平时看不出来）。
- 建议：白名单 `{ text, tier, kind, tags, importance }`，`id` 一律由 Core 生成；改动用 `/memory/update`。
- 验收：POST 带已存在的 `id` 不会覆盖旧条目，返回新 id。

### 4.4 P1：`isLoopback` 只看 Host 头

- 位置：`package/onefish-core/lib/index.js:431`。
- 现状：只看 `Host: 127.0.0.1`；若 DSH 监听在非回环地址，伪造 Host 可读接口。写操作另有同源检查（`:440`、`:470`）。
- 建议：同时校验 `req.socket.remoteAddress` 属于回环（`127.0.0.0/8`、`::1`、`::ffff:127.*`）。
- 验收：fake req 里 socket 远端为 `192.168.x.x` + Host 回环 → 403。

### 4.5 P2：摘要回填 `11-28` / `11-29`（可选）

- 现状：这两天被旧代码写脏后删掉了摘要，按“只回看最近 3 天”的策略没有自动补；boot pack 会退到规则提炼。
- 如果确实要补：临时把 `lib/core/application/session.js` 里 `summaryCutoff` 的 `-3` 放宽到 `-6`，重载插件跑完再改回；不要直接手写 `.summary.md`（`sourceHash` 对不上会被覆盖）。
- 优先级低：boot pack 只读“昨天”，这两天不会再用到。

### 4.6 P2：QQ 组件残留（未跟踪，disabled）

- `components/qq/` 仍是旧模型：导出 `apply` / `inject`、`package.json` 里有 `dsh.bundle`、README 提 `ctx.onefishCore.components.register`。
- 该目录**不在 git 里**、bundle 已 `disabled: true`；只有恢复 QQ 线时才需要按子组件模型改写（参照 `components/bili`）。

### 4.7 P3：其他

- `docs/reviews/*` 里的 `~/.dsh/onefish-core` 是历史评审快照，**不要改**。
- 子组件清单硬编码在 `lib/index.js:136`：新增组件要同时改清单 + 文档，这是有意的（见 §5）。
- `components/self-reminder` 的 MCP 进程通过 junction 引用 `package/onefish-core`（`npm ls` 里是 Junction），改 Core 后 MCP 进程要重启才生效。

## 5. 不要踩的坑

1. **组件是子组件，不是 DSH 插件**：`onefish-core` 是唯一顶层 bundle；组件由 `registerChildComponents` 动态 import 工厂。不要恢复 `ctx.onefishCore` / `apply` / `inject` / `dsh.bundle`。
2. **摘要状态机**：`consolidated` 只在档案、记忆维护、模型提炼、摘要全部成功后写；失败退回 `pending` + `lastError`。旧的“已整理但摘要失败”天只补摘要，不重跑模型。
3. **自动补摘要只回看 3 天**：`runPending` 的 `summaryCutoff`，避免每次启动重跑历史模型调用。
4. **completion 只取 `text` part**：`assistant/message` 里混着 `reasoning`，取错就会把思考过程写进摘要。
5. **broker 归属**：靠 `agent/inbox/spliced` 的正文匹配，用户自己在界面发的 turn 不能转发给频道；auto 模式 180s 看门狗；同一 `requestId` 只投递一次。
6. **DSH 事件契约**：`developer/message` 必须落在 open turn/step；`session/event` 回调里 append 要 `queueMicrotask` 延后。
7. **回收（retire）不等于丢掉**：归档后后台补 `archiveDay` + `consolidateDay`，仅 `autoConsolidate` 时执行。
8. **不要动**：`components/qq/`（未跟踪、disabled）、`scripts/`（git 忽略）、profile 的 `cordis.patch.yml`（MCP 条目由 setup 脚本维护）。

## 6. 验证与排查

重载插件（不重启 DSH）：

```text
plugin_manager set_plugin include:onefish-core enabled=false
plugin_manager set_plugin include:onefish-core enabled=true
```

只读核对（不需要 DSH 鉴权）：

```powershell
# 摘要与索引
Get-ChildItem $env:USERPROFILE\.dsh\onefish-data\archive\digests -Filter *.summary.md
Get-Content $env:USERPROFILE\.dsh\onefish-data\state\session-index.json -TotalCount 40

# 插件日志
Get-Content $env:USERPROFILE\.dsh\onefish-data\logs\plugin.log -Tail 20
```

只读 Node 检查（在 `package/onefish-core` 下）：

```js
node --input-type=module -e "
import { createCore } from './lib/core/index.js';
const core = createCore({ home: process.env.USERPROFILE + '/.dsh/onefish-data', repoRoot: process.env.USERPROFILE + '/.dsh/OneFish' });
console.log(core.idle.status().firedToday, core.reminders.pendingDue({ at: Date.now() }));
"
```

> 注意：`http://127.0.0.1:<port>/dsh-onefish-core/api/*` 需要 DSH 的登录态，`curl` 会 401；验证接口用设置页或直接调 Core。

症状 → 入口：

| 症状 | 先看 |
| --- | --- |
| 摘要没生成 | `archive/digests/*.summary.error.md`；`session-index.json` 的 `summaryAt` / `lastError` |
| 开机包没注入 | 索引 `bootPackStatus`（`injecting` 超过 1 分钟会被恢复）；`plugin.log` 里的“开机包跳过” |
| 组件没起来 | `plugin.log` 的“子组件加载失败/启动失败”；`GET /api/components` 或设置页组件页 |
| 定时记事不发 | `reminders.json` 的 `retryAt` / `leaseUntil`；`pendingDue().claimable` |
| 记忆维护报错 | `audit/` 下当天文件；`plugin.log` 的“记忆维护” |

## 7. 加一个新组件的步骤

1. `components/<id>/lib/index.js` 导出 `MANIFEST`（用 `@onefish/component-sdk` 的 `validateManifest`）和 `create<X>Component()`。
2. 在 `package/onefish-core/lib/index.js:136` 的子组件清单里登记 `{ id, factory, path }`。
3. 如果需要 MCP 工具，单独写 `lib/mcp.mjs` 并让 `scripts/setup-dsh.mjs` 往 profile 写 MCP 条目——**不要**加 `dsh.bundle`。
4. `components/<id>/cordis.patch.yml` 只写“这不是独立 bundle”的注释（照抄 bili）。
5. 测试：组件自己的 `npm test` + Core 的 `npm test`。
