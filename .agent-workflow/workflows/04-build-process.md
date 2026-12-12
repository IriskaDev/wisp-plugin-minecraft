<!-- MODULE: build-process -->
<!-- STATUS: DONE -->
<!-- LAST_ANALYZED: 2026-12-12 17:00 -->
<!-- ANALYZER_VERSION: 1.0 -->

# 编译流程

> 构建命令、产物路径、跨仓依赖安装与边界检查机制。

---

## 编译命令

<!-- CONTENT_START: build_commands -->

| 命令 | 作用 |
|---|---|
| `npm run typecheck` | TypeScript 严格类型检查（`tsc --noEmit`） |
| `npm run build` | 编译 `src/` -> `dist/`，复制内置行为脚本并生成 `dist/config-schema.json` |
| `npm run check:boundaries` | 单包边界、沙箱加固与 32 个内置脚本静态校验（6 项） |

### build 实际做什么

```text
npm run build
  ├─ tsc                                  # 编译 src/ -> dist/
  └─ node scripts/copy-plugin-assets.mjs  # 复制 builtin-behaviors/*.js 并导出 config-schema.json
```

<!-- CONTENT_END: build_commands -->

---

## 产物路径

<!-- CONTENT_START: artifacts -->

```text
wisp-plugin-minecraft/
├── package.json
├── tsconfig.json
├── src/
│   └── builtin-behaviors/*.js  # 运行时沙箱行动脚本源码（构建时复制至 dist/builtin-behaviors/）
└── dist/
    ├── index.js / index.d.ts
    ├── config-schema.json      # 从 src/config-schema.ts 校验并导出
    └── builtin-behaviors/*.js
```

<!-- CONTENT_END: artifacts -->

---

## 依赖安装

<!-- CONTENT_START: dependencies_install -->

```powershell
# 先在同级 wisp 仓构建工作区公开包
cd ../wisp
$env:NODE_ENV = "development"
npm install
npm run build

# 再安装并构建本插件仓
cd ../wisp-plugin-minecraft
$env:NODE_ENV = "development"
npm install
```

`devDependencies` 通过 `file:../wisp/packages/{play-api,plugin-api}` 引用同级仓库，因此构建前须保证 `../wisp` 已完成安装与工作区包编译。

<!-- CONTENT_END: dependencies_install -->

---

## 边界检查

<!-- CONTENT_START: boundary_check -->

`scripts/check-boundaries.mjs` 校验以下 6 项契约：

1. `src/` 零旧协议与旧 SDK 残留（`wisp-plugin/2`、`@wisp/plugin-sdk`、`CONTRACT_SOURCE`）
2. `src/primitives/` 与 `src/cerebellum/` 零 `as never` 强转
3. `src/` 零内核内部路径直引（`../wisp/src/`、`../../wisp/src/`、`wisp-kernel`），仅允许白名单依赖
4. `src/sandbox/` 纵深隔离加固（`worker_threads` + `vm.createContext` + `codeGeneration: { strings: false, wasm: false }`）
5. `package.json` 清单契约（`engines.wisp`、`wisp.pluginId`）与 `dist/config-schema.json`
6. `src/builtin-behaviors/` 全部 32 个内置脚本齐全且通过 `StaticValidator`

### 什么时候跑

| 时机 | 必须 |
|---|---|
| 每次构建后与提交前 | ✅ |
| GitHub Actions CI | ✅ |

<!-- CONTENT_END: boundary_check -->

---

<!-- DETECTION_HINTS:
  探测规则：
  - 检查文件: package.json 的 scripts 与 devDependencies
  - 检查文件: tsconfig.json
  - 提取: 编译命令、构建步骤、边界检查规则
-->
