# `@wisp/plugin-minecraft`：Cordis Minecraft 游戏插件与自主伴玩运行时

> 源码：[`src/`](../../src/)
> 配置 Schema：[`dist/config-schema.json`](../../dist/config-schema.json)（构建时由 `scripts/copy-plugin-assets.mjs` 从 `src/config-schema.ts` 编译校验并输出）
> 设计与开发约定：[`AGENTS.md`](../../AGENTS.md)

## 是什么

把 Minecraft 游戏身体适配、毫秒级安全反射、Worker JS 沙箱、持续 Mode/Task 双槽调度与主线程不可覆盖 `McSupervisor` 硬护栏封装为标准同进程 **Cordis 插件**（`wisp-plugin-minecraft`），直接注册到 `@wisp/wisp` 内核 `ctx.play` 并消费 `@wisp/play-api` 与 `@wisp/plugin-api` 契约。

`check-boundaries.mjs` 强制单包契约：严禁旧协议与旧 `@wisp/plugin-sdk` 残留、`src/primitives/` 零 `as never`、`src/` 仅允许白名单包导入（零反向导入 `wisp/wisp` 内部路径）、沙箱强化与 25 个内置行为脚本全量静态校验。

## 目录职责

| 目录 / 文件 | 职责 | 关键纪律 |
|---|---|---|
| `src/index.ts`, `src/adapter.ts`, `src/config-schema.ts` | Cordis 插件入口、`McGameAdapter` 生命周期与受限配置 Schema | `apply()` 联动 `kernel/halt` / `kernel/resume` / `entity/status-changed`；挂载 `McGameAdapter.playbook`（`src/playbook.ts`）与 `ctx.play.recordAction` |
| `src/adapter.ts` 用户名规则 | `McGameAdapter.usernameRuleHint` 与 `validateUsername` | 仅 3–16 位 `[A-Za-z0-9_]`；提示为静态文本，不得含身份值与地址 |
| `src/tools.ts` | 11 个标准 `mc_*` 工具 + 可选 `mc_list_models`/`mc_select_model`（配置 `ysmCatalogPath` 时挂载）、可选 `mc_play_ysm_emote`（目录启用 `emotes` 时挂载）与 `mc-world-view` | 严格 `loops: ['main']`，全部入参经 `@wisp/plugin-api` `compileSchema`；离场/断线/死亡原子卸载 |
| `src/appearance/ysm-catalog.ts`, `src/appearance/ysm-pack-reader.ts` | `.ysm` 明文 `YSGP` 头与 `<animation-extra>` 解析、未加密文件夹/Zip 包轮盘提取、`--emote-meta` 覆盖、`wisp-ysm-catalog.json` 校验缓存与 MC 1.21.1 双 `/trigger` 数据包构建 | 仅读前 16 KiB `.ysm` 头，无 sidecar 加密模型诚实标为 `labeled: false`；防御 Zip 炸弹/符号链接/路径穿越，阻断 `/` 注入、引号逃逸与控制字符 |
| `src/runtime/character-runtime.ts`、`combat-coordinator.ts`、`milestone-tracker.ts` | 单实体运行协调器（双槽 `activeMode` + `activeTask`、四态机、`P0 > P1 > P2 > P3`）、P2 自卫/协战与里程碑唤醒 | Task 插播挂起并自动恢复 Mode；P0 `halt` `<20ms` 清场且绝不自恢复；`pollPerceptionNow` 单飞防重入；防抖沉默里程碑与协战打断恢复 |
| `src/runtime/supervisor.ts` | 主线程不可覆盖硬护栏 `McSupervisor` | `selfPlacedBlocks` 玩家容器防误拆、`autonomyRadiusBlocks` 水平半径硬围栏、低饱食安全自食（后恢复手持工具）与 12s 反卡死看门狗 |
| `src/runtime/halt-barrier.ts` | 按实体急停屏障与 `revision` 单调修订 | 多原因叠加、`unhalt` 不自动恢复、跨异步 `await` 校验 `revision` |
| `src/reflex/` | 毫秒级本地反射通道与执行器 | 永禁对 `player` / `knownAlly` / `unknown` 发起攻击；`hostileNearbyRadius`（默认 8 格）过滤远距未攻击敌怪；可抢占 P2 并安全恢复持续 Mode |
| `src/sandbox/`, `src/builtin-behaviors/` | Worker + `vm.Context` 隔离沙箱、多实体版本 store 与 25 个内置 JS（含 `build_temp_shelter`、`eat_food`） | `strings: false` + `wasm: false`，`timeoutMs: 0` 持久运行支持、单次调用 AbortSignal、连续 2 次崩溃回滚 |
| `src/primitives/`, `src/connection/`, `src/perception/` | Mineflayer 适配（零 `as never`）、`combat-readiness` / `tool-strategy` / `craft` / `interaction` / `eatFood` / `hunting` / `shelter`、断线/1.21.1 掉落物隔离与状态槽/叙事埋点 | `self.vitals` / `self.inventory` / `scene.nearby` 保活去重，1.21.1 `metadata[8]` / `{ enchantments }` 与 Overworld 睡眠维度锁 |

## 用户名与身份

内核不再替实体静默哈希名字：显示名不合法时，`play_join_world` 会返回 `username-required`，
实体必须自己取一个合法名字通过 `username` 参数带进来。本插件在这条链路上负责两件事：

1. `usernameRuleHint`：面向慢脑 LLM 的纯静态规则提示，由 `play-situation` 与工具回执展示。
2. `validateUsername`：按 Minecraft Java 标准（3–16 位 `[A-Za-z0-9_]`）校验，内核在 `bindBody` 之前调用它。

`validateMcConfig` 在协议层另有一道更宽的安全边界（`[A-Za-z0-9_-]`、≤ 16 个字符、拒绝空白与控制字符）。
它比面向用户的规则宽一档是刻意的：既有集成测试夹具用 `wisp-dig-61955`、`test-bot` 这类带连字符的名字，
收紧到 `[A-Za-z0-9_]` 会误伤它们。面向自助取名的精确规则只在 `validateUsername` 里。

`MC_IDENTITY_SCHEMA` 只保留长度约束（`minLength: 1`、`maxLength: 16`）：`@wisp/plugin-api` 的 `compileSchema` 不支持 `pattern`，写上去会在编译期报错。

## 几条容易做错的地方

### 原型污染

写指针必须拒绝 `__proto__` / `constructor` / `prototype`，且只认自有属性。

不防的话一行 DSL 就能改写 `Object.prototype`，污染同进程内**所有**对象——
包括其它身体的执行状态。这不是理论风险，是真复现过的漏洞：

```
writePointer('/local/__proto__/x', true, ctx) -> 之前 ok:true，现在 forbidden-segment
({}).pollutedProbe: undefined -> true      （修复前）
```

### 账本半行

追加式 JSONL 在加载时跳过残缺尾行是不够的——**还必须把残尾截掉**。

不截的话，下次 append 会把新记录粘在半行后面，合成一条非法行，
下次加载整行丢弃。那条新记录可能已经 `submitted` 落盘并发送出去了，
重启后却找不回来，直接摧毁「落盘先于发送」这个前提。

### 时间基准

`ResourceArbiter` 的 `#drainQueue` 必须用调用方传入的时间戳，不能用
`Date.now()`。测试和多处调用点都用逻辑时间戳，混用真实时钟会让所有
请求看起来都已过期。

这一条是实际踩过的：修 P1-5 时引入了 `Date.now()`，把 23 项测试里的
1 项打红了。

### 活动隔离

`ActivityRecord` 必须记录 `body`，所有 `control` / `snapshot` 校验
entityId + pluginId + bodyId + bodyEpoch 四项全部匹配。

一个插件进程可能承载多个身体。不校验的话，知道 `activityId` + `runRevision`
的任何实体都能取消别人的活动。

`resume` 还必须检查前台是否空闲——否则 A 暂停 → B 启动 → A 恢复之后，
A 和 B 都是 `running`，前台指针只指向 A，B 就从管理里消失了。

## 测试

登记在 `scripts/run-tests.mjs` 的 `SUITES`（**新套件不登记就永远不跑**）。

| 组 | 覆盖 |
|---|---|
| B0 | 边界检查、沙箱加固与插件清单契约（含 25 个内置行为静态安全校验） |
| MC1 | Worker JS 沙箱隔离、<20ms 硬中断、纵深防御与 25 个内置行动脚本 |
| MC2 | `BehaviorScriptStore` 多实体隔离、校验门禁、版本回滚与连续崩溃自动回滚 |
| MC3 | Mineflayer 适配、安全原语、毫秒级反射安全底线与叙事状态槽回归 |
| MC4 | 同进程 Cordis 插件集成：11 个 `mc_*` 工具、动态视野、急停、反射抢占与脚本热替换 |
| MC5 | M1-B 自主伴玩闭环：持续 Mode/Task 双槽（`accompany`/`gather`/`seek_attention`）、`McSupervisor` 硬护栏（防拆容器/活动半径/低饱食自食/12s 防卡死）、`Playbook` 与 `recordAction` |
| MC6 | P0-1 掉落物/背包感知、1.21.1 工具阶梯策略、合成与进食原语、5 个新内置任务（`place_utility` / `equip_item` / `craft_item` / `ensure_tools` / `collect_drops`）与新版 `gather` |
| MC7 | 用户名规则声明与连接配置合法性收敛（`tests/mc-username-contract.mjs`） |
| MC8 | P1 环境致命危险（岩浆/着火、水下溺水、窒息零破坏+落砂窄授权）与苦力怕扇形快撤反射（`tests/mc-p1-hazard-reflex.mjs`） |
| MC9 | P0-2 协作递物（`drop_to_player`）、坐标导航（`goto_position`）、受控开关门（`activateBlock`）、Overworld 过夜（`sleep_in_bed`）与 `accompany` / `seek_attention` 升级 |
| MC10 | YSM `.ysm` 头解析、`wisp-ysm-catalog.json` / `/trigger` 数据包同步与伙伴自主切模闭环（`tests/mc-ysm-self-select.mjs`） |
| MC11 | 门洞通行、y+1 防爬顶、室内外 LOS/遮蔽跟随与防爬屋顶绕墙（`tests/mc-doorway-following.mjs`） |
| MC12 | MC 1.21.1 合成协议同步、工作区清理、gained 校验与工具自知/失败汇报（`tests/mc-craft-protocol-and-awareness.mjs`） |
| MC13 | P1-A 五类持续 Mode、place_torches、引擎战斗/举盾/耕地护栏与可选死亡轻恢复（`tests/mc-p1a-modes-torches-recovery.mjs`） |
| MC14 | P1-B 共享 1.21.1 窗口互斥、箱/木桶存取、熔炉安全烧炼与全量审计叙事（`tests/mc-p1b-chest-furnace.mjs`） |
| MC15 | YSM 动作轮盘协议同步、模型感知目录、情境选择与沙箱原版降级（`tests/mc-ysm-emote-sync.mjs`） |
| MC16 | UX 专项回归：默认不限活动半径、玩家位置记忆与分段寻路、体征与结果口语化、自然命名及缺粮分级去重提醒（`tests/mc-ux-radius-vitals-language.mjs`） |
| MC17 | P2-1 确定性战斗就绪度、剑盾梯队、主人交战感知、有界自卫协同插队、生存态势评估与静默里程碑（`tests/mc-p2-1-goals-combat-readiness.mjs`） |
| MC18 | 受控狩猎原语、掉落物拾取同步、附近设施感知、`forage` 自给链与黄昏临时庇护 `build_temp_shelter`（`tests/mc-p2-2-hunt-shelter-drops.mjs`） |
| MC19 | 静默 Wiki 检索、封闭庇护所、`eat_food`、多块连挖、唤醒与 20s 3-反射断环（`tests/mc-llm-player-wiki-and-body.mjs`） |
| MC20–MC27 | Cerebellum v2 五层小脑（adapter/safety/blacklist/arbiter/planner/executor/water-escape/runtime-e2e）（`tests/mc-cerebellum-*.mjs`） |
| MC28 | Wave 1：`#withHandAction` 手部动作自愈锁、原语超时/中止、`mc-world-view` 防抖与 `CerebellumBlackbox`（`tests/mc-wave1-handlock-pacing-blackbox.mjs`） |
| MC29 | Wave 2 Part B：`mc_say` 内容摘要折叠、`errorSignature` 熔断、观察生命周期元数据与 `<0.1ms` 纯内存视线 Raycast（`tests/mc-wave2-context-raycast.mjs`） |
| MC30 | Wave 3：`accompany` 舒适圈/失联追踪、五档树形+脚手架自顶向下拆收、台炉复用与熔炉硬锁、扇区外扩、`WorldLedger` 指纹隔离/诚实快照与社交避让（`tests/mc-wave3-accompany-tree-utility-ledger.mjs`） |
| L1–L3 | 本地 MC 实服联调（`mineflayer` / 原语 / Cordis 插件全链路） |

## 已知边界（Wave 1–3 收口状态）

- 已完成 Wave 1–3 在 `@wisp/plugin-minecraft` 的全部离线能力（`B0` + `MC1`–`MC30` 共 31 个离线套件 + 3 个实服套件）：25 个内置脚本（8 持续 Mode + 17 一次性 Task）、6 章 Playbook、Cerebellum v2 五层小脑、`CerebellumBlackbox`、纯内存玩家视线 Raycast、`scanNaturalTree` 与三级垫脚/顶下回收、`WorldLedger` 指纹隔离与基地工坊/诚实箱存快照，以及社交采掘/死亡掉落物避让边界。
- 后续扩展属于 **M3 异步反思与自演化**等高阶特性。
