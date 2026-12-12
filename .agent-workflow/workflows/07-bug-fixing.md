<!-- MODULE: bug-fixing -->
<!-- STATUS: DONE -->
<!-- LAST_ANALYZED: 2026-11-24 20:15 -->
<!-- ANALYZER_VERSION: 1.0 -->

# Bug 排查修复

> 日志、调试、本仓特有的故障类型、修复 SOP。

---

## 概述

<!-- CONTENT_START: overview -->

本仓的 Bug 分四类，排查路径完全不同：

| 类型 | 特征 | 排查重点 |
|---|---|---|
| **协议错** | 连不上、方法不存在、字段缺失 | 契约是否同步、版本是否一致 |
| **假确认** | 显示成功但实际没发生 | 哪个 API 的返回被误当确认 |
| **感知泄漏** | 行为像"知道不该知道的" | 是否绕过了 visibility 过滤 |
| **边界破裂** | SDK 里出现游戏逻辑 | check-boundaries 是否被绕过 |

**第 2、3 类是本仓的主要风险**——都是"不报错但错"的类型。

### 排查顺序

```text
1. 边界     →  npm run check:boundaries
2. 类型     →  npm run typecheck
3. 构建     →  npm run build
4. 单测     →  node scripts/run-tests.mjs --filter=<SuiteID>
5. 全量离线 →  npm run test:offline
6. 实机     →  npm run test:live（需要 MC 服务端）
```

**注意顺序**：先查边界和类型，因为违规引用或 `as never` 强转会掩盖真实行为问题。

<!-- CONTENT_END: overview -->

---

## 日志系统

<!-- CONTENT_START: logging -->

### 现状

**无日志框架。** 用 `console`，输出到 stdout/stderr。

**关键约束**（来自协议）：**stdout / stderr 只用于日志，不承载协议**。协议走 WebSocket。

### 分级

| 级别 | 用什么 | 何时 |
|---|---|---|
| 错误 | `console.error` | 异常、连接失败、协议错误 |
| 警告 | `console.warn` | 降级、重试、未知结果 |
| 信息 | `console.error` | 生命周期事件（启动、连接、绑定） |
| 调试 | `console.error`（临时） | 排查期间，事后删除 |

**为什么信息级也用 `console.error`**：stdout 可能被上层当作协议输出解析（虽然协议走 WS，但保守起见）。

### 必打的日志点

| 事件 | 必须记什么 |
|---|---|
| 启动 | 版本、协议版本、配置摘要（不含敏感信息） |
| 连接 MC | host、port、username、结果 |
| 身体绑定 | bodyEpoch、bodyId |
| 原语执行 | 名称、参数摘要、结果码、耗时 |
| 世界变更 | actionExecutionId、state（prepared/submitted/confirmed/unknown） |
| 反射触发 | episodeId、sourceClass、通道、候选 |
| 急停 | 触发源、haltId、影响范围 |
| 断连 | 原因、未完成的活动、待协调的动作 |

<!-- CONTENT_END: logging -->

---

## 调试工具配置

<!-- CONTENT_START: debug_config -->

### 调试连接与故障排查

```bash
node --inspect-brk dist/index.js
```

若需要隔离验证单模块回归，可用 `run-tests.mjs --filter` 精准重跑：

```bash
node scripts/run-tests.mjs --filter=MC4
```

### 观察真实游戏内行为

连上后用另一个客户端（或 `/tp` 命令）观察 bot 的行为是否符合预期。

**这是唯一能发现"行为看起来对但其实错"的方法**——比如 bot "跟着玩家"但实际是走直线撞墙。

<!-- CONTENT_END: debug_config -->

---

## 错误追踪平台

<!-- CONTENT_START: error_tracking -->

**无。** 本地进程，无 Sentry 类接入。

错误靠：

1. 终端输出
2. 测试证据（`test-evidence/`）
3. 实机联调的延迟报告（`reports/latency-*.json`）

一期使用者就是开发者本人，不需要错误上报。

<!-- CONTENT_END: error_tracking -->

---

## Bug 修复 SOP

<!-- CONTENT_START: fix_workflow -->

### Step 1 · 分类

先判断属于上面四类中的哪一类。**分类错了会往错误方向查。**

| 症状 | 先怀疑 |
|---|---|
| 找不到 `@wisp/plugin-api` / `@wisp/play-api` | `../wisp` 未构建 → 先构建内核工作区包 |
| "成功了"但游戏里没发生 | 假确认 → 查原语返回与 `outcomeUnknown` 处理 |
| 行为像开了透视 | 感知泄漏 → 查 `src/perception/` 与视线过滤 |
| `check:boundaries` 失败 | `as never` / 越权依赖 / 内置脚本静态校验未过 |

### Step 2 · 复现

| 类型 | 怎么复现 |
|---|---|
| 协议错 | 启动即复现，看日志 |
| 假确认 | 需要真实 MC，观察游戏内状态 |
| 感知泄漏 | mock-bot 单元测试 |
| 边界破裂 | `npm run check:boundaries` |

**"假确认"类必须有真实 MC 才能复现**——这是本仓最麻烦的一类。

### Step 3 · 定位

按 `skills/systematic-debugging`：

```
根因调查 → 模式分析 → 假设验证 → 实施修复
```

**特别注意**：本仓的 bug 常常"看起来在 minecraft 包里，其实是 SDK 的问题"（或反之）。先确认层次再改。

### Step 4 · 判断影响面

| 问 | 为什么要问 |
|---|---|
| 是否影响共享 `@wisp/*` 契约适配？ | 决定是否需同步内核测试 |
| 是否有世界副作用或半死状态？ | 决定急停与资源仲裁清场逻辑 |
| 是否与感知 / 安全围栏有关？ | 感知与监督围栏改动需覆盖全部回归 |

### Step 5 · 修复

- 改最小范围
- **涉及原生类型或沙箱时必跑 `npm run check:boundaries`**
- 如果是"假确认"，改完要能说清"现在怎么判断真的发生了"
- 如果是"感知泄漏"，改完要能说清"哪条路径被堵住了"

### Step 6 · 验证

```bash
npm run typecheck
npm run build
npm run check:boundaries
npm run test:offline
```

涉及 MC 原语的改动，还要：

```bash
npm run e2e:live
```

### Step 7 · 记录

commit message：

```
fix: <现象>

分类：<协议错 / 假确认 / 感知泄漏 / 边界破裂>
根因：<为什么会这样>
修法：<改了什么>
影响：<是否影响 SPI / 其他原语>
```

<!-- CONTENT_END: fix_workflow -->

<!-- CONTENT_START: branch_for_fix -->

```bash
git checkout main && git pull
git checkout -b fix/<slug>
```

`slug` 描述问题：

| ✅ | ❌ |
|---|---|
| `fix/chat-treated-as-confirmed` | `fix/change-return` |
| `fix/ore-visible-through-walls` | `fix/filter-fix` |

<!-- CONTENT_END: branch_for_fix -->

<!-- CONTENT_START: build_cmd_for_fix -->

```bash
npm run build
```

<!-- CONTENT_END: build_cmd_for_fix -->

<!-- CONTENT_START: unit_test_cmd -->

```bash
node scripts/run-tests.mjs --filter=MC1
```

<!-- CONTENT_END: unit_test_cmd -->

<!-- CONTENT_START: full_test_cmd -->

```bash
npm test
```

<!-- CONTENT_END: full_test_cmd -->

<!-- CONTENT_START: full_platform_build_cmd -->

**不适用。** 单平台（Node）。

<!-- CONTENT_END: full_platform_build_cmd -->

<!-- CONTENT_START: git_commit_cmd -->

```bash
git add <改动文件>
git commit -m "fix: <现象描述>"
git push -u origin fix/<slug>
```

<!-- CONTENT_END: git_commit_cmd -->

---

## Hotfix 流程

<!-- CONTENT_START: hotfix_workflow -->

**不适用。** 走正常流程。

<!-- CONTENT_END: hotfix_workflow -->

---

## 本仓常见问题速查

<!-- CONTENT_START: common_bugs -->

| 现象 | 可能原因 | 先查什么 |
|---|---|---|
| 找不到 `@wisp/plugin-api` | 同级 `../wisp` 未 build | 在 `../wisp` 跑 `npm run build` |
| 连不上 MC | 服务端没起 / 端口错 / `online-mode` | 检查 `127.0.0.1:25565` 与 `WISP_MC_*` |
| 连上立即掉线 | 用户名重复或校验失败 | 更换合法用户名（3–16 位字母数字下划线） |
| 边界检查失败 | 使用 `as never` 或越权 import | 按 `check-boundaries.mjs` 输出行号修复 |
| 说话/行动假确认 | 仅发包未等状态或未处理 `outcomeUnknown` | 查原语返回契约 |
| 反射从不触发 | `sourceClass` 判成了 `unknown` | 查事件与可见性分类 |

<!-- CONTENT_END: common_bugs -->

---

## 相关文件

<!-- CONTENT_START: related_files -->

| 文件 | 作用 |
|---|---|
| `package.json` | 单包清单与脚本 |
| `scripts/check-boundaries.mjs` | 边界与沙箱安全校验 |
| `scripts/run-tests.mjs` | 离线/实服测试编排 |
| `.agent-workflow/modules/plugin-sdk.md` | 单包 Cordis 插件模块参考 |

<!-- CONTENT_END: related_files -->

---

## 备注

<!-- CONTENT_START: notes -->

### 最难查的两类

**① 假确认**

mineflayer 的 API 几乎都是"立即返回"。看到成功不等于服务器收到了。

典型误判：

```javascript
// ❌ 这不能说明话已说出
await bot.chat('hello');

// ❌ 这不能说明已经走到
pathfinder.setGoal(goal);

// ❌ 这不能说明真的停了
pathfinder.stop();
```

**查法**：看原语的确认契约里，`confirmed` 的依据是什么。如果依据是"函数返回了"，那就是 bug。

**② 感知泄漏**

不会报错，只会表现成"bot 行为像是知道不该知道的"。

典型泄漏点：

```javascript
// ❌ 客户端缓存里所有方块（等于透视）
bot.registry.blocksArray

// ❌ 所有实体（包括视野外的）
Object.values(bot.entities)

// ❌ 玩家列表（包括其他维度的）
bot.players
```

**查法**：搜代码里所有读世界数据的地方，确认都经过了 `perception/visibility.ts`。

### 一个容易忽略的问题

**"测试通过"不等于"MC 里能用"。**

SDK 测试用的是 mock，MC 单元测试用的是 mock-bot。真实 mineflayer 的行为可能与 mock 不同：

- 事件触发时机不同
- 返回值的语义不同（Promise vs void）
- 错误是抛异常还是触发 `error` 事件

**所以涉及原语的改动，必须跑 `npm run e2e:live`。**

<!-- CONTENT_END: notes -->

---

<!-- DETECTION_HINTS:
  探测规则：
  - 检查文件: package.json 的 scripts
  - 检查文件: scripts/check-boundaries.mjs
  - 检查: 是否有日志框架（本仓无）
  - 检查: 是否有错误上报（本仓无）
  - 提取: 调试命令、故障注入、常见故障
-->
