<!-- MODULE: project-overview -->
<!-- STATUS: DONE -->
<!-- LAST_ANALYZED: 2026-11-24 19:20 -->
<!-- ANALYZER_VERSION: 1.0 -->

# 项目说明

> 项目基本信息、技术栈、架构概览和核心依赖说明。

---

## 概述

<!-- CONTENT_START: overview -->

**项目名称**：`wisp-plugin-minecraft`

**一句话简介**：`wisp` 的 Minecraft 适配插件 —— 让 wisp 的 LLM 实体进入 MC 世界，与真人平级共玩。

**项目用途**：

wisp 内核通过插件机制接入外部世界。本插件是**第一个游戏适配器**，负责：

1. 连接 MC 服务器（mineflayer，仅 Java 版）
2. 读取世界状态，过滤后翻译成有界文字简报
3. 执行内核下发的活动与动作
4. 向内核推送世界事件与聊天
5. 实现内置行为图（builtin）与可覆盖的钩子
6. 实现反射通道（挨打立即反应）

**不负责**（这些在 wisp 内核侧）：

- 人格、说话风格、记忆
- LLM 调用与决策
- 判断"这个请求值不值得服从"

**状态**：已实现并通过 `check:boundaries` 与全套离线回归测试（`test:offline`）。

**设计依据**：`wisp` Cordis 微内核架构（`../wisp/docs/arch-final.md`）与单包插件契约（`@wisp/plugin-api`、`@wisp/play-api`）。

<!-- CONTENT_END: overview -->

---

## 技术栈

<!-- CONTENT_START: tech_stack -->

| 项 | 值 | 说明 |
|---|---|---|
| 语言 | TypeScript 5.9.x | 严格模式，与 wisp 内核保持一致 |
| 运行时 | Node.js ≥ 24.0.0 | 与 wisp 内核一致 |
| 模块格式 | ESM（`"type": "module"`） | — |
| 包管理 | 单包 ESM（sibling `file:../wisp/packages/*`） | 通过 `peerDependencies` 对接 `@wisp/plugin-api` 与 `@wisp/play-api` |
| 通信 | 同进程 Cordis 插件体系 | 注册 `McGameAdapter` 到 `ctx.play.registerGame()` |
| 游戏库 | mineflayer 4.39.0 / mineflayer-pathfinder 2.4.5 | `src/primitives/` 与 `src/cerebellum/` 严禁 `as never` |

### TypeScript 严格选项

与 wisp 内核**逐项相同**（`tsconfig.base.json`）：

```json
{
  "strict": true,
  "noUncheckedIndexedAccess": true,
  "noImplicitOverride": true,
  "noFallthroughCasesInSwitch": true,
  "exactOptionalPropertyTypes": true,
  "noPropertyAccessFromIndexSignature": true,
  "verbatimModuleSyntax": true
}
```

### 架构与目录约定

单包结构（见 `README.md` 与 `.agent-workflow/modules/{plugin-sdk,cerebellum}.md`）：

- `src/index.ts` / `adapter.ts` / `tools.ts` / `config-schema.ts` / `playbook.ts`：Cordis 插件入口、`McGameAdapter` 与实体工具
- `src/runtime/`：双槽角色运行时、监督围栏、急停屏障、协战与里程碑追踪
- `src/sandbox/` & `src/builtin-behaviors/`：独立 `worker_threads` + `vm.Context` 沙箱与 32 个内置 JS 行为脚本
- `src/primitives/` & `src/cerebellum/` & `src/reflex/` & `src/connection/` & `src/perception/`：强类型 Mineflayer 原语、跨版本寻路与安全小脑、本地毫秒级反射

**硬性边界**：由 `scripts/check-boundaries.mjs` 强制校验 6 项边界与安全契约。

<!-- CONTENT_END: tech_stack -->

---

## 架构概览

<!-- CONTENT_START: architecture -->

**架构模式**：同进程 Cordis 插件 + 多实体运行时 + 沙箱隔离。

```text
┌─────────────────────────────────────────────────────┐
│        wisp 内核（Cordis宿主 + @wisp/play + loop）    │
└──────────────────────┬──────────────────────────────┘
                       │ ctx.play.registerGame()
┌──────────────────────▼──────────────────────────────┐
│            @wisp/plugin-minecraft（同进程 ESM）      │
│  adapter / tools / playbook                         │
│  runtime (character-runtime / supervisor / halt)    │
│  sandbox (worker_threads + vm.Context) + 32 scripts │
│  reflex + primitives + cerebellum (5-layer)         │
└──────────────────────┬──────────────────────────────┘
                       │ mineflayer 4.39.0
┌──────────────────────▼──────────────────────────────┐
│            Minecraft 服务器（Java 1.21.6）           │
└─────────────────────────────────────────────────────┘
```

**关键设计点**：

| # | 点 | 说明 |
|---|---|---|
| 1 | 契约解耦 | 仅依赖公开包 `@wisp/plugin-api` / `@wisp/play-api`，严禁直引内核 `src/` |
| 2 | 四层优先级 | `P0 急停 > P1 本地毫秒反射 > P2 沙箱行动脚本 > P3 空闲` |
| 3 | 多实体隔离 | 每实体独立 `CharacterRuntime`、脚本仓库与 `worker_threads` 沙箱 |
| 4 | 强类型安全 | `src/primitives/` 与 `src/cerebellum/` 严格零 `as never` |

<!-- CONTENT_END: architecture -->

---

## 目录结构说明

<!-- CONTENT_START: directory_structure -->

```
wisp-plugin-minecraft/
├── package.json                 单包 ESM 清单（file:../wisp/packages/*）
├── tsconfig.json                严格 TypeScript 配置
├── LICENSE
├── README.md
├── AGENTS.md
├── .github/                     GitHub Actions CI 与 PR 模板
├── .agent-workflow/             工作流与模块索引
├── scripts/
│   ├── copy-plugin-assets.mjs   复制内置行为脚本并校验生成 config-schema.json
│   ├── check-boundaries.mjs     6 项边界与沙箱安全校验
│   ├── run-tests.mjs            离线与实服测试编排
│   └── eval/                    Goal Eval 评测驱动
├── src/
│   ├── index.ts / adapter.ts / tools.ts / config-schema.ts / playbook.ts
│   ├── appearance/              YSM 外观解析与数据包生成
│   ├── connection/              Mineflayer 连接隔离
│   ├── perception/              动态状态槽与叙事埋点
│   ├── primitives/              强类型 MC 原语
│   ├── cerebellum/              五层跨版本运动/安全/寻路底座
│   ├── reflex/                  本地毫秒反射
│   ├── runtime/                 角色运行时与监督硬护栏
│   ├── sandbox/                 Worker + vm.Context 沙箱
│   └── builtin-behaviors/       32 个内置行为 JS 脚本
└── tests/                       离线与实服测试套件
```

<!-- CONTENT_END: directory_structure -->

---

## 核心依赖

<!-- CONTENT_START: dependencies -->

| 依赖名称 | 版本 | 用途 |
|---|---|---|
| `@deepseek-ai/cordis` | ^4.1.0 | 微内核插件运行时（peerDependency） |
| `@wisp/plugin-api` / `@wisp/play-api` | ^0.2.0 | Wisp 内核公开插件与游玩契约（peerDependency） |
| `mineflayer` | 4.39.0 | MC 协议级 bot |
| `mineflayer-pathfinder` | 2.4.5 | 兼容寻路辅助 |
| `vec3` | 0.1.10 | 三维坐标向量 |
| `typescript` | ^5.9.3 | 编译器（dev） |
| `@types/node` | ^22.10.2 | Node 类型（dev） |

**刻意不引入**：

- 零 `../wisp/src/` 内核内部源码引用
- 零第三方重型测试框架（纯 Node 测试脚本 + `scripts/run-tests.mjs`）

<!-- CONTENT_END: dependencies -->

---

## 主要开发者

<!-- CONTENT_START: main_developers -->

| 姓名/工号 | 负责模块 | 说明 |
|---------|---------|------|
| IriskaDev | 整体 | 仓库 owner |

> 依据：`git remote` 指向 `github.com/IriskaDev/wisp-plugin-minecraft.git`。

<!-- CONTENT_END: main_developers -->

---

## 相关文件

<!-- CONTENT_START: related_files -->

| 文件 | 作用 |
|---|---|
| `README.md` | 插件结构、工具契约、沙箱设计、开发测试指南 |
| `AGENTS.md` | Agent 与 GitHub 工作流入口 |
| `docs/ysm-model-integration.md` | YSM 模型解析与 `/trigger` 数据包说明 |
| `.agent-workflow/modules/plugin-sdk.md` | 单包 Cordis 插件模块参考 |
| `.agent-workflow/modules/cerebellum.md` | Cerebellum v2 五层小脑模块参考 |

<!-- CONTENT_END: related_files -->

---

## 备注

<!-- CONTENT_START: notes -->

### 已验证的技术前提

以下事实已在本机实测确认：

| 项 | 结论 |
|---|---|
| 服务端 | Minecraft Java 1.21.6 官方服务端可本地启动 |
| 免账号 | `online-mode=false` 即可让任意用户名 bot 连入 |
| 客户端库 | mineflayer 4.39.0 可用 |
| 寻路 | mineflayer-pathfinder 2.4.5 可用 |
| 已知限制 | Mineflayer **仅支持 Java 版**，基岩版协议不兼容 |

### 本地实服测试参考配置

若本机启动 Minecraft Java 服务端联调（`npm run test:live` / `npm run e2e:live`）：

| 项 | 默认建议值 |
|---|---|
| 版本 | Java Edition 1.21.6 |
| Java | 21+ |
| 端口 | `25565` |
| online-mode | `false` |
| gamemode | `survival` |

启动命令：`java -Xmx2G -jar server.jar nogui`

<!-- CONTENT_END: notes -->

---

<!-- DETECTION_HINTS:
  探测规则：
  - 检查文件: README.md, package.json, tsconfig.json
  - 检查目录: scripts/, src/, tests/
  - 提取信息: 项目名称、dependencies/peerDependencies、engines.node
  - 主要开发者分析: git remote 指向 IriskaDev/wisp-plugin-minecraft.git
  - 边界检查: node scripts/check-boundaries.mjs
-->
