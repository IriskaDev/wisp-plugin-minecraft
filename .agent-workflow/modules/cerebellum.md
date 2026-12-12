# `cerebellum`（Cerebellum v2 跨版本小脑模块）

> 源码：[`src/cerebellum/`](../../src/cerebellum/)
> 统一导出入口：[`src/cerebellum/index.ts`](../../src/cerebellum/index.ts)
> 冻结契约：[`src/cerebellum/types.ts`](../../src/cerebellum/types.ts)

## 功能概述

`src/cerebellum/` 为 `@wisp/plugin-minecraft` 提供跨 Minecraft 协议版本（无内置版本号硬分支、隔离 NBT vs Data Components 与水生方块差异）的五层确定性运动、寻路、安全挖掘、建筑保护与状态恢复底座：

1. **Layer 1 · 跨版本薄适配层（`src/cerebellum/adapter/`）**：
   - `BlockSemanticsAdapter`：抽象含水植物（`seagrass` / `tall_seagrass` / `kelp` / `kelp_plant`）、`bubble_column`、`waterlogged` 装饰实心块（`isWaterloggedSolid`）、`iceKind`（`fragile_ice` vs `dense_ice`）、滑动摩擦系数 `friction`（0.6 / 0.98 / 0.989）、重力块与门扇状态。
   - `ToolMiningAdapter`：统一读取 `enchants` / 1.20.4 `nbt` / 1.20.5+ `componentMap`，选出最优耐久安全工具与挖掘耗时（严禁调用易崩溃的 `bestHarvestTool`）。
2. **Layer 2 · 安全挖掘与建筑保护引擎（`src/cerebellum/safety/`）**：
   - `FootingGuard`：`±0.3` 水平足迹支撑防护，阻止拆毁脚下唯一支撑块或上方薄冰盖。
   - `FiveNeighborSafety`：正上 + 水平四邻流体（水源/岩浆/含水植物）与重力落砂防灌水/防塌方保护。
   - `ProtectedZoneRegistry`：可登记、可显式 `removeZone` 撤销的 AABB 保护区（如 `build_temp_shelter` 竣工后自动登记的庇护所框，绝不锁死 `#selfPlacedBlocks` 随手垫块）。
   - `BuildingProtectionClassifier` + `DigSafetyEvaluator`：加工建材 + 功能锚点 + 6 邻域二义材质消歧；`ice`/`frosted_ice` 永不纳入建筑保护，`packed_ice`/`blue_ice` 仅在保护区或功能锚点旁受保护。
3. **Layer 3 · 3D 跨版本 A* 寻路器（`src/cerebellum/planner/`）**：
   - `ActionCosts`、`VirtualWorldReader`、`MoveGenerator`、`AStarPlanner`（表层水节点 `y_surf` + 垂升 `water_pillar_up` 绕开 `water.shapes` 断层、受控 1×1 自然冰破洞、木门居中通行与 `open_door`、受控挖通道与 `CHEAP_SCAFFOLD_BLOCKS` 搭桥/垫脚）。
   - `src/connection/door-movements.ts` 保持既有默认契约同步增强深水上浮与水草防压点处理。
4. **Layer 4 · 自研运动执行器与冰面刹车（`src/cerebellum/executor/`）**：
   - `MovementExecutor` & `computeIceBrakeState`：20–50ms 切片循环，Baritone 液面控跳（`isLiquid && y < dest.y + 0.6` 防冰底顶死）、`±0.2` 冰洞居中、离散 `playerFeet` 同 tick 切步、Azalea 滑移比例预测刹车、阻塞超限重算与急停瞬间清零 7 键。
5. **Layer 5 · 分层仲裁与状态恢复（`src/cerebellum/arbiter/`、`src/cerebellum/recovery/`）**：
   - `ResourceArbiter` + `SuspendableSlotRegistry`：按 `overlay > reflex > escape > combat > task > mode` 互斥仲裁 `movement`/`hands`/`view` 并支持挂起检查点恢复（外部 P0 `halt` 仍硬终止不自恢复）。
   - `WaterEscapeMachine`：双退出门不变式（稳定干燥陆面 ≥2 切片，或开阔无冰水面且满足氧量门槛），绝不低氧或未知氧早退，绝不按 `sneak` 沉底；支持 8 格冰洞 BFS 与全封顶受控破 1×1 自然冰洞。
   - `SpatialTargetBlacklist`（按维度统计失败，条件重置）、`ProgressWatchdog`（进食/脱困/有效挖矿语义暂停 + 双锚点防乒乓）与 `ProgressiveUnstuck` 4 级阶梯。

## 核心接口与接入

- [`createCerebellumStack`](../../src/cerebellum/index.ts)：组装实体的 5 层实例；由 `CharacterRuntime` 与 `McSupervisor`（`protectedZones`、`safetyEvaluator`、`watchdog`）共享同一实例。
- [`createDefaultCerebellumMovementBackend`](../../src/cerebellum/index.ts) / `registerDefaultCerebellumBackend`：接入 `src/primitives/movement.ts`（`navigateTo`、`followEntity`），支持按实体传入 `cerebellumBackend: null` 隔离禁用，且对无 `blockAt` 的极简 mock 平滑降级。
- `tests/mc-cerebellum-{adapter,safety,blacklist,arbiter,planner,executor,water-escape,runtime-e2e}.mjs`（对应 `scripts/run-tests.mjs` 中 `MC20`–`MC27`）。
