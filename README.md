# @wisp/plugin-minecraft

`wisp` 的 Minecraft 同进程 Cordis 插件（`@deepseek-ai/cordis` + `@wisp/plugin-api` + `@wisp/play-api`），对应内核仓库 [`IriskaDev/wisp`](https://github.com/IriskaDev/wisp)。单包 ESM 发布，通过 `ctx.play.registerGame()` 接入共享游玩层，在独立 `node:worker_threads` + `vm.Context` 沙箱中运行可读、可替换、可回滚的 JS 行动脚本，同时保留毫秒级本地反射与真实 Mineflayer 安全原语。

## 工程结构

```text
src/
├── index.ts                 # 标准 Cordis 插件入口（name / inject / configSchema / apply / default）
├── adapter.ts               # McGameAdapter：实现 @wisp/play-api GameAdapter，管理多实体入服/离服/急停
├── tools.ts                 # 12 个核心 mc_* 标准工具 + 条件挂载 YSM 外观工具 + mc-world-view 动态上下文
├── config-schema.ts         # 受限 JSON Schema 配置定义（构建时导出至 dist/config-schema.json）
├── playbook.ts              # 静态游戏攻略提供者（6 个按需章节 + 常驻红线）
├── appearance/
│   └── ysm-catalog.ts       # 可选 YSM 模型目录明文头解析、消毒校验、缓存与 MC 1.21.1 /trigger 数据包构造
├── runtime/
│   ├── character-runtime.ts # 单实体角色运行时（感知/发言/反射泵/沙箱脚本编排与双槽调度）
│   ├── combat-coordinator.ts # 自卫反击、主人协同交战感知与受限战斗协程协调器
│   ├── milestone-tracker.ts # 静默高显著生存里程碑追踪与唤醒防抖器
│   ├── supervisor.ts        # 主线程不可覆盖硬护栏（防拆容器/可选半径围栏/自动进食/12s 看门狗）
│   └── halt-barrier.ts      # 按实体急停屏障与注册表
├── sandbox/
│   ├── static-validator.ts  # 轻量 JS 词法掩码与静态安全检查器
│   ├── worker-bootstrap.ts  # Worker 内隔离 vm.Context 引导器（codeGeneration 禁用 strings/wasm）
│   ├── script-runner.ts     # 主线程 WorkerScriptRunner + 受控 MessagePort 原语桥 + <20ms 硬中断
│   ├── script-store.ts      # 按实体隔离的脚本持久化、版本归档与连续失败自动回滚
│   ├── mc-vfs-mount.ts      # `/minecraft` 内核 VFS 挂载（按实体与循环隔离源码/文档/战术读写）
│   └── types.ts             # 沙箱协议、原语方法白名单与元数据契约
├── builtin-behaviors/       # 32 个内置行动脚本（持续 Mode + 一次性 Task）
│   ├── index.ts             # 内置行为加载器、Mode/Task 注册清单与 BEHAVIOR_API_REFERENCE 契约
│   ├── accompany.js         # Mode：10 格舒适区陪伴、门前通行、安全拾取与超距追赶
│   ├── gather.js            # Mode：天然资源采掘、工具自动切换与升级、采后拾取
│   ├── seek_attention.js    # Mode：靠近玩家轻蹲点头示意、支持过门与脱坑
│   ├── shelter.js           # Mode：避雨避夜寻找有顶遮蔽位置并安全驻守
│   ├── guard.js             # Mode：持盾警戒护卫（引擎硬控仅打非苦力怕敌对、低血撤退）
│   ├── forage.js            # Mode：成熟农作物收割自动补种、浆果安全采摘、拾遗与受控狩猎烹肉
│   ├── scout.js             # Mode：安全半径内多方位侦察地形、光源与敌对威胁
│   ├── standby.js           # Mode：在指定点或当前安全位置持续原地待命
│   ├── eat_food.js          # Task：从背包安全挑选并进食恢复饱食度
│   ├── build_temp_shelter.js# Task：黄昏/夜晚避险：已有掩体/造床/山壁挖洞或封闭火把小屋
│   ├── store_or_fetch_chest.js # Task：箱/木桶查看、存取协作（批量存箱保留工具/武器/食物）
│   ├── smelt_item.js        # Task：熔炉/高炉/烟熏炉查看、安全燃料装料烧炼与可中断收成品
│   ├── place_torches.js     # Task：按亮度阈值在昏暗位置安全插火把并登记自放方块
│   ├── goto_position.js     # Task：前往指定坐标（含过门与脱坑）
│   ├── drop_to_player.js    # Task：走近玩家递出指定物品
│   ├── sleep_in_bed.js      # Task：主世界寻床过夜（多人等候超时不强起）
│   ├── ensure_tools.js      # Task：木镐->石镐->石剑->石斧->石铲->铁镐与盾牌副手装盾
│   ├── craft_item.js        # Task：背包/工作台自动展开材料合成
│   ├── place_utility.js     # Task：安全放置工作台/熔炉/箱子等设施
│   ├── equip_item.js        # Task：手部装备或最优护甲穿戴
│   ├── collect_drops.js     # Task：避危拾取附近掉落物
│   ├── follow_player.js     # Task：限时近身跟随玩家
│   ├── approach_player.js   # Task：走向玩家并礼貌注视
│   ├── mine_visible_block.js# Task：寻找、靠近并挖掘视野内方块
│   └── look_around.js       # Task：环顾四周并汇总视野实体/方块
├── connection/
│   └── bot-session.ts       # McConnection / MineflayerSession（异常隔离、1.21.1 掉落物识别、只摘自有监听器）
├── primitives/
│   ├── mineflayer-adapter.ts# 真实 mineflayer@4.39.0 强类型适配代理（禁止 as never）
│   ├── movement.ts          # 移动、转向、跟随、后退与守护原语
│   ├── world.ts             # 挖掘、放置、装备、进食、近战攻击与可中断等待原语
│   ├── combat-readiness.ts  # 确定性近战/协战就绪度评估与硬撤退红线（zero as never）
│   ├── tool-strategy.ts     # 1.21.1 安全选具、剑盾/工具阶梯规划与耐久保护
│   ├── craft.ts             # 2x2/3x3 合成、共享单 Bot 1.21.1 窗口串行锁与工作区恢复原语
│   ├── container.ts         # 箱/木桶存取与熔炉安全燃料烧炼原语（共享窗口锁与中断关窗护栏）
│   ├── interaction.ts       # 递物、受控门交互、主世界睡眠与唤醒原语
│   ├── pit-escape.ts        # 受控搭柱/清障脱坑原语
│   └── types.ts             # 原语结果、体征与实体观察基础类型
├── reflex/
│   ├── channels.ts          # 5 条 MC 反射通道定义与安全策略校验
│   ├── engine.ts            # 毫秒级本地反射决策引擎（episode 锁存、oneShot 复位、冷却与令牌桶）
│   ├── executor.ts          # 反射候选执行器（禁止世界变更，急停绝对压制）
│   ├── pump.ts              # 周期/受击反射泵（P1 抢占 P2）
│   └── types.ts             # 反射信号与策略类型
└── perception/
    ├── slot-emitter.ts      # 动态状态槽去重、节流与保活刷新器
    └── narrative.ts         # self.vitals / scene.nearby 状态槽渲染与 6 类情绪叙事埋点
```

## 插件契约与工具集

### Cordis 插件声明

- `peerDependencies`：`@deepseek-ai/cordis`、`@wisp/plugin-api`、`@wisp/play-api`
- `engines`：`node >= 24.0.0`，`wisp: ^0.2.0`
- `wisp` 清单元数据：`pluginId: "wisp-plugin-minecraft"`，`category: "game"`，`configSchema: "./dist/config-schema.json"`
- 生命周期：插件加载时向 `ctx.play` 注册 `McGameAdapter` 并订阅 `kernel/halt` / `kernel/resume`；仅在实体通过 `join()` 入服后才向该实体的 `scope.ctx` 挂载工具与 `mc-world-view` 动态上下文，离服、掉线、死亡或 `scope` 销毁时原子卸载全部资源。

### 实体级 `mc_*` 工具（12 个，仅对 `main` 循环可见）

| 工具 | 模式 | 说明 |
|---|---|---|
| `mc_observe` | `read` | 读取生命体征、坐标、手持物品、背包摘要、视野内实体（含掉落物）与可选方块摘要 |
| `mc_say` | `write` | 向游戏公屏发言（受急停拦截、单实体限速与 256 字符上限保护，发送成功后上报外部发言） |
| `mc_set_mode` | `write` | 切换持续行动模式（`accompany` / `gather` / `seek_attention` / `shelter` / `guard` / `forage` / `scout` / `standby` / `idle`） |
| `mc_run_behavior` | `background` | 在隔离 Worker 沙箱中启动指定行动脚本（内置或当前实体自定义版本） |
| `mc_stop_behavior` | `write` | 立即硬终止当前运行中的行动脚本 Worker 并清零移动控制状态 |
| `mc_status` | `read` | 查询角色运行时状态机、当前活跃脚本、最近 5 次脚本结果与反射通道状态 |
| `mc_list_behaviors` | `read` | 列出当前实体可见的全部行动脚本（合并内置默认与实体自定义版本） |
| `mc_replace_behavior` | `write` | 经静态安全检查与独立 Worker 试加载后，为当前实体写入自定义脚本（旧版自动归档） |
| `mc_reset_behavior` | `write` | 将当前实体的指定脚本回滚至 `builtin` 或 `previous` 历史版本 |
| `mc_set_reflex_policy` | `write` | 调整单条反射通道策略（强制守住 `player` / `knownAlly` / `unknown` 禁攻击底线） |

#### 可选 YSM 外观工具（仅当配置 `ysmCatalogPath` 时按实体额外挂载，共 +2 个）

| 工具 | 模式 | 说明 |
|---|---|---|
| `mc_list_models` | `read` | 读取服务端 `wisp-ysm-catalog.json` 中的可选 YSM 模型清单（`modelId` / `name` / `free` / `tips`）与当前已选状态（隐去内部 `triggerId`） |
| `mc_select_model` | `write` | 通过受限非 OP `/trigger <objective> set <triggerId>` 请求切换自身 YSM 模型（支持 `"default"` 重置），不触发 `mc_say` 发言与回合结束 |

## 核心设计

### 四层优先级与安全底线

**P0 急停 > P1 本地毫秒反射 > P2 沙箱行动脚本 > P3 空闲**

- **急停绝对优先**：收到 `kernel/halt` 后立即拉起全部活跃实体急停屏障、阻断一切原语与发言，并硬终止运行中的行为脚本 Worker；`kernel/resume` 仅解除屏障，不自动重启已中止脚本。
- **反射来源分类保守**：`hostileMob` / `player` / `knownAlly` / `unknown`。未知生物绝不推断为 `hostileMob`；`player` / `knownAlly` / `unknown` 通道永远禁止开启 `allowAttack`。
- **Mineflayer 同进程安全纪律**：
  - `src/primitives/` 严格禁止 `as never` 强转，按真实 `mineflayer@4.39.0` API 强类型适配；
  - 断线不自动重连，由上层 `@wisp/play` 统一管理重连与归档；
  - 断开时先 `bot.quit()` 保留库自身 `end` 清理，再逐条 `removeListener` 摘除自有监听器，严禁 `removeAllListeners()`；
  - 所有 bot 事件与异步回调包裹异常隔离，单实体故障不影响宿主进程与其他实体；
  - 世界变更结果不明时如实返回 `outcomeUnknown`，不伪造成功或盲目重试。

### Worker JS 行动脚本沙箱

- **双层纵深隔离**：外层独立 `node:worker_threads` 线程，内层零宿主原型 `vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } })`，并禁用 `SharedArrayBuffer` / `Atomics` / `WebAssembly` / `FinalizationRegistry` / `WeakRef`。
- **静态安全门禁**：`StaticValidator` 校验体积上限（默认不限制，仅显式配置正整数时生效）、UTF-8 合法性，拒绝 `import` / `require` / `process` / `child_process` / `worker_threads` / `Worker` / `SharedArrayBuffer` / `eval` / `Function` / `__proto__` / `constructor.constructor` 及 Unicode 标识符转义。
- **受控原语桥与 `<20ms` 硬中断**：脚本仅可访问冻结的 `api.sense.*`、`api.actions.*`、`api.sleep`、`api.log` 与只读 `api.aborted`；主线程每次原语 RPC 执行前先过急停/反射准入检查，硬停时通过原子标志 + `worker.terminate()` 立即终止同步死循环。
- **多实体隔离与自动回滚**：自定义脚本落盘在 `<dataDir>/entities/<entityId>/mc-behaviors/`，旧版本归档至 `.history/`，实体间物理隔离；自定义脚本连续崩溃或超时 2 次自动回滚至插件内置实现。

### 插件配置项（`dist/config-schema.json`）

| 字段 | 类型 | 范围 | 默认值 | 说明 |
|---|---|---|---|---|
| `defaultViewDistance` | integer | 4–128 | 32 | 默认感知视野半径（格） |
| `speechMinIntervalMs` | integer | 0–60000 | 2000 | 单实体公屏发言最小间隔（毫秒） |
| `behaviorTimeoutMs` | integer | 1000–300000 | 60000 | 行为脚本单次运行超时上限（毫秒） |
| `maxScriptBytes` | integer | ≥ 0 | 0 | 行动脚本（含 custom / `patch` / `wrap` 合成产物）与战斗战术最大字节数；`0` 表示不限制（存量配置若显式写有旧默认值 `32768`，升级后会被当作显式上限） |
| `defaultMode` | string | accompany / gather / seek_attention / shelter / guard / standby / idle | idle | 实体入服后自动启动的默认持续模式 |
| `autonomyRadiusBlocks` | integer \| null | 0–512（非零时 12–512） | `null` | 可选：主线程自主活动半径硬围栏（格，`0` 或 `null` 表示不限制） |
| `ysmCatalogPath` | string | `""`（最多 512 字符） | `""` | 可选 YSM `wisp-ysm-catalog.json` 路径；留空关闭，非空时启用 `mc_list_models` / `mc_select_model` |
| `deathRecovery` | string | teardown / respawn | respawn | 死亡后生命周期策略：`respawn` 保持连接与工具自动重生（默认）；`teardown` 上报 `died` 卸载身体 |

## 开发与测试

本仓库通过同级相对路径依赖 `../wisp/packages/{play-api,plugin-api}`，推荐将两个仓库并排克隆：

```bash
git clone https://github.com/IriskaDev/wisp.git
git clone https://github.com/IriskaDev/wisp-plugin-minecraft.git

cd wisp && NODE_ENV=development npm install && npm run build && cd ..
cd wisp-plugin-minecraft
NODE_ENV=development npm install
npm run typecheck
npm run build             # 编译 src/ -> dist/，复制内置脚本并校验生成 dist/config-schema.json
npm run check:boundaries  # 单包边界、沙箱加固、清单契约与 32 个内置脚本校验（6 项）
npm run test:offline      # 运行离线测试层（无需 MC 服务端）
```

如需为本地 MC 1.21.1 + YSM 服务端生成或刷新外观目录与 `/trigger` 数据包：

```bash
node scripts/sync-ysm-datapack.mjs --custom-dir=<YSM custom目录> --datapack-dir=<存档 datapacks/wisp_ysm_auto>
```

常用测试编排命令（`scripts/run-tests.mjs`）：

```bash
npm run test:offline                         # 离线层并发回归（无需 MC 服务端）
npm run test:live                            # 实服层串行联调（需本地 127.0.0.1:25565 MC 服务端）
npm run test:all                             # 先离线并发，再实服串行
node scripts/run-tests.mjs --list            # 查看已登记的离线套件清单
node scripts/run-tests.mjs --filter=MC1,MC4  # 按套件 ID 子串过滤运行
```

离线套件说明：

| ID | 脚本 | 覆盖范围 |
|---|---|---|
| `B0` | `scripts/check-boundaries.mjs` | 零旧协议残留、零 `as never`、白名单依赖、沙箱加固、清单契约与 25 个内置脚本校验 |
| `MC1` | `tests/mc-sandbox-isolation.mjs` | Worker 沙箱死循环硬中断、越权拦截、原语超时与内置脚本执行 |
| `MC2` | `tests/mc-sandbox-store.mjs` | 多实体隔离存储、路径穿越防护、版本回滚与连续 2 次失败自动回滚 |
| `MC3` | `tests/mc-primitives-and-reflex.mjs` | Mineflayer 强类型适配、断线清理隔离、移动/世界原语、反射安全底线与叙事状态槽 |
| `MC4` | `tests/mc-cordis-integration.mjs` | 真 Cordis + 真 Worker 沙箱端到端闭环（12 个工具、动态视野、急停、反射抢占、脚本热替换） |
| `MC5` | `tests/mc-autonomy-m1b.mjs` | M1-B 自主伴玩闭环：持续 Mode/Task 双槽、`McSupervisor` 硬护栏、Playbook 与 ActionLog |
| `MC6` | `tests/mc-p0-1-tools-and-gather.mjs` | P0-1 掉落物/背包感知、1.21.1 工具阶梯策略、合成与进食原语、5 个新内置任务与采集升级 |
| `MC7` | `tests/mc-username-contract.mjs` | 用户名规则声明与连接配置合法性收敛：规则提示、标准校验器与协议层边界 |
| `MC8` | `tests/mc-p1-hazard-reflex.mjs` | P1 环境致命危险（岩浆/着火、水下溺水、窒息零破坏+落砂窄授权）与苦力怕扇形快撤反射 |
| `MC9` | `tests/mc-p0-2-collab-navigation-sleep.mjs` | P0-2 协作递物、坐标导航、受控开关门、主世界过夜休眠与 `accompany` / `seek_attention` 升级 |
| `MC10` | `tests/mc-ysm-self-select.mjs` | YSM `.ysm` 头解析、`wisp-ysm-catalog.json` / `/trigger` 数据包生成、条件外观工具与切模闭环 |
| `MC11` | `tests/mc-doorway-following.mjs` | 室内外门前通行、`DoorAwareMovements` 寻路、碰撞箱视线判定与防死门绕行 |
| `MC12` | `tests/mc-craft-protocol-and-awareness.mjs` | 1.21.1 合成协议看门狗/工作台恢复与自主伴玩感知增强 |
| `MC13` | `tests/mc-p1a-modes-torches-recovery.mjs` | P1-A 五类新增持续 Mode、`place_torches`、引擎门控战斗/举盾/耕地护栏与可选死亡轻恢复 |
| `MC14` | `tests/mc-p1b-chest-furnace.mjs` | P1-B 共享 1.21.1 窗口互斥、`store_or_fetch_chest`、`smelt_item`、免费箱炉存取审计与燃料安全门控 |
| `MC15` | `tests/mc-ysm-emote-sync.mjs` | YSM 动作轮盘协议同步、模型感知目录、情境选择与沙箱原版降级 |
| `MC16` | `tests/mc-ux-radius-vitals-language.mjs` | UX 专项回归：默认不限活动半径、位置记忆分段寻路、体征结果口语化、自然命名及缺粮去重 |
| `MC17` | `tests/mc-p2-1-goals-combat-readiness.mjs` | P2-1 确定性战力评估、剑盾梯队、主人交战感知、有界自卫协同插队、态势评估与静默里程碑 |
| `MC18` | `tests/mc-p2-2-hunt-shelter-drops.mjs` | P2-2 受控野生动物狩猎、forage 自给食物链、世界视野附近设施、雪层拾遗修复与黄昏临时庇护所 |
| `MC19` | `tests/mc-llm-player-wiki-and-body.mjs` | LLM 玩家身体升级：只读 MC Wiki 检索、严格封闭庇护所判定、`eat_food`/残血自吃、多块连挖、`task-finished` 唤醒与 20s 3-反射断环 |

## 运行前提与限制

- Node.js `>= 24.0.0`
- Minecraft Java 版服务端（已验证 `1.21.6`，`online-mode=false` 离线模式；`mineflayer@4.39.0` 仅支持 Java 版协议）
- 关联文档：
  - [`docs/ysm-model-integration.md`](docs/ysm-model-integration.md)（YSM 客户端渲染模组基础机制及 Option A 伙伴自主选模接入说明）
  - [`AGENTS.md`](AGENTS.md) 与 [`.agent-workflow/`](.agent-workflow/)（GitHub 研发工作流与模块参考）
- License: [MIT](LICENSE)
