/**
 * MC 1.21.1 安全工具选择与熟练生存玩家工具成长策略。
 *
 * 设计要点：
 *   1. 规避 `mineflayer-pathfinder` `bestHarvestTool` 在 MC 1.21.1 `minecraft-data` 中的三项已知缺陷：
 *      - `iron_ore` / `diamond_ore` / `obsidian` 误标 `incorrect_for_wooden_tool` 导致误选木斧；
 *      - 1.21.1 附魔组件使 `item.enchants` 为 `{ enchantments: [...] }` 非数组，直接传入 `digTime` 会抛 `TypeError`；
 *      - 不对比空手导致无工具时误切石头/食物；
 *   2. 严格遵循熟练生存玩家策略：
 *      - 硬门控：缺对应等级镐直接拒绝挖矿（`insufficient_tool_tier`），绝不徒手或低阶敲碎矿石；
 *      - 节俭共用：普通石头/圆石/煤矿等优先使用石镐节省铁/钻镐耐久；
 *      - 珍贵/附魔保护：铁/钻/下界合金或带附魔工具剩余耐久 <= 3 停止消耗；
 *      - 成长梯队：木器仅做木镐 → 石镐/石斧/石铲 → 铁镐第一优先，铁充裕再升铁斧/铁铲；
 *      - 禁用材料：绝不自动消耗钻石、金锭、下界合金或自动制作锄头。
 */

import { SAFE_AUTO_EAT_FOODS, normalizeMcBlockName } from '../runtime/supervisor.js';
import type { McBlockView, McBotLike, McInventoryItemView, McRegistryView } from './world.js';

export type ToolCategory = 'pickaxe' | 'axe' | 'shovel' | 'hoe' | 'sword' | 'shears' | 'other';
export type ToolTier = 'wood' | 'stone' | 'iron' | 'diamond' | 'netherite' | 'gold';

export const HEALTHY_TOOL_MIN_DURABILITY = 15;
export const PRECIOUS_TOOL_PROTECT_DURABILITY = 3;

export const TIER_LEVEL: Readonly<Record<ToolTier, number>> = {
  wood: 0,
  gold: 0,
  stone: 1,
  iron: 2,
  diamond: 3,
  netherite: 4,
};

export const TIER_SPEED_RANK: Readonly<Record<ToolTier, number>> = {
  wood: 1,
  stone: 2,
  iron: 3,
  diamond: 4,
  netherite: 5,
  gold: 6,
};

const DEFAULT_MAX_DURABILITY_BY_TIER: Readonly<Record<ToolTier, number>> = {
  wood: 59,
  gold: 32,
  stone: 131,
  iron: 250,
  diamond: 1561,
  netherite: 2031,
};

const TOOL_PREFIX_TO_TIER: Readonly<Record<string, ToolTier>> = {
  wooden: 'wood',
  stone: 'stone',
  iron: 'iron',
  diamond: 'diamond',
  netherite: 'netherite',
  golden: 'gold',
};

const PICKAXE_TIER_NAMES: readonly { readonly name: string; readonly tier: ToolTier; readonly level: number }[] = [
  { name: 'wooden_pickaxe', tier: 'wood', level: 0 },
  { name: 'stone_pickaxe', tier: 'stone', level: 1 },
  { name: 'iron_pickaxe', tier: 'iron', level: 2 },
  { name: 'diamond_pickaxe', tier: 'diamond', level: 3 },
  { name: 'netherite_pickaxe', tier: 'netherite', level: 4 },
];

const SAFE_FOOD_SET = new Set(SAFE_AUTO_EAT_FOODS);

const TIER_DIAMOND_BLOCKS = new Set([
  'obsidian',
  'crying_obsidian',
  'ancient_debris',
  'respawn_anchor',
  'netherite_block',
]);

const TIER_IRON_BLOCKS = new Set([
  'diamond_ore',
  'deepslate_diamond_ore',
  'diamond_block',
  'gold_ore',
  'deepslate_gold_ore',
  'gold_block',
  'raw_gold_block',
  'emerald_ore',
  'deepslate_emerald_ore',
  'emerald_block',
  'redstone_ore',
  'deepslate_redstone_ore',
]);

const TIER_STONE_BLOCKS = new Set([
  'iron_ore',
  'deepslate_iron_ore',
  'iron_block',
  'raw_iron_block',
  'copper_ore',
  'deepslate_copper_ore',
  'copper_block',
  'raw_copper_block',
  'lapis_ore',
  'deepslate_lapis_ore',
  'lapis_block',
]);

const TIER_WOOD_STONE_CONSERVE_BLOCKS = new Set([
  'stone',
  'cobblestone',
  'mossy_cobblestone',
  'coal_ore',
  'deepslate_coal_ore',
  'coal_block',
  'deepslate',
  'cobbled_deepslate',
  'andesite',
  'diorite',
  'granite',
  'tuff',
  'calcite',
  'dripstone_block',
  'pointed_dripstone',
  'sandstone',
  'smooth_sandstone',
  'chiseled_sandstone',
  'cut_sandstone',
  'red_sandstone',
  'smooth_red_sandstone',
  'netherrack',
  'blackstone',
  'polished_blackstone',
  'basalt',
  'smooth_basalt',
  'polished_basalt',
  'nether_quartz_ore',
  'nether_gold_ore',
  'quartz_block',
  'stone_bricks',
  'mossy_stone_bricks',
  'cracked_stone_bricks',
  'chiseled_stone_bricks',
  'bricks',
  'terracotta',
  'white_terracotta',
  'red_terracotta',
  'orange_terracotta',
  'yellow_terracotta',
  'brown_terracotta',
  'furnace',
  'smoker',
  'blast_furnace',
  'end_stone',
  'prismarine',
  'amethyst_block',
  'budding_amethyst',
  'amethyst_cluster',
  'magma_block',
  'ice',
  'packed_ice',
  'blue_ice',
  'anvil',
  'chipped_anvil',
  'damaged_anvil',
  'petrified_oak_slab',
]);

export const SHOVEL_BLOCKS = new Set([
  'dirt',
  'grass_block',
  'coarse_dirt',
  'rooted_dirt',
  'podzol',
  'mycelium',
  'mud',
  'muddy_mangrove_roots',
  'sand',
  'red_sand',
  'gravel',
  'clay',
  'soul_sand',
  'soul_soil',
  'snow',
  'snow_block',
  'powder_snow',
  'farmland',
  'dirt_path',
]);

const BARE_HAND_INSTANT_BLOCKS = new Set([
  'short_grass',
  'tall_grass',
  'grass',
  'fern',
  'large_fern',
  'dead_bush',
  'seagrass',
  'tall_seagrass',
  'kelp',
  'kelp_plant',
  'dandelion',
  'poppy',
  'blue_orchid',
  'allium',
  'azure_bluet',
  'red_tulip',
  'orange_tulip',
  'white_tulip',
  'pink_tulip',
  'oxeye_daisy',
  'cornflower',
  'lily_of_the_valley',
  'wither_rose',
  'torchflower',
  'sunflower',
  'lilac',
  'rose_bush',
  'peony',
  'torch',
  'wall_torch',
  'soul_torch',
  'soul_wall_torch',
  'redstone_torch',
  'redstone_wall_torch',
  'wheat',
  'carrots',
  'potatoes',
  'beetroots',
  'sweet_berry_bush',
  'sugar_cane',
  'vine',
  'lily_pad',
  'moss_carpet',
  'pink_petals',
  'brown_mushroom',
  'red_mushroom',
]);

const EXCLUDED_NATURAL_ICE_BLOCKS = new Set([
  'ice',
  'frosted_ice',
  'packed_ice',
  'blue_ice',
]);

const EXCLUDED_NATURAL_SOIL_OR_FOLIAGE = new Set([
  'dirt',
  'grass_block',
  'coarse_dirt',
  'rooted_dirt',
  'podzol',
  'mycelium',
  'mud',
  'moss_block',
  'moss_carpet',
  'short_grass',
  'tall_grass',
  'grass',
  'fern',
  'large_fern',
  'dead_bush',
  'vine',
  'snow',
  'lily_pad',
]);

const AXE_WOOD_EXACT = new Set([
  'crafting_table',
  'bamboo_block',
  'stripped_bamboo_block',
  'bamboo_planks',
  'bamboo_mosaic',
  'chest',
  'trapped_chest',
  'barrel',
  'bookshelf',
  'chiseled_bookshelf',
  'lectern',
  'loom',
  'composter',
  'note_block',
  'jukebox',
  'beehive',
  'bee_nest',
  'melon',
  'pumpkin',
  'carved_pumpkin',
  'jack_o_lantern',
  'ladder',
  'scaffolding',
]);

const WOOD_SLAB_NAMES = new Set([
  'oak_slab',
  'spruce_slab',
  'birch_slab',
  'jungle_slab',
  'acacia_slab',
  'dark_oak_slab',
  'mangrove_slab',
  'cherry_slab',
  'bamboo_slab',
  'bamboo_mosaic_slab',
  'crimson_slab',
  'warped_slab',
]);

/** 原木/菌柄/竹块到对应木板的 MC 1.21.1 配方映射。 */
export const LOG_TO_PLANKS: Readonly<Record<string, string>> = {
  oak_log: 'oak_planks',
  oak_wood: 'oak_planks',
  stripped_oak_log: 'oak_planks',
  stripped_oak_wood: 'oak_planks',
  spruce_log: 'spruce_planks',
  spruce_wood: 'spruce_planks',
  stripped_spruce_log: 'spruce_planks',
  stripped_spruce_wood: 'spruce_planks',
  birch_log: 'birch_planks',
  birch_wood: 'birch_planks',
  stripped_birch_log: 'birch_planks',
  stripped_birch_wood: 'birch_planks',
  jungle_log: 'jungle_planks',
  jungle_wood: 'jungle_planks',
  stripped_jungle_log: 'jungle_planks',
  stripped_jungle_wood: 'jungle_planks',
  acacia_log: 'acacia_planks',
  acacia_wood: 'acacia_planks',
  stripped_acacia_log: 'acacia_planks',
  stripped_acacia_wood: 'acacia_planks',
  dark_oak_log: 'dark_oak_planks',
  dark_oak_wood: 'dark_oak_planks',
  stripped_dark_oak_log: 'dark_oak_planks',
  stripped_dark_oak_wood: 'dark_oak_planks',
  mangrove_log: 'mangrove_planks',
  mangrove_wood: 'mangrove_planks',
  stripped_mangrove_log: 'mangrove_planks',
  stripped_mangrove_wood: 'mangrove_planks',
  cherry_log: 'cherry_planks',
  cherry_wood: 'cherry_planks',
  stripped_cherry_log: 'cherry_planks',
  stripped_cherry_wood: 'cherry_planks',
  pale_oak_log: 'pale_oak_planks',
  pale_oak_wood: 'pale_oak_planks',
  stripped_pale_oak_log: 'pale_oak_planks',
  stripped_pale_oak_wood: 'pale_oak_planks',
  bamboo_block: 'bamboo_planks',
  stripped_bamboo_block: 'bamboo_planks',
  crimson_stem: 'crimson_planks',
  crimson_hyphae: 'crimson_planks',
  stripped_crimson_stem: 'crimson_planks',
  stripped_crimson_hyphae: 'crimson_planks',
  warped_stem: 'warped_planks',
  warped_hyphae: 'warped_planks',
  stripped_warped_stem: 'warped_planks',
  stripped_warped_hyphae: 'warped_planks',
};

/** 每根原木/竹块分解产出的木板数量（竹块产 2 块，其余产 4 块）。 */
export function plankYieldForLog(logName: string): number {
  const n = normalizeMcBlockName(logName);
  return n === 'bamboo_block' || n === 'stripped_bamboo_block' ? 2 : 4;
}

export interface ItemEnchantmentEntry {
  readonly name: string;
  readonly level: number;
}

export interface InventoryItemCount {
  readonly name: string;
  readonly count: number;
}

export interface InventoryToolEntry {
  readonly name: string;
  readonly category: ToolCategory;
  readonly tier: ToolTier;
  readonly miningLevel: number;
  readonly durabilityUsed: number | null;
  readonly maxDurability: number | null;
  readonly remainingDurability: number | null;
  readonly enchanted: boolean;
  readonly enchantments?: readonly ItemEnchantmentEntry[];
  readonly slot?: number | null;
  readonly rawItem: McInventoryItemView;
}

export interface InventoryGearEntry {
  readonly slot: number | null;
  readonly name: string;
  readonly category: 'armor' | 'offhand_gear' | 'ranged' | 'utility_gear';
  readonly durabilityUsed: number | null;
  readonly maxDurability: number | null;
  readonly remainingDurability: number | null;
  readonly enchanted: boolean;
  readonly enchantments: readonly ItemEnchantmentEntry[];
  readonly lowDurability: boolean;
  readonly count: number;
}

export interface InventoryHotbarSlot {
  readonly hotbarIndex: number;
  readonly slot: number;
  readonly name: string | null;
  readonly count: number;
  readonly selected: boolean;
  readonly remainingDurability: number | null;
  readonly maxDurability: number | null;
  readonly enchantments: readonly ItemEnchantmentEntry[];
}

export interface InventoryKeyMaterials {
  readonly logs: number;
  readonly planks: number;
  readonly sticks: number;
  readonly cobblestone: number;
  readonly ironIngots: number;
  readonly diamonds: number;
  readonly coal: number;
  readonly safeFoodCount: number;
  readonly craftingTables: number;
}

export interface InventorySummary {
  readonly totalSlots: number;
  readonly emptySlots: number;
  readonly usedSlots: number;
  readonly items: readonly InventoryItemCount[];
  readonly partialSlotRooms: Readonly<Record<string, number>>;
  readonly tools: readonly InventoryToolEntry[];
  readonly keyMaterials: InventoryKeyMaterials;
  readonly heldItemName: string | null;
  readonly offHandItemName: string | null;
  readonly armor?: readonly InventoryGearEntry[];
  readonly specialGear?: readonly InventoryGearEntry[];
  readonly offHandItem?: InventoryGearEntry | null;
  readonly hotbar?: readonly InventoryHotbarSlot[];
  readonly isFull?: boolean;
}

export type ToolSelectionResult =
  | {
      readonly action: 'equip_tool';
      readonly canHarvest: true;
      readonly tool: InventoryToolEntry;
      readonly reason: string;
    }
  | {
      readonly action: 'bare_hand';
      readonly canHarvest: true;
      readonly reason: string;
    }
  | {
      readonly action: 'insufficient_tool_tier';
      readonly canHarvest: false;
      readonly requiredCategory: ToolCategory;
      readonly requiredTier: ToolTier;
      readonly protectedLowDurabilityTool?: InventoryToolEntry | null;
      readonly reason: string;
    };

export type ToolUpgradePlan =
  | {
      readonly action: 'craft_tool';
      readonly targetItem: string;
      readonly tier: ToolTier;
      readonly category: ToolCategory;
      readonly needsCraftingTable: true;
      readonly needsCraftingTableBuild: boolean;
      readonly hasCraftingTableInInventory: boolean;
      readonly canCraftNowWithTable: boolean;
      readonly reason: string;
    }
  | {
      readonly action: 'need_materials';
      readonly targetItem: string;
      readonly missingSummary: string;
      readonly missing: readonly { readonly item: string; readonly needed: number; readonly have: number }[];
      readonly reason: string;
    }
  | {
      readonly action: 'up_to_date';
      readonly reason: string;
    };

/** 判定物品名是否属于武器/工具/剪刀等耐久装备类（用于满包时安全互换避开 tossStack）。 */
export function isAnyToolName(name: string): boolean {
  return parseToolDescriptor(name) !== null;
}

export function parseToolDescriptor(
  name: string,
): { readonly category: ToolCategory; readonly tier: ToolTier } | null {
  const n = normalizeMcBlockName(name);
  if (n === 'shears') {
    return { category: 'shears', tier: 'iron' };
  }
  const idx = n.lastIndexOf('_');
  if (idx <= 0) return null;
  const prefix = n.slice(0, idx);
  const suffix = n.slice(idx + 1);
  const tier = TOOL_PREFIX_TO_TIER[prefix];
  if (tier === undefined) return null;
  if (
    suffix === 'pickaxe' ||
    suffix === 'axe' ||
    suffix === 'shovel' ||
    suffix === 'hoe' ||
    suffix === 'sword'
  ) {
    return { category: suffix, tier };
  }
  return null;
}

const LEGACY_ENCHANT_ID_MAP: Readonly<Record<number, string>> = {
  0: 'protection',
  1: 'fire_protection',
  2: 'feather_falling',
  3: 'blast_protection',
  4: 'projectile_protection',
  5: 'respiration',
  6: 'aqua_affinity',
  7: 'thorns',
  8: 'depth_strider',
  9: 'frost_walker',
  10: 'binding_curse',
  16: 'sharpness',
  17: 'smite',
  18: 'bane_of_arthropods',
  19: 'knockback',
  20: 'fire_aspect',
  21: 'looting',
  22: 'sweeping_edge',
  32: 'efficiency',
  33: 'silk_touch',
  34: 'unbreaking',
  35: 'fortune',
  48: 'power',
  49: 'punch',
  50: 'flame',
  51: 'infinity',
  61: 'luck_of_the_sea',
  62: 'lure',
  65: 'loyalty',
  66: 'impaling',
  67: 'riptide',
  68: 'channeling',
  70: 'mending',
  71: 'vanishing_curse',
};

function unwrapNbtTag(raw: unknown): unknown {
  if (raw === null || raw === undefined || typeof raw !== 'object') return raw;
  const obj = raw as Record<string, unknown>;
  if ('value' in obj && ('type' in obj || Object.keys(obj).length === 1)) {
    return unwrapNbtTag(obj['value']);
  }
  return raw;
}

function collectEnchantmentPairs(
  payload: unknown,
  registry: McRegistryView | null | undefined,
  out: Map<string, number>,
): void {
  if (payload === null || payload === undefined || typeof payload !== 'object') return;
  const pushPair = (rawName: unknown, rawLvl: unknown): void => {
    let resolved = '';
    if (typeof rawName === 'string') {
      resolved = normalizeMcBlockName(rawName);
    } else if (typeof rawName === 'number' && Number.isFinite(rawName)) {
      const id = Math.floor(rawName);
      resolved = normalizeMcBlockName(registry?.enchantments?.[id]?.name ?? LEGACY_ENCHANT_ID_MAP[id] ?? '');
    }
    if (resolved === '') return;
    const lvl =
      typeof rawLvl === 'number' && Number.isFinite(rawLvl)
        ? Math.max(1, Math.floor(rawLvl))
        : typeof rawLvl === 'string' && /^\d+$/.test(rawLvl.trim())
          ? Math.max(1, Math.floor(Number(rawLvl.trim())))
          : 1;
    out.set(resolved, Math.max(out.get(resolved) ?? 0, lvl));
  };

  if (Array.isArray(payload)) {
    for (const entry of payload) {
      if (entry === null || entry === undefined || typeof entry !== 'object') continue;
      const rec = entry as Record<string, unknown>;
      const rawId = unwrapNbtTag(rec['name'] ?? rec['id'] ?? rec['enchantment']);
      const rawLvl = unwrapNbtTag(rec['lvl'] ?? rec['level'] ?? 1);
      pushPair(rawId, rawLvl);
    }
    return;
  }

  const rec = payload as Record<string, unknown>;
  if ('enchantments' in rec && rec['enchantments'] !== undefined) {
    collectEnchantmentPairs(rec['enchantments'], registry, out);
  }
  if ('levels' in rec && rec['levels'] !== undefined && typeof rec['levels'] === 'object') {
    const lvls = rec['levels'] as Record<string, unknown>;
    for (const [k, v] of Object.entries(lvls)) {
      pushPair(k, unwrapNbtTag(v));
    }
    return;
  }
  if ('data' in rec && rec['data'] !== undefined) {
    collectEnchantmentPairs(rec['data'], registry, out);
    return;
  }
  if ('value' in rec && rec['value'] !== undefined) {
    collectEnchantmentPairs(unwrapNbtTag(rec['value']), registry, out);
    return;
  }
  for (const [k, v] of Object.entries(rec)) {
    if (k === 'enchantments' || k === 'showInTooltip' || k === 'show_in_tooltip' || k === 'type') continue;
    if (typeof v === 'number' || typeof v === 'string') {
      pushPair(k, v);
    }
  }
}

/**
 * 统一解析物品附魔列表（兼容 MC 1.20.4 NBT、`item.enchants` 数组与 MC 1.21.1 Data Components）。
 */
export function extractItemEnchantments(
  item: McInventoryItemView | null | undefined,
  registry?: McRegistryView | null,
): readonly ItemEnchantmentEntry[] {
  if (!item) return [];
  const merged = new Map<string, number>();

  for (const key of ['enchantments', 'minecraft:enchantments', 'stored_enchantments', 'minecraft:stored_enchantments']) {
    try {
      const compVal = item.componentMap?.get?.(key);
      if (compVal !== undefined) collectEnchantmentPairs(compVal, registry, merged);
    } catch {
      /* ignore componentMap read error */
    }
  }

  const rawComponents = Reflect.get(item as object, 'components');
  if (Array.isArray(rawComponents)) {
    for (const comp of rawComponents) {
      if (comp === null || typeof comp !== 'object') continue;
      const t = Reflect.get(comp as object, 'type');
      if (
        t === 'enchantments' ||
        t === 'minecraft:enchantments' ||
        t === 'stored_enchantments' ||
        t === 'minecraft:stored_enchantments'
      ) {
        collectEnchantmentPairs(Reflect.get(comp as object, 'data') ?? comp, registry, merged);
      }
    }
  } else if (rawComponents !== null && rawComponents !== undefined && typeof rawComponents === 'object') {
    for (const key of ['enchantments', 'minecraft:enchantments', 'stored_enchantments', 'minecraft:stored_enchantments']) {
      const compVal = Reflect.get(rawComponents as object, key);
      if (compVal !== undefined) collectEnchantmentPairs(compVal, registry, merged);
    }
  }

  const rawNbt = item.nbt;
  if (rawNbt !== null && rawNbt !== undefined && typeof rawNbt === 'object') {
    try {
      const root = unwrapNbtTag(rawNbt);
      if (root !== null && typeof root === 'object') {
        for (const nbtKey of ['Enchantments', 'StoredEnchantments', 'ench']) {
          const listNode = Reflect.get(root as object, nbtKey);
          if (listNode !== undefined) {
            collectEnchantmentPairs(unwrapNbtTag(listNode), registry, merged);
          }
        }
      }
    } catch {
      /* ignore malformed nbt */
    }
  }

  try {
    if (item.enchants !== undefined && item.enchants !== null) {
      collectEnchantmentPairs(item.enchants, registry, merged);
    }
  } catch {
    /* ignore getter failure */
  }

  if (merged.size === 0) return [];
  return [...merged.entries()]
    .map(([name, level]) => ({ name, level }))
    .sort((a, b) => b.level - a.level || a.name.localeCompare(b.name));
}

/** 安全检测 MC 1.21.1 `enchants` 对象、Data Components 或旧版数组。 */
export function hasItemEnchantments(item: McInventoryItemView | null | undefined): boolean {
  if (!item) return false;
  if (extractItemEnchantments(item).length > 0) return true;
  if (
    item.componentMap?.has?.('enchantments') === true ||
    item.componentMap?.has?.('minecraft:enchantments') === true ||
    item.componentMap?.has?.('stored_enchantments') === true
  ) {
    return true;
  }
  return false;
}

const GEAR_DEFAULT_DURABILITY: Readonly<Record<string, number>> = {
  shield: 336,
  bow: 384,
  crossbow: 465,
  trident: 250,
  flint_and_steel: 64,
  fishing_rod: 64,
  shears: 238,
  elytra: 432,
  mace: 500,
  brush: 64,
  carrot_on_a_stick: 25,
  warped_fungus_on_a_stick: 100,
  turtle_helmet: 275,
  wolf_armor: 64,
  leather_helmet: 55,
  leather_chestplate: 80,
  leather_leggings: 75,
  leather_boots: 65,
  chainmail_helmet: 165,
  chainmail_chestplate: 240,
  chainmail_leggings: 225,
  chainmail_boots: 195,
  iron_helmet: 165,
  iron_chestplate: 240,
  iron_leggings: 225,
  iron_boots: 195,
  golden_helmet: 77,
  golden_chestplate: 112,
  golden_leggings: 105,
  golden_boots: 91,
  diamond_helmet: 363,
  diamond_chestplate: 528,
  diamond_leggings: 495,
  diamond_boots: 429,
  netherite_helmet: 407,
  netherite_chestplate: 592,
  netherite_leggings: 555,
  netherite_boots: 481,
};

function classifySpecialGearCategory(
  name: string,
): InventoryGearEntry['category'] | null {
  if (
    name === 'elytra' ||
    name === 'turtle_helmet' ||
    name.endsWith('_helmet') ||
    name.endsWith('_chestplate') ||
    name.endsWith('_leggings') ||
    name.endsWith('_boots')
  ) {
    return 'armor';
  }
  if (name === 'shield' || name === 'totem_of_undying') {
    return 'offhand_gear';
  }
  if (name === 'bow' || name === 'crossbow' || name === 'trident') {
    return 'ranged';
  }
  if (
    name === 'flint_and_steel' ||
    name === 'fishing_rod' ||
    name === 'brush' ||
    name === 'mace'
  ) {
    return 'utility_gear';
  }
  return null;
}

export function readItemDurability(
  bot: McBotLike | null | undefined,
  item: McInventoryItemView,
  fallbackTier: ToolTier | null,
  normNameOverride?: string,
): {
  readonly durabilityUsed: number | null;
  readonly maxDurability: number | null;
  readonly remainingDurability: number | null;
} {
  const norm = normNameOverride ?? (item.name ? normalizeMcBlockName(item.name) : '');
  let maxDur: number | null =
    typeof item.maxDurability === 'number' && Number.isFinite(item.maxDurability) && item.maxDurability > 0
      ? Math.floor(item.maxDurability)
      : null;

  if (maxDur === null && typeof item.type === 'number' && bot?.registry?.items?.[item.type]?.maxDurability) {
    const regMax = bot.registry.items[item.type]?.maxDurability;
    if (typeof regMax === 'number' && Number.isFinite(regMax) && regMax > 0) {
      maxDur = Math.floor(regMax);
    }
  }
  if (maxDur === null && norm !== '') {
    const byNameMax = bot?.registry?.itemsByName?.[norm]?.maxDurability;
    if (typeof byNameMax === 'number' && Number.isFinite(byNameMax) && byNameMax > 0) {
      maxDur = Math.floor(byNameMax);
    }
  }
  if (maxDur === null && norm !== '' && GEAR_DEFAULT_DURABILITY[norm] !== undefined) {
    maxDur = GEAR_DEFAULT_DURABILITY[norm]!;
  }
  if (maxDur === null && fallbackTier !== null) {
    maxDur = DEFAULT_MAX_DURABILITY_BY_TIER[fallbackTier] ?? null;
  }

  let used: number | null =
    typeof item.durabilityUsed === 'number' && Number.isFinite(item.durabilityUsed)
      ? Math.max(0, Math.floor(item.durabilityUsed))
      : null;

  if (used === null && maxDur !== null) {
    const dmgComp = item.componentMap?.get?.('damage') as { readonly data?: unknown } | undefined;
    if (typeof dmgComp?.data === 'number' && Number.isFinite(dmgComp.data)) {
      used = Math.max(0, Math.floor(dmgComp.data));
    }
  }
  if (used === null && maxDur !== null) {
    used = 0;
  }

  const remaining =
    maxDur !== null && used !== null ? Math.max(0, maxDur - used) : null;

  return {
    durabilityUsed: used,
    maxDurability: maxDur,
    remainingDurability: remaining,
  };
}

function isLogItemName(name: string): boolean {
  return name.endsWith('_log') || name.endsWith('_stem') || name === 'bamboo_block' || name === 'stripped_bamboo_block';
}

const STACK_SIZE_16_EXACT: ReadonlySet<string> = new Set([
  'ender_pearl',
  'snowball',
  'egg',
  'bucket',
  'honey_bottle',
  'armor_stand',
  'written_book',
  'writable_book',
]);

const STACK_SIZE_1_EXACT: ReadonlySet<string> = new Set([
  'bow',
  'crossbow',
  'trident',
  'shield',
  'fishing_rod',
  'flint_and_steel',
  'shears',
  'elytra',
  'mace',
  'totem_of_undying',
  'milk_bucket',
  'water_bucket',
  'lava_bucket',
  'powder_snow_bucket',
  'potion',
  'splash_potion',
  'lingering_potion',
  'enchanted_book',
  'saddle',
  'minecart',
  'hopper_minecart',
  'chest_minecart',
  'furnace_minecart',
  'tnt_minecart',
  'spyglass',
  'brush',
  'goat_horn',
  'wolf_armor',
  'turtle_helmet',
  'carrot_on_a_stick',
  'warped_fungus_on_a_stick',
  'recovery_compass',
  'bundle',
  'cake',
  'shulker_box',
]);

/** 解析 MC 已知特殊堆叠上限（1 或 16），未知返回 null 以便回落到注册表/64。 */
export function resolveKnownItemStackSize(rawName: string): number | null {
  const norm = normalizeMcBlockName(rawName);
  if (norm === '') return null;
  if (
    STACK_SIZE_16_EXACT.has(norm) ||
    norm.endsWith('_banner') ||
    norm.endsWith('_sign') ||
    norm.endsWith('_hanging_sign')
  ) {
    return 16;
  }
  if (
    STACK_SIZE_1_EXACT.has(norm) ||
    norm.endsWith('_sword') ||
    norm.endsWith('_pickaxe') ||
    norm.endsWith('_axe') ||
    norm.endsWith('_shovel') ||
    norm.endsWith('_hoe') ||
    norm.endsWith('_helmet') ||
    norm.endsWith('_chestplate') ||
    norm.endsWith('_leggings') ||
    norm.endsWith('_boots') ||
    norm.endsWith('_boat') ||
    norm.endsWith('_chest_boat') ||
    norm.endsWith('_bed') ||
    norm.endsWith('_bucket') ||
    norm.endsWith('_shulker_box') ||
    norm.startsWith('music_disc_')
  ) {
    return 1;
  }
  return null;
}

function resolveSlotMaxStack(
  bot: McBotLike | null | undefined,
  item: McInventoryItemView,
  normName: string,
): number {
  if (typeof item.stackSize === 'number' && Number.isFinite(item.stackSize) && item.stackSize > 0) {
    return Math.floor(item.stackSize);
  }
  const regById =
    typeof item.type === 'number' ? bot?.registry?.items?.[item.type]?.stackSize : undefined;
  const regByName = normName !== '' ? bot?.registry?.itemsByName?.[normName]?.stackSize : undefined;
  const regSize =
    typeof regById === 'number' && Number.isFinite(regById) && regById > 0
      ? Math.floor(regById)
      : typeof regByName === 'number' && Number.isFinite(regByName) && regByName > 0
        ? Math.floor(regByName)
        : null;
  if (regSize !== null && regSize < 64) {
    return regSize;
  }
  const known = resolveKnownItemStackSize(normName);
  if (known !== null) return known;
  return regSize ?? 64;
}

function computePartialSlotRooms(
  bot: McBotLike | null | undefined,
  rawItems: readonly (McInventoryItemView | null | undefined)[],
): Record<string, number> {
  const partialSlotRooms: Record<string, number> = {};
  for (const raw of rawItems) {
    if (!raw || typeof raw.name !== 'string') continue;
    const count = typeof raw.count === 'number' && Number.isFinite(raw.count) ? Math.floor(raw.count) : 0;
    if (count <= 0) continue;
    const name = normalizeMcBlockName(raw.name);
    if (name === '') continue;
    const maxStack = resolveSlotMaxStack(bot, raw, name);
    const room = Math.max(0, maxStack - count);
    partialSlotRooms[name] = (partialSlotRooms[name] ?? 0) + room;
  }
  return partialSlotRooms;
}

/** 汇总当前背包物品、工具、护甲、特殊装备、快捷栏与关键材料统计。 */
export function summarizeInventory(bot: McBotLike | null | undefined): InventorySummary {
  const totalSlots = 36;
  const rawItems =
    typeof bot?.inventory?.items === 'function' ? (bot.inventory.items() ?? []) : [];

  const counts = new Map<string, number>();
  const tools: InventoryToolEntry[] = [];
  const specialGear: InventoryGearEntry[] = [];

  const buildGearEntry = (
    raw: McInventoryItemView,
    name: string,
    slotNum: number | null,
    category: InventoryGearEntry['category'],
  ): InventoryGearEntry => {
    const enchantments = extractItemEnchantments(raw, bot?.registry);
    const dur = readItemDurability(bot, raw, null, name);
    const lowDurability =
      dur.remainingDurability !== null &&
      dur.maxDurability !== null &&
      dur.maxDurability > 0 &&
      (dur.remainingDurability <= 15 || dur.remainingDurability / dur.maxDurability <= 0.15);
    const count =
      typeof raw.count === 'number' && Number.isFinite(raw.count) && raw.count > 0
        ? Math.floor(raw.count)
        : 1;
    return {
      slot: slotNum,
      name,
      category,
      durabilityUsed: dur.durabilityUsed,
      maxDurability: dur.maxDurability,
      remainingDurability: dur.remainingDurability,
      enchanted: enchantments.length > 0 || hasItemEnchantments(raw),
      enchantments,
      lowDurability,
      count,
    };
  };

  for (const raw of rawItems) {
    if (!raw || typeof raw.name !== 'string' || raw.name.trim() === '') continue;
    const name = normalizeMcBlockName(raw.name);
    const count =
      typeof raw.count === 'number' && Number.isFinite(raw.count) && raw.count > 0
        ? Math.floor(raw.count)
        : 1;
    counts.set(name, (counts.get(name) ?? 0) + count);
    const slotNum = typeof raw.slot === 'number' && Number.isFinite(raw.slot) ? Math.floor(raw.slot) : null;

    const parsed = parseToolDescriptor(name);
    if (parsed !== null) {
      const dur = readItemDurability(bot, raw, parsed.category === 'shears' ? 'iron' : parsed.tier, name);
      const enchantments = extractItemEnchantments(raw, bot?.registry);
      tools.push({
        name,
        category: parsed.category,
        tier: parsed.tier,
        miningLevel: TIER_LEVEL[parsed.tier],
        durabilityUsed: dur.durabilityUsed,
        maxDurability: dur.maxDurability,
        remainingDurability: dur.remainingDurability,
        enchanted: enchantments.length > 0 || hasItemEnchantments(raw),
        enchantments,
        slot: slotNum,
        rawItem: raw,
      });
    }

    const gearCat = classifySpecialGearCategory(name);
    if (gearCat !== null) {
      specialGear.push(buildGearEntry(raw, name, slotNum, gearCat));
    }
  }

  // 若仅有 heldItem 而 inventory.items 未覆盖（极简测试替身兜底），补入手持记录
  const heldNameRaw = bot?.heldItem?.name;
  const heldName =
    typeof heldNameRaw === 'string' && heldNameRaw.trim() !== ''
      ? normalizeMcBlockName(heldNameRaw)
      : null;
  if (rawItems.length === 0 && heldName !== null && bot?.heldItem) {
    const c =
      typeof bot.heldItem.count === 'number' && Number.isFinite(bot.heldItem.count) && bot.heldItem.count > 0
        ? Math.floor(bot.heldItem.count)
        : 1;
    counts.set(heldName, c);
    const heldAsView: McInventoryItemView = {
      name: heldName,
      count: c,
      ...(typeof bot.heldItem.slot === 'number' ? { slot: bot.heldItem.slot } : {}),
      durabilityUsed: bot.heldItem.durabilityUsed ?? null,
      maxDurability: bot.heldItem.maxDurability ?? null,
      enchants: bot.heldItem.enchants,
      nbt: bot.heldItem.nbt,
    };
    const parsed = parseToolDescriptor(heldName);
    if (parsed !== null) {
      const dur = readItemDurability(bot, heldAsView, parsed.tier, heldName);
      const enchantments = extractItemEnchantments(heldAsView, bot?.registry);
      tools.push({
        name: heldName,
        category: parsed.category,
        tier: parsed.tier,
        miningLevel: TIER_LEVEL[parsed.tier],
        durabilityUsed: dur.durabilityUsed,
        maxDurability: dur.maxDurability,
        remainingDurability: dur.remainingDurability,
        enchanted: enchantments.length > 0 || hasItemEnchantments(heldAsView),
        enchantments,
        slot: typeof bot.heldItem.slot === 'number' ? bot.heldItem.slot : null,
        rawItem: heldAsView,
      });
    }
  }

  const invSlots = bot?.inventory?.slots;
  const armor: InventoryGearEntry[] = [];
  if (Array.isArray(invSlots)) {
    for (const sIdx of [5, 6, 7, 8] as const) {
      const armorRaw = invSlots[sIdx];
      if (!armorRaw || typeof armorRaw.name !== 'string' || armorRaw.name.trim() === '') continue;
      const aName = normalizeMcBlockName(armorRaw.name);
      armor.push(buildGearEntry(armorRaw, aName, sIdx, 'armor'));
    }
  }

  const rawEmpty =
    typeof bot?.inventory?.emptySlotCount === 'function'
      ? bot.inventory.emptySlotCount()
      : Math.max(0, totalSlots - rawItems.length);
  const emptySlots = Number.isFinite(rawEmpty)
    ? Math.max(0, Math.min(totalSlots, Math.floor(rawEmpty)))
    : Math.max(0, totalSlots - rawItems.length);

  let logs = 0;
  let planks = 0;
  let safeFoodCount = 0;
  for (const [name, cnt] of counts) {
    if (isLogItemName(name)) logs += cnt;
    if (name.endsWith('_planks')) planks += cnt;
    if (SAFE_FOOD_SET.has(name)) safeFoodCount += cnt;
  }

  const keyMaterials: InventoryKeyMaterials = {
    logs,
    planks,
    sticks: counts.get('stick') ?? 0,
    cobblestone:
      (counts.get('cobblestone') ?? 0) +
      (counts.get('cobbled_deepslate') ?? 0) +
      (counts.get('blackstone') ?? 0),
    ironIngots: counts.get('iron_ingot') ?? 0,
    diamonds: counts.get('diamond') ?? 0,
    coal: (counts.get('coal') ?? 0) + (counts.get('charcoal') ?? 0),
    safeFoodCount,
    craftingTables: counts.get('crafting_table') ?? 0,
  };

  const items: InventoryItemCount[] = [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

  const offHandRaw = invSlots?.[45] ?? null;
  const offHandSlotNameRaw = offHandRaw?.name;
  const offHandItemName =
    typeof offHandSlotNameRaw === 'string' && offHandSlotNameRaw.trim() !== ''
      ? normalizeMcBlockName(offHandSlotNameRaw)
      : null;
  const offHandItem =
    offHandRaw !== null && offHandItemName !== null
      ? buildGearEntry(
          offHandRaw,
          offHandItemName,
          45,
          classifySpecialGearCategory(offHandItemName) ?? 'offhand_gear',
        )
      : null;

  const rawQuickBar = bot ? Reflect.get(bot as object, 'quickBarSlot') : undefined;
  const selectedHotbarIdx =
    typeof rawQuickBar === 'number' && Number.isFinite(rawQuickBar)
      ? Math.max(0, Math.min(8, Math.floor(rawQuickBar)))
      : typeof bot?.heldItem?.slot === 'number' && bot.heldItem.slot >= 36 && bot.heldItem.slot <= 44
        ? bot.heldItem.slot - 36
        : null;

  const hotbar: InventoryHotbarSlot[] = [];
  if (Array.isArray(invSlots)) {
    for (let hi = 0; hi < 9; hi += 1) {
      const slotIdx = 36 + hi;
      const slotRaw = invSlots[slotIdx] ?? null;
      if (slotRaw && typeof slotRaw.name === 'string' && slotRaw.name.trim() !== '') {
        const sName = normalizeMcBlockName(slotRaw.name);
        const parsedTool = parseToolDescriptor(sName);
        const dur = readItemDurability(bot, slotRaw, parsedTool?.tier ?? null, sName);
        const enchantments = extractItemEnchantments(slotRaw, bot?.registry);
        const count =
          typeof slotRaw.count === 'number' && Number.isFinite(slotRaw.count) && slotRaw.count > 0
            ? Math.floor(slotRaw.count)
            : 1;
        hotbar.push({
          hotbarIndex: hi,
          slot: slotIdx,
          name: sName,
          count,
          selected: selectedHotbarIdx === hi,
          remainingDurability: dur.remainingDurability,
          maxDurability: dur.maxDurability,
          enchantments,
        });
      } else {
        hotbar.push({
          hotbarIndex: hi,
          slot: slotIdx,
          name: null,
          count: 0,
          selected: selectedHotbarIdx === hi,
          remainingDurability: null,
          maxDurability: null,
          enchantments: [],
        });
      }
    }
  }

  const partialSlotRooms = computePartialSlotRooms(bot, rawItems);

  return {
    totalSlots,
    emptySlots,
    usedSlots: totalSlots - emptySlots,
    items,
    partialSlotRooms,
    tools,
    keyMaterials,
    heldItemName: heldName,
    offHandItemName,
    ...(armor.length > 0 ? { armor } : {}),
    ...(specialGear.length > 0 ? { specialGear } : {}),
    ...(offHandItem !== null ? { offHandItem } : {}),
    ...(hotbar.length > 0 ? { hotbar } : {}),
    isFull: emptySlots === 0,
  };
}

/** 珍贵/附魔工具濒坏保护判定（仅钻石/下界合金或带附魔工具剩余耐久 <= 3 停用；普通无附魔铁/石/木工具允许自然用完）。 */
export function isProtectedLowDurabilityTool(tool: InventoryToolEntry): boolean {
  if (tool.remainingDurability === null) return false;
  const precious =
    tool.tier === 'diamond' ||
    tool.tier === 'netherite' ||
    tool.enchanted;
  return precious && tool.remainingDurability <= PRECIOUS_TOOL_PROTECT_DURABILITY;
}

/** `gather` 留空 `blockName` 时的天然资源判断（过滤泥土、草方块等杂物）。 */
export function classifyNaturalResourceBlock(
  rawName: string,
): { readonly isNatural: boolean; readonly priority: number } {
  const name = normalizeMcBlockName(rawName);
  if (
    name === '' ||
    EXCLUDED_NATURAL_SOIL_OR_FOLIAGE.has(name) ||
    EXCLUDED_NATURAL_ICE_BLOCKS.has(name)
  ) {
    return { isNatural: false, priority: 0 };
  }
  if (
    isLogItemName(name) ||
    name.endsWith('_ore') ||
    name === 'ancient_debris' ||
    name === 'clay' ||
    name === 'coal_block' ||
    name === 'raw_iron_block' ||
    name === 'raw_copper_block' ||
    name === 'raw_gold_block'
  ) {
    return { isNatural: true, priority: 1 };
  }
  if (
    TIER_WOOD_STONE_CONSERVE_BLOCKS.has(name) ||
    TIER_STONE_BLOCKS.has(name) ||
    TIER_IRON_BLOCKS.has(name) ||
    name === 'sand' ||
    name === 'red_sand' ||
    name === 'gravel' ||
    name === 'melon' ||
    name === 'pumpkin' ||
    name === 'sugar_cane' ||
    name === 'hay_block' ||
    name === 'bone_block' ||
    name === 'snow_block' ||
    name === 'glowstone'
  ) {
    return { isNatural: true, priority: 2 };
  }
  return { isNatural: false, priority: 0 };
}

/** 判定方块是否属于徒手瞬破且不消耗耐久的植被/脆弱装饰物。 */
export function isBareHandInstantBlock(name: string): boolean {
  if (BARE_HAND_INSTANT_BLOCKS.has(name)) return true;
  return (
    name.endsWith('_sapling') ||
    name.endsWith('_flower') ||
    name.endsWith('_tulip') ||
    name.endsWith('_azalea') ||
    name.endsWith('_torch')
  );
}

export function isAxeWoodBlock(name: string): boolean {
  if (AXE_WOOD_EXACT.has(name) || WOOD_SLAB_NAMES.has(name)) return true;
  return (
    isLogItemName(name) ||
    name.endsWith('_wood') ||
    name.endsWith('_hyphae') ||
    name.endsWith('_planks') ||
    name.endsWith('_fence') ||
    name.endsWith('_fence_gate') ||
    name.endsWith('_door') ||
    name.endsWith('_trapdoor') ||
    name.endsWith('_sign') ||
    name.endsWith('_hanging_sign')
  );
}

export function isPickaxeBlockByName(name: string): boolean {
  if (
    TIER_DIAMOND_BLOCKS.has(name) ||
    TIER_IRON_BLOCKS.has(name) ||
    TIER_STONE_BLOCKS.has(name) ||
    TIER_WOOD_STONE_CONSERVE_BLOCKS.has(name)
  ) {
    return true;
  }
  return (
    name.endsWith('_ore') ||
    name.endsWith('_bricks') ||
    name.endsWith('_terracotta') ||
    name.endsWith('_concrete') ||
    name.endsWith('cobblestone') ||
    name.endsWith('deepslate') ||
    name.endsWith('sandstone') ||
    name.endsWith('_stone') ||
    name.endsWith('stone_wall') ||
    name.startsWith('copper_') ||
    name.startsWith('oxidized_copper') ||
    name.startsWith('weathered_copper') ||
    name.startsWith('exposed_copper') ||
    name.startsWith('waxed_')
  );
}

export function resolveRequiredPickaxeTier(
  bot: McBotLike | null | undefined,
  block: McBlockView,
  blockName: string,
): { readonly pickaxeRequired: boolean; readonly minTier: ToolTier | null } {
  // 1) 若存在真实 1.21.1 `harvestTools` 且注册表可读，优先依据准确的可采集镐清单反推最低等级
  const ht = block.harvestTools;
  const byName = bot?.registry?.itemsByName;
  if (ht && byName) {
    for (const spec of PICKAXE_TIER_NAMES) {
      const id = byName[spec.name]?.id;
      if (id !== undefined && (ht as Record<string, boolean>)[String(id)] === true) {
        return { pickaxeRequired: true, minTier: spec.tier };
      }
    }
    // 某些方块 harvestTools 非空但只有特定非镐工具（如蜘蛛网之于剪刀/剑），继续走材质判断
    if (Object.keys(ht).length > 0 && !isPickaxeBlockByName(blockName)) {
      return { pickaxeRequired: false, minTier: null };
    }
  }

  // 2) 回退到 MC 1.21.1 精确阶梯表（兼容无 registry 的离线测试替身）
  if (TIER_DIAMOND_BLOCKS.has(blockName)) return { pickaxeRequired: true, minTier: 'diamond' };
  if (TIER_IRON_BLOCKS.has(blockName)) return { pickaxeRequired: true, minTier: 'iron' };
  if (TIER_STONE_BLOCKS.has(blockName)) return { pickaxeRequired: true, minTier: 'stone' };
  if (isPickaxeBlockByName(blockName)) return { pickaxeRequired: true, minTier: 'wood' };
  return { pickaxeRequired: false, minTier: null };
}

function comparePreferHigherTier(a: InventoryToolEntry, b: InventoryToolEntry): number {
  const speedDiff = TIER_SPEED_RANK[b.tier] - TIER_SPEED_RANK[a.tier];
  if (speedDiff !== 0) return speedDiff;
  const remA = a.remainingDurability ?? Number.MAX_SAFE_INTEGER;
  const remB = b.remainingDurability ?? Number.MAX_SAFE_INTEGER;
  return remA - remB; // 同阶优先消耗剩耐久较少的旧工具，减少背包占位
}

export interface SelectToolOptions {
  readonly ignoreLowDurability?: boolean;
  readonly allowNonHarvestDig?: boolean;
  readonly preferShears?: boolean;
}

const HOE_BLOCKS = new Set([
  'hay_block',
  'target',
  'dried_kelp_block',
  'shroomlight',
  'nether_wart_block',
  'warped_wart_block',
  'sponge',
  'wet_sponge',
  'moss_block',
  'moss_carpet',
  'pale_moss_block',
  'pale_moss_carpet',
  'sculk',
  'sculk_catalyst',
  'sculk_shrieker',
  'sculk_sensor',
  'calibrated_sculk_sensor',
  'sculk_vein',
]);

const SHEARS_ALWAYS_BLOCKS = new Set([
  'cobweb',
  'vine',
  'glow_lichen',
  'seagrass',
  'tall_seagrass',
  'hanging_roots',
  'twisting_vines',
  'weeping_vines',
  'pale_hanging_moss',
]);

const SHEARS_OPTIONAL_FOLIAGE_BLOCKS = new Set([
  'short_grass',
  'tall_grass',
  'grass',
  'fern',
  'large_fern',
  'dead_bush',
]);

const SWORD_BLOCKS = new Set([
  'bamboo',
  'cobweb',
]);

/**
 * 为目标方块选择符合 MC 1.21.1 规则与节俭策略的最优工具。
 */
export function selectBestToolForBlock(
  bot: McBotLike | null | undefined,
  block: McBlockView | null | undefined,
  options?: SelectToolOptions,
): ToolSelectionResult {
  if (!block || typeof block.name !== 'string' || block.name.trim() === '') {
    return { action: 'bare_hand', canHarvest: true, reason: '未提供方块信息，使用空手' };
  }

  const blockName = normalizeMcBlockName(block.name);
  const skipLowDur = options?.ignoreLowDurability === true;
  const summary = summarizeInventory(bot);
  const pickUsableByCategory = (cat: ToolCategory): InventoryToolEntry[] =>
    summary.tools
      .filter((t) => t.category === cat && (skipLowDur || !isProtectedLowDurabilityTool(t)))
      .sort(comparePreferHigherTier);

  if (
    SHEARS_ALWAYS_BLOCKS.has(blockName) ||
    blockName.endsWith('_leaves') ||
    blockName.endsWith('_wool')
  ) {
    const shears = pickUsableByCategory('shears');
    if (shears.length > 0) {
      return {
        action: 'equip_tool',
        canHarvest: true,
        tool: shears[0]!,
        reason: `选用剪刀 ${shears[0]!.name} 采集 ${blockName}`,
      };
    }
    if (blockName === 'cobweb') {
      const swords = pickUsableByCategory('sword');
      if (swords.length > 0) {
        return {
          action: 'equip_tool',
          canHarvest: true,
          tool: swords[0]!,
          reason: `选用剑 ${swords[0]!.name} 快速清理蜘蛛网`,
        };
      }
    }
    if (blockName.endsWith('_leaves')) {
      const hoes = pickUsableByCategory('hoe');
      if (hoes.length > 0) {
        return {
          action: 'equip_tool',
          canHarvest: true,
          tool: hoes[0]!,
          reason: `选用锄 ${hoes[0]!.name} 加速清理树叶 ${blockName}`,
        };
      }
    }
  }

  if (
    SHEARS_OPTIONAL_FOLIAGE_BLOCKS.has(blockName) &&
    (options?.preferShears === true || normalizeMcBlockName(bot?.heldItem?.name) === 'shears')
  ) {
    const shears = pickUsableByCategory('shears');
    if (shears.length > 0) {
      return {
        action: 'equip_tool',
        canHarvest: true,
        tool: shears[0]!,
        reason: `保留/选用剪刀 ${shears[0]!.name} 剪取植被 ${blockName}`,
      };
    }
  }

  if (SWORD_BLOCKS.has(blockName)) {
    const swords = pickUsableByCategory('sword');
    if (swords.length > 0) {
      return {
        action: 'equip_tool',
        canHarvest: true,
        tool: swords[0]!,
        reason: `选用剑 ${swords[0]!.name} 砍断 ${blockName}`,
      };
    }
  }

  if (HOE_BLOCKS.has(blockName) || block.material === 'mineable/hoe') {
    const hoes = pickUsableByCategory('hoe');
    if (hoes.length > 0) {
      return {
        action: 'equip_tool',
        canHarvest: true,
        tool: hoes[0]!,
        reason: `选用锄 ${hoes[0]!.name} 采集农林方块 ${blockName}`,
      };
    }
  }

  if (isBareHandInstantBlock(blockName)) {
    return {
      action: 'bare_hand',
      canHarvest: true,
      reason: `${blockName} 属徒手瞬破植被/零消耗方块，使用空手避免磨损工具`,
    };
  }

  const allPickaxes = summary.tools.filter((t) => t.category === 'pickaxe');
  const usablePickaxes = allPickaxes.filter((t) => skipLowDur || !isProtectedLowDurabilityTool(t));
  const protectedPickaxe = skipLowDur ? null : allPickaxes.find((t) => isProtectedLowDurabilityTool(t)) ?? null;

  const { pickaxeRequired, minTier } = resolveRequiredPickaxeTier(bot, block, blockName);
  if (pickaxeRequired && minTier !== null) {
    const reqLevel = TIER_LEVEL[minTier];
    const eligible = usablePickaxes.filter((t) => {
      if (t.miningLevel < reqLevel) return false;
      if (typeof block.canHarvest === 'function' && typeof t.rawItem.type === 'number') {
        try {
          if (!block.canHarvest(t.rawItem.type)) return false;
        } catch {
          // 忽略异常回退等级判断
        }
      }
      return true;
    });

    if (eligible.length === 0) {
      if (options?.allowNonHarvestDig === true) {
        return {
          action: 'bare_hand',
          canHarvest: true,
          reason: `允许非收获清除 ${blockName}，跳过缺镐限制改用空手`,
        };
      }
      const tierLabelsCn: Readonly<Record<string, string>> = {
        wood: '木',
        stone: '石',
        iron: '铁',
        diamond: '钻石',
        gold: '金',
        netherite: '下界合金',
      };
      const tierCn = tierLabelsCn[minTier] ?? minTier;
      return {
        action: 'insufficient_tool_tier',
        canHarvest: false,
        requiredCategory: 'pickaxe',
        requiredTier: minTier,
        protectedLowDurabilityTool: protectedPickaxe,
        reason:
          protectedPickaxe !== null && protectedPickaxe.miningLevel >= reqLevel
            ? `挖掘 ${blockName} 需要 ${tierCn} 及以上镐；背包中 ${protectedPickaxe.name} 剩余耐久仅 ${protectedPickaxe.remainingDurability}，已触发珍贵/附魔工具保护；若仅为打通道路或脱困，带 ignoreDanger: true 调用可改用空手强行破开（不掉落物品且耗时较长）`
            : `挖掘 ${blockName} 至少需要 ${tierCn} 级镐，背包中暂无达标可用镐；徒手强行破开不会掉落物品且耗时较长，若仅为打通道路或脱困，带 ignoreDanger: true 调用即可强行徒手破开`,
      };
    }

    // 节俭共用：普通石头/圆石/煤矿等石阶方块优先用石镐，省下铁/钻/下界合金镐耐久（不再强迫降回慢速木镐）
    if (TIER_WOOD_STONE_CONSERVE_BLOCKS.has(blockName)) {
      const stonePicks = eligible.filter((t) => t.tier === 'stone').sort(comparePreferHigherTier);
      if (stonePicks.length > 0) {
        const chosen = stonePicks[0]!;
        return {
          action: 'equip_tool',
          canHarvest: true,
          tool: chosen,
          reason: `对 ${blockName} 优先使用石镐（${chosen.name}）以节省高阶镐耐久`,
        };
      }
    }

    const best = [...eligible].sort(comparePreferHigherTier)[0]!;
    return {
      action: 'equip_tool',
      canHarvest: true,
      tool: best,
      reason: `选用达标高效镐 ${best.name} 挖掘 ${blockName}`,
    };
  }

  // 木材类方块 -> 最优可用斧（无则空手，绝不用镐或铲）
  if (isAxeWoodBlock(blockName) || block.material === 'mineable/axe') {
    const axes = pickUsableByCategory('axe');
    if (axes.length > 0) {
      return {
        action: 'equip_tool',
        canHarvest: true,
        tool: axes[0]!,
        reason: `选用 ${axes[0]!.name} 砍伐木质方块 ${blockName}`,
      };
    }
    return { action: 'bare_hand', canHarvest: true, reason: `无可用斧，徒手采集 ${blockName}` };
  }

  // 土壤/沙/砾石类方块 -> 最优可用铲（无则空手，绝不用镐或斧）
  if (SHOVEL_BLOCKS.has(blockName) || block.material === 'mineable/shovel') {
    const shovels = pickUsableByCategory('shovel');
    if (shovels.length > 0) {
      return {
        action: 'equip_tool',
        canHarvest: true,
        tool: shovels[0]!,
        reason: `选用 ${shovels[0]!.name} 挖掘松软方块 ${blockName}`,
      };
    }
    return { action: 'bare_hand', canHarvest: true, reason: `无可用铲，徒手挖掘 ${blockName}` };
  }

  return { action: 'bare_hand', canHarvest: true, reason: `${blockName} 无需专有工具，使用空手` };
}

function highestHealthyLevel(
  tools: readonly InventoryToolEntry[],
  category: ToolCategory,
): number {
  let max = -1;
  for (const t of tools) {
    if (t.category !== category) continue;
    if (t.tier === 'gold') continue; // 金工具不计入健康主力等级
    if (isProtectedLowDurabilityTool(t)) continue;
    if (t.remainingDurability !== null && t.remainingDurability <= HEALTHY_TOOL_MIN_DURABILITY) {
      continue;
    }
    if (t.miningLevel > max) max = t.miningLevel;
  }
  return max;
}

function countHealthyByCategory(
  tools: readonly InventoryToolEntry[],
  category: ToolCategory,
  minLevel: number,
): number {
  let cnt = 0;
  for (const t of tools) {
    if (t.category !== category || t.tier === 'gold') continue;
    if (isProtectedLowDurabilityTool(t)) continue;
    if (t.remainingDurability !== null && t.remainingDurability <= HEALTHY_TOOL_MIN_DURABILITY) {
      continue;
    }
    if (t.miningLevel >= minLevel) cnt += 1;
  }
  return cnt;
}

function computeTotalPlankEquivalents(
  items: readonly InventoryItemCount[],
): { readonly supplyByPlank: Map<string, number>; readonly totalPlankEquiv: number } {
  const supplyByPlank = new Map<string, number>();
  let totalPlankEquiv = 0;
  for (const it of items) {
    const name = normalizeMcBlockName(it.name);
    if (name.endsWith('_planks')) {
      supplyByPlank.set(name, (supplyByPlank.get(name) ?? 0) + it.count);
      totalPlankEquiv += it.count;
    } else if (Object.hasOwn(LOG_TO_PLANKS, name)) {
      const plankName = LOG_TO_PLANKS[name]!;
      const eq = it.count * plankYieldForLog(name);
      supplyByPlank.set(plankName, (supplyByPlank.get(plankName) ?? 0) + eq);
      totalPlankEquiv += eq;
    } else if (isLogItemName(name)) {
      const fallbackEq = it.count * plankYieldForLog(name);
      const fallbackKey = `${name}__planks`;
      supplyByPlank.set(fallbackKey, (supplyByPlank.get(fallbackKey) ?? 0) + fallbackEq);
      totalPlankEquiv += fallbackEq;
    }
  }
  return { supplyByPlank, totalPlankEquiv };
}

function canAllocateSpeciesPlanks(
  supplyByPlank: ReadonlyMap<string, number>,
  needs: readonly number[],
): boolean {
  const demands = needs.filter((n) => n > 0);
  if (demands.length === 0) return true;
  const capacities = [...supplyByPlank.values()].filter((v) => v > 0);
  const canPlace = (idx: number): boolean => {
    if (idx >= demands.length) return true;
    const need = demands[idx]!;
    for (let i = 0; i < capacities.length; i += 1) {
      if (capacities[i]! >= need) {
        capacities[i]! -= need;
        if (canPlace(idx + 1)) return true;
        capacities[i]! += need;
      }
    }
    return false;
  };
  return canPlace(0);
}

function buildWoodAndStickCheck(
  items: readonly InventoryItemCount[],
  km: InventoryKeyMaterials,
  hasTableInWorld: boolean,
  needHeadMaterial: 'planks' | 'cobblestone' | 'iron_ingot' | 'diamond',
  headCount: number,
  sticksNeeded = 2,
  extraPlanksNeeded = 0,
): {
  readonly canMakeTool: boolean;
  readonly canMakeWithTable: boolean;
  readonly needsTableBuild: boolean;
  readonly missing: readonly { readonly item: string; readonly needed: number; readonly have: number }[];
} {
  const needsTableBuild = !hasTableInWorld && km.craftingTables === 0;
  const normalizedSticksNeeded = Math.max(0, Math.floor(sticksNeeded));
  const stickBatchesNeeded =
    normalizedSticksNeeded === 0 || km.sticks >= normalizedSticksNeeded ? 0 : 1;
  const planksForSticks = stickBatchesNeeded * 2;
  const planksForTable = needsTableBuild ? 4 : 0;
  const planksForHead =
    (needHeadMaterial === 'planks' ? headCount : 0) + Math.max(0, Math.floor(extraPlanksNeeded));
  const { supplyByPlank, totalPlankEquiv: totalPlanksAvailable } = computeTotalPlankEquivalents(items);

  const missing: { readonly item: string; readonly needed: number; readonly have: number }[] = [];
  if (needHeadMaterial === 'cobblestone' && km.cobblestone < headCount) {
    missing.push({ item: 'cobblestone', needed: headCount, have: km.cobblestone });
  }
  if (needHeadMaterial === 'iron_ingot' && km.ironIngots < headCount) {
    missing.push({ item: 'iron_ingot', needed: headCount, have: km.ironIngots });
  }
  if (needHeadMaterial === 'diamond' && km.diamonds < headCount) {
    missing.push({ item: 'diamond', needed: headCount, have: km.diamonds });
  }
  const minPlanksForToolOnly = planksForHead + planksForSticks;
  const speciesAllocatable = canAllocateSpeciesPlanks(supplyByPlank, [
    planksForTable,
    planksForHead,
    planksForSticks,
  ]);

  if (totalPlanksAvailable < minPlanksForToolOnly) {
    missing.push({
      item: 'planks_or_logs',
      needed: minPlanksForToolOnly,
      have: totalPlanksAvailable,
    });
  } else if (needsTableBuild && totalPlanksAvailable < minPlanksForToolOnly + planksForTable) {
    missing.push({
      item: 'planks_or_logs_for_table',
      needed: minPlanksForToolOnly + planksForTable,
      have: totalPlanksAvailable,
    });
  } else if (!speciesAllocatable) {
    missing.push({
      item: 'same_species_planks',
      needed: minPlanksForToolOnly + planksForTable,
      have: totalPlanksAvailable,
    });
  }

  return {
    canMakeTool:
      missing.length === 0 &&
      (needHeadMaterial !== 'cobblestone' || km.cobblestone >= headCount) &&
      (needHeadMaterial !== 'iron_ingot' || km.ironIngots >= headCount) &&
      (needHeadMaterial !== 'diamond' || km.diamonds >= headCount),
    canMakeWithTable:
      (needHeadMaterial !== 'cobblestone' || km.cobblestone >= headCount) &&
      (needHeadMaterial !== 'iron_ingot' || km.ironIngots >= headCount) &&
      (needHeadMaterial !== 'diamond' || km.diamonds >= headCount) &&
      totalPlanksAvailable >= minPlanksForToolOnly + planksForTable &&
      speciesAllocatable,
    needsTableBuild,
    missing,
  };
}

/**
 * 依据 MC 熟练玩家开荒经验规划下一把最值得制作/升级的基础工具。
 *
 * 硬规则：
 *   - 绝不自动消耗 `diamond` / `netherite_ingot` / `gold_ingot`；
 *   - 绝不制作木斧 / 木铲 / 木剑 / 木锄，或任何阶段锄头；
 *   - 木器只做 1 把 `wooden_pickaxe` → 尽快升级石镐 → 补齐石剑、石斧与石铲；
 *   - 获得铁锭优先做 `iron_pickaxe`，铁镐与木板/铁锭余量允许时补做 `shield`，充裕时再升级 `iron_axe` / `iron_shovel`。
 */
export function planToolUpgrade(
  summary: InventorySummary,
  options?: {
    readonly hasCraftingTableInWorld?: boolean;
    readonly allowIronSword?: boolean;
    readonly allowDiamondTools?: boolean;
    readonly allowHoe?: boolean;
  },
): ToolUpgradePlan {
  const hasTableInWorld = options?.hasCraftingTableInWorld === true;
  const km = summary.keyMaterials;
  const pickLevel = highestHealthyLevel(summary.tools, 'pickaxe');
  const swordLevel = highestHealthyLevel(summary.tools, 'sword');
  const axeLevel = highestHealthyLevel(summary.tools, 'axe');
  const shovelLevel = highestHealthyLevel(summary.tools, 'shovel');
  const hoeLevel = highestHealthyLevel(summary.tools, 'hoe');
  const hasHealthyShield =
    normalizeMcBlockName(summary.offHandItemName) === 'shield' ||
    summary.items.some((it) => normalizeMcBlockName(it.name) === 'shield' && it.count > 0);

  const evaluateCandidate = (spec: {
    readonly targetItem: string;
    readonly tier: ToolTier;
    readonly category: ToolCategory;
    readonly headMat: 'planks' | 'cobblestone' | 'iron_ingot' | 'diamond';
    readonly headCount: number;
    readonly sticksNeeded?: number;
    readonly extraPlanksNeeded?: number;
    readonly reason: string;
  }): ToolUpgradePlan => {
    const check = buildWoodAndStickCheck(
      summary.items,
      km,
      hasTableInWorld,
      spec.headMat,
      spec.headCount,
      spec.sticksNeeded ?? 2,
      spec.extraPlanksNeeded ?? 0,
    );
    if (check.canMakeTool) {
      return {
        action: 'craft_tool',
        targetItem: spec.targetItem,
        tier: spec.tier,
        category: spec.category,
        needsCraftingTable: true,
        needsCraftingTableBuild: check.needsTableBuild,
        hasCraftingTableInInventory: km.craftingTables > 0,
        canCraftNowWithTable: check.canMakeWithTable,
        reason: spec.reason,
      };
    }
    const missingSummary = check.missing
      .map((m) => `${m.item}（已有 ${m.have} / 需 ${m.needed}）`)
      .join('、');
    return {
      action: 'need_materials',
      targetItem: spec.targetItem,
      missingSummary,
      missing: check.missing,
      reason: `${spec.reason}，但缺少材料：${missingSummary}`,
    };
  };

  // 1. 尚无任何健康镐：铁(>=3) > 石(>=3) > 木(木器只做镐)
  if (pickLevel < 0) {
    if (km.ironIngots >= 3) {
      const ironPlan = evaluateCandidate({
        targetItem: 'iron_pickaxe',
        tier: 'iron',
        category: 'pickaxe',
        headMat: 'iron_ingot',
        headCount: 3,
        reason: '尚无可用镐且铁锭充足，直接制作铁镐',
      });
      if (ironPlan.action === 'craft_tool') return ironPlan;
    }
    if (km.cobblestone >= 3) {
      const stonePlan = evaluateCandidate({
        targetItem: 'stone_pickaxe',
        tier: 'stone',
        category: 'pickaxe',
        headMat: 'cobblestone',
        headCount: 3,
        reason: '尚无可用镐且已有圆石，直接制作石镐',
      });
      if (stonePlan.action === 'craft_tool') return stonePlan;
    }
    return evaluateCandidate({
      targetItem: 'wooden_pickaxe',
      tier: 'wood',
      category: 'pickaxe',
      headMat: 'planks',
      headCount: 3,
      reason: '木器过渡期只制作 1 把木镐用于采集第一批圆石',
    });
  }

  // 2. 只有木镐：第一优先升石镐（若已有 >=3 铁锭也可直跳铁镐）
  if (pickLevel === 0) {
    if (km.ironIngots >= 3) {
      const ironPlan = evaluateCandidate({
        targetItem: 'iron_pickaxe',
        tier: 'iron',
        category: 'pickaxe',
        headMat: 'iron_ingot',
        headCount: 3,
        reason: '持有足够铁锭，直接从木镐升级铁镐',
      });
      if (ironPlan.action === 'craft_tool') return ironPlan;
    }
    return evaluateCandidate({
      targetItem: 'stone_pickaxe',
      tier: 'stone',
      category: 'pickaxe',
      headMat: 'cobblestone',
      headCount: 3,
      reason: '将木镐升级为主力石镐（解锁煤/铁/铜）',
    });
  }

  let firstMissing: ToolUpgradePlan | null = null;
  const noteMissingIfMaterialPresent = (
    plan: ToolUpgradePlan,
    hasHeadMaterial: boolean,
  ): void => {
    if (firstMissing === null && plan.action === 'need_materials' && hasHeadMaterial) {
      firstMissing = plan;
    }
  };

  // 3. 石镐已就绪但尚未拥有铁镐：收到 >=3 铁锭时第一优先做铁镐
  if (pickLevel === 1 && km.ironIngots >= 3) {
    const ironPickPlan = evaluateCandidate({
      targetItem: 'iron_pickaxe',
      tier: 'iron',
      category: 'pickaxe',
      headMat: 'iron_ingot',
      headCount: 3,
      reason: '持有 >=3 铁锭，第一优先升级铁镐',
    });
    if (ironPickPlan.action === 'craft_tool') return ironPickPlan;
    noteMissingIfMaterialPresent(ironPickPlan, km.ironIngots >= 3);
  }

  // 4. 补全基础防身武器与石器套件（stone_sword -> stone_axe -> stone_shovel；绝不做多余重复或木剑木斧木铲）
  if (swordLevel < 1 && countHealthyByCategory(summary.tools, 'sword', 1) === 0) {
    const stoneSwordPlan = evaluateCandidate({
      targetItem: 'stone_sword',
      tier: 'stone',
      category: 'sword',
      headMat: 'cobblestone',
      headCount: 2,
      sticksNeeded: 1,
      reason: '补充石剑作为基础近战防身武器',
    });
    if (stoneSwordPlan.action === 'craft_tool') return stoneSwordPlan;
    noteMissingIfMaterialPresent(stoneSwordPlan, km.cobblestone >= 2);
  }

  if (axeLevel < 1 && countHealthyByCategory(summary.tools, 'axe', 1) === 0) {
    const stoneAxePlan = evaluateCandidate({
      targetItem: 'stone_axe',
      tier: 'stone',
      category: 'axe',
      headMat: 'cobblestone',
      headCount: 3,
      reason: '补充石斧以大幅提高伐木速度',
    });
    if (stoneAxePlan.action === 'craft_tool') return stoneAxePlan;
    noteMissingIfMaterialPresent(stoneAxePlan, km.cobblestone >= 3);
  }

  if (shovelLevel < 1 && countHealthyByCategory(summary.tools, 'shovel', 1) === 0) {
    const stoneShovelPlan = evaluateCandidate({
      targetItem: 'stone_shovel',
      tier: 'stone',
      category: 'shovel',
      headMat: 'cobblestone',
      headCount: 1,
      reason: '补充石铲以提高挖土/沙/砾石效率',
    });
    if (stoneShovelPlan.action === 'craft_tool') return stoneShovelPlan;
    noteMissingIfMaterialPresent(stoneShovelPlan, km.cobblestone >= 1);
  }

  // 5. 已有铁镐且铁锭与木板余量允许时，优先补制盾牌用于格挡与抗远程
  if (pickLevel >= 2 && !hasHealthyShield && km.ironIngots >= 1) {
    const shieldPlan = evaluateCandidate({
      targetItem: 'shield',
      tier: 'iron',
      category: 'other',
      headMat: 'iron_ingot',
      headCount: 1,
      sticksNeeded: 0,
      extraPlanksNeeded: 6,
      reason: '已持铁镐且铁锭与木板允许，补充盾牌用于格挡与远程防护',
    });
    if (shieldPlan.action === 'craft_tool') return shieldPlan;
    noteMissingIfMaterialPresent(shieldPlan, km.ironIngots >= 1);
  }

  // 6. 铁工具充裕期：已有健康铁镐且预留铁锭后仍富余（>=6 才升铁斧，>=4 才升铁铲）
  if (pickLevel >= 2) {
    if (axeLevel < 2 && km.ironIngots >= 6) {
      const ironAxePlan = evaluateCandidate({
        targetItem: 'iron_axe',
        tier: 'iron',
        category: 'axe',
        headMat: 'iron_ingot',
        headCount: 3,
        reason: '铁锭充裕（>=6），将斧升级为铁斧',
      });
      if (ironAxePlan.action === 'craft_tool') return ironAxePlan;
      noteMissingIfMaterialPresent(ironAxePlan, km.ironIngots >= 6);
    }
    if (shovelLevel < 2 && km.ironIngots >= 4) {
      const ironShovelPlan = evaluateCandidate({
        targetItem: 'iron_shovel',
        tier: 'iron',
        category: 'shovel',
        headMat: 'iron_ingot',
        headCount: 1,
        reason: '铁锭充裕（>=4），将铲升级为铁铲',
      });
      if (ironShovelPlan.action === 'craft_tool') return ironShovelPlan;
      noteMissingIfMaterialPresent(ironShovelPlan, km.ironIngots >= 4);
    }
  }

  // 7. 可选宽松进阶项（默认关闭，仅显式传参时开放铁剑/钻工具/农耕锄头）
  if (options?.allowDiamondTools === true) {
    if (pickLevel >= 2 && pickLevel < 3 && km.diamonds >= 3) {
      const diamondPickPlan = evaluateCandidate({
        targetItem: 'diamond_pickaxe',
        tier: 'diamond',
        category: 'pickaxe',
        headMat: 'diamond',
        headCount: 3,
        reason: '已持铁镐且允许消耗钻石，升级钻石镐',
      });
      if (diamondPickPlan.action === 'craft_tool') return diamondPickPlan;
      noteMissingIfMaterialPresent(diamondPickPlan, km.diamonds >= 3);
    }
    if (pickLevel >= 3 && swordLevel < 3 && km.diamonds >= 2) {
      const diamondSwordPlan = evaluateCandidate({
        targetItem: 'diamond_sword',
        tier: 'diamond',
        category: 'sword',
        headMat: 'diamond',
        headCount: 2,
        sticksNeeded: 1,
        reason: '已持钻石镐且允许消耗钻石，升级钻石剑',
      });
      if (diamondSwordPlan.action === 'craft_tool') return diamondSwordPlan;
      noteMissingIfMaterialPresent(diamondSwordPlan, km.diamonds >= 2);
    }
  }

  if (options?.allowIronSword === true && pickLevel >= 2 && swordLevel < 2 && km.ironIngots >= 2) {
    const ironSwordPlan = evaluateCandidate({
      targetItem: 'iron_sword',
      tier: 'iron',
      category: 'sword',
      headMat: 'iron_ingot',
      headCount: 2,
      sticksNeeded: 1,
      reason: '已持铁镐且允许升配铁剑，将近战武器升级为铁剑',
    });
    if (ironSwordPlan.action === 'craft_tool') return ironSwordPlan;
    noteMissingIfMaterialPresent(ironSwordPlan, km.ironIngots >= 2);
  }

  if (options?.allowHoe === true && hoeLevel < 1 && km.cobblestone >= 2) {
    const stoneHoePlan = evaluateCandidate({
      targetItem: 'stone_hoe',
      tier: 'stone',
      category: 'hoe',
      headMat: 'cobblestone',
      headCount: 2,
      reason: '允许制作农耕锄头，补充石锄用于耕作与树叶清理',
    });
    if (stoneHoePlan.action === 'craft_tool') return stoneHoePlan;
    noteMissingIfMaterialPresent(stoneHoePlan, km.cobblestone >= 2);
  }

  if (firstMissing !== null) {
    return firstMissing;
  }

  return {
    action: 'up_to_date',
    reason: '当前持有的基础工具已满足当前阶段材料水平（绝不自动消耗钻石/金/下界合金）',
  };
}
