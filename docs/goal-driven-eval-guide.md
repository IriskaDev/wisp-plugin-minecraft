# Goal-Driven L5 评测与实服自主游玩指引

本文档整理 `@wisp/plugin-minecraft` 的两套目标驱动实服运行方式与常见踩坑清单，方便随时复现，无需反复翻找内核与评测源码。

---

## 一、标准 L5 Goal-Driven 自动化评测（`scripts/eval/run-goal-eval.mjs`）

适用于**隔离数据目录**下的可重复基准评测（Track A `G1–G8`、Track B `B1–B4`、MINDCraft 任务），自动产出四源取证产物：`tape.jsonl`、`timeline.md`、`scorecard.json`、`postmortem-prompt.md`。

### 1. 常用命令

```bash
# 查看全部内置场景（G1–G8 / B1–B4）
node scripts/eval/run-goal-eval.mjs --list

# 离线冒烟（零联网、零实服，校验配置与产物流水线）
node scripts/eval/run-goal-eval.mjs --scenario=G2-explore-village --dry-run

# 实服评测（独立临时数据目录，不污染 ~/.wisp；API Key 经环境变量传入）
$env:DEEPSEEK_API_KEY="sk-..."
node scripts/eval/run-goal-eval.mjs `
  --scenario=G2-explore-village `
  --provider-url=https://api.deepseek.com `
  --model=deepseek-flash `
  --api-key-env=DEEPSEEK_API_KEY `
  --mc-host=127.0.0.1 --mc-port=25565 `
  --spectator=IriskaDev --spectator-follow=auto `
  --max-minutes=25
```

### 2. 前置条件

- 目标 MC 服务端开启 `online-mode=false`。
- 若启用裁判与旁观视角（默认开启 `McReferee`），需在服务端 `ops.json` 中授予裁判账号 `WispEvalReferee` OP 权限（否则 `/time`、`/weather`、`/give`、`/tp` 会被拒）。
- `run-goal-eval.mjs` **强制拒绝使用全局 `~/.wisp` 目录**（`assertIsolatedDataDir`），所有运行状态与产物默认落在 `tmp/eval-runs/<runId>/`。

---

## 二、让已有 Wisp 伙伴自主入服、自起名、自选外观游玩

适用于直接使用 `~/.wisp` 中已配置好的真实伙伴、API 密钥与插件配置（无需导出明文 API Key），让模型自己决定游戏名与 YSM 模型外观并开启长周期目标游玩。

### 1. 关键配置检查（`~/.wisp/kernel/plugins.json`）

- **自选外观**：配置 `ysmCatalogPath` 指向 `wisp-ysm-catalog.json`，且**不要**在 `ysmEntityModels` 中为该伙伴绑定固定单模（或移除该伙伴条目让其看到完整目录）；实体入服后会自动获得 `mc_list_models` 与 `mc_select_model`。
- **双轨视觉**：开启 `vision.enabled: true` 并配置 `clientJarPath`（MC 1.21.1 客户端 JAR）与 `electronPath`。

### 2. 标准启动与 RPC 顺序

通过 `wisp/dist/launcher/kernel-client.js` 拉起独立 headless 内核时，**必须按以下顺序调用**：

1. **启用真实模型网关**：构造 `KernelClient` 时必须传 `testMode: false` 且 `extraEnv: { WISP_HTTP_GATEWAY: '1' }`。
   > 不传 `WISP_HTTP_GATEWAY: '1'` 时内核默认仅挂 stub 网关，会报错 `只解析已注入的 stub 提供商`。
2. **开启诊断（可选）**：`kernel.diagnostics.set({ captureReasoning: true })`。
3. **登记主人游戏账号**：`play.user-accounts.set({ pluginId: 'wisp-plugin-minecraft', account: '<你的MC名>', note: '主人' })`。
4. **若需首次自主起名，确保无历史绑定**：
   - 调用 `play.identity.clear({ entityId, pluginId: 'wisp-plugin-minecraft' })` 清除已保存的用户名。
   - **重要**：不要在旧进程异常崩溃残留 `state: "in-world"` 存档时直接启动；否则内核启动期的「重启恢复」会与清空身份冲突，导致存档仍显示 `in-world` 却未挂载 `mc_*` 工具。清理 `~/.wisp/entities/<entityId>/play/` 或先正常 `play.leave` 再清身份即可。
5. **上报当前世界在场信息（不要预先调 `play.join`）**：
   ```json
   {
     "method": "play.presence.report",
     "params": {
       "pluginId": "wisp-plugin-minecraft",
       "label": "主人的 1.21.1 服务器",
       "address": { "host": "127.0.0.1", "port": 25565, "offlineMode": true },
       "ttlMs": 14400000
     }
   }
   ```
6. **经 `user.send` 下发目标提示**：告知模型自行调用 `play_join_world`（并自起 3–16 位英文/数字/下划线角色名）、进服后调用 `mc_list_models` / `mc_select_model` 选外观、调用 `play_set_goal` 立目标并开玩。
7. **保持常驻进程存活**：内核及 Mineflayer 连接随宿主脚本生命周期存活；脚本退出或崩溃会导致 MC 服务端立即出现 `SocketException: Connection reset` 掉线。退出前应先调用 `play.leave` 再 `client.stop()`，释放 `kernel.lock`。

---

## 三、常见故障速查

| 现象 | 根因 | 处理方式 |
|---|---|---|
| `未知 providerId ...（只解析已注入的 stub 提供商）` | 启动 `KernelClient` 时未传 `extraEnv: { WISP_HTTP_GATEWAY: '1' }` | 补上 `WISP_HTTP_GATEWAY=1` 与 `testMode: false` |
| 刚 `joined the game` 几秒后 `Connection reset` 掉线 | 宿主脚本抛错退出把子内核进程一并带走 | 修正脚本异常并以常驻守护进程运行，退出时走 `play.leave` + `client.stop()` |
| `KERNEL_LOCKED` 锁文件占用 | 上一个内核实例未优雅退出残留 `kernel.lock`（或 Wisp 桌面端正在运行） | 确认桌面端未运行、旧内核进程已退出后删除 `kernel.lock` |
| 模型自称已在世界里但拿不到 `mc_*` 工具 | 旧崩溃残留 `play/saves/*.json` 处于 `in-world` 导致启动恢复跳过 | 停止内核后清理该实体 `play/` 存档目录重新自入服 |
| 只能看到 1–2 个模型或自动穿固定外观 | `plugins.json` 的 `ysmEntityModels` 为该伙伴配置了 `defaultModel`/`wardrobe` | 移除该伙伴在 `ysmEntityModels` 的条目即可放开全目录自选 |
| NeoForge 1.21.1 入服打印 `PartialReadError: ArmorTrimMaterial` | Mineflayer 解析 NeoForge 扩展注册表包时的非致命警告 | 属于已知无害日志，bot 仍会正常 `spawn` 并读取区块与实体 |
