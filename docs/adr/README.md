# OneFish ADR

架构决策记录（Architecture Decision Records）。

| 编号 | 决策 | 状态 |
| --- | --- | --- |
| [0001](0001-core-is-dsh-first.md) | Core is DSH-first：OneFish 作为 DSH 插件内核存在 | Accepted |
| [0002](0002-session-ownership.md) | 会话运行时归 DSH，生命周期归 Core | Accepted |
| [0003](0003-memory-layers-and-consolidation.md) | 全量记忆与 memory-space 分层，日终整理 | Accepted |
| [0004](0004-boot-pack.md) | 日会话首轮注入开机包 | Accepted |
| [0005](0005-component-contract.md) | Component Contract v1：组件边界与消息信封 | Accepted |
| [0006](0006-rhythm-and-memory.md) | 对话节奏、空闲钟与记忆维护 | Accepted |
| [0007](0007-memory-recall.md) | 每轮记忆召回 | Accepted |
| [0008](0008-work-sessions.md) | OneFish 只对话，执行交给工作会话 | Accepted |
| [0009](0009-context-injection.md) | 上下文注入走 agent/pre-step，不用 developer/message | Accepted |
| [0010](0010-work-log-and-split-summary.md) | 工作记录独立落盘，日终摘要拆成「日常 / 工作」两段 | Accepted |
| [0011](0011-memory-space-quality.md) | 记忆空间质量提升（第一阶段）：显式半衰期、主题槽位与写入硬约束 | Accepted（2026-12-18 已实现并完成真实迁移；2026-12-20 核对 baseline 不重拍） |
| [0012](0012-memory-recall-rework.md) | 记忆召回重做：开机包、每轮召回与写入候选共用检索层 | Accepted（2026-12-19 阶段 0–3 已实现并上线 shadow；2026-12-20 topic 护栏与阈值 0.67 校准、V1 随 06:56:56Z 重载生效、R1b semantic 护栏需当前消息 anchor/N31–N38，R1b 代码待下次重载；阶段 4 待补） |

约定：

- ADR 只记录**已经确定**的架构决策，不写实现细节清单；
- 实现细节放各自的设计文档或代码注释；
- 决策改变时新增 ADR，不直接改写旧 ADR 的结论。
- 2026-12-17：ADR-0003、0004、0006、0008、0010 文末有补充说明，原决策正文不改写。
