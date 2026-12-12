/**
 * Layer 1 · 跨版本工具评估与附魔解码薄适配器（MC 1.13–1.21+）。
 *
 * 纪律：
 *   1. 统一防御式读取 1.20.4及以前 `nbt`、1.20.5+/1.21+ `componentMap`/`components`
 *      与 `enchants` 视图，绝不因跨版本字段形状差异抛出异常；
 *   2. 严禁调用 `mineflayer-pathfinder` 的 `bestHarvestTool`；
 *   3. 复用 `tool-strategy.ts` 的 `isProtectedLowDurabilityTool`、等级阶梯与材质表，
 *      规避 MC 1.21.1 `incorrect_for_*_tool` 错标木斧问题，速度相同时优先省下高阶工具耐久；
 *   4. 准确计入水下无水肺（Aqua Affinity）5x 减速与非着地 5x 减速惩罚。
 */

import {
  SHOVEL_BLOCKS,
  TIER_LEVEL,
  TIER_SPEED_RANK,
  isAxeWoodBlock,
  isBareHandInstantBlock,
  isPickaxeBlockByName,
  isProtectedLowDurabilityTool,
  resolveRequiredPickaxeTier,
  summarizeInventory,
  type InventoryToolEntry,
  type ToolCategory,
  type ToolTier,
} from '../../primitives/tool-strategy.js';
import type { McBlockView, McBotLike, McInventoryItemView } from '../../primitives/world.js';
import { normalizeMcBlockName } from '../../runtime/supervisor.js';
import type { EnchantLevels, MiningProfile, ToolMiningAdapterLike } from '../types.js';
import { BlockSemanticsAdapter } from './block-semantics.js';

const EMPTY_ENCHANTS: EnchantLevels = {
  efficiency: 0,
  silkTouch: false,
  aquaAffinity: false,
  depthStrider: 0,
  frostWalker: 0,
};

/** MC 1.21+ Data Components 数字附魔 ID 兜底映射（当外部未提供 registry 时使用）。 */
const MODERN_NUMERIC_ENCHANT_NAMES: Readonly<Record<number, string>> = {
  0: 'aqua_affinity',
  7: 'depth_strider',
  8: 'efficiency',
  14: 'frost_walker',
  33: 'silk_touch',
};

/** MC <=1.12.2 传统 `nbt.ench` 数字附魔 ID 兜底映射。 */
const LEGACY_NUMERIC_ENCHANT_NAMES: Readonly<Record<number, string>> = {
  6: 'aqua_affinity',
  8: 'depth_strider',
  9: 'frost_walker',
  32: 'efficiency',
  33: 'silk_touch',
};

const TOOL_MINING_SPEED: Readonly<Record<ToolTier, number>> = {
  wood: 2,
  stone: 4,
  iron: 6,
  diamond: 8,
  netherite: 9,
  gold: 12,
};

const ICE_BLOCK_NAMES: ReadonlySet<string> = new Set([
  'ice',
  'frosted_ice',
  'packed_ice',
  'blue_ice',
]);

const HOE_BLOCK_EXACT: ReadonlySet<string> = new Set([
  'hay_block',
  'target',
  'dried_kelp_block',
  'sponge',
  'wet_sponge',
  'sculk',
  'sculk_catalyst',
  'sculk_shrieker',
  'sculk_sensor',
  'calibrated_sculk_sensor',
  'moss_block',
  'moss_carpet',
  'pale_moss_block',
  'pale_moss_carpet',
  'shroomlight',
  'nether_wart_block',
  'warped_wart_block',
]);

const SHEARS_FAST_BLOCKS: ReadonlySet<string> = new Set([
  'cobweb',
  'web',
  'vine',
  'glow_lichen',
  'seagrass',
  'tall_seagrass',
  'kelp',
  'kelp_plant',
  'short_grass',
  'tall_grass',
  'fern',
  'large_fern',
  'dead_bush',
]);

const FALLBACK_HARDNESS_BY_NAME: Readonly<Record<string, number>> = {
  stone: 1.5,
  cobblestone: 2.0,
  mossy_cobblestone: 2.0,
  deepslate: 3.0,
  cobbled_deepslate: 3.5,
  obsidian: 50.0,
  crying_obsidian: 50.0,
  ancient_debris: 30.0,
  respawn_anchor: 50.0,
  netherite_block: 50.0,
  netherrack: 0.4,
  sandstone: 0.8,
  ice: 0.5,
  frosted_ice: 0.5,
  packed_ice: 0.5,
  blue_ice: 2.8,
  dirt: 0.5,
  grass_block: 0.6,
  sand: 0.5,
  red_sand: 0.5,
  gravel: 0.6,
  clay: 0.6,
  snow: 0.1,
  snow_block: 0.2,
  oak_log: 2.0,
  oak_planks: 2.0,
  glass: 0.3,
  cobweb: 4.0,
  web: 4.0,
  anvil: 5.0,
  chipped_anvil: 5.0,
  damaged_anvil: 5.0,
};

interface ParsedEnchantEntry {
  readonly name: string;
  readonly level: number;
}

function safeReflectGet(obj: unknown, key: string): unknown {
  if (obj === null || obj === undefined || typeof obj !== 'object') return undefined;
  try {
    return Reflect.get(obj, key);
  } catch {
    return undefined;
  }
}

function readRegistryEnchantName(registry: unknown, id: number): string | null {
  if (registry === null || registry === undefined || typeof registry !== 'object') return null;
  const enchTable = safeReflectGet(registry, 'enchantments');
  if (enchTable === null || enchTable === undefined || typeof enchTable !== 'object') return null;
  const entry =
    Reflect.get(enchTable as object, String(id)) ?? Reflect.get(enchTable as object, id);
  const name = safeReflectGet(entry, 'name');
  return typeof name === 'string' && name.trim() !== '' ? normalizeMcBlockName(name) : null;
}

function resolveEnchantName(
  rawIdOrName: unknown,
  registry: unknown,
  numericSource: 'modern' | 'legacy',
): string | null {
  if (typeof rawIdOrName === 'string') {
    const trimmed = rawIdOrName.trim();
    if (trimmed === '') return null;
    if (/^\d+$/.test(trimmed)) {
      return resolveEnchantName(Number(trimmed), registry, numericSource);
    }
    const norm = normalizeMcBlockName(trimmed);
    return norm !== '' ? norm : null;
  }
  if (typeof rawIdOrName === 'number' && Number.isFinite(rawIdOrName)) {
    const intId = Math.floor(rawIdOrName);
    const fromRegistry = readRegistryEnchantName(registry, intId);
    if (fromRegistry !== null) return fromRegistry;
    const table =
      numericSource === 'legacy' ? LEGACY_NUMERIC_ENCHANT_NAMES : MODERN_NUMERIC_ENCHANT_NAMES;
    return table[intId] ?? null;
  }
  return null;
}

function parsePositiveLevel(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.max(0, Math.floor(raw));
  }
  if (typeof raw === 'string' && raw.trim() !== '') {
    const n = Number(raw);
    if (Number.isFinite(n)) return Math.max(0, Math.floor(n));
  }
  return 0;
}

function extractNbtList(raw: unknown): readonly unknown[] | null {
  if (Array.isArray(raw)) return raw;
  if (raw !== null && raw !== undefined && typeof raw === 'object') {
    const val = safeReflectGet(raw, 'value');
    if (Array.isArray(val)) return val;
    if (val !== null && val !== undefined && typeof val === 'object') {
      const inner = safeReflectGet(val, 'value');
      if (Array.isArray(inner)) return inner;
    }
  }
  return null;
}

function unwrapNbt(raw: unknown, depth = 0): unknown {
  if (depth > 8 || raw === null || raw === undefined) return raw;
  if (typeof raw !== 'object') return raw;
  if (Array.isArray(raw)) {
    return raw.map((el) => unwrapNbt(el, depth + 1));
  }

  const obj = raw as Record<string, unknown>;
  const tagType = safeReflectGet(obj, 'type');
  const tagVal = safeReflectGet(obj, 'value');

  if (typeof tagType === 'string' && tagVal !== undefined) {
    if (tagType === 'list' && tagVal !== null && typeof tagVal === 'object') {
      const innerList = safeReflectGet(tagVal, 'value');
      if (Array.isArray(innerList)) {
        return innerList.map((el) => unwrapNbt(el, depth + 1));
      }
    }
    if (tagType === 'compound' && tagVal !== null && typeof tagVal === 'object') {
      return unwrapNbt(tagVal, depth + 1);
    }
    return unwrapNbt(tagVal, depth + 1);
  }

  const out: Record<string, unknown> = {};
  for (const key of Object.keys(obj)) {
    out[key] = unwrapNbt(safeReflectGet(obj, key), depth + 1);
  }
  return out;
}

function collectEnchantEntriesFromPayload(
  payload: unknown,
  registry: unknown,
  numericSource: 'modern' | 'legacy',
  out: ParsedEnchantEntry[],
  depth = 0,
): void {
  if (depth > 4 || payload === null || payload === undefined || typeof payload !== 'object') {
    return;
  }

  if (Array.isArray(payload)) {
    for (const elem of payload) {
      if (elem === null || elem === undefined || typeof elem !== 'object') continue;
      const rawId =
        safeReflectGet(elem, 'name') ??
        safeReflectGet(elem, 'id') ??
        safeReflectGet(elem, 'enchantment');
      const rawLevel =
        safeReflectGet(elem, 'lvl') ??
        safeReflectGet(elem, 'level') ??
        safeReflectGet(elem, 'value');
      const name = resolveEnchantName(rawId, registry, numericSource);
      const level = parsePositiveLevel(rawLevel);
      if (name !== null && level > 0) {
        out.push({ name, level });
      }
    }
    return;
  }

  const data = safeReflectGet(payload, 'data');
  if (data !== undefined && data !== null && typeof data === 'object') {
    collectEnchantEntriesFromPayload(data, registry, numericSource, out, depth + 1);
  }

  const innerList = safeReflectGet(payload, 'enchantments');
  if (innerList !== undefined) {
    collectEnchantEntriesFromPayload(innerList, registry, numericSource, out, depth + 1);
  }

  const storedList = safeReflectGet(payload, 'stored_enchantments');
  if (storedList !== undefined) {
    collectEnchantEntriesFromPayload(storedList, registry, numericSource, out, depth + 1);
  }

  const levelsMap = safeReflectGet(payload, 'levels');
  if (levelsMap !== null && levelsMap !== undefined && typeof levelsMap === 'object') {
    if (levelsMap instanceof Map) {
      for (const [k, v] of levelsMap.entries()) {
        const name = resolveEnchantName(k, registry, numericSource);
        const level = parsePositiveLevel(v);
        if (name !== null && level > 0) out.push({ name, level });
      }
    } else {
      for (const key of Object.keys(levelsMap)) {
        const name = resolveEnchantName(key, registry, numericSource);
        const level = parsePositiveLevel(safeReflectGet(levelsMap, key));
        if (name !== null && level > 0) out.push({ name, level });
      }
    }
  }
}

function readComponentMapEntry(item: McInventoryItemView, key: string): unknown {
  const cm = item.componentMap;
  if (cm === null || cm === undefined || typeof cm !== 'object') return undefined;
  try {
    if (typeof cm.get === 'function') {
      return cm.get(key);
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function isHoeBlockName(name: string): boolean {
  return HOE_BLOCK_EXACT.has(name) || name.endsWith('_leaves');
}

function isShearsBlockName(name: string): boolean {
  return (
    SHEARS_FAST_BLOCKS.has(name) ||
    name.endsWith('_leaves') ||
    name.endsWith('_wool')
  );
}

function resolvePreferredToolCategories(
  block: McBlockView,
  blockName: string,
  requiresPickaxe: boolean,
): readonly ToolCategory[] {
  if (blockName === 'frosted_ice') return [];
  if (ICE_BLOCK_NAMES.has(blockName)) return ['pickaxe'];

  const mat = typeof block.material === 'string' ? block.material.toLowerCase() : '';
  const cats: ToolCategory[] = [];

  if (
    requiresPickaxe ||
    mat.includes('mineable/pickaxe') ||
    mat.startsWith('incorrect_for_') ||
    isPickaxeBlockByName(blockName)
  ) {
    cats.push('pickaxe');
  }
  if (mat.includes('mineable/axe') || isAxeWoodBlock(blockName)) {
    cats.push('axe');
  }
  if (mat.includes('mineable/shovel') || SHOVEL_BLOCKS.has(blockName)) {
    cats.push('shovel');
  }
  if (mat.includes('mineable/hoe') || isHoeBlockName(blockName)) {
    cats.push('hoe');
  }
  if (isShearsBlockName(blockName)) {
    cats.push('shears');
  }
  if (blockName === 'cobweb' || blockName === 'web' || blockName === 'bamboo') {
    cats.push('sword');
  }

  return cats;
}

function computeBaseToolSpeed(
  tool: InventoryToolEntry | null,
  blockName: string,
  preferredCategories: readonly ToolCategory[],
): number {
  if (tool === null) return 1;

  if (tool.category === 'shears') {
    if (blockName === 'cobweb' || blockName === 'web' || blockName.endsWith('_leaves')) {
      return 15;
    }
    if (blockName.endsWith('_wool')) return 5;
    if (SHEARS_FAST_BLOCKS.has(blockName)) return 2;
    return 1;
  }

  if (tool.category === 'sword') {
    if (blockName === 'cobweb' || blockName === 'web') return 15;
    if (blockName === 'bamboo') return 1.5;
    return 1;
  }

  if (!preferredCategories.includes(tool.category)) {
    return 1;
  }

  return TOOL_MINING_SPEED[tool.tier];
}

function resolveFallbackHardness(block: McBlockView, blockName: string): number {
  const raw = safeReflectGet(block, 'hardness');
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return raw;
  }
  if (isBareHandInstantBlock(blockName)) return 0;
  const known = FALLBACK_HARDNESS_BY_NAME[blockName];
  if (known !== undefined) return known;
  if (blockName.endsWith('_ore')) return blockName.startsWith('deepslate_') ? 4.5 : 3.0;
  if (blockName.endsWith('_log') || blockName.endsWith('_wood') || blockName.endsWith('_planks')) {
    return 2.0;
  }
  if (blockName.endsWith('_wool')) return 0.8;
  if (blockName.endsWith('_leaves')) return 0.2;
  if (isPickaxeBlockByName(blockName)) return 1.5;
  if (SHOVEL_BLOCKS.has(blockName)) return 0.5;
  return 1.0;
}

function resolveItemSlot(
  bot: McBotLike,
  rawItem: McInventoryItemView,
  fallbackIndex: number,
  usedSlots: Set<number>,
): number {
  if (typeof rawItem.slot === 'number' && Number.isFinite(rawItem.slot)) {
    const s = Math.floor(rawItem.slot);
    usedSlots.add(s);
    return s;
  }
  const slots = bot.inventory?.slots;
  if (Array.isArray(slots)) {
    for (let i = 0; i < slots.length; i += 1) {
      if (slots[i] === rawItem && !usedSlots.has(i)) {
        usedSlots.add(i);
        return i;
      }
    }
  }
  return fallbackIndex;
}

function resolveItemTypeId(
  bot: McBotLike,
  rawItem: McInventoryItemView,
  itemName: string,
): number | null {
  if (typeof rawItem.type === 'number' && Number.isFinite(rawItem.type)) {
    return rawItem.type;
  }
  const byName = bot.registry?.itemsByName?.[itemName]?.id;
  return typeof byName === 'number' && Number.isFinite(byName) ? byName : null;
}

interface CandidateEval {
  readonly slot: number | null;
  readonly itemName: string | null;
  readonly isBareHand: boolean;
  readonly canHarvest: boolean;
  readonly hasSilkTouch: boolean;
  readonly durationTicks: number;
  readonly speedRank: number;
  readonly enchanted: boolean;
  readonly remainingDurability: number;
}

/** 跨版本工具挖掘评估与附魔解码适配器。 */
export class ToolMiningAdapter implements ToolMiningAdapterLike {
  readonly #semantics: BlockSemanticsAdapter;
  readonly #registry: unknown;

  constructor(options?: {
    readonly semanticsAdapter?: BlockSemanticsAdapter;
    readonly registry?: unknown;
  }) {
    this.#semantics = options?.semanticsAdapter ?? new BlockSemanticsAdapter();
    this.#registry = options?.registry;
  }

  readEnchantments(
    item: McInventoryItemView | null | undefined,
    registryOverride?: unknown,
  ): EnchantLevels {
    if (item === null || item === undefined || typeof item !== 'object') {
      return EMPTY_ENCHANTS;
    }

    const registry = registryOverride ?? this.#registry;
    const entries: ParsedEnchantEntry[] = [];

    // 1. 1.20.5+ / 1.21+ Data Components (`componentMap`)
    for (const compKey of [
      'enchantments',
      'minecraft:enchantments',
      'stored_enchantments',
      'minecraft:stored_enchantments',
    ]) {
      const compVal = readComponentMapEntry(item, compKey);
      if (compVal !== undefined) {
        collectEnchantEntriesFromPayload(compVal, registry, 'modern', entries);
      }
    }

    // 2. 物品上的 `components` 数组或字典（例如 HeldItem 透传）
    const rawComponents = safeReflectGet(item, 'components');
    if (Array.isArray(rawComponents)) {
      for (const comp of rawComponents) {
        const compType = safeReflectGet(comp, 'type');
        if (
          compType === 'enchantments' ||
          compType === 'minecraft:enchantments' ||
          compType === 'stored_enchantments' ||
          compType === 'minecraft:stored_enchantments'
        ) {
          collectEnchantEntriesFromPayload(
            safeReflectGet(comp, 'data') ?? comp,
            registry,
            'modern',
            entries,
          );
        }
      }
    } else if (rawComponents !== null && rawComponents !== undefined && typeof rawComponents === 'object') {
      for (const compKey of [
        'enchantments',
        'minecraft:enchantments',
        'stored_enchantments',
        'minecraft:stored_enchantments',
      ]) {
        const compVal = safeReflectGet(rawComponents, compKey);
        if (compVal !== undefined) {
          collectEnchantEntriesFromPayload(compVal, registry, 'modern', entries);
        }
      }
    }

    // 3. 1.20.4 及以前 NBT (`Enchantments` / `StoredEnchantments` / `ench`)
    const rawNbt = safeReflectGet(item, 'nbt');
    if (rawNbt !== null && rawNbt !== undefined && typeof rawNbt === 'object') {
      try {
        const unwrapped = unwrapNbt(rawNbt);
        const nbtRoot =
          safeReflectGet(unwrapped, 'value') !== undefined &&
          typeof safeReflectGet(unwrapped, 'value') === 'object'
            ? safeReflectGet(unwrapped, 'value')
            : unwrapped;
        const modernNbtList =
          extractNbtList(safeReflectGet(nbtRoot, 'Enchantments')) ??
          extractNbtList(safeReflectGet(nbtRoot, 'StoredEnchantments'));
        if (modernNbtList !== null) {
          collectEnchantEntriesFromPayload(modernNbtList, registry, 'modern', entries);
        }
        const legacyNbtList = extractNbtList(safeReflectGet(nbtRoot, 'ench'));
        if (legacyNbtList !== null) {
          collectEnchantEntriesFromPayload(legacyNbtList, registry, 'legacy', entries);
        }
      } catch {
        /* 畸形 NBT 安全降级 */
      }
    }

    // 4. `item.enchants` 视图（1.20.4 为数组，1.21.1 为 `{ enchantments: [...] }`；部分版本 getter 可能抛错）
    try {
      const rawEnchants = safeReflectGet(item, 'enchants');
      if (rawEnchants !== undefined && rawEnchants !== null) {
        collectEnchantEntriesFromPayload(rawEnchants, registry, 'modern', entries);
      }
    } catch {
      /* 忽略 prismarine-item getter 抛错 */
    }

    if (entries.length === 0) {
      return EMPTY_ENCHANTS;
    }

    let efficiency = 0;
    let silkTouch = false;
    let aquaAffinity = false;
    let depthStrider = 0;
    let frostWalker = 0;

    for (const e of entries) {
      switch (e.name) {
        case 'efficiency':
          efficiency = Math.max(efficiency, e.level);
          break;
        case 'silk_touch':
          if (e.level > 0) silkTouch = true;
          break;
        case 'aqua_affinity':
          if (e.level > 0) aquaAffinity = true;
          break;
        case 'depth_strider':
          depthStrider = Math.max(depthStrider, e.level);
          break;
        case 'frost_walker':
          frostWalker = Math.max(frostWalker, e.level);
          break;
        default:
          break;
      }
    }

    return {
      efficiency,
      silkTouch,
      aquaAffinity,
      depthStrider,
      frostWalker,
    };
  }

  profileFor(
    bot: McBotLike,
    block: McBlockView | null | undefined,
    options?: {
      readonly inWater?: boolean;
      readonly onGround?: boolean;
      readonly preferSilkTouch?: boolean;
      readonly ignoreLowDurability?: boolean;
    },
  ): MiningProfile {
    if (block === null || block === undefined) {
      return {
        canBreak: false,
        bestSlot: null,
        bestItemName: null,
        durationTicks: Infinity,
        requiresCorrectTool: false,
        canHarvest: false,
        hasSilkTouch: false,
        blockedReason: 'block_unloaded',
      };
    }

    const sem = this.#semantics.classify(block);
    if (sem.isAir) {
      return {
        canBreak: false,
        bestSlot: null,
        bestItemName: null,
        durationTicks: Infinity,
        requiresCorrectTool: false,
        canHarvest: false,
        hasSilkTouch: false,
        blockedReason: 'air',
      };
    }

    if (
      sem.name === 'water' ||
      sem.name === 'flowing_water' ||
      sem.name === 'lava' ||
      sem.name === 'flowing_lava' ||
      sem.isBubbleColumn
    ) {
      return {
        canBreak: false,
        bestSlot: null,
        bestItemName: null,
        durationTicks: Infinity,
        requiresCorrectTool: false,
        canHarvest: false,
        hasSilkTouch: false,
        blockedReason: 'fluid',
      };
    }

    if (!sem.diggable) {
      return {
        canBreak: false,
        bestSlot: null,
        bestItemName: null,
        durationTicks: Infinity,
        requiresCorrectTool: false,
        canHarvest: false,
        hasSilkTouch: false,
        blockedReason: 'unbreakable',
      };
    }

    const registry = bot?.registry ?? this.#registry;
    const inWater =
      options?.inWater ?? (safeReflectGet(bot?.entity, 'isInWater') === true);
    const onGround =
      options?.onGround ?? (safeReflectGet(bot?.entity, 'onGround') !== false);
    const preferSilkTouch = options?.preferSilkTouch === true;
    const ignoreLowDurability = options?.ignoreLowDurability === true;

    const helmetItem = bot?.inventory?.slots?.[5] ?? null;
    const helmetAquaAffinity = this.readEnchantments(helmetItem, registry).aquaAffinity;

    const isIce = ICE_BLOCK_NAMES.has(sem.name);
    const isSnowBlock = sem.name === 'snow' || sem.name === 'snow_block';
    const rawTierReq = resolveRequiredPickaxeTier(bot, block, sem.name);
    const hasExplicitHarvestTools =
      block.harvestTools !== undefined &&
      block.harvestTools !== null &&
      Object.keys(block.harvestTools).length > 0;

    const requiresCorrectTool =
      isSnowBlock ||
      sem.name === 'cobweb' ||
      sem.name === 'web' ||
      (!isIce && rawTierReq.pickaxeRequired) ||
      hasExplicitHarvestTools;

    const preferredCategories = resolvePreferredToolCategories(
      block,
      sem.name,
      rawTierReq.pickaxeRequired,
    );

    const hardness = resolveFallbackHardness(block, sem.name);
    const blockMaterial = typeof block.material === 'string' ? block.material : '';
    const hasBuggyIncorrectMaterial = blockMaterial.startsWith('incorrect_for_');
    const entityEffects = safeReflectGet(bot?.entity, 'effects');

    const canToolHarvest = (
      tool: InventoryToolEntry | null,
      itemType: number | null,
    ): boolean => {
      if (!requiresCorrectTool) return true;

      if (isSnowBlock) {
        return tool !== null && tool.category === 'shovel';
      }
      if (sem.name === 'cobweb' || sem.name === 'web') {
        return tool !== null && (tool.category === 'shears' || tool.category === 'sword');
      }

      if (rawTierReq.pickaxeRequired && rawTierReq.minTier !== null) {
        if (tool === null || tool.category !== 'pickaxe') return false;
        if (tool.miningLevel < TIER_LEVEL[rawTierReq.minTier]) return false;
        if (itemType !== null && typeof block.canHarvest === 'function') {
          try {
            return block.canHarvest(itemType);
          } catch {
            /* 回退到等级判断 */
          }
        }
        return true;
      }

      if (tool !== null && itemType !== null && typeof block.canHarvest === 'function') {
        try {
          return block.canHarvest(itemType);
        } catch {
          /* 回退到等级判断 */
        }
      }

      if (hasExplicitHarvestTools) {
        if (tool === null) return false;
        if (itemType !== null && block.harvestTools !== undefined) {
          return (block.harvestTools as Record<string, boolean>)[String(itemType)] === true;
        }
        return false;
      }

      return true;
    };

    const evaluateCandidate = (
      tool: InventoryToolEntry | null,
      slot: number | null,
      ench: EnchantLevels,
      enchanted: boolean,
    ): CandidateEval => {
      const itemType = tool !== null ? resolveItemTypeId(bot, tool.rawItem, tool.name) : null;
      const canHarvest = canToolHarvest(tool, itemType);
      const effectiveAquaAffinity = helmetAquaAffinity || ench.aquaAffinity;

      let durationTicks: number | null = null;
      const canCallNativeDigTime =
        typeof block.digTime === 'function' &&
        !hasBuggyIncorrectMaterial &&
        (tool === null || itemType !== null);

      if (canCallNativeDigTime && block.digTime !== undefined) {
        try {
          const normalizedEnchList: { readonly name: string; readonly lvl: number }[] = [];
          if (ench.efficiency > 0) {
            normalizedEnchList.push({ name: 'efficiency', lvl: ench.efficiency });
          }
          if (effectiveAquaAffinity) {
            normalizedEnchList.push({ name: 'aqua_affinity', lvl: 1 });
          }
          const ms = block.digTime(
            itemType,
            false,
            inWater,
            !onGround,
            normalizedEnchList,
            entityEffects,
          );
          if (typeof ms === 'number') {
            durationTicks = Number.isFinite(ms) ? Math.max(0, Math.ceil(ms / 50)) : Infinity;
          }
        } catch {
          durationTicks = null;
        }
      }

      if (durationTicks === null) {
        if (hardness < 0) {
          durationTicks = Infinity;
        } else if (hardness === 0) {
          durationTicks = 0;
        } else {
          let speed = computeBaseToolSpeed(tool, sem.name, preferredCategories);
          if (ench.efficiency > 0 && speed > 1.0) {
            speed += ench.efficiency * ench.efficiency + 1;
          }
          if (inWater && !effectiveAquaAffinity) {
            speed /= 5.0;
          }
          if (!onGround) {
            speed /= 5.0;
          }
          const divisor = canHarvest ? 30.0 : 100.0;
          const delta = speed / hardness / divisor;
          durationTicks = delta <= 0 ? Infinity : delta >= 1.0 ? 0 : Math.ceil(1.0 / delta);
        }
      }

      return {
        slot,
        itemName: tool?.name ?? null,
        isBareHand: tool === null,
        canHarvest,
        hasSilkTouch: ench.silkTouch,
        durationTicks,
        speedRank: tool === null ? -1 : TIER_SPEED_RANK[tool.tier],
        enchanted,
        remainingDurability: tool?.remainingDurability ?? Number.MAX_SAFE_INTEGER,
      };
    };

    const rawItems =
      typeof bot?.inventory?.items === 'function' ? (bot.inventory.items() ?? []) : [];
    const summary = summarizeInventory(bot);
    const usedSlots = new Set<number>();
    const candidates: CandidateEval[] = [
      evaluateCandidate(null, null, EMPTY_ENCHANTS, false),
    ];

    let skippedProtectedHarvestTool = false;
    let toolFallbackIdx = 0;
    for (const toolEntry of summary.tools) {
      const ench = this.readEnchantments(toolEntry.rawItem, registry);
      const anyKnownEnchant =
        toolEntry.enchanted ||
        ench.efficiency > 0 ||
        ench.silkTouch ||
        ench.aquaAffinity ||
        ench.depthStrider > 0 ||
        ench.frostWalker > 0;
      const effectiveEntry: InventoryToolEntry =
        anyKnownEnchant === toolEntry.enchanted
          ? toolEntry
          : { ...toolEntry, enchanted: anyKnownEnchant };

      const rawIdx = rawItems.indexOf(toolEntry.rawItem);
      const slot = resolveItemSlot(
        bot,
        toolEntry.rawItem,
        rawIdx >= 0 ? rawIdx : toolFallbackIdx,
        usedSlots,
      );
      toolFallbackIdx += 1;

      if (!ignoreLowDurability && isProtectedLowDurabilityTool(effectiveEntry)) {
        const itemType = resolveItemTypeId(bot, toolEntry.rawItem, toolEntry.name);
        if (canToolHarvest(effectiveEntry, itemType)) {
          skippedProtectedHarvestTool = true;
        }
        continue;
      }

      candidates.push(evaluateCandidate(effectiveEntry, slot, ench, anyKnownEnchant));
    }

    const anyCanHarvest = candidates.some((c) => c.canHarvest);

    candidates.sort((a, b) => {
      if (a.canHarvest !== b.canHarvest) return a.canHarvest ? -1 : 1;
      if (preferSilkTouch && a.hasSilkTouch !== b.hasSilkTouch) {
        return a.hasSilkTouch ? -1 : 1;
      }
      if (!anyCanHarvest && a.isBareHand !== b.isBareHand) {
        return a.isBareHand ? -1 : 1;
      }
      if (a.durationTicks !== b.durationTicks) {
        return a.durationTicks - b.durationTicks;
      }
      if (a.isBareHand !== b.isBareHand) {
        return a.isBareHand ? -1 : 1;
      }
      if (a.speedRank !== b.speedRank) {
        return a.speedRank - b.speedRank;
      }
      if (a.enchanted !== b.enchanted) {
        return a.enchanted ? 1 : -1;
      }
      if (a.remainingDurability !== b.remainingDurability) {
        return a.remainingDurability - b.remainingDurability;
      }
      return (a.slot ?? -1) - (b.slot ?? -1);
    });

    const best = candidates[0]!;
    if (!best.canHarvest) {
      return {
        canBreak: true,
        bestSlot: best.slot,
        bestItemName: best.itemName,
        durationTicks: best.durationTicks,
        requiresCorrectTool,
        canHarvest: false,
        hasSilkTouch: best.hasSilkTouch,
        blockedReason: skippedProtectedHarvestTool
          ? 'protected_low_durability'
          : 'insufficient_tool_tier',
      };
    }

    return {
      canBreak: true,
      bestSlot: best.slot,
      bestItemName: best.itemName,
      durationTicks: best.durationTicks,
      requiresCorrectTool,
      canHarvest: true,
      hasSilkTouch: best.hasSilkTouch,
    };
  }
}
