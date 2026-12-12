# 🤖 Agent 工作流文档

<!-- WORKFLOW_VERSION: 1.2 -->
<!-- ANALYZER_VERSION: 1.1 -->
<!-- LAST_UPDATED: 2026-12-12 -->
<!-- LIFECYCLE_PHASE: PHASE_3_OPERATIONAL -->
<!-- 注：LIFECYCLE_PHASE 元数据由 Agent 读取以做前置检查；下文「🔰 当前阶段状态」表是同一信息的人类可读视图，二者需保持同步。 -->

> 入口索引文件。流程文档：[workflows/](.agent-workflow/workflows/)，业务模块：[modules/](.agent-workflow/modules/)，研发任务：[tasks/](.agent-workflow/tasks/)，分析器指令：[analyzer-instructions](.agent-workflow/analyzer-instructions.md)，使用指南：[guide](.agent-workflow/guide.md)

---

## 📌 本工程的交付约定（GitHub 工作流）

> 本仓库托管于 GitHub（`https://github.com/IriskaDev/wisp-plugin-minecraft`），默认主干分支为 `main`，使用 GitHub CLI（`gh`）与 GitHub Actions 完成日常协作与检查。

### PR 与评审规则

**当前为个人开源维护模式，创建 PR 后自行核验并通过 GitHub Actions CI 即合入。**

- 使用 `gh pr create --base main` 创建 PR，不强制指定审阅者
- 使用 `gh pr merge --merge --delete-branch` 合入 `main`（保留分支提交历史）
- 合入前本地必须通过：`npm run typecheck && npm run build && npm run check:boundaries && npm run test:offline`
- 代码自查清单与安全边界检查规范见 [`08-code-review.md`](.agent-workflow/workflows/08-code-review.md)

---

## 🚀 快速开始

在任意支持对话的 AI Agent（Claude Code / Cursor / Windsurf / GitHub Copilot / Trae / Augment 等）中输入以下指令即可：

### 📐 阶段一：项目工作流分析（首次使用必须先完成）

| 场景 | 指令示例 |
|------|---------|
| 整体分析（首次推荐，先预览后确认） | `分析项目工作流` |
| 一键自动分析（跳过确认直接写入） | `分析项目工作流 --auto` |
| 单模块分析 | `分析编译流程` / `分析测试流程` / `分析分支提交规范` |
| 重新分析（覆盖自动生成内容） | `重新分析编译流程模块` |
| 查看阶段一完善度评分 | `查看工作流完善度` |
| **宣告阶段一完成**（解锁阶段三） | `完成项目工作流分析` |

### 📦 阶段二：业务模块分析（随时可用，独立进行）

| 场景 | 指令示例 |
|------|---------|
| 分析所有业务模块 | `分析所有业务模块` |
| 分析指定模块 | `分析 user-auth 模块` |
| 完善指定模块 | `完善 user-auth 模块` |

### 🛠️ 阶段三：开发维护任务（需阶段一完成后解锁）

| 场景 | 指令示例 |
|------|---------|
| **创建研发任务**（需求 / Bug / 重构） | `创建任务: 在订单页增加导出 Excel 按钮` |
| **查看 / 继续任务** | `查看进行中的任务` / `继续任务` / `继续任务 <task-id>` |
| **归档任务** | `归档任务 20260526-add-oauth-login` |
| **废弃任务** | `废弃任务 20260526-add-oauth-login` |
| 创建分支 / PR（`gh` CLI） | `git checkout -b feat/add-feature` / `gh pr create --base main` |

> 💡 详细使用方法见 [.agent-workflow/guide.md](.agent-workflow/guide.md)，自动分析机制见 [analyzer-instructions.md](.agent-workflow/analyzer-instructions.md)。
> 
> ⚠️ **默认预览确认机制**：分析指令默认会先输出预览报告并等待你确认，避免误覆盖；只有追加 `--auto` 才会跳过确认直接写入。

---

## 🔄 工作流生命周期

本工作流分为三个阶段，**阶段三依赖阶段一完成后才能解锁**。详细评分规则见 [lifecycle.md](.agent-workflow/lifecycle.md)。

| 阶段 | 名称 | 前置条件 |
|:----:|------|---------|
| **一** | 📐 项目工作流分析 | 无（首次必做） |
| **二** | 📦 业务模块分析 | 无（随时可用） |
| **三** | 🛠️ 开发维护任务 | **阶段一完善度 ≥ 80 分且用户宣告完成** |

---

## 🔰 当前阶段状态

| 项目 | 状态 |
|------|------|
| **当前阶段** | 🟢 阶段三常态运营（PHASE_3_OPERATIONAL） |
| **完善度得分** | 100 / 100 分 |
| **阶段三解锁** | ✅ 已解锁 |
| **上次分析时间** | 2026-12-12 |

> 阶段一已由 Agent 分析填充：13 个 workflow 全部完成（4 个核心 + 9 个扩展）。

---

## 📊 工作流程状态总览

| 序号 | 流程名称 | 状态 | 最后更新 | 文档链接 |
|:---:|---------|:----:|:-------:|---------:|
| 01 | 项目说明 | 🟢 已完成 | 2026-11-24 | [查看](.agent-workflow/workflows/01-project-overview.md) |
| 02 | 规则限制 | 🟢 已完成 | 2026-11-24 | [查看](.agent-workflow/workflows/02-rules-constraints.md) |
| 03 | 开发流程 | 🟢 已完成 | 2026-11-24 | [查看](.agent-workflow/workflows/03-development-workflow.md) |
| 04 | 编译流程 | 🟢 已完成 | 2026-11-24 | [查看](.agent-workflow/workflows/04-build-process.md) |
| 05 | 测试流程 | 🟢 已完成 | 2026-11-24 | [查看](.agent-workflow/workflows/05-testing-process.md) |
| 06 | 发布流程 | 🟢 已完成 | 2026-11-24 | [查看](.agent-workflow/workflows/06-release-process.md) |
| 07 | Bug排查修复 | 🟢 已完成 | 2026-11-24 | [查看](.agent-workflow/workflows/07-bug-fixing.md) |
| 08 | 代码Review | 🟢 已完成 | 2026-11-24 | [查看](.agent-workflow/workflows/08-code-review.md) |
| 09 | 模块分析 | 🟢 已完成 | 2026-11-24 | [查看](.agent-workflow/workflows/09-module-analysis.md) |
| 10 | 代码优化 | 🟢 已完成 | 2026-11-24 | [查看](.agent-workflow/workflows/10-code-optimization.md) |
| 11 | 分支提交 | 🟢 已完成 | 2026-11-24 | [查看](.agent-workflow/workflows/11-branch-commit.md) |
| 12 | PR提交 | 🟢 已完成 | 2026-11-24 | [查看](.agent-workflow/workflows/12-pull-request.md) |
| 13 | CI/CD流程 | 🟢 已完成 | 2026-11-24 | [查看](.agent-workflow/workflows/13-ci-cd-pipeline.md) |

**状态说明**：🔴 待实现（TODO） | 🟡 部分完成（PARTIAL） | 🟢 已完成（DONE）

---

## 🔗 工作流引用关系

13 个流程并非完全独立，部分流程会复用其他流程的 SOP。下图展示主要引用关系：

```mermaid
flowchart LR
    DEV[03 开发流程] -->|Step: 分支| BC[11 分支提交]
    BUG[07 Bug修复] -->|Step: 分支| BC
    DEV --> BUILD[04 编译]
    DEV --> TEST[05 测试]
    DEV --> CR[08 代码Review]
    BUG --> BUILD
    BUG --> TEST
    CR --> PR[12 PR提交]
    BC --> PR
    PR --> CICD[13 CI/CD]
    CICD --> REL[06 发布]
    OPT[10 代码优化] --> CR
    MA[09 模块分析] -.写入.-> MODULES[(modules/)]
```

> 📌 `11-branch-commit` 是分支命名/Commit 规范的**唯一权威来源**，[03 开发流程](.agent-workflow/workflows/03-development-workflow.md) / [07 Bug 修复](.agent-workflow/workflows/07-bug-fixing.md) 均引用它，避免规范散落多处。

---

## 📦 业务模块文档

由 `09-模块分析` 流程触发后自动写入 [`.agent-workflow/modules/`](.agent-workflow/modules/) 目录。

> 💡 模块索引见 [`.agent-workflow/modules/index.md`](.agent-workflow/modules/index.md)（Agent 按需加载入口）。完成模块分析后，Agent 会自动更新索引表并在 `modules/` 下创建对应 `<module-name>.md`。
>
> ⚠️ **Agent 硬性约束**：每次完成模块分析或更新模块内容后，**必须**同步更新 `modules/index.md` 的索引表（新增行 / 更新职责概述、关键词、状态），**禁止**在未更新索引的情况下结束模块分析任务。

---

## 📋 进行中的任务

任务文件存放于 [`.agent-workflow/tasks/_active/`](.agent-workflow/tasks/_active/)，**每份一个独立 Markdown，是该任务的唯一真相源**。

> 🔄 **动态视图（无静态表格）**：本节不再维护静态汇总表，以避免多人并发修改 `AGENTS.md` 时产生 Git 合并冲突。要查看当前进行中的任务，请输入：
>
> - `查看进行中的任务` —— Agent 会**实时扫描** `_active/` 目录，读取每个任务文件头部元数据（`TASK_ID` / `TASK_TYPE` / `STATUS` / `BRANCH` / `OWNER` / `CREATED` / `LAST_UPDATED`）后渲染表格。
> - `继续任务` / `继续任务 <task-id>` —— 直接定位到具体任务并恢复执行（详见「Step 3 · 中断恢复」）。
>
> 📌 **新增 / 归档任务时**：只需新建或移动 `_active/<task-id>.md` 文件，**无需**修改本文件。这样可让任务并发操作天然无冲突（不同任务 = 不同文件）。

**状态说明**：🟡 PLANNING（计划中） | 🟢 IN_PROGRESS（进行中） | 🔴 BLOCKED（阻塞） | ✅ DONE（完成） | ⚫ ABANDONED（废弃）

**Agent 扫描渲染规范**（响应 `查看进行中的任务` 时遵循）：

| 列 | 来源字段 | 说明 |
|----|---------|------|
| 任务 ID | 文件名（去 `.md`）或元数据 `TASK_ID` | 形如 `YYYYMMDD-slug` |
| 类型 | 元数据 `TASK_TYPE` | feature / bugfix / refactor |
| 状态 | 元数据 `STATUS` | 配合上方 emoji 渲染 |
| 分支 | 元数据 `BRANCH` | 可为空 |
| 负责人 | 元数据 `OWNER` | 可为空 |
| 创建时间 | 元数据 `CREATED` | - |
| 最后更新 | 元数据 `LAST_UPDATED` | 默认按此列倒序 |
| 文件链接 | 相对路径 | `[查看](.agent-workflow/tasks/_active/<id>.md)` |

若 `_active/` 目录为空（仅含 `.gitkeep`），输出：`当前无进行中的任务，可通过"创建任务: <描述>"创建。`

> 💡 任务机制详细说明参考 [`.agent-workflow/tasks/tasks-guide.md`](.agent-workflow/tasks/tasks-guide.md)；任务文件样例参考 [`.agent-workflow/tasks/_example.md`](.agent-workflow/tasks/_example.md)。

---

## 📋 任务执行 SOP

> 本节是 Agent 接到任何研发任务（需求 / Bug / 重构）后的**标准作业流程**，Agent 必须遵循。

```mermaid
flowchart TD
    A[接到任务] --> Z{Step 0<br/>阶段三前置检查<br/>LIFECYCLE_PHASE?}
    Z -->|PHASE_1_INITIALIZING| ZB[软阻断：提示完善阶段一<br/>--force 可跳过]
    ZB -.用户 --force.-> B
    Z -->|PHASE_1_COMPLETED 或<br/>PHASE_3_OPERATIONAL| B{识别任务类型}
    B -->|功能/需求| F[task-feature-template]
    B -->|Bug 修复| G[task-bugfix-template]
    B -->|重构/优化| H[task-refactor-template]
    F --> I[复制模板→tasks/_active/<id>.md]
    G --> I
    H --> I
    I --> J[填写需求理解+影响范围+Step List<br/>STATUS=PLANNING]
    J --> K{与用户确认计划<br/>STATUS=PLANNING}
    K -->|修改| J
    K -->|确认| L[STATUS=IN_PROGRESS 逐步执行]
    L --> M[每完一步: 勾选+记日志]
    M --> BLK{遇阻塞?}
    BLK -->|是| BL[STATUS=BLOCKED<br/>记录原因与应对]
    BL -.阻塞解除.-> L
    BL -.不可推进.-> ABD[STATUS=ABANDONED<br/>归档]
    BLK -->|否| N{全部完成?}
    N -->|否| L
    N -->|是| PR{PR 已合入<br/>目标分支?}
    PR -->|否| L
    PR -->|是| O[STATUS=DONE<br/>验收+归档_archive]
    A2[会话重启<br/>/继续任务] --> SCAN[扫 _active/<br/>读取 IN_PROGRESS / BLOCKED]
    SCAN -->|IN_PROGRESS| L
    SCAN -->|BLOCKED| BL
```

### Step 0 · 阶段三前置检查（创建任务前必须执行）

当用户输入 `创建任务: <描述>` 或在对话中提出需求时，Agent **必须先**读取本文件顶部的 `LIFECYCLE_PHASE` 元数据：

| `LIFECYCLE_PHASE` 值 | 处理方式 |
|---------------------|---------|
| `PHASE_1_COMPLETED` 或 `PHASE_3_OPERATIONAL` | ✅ 正常进入 Step 1 |
| `PHASE_1_INITIALIZING` | ⚠️ 软阻断：输出提示要求用户先完善阶段一；允许用户追加 `--force` 强制跳过 |

**软阻断提示模板**：

```
⚠️ 阶段一尚未完成（当前完善度：XX/100 分）

建议先完善项目工作流分析，以确保任务执行更准确。

你可以：
  1. 输入 `查看工作流完善度` 查看缺口并继续完善
  2. 输入 `创建任务: <描述> --force` 强制跳过检查直接创建（不推荐）
```

> 💡 阶段一完成后，Agent 能更准确地引用项目规范（分支命名、代码规范、测试要求等）来执行任务。

### Step 1 · 接到任务（Intake）

Step 0 通过后，按以下顺序处理：

1. **识别任务类型**：feature（新功能）/ bugfix（修复问题）/ refactor（重构优化）
2. **与用户对齐**：需求背景、核心交付物、不做范围、验收标准（**未确认不能进下一步**）
3. **生成任务文件**：
   - 从 [`templates/task-{type}-template.md`](.agent-workflow/templates/) 复制
   - 路径：`.agent-workflow/tasks/_active/<YYYYMMDD-slug>.md`
   - 填写元数据头（`TASK_ID` / `OWNER` / `BRANCH` / `RELATED_WORKFLOWS` 等）
4. **填充 3 个必填区块**：需求理解、影响范围、实施计划（Step List）
5. **登记任务**：仅创建 `_active/<id>.md` 文件即可，**无需**修改 `AGENTS.md`（任务列表由 `查看进行中的任务` 实时扫描生成，避免并发冲突）
6. **向用户呈现完整计划，等待确认**（STATUS 仍为 `PLANNING`）

> 💡 填写「需求理解」「影响范围」前，可先扫 [`modules/index.md`](.agent-workflow/modules/index.md) 关键词列，匹配到的模块文档能提供已沉淀的接口与数据流上下文。若无相关模块，跳过即可。

### Step 2 · 执行任务（Execute）

用户确认后：

1. 把 `STATUS` 改为 `IN_PROGRESS`，更新 `LAST_UPDATED`
2. 严格按 Step List 顺序执行，**每完成一步必须**：
   - 勾选 checkbox（`[ ]` → `[x]`）
   - 在「进度日志」追加一条 `` `YYYY-MM-DD HH:MM` 描述`` 记录
   - 更新元数据 `LAST_UPDATED`
3. **遇到 A/B 决策**：在「关键决策记录」表格补一行，注明选项 / 选择 / 原因
4. **遇到阻塞**：把 `STATUS` 改为 `BLOCKED`，在「风险与阻塞」追加一行，「状态」列填 `跟进中`，并写明原因与应对方案
5. **阻塞解除后恢复**：一旦阻塞被解除（如依赖服务恢复、上游返回信息、决策明确），必须：
   - 将 `STATUS` 改回 `IN_PROGRESS`，更新 `LAST_UPDATED`
   - 在「风险与阻塞」表格将对应行的「状态」从 `跟进中` 改为 `已解除`（保留记录供后查，不删除）
   - 在「进度日志」追加一条：`` `YYYY-MM-DD HH:MM` 阻塞解除，恢复执行 Step X.X``

> 💡 「状态」列标准词汇表：`跟进中`（阻塞中，待解除）/ `已解除`（阻塞已解除，记录留档）。Step 3.3 的“未解除项”识别即依赖此约定。
6. **跳转专项流程时参考 `RELATED_WORKFLOWS`**：例如提交阶段跳到 [11-branch-commit](.agent-workflow/workflows/11-branch-commit.md)

### Step 3 · 中断恢复（Resume）

Resume 有三种触发方式，任一命中时 Agent **必须**按下列步骤执行：

| 触发方式 | 说明 |
|---------|------|
| **被动扫描** | 会话启动时（新会话 / 崩溃后）自动扫描 `tasks/_active/` |
| **主动指令** | 用户输入 `继续任务` / `继续任务 <task-id>` |
| **自然语言** | 用户口头表达“接着上次的任务继续” / “那个任务进度怎么样了”等 |

**恢复步骤**：

1. 扫描 [`tasks/_active/`](.agent-workflow/tasks/_active/)，找出 `STATUS = IN_PROGRESS` 或 `BLOCKED` 的任务（多个任务时请用户选择，或依据 `<task-id>` 参数定位）
2. 读元数据 → 读 Step List 找**首个未勾选项** → 读**最近 3 条进度日志**重建上下文
3. 若状态为 `BLOCKED`：先读「风险与阻塞」表格中**「状态」列为 `跟进中` 的行**（即未解除项），向用户确认是否已解除；若用户确认已解除，**必须执行 Step 2 第 5 项的全部动作**（改回 `IN_PROGRESS`、把对应行「状态」改为 `已解除`、追加进度日志），再进入下一步
4. 向用户确认：“我将从 Step X.X 继续”，得到认可后再动手

### Step 4 · 任务完成（Finalize）

任务归档前必须同时满足以下所有条件：

1. 全部 Step 勾选 + 「验收清单」全过
2. **PR 已合入目标分支**（验收清单中的“PR 已合入目标分支”必须为勾选状态）——未合入不能进入本步，如仅创建 PR 但未合入，任务应保持 `IN_PROGRESS`
3. 把 `STATUS` 改为 `DONE`，更新 `LAST_UPDATED`
4. 把任务文件从 `_active/` 移入 `_archive/<YYYY-MM>/`（移动文件即等于从"进行中"列表中下线，**无需**修改 `AGENTS.md`）

> 💡 若本次变更涉及业务模块（接口/数据流/已知坑点），归档前建议把关键沉淀回写到 [`modules/<name>.md`](.agent-workflow/modules/)，并同步 [`modules/index.md`](.agent-workflow/modules/index.md) 的「职责概述」「关键词」。

### Step 5 · 任务废弃（Abandon）

任何原因放弃任务时：

1. 把 `STATUS` 改为 `ABANDONED`，更新 `LAST_UPDATED`
2. 在「进度日志」追加一条废弃原因记录（**写明放弃的根因**：需求取消 / 方案不可行 / 优先级降低 / 已被其他方案覆盖等）
3. 把任务文件从 `_active/` 移入 `_archive/<YYYY-MM>/`（移动文件即等于从"进行中"列表中下线，**无需**修改 `AGENTS.md`）

> 💡 若调研中已发现可复用结论（如某方案不可行的具体原因、某依赖的限制），归档前建议把这些反向经验沉淀到 [`modules/<name>.md`](.agent-workflow/modules/) 的「备注」或「已知坑点」，避免后人重蹈覆辙。

### ⚠️ 硬性约束（反向禁令）

以下行为在任何情况下都被禁止，违反即为流程错误：

- ❌ 跳过 Step 0 检查（除非用户明示 `--force`）
- ❌ 在用户确认计划前把 `STATUS` 改为 `IN_PROGRESS`
- ❌ 批量补记进度日志或回写历史日志（日志只追加，不修改、不删除）
- ❌ 从 `BLOCKED` 直接跳到 `DONE`（必须先回 `IN_PROGRESS` 或走 `ABANDONED`）
- ❌ 在 PR 未合入目标分支时把 `STATUS` 改为 `DONE`
- ❌ 任务完成 / 废弃后仍把文件留在 `_active/`

---

## 📁 目录结构

```
.agent-workflow/
├── workflows/                  # 13 个标准化工作流程文件
├── modules/                    # 项目业务模块说明（按需创建）
│   ├── index.md                # ★ 模块总索引（Agent 必读入口，按需加载）
├── tasks/                      # 研发任务实例（一次一份） ★
│   ├── _active/                # 进行中的任务
│   ├── _archive/               # 已完成 / 已废弃任务（按月归档）
│   └── _example.md            # 任务文件样例
├── templates/                  # 模板骨架（workflow / module / task-feature / task-bugfix / task-refactor）
├── analyzer-instructions.md    # 分析器指令（Agent 自动分析时参考）
├── CHANGELOG.md                # 模板版本变更记录
└── guide.md                    # 使用指南（快速开始、自定义扩展等）
```

---

## 🔖 版本兼容性

- `WORKFLOW_VERSION`：模板整体版本，标识 `AGENTS.md` + 目录骨架的契约版本。
- `ANALYZER_VERSION`：每个 workflow 文件头中的版本，需与本文件一致才能保证自动分析行为可预期。
- `LAST_UPDATED`：本入口索引文件的人工维护时间。
- `LAST_ANALYZED`：各 workflow 文件由 Agent 自动分析后写入的时间戳，与 `LAST_UPDATED` 含义不同。

> 当本文件 `WORKFLOW_VERSION` 与 workflows 文件中的 `ANALYZER_VERSION` 不一致时，建议先查看 [.agent-workflow/CHANGELOG.md](.agent-workflow/CHANGELOG.md) 进行升级。
