<!-- MODULE: module-analysis -->
<!-- STATUS: DONE -->
<!-- LAST_ANALYZED: 2026-12-12 17:00 -->
<!-- ANALYZER_VERSION: 1.0 -->

# 模块分析

> 如何拆解单包插件模块，并同步更新 `.agent-workflow/modules/` 文档与索引。

---

## 模块划分

<!-- CONTENT_START: overview -->

本仓为单包 Cordis 插件（`@wisp/plugin-minecraft`），按子域维护模块文档于 [`.agent-workflow/modules/`](../modules/)，并通过 [`.agent-workflow/modules/index.md`](../modules/index.md) 索引：

| 文档 | 覆盖目录 / 职责 |
|---|---|
| `plugin-sdk.md` | 入口、Adapter、工具、YSM 外观、Runtime、Sandbox、Builtin Behaviors、Reflex、Primitives、Perception |
| `cerebellum.md` | `src/cerebellum/` 五层跨版本运动/安全/A*寻路/脱困恢复底座 |

<!-- CONTENT_END: overview -->

---

## 触发指令

| 指令 | 行为 |
|---|---|
| `分析 <模块>` | 分析指定子域并更新对应文档 |
| `分析所有业务模块` | 全量核对 `.agent-workflow/modules/` 与源码一致性 |

---

## 维护纪律

- 每次变更模块公开接口、安全护栏、工具列表或内置行为数量时，须同步更新 `.agent-workflow/modules/*.md` 与 `index.md`
- 若变更涉及 `@wisp/plugin-api` / `@wisp/play-api` 契约交互，须同时核对 `../wisp/docs/modules/plugin.md`

<!-- DETECTION_HINTS:
  探测规则：
  - 检查目录: src/ 与 .agent-workflow/modules/
  - 检查文件: .agent-workflow/modules/index.md
  - 提取: 子域清单、关键不变量、边界规则
-->
