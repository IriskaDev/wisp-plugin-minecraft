# 模板变更日志

本文件记录 `AGENTS.md` + `.agent-workflow/` 模板自身的版本演进。
版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

---

## [1.1.0] - 2026-05-26

### 新增
- **任务目录机制**：新增 `.agent-workflow/tasks/` 目录，为每份研发任务提供独立的“作战地图 + 进度档案”，支持 Agent 中断后无损恢复
  - `tasks/README.md`：任务目录使用指南与 Agent 执行规约
  - `tasks/_example.md`：已填好的样例任务（功能开发，进行到 Step 3.4）
  - `tasks/_active/`：进行中的任务存放区
  - `tasks/_archive/`：已完成 / 已废弃任务按月归档
- **3 个任务模板**（统一放于 `templates/` 目录）：
  - `templates/task-feature-template.md`：功能 / 需求开发任务模板
  - `templates/task-bugfix-template.md`：Bug 修复任务模板（含复现 / 根因 / 回归）
  - `templates/task-refactor-template.md`：重构 / 性能优化任务模板（含安全网 / 前后指标对比）
- `AGENTS.md` 新增「📋 进行中的任务」总览表与「📋 任务执行 SOP」章节，明确“接到任务 → 生成任务文件 → 推进 → 归档”标准流程
- `.agent-workflow/README.md` 新增「任务目录使用方法」章节
- `templates/README.md` 新增「新增研发任务的步骤（Task Templates）」章节

### 变更
- `WORKFLOW_VERSION`：1.0 → **1.1**（新增能力，向后兼容）
- `AGENTS.md` 「目录结构」示意同步补充 `tasks/` 目录

### 兼容性
- 向后兼容：`ANALYZER_VERSION` 仍为 1.0，13 个已生成的 workflow 文件无需重新分析
- 仅增量新增任务执行实例层，对已有流程与模块文档零侵入

---

## [1.0.1] - 2026-05-25

### 新增
- 顶层 `README.md`：模板项目对外说明门面
- 顶层 `LICENSE`（MIT）：明确许可范围，便于复用
- `.agent-workflow/CHANGELOG.md`：模板自身版本变更记录（即本文件）
- `.agent-workflow/templates/README.md`：模板骨架使用说明
- `.agent-workflow/modules/_example.md`：业务模块文档示例
- `AGENTS.md` 增补章节：「快速开始」「工作流引用关系」「业务模块文档」「版本兼容性」
- `AGENTS.md` 元数据补充 `ANALYZER_VERSION` 字段

### 修复
- `AGENTS.md` 第 09 行流程名称由「模块结构分析」统一为「模块分析」，与 `analyzer-instructions.md` 模块映射表和 09 工作流文件标题保持一致

### 兼容性
- `WORKFLOW_VERSION`：1.0（不变）
- `ANALYZER_VERSION`：1.0（不变）
- 仅文档增补与命名修正，不影响已生成的分析结果，无需重新执行分析

---

## [1.0.0] - 2026-04-16

### 新增
- 入口索引文件 `AGENTS.md`，含 13 个工作流状态总览表
- 13 个标准化工作流骨架文件（`workflows/01` ~ `workflows/13`）
- 业务模块目录 `modules/` 与 `modules/README.md` 模板说明
- 模板骨架 `templates/workflow-template.md` 与 `templates/module-template.md`
- 自动分析指令 `analyzer-instructions.md`，覆盖 13 个模块的检测规则
- 使用指南 `.agent-workflow/README.md`，包含手动填写、自动分析、模板复用、Git 集成、自定义扩展等说明
- GitHub（gh CLI）平台分支 / PR 操作集成示例
