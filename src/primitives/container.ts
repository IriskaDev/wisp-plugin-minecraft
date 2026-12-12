/**
 * MC 1.21.1 容器（箱子/陷阱箱/木桶）与熔炉（熔炉/高炉/烟熏炉）原语。
 *
 * 设计约束：
 *   1. 严格复用 `craft.ts` 共享的单 Bot 窗口串行互斥锁与中断/超时同步保护（`withBotWindowMutex`），
 *      确保 `craft`、箱子、熔炉三者在同一 Bot 上严格串行开窗，绝不并发抢窗或串包；
 *   2. 玩家箱桶/熔炉默认允许只读、存入、取出与协助烧炼（无需额外权限开关），
 *      破坏拦截由 `McSupervisor.checkDigAllowed` 在挖掘链路独立硬保持；
 *   3. 熔炉燃料实行保守安全白名单：严禁消耗工具、武器、护甲、食物、钻石/绿宝石/金属等贵重物品作燃料；
 *   4. 所有路径禁用 `as never`，不在 `src/primitives/` 运行期直引 `mineflayer`，每次开窗均在 `try/finally` 内可靠关窗。
 */

import { appendIgnoreDangerHint, normalizeMcBlockName } from '../runtime/supervisor.js';
import {
  hasSyncWindowSupport,
  runWithWindowSlotSyncWatchdog,
  safeCloseWindowQuietly,
  syncWindowBounded,
  withBotWindowMutex,
} from './craft.js';
import { resolveKnownItemStackSize } from './tool-strategy.js';
import type { Json, PrimitiveContext, PrimitiveResult } from './types.js';
import {
  failure,
  interrupted,
  invalidated,
  success,
} from './types.js';
import {
  faceBlock,
  parseBlockPos,
  toVec3,
  type BlockPos,
  type McBlockView,
  type McBotLike,
  type McContainerWindowLike,
  type McFurnaceWindowLike,
  type McInventoryItemView,
  type McWindowLike,
} from './world.js';

const MAX_CONTAINER_INTERACT_DISTANCE = 4.5;
const MAX_TRANSFER_ITEMS_PER_CALL = 27;
const MAX_SINGLE_TRANSFER_COUNT = 2304;

export const CHEST_CONTAINER_BLOCKS: ReadonlySet<string> = new Set([
  'chest',
  'trapped_chest',
  'barrel',
  'ender_chest',
  'shulker_box',
  'hopper',
  'dispenser',
  'dropper',
]);

export const FURNACE_BLOCKS: ReadonlySet<string> = new Set([
  'furnace',
  'blast_furnace',
  'smoker',
]);

const OVERWORLD_WOOD_SPECIES: readonly string[] = [
  'oak',
  'spruce',
  'birch',
  'jungle',
  'acacia',
  'dark_oak',
  'mangrove',
  'cherry',
  'pale_oak',
  'bamboo',
];

/** 保守安全燃料优先序：优先专用燃料，其次主世界木板/原木，绝不消耗工具/武器/护甲/食物/贵重物品。 */
export const SAFE_FURNACE_FUEL_PRIORITY: readonly string[] = [
  'coal',
  'charcoal',
  'blaze_rod',
  'dried_kelp_block',
  'coal_block',
  'stick',
  'bamboo',
];

const SAFE_FURNACE_FUEL_EXACT: ReadonlySet<string> = new Set([
  ...SAFE_FURNACE_FUEL_PRIORITY,
  'bamboo_block',
  'stripped_bamboo_block',
]);

const SMOKER_FOOD_INPUTS: ReadonlySet<string> = new Set([
  'beef',
  'porkchop',
  'chicken',
  'mutton',
  'rabbit',
  'cod',
  'salmon',
  'potato',
  'kelp',
]);

const BLAST_FURNACE_INPUTS: ReadonlySet<string> = new Set([
  'raw_iron',
  'raw_copper',
  'raw_gold',
  'ancient_debris',
]);

const BLAST_SMELTABLE_GEAR_SUFFIXES: readonly string[] = [
  '_pickaxe',
  '_axe',
  '_shovel',
  '_hoe',
  '_sword',
  '_helmet',
  '_chestplate',
  '_leggings',
  '_boots',
  '_horse_armor',
];

const VANILLA_EXTRA_FUEL_EXACT: ReadonlySet<string> = new Set([
  'lava_bucket',
  'scaffolding',
  'bamboo_mosaic',
  'dried_kelp',
  'bow',
  'crossbow',
  'fishing_rod',
  'bowl',
  'ladder',
  'crafting_table',
  'loom',
  'cartography_table',
  'fletching_table',
  'smithing_table',
  'composter',
  'barrel',
  'bookshelf',
  'chiseled_bookshelf',
  'lectern',
  'jukebox',
  'note_block',
  'daylight_detector',
  'mangrove_roots',
  'azalea',
  'flowering_azalea',
  'dead_bush',
  'wooden_pickaxe',
  'wooden_axe',
  'wooden_shovel',
  'wooden_hoe',
  'wooden_sword',
]);

const OVERWORLD_WOOD_VANILLA_FUEL_SUFFIXES: readonly string[] = [
  '_stairs',
  '_fence',
  '_fence_gate',
  '_button',
  '_pressure_plate',
  '_sign',
  '_hanging_sign',
  '_boat',
  '_chest_boat',
  '_door',
  '_trapdoor',
];

export interface ContainerHooks {
  readonly checkWithinRadius?: (pos: BlockPos) => { readonly ok: boolean; readonly detail?: string };
  readonly ignoreDanger?: boolean;
}

export interface ContainerSlotSummary {
  readonly itemName: string;
  readonly count: number;
}

export interface ChestTransferEntry {
  readonly itemName: string;
  readonly requested: number;
  readonly moved: number;
  readonly partial: boolean;
  readonly reason?: string;
}

export interface FurnaceReclaimSafetyResult {
  readonly safe: boolean;
  readonly reason?: string;
}

/**
 * 校验熔炉状态快照是否可安全回收：
 * 要求 input / fuel / output 三槽严格全空（`=== null`）且未在燃烧（`!isBurning` 且燃料/进度均 <= 0）。
 * 缺失或结构异常一律 fail-closed 返回 `{ safe: false, reason }`。
 */
export function isFurnaceSafeToReclaimSnapshot(furnaceObj: unknown): FurnaceReclaimSafetyResult {
  if (furnaceObj === null || furnaceObj === undefined || typeof furnaceObj !== 'object' || Array.isArray(furnaceObj)) {
    return { safe: false, reason: 'invalid_furnace_snapshot' };
  }
  const rec = furnaceObj as Record<string, unknown>;
  if (!Object.hasOwn(rec, 'input') || !Object.hasOwn(rec, 'fuel') || !Object.hasOwn(rec, 'output')) {
    return { safe: false, reason: 'malformed_furnace_slots' };
  }
  if (rec['input'] !== null) {
    return { safe: false, reason: 'furnace_input_not_empty' };
  }
  if (rec['fuel'] !== null) {
    return { safe: false, reason: 'furnace_fuel_not_empty' };
  }
  if (rec['output'] !== null) {
    return { safe: false, reason: 'furnace_output_not_empty' };
  }

  const rawBurning = rec['burning'];
  const rawIsBurning = rec['isBurning'];
  const hasBurningBool = typeof rawBurning === 'boolean';
  const hasIsBurningBool = typeof rawIsBurning === 'boolean';
  if (!hasBurningBool && !hasIsBurningBool) {
    return { safe: false, reason: 'malformed_furnace_burning_state' };
  }
  if ((rawBurning !== undefined && !hasBurningBool) || (rawIsBurning !== undefined && !hasIsBurningBool)) {
    return { safe: false, reason: 'malformed_furnace_burning_state' };
  }
  if (rawBurning === true || rawIsBurning === true) {
    return { safe: false, reason: 'furnace_is_burning' };
  }

  for (const key of ['fuelRatio', 'fuelSeconds', 'fuelRemaining', 'fuelTicks'] as const) {
    const val = rec[key];
    if (val !== undefined && val !== null) {
      if (typeof val !== 'number' || !Number.isFinite(val)) {
        return { safe: false, reason: 'malformed_furnace_metrics' };
      }
      if (val > 0) {
        return { safe: false, reason: 'furnace_fuel_burning' };
      }
    }
  }

  for (const key of ['progressRatio', 'progressSeconds', 'progress', 'cookProgress', 'cookTime'] as const) {
    const val = rec[key];
    if (val !== undefined && val !== null) {
      if (typeof val !== 'number' || !Number.isFinite(val)) {
        return { safe: false, reason: 'malformed_furnace_metrics' };
      }
      if (val > 0) {
        return { safe: false, reason: 'furnace_smelt_in_progress' };
      }
    }
  }

  return { safe: true };
}

export function isChestBlockName(rawName: string | null | undefined): boolean {
  if (typeof rawName !== 'string') return false;
  const n = normalizeMcBlockName(rawName);
  return CHEST_CONTAINER_BLOCKS.has(n) || n.endsWith('_shulker_box');
}

export function isFurnaceBlockName(rawName: string | null | undefined): boolean {
  if (typeof rawName !== 'string') return false;
  return FURNACE_BLOCKS.has(normalizeMcBlockName(rawName));
}

/**
 * 判断物品名是否属于安全的熔炉燃料白名单。
 * 严格排除工具、武器、护甲、食物、钻石/绿宝石/金属锭、建筑家具（门/箱子/工作台/木船/告示牌等）与不可燃下界菌木。
 */
export function isSafeFurnaceFuelName(rawName: string | null | undefined): boolean {
  if (typeof rawName !== 'string') return false;
  const n = normalizeMcBlockName(rawName);
  if (n === '') return false;
  if (SAFE_FURNACE_FUEL_EXACT.has(n)) return true;

  for (const species of OVERWORLD_WOOD_SPECIES) {
    if (
      n === `${species}_planks` ||
      n === `${species}_log` ||
      n === `stripped_${species}_log` ||
      n === `${species}_wood` ||
      n === `stripped_${species}_wood` ||
      n === `${species}_slab` ||
      n === `${species}_sapling`
    ) {
      return true;
    }
  }
  return false;
}

/** 校验原版 MC 中可作为熔炉燃料槽有效燃烧物（供已占位燃料检查使用，含岩浆桶与各类木制品）。 */
export function isValidVanillaFurnaceFuelName(rawName: string | null | undefined): boolean {
  if (typeof rawName !== 'string') return false;
  const n = normalizeMcBlockName(rawName);
  if (n === '') return false;
  if (n.startsWith('crimson_') || n.startsWith('warped_')) return false;
  if (isSafeFurnaceFuelName(n) || VANILLA_EXTRA_FUEL_EXACT.has(n)) return true;
  if (n.endsWith('_wool') || n.endsWith('_carpet')) return true;
  for (const species of OVERWORLD_WOOD_SPECIES) {
    for (const suffix of OVERWORLD_WOOD_VANILLA_FUEL_SUFFIXES) {
      if (n === `${species}${suffix}`) return true;
    }
  }
  return false;
}

/** 校验目标熔炉方块类型与原料名是否匹配 vanilla 1.21.1 烧炼规则。 */
export function isFurnaceCompatibleWithInput(furnaceBlockName: string, inputItemName: string): boolean {
  const furnace = normalizeMcBlockName(furnaceBlockName);
  const input = normalizeMcBlockName(inputItemName);
  if (furnace === 'furnace') return true;
  if (furnace === 'smoker') return SMOKER_FOOD_INPUTS.has(input);
  if (furnace === 'blast_furnace') {
    if (BLAST_FURNACE_INPUTS.has(input) || input.endsWith('_ore')) return true;
    if (
      (input.startsWith('iron_') || input.startsWith('golden_') || input.startsWith('chainmail_')) &&
      BLAST_SMELTABLE_GEAR_SUFFIXES.some((s) => input.endsWith(s))
    ) {
      return true;
    }
    return false;
  }
  return false;
}

function jsonPos(pos: BlockPos): Json {
  return { x: pos.x, y: pos.y, z: pos.z };
}

function toJsonRecord(entries: readonly ContainerSlotSummary[]): Json[] {
  return entries.map((e) => ({ itemName: e.itemName, count: e.count }));
}

function readReachDistance(bot: McBotLike, pos: BlockPos): number | null {
  const self = bot.entity?.position;
  if (self === undefined || self === null) return null;
  const bodyDist = Math.hypot(
    pos.x + 0.5 - self.x,
    pos.y + 0.5 - (self.y + 1.0),
    pos.z + 0.5 - self.z,
  );
  const eyeDist = Math.hypot(
    pos.x + 0.5 - self.x,
    pos.y + 0.5 - (self.y + 1.62),
    pos.z + 0.5 - self.z,
  );
  return Math.min(bodyDist, eyeDist);
}

function resolveItemIdFromBot(bot: McBotLike, rawName: string): number | null {
  const name = normalizeMcBlockName(rawName);
  if (name === '') return null;
  const reg = bot.registry?.itemsByName?.[name];
  if (reg && typeof reg.id === 'number') return reg.id;
  for (const item of bot.inventory?.items() ?? []) {
    if (normalizeMcBlockName(item.name) === name && typeof item.type === 'number') {
      return item.type;
    }
  }
  return null;
}

function readWindowSlotRanges(win: McWindowLike): {
  readonly containerEnd: number;
  readonly bagStart: number;
  readonly bagEnd: number;
} {
  const slotLen = Array.isArray(win.slots) ? win.slots.length : 0;
  const invStart =
    typeof win.inventoryStart === 'number' && Number.isFinite(win.inventoryStart) && win.inventoryStart > 0
      ? win.inventoryStart
      : slotLen >= 36
        ? Math.max(0, slotLen - 36)
        : 27;
  const invEnd =
    typeof win.inventoryEnd === 'number' && Number.isFinite(win.inventoryEnd) && win.inventoryEnd > invStart
      ? win.inventoryEnd
      : Math.max(invStart, slotLen);
  return { containerEnd: invStart, bagStart: invStart, bagEnd: invEnd };
}

function readContainerSlotItems(win: McWindowLike, containerEnd: number): readonly McInventoryItemView[] {
  if (Array.isArray(win.slots) && win.slots.length > 0) {
    const out: McInventoryItemView[] = [];
    const upper = Math.min(containerEnd, win.slots.length);
    for (let i = 0; i < upper; i += 1) {
      const it = win.slots[i];
      if (it !== null && it !== undefined && typeof it.count === 'number' && it.count > 0) {
        out.push(it);
      }
    }
    return out;
  }
  if (typeof win.containerItems === 'function') {
    return win.containerItems().filter((it) => it && (it.count ?? 0) > 0);
  }
  return [];
}

function summarizeContainerSlots(win: McWindowLike, containerEnd: number): {
  readonly items: readonly ContainerSlotSummary[];
  readonly emptySlots: number;
  readonly totalSlots: number;
} {
  const counts = new Map<string, number>();
  const order: string[] = [];
  const slots = Array.isArray(win.slots) ? win.slots : null;
  const totalSlots = slots !== null ? Math.min(containerEnd, slots.length) : containerEnd;
  let emptySlots = 0;

  if (slots !== null && slots.length > 0) {
    for (let i = 0; i < totalSlots; i += 1) {
      const it = slots[i];
      if (it === null || it === undefined || !it.count || it.count <= 0) {
        emptySlots += 1;
        continue;
      }
      const name = normalizeMcBlockName(it.name) || `item#${it.type ?? '?'}`;
      if (!counts.has(name)) order.push(name);
      counts.set(name, (counts.get(name) ?? 0) + it.count);
    }
  } else {
    const items = readContainerSlotItems(win, containerEnd);
    for (const it of items) {
      const name = normalizeMcBlockName(it.name) || `item#${it.type ?? '?'}`;
      if (!counts.has(name)) order.push(name);
      counts.set(name, (counts.get(name) ?? 0) + (it.count ?? 0));
    }
    emptySlots = Math.max(0, totalSlots - items.length);
  }

  return {
    items: order.map((itemName) => ({ itemName, count: counts.get(itemName) ?? 0 })),
    emptySlots,
    totalSlots,
  };
}

function countMatchingItemsInRange(
  slots: readonly (McInventoryItemView | null)[] | undefined,
  start: number,
  end: number,
  itemName: string,
  itemType: number | null,
): number {
  if (!Array.isArray(slots)) return 0;
  let total = 0;
  const upper = Math.min(end, slots.length);
  for (let i = Math.max(0, start); i < upper; i += 1) {
    const it = slots[i];
    if (it === null || it === undefined) continue;
    const count = typeof it.count === 'number' ? it.count : 0;
    if (count <= 0) continue;
    if (normalizeMcBlockName(it.name) === itemName || (itemType !== null && it.type === itemType)) {
      total += count;
    }
  }
  return total;
}

function countBagItem(
  hostBot: McBotLike,
  win: McWindowLike,
  bagStart: number,
  bagEnd: number,
  itemName: string,
  itemType: number | null,
): number {
  const fromWin = countMatchingItemsInRange(win.slots, bagStart, bagEnd, itemName, itemType);
  if (Array.isArray(win.slots) && win.slots.length >= bagEnd && bagEnd > bagStart) {
    return fromWin;
  }
  const inv = hostBot.inventory;
  if (inv && typeof inv.items === 'function') {
    let sum = 0;
    for (const it of inv.items()) {
      if (
        normalizeMcBlockName(it.name) === itemName ||
        (itemType !== null && it.type === itemType)
      ) {
        sum += it.count ?? 0;
      }
    }
    return sum;
  }
  return 0;
}

const FURNACE_INPUT_OUTPUT_HINTS: Readonly<Record<string, string>> = {
  raw_iron: 'iron_ingot',
  iron_ore: 'iron_ingot',
  deepslate_iron_ore: 'iron_ingot',
  raw_copper: 'copper_ingot',
  copper_ore: 'copper_ingot',
  deepslate_copper_ore: 'copper_ingot',
  raw_gold: 'gold_ingot',
  gold_ore: 'gold_ingot',
  deepslate_gold_ore: 'gold_ingot',
  nether_gold_ore: 'gold_ingot',
  ancient_debris: 'netherite_scrap',
  beef: 'cooked_beef',
  porkchop: 'cooked_porkchop',
  chicken: 'cooked_chicken',
  mutton: 'cooked_mutton',
  rabbit: 'cooked_rabbit',
  cod: 'cooked_cod',
  salmon: 'cooked_salmon',
  potato: 'baked_potato',
  kelp: 'dried_kelp',
  cobblestone: 'stone',
  stone: 'smooth_stone',
  sand: 'glass',
  red_sand: 'glass',
  clay_ball: 'brick',
  clay: 'terracotta',
  netherrack: 'nether_brick',
  cactus: 'green_dye',
  chorus_fruit: 'popped_chorus_fruit',
  wet_sponge: 'sponge',
  sea_pickle: 'lime_dye',
};

function resolveFurnaceExpectedOutput(inputItemName: string | null): string | null {
  if (inputItemName === null || inputItemName === '') return null;
  const n = normalizeMcBlockName(inputItemName);
  if (FURNACE_INPUT_OUTPUT_HINTS[n]) return FURNACE_INPUT_OUTPUT_HINTS[n]!;
  if (n.endsWith('_log') || n.endsWith('_wood')) return 'charcoal';
  return null;
}

function resolveItemStackSize(
  hostBot: McBotLike,
  win: McWindowLike | null | undefined,
  itemName: string,
  itemType: number | null,
): number {
  const norm = normalizeMcBlockName(itemName);
  const regByName = norm !== '' ? hostBot.registry?.itemsByName?.[norm]?.stackSize : undefined;
  if (typeof regByName === 'number' && regByName > 0) return regByName;
  const regById = itemType !== null ? hostBot.registry?.items?.[itemType]?.stackSize : undefined;
  if (typeof regById === 'number' && regById > 0) return regById;

  const inspectSlots = (slots: readonly (McInventoryItemView | null)[] | undefined): number | null => {
    if (!Array.isArray(slots)) return null;
    for (const it of slots) {
      if (!it || typeof it.stackSize !== 'number' || it.stackSize <= 0) continue;
      if (
        (norm !== '' && normalizeMcBlockName(it.name) === norm) ||
        (itemType !== null && it.type === itemType)
      ) {
        return it.stackSize;
      }
    }
    return null;
  };
  const fromWin = inspectSlots(win?.slots);
  if (fromWin !== null) return fromWin;
  const fromInv = inspectSlots(hostBot.inventory?.slots);
  if (fromInv !== null) return fromInv;

  return resolveKnownItemStackSize(norm) ?? 64;
}

function readSlotRangeCapacityForItem(
  slots: readonly (McInventoryItemView | null)[] | undefined,
  start: number,
  end: number,
  itemName: string,
  itemType: number | null,
  defaultStackSize = 64,
): { readonly room: number; readonly emptySlots: number; readonly partialRoom: number } {
  if (!Array.isArray(slots) || end <= start) {
    return { room: Number.MAX_SAFE_INTEGER, emptySlots: 1, partialRoom: 0 };
  }
  let emptySlots = 0;
  let partialRoom = 0;
  const upper = Math.min(end, slots.length);
  for (let i = Math.max(0, start); i < upper; i += 1) {
    const it = slots[i];
    if (it === null || it === undefined || !it.count || it.count <= 0) {
      emptySlots += 1;
      continue;
    }
    if (normalizeMcBlockName(it.name) === itemName || (itemType !== null && it.type === itemType)) {
      const cap = typeof it.stackSize === 'number' && it.stackSize > 0 ? it.stackSize : defaultStackSize;
      partialRoom += Math.max(0, cap - it.count);
    }
  }
  return {
    room: emptySlots * defaultStackSize + partialRoom,
    emptySlots,
    partialRoom,
  };
}

function readBagCapacityForItem(
  hostBot: McBotLike,
  win: McWindowLike,
  bagStart: number,
  bagEnd: number,
  itemName: string,
  itemType: number | null,
  defaultStackSize = 64,
): { readonly room: number; readonly emptySlots: number; readonly partialRoom: number } {
  if (Array.isArray(win.slots) && win.slots.length >= bagEnd && bagEnd > bagStart) {
    return readSlotRangeCapacityForItem(win.slots, bagStart, bagEnd, itemName, itemType, defaultStackSize);
  }
  const inv = hostBot.inventory;
  if (inv && Array.isArray(inv.slots)) {
    const invStart =
      typeof inv.inventoryStart === 'number' && Number.isFinite(inv.inventoryStart) ? inv.inventoryStart : 9;
    const invEnd =
      typeof inv.inventoryEnd === 'number' && Number.isFinite(inv.inventoryEnd) ? inv.inventoryEnd : 45;
    if (inv.slots.length >= invEnd && invEnd > invStart) {
      return readSlotRangeCapacityForItem(inv.slots, invStart, invEnd, itemName, itemType, defaultStackSize);
    }
  }
  if (inv && typeof inv.emptySlotCount === 'function') {
    const emptySlots = inv.emptySlotCount();
    let partialRoom = 0;
    if (typeof inv.items === 'function') {
      const invStart =
        typeof inv.inventoryStart === 'number' && Number.isFinite(inv.inventoryStart) ? inv.inventoryStart : 9;
      const invEnd =
        typeof inv.inventoryEnd === 'number' && Number.isFinite(inv.inventoryEnd) ? inv.inventoryEnd : 45;
      for (const it of inv.items()) {
        if (typeof it.slot === 'number' && (it.slot < invStart || it.slot >= invEnd)) continue;
        if (normalizeMcBlockName(it.name) === itemName || (itemType !== null && it.type === itemType)) {
          const cap = typeof it.stackSize === 'number' && it.stackSize > 0 ? it.stackSize : defaultStackSize;
          partialRoom += Math.max(0, cap - (it.count ?? 0));
        }
      }
    }
    return {
      room: emptySlots * defaultStackSize + partialRoom,
      emptySlots,
      partialRoom,
    };
  }
  return { room: Number.MAX_SAFE_INTEGER, emptySlots: 1, partialRoom: 0 };
}

function readContainerItemId(
  win: McWindowLike,
  containerEnd: number,
  itemName: string,
  hostBot: McBotLike,
): number | null {
  for (const it of readContainerSlotItems(win, containerEnd)) {
    if (normalizeMcBlockName(it.name) === itemName && typeof it.type === 'number') {
      return it.type;
    }
  }
  return resolveItemIdFromBot(hostBot, itemName);
}

function readBagItemCountFast(bot: McBotLike, itemName: string): number {
  const norm = normalizeMcBlockName(itemName);
  const inv = bot.inventory;
  if (!inv || typeof inv.items !== 'function') return 0;
  const invStart =
    typeof inv.inventoryStart === 'number' && Number.isFinite(inv.inventoryStart) ? inv.inventoryStart : 9;
  const invEnd =
    typeof inv.inventoryEnd === 'number' && Number.isFinite(inv.inventoryEnd) ? inv.inventoryEnd : 45;
  if (Array.isArray(inv.slots) && inv.slots.length >= invEnd && invEnd > invStart) {
    return countMatchingItemsInRange(inv.slots, invStart, invEnd, norm, null);
  }
  let total = 0;
  for (const it of inv.items()) {
    if (typeof it.slot === 'number' && (it.slot < invStart || it.slot >= invEnd)) continue;
    if (normalizeMcBlockName(it.name) === norm) {
      total += it.count ?? 0;
    }
  }
  return total;
}

/** 从可转移背包槽位（仅主背包与快捷栏，排除副手/护甲/合成格）挑选优先级最高的安全熔炉燃料。 */
export function pickBestSafeFuel(
  bot: McBotLike,
  explicitWindow?: McWindowLike | null,
): { readonly itemName: string; readonly count: number } | null {
  const inv = bot.inventory;
  const totals = new Map<string, number>();

  const collectFromRange = (
    slots: readonly (McInventoryItemView | null)[],
    start: number,
    end: number,
  ): void => {
    const upper = Math.min(end, slots.length);
    for (let i = Math.max(0, start); i < upper; i += 1) {
      const it = slots[i];
      if (!it || !it.count || it.count <= 0) continue;
      const n = normalizeMcBlockName(it.name);
      if (!isSafeFurnaceFuelName(n)) continue;
      totals.set(n, (totals.get(n) ?? 0) + it.count);
    }
  };

  if (explicitWindow && Array.isArray(explicitWindow.slots)) {
    const ranges = readWindowSlotRanges(explicitWindow);
    if (explicitWindow.slots.length >= ranges.bagEnd && ranges.bagEnd > ranges.bagStart) {
      collectFromRange(explicitWindow.slots, ranges.bagStart, ranges.bagEnd);
    }
  }

  if (totals.size === 0 && inv) {
    const invStart =
      typeof inv.inventoryStart === 'number' && Number.isFinite(inv.inventoryStart) ? inv.inventoryStart : 9;
    const invEnd =
      typeof inv.inventoryEnd === 'number' && Number.isFinite(inv.inventoryEnd) ? inv.inventoryEnd : 45;
    if (Array.isArray(inv.slots) && inv.slots.length >= invEnd && invEnd > invStart) {
      collectFromRange(inv.slots, invStart, invEnd);
    } else if (typeof inv.items === 'function') {
      for (const it of inv.items()) {
        if (typeof it.slot === 'number' && (it.slot < invStart || it.slot >= invEnd)) continue;
        const n = normalizeMcBlockName(it.name);
        if (!isSafeFurnaceFuelName(n)) continue;
        const cnt = typeof it.count === 'number' ? it.count : 0;
        if (cnt <= 0) continue;
        totals.set(n, (totals.get(n) ?? 0) + cnt);
      }
    }
  }
  if (totals.size === 0) return null;

  for (const preferred of SAFE_FURNACE_FUEL_PRIORITY) {
    const cnt = totals.get(preferred);
    if (cnt !== undefined && cnt > 0) {
      return { itemName: preferred, count: cnt };
    }
  }

  for (const [name, cnt] of totals.entries()) {
    if (name.endsWith('_planks') && cnt > 0) {
      return { itemName: name, count: cnt };
    }
  }

  for (const [name, cnt] of totals.entries()) {
    if (cnt > 0) {
      return { itemName: name, count: cnt };
    }
  }
  return null;
}

interface ParsedTransferSpec {
  readonly itemName: string;
  readonly count: number | null;
}

function parseTransferSpecs(
  p: Record<string, Json>,
): { readonly ok: true; readonly specs: readonly ParsedTransferSpec[] } | { readonly ok: false; readonly reason: string } {
  const rawItems = p['items'];
  if (rawItems !== undefined) {
    if (!Array.isArray(rawItems) || rawItems.length === 0) {
      return { ok: false, reason: 'invalid_items_list' };
    }
    if (rawItems.length > MAX_TRANSFER_ITEMS_PER_CALL) {
      return { ok: false, reason: 'too_many_items' };
    }
    const specs: ParsedTransferSpec[] = [];
    for (const entry of rawItems) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        return { ok: false, reason: 'invalid_item' };
      }
      const rec = entry as Record<string, Json>;
      const rawName = rec['itemName'];
      if (typeof rawName !== 'string') {
        return { ok: false, reason: 'invalid_item' };
      }
      const itemName = normalizeMcBlockName(rawName);
      if (itemName === '') {
        return { ok: false, reason: 'invalid_item' };
      }
      const rawCount = rec['count'];
      if (rawCount !== undefined && rawCount !== null) {
        if (
          typeof rawCount !== 'number' ||
          !Number.isFinite(rawCount) ||
          !Number.isInteger(rawCount) ||
          rawCount <= 0 ||
          rawCount > MAX_SINGLE_TRANSFER_COUNT
        ) {
          return { ok: false, reason: 'invalid_count' };
        }
        specs.push({ itemName, count: rawCount });
      } else {
        specs.push({ itemName, count: null });
      }
    }
    return { ok: true, specs };
  }

  const rawSingle = p['itemName'];
  if (typeof rawSingle !== 'string') {
    return { ok: false, reason: 'missing_item_name' };
  }
  const itemName = normalizeMcBlockName(rawSingle);
  if (itemName === '') {
    return { ok: false, reason: 'invalid_item' };
  }
  const rawCount = p['count'];
  if (rawCount !== undefined && rawCount !== null) {
    if (
      typeof rawCount !== 'number' ||
      !Number.isFinite(rawCount) ||
      !Number.isInteger(rawCount) ||
      rawCount <= 0 ||
      rawCount > MAX_SINGLE_TRANSFER_COUNT
    ) {
      return { ok: false, reason: 'invalid_count' };
    }
    return { ok: true, specs: [{ itemName, count: rawCount }] };
  }
  return { ok: true, specs: [{ itemName, count: null }] };
}

function classifyTransferError(err: unknown, mode: 'deposit' | 'withdraw'): string {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  if (msg.includes('abort') || msg.includes('halted') || msg.includes('interrupt')) {
    return 'window_aborted';
  }
  if (msg.includes('bot inventory is full') || msg.includes('inventory is full')) {
    return 'inventory_full';
  }
  if (msg.includes('destination full')) {
    return mode === 'deposit' ? 'container_full' : 'inventory_full';
  }
  if (msg.includes("can't find") || msg.includes('cannot find')) {
    return mode === 'deposit' ? 'item_not_in_inventory' : 'item_not_in_chest';
  }
  return mode === 'deposit' ? 'deposit_failed' : 'withdraw_failed';
}

function formatSlotSnapshot(item: McInventoryItemView | null | undefined): Json {
  if (!item || !item.count || item.count <= 0) return null;
  return {
    itemName: normalizeMcBlockName(item.name) || `item#${item.type ?? '?'}`,
    count: item.count,
  };
}

function buildFurnaceSnapshot(win: McFurnaceWindowLike): Record<string, Json> {
  const input = win.inputItem?.() ?? win.slots?.[0] ?? null;
  const fuel = win.fuelItem?.() ?? win.slots?.[1] ?? null;
  const output = win.outputItem?.() ?? win.slots?.[2] ?? null;
  const fuelRatio = typeof win.fuel === 'number' && Number.isFinite(win.fuel) ? win.fuel : null;
  const fuelSeconds =
    typeof win.fuelSeconds === 'number' && Number.isFinite(win.fuelSeconds) ? win.fuelSeconds : null;
  const progressRatio =
    typeof win.progress === 'number' && Number.isFinite(win.progress) ? win.progress : null;
  const progressSeconds =
    typeof win.progressSeconds === 'number' && Number.isFinite(win.progressSeconds)
      ? win.progressSeconds
      : null;

  return {
    input: formatSlotSnapshot(input),
    fuel: formatSlotSnapshot(fuel),
    output: formatSlotSnapshot(output),
    burning: (fuelRatio !== null && fuelRatio > 0) || (fuelSeconds !== null && fuelSeconds > 0),
    ...(fuelRatio !== null ? { fuelRatio: Number(fuelRatio.toFixed(3)) } : {}),
    ...(fuelSeconds !== null ? { fuelSeconds: Number(fuelSeconds.toFixed(2)) } : {}),
    ...(progressRatio !== null ? { progressRatio: Number(progressRatio.toFixed(3)) } : {}),
    ...(progressSeconds !== null ? { progressSeconds: Number(progressSeconds.toFixed(2)) } : {}),
  };
}

async function openContainerWindow(
  hostBot: McBotLike,
  block: McBlockView,
): Promise<McContainerWindowLike> {
  if (typeof hostBot.openContainer === 'function') {
    return await hostBot.openContainer(block);
  }
  if (typeof hostBot.openChest === 'function') {
    return await hostBot.openChest(block);
  }
  if (typeof hostBot.openBlock === 'function') {
    return (await hostBot.openBlock(block)) as McContainerWindowLike;
  }
  throw new Error('open_container_unavailable');
}

type ValidatedBlockAccess =
  | {
      readonly ok: true;
      readonly pos: BlockPos;
      readonly rawBlock: McBlockView;
      readonly containerType: string;
    }
  | { readonly ok: false; readonly result: PrimitiveResult };

function validateContainerAccess(
  bot: McBotLike,
  p: Record<string, Json>,
  predicate: (blockName: string) => boolean,
  invalidBlockReason: 'not_a_container' | 'not_a_furnace',
  hooks?: ContainerHooks,
): ValidatedBlockAccess {
  const pos = parseBlockPos((p['position'] ?? p) as Json);
  if (pos === null) {
    return { ok: false, result: failure('invalid_position') };
  }
  if (hooks?.checkWithinRadius !== undefined) {
    const guard = hooks.checkWithinRadius(pos);
    if (!guard.ok) {
      return {
        ok: false,
        result: failure('out_of_autonomy_radius', {
          position: jsonPos(pos),
          ...(guard.detail !== undefined ? { detail: guard.detail } : {}),
        }),
      };
    }
  }
  const dist = readReachDistance(bot, pos);
  if (dist !== null && dist > MAX_CONTAINER_INTERACT_DISTANCE) {
    return {
      ok: false,
      result: failure('target_out_of_reach', {
        position: jsonPos(pos),
        distance: Number(dist.toFixed(2)),
      }),
    };
  }
  const rawBlock = bot.blockAt(toVec3(bot, pos));
  if (rawBlock === null) {
    return { ok: false, result: failure('block_unloaded', { position: jsonPos(pos) }) };
  }
  const containerType = normalizeMcBlockName(rawBlock.name);
  if (!predicate(containerType)) {
    return {
      ok: false,
      result: failure(invalidBlockReason, { position: jsonPos(pos), blockName: containerType }),
    };
  }
  return { ok: true, pos, rawBlock, containerType };
}

type WindowSessionOutcome =
  | { readonly ok: true; readonly data: Json }
  | {
      readonly ok: false;
      readonly outcome: 'interrupted' | 'failure';
      readonly reason: string;
      readonly partialOutput?: Record<string, Json>;
    };

async function recoverCursorInsideWindow(
  hostBot: McBotLike,
  win: McWindowLike,
  rangeStart: number,
  rangeEnd: number,
  trackUnderlying: <R>(rawPromise: Promise<R>) => Promise<R>,
  guards: { readonly isCancelled: () => boolean; readonly abortPromise: Promise<never> },
  ctx: PrimitiveContext,
): Promise<void> {
  if (guards.isCancelled() || !ctx.checkAlive().ok) return;
  const cursor = win.selectedItem ?? hostBot.inventory?.selectedItem ?? null;
  if (cursor === null || cursor === undefined) return;
  if (typeof hostBot.putSelectedItemRange !== 'function') return;
  try {
    await Promise.race([
      trackUnderlying(hostBot.putSelectedItemRange(rangeStart, rangeEnd, win, null)),
      guards.abortPromise,
    ]);
  } catch {
    /* ignore best-effort cursor recovery failure */
  }
}

async function executeWindowPrimitiveSession(
  bot: McBotLike,
  pos: BlockPos,
  containerType: string,
  timeoutReason: string,
  failureReason: string,
  watchSlotEvents: readonly string[],
  ctx: PrimitiveContext,
  handler: (helpers: {
    readonly scopedBot: McBotLike;
    readonly hostBot: McBotLike;
    readonly guards: {
      readonly isCancelled: () => boolean;
      readonly abortPromise: Promise<never>;
    };
    readonly setObservedWindow: (win: McWindowLike | null) => void;
    readonly trackUnderlying: <R>(rawPromise: Promise<R>) => Promise<R>;
    readonly reportPartial: (partial: Record<string, Json>) => void;
  }) => Promise<WindowSessionOutcome>,
): Promise<PrimitiveResult> {
  const budgetMs = Math.max(250, Math.min(ctx.remainingMs, 10_000));
  let latestPartialOutput: Record<string, Json> | null = null;
  const execRes = await withBotWindowMutex<Json>(
    bot,
    budgetMs,
    ctx,
    {
      busyReason: 'window_previous_in_flight',
      expectsTableWindow: true,
      abortReason: 'window_aborted',
      wakeSlotEvents: ['updateSlot:0', 'updateSlot:1', 'updateSlot:2'],
      maxBudgetMs: 10_000,
    },
    async (turn) => {
      const { hostBot } = turn;
      const aliveBeforeLook = ctx.checkAlive();
      if (!aliveBeforeLook.ok) {
        turn.markOutcome('interrupted');
        return { ok: false, outcome: 'interrupted', reason: aliveBeforeLook.reason };
      }
      if (turn.guards.isCancelled()) {
        turn.markOutcome('interrupted');
        return { ok: false, outcome: 'interrupted', reason: 'window_aborted' };
      }

      try {
        await Promise.race([
          turn.trackUnderlying(faceBlock(bot, pos)),
          turn.guards.abortPromise,
        ]);
      } catch {
        /* abort/scoped-bot error checked below */
      }
      const aliveAfterLook = ctx.checkAlive();
      if (!aliveAfterLook.ok) {
        turn.markOutcome('interrupted');
        return { ok: false, outcome: 'interrupted', reason: aliveAfterLook.reason };
      }
      if (turn.guards.isCancelled()) {
        turn.markOutcome('interrupted');
        return { ok: false, outcome: 'interrupted', reason: 'window_aborted' };
      }

      const opResult: { current: WindowSessionOutcome } = {
        current: {
          ok: false,
          outcome: 'failure',
          reason: failureReason,
        },
      };
      const effectiveWaitMs = Math.max(80, Math.min(9000, turn.overallDeadline - Date.now()));
      const winner = await runWithWindowSlotSyncWatchdog(
        bot,
        () =>
          handler({
            scopedBot: bot,
            hostBot,
            guards: turn.guards,
            setObservedWindow: turn.setObservedWindow,
            trackUnderlying: turn.trackUnderlying,
            reportPartial: (partial) => {
              latestPartialOutput = partial;
            },
          }).then((res) => {
            opResult.current = res;
            if (!res.ok && res.partialOutput !== undefined) {
              latestPartialOutput = res.partialOutput;
            }
          }),
        effectiveWaitMs,
        () => ctx.checkAlive(),
        (win) => {
          turn.setObservedWindow(win);
        },
        watchSlotEvents,
      );

      if (winner.kind === 'timeout') {
        turn.markOutcome('timeout', winner.stallSyncAttempts);
        return { ok: false, outcome: 'timeout', reason: timeoutReason };
      }
      if (winner.kind === 'interrupted') {
        turn.markOutcome('interrupted');
        return { ok: false, outcome: 'interrupted', reason: winner.reason };
      }
      if (winner.kind === 'error') {
        const postErrAlive = ctx.checkAlive();
        if (!postErrAlive.ok) {
          turn.markOutcome('interrupted');
          return { ok: false, outcome: 'interrupted', reason: postErrAlive.reason };
        }
        if (turn.guards.isCancelled()) {
          turn.markOutcome('interrupted');
          return { ok: false, outcome: 'interrupted', reason: 'window_aborted' };
        }
        turn.markOutcome('failure');
        const reason = winner.message.toLowerCase().includes('abort')
          ? 'window_aborted'
          : winner.message || failureReason;
        return { ok: false, outcome: 'failure', reason };
      }

      const payload = opResult.current;
      if (payload.ok) {
        if (hasSyncWindowSupport(bot) && hostBot.inventory && ctx.checkAlive().ok && !turn.guards.isCancelled()) {
          try {
            await Promise.race([
              syncWindowBounded(hostBot, hostBot.inventory, 400),
              turn.guards.abortPromise,
            ]);
          } catch {
            /* aborted during trailing sync */
          }
          const aliveAfterSync = ctx.checkAlive();
          if (!aliveAfterSync.ok) {
            if (payload.data !== null && typeof payload.data === 'object' && !Array.isArray(payload.data)) {
              latestPartialOutput = payload.data as Record<string, Json>;
            }
            turn.markOutcome('interrupted');
            return { ok: false, outcome: 'interrupted', reason: aliveAfterSync.reason };
          }
          if (turn.guards.isCancelled()) {
            if (payload.data !== null && typeof payload.data === 'object' && !Array.isArray(payload.data)) {
              latestPartialOutput = payload.data as Record<string, Json>;
            }
            turn.markOutcome('interrupted');
            return { ok: false, outcome: 'interrupted', reason: 'window_aborted' };
          }
        }
        turn.markOutcome('done');
        return { ok: true, data: payload.data };
      }
      turn.markOutcome(payload.outcome === 'interrupted' ? 'interrupted' : 'failure');
      return payload;
    },
  );

  if (!execRes.ok) {
    const outPayload: Record<string, Json> = {
      ...(latestPartialOutput ?? {}),
      position: jsonPos(pos),
      containerType,
    };
    if (execRes.outcome === 'timeout') {
      return { outcome: 'timeout', reason: execRes.reason, output: outPayload };
    }
    if (execRes.outcome === 'interrupted') {
      return interrupted(execRes.reason, outPayload);
    }
    return failure(execRes.reason, outPayload);
  }
  return success(execRes.data);
}

/**
 * 通用箱子/陷阱箱/木桶协作原语（支持 `inspect` / `deposit` / `withdraw`）。
 * 共享 MC 1.21.1 单 Bot 窗口锁与中断关窗护栏，允许安全读写玩家容器而不受破坏锁阻断。
 */
export function useChestContainer(
  bot: McBotLike,
  hooks?: ContainerHooks,
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  return async (input, ctx) => {
    const alive = ctx.checkAlive();
    if (!alive.ok) return invalidated(alive.reason);

    const p =
      input !== null && typeof input === 'object' && !Array.isArray(input)
        ? (input as Record<string, Json>)
        : {};
    const rawAction = typeof p['action'] === 'string'
      ? p['action'].trim().toLowerCase()
      : typeof p['mode'] === 'string'
        ? p['mode'].trim().toLowerCase()
        : 'inspect';
    const action =
      rawAction === 'inspect' || rawAction === 'deposit' || rawAction === 'withdraw'
        ? rawAction
        : rawAction === 'store'
          ? 'deposit'
          : rawAction === 'fetch'
            ? 'withdraw'
            : null;
    if (action === null) {
      return failure('invalid_container_action', { action: rawAction });
    }

    const access = validateContainerAccess(
      bot,
      p,
      isChestBlockName,
      'not_a_container',
      hooks,
    );
    if (!access.ok) return access.result;
    const { pos, rawBlock, containerType } = access;

    let transferSpecs: readonly ParsedTransferSpec[] = [];
    if (action !== 'inspect') {
      const parsed = parseTransferSpecs(p);
      if (!parsed.ok) {
        return failure(parsed.reason, { position: jsonPos(pos), containerType });
      }
      transferSpecs = parsed.specs;
    }

    if (
      typeof bot.openContainer !== 'function' &&
      typeof bot.openChest !== 'function' &&
      typeof bot.openBlock !== 'function'
    ) {
      return failure('open_container_unavailable', { position: jsonPos(pos), containerType });
    }

    return await executeWindowPrimitiveSession(
      bot,
      pos,
      containerType,
      'container_timeout',
      'container_failed',
      ['updateSlot:0'],
      ctx,
      async ({ scopedBot, hostBot, guards, setObservedWindow, trackUnderlying, reportPartial }): Promise<WindowSessionOutcome> => {
        const win = await Promise.race([
          trackUnderlying(openContainerWindow(scopedBot, rawBlock)),
          guards.abortPromise,
        ]);
        setObservedWindow(win);

        try {
          const aliveAfterOpen = ctx.checkAlive();
          if (!aliveAfterOpen.ok) {
            return { ok: false, outcome: 'interrupted', reason: aliveAfterOpen.reason };
          }
          if (win.type === '__wisp_craft_abort__' || guards.isCancelled()) {
            return { ok: false, outcome: 'interrupted', reason: 'window_aborted' };
          }

          const ranges = readWindowSlotRanges(win);

          if (action === 'inspect') {
            const summary = summarizeContainerSlots(win, ranges.containerEnd);
            const snapshot = toJsonRecord(summary.items);
            return {
              ok: true,
              data: {
                action: 'inspect',
                position: jsonPos(pos),
                containerType,
                slotsTotal: summary.totalSlots,
                emptySlots: summary.emptySlots,
                items: snapshot,
                remainingInContainer: snapshot,
              },
            };
          }

          const transferFn =
            typeof scopedBot.transfer === 'function'
              ? scopedBot.transfer.bind(scopedBot)
              : typeof hostBot.transfer === 'function'
                ? hostBot.transfer.bind(hostBot)
                : null;

          const transferred: ChestTransferEntry[] = [];
          let totalCount = 0;
          let anyPartial = false;
          let primaryFailureReason: string | null = null;

          const buildPartialChestOutput = (): Record<string, Json> => ({
            action,
            position: jsonPos(pos),
            containerType,
            totalCount,
            partial: true,
            ...(transferSpecs.length === 1 ? { itemName: transferSpecs[0]!.itemName } : {}),
            transferred: transferred.map((t) => ({
              itemName: t.itemName,
              requested: t.requested,
              moved: t.moved,
              partial: t.partial,
              ...(t.reason !== undefined ? { reason: t.reason } : {}),
            })),
          });

          const recomputeAnyPartial = (): void => {
            anyPartial =
              totalCount > 0 &&
              transferred.some((t) => t.requested > 0 && t.moved < t.requested);
          };

          for (const spec of transferSpecs) {
            const stepAlive = ctx.checkAlive();
            if (!stepAlive.ok) {
              return {
                ok: false,
                outcome: 'interrupted',
                reason: stepAlive.reason,
                ...(totalCount > 0 ? { partialOutput: buildPartialChestOutput() } : {}),
              };
            }
            if (guards.isCancelled()) {
              return {
                ok: false,
                outcome: 'interrupted',
                reason: 'window_aborted',
                ...(totalCount > 0 ? { partialOutput: buildPartialChestOutput() } : {}),
              };
            }

            const itemType =
              action === 'withdraw'
                ? readContainerItemId(win, ranges.containerEnd, spec.itemName, hostBot)
                : resolveItemIdFromBot(hostBot, spec.itemName);

            if (itemType === null) {
              const reason =
                action === 'deposit'
                  ? readBagItemCountFast(hostBot, spec.itemName) > 0
                    ? 'unknown_item'
                    : 'item_not_in_inventory'
                  : bot.registry?.itemsByName?.[spec.itemName]
                    ? 'item_not_in_chest'
                    : 'unknown_item';
              if (primaryFailureReason === null) primaryFailureReason = reason;
              transferred.push({
                itemName: spec.itemName,
                requested: spec.count ?? 0,
                moved: 0,
                partial: false,
                reason,
              });
              recomputeAnyPartial();
              continue;
            }

            const itemStackSize = resolveItemStackSize(hostBot, win, spec.itemName, itemType);
            const containerBefore = countMatchingItemsInRange(
              win.slots,
              0,
              ranges.containerEnd,
              spec.itemName,
              itemType,
            );
            const bagBefore = countBagItem(
              hostBot,
              win,
              ranges.bagStart,
              ranges.bagEnd,
              spec.itemName,
              itemType,
            );

            if (action === 'deposit') {
              if (typeof win.deposit !== 'function') {
                return {
                  ok: false,
                  outcome: 'failure',
                  reason: 'container_deposit_unavailable',
                  ...(totalCount > 0 ? { partialOutput: buildPartialChestOutput() } : {}),
                };
              }
              if (bagBefore <= 0) {
                if (primaryFailureReason === null) primaryFailureReason = 'item_not_in_inventory';
                transferred.push({
                  itemName: spec.itemName,
                  requested: spec.count ?? 0,
                  moved: 0,
                  partial: false,
                  reason: 'item_not_in_inventory',
                });
                recomputeAnyPartial();
                continue;
              }
              const cap = readSlotRangeCapacityForItem(
                win.slots,
                0,
                ranges.containerEnd,
                spec.itemName,
                itemType,
                itemStackSize,
              );
              if (cap.room <= 0) {
                if (primaryFailureReason === null) primaryFailureReason = 'container_full';
                transferred.push({
                  itemName: spec.itemName,
                  requested: spec.count ?? bagBefore,
                  moved: 0,
                  partial: false,
                  reason: 'container_full',
                });
                recomputeAnyPartial();
                continue;
              }
              const desired = spec.count ?? bagBefore;
              const toMove = Math.max(0, Math.min(desired, bagBefore, cap.room));
              if (toMove <= 0) {
                if (primaryFailureReason === null) primaryFailureReason = 'container_full';
                continue;
              }
              let errReason: string | undefined;
              try {
                await Promise.race([
                  trackUnderlying(win.deposit(itemType, null, toMove)),
                  guards.abortPromise,
                ]);
              } catch (err) {
                const aliveErr = ctx.checkAlive();
                if (!aliveErr.ok) {
                  return {
                    ok: false,
                    outcome: 'interrupted',
                    reason: aliveErr.reason,
                    ...(totalCount > 0 ? { partialOutput: buildPartialChestOutput() } : {}),
                  };
                }
                if (guards.isCancelled()) {
                  return {
                    ok: false,
                    outcome: 'interrupted',
                    reason: 'window_aborted',
                    ...(totalCount > 0 ? { partialOutput: buildPartialChestOutput() } : {}),
                  };
                }
                errReason = classifyTransferError(err, 'deposit');
                await recoverCursorInsideWindow(
                  hostBot,
                  win,
                  ranges.bagStart,
                  ranges.bagEnd,
                  trackUnderlying,
                  guards,
                  ctx,
                );
                const aliveAfterCursor = ctx.checkAlive();
                if (!aliveAfterCursor.ok || guards.isCancelled()) {
                  return {
                    ok: false,
                    outcome: 'interrupted',
                    reason: !aliveAfterCursor.ok ? aliveAfterCursor.reason : 'window_aborted',
                    ...(totalCount > 0 ? { partialOutput: buildPartialChestOutput() } : {}),
                  };
                }
              }
              const containerAfter = countMatchingItemsInRange(
                win.slots,
                0,
                ranges.containerEnd,
                spec.itemName,
                itemType,
              );
              const bagAfter = countBagItem(
                hostBot,
                win,
                ranges.bagStart,
                ranges.bagEnd,
                spec.itemName,
                itemType,
              );
              const movedByContainer = Array.isArray(win.slots)
                ? Math.max(0, containerAfter - containerBefore)
                : 0;
              const movedByBag = Math.max(0, bagBefore - bagAfter);
              const moved = Math.max(movedByContainer, movedByBag);
              totalCount += moved;
              const partial = moved > 0 && moved < desired;
              if (moved === 0 && primaryFailureReason === null) {
                primaryFailureReason = errReason ?? 'deposit_failed';
              }
              transferred.push({
                itemName: spec.itemName,
                requested: desired,
                moved,
                partial,
                ...(moved < desired && errReason ? { reason: errReason } : {}),
              });
              recomputeAnyPartial();
              if (totalCount > 0) {
                reportPartial(buildPartialChestOutput());
              }
            } else {
              if (typeof win.withdraw !== 'function' && transferFn === null) {
                return {
                  ok: false,
                  outcome: 'failure',
                  reason: 'container_withdraw_unavailable',
                  ...(totalCount > 0 ? { partialOutput: buildPartialChestOutput() } : {}),
                };
              }
              if (containerBefore <= 0 && Array.isArray(win.slots)) {
                if (primaryFailureReason === null) primaryFailureReason = 'item_not_in_chest';
                transferred.push({
                  itemName: spec.itemName,
                  requested: spec.count ?? 0,
                  moved: 0,
                  partial: false,
                  reason: 'item_not_in_chest',
                });
                recomputeAnyPartial();
                continue;
              }
              const sourceAvailable = Array.isArray(win.slots)
                ? containerBefore
                : spec.count ?? itemStackSize;
              const bagCap = readBagCapacityForItem(
                hostBot,
                win,
                ranges.bagStart,
                ranges.bagEnd,
                spec.itemName,
                itemType,
                itemStackSize,
              );
              if (bagCap.room <= 0) {
                if (primaryFailureReason === null) primaryFailureReason = 'inventory_full';
                transferred.push({
                  itemName: spec.itemName,
                  requested: spec.count ?? sourceAvailable,
                  moved: 0,
                  partial: false,
                  reason: 'inventory_full',
                });
                recomputeAnyPartial();
                continue;
              }
              const desired = spec.count ?? sourceAvailable;
              const toMove = Math.max(0, Math.min(desired, sourceAvailable, bagCap.room));
              let errReason: string | undefined;
              try {
                const useTransfer =
                  ((bagCap.emptySlots === 0 && bagCap.partialRoom > 0) ||
                    typeof win.withdraw !== 'function') &&
                  transferFn !== null;
                const withdrawPromise = useTransfer
                  ? transferFn({
                      window: win,
                      itemType,
                      metadata: null,
                      count: toMove,
                      sourceStart: 0,
                      sourceEnd: ranges.containerEnd,
                      destStart: ranges.bagStart,
                      destEnd: ranges.bagEnd,
                    })
                  : win.withdraw!(itemType, null, toMove);
                await Promise.race([
                  trackUnderlying(withdrawPromise),
                  guards.abortPromise,
                ]);
              } catch (err) {
                const aliveErr = ctx.checkAlive();
                if (!aliveErr.ok) {
                  return {
                    ok: false,
                    outcome: 'interrupted',
                    reason: aliveErr.reason,
                    ...(totalCount > 0 ? { partialOutput: buildPartialChestOutput() } : {}),
                  };
                }
                if (guards.isCancelled()) {
                  return {
                    ok: false,
                    outcome: 'interrupted',
                    reason: 'window_aborted',
                    ...(totalCount > 0 ? { partialOutput: buildPartialChestOutput() } : {}),
                  };
                }
                errReason = classifyTransferError(err, 'withdraw');
                await recoverCursorInsideWindow(
                  hostBot,
                  win,
                  0,
                  ranges.containerEnd,
                  trackUnderlying,
                  guards,
                  ctx,
                );
                const aliveAfterCursor = ctx.checkAlive();
                if (!aliveAfterCursor.ok || guards.isCancelled()) {
                  return {
                    ok: false,
                    outcome: 'interrupted',
                    reason: !aliveAfterCursor.ok ? aliveAfterCursor.reason : 'window_aborted',
                    ...(totalCount > 0 ? { partialOutput: buildPartialChestOutput() } : {}),
                  };
                }
              }
              const containerAfter = countMatchingItemsInRange(
                win.slots,
                0,
                ranges.containerEnd,
                spec.itemName,
                itemType,
              );
              const bagAfter = countBagItem(
                hostBot,
                win,
                ranges.bagStart,
                ranges.bagEnd,
                spec.itemName,
                itemType,
              );
              const movedByContainer = Array.isArray(win.slots)
                ? Math.max(0, containerBefore - containerAfter)
                : 0;
              const movedByBag = Math.max(0, bagAfter - bagBefore);
              const moved = Math.max(movedByContainer, movedByBag);
              totalCount += moved;
              const partial = moved > 0 && moved < desired;
              if (moved === 0 && primaryFailureReason === null) {
                primaryFailureReason = errReason ?? 'withdraw_failed';
              }
              transferred.push({
                itemName: spec.itemName,
                requested: desired,
                moved,
                partial,
                ...(moved < desired && errReason ? { reason: errReason } : {}),
              });
              recomputeAnyPartial();
              if (totalCount > 0) {
                reportPartial(buildPartialChestOutput());
              }
            }
          }

          recomputeAnyPartial();
          const postSummary = summarizeContainerSlots(win, ranges.containerEnd);
          const postSnapshot = toJsonRecord(postSummary.items);
          if (totalCount <= 0) {
            return {
              ok: false,
              outcome: 'failure',
              reason: primaryFailureReason ?? (action === 'deposit' ? 'deposit_failed' : 'withdraw_failed'),
              partialOutput: {
                action,
                position: jsonPos(pos),
                containerType,
                slotsTotal: postSummary.totalSlots,
                emptySlots: postSummary.emptySlots,
                items: postSnapshot,
                remainingInContainer: postSnapshot,
              },
            };
          }

          return {
            ok: true,
            data: {
              action,
              position: jsonPos(pos),
              containerType,
              totalCount,
              partial: anyPartial,
              ...(transferSpecs.length === 1
                ? { itemName: transferSpecs[0]!.itemName }
                : {}),
              transferred: transferred.map((t) => ({
                itemName: t.itemName,
                requested: t.requested,
                moved: t.moved,
                partial: t.partial,
                ...(t.reason !== undefined ? { reason: t.reason } : {}),
              })),
              slotsTotal: postSummary.totalSlots,
              emptySlots: postSummary.emptySlots,
              items: postSnapshot,
              remainingInContainer: postSnapshot,
            },
          };
        } finally {
          if (!guards.isCancelled()) {
            await safeCloseWindowQuietly(hostBot, win);
          }
        }
      },
    );
  };
}

/**
 * 熔炉 / 高炉 / 烟熏炉协作原语：
 *   - `'inspect'`: 读取 0/1/2 槽位、燃料余量与烧炼进度；
 *   - `'load'`: 先拾取现有成品（可选），校验炉型/燃料安全白名单后装入原料与安全燃料并可靠关窗；
 *   - `'take_output'`: 取走成品槽产物；
 *   - `'take_all'`: 取走成品、原料与剩余燃料。
 */
export function useFurnace(
  bot: McBotLike,
  hooks?: ContainerHooks,
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  return async (input, ctx) => {
    const alive = ctx.checkAlive();
    if (!alive.ok) return invalidated(alive.reason);

    const p =
      input !== null && typeof input === 'object' && !Array.isArray(input)
        ? (input as Record<string, Json>)
        : {};
    const rawAction = typeof p['action'] === 'string'
      ? p['action'].trim().toLowerCase()
      : 'inspect';
    const action =
      rawAction === 'inspect' ||
      rawAction === 'load' ||
      rawAction === 'take_output' ||
      rawAction === 'take_all'
        ? rawAction
        : null;
    if (action === null) {
      return failure('invalid_furnace_action', { action: rawAction });
    }

    const access = validateContainerAccess(
      bot,
      p,
      isFurnaceBlockName,
      'not_a_furnace',
      hooks,
    );
    if (!access.ok) return access.result;
    const { pos, rawBlock, containerType } = access;

    const rawInputItem =
      p['inputItem'] !== undefined
        ? p['inputItem']
        : p['itemName'] !== undefined
          ? p['itemName']
          : undefined;
    if (rawInputItem !== undefined && typeof rawInputItem !== 'string') {
      return failure('invalid_item', { position: jsonPos(pos), containerType });
    }
    const requestedInputName =
      typeof rawInputItem === 'string' && rawInputItem.trim() !== ''
        ? normalizeMcBlockName(rawInputItem)
        : null;

    const rawFuelItem = p['fuelItem'];
    if (rawFuelItem !== undefined && rawFuelItem !== null && typeof rawFuelItem !== 'string') {
      return failure('invalid_item', { position: jsonPos(pos), containerType });
    }
    const requestedFuelName =
      typeof rawFuelItem === 'string' && rawFuelItem.trim() !== ''
        ? normalizeMcBlockName(rawFuelItem)
        : null;

    if (requestedFuelName !== null && requestedFuelName === '') {
      return failure('invalid_item', { position: jsonPos(pos), containerType });
    }

    if (
      action === 'load' &&
      requestedFuelName !== null &&
      !isSafeFurnaceFuelName(requestedFuelName) &&
      hooks?.ignoreDanger !== true
    ) {
      return failure('unsafe_fuel_rejected', {
        position: jsonPos(pos),
        containerType,
        fuelItem: requestedFuelName,
        detail: appendIgnoreDangerHint(
          `物品 ${requestedFuelName} 属于工具/装备/食物或非标准燃料，默认禁止用作熔炉燃料`,
        ),
      });
    }

    if (
      requestedInputName !== null &&
      !isFurnaceCompatibleWithInput(containerType, requestedInputName)
    ) {
      return failure('incompatible_furnace_type', {
        position: jsonPos(pos),
        containerType,
        inputItem: requestedInputName,
      });
    }

    const parseOptPositiveCount = (val: Json | undefined): { readonly ok: true; readonly count: number | null } | { readonly ok: false } => {
      if (val === undefined || val === null) return { ok: true, count: null };
      if (typeof val !== 'number' || !Number.isFinite(val) || !Number.isInteger(val) || val <= 0 || val > 64) {
        return { ok: false };
      }
      return { ok: true, count: val };
    };
    const parsedInputCount = parseOptPositiveCount(p['inputCount'] ?? p['count']);
    const parsedFuelCount = parseOptPositiveCount(p['fuelCount']);
    if (!parsedInputCount.ok || !parsedFuelCount.ok) {
      return failure('invalid_count', { position: jsonPos(pos), containerType });
    }

    if (typeof bot.openFurnace !== 'function') {
      return failure('open_furnace_unavailable', { position: jsonPos(pos), containerType });
    }

    const collectExistingOutputFirst = p['collectExistingOutputFirst'] !== false;
    const autoFuel = p['autoFuel'] !== false;

    return await executeWindowPrimitiveSession(
      bot,
      pos,
      containerType,
      'furnace_timeout',
      'furnace_failed',
      ['updateSlot:0', 'updateSlot:1', 'updateSlot:2'],
      ctx,
      async ({ scopedBot, hostBot, guards, setObservedWindow, trackUnderlying, reportPartial }): Promise<WindowSessionOutcome> => {
        const fwin = await Promise.race([
          trackUnderlying(scopedBot.openFurnace!(rawBlock)),
          guards.abortPromise,
        ]);
        setObservedWindow(fwin);

        try {
          const aliveAfterOpen = ctx.checkAlive();
          if (!aliveAfterOpen.ok) {
            return { ok: false, outcome: 'interrupted', reason: aliveAfterOpen.reason };
          }
          if (fwin.type === '__wisp_craft_abort__' || guards.isCancelled()) {
            return { ok: false, outcome: 'interrupted', reason: 'window_aborted' };
          }

          const ranges = readWindowSlotRanges(fwin);

          if (action === 'inspect') {
            return {
              ok: true,
              data: {
                action: 'inspect',
                position: jsonPos(pos),
                containerType,
                furnace: buildFurnaceSnapshot(fwin),
              },
            };
          }

          let takenOutput: { readonly itemName: string; readonly count: number } | null = null;
          let takenInput: { readonly itemName: string; readonly count: number } | null = null;
          let takenFuel: { readonly itemName: string; readonly count: number } | null = null;
          let loadedInput: { readonly itemName: string; readonly count: number } | null = null;
          let loadedFuel: { readonly itemName: string; readonly count: number } | null = null;

          const buildPartialFurnaceOutput = (): Record<string, Json> | undefined => {
            if (
              takenOutput === null &&
              takenInput === null &&
              takenFuel === null &&
              loadedInput === null &&
              loadedFuel === null
            ) {
              return undefined;
            }
            return {
              action,
              position: jsonPos(pos),
              containerType,
              ...(takenOutput !== null ? { takenOutput } : {}),
              ...(takenInput !== null ? { takenInput } : {}),
              ...(takenFuel !== null ? { takenFuel } : {}),
              ...(loadedInput !== null ? { loadedInput } : {}),
              ...(loadedFuel !== null ? { loadedFuel } : {}),
              furnace: buildFurnaceSnapshot(fwin),
            };
          };

          const publishFurnacePartial = (): void => {
            const p = buildPartialFurnaceOutput();
            if (p !== undefined) {
              reportPartial(p);
            }
          };

          const getFurnaceFuelBurnUnits = (fuelName: string): number => {
            if (fuelName === 'lava_bucket') return 100;
            if (fuelName === 'coal_block') return 80;
            if (fuelName === 'dried_kelp_block') return 20;
            if (fuelName === 'blaze_rod') return 12;
            if (fuelName === 'coal' || fuelName === 'charcoal') return 8;
            if (
              fuelName.endsWith('_planks') ||
              fuelName.endsWith('_log') ||
              fuelName.endsWith('_wood') ||
              fuelName === 'bamboo_block' ||
              fuelName === 'stripped_bamboo_block'
            ) {
              return 1.5;
            }
            if (fuelName.endsWith('_slab')) return 0.75;
            if (fuelName === 'stick' || fuelName.endsWith('_sapling')) return 0.5;
            if (fuelName === 'bamboo') return 0.25;
            return 1;
          };

          const tryTakeSlot = async (
            slotIdx: 0 | 1 | 2,
            getter: (() => McInventoryItemView | null | undefined) | undefined,
            taker: (() => Promise<McInventoryItemView | null | undefined>) | undefined,
          ): Promise<{
            readonly took: { readonly itemName: string; readonly count: number } | null;
            readonly errorReason?: string;
            readonly interruptedReason?: string;
          }> => {
            if (guards.isCancelled()) {
              return { took: null, interruptedReason: 'window_aborted' };
            }
            const cur = getter?.() ?? fwin.slots?.[slotIdx] ?? null;
            if (!cur || !cur.count || cur.count <= 0) {
              return { took: null };
            }
            const itemName = normalizeMcBlockName(cur.name) || `item#${cur.type ?? '?'}`;
            const curType = typeof cur.type === 'number' ? cur.type : null;
            const itemStackSize = resolveItemStackSize(hostBot, fwin, itemName, curType);
            const cap = readBagCapacityForItem(
              hostBot,
              fwin,
              ranges.bagStart,
              ranges.bagEnd,
              itemName,
              curType,
              itemStackSize,
            );
            if (cap.room <= 0) {
              return { took: null, errorReason: 'inventory_full' };
            }
            const beforeCnt = countBagItem(
              hostBot,
              fwin,
              ranges.bagStart,
              ranges.bagEnd,
              itemName,
              curType,
            );
            const expectedSlotCount = cur.count;
            try {
              if (typeof taker === 'function') {
                await Promise.race([trackUnderlying(taker()), guards.abortPromise]);
              } else if (typeof scopedBot.putAway === 'function') {
                await Promise.race([trackUnderlying(scopedBot.putAway(slotIdx)), guards.abortPromise]);
              } else {
                return { took: null, errorReason: 'furnace_take_unavailable' };
              }
            } catch (err) {
              const aliveErr = ctx.checkAlive();
              if (!aliveErr.ok) {
                return { took: null, interruptedReason: aliveErr.reason };
              }
              if (guards.isCancelled()) {
                return { took: null, interruptedReason: 'window_aborted' };
              }
              await recoverCursorInsideWindow(
                hostBot,
                fwin,
                ranges.bagStart,
                ranges.bagEnd,
                trackUnderlying,
                guards,
                ctx,
              );
              const aliveAfterCursor = ctx.checkAlive();
              if (!aliveAfterCursor.ok || guards.isCancelled()) {
                return {
                  took: null,
                  interruptedReason: !aliveAfterCursor.ok ? aliveAfterCursor.reason : 'window_aborted',
                };
              }
              return { took: null, errorReason: classifyTransferError(err, 'withdraw') };
            }
            const afterSlot = getter?.() ?? fwin.slots?.[slotIdx] ?? null;
            const afterSlotCount = afterSlot?.count ?? 0;
            const afterCnt = countBagItem(
              hostBot,
              fwin,
              ranges.bagStart,
              ranges.bagEnd,
              itemName,
              curType,
            );
            const moved = Math.max(afterCnt - beforeCnt, expectedSlotCount - afterSlotCount, 0);
            return {
              took: moved > 0 ? { itemName, count: moved } : null,
            };
          };

          if (action === 'take_output' || action === 'take_all') {
            const outRes = await tryTakeSlot(2, fwin.outputItem?.bind(fwin), fwin.takeOutput?.bind(fwin));
            if (outRes.took !== null) {
              takenOutput = outRes.took;
              publishFurnacePartial();
            }
            const alivePostOut = ctx.checkAlive();
            if (!alivePostOut.ok) {
              const partialOutput = buildPartialFurnaceOutput();
              return {
                ok: false,
                outcome: 'interrupted',
                reason: alivePostOut.reason,
                ...(partialOutput ? { partialOutput } : {}),
              };
            }
            if (outRes.interruptedReason) {
              const partialOutput = buildPartialFurnaceOutput();
              return {
                ok: false,
                outcome: 'interrupted',
                reason: outRes.interruptedReason,
                ...(partialOutput ? { partialOutput } : {}),
              };
            }
            if (action === 'take_output' && outRes.errorReason) {
              return { ok: false, outcome: 'failure', reason: outRes.errorReason };
            }

            if (action === 'take_all') {
              const inRes = await tryTakeSlot(0, fwin.inputItem?.bind(fwin), fwin.takeInput?.bind(fwin));
              if (inRes.took !== null) {
                takenInput = inRes.took;
                publishFurnacePartial();
              }
              const alivePostTakeIn = ctx.checkAlive();
              if (!alivePostTakeIn.ok) {
                const partialOutput = buildPartialFurnaceOutput();
                return {
                  ok: false,
                  outcome: 'interrupted',
                  reason: alivePostTakeIn.reason,
                  ...(partialOutput ? { partialOutput } : {}),
                };
              }
              if (inRes.interruptedReason) {
                const partialOutput = buildPartialFurnaceOutput();
                return {
                  ok: false,
                  outcome: 'interrupted',
                  reason: inRes.interruptedReason,
                  ...(partialOutput ? { partialOutput } : {}),
                };
              }

              const fuelRes = await tryTakeSlot(1, fwin.fuelItem?.bind(fwin), fwin.takeFuel?.bind(fwin));
              if (fuelRes.took !== null) {
                takenFuel = fuelRes.took;
                publishFurnacePartial();
              }
              const alivePostTakeFuel = ctx.checkAlive();
              if (!alivePostTakeFuel.ok) {
                const partialOutput = buildPartialFurnaceOutput();
                return {
                  ok: false,
                  outcome: 'interrupted',
                  reason: alivePostTakeFuel.reason,
                  ...(partialOutput ? { partialOutput } : {}),
                };
              }
              if (fuelRes.interruptedReason) {
                const partialOutput = buildPartialFurnaceOutput();
                return {
                  ok: false,
                  outcome: 'interrupted',
                  reason: fuelRes.interruptedReason,
                  ...(partialOutput ? { partialOutput } : {}),
                };
              }

              const takenAny = takenOutput !== null || takenInput !== null || takenFuel !== null;
              const firstErr = outRes.errorReason ?? inRes.errorReason ?? fuelRes.errorReason;
              if (!takenAny && firstErr !== undefined) {
                return { ok: false, outcome: 'failure', reason: firstErr };
              }

              return {
                ok: true,
                data: {
                  action: 'take_all',
                  position: jsonPos(pos),
                  containerType,
                  ...(takenOutput !== null ? { takenOutput } : {}),
                  ...(takenInput !== null ? { takenInput } : {}),
                  ...(takenFuel !== null ? { takenFuel } : {}),
                  ...(firstErr !== undefined ? { partial: true, reason: firstErr } : {}),
                  furnace: buildFurnaceSnapshot(fwin),
                },
              };
            }

            return {
              ok: true,
              data: {
                action: 'take_output',
                position: jsonPos(pos),
                containerType,
                ...(takenOutput !== null ? { takenOutput } : {}),
                tookCount: takenOutput?.count ?? 0,
                furnace: buildFurnaceSnapshot(fwin),
              },
            };
          }

          // action === 'load':
          // 先完成原料冲突 / 缺少原料 / 非法占位燃料 / 缺少燃料的前置校验，通过后再清理槽位 2/槽位 1
          const buildLoadFailOutput = (): Record<string, Json> => ({
            action: 'load',
            position: jsonPos(pos),
            containerType,
            furnace: buildFurnaceSnapshot(fwin),
          });
          const existingInput = fwin.inputItem?.() ?? fwin.slots?.[0] ?? null;
          const existingInputName = existingInput ? normalizeMcBlockName(existingInput.name) : '';
          const existingInputCount = existingInput?.count ?? 0;

          if (requestedInputName !== null) {
            if (existingInput && existingInputCount > 0 && existingInputName !== requestedInputName) {
              return {
                ok: false,
                outcome: 'failure',
                reason: 'furnace_busy_different_input',
                partialOutput: buildLoadFailOutput(),
              };
            }
            const preInputId = resolveItemIdFromBot(hostBot, requestedInputName);
            const preBagInputCount = countBagItem(
              hostBot,
              fwin,
              ranges.bagStart,
              ranges.bagEnd,
              requestedInputName,
              preInputId,
            );
            if (preBagInputCount <= 0 && existingInputCount <= 0) {
              return {
                ok: false,
                outcome: 'failure',
                reason: 'missing_input_item',
                partialOutput: buildLoadFailOutput(),
              };
            }
          }

          const existingFuel = fwin.fuelItem?.() ?? fwin.slots?.[1] ?? null;
          const existingFuelName = existingFuel ? normalizeMcBlockName(existingFuel.name) : '';
          const existingFuelCount = existingFuel?.count ?? 0;
          const isCurrentlyBurning =
            (typeof fwin.fuel === 'number' && fwin.fuel > 0) ||
            (typeof fwin.fuelSeconds === 'number' && fwin.fuelSeconds > 0);

          if (
            !isCurrentlyBurning &&
            existingFuelCount > 0 &&
            !isValidVanillaFurnaceFuelName(existingFuelName) &&
            existingFuelName !== 'bucket' &&
            !(requestedFuelName !== null && existingFuelName === requestedFuelName)
          ) {
            return {
              ok: false,
              outcome: 'failure',
              reason: 'furnace_fuel_slot_occupied',
              partialOutput: buildLoadFailOutput(),
            };
          }
          if (
            !isCurrentlyBurning &&
            requestedFuelName !== null &&
            existingFuelCount > 0 &&
            existingFuelName !== 'bucket' &&
            existingFuelName !== requestedFuelName
          ) {
            return {
              ok: false,
              outcome: 'failure',
              reason: 'furnace_fuel_slot_occupied',
              partialOutput: buildLoadFailOutput(),
            };
          }

          const fuelSlotWillBeEmpty =
            existingFuelCount === 0 || (existingFuelName === 'bucket' && !isCurrentlyBurning);
          const needFuel =
            requestedFuelName !== null ||
            (autoFuel && fuelSlotWillBeEmpty && !isCurrentlyBurning);

          if (needFuel) {
            const preFuelChoice =
              requestedFuelName !== null
                ? { itemName: requestedFuelName }
                : pickBestSafeFuel(hostBot, fwin);
            if (preFuelChoice === null) {
              if (fuelSlotWillBeEmpty && !isCurrentlyBurning) {
                return {
                  ok: false,
                  outcome: 'failure',
                  reason: 'missing_fuel',
                  partialOutput: buildLoadFailOutput(),
                };
              }
            } else {
              const preFuelId = resolveItemIdFromBot(hostBot, preFuelChoice.itemName);
              const preBagFuelCount = countBagItem(
                hostBot,
                fwin,
                ranges.bagStart,
                ranges.bagEnd,
                preFuelChoice.itemName,
                preFuelId,
              );
              if (
                preBagFuelCount <= 0 &&
                (requestedFuelName !== null || fuelSlotWillBeEmpty) &&
                !isCurrentlyBurning
              ) {
                return {
                  ok: false,
                  outcome: 'failure',
                  reason: 'missing_fuel',
                  partialOutput: buildLoadFailOutput(),
                };
              }
            }
          }

          const existingOutput = fwin.outputItem?.() ?? fwin.slots?.[2] ?? null;
          if (existingOutput && existingOutput.count && existingOutput.count > 0) {
            const existingOutputName = normalizeMcBlockName(existingOutput.name);
            const targetInputForOut = requestedInputName ?? (existingInputCount > 0 ? existingInputName : null);
            const expectedOutName = resolveFurnaceExpectedOutput(targetInputForOut);
            const outStackMax = resolveItemStackSize(
              hostBot,
              fwin,
              existingOutputName,
              typeof existingOutput.type === 'number' ? existingOutput.type : null,
            );
            const outConflictingOrBlocking =
              existingOutput.count >= outStackMax ||
              (expectedOutName !== null && existingOutputName !== expectedOutName);

            if (collectExistingOutputFirst || outConflictingOrBlocking) {
              const outRes = await tryTakeSlot(2, fwin.outputItem?.bind(fwin), fwin.takeOutput?.bind(fwin));
              if (outRes.took !== null) {
                takenOutput = outRes.took;
                publishFurnacePartial();
              }
              const alivePostOut = ctx.checkAlive();
              if (!alivePostOut.ok) {
                const partialOutput = buildPartialFurnaceOutput();
                return {
                  ok: false,
                  outcome: 'interrupted',
                  reason: alivePostOut.reason,
                  ...(partialOutput ? { partialOutput } : {}),
                };
              }
              if (outRes.interruptedReason) {
                const partialOutput = buildPartialFurnaceOutput();
                return {
                  ok: false,
                  outcome: 'interrupted',
                  reason: outRes.interruptedReason,
                  ...(partialOutput ? { partialOutput } : {}),
                };
              }
              if (outRes.errorReason && outConflictingOrBlocking) {
                const reason =
                  outRes.errorReason === 'inventory_full'
                    ? 'inventory_full_output_blocked'
                    : outRes.errorReason;
                return {
                  ok: false,
                  outcome: 'failure',
                  reason,
                  partialOutput: { ...buildLoadFailOutput(), ...(buildPartialFurnaceOutput() ?? {}) },
                };
              }
            }
          }

          if (!isCurrentlyBurning && existingFuelCount > 0 && existingFuelName === 'bucket') {
            const bucketRes = await tryTakeSlot(1, fwin.fuelItem?.bind(fwin), fwin.takeFuel?.bind(fwin));
            if (bucketRes.took !== null) {
              takenFuel = bucketRes.took;
              publishFurnacePartial();
            }
            const alivePostBucket = ctx.checkAlive();
            if (!alivePostBucket.ok || bucketRes.interruptedReason) {
              const partialOutput = buildPartialFurnaceOutput();
              return {
                ok: false,
                outcome: 'interrupted',
                reason: !alivePostBucket.ok ? alivePostBucket.reason : bucketRes.interruptedReason!,
                ...(partialOutput ? { partialOutput } : {}),
              };
            }
            const afterBucketFuel = fwin.fuelItem?.() ?? fwin.slots?.[1] ?? null;
            if (afterBucketFuel && afterBucketFuel.count && afterBucketFuel.count > 0) {
              const partialOutput = buildPartialFurnaceOutput();
              return {
                ok: false,
                outcome: 'failure',
                reason: 'furnace_fuel_slot_occupied',
                ...(partialOutput ? { partialOutput } : {}),
              };
            }
          }

          if (requestedInputName !== null) {
            const aliveIn = ctx.checkAlive();
            if (!aliveIn.ok || guards.isCancelled()) {
              const partialOutput = buildPartialFurnaceOutput();
              return {
                ok: false,
                outcome: 'interrupted',
                reason: !aliveIn.ok ? aliveIn.reason : 'window_aborted',
                ...(partialOutput ? { partialOutput } : {}),
              };
            }
            const inputId = resolveItemIdFromBot(hostBot, requestedInputName);
            const bagInputCount = countBagItem(
              hostBot,
              fwin,
              ranges.bagStart,
              ranges.bagEnd,
              requestedInputName,
              inputId,
            );
            const inputStackMax = resolveItemStackSize(hostBot, fwin, requestedInputName, inputId);
            if (bagInputCount <= 0 && existingInputCount <= 0) {
              const partialOutput = buildPartialFurnaceOutput();
              return {
                ok: false,
                outcome: 'failure',
                reason: 'missing_input_item',
                ...(partialOutput ? { partialOutput } : {}),
              };
            }
            if (bagInputCount > 0 && existingInputCount < inputStackMax) {
              if (inputId === null || typeof fwin.putInput !== 'function') {
                const partialOutput = buildPartialFurnaceOutput();
                return {
                  ok: false,
                  outcome: 'failure',
                  reason: 'furnace_put_input_unavailable',
                  ...(partialOutput ? { partialOutput } : {}),
                };
              }
              const wantLoad =
                parsedInputCount.count !== null
                  ? Math.max(0, Math.min(parsedInputCount.count, bagInputCount, inputStackMax - existingInputCount))
                  : Math.min(bagInputCount, inputStackMax - existingInputCount);
              if (wantLoad > 0) {
                try {
                  await Promise.race([
                    trackUnderlying(fwin.putInput(inputId, null, wantLoad)),
                    guards.abortPromise,
                  ]);
                } catch (err) {
                  const aliveErr = ctx.checkAlive();
                  if (!aliveErr.ok || guards.isCancelled()) {
                    const partialOutput = buildPartialFurnaceOutput();
                    return {
                      ok: false,
                      outcome: 'interrupted',
                      reason: !aliveErr.ok ? aliveErr.reason : 'window_aborted',
                      ...(partialOutput ? { partialOutput } : {}),
                    };
                  }
                  await recoverCursorInsideWindow(
                    hostBot,
                    fwin,
                    ranges.bagStart,
                    ranges.bagEnd,
                    trackUnderlying,
                    guards,
                    ctx,
                  );
                  const alivePostCursor = ctx.checkAlive();
                  if (!alivePostCursor.ok || guards.isCancelled()) {
                    const partialOutput = buildPartialFurnaceOutput();
                    return {
                      ok: false,
                      outcome: 'interrupted',
                      reason: !alivePostCursor.ok ? alivePostCursor.reason : 'window_aborted',
                      ...(partialOutput ? { partialOutput } : {}),
                    };
                  }
                  const errMsg = (err instanceof Error ? err.message : String(err)).toLowerCase();
                  const reason = errMsg.includes('full') ? 'furnace_input_slot_full' : 'furnace_put_input_failed';
                  const partialOutput = buildPartialFurnaceOutput();
                  return {
                    ok: false,
                    outcome: 'failure',
                    reason,
                    ...(partialOutput ? { partialOutput } : {}),
                  };
                }
                const alivePostIn = ctx.checkAlive();
                if (!alivePostIn.ok || guards.isCancelled()) {
                  const afterInPartial = fwin.inputItem?.() ?? fwin.slots?.[0] ?? null;
                  const bagAfterInPartial = countBagItem(
                    hostBot,
                    fwin,
                    ranges.bagStart,
                    ranges.bagEnd,
                    requestedInputName,
                    inputId,
                  );
                  const movedInPartial = Math.max(
                    (afterInPartial?.count ?? 0) - existingInputCount,
                    bagInputCount - bagAfterInPartial,
                    0,
                  );
                  if (movedInPartial > 0) {
                    loadedInput = { itemName: requestedInputName, count: movedInPartial };
                    publishFurnacePartial();
                  }
                  const partialOutput = buildPartialFurnaceOutput();
                  return {
                    ok: false,
                    outcome: 'interrupted',
                    reason: !alivePostIn.ok ? alivePostIn.reason : 'window_aborted',
                    ...(partialOutput ? { partialOutput } : {}),
                  };
                }
                const afterInSlot = fwin.inputItem?.() ?? fwin.slots?.[0] ?? null;
                const bagAfterIn = countBagItem(
                  hostBot,
                  fwin,
                  ranges.bagStart,
                  ranges.bagEnd,
                  requestedInputName,
                  inputId,
                );
                const movedIn = Math.max(
                  (afterInSlot?.count ?? 0) - existingInputCount,
                  bagInputCount - bagAfterIn,
                  0,
                );
                if (movedIn > 0) {
                  loadedInput = { itemName: requestedInputName, count: movedIn };
                  publishFurnacePartial();
                }
              }
            }
          }

          const curFuelSlot = fwin.fuelItem?.() ?? fwin.slots?.[1] ?? null;
          const curFuelName = curFuelSlot ? normalizeMcBlockName(curFuelSlot.name) : '';
          const curFuelCount = curFuelSlot?.count ?? 0;
          const burningNow =
            (typeof fwin.fuel === 'number' && fwin.fuel > 0) ||
            (typeof fwin.fuelSeconds === 'number' && fwin.fuelSeconds > 0);
          const needFuelNow =
            requestedFuelName !== null ||
            (autoFuel && curFuelCount === 0 && !burningNow);

          if (needFuelNow) {
            const aliveFuel = ctx.checkAlive();
            if (!aliveFuel.ok || guards.isCancelled()) {
              const partialOutput = buildPartialFurnaceOutput();
              return {
                ok: false,
                outcome: 'interrupted',
                reason: !aliveFuel.ok ? aliveFuel.reason : 'window_aborted',
                ...(partialOutput ? { partialOutput } : {}),
              };
            }
            const fuelChoice =
              requestedFuelName !== null
                ? { itemName: requestedFuelName }
                : pickBestSafeFuel(hostBot, fwin);

            if (fuelChoice === null) {
              if (curFuelCount === 0 && !burningNow) {
                const partialOutput = buildPartialFurnaceOutput();
                return {
                  ok: false,
                  outcome: 'failure',
                  reason: 'missing_fuel',
                  ...(partialOutput ? { partialOutput } : {}),
                };
              }
            } else {
              const fuelId = resolveItemIdFromBot(hostBot, fuelChoice.itemName);
              const bagFuelCount = countBagItem(
                hostBot,
                fwin,
                ranges.bagStart,
                ranges.bagEnd,
                fuelChoice.itemName,
                fuelId,
              );
              const fuelStackMax = resolveItemStackSize(hostBot, fwin, fuelChoice.itemName, fuelId);
              if (bagFuelCount <= 0) {
                if (requestedFuelName !== null && curFuelCount === 0 && !burningNow) {
                  const partialOutput = buildPartialFurnaceOutput();
                  return {
                    ok: false,
                    outcome: 'failure',
                    reason: 'missing_fuel',
                    ...(partialOutput ? { partialOutput } : {}),
                  };
                }
              } else if (curFuelCount === 0 || curFuelName === fuelChoice.itemName) {
                if (fuelId === null || typeof fwin.putFuel !== 'function') {
                  const partialOutput = buildPartialFurnaceOutput();
                  return {
                    ok: false,
                    outcome: 'failure',
                    reason: 'furnace_put_fuel_unavailable',
                    ...(partialOutput ? { partialOutput } : {}),
                  };
                }
                const inputTotal = (fwin.inputItem?.() ?? fwin.slots?.[0] ?? null)?.count ?? 1;
                const burnUnits = getFurnaceFuelBurnUnits(fuelChoice.itemName);
                const defaultFuelNeed = Math.max(1, Math.ceil(inputTotal / burnUnits));
                const wantFuel = Math.max(
                  0,
                  Math.min(
                    parsedFuelCount.count ?? defaultFuelNeed,
                    bagFuelCount,
                    fuelStackMax - curFuelCount,
                  ),
                );
                if (wantFuel > 0) {
                  try {
                    await Promise.race([
                      trackUnderlying(fwin.putFuel(fuelId, null, wantFuel)),
                      guards.abortPromise,
                    ]);
                  } catch (err) {
                    const aliveErr = ctx.checkAlive();
                    if (!aliveErr.ok || guards.isCancelled()) {
                      const partialOutput = buildPartialFurnaceOutput();
                      return {
                        ok: false,
                        outcome: 'interrupted',
                        reason: !aliveErr.ok ? aliveErr.reason : 'window_aborted',
                        ...(partialOutput ? { partialOutput } : {}),
                      };
                    }
                    await recoverCursorInsideWindow(
                      hostBot,
                      fwin,
                      ranges.bagStart,
                      ranges.bagEnd,
                      trackUnderlying,
                      guards,
                      ctx,
                    );
                    const alivePostCursor = ctx.checkAlive();
                    if (!alivePostCursor.ok || guards.isCancelled()) {
                      const partialOutput = buildPartialFurnaceOutput();
                      return {
                        ok: false,
                        outcome: 'interrupted',
                        reason: !alivePostCursor.ok ? alivePostCursor.reason : 'window_aborted',
                        ...(partialOutput ? { partialOutput } : {}),
                      };
                    }
                    const errMsg = (err instanceof Error ? err.message : String(err)).toLowerCase();
                    const reason = errMsg.includes('full') ? 'furnace_fuel_slot_occupied' : 'furnace_put_fuel_failed';
                    const partialOutput = buildPartialFurnaceOutput();
                    return {
                      ok: false,
                      outcome: 'failure',
                      reason,
                      ...(partialOutput ? { partialOutput } : {}),
                    };
                  }
                  const alivePostFuel = ctx.checkAlive();
                  if (!alivePostFuel.ok || guards.isCancelled()) {
                    const afterFuelPartial = fwin.fuelItem?.() ?? fwin.slots?.[1] ?? null;
                    const bagAfterFuelPartial = countBagItem(
                      hostBot,
                      fwin,
                      ranges.bagStart,
                      ranges.bagEnd,
                      fuelChoice.itemName,
                      fuelId,
                    );
                    const movedFuelPartial = Math.max(
                      (afterFuelPartial?.count ?? 0) - curFuelCount,
                      bagFuelCount - bagAfterFuelPartial,
                      0,
                    );
                    if (movedFuelPartial > 0) {
                      loadedFuel = { itemName: fuelChoice.itemName, count: movedFuelPartial };
                      publishFurnacePartial();
                    }
                    const partialOutput = buildPartialFurnaceOutput();
                    return {
                      ok: false,
                      outcome: 'interrupted',
                      reason: !alivePostFuel.ok ? alivePostFuel.reason : 'window_aborted',
                      ...(partialOutput ? { partialOutput } : {}),
                    };
                  }
                  const afterFuelSlot = fwin.fuelItem?.() ?? fwin.slots?.[1] ?? null;
                  const bagAfterFuel = countBagItem(
                    hostBot,
                    fwin,
                    ranges.bagStart,
                    ranges.bagEnd,
                    fuelChoice.itemName,
                    fuelId,
                  );
                  const movedFuel = Math.max(
                    (afterFuelSlot?.count ?? 0) - curFuelCount,
                    bagFuelCount - bagAfterFuel,
                    0,
                  );
                  if (movedFuel > 0) {
                    loadedFuel = { itemName: fuelChoice.itemName, count: movedFuel };
                    publishFurnacePartial();
                  }
                }
              }
            }
          }

          if (
            loadedInput === null &&
            loadedFuel === null &&
            takenOutput === null &&
            takenFuel === null &&
            existingInput === null
          ) {
            return { ok: false, outcome: 'failure', reason: 'nothing_loaded' };
          }

          return {
            ok: true,
            data: {
              action: 'load',
              position: jsonPos(pos),
              containerType,
              ...(loadedInput !== null ? { loadedInput } : {}),
              ...(loadedFuel !== null ? { loadedFuel } : {}),
              ...(takenOutput !== null ? { takenOutput } : {}),
              ...(takenFuel !== null ? { takenFuel } : {}),
              furnace: buildFurnaceSnapshot(fwin),
            },
          };
        } finally {
          if (!guards.isCancelled()) {
            await safeCloseWindowQuietly(hostBot, fwin);
          }
        }
      },
    );
  };
}

export function inspectChest(
  bot: McBotLike,
  hooks?: ContainerHooks,
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  const fn = useChestContainer(bot, hooks);
  return (input, ctx) => {
    const obj = input !== null && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, Json>) : {};
    return fn({ ...obj, action: 'inspect' }, ctx);
  };
}

export function depositToChest(
  bot: McBotLike,
  hooks?: ContainerHooks,
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  const fn = useChestContainer(bot, hooks);
  return (input, ctx) => {
    const obj = input !== null && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, Json>) : {};
    return fn({ ...obj, action: 'deposit' }, ctx);
  };
}

export function withdrawFromChest(
  bot: McBotLike,
  hooks?: ContainerHooks,
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  const fn = useChestContainer(bot, hooks);
  return (input, ctx) => {
    const obj = input !== null && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, Json>) : {};
    return fn({ ...obj, action: 'withdraw' }, ctx);
  };
}

export function inspectFurnace(
  bot: McBotLike,
  hooks?: ContainerHooks,
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  const fn = useFurnace(bot, hooks);
  return (input, ctx) => {
    const obj = input !== null && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, Json>) : {};
    return fn({ ...obj, action: 'inspect' }, ctx);
  };
}

export function loadFurnace(
  bot: McBotLike,
  hooks?: ContainerHooks,
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  const fn = useFurnace(bot, hooks);
  return (input, ctx) => {
    const obj = input !== null && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, Json>) : {};
    return fn({ ...obj, action: 'load' }, ctx);
  };
}

export function takeFurnaceOutput(
  bot: McBotLike,
  hooks?: ContainerHooks,
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  const fn = useFurnace(bot, hooks);
  return (input, ctx) => {
    const obj = input !== null && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, Json>) : {};
    return fn({ ...obj, action: 'take_output' }, ctx);
  };
}
