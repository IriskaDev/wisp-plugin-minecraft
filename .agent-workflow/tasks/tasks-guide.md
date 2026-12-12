# 任务目录（Tasks）

本目录存放研发任务引导文件（每个任务一份独立 Markdown），用于对齐计划、记录决策与中断恢复。完整执行规约与硬性约束见 [`AGENTS.md`](../../AGENTS.md)。

## 目录结构

```text
tasks/
├── tasks-guide.md     # 本文件
├── _active/           # 进行中的任务（PLANNING / IN_PROGRESS / BLOCKED）
└── _archive/          # 已完成 / 已废弃的任务（按 YYYY-MM 分子目录）
```

## 命名与模板

- **文件命名**：`YYYYMMDD-<kebab-case-slug>.md`（位于 `_active/`）
- **模板目录**：[`templates/`](../templates/)
  - 功能开发：[`task-feature-template.md`](../templates/task-feature-template.md)
  - Bug 修复：[`task-bugfix-template.md`](../templates/task-bugfix-template.md)
  - 重构优化：[`task-refactor-template.md`](../templates/task-refactor-template.md)

## 常用指令

| 指令 | 说明 |
|---|---|
| `创建任务: <描述>` | 识别类型 → 复制模板至 `_active/` → 填充计划并等待确认 |
| `查看进行中的任务` | 动态扫描 `_active/` 并列出全部任务元数据 |
| `继续任务` / `继续任务 <task-id>` | 读元数据、首个未勾选项与近 3 条日志，确认起点后继续 |
| `归档任务 <task-id>` | 验收与 PR 合入后标 `DONE` 并移入 `_archive/<YYYY-MM>/` |
| `废弃任务 <task-id>` | 记录废弃根因、标 `ABANDONED` 并移入 `_archive/<YYYY-MM>/` |

## 头部元数据字段

| 字段 | 说明 |
|---|---|
| `STATUS` | `PLANNING` / `IN_PROGRESS` / `BLOCKED` / `DONE` / `ABANDONED` |
| `TASK_TYPE` | `feature` / `bugfix` / `refactor` |
| `BRANCH` | 分支名（遵循 [`11-branch-commit.md`](../workflows/11-branch-commit.md)） |
| `RELATED_WORKFLOWS` | 关联流程编号（如 `03,04,05,08,11,12`） |
