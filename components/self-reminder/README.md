# onefish-component-self-reminder

当前版本：**v0.2.1**

OneFish Core 内部的单次定时记事子组件，与 `components/bili` 同级。它由 Core 的内部组件清单注册，不是独立 DSH bundle；只管理内部事项，不声明频道能力，也没有 QQ / B站 / 其他外发接口。

## 设计边界

- 组件以 `jobs: true` 向 Core 申请受限 `scope.reminders`；只能添加、列出和取消属于自己的事项，不能指定 session、频道、收件人或直接调用宿主。
- Core 保存任务并统一调度，空闲提醒与记事共用一把调度锁；到期记事优先，阻止同一轮空闲提醒抢跑。
- 最近一次会话活动后安静 **3 分钟** 才投递；如果有新对话，窗口重新计算。投递使用 DSH `mode: queue`，不会向正在生成的 turn 注入内容。
- 同一批到期事项合并成一条 prompt。发送被拒绝时保留并退避重试；进程重启后从持久化状态恢复。使用稳定 requestId 处理不确定的 admission，但 DSH 接受 prompt 不等于助手已完成处理，因此仍按至少一次投递设计，极端崩溃时可能重复。
- 若到期时没有可用日会话，事项留存并继续等待；发往当前 active session，不会固定投到创建时的旧会话。

## MCP 工具

| 工具 | 作用 |
| --- | --- |
| `self_reminder_add` | 新增单次记事（`dueAt` 用带时区的 ISO 8601） |
| `self_reminder_list` | 查看未完成事项；可选显示已送达/已取消记录 |
| `self_reminder_cancel` | 取消尚未开始投递的事项 |

例：`2026-11-30T09:00:00+08:00`。工具只把到期内容送回 OneFish 当前助手会话继续处理，不直接给主人发频道消息。

## 安装

```powershell
# 确认onefish-core是profile中唯一的OneFish顶层bundle，Core源码清单已包含self-reminder
cd $env:USERPROFILE\.dsh\OneFish\package\onefish-core
npm run setup -- desktop

# 安装组件依赖；MCP 工具入口已随 onefish-core preset 提供
cd $env:USERPROFILE\.dsh\OneFish\components\self-reminder
npm install
npm test
npm run setup -- desktop --dry-run
npm run setup -- desktop
# 完全退出 DSH，再启动；工具应出现 mcp__onefish-self-reminder__self_reminder_*
```

Core 会直接调用 `createSelfReminderComponent()` 并将组件注册在内部 registry。安装脚本不添加组件包 dependency/bundle，只清理旧的独立bundle条目和 profile 里的旧 MCP 残留；`mcp-onefish-self-reminder` 条目挂在 `package/onefish-core/presets/onefish-core.patch.yml` 的 `onefish-core` preset 里。Core 与 MCP server 共用 `ONEFISH_CORE_HOME` 下的持久状态。

## 状态

Core 状态目录中的 `state/self-reminders.json` 保存任务。任务在提交前可取消；已被 DSH 接受的 prompt 不提供撤回保证。
