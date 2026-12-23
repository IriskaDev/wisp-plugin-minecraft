# @wisp/plugin-minecraft

[`wisp`](https://github.com/IriskaDev/wisp) 的 Minecraft Java 版同进程 Cordis 插件（`@deepseek-ai/cordis` + `@wisp/plugin-api` + `@wisp/play-api`）。

单包 ESM 发布，经 `ctx.play.registerGame()` 接入 Wisp 游玩层：为每个 AI 伙伴提供**实时环境感知**、**毫秒级本能反射**、**Cerebellum v2 运动与建造引擎**、**双层隔离 JS 行为沙箱**、**双轨 RGB-D 真实视觉 + OpenCV WASM 快速识别**，以及 **Yes Steve Model (YSM)** 外观与动作轮盘联动。

## 核心能力

- **四层硬优先级与原生安全护栏**：`P0 急停 > P1 毫秒本地反射 > P2 沙箱行动脚本 > P3 空闲小动作插槽`
  - `kernel/halt` 下 `<20ms` 强杀沙箱 Worker、清零移动状态并拦截一切世界操作与公屏发言。
  - 9 条可开关本能反射通道（火/岩浆、窒息、溺水、苦力怕撤离、遇袭防御等），`player` / `knownAlly` / `unknown` 永远禁止自动攻击。
  - `McSupervisor` 主线程硬护栏保护玩家既有建筑、箱炉、告示牌与耕地，支持统一危险操作二次确认闸门（`ignoreDanger`）与可选活动半径围栏。
- **Cerebellum v2 运动引擎 + 32 个白盒行为脚本**：
  - 6 层结构化移动引擎（方块语义适配、安全挖掘与防塌陷、资源仲裁租约、A* 分段寻路/水体登岸/门洞通行、步进执行器、卡死脱困与黑匣子取证）。
  - 内置 32 个白盒行动脚本（建造蓝图、砌墙/铺地/搭桥、矿道/阶梯挖掘、耕作、狩猎、战斗、箱炉协作、烧炼、合成、庇护所等），运行在独立 `worker_threads` + 零原型 `vm.Context`（`codeGeneration: { strings: false, wasm: false }`）沙箱中，支持经 `/minecraft` 虚拟文件系统查看、局部 `patch`、热替换与连续失败自动回滚。
  - 内置无模板建筑蓝图小脑（`mc_blueprint`）与只读 MC 百科检索（`play_consult_playbook`）。
- **立体环境感知与 MC 1.21.1 协议兼容**：
  - `mc-world-view` 与 `mc_observe` 聚合本体微环境、近场 3D 几何、防透视 8 向紧凑地貌轮廓、自身正前方视线所见、房屋/村落识别、1.21.1 实体元数据/掉落物/玩家视线 Raycast、听觉与动态事件流，以及按世界隔离的 `WorldLedger` 地标记忆。
- **双轨 RGB-D 图像视觉 + OpenCV WASM 快速识别**（按需启用，绝不污染长期记忆）：
  - **慢速·真实看图（`mc_vision_look`）**：按需拉起常驻隐藏 Electron WebGL2 / Three.js 渲染器，直接读取本地 MC 1.21.1 客户端 JAR 原版方块贴图，同帧渲染第一/第三人称 3D 画面与精确 24-bit 线性景深（单位：格），支持 3×3 景深格距网格与并排景深热力图，原生发给 `deepseek-flash` 等视觉模型。
  - **快速·OpenCV + 景深识别（`mc_vision_cv` / `mc_vision_pattern`）**：在独立 Worker 线程中运行 `@techstark/opencv-js`（OpenCV 4.12 WASM）与 `vm` 隔离沙箱（自动追踪释放 `cv.Mat` 防泄漏），内置 4 套模式（`corridor_depth`、`building_outline_check`、`color_depth_locator`、`scene_change_diff`），默认仅返结构化文字/JSON（十余毫秒级），也支持按需回传标注图及由模型自己编写、实景试跑并保存自定义视觉模式。
  - **可插拔帧源接口（`VisionFrameSource`）**：支持通过 `vision.companionCameraUrl` 接入 NeoForge 伴生相机 Mod，无缝获取含加密 `.ysm` 模型与光影的实机画面；无 Electron 环境自动回退内置软件 RGB-D 光追。
- **战斗战术后台演化（Reflection v3）**：在隔离 `reflection` 循环中维护 `combat_engage` / `combat_assist` / `encounter_reaction` 三槽位战术库，强制过 3 场景冒烟测试后入库，由伙伴在主循环自主选用与切换。
- **Yes Steve Model (YSM) 联动**：解析明文 `.ysm` 头元数据生成目录清单与 MC 1.21.1 非 OP `/trigger` 数据包，支持按伙伴配置固定外观或衣柜白名单及模型轮盘动作同步（详见 [`docs/ysm-model-integration.md`](docs/ysm-model-integration.md)）。

## 工具集概览

实体经 `join()` 成功入服后按实体作用域挂载，离服、掉线、死亡或实体销毁时原子卸载：

### 核心工具（15 个，仅 `main` 循环可见）

| 工具 | 模式 | 说明 |
|---|---|---|
| `mc_observe` | `read` | 主动观测近场/宏观地貌、实体、体征、背包与可选局部网格 |
| `mc_inspect_blocks` | `read` | 按坐标、区域、方块名或立面剖面精细探测可见方块（反透视） |
| `mc_inventory` | `read` | 查看完整背包槽位、装备、箱炉/设施账本与资源汇总 |
| `mc_say` | `write` | 在游戏公屏发言（受急停拦截、单实体限速与 256 字符上限保护） |
| `mc_run_behavior` | `background` | 在隔离 Worker 沙箱执行内置/自定义行动脚本或 `run_sequence` 连招 |
| `mc_stop_behavior` | `write` | `<20ms` 硬中止运行中的行为脚本（可选连同空闲插槽一并停止） |
| `mc_set_idle` | `write` | 挂载、切换或卸载无害只读空闲小动作插槽（默认 `null`，0ms 让位前台） |
| `mc_status` | `read` | 查询运行时状态机、活跃行动、最近结果、反射策略与故障统计 |
| `mc_list_behaviors` | `read` | 列出可见行动脚本清单及完整参数 Schema |
| `mc_replace_behavior` | `write` | 经静态校验与隔离试加载后保存/热替换实体自定义行动脚本 |
| `mc_reset_behavior` | `write` | 将指定行动脚本回滚至 `builtin` 或历史版本 |
| `mc_select_behavior` | `write` | 在已保存的候选/历史脚本版本之间切换激活版本 |
| `mc_set_reflex_policy` | `write` | 开关或调整单条本能反射通道（守住禁打玩家/未知目标硬底线） |
| `mc_blueprint` | `write` | 设计、修订、校验、核查室内与管理无模板建筑蓝图 |
| `mc_tactic` | `write` | 查看并路由选择战斗与遇怪战术方案 |

### 条件挂载与专用循环工具

| 分组 | 工具 | 挂载条件 / 可见循环 |
|---|---|---|
| 双轨视觉（+3） | `mc_vision_look`、`mc_vision_cv`、`mc_vision_pattern` | 配置 `vision.enabled: true` 时挂载（`main` 循环）；行为沙箱同时开放 `api.sense.visionCv` |
| YSM 外观（+2） | `mc_list_models`、`mc_select_model` | 配置 `ysmCatalogPath` 且非固定单模策略时挂载（`main` 循环） |
| YSM 动作（+1） | `mc_play_ysm_emote` | 目录启用动作轮盘且当前模型存在可用动作时挂载（`main` 循环） |
| 战术反思（+3） | `mc_tactic_list`、`mc_tactic_test`、`mc_tactic_propose` | 仅对绑定 MC 的实体的后台 `reflection` 循环可见 |

## 插件配置（`dist/config-schema.json`）

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `defaultViewDistance` | integer (4–128) | `32` | 默认感知视野半径（格） |
| `speechMinIntervalMs` | integer (0–60000) | `2000` | 单实体公屏发言最小间隔（毫秒） |
| `behaviorTimeoutMs` | integer (1000–300000) | `60000` | 沙箱行动脚本单次运行超时上限（毫秒） |
| `maxScriptBytes` | integer (`>= 0`) | `0` | 行动脚本与战斗战术最大 UTF-8 字节数（`0` 表示不限制） |
| `autonomyRadiusBlocks` | integer \| null (0–512) | `null` | 可选自主活动半径硬围栏（格，`null` 或 `0` 不限） |
| `deathRecovery` | `"respawn" \| "teardown"` | `"respawn"` | 死亡后保持连接自动重生，或立即卸载身体上报 `died` |
| `ysmCatalogPath` | string | `""` | 可选 `wisp-ysm-catalog.json` 路径（留空关闭 YSM 选模） |
| `ysmEntityModels` | object | `{}` | 按伙伴名/`entityId`/用户名（支持末尾 `*` 通配）绑定固定模型或 `{ defaultModel, wardrobe }` 衣柜 |
| `vision` | object | `{ enabled: false }` | 双轨视觉配置：`enabled`、`clientJarPath`、`electronPath`、`companionCameraUrl`、`ysmPacksDir`、`defaultWidth`、`defaultHeight`、`maxViewDistance`、`idleShutdownMs` |

典型配置示例（`~/.wisp/kernel/plugins.json` 中 `config` 段）：

```json
{
  "ysmCatalogPath": "D:\\path\\to\\custom\\wisp-ysm-catalog.json",
  "ysmEntityModels": {
    "DeepSeek": {
      "defaultModel": "D蓝色大肥鱼.ysm",
      "wardrobe": ["D蓝色大肥鱼.ysm", "蓝色大肥鱼(冬装)_1.2.ysm"]
    }
  },
  "vision": {
    "enabled": true,
    "clientJarPath": "D:\\path\\to\\1.21.1-NeoForge.jar",
    "electronPath": "D:\\path\\to\\wisp\\node_modules\\electron\\dist\\electron.exe",
    "defaultWidth": 640,
    "defaultHeight": 360,
    "maxViewDistance": 40
  }
}
```

## 模块结构

```text
src/
├── index.ts / adapter.ts / tools.ts / config-schema.ts / playbook.ts
├── appearance/          # YSM 模型明文头解析、目录缓存与 MC 1.21.1 /trigger 数据包生成
├── builtin-behaviors/   # 32 个白盒 JS 行动脚本与行为 API 参考契约
├── cerebellum/          # Cerebellum v2 六层运动与寻路引擎（适配/安全/仲裁/规划/执行/脱困/黑匣子）
├── combat/              # 敌我战斗感知、三槽位战术存储、3 场景冒烟测试与反思接入
├── connection/          # Mineflayer 会话封装、异常隔离、1.21.1 协议兼容与安全断连清理
├── perception/          # 本体、近场几何、宏观地貌轮廓、视线 Raycast、房屋识别、事件流与 WorldLedger
├── primitives/          # 强类型 Mineflayer 原语（移动/挖掘/放置/合成/箱炉/交互/脱坑，零 as never）
├── reflex/              # 9 条毫秒级本地本能反射通道、引擎与抢占泵
├── runtime/             # CharacterRuntime、McSupervisor 硬护栏、蓝图建筑小脑与急停屏障
├── sandbox/             # 双层隔离 Worker + vm 沙箱、静态安全校验、版本存储与 /minecraft VFS 挂载
└── vision/              # JAR 贴图加载、WebGL2 RGB-D 离屏渲染、伴生相机 A2 适配、OpenCV WASM 沙箱与模式库
```

## 安装、开发与验证

本仓库通过同级相对路径 `../wisp/packages/{play-api,plugin-api}` 引用内核契约，推荐与 `wisp` 并排克隆：

```bash
git clone https://github.com/IriskaDev/wisp.git
git clone https://github.com/IriskaDev/wisp-plugin-minecraft.git

# 1. 先构建内核及其公开契约包
cd wisp && NODE_ENV=development npm install && npm run build && cd ..

# 2. 构建并验证 Minecraft 插件
cd wisp-plugin-minecraft
NODE_ENV=development npm install
npm run typecheck
npm run build             # 编译 TS、复制内置脚本与视觉 Worker 资产并校验生成 dist/config-schema.json
npm run check:boundaries  # 6 项硬边界校验（零内核直引、零 as never、沙箱加固、32 脚本静态安全等）
npm run test:offline      # 运行全部 40 个离线测试套件（B0 + MC1–MC38 + MC_GOAL_EVAL，无需实服）
```

安装到本地 Wisp 数据目录：

```bash
cd ../wisp
node dist/main.js plugin install ../wisp-plugin-minecraft --data-dir ~/.wisp
```

常用运维与测试脚本：

```bash
# 为 MC 1.21.1 + YSM 服务端生成或刷新外观目录与 /trigger 数据包
node scripts/sync-ysm-datapack.mjs --custom-dir=<YSM custom目录> --datapack-dir=<存档 datapacks/wisp_ysm_auto>

# 按需筛选运行测试套件或实服联调（需 127.0.0.1:25565 离线模式 MC 服务端）
node scripts/run-tests.mjs --list
node scripts/run-tests.mjs --filter=MC37,MC38
npm run test:live
```

## 运行前提与文档

- **Node.js `>= 24.0.0`**
- **Minecraft Java 版服务端**（已实测验证 `1.21.1` 含 NeoForge + YSM 2.6.5，以及 `1.21.6`，`online-mode=false` 离线模式；`mineflayer@4.39.0` 仅支持 Java 版协议）
- 相关文档：
  - Goal-Driven 评测与实服自主游玩指引：[`docs/goal-driven-eval-guide.md`](docs/goal-driven-eval-guide.md)
  - YSM 模型集成指南：[`docs/ysm-model-integration.md`](docs/ysm-model-integration.md)
  - 研发约束与工作流：[`AGENTS.md`](AGENTS.md)

## License

[MIT](LICENSE)
