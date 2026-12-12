<!-- MODULE: code-review -->
<!-- STATUS: DONE -->
<!-- LAST_ANALYZED: 2026-11-24 19:39 -->
<!-- ANALYZER_VERSION: 1.0 -->

# 代码 Review

> 评审规则、自查清单、关注点。

---

## 本仓的评审规则

<!-- CONTENT_START: review_policy -->

与 `IriskaDev/wisp` 一致（两个仓同为个人开源维护模式）：

**创建 PR 后自行核验并通过 GitHub Actions CI 即合入，不强制指定审阅者。**

- 使用 `gh pr create --base main` 创建 PR，不强制指定审阅者
- 使用 `gh pr merge --merge --delete-branch` 合入 `main`
- 合入前自行完成：`npm run typecheck && npm run build && npm run check:boundaries && npm run test:offline` 全绿

### 边界变更的额外要求

涉及 `package.json` 依赖声明、沙箱隔离（`src/sandbox/`）或 `@wisp/plugin-api` / `@wisp/play-api` 契约适配时，必须在 PR 描述中写明影响面，并确保 `npm run check:boundaries` 6 项全过。

<!-- CONTENT_END: review_policy -->

---

## 自查清单

<!-- CONTENT_START: self_check -->

### 边界（本仓第一优先）

| # | 检查 |
|---|---|
| 1 | `npm run check:boundaries` 6 项全过 |
| 2 | `src/` 零内核内部源码直引（`../wisp/src/`） |
| 3 | `src/primitives/` 与 `src/cerebellum/` 零 `as never` |
| 4 | 32 个内置行为脚本全部通过 `StaticValidator` |

### 架构一致性

| # | 检查 |
|---|---|
| 1 | 急停（P0 `halt`）能在 `<20ms` 内清场且 `unhalt` 绝不自动重启脚本 |
| 2 | `player` / `knownAlly` / `unknown` 反射通道绝不开启攻击 |
| 3 | 沙箱 `vm.createContext` 保持 `strings: false, wasm: false` |
| 4 | 离服 / 断线 / 死亡时原子卸载工具与动态上下文槽 |

### 正确性

| # | 检查 |
|---|---|
| 1 | 未知世界变更结果如实上报 `outcomeUnknown`，不伪造成功 |
| 2 | 断线清理逐条 `removeListener` 摘除自有监听器，严禁 `removeAllListeners()` |
| 3 | `npm run test:offline` 全部离线套件通过 |

<!-- CONTENT_END: self_check -->

---

## 关注点清单

<!-- CONTENT_START: focus_points -->

### 第一类：假确认（最容易犯）

mineflayer 的 API 大多**立即返回**，但服务器可能还没收到。看到以下写法要警惕：

```javascript
// ❌ 错
await bot.chat('hello');
report({ status: 'confirmed' });

// ✅ 对
const sent = bot.chat('hello');           // 只是本地发出
report({ status: 'unconfirmed' });
// 等服务器回显或超时后再判 confirmed / unknown
```

**同类问题**：`setGoal`、`dig`、`attack`、`equip`、`consume`。

### 第二类：假停止

```javascript
// ❌ 错
pathfinder.stop();
report({ status: 'stopped' });

// ✅ 对
pathfinder.stop();
await waitTicks(2);
if (bot.pathfinder.isMoving()) report({ status: 'stop-unconfirmed' });
else report({ status: 'stopped' });
```

**底层定时器可能还在发包。**

### 第三类：感知泄漏

```javascript
// ❌ 错
const ores = bot.registry.blocksArray
  .filter(b => b.name === 'iron_ore')
  .map(b => bot.blockAt(b.position));      // 等于透视

// ✅ 对
const ores = nearbyVisibleBlocks(bot, 'iron_ore', 32);  // 经视线过滤
```

### 第四类：绕过 actuator

```javascript
// ❌ 错
bot.setControlState('forward', true);       // 绕过令牌

// ✅ 对
await actuator.moveTo({ x, y, z });         // 经令牌校验
```

### 第五类：反射来源误判

```javascript
// ❌ 错
bot.on('entityHurt', (e) => {
  const nearest = findNearestEntity(bot);  // 猜攻击者
  report({ sourceClass: 'hostileMob' });
});

// ✅ 对
bot.on('entityHurt', (e) => {
  const attacker = e.sourceEntity;          // 事件自带
  if (!attacker) return report({ sourceClass: 'unknown' });
  if (!isVisible(bot, attacker)) return report({ sourceClass: 'unknown' });
  report({ sourceClass: classify(attacker) });
});
```

<!-- CONTENT_END: focus_points -->

---

## PR 描述要求

<!-- CONTENT_START: mr_description -->

```markdown
## 改了什么

- 到文件/模块级的具体改动

## 为什么这么改

（有取舍必须写）

## 怎么验证的

- [ ] `npm run typecheck` 通过
- [ ] `npm run build` 通过
- [ ] `npm run check:boundaries` 6 项全过
- [ ] `npm run test:offline` 全量通过
- [ ] 实服验证（如涉及 MC 联调，写清步骤）

## 影响面

- 是否影响 `@wisp/plugin-api` / `@wisp/play-api` 兼容版本：
- 是否修改内置行为脚本或沙箱安全策略：
```

<!-- CONTENT_END: mr_description -->

---

<!-- DETECTION_HINTS:
  探测规则：
  - 检查文件: AGENTS.md 的「GitHub 工作流」交付约定
  - 检查文件: .github/PULL_REQUEST_TEMPLATE.md 与 .github/workflows/ci.yml
  - 提取: 评审规则、安全边界自查清单、PR 模板
-->
