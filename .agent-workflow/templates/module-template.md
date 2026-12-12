<!-- MODULE: {module-id} -->
<!-- STATUS: TODO -->
<!-- LAST_ANALYZED: -->
<!-- ANALYZER_VERSION: 1.0 -->

# {模块标题}

> {模块简要描述}

---

## 功能概述

<!-- CONTENT_START: overview -->
> ⚠️ **待实现** - 此部分将由 Agent 自动分析填充，或由开发者手动补充。

简要描述该模块的职责和核心功能。
<!-- CONTENT_END: overview -->

---

## 数据流向

<!-- CONTENT_START: data_flow -->
> ⚠️ **待实现** - 此部分将由 Agent 自动分析填充，或由开发者手动补充。

描述数据在模块内/模块间的流转过程（可附流程图）。
<!-- CONTENT_END: data_flow -->

---

## 核心接口

<!-- CONTENT_START: core_interfaces -->
> ⚠️ **待实现** - 此部分将由 Agent 自动分析填充，或由开发者手动补充。

列出对外暴露的主要接口/API。
<!-- CONTENT_END: core_interfaces -->

---

## 依赖关系

<!-- CONTENT_START: dependencies -->
> ⚠️ **待实现** - 此部分将由 Agent 自动分析填充，或由开发者手动补充。

- 依赖的上游模块/服务
- 被哪些下游模块/服务依赖
<!-- CONTENT_END: dependencies -->

---

## 关键数据结构

<!-- CONTENT_START: data_structures -->
> ⚠️ **待实现** - 此部分将由 Agent 自动分析填充，或由开发者手动补充。

描述模块的核心数据模型。
<!-- CONTENT_END: data_structures -->

---

## 注意事项

<!-- CONTENT_START: caution -->
> ⚠️ **待实现** - 此部分将由 Agent 自动分析填充，或由开发者手动补充。

开发或修改该模块时需要注意的事项。
<!-- CONTENT_END: caution -->

---

## 相关文件

<!-- CONTENT_START: related_files -->
> ⚠️ **待实现** - Agent 分析时将根据工程结构类型自动填充。

**填写规范**：
- 格式：`` `路径（相对于项目根）` — 说明 ``
- 按层/按职责分组展示（如分层架构按层分组，Monorepo 按子目录分组）
- 数量上限：不超过 20 条；超出时按重要性截取，末尾注明 `（共 N 个文件，仅列关键文件）`
- ✅ 列出：入口文件、核心逻辑文件、对外接口定义文件、配置文件、代表性测试文件
- ❌ 不列出：自动生成文件（`*.pb.go`、`*.generated.ts`）、临时文件、与模块功能无关的工具脚本

**示例（按功能目录）**：
```
src/auth/index.ts          — 模块入口，导出公共接口
src/auth/auth.service.ts   — 核心业务逻辑
src/auth/auth.controller.ts — HTTP 路由层
src/auth/auth.dto.ts       — 请求/响应数据结构
src/auth/auth.spec.ts      — 单元测试
```

**示例（分层架构）**：
```
controller/user.go         — HTTP 入口层
service/user_service.go    — 业务逻辑层
dao/user_dao.go            — 数据访问层
model/user.go              — 数据模型
```
<!-- CONTENT_END: related_files -->

---

## 备注

<!-- CONTENT_START: notes -->
<!-- CONTENT_END: notes -->

---

<!-- DETECTION_HINTS:
  以下是 Agent 分析时的探测提示（不会在渲染中显示）：
  - 需要检查的文件/目录: {待填写}
  - 需要检查的配置项: {待填写}
  - 关键字/模式匹配: {待填写}
-->
