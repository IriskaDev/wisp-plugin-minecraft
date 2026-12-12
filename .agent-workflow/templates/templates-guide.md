# 模板骨架说明

> 本目录存放可被复制使用的 Markdown 骨架文件。当需要新增工作流或业务模块文档时，从这里复制起步。

---

## 文件清单

| 文件 | 用途 | 复制目标位置 |
|------|------|-------------|
| [`workflow-template.md`](./workflow-template.md) | 工作流文档骨架（流程 SOP / 配置 / 相关文件 / 探测规则） | `.agent-workflow/workflows/<NN>-<name>.md` |
| [`module-template.md`](./module-template.md) | 业务模块文档骨架（功能 / 数据流 / 接口 / 依赖 / 数据结构） | `.agent-workflow/modules/<module-name>.md` |
| [`task-feature-template.md`](./task-feature-template.md) | **任务模板**：功能 / 需求开发（含 Step List + 进度日志，支持中断恢复） | `.agent-workflow/tasks/_active/<YYYYMMDD-slug>.md` |
| [`task-bugfix-template.md`](./task-bugfix-template.md) | **任务模板**：Bug 修复（含复现 / 根因 / 回归测试） | `.agent-workflow/tasks/_active/<YYYYMMDD-slug>.md` |
| [`task-refactor-template.md`](./task-refactor-template.md) | **任务模板**：重构 / 性能优化（含安全网测试 / 前后指标对比） | `.agent-workflow/tasks/_active/<YYYYMMDD-slug>.md` |

---

## 关键字段含义

每个骨架文件头部包含 4 个 HTML 注释字段：

```markdown
<!-- MODULE: {module-id} -->        模块唯一 ID（小写连字符），与 analyzer 映射表对应
<!-- STATUS: TODO -->                状态：TODO / PARTIAL / DONE
<!-- LAST_ANALYZED: -->              最后一次自动分析的日期（YYYY-MM-DD）
<!-- ANALYZER_VERSION: 1.0 -->       本骨架兼容的分析器版本，需与 AGENTS.md 一致
```

> ⚠️ 不要删除这些注释，自动分析器依赖它们识别状态与版本兼容性。

---

## 内容占位区块

骨架内的 `<!-- CONTENT_START: xxx -->` 与 `<!-- CONTENT_END: xxx -->` 之间的内容是**自动分析覆盖区**：

- AI Agent 执行 `分析项目工作流` 时，**只覆盖**这些区块内的占位文字
- 区块外的章节标题、说明文字、表头结构**不会被改动**
- 用户手动填写的内容（不再是 `⚠️ **待实现**` 占位文字）也会被保留

---

## 探测规则区块

骨架底部的 `<!-- DETECTION_HINTS: ... -->` 注释定义了该工作流应检查的文件、目录与提取信息。

**新增工作流时务必填写**：分析器会读取此区块决定扫描什么。格式参考 [04-build-process.md](../workflows/04-build-process.md) 底部。

---

## 新增工作流的步骤

1. 复制 `workflow-template.md` 到 `workflows/` 目录
2. 按编号规则命名（如 `14-your-workflow.md`，编号递增不复用）
3. 替换 `{module-id}` 与 `{流程标题}`
4. 填写 `DETECTION_HINTS` 探测规则
5. 在 [`AGENTS.md`](../../AGENTS.md) 状态总览表中追加一行
6. （可选）在 [`analyzer-instructions.md`](../analyzer-instructions.md) 的「模块映射表」与「各模块检测规则」章节中追加对应条目

---

## 新增业务模块的步骤

1. 复制 `module-template.md` 到 `modules/` 目录
2. 按业务模块名称命名（如 `user-auth.md`，使用小写连字符）
3. 替换 `{module-id}` 与 `{模块标题}`
4. 触发 `分析 <模块名> 模块` 让 Agent 自动填充内容；或手动填写

> 💡 也可以让 Agent 通过 `分析所有业务模块` 自动批量生成，无需手动复制。

---

## 新增研发任务的步骤（Task Templates）

**任务模板**与 workflow / module 模板的关键区别：**任务是一次性的、有生命周期的执行实例**，每个研发任务（一次需求 / 一次 Bug / 一次重构）都对应一份独立的任务文件，作为 Agent 的"作战地图 + 进度档案"，支持中断后无损恢复。

**手动新增任务步骤**：

1. 根据任务类型选择模板：
   - 功能 / 需求开发 → `task-feature-template.md`
   - Bug 修复 → `task-bugfix-template.md`
   - 重构 / 性能优化 → `task-refactor-template.md`
2. 复制到 `.agent-workflow/tasks/_active/` 目录
3. 按 `YYYYMMDD-<kebab-slug>.md` 格式命名（如 `20260526-add-oauth-login.md`）
4. 填写元数据头：`TASK_ID` / `OWNER` / `BRANCH` / `RELATED_WORKFLOWS` 等
5. 完成「需求理解」「影响范围」「实施计划」三个必填区块
6. 在 [`AGENTS.md`](../../AGENTS.md) 的「📋 进行中的任务」表格中追加一行

**推荐方式**：直接在 Agent 对话中输入 `创建任务: <描述>`，由 Agent 自动识别类型 → 复制模板 → 填充任务文件 → 等用户确认计划后再执行。完整 SOP 见 [`AGENTS.md`](../../AGENTS.md) 的「📋 任务执行 SOP」章节。

> 📖 想看任务文件的最终形态？参考 [`tasks/_example.md`](../tasks/_example.md)。
