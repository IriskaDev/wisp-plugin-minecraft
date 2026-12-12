# 工作流分析器指令

> 本文件定义了项目工作流自动分析的完整指令，任何 AI Agent 均可根据此指令执行分析任务。

---

## 概述

本指令用于自动分析项目的开发工作流，扫描项目文件、检测配置，并将分析结果填充到 `.agent-workflow/workflows/` 下的文档模板中，同时更新状态标记。

## 触发方式

当用户发出以下类型的指令时，Agent 应执行本分析流程：

- "分析项目工作流" / "Analyze project workflows"
- "填充工作流文档" / "Fill workflow documentation"
- "分析编译流程" / "Analyze build process"（单模块分析）
- "分析测试流程" / "Analyze testing process"（单模块分析）
- "查看工作流完善度" / "完善 <模块名>"（阶段一完善缺口补充）
- "完成项目工作流分析"（宣告阶段一完成，触发解锁检查）

### 执行模式（重要）

本分析器有两种执行模式，**默认必须使用「预览确认模式」**：

| 模式 | 触发方式 | 行为 |
|------|---------|------|
| **预览确认模式**（默认） | `分析项目工作流` / `分析编译流程` 等不带参数的指令 | 完成阶段一、二后，**必须先向用户输出预览报告并等待确认**，得到 ✅ 后才进入阶段三写入 |
| **一键自动模式** | 指令末尾显式追加 `--auto` 或用户明确说"直接写入 / 跳过确认" | 跳过预览确认，连续执行四个阶段直到结束 |

> ⚠️ **硬性约束**：除非用户显式触发一键模式，否则**严禁**在未经用户确认前执行阶段三的文件写入。

## 分析模式

### 整体分析（默认）

分析所有模块，按序号顺序逐一执行。

### 单模块分析

仅分析用户指定的模块。**单模块分析同样遵循预览确认模式**：检测完成后先向用户输出该模块的预览报告（检测发现摘要 + 将写入内容概要 + 待手动补充项），等待用户确认后再写入文件。`--auto` 参数同样适用于单模块分析以跳过确认。

## 模块映射表

| 模块名称 | ID | 文件 |
|---|---|---|
| 项目说明 | project-overview | 01-project-overview.md |
| 规则限制 | rules-constraints | 02-rules-constraints.md |
| 开发流程 | development-workflow | 03-development-workflow.md |
| 编译流程 | build-process | 04-build-process.md |
| 测试流程 | testing-process | 05-testing-process.md |
| 发布流程 | release-process | 06-release-process.md |
| Bug排查修复 | bug-fixing | 07-bug-fixing.md |
| 代码Review | code-review | 08-code-review.md |
| 模块分析 | module-analysis | 09-module-analysis.md |
| 代码优化 | code-optimization | 10-code-optimization.md |
| 分支提交 | branch-commit | 11-branch-commit.md |
| PR提交 | pull-request | 12-pull-request.md |
| CI/CD流程 | ci-cd-pipeline | 13-ci-cd-pipeline.md |

---

## 阶段一生命周期管理

> 本节定义阶段一（项目工作流分析）的完善缺口交互机制、完善度评分与解锁逻辑。

### 完善度评分计算

每次分析完成后，Agent 自动按以下规则计算阶段一完善度得分：

| 类别 | 模块 | 满分 | 计分规则 |
|:----:|------|:---:|--------|
| **核心模块** | 01 项目说明 | 20 | 🟢 DONE=20 / 🟡 PARTIAL=10 / 🔴 TODO=0 |
| | 02 规则限制 | 20 | 同上 |
| | 03 开发流程 | 20 | 同上 |
| | 11 分支提交 | 20 | 同上 |
| **扩展模块** | 04 编译流程 | 4 | 同上（满分 4 分） |
| | 05 测试流程 | 4 | 同上 |
| | 07 Bug排查修复 | 4 | 同上 |
| | 08 代码Review | 4 | 同上 |
| | 12 PR提交 | 4 | 同上 |
| **合计** | | **100** | |

**评分后必须输出完善度报告**（格式参考 `AGENTS.md` 的「完善度评分示例」）。

### 完善缺口交互流程

当用户输入 `查看工作流完善度` 或分析完成后，Agent 必须：

1. **扫描所有 workflow 文件**，读取每个文件的 `STATUS` 元数据
2. **计算当前得分**，输出完善度报告
3. **输出缺口清单**：列出所有 🔴 TODO 和 🟡 PARTIAL 模块，并附带结构化追问：

```
## 📋 阶段一完善缺口清单

以下模块需要补充信息：

🔴 **11 分支提交**（0/20 分）
  → 未检测到分支命名规范配置。请问：
    - 项目使用什么分支模型？（Git Flow / Trunk-based / 自定义）
    - 分支命名有什么规范？（如 feature/xxx、fix/xxx）
    - Commit 消息有格式要求吗？（如 Conventional Commits）
  → 可输入 `完善 分支提交` 开始补充，或直接回答上述问题。

🟡 **03 开发流程**（10/20 分）
  → 已检测到启动命令，但缺少环境变量说明。请问：
    - 项目有哪些必要的环境变量？（.env.example 中未找到）
    - 本地开发有特殊的前置步骤吗？
  → 可输入 `完善 开发流程` 开始补充。
```

4. **支持单模块补充**：用户输入 `完善 <模块名>` 时，Agent 执行以下步骤：
   1. 针对该模块发起专项追问，收集用户补充的信息
   2. 整理收集到的信息，向用户展示**将要写入的内容摘要**，并询问确认：
      ```
      📝 即将更新「XX 模块」，写入以下内容：
      - 分支模型：Git Flow
      - 分支命名规范：feature/xxx、fix/xxx、hotfix/xxx
      - Commit 格式：Conventional Commits（type(scope): desc）
      
      确认写入？（✅ 确认 / ✏️ 修改 / ❌ 取消）
      ```
   3. 用户确认后写入对应 workflow 文件，并重新计算完善度得分
   4. 输出更新结果：文件路径 + 新得分 + 是否还有其他缺口

### 阶段一解锁检查

当用户输入 `完成项目工作流分析` 时，Agent 执行以下检查：

```mermaid
flowchart TD
    A[用户: 完成项目工作流分析] --> B{计算当前得分}
    B --> C{得分 ≥ 80 分?}
    C -->|否| D[输出缺口清单<br/>提示需要继续完善]
    C -->|是| E{4 个核心模块全部 🟢?}
    E -->|否| F[提示哪些核心模块仍为 PARTIAL<br/>建议继续完善]
    E -->|是| G[✅ 解锁阶段三]
    G --> H[更新 AGENTS.md 顶部<br/>LIFECYCLE_PHASE → PHASE_1_COMPLETED]
    H --> I[输出解锁确认报告]
```

**解锁确认报告格式：**

```
🎉 阶段一完成！工作流完善度：XX/100 分

✅ 核心模块全部完成：01 项目说明 / 02 规则限制 / 03 开发流程 / 11 分支提交
📦 扩展模块：已完成 X/5 个

阶段三（开发维护任务）已解锁！
现在可以使用 `创建任务: <描述>` 开始研发任务。
```

### 阶段三前置检查

当用户输入 `创建任务: <描述>` 时，Agent 必须先检查 `AGENTS.md` 顶部的 `LIFECYCLE_PHASE`：

- `PHASE_1_COMPLETED` 或 `PHASE_3_OPERATIONAL` → ✅ 正常创建任务
- `PHASE_1_INITIALIZING` → ⚠️ 软阻断，输出以下提示：

```
⚠️ 阶段一尚未完成（当前完善度：XX/100 分）

建议先完善项目工作流分析，以确保任务执行更准确。

你可以：
  1. 输入 `查看工作流完善度` 查看缺口并继续完善
  2. 输入 `创建任务: <描述> --force` 强制跳过检查直接创建（不推荐）

> 💡 阶段一完成后，Agent 能更准确地引用项目规范（分支命名、代码规范、测试要求等）来执行任务。
```

---

## 分析流程

```mermaid
flowchart TD
    S[用户触发分析] --> P1[阶段一: 项目侦察]
    P1 --> P2[阶段二: 模块检测]
    P2 --> CHK{执行模式?}
    CHK -->|默认: 预览确认模式| PRE[阶段 2.5: 输出预览报告]
    PRE --> WAIT{等待用户回复}
    WAIT -->|✅ 确认| P3
    WAIT -->|✏️ 修改范围/规则| P2
    WAIT -->|❌ 取消| END[终止: 不写任何文件]
    CHK -->|--auto 一键模式| P3[阶段三: 内容填充]
    P3 --> P4[阶段四: 状态更新]
    P4 --> RPT[输出最终摘要]
```

### 阶段一：项目侦察

在分析各模块之前，先执行全局扫描以建立上下文：

1. **读取项目根目录**，了解整体结构
2. **识别项目类型**，检查关键指示文件：
   - `package.json` → Node.js/前端项目
   - `go.mod` → Go 项目
   - `Cargo.toml` → Rust 项目
   - `pom.xml` / `build.gradle` → Java 项目
   - `requirements.txt` / `pyproject.toml` / `Pipfile` → Python 项目
   - `CMakeLists.txt` / `Makefile` → C/C++ 项目
   - `*.sln` / `*.csproj` → .NET 项目
   - `mix.exs` → Elixir 项目
   - `pubspec.yaml` → Dart/Flutter 项目
   - `Gemfile` → Ruby 项目
3. **记录技术栈**，供后续各模块分析使用

### 阶段二：模块检测

对每个模块（或用户指定的单个模块）执行检测：

1. **读取工作流文件**（`.agent-workflow/workflows/` 下对应文件）
2. **提取 DETECTION_HINTS**（文件底部的 HTML 注释块），其中包含需要检查的文件、目录和模式
3. **执行检测规则**，搜索 DETECTION_HINTS 中列出的文件和目录
4. **收集发现**，对每个检测到的项目读取内容并提取相关信息

### 阶段 2.5：预览确认（默认模式必须执行）

> 仅当用户使用 `--auto` 一键模式时可跳过本阶段。

阶段二完成后、阶段三写入文件**之前**，Agent 必须向用户输出**预览报告**并显式等待用户回复：

**预览报告必须包含：**

1. **影响范围清单**：本次将被修改的文件路径完整列表（含 `.agent-workflow/workflows/*.md` 与 `AGENTS.md`）
2. **每个模块的写入摘要**：表格形式列出 `模块名 | 状态预判 (DONE/PARTIAL) | 关键检测发现 (≤3 行) | 是否有未检测项`
3. **风险提示**：占位内容（含 "⚠️ 待实现"）将被实际事实覆盖；已被人工编辑的部分会被保留
4. **询问用户决策**：明确给出三个选项：
   - ✅ **确认写入**：进入阶段三
   - ✏️ **修改范围**：用户可指定排除模块、追加规则、限定语言等，Agent 据此重做阶段二
   - ❌ **取消**：终止流程，不写任何文件

**示例预览报告格式：**

```
## 📝 工作流分析预览（待确认）

以下文件将被修改（共 N 个）：
- AGENTS.md（状态总览表）
- .agent-workflow/workflows/01-project-overview.md
- .agent-workflow/workflows/04-build-process.md
- ...

| 模块 | 状态预判 | 关键检测发现 | 待手动补充 |
|------|---------|-------------|-----------|
| 项目说明 | 🟢 DONE | Node.js + React 18 + TypeScript | - |
| 编译流程 | 🟡 PARTIAL | webpack + npm run build | 跨平台构建命令 |
| ... | ... | ... | ... |

请回复：✅ 确认写入 / ✏️ 修改范围（说明如何修改） / ❌ 取消
```

**用户未明确确认前，绝不执行阶段三。** 若用户回复模糊（如 "嗯" / "好"），需再次明确确认；若回复 "修改" 但未给出具体修改项，需追问澄清。

### 阶段三：内容填充

> 仅在用户已确认或使用 `--auto` 模式时执行。

对每个已分析的模块：

1. **替换内容占位块** — 找到 `<!-- CONTENT_START: xxx -->` ... `<!-- CONTENT_END: xxx -->` 块，将占位内容替换为实际发现
2. **保留结构** — 保持所有章节标题、表头和结构元素不变
3. **仅使用事实信息** — 只填写实际检测到的内容；未检测到的部分替换为 "未检测到相关配置，建议手动补充"
4. **格式一致** — 使用与模板相同的 Markdown 格式（表格、代码块、列表）

### 阶段四：状态更新

内容填充完成后：

1. **更新模块文件元数据**：
   - `<!-- STATUS: TODO -->` → `<!-- STATUS: DONE -->`（全部填充）或 `<!-- STATUS: PARTIAL -->`（部分填充）
   - 设置 `<!-- LAST_ANALYZED: YYYY-MM-DD -->` 为当前日期
2. **更新 AGENTS.md 工作流程状态总览表**：
   - 状态列从 "🔴 待实现" 改为 "🟢 已完成" 或 "🟡 部分完成"
   - 更新 "最后更新" 列为当前日期（对应各 workflow 文件的 `LAST_ANALYZED` 字段）
3. **更新 AGENTS.md「🔰 当前阶段状态」面板**：
   - 重新计算完善度得分（按 lifecycle.md 评分规则）
   - 更新「完善度得分」行为最新分值（如 `54 / 100 分`）
   - 更新「上次分析时间」行为当前日期
   - 若得分已 ≥ 80 分且 4 个核心模块全部 🟢，将「阶段三解锁」行更新为 `🟢 已解锁（可使用 完成项目工作流分析 宣告完成）`

---

## 各模块检测规则

### 01 - 项目说明 (project-overview)

**主要检测目标：**
- README.md — 提取项目名称、描述、架构信息
- package.json / go.mod / Cargo.toml / pom.xml / pyproject.toml — 提取名称、版本、描述、依赖
- .nvmrc / .python-version / .tool-versions — 提取运行时版本要求
- tsconfig.json / webpack.config.* / vite.config.* — 识别前端工具链
- Dockerfile / docker-compose.yml — 识别容器化方案
- 顶层目录结构 — 梳理模块组织
- CODEOWNERS — 提取模块负责人（用于 main_developers）
- git log (--format='%ae %an') — 统计每位作者的提交数，识别主要贡献者

**提取信息：** 项目名称、描述、技术栈、框架版本、核心依赖、目录结构概览
**主要开发者：** 合并 git log 的高频提交者和 CODEOWNERS 条目；填充"主要开发者"表格（姓名、负责模块、角色备注）。此列表可用于 PR 流程中自动推荐审阅者。

### 02 - 规则限制 (rules-constraints)

**主要检测目标：**
- .eslintrc* / eslint.config.* — JavaScript/TypeScript 代码检查规则
- .prettierrc* / prettier.config.* — 代码格式化规则
- .editorconfig — 编辑器配置
- .clang-format / .clang-tidy — C/C++ 格式化
- pylintrc / .flake8 / pyproject.toml[tool.pylint] — Python 代码检查
- .golangci.yml — Go 代码检查
- rustfmt.toml / clippy.toml — Rust 格式化/检查
- .stylelintrc* — CSS/SCSS 检查
- tsconfig.json (strict 设置) — TypeScript 严格度
- .browserslistrc — 浏览器兼容性目标

**提取信息：** 代码检查配置、格式化规则、严格度级别、自定义规则、忽略模式

### 03 - 开发流程 (development-workflow)

**主要检测目标：**
- Dockerfile / docker-compose.yml / .devcontainer/ — 容器化开发环境
- Makefile (dev/run/serve 目标) — 开发命令
- package.json (scripts.dev, scripts.start, scripts.serve) — NPM 开发脚本
- .env.example / .env.development — 环境变量模板
- .vscode/settings.json / .vscode/extensions.json — IDE 配置
- .vscode/launch.json — 调试配置

**提取信息：** 环境搭建步骤、安装命令、运行命令、开发服务器 URL/端口、环境变量、推荐 IDE 扩展

### 04 - 编译流程 (build-process)

**主要检测目标：**
- Makefile / CMakeLists.txt / meson.build / BUILD.bazel — 原生构建系统
- build.gradle / pom.xml — Java 构建工具
- package.json (scripts.build) / webpack.config.* / vite.config.* — 前端构建工具
- Cargo.toml / build.rs / .cargo/config.toml — Rust + 交叉编译目标
- pyproject.toml (build-system) / setup.py — Python 构建配置
- toolchain.cmake / cross-*.cmake — CMake 交叉编译工具链文件
- build-all.sh / build-cross.sh / build-platforms.sh — 多平台构建脚本
- dist/ / build/ / out/ / target/ / bin/ / release/ — 构建输出目录
- go.mod + GOOS/GOARCH 环境变量模式 — Go 交叉编译

**提取信息：** 增量构建命令、全量构建命令、清理命令、重置构建命令、本地快速构建命令、跨平台构建命令、构建工具名称和版本、输出路径、编译标志

### 05 - 测试流程 (testing-process)

**主要检测目标：**
- test/ / tests/ / __tests__/ / spec/ — 测试目录
- jest.config.* / vitest.config.* / pytest.ini / conftest.py — 测试框架配置
- cypress.config.* / playwright.config.* — E2E 测试配置
- package.json (scripts.test*) / Makefile (test 目标) — 测试命令
- *_test.go / *_test.rs — 测试文件模式
- .coveragerc / .nycrc / .c8rc — 覆盖率配置

**提取信息：** 测试框架、测试命令、测试目录结构、覆盖率阈值、E2E 测试配置

### 06 - 发布流程 (release-process)

**主要检测目标：**
- CHANGELOG.md / RELEASES.md — 变更日志
- VERSION / version.txt / package.json (version) — 版本追踪
- .release-it.json / release.config.js / .changeset/ — 发布自动化
- .github/workflows/ci.yml / .github/workflows/*release* — CI/CD 发布流水线
- Dockerfile / kubernetes/ / helm/ / terraform/ — 部署配置
- .env.production / .env.staging — 环境配置
- vercel.json / netlify.toml / fly.toml — 平台部署配置

**提取信息：** 版本方案、发布命令、部署目标、环境配置、CI/CD 流水线阶段

### 07 - Bug排查修复 (bug-fixing)

**主要检测目标：**
- .vscode/launch.json / .idea/runConfigurations/ — 调试配置
- log4j*.xml / logback.xml / logging.conf — 日志框架配置
- .sentryclirc / sentry.properties — 错误追踪
- 包依赖：winston/pino/sentry-sdk/zap/logrus — 日志库
- logs/ / log/ — 日志目录
- .gdbinit / .lldbinit — 调试器配置

**提取信息：** 日志框架、日志配置、调试设置、错误追踪平台、监控工具

### 08 - 代码Review (code-review)

**主要检测目标：**
- CODEOWNERS — 代码所有权
- .github/PULL_REQUEST_TEMPLATE.md — PR 模板
- .pre-commit-config.yaml / lint-staged 配置 — 提交前检查
- sonar-project.properties — 代码质量平台
- .danger.js / dangerfile.ts — 自动化审查工具
- CI 配置中的 lint/review 任务 — 自动化 CI 检查

**提取信息：** CODEOWNERS 规则、PR/PR 模板内容、自动化检查列表、代码质量工具

### 09 - 模块分析 (module-analysis)

> 此工作流是一个**操作流程**，而非静态展示。触发后，Agent 扫描指定模块并将结果写入 `.agent-workflow/modules/<module-name>.md`。

**触发方式：** 用户要求"分析模块 X"或"分析所有模块"。

#### 第一步：识别工程结构类型

在扫描模块之前，**必须先判断工程结构类型**，不同结构的模块边界划分方式不同：

| 工程结构类型 | 识别依据 | 模块边界划分方式 |
|------------|---------|---------------|
| **Monorepo**（多包） | `lerna.json` / `nx.json` / `turbo.json` / `pnpm-workspace.yaml` / `package.json(workspaces)` / `go.work` / `Cargo.toml(workspace.members)` / `settings.gradle(include)` | 每个子包/子项目 = 一个模块，路径即为模块根目录 |
| **按功能目录划分**（单体应用） | 顶层存在 `src/` 或 `lib/`，其下按功能命名子目录（如 `auth/`、`payment/`、`user/`） | `src/<feature>/` 或 `lib/<feature>/` 下的每个功能目录 = 一个模块 |
| **按层划分**（MVC/分层架构） | 顶层或 `src/` 下存在 `controller/`、`service/`、`dao/`、`repository/`、`model/` 等层级目录 | 跨层的同一业务领域 = 一个模块（如 `user` 模块 = `controller/user` + `service/user` + `dao/user` 的集合） |
| **微服务**（多服务目录） | 顶层存在多个独立服务目录，每个目录下有独立的构建文件（`package.json` / `go.mod` / `pom.xml` 等） | 每个服务目录 = 一个模块 |
| **混合结构**（前后端同仓） | 顶层同时存在前端目录（`frontend/`、`web/`、`client/`）和后端目录（`backend/`、`server/`、`api/`） | 前端整体 / 后端整体各为一个顶层模块，其下再按功能细分子模块 |
| **扁平结构** | 所有源文件直接在根目录或 `src/` 下，无明显子目录划分 | 按文件命名前缀或功能聚类划分，或整体作为单一模块 |

> ⚠️ **同一项目可能混合多种结构**（如 Monorepo 内的某个子包本身是分层架构），需递归识别。

#### 第二步：确定模块文件归属

识别工程结构后，按以下规则确定**哪些文件属于同一个模块**：

**规则 A — Monorepo / 微服务 / 混合结构**：
- 模块根目录下的**所有文件**均归属该模块（含子目录）
- 相关文件列表：列出模块根目录下 2~3 层的关键文件（入口、核心逻辑、配置、测试），不需要穷举所有文件
- 格式：`路径（相对于项目根）— 说明`

**规则 B — 按功能目录划分**：
- `src/<feature>/` 下的所有文件归属该功能模块
- 若存在跨目录的共享文件（如 `src/shared/`、`src/common/`），在「依赖关系」中注明，不计入模块文件列表

**规则 C — 按层划分（分层架构）**：
- 同一业务领域跨多个层的文件**合并为一个模块**
- 相关文件列表需按层分组展示：
  ```
  controller/user.go       — HTTP 入口层
  service/user_service.go  — 业务逻辑层
  dao/user_dao.go          — 数据访问层
  model/user.go            — 数据模型
  ```
- 识别方式：在各层目录下查找同名或同前缀的文件（如 `user_controller`、`user_service`、`user_dao`）

**文件列表粒度规范**：
- ✅ 列出：入口文件、核心逻辑文件、对外接口定义文件、配置文件、测试文件（代表性的）
- ❌ 不列出：自动生成的文件（`*.pb.go`、`*.generated.ts`）、临时文件、与模块功能无关的工具脚本
- 文件数量上限：单模块相关文件列表不超过 **20 条**；超出时按重要性截取，末尾注明 `（共 N 个文件，仅列关键文件）`

#### 第三步：执行模块扫描

确定文件归属后，对每个目标模块执行：
1. 入口文件：index.* / main.* / mod.* / lib.* — 导出接口
2. import/include/require/use 模式 — 上游依赖
3. DB 调用 / HTTP 请求 / MQ 发布订阅 — 外部交互点
4. 已有 README 或文档注释 — 现有描述

#### 第四步：写入与索引更新

1. 将分析结果写入 `.agent-workflow/modules/<module-name>.md`
2. 保留手动编写的内容；仅覆盖自动检测的部分
3. **同步更新 `.agent-workflow/modules/index.md`**：
   - 若模块为新增：在索引表追加一行，填写 `模块ID / 模块名称 / 职责概述 / 状态 / 关键词 / 文件链接`
   - 若模块为更新：同步修改对应行的「职责概述」「关键词」「状态」字段
   - 关键词提取规则：模块英文名 + 核心功能词 + 关联实体名，英文逗号分隔，不超过 8 个
4. 向用户报告摘要（文件路径、发现的接口、依赖、需手动输入的项目）

**主要检测目标：**
- 顶层目录结构（1-2 层深度）
- lerna.json / nx.json / turbo.json / pnpm-workspace.yaml — Monorepo 配置
- package.json (workspaces) / go.work / Cargo.toml (workspace) — 工作区配置
- settings.gradle (include) — Java 多模块配置
- 各层目录（controller/ service/ dao/ repository/ model/）— 分层架构识别
- 入口文件：index.* / main.* / mod.* / lib.* — 模块入口点和导出符号
- Import/include 模式 — 模块依赖分析
- 外部交互模式 (DB/HTTP/MQ) — 数据流分析

**输出目标：** `.agent-workflow/modules/<module-name>.md`（每个模块一个文件）

### 10 - 代码优化 (code-optimization)

**主要检测目标：**
- sonar-project.properties / .codeclimate.yml — 代码质量工具
- webpack-bundle-analyzer / package.json (scripts.analyze) — 包分析
- .size-limit.json — 大小限制
- TODO/FIXME/HACK/XXX 注释 — 技术债务指标
- benchmark/ / bench/ / perf/ — 性能测试
- ESLint 复杂度规则 — 复杂度阈值

**提取信息：** 质量工具、TODO/FIXME 统计、包大小配置、性能基准、复杂度指标

### 11 - 分支提交 (branch-commit)

**主要检测目标：**
- .gitflow — Git Flow 配置
- commitlint.config.* / .commitlintrc* — 提交消息规则
- .czrc / .cz.json / package.json (commitizen) — Commitizen 配置
- .husky/ / .pre-commit-config.yaml / lefthook.yml — Git hooks
- Git 分支列表 — 分支命名模式
- 最近的 git log — 提交消息格式模式

**提取信息：** 分支模型、分支命名规范、提交消息格式、Git hooks 配置

### 12 - PR提交 (pull-request)

**主要检测目标：**
- .github/PULL_REQUEST_TEMPLATE.md — PR 模板
- CI 配置中的 pull_request 触发器 — PR 触发的 CI
- CODEOWNERS — 必要审阅者
- .mergify.yml / .kodiak.toml — 自动合并配置
- 分支保护配置

**提取信息：** PR 模板内容、CI 门禁检查、审批规则、合并策略、自动合并配置

### 13 - CI/CD流程 (ci-cd-pipeline)

**主要检测目标：**
- .github/workflows/ci.yml / .github/workflows/ / Jenkinsfile — CI/CD 配置
- .coding-ci.yml / .travis.yml / .circleci/ — 其他 CI 平台
- docker-compose.yml / kubernetes/ / helm/ — 部署编排
- Makefile (ci/cd 相关目标) — CI/CD 命令

**提取信息：** CI/CD 平台、流水线阶段、触发条件、部署目标、环境变量管理

---

## 安全规则

- **绝不执行项目命令** — 不运行 build、test 或任何其他命令。仅执行静态文件分析（读取文件、搜索模式）。
- **默认须先预览后写入** — 除非用户使用 `--auto` 一键模式，否则必须先输出阶段 2.5 的预览报告并获得确认，未确认前禁止任何文件写入。
- **保留用户内容** — 如果某个部分已被用户手动填写（不包含"待实现"占位符），则不覆盖。
- **仅使用事实** — 只报告实际检测到的内容。不猜测或推断文件中未明确存在的配置。
- **优雅降级** — 如果某模块的检测未发现任何内容，标记为 PARTIAL 并注明哪些部分需要手动输入。

---

## 输出格式

分析完成后，向用户提供摘要报告：

```
## 工作流分析完成

| 模块 | 状态 | 检测到的关键信息 |
|------|------|----------------|
| 项目说明 | ✅ 已完成 | Node.js 项目, React 前端, Express 后端 |
| 编译流程 | ✅ 已完成 | webpack 构建, npm run build |
| 测试流程 | ⚠️ 部分完成 | Jest 单元测试, 未检测到 E2E 测试配置 |
| 规则限制 | ⚠️ 部分完成 | ESLint + Prettier 配置, 命名规范需手动补充 |
| ...  | ... | ... |

已更新 AGENTS.md 工作流程状态总览表和各模块文件。
已更新 AGENTS.md「🔰 当前阶段状态」面板：当前完善度 XX/100 分。

---
📋 **需要补充的模块（PARTIAL / TODO）：**
- 🟡 03 开发流程 — 缺少环境变量说明，可输入 `完善 开发流程` 补充
- 🔴 11 分支提交 — 未检测到分支规范配置，可输入 `完善 分支提交` 补充
- ...（按实际情况列出）

是否现在开始补充？（输入 `完善 <模块名>` 开始，或输入 `跳过` 稍后处理）
```

> ⚠️ **硬性约束**：若存在 PARTIAL 或 TODO 模块，**必须**在摘要末尾列出缺口清单并询问用户是否立即补充，不得省略此步骤。
