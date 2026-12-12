<!-- MODULE: rules-constraints -->
<!-- STATUS: DONE -->
<!-- LAST_ANALYZED: 2026-11-24 19:24 -->
<!-- ANALYZER_VERSION: 1.0 -->

# 规则限制

> 代码规范、边界约束、命名约定和禁止事项。

---

## 代码规范

<!-- CONTENT_START: code_style -->

### 格式约定

与 wisp 内核保持一致：

| 项 | 约定 |
|---|---|
| 缩进 | 2 空格 |
| 引号 | 单引号 |
| 分号 | 有 |
| 文件编码 | UTF-8，LF |
| 文件命名 | kebab-case（`body-actuator.ts`） |
| 类命名 | PascalCase（`ResourceArbiter`） |
| 接口命名 | PascalCase，不加 `I` 前缀（`GameAdapter`） |
| 私有字段 | `#` 前缀 |

### 文件头注释

每个模块文件用 `/** */` 说明职责与纪律，引用设计文档章节：

```typescript
/**
 * BodyActuator — 所有身体输出的唯一出口。
 *
 * 纪律（v5 §5.3）：
 *   - 每次输出前校验执行令牌，包括 L1/L2、重试与 builtin
 *   - 令牌失效时丢弃输出并返回拒绝，不静默忽略
 *   - continuous-control 的每次刷新也要过这里
 */
```

<!-- CONTENT_END: code_style -->

---

## 边界约束（本仓最重要的一条）

<!-- CONTENT_START: boundaries -->

### 单包 Cordis 边界

| 目录 | 职责与允许依赖 | 严禁 |
|---|---|---|
| `src/` 全体 | `node:*`、Cordis、`@wisp/plugin-api`、`@wisp/play-api`、`mineflayer` / `vec3` | 引用 `../wisp/src/` 内核内部源码、遗留 `wisp-plugin/2` / `wisp-hsm/2` |
| `src/primitives/` 与 `src/cerebellum/` | 强类型 Mineflayer 适配 | **`as never` 强转** |
| `src/sandbox/` & `src/builtin-behaviors/` | `worker_threads` + `vm.Context` 沙箱与受控 JS | `eval(` / `new Function(` / `require(` / `process.` |

### 由什么强制

`scripts/check-boundaries.mjs` 自动执行 6 项校验（CI 必跑）。

### 契约对齐

公开游玩与插件契约来自同级 `wisp` 仓工作区包 `@wisp/play-api` 与 `@wisp/plugin-api`：

- 通过 `package.json` 的 `devDependencies`（`file:../wisp/packages/*`）与 `peerDependencies` 对接
- 禁止跨仓直接引入 `../wisp/src/`

<!-- CONTENT_END: boundaries -->

---

## 命名约定

<!-- CONTENT_START: naming -->

### 测试文件命名

```
tests/mc-<模块或特性>.mjs
```

统一在 `scripts/run-tests.mjs` 中登记。

### 内置行为脚本

```
src/builtin-behaviors/<action_name>.js
```

同步登记于 `src/builtin-behaviors/index.ts` 与 `scripts/check-boundaries.mjs`。

<!-- CONTENT_END: naming -->

---

## 禁止事项

<!-- CONTENT_START: forbidden -->

### 架构级禁止

| # | 禁止 | 原因 |
|---|---|---|
| 1 | `src/` 引用 `../wisp/src/` 内部路径 | 破坏微内核插件解耦 |
| 2 | `src/primitives/` 与 `src/cerebellum/` 使用 `as never` | 隐藏真实 Mineflayer API 类型错配 |
| 3 | 在反射 `player` / `knownAlly` / `unknown` 通道开启攻击 | 守住防误伤底线 |
| 4 | 把 `bot.chat()` 的返回当作"服务器已确认" | 仅代表本地发出 |
| 5 | 未知世界变更伪造成功 | 必须如实上报 `outcomeUnknown` |
| 6 | 断连时调用 `bot.removeAllListeners()` | 须逐条摘除自有监听器 |
| 7 | 使用 `bot.players` / `bot.entities` 无视线过滤直喂 LLM | 避免透视感知泄漏 |

### 代码级禁止

| # | 禁止 | 替代 |
|---|---|---|
| 1 | 用 `any` | `unknown` + 类型收窄 |
| 2 | 在 `src/` 用 `require` | ESM `import` |
| 3 | 绕过 `BodyActuator` 直接调 mineflayer 写 API | 必须经 actuator |
| 4 | 用 `eval` / `new Function` | 覆盖是数据不是代码 |
| 5 | 在 primitive 里吞异常 | 必须返回结果码 |

### 数据流禁止

| # | 禁止 |
|---|---|
| 1 | 把不可感知的世界数据（地下矿物、他人背包）经 output 泄露给 Actor |
| 2 | 把缓存对象当作"当前可见" |
| 3 | 在反射里推断攻击者身份（无证据时一律 `unknown`） |

<!-- CONTENT_END: forbidden -->

---

## 安全底线

<!-- CONTENT_START: safety -->

### 插件侧安全底线

即使内核实控失效，插件也要保护：

| 场景 | 底线行为 |
|---|---|
| 心跳失联 1s | 取消所有动作、释放全部控制 |
| 心跳失联 30s | 关闭会话 |
| 即将走进致命地形 | 拒绝执行（不可配置） |
| 急停 | 停止一切输出，保留连接 |

### 与人格无关

安全底线**不是人格，也不是决策**。它不问角色"想不想"，直接执行。

### 感知限制

| 可以 | 不可以 |
|---|---|
| 当前视野内、距离内的对象 | 客户端缓存里的全部对象 |
| 自己背包 | 他人背包 |
| 当前可见的聊天 | 服务器日志 |

**由 `perception/visibility.ts` 统一过滤，primitive 不能绕过。**

<!-- CONTENT_END: safety -->

---

<!-- DETECTION_HINTS:
  探测规则：
  - 检查文件: tsconfig.base.json（严格选项）
  - 检查目录: packages/（三包结构）
  - 检查文件: scripts/check-boundaries.mjs
  - 检查: src/ 边界与 as never（`npm run check:boundaries`）
  - 提取: 缩进、引号、命名约定
-->
