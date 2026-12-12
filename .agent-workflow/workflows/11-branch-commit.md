<!-- MODULE: branch-commit -->
<!-- STATUS: DONE -->
<!-- LAST_ANALYZED: 2026-11-24 19:30 -->
<!-- ANALYZER_VERSION: 1.0 -->

# 分支提交

> 分支命名规范、Commit message 规范、提交前检查。

> 📌 **本文件是分支命名与 Commit 规范的唯一权威来源**，其余流程均引用本文件。

---

## 分支命名

<!-- CONTENT_START: branch_naming -->

### 格式

```
<type>/<slug>
```

| type | 用途 | 例 |
|---|---|---|
| `feat/` | 新功能 | `feat/mc-plugin`、`feat/reflex-engine` |
| `fix/` | 缺陷修复 | `fix/dig-cancel` |
| `docs/` | 纯文档 | `docs/readme-v5` |
| `refactor/` | 重构 | `refactor/sdk-split` |
| `chore/` | 构建/依赖 | `chore/bump-mineflayer` |

**slug 规则**：小写英文 kebab-case，简短描述做什么，全名不超过 50 字符。

### 从哪切

```bash
git checkout main
git pull
git checkout -b feat/mc-plugin
```

### 本仓分支实况

目前只有 `main`，历史提交：

```
cf47231 chore: 补 LICENSE，建开发任务单
0666705 初始化工程：职责边界与插件契约已定稿
```

<!-- CONTENT_END: branch_naming -->

---

## Commit Message

<!-- CONTENT_START: commit_message -->

### 格式

```
<type>: <简短描述>

<可选正文>
```

### type 取值

`feat` / `fix` / `docs` / `refactor` / `chore` / `test`

### 写作要求

| 项 | 要求 |
|---|---|
| 语言 | 中文为主，技术名词保留英文 |
| 标题 | ≤ 50 字，末尾不加句号 |
| 信息量 | 说清改了什么，不写「优化」「调整」 |
| 正文 | 有取舍、影响面大、跨包改动时必写 |

### 本仓特别要求

**涉及核心契约、原语或沙箱边界的改动，正文必须说明：**

1. 是否修改了 `@wisp/plugin-api` / `@wisp/play-api` 依赖范围或 `package.json` 插件清单
2. `npm run check:boundaries`（6 项）是否通过
3. `src/primitives/` 与 `src/cerebellum/` 是否保持零 `as never`

例：

```bash
git commit -m "$(cat <<'EOF'
feat: 加固沙箱原语中止与状态回滚

WorkerScriptRunner 在 halt 时触发 AbortController 与 worker.terminate()，
连续两次超时自动回滚至 builtin 脚本。

check:boundaries 6 项全过，npm run test:offline 全绿。
EOF
)"
```

<!-- CONTENT_END: commit_message -->

---

## 提交前检查

<!-- CONTENT_START: pre_commit -->

### 必跑清单

```bash
npm run typecheck
npm run build
npm run check:boundaries
npm run test:offline
```

四条全过。

### 检查项

| # | 检查 | 怎么查 |
|---|---|---|
| 1 | 能否编译 | `npm run build` |
| 2 | 类型通过 | `npm run typecheck` |
| 3 | **边界未破** | `npm run check:boundaries`（6 项） |
| 4 | 全量离线测试 | `npm run test:offline` |
| 5 | 无调试残留 | 搜 `console.log`、`TODO`、`FIXME` |
| 6 | 无 `.only` | 搜 `describe.only`、`it.only` |

### 第 3 项为什么必跑

`scripts/check-boundaries.mjs` 会强制检查：`src/` 零内核内部直引、仅白名单依赖、`src/primitives/` 与 `src/cerebellum/` 零 `as never`、沙箱 `worker_threads + vm.Context` 加固、清单契约以及 32 个内置行为脚本静态安全校验。

<!-- CONTENT_END: pre_commit -->

---

## 提交与推送

<!-- CONTENT_START: commit_push -->

```bash
# 1. 看改了什么
git status
git diff

# 2. 精确暂存（不要带上 node_modules / dist）
git add src/runtime/character-runtime.ts
git add tests/mc-sandbox-isolation.mjs

# 3. 提交
git commit -m "feat: 加固运行时急停与沙箱隔离"

# 4. 推送并提 PR
git push -u origin feat/my-change
gh pr create --base main
```

### 关于 git 忽略

- `node_modules/` 与 `dist/` 已在 `.gitignore` 中忽略
- 运行时与测试产物 `.wisp-data/`、`.local-data/`、`tmp/` 均不入库

### 分支与合入规范

`main` 通过 GitHub Pull Request 合入，合入前需通过本地检查与 GitHub Actions CI。

<!-- CONTENT_END: commit_push -->

---

## 常见错误

<!-- CONTENT_START: common_mistakes -->

| 错误 | 后果 | 正确做法 |
|---|---|---|
| 在 `src/primitives/` / `cerebellum/` 使用 `as never` | 边界检查直接失败 | 按真实 `mineflayer` 类型适配 |
| 引用 `../wisp/src/` 内部路径 | 跨仓耦合，CI 失败 | 只依赖 `@wisp/plugin-api` / `@wisp/play-api` |
| 提交前不跑 `check:boundaries` 与 `test:offline` | 问题到 CI 才发现 | 必跑四条预检 |
| 先 build 本仓而未构建同级 `wisp` workspace 包 | 找不到 `@wisp/*` 类型导出 | 先在 `../wisp` 跑 `npm run build` |
| 把 `dist/` 或 `.local-data/` 提交 | 仓库污染 | 确认 `.gitignore` 生效 |

<!-- CONTENT_END: common_mistakes -->

---

<!-- DETECTION_HINTS:
  探测规则：
  - 执行: git log --oneline -20（观察 commit 风格）
  - 执行: git branch -a
  - 检查: package.json 的 scripts（找提交前检查命令）
  - 检查: .gitignore 是否含 node_modules/、dist/
-->
