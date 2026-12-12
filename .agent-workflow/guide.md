# Agent 工作流使用指南

> 本文件包含工作流模板的使用说明。入口索引文件：[AGENTS.md](../AGENTS.md)

---

## 工作流生命周期三阶段

本工作流分为三个阶段，**阶段三依赖阶段一完成**：

| 阶段 | 名称 | 前置条件 | 说明 |
|:----:|------|---------|------|
| **一** | 📐 项目工作流分析 | 无 | 首次接入必须完成，完善度 ≥ 80 分且用户宣告后解锁阶段三 |
| **二** | 📦 业务模块分析 | 无（独立） | 任何时候均可进行，不阻塞也不被阻塞 |
| **三** | 🛠️ 开发维护任务 | **阶段一必须完成** | 创建任务前 Agent 自动检查阶段一状态 |

> 💡 当前阶段状态存储在 `AGENTS.md` 顶部的 `LIFECYCLE_PHASE` 元数据中，Agent 每次启动时自动读取。

---

## 前置条件

- 工作区中已存在模板文件（`AGENTS.md` + `.agent-workflow/` 目录）
- 使用任意支持对话的 AI Agent（如 Cursor、Windsurf、Acme、Copilot Chat 等）
- （可选）如需使用 Git 平台的分支/PR 功能，确保 Agent 具备相应的 Git 平台操作能力

---

## 自动分析（推荐）

在 Agent 对话中输入以下指令，触发自动分析（Agent 将参考 [analyzer-instructions.md](./analyzer-instructions.md) 执行分析）：

**整体分析** — 一次性扫描并填充所有模块：
```
分析项目工作流
```
或
```
请帮我分析当前项目的开发工作流，填充所有模块文档
```

**单模块分析** — 只分析指定模块：
```
分析编译流程
分析测试流程
分析分支提交规范
```

**重新分析** — 对已完成的模块重新分析（会覆盖自动生成的内容，保留手动补充的部分）：
```
重新分析编译流程模块
```

---

## 手动填写

直接编辑 `workflows/` 下的对应流程文件，填写内容区域（`<!-- CONTENT_START -->` 和 `<!-- CONTENT_END -->` 之间），完成后手动更新文件头部的状态标记：

```markdown
<!-- STATUS: DONE -->
<!-- LAST_ANALYZED: 2026-04-09 -->
```

同时需要同步更新以下两处：

1. **`AGENTS.md` 工作流程状态总览表**：修改对应行的状态列（🔴 → 🟢/🟡）和「最后更新」列
2. **`AGENTS.md`「🔰 当前阶段状态」面板**：重新计算完善度得分并更新「完善度得分」行

> 💡 也可以直接输入 `查看工作流完善度`，让 Agent 自动重新计算并更新面板。

---

## 模板复用到新项目

将以下文件/目录复制到目标项目根目录即可：

```bash
cp AGENTS.md /path/to/new-project/
cp -r .agent-workflow/ /path/to/new-project/
```

> 💡 复制后所有模块状态会重置为"待实现"，在新项目中重新运行分析即可。

---

## 元数据字段含义

模板中存在多处时间/版本字段，含义不同，注意区分：

| 字段 | 出现位置 | 维护方式 | 含义 |
|------|---------|---------|------|
| `WORKFLOW_VERSION` | `AGENTS.md` | 手动 | 模板整体契约版本 |
| `ANALYZER_VERSION` | 每个 `workflows/*.md` 文件头 | 手动 | 该工作流兼容的分析器版本，需与 `WORKFLOW_VERSION` 配套 |
| `LAST_UPDATED` | `AGENTS.md` | 手动 | 入口索引文件最后一次人工修改的日期 |
| `LAST_ANALYZED` | 每个 `workflows/*.md` 文件头 | 自动 | 该工作流最近一次被 Agent 自动分析的日期 |
| `STATUS` | 每个 `workflows/*.md` 文件头 | 自动+手动 | 流程文档完成度：TODO / PARTIAL / DONE |

---

## Git 平台集成

分支提交（模块11）和 PR 提交（模块12）已内置 Git 平台的自动化操作指引。如果你的 Agent 具备 Git 平台操作能力（如 GitHub（`gh` CLI）等），可以通过对话直接执行：

```
创建 feature/add-login 分支
创建 PR：从 feature/add-login 合并到 main
查看我待处理的 PR 列表
```

---

## 自定义扩展

如需添加新的工作流模块：

1. 复制 `templates/workflow-template.md` 到 `workflows/` 目录
2. 按编号规则重命名（如 `14-your-workflow.md`）
3. 填写流程标题和结构化内容区域
4. 在 `AGENTS.md` 状态总览表中添加对应行
5. （可选）在 `analyzer-instructions.md` 中添加对应的检测规则

如需添加新的业务模块文档：

1. 复制 `templates/module-template.md` 到 `modules/` 目录
2. 按业务模块名称命名（如 `user-auth.md`）
3. 填写模块信息

---

## 任务目录使用方法

[`tasks/`](./tasks/) 目录用于存放**任务引导文件**，为每一份具体研发任务提供一份独立的“作战地图 + 进度档案”，支持 Agent 中断后无损恢复。

**快速开始**：

```
创建任务: 在订单页增加一个导出 Excel 的按钮
```

Agent 会自动：
1. 识别任务类型（feature / bugfix / refactor）
2. 从 [`templates/`](./templates/) 目录选取对应模板
3. 在 `tasks/_active/` 下生成 `<YYYYMMDD-slug>.md`
4. 与你对齐需求理解与验收标准
5. 填充实施计划（Step List）后请求你确认
6. 逐步推进，每完成一步勾选 + 追加进度日志

**其他常用指令**：

| 指令 | 说明 |
|------|------|
| `查看进行中的任务` | 列出 `tasks/_active/` 下所有任务 |
| `继续任务` / `继续任务 <task-id>` | 从首个未勾选项恢复执行 |
| `归档任务 <task-id>` | 完成后移入 `_archive/<YYYY-MM>/` |
| `废弃任务 <task-id>` | 标记 ABANDONED 并归档 |

> 📖 详细说明见 [`tasks/tasks-guide.md`](./tasks/tasks-guide.md)，完整 SOP 见 [`AGENTS.md`](../AGENTS.md) 的「📋 任务执行 SOP」章节。
