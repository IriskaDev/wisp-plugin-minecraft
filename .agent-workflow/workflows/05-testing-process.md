<!-- MODULE: testing-process -->
<!-- STATUS: DONE -->
<!-- LAST_ANALYZED: 2026-12-04 21:16 -->
<!-- ANALYZER_VERSION: 1.1 -->

# 测试流程

> 测试组织方式、运行命令、分层策略。

---

## 测试框架

<!-- CONTENT_START: framework -->

**沿用 wisp 内核的做法：不用测试框架，纯 Node 脚本。**

| 项 | 实现 |
|---|---|
| 运行器 | 无，直接 `node <test>.mjs` |
| 断言 | `node:assert/strict` |
| 编排 | `scripts/run-tests.mjs`，按 `SUITES` 清单分层执行（34 个套件，离线并发 / 实服串行） |
| 报告 | 自建 `check()` / `summary()`，失败输出落盘 `tmp/fail-<id>.log` |

**为什么不用框架**：

- 需要真实拉起子进程、真实开 `worker_threads` 沙箱
- 需要模拟网络断连、心跳超时、行为脚本崩溃
- 需要毫秒级时序断言（<20ms 硬中断、反射抢占），框架的钩子与超时模型会干扰计时
- 零依赖

<!-- CONTENT_END: framework -->

---

## 运行方式

<!-- CONTENT_START: how_to_run -->

### 日常回归（默认只跑离线层）

```bash
npm test
```

等价于 `npm run test:offline`，即 `node scripts/run-tests.mjs --layer=offline`。

跑 **31 个离线套件**（`B0` + `MC1`–`MC30`），不需要 MC 服务器，并发执行（默认 `min(12, max(6, floor(cpus * 0.4)))`，本机 20 核 → 8）。Wave 1–3 全量合入（`B0` + `MC1`–`MC30`）后实测墙钟约 **48.1 秒**，串行等价约 **337.0 秒**。

### 实服联调（需要 MC 服务器）

```bash
npm run test:live
```

跑 **3 个实服套件**（`L1` / `L2` / `L3`），直连 `127.0.0.1:25565`（可用 `WISP_MC_PORT` 覆盖）。**串行执行** —— 它们共享同一个服务器，并发会互相踩（同名 bot、抢方块、抢聊天）。

### 全量（离线 + 实服）

```bash
npm run test:all
```

先并发跑离线层，再串行跑实服层。

### 编排器参数

`scripts/run-tests.mjs` 直接调时支持：

| 参数 | 说明 |
|---|---|
| `--layer=offline\|live\|all` | 跑哪一层，默认 `offline` |
| `--filter=A,B` | 只跑 id 命中（子串匹配，逗号分隔），如 `--filter=MC5,MC12` |
| `--concurrency=N` | 离线层并发度，默认 `min(12, max(6, floor(cpus * 0.4)))`；`--concurrency=1` 退化为串行（定位竞态用） |
| `--timeout=MS` | 单套件超时上限，覆盖按层的默认值 |
| `--list` | 只列出套件与分层，不执行（也不做 dist 新鲜度拦截） |
| `--help` | 显示帮助（含本机实际算出的默认并发度） |

示例：

```bash
node scripts/run-tests.mjs --filter=MC5           # 只跑一个套件
node scripts/run-tests.mjs --concurrency=1        # 串行复现并发问题
node scripts/run-tests.mjs --layer=all --list      # 看全部 34 个套件
```

### 单个脚本

套件脚本可以脱离编排器直接跑：

```bash
node tests/mc-sandbox-isolation.mjs
node scripts/e2e-live-mc.mjs
```

### 命令行入口一览

`package.json` 当前只有以下测试相关入口（**没有** `e2e:kernel` 这类内核联调入口）：

| 命令 | 需要 MC | 内容 |
|---|---|---|
| `npm test` / `npm run test:offline` | ❌ | 离线层 31 个套件 |
| `npm run test:live` | ✅ | 实服层 3 个套件（串行） |
| `npm run test:all` | ✅ 部分 | 离线层 + 实服层 |
| `npm run check:boundaries` | ❌ | 单独跑 `B0` 的边界检查 |
| `npm run e2e:live` | ✅ | 单独跑 `L1`（实服联调） |

<!-- CONTENT_END: how_to_run -->

---

## 测试分层

<!-- CONTENT_START: test_layers -->

套件分两层，由 `scripts/run-tests.mjs` 的 `SUITES` 里每条的 `layer` 字段标注，共 34 个：

| 层 | 套件数 | 需要 MC | 位置 | 执行方式 |
|---|---|---|---|---|
| **offline** | 31 | ❌ | `tests/mc-*.mjs`（30）+ `scripts/check-boundaries.mjs`（`B0`） | 并发池，默认 `min(12, max(6, floor(cpus * 0.4)))` |
| **live** | 3 | ✅ | `scripts/e2e-live-*.mjs` | 串行池 |

31 个离线套件：`B0`、`MC1`–`MC30`。其中 `B0` 是边界检查 + 契约校验，虽然是 `scripts/` 下的脚本、不连 MC 服务器，仍归 `offline`。

3 个实服套件：

| id | 脚本 | 覆盖 |
|---|---|---|
| `L1` | `scripts/e2e-live-mc.mjs` | 连入、区块加载、读方块、移动、聊天、断开 |
| `L2` | `scripts/e2e-live-primitives.mjs` | `McConnection`、`adaptMineflayerBot`、感知排己、寻路、挖掘、双 bot 跟随与 Cerebellum v2 安全/规划校验 |
| `L3` | `scripts/e2e-live-cordis-plugin.mjs` | 11 个 `mc_*` 工具、聊天回流、Worker 行为脚本、热替换隔离、<20ms 急停 |

### 为什么这样分

**实服套件跑得慢、依赖外部环境**，混进日常回归会产出假阻断（没起服务器时 3 个全红）。所以：

- `offline`（31 个）进 `npm test`，每次提交跑
- `live`（3 个）用 `npm run test:live` 显式触发

**大部分逻辑应该在 offline 层验证完。** live 只验证"在真实 MC 里确实能工作"。

### 超时规则

所有子进程都有超时上限，超时强杀（Windows 下 `taskkill /T` 杀整棵进程树，POSIX 下杀进程组），并以退出码 124 计入失败，同时落盘到 `tmp/fail-<id>.log`：

| 层 | 默认超时 | 说明 |
|---|---|---|
| `offline` | 60 秒 | 需大于 `MC17`（约 49s）/ `MC5`（约 34s）这类重套件的正常耗时 |
| `live` | 120 秒 | 连服务器、等区块、等移动，给两倍 |

用 `--timeout=MS` 可整体覆盖。**动态耗时文件只用于调度排序**，不参与本表、也不会被用来放宽或收紧超时。

### 并发安全

离线层并发跑的前提是各套件互不共享外部资源。当前 31 个离线套件的约束：

- 临时目录一律 `mkdtemp` / `mkdtempSync` 到系统临时目录（`mc-sandbox-store`、`mc-p1b-chest-furnace`、`mc-ux-radius-vitals-language`、`mc-p2-2-hunt-shelter-drops` 等均如此）
- 不监听任何本地端口；写死的 `127.0.0.1:25565` 只出现在**被 mock 的 mineflayer 工厂入参**和**配置校验**的入参里，不真连接
- 每个套件独立子进程（`NODE_ENV=development`），Worker 沙箱测试自带 `worker_threads` 生命周期管理

新增离线套件必须遵守这两条（`mkdtemp` + 不真连 `25565`），否则并发时会 flaky。

### 调度顺序（LPT）

并发池按预估耗时**降序**派活（Longest Processing Time first）：最长套件先入队，其余空位按同一顺序不断补位，避免重套件在最后独自拖尾。

**权重来源优先级**（`scripts/run-tests.mjs` 的 `loadDurationTable`）：

1. `tmp/.last-suite-durations.json` —— 上一轮实测的各套件耗时（`{ "<id>": <elapsedMs> }`），每轮结束后自动写入
2. `KNOWN_DURATIONS_MS` —— 代码内内置的本机实测表，覆盖全部 31 个离线套件
3. `DEFAULT_ESTIMATE_MS`（5000ms）—— 两表都没有的套件用的保守兜底值

动态耗时文件的容错规则：

- 文件缺失 / JSON 损坏 / 顶层非对象 / **含 `SUITES` 里不存在的 id**（说明套件清单已变更）→ **整份忽略**，全部回退内置表
- 文件缺某个套件（上一轮用了 `--filter` 只跑了一部分）→ 该套件单独回退内置表
- 写入失败只打印一行告警，**不影响本轮结果判定**

该文件**只用于调度排序**：不得参与 PASS/FAIL 判定，也不得影响超时上限。

**编排器启动日志**会打印实际派发顺序与权重来源（形如 `调度：LPT 降序，权重来源 上轮实测（命中 30/30）`），便于核对 LPT 是否真的生效。`--list` 只列清单、不加载耗时表，因此不打印派发顺序。

**串行回退**：`--concurrency=1`（或只有 1 个套件匹配时）并发池宽度为 1，退化为严格串行，用于定位并发竞态。

### dist / src 新鲜度硬拦

编排器启动时（`--list` 除外）比对源文件与构建产物的 mtime，任一项不新鲜就**直接拒绝给出测试结论**并提示先 `npm run build`：

| 检查项 | 源 | 产物 |
|---|---|---|
| TypeScript 编译新鲜度 | `src/**/*.ts`（排除 `.d.ts`） | `dist/**/*.js` |
| 配置 schema | `src/config-schema.ts` | `dist/config-schema.json`（缺失也算不新鲜） |
| 内置行为脚本 | `src/builtin-behaviors/*.js` | `dist/builtin-behaviors/*.js` |

原因：所有行为测试 import 的是 `dist/`，而 `npm test` 不含 build。改了 src 忘 build 时会跑上一次的产物，产出假证据。`--list` 不触发本检查（它不产出测试结论）。

### mock-bot / 测试替身

本仓**没有**独立的 `mock-bot.mjs` 测试夹具模块。离线套件伪造 mineflayer 的方式是：

- 用生产代码导出的 `makeMineflayerFactory(fakeCreateBot)`（`src/connection/bot-session.ts` → `dist/connection/bot-session.js`）包一层**假 createBot**，注入受控的 `entity` / `health` / `food` / `players` / `entities` / `blockAt()` 等字段；
- 需要原语行为时再叠加 `mineflayer-pathfinder` 的真实 `movements`（`mc-primitives-and-reflex` 的 R2 用例即如此）。

用它验证感知过滤、可见性判断、原语可达性，不需要真服务器。

<!-- CONTENT_END: test_layers -->

---

## 何时必须跑实服

<!-- CONTENT_START: when_live -->
默认回归不跑实服，所以下面这些改动**合并前必须补跑 `npm run test:live`**：

| 改动范围 | 涉及的实服套件 |
|---|---|
| `src/connection/`（建连 / 断连 / 重连） | `L1`、`L2` |
| 移动、跟随、导航、挖掘、世界变更原语 | `L2` |
| `src/primitives/` 的原语结果码与 abort | `L2` |
| 感知（可见实体 / 方块 / 排己） | `L1`、`L2` |
| Cordis 插件闭环、11 个 `mc_*` 工具、Worker 行为脚本 | `L3` |
| 急停 / 停止响应时延（<20ms） | `L3` |

实服环境：Fabric 1.21.1，`127.0.0.1:25565`，可用 `WISP_MC_PORT` 覆盖端口。服务器没起时这些套件会如实失败（不会假绿）。

<!-- CONTENT_END: when_live -->

---

## 测试内容要求

<!-- CONTENT_START: what_to_test -->

### SDK 必测项

本仓是单包 Cordis 插件（`@wisp/plugin-minecraft`），**没有独立的 SDK 包**。以下对应 `src/` 各模块：

| 模块 | 必测 |
|---|---|
| `src/connection/` | 建连失败与重连、断连后不残留监听、mock Bot 生命周期 |
| `src/runtime/halt-barrier.ts` | 急停后所有输出被拒、下一 tick 清空（含 continuous-control 刷新） |
| `src/reflex/` | 每 episode 一次 L1、来源分类、锁存与退出、反射抢占 |
| `src/primitives/` | 每个结果码、abort 后同 tick 停、revoke 后下一 tick 清空、护栏拒授权 |
| `src/sandbox/` | Worker + `vm` 双层隔离、静态校验门禁、版本回滚与连续崩溃自动回滚 |
| `src/perception/` | 叙事状态槽、观察回流与新事件唤醒 |

### MC 必测项

| 模块 | 必测 |
|---|---|
| `src/perception/` + `src/primitives/world.ts` | 遮挡的矿石不出现、超距实体不出现、他人背包不可见、排己 |
| 聊天回流（`mc_*` 工具 / `L3`） | 上报全部消息、不过滤、自己说的话不回灌 |
| `src/reflex/` 来源分类 | 玩家打 → player、僵尸打 → hostileMob、无证据 → unknown |
| `src/primitives/` | 每个结果码、abort 后同 tick 停、revoke 后下一 tick 清空 |
| `src/builtin-behaviors/`（25 个） | 全部通过静态安全校验（无 `require(` / `process.` / `eval(`） |

### 端到端必测

| 场景 | 在哪层 |
|---|---|
| 实体进入世界 → 收到目标 → 执行 → 结束 | offline |
| 被打 → L1 反应 → L2 政策 → 上报 | offline |
| 急停 → 全部输出停止 | offline + live（`L3` 量时延） |
| 真实挖方块 → 断线 → 不重复挖 | live |
| 真实服务器连入 / 寻路 / 双 bot 跟随 | live（`L1` / `L2`） |

### 写测试的注意事项

- **负向断言不要改成轮询早返**。例如「自己说的话不该回灌」必须等满一段时间再断言"没发生"，
  提前返回等于没验证。
- **全称断言（所有 X 都不得 Y）不要提前返回**，否则会漏掉后到的事件。
- 只有「等条件成立才能继续」的等待才能改成轮询早返（保留原时长作上限）。

<!-- CONTENT_END: what_to_test -->

---

## 证据留存

<!-- CONTENT_START: evidence -->

失败时 `scripts/run-tests.mjs` 把完整输出落盘：

```
tmp/fail-<id>.log
```

内容含套件 id、脚本路径、层级、退出码、信号、耗时、超时上限（若超时）、stdout、stderr。`tmp/` 已被 `.gitignore` 忽略。

编排器每轮结尾打印两行统计：

- **累计耗时（串行等价）** —— 各套件耗时之和
- **墙钟总耗时** —— 实际经过时间，两者差距即并发收益

每轮结束还会写调度权重文件（同样在 gitignored 的 `tmp/` 下）：

```
tmp/.last-suite-durations.json     # { "MC5": 42345, "MC12": 37676, ... }
```

**它只喂 LPT 排序**，不参与 PASS/FAIL 判定、不影响超时上限；写入失败仅告警。

实服联调（`L1`）额外产出延迟报告：

```
tmp/verification/latency-<时间戳>.json
```

含：连入、区块就绪、观察、读方块、转视角、移动各阶段耗时。**注意：这是单次实测，不是统计分布**——没有这份文件，不能宣称"1–2 tick 响应"。

<!-- CONTENT_END: evidence -->

---

## 故障注入

<!-- CONTENT_START: fault_injection -->

本仓**没有** `WISP_SDK_FAULT` 环境变量这一层故障注入开关（旧的 `wisp` 内核机制已退场，全仓零引用）。当前的故障/异常路径靠**测试内直接构造假对象**，而不是给生产代码插桩：

| 要验证的异常 | 注入方式 | 典型套件 |
|---|---|---|
| 行为脚本运行期抛异常 | 写入 `throw new Error('boom-runtime-crash')` 的脚本，连续 2 次触发自动回滚 | `MC4`、`MC2` |
| 落盘 / IO 失败 | 指向不可写或临时目录的 `dataDir` | `MC2`、`MC14` |
| 假 Bot 缺字段 / 缺方法 | `makeMineflayerFactory` 返回缺 `consume()` 等成员的假对象 | `MC5`、`MC3` |
| 网络断连 / 超时 | 假 Bot 直接触发 close / error 事件，不等真实超时 | `MC1`、`MC17` |
| 阻塞式死循环 | Worker 内 `while(true)`，验证 <20ms 硬中断 | `MC1`、`L3` |

理由是这套项目里「异常」多为运行时输入（玩家脚本、世界状态、协议字段），用假对象可以做到确定性、零真实等待。

<!-- CONTENT_END: fault_injection -->

---

<!-- DETECTION_HINTS:
  探测规则：
  - 检查文件: package.json 的 scripts.test / scripts.test:live / scripts.test:all / scripts.e2e:*
  - 检查文件: scripts/run-tests.mjs 的 SUITES（含 layer 字段）
  - 检查目录: tests/（离线套件）与 scripts/（编排器 + 实服脚本）
  - 提取: 测试命令、测试分层、超时规则、失败输出位置
-->
