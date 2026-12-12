<!-- MODULE: ci-cd-pipeline -->
<!-- STATUS: DONE -->
<!-- LAST_ANALYZED: 2026-12-12 17:00 -->
<!-- ANALYZER_VERSION: 1.0 -->

# CI/CD 流程（GitHub Actions）

> 流水线配置、跨仓构建顺序、本地检查清单与环境变量。

---

## 概述

<!-- CONTENT_START: overview -->

本仓库使用 **GitHub Actions**（[`.github/workflows/ci.yml`](../../.github/workflows/ci.yml)）在 `push main` 与 `pull_request -> main` 时自动拉取同级 `IriskaDev/wisp` 核心仓并运行类型检查、构建、边界安全校验与全部离线测试套件。

| 环节 | 现状 |
|---|---|
| 自动构建 | ✅ GitHub Actions（`wisp` workspaces + 插件 `build`） |
| 类型检查 | ✅ GitHub Actions（`npm run typecheck`） |
| 边界与沙箱检查 | ✅ GitHub Actions（`npm run check:boundaries`，6 项） |
| 离线测试 | ✅ GitHub Actions（`npm run test:offline`） |
| 实服联调测试 | 手动本机执行（`npm run test:live`，需本地 MC 服务端） |

<!-- CONTENT_END: overview -->

---

## 流水线阶段（`.github/workflows/ci.yml`）

<!-- CONTENT_START: pipeline_stages -->

运行环境：`ubuntu-latest` · Node.js `24` · `NODE_ENV=development`

```text
1. actions/checkout@v4 -> wisp (IriskaDev/wisp)
2. actions/checkout@v4 -> wisp-plugin-minecraft (当前仓库)
3. actions/setup-node@v4 (node-version: '24')
4. (cd wisp && npm ci && npm run build --workspaces --if-present)
5. (cd wisp-plugin-minecraft && npm ci)
6. npm run typecheck
7. npm run build
8. npm run check:boundaries
9. npm run test:offline
```

> 本插件在 `package.json` 的 `devDependencies` 中通过 `file:../wisp/packages/{play-api,plugin-api}` 引用内核公开 API 包，因此在 CI 与本地开发时均需将 `wisp` 与 `wisp-plugin-minecraft` 并排放置并先构建 `wisp` 工作区包。

<!-- CONTENT_END: pipeline_stages -->

---

## 本地预检命令

<!-- CONTENT_START: automated_checks -->

```bash
NODE_ENV=development npm install
npm run typecheck
npm run build
npm run check:boundaries
npm run test:offline
```

查看 GitHub Actions 运行状态：

```bash
gh pr checks --watch
gh run list --limit 5
gh run view --log-failed
```

<!-- CONTENT_END: automated_checks -->

---

## 密钥与环境变量

<!-- CONTENT_START: secrets -->

| 变量 | 作用 | 默认值 |
|---|---|---|
| `WISP_MC_HOST` | 实服测试 MC 主机 | `127.0.0.1` |
| `WISP_MC_PORT` | 实服测试 MC 端口 | `25565` |
| `WISP_KERNEL_ENTRY` | 覆盖 `wisp` 内核入口路径 | 自动定位 `../wisp/dist/kernel-entry.js` |
| `NODE_ENV` | 控制 npm devDependencies 安装 | 需设 `development` |

<!-- CONTENT_END: secrets -->

---

<!-- DETECTION_HINTS:
  探测规则：
  - 检查文件: .github/workflows/ci.yml
  - 检查文件: package.json 的 scripts 与 devDependencies
  - 提取: 跨仓依赖顺序、边界门禁、离线/实服测试分工
-->
