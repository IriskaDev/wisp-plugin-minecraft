<!-- MODULE: pull-request -->
<!-- STATUS: DONE -->
<!-- LAST_ANALYZED: 2026-12-12 17:00 -->
<!-- ANALYZER_VERSION: 1.0 -->

# PR 提交（GitHub Pull Request）

> Pull Request 创建流程、描述模板、CI 检查与合入规则。

---

## 本仓的 PR 规则

<!-- CONTENT_START: mr_policy -->

**托管平台**：GitHub（`https://github.com/IriskaDev/wisp-plugin-minecraft`），默认主干分支为 `main`，使用 `gh` CLI 操作。

**当前为个人开源维护模式：创建 PR 后待 GitHub Actions CI 通过即可合入，不强制指定审阅者。**

依据 `AGENTS.md`：

> - 使用 `gh pr create --base main` 创建 PR，不强制指定审阅者
> - 使用 `gh pr merge --merge --delete-branch` 合入 `main`（保留分支历史）
> - 合入前本地必须通过：`npm run typecheck && npm run build && npm run check:boundaries && npm run test:offline`

### 分支与合入规范

- 默认使用 Merge Commit（`--merge`），保留特性分支历史，便于按 commit 追溯改动。

<!-- CONTENT_END: mr_policy -->

---

## 创建 PR 前

<!-- CONTENT_START: before_mr -->

### 必跑清单

```bash
npm run typecheck
npm run build
npm run check:boundaries
npm run test:offline
```

### 检查清单

| # | 检查 |
|---|---|
| 1 | 分支已推送（`git push -u origin <branch>`） |
| 2 | 分支基于最新 `main`（必要时 `git rebase origin/main`） |
| 3 | 工作区无未提交的临时产物 |
| 4 | Commit message 符合 [`11-branch-commit.md`](11-branch-commit.md) 规范 |
| 5 | `src/primitives/` 与 `src/cerebellum/` 零 `as never` |
| 6 | 对应模块文档（`docs/` / `.agent-workflow/modules/`）已同步 |

### 基于最新 main

```bash
git fetch origin
git rebase origin/main
# 如有冲突，解决后
git push --force-with-lease
```

<!-- CONTENT_END: before_mr -->

---

## PR 描述模板（与 `.github/PULL_REQUEST_TEMPLATE.md` 一致）

<!-- CONTENT_START: mr_template -->

```markdown
## 改了什么

- 具体改动 1（文件 / 模块 / 函数级）
- 具体改动 2

## 为什么这么改

背景与动机。有 A/B 取舍时说明选了哪个、为什么。

## 怎么验证的

- [ ] `npm run typecheck` 通过
- [ ] `npm run build` 通过
- [ ] `npm run check:boundaries` 6 项全过
- [ ] `npm run test:offline` 全量通过
- [ ] 实服联调（如适用）：

## 影响面

- 是否影响 `@wisp/plugin-api` / `@wisp/play-api` 兼容版本：
- 是否修改 `src/builtin-behaviors/` 或沙箱安全策略：
- 是否存在破坏性变更：

## 关联

- Issue：Closes #
- 任务单：`.agent-workflow/tasks/_active/<id>.md`
- 相关文档：
```

<!-- CONTENT_END: mr_template -->

---

## 创建、等待 CI 与合入

<!-- CONTENT_START: create_merge -->

```bash
git push -u origin feat/my-mc-change
gh pr create --base main --title "feat: 简短标题" --body-file /path/to/pr-body.md

# 等待 GitHub Actions CI
gh pr checks --watch

# 合入并清理远端分支
gh pr merge --merge --delete-branch
```

### 合入后本地清理

```bash
git checkout main
git pull
git branch -d feat/my-mc-change
```

---

## 任务单收尾

如果本次 PR 对应任务单（`.agent-workflow/tasks/_active/<id>.md`）：

1. 把 `STATUS` 改为 `DONE`
2. 更新 `LAST_UPDATED`
3. 勾选验收清单里的「PR 已合入目标分支」
4. 把任务文件移到 `.agent-workflow/tasks/_archive/<YYYY-MM>/`

**未合入不能标 DONE。**

<!-- CONTENT_END: create_merge -->

---

<!-- DETECTION_HINTS:
  探测规则：
  - 检查文件: AGENTS.md 的「GitHub 工作流」约定
  - 检查文件: .github/PULL_REQUEST_TEMPLATE.md 与 .github/workflows/ci.yml
  - 提取: PR 规则、gh CLI 命令、边界门禁、合入方式
-->
