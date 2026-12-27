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

import { formatMcReadableName, resolveMcReadableItemId } from '../perception/narrative.js';
import { appendIgnoreDangerHint, normalizeMcBlockName } from '../runtime/supervisor.js';
import {
  hasSyncWindowSupport,
  runWithWindowSlotSyncWatchdog,
  safeCloseWindowQuietly,
  syncWindowBounded,
  withBotWindowMutex,
} from './craft.js';
import { resolveKnownItemStackSize } from './tool-strategy.js';
import { hasItemCustomName, readItemCustomName } from './interaction.js';
import type { Json, PrimitiveContext, PrimitiveResult } from './types.js';
import {
  failure,
  interrupted,
  invalidated,
  success,
} from './types.js';
import {
  countMainInventoryEmptySlots,
  faceBlock,
  findWornEquipmentSlot,
  parseBlockPos,
  toVec3,
  type BlockPos,
  type McBlockView,
  type McBotLike,
  type McContainerWindowLike,
  type McFurnaceWindowLike,
  type McInventoryItemView,
  type McWindowLike,
  type WornEquipmentDestination,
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

export const ANVIL_BLOCKS: ReadonlySet<string> = new Set([
  'anvil',
  'chipped_anvil',
  'damaged_anvil',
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

export function isAnvilBlockName(rawName: string | null | undefined): boolean {
  if (typeof rawName !== 'string') return false;
  return ANVIL_BLOCKS.has(normalizeMcBlockName(rawName));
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

function normalizeContainerItemName(rawName: string): string {
  const resolved = resolveMcReadableItemId(rawName);
  if (resolved !== null && resolved !== '') return resolved;
  return normalizeMcBlockName(rawName);
}

function resolveItemIdFromBot(bot: McBotLike, rawName: string): number | null {
  const name = normalizeContainerItemName(rawName);
  if (name === '') return null;
  const reg = bot.registry?.itemsByName?.[name];
  if (reg && typeof reg.id === 'number') return reg.id;
  const rawTrimmed = rawName.trim();
  for (const item of bot.inventory?.items() ?? []) {
    if (
      typeof item.type === 'number' &&
      (normalizeMcBlockName(item.name) === name ||
        (rawTrimmed !== '' && formatMcReadableName(item.name, 'item') === rawTrimmed))
    ) {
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

function isPlainStackableContainerItem(it: McInventoryItemView): boolean {
  const rawObj = it as unknown as Record<string, unknown>;
  const comp = rawObj['components'];
  const nbt = rawObj['nbt'];
  const ench = rawObj['enchants'];
  const hasComp =
    (Array.isArray(comp) && comp.length > 0) ||
    (comp !== null && comp !== undefined && typeof comp === 'object' && !Array.isArray(comp) && Object.keys(comp).length > 0);
  if (hasComp) return false;
  if (nbt !== null && nbt !== undefined) return false;
  if (Array.isArray(ench) && ench.length > 0) return false;
  return true;
}

function summarizeContainerSlots(win: McWindowLike, containerEnd: number, hostBot?: McBotLike): {
  readonly items: readonly ContainerSlotSummary[];
  readonly emptySlots: number;
  readonly totalSlots: number;
  readonly partialRooms: Readonly<Record<string, number>>;
} {
  const counts = new Map<string, number>();
  const order: string[] = [];
  const partialRooms: Record<string, number> = {};
  const slots = Array.isArray(win.slots) ? win.slots : null;
  const totalSlots = slots !== null ? Math.min(containerEnd, slots.length) : containerEnd;
  let emptySlots = 0;
  const botRef = hostBot ?? ({} as McBotLike);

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
      if (isPlainStackableContainerItem(it)) {
        const maxStack = resolveItemStackSize(
          botRef,
          win,
          name,
          typeof it.type === 'number' ? it.type : null,
        );
        if (maxStack > 1 && it.count < maxStack) {
          partialRooms[name] = (partialRooms[name] ?? 0) + (maxStack - it.count);
        }
      }
    }
  } else {
    const items = readContainerSlotItems(win, containerEnd);
    for (const it of items) {
      const name = normalizeMcBlockName(it.name) || `item#${it.type ?? '?'}`;
      if (!counts.has(name)) order.push(name);
      counts.set(name, (counts.get(name) ?? 0) + (it.count ?? 0));
      if (isPlainStackableContainerItem(it) && (it.count ?? 0) > 0) {
        const maxStack = resolveItemStackSize(
          botRef,
          win,
          name,
          typeof it.type === 'number' ? it.type : null,
        );
        if (maxStack > 1 && (it.count ?? 0) < maxStack) {
          partialRooms[name] = (partialRooms[name] ?? 0) + (maxStack - (it.count ?? 0));
        }
      }
    }
    emptySlots = Math.max(0, totalSlots - items.length);
  }

  return {
    items: order.map((itemName) => ({ itemName, count: counts.get(itemName) ?? 0 })),
    emptySlots,
    totalSlots,
    partialRooms,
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
  const norm = normalizeContainerItemName(itemName);
  const rawTrimmed = itemName.trim();
  for (const it of readContainerSlotItems(win, containerEnd)) {
    if (
      typeof it.type === 'number' &&
      (normalizeMcBlockName(it.name) === norm ||
        (rawTrimmed !== '' && formatMcReadableName(it.name, 'item') === rawTrimmed))
    ) {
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
      const itemName = normalizeContainerItemName(rawName);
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
  const itemName = normalizeContainerItemName(rawSingle);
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

function isFurnaceBlockLit(block: McBlockView | null | undefined): boolean {
  if (block === null || block === undefined || typeof block !== 'object') return false;
  const props = block.getProperties?.();
  if (props !== null && props !== undefined && typeof props === 'object') {
    const litProp = props['lit'];
    if (litProp === true || litProp === 'true') return true;
  }
  return Reflect.get(block as object, 'lit') === true;
}

function isFurnaceBurning(win: McFurnaceWindowLike, block?: McBlockView | null): boolean {
  const fuelRatio = typeof win.fuel === 'number' && Number.isFinite(win.fuel) ? win.fuel : null;
  const fuelSeconds =
    typeof win.fuelSeconds === 'number' && Number.isFinite(win.fuelSeconds) ? win.fuelSeconds : null;
  return (
    (fuelRatio !== null && fuelRatio > 0) ||
    (fuelSeconds !== null && fuelSeconds > 0) ||
    isFurnaceBlockLit(block)
  );
}

function buildFurnaceSnapshot(
  win: McFurnaceWindowLike,
  block?: McBlockView | null,
): Record<string, Json> {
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
    burning: isFurnaceBurning(win, block),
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
  invalidBlockReason: 'not_a_container' | 'not_a_furnace' | 'not_an_anvil',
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
      rawAction === 'inspect' || rawAction === 'deposit' || rawAction === 'withdraw' || rawAction === 'sort'
        ? rawAction
        : rawAction === 'store'
          ? 'deposit'
          : rawAction === 'fetch'
            ? 'withdraw'
            : rawAction === 'organize'
              ? 'sort'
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
    if (action !== 'inspect' && action !== 'sort') {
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
            const summary = summarizeContainerSlots(win, ranges.containerEnd, hostBot);
            const snapshot = toJsonRecord(summary.items);
            return {
              ok: true,
              data: {
                action: 'inspect',
                position: jsonPos(pos),
                containerType,
                slotsTotal: summary.totalSlots,
                emptySlots: summary.emptySlots,
                partialRooms: { ...summary.partialRooms },
                items: snapshot,
                remainingInContainer: snapshot,
              },
            };
          }

          if (action === 'sort') {
            if (typeof hostBot.clickWindow !== 'function') {
              return {
                ok: false,
                outcome: 'failure',
                reason: 'click_window_unavailable',
                partialOutput: { position: jsonPos(pos), containerType },
              };
            }
            const sortRes = await sortOpenContainerSlots(
              hostBot,
              win,
              ranges.containerEnd,
              trackUnderlying,
              guards,
              ctx,
            );
            const postSummary = summarizeContainerSlots(win, ranges.containerEnd, hostBot);
            const snapshot = toJsonRecord(postSummary.items);
            if (!sortRes.ok) {
              return {
                ok: false,
                outcome: sortRes.outcome,
                reason: sortRes.reason,
                partialOutput: {
                  action: 'sort',
                  position: jsonPos(pos),
                  containerType,
                  stacksMerged: sortRes.stacksMerged,
                  swapsPerformed: sortRes.swapsPerformed,
                  clicksPerformed: sortRes.clicksPerformed,
                  slotsTotal: postSummary.totalSlots,
                  emptySlots: postSummary.emptySlots,
                  partialRooms: { ...postSummary.partialRooms },
                  items: snapshot,
                  remainingInContainer: snapshot,
                },
              };
            }
            return {
              ok: true,
              data: {
                action: 'sort',
                position: jsonPos(pos),
                containerType,
                stacksMerged: sortRes.stacksMerged,
                swapsPerformed: sortRes.swapsPerformed,
                clicksPerformed: sortRes.clicksPerformed,
                slotsTotal: postSummary.totalSlots,
                emptySlots: postSummary.emptySlots,
                partialRooms: { ...postSummary.partialRooms },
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
          const postSummary = summarizeContainerSlots(win, ranges.containerEnd, hostBot);
          const postSnapshot = toJsonRecord(postSummary.items);
          if (totalCount <= 0) {
            const failReason =
              primaryFailureReason ?? (action === 'deposit' ? 'deposit_failed' : 'withdraw_failed');
            let failDetail: string | undefined;
            if (action === 'withdraw' && (failReason === 'item_not_in_chest' || failReason === 'unknown_item')) {
              const wantedLabels = transferSpecs
                .slice(0, 3)
                .map((s) => formatMcReadableName(s.itemName, 'item'))
                .join('、');
              const existingSummary = postSummary.items
                .slice(0, 6)
                .map((it) => `${formatMcReadableName(it.itemName, 'item')}×${String(it.count)}`)
                .join('、');
              failDetail =
                failReason === 'unknown_item'
                  ? `未识别物品「${wantedLabels}」；当前箱内存放：${existingSummary || '空箱'}`
                  : `箱子已打开，但里面没有「${wantedLabels}」（当前箱内存放：${existingSummary || '空箱'}）`;
            }
            return {
              ok: false,
              outcome: 'failure',
              reason: failReason,
              partialOutput: {
                action,
                position: jsonPos(pos),
                containerType,
                slotsTotal: postSummary.totalSlots,
                emptySlots: postSummary.emptySlots,
                partialRooms: { ...postSummary.partialRooms },
                items: postSnapshot,
                remainingInContainer: postSnapshot,
                ...(failDetail !== undefined ? { detail: failDetail } : {}),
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
              partialRooms: { ...postSummary.partialRooms },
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
 *   - `'take_fuel'`: 仅取走燃料槽剩余燃料；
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
      rawAction === 'take_fuel' ||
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
        ? normalizeContainerItemName(rawInputItem)
        : null;

    const rawFuelItem = p['fuelItem'];
    if (rawFuelItem !== undefined && rawFuelItem !== null && typeof rawFuelItem !== 'string') {
      return failure('invalid_item', { position: jsonPos(pos), containerType });
    }
    const requestedFuelName =
      typeof rawFuelItem === 'string' && rawFuelItem.trim() !== ''
        ? normalizeContainerItemName(rawFuelItem)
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
          const readLiveFurnaceBlock = (): McBlockView | null =>
            hostBot.blockAt(toVec3(hostBot, pos)) ?? rawBlock;

          if (action === 'inspect') {
            return {
              ok: true,
              data: {
                action: 'inspect',
                position: jsonPos(pos),
                containerType,
                furnace: buildFurnaceSnapshot(fwin, readLiveFurnaceBlock()),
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
              furnace: buildFurnaceSnapshot(fwin, readLiveFurnaceBlock()),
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

          if (action === 'take_fuel') {
            const fuelRes = await tryTakeSlot(1, fwin.fuelItem?.bind(fwin), fwin.takeFuel?.bind(fwin));
            if (fuelRes.took !== null) {
              takenFuel = fuelRes.took;
              publishFurnacePartial();
            }
            const alivePostFuel = ctx.checkAlive();
            if (!alivePostFuel.ok) {
              const partialOutput = buildPartialFurnaceOutput();
              return {
                ok: false,
                outcome: 'interrupted',
                reason: alivePostFuel.reason,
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
            if (fuelRes.errorReason) {
              return { ok: false, outcome: 'failure', reason: fuelRes.errorReason };
            }
            return {
              ok: true,
              data: {
                action: 'take_fuel',
                position: jsonPos(pos),
                containerType,
                ...(takenFuel !== null ? { takenFuel } : {}),
                tookCount: takenFuel?.count ?? 0,
                furnace: buildFurnaceSnapshot(fwin, readLiveFurnaceBlock()),
              },
            };
          }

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
                  furnace: buildFurnaceSnapshot(fwin, readLiveFurnaceBlock()),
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
                furnace: buildFurnaceSnapshot(fwin, readLiveFurnaceBlock()),
              },
            };
          }

          // action === 'load':
          // 先完成原料冲突 / 缺少原料 / 非法占位燃料 / 缺少燃料的前置校验，通过后再清理槽位 2/槽位 1
          const buildLoadFailOutput = (): Record<string, Json> => ({
            action: 'load',
            position: jsonPos(pos),
            containerType,
            furnace: buildFurnaceSnapshot(fwin, readLiveFurnaceBlock()),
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
          const isCurrentlyBurning = isFurnaceBurning(fwin, readLiveFurnaceBlock());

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
              const furnaceAlreadyHasUsableFuel =
                !fuelSlotWillBeEmpty &&
                existingFuelCount > 0 &&
                (requestedFuelName === null
                  ? isValidVanillaFurnaceFuelName(existingFuelName)
                  : existingFuelName === requestedFuelName);
              if (
                preBagFuelCount <= 0 &&
                !furnaceAlreadyHasUsableFuel &&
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
          const burningNow = isFurnaceBurning(fwin, readLiveFurnaceBlock());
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

          if (
            loadedFuel !== null &&
            !isFurnaceBurning(fwin, readLiveFurnaceBlock()) &&
            (fwin.inputItem?.() ?? fwin.slots?.[0] ?? null) !== null
          ) {
            const igniteDeadline = Date.now() + 120;
            while (Date.now() < igniteDeadline) {
              if (!ctx.checkAlive().ok || guards.isCancelled()) break;
              if (isFurnaceBurning(fwin, readLiveFurnaceBlock())) break;
              await Promise.race([
                new Promise<void>((resolve) => {
                  setTimeout(resolve, 40);
                }),
                guards.abortPromise.catch(() => {}),
              ]);
            }
            const alivePostIgnite = ctx.checkAlive();
            if (!alivePostIgnite.ok || guards.isCancelled()) {
              const partialOutput = buildPartialFurnaceOutput();
              return {
                ok: false,
                outcome: 'interrupted',
                reason: !alivePostIgnite.ok ? alivePostIgnite.reason : 'window_aborted',
                ...(partialOutput ? { partialOutput } : {}),
              };
            }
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
              furnace: buildFurnaceSnapshot(fwin, readLiveFurnaceBlock()),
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

export type StorageItemCategory =
  | 'gear'
  | 'food'
  | 'ores'
  | 'wood'
  | 'stone'
  | 'misc';

const STORAGE_CATEGORY_RANK: Readonly<Record<StorageItemCategory, number>> = {
  gear: 0,
  food: 1,
  ores: 2,
  wood: 3,
  stone: 4,
  misc: 5,
};

const STORAGE_FOOD_EXACT = new Set([
  'bread',
  'apple',
  'golden_apple',
  'enchanted_golden_apple',
  'carrot',
  'golden_carrot',
  'potato',
  'baked_potato',
  'poisonous_potato',
  'beetroot',
  'beetroot_soup',
  'mushroom_stew',
  'rabbit_stew',
  'suspicious_stew',
  'melon_slice',
  'sweet_berries',
  'glow_berries',
  'pumpkin_pie',
  'cookie',
  'cake',
  'honey_bottle',
  'dried_kelp',
  'wheat',
  'wheat_seeds',
  'pumpkin_seeds',
  'melon_seeds',
  'beetroot_seeds',
  'torchflower_seeds',
  'pitcher_pod',
  'sugar',
  'sugar_cane',
  'egg',
  'bone_meal',
  'milk_bucket',
  'beef',
  'porkchop',
  'mutton',
  'chicken',
  'rabbit',
  'cod',
  'salmon',
  'tropical_fish',
  'pufferfish',
  'rotten_flesh',
]);

const STORAGE_GEAR_EXACT = new Set([
  'bow',
  'crossbow',
  'shield',
  'trident',
  'mace',
  'elytra',
  'totem_of_undying',
  'fishing_rod',
  'shears',
  'flint_and_steel',
  'brush',
  'spyglass',
  'compass',
  'recovery_compass',
  'clock',
  'lead',
  'arrow',
  'spectral_arrow',
  'tipped_arrow',
]);

const STORAGE_ORES_EXACT = new Set([
  'coal',
  'charcoal',
  'diamond',
  'emerald',
  'lapis_lazuli',
  'redstone',
  'quartz',
  'amethyst_shard',
  'prismarine_shard',
  'prismarine_crystals',
  'glowstone_dust',
  'blaze_rod',
  'blaze_powder',
  'ender_pearl',
  'ender_eye',
  'ghast_tear',
  'slime_ball',
  'magma_cream',
  'gunpowder',
  'string',
  'leather',
  'rabbit_hide',
  'feather',
  'bone',
  'ink_sac',
  'glow_ink_sac',
  'clay_ball',
  'brick',
  'nether_brick',
  'flint',
  'paper',
  'book',
  'enchanted_book',
  'name_tag',
  'saddle',
  'torch',
  'soul_torch',
  'lantern',
  'soul_lantern',
  'bucket',
  'water_bucket',
  'lava_bucket',
  'powder_snow_bucket',
]);

const STORAGE_STONE_EXACT = new Set([
  'cobblestone',
  'mossy_cobblestone',
  'cobbled_deepslate',
  'stone',
  'smooth_stone',
  'stone_bricks',
  'mossy_stone_bricks',
  'cracked_stone_bricks',
  'chiseled_stone_bricks',
  'deepslate',
  'deepslate_bricks',
  'deepslate_tiles',
  'andesite',
  'diorite',
  'granite',
  'tuff',
  'calcite',
  'dripstone_block',
  'bricks',
  'mud_bricks',
  'nether_bricks',
  'sandstone',
  'red_sandstone',
  'basalt',
  'blackstone',
  'netherrack',
  'obsidian',
  'crying_obsidian',
  'dirt',
  'coarse_dirt',
  'rooted_dirt',
  'grass_block',
  'mud',
  'packed_mud',
  'clay',
  'sand',
  'red_sand',
  'gravel',
  'glass',
  'glass_pane',
  'furnace',
  'blast_furnace',
  'smoker',
]);

/** 按 Minecraft 常见仓库分区对物品进行确定性分类（供箱子排序与跨箱归类共用）。 */
export function classifyStorageItemCategory(rawName: string | null | undefined): StorageItemCategory {
  const n = normalizeMcBlockName(rawName);
  if (n === '') return 'misc';
  if (
    STORAGE_GEAR_EXACT.has(n) ||
    n.endsWith('_sword') ||
    n.endsWith('_pickaxe') ||
    n.endsWith('_axe') ||
    n.endsWith('_shovel') ||
    n.endsWith('_hoe') ||
    n.endsWith('_helmet') ||
    n.endsWith('_chestplate') ||
    n.endsWith('_leggings') ||
    n.endsWith('_boots') ||
    n.endsWith('_horse_armor')
  ) {
    return 'gear';
  }
  if (STORAGE_FOOD_EXACT.has(n) || n.startsWith('cooked_') || n.endsWith('_seeds')) {
    return 'food';
  }
  if (
    STORAGE_ORES_EXACT.has(n) ||
    n.startsWith('raw_') ||
    n.endsWith('_ore') ||
    n.endsWith('_ingot') ||
    n.endsWith('_nugget') ||
    n.endsWith('_shard') ||
    n === 'iron_block' ||
    n === 'gold_block' ||
    n === 'diamond_block' ||
    n === 'emerald_block' ||
    n === 'coal_block' ||
    n === 'copper_block' ||
    n === 'redstone_block' ||
    n === 'lapis_block' ||
    n === 'netherite_scrap' ||
    n === 'netherite_block'
  ) {
    return 'ores';
  }
  if (
    n === 'stick' ||
    n === 'bamboo' ||
    n === 'ladder' ||
    n === 'crafting_table' ||
    n === 'chest' ||
    n === 'trapped_chest' ||
    n === 'barrel' ||
    n === 'bookshelf' ||
    n === 'scaffolding' ||
    n.endsWith('_log') ||
    n.endsWith('_wood') ||
    n.endsWith('_stem') ||
    n.endsWith('_hyphae') ||
    n.endsWith('_planks') ||
    n.endsWith('_stairs') ||
    n.endsWith('_slab') ||
    n.endsWith('_fence') ||
    n.endsWith('_fence_gate') ||
    n.endsWith('_door') ||
    n.endsWith('_trapdoor') ||
    n.endsWith('_sign') ||
    n.endsWith('_boat') ||
    n.endsWith('_raft') ||
    n.endsWith('_bed')
  ) {
    return 'wood';
  }
  if (
    STORAGE_STONE_EXACT.has(n) ||
    n.endsWith('_terracotta') ||
    n.endsWith('_concrete') ||
    n.endsWith('_concrete_powder') ||
    n.endsWith('_stained_glass') ||
    n.endsWith('_stained_glass_pane') ||
    n.endsWith('_wall')
  ) {
    return 'stone';
  }
  return 'misc';
}

function buildSortStackKey(item: McInventoryItemView, fallbackSlot: number): string {
  const name = normalizeMcBlockName(item.name);
  const typePart = typeof item.type === 'number' ? String(item.type) : name;
  const metaPart = typeof item.metadata === 'number' ? String(item.metadata) : '0';
  const rawObj = item as unknown as Record<string, unknown>;
  const comp = rawObj['components'];
  const nbt = rawObj['nbt'];
  const ench = rawObj['enchants'];
  const hasExtra =
    (Array.isArray(comp) && comp.length > 0) ||
    (comp !== null && comp !== undefined && typeof comp === 'object' && !Array.isArray(comp) && Object.keys(comp).length > 0) ||
    (nbt !== null && nbt !== undefined) ||
    (Array.isArray(ench) && ench.length > 0);
  if (!hasExtra) {
    return `${typePart}|${metaPart}|plain`;
  }
  try {
    return `${typePart}|${metaPart}|${JSON.stringify({ comp: comp ?? null, nbt: nbt ?? null, ench: ench ?? null })}`;
  } catch {
    return `${typePart}|${metaPart}|unique:${fallbackSlot}`;
  }
}

function readSortMaxStackSize(item: McInventoryItemView, hostBot: McBotLike): number {
  const rawObj = item as unknown as Record<string, unknown>;
  const direct = rawObj['stackSize'];
  if (typeof direct === 'number' && Number.isFinite(direct) && direct >= 1) {
    return Math.floor(direct);
  }
  const n = normalizeMcBlockName(item.name);
  const regEntry = hostBot.registry?.itemsByName?.[n] as { readonly stackSize?: number } | undefined;
  if (typeof regEntry?.stackSize === 'number' && Number.isFinite(regEntry.stackSize) && regEntry.stackSize >= 1) {
    return Math.floor(regEntry.stackSize);
  }
  return resolveKnownItemStackSize(n) ?? 64;
}

function readCursorSlotItem(win: McWindowLike, hostBot: McBotLike): McInventoryItemView | null {
  const c = win.selectedItem ?? hostBot.inventory?.selectedItem ?? null;
  if (c === null || c === undefined || typeof c.count !== 'number' || c.count <= 0) return null;
  return c;
}

function itemSlotCount(item: McInventoryItemView | null | undefined): number {
  return item && typeof item.count === 'number' && Number.isFinite(item.count) && item.count > 0
    ? Math.floor(item.count)
    : 0;
}

async function sortOpenContainerSlots(
  hostBot: McBotLike,
  win: McWindowLike,
  containerEnd: number,
  trackUnderlying: <R>(rawPromise: Promise<R>) => Promise<R>,
  guards: { readonly isCancelled: () => boolean; readonly abortPromise: Promise<never> },
  ctx: PrimitiveContext,
): Promise<
  | { readonly ok: true; readonly stacksMerged: number; readonly swapsPerformed: number; readonly clicksPerformed: number }
  | { readonly ok: false; readonly outcome: 'interrupted' | 'failure'; readonly reason: string; readonly stacksMerged: number; readonly swapsPerformed: number; readonly clicksPerformed: number }
> {
  const slots = Array.isArray(win.slots) ? win.slots : null;
  if (slots === null || containerEnd <= 0) {
    return { ok: true, stacksMerged: 0, swapsPerformed: 0, clicksPerformed: 0 };
  }
  const totalSlots = Math.min(containerEnd, slots.length);
  const MAX_CLICKS = 160;
  let stacksMerged = 0;
  let swapsPerformed = 0;
  let clicksPerformed = 0;

  const clickSlot = async (slotIdx: number): Promise<void> => {
    clicksPerformed += 1;
    await Promise.race([
      trackUnderlying(hostBot.clickWindow!(slotIdx, 0, 0)),
      guards.abortPromise,
    ]);
  };

  try {
    // 阶段 1：合并相同物品的未满零散堆叠（严格比对 type/metadata/components，不破坏附魔或命名物）
    for (let i = 0; i < totalSlots && clicksPerformed < MAX_CLICKS; i += 1) {
      const alive = ctx.checkAlive();
      if (!alive.ok || guards.isCancelled()) {
        return {
          ok: false,
          outcome: 'interrupted',
          reason: !alive.ok ? alive.reason : 'window_aborted',
          stacksMerged,
          swapsPerformed,
          clicksPerformed,
        };
      }
      let target = win.slots?.[i] ?? null;
      let targetCount = itemSlotCount(target);
      if (!target || targetCount <= 0) continue;
      const maxStack = readSortMaxStackSize(target, hostBot);
      if (maxStack <= 1 || targetCount >= maxStack) continue;
      const targetKey = buildSortStackKey(target, i);

      for (let j = totalSlots - 1; j > i && clicksPerformed + 3 <= MAX_CLICKS; j -= 1) {
        const aliveInner = ctx.checkAlive();
        if (!aliveInner.ok || guards.isCancelled()) {
          return {
            ok: false,
            outcome: 'interrupted',
            reason: !aliveInner.ok ? aliveInner.reason : 'window_aborted',
            stacksMerged,
            swapsPerformed,
            clicksPerformed,
          };
        }
        const donor = win.slots?.[j] ?? null;
        const donorCount = itemSlotCount(donor);
        if (!donor || donorCount <= 0 || donorCount >= maxStack) continue;
        if (buildSortStackKey(donor, j) !== targetKey) continue;

        await clickSlot(j);
        await clickSlot(i);
        if (readCursorSlotItem(win, hostBot) !== null) {
          await clickSlot(j);
        }
        stacksMerged += 1;
        target = win.slots?.[i] ?? null;
        targetCount = itemSlotCount(target);
        if (!target || targetCount >= maxStack) break;
      }
    }

    // 阶段 2：按语义类别（装备→食物→矿材→木料→石材→杂物）与物品名整齐排列，空格归集至尾部
    const desired: Array<{
      readonly rank: number;
      readonly name: string;
      readonly count: number;
      readonly stackKey: string;
    }> = [];
    for (let i = 0; i < totalSlots; i += 1) {
      const it = win.slots?.[i] ?? null;
      const itCount = itemSlotCount(it);
      if (!it || itCount <= 0) continue;
      const name = normalizeMcBlockName(it.name);
      const cat = classifyStorageItemCategory(name);
      desired.push({
        rank: STORAGE_CATEGORY_RANK[cat],
        name,
        count: itCount,
        stackKey: buildSortStackKey(it, i),
      });
    }
    desired.sort(
      (a, b) =>
        a.rank - b.rank ||
        a.name.localeCompare(b.name) ||
        b.count - a.count ||
        a.stackKey.localeCompare(b.stackKey),
    );

    for (let targetIdx = 0; targetIdx < desired.length && clicksPerformed + 3 <= MAX_CLICKS; targetIdx += 1) {
      const alive = ctx.checkAlive();
      if (!alive.ok || guards.isCancelled()) {
        return {
          ok: false,
          outcome: 'interrupted',
          reason: !alive.ok ? alive.reason : 'window_aborted',
          stacksMerged,
          swapsPerformed,
          clicksPerformed,
        };
      }
      const want = desired[targetIdx]!;
      const cur = win.slots?.[targetIdx] ?? null;
      if (cur && itemSlotCount(cur) === want.count && buildSortStackKey(cur, targetIdx) === want.stackKey) {
        continue;
      }
      let srcIdx = -1;
      for (let j = targetIdx + 1; j < totalSlots; j += 1) {
        const cand = win.slots?.[j] ?? null;
        const candCount = itemSlotCount(cand);
        if (!cand || candCount <= 0) continue;
        if (candCount === want.count && buildSortStackKey(cand, j) === want.stackKey) {
          srcIdx = j;
          break;
        }
      }
      if (srcIdx < 0) {
        for (let j = targetIdx + 1; j < totalSlots; j += 1) {
          const cand = win.slots?.[j] ?? null;
          if (!cand || itemSlotCount(cand) <= 0) continue;
          if (buildSortStackKey(cand, j) === want.stackKey) {
            srcIdx = j;
            break;
          }
        }
      }
      if (srcIdx < 0) continue;

      await clickSlot(srcIdx);
      await clickSlot(targetIdx);
      if (readCursorSlotItem(win, hostBot) !== null) {
        await clickSlot(srcIdx);
      }
      swapsPerformed += 1;
    }

    return { ok: true, stacksMerged, swapsPerformed, clicksPerformed };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      outcome: guards.isCancelled() || !ctx.checkAlive().ok ? 'interrupted' : 'failure',
      reason: guards.isCancelled() ? 'window_aborted' : msg || 'sort_failed',
      stacksMerged,
      swapsPerformed,
      clicksPerformed,
    };
  } finally {
    await recoverCursorInsideWindow(hostBot, win, 0, totalSlots, trackUnderlying, guards, ctx);
  }
}

export function sortChestContainer(
  bot: McBotLike,
  hooks?: ContainerHooks,
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  const fn = useChestContainer(bot, hooks);
  return (input, ctx) => {
    const obj = input !== null && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, Json>) : {};
    return fn({ ...obj, action: 'sort' }, ctx);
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

export function takeFurnaceFuel(
  bot: McBotLike,
  hooks?: ContainerHooks,
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  const fn = useFurnace(bot, hooks);
  return (input, ctx) => {
    const obj = input !== null && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, Json>) : {};
    return fn({ ...obj, action: 'take_fuel' }, ctx);
  };
}

async function openAnvilWindow(
  hostBot: McBotLike,
  block: McBlockView,
): Promise<McWindowLike> {
  if (typeof hostBot.openBlock === 'function') {
    return await hostBot.openBlock(block);
  }
  if (typeof hostBot.openAnvil === 'function') {
    return await hostBot.openAnvil(block);
  }
  if (typeof hostBot.openContainer === 'function') {
    return await hostBot.openContainer(block);
  }
  throw new Error('open_anvil_unavailable');
}

function findFirstEmptySlotInRange(
  win: McWindowLike,
  start: number,
  end: number,
): number {
  const slots = Array.isArray(win.slots) ? win.slots : [];
  const upper = Math.min(end, slots.length);
  for (let i = Math.max(0, start); i < upper; i += 1) {
    const it = slots[i];
    if (it === null || it === undefined || !it.count || it.count <= 0) {
      return i;
    }
  }
  return -1;
}

function sanitizeAnvilCustomName(raw: string): string {
  return raw.replace(/[\r\n\t\x00-\x1f]/g, '').trim();
}

function findAnvilCandidateSlot(
  win: McWindowLike,
  bagStart: number,
  bagEnd: number,
  itemName: string,
  mode: 'rename' | 'combine',
  excludeSlot = -1,
): number {
  const slots = Array.isArray(win.slots) ? win.slots : [];
  const upper = Math.min(bagEnd, slots.length);
  let fallback = -1;
  let bestDamagedOrEnchanted = -1;

  for (let i = Math.max(0, bagStart); i < upper; i += 1) {
    if (i === excludeSlot) continue;
    const it = slots[i];
    if (it === null || it === undefined || !it.count || it.count <= 0) continue;
    if (normalizeMcBlockName(it.name) !== itemName) continue;

    if (mode === 'rename' && itemName === 'name_tag') {
      if (!hasItemCustomName(it)) return i;
      if (fallback < 0) fallback = i;
      continue;
    }

    if (mode === 'combine' && excludeSlot < 0) {
      const durUsed = typeof it.durabilityUsed === 'number' ? it.durabilityUsed : 0;
      const rawObj = it as unknown as Record<string, unknown>;
      const ench = rawObj['enchants'];
      const hasEnch = Array.isArray(ench) && ench.length > 0;
      if (durUsed > 0 || hasEnch) {
        if (bestDamagedOrEnchanted < 0) bestDamagedOrEnchanted = i;
      }
    }

    if (fallback < 0) fallback = i;
  }

  return bestDamagedOrEnchanted >= 0 ? bestDamagedOrEnchanted : fallback;
}

async function waitForAnvilOutputSlot(
  hostBot: McBotLike,
  win: McWindowLike,
  guards: { readonly isCancelled: () => boolean; readonly abortPromise: Promise<never> },
  ctx: PrimitiveContext,
): Promise<void> {
  const hasOutput = (): boolean => {
    const out = win.slots?.[2];
    return out !== null && out !== undefined && typeof out.count === 'number' && out.count > 0;
  };
  if (hasOutput()) return;

  const waitOnce = (timeoutMs: number): Promise<void> =>
    new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (typeof win.removeListener === 'function') {
          win.removeListener('updateSlot:2', onSlot2);
        } else if (typeof win.off === 'function') {
          win.off('updateSlot:2', onSlot2);
        }
        resolve();
      };
      const onSlot2 = (): void => {
        if (hasOutput()) finish();
      };
      const timer = setTimeout(finish, timeoutMs);
      if (typeof win.on === 'function') {
        win.on('updateSlot:2', onSlot2);
      }
      if (hasOutput()) finish();
    });

  await Promise.race([waitOnce(450), guards.abortPromise]);
  if (hasOutput() || guards.isCancelled() || !ctx.checkAlive().ok) return;

  if (hasSyncWindowSupport(hostBot)) {
    try {
      await Promise.race([syncWindowBounded(hostBot, win, 400), guards.abortPromise]);
    } catch {
      /* ignore sync timeout/abort */
    }
    if (hasOutput() || guards.isCancelled() || !ctx.checkAlive().ok) return;
  }

  await Promise.race([waitOnce(750), guards.abortPromise]);
}

/**
 * MC 1.21.1 铁砧原语（支持 `rename` 改名/给命名牌刻字与 `combine` 修复/附魔书合成）。
 * 共享单 Bot 窗口串行互斥锁与异常归还/关窗护栏，确保失败时不吞物品。
 */
export function useAnvil(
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

    const rawMode =
      typeof p['mode'] === 'string'
        ? p['mode'].trim().toLowerCase()
        : typeof p['action'] === 'string'
          ? p['action'].trim().toLowerCase()
          : 'rename';
    const mode: 'rename' | 'combine' | null =
      rawMode === 'rename' || rawMode === 'name'
        ? 'rename'
        : rawMode === 'combine' || rawMode === 'repair' || rawMode === 'enchant' || rawMode === 'merge'
          ? 'combine'
          : null;
    if (mode === null) {
      return failure('invalid_anvil_mode', { mode: rawMode });
    }

    const rawItemInput = [p['itemName'], p['item'], p['leftItem']].find(
      (v): v is string => typeof v === 'string' && v.trim() !== '',
    );
    const itemName = rawItemInput !== undefined ? normalizeContainerItemName(rawItemInput) : '';
    if (itemName === '') {
      return failure('missing_item_name');
    }

    const rawNewName = [p['newName'], p['customName'], p['renameTo'], p['text']].find(
      (v): v is string => typeof v === 'string',
    );
    const newName = rawNewName !== undefined ? sanitizeAnvilCustomName(rawNewName) : '';
    if (newName.length > 50) {
      return failure('anvil_name_too_long', {
        length: newName.length,
        maxLength: 50,
      });
    }
    if (mode === 'rename' && newName === '') {
      return failure('missing_new_name', { itemName });
    }

    const rawSecondInput = [p['secondItem'], p['material'], p['rightItem']].find(
      (v): v is string => typeof v === 'string' && v.trim() !== '',
    );
    const secondItem = rawSecondInput !== undefined ? normalizeContainerItemName(rawSecondInput) : '';
    if (mode === 'combine' && secondItem === '') {
      return failure('missing_second_item', { itemName });
    }

    const renameAll = p['renameAll'] === true;
    const rawCount = p['count'];
    let requestedCount = 1;
    if (rawCount !== undefined && rawCount !== null) {
      if (typeof rawCount !== 'number' || !Number.isFinite(rawCount) || !Number.isInteger(rawCount) || rawCount <= 0) {
        return failure('invalid_count');
      }
      requestedCount = Math.max(1, Math.min(64, rawCount));
    }

    const access = validateContainerAccess(bot, p, isAnvilBlockName, 'not_an_anvil', hooks);
    if (!access.ok) return access.result;
    const { pos, rawBlock, containerType } = access;

    if (
      typeof bot.openBlock !== 'function' &&
      typeof bot.openAnvil !== 'function' &&
      typeof bot.openContainer !== 'function'
    ) {
      return failure('open_anvil_unavailable', { position: jsonPos(pos), containerType });
    }

    return await executeWindowPrimitiveSession(
      bot,
      pos,
      containerType,
      'anvil_timeout',
      'anvil_failed',
      ['updateSlot:0', 'updateSlot:1', 'updateSlot:2'],
      ctx,
      async ({ scopedBot, hostBot, guards, setObservedWindow, trackUnderlying }): Promise<WindowSessionOutcome> => {
        if (typeof hostBot.clickWindow !== 'function') {
          return {
            ok: false,
            outcome: 'failure',
            reason: 'click_window_unavailable',
            partialOutput: { position: jsonPos(pos), containerType },
          };
        }

        // 若目标物品当前不在主背包但在护甲槽/副手穿戴中，先在持有窗口锁且未开铁砧前安全脱回背包，完工或失败后穿回原槽
        let autoUnequippedSlot: WornEquipmentDestination | null = null;
        let autoUnequippedName: string | null = null;
        const bagItemsBefore = Array.isArray(hostBot.inventory?.items?.()) ? hostBot.inventory!.items() : [];
        const existsInMainBag = bagItemsBefore.some(
          (it) => normalizeMcBlockName(it.name ?? '') === itemName && itemSlotCount(it) > 0,
        );
        if (!existsInMainBag) {
          const worn = findWornEquipmentSlot(hostBot, itemName);
          if (worn !== null) {
            if (countMainInventoryEmptySlots(hostBot) <= 0) {
              return {
                ok: false,
                outcome: 'failure',
                reason: 'inventory_full_for_unequip',
                partialOutput: { position: jsonPos(pos), containerType, itemName, equippedSlot: worn.destination },
              };
            }
            if (typeof hostBot.unequip !== 'function') {
              return {
                ok: false,
                outcome: 'failure',
                reason: 'unequip_unavailable',
                partialOutput: { position: jsonPos(pos), containerType, itemName, equippedSlot: worn.destination },
              };
            }
            await Promise.race([
              trackUnderlying(hostBot.unequip(worn.destination)),
              guards.abortPromise,
            ]);
            autoUnequippedSlot = worn.destination;
            autoUnequippedName = normalizeMcBlockName(worn.item.name ?? '') || itemName;
          }
        }

        let win: McWindowLike | null = null;
        let finalOutputItemName: string | null = null;
        let tookOutput = false;
        let serverXpCost: number | null = null;
        let onProgressBar: ((...args: unknown[]) => void) | null = null;

        try {
          win = await Promise.race([
            trackUnderlying(openAnvilWindow(scopedBot, rawBlock)),
            guards.abortPromise,
          ]);
          setObservedWindow(win);

          const ranges = readWindowSlotRanges(win);
          const clickSlot = async (slotIdx: number, button: number, clickMode: number): Promise<void> => {
            await Promise.race([
              trackUnderlying(hostBot.clickWindow!(slotIdx, button, clickMode)),
              guards.abortPromise,
            ]);
          };

          const aliveAfterOpen = ctx.checkAlive();
          if (!aliveAfterOpen.ok) {
            return { ok: false, outcome: 'interrupted', reason: aliveAfterOpen.reason };
          }
          if (win.type === '__wisp_craft_abort__' || guards.isCancelled()) {
            return { ok: false, outcome: 'interrupted', reason: 'window_aborted' };
          }
          if (typeof win.type === 'string' && win.type !== '' && !/anvil/i.test(win.type)) {
            return {
              ok: false,
              outcome: 'failure',
              reason: 'not_an_anvil_window',
              partialOutput: { position: jsonPos(pos), containerType, windowType: win.type },
            };
          }

          const leftSlot = findAnvilCandidateSlot(win, ranges.bagStart, ranges.bagEnd, itemName, mode);
          if (leftSlot < 0) {
            return {
              ok: false,
              outcome: 'failure',
              reason: 'item_not_in_inventory',
              partialOutput: { position: jsonPos(pos), containerType, itemName },
            };
          }
          const leftItem = win.slots?.[leftSlot] ?? null;
          const leftCount = itemSlotCount(leftItem);
          if (!leftItem || leftCount <= 0) {
            return {
              ok: false,
              outcome: 'failure',
              reason: 'item_not_in_inventory',
              partialOutput: { position: jsonPos(pos), containerType, itemName },
            };
          }

          let rightSlot = -1;
          if (mode === 'combine') {
            rightSlot = findAnvilCandidateSlot(win, ranges.bagStart, ranges.bagEnd, secondItem, mode, leftSlot);
            if (rightSlot < 0) {
              return {
                ok: false,
                outcome: 'failure',
                reason: 'second_item_not_in_inventory',
                partialOutput: { position: jsonPos(pos), containerType, itemName, secondItem },
              };
            }
          }

          const isSplitRename = mode === 'rename' && !renameAll && requestedCount < leftCount;
          if (isSplitRename && findFirstEmptySlotInRange(win, ranges.bagStart, ranges.bagEnd) < 0) {
            return {
              ok: false,
              outcome: 'failure',
              reason: 'inventory_full',
              partialOutput: { position: jsonPos(pos), containerType, itemName },
            };
          }

          const clientObj = hostBot._client;
          const observedWinId = win.id;
          if (clientObj && typeof clientObj.on === 'function') {
            onProgressBar = (...args: unknown[]): void => {
              const pkt = args[0] as { windowId?: number; property?: number; value?: number } | null | undefined;
              if (!pkt || typeof pkt !== 'object') return;
              if (
                pkt.windowId === observedWinId &&
                pkt.property === 0 &&
                typeof pkt.value === 'number' &&
                Number.isFinite(pkt.value)
              ) {
                serverXpCost = pkt.value;
              }
            };
            clientObj.on('craft_progress_bar', onProgressBar);
          }

          // 放入左格
          if (isSplitRename) {
            await clickSlot(leftSlot, 0, 0);
            const placeTimes = Math.min(requestedCount, leftCount);
            for (let k = 0; k < placeTimes; k += 1) {
              await clickSlot(0, 1, 0);
            }
            await clickSlot(leftSlot, 0, 0);
          } else {
            await clickSlot(leftSlot, 0, 0);
            await clickSlot(0, 0, 0);
          }

          // combine 模式放入右格
          if (mode === 'combine' && rightSlot >= 0) {
            await clickSlot(rightSlot, 0, 0);
            await clickSlot(1, 0, 0);
          }

          // 发送改名包
          if (newName !== '' && typeof clientObj?.write === 'function') {
            clientObj.write('name_item', { name: newName });
          }

          await waitForAnvilOutputSlot(hostBot, win, guards, ctx);
          if (guards.isCancelled() || !ctx.checkAlive().ok) {
            return { ok: false, outcome: 'interrupted', reason: !ctx.checkAlive().ok ? 'interrupted' : 'window_aborted' };
          }

          const outItem = win.slots?.[2] ?? null;
          if (outItem !== null && serverXpCost === null) {
            await Promise.race([
              new Promise<void>((resolve) => setTimeout(resolve, 40)),
              guards.abortPromise,
            ]);
          }

          const currentLevel =
            typeof hostBot.experience?.level === 'number' && Number.isFinite(hostBot.experience.level)
              ? Math.floor(hostBot.experience.level)
              : null;
          const isCreative = hostBot.game?.gameMode === 'creative';

          if (outItem === null || itemSlotCount(outItem) <= 0) {
            if (!isCreative && serverXpCost !== null && serverXpCost >= 40) {
              return {
                ok: false,
                outcome: 'failure',
                reason: 'anvil_too_expensive',
                partialOutput: { position: jsonPos(pos), containerType, itemName, xpCost: serverXpCost },
              };
            }
            if (!isCreative && serverXpCost !== null && currentLevel !== null && currentLevel < serverXpCost) {
              return {
                ok: false,
                outcome: 'failure',
                reason: 'insufficient_xp',
                partialOutput: {
                  position: jsonPos(pos),
                  containerType,
                  itemName,
                  requiredLevel: serverXpCost,
                  currentLevel,
                },
              };
            }
            return {
              ok: false,
              outcome: 'failure',
              reason: 'anvil_output_empty',
              partialOutput: {
                position: jsonPos(pos),
                containerType,
                itemName,
                ...(secondItem !== '' ? { secondItem } : {}),
                ...(newName !== '' ? { newName } : {}),
              },
            };
          }

          if (!isCreative && serverXpCost !== null && serverXpCost > 0 && currentLevel !== null && currentLevel < serverXpCost) {
            return {
              ok: false,
              outcome: 'failure',
              reason: 'insufficient_xp',
              partialOutput: {
                position: jsonPos(pos),
                containerType,
                itemName,
                requiredLevel: serverXpCost,
                currentLevel,
              },
            };
          }

          const dstSlot = findFirstEmptySlotInRange(win, ranges.bagStart, ranges.bagEnd);
          if (dstSlot < 0) {
            return {
              ok: false,
              outcome: 'failure',
              reason: 'inventory_full',
              partialOutput: { position: jsonPos(pos), containerType, itemName },
            };
          }

          const expectedName = normalizeMcBlockName(outItem.name) || itemName;
          const expectedCount = itemSlotCount(outItem);
          const expectedCustomName = readItemCustomName(outItem);

          await clickSlot(2, 0, 0);
          await clickSlot(dstSlot, 0, 0);
          tookOutput = true;

          if (hasSyncWindowSupport(hostBot) && !guards.isCancelled() && ctx.checkAlive().ok) {
            try {
              await Promise.race([
                syncWindowBounded(hostBot, win, 500),
                guards.abortPromise,
              ]);
            } catch {
              /* ignore trailing sync error */
            }
          }

          const finalItem = win.slots?.[dstSlot] ?? null;
          const finalItemName =
            finalItem && normalizeMcBlockName(finalItem.name) !== ''
              ? normalizeMcBlockName(finalItem.name)
              : expectedName;
          finalOutputItemName = finalItemName;
          const finalCount = finalItem ? Math.max(1, itemSlotCount(finalItem)) : Math.max(1, expectedCount);
          const finalCustomName = readItemCustomName(finalItem) ?? expectedCustomName ?? (newName !== '' ? newName : null);

          return {
            ok: true,
            data: {
              mode,
              position: jsonPos(pos),
              containerType,
              itemName,
              ...(secondItem !== '' ? { secondItem } : {}),
              resultItem: finalItemName,
              count: finalCount,
              ...(finalCustomName !== null ? { customName: finalCustomName } : {}),
              ...(serverXpCost !== null ? { xpCost: serverXpCost } : {}),
              ...(autoUnequippedSlot !== null
                ? { autoUnequippedSlot, reEquippedSlot: autoUnequippedSlot }
                : {}),
            },
          };
        } catch (err) {
          const aliveErr = ctx.checkAlive();
          if (!aliveErr.ok) {
            return { ok: false, outcome: 'interrupted', reason: aliveErr.reason };
          }
          if (guards.isCancelled()) {
            return { ok: false, outcome: 'interrupted', reason: 'window_aborted' };
          }
          return {
            ok: false,
            outcome: 'failure',
            reason: err instanceof Error ? err.message : 'anvil_failed',
            partialOutput: { position: jsonPos(pos), containerType, itemName },
          };
        } finally {
          if (onProgressBar !== null && hostBot._client) {
            if (typeof hostBot._client.off === 'function') {
              hostBot._client.off('craft_progress_bar', onProgressBar);
            } else if (typeof hostBot._client.removeListener === 'function') {
              hostBot._client.removeListener('craft_progress_bar', onProgressBar);
            }
          }
          if (win !== null) {
            const winRanges = readWindowSlotRanges(win);
            await recoverCursorInsideWindow(hostBot, win, winRanges.bagStart, winRanges.bagEnd, trackUnderlying, guards, ctx);
            if (!tookOutput && !guards.isCancelled() && ctx.checkAlive().ok) {
              for (const s of [0, 1]) {
                const stuck = win.slots?.[s];
                if (stuck === null || stuck === undefined || itemSlotCount(stuck) <= 0) continue;
                const emptyBag = findFirstEmptySlotInRange(win, winRanges.bagStart, winRanges.bagEnd);
                if (emptyBag < 0) break;
                try {
                  await Promise.race([
                    trackUnderlying(hostBot.clickWindow!(s, 0, 0)),
                    guards.abortPromise,
                  ]);
                  await Promise.race([
                    trackUnderlying(hostBot.clickWindow!(emptyBag, 0, 0)),
                    guards.abortPromise,
                  ]);
                } catch {
                  break;
                }
              }
            }
            if (!guards.isCancelled()) {
              await safeCloseWindowQuietly(hostBot, win);
            }
          }
          if (
            autoUnequippedSlot !== null &&
            !guards.isCancelled() &&
            ctx.checkAlive().ok &&
            typeof hostBot.equip === 'function'
          ) {
            try {
              const targetName = finalOutputItemName ?? autoUnequippedName ?? itemName;
              const bagAfter = Array.isArray(hostBot.inventory?.items?.()) ? hostBot.inventory!.items() : [];
              const candidates = bagAfter.filter(
                (it) => normalizeMcBlockName(it.name ?? '') === targetName && itemSlotCount(it) > 0,
              );
              if (candidates.length > 0) {
                const best = [...candidates].sort((a, b) => {
                  const usedA = typeof a.durabilityUsed === 'number' && Number.isFinite(a.durabilityUsed) ? a.durabilityUsed : 0;
                  const usedB = typeof b.durabilityUsed === 'number' && Number.isFinite(b.durabilityUsed) ? b.durabilityUsed : 0;
                  return tookOutput ? usedA - usedB : usedB - usedA;
                })[0]!;
                await Promise.race([
                  trackUnderlying(hostBot.equip(best, autoUnequippedSlot)),
                  guards.abortPromise,
                ]);
              }
            } catch {
              /* 不掩盖原始铁砧结果 */
            }
          }
        }
      },
    );
  };
}
