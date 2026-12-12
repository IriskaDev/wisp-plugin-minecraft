<!-- MODULE: development-workflow -->
<!-- STATUS: DONE -->
<!-- LAST_ANALYZED: 2026-11-24 19:27 -->
<!-- ANALYZER_VERSION: 1.0 -->

# 开发流程

> 本地开发环境、workspaces 使用、调试方式。

---

## 环境准备

<!-- CONTENT_START: environment -->

### 前置要求

| 项 | 要求 | 检查 |
|---|---|---|
| Node.js | ≥ 24.0.0 | `node --version` |
| npm | 随 Node | `npm --version` |
| Java | 21+（跑 MC 服务端需要） | `java -version` |

本机实测：Node v24.18.0，npm 11.16.0，Java 21.0.9。

### 首次安装（需与 `wisp` 核心仓并排放置）

```powershell
# 假设工作目录下并排克隆了 wisp 与 wisp-plugin-minecraft
cd ../wisp
$env:NODE_ENV = "development"
npm install
npm run build

cd ../wisp-plugin-minecraft
$env:NODE_ENV = "development"
npm install
```

> `package.json` 的 `devDependencies` 通过 `file:../wisp/packages/{play-api,plugin-api}` 引用内核公开契约包，因此需先构建 `../wisp`。

<!-- CONTENT_END: environment -->

---

## 日常开发循环

<!-- CONTENT_START: dev_cycle -->

### 常用命令

| 命令 | 作用 |
|---|---|
| `npm run typecheck` | 严格类型检查 |
| `npm run build` | 编译 `src/` -> `dist/`，复制内置行为脚本并生成 `dist/config-schema.json` |
| `npm run check:boundaries` | 6 项边界与沙箱安全校验 |
| `npm run test:offline` | 离线测试层全量回归（无需 MC 服务端） |
| `npm run test:live` | 实服层联调（需本地 MC 服务端） |
| `npm run e2e:live` | 端到端实服脚本 |

### 典型循环

```bash
1. 改源码
2. npm run typecheck
3. npm run build
4. npm run check:boundaries
5. npm run test:offline
6. 提交并提 PR
```

<!-- CONTENT_END: dev_cycle -->

---

## 调试方式

<!-- CONTENT_START: debugging -->

### 不需要 MC 的调试

绝大多数逻辑（沙箱、反射、原语、Cerebellum、Cordis 集成、YSM 目录与数据包）均可在无 MC 服务端下运行：

```bash
node scripts/run-tests.mjs --filter=MC1,MC4
```

### 需要真实 MC 的调试

```bash
# 1. 在本地启动 MC Java 服务端（25565 端口，online-mode=false）
java -Xmx2G -jar server.jar nogui

# 2. 在 wisp-plugin-minecraft 目录运行实服测试
npm run test:live
```

### 常见问题

| 现象 | 原因 | 处理 |
|---|---|---|
| 找不到 `@wisp/plugin-api` / `@wisp/play-api` | 同级 `../wisp` 未安装或未 `npm run build` | 先在 `../wisp` 跑构建后再安装本仓 |
| 连不上 MC | 服务端未启动或端口不对 | 检查 25565 端口与 `WISP_MC_HOST` / `WISP_MC_PORT` |
| bot 连上但立即掉线 | 用户名重复或 `online-mode` 不匹配 | 更换用户名或确认服务端 `online-mode=false` |
| `check:boundaries` 失败 | 使用 `as never`、越权外部包、或内置行为静态校验未过 | 按脚本报错行号修复 |

<!-- CONTENT_END: debugging -->

---

## 代码组织要求

<!-- CONTENT_START: code_organization -->

### 新增或修改原语的纪律

1. 在 `src/primitives/` 或 `src/cerebellum/` 实现，**严禁 `as never` 强转**
2. 结果未知时如实返回 `outcomeUnknown`
3. 补全单元测试并纳入 `scripts/run-tests.mjs`

### 新增反射通道的纪律

1. 在 `src/reflex/channels.ts` 声明通道
2. `player` / `knownAlly` / `unknown` 永远禁止开启攻击
3. 补全触发、锁存、退出与冷却测试

### 新增内置行为脚本的纪律

1. 在 `src/builtin-behaviors/<name>.js` 编写（仅用沙箱受控 `api.*`）
2. 在 `src/builtin-behaviors/index.ts` 与 `scripts/check-boundaries.mjs` 清单同步登记
3. 跑通 `npm run build && npm run check:boundaries` 校验静态安全规则

<!-- CONTENT_END: code_organization -->

---

<!-- DETECTION_HINTS:
  探测规则：
  - 检查文件: package.json 的 scripts 与 devDependencies
  - 检查文件: tsconfig.json
  - 提取: 构建/测试/边界检查命令、跨仓前置条件
-->
