---
name: mc-aesthetics-core
description: Minecraft 建筑通用美学与渲染自审核心规范：四步工作法、三层立面纵深、留白原则、PAL 调色板字典与多风格色板配方、以及看图自审清单（必读）。
---

# MC 建筑通用美学与渲染自审核心规范

## 1. 四步工作法（先体块后细节，切忌先糊一面平墙）
1. **需求与尺度定桩**：先列功能区与最小尺寸。常用舒适尺度：单层净高 **3–4 格**（含楼板层高 4–5 格），门洞 `1×2`（正门或大厅可用 `2×3` 拱门），主走廊宽 `≥ 2` 格，楼梯每升 1 格水平进 1 格。**优先奇数外宽**（如 7、9、11、13），门窗、屋脊与山花才能严格居中对称。
2. **体块剪影先行**：不要做光秃秃的矩形鞋盒。优先用主次体量组合——**一个主体 + 偏低侧翼/门廊雨棚/烟囱/露台**（L 型、T 型或错层），确保远看轮廓有高低起伏和明确入口指引。
3. **三层立面纵深**：确认外墙绝不平铺。**每面外墙至少做出三层凹凸层次**：
   - **退进层（-1 格）**：窗玻璃板 `*_glass_pane` 退进 1 格，或墙板整体缩在原木柱框内侧；
   - **主墙面（0 格）**：单一主色调墙面（白桦/橡木板、砂岩、石砖等），保持适当**留白（negative space）**，不要满墙贴满杂乱按钮/活板门；
   - **外凸层（+1 格）**：四角与长墙中段（间距 3–5 格）竖起原木/去皮原木外框柱、石质基座勒脚（基础厚重感）、屋檐外挑 1 格、窗下倒置半砖/楼梯窗台与活板门百叶。
4. **地形融合与收口**：建筑不是贴纸，要“长在地面上”。坡地用石基/挡土墙顺坡插到底（`input.kit.columnToGround`），入口配踏步和小路衔接，周边点缀 1–2 种绿植（树叶+木桩芯/花盆/甜浆果丛）与灯笼照明。

## 2. 调色板字典（`PAL`）与克制配色铁律
在 `generate(input)` 顶部统一声明 `const PAL = { base, frame, wall, roof, roofTrim, floor, glass, accent, light }`，严禁满脚本散落硬编码方块名。

- **三色主层级（2 主材系 + 1 点缀色 + 1 光源）**：
  - **底座/地基（最重/最深）**：圆石、石砖、深板岩砖、泥砖；
  - **框架/柱梁（中深对比）**：去皮云杉/深色橡木/橡木原木（`axis: "y"` 立柱，`axis: "x"/"z"` 横梁）；
  - **墙面（明亮/干净大面积）**：白桦木板、橡木板、方解石、白色陶瓦、砂岩等；
  - **屋顶（鲜明对比剪影）**：颜色必须明显区分于墙面（浅墙配深顶如云杉/深色橡木/深板岩，暖墙配冷顶如暗海晶/石砖/氧化铜）。
- **风化/纹理混搭靠“位置逻辑”，不靠随机胡椒面**：
  - 重色/苔石（`mossy_stone_bricks` / `mossy_cobblestone`）只放在**贴地层、靠水边、屋檐阴影下**；
  - 裂纹砖（`cracked_stone_bricks`）成簇零星点缀在承重转角与旧墙段；
  - **窗洞直接开在主墙面上**，配同色系或深色活板门百叶、窗下倒扣半砖窗台，**严禁在木墙窗洞周围乱糊一圈突兀圆石**。
- **周边统一原则**：如果 `input.neighborBlueprints` 或周边已有玩家主屋，优先延续相近的底座石材和木料色系（提取 1–2 个标志性元素呼应，而非复制）。

### Java 1.21 常用风格色板速查
| 风格 | 底座 | 柱框 | 墙面 | 屋顶 | 点缀/灯光 |
| --- | --- | --- | --- | --- | --- |
| 田园白桦橡木 | `stone_bricks` / `cobblestone` | `oak_log` | `birch_planks` | `spruce_stairs` 或 `oak_stairs` | `oak_trapdoor` / `lantern` |
| 北欧云杉石砖 | `stone_bricks` + `cobblestone` | `stripped_spruce_log` | `spruce_planks` 或 `oak_planks` | `deepslate_tile_stairs` | `spruce_fence` / `lantern` |
| 中世纪半木 | `cobblestone` + `mossy_cobblestone` | `dark_oak_log` | `white_terracotta` / `birch_planks` | `dark_oak_stairs` + `spruce_stairs` | `bricks` 烟囱 / `lantern` |
| 东亚亭台 | `stone_bricks` / `smooth_stone` | `dark_oak_log` / `mangrove_log` | `calcite` / `birch_planks` | `deepslate_tile_stairs` / `dark_oak_stairs` | `lantern` + 栅栏花窗 |
| 港湾海滨 | `stone_bricks` | `stripped_oak_log` | `birch_planks` / `sandstone` | `spruce_stairs` / `warped_stairs` | `oak_fence` / `chain` + `lantern` |
| 实用工坊农庄 | `cobblestone` | `oak_log` | `oak_planks` | `spruce_stairs` | `barrel` / `composter` / `hay_block` |

## 3. 3D 渲染视觉自审清单（Rubric）
`mc_blueprint_draft` 通过后会自动附四宫格图；建议至少补一次 `mc_blueprint_camera(view="six_views", includeTerrain=true)`（有室内时配合 `mc_blueprint_slice` 切掉屋顶俯视），逐条核对：
- **剪影与比例**：屋顶高度是否占整体视觉约 35%–50%？是否显得矮胖像扁盒或头重脚轻？
- **立体纵深**：有没有超过 `3×3` 完全无框、无窗、无装饰的死板平墙？
- **屋顶细节**：挑檐是否外伸 1 格？楼梯 `facing` 方向是否全朝屋脊高背（无竖直背板朝外）？有无同一高度并排搓衣板？
- **座椅朝向**：用楼梯 `*_stairs` 做长椅/沙发时，`facing` 指向**椅背**（与坐姿面向相反 180°），确认椅背背向风景/桌子而非反摆。
- **入口识别度**：从正面一眼能否认出门在哪里？（门廊雨棚/台阶/两侧灯笼或火把）
- **地形与净空**：柱脚/墙基是否完全落地不悬空？门窗有没有被土坡埋住？室内头顶净空 `≥ 2`（建议 `≥ 3`）格？
- **照明与安全**：室内外暗角是否有灯笼/火把防刷怪，且全部合法依附实心格？
- 发现小瑕疵优先用 `mc_blueprint_patch` 局部微调，不要动辄推翻重写整份脚本。
