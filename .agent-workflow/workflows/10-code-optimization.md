<!-- MODULE: code-optimization -->
<!-- STATUS: DONE -->
<!-- LAST_ANALYZED: 2026-12-12 17:00 -->
<!-- ANALYZER_VERSION: 1.0 -->

# 代码优化

> 质量门禁、边界守恒与重构注意事项。

---

## 质量检查手段

<!-- CONTENT_START: quality_tools -->

| 手段 | 命令 / 配置 | 作用 |
|---|---|---|
| TypeScript 严格模式 | `npm run typecheck` | 严格类型校验 |
| 边界与安全门禁 | `npm run check:boundaries` | 6 项硬边界检查（含零 `as never` 与沙箱隔离） |
| 离线回归 | `npm run test:offline` | 全部离线套件并发验证 |

<!-- CONTENT_END: quality_tools -->

---

## 优化与重构边界

- **严禁为了省事破坏边界**：不在 `src/primitives/` 与 `src/cerebellum/` 引入 `as never`；不在 `src/` 引用 `../wisp/src/` 内部路径；不放松 `StaticValidator` 校验
- **保持错误码与状态语义显式**：保留 `outcomeUnknown`，禁止静默吞掉异常或伪造成功
- **重复常量须集中声明**：内置行为清单同步维护于 `src/builtin-behaviors/index.ts` 与 `scripts/check-boundaries.mjs`
- 技术债与延后改进统一记入 GitHub Issues（`gh issue create`）

<!-- DETECTION_HINTS:
  探测规则：
  - 检查文件: tsconfig.json, scripts/check-boundaries.mjs, package.json
  - 提取: 质量门禁与边界红线
-->
