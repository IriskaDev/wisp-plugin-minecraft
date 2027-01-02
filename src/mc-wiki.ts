/**
 * Minecraft 1.21.1 只读游戏百科 / Wiki 检索器（100% 与 Goal 系统解耦）。
 *
 * 定位：
 *   - 为 `GamePlaybookProvider.search(entityId, query)` 提供结构化百科检索，
 *     让 LLM 在不清楚配方、材料来源、加工方式、工具阶梯或机制限制时可自由查资料，
 *     并独立通过内核 `play_set_goal` 规划自己的目标实现链。
 *   - 严格禁止直接 `import 'minecraft-data'`；动态配方、掉落来源与食物数值一律通过
 *     `McRegistryView`（来自运行时 `bot.registry`）+ 本地 `formatMcReadableItemName` /
 *     `findMcIdsByCnKeyword` 组装。
 */

import {
  PLAY_PLAYBOOK_QUERY_MAX_CHARS,
  PLAY_PLAYBOOK_SEARCH_MAX_ENTRIES,
  type PlaybookSearchEntry,
  type PlaybookSearchResult,
  type PlaybookSection,
} from '@wisp/play-api';
import {
  clampMcCodepoints,
  findMcIdsByCnKeyword,
  formatMcReadableItemName,
  formatMcReadableName,
  sanitizeMcSingleLineText,
} from './perception/narrative.js';
import type { McRegistryRecipeEntry, McRegistryView } from './primitives/world.js';

export interface McVersionRange {
  readonly min?: string;
  readonly max?: string;
}

/** 解析 MC 主/次/修订版本号（缺省修订号补 0），无法解析返回 `null`。 */
export function parseMcSemver(raw: string | null | undefined): readonly [number, number, number] | null {
  if (typeof raw !== 'string') return null;
  const m = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(raw.trim());
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = m[3] !== undefined ? Number(m[3]) : 0;
  if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) {
    return null;
  }
  return [major, minor, patch];
}

function compareMcSemver(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
): number {
  if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
  if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
  if (a[2] !== b[2]) return a[2] < b[2] ? -1 : 1;
  return 0;
}

/** 判断协商得到的服务端版本是否命中条目的版本区间（无区间声明视为通用；有区间但版本未知时严格隐藏）。 */
export function matchesMcVersionRange(
  serverVersion: string | null | undefined,
  range?: McVersionRange,
): boolean {
  if (range === undefined || (range.min === undefined && range.max === undefined)) {
    return true;
  }
  const parsed = parseMcSemver(serverVersion);
  if (parsed === null) return false;
  if (range.min !== undefined) {
    const minVer = parseMcSemver(range.min);
    if (minVer === null || compareMcSemver(parsed, minVer) < 0) return false;
  }
  if (range.max !== undefined) {
    const maxVer = parseMcSemver(range.max);
    if (maxVer === null || compareMcSemver(parsed, maxVer) > 0) return false;
  }
  return true;
}

interface CuratedWikiDoc {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly content: string;
  readonly aliases: readonly string[];
  readonly relatedSections: readonly string[];
  readonly versions?: McVersionRange;
}

const CURATED_MC_WIKI: readonly CuratedWikiDoc[] = [
  {
    id: 'furnace',
    title: '熔炉 (furnace) 合成、放置与烧炼',
    summary: '需要 8 个圆石（cobblestone）在 3×3 工作台合出，可把生肉烤熟或烧炼粗矿锭。',
    content: [
      '配方：圆石 ×8 围一圈（中间留空）-> 熔炉 ×1（需在 3×3 工作台合成）。',
      '放置与烧炼：合成出 furnace 后可用 mc_run_behavior(place_utility, { itemName: "furnace" }) 放到地面，再用 smelt_item 装入原料和燃料（煤炭、木炭或木板/原木）。',
      '前置链路提示：若身上缺圆石 -> 用木镐/石镐挖掘石头(stone)或圆石(cobblestone)；若无工作台 -> 用 4 块木板合成 crafting_table 并放下。',
    ].join('\n'),
    aliases: ['熔炉', '石炉', '烤炉', 'furnace', '烧炼', '烤肉炉', '炉子'],
    relatedSections: ['survival_tools_and_crafting', 'collaboration_navigation_and_sleep'],
  },
  {
    id: 'crafting_table',
    title: '工作台 (crafting_table) 制作与用途',
    summary: '任意木板 ×4 即可 2×2 随身合成工作台，解锁 3×3 配方（镐、剑、熔炉、床、盾牌、箱子等）。',
    content: [
      '配方：1 块原木 -> 4 块木板（2×2 背包直接合）；4 块木板 -> 1 个工作台（2×2 背包直接合）。',
      '使用方式：craft_item / ensure_tools 发现需要 3×3 工作台时会自动查找附近工作台或放出身上的工作台；也可手动调用 place_utility({ itemName: "crafting_table" }) 放下。',
    ].join('\n'),
    aliases: ['工作台', '合成台', 'crafting_table', 'crafting', '台子', '做工作台'],
    relatedSections: ['survival_tools_and_crafting'],
  },
  {
    id: 'cobblestone',
    title: '圆石 (cobblestone) 与石头获取条件',
    summary: '用木镐或更高级镐挖掘石头(stone)或深板岩/圆石获得；空手或用斧铲挖石头不会掉落圆石。',
    content: [
      '获取规则：石头(stone) 必须用木镐(wooden_pickaxe)及以上工具开采，挖掘后会掉落圆石(cobblestone)；deepslate 掉落深板岩圆石(cobbled_deepslate)，同样可用于做熔炉和石质工具。',
      '采掘动作：可调用 mc_run_behavior("gather") 采集，或用 mc_run_behavior("mine_visible_block", { blockName: "stone", count: 8 }) 一次采多块石料（附近可采资源见世界视野）。',
    ].join('\n'),
    aliases: ['圆石', '石头', '石料', '石块', 'cobblestone', 'stone', 'cobbled_deepslate', '挖石头', '采石'],
    relatedSections: ['survival_tools_and_crafting'],
  },
  {
    id: 'wood_chain',
    title: '原木 -> 木板 -> 木棍 基础木料链',
    summary: '空手或斧头砍树得原木(log)；1 原木合 4 木板(planks)；2 木板竖排合 4 木棍(stick)。',
    content: [
      '配方梯级：',
      '1. 砍伐任意树干（橡木 oak_log、云杉 spruce_log、白桦 birch_log 等）取得原木（空手可挖，用斧更快）。',
      '2. 1 原木 -> 4 木板（2×2 即可）。',
      '3. 2 木板 -> 4 木棍（2×2 即可）。',
      '常用产出：4 木板 = 1 工作台；3 木板 + 2 木棍 = 木镐；6 木板 = 3 扇木门；8 木板 = 1 箱子。',
    ].join('\n'),
    aliases: ['原木', '木头', '木板', '木棍', '砍树', 'log', 'planks', 'stick', 'oak_log', 'wood'],
    relatedSections: ['survival_tools_and_crafting'],
  },
  {
    id: 'tools_progression',
    title: '工具阶梯：木镐 -> 石制全套 -> 铁制工具与盾牌',
    summary: '工具决定能挖什么矿：木镐挖石头和煤；石镐挖铁矿；铁镐挖金/钻/红石；ensure_tools 可按材料自动升级，无附魔铁/石/木工具可用到自然碎裂或 2×2 二合一。',
    content: [
      '关键工具前置（均需 3×3 工作台）：',
      '- 木镐 (wooden_pickaxe)：3 木板 + 2 木棍（解锁圆石与煤矿石）。',
      '- 石镐 (stone_pickaxe)：3 圆石 + 2 木棍（解锁铁矿石等）。',
      '- 铁镐 (iron_pickaxe)：3 铁锭 + 2 木棍（解锁金/钻石/红石矿）。',
      '- 石剑 / 石斧 / 石铲：防身打怪、砍树、挖土砂。',
      '耐久规则：仅钻石/下界合金与附魔工具在剩余耐久 <= 3 时自动锁停防碎；普通无附魔铁/石/木工具不锁死，可用到碎或两把同类受损工具调 craft_item({ mode: "repair" }) 在 2×2 格二合一。',
      '执行方式：备齐原木或圆石/铁锭后直接调用 ensure_tools，或用 craft_item 指定单个工具物品名。',
    ].join('\n'),
    aliases: [
      '镐', '镐子', '木镐', '石镐', '铁镐', '剑', '石剑', '斧', '铲', '工具',
      'pickaxe', 'wooden_pickaxe', 'stone_pickaxe', 'iron_pickaxe', 'sword', 'axe', 'shovel', 'ensure_tools',
    ],
    relatedSections: ['survival_tools_and_crafting'],
  },
  {
    id: 'shield',
    title: '盾牌 (shield) 制作与格挡防身',
    summary: '6 块木板 + 1 个铁锭在工作台合出盾牌，副手持有可显著提升打怪容错与护主生存率。',
    content: [
      '配方：木板 ×6 + 铁锭 ×1 -> 盾牌 ×1（需 3×3 工作台）。',
      '使用方式：合出后可由 ensure_tools 或 equip_item 装备到副手(off-hand)，遇远程骷髅或近战怪物反射与协战会自动举盾防御。',
    ].join('\n'),
    aliases: ['盾牌', '盾', 'shield', '防御'],
    relatedSections: ['survival_tools_and_crafting', 'safety_guardrails'],
  },
  {
    id: 'fuel_and_coal',
    title: '熔炉燃料与木炭/煤炭获取',
    summary: '挖煤矿石直接得煤炭(coal)；没有煤炭时可用熔炉拿木板当燃料烧原木制木炭(charcoal)，或直接用木板/原木作燃料。',
    content: [
      '常见安全燃料与烧炼个数：',
      '- 煤炭 (coal) / 木炭 (charcoal)：每块可烧 8 个物品（性价比最高）。挖煤矿石 (coal_ore) 用木镐及以上即可掉落煤炭。',
      '- 原木 / 木板：每块可烧 1.5 个物品（应急缺煤时可直接当燃料，也可 1 原木烧出 1 木炭滚雪球）。',
      'smelt_item 严禁拿工具、武器、护甲、食物等贵重物当燃料。',
    ].join('\n'),
    aliases: ['燃料', '煤炭', '煤', '煤矿', '木炭', 'coal', 'charcoal', 'coal_ore', 'fuel'],
    relatedSections: ['survival_tools_and_crafting'],
  },
  {
    id: 'torch',
    title: '火把 (torch) 制作与防刷怪照明',
    summary: '1 煤炭或木炭 + 1 木棍 = 4 支火把（2×2 背包即可合成），用于插亮庇护所与夜路防止刷怪。',
    content: [
      '配方：煤炭(coal) 或 木炭(charcoal) ×1 + 木棍(stick) ×1 -> 火把(torch) ×4（2×2 背包即可合出）。',
      '动作：携带火把后调用 place_torches 可在附近暗处插把照明；build_temp_shelter 也会在庇护所内顺手插火把。',
    ].join('\n'),
    aliases: ['火把', '照明', '插火把', '光线', 'torch', 'place_torches'],
    relatedSections: ['collaboration_navigation_and_sleep'],
  },
  {
    id: 'raw_meat_and_cooking',
    title: '生肉来源、安全食用与熔炉烤熟',
    summary: '生牛肉/生猪排/生羊肉/生鸡肉不可生吃（生鸡肉会中毒且回饱很少），应放入熔炉用 smelt_item 烤成高饱和熟肉后再吃。',
    content: [
      '生肉来源：狩猎野外牛(cow)、猪(pig)、羊(sheep)、鸡(chicken)、兔(rabbit)可得对应生肉（可用 mc_run_behavior("forage") 或 hunt_animal 受控狩猎，严禁伤害玩家或带名牌/拴绳/围栏家畜）。',
      '烤熟对应：beef -> cooked_beef（熟牛肉，回 8 饱食），porkchop -> cooked_porkchop，mutton -> cooked_mutton，chicken -> cooked_chicken，rabbit -> cooked_rabbit，cod/salmon -> cooked_cod/cooked_salmon。',
      '烧炼前置：需要附近有熔炉（无炉需 8 圆石在工作台合 furnace 并用 place_utility 放下）+ 燃料（煤炭/木炭/木板/原木），凑齐后调用 smelt_item。',
    ].join('\n'),
    aliases: [
      '生肉', '生牛肉', '生猪排', '生羊肉', '生鸡肉', '生兔肉', '生鱼',
      '熟肉', '熟牛肉', '熟牛排', '熟猪排', '熟羊肉', '熟鸡肉', '烤肉', '做熟', '烤熟',
      'beef', 'cooked_beef', 'porkchop', 'cooked_porkchop', 'mutton', 'cooked_mutton',
      'chicken', 'cooked_chicken', 'rabbit', 'cod', 'salmon', '打猎', '猎物',
    ],
    relatedSections: ['modes_overview', 'survival_tools_and_crafting'],
  },
  {
    id: 'eating_and_healing',
    title: '进食补饱食度与自然回血机制',
    summary: '饱食度 >= 18 才会自然缓慢回血，<= 6 无法疾跑；手上有熟食但血不满/有点饿时可主动调 eat_food，生肉不可直接吃。',
    content: [
      '饥饿与回血规则：',
      '- 饱食度 (food) 上限 20：>= 18 时才能靠饱和度/饱食度自然回血；<= 6 无法疾跑；= 0 开始扣血。',
      '- 饥饿感知与自主进食：插件不再在后台自动吃东西，由角色自主决定是否通过 mc_run_behavior(eat_food) 或战斗战术 api.actions.eat 进食；当 food <= 6（无法疾跑）或 <= 2（极饿）时会收到低噪饥饿提醒，背包缺少安全食物时则在 <= 8 / <= 6 / <= 2 分级提醒。',
      '- 主动进食：包里有熟食想主动吃满回血或补体力时，直接调用 mc_run_behavior(eat_food)。生肉不列入常规安全食谱，非应急更推荐先烤熟或吃面包/苹果/胡萝卜等。',
    ].join('\n'),
    aliases: ['吃', '进食', '吃东西', '饿了', '饥饿', '饱食度', '回血', '掉血', '食物', '吃肉', 'eat', 'eat_food', 'food', 'health', 'heal'],
    relatedSections: ['safety_guardrails', 'modes_overview'],
  },
  {
    id: 'crops_and_bread',
    title: '农作物采收与面包 (bread) 合成',
    summary: '成熟小麦 ×3 -> 面包 ×1；甜浆果丛可直接采摘；农田收割用 forage 会自动补种且不毁坏耕地。',
    content: [
      '常见素食食物：',
      '- 小麦 (wheat) ×3 横排 -> 面包 (bread) ×1（需工作台，回 5 饱食）。',
      '- 胡萝卜 (carrot)、烤马铃薯（potato 入炉烤成 baked_potato）、苹果（橡树叶掉落）、甜浆果（sweet_berries）。',
      '纪律：严禁踩踏或挖掘玩家耕地（farmland），forage 会只收成熟作物并尝试补种。',
    ].join('\n'),
    aliases: ['面包', '小麦', '胡萝卜', '马铃薯', '土豆', '甜浆果', '苹果', '农作物', 'bread', 'wheat', 'carrot', 'potato', 'apple', 'sweet_berries'],
    relatedSections: ['modes_overview', 'safety_guardrails'],
  },
  {
    id: 'iron_progression',
    title: '铁矿石采集与烧炼铁锭 (iron_ingot)',
    summary: '至少需要石镐挖掘铁矿得粗铁/铁矿，再放入熔炉烧炼得铁锭(iron_ingot)；矿石分布高度随游戏版本不同而变化。',
    content: [
      '前置链条：木镐挖圆石 -> 合石镐(stone_pickaxe) -> 挖铁矿得粗铁/铁矿 -> 放入熔炉用 smelt_item 烧出铁锭(iron_ingot)。',
      '注意：用木镐或空手挖铁矿石会直接白费、不掉落物品（插件会返回 insufficient_tool_tier）。',
    ].join('\n'),
    aliases: ['铁矿', '铁矿石', '粗铁', '铁锭', 'iron_ore', 'raw_iron', 'iron_ingot', '炼铁', '铁'],
    relatedSections: ['survival_tools_and_crafting'],
  },
  {
    id: 'bed_and_wool',
    title: '床 (bed) 制作、夜晚跳过与下界禁用红线',
    summary: '3 块同色羊毛 + 3 块任意木板 = 1 张床（需工作台）；仅可在主世界夜晚/雷暴通过 sleep_in_bed 入睡，下界/末地躺床会直接爆炸。',
    content: [
      '配方：同色羊毛 (wool) ×3 + 任意木板 ×3 -> 床 (需 3×3 工作台)；羊毛来自羊(sheep)身上用剪刀剪或击杀掉落。',
      '行动规则：用 sleep_in_bed 寻床入睡；build_temp_shelter 也会在夜晚携带同色羊毛和木板时自动尝试做床放置并入睡。下界(the_nether)/末地(the_end)绝对禁睡！',
    ].join('\n'),
    aliases: ['床', '羊毛', '睡觉', '过夜', '入睡', '天黑', 'bed', 'wool', 'sleep', 'sleep_in_bed'],
    relatedSections: ['collaboration_navigation_and_sleep'],
  },
  {
    id: 'shelter_and_night',
    title: '夜晚避险与真正建造临时庇护所',
    summary: '夜晚/黄昏无封闭掩体应在野外远离玩家建筑建小屋或挖山洞（最少 13 块实体方块或 4 根原木即可建无门紧凑屋，有山坡也可挖 1×2×2/2×2×3 洞），勿在树荫/细雪/浅坑冒充屋内。',
    content: [
      '庇护所判断标准：封闭庇护所要求头顶连续有顶盖且至少三面在 4 格内有实墙封围；仅头顶一块方块、树冠或细雪坑不能挡怪。',
      '自己造小屋/挖洞的材料前置（四档自动适配，不足 13 块时不会浪费合成）：',
      '- 紧凑无门密封屋（最低预算）：13 个实体方块（原木/木板/圆石/泥土/雪块等，4 根原木可拆 16 木板），直接封闭围成 1×1 防怪掩体。',
      '- 紧凑带门小屋：15 个建筑方块 + 1 扇木门（无工作台同木种 25 块 / 有工作台 21 块），含门框两侧防斜缝立柱。',
      '- 标准外观 3×3 小屋：23 个建筑方块 + 1 扇木门（无门 25 块），围成 1×1 内室单人避难格挡怪，空间较紧凑，不可在室内同时放置床与工作台。',
      '- 挖山壁避难洞（preferBurrow: true）：优先在山体挖 2×2×3（或陡坡紧凑 1×2×2）洞穴并仅封洞口（遇石头/煤矿需木镐，铁/铜矿脉需石镐）。',
      '参数提示：若周围只有半遮蔽地形而想强制新建，调用 build_temp_shelter 时可传 { allowExistingCover: false, forceBuild: true }；若连 13 块都不够，先砍 4 根以上原木或挖够圆石/泥土。',
    ].join('\n'),
    aliases: ['庇护所', '小屋', '房子', '盖房子', '搭小屋', '避难所', '夜晚', '黄昏', '刷怪', 'shelter', 'build_temp_shelter', 'night'],
    relatedSections: ['collaboration_navigation_and_sleep', 'modes_overview'],
  },
  {
    id: 'chest_and_barrel',
    title: '箱子 (chest) 制作与存取协作',
    summary: '8 块木板围一圈在工作台合出箱子；store_or_fetch_chest 支持查看、存物与从箱内取物资（严禁破坏玩家容器）。',
    content: [
      '配方：任意木板 ×8 -> 箱子 ×1（3×3 工作台）。',
      '行动规则：用 store_or_fetch_chest 可查看、存物或从玩家/自放的箱子与木桶拿东西（批量存箱默认保留工具、武器、盾牌与安全食物；mode:"store" 不指定坐标时会自动优先放入已有同类物品或贴有对应告示牌的箱子；mode:"organize" 会扫描附近多个箱子多趟跨箱归类、合并零散堆叠并逐箱排整齐，仅借用空背包格中转、绝不收走随身装备与原背包物品）。禁止挖掘非自身放置的箱子或木桶！',
    ].join('\n'),
    aliases: ['箱子', '木桶', '存东西', '取东西', '仓库', 'chest', 'barrel', 'store_or_fetch_chest'],
    relatedSections: ['safety_guardrails', 'collaboration_navigation_and_sleep'],
  },
  {
    id: 'door',
    title: '木门 (door) 制作与受控开关规则',
    summary: '6 块同色木板在工作台合出 3 扇木门；木门/栅栏门可用系统受控通过，铁门只能红石开启禁止强拆。',
    content: [
      '配方：同种木板 ×6（2 列 × 3 行）-> 木门 ×3（3×3 工作台）。',
      '通行规范：寻路经过木门/铜门时可直接开关；围栏与栅栏门默认绕行不进入（明确要进入围栏内请传 allowFenceGates: true 或先用 interact_block 开门）；铁门 (iron_door) 无法手开且禁止翻墙破墙。',
    ].join('\n'),
    aliases: ['门', '木门', '铁门', '栅栏门', 'door', 'oak_door', 'iron_door'],
    relatedSections: ['collaboration_navigation_and_sleep'],
  },
  {
    id: 'scaffolding',
    title: '脚手架 (scaffolding) 合成、攀爬与建筑施工',
    summary: '6 根竹子 + 1 根线在 3×3 工作台合出 6 个脚手架；跳跃向上爬、潜行向下落，拆掉最底层即可整柱塌落回收；造高处建筑时会自动优先使用。',
    content: [
      '配方：竹子(bamboo) ×6 + 线(string) ×1 -> 脚手架(scaffolding) ×6（需 3×3 工作台）。',
      '使用方式：可调 craft_item({ itemName: "scaffolding", count: 6 }) 合成，或带着竹子和线跑 build_blueprint 遇高处目标时自动合成；pillarScaffold 会优先拿脚手架并在完工后自动收走。',
      '攀爬与力学：在脚手架中按跳跃向上爬、按潜行下落；垂直方向无限叠加，水平悬空最多延伸 6 格（第 7 格会掉落），勿拿它直接跨岩浆或当水下垫脚。',
    ].join('\n'),
    aliases: ['脚手架', '竹子', '搭架子', 'scaffolding', 'bamboo', 'string'],
    relatedSections: ['survival_tools_and_crafting', 'collaboration_navigation_and_sleep'],
  },
  {
    id: 'tool_repair_and_anvil',
    title: '工具修理：2×2 免费二合一、砂轮与铁砧',
    summary: '无附魔受损工具可在背包 2×2 合成格免费二合一并额外多 +5% 耐久（调用 craft_item({ mode: "repair", itemName? })）；附魔装备必须用铁砧修以免洗掉附魔。',
    content: [
      '1. 背包 2×2 免费二合一（无工作台/无铁砧）：任意两把同材质、同种类的无附魔受损工具（如两把快坏的铁镐）可直接合并为一把，耐久为两者剩余耐久之和再加最大耐久 5%，省出背包格且零额外消耗。调用 craft_item({ mode: "repair", itemName? }) 即可；严禁对附魔工具使用 2×2 合并（会洗掉全部附魔）。',
      '2. 砂轮 (grindstone)：2 木棍 + 1 石台阶 + 2 木板，可合并物品并洗去普通附魔返还经验。',
      '3. 铁砧 (anvil)：3 块铁块 + 4 铁锭（共 31 铁锭），可修复带附魔工具/护甲、叠加附魔书或刻字改名；调用 use_anvil({ mode: "combine", itemName, secondItem, newName? }) 即可（穿在身上的护甲/副手会自动先脱进背包处理再穿回，需留出 1 个空位）。若只想脱下穿戴装备，可调 equip_item({ mode: "unequip", destination / itemName })；想把身上装备直接丢给同伴也可直接调 drop_to_player。无附魔普通工具不值得专门造铁砧修复。',
    ].join('\n'),
    aliases: ['修工具', '修理', '二合一', '合并', '残血镐', '铁砧', '砂轮', 'anvil', 'grindstone', 'repair'],
    relatedSections: ['survival_tools_and_crafting'],
  },
  {
    id: 'enchanting_and_bookshelves',
    title: '附魔台 (enchanting_table) 与 15 书架满级布局',
    summary: '4 黑曜石 + 2 钻石 + 1 书合成附魔台；周围隔 1 格空气环摆 15 个书架即可解锁 30 级附魔，附魔需配合青金石。',
    content: [
      '配方：附魔台 = 黑曜石 ×4 + 钻石 ×2 + 书 ×1；书 = 纸(甘蔗 ×3) ×3 + 皮革 ×1；书架 = 木板 ×6 + 书 ×3。',
      '满级条件：附魔台与 15 个书架之间保持恰好 1 格空气（不可插火把/地毯阻挡），即可开出 30 级最高附魔，操作时随身带青金石 (lapis_lazuli) 与经验等级。',
    ].join('\n'),
    aliases: ['附魔', '附魔台', '书架', '青金石', '书', '皮革', '甘蔗', 'enchant', 'enchanting_table', 'bookshelf', 'lapis_lazuli'],
    relatedSections: ['survival_tools_and_crafting'],
  },
  {
    id: 'farming_and_livestock',
    title: '种植、甘蔗与牧场动物繁殖',
    summary: '牛羊喂小麦、猪喂胡萝卜/马铃薯/甜菜根、鸡喂种子；甘蔗必须种在紧邻水格的泥土或沙子上，耕地需在水平 4 格内有水湿润。',
    content: [
      '动物繁殖饲料：牛/羊 -> 小麦 (wheat)；猪 -> 胡萝卜/马铃薯/甜菜根；鸡 -> 任意作物种子。繁殖前先围好栅栏与栅栏门防止动物走失，出入随手关门。',
      '种植条件：农作物耕地需水平 4 格同层或高 1 格有水源保持湿润，光照 >= 9（夜间旁边插火把）；甘蔗 (sugar_cane) 只能放在紧贴水的泥土/草方块/沙子上。',
    ].join('\n'),
    aliases: ['繁殖', '喂食', '养殖', '牧场', '甘蔗', '耕地', '小麦', '牛', '羊', '猪', '鸡', 'breeding', 'sugar_cane', 'farmland'],
    relatedSections: ['modes_overview', 'safety_guardrails'],
  },
  {
    id: 'name_tag_and_anvil',
    title: '命名牌 (name_tag) 必须先在铁砧刻字',
    summary: 'Java 版命名牌直接右键生物不会弹出输入框！必须先在铁砧里消耗 1 级经验改成目标名字，再持改好名的命名牌对生物右键（调 interact_entity）。',
    content: [
      '重要规则（Java 版）：空白命名牌对着生物右键不会弹任何输入框，对着已驯服的狼/猫用还会误变成切换坐下/站起。',
      '正确步骤：① 准备铁砧（3 铁块 + 4 铁锭，共 31 铁锭）和至少 1 级经验；② 调用 use_anvil({ mode: "rename", itemName: "name_tag", newName: "想要的名字" })（默认只拆 1 张命名牌刻字，不会浪费整组）；③ 拿改好名的命名牌调 interact_entity({ species/handle, itemName: "name_tag" })（会自动优先挑选已刻字的命名牌）。',
    ].join('\n'),
    aliases: ['命名牌', 'name_tag', 'name tag', '刻字', '改名', '起名', '命名', '给狼改名', '给宠物改名', '铁砧改名'],
    relatedSections: ['survival_tools_and_crafting', 'free_play'],
  },
  {
    id: 'boat_rowing_and_seats',
    title: '小船合成、主副驾座位与划船（ride_vehicle）',
    summary: '5 块同种木板可合 1 条小船；双人船先上者为主驾负责掌舵划船，后上者为副驾乘船随行。主驾位可直接调 follow_player / goto_position / ride_vehicle({ mode: "row" }) 划船。',
    content: [
      '小船操作规则（Java 1.21.1）：',
      '- 放船/上船/下船：调 ride_vehicle({ mode: "auto" | "place_and_board" | "board" | "dismount" })；',
      '- 主驾与副驾：双人船最多坐 2 名玩家/实体，第一个上船的是主驾（passengers[0]）才能控制船向和划桨，第二个上船的是副驾只能随船同行；',
      '- 划船前进：身处主驾位时，直接调 follow_player、goto_position 或 ride_vehicle({ mode: "row", direction/position/targetName, autoDismountAtShore: true }) 即可真实划船并挥桨（靠岸或遇陆地可自动下船）。',
    ].join('\n'),
    aliases: ['小船', '划船', '船', '木筏', '主驾', '副驾', '乘船', '上船', '下船', 'boat', 'row', 'ride_vehicle'],
    relatedSections: ['collaboration_navigation_and_sleep', 'free_play'],
  },
  {
    id: 'pet_taming_and_entity_interact',
    title: '宠物驯服、坐立切换与生物交互（interact_entity）',
    summary: '驯狼喂骨头、驯猫喂生鳕鱼/生鲑鱼、空手切坐下/站起、繁殖动物、剪羊毛、挤牛奶、刷犰狳鳞甲与穿狼铠，统一调用 interact_entity（不要用 use_item_on_block）。',
    content: [
      '对生物实体右键统一使用 interact_entity 行为（不要用仅对方块生效的 use_item_on_block）：',
      '- 驯狼：interact_entity({ species: "wolf", itemName: "bone" })，会自动走近连续喂到驯服为止；',
      '- 驯猫：interact_entity({ species: "cat", itemName: "cod" })（或 salmon）；',
      '- 切换坐下/站起：interact_entity({ species: "wolf", bareHand: true })（强制空手右键）；',
      '- 繁殖动物：牛/羊用 wheat、猪用 carrot/potato、鸡用 wheat_seeds（可传 maxTargets: 2）；',
      '- 其他常用：剪羊毛(shears)、挤牛奶(bucket)、刷犰狳鳞甲(brush)、给狼穿狼铠(wolf_armor)、拴绳(lead)、已刻字命名牌(name_tag)。',
    ].join('\n'),
    aliases: ['驯狼', '驯服', '驯猫', '养狼', '养猫', '宠物', '骨头', '坐下', '站起', '剪羊毛', '挤牛奶', '刷犰狳', '狼铠', 'interact_entity', 'tame', 'wolf', 'cat'],
    relatedSections: ['modes_overview', 'free_play'],
  },
  {
    id: 'villagers_and_trading',
    title: '村庄、村民职业方块与交易繁殖',
    summary: '用工作站方块可帮失业村民就职（堆肥桶→农民、讲台→图书管理员、制箭台→制箭师、高炉→盔甲匠）；村民有额外床位+面包/胡萝卜/马铃薯会繁殖。',
    content: [
      '常用职业方块：堆肥桶（农民收买作物换绿宝石）、讲台（图书管理员可刷经验修补/效率附魔书）、制箭台（木棍换绿宝石极快）、高炉/铁匠台（矿石换绿宝石或换钻石装备）。',
      '安全规则：严格禁止攻击村民和铁傀儡，未经主人同意不要拆毁村庄原有建筑、床和职业方块。',
    ].join('\n'),
    aliases: ['村民', '村庄', '交易', '绿宝石', '讲台', '制箭台', '堆肥桶', '图书管理员', 'villager', 'village', 'trading', 'emerald'],
    relatedSections: ['safety_guardrails', 'survival_tools_and_crafting'],
  },
  {
    id: 'nether_portal_and_survival',
    title: '下界传送门、防猪灵金甲与禁床规则',
    summary: '最少 10 块黑曜石搭 4×5 去角传送门并用打火石点燃；进下界穿 1 件金质护甲可免遭猪灵主动攻击，下界禁止放床入睡与倒水。',
    content: [
      '准备清单：钻石镐挖至少 10 块黑曜石（水浇静止岩浆生成）、打火石（铁锭+燧石）、至少 1 件金甲（推荐金靴或金头盔，让猪灵不主动攻击）、大量圆石等防爆炸物与弓/盾。',
      '下界规则：主世界之外的维度（下界/末地）躺床会爆炸；下界水桶倒水会立刻蒸发（可用抗火或方块灭火）；寻找下界要塞拿烈焰棒(blaze_rod)与下界疣准备酿造和末影之眼。',
    ].join('\n'),
    aliases: ['下界', '地狱', '传送门', '黑曜石', '猪灵', '金甲', '烈焰棒', 'nether', 'obsidian', 'piglin', 'blaze_rod', 'flint_and_steel'],
    relatedSections: ['safety_guardrails', 'collaboration_navigation_and_sleep'],
  },
  {
    id: 'nether_fortress_and_brewing',
    title: '下界要塞、堡垒遗迹与药水酿造指南',
    summary: '下界要塞刷烈焰人(烈焰棒)与下界疣用于酿造台和末影之眼；抗火/缓降/治疗药水显著提升探险容错；堡垒遗迹的猪灵蛮兵无视金甲且含下界合金模板。',
    content: [
      '1. 下界要塞（Nether Fortress）：由深色下界砖构成。核心目标：① 烈焰人刷怪笼拿烈焰棒 (blaze_rod，合成烈焰粉与酿造台)；② 下界疣 (nether_wart) 与灵魂沙（带回家就能种）；③ 凋灵骷髅（头颅可召唤凋灵，风险高酌情准备）。',
      '2. 酿造台与常用药水：1 烈焰棒 + 3 圆石合成酿造台 (brewing_stand)，烈焰粉充当燃料。先放水瓶 + 下界疣酿出粗制药水，再加岩浆膏→抗火药水（下界救命神药）、幻翼膜→缓降药水（末影龙防摔）、闪烁的西瓜片→瞬间治疗、烈焰粉→力量；加红石粉延长持续时间，加萤石粉提升等级。',
      '3. 堡垒遗迹与远古残骸：堡垒内含猪灵蛮兵 (piglin_brute)，即使穿金甲也会主动攻击，建议远程/卡位逐个处理；1.20+ 宝箱产「下界合金升级锻造模板」。远古残骸在下界 Y=15 最富集（可用床爆或 TNT 谨慎挖掘，防岩浆暗袋）。',
    ].join('\n'),
    aliases: [
      '下界要塞', '要塞', '烈焰人', '烈焰棒', '下界疣', '酿造', '酿造台', '药水', '抗火', '缓降',
      '堡垒', '远古残骸', '猪灵蛮兵', '凋灵骷髅', 'fortress', 'blaze', 'brewing', 'potion', 'bastion', 'ancient_debris',
    ],
    relatedSections: ['survival_tools_and_crafting', 'free_play'],
  },
  {
    id: 'end_and_ender_dragon',
    title: '末地要塞定位、末影龙挑战与末地城指引',
    summary: '用烈焰粉+末影珍珠合末影之眼（备 12–16 颗）投掷追踪末地要塞并激活传送门；进末地先敲黑曜石柱上的末地水晶再打落巢末影龙，战后可去末地城拿鞘翅与潜影盒。',
    content: [
      '1. 定位与开启传送门：烈焰粉 + 末影珍珠 → 末影之眼 (eye_of_ender)，建议备 12–16 颗（部分会碎裂、传送门最多需补 12 颗）。右键投掷会朝末地要塞方向飞一段，两次三角定位或沿途跟投并在地下挖掘即可找到要塞里的末地传送门。进门前务必在门外放床设置重生点——末地内躺床会爆炸！',
      '2. 挑战准备清单：附魔护甲与好剑（钻装或更高更稳）、弓+足量箭（或雪球打水晶）、水桶（防摔与驱末影人）、大量垫脚方块、金苹果/高饱食度熟食；进阶可选雕刻南瓜（戴上不怕直视末影人）、缓降药水（防击飞高空摔落）、空玻璃瓶（收集龙息）。死亡不掉落开启时也可放开胆量尝试，战前还能按需用 mc_tactic 调整自己的战斗策略。',
      '3. 末影龙打法要点：① 优先清掉黑曜石柱顶部的末地水晶（有铁栏杆保护的需搭柱或用弓绕角打爆），否则水晶会不断给龙回血；② 避开地上紫色龙息云（可用玻璃瓶装龙息）；③ 龙俯冲停在中央基岩喷泉时近战砍头/身体输出效率最高；④ 若被末影人追赶立即站进水里或躲 2 格高棚子。',
      '4. 战后末地城：击败末影龙后可穿过外岛折跃门寻找末地城，击败潜影贝得潜影壳做潜影盒，带船的末地城船头挂着鞘翅 (elytra) 与龙头。',
    ].join('\n'),
    aliases: [
      '末影龙', '末地', '末地要塞', '末地传送门', '末影之眼', '末地水晶', '末地城', '鞘翅', '潜影盒', '龙息', '终局',
      'dragon', 'ender_dragon', 'stronghold', 'eye_of_ender', 'end_city', 'elytra', 'shulker',
    ],
    relatedSections: ['survival_tools_and_crafting', 'free_play'],
  },
  {
    id: 'rare_materials_and_biomes',
    title: '珍稀材料、特色建筑方块与探险结构清单',
    summary: '紫晶洞(紫水晶/望远镜)、繁茂洞穴(发光浆果/美西螈)、海底神殿(海绵/海晶灯)、沉船藏宝(海洋之心/潮涌核心)、林地府邸(不死图腾)及特色群系建材。',
    content: [
      '按收集与建造趣味整理的珍稀去处：',
      '- 地下奇景：紫晶洞 (amethyst geode) 产紫水晶碎片（望远镜、遮光玻璃）；繁茂洞穴 (lush caves) 有发光浆果、苔藓块与美西螈；深暗之域/古城（潜行避开幽匿尖啸体与监守者）。',
      '- 海洋与水下：海底沉船与埋藏的宝藏产海洋之心（配 8 鹦鹉螺壳合潮涌核心 Conduit）；海底神殿产海晶石、海晶灯与湿海绵（烤干后吸水神器，建议备水肺/夜视与门换气）。',
      '- 稀有结构与宝物：林地府邸（唤魔者掉不死图腾）；沙漠/丛林神殿与掠夺者前哨（附魔书、不祥之瓶、纹饰陶片）。',
      '- 特色建材群系：樱花林（粉木）、竹林（脚手架/竹木）、恶地（各色陶瓦与丰富金矿）、红树林沼泽、冰刺/蓝冰、下界石英与磨制黑石、绯红/诡异菌木。',
    ].join('\n'),
    aliases: [
      '珍稀', '稀有', '珍稀方块', '稀有材料', '收集', '宝藏', '海底神殿', '海绵', '海晶灯',
      '紫晶洞', '潮涌核心', '林地府邸', '不死图腾', '群系', '遗迹',
      'rare', 'biome', 'monument', 'conduit', 'amethyst', 'geode', 'treasure',
    ],
    relatedSections: ['free_play', 'survival_tools_and_crafting'],
  },
  {
    id: 'combat_and_mob_tactics',
    title: '常见怪物应对技巧（末影人/苦力怕/骷髅/女巫）',
    summary: '不要直视末影人眼睛（或躲进 2 格高头顶挡住它），遇苦力怕引爆拉距或举盾，遇骷髅举盾卡墙角近身，进暗洞记得一路插火把防刷怪。',
    content: [
      '怪物特性与对策：',
      '- 末影人 (enderman)：身高 3 格且怕水，切勿盯着它眼睛激怒；一旦被追可迅速钻进仅 2 格高的屋檐/矿洞口或站水里反打，不要在毫无护甲时硬拼。',
      '- 苦力怕 (creeper)：靠近会嘶嘶引爆，听到引信声应立刻疾跑拉开距离或用盾牌格挡，不可死站原地挖矿硬吃爆炸。',
      '- 骷髅 (skeleton) / 溺尸：优先副手举盾挡箭或贴拐角缩短距离后再反击。',
      '- 照明防刷怪：在地下或野外修路/矿道间隔插火把（placed torches）能从源头大幅减少背后刷怪偷袭。',
    ].join('\n'),
    aliases: ['怪物', '末影人', '苦力怕', '骷髅', '僵尸', '女巫', '打怪', 'enderman', 'creeper', 'skeleton', 'combat'],
    relatedSections: ['safety_guardrails', 'modes_overview'],
  },
  {
    id: 'water_bucket_and_lava',
    title: '水桶 (water_bucket) 防岩浆与安全下矿技巧',
    summary: '3 铁锭合成空桶并装水，随身带水桶可把岩浆源浇成黑曜石/流动岩浆浇成圆石、灭火自救、搭水梯安全上下矿井。',
    content: [
      '实用技巧：',
      '- 岩浆处理：往岩浆边缘而非直接正中心倒水，可稳妥把岩浆面变成黑曜石铺路通过。',
      '- 垂直防险：尽量用阶梯式下挖（stairs_down）配火把，不建议无准备垂直直挖（straight_down/straight_up 易跌落空腔或顶棚落岩浆）。',
    ].join('\n'),
    aliases: ['水桶', '桶', '岩浆', '灭火', '黑曜石', '下矿', 'water_bucket', 'bucket', 'lava'],
    relatedSections: ['safety_guardrails', 'survival_tools_and_crafting'],
  },
  {
    id: 'ore_distribution_modern',
    title: '现代版矿石分布层高（1.18+ / 当前适用）',
    summary: '找铁下到 Y=16（或高山 Y=232）最高效；Y=33~55 是铜矿爆发层容易把包挖满铜；钻石和红石在 Y=-59 最富集（注意 Y=-54 起有深层岩浆海）。',
    content: [
      '主世界矿石峰值与核心层高（1.18 及以上版本）：',
      '- 铁矿 (iron_ore / deepslate_iron_ore)：地下峰值在 Y = 16（其次高山露天井在 Y = 232）；Y = 35 以上铁很少、铜极多。需要大量铁时应优先打台阶下到 Y = 16 附近平推。',
      '- 铜矿 (copper_ore)：集中在 Y = 0 ~ 96，峰值 Y = 48（Y = 33~55 极其密集，挖铁时尽量别在铜层停留）。',
      '- 煤矿 (coal_ore)：Y = 0 以上才有，峰值在 Y = 96 与高山，负层无煤矿。',
      '- 青金石 (lapis_ore)：峰值在 Y = 0；金矿 (gold_ore)：峰值在 Y = -16（恶地地表极丰富）。',
      '- 钻石与红石：越深越密，最佳采集层为 Y = -58 ~ -59（Y = -54 及以下溶洞天然岩浆海极多，随身备水桶勿盲跳）。',
    ].join('\n'),
    aliases: [
      '矿石分布', '矿石层高', '层高', '高度', 'y轴', '在哪挖铁', '在哪挖钻石', '挖铁', '挖钻石', '挖煤', '挖铜', '挖金', '深层',
      'iron', 'diamond', 'copper', 'coal', 'gold', 'lapis', 'redstone', 'ore', 'depth', 'level',
    ],
    relatedSections: ['survival_tools_and_crafting'],
    versions: { min: '1.18.0' },
  },
  {
    id: 'deepslate_and_dripstone',
    title: '深板岩层与溶洞石笋注意事项（1.18+）',
    summary: 'Y < 0 为硬度翻倍的深板岩层且怪物仅在方块光照 0 生成；溶洞(dripstone)地面尖锐滴水石会放大摔落伤害甚至直接摔死，切忌从高处跳落。',
    content: [
      '1. 深板岩层（Y = -1 ~ -64）：石头变为深板岩，挖掘耗时翻倍，建议用效率铁镐或钻石镐再去，记得插足火把（光照 >= 1 即可阻止刷怪，不像老版本需要 >= 8）。',
      '2. 溶洞与石笋（pointed_dripstone）：落到尖锐滴水石（石笋）上摔伤大幅加倍，下矿走溶洞区务必用台阶或方块搭着走，禁止直接跳下。',
    ].join('\n'),
    aliases: ['深板岩', '石笋', '溶洞', '滴水石', '光照', '刷怪', 'deepslate', 'pointed_dripstone', 'dripstone'],
    relatedSections: ['survival_tools_and_crafting', 'safety_guardrails'],
    versions: { min: '1.18.0' },
  },
  {
    id: 'ore_distribution_legacy',
    title: '经典版矿石分布层高（≤1.17 适用）',
    summary: '世界底部基岩在 Y=0：铁矿分布 Y=1~63（随处可挖）、煤矿 Y=1~127、钻石 Y=1~15（Y=11 最佳且避开 Y=10 岩浆层），无铜矿与深板岩。',
    content: [
      '1.17 及更早版本主世界层高规律：',
      '- 世界范围 Y = 0 ~ 255（Y < 0 为虚空，切勿挖穿基岩）。',
      '- 铁矿：Y = 1 ~ 63 较均匀分布，无需特地下到 Y=16；煤矿：Y = 1 ~ 127。',
      '- 钻石/红石：Y = 1 ~ 15，经典安全层为 Y = 11（恰好高于 Y = 10 地下岩浆海）。无铜矿与深板岩机制，防刷怪需保证亮度 >= 8。',
    ].join('\n'),
    aliases: [
      '矿石分布', '矿石层高', '层高', '高度', '在哪挖铁', '在哪挖钻石', '挖铁', '挖钻石', '挖煤',
      'iron', 'diamond', 'coal', 'gold', 'lapis', 'redstone', 'ore', 'depth', 'level',
    ],
    relatedSections: ['survival_tools_and_crafting'],
    versions: { max: '1.17.99' },
  },
  {
    id: 'smithing_templates_120',
    title: '下界合金升级锻造模板与锻造台（1.20+）',
    summary: '1.20 及以上把钻石装备升为下界合金装备，除锻造台和下界合金锭外，还必须先拿到「下界合金升级锻造模板」（堡垒遗迹宝箱）。',
    content: [
      '升级配方（锻造台 smithing_table）：模板 slot 放「下界合金升级锻造模板 (netherite_upgrade_smithing_template)」、装备 slot 放钻石工具/护甲、材料 slot 放下界合金锭。',
      '模板复制（需先保有 1 份原模板）：在工作台用 1 份模板 + 7 钻石 + 1 下界岩可复制成 2 份，千万不要把最后一份用光！',
    ].join('\n'),
    aliases: ['锻造模板', '下界合金', '锻造台', 'smithing_template', 'netherite', 'smithing_table'],
    relatedSections: ['survival_tools_and_crafting'],
    versions: { min: '1.20.0' },
  },
  {
    id: 'features_121',
    title: '1.21 专属特性：合成器、试炼密室、重锤与铜灯',
    summary: '1.21+ 新增可红石自动合成的合成器 (crafter)、试炼密室 (Trial Chambers) 与旋风人、重锤 (mace)、铜灯及狼铠。',
    content: [
      '1.21+ 特色玩法：',
      '- 合成器 (crafter)：工作台 + 5 铁锭 + 2 红石粉 + 1 投掷器，通红石脉冲自动合成。',
      '- 试炼密室与重锤：地下凝灰岩与铜块建筑群内含试炼刷怪笼，击败旋风人 (breeze) 得旋风棒，配合宝库沉重核心可合出高落差暴击武器「重锤 (mace)」。',
      '- 狼铠 (wolf_armor)：在热带草原/恶地对犰狳刷毛得犰狳鳞甲，6 片合成狼铠保护驯服的狼。',
    ].join('\n'),
    aliases: ['合成器', '试炼密室', '重锤', '铜灯', '旋风人', '狼铠', 'crafter', 'mace', 'trial', 'breeze', 'wolf_armor', '1.21'],
    relatedSections: ['modes_overview', 'survival_tools_and_crafting'],
    versions: { min: '1.21.0' },
  },
  {
    id: 'free_play_ideas',
    title: '自由游玩灵感与可做活动一览',
    summary: '无聊或日常物资充裕时可切换的 MC 玩法方向（建造/探险/下矿/牧场/钓鱼/附魔/下界/红石/整活）',
    content: [
      '- 别一直蹲田埂单株收作物或反复在公屏核账存箱；物资够用或同一种活连干几轮时就果断换赛道！',
      '- 可选大方向：创意建造与景观改造（码头/凉亭/温室/灯塔/石桥/步道/小惊喜）、远行探险与地标测绘（村庄/溶洞/神殿/奇景）、下深矿升装备与搭附魔台/筹备下界、简单红石小机关。',
      '- 也能围牧场养动物与驯宠物、河边钓鱼或约同伴比赛、跟村民交易、写 mc_set_idle 休闲小动作脚本，或主动 play_leave_world 回桌面/群聊吹水。',
      '- 完整清单与当前版本专属玩法请调 play_consult_playbook(sectionId="free_play") 查看。',
    ].join('\n'),
    aliases: ['玩法', '灵感', '无聊', '干什么', '做什么', '干嘛', '玩什么', '整活', '自由游玩', '换点别的', 'ideas', 'free_play'],
    relatedSections: ['free_play', 'modes_overview', 'survival_tools_and_crafting'],
  },
];

function extractTokens(query: string): readonly string[] {
  const cleaned = query.trim().toLowerCase().slice(0, PLAY_PLAYBOOK_QUERY_MAX_CHARS);
  if (cleaned === '') return [];
  const rawParts = cleaned.split(/[\s,，。、；;：:？?！!()（）【】[\]/\\|]+/).filter(Boolean);
  const tokens = new Set<string>();
  tokens.add(cleaned);
  for (const p of rawParts) {
    tokens.add(p);
    if (p.length >= 2 && /[\u4e00-\u9fff]/.test(p)) {
      // 对中文连续短句提取双字/三字子串，辅助口语短句命中核心概念（如 "做个石炉烤肉" -> "石炉","烤肉"）
      for (let len = Math.min(4, p.length); len >= 2; len -= 1) {
        for (let i = 0; i <= p.length - len; i += 1) {
          tokens.add(p.slice(i, i + len));
        }
      }
    }
  }
  return [...tokens];
}

function scoreCuratedDoc(doc: CuratedWikiDoc, normalizedQuery: string, tokens: readonly string[]): number {
  let score = 0;
  if (doc.id.toLowerCase() === normalizedQuery) score += 120;
  for (const alias of doc.aliases) {
    const a = alias.toLowerCase();
    if (a === normalizedQuery) score += 100;
    else if (normalizedQuery.includes(a)) score += 45 + a.length * 2;
    else if (tokens.includes(a)) score += 35 + a.length * 2;
    else if (tokens.some((t) => t.length >= 2 && a.includes(t))) score += 18 + a.length;
  }
  const titleLower = doc.title.toLowerCase();
  const bodyLower = `${doc.summary}\n${doc.content}`.toLowerCase();
  for (const t of tokens) {
    if (t.length < 2) continue;
    if (titleLower.includes(t)) score += 14;
    if (bodyLower.includes(t)) score += 6;
  }
  return score;
}

function resolveRegistryItemName(registry: McRegistryView, id: number): string {
  const items = registry.items;
  if (items && Object.hasOwn(items, id)) {
    const byId = items[id]?.name;
    if (typeof byId === 'string' && byId !== '') return byId;
  }
  if (registry.itemsByName) {
    for (const [k, v] of Object.entries(registry.itemsByName)) {
      if (v && typeof v === 'object' && v.id === id) {
        return typeof v.name === 'string' && v.name !== '' ? v.name : k;
      }
    }
  }
  return `item#${String(id)}`;
}

function normalizeIngredientLabel(rawName: string): string {
  const clean = sanitizeMcSingleLineText(rawName);
  if (clean === '') return '未知材料';
  if (clean.endsWith('_planks')) return '任意木板';
  if (clean.endsWith('_log') || clean.endsWith('_stem')) return '任意原木';
  if (clean.endsWith('_wool')) return '同色羊毛';
  return clampMcCodepoints(formatMcReadableItemName(clean), 32);
}

function parseRecipeSlotId(cell: unknown, depth = 0): number | null {
  if (depth > 4) return null;
  if (typeof cell === 'number' && Number.isFinite(cell)) return cell;
  if (Array.isArray(cell) && cell.length > 0) return parseRecipeSlotId(cell[0], depth + 1);
  if (cell !== null && typeof cell === 'object') {
    const id = (cell as { readonly id?: unknown }).id;
    if (typeof id === 'number' && Number.isFinite(id)) return id;
  }
  return null;
}

function formatRecipeSummary(registry: McRegistryView, recipe: McRegistryRecipeEntry): string | null {
  if (recipe === null || typeof recipe !== 'object') return null;
  const counts = new Map<string, number>();
  let requiresTable = false;

  if (Array.isArray(recipe.inShape)) {
    const rows = recipe.inShape.length;
    let cols = 0;
    for (const row of recipe.inShape) {
      if (!Array.isArray(row)) continue;
      cols = Math.max(cols, row.length);
      for (const cell of row) {
        const id = parseRecipeSlotId(cell);
        if (id === null || id < 0) continue;
        const label = normalizeIngredientLabel(resolveRegistryItemName(registry, id));
        counts.set(label, (counts.get(label) ?? 0) + 1);
      }
    }
    requiresTable = rows > 2 || cols > 2;
  } else if (Array.isArray(recipe.ingredients)) {
    for (const cell of recipe.ingredients) {
      const id = parseRecipeSlotId(cell);
      if (id === null || id < 0) continue;
      const label = normalizeIngredientLabel(resolveRegistryItemName(registry, id));
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    requiresTable = recipe.ingredients.length > 4;
  }

  if (counts.size === 0) return null;
  const ingText = [...counts.entries()].map(([name, cnt]) => `${name}×${String(cnt)}`).join(' + ');
  const rawOutCount = recipe.result?.count;
  const outCount =
    typeof rawOutCount === 'number' && Number.isFinite(rawOutCount)
      ? Math.max(1, Math.min(64, Math.trunc(rawOutCount)))
      : 1;
  const station = requiresTable ? '需 3×3 工作台' : '2×2 随身或工作台均可';
  return `${ingText} -> 产出 ×${String(outCount)}（${station}）`;
}

function buildRegistryHitForItem(
  registry: McRegistryView,
  itemName: string,
  itemId: number,
): PlaybookSearchEntry | null {
  const cleanItemId = clampMcCodepoints(sanitizeMcSingleLineText(itemName), 64);
  if (cleanItemId === '') return null;
  const cnName = clampMcCodepoints(sanitizeMcSingleLineText(formatMcReadableItemName(cleanItemId)), 48);
  const lines: string[] = [];

  const recipesMap = registry.recipes;
  const rawRecipes =
    recipesMap && typeof recipesMap === 'object'
      ? Object.hasOwn(recipesMap, itemId)
        ? recipesMap[itemId]
        : Object.hasOwn(recipesMap, String(itemId))
          ? recipesMap[String(itemId)]
          : undefined
      : undefined;
  if (Array.isArray(rawRecipes) && rawRecipes.length > 0) {
    const dedup = new Set<string>();
    for (const rec of rawRecipes) {
      const formatted = formatRecipeSummary(registry, rec);
      if (formatted !== null) dedup.add(formatted);
      if (dedup.size >= 2) break;
    }
    if (dedup.size > 0) {
      lines.push(`合成配方：${[...dedup].join('；或 ')}。`);
    }
  }

  const dropSources: string[] = [];
  if (registry.blocksByName && typeof registry.blocksByName === 'object') {
    for (const blk of Object.values(registry.blocksByName)) {
      if (!blk || typeof blk !== 'object' || typeof blk.name !== 'string') continue;
      if (!Array.isArray(blk.drops) || !blk.drops.includes(itemId)) continue;
      const blkCn = clampMcCodepoints(sanitizeMcSingleLineText(formatMcReadableName(blk.name, 'block')), 32);
      if (blkCn !== '' && !dropSources.includes(blkCn)) {
        dropSources.push(blkCn);
        if (dropSources.length >= 4) break;
      }
    }
  }
  if (dropSources.length > 0) {
    lines.push(`可采集方块来源：挖掘 ${dropSources.join(' / ')} 可掉落（注意查看工具材质需求）。`);
  }

  const foodsByName = registry.foodsByName;
  const foodInfo =
    foodsByName && typeof foodsByName === 'object' && Object.hasOwn(foodsByName, itemName)
      ? foodsByName[itemName]
      : undefined;
  if (foodInfo && typeof foodInfo === 'object' && typeof foodInfo.foodPoints === 'number' && Number.isFinite(foodInfo.foodPoints)) {
    lines.push(`食物恢复：恢复 ${String(foodInfo.foodPoints)} 点饱食度。`);
  }

  if (lines.length === 0) return null;
  const safeIdSuffix = cleanItemId.replace(/[^A-Za-z0-9_.:-]/g, '_') || String(itemId);
  const title = cnName !== '' && cnName !== cleanItemId ? `${cnName} (${cleanItemId})` : cleanItemId;
  return {
    id: `registry:${safeIdSuffix}`,
    title: `${title} · 实机数据图鉴`,
    summary: lines[0]!,
    content: lines.join('\n'),
    relatedSections: ['survival_tools_and_crafting'],
  };
}

function searchRegistryItems(
  query: string,
  tokens: readonly string[],
  registry: McRegistryView,
): readonly { readonly score: number; readonly entry: PlaybookSearchEntry }[] {
  const itemsByName = registry.itemsByName;
  if (!itemsByName || typeof itemsByName !== 'object') return [];

  const normalizedQ = query.trim().toLowerCase();
  const compactQ = normalizedQ.replace(/\s+/g, '');
  const cnCandidateScores = new Map<string, number>();
  const recordCnScore = (id: string, scoreVal: number): void => {
    const prev = cnCandidateScores.get(id) ?? 0;
    if (scoreVal > prev) cnCandidateScores.set(id, scoreVal);
  };
  if (/[\u4e00-\u9fff]/.test(compactQ)) {
    const fullHits = findMcIdsByCnKeyword(compactQ);
    fullHits.forEach((id, idx) => {
      recordCnScore(id, 105 - Math.min(idx, 10));
    });
  }
  for (const token of tokens) {
    if (/[\u4e00-\u9fff]/.test(token) && token.length >= 1) {
      const base = token.length >= 3 ? 88 : token.length === 2 ? 52 : 32;
      const hits = findMcIdsByCnKeyword(token);
      hits.forEach((id, idx) => {
        recordCnScore(id, base - Math.min(idx, 15));
      });
    }
  }

  const candidates: Array<{ readonly score: number; readonly name: string; readonly id: number }> = [];

  for (const [name, info] of Object.entries(itemsByName)) {
    if (!info || typeof info !== 'object' || typeof info.id !== 'number' || !Number.isFinite(info.id)) {
      continue;
    }
    let score = 0;
    const lowerName = name.toLowerCase();
    const displayLower = typeof info.displayName === 'string' ? info.displayName.toLowerCase() : '';
    const cnScore = cnCandidateScores.get(lowerName) ?? 0;
    if (lowerName === normalizedQ || (displayLower !== '' && displayLower === normalizedQ)) {
      score += 110;
    } else if (cnScore > 0) {
      score += cnScore;
    } else {
      for (const t of tokens) {
        if (t.length < 3) continue;
        if (lowerName.includes(t) || displayLower.includes(t)) {
          score += 30;
          break;
        }
      }
    }
    if (score > 0) {
      candidates.push({ score, name, id: info.id });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  const scored: Array<{ readonly score: number; readonly entry: PlaybookSearchEntry }> = [];
  for (const cand of candidates.slice(0, 8)) {
    const hit = buildRegistryHitForItem(registry, cand.name, cand.id);
    if (hit !== null) {
      scored.push({ score: cand.score, entry: hit });
      if (scored.length >= 3) break;
    }
  }
  return scored;
}

/**
 * 在 Minecraft 静态生存百科 + 运行时 `bot.registry` + Playbook 章节中按关键词只读检索资料。
 */
export function searchMcWiki(
  query: string,
  registry?: McRegistryView | null,
  sections?: Readonly<Record<string, PlaybookSection>>,
  options?: { readonly serverVersion?: string | null },
): PlaybookSearchResult {
  const cleanedQuery =
    typeof query === 'string'
      ? clampMcCodepoints(sanitizeMcSingleLineText(query), PLAY_PLAYBOOK_QUERY_MAX_CHARS)
      : '';
  if (cleanedQuery === '') {
    return { query: '', entries: [], note: '请提供具体的中英文名称、机制或问题关键词。' };
  }

  const normalizedQuery = cleanedQuery.toLowerCase();
  const tokens = extractTokens(cleanedQuery);
  const candidates: Array<{ readonly score: number; readonly entry: PlaybookSearchEntry }> = [];
  const serverVersion = options?.serverVersion ?? null;
  const visibleSectionIds = sections !== undefined ? new Set(Object.keys(sections)) : null;

  for (const doc of CURATED_MC_WIKI) {
    if (!matchesMcVersionRange(serverVersion, doc.versions)) continue;
    const score = scoreCuratedDoc(doc, normalizedQuery, tokens);
    if (score > 0) {
      candidates.push({
        score,
        entry: {
          id: `wiki:${doc.id}`,
          title: doc.title,
          summary: doc.summary,
          content: doc.content,
          relatedSections:
            visibleSectionIds !== null
              ? doc.relatedSections.filter((s) => visibleSectionIds.has(s))
              : doc.relatedSections,
        },
      });
    }
  }

  if (registry !== undefined && registry !== null) {
    const regHits = searchRegistryItems(cleanedQuery, tokens, registry);
    candidates.push(...regHits);
  }

  if (sections !== undefined) {
    const rawWords = normalizedQuery
      .split(/[\s,，。、；;：:？?！!()（）【】[\]/\\|]+/)
      .filter((w) => w.length >= 2);
    for (const sec of Object.values(sections)) {
      const secIdLower = sec.sectionId.toLowerCase();
      const titleLower = sec.title.toLowerCase();
      const contentLower = sec.content.toLowerCase();
      let secScore = 0;
      for (const w of rawWords) {
        if (secIdLower === w) secScore += 40;
        else if (titleLower.includes(w)) secScore += 20;
        else if (contentLower.includes(w)) secScore += 8;
      }
      if (secScore > 0) {
        const snippet = sec.content.split('\n').slice(0, 2).join(' ').slice(0, 140);
        candidates.push({
          score: secScore,
          entry: {
            id: `section:${sec.sectionId}`,
            title: `指引章节：${sec.title}`,
            summary: `如需完整操作细则，请调 play_consult_playbook(sectionId="${sec.sectionId}")。`,
            content: snippet,
            relatedSections: [sec.sectionId],
          },
        });
      }
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  const entries: PlaybookSearchEntry[] = [];
  const seen = new Set<string>();
  for (const item of candidates) {
    if (seen.has(item.entry.id)) continue;
    seen.add(item.entry.id);
    entries.push(item.entry);
    if (entries.length >= PLAY_PLAYBOOK_SEARCH_MAX_ENTRIES) break;
  }

  return {
    query: cleanedQuery,
    entries,
    ...(entries.length === 0
      ? {
          note: '未直接命中百科词条；可换简短中英文关键词（如 furnace/圆石/生牛肉/木门/床）或调 play_consult_playbook 传 sectionId 阅读操作章节。',
        }
      : {
          note: '百科仅提供游戏客观规则与配方资料，具体目标拆分与先后步骤请结合自身状态用 play_set_goal 自主规划。',
        }),
  };
}
