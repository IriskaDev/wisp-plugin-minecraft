# 业务模块索引

> 按关键词匹配相关模块后按需加载对应正文，无需一次读完。每次新增或更新模块正文，必须同步更新本表。

## 模块索引表

| 模块ID | 模块名称 | 职责概述 | 状态 | 关键词（≤8个） | 文件链接 |
|---|---|---|---|---|---|
| plugin-sdk | 游戏无关插件运行时 | Cordis 插件集成、持续 Mode/Task 双槽、`McSupervisor` 硬护栏、反射、Worker 沙箱、状态槽、Playbook 与 ActionLog、用户名规则声明 | 🟢 | plugin-sdk, mode-slot, supervisor, playbook, action-log, reflex, sandbox, username | [plugin-sdk.md](plugin-sdk.md) |
| cerebellum | 跨版本小脑引擎 v2 | 五层版本无关运动、3D A* 寻路、自研执行器与冰面刹车、脚下/五向/建筑安全保护、长水体脱困、分层仲裁与挂起恢复 | 🟢 | cerebellum, astar, executor, water-escape, safety, protected-zones, arbiter, watchdog | [cerebellum.md](cerebellum.md) |

## 维护规则

- 新增模块：在索引表追加一行（关键词英文逗号分隔，不超过 8 个）。
- 更新模块：同步更新「职责概述」「关键词」「状态」。
- 移除模块：保留索引行并将状态标为 🔴，备注“文件已移除”。

详见 [09-module-analysis.md](../workflows/09-module-analysis.md)。
