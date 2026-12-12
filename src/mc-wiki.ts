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

interface CuratedWikiDoc {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly content: string;
  readonly aliases: readonly string[];
  readonly relatedSections: readonly string[];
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
    summary: '工具决定能挖什么矿：木镐挖石头和煤；石镐挖铁矿；铁镐挖金/钻/红石；ensure_tools 可按材料自动升级。',
    content: [
      '关键工具前置（均需 3×3 工作台）：',
      '- 木镐 (wooden_pickaxe)：3 木板 + 2 木棍（解锁圆石与煤矿石）。',
      '- 石镐 (stone_pickaxe)：3 圆石 + 2 木棍（解锁铁矿石与铜矿石）。',
      '- 铁镐 (iron_pickaxe)：3 铁锭 + 2 木棍（解锁金/钻石/红石矿）。',
      '- 石剑 / 石斧 / 石铲：防身打怪、砍树、挖土砂。',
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
      'Minecraft 1.21.1 饥饿与回血规则：',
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
    summary: '至少需要石镐挖掘 iron_ore 得粗铁(raw_iron)，再放入熔炉烧炼得铁锭(iron_ingot)。',
    content: [
      '前置链条：木镐挖圆石 -> 合石镐(stone_pickaxe) -> 挖铁矿石(iron_ore / deepslate_iron_ore) 得粗铁(raw_iron) -> 放入熔炉用 smelt_item 烧出铁锭(iron_ingot)。',
      '注意：用木镐或空手挖铁矿石会直接白费、不掉落粗铁（插件会返回 insufficient_tool_tier）。',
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
      '行动规则：用 store_or_fetch_chest 可查看、存物或从玩家/自放的箱子与木桶拿东西（批量存箱会默认保留工具、武器、盾牌与安全食物）。禁止挖掘非自身放置的箱子或木桶！',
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
      '通行规范：寻路经过木门/铜门/栅栏门时可直接开关；铁门 (iron_door) 无法手开且禁止翻墙破墙。',
    ].join('\n'),
    aliases: ['门', '木门', '铁门', '栅栏门', 'door', 'oak_door', 'iron_door'],
    relatedSections: ['collaboration_navigation_and_sleep'],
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

  for (const doc of CURATED_MC_WIKI) {
    const score = scoreCuratedDoc(doc, normalizedQuery, tokens);
    if (score > 0) {
      candidates.push({
        score,
        entry: {
          id: `wiki:${doc.id}`,
          title: doc.title,
          summary: doc.summary,
          content: doc.content,
          relatedSections: doc.relatedSections,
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
