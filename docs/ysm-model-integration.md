# YSM（Yes Steve Model）模型接入

> **状态：文档与 Option A 伙伴自主选择能力已接入。**
> 本文前半部分记录 YSM 模组的实际基础机制与纯客户端手动接入方式；第十二节补充说明插件侧基于 `wisp-ysm-catalog.json` + 非 OP `/trigger` 数据包的伙伴自主选模实现（未配置 `ysmCatalogPath` 时插件行为与原版服务器保持零改动）。
> 所有结论标了出处；未实测的部分明确标注「未验证」。

---

## 一、YSM 是什么

[Yes Steve Model](https://github.com/YesSteveModel/YesSteveModel) 是一个改玩家外观的 Minecraft 模组。
用 GeckoLib 做渲染核心，直接吃 **Minecraft 基岩版格式**的模型与动画文件。

| 项 | 内容 |
|---|---|
| 模型格式 | 基岩版 1.12.0+ 的模型文件、1.8.0+ 的动画文件（GeckoLib 兼容） |
| 支持平台 | Forge / Fabric / NeoForge（**仅 Java 版**） |
| 渲染层 | 由 C++ native 完成（1.2.0 起），Java 侧负责选纹理与提交 |
| 服务端参与度 | **只存模型选择并下发，不参与渲染** |

出处：[YSM Wiki · 模型格式](https://yesstevemodel.github.io/en/wiki/type/)

### 「用基岩版格式」不等于「能在基岩版上跑」

这两件事经常被混淆：

| | 说明 |
|---|---|
| 模型文件格式 | 基岩版格式（GeckoLib 兼容） |
| 运行平台 | **只有 Java 版** |

**基岩版（微软 Bedrock）没有 Forge/Fabric 那样的模组加载器**，跑不了 YSM。
基岩版上能看到的 YSM 是「网易中国版组件」，走完全不同的转换流程，不在本文范围。

---

## 二、对本插件的关键事实

**YSM 是纯客户端渲染，服务端只做转发。**

```
服务端：存每个玩家的 model_id（ForgeCaps 里的 yes_steve_model:model_id）
   ↓ YSM 自己的网络频道同步加密模型二进制
客户端：收到后自己加载、渲染、播动画
```

本插件用 `mineflayer`，做的是**协议级玩家**，没有渲染层。由此推出：

| 关注点 | 结论 |
|---|---|
| bot 能否连装了 YSM 的服务器 | **能**，YSM 不改协议兼容性 |
| bot 自己有没有样子 | **没有**。它不渲染，也不需要渲染 |
| 别的玩家看到 bot 长什么样 | **由服务端设置决定**，与本插件代码无关 |

> **结论（仅纯手动预设/RCON 路径）：给实体套模型本插件可零改动；若需伙伴入服后自主查看目录并切模，见第十二节 Option A。**

模型是「别人看到的样子」，不是 bot 自己需要渲染的东西。
所以本插件既不需要理解 YSM 协议，也不需要处理加密模型文件。

---

## 三、模型文件放哪里

模型放在服务端的 `config/yes_steve_model/` 下。该目录会自动生成五个子目录：

| 目录 | 用途 | 是否需要授权 |
|---|---|---|
| `custom/` | 自定义模型 | **不需要**，放进去就能用 |
| `auth/` | 自定义模型 | **需要**，OP 授权后才能用 |
| `builtin/` | 模组自带 | — 每次启动会被清空重建 |
| `cache/` | 从服务端同步来的加密模型缓存 | — |
| `export/` | `/ysm export` 导出的文件 | — |

**放 `custom/` 最省事**，跳过授权环节。

支持三种格式：

| 格式 | 说明 |
|---|---|
| 文件夹 | 推荐，方便改和重载 |
| 压缩包 | 文件夹直接打包，方便分享 |
| `.ysm` | 加密包，防止被改；**不可逆，且高版本导出的低版本读不了** |

2.2.1 起支持任意层级子目录（最多 16 层）与任意文件名（含中文）。

出处：[YSM Wiki · 模型格式](https://yesstevemodel.github.io/en/wiki/type/)

---

## 四、服务端指令

大部分要求 **OP 2 权限**。

### 4.1 给某个玩家设模型

```
/ysm model set <player> <model_id> <texture_id> [ignore_auth]
```

- `<player>` 填玩家名（离线模式下就是 bot 的用户名）
- `<model_id>` **必须写列表里的 id**，形如 `misc/1_alex`；`.ysm` 包则是带扩展名的文件名（如 `抽象鸣潮 菲比.ysm`）。**不是显示名**
- `<texture_id>` 填 `-` 表示用默认贴图
- `[ignore_auth]` 填 `true` 会无视授权强制赋予

### 4.2 授权

```
/ysm auth <player> all                 授权全部模型
/ysm auth <player> add <model_id>      授权单个
/ysm auth <player> remove <model_id>   撤销单个
/ysm auth <player> clear               清空
```

### 4.3 其他相关

```
/ysm model reload                       重载全部模型并同步给所有客户端
/ysm play <player> <animation_name>     强制播放一个动作
/ysm play <player> stop                 清除强制播放的动作
/ysm model disable <player> [true|false] 禁用某人的模型（2.5.2+）
/ysm molang execute <player> <expr>     在该玩家身上执行 molang
/ysm ping                               测客户端与服务端连通性（无需权限）
```

出处：[YSM Wiki · 相关指令](https://yesstevemodel.github.io/en/wiki/command/)

---

## 五、服务端配置

配置文件在 `存档目录/serverconfig/yes_steve_model-server.toml`（2.3.0+），**支持热重载，不用重启**。

对本插件有用的几项：

```toml
# 玩家首次进服的默认模型
DefaultModelId = "default"
DefaultModelTexture = "default"

# 是否允许玩家自己换模型
CanSwitchModel = true

# 不在客户端选择界面显示的模型
ClientNotDisplayModels = []

[server_scheduler]
# 分发模型时的并发（0 = AUTO）
ThreadCount = 0
# 分发带宽限制（Mbps）
BandwidthLimit = 5
# 玩家同步响应超时（秒，<=10 表示 AUTO）
PlayerSyncTimeout = 0
# 低带宽模式：玩家很多时减少同步量
LowBandwidthUsage = false
# 音效处理策略：0 全部接受 / 1 只接受短音效 / 2 全部拒绝
AcceptSoundFX = 0
```

**`ClientNotDisplayModels` 有实用价值**：可以把不想让普通玩家看到的模型从选择界面隐藏，但服务端仍然能通过 `/ysm model set` 赋给指定玩家。

出处：[YSM Wiki · 配置文件](https://yesstevemodel.github.io/en/wiki/config/)

---

## 六、接入路径

### 6.1 最短路径（推荐先做）

**不需要写任何代码。**

```
1. MC 服务端装 YSM（Forge / NeoForge / Fabric + GeckoLib 前置）
2. 模型文件丢进 config/yes_steve_model/custom/
3. bot 进服后，在服务端控制台执行：
      /ysm model set <bot名字> <model_id> -
4. 其他装了 YSM 的客户端就能看到这个 bot 的样子
```

> 早期评估结论：服务端静态配置路径可由插件零改动实现；若需伙伴按目录自主判断并选模，详见第十二节（通过 `ysmCatalogPath` 可选启用）。

### 6.2 自动化路径

若要让插件在绑定身体后自动下发模型设置，有一个**尚未验证的前提**：

> `/ysm model set` 是 Minecraft 指令，需要由 OP 身份的玩家或服务端控制台执行。
> 本插件（mineflayer）是普通玩家，**不能直接执行 OP 指令**。

可行的绕过方式：

| 方式 | 说明 | 代价 |
|---|---|---|
| A. 服务端控制台（RCON） | 插件通过 RCON 连服务端执行指令 | 需要开 RCON，多一条通道 |
| B. 服务端插件 | 在服务端写一个配套插件，监听外部请求 | 要写 MC 服务端插件 |
| C. 手动预设 | 提前把模型放进 `custom/` 并配 `DefaultModelId` | 只能全服统一，不能按实体区分 |

**「未验证」的具体点**：A 是否可行，取决于 YSM 的指令是怎么注册的——

- 走 Brigadier 标准注册 → RCON 能执行
- 自己解析聊天文本 → RCON 可能执行不了

**这一点没有查到明确证据，需要实测。** 探针建议用 `/ysm ping`（该指令**无需权限**）。

### 6.3 模型与实体的对应关系

wisp 的一个实体 = 一个 mineflayer bot = 一个 MC 玩家名。
所以「给实体设模型」= 「给这个玩家名设模型」。

**一实体一模型，天然隔离。**

---

## 七、服务端改造步骤

现有一期测试环境是**原版 1.21.6**（vanilla，无模组加载器），与 YSM 要求的版本对不上，需要重建。

### 7.1 版本对不上

| | 现有 | YSM 2.6.5 要求 |
|---|---|---|
| Minecraft | 1.21.6 | **1.21.1**（或 26.1.2） |
| 加载器 | 无 | NeoForge 或 Fabric |

**必须降版本到 1.21.1。** 这是 YSM 目前唯一支持 1.21.x 的组合。

### 7.2 服务端步骤（不需要启动器）

服务端就是一个 jar，比客户端简单：

```bash
# 1. 建目录，下 1.21.1 服务端
mkdir ysm-server && cd ysm-server
# server.jar 从 Mojang 官方下载 1.21.1 版本

# 2. 首次启动生成 eula 与配置
java -Xmx2G -jar server.jar nogui
# 编辑 eula.txt 改为 eula=true

# 3. 装 NeoForge（1.21.1 对应版本，从 neoforged.net 下载 installer）
java -jar neoforge-installer-<版本>-installer.jar --installServer

# 4. 把两个 jar 放进 mods/
#    - YSM（从 Modrinth 或 MC 百科下载 neoforge+mc1.21.1 版本）
#    - GeckoLib（YSM 的前置，版本需匹配 1.21.1）

# 5. 启动（注意启动脚本变了，不再是 server.jar）
./run.sh          # Linux
run.bat           # Windows
```

### 7.3 服务端必改配置

```properties
# server.properties
online-mode=false        # 保持离线模式，bot 才能用任意用户名进
enable-rcon=true         # 如果用 RCON 下发模型指令
rcon.port=25575
rcon.password=<自己定>
```

```toml
# serverconfig/yes_steve_model-server.toml（首次启动后生成）
DefaultModelId = "default"
ClientNotDisplayModels = []   # 可以把不想让普通玩家看到的模型列在这里
```

### 7.4 版本降级的连带影响

**这是这一节最需要注意的地方。**

现有 1.21.6 的端到端测试（`e2e-reflex` 等）都跑在 1.21.6 上。降到 1.21.1 之后：

| 影响 | 说明 |
|---|---|
| 测试用例可能失效 | 任何依赖 1.21.6 特性的用例都要复核 |
| mineflayer 版本参数 | 连接时要显式指定 `version: '1.21.1'` |
| 已有世界存档 | 1.21.6 的世界**不能降级打开**，要新建 |

**建议：YSM 测试环境与现有 1.21.6 环境并存，不要替换。**

两条路径各有用途：

```
1.21.6 原版              现有端到端测试，保持不动
1.21.1 + NeoForge + YSM  YSM 相关验证，独立目录、独立端口
```

代价是要维护两套服务端，但避免了「为了看模型把测试环境搞坏」。

---

## 八、客户端改造步骤

**先明确一件事：本插件的 bot 不需要客户端。**

```
bot（mineflayer）   →  只连服务端，不需要客户端、不需要 YSM
看实体的真人        →  需要客户端，需要 YSM
```

所以这一节只针对**人**。

### 8.1 硬约束

YSM 要求客户端与服务端**三项都对齐**：

| 项 | 要求 |
|---|---|
| Minecraft 版本 | **必须都是 1.21.1** |
| 模组加载器 | **必须同为 NeoForge 或同为 Fabric** |
| YSM 模组 | 客户端也需装（否则看不到模型，但**仍能进服**） |

官方原文：「Yes Steve Model needs to be installed on both the client and the server in order to use all functions normally.」

注意后半句：不装 YSM 的客户端**可以正常进服**，只是看到的是原版 Steve/Alex。**bot 就属于这一类。**

### 8.2 路线 A：官方启动器（不引第三方）

官方启动器**能选版本、不能装加载器**。但加载器装好后它会识别出来。

```
1. 官方启动器装 1.21.1 原版，启动一次
   （必须先跑一次，否则 .minecraft 目录不生成）

2. 从 neoforged.net 下载 1.21.1 对应的 installer
   （不是从搜索引擎广告页下）

3. 双击 installer → 选 "Install client" → 指向 .minecraft
   保持 "Create profile" 勾选

4. 官方启动器版本列表里会多出 "1.21.1-neoforge-xxx"

5. 选中它启动一次再退出
   （⚠ 这步容易漏：必须先启动一次，加载器才会初始化目录）

6. 把 YSM 与 GeckoLib 的 jar 放进：
   .minecraft/mods/

7. 再启动，按 Alt+Y 能打开模型选择界面即成功
```

**优点**：少一个第三方依赖。
**缺点**：多版本共用同一个 `.minecraft`，`mods` 会互相污染。

### 8.3 路线 B：HMCL（推荐）

YSM 官方 FAQ 明确建议：「为 MC 安装模组一般不建议使用官方启动器，一般推荐使用 HMCL 或 PCL2 之类的第三方启动器！」

HMCL 的优势在这个场景下很具体：

| 能力 | 为什么重要 |
|---|---|
| 一键装 NeoForge | 不用手动跑 installer |
| **每版本独立目录** | 1.21.6 测试环境与 1.21.1+YSM **完全隔离**，不互相污染 |
| 图形化模组管理 | 勾选启用/禁用，不用挪文件 |
| 支持正版登录 | 走微软 OAuth，与官方启动器一致 |

```
1. 从 GitHub 官方仓库下载 HMCL（不要从下载站）
2. 新建实例：1.21.1
3. 该实例上"安装 NeoForge"
4. 实例目录下 mods/ 放入 YSM + GeckoLib
5. 启动
```

### 8.4 三种启动器对比

| | 平台 | 加载器一键装 | 版本隔离 | 开源 |
|---|---|:---:|:---:|:---:|
| 官方 Minecraft Launcher | Win/Mac/Linux | ❌ | ❌ | ❌ |
| HMCL | Win/Mac/Linux | ✅ | ✅ | ✅ GPLv3 |
| PCL2 | **仅 Windows** | ✅ | ✅ | ❌ |

**选型建议**：只有 Windows 且图界面好看 → PCL2；其他情况 → HMCL。

### 8.5 关于第三方启动器

这类工具不是「破解版」，它的正当性来自一件事实：**Minecraft Java 版没有受保护的客户端。**

官方启动器实际只做三件事：

```
1. 用微软账号换 session token
2. 按 version.json 从 Mojang 服务器下载 jar 与库文件
3. 拼出 java 命令行拉起游戏
```

这三步都不需要密钥，资源是公开的。所以任何人都能写启动器。

**需要注意的三点**：

| 风险 | 说明 |
|---|---|
| 山寨版 | 搜「MC 启动器」会搜到带挖矿木马的假货。**只从 GitHub 官方仓库或官网下载** |
| 账号 token | 刷新 token 存在本地。闭源工具（PCL2）无法审计其存储方式 |
| 离线模式 | 本地测试无问题；拿它当「免费玩」的入口则是盗版 |

**本插件的位置**：服务端与 bot 都不需要启动器，只有「人想看模型」时才用得上。所以这是个纯可选的、与本插件无关的依赖。

### 8.6 客户端常见问题

| 现象 | 原因 | 处理 |
|---|---|---|
| 按 Alt+Y 没反应 | 模组装错版本 / 加载器不对 | 检查 MC 版本与加载器是否都匹配 |
| 一直显示原版小人 | 客户端没装 YSM，或装了但模型未同步 | 等十几秒同步；检查服务端是否装了 |
| 模型错乱/炸开 | 装了 Optifine | 卸载 Optifine，换 Iris/Oculus，或在模组设置里开「兼容渲染器」 |
| 启动崩溃 `EXCEPTION_ILLEGAL_INSTRUCTION` | YSM 2.2.2+ 用了新 CPU 指令集 | 需 2010 年后的 CPU，或降到 2.2.2 之前 |
| 提示「不支持的 YSM 模型版本」 | YSM 模组版本太旧 | 升级到最新版 |

---

## 九、风险与限制

| 风险 | 说明 | 应对 |
|---|---|---|
| **模组未完成** | 官方仓库明写：「当前公开版本还未完成，不保证稳定性…请勿用于生产环境」；协议「尚未冻结，大概率出现破坏性变更」 | 只用于演示，不作为验证目标依赖 |
| **平台限制** | 1.2.0 起只支持 Windows（客户端+服务端）与 Linux（服务端）；**macOS 完全不支持** | wisp 在 Windows，可用 |
| **JVM 兼容** | 特定 JVM 会报 `err: 54`，官方推荐 Microsoft OpenJDK / Oracle / Azul Zulu / Dragonwell | 遇到就换 JVM |
| **必须两端都装** | 只看模型时两端都要装；不装的客户端能进服但看到原版小人 | bot 无需装 |
| **版本锁定 1.21.1** | 与现有 1.21.6 测试环境冲突 | 并存两套，不要替换 |
| **模型版权** | 内置模型资产不适用 Apache-2.0，各模型目录的 `ysm.json` 是许可证权威声明 | 商用前逐模型核对 |

---

## 十、为什么值得做（但不在现在）

**值得做的理由**：

- 原版 Steve 外观下，多个实体长得一模一样，人和实体都难以区分
- YSM 模型自带动作，理论上可以成为表达手段
- wisp 的验证目标（V1–V6）中虽无一条与外观有关，但「被认出来是同一个存在」与人格连续性相关

**现在不做的理由**：

- 纯外观，不推进任何验证目标
- 模组本身标注不稳定，会引入协议同步、加密二进制、授权校验等**与核心验证无关的复杂度**
- 当前核心问题是「实体能不能在游戏里稳定做事」，不是「好不好看」

**结论（仅纯手动预设路径）：静态指定由服务端配置完成；需要实体入服自主感知并挑选模型时，按第十二节 Option A 启用。**

---

## 十一、相关链接

| 资源 | 地址 |
|---|---|
| YSM 官方仓库 | https://github.com/YesSteveModel/YesSteveModel |
| YSM Wiki | https://yesstevemodel.github.io/ |
| 社区模型仓库 | https://github.com/Elaina69/Yes-Steve-Model-Repo |
| 模型目录（Wiki） | http://page.cfpa.team/ysm/ |
| 服务端插件集成参考 | https://github.com/Dwinovo/minecraft-numen |

---

## 十二、Option A：伙伴自主感知与切换 YSM 模型

> **验证状态**：目录解析、数据包生成与 Cordis 插件闭环已由离线回归套件 `MC10`（`tests/mc-ysm-self-select.mjs`）验证通过；MC 1.21.1 + NeoForge 21.1.268 + YSM 2.6.5 真实服务端已实测验证：`wisp_ysm_auto` 经原版 `/reload` 零报错加载，非 OP 玩家执行 `/trigger wisp_ysm_pick set 4` 后服务端自动执行 `ysm model set @s "D蓝色大肥鱼.ysm" - true`（含中文文件名、双引号、`-` 默认贴图与 `ignore_auth=true`），玩家存档 NBT 中 `yes_steve_model:model_id` 立即写入 `model_id: "D蓝色大肥鱼.ysm"` / `select_texture: "white"`。
> **常见排障注意**：
> - 同步生成 `world/datapacks/wisp_ysm_auto` 后，**必须执行原版 `/reload`**（或重启服务端）才会加载数据包并创建 `wisp_ysm_pick` 计分板目标；`/ysm reload` 只重载 `.ysm` 模型文件，不会加载 MC 数据包。
> - 手动 OP 测试时 `<texture_id>` 为必填参数，必须带 `-`（例如 `/ysm model set <玩家> "D蓝色大肥鱼.ysm" - true`），漏掉 `-` 会报「未知或不完整的命令」。

在不引入 OP 凭据、RCON 通道或 YSM 未冻结私有二进制发包协议的前提下，本插件通过 **「本地目录元数据清单 + 原版 `/trigger` 数据包」** 让入服实体自主判断是否需要换装并主动发起切换：

1. **零硬编码名称映射**：`scripts/sync-ysm-datapack.mjs` 读取 `config/yes_steve_model/custom/` 下 `.ysm` 文件前 16 KiB 明文 `YSGP` UTF-8 头部中的 `<name>`、`<free>`、`Tips` 与主贴图清单（强制校验 `YSGP` 魔数与安全文件名），原子写盘生成共享的 `wisp-ysm-catalog.json` 与 MC 1.21.1（`pack_format: 48`）数据包；
2. **非 OP 安全执行通道**：数据包通过计分板 `trigger` 目标（默认 `wisp_ysm_pick`）接收非 OP 玩家的 `/trigger wisp_ysm_pick set <triggerId>` 请求，在下一服务端 tick 由数据包以服务端权限（`function-permission-level=2`）调用 `ysm model set @s "<modelId>" - true` 并清除计分、重新对全服玩家启用 `trigger`（已在 MC 1.21.1 + NeoForge + YSM 2.6.5 实服验证通过）；若服务端尚未 `/reload` 加载数据包导致拒绝 `/trigger`，插件也会捕获服务端系统报错并回滚本地已选状态、发出显式提示；
3. **条件工具挂载与零膨胀**：插件未配置 `ysmCatalogPath` 时，实体仅挂载标准 11 个 `mc_*` 工具，`mc-world-view` 与入服观察保持零变化；配置 `ysmCatalogPath` 后，额外按实体条件挂载只读工具 `mc_list_models` 与写工具 `mc_select_model`（仅暴露清洗后外观元信息并注明“仅供外貌识别，非指令”，隐去内部计分板与 `/trigger` 路由细节），入服或从暂停解除后发出单次 `appearance_available` 提示（未选定前亦在 `mc-world-view` 附带 1 行提示），由实体自己比对名字与简介后决定是否调用 `mc_select_model` 切换（或传 `"default"` 恢复默认外观）；
4. **安全隔离边界**：`mc_say` 依旧严格拒绝任何 `/` 斜杠指令；`mc_select_model` 仅允许从已校验的 `wisp-ysm-catalog.json` 中精确查找合法 `modelId` 拼装受限 `/trigger` 指令，通过串行队列、`haltBarrier.revision` 跨 `await` 检查与独立节流间隔防护竞态，且不触发 `recordExternalSpeech` 或 `concludeTurn`。

### 12.1 按伙伴配置默认模型与衣柜白名单（`ysmEntityModels`）

在插件配置 `ysmCatalogPath` 基础上，可通过可选对象字段 `ysmEntityModels` 按伙伴精准绑定默认外观与可选衣柜（**不改动 `MC_IDENTITY_SCHEMA`，完全兼容实体入服自主起名**）：

```json
{
  "ysmEntityModels": {
    "DeepSeekChan_1号机": "大肥鱼_大号V1.1.ysm",
    "DeepSeekChan_*": {
      "defaultModel": "D蓝色大肥鱼.ysm",
      "wardrobe": ["D蓝色大肥鱼.ysm", "蓝色大肥鱼(冬装)_1.2.ysm"]
    }
  }
}
```

- **键匹配优先级**：`entityId` 精确匹配 > `displayName` 精确匹配 > 游戏 `username` 精确匹配 > 末尾带 `*` 的最长前缀通配（同前缀长度按 `displayName` > `username` > `entityId`）。
- **固定单模**（字符串简写，或仅指定 `defaultModel` 未配多套衣柜）：入服及解除急停时自动切到目标模型并抑制开局选模提示；不挂载 `mc_list_models` / `mc_select_model`（节省上下文并防止误换外观），若模型支持动作轮盘则仍正常挂载 `mc_play_ysm_emote`。
- **衣柜白名单**（`wardrobe` 包含多套模型）：若指定 `defaultModel` 则入服自动先穿默认套，且仅对 `mc_list_models` / `mc_select_model` 开放白名单内模型（跨衣柜切换返回 `model-not-allowed`）。
- **未命中规则的伙伴**：保持原有自由浏览并挑选全服目录的行为不变；若绑定模型不存在于目录，不阻塞 `join()`，隔离报错一次并在 `mc-world-view` 提示。

同步命令示例：

```bash
npm run build
node scripts/sync-ysm-datapack.mjs \
  --custom-dir=D:\games\mc-ysm\config\yes_steve_model\custom \
  --datapack-dir=D:\games\mc-ysm\world\datapacks\wisp_ysm_auto
```

同步完成后，在运行中的 MC 1.21.1 服务端控制台依次执行 `ysm model reload` 与 `reload`（并可用 `trigger wisp_ysm_pick set 1` 做实服探针验证），再将插件配置项 `ysmCatalogPath` 指向生成的 `wisp-ysm-catalog.json`。

---

## 十三、YSM 动作轮盘同步与情境情绪表达

> **验证状态**：未加密文件夹/`.zip` 解析、加密 `.ysm` `<animation-extra>` 诚实降级、双 `/trigger` 数据包、慢脑 `mc_play_ysm_emote` 与沙箱 `api.actions.emote` 原版回退闭环已由离线回归套件 `MC15`（`tests/mc-ysm-emote-sync.mjs`）验证通过；MC 1.21.1 + YSM 2.6.5 真实服务端 `/ysm play @s "<animId>"` / `/trigger wisp_ysm_emote` 端到端链路属 **「实服端到端链路暂未实测验证」**。

在 Option A 的 `wisp-ysm-catalog.json` + 非 OP `/trigger` 基础上，为支持伙伴按当前模型真实能力展示轮盘额外动作：

1. **三类模型来源的模型感知读取**：
   - **未加密文件夹 / 单模型 `.zip`**：安全读取 `ysm.json`、`lang/zh_cn.json` / `lang/en_us.json` 与 `animations/extra.animation.json`，跳过 `#` 子菜单与无对应动画的配置按钮，提取真实中文/英文名称、`loop`（含 `"hold_on_last_frame"`）与 `animation_length`，保留模型各自专属槽位（例如不同模型上同为 `extra0` 可能分别代表不同动作）；
   - **加密 `<format> 32` `.ysm`**：仅在 16 KiB 明文 `[ Source SHA-256 ]` 节识别 `<animation-extra>` 标志，在未提供 `--emote-meta=<json>` sidecar 时仅提供 `extra0..extra7` 并诚实标记 `labeled: false`，**严禁**套用 `default` 模型标签误导；传入 `--emote-meta` 时可由运营者为各模型叠加真实标签、别名与 `semanticTag`；
   - **压缩包安全守卫**：拒绝符号链接、路径穿越与超出 32 MiB / 512 条目 / 1 MiB 单文件解压上限的 Zip 炸弹。
2. **双计分板 `/trigger` 数据包与受控自动停止（Option S1）**：
   - `sync-ysm-datapack.mjs` 新增 `--emote-objective=<name>`（默认 `wisp_ysm_emote`，不得与 `--objective` 相同）、`--emote-stop-id=<int|none>`（默认 `999`，对应 `ysm play @s stop`）、`--emote-meta=<file>`、`--default-model-dir=<dir>` 与 `--no-emotes`；
   - 插件对所有 YSM 动作播放挂接可取消的有界自动停止定时器（到期发出 `stop` 清除服务端持久化动画状态，避免无 YSM 客户端的 bot 在玩家进出区块时反复重放或循环锁死），并在切模、`halt`、`death`、`spawn` / `respawn` 与 `leave` 时立即取消清理。
3. **条件工具挂载与情境安全退化（Option A + Option B1）**：
   - 入服预热目录后，仅当目录包含有效 `emoteObjective` 与非空 `emotes` 时才额外挂载 `mc_play_ysm_emote`（未配置保持 `11` 工具，纯选模 / `--no-emotes` 保持 `13` 工具）；
   - `mc-world-view` 仅在启用目录时按当前装备模型刷新真实可用动作（或未标注/无动作诚实提示）；
   - 沙箱 `api.actions.emote({ kind?, ysmEmote?, durationMs?, position?, handle? })` 仅当当前模型存在 `labeled !== false` 的语义匹配或显式已校验 `ysmEmote` 时走 `lookAt` + `/trigger`（不叠蹲伏），遇到未标注加密模型、缺失匹配、冷却或非急停发包失败时自动退回原版 `crouch_nod` / `crouch` / `nod` / `jump_cheer`。

启用动作轮盘的同步命令示例：

```bash
npm run build
node scripts/sync-ysm-datapack.mjs \
  --custom-dir=D:\games\mc-ysm\config\yes_steve_model\custom \
  --datapack-dir=D:\games\mc-ysm\world\datapacks\wisp_ysm_auto \
  --default-model-dir=D:\games\mc-ysm\config\yes_steve_model\builtin\default \
  --emote-objective=wisp_ysm_emote \
  --emote-stop-id=999
```
