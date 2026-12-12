<!-- MODULE: release-process -->
<!-- STATUS: DONE -->
<!-- LAST_ANALYZED: 2026-12-12 17:00 -->
<!-- ANALYZER_VERSION: 1.0 -->

# 发布流程

> 版本策略、构建打包与跨仓兼容性说明。

---

## 版本策略

<!-- CONTENT_START: versioning -->

| 项 | 值 |
|---|---|
| 包名 | `@wisp/plugin-minecraft` |
| 当前版本 | `0.2.0` |
| 兼容内核 | `engines.wisp: ^0.2.0`、`@wisp/plugin-api: ^0.2.0`、`@wisp/play-api: ^0.2.0` |

### 与 `wisp` 的版本对齐

通过 `package.json` 的 `engines.wisp` 与 `peerDependencies` 约束语义化版本范围，由 `scripts/check-boundaries.mjs` 第 5 项校验清单契约与 `dist/config-schema.json` 完整性。

<!-- CONTENT_END: versioning -->

---

## 变更日志

<!-- CONTENT_START: changelog -->

**无独立 `CHANGELOG.md`。** 变更通过 GitHub PR 描述与符合规范的 git log（见 [`11-branch-commit.md`](11-branch-commit.md)）追踪。

<!-- CONTENT_END: changelog -->

---

## 发布检查清单

<!-- CONTENT_START: release_build_cmd -->

```bash
npm run typecheck
npm run build
npm run check:boundaries
npm run test:offline
npm pack --dry-run
```

<!-- CONTENT_END: release_build_cmd -->

<!-- CONTENT_START: release_test_cmd -->

所有上述命令均须退出码 0；离线回归全绿后方可在 GitHub 创建 Tag / Release。

<!-- CONTENT_END: release_test_cmd -->

---

<!-- DETECTION_HINTS:
  探测规则：
  - 检查文件: package.json 的 version / files / peerDependencies / engines
  - 检查: 是否有 npm publish 或 GitHub Releases 配置
-->
