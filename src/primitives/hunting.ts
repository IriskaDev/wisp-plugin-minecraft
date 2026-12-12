/**
 * 受控野外食用动物狩猎原语（与 `attackHostileEntity` 物理隔离）。
 *
 * 四重原生硬护栏：
 *   (a) 仅允许严格白名单可食野外动物（pig / cow / sheep / chicken / rabbit / salmon / cod），
 *       硬拦截玩家、己方伙伴、敌对生物（含苦力怕）、村民、流浪商人、铁/雪傀儡及所有可驯服/功能型动物；
 *   (b) 硬拦截已自定义命名（含 `getCustomName()`、1.21+ 复合 NBT 与 `metadata[2]`）、
 *       拴绳牵引/乘具（`entity.vehicle`/`passengers`）、已驯服、戴鞍猪、桶装鱼或幼年个体（`metadata[16]`）；
 *   (c) 硬拦截处于栅栏 / 栅栏门 / 墙 / 门 / 铁栏 / 玻璃 / 活板门围栏（半径 10 格、Y±1..2、未加载区块 fail-closed）
 *       或有屋顶庇护所内的家畜（`protected_livestock`），同时在有 `blockAt` 时执行可见性防透视过滤；
 *   (d) 严格受 `checkWithinRadius`、可选血量下限（默认 0 不强拦，由角色自行评估，显式传 `minHp > 0` 时尊重）、苦力怕/敌对安全距离（追击后必复检）
 *       与单次最多 4 只击杀上限约束；全部异步调用均带超时与 `ctx.checkAlive()` 竞态保护。
 */

import { HOSTILE_MOB_NAMES, classifyMcEntity } from '../connection/bot-session.js';
import { appendIgnoreDangerHint, normalizeMcBlockName } from '../runtime/supervisor.js';
import { isProtectedLowDurabilityTool, summarizeInventory, type InventoryToolEntry } from './tool-strategy.js';
import {
  type Json,
  type PrimitiveContext,
  type PrimitiveResult,
  failure,
  interrupted,
  invalidated,
  success,
} from './types.js';
import {
  type BlockPos,
  type McBlockView,
  type McBotLike,
  distanceTo,
  hasClearWalkSight,
  isDoorBlockName,
  isFenceGateBlockName,
  isPositionSheltered,
  scanNearbyHostiles,
  toVec3,
} from './world.js';

/** 允许狩猎的可食/实用野外生物白名单（规范化注册名，已放行哞菇/鱿鱼/发光鱿鱼/河豚/热带鱼）。 */
export const WILD_FOOD_ANIMAL_NAMES: ReadonlySet<string> = new Set([
  'pig',
  'cow',
  'sheep',
  'chicken',
  'rabbit',
  'salmon',
  'cod',
  'mooshroom',
  'squid',
  'glow_squid',
  'pufferfish',
  'tropical_fish',
]);

/** 按物种映射主要掉落物，用于收益估算与烧炼串联。 */
export const WILD_ANIMAL_PRIMARY_DROP: Readonly<Record<string, string>> = {
  pig: 'porkchop',
  cow: 'beef',
  sheep: 'mutton',
  chicken: 'chicken',
  rabbit: 'rabbit',
  salmon: 'salmon',
  cod: 'cod',
  mooshroom: 'beef',
  squid: 'ink_sac',
  glow_squid: 'glow_ink_sac',
  pufferfish: 'pufferfish',
  tropical_fish: 'tropical_fish',
};

/** 明确受保护的非食用生物与可驯服/功能型实体清单（双重防线，除白名单外再次硬阻断）。 */
export const PROTECTED_NON_HUNT_SPECIES: ReadonlySet<string> = new Set([
  'player',
  'villager',
  'wandering_trader',
  'iron_golem',
  'snow_golem',
  'wolf',
  'cat',
  'ocelot',
  'fox',
  'horse',
  'donkey',
  'mule',
  'skeleton_horse',
  'zombie_horse',
  'llama',
  'trader_llama',
  'panda',
  'bee',
  'dolphin',
  'axolotl',
  'parrot',
  'allay',
  'turtle',
  'goat',
  'camel',
  'sniffer',
  'armadillo',
  'frog',
  'tadpole',
  'polar_bear',
  'strider',
  'bat',
  'creeper',
  'armor_stand',
]);

const SPECIES_DEFAULT_DISPLAY_NAMES: Readonly<Record<string, ReadonlySet<string>>> = {
  pig: new Set(['pig', '猪', '豬']),
  cow: new Set(['cow', '牛']),
  sheep: new Set(['sheep', '绵羊', '綿羊', '羊']),
  chicken: new Set(['chicken', '鸡', '雞']),
  rabbit: new Set(['rabbit', '兔子', '兔']),
  salmon: new Set(['salmon', '鲑鱼', '鮭魚', '三文鱼', '三文魚']),
  cod: new Set(['cod', '鳕鱼', '鱈魚']),
  mooshroom: new Set(['mooshroom', 'mushroom_cow', '哞菇', '蘑菇牛']),
  squid: new Set(['squid', '鱿鱼', '魷魚']),
  glow_squid: new Set(['glow_squid', '发光鱿鱼', '發光魷魚']),
  pufferfish: new Set(['pufferfish', '河豚']),
  tropical_fish: new Set(['tropical_fish', '热带鱼', '熱帶魚']),
};

const NATURAL_OVERHANG_TERRAIN_NAMES: ReadonlySet<string> = new Set([
  'dirt',
  'grass_block',
  'coarse_dirt',
  'rooted_dirt',
  'podzol',
  'mycelium',
  'stone',
  'deepslate',
  'granite',
  'diorite',
  'andesite',
  'tuff',
  'calcite',
  'sand',
  'red_sand',
  'sandstone',
  'red_sandstone',
  'gravel',
  'terracotta',
  'mud',
  'clay',
  'snow_block',
  'ice',
  'packed_ice',
  'blue_ice',
  'netherrack',
  'basalt',
  'blackstone',
  'end_stone',
  'moss_block',
  'dripstone_block',
]);

function isNaturalOverhangRoofBlock(name: string): boolean {
  const n = normalizeMcBlockName(name);
  if (n === '' || n === 'air' || n === 'cave_air' || n === 'void_air') return true;
  if (NATURAL_OVERHANG_TERRAIN_NAMES.has(n)) return true;
  return n.endsWith('_log') || n.endsWith('_leaves');
}

function stripDisplayNamePluginTags(rawDisplay: string): string {
  return rawDisplay
    .replace(/§./g, '')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/(?:❤|♥|hp|lv\.?)\s*\d+(?:\.\d+)?(?:\s*\/\s*\d+(?:\.\d+)?)?/gi, ' ')
    .replace(/\s+\d+(?:\.\d+)?\s*\/\s*\d+(?:\.\d+)?\s*$/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export const HUNT_MAX_KILLS_CAP = 64;
export const DEFAULT_HUNT_MAX_KILLS = 3;
export const MIN_HUNT_HP_FLOOR = 0;
export const DEFAULT_HUNT_MIN_HP = 0;
export const MIN_CREEPER_SAFE_DISTANCE = 0;
export const DEFAULT_CREEPER_SAFE_DISTANCE = 0;
export const MIN_HOSTILE_SAFE_DISTANCE = 0;
export const DEFAULT_HOSTILE_SAFE_DISTANCE = 0;
export const HUNT_MELEE_RANGE = 3.8;
export const HUNT_LIVE_MELEE_RANGE = 2.85;

const ENCLOSURE_SCAN_RADIUS = 10;
const ENCLOSURE_BFS_MAX_VISITED = 480;
const EQUIP_TIMEOUT_MS = 2500;
const LOOK_TIMEOUT_MS = 1500;
const ATTACK_TIMEOUT_MS = 2500;

const NON_ENCLOSURE_WALL_SUFFIXES = [
  '_wall_sign',
  '_wall_hanging_sign',
  '_wall_banner',
  '_wall_head',
  '_wall_skull',
  '_wall_torch',
  '_wall_fan',
];

const NON_SOLID_PASSABLE_BLOCKS = new Set([
  'air',
  'cave_air',
  'void_air',
  'water',
  'flowing_water',
  'grass',
  'short_grass',
  'tall_grass',
  'fern',
  'large_fern',
  'dead_bush',
  'dandelion',
  'poppy',
  'blue_orchid',
  'allium',
  'azure_bluet',
  'oxeye_daisy',
  'cornflower',
  'lily_of_the_valley',
  'sunflower',
  'lilac',
  'rose_bush',
  'peony',
  'torch',
  'wall_torch',
  'soul_torch',
  'soul_wall_torch',
  'snow',
  'wheat',
  'carrots',
  'potatoes',
  'beetroots',
  'sweet_berry_bush',
  'sugar_cane',
  'vine',
]);

export interface HuntingHooks {
  readonly ignoreDanger?: boolean;
  readonly allowDeepWater?: boolean;
  readonly checkWithinRadius?: (pos: BlockPos) => {
    readonly ok: boolean;
    readonly detail?: string;
  };
  readonly moveNear?: (
    pos: BlockPos,
    distance: number,
    timeoutMs: number,
  ) => Promise<{ readonly ok: boolean; readonly reason?: string }>;
  readonly followEntity?: (
    handle: string,
    distance: number,
    timeoutMs: number,
  ) => Promise<{ readonly ok: boolean; readonly reason?: string }>;
}

export interface ScanWildFoodOptions {
  readonly maxDistance?: number | undefined;
  readonly species?: string | readonly string[] | null | undefined;
  readonly hooks?: HuntingHooks | undefined;
}

export interface ScannedWildFoodAnimal {
  readonly handle: string;
  readonly entityId: number;
  readonly species: string;
  readonly primaryDrop: string;
  readonly position: BlockPos;
  readonly distance: number;
}

export interface WildFoodScanBlockedSummary {
  readonly protectedLivestock: number;
  readonly protectedOwnership: number;
  readonly blockedSpeciesOrClass: number;
  readonly outOfRadius: number;
  readonly outOfSight: number;
  readonly nearOutOfSight?: number;
  readonly unreachableDeepWater?: number;
}

export interface WildFoodScanResult {
  readonly animals: readonly ScannedWildFoodAnimal[];
  readonly blocked: WildFoodScanBlockedSummary;
  readonly nearestCreeperDistance: number | null;
  readonly nearestHostileDistance: number | null;
}

export type WildFoodCandidateVerdict =
  | {
      readonly allowed: true;
      readonly animal: ScannedWildFoodAnimal;
    }
  | {
      readonly allowed: false;
      readonly reason:
        | 'invalid_entity'
        | 'blocked_entity_class'
        | 'not_wild_food_animal'
        | 'protected_ownership'
        | 'protected_livestock'
        | 'out_of_autonomy_radius'
        | 'out_of_sight'
        | 'unreachable_deep_water';
      readonly detail: string;
    };

function readProp(obj: object, key: string): unknown {
  return Reflect.get(obj, key);
}

function asObject(v: unknown): object | null {
  return typeof v === 'object' && v !== null ? v : null;
}

function clampFinite(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  return Math.max(min, Math.min(max, raw));
}

function normalizePos(raw: unknown): BlockPos | null {
  const obj = asObject(raw);
  if (obj === null) return null;
  const x = readProp(obj, 'x');
  const y = readProp(obj, 'y');
  const z = readProp(obj, 'z');
  if (
    typeof x !== 'number' ||
    typeof y !== 'number' ||
    typeof z !== 'number' ||
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(z)
  ) {
    return null;
  }
  return { x, y, z };
}

function resolveMetadataIndex(
  bot: McBotLike | null | undefined,
  species: string,
  keyName: string,
  fallbackIndex: number,
): number {
  const keys = bot?.registry?.entitiesByName?.[species]?.metadataKeys;
  if (Array.isArray(keys)) {
    return keys.indexOf(keyName);
  }
  return fallbackIndex;
}

function readEntityMetadataValue(entity: object, index: number): unknown {
  if (index < 0) return undefined;
  const metadata = readProp(entity, 'metadata');
  if (Array.isArray(metadata)) {
    return index >= 0 && index < metadata.length ? metadata[index] : undefined;
  }
  const metaObj = asObject(metadata);
  if (metaObj !== null) {
    return readProp(metaObj, String(index));
  }
  return undefined;
}

function isTruthyFlag(raw: unknown): boolean {
  return raw === true || raw === 1;
}

function extractChatComponentText(raw: unknown, depth = 0): string {
  if (raw === null || raw === undefined || depth > 6) return '';
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return '';
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (typeof parsed === 'object' && parsed !== null) {
          return extractChatComponentText(parsed, depth + 1);
        }
      } catch {
        // Plain text fallback when braces are non-JSON.
      }
    }
    return trimmed;
  }
  if (Array.isArray(raw)) {
    return raw
      .map((item) => extractChatComponentText(item, depth + 1))
      .filter((part) => part.length > 0)
      .join('')
      .trim();
  }
  const obj = asObject(raw);
  if (obj === null) return '';

  // Handle MC 1.21+ prismarine-nbt Compound/String tags: { type: 'compound'|'string', value: ... }
  const nbtValue = readProp(obj, 'value');
  if (nbtValue !== undefined && nbtValue !== null) {
    const nested = extractChatComponentText(nbtValue, depth + 1);
    if (nested) return nested;
  }

  const rawText = readProp(obj, 'text');
  const rawExtra = readProp(obj, 'extra');
  const head = rawText !== undefined ? extractChatComponentText(rawText, depth + 1) : '';
  const tail = rawExtra !== undefined ? extractChatComponentText(rawExtra, depth + 1) : '';
  const combined = `${head}${tail}`.trim();
  if (combined) return combined;

  const rawTranslate = readProp(obj, 'translate');
  if (rawTranslate !== undefined && rawTranslate !== null) {
    const tr = extractChatComponentText(rawTranslate, depth + 1);
    if (tr) return tr;
  }

  // Some prismarine-chat Message objects expose custom toString()
  const toStr = readProp(obj, 'toString');
  if (typeof toStr === 'function' && toStr !== Object.prototype.toString) {
    try {
      const s = String(Reflect.apply(toStr, obj, [])).trim();
      if (s && s !== '[object Object]') return s;
    } catch {
      // Ignore toString exceptions.
    }
  }
  return '';
}

/**
 * 判断规范化物种名是否属于可食野外动物严格白名单。
 */
export function isWildFoodAnimalName(rawName: string | null | undefined): boolean {
  const norm = normalizeMcBlockName(rawName);
  if (!norm || PROTECTED_NON_HUNT_SPECIES.has(norm) || HOSTILE_MOB_NAMES.has(norm)) {
    return false;
  }
  return WILD_FOOD_ANIMAL_NAMES.has(norm);
}

/**
 * 判定实体是否带有自定义命名牌或异于物种默认名的自定义显示名（支持 NBT 复合对象与 `getCustomName()`）。
 */
export function isCustomNamedEntity(
  entity: unknown,
  normalizedSpecies: string,
  bot?: McBotLike | null,
): boolean {
  const obj = asObject(entity);
  if (obj === null) return false;

  const getCustomName = readProp(obj, 'getCustomName');
  if (typeof getCustomName === 'function') {
    try {
      const got = Reflect.apply(getCustomName, obj, []);
      if (extractChatComponentText(got).length > 0) return true;
    } catch {
      // Ignore defective mock getCustomName.
    }
  }

  if (extractChatComponentText(readProp(obj, 'customName')).length > 0) return true;
  if (extractChatComponentText(readProp(obj, 'nametag')).length > 0) return true;
  if (readProp(obj, 'isNamed') === true) return true;

  const customNameIdx = resolveMetadataIndex(bot, normalizedSpecies, 'custom_name', 2);
  const metaCustom = readEntityMetadataValue(obj, customNameIdx);
  if (metaCustom !== undefined && metaCustom !== null) {
    if (extractChatComponentText(metaCustom).length > 0) return true;
    // Conservatively treat any non-empty metadata[2] object/string as custom named
    if (typeof metaCustom === 'object' && Object.keys(metaCustom).length > 0) return true;
  }

  const rawDisplay = extractChatComponentText(readProp(obj, 'displayName'));
  if (rawDisplay.length > 0) {
    const cleanedDisplay = stripDisplayNamePluginTags(rawDisplay);
    if (cleanedDisplay.length > 0) {
      const lower = cleanedDisplay.toLowerCase().replace(/^minecraft:/, '');
      const underscored = lower.replace(/[\s_-]+/g, '_');
      const defaults = SPECIES_DEFAULT_DISPLAY_NAMES[normalizedSpecies];
      if (defaults === undefined || (!defaults.has(lower) && !defaults.has(underscored))) {
        return true;
      }
    }
  }

  return false;
}

/**
 * 判定实体是否被拴绳牵引/挂载（`vehicle`/`passengers`）、已驯服、戴鞍、桶装鱼或幼年个体。
 */
export function isLeashedOrTamedEntity(
  entity: unknown,
  normalizedSpecies?: string,
  bot?: McBotLike | null,
): boolean {
  const obj = asObject(entity);
  if (obj === null) return false;

  // Real mineflayer@4.39.0 sets vehicle / passengers for leashes (attach_entity) & boats/minecarts
  if (readProp(obj, 'vehicle') != null) return true;
  const passengers = readProp(obj, 'passengers');
  if (Array.isArray(passengers) && passengers.length > 0) return true;

  if (
    readProp(obj, 'leashed') === true ||
    readProp(obj, 'isLeashed') === true ||
    readProp(obj, 'leashHolder') != null ||
    readProp(obj, 'leashHolderId') != null ||
    readProp(obj, 'leash') != null
  ) {
    return true;
  }

  if (
    readProp(obj, 'tamed') === true ||
    readProp(obj, 'isTamed') === true ||
    readProp(obj, 'owner') != null ||
    readProp(obj, 'ownerUUID') != null ||
    readProp(obj, 'ownerUuid') != null ||
    readProp(obj, 'tameOwner') != null
  ) {
    return true;
  }

  if (readProp(obj, 'isBaby') === true || readProp(obj, 'saddle') === true) return true;
  const age = readProp(obj, 'age');
  if (typeof age === 'number' && Number.isFinite(age) && age < 0) return true;

  const species =
    normalizedSpecies ??
    (typeof readProp(obj, 'name') === 'string'
      ? normalizeMcBlockName(String(readProp(obj, 'name')))
      : '');
  const isFish = species === 'salmon' || species === 'cod';
  if (isFish) {
    const bucketIdx = resolveMetadataIndex(bot, species, 'from_bucket', 16);
    if (isTruthyFlag(readEntityMetadataValue(obj, bucketIdx))) return true;
  } else {
    const babyIdx = resolveMetadataIndex(bot, species, 'baby', 16);
    if (isTruthyFlag(readEntityMetadataValue(obj, babyIdx))) return true;
  }

  if (species === 'pig') {
    const saddleIdx = resolveMetadataIndex(bot, 'pig', 'saddle', 17);
    if (isTruthyFlag(readEntityMetadataValue(obj, saddleIdx))) return true;
  }

  // MC 1.21.5+ moved pig saddles into entity.equipment slots (Array / Object / Map / String / type id)
  const equipmentRaw = readProp(obj, 'equipment');
  const looksLikeSaddleEntry = (entry: unknown): boolean => {
    if (typeof entry === 'string') {
      const n = normalizeMcBlockName(entry);
      return n === 'saddle' || n.endsWith('_saddle');
    }
    const eqObj = asObject(entry);
    if (eqObj === null) return false;
    const eqItem = asObject(readProp(eqObj, 'item'));
    for (const target of eqItem !== null ? [eqObj, eqItem] : [eqObj]) {
      for (const field of ['name', 'Name', 'itemName', 'displayName'] as const) {
        const raw = readProp(target, field);
        if (typeof raw === 'string') {
          const n = normalizeMcBlockName(raw);
          if (n === 'saddle' || n.endsWith('_saddle') || /\bsaddle\b/i.test(raw)) return true;
        }
      }
      const itemType = readProp(target, 'type');
      if (typeof itemType === 'number') {
        const regName = bot?.registry?.items?.[itemType]?.name;
        if (typeof regName === 'string' && normalizeMcBlockName(regName) === 'saddle') return true;
      }
    }
    return false;
  };
  if (equipmentRaw instanceof Map) {
    for (const [k, v] of equipmentRaw.entries()) {
      if ((typeof k === 'string' && k.toLowerCase() === 'saddle' && Boolean(v)) || looksLikeSaddleEntry(v)) {
        return true;
      }
    }
  } else if (typeof equipmentRaw === 'string') {
    if (looksLikeSaddleEntry(equipmentRaw)) return true;
  } else if (equipmentRaw != null && typeof equipmentRaw === 'object') {
    if (looksLikeSaddleEntry(equipmentRaw)) return true;
    if (Reflect.get(equipmentRaw, 'saddle') === true) return true;
    const eqEntries = Array.isArray(equipmentRaw) ? equipmentRaw : Object.values(equipmentRaw);
    for (const eq of eqEntries) {
      if (looksLikeSaddleEntry(eq)) return true;
    }
  }

  return false;
}

/**
 * 读取实体生命值（优先 `entity.health`，回退读取真实 MC `metadata[9]`）。
 */
export function readEntityHealth(
  entity: unknown,
  normalizedSpecies = '',
  bot?: McBotLike | null,
): number | null {
  const obj = asObject(entity);
  if (obj === null) return null;
  const direct = readProp(obj, 'health');
  if (typeof direct === 'number' && Number.isFinite(direct)) return direct;
  const healthIdx = resolveMetadataIndex(bot, normalizedSpecies, 'health', 9);
  const metaHealth = readEntityMetadataValue(obj, healthIdx);
  if (typeof metaHealth === 'number' && Number.isFinite(metaHealth)) return metaHealth;
  return null;
}

/**
 * 判断方块名是否属于人为圈养围栏边界（栅栏、栅栏门、砖石墙、门、铁栏、玻璃与活板门）。
 */
export function isEnclosureBarrierBlockName(rawName: string | null | undefined): boolean {
  const norm = normalizeMcBlockName(rawName);
  if (!norm) return false;
  if (norm === 'fence' || norm.endsWith('_fence')) return true;
  if (isFenceGateBlockName(norm)) return true;
  if (isDoorBlockName(norm)) return true;
  if (norm === 'iron_bars') return true;
  if (norm === 'glass' || norm === 'tinted_glass' || norm === 'glass_pane' || norm.endsWith('_glass') || norm.endsWith('_glass_pane')) {
    return true;
  }
  if (norm === 'trapdoor' || norm === 'trap_door' || norm.endsWith('_trapdoor')) return true;
  if (norm.endsWith('_wall') && !NON_ENCLOSURE_WALL_SUFFIXES.some((s) => norm.endsWith(s))) {
    return true;
  }
  return false;
}

function isSolidNonPassableBlock(blk: McBlockView | null | undefined): boolean {
  if (!blk) return false;
  const norm = normalizeMcBlockName(blk.name);
  if (!norm || NON_SOLID_PASSABLE_BLOCKS.has(norm)) return false;
  return blk.boundingBox === 'block';
}

function readBlockSafe(bot: McBotLike, x: number, y: number, z: number): McBlockView | null {
  try {
    return bot.blockAt(toVec3(bot, { x, y, z }));
  } catch {
    return null;
  }
}

function columnHasEnclosureBarrier(
  bot: McBotLike,
  x: number,
  baseY: number,
  z: number,
): { readonly hitHuman: boolean; readonly hitTwoHighWall: boolean; readonly hitUnloaded: boolean } {
  const bMinus = readBlockSafe(bot, x, baseY - 1, z);
  const b0 = readBlockSafe(bot, x, baseY, z);
  const b1 = readBlockSafe(bot, x, baseY + 1, z);
  const b2 = readBlockSafe(bot, x, baseY + 2, z);
  if (b0 === null && b1 === null) {
    return { hitHuman: false, hitTwoHighWall: false, hitUnloaded: true };
  }
  const hitHuman =
    (bMinus !== null && isEnclosureBarrierBlockName(bMinus.name) && b0 !== null && b0.boundingBox === 'empty') ||
    (b0 !== null && isEnclosureBarrierBlockName(b0.name)) ||
    (b1 !== null && isEnclosureBarrierBlockName(b1.name)) ||
    (b2 !== null && isEnclosureBarrierBlockName(b2.name));
  const hitTwoHighWall =
    (isSolidNonPassableBlock(b0) && isSolidNonPassableBlock(b1)) ||
    (isSolidNonPassableBlock(b1) && isSolidNonPassableBlock(b2));
  return { hitHuman, hitTwoHighWall, hitUnloaded: false };
}

/**
 * 检测实体位置是否位于有顶棚的畜棚或人为围栏/墙/门/铁栏/玻璃圈养区内（半径 10 格，未加载区块 fail-closed）。
 */
export function inspectLivestockProtection(
  bot: McBotLike,
  pos: BlockPos,
): { readonly protected: boolean; readonly detail: string } {
  const fx = Math.floor(pos.x);
  // Adjust slightly upward for 0.9375-high farmland/dirt_path so surface fences align at baseY
  const baseY = Math.floor(pos.y + 0.15);
  const fz = Math.floor(pos.z);

  const sheltered = isPositionSheltered(bot, pos);
  if (sheltered === true) {
    let hasManMadeRoof = false;
    for (const dy of [2, 3, 4, 5]) {
      const roofBlk = readBlockSafe(bot, fx, Math.floor(pos.y) + dy, fz);
      if (roofBlk !== null && roofBlk.boundingBox !== 'empty' && !isNaturalOverhangRoofBlock(roofBlk.name)) {
        hasManMadeRoof = true;
        break;
      }
    }
    if (hasManMadeRoof) {
      return { protected: true, detail: 'roofed_shelter' };
    }
  }

  const center = readBlockSafe(bot, fx, baseY, fz);
  const below = readBlockSafe(bot, fx, baseY - 1, fz);
  if (center === null || below === null) {
    return { protected: true, detail: 'unloaded_enclosure_unknown' };
  }

  const dirs: readonly [number, number][] = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ];
  let humanRayHits = 0;
  let twoHighWallHits = 0;
  let raySawUnloaded = false;
  let nearUnloaded = false;

  for (const [dx, dz] of dirs) {
    for (let step = 1; step <= ENCLOSURE_SCAN_RADIUS; step += 1) {
      const col = columnHasEnclosureBarrier(bot, fx + dx * step, baseY, fz + dz * step);
      if (col.hitUnloaded) {
        raySawUnloaded = true;
        if (step <= 4) nearUnloaded = true;
        break;
      }
      if (col.hitHuman) {
        humanRayHits += 1;
        break;
      }
      if (col.hitTwoHighWall) {
        twoHighWallHits += 1;
        break;
      }
    }
  }

  if (nearUnloaded) {
    return { protected: true, detail: 'unloaded_enclosure_unknown' };
  }
  if (humanRayHits >= 3) {
    return { protected: true, detail: 'enclosure_perimeter' };
  }
  if (humanRayHits >= 1 && (humanRayHits + twoHighWallHits >= 3 || raySawUnloaded)) {
    return {
      protected: true,
      detail: raySawUnloaded ? 'unloaded_enclosure_unknown' : 'walled_pen',
    };
  }

  // Bounded 2D BFS containment check within radius 10 around animal foot
  const visited = new Set<string>([`${fx},${fz}`]);
  const queue: Array<readonly [number, number]> = [[fx, fz]];
  let head = 0;
  let sawHumanBarrier = humanRayHits > 0;
  let escapedOnLoadedRing = false;
  let bfsSawUnloaded = false;

  while (head < queue.length && visited.size < ENCLOSURE_BFS_MAX_VISITED) {
    const [cx, cz] = queue[head]!;
    head += 1;
    if (Math.max(Math.abs(cx - fx), Math.abs(cz - fz)) >= ENCLOSURE_SCAN_RADIUS) {
      escapedOnLoadedRing = true;
      if (sawHumanBarrier) break;
      continue;
    }

    for (const [dx, dz] of dirs) {
      const nx = cx + dx;
      const nz = cz + dz;
      const key = `${nx},${nz}`;
      if (visited.has(key)) continue;
      visited.add(key);

      const col = columnHasEnclosureBarrier(bot, nx, baseY, nz);
      if (col.hitUnloaded) {
        bfsSawUnloaded = true;
        if (Math.max(Math.abs(nx - fx), Math.abs(nz - fz)) <= 4) {
          return { protected: true, detail: 'unloaded_enclosure_unknown' };
        }
        continue;
      }
      if (col.hitHuman) {
        sawHumanBarrier = true;
        continue;
      }
      if (col.hitTwoHighWall) {
        continue;
      }
      queue.push([nx, nz]);
    }
  }

  if (sawHumanBarrier && !escapedOnLoadedRing) {
    return {
      protected: true,
      detail: bfsSawUnloaded ? 'unloaded_enclosure_unknown' : 'enclosed_bfs',
    };
  }

  return { protected: false, detail: 'open_wild' };
}

function getEntityAliveState(
  entity: unknown,
  normalizedSpecies = '',
  bot?: McBotLike | null,
): boolean {
  const obj = asObject(entity);
  if (obj === null) return false;
  if (readProp(obj, 'isValid') === false) return false;
  const hp = readEntityHealth(obj, normalizedSpecies, bot);
  if (hp !== null && hp <= 0) return false;
  return true;
}

/**
 * 对单个实体执行完整的四重狩猎硬护栏判定与视线可达检查。
 */
export function evaluateWildFoodCandidate(
  bot: McBotLike,
  entity: unknown,
  hooks?: HuntingHooks,
): WildFoodCandidateVerdict {
  const selfPos = bot.entity?.position ? normalizePos(bot.entity.position) : null;
  if (selfPos === null) {
    return { allowed: false, reason: 'invalid_entity', detail: 'self_position_missing' };
  }
  const obj = asObject(entity);
  if (obj === null) {
    return { allowed: false, reason: 'invalid_entity', detail: 'entity_null' };
  }

  const rawId = readProp(obj, 'id');
  const entityId =
    typeof rawId === 'number' && Number.isFinite(rawId) ? Math.trunc(rawId) : Number.NaN;
  if (!Number.isFinite(entityId)) {
    return { allowed: false, reason: 'invalid_entity', detail: 'entity_id_missing' };
  }

  const selfObj = bot.entity ? asObject(bot.entity) : null;
  const selfId = selfObj !== null ? readProp(selfObj, 'id') : undefined;
  if (typeof selfId === 'number' && selfId === entityId) {
    return { allowed: false, reason: 'blocked_entity_class', detail: 'self_entity' };
  }

  const pos = normalizePos(readProp(obj, 'position'));
  if (pos === null) {
    return { allowed: false, reason: 'invalid_entity', detail: 'entity_position_invalid' };
  }

  const rawType = readProp(obj, 'type');
  const typeStr = typeof rawType === 'string' ? rawType.trim().toLowerCase() : null;
  const rawName = readProp(obj, 'name');
  const nameStr = typeof rawName === 'string' ? rawName.trim() : null;
  const username = readProp(obj, 'username');

  if (typeStr === 'player' || (typeof username === 'string' && username.trim().length > 0)) {
    return { allowed: false, reason: 'blocked_entity_class', detail: 'player' };
  }
  if (
    typeStr === 'object' ||
    typeStr === 'orb' ||
    typeStr === 'other' ||
    typeStr === 'global' ||
    typeStr === 'projectile'
  ) {
    return { allowed: false, reason: 'blocked_entity_class', detail: typeStr };
  }

  const entityClass = classifyMcEntity({ type: typeStr, name: nameStr });
  if (entityClass === 'player' || entityClass === 'knownAlly' || entityClass === 'hostileMob') {
    return { allowed: false, reason: 'blocked_entity_class', detail: entityClass };
  }

  const species = normalizeMcBlockName(nameStr);
  if (!species || HOSTILE_MOB_NAMES.has(species)) {
    return { allowed: false, reason: 'blocked_entity_class', detail: species || 'unnamed' };
  }
  if (!getEntityAliveState(obj, species, bot)) {
    return { allowed: false, reason: 'invalid_entity', detail: 'entity_dead_or_invalid' };
  }
  if (!isWildFoodAnimalName(species)) {
    return { allowed: false, reason: 'not_wild_food_animal', detail: species };
  }

  // Guardrail (b): ownership, NBT naming, vehicle/passengers leash/mount, tamed, saddle, baby/bucket
  if (hooks?.ignoreDanger !== true) {
    if (isCustomNamedEntity(obj, species, bot)) {
      return {
        allowed: false,
        reason: 'protected_ownership',
        detail: appendIgnoreDangerHint(`目标 ${species} 带有自定义命名，默认受保护不能狩猎`),
      };
    }
    if (isLeashedOrTamedEntity(obj, species, bot)) {
      return {
        allowed: false,
        reason: 'protected_ownership',
        detail: appendIgnoreDangerHint(`目标 ${species} 为驯服/拴绳/有主或幼年个体，默认受保护不能狩猎`),
      };
    }
  }

  // Guardrail (d): O(1) autonomy radius boundary BEFORE expensive 480-node livestock BFS or raycast
  if (hooks?.checkWithinRadius) {
    const radiusCheck = hooks.checkWithinRadius(pos);
    if (!radiusCheck.ok) {
      return {
        allowed: false,
        reason: 'out_of_autonomy_radius',
        detail: radiusCheck.detail ?? 'out_of_autonomy_radius',
      };
    }
  }

  // Fast physical horizon ceiling matching hasClearWalkSight (>64m) before expensive BFS
  if (distanceTo(selfPos, pos) > 64) {
    return { allowed: false, reason: 'out_of_sight', detail: 'beyond_physical_sight_64' };
  }

  // Guardrail (c): fenced/walled/glass/iron-bars/trapdoor enclosure or roofed shelter (opt-out with host-bound ignoreDanger)
  if (hooks?.ignoreDanger !== true) {
    const enclosure = inspectLivestockProtection(bot, pos);
    if (enclosure.protected) {
      return {
        allowed: false,
        reason: 'protected_livestock',
        detail: appendIgnoreDangerHint(`目标 ${species} 处于围栏/棚屋圈养保护内 (${enclosure.detail})`),
      };
    }
  }

  // Filter deep-water / submerged fish unless caller opts in with allowDeepWater
  if (hooks?.allowDeepWater !== true && (species === 'salmon' || species === 'cod') && typeof bot.blockAt === 'function') {
    const fx = Math.floor(pos.x);
    const fy = Math.floor(pos.y);
    const fz = Math.floor(pos.z);
    const isWaterBlk = (b: McBlockView | null): boolean => {
      if (b === null) return false;
      const bn = normalizeMcBlockName(b.name);
      return bn === 'water' || bn === 'flowing_water';
    };
    const feetBlk = readBlockSafe(bot, fx, fy, fz);
    const headBlk = readBlockSafe(bot, fx, fy + 1, fz);
    const below1Blk = readBlockSafe(bot, fx, fy - 1, fz);
    const below2Blk = readBlockSafe(bot, fx, fy - 2, fz);
    const submergedBelowSurface = isWaterBlk(feetBlk) && isWaterBlk(headBlk);
    const deepWaterBelowFeet =
      isWaterBlk(feetBlk) &&
      isWaterBlk(below1Blk) &&
      isWaterBlk(below2Blk) &&
      pos.y < selfPos.y - 0.5;
    if (submergedBelowSurface || deepWaterBelowFeet) {
      return { allowed: false, reason: 'unreachable_deep_water', detail: 'deep_water_fish' };
    }
  }

  // Anti-xray sight filter when world blocks are available around self
  if (
    typeof bot.blockAt === 'function' &&
    readBlockSafe(bot, Math.floor(selfPos.x), Math.floor(selfPos.y), Math.floor(selfPos.z)) !== null &&
    !hasClearWalkSight(bot, selfPos, pos)
  ) {
    return { allowed: false, reason: 'out_of_sight', detail: 'occluded_or_underground' };
  }

  const primaryDrop = WILD_ANIMAL_PRIMARY_DROP[species] ?? species;
  const dist = Number(distanceTo(selfPos, pos).toFixed(2));
  return {
    allowed: true,
    animal: {
      handle: String(entityId),
      entityId,
      species,
      primaryDrop,
      position: pos,
      distance: dist,
    },
  };
}

function normalizeSpeciesFilter(raw: string | readonly string[] | null | undefined): Set<string> | null {
  if (raw === null || raw === undefined) return null;
  const list = Array.isArray(raw) ? raw : [raw];
  const out = new Set<string>();
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const norm = normalizeMcBlockName(item);
    if (norm) out.add(norm);
  }
  return out.size > 0 ? out : null;
}

/**
 * 只读扫描周围符合全部安全护栏的可狩猎野外食用动物（按距离升序）。
 */
export function scanWildFoodAnimals(
  bot: McBotLike | null | undefined,
  options?: ScanWildFoodOptions,
): WildFoodScanResult {
  const emptyBlocked: WildFoodScanBlockedSummary = {
    protectedLivestock: 0,
    protectedOwnership: 0,
    blockedSpeciesOrClass: 0,
    outOfRadius: 0,
    outOfSight: 0,
    nearOutOfSight: 0,
  };
  const selfPos = bot?.entity?.position ? normalizePos(bot.entity.position) : null;
  if (!bot || selfPos === null) {
    return {
      animals: [],
      blocked: emptyBlocked,
      nearestCreeperDistance: null,
      nearestHostileDistance: null,
    };
  }

  const rawMaxDist = options?.maxDistance;
  const maxDistance =
    typeof rawMaxDist === 'number' && Number.isFinite(rawMaxDist) && rawMaxDist > 0
      ? clampFinite(rawMaxDist, 64, 1, 64)
      : 64;
  const speciesFilter = normalizeSpeciesFilter(options?.species);
  const hostiles = scanNearbyHostiles(bot, { maxDistance: 16, includeCreepers: true });
  const nearestCreeper = hostiles.find((h) => h.isCreeper) ?? null;
  const nearestHostile = hostiles[0] ?? null;

  const entities = bot.entities ? Object.values(bot.entities) : [];
  const animals: ScannedWildFoodAnimal[] = [];
  let protectedLivestock = 0;
  let protectedOwnership = 0;
  let blockedSpeciesOrClass = 0;
  let outOfRadius = 0;
  let outOfSight = 0;
  let nearOutOfSight = 0;
  let unreachableDeepWater = 0;

  for (const entity of entities) {
    const obj = asObject(entity);
    if (obj === null) continue;
    const ePos = normalizePos(readProp(obj, 'position'));
    if (ePos === null) continue;
    const dist = distanceTo(selfPos, ePos);
    if (dist > maxDistance) continue;

    const rawName = readProp(obj, 'name');
    const normName = typeof rawName === 'string' ? normalizeMcBlockName(rawName) : '';
    if (speciesFilter !== null) {
      if (!normName || !speciesFilter.has(normName)) continue;
    }

    const verdict = evaluateWildFoodCandidate(bot, obj, options?.hooks);
    if (verdict.allowed) {
      animals.push(verdict.animal);
    } else if (verdict.reason === 'protected_livestock') {
      protectedLivestock += 1;
    } else if (verdict.reason === 'protected_ownership') {
      protectedOwnership += 1;
    } else if (verdict.reason === 'out_of_autonomy_radius') {
      outOfRadius += 1;
    } else if (verdict.reason === 'out_of_sight') {
      outOfSight += 1;
      if (dist <= 16 && normName !== 'salmon' && normName !== 'cod') {
        nearOutOfSight += 1;
      }
    } else if (verdict.reason === 'unreachable_deep_water') {
      unreachableDeepWater += 1;
    } else if (
      verdict.reason === 'blocked_entity_class' ||
      verdict.reason === 'not_wild_food_animal'
    ) {
      blockedSpeciesOrClass += 1;
    }
  }

  animals.sort((a, b) => a.distance - b.distance);

  return {
    animals,
    blocked: {
      protectedLivestock,
      protectedOwnership,
      blockedSpeciesOrClass,
      outOfRadius,
      outOfSight,
      nearOutOfSight,
      ...(unreachableDeepWater > 0 ? { unreachableDeepWater } : {}),
    },
    nearestCreeperDistance: nearestCreeper ? nearestCreeper.distance : null,
    nearestHostileDistance: nearestHostile ? nearestHostile.distance : null,
  };
}

function chooseBestMeleeWeapon(bot: McBotLike): InventoryToolEntry | null {
  const summary = summarizeInventory(bot);
  const rankTier = (tier: string): number => {
    if (tier === 'netherite') return 6;
    if (tier === 'diamond') return 5;
    if (tier === 'iron') return 4;
    if (tier === 'stone') return 3;
    if (tier === 'gold') return 2;
    return 1;
  };
  const candidates = summary.tools.filter(
    (t) => (t.category === 'sword' || t.category === 'axe') && !isProtectedLowDurabilityTool(t),
  );
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    if (a.category !== b.category) return a.category === 'sword' ? -1 : 1;
    return rankTier(b.tier) - rankTier(a.tier);
  });
  return candidates[0] ?? null;
}

async function runGuardedCall<T>(
  work: () => Promise<T>,
  timeoutMs: number,
  ctx: PrimitiveContext,
): Promise<
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly interrupted: boolean; readonly reason: string }
> {
  const budget = Math.max(50, Math.min(timeoutMs, ctx.remainingMs));
  let timer: ReturnType<typeof setTimeout> | null = null;
  let poll: ReturnType<typeof setInterval> | null = null;
  try {
    const value = await Promise.race<T>([
      work(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('__HUNT_TIMEOUT__')), budget);
        poll = setInterval(() => {
          const alive = ctx.checkAlive();
          if (!alive.ok) reject(new Error(`__HUNT_ABORT__:${alive.reason}`));
        }, 50);
      }),
    ]);
    const postAlive = ctx.checkAlive();
    if (!postAlive.ok) return { ok: false, interrupted: true, reason: postAlive.reason };
    return { ok: true, value };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.startsWith('__HUNT_ABORT__:')) {
      return { ok: false, interrupted: true, reason: msg.slice('__HUNT_ABORT__:'.length) || 'interrupted' };
    }
    const alive = ctx.checkAlive();
    if (!alive.ok) return { ok: false, interrupted: true, reason: alive.reason };
    if (msg === '__HUNT_TIMEOUT__') return { ok: false, interrupted: false, reason: 'action_timeout' };
    return { ok: false, interrupted: false, reason: msg };
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (poll !== null) clearInterval(poll);
  }
}

function clampCtxBudget(ctx: PrimitiveContext, deadlineAt: number): PrimitiveContext {
  return {
    ...(ctx.entityId !== undefined ? { entityId: ctx.entityId } : {}),
    get remainingMs(): number {
      return Math.max(0, Math.min(ctx.remainingMs, deadlineAt - Date.now()));
    },
    now: ctx.now,
    ...(ctx.resolveEntityPosition !== undefined
      ? { resolveEntityPosition: ctx.resolveEntityPosition }
      : {}),
    checkAlive: ctx.checkAlive,
  };
}

async function waitTicksGuarded(
  bot: McBotLike,
  ctx: PrimitiveContext,
  totalTicks: number,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  let remaining = Math.max(0, Math.trunc(totalTicks));
  while (remaining > 0) {
    const alive = ctx.checkAlive();
    if (!alive.ok) return { ok: false, reason: alive.reason };
    if (ctx.remainingMs <= 0) return { ok: false, reason: 'timeout' };
    const step = Math.min(2, remaining);
    if (typeof bot.waitForTicks === 'function') {
      const res = await runGuardedCall(() => bot.waitForTicks(step), 300, ctx);
      if (!res.ok && res.interrupted) return { ok: false, reason: res.reason };
    } else {
      await new Promise((r) => setTimeout(r, step * 50));
    }
    remaining -= step;
  }
  const aliveEnd = ctx.checkAlive();
  return aliveEnd.ok ? { ok: true } : { ok: false, reason: aliveEnd.reason };
}

async function equipWeaponGuarded(
  bot: McBotLike,
  ctx: PrimitiveContext,
): Promise<{ readonly weaponName: string | null; readonly interruptedReason: string | null }> {
  const bestWeapon = chooseBestMeleeWeapon(bot);
  if (bestWeapon === null || bot.heldItem?.name === bestWeapon.name) {
    return { weaponName: bestWeapon?.name ?? null, interruptedReason: null };
  }
  const res = await runGuardedCall(
    () => bot.equip(bestWeapon.rawItem, 'hand'),
    EQUIP_TIMEOUT_MS,
    ctx,
  );
  if (!res.ok) {
    return {
      weaponName: null,
      interruptedReason: res.interrupted ? res.reason : null,
    };
  }
  return { weaponName: bestWeapon.name, interruptedReason: null };
}

function dominantBlockedReason(blocked: WildFoodScanBlockedSummary): string {
  if (blocked.protectedLivestock > 0) return 'protected_livestock';
  if (blocked.protectedOwnership > 0) return 'protected_ownership';
  if (blocked.outOfRadius > 0) return 'out_of_autonomy_radius';
  if (blocked.outOfSight > 0) return 'out_of_sight';
  if (blocked.blockedSpeciesOrClass > 0) return 'not_wild_food_animal';
  return 'no_huntable_animal';
}

function parseEntityLookup(bot: McBotLike, handle: string): unknown | null {
  const id = Number(handle);
  if (Number.isFinite(id) && typeof bot.entityById === 'function') {
    const direct = bot.entityById(id);
    if (direct != null) return direct;
  }
  if (bot.entities) {
    if (bot.entities[handle] != null) return bot.entities[handle];
    for (const ent of Object.values(bot.entities)) {
      const obj = asObject(ent);
      if (obj !== null && String(readProp(obj, 'id')) === handle) {
        return ent;
      }
    }
  }
  return null;
}

function checkEnvironmentSafeToHunt(
  bot: McBotLike,
  minHp: number,
  creeperSafeDist: number,
  hostileSafeDist: number,
  targetPos?: BlockPos | null,
): { readonly safe: true } | { readonly safe: false; readonly reason: string; readonly detail: Record<string, Json> } {
  if (minHp > 0 && typeof bot.health === 'number' && Number.isFinite(bot.health) && bot.health <= minHp) {
    return {
      safe: false,
      reason: 'low_health',
      detail: { health: bot.health, minHp },
    };
  }
  if (creeperSafeDist <= 0 && hostileSafeDist <= 0) {
    return { safe: true };
  }
  const hostiles = scanNearbyHostiles(bot, {
    maxDistance: Math.max(creeperSafeDist, hostileSafeDist, 12),
    includeCreepers: true,
  });
  const selfPos = bot.entity?.position ? normalizePos(bot.entity.position) : null;
  for (const h of hostiles) {
    if (selfPos !== null && Math.abs(h.position.y - selfPos.y) >= 4.5) {
      continue;
    }
    if (h.isCreeper) {
      const distToTarget = targetPos ? distanceTo(h.position, targetPos) : Number.POSITIVE_INFINITY;
      if (h.distance <= creeperSafeDist || distToTarget <= creeperSafeDist) {
        return {
          safe: false,
          reason: 'creeper_nearby',
          detail: { distance: h.distance, handle: h.handle },
        };
      }
    } else if (h.distance <= hostileSafeDist) {
      return {
        safe: false,
        reason: 'hostile_nearby',
        detail: { hostile: h.name, distance: h.distance, handle: h.handle },
      };
    }
  }
  return { safe: true };
}

interface ParsedHuntParams {
  readonly explicitHandle: string;
  readonly maxKills: number;
  readonly maxDistance: number | undefined;
  readonly minHp: number;
  readonly creeperSafeDist: number;
  readonly hostileSafeDist: number;
  readonly speciesFilter: string | readonly string[] | null;
  readonly allowDeepWater: boolean;
}

function parseHuntParams(input: Json): ParsedHuntParams {
  const obj = asObject(input);
  const explicitHandle =
    obj !== null && typeof readProp(obj, 'handle') === 'string'
      ? String(readProp(obj, 'handle')).trim()
      : '';
  const rawSpecies = obj ? readProp(obj, 'species') : undefined;
  const speciesFilter =
    typeof rawSpecies === 'string'
      ? rawSpecies
      : Array.isArray(rawSpecies)
        ? rawSpecies.filter((s): s is string => typeof s === 'string')
        : null;
  const rawMaxDist = obj ? readProp(obj, 'maxDistance') : undefined;
  const parsedMaxDist =
    typeof rawMaxDist === 'number' && Number.isFinite(rawMaxDist) && rawMaxDist > 0
      ? clampFinite(rawMaxDist, 64, 1, 64)
      : undefined;
  return {
    explicitHandle,
    maxKills: Math.trunc(
      clampFinite(obj ? readProp(obj, 'maxKills') : undefined, DEFAULT_HUNT_MAX_KILLS, 1, HUNT_MAX_KILLS_CAP),
    ),
    maxDistance: parsedMaxDist,
    // Lock lower safety thresholds even against custom script overrides
    minHp: clampFinite(obj ? readProp(obj, 'minHp') : undefined, DEFAULT_HUNT_MIN_HP, MIN_HUNT_HP_FLOOR, 20),
    creeperSafeDist: clampFinite(
      obj ? readProp(obj, 'creeperSafeDistance') : undefined,
      DEFAULT_CREEPER_SAFE_DISTANCE,
      MIN_CREEPER_SAFE_DISTANCE,
      16,
    ),
    hostileSafeDist: clampFinite(
      obj ? readProp(obj, 'hostileSafeDistance') : undefined,
      DEFAULT_HOSTILE_SAFE_DISTANCE,
      MIN_HOSTILE_SAFE_DISTANCE,
      12,
    ),
    speciesFilter,
    allowDeepWater: obj ? readProp(obj, 'allowDeepWater') === true : false,
  };
}

function selectNextHuntCandidate(
  bot: McBotLike,
  params: ParsedHuntParams,
  skippedHandles: ReadonlySet<string>,
  hooks?: HuntingHooks,
):
  | { readonly found: true; readonly animal: ScannedWildFoodAnimal }
  | { readonly found: false; readonly outcome: 'invalidated' | 'failure'; readonly reason: string; readonly detail: Record<string, Json> } {
  if (params.explicitHandle) {
    if (skippedHandles.has(params.explicitHandle)) {
      return { found: false, outcome: 'failure', reason: 'target_unreachable', detail: {} };
    }
    const explicitEntity = parseEntityLookup(bot, params.explicitHandle);
    if (explicitEntity === null) {
      return { found: false, outcome: 'invalidated', reason: 'entity_missing', detail: {} };
    }
    const verdict = evaluateWildFoodCandidate(bot, explicitEntity, hooks);
    if (!verdict.allowed) {
      return {
        found: false,
        outcome: 'failure',
        reason: verdict.reason,
        detail: { handle: params.explicitHandle, detail: verdict.detail },
      };
    }
    return { found: true, animal: verdict.animal };
  }

  const scan = scanWildFoodAnimals(bot, {
    maxDistance: params.maxDistance,
    species: params.speciesFilter,
    hooks,
  });
  const candidate = scan.animals.find((a) => !skippedHandles.has(a.handle)) ?? null;
  if (candidate === null) {
    const reason = dominantBlockedReason(scan.blocked);
    const hintDetail =
      reason === 'protected_livestock' || reason === 'protected_ownership'
        ? appendIgnoreDangerHint('附近动物均处于圈养围栏/有主保护状态')
        : undefined;
    return {
      found: false,
      outcome: 'failure',
      reason,
      detail: {
        blocked: scan.blocked as unknown as Json,
        ...(hintDetail !== undefined ? { detail: hintDetail } : {}),
      },
    };
  }
  return { found: true, animal: candidate };
}

async function pursueAndKillTarget(
  bot: McBotLike,
  candidate: ScannedWildFoodAnimal,
  params: ParsedHuntParams,
  ctx: PrimitiveContext,
  deadlineAt: number,
  hooks?: HuntingHooks,
): Promise<
  | { readonly status: 'killed'; readonly finalPosition: BlockPos }
  | { readonly status: 'interrupted'; readonly reason: string }
  | { readonly status: 'failed'; readonly reason: string }
> {
  let canCreditKill = false;
  let latestPos = candidate.position;
  let consecutiveNoDamage = 0;
  const maxSwings = 14;
  const chaseInterruptReasons = new Set([
    'recovering',
    'manual_halt',
    'halted',
    'halt',
    'aborted',
    'call-timeout',
    'interrupted',
    'reflex-active',
    'disposed',
    'respawning',
  ]);
  const chaseBlockReasons = new Set([...chaseInterruptReasons, 'out_of_autonomy_radius']);
  const hasFollowHook = typeof hooks?.followEntity === 'function';
  const hasMoveHook = hasFollowHook || typeof hooks?.moveNear === 'function';
  const meleeRange = hasMoveHook ? HUNT_LIVE_MELEE_RANGE : HUNT_MELEE_RANGE;
  const chaseTarget = async (
    targetPos: BlockPos,
    timeoutMs: number,
  ): Promise<{ readonly ok: boolean; readonly reason?: string }> => {
    if (hasFollowHook) {
      return await hooks!.followEntity!(candidate.handle, 2.0, timeoutMs);
    }
    return await hooks!.moveNear!(targetPos, 1.8, timeoutMs);
  };

  for (let swing = 0; swing < maxSwings; swing += 1) {
    const alive = ctx.checkAlive();
    if (!alive.ok) return { status: 'interrupted', reason: alive.reason };
    if (Date.now() >= deadlineAt) return { status: 'interrupted', reason: 'timeout' };

    const ent = parseEntityLookup(bot, candidate.handle);
    if (ent === null || !getEntityAliveState(ent, candidate.species, bot)) {
      return canCreditKill ? { status: 'killed', finalPosition: latestPos } : { status: 'failed', reason: 'entity_missing' };
    }

    const recheck = evaluateWildFoodCandidate(bot, ent, hooks);
    if (!recheck.allowed) return { status: 'failed', reason: recheck.reason };
    latestPos = recheck.animal.position;

    const envBeforeMove = checkEnvironmentSafeToHunt(
      bot,
      params.minHp,
      params.creeperSafeDist,
      params.hostileSafeDist,
      latestPos,
    );
    if (!envBeforeMove.safe) return { status: 'failed', reason: envBeforeMove.reason };

    const selfNow = bot.entity?.position ? normalizePos(bot.entity.position) : null;
    if (selfNow === null) return { status: 'failed', reason: 'self_position_missing' };

    const remainingBudgetMs = (): number => Math.max(0, Math.min(ctx.remainingMs, deadlineAt - Date.now()));
    const guardedCtx = clampCtxBudget(ctx, deadlineAt);

    if (distanceTo(selfNow, latestPos) > meleeRange) {
      if (!hasMoveHook) {
        return { status: 'failed', reason: 'target_too_far' };
      }
      const moveBudget = remainingBudgetMs();
      if (moveBudget < 150) {
        return { status: 'interrupted', reason: 'timeout' };
      }
      const moveRes = await chaseTarget(latestPos, Math.min(12000, moveBudget));
      const aliveAfterMove = ctx.checkAlive();
      if (!aliveAfterMove.ok) return { status: 'interrupted', reason: aliveAfterMove.reason };
      if (!moveRes.ok) {
        if (canCreditKill && !chaseBlockReasons.has(moveRes.reason ?? '')) {
          const postChaseEnt = parseEntityLookup(bot, candidate.handle);
          if (postChaseEnt === null || !getEntityAliveState(postChaseEnt, candidate.species, bot)) {
            return { status: 'killed', finalPosition: latestPos };
          }
        }
        return { status: 'failed', reason: moveRes.reason ?? 'target_unreachable' };
      }
    }

    const postMoveEnt = parseEntityLookup(bot, candidate.handle);
    if (postMoveEnt === null || !getEntityAliveState(postMoveEnt, candidate.species, bot)) {
      return canCreditKill ? { status: 'killed', finalPosition: latestPos } : { status: 'failed', reason: 'entity_missing' };
    }

    const postVerdict = evaluateWildFoodCandidate(bot, postMoveEnt, hooks);
    if (!postVerdict.allowed) return { status: 'failed', reason: postVerdict.reason };
    latestPos = postVerdict.animal.position;

    // Mandatory post-chase safety re-check before swinging
    const envBeforeSwing = checkEnvironmentSafeToHunt(
      bot,
      params.minHp,
      params.creeperSafeDist,
      params.hostileSafeDist,
      latestPos,
    );
    if (!envBeforeSwing.safe) return { status: 'failed', reason: envBeforeSwing.reason };

    const selfAfter = bot.entity?.position ? normalizePos(bot.entity.position) : null;
    if (selfAfter === null) return { status: 'failed', reason: 'self_position_missing' };
    if (distanceTo(selfAfter, latestPos) > meleeRange) {
      if (swing < maxSwings - 1 && hasMoveHook) {
        const waitRem = remainingBudgetMs();
        if (waitRem < 80) return { status: 'interrupted', reason: 'timeout' };
        const retryWait = await waitTicksGuarded(bot, guardedCtx, 4);
        if (!retryWait.ok) return { status: 'interrupted', reason: retryWait.reason };
        continue;
      }
      return { status: 'failed', reason: 'target_too_far' };
    }

    const healthBefore = readEntityHealth(postMoveEnt, candidate.species, bot);
    if (typeof bot.lookAt === 'function') {
      const lookBudget = remainingBudgetMs();
      if (lookBudget < 80) return { status: 'interrupted', reason: 'timeout' };
      const aimOffsetY =
        candidate.species === 'salmon' || candidate.species === 'cod' ? 0.15 : 0.6;
      const lookRes = await runGuardedCall(
        () => bot.lookAt!(toVec3(bot, { x: latestPos.x, y: latestPos.y + aimOffsetY, z: latestPos.z }), true),
        Math.min(LOOK_TIMEOUT_MS, lookBudget),
        guardedCtx,
      );
      if (!lookRes.ok && lookRes.interrupted) {
        return { status: 'interrupted', reason: lookRes.reason };
      }
    }

    const alivePreSwing = ctx.checkAlive();
    if (!alivePreSwing.ok) return { status: 'interrupted', reason: alivePreSwing.reason };

    const atkBudget = remainingBudgetMs();
    if (atkBudget < 80) return { status: 'interrupted', reason: 'timeout' };
    const atkRes = await runGuardedCall(
      () => bot.attack(postMoveEnt),
      Math.min(ATTACK_TIMEOUT_MS, atkBudget),
      guardedCtx,
    );
    if (!atkRes.ok) {
      return atkRes.interrupted
        ? { status: 'interrupted', reason: atkRes.reason }
        : { status: 'failed', reason: atkRes.reason };
    }
    canCreditKill = true;

    const afterEnt = parseEntityLookup(bot, candidate.handle);
    if (afterEnt === null || !getEntityAliveState(afterEnt, candidate.species, bot)) {
      return { status: 'killed', finalPosition: latestPos };
    }

    const postWaitRem = remainingBudgetMs();
    if (postWaitRem < 80) {
      return { status: 'interrupted', reason: 'timeout' };
    }
    const waitShort = await waitTicksGuarded(bot, guardedCtx, 5);
    if (!waitShort.ok) return { status: 'interrupted', reason: waitShort.reason };

    const midEnt = parseEntityLookup(bot, candidate.handle);
    if (midEnt === null || !getEntityAliveState(midEnt, candidate.species, bot)) {
      return { status: 'killed', finalPosition: latestPos };
    }
    if (healthBefore !== null) {
      const midHealth = readEntityHealth(midEnt, candidate.species, bot);
      if (midHealth !== null && midHealth >= healthBefore) {
        canCreditKill = false;
      }
    }
    const midEntObj = asObject(midEnt);
    const midPos = midEntObj !== null ? normalizePos(readProp(midEntObj, 'position')) : null;
    const selfMid = bot.entity?.position ? normalizePos(bot.entity.position) : null;
    if (midPos !== null && selfMid !== null && distanceTo(selfMid, midPos) > meleeRange && hasMoveHook) {
      const chaseRem = remainingBudgetMs();
      if (chaseRem >= 150) {
        const chaseRes = await chaseTarget(midPos, Math.min(650, chaseRem));
        const alivePostChase = ctx.checkAlive();
        if (!alivePostChase.ok) return { status: 'interrupted', reason: alivePostChase.reason };
        if (
          !chaseRes.ok &&
          chaseBlockReasons.has(chaseRes.reason ?? '')
        ) {
          const reason = chaseRes.reason ?? 'chase_blocked';
          return chaseInterruptReasons.has(reason)
            ? { status: 'interrupted', reason }
            : { status: 'failed', reason };
        }
      }
    } else {
      const waitTail = await waitTicksGuarded(bot, guardedCtx, 5);
      if (!waitTail.ok) return { status: 'interrupted', reason: waitTail.reason };
    }

    const settledEnt = parseEntityLookup(bot, candidate.handle);
    if (settledEnt === null || !getEntityAliveState(settledEnt, candidate.species, bot)) {
      const settledHp = settledEnt !== null ? readEntityHealth(settledEnt, candidate.species, bot) : null;
      const confirmedDead = settledHp !== null && settledHp <= 0;
      return canCreditKill || confirmedDead
        ? { status: 'killed', finalPosition: latestPos }
        : { status: 'failed', reason: 'entity_missing' };
    }

    if (healthBefore !== null) {
      const healthAfter = readEntityHealth(settledEnt, candidate.species, bot);
      if (healthAfter !== null && healthAfter < healthBefore) {
        canCreditKill = true;
        consecutiveNoDamage = 0;
      } else if (healthAfter !== null && healthAfter >= healthBefore) {
        canCreditKill = false;
        consecutiveNoDamage += 1;
        if (consecutiveNoDamage >= 2) {
          return { status: 'failed', reason: 'attack_no_damage' };
        }
      }
    }
  }

  return { status: 'failed', reason: 'attack_max_swings' };
}

/**
 * 引擎门控的受控野外食物动物狩猎原语：
 *   - 绝不借用 `attackHostileEntity`；
 *   - 最多连续击杀 `maxKills <= 8` 只野生无主白名单食物动物；
 *   - 超时或急停中断时诚实汇报已击杀明细 `targets` 与 `killedCount`。
 */
export function huntPassiveFood(
  bot: McBotLike,
  hooks?: HuntingHooks,
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  return async (input: Json, ctx: PrimitiveContext): Promise<PrimitiveResult> => {
    const aliveStart = ctx.checkAlive();
    if (!aliveStart.ok) return interrupted(aliveStart.reason);

    if (!bot.entity?.position) return invalidated('self_position_missing');

    const params = parseHuntParams(input);
    const envInit = checkEnvironmentSafeToHunt(
      bot,
      params.minHp,
      params.creeperSafeDist,
      params.hostileSafeDist,
      null,
    );
    if (!envInit.safe) {
      return failure(envInit.reason, { killedCount: 0, maxKills: params.maxKills, ...envInit.detail });
    }

    const killedTargets: Array<{ [key: string]: Json }> = [];
    const expectedDrops: Record<string, number> = {};
    const skippedHandles = new Set<string>();
    const deadlineAt = Date.now() + Math.max(500, Number.isFinite(ctx.remainingMs) ? ctx.remainingMs : 14_000);
    let lastFailureReason: string | null = null;
    let equippedWeaponName: string | null = null;

    while (killedTargets.length < params.maxKills) {
      const aliveLoop = ctx.checkAlive();
      if (!aliveLoop.ok) {
        return interrupted(aliveLoop.reason, {
          killedCount: killedTargets.length,
          maxKills: params.maxKills,
          targets: killedTargets,
          expectedDrops,
        });
      }
      if (Date.now() >= deadlineAt) {
        return interrupted('timeout', {
          killedCount: killedTargets.length,
          maxKills: params.maxKills,
          targets: killedTargets,
          expectedDrops,
        });
      }

      const envCheck = checkEnvironmentSafeToHunt(
        bot,
        params.minHp,
        params.creeperSafeDist,
        params.hostileSafeDist,
        null,
      );
      if (!envCheck.safe) {
        lastFailureReason = envCheck.reason;
        if (killedTargets.length > 0) break;
        return failure(envCheck.reason, { killedCount: 0, maxKills: params.maxKills, ...envCheck.detail });
      }

      const effectiveHooks: HuntingHooks | undefined = params.allowDeepWater
        ? {
            ...hooks,
            allowDeepWater: true,
          }
        : hooks;
      const pick = selectNextHuntCandidate(bot, params, skippedHandles, effectiveHooks);
      if (!pick.found) {
        if (killedTargets.length > 0) break;
        const finalReason = lastFailureReason ?? pick.reason;
        if (pick.outcome === 'invalidated' && lastFailureReason === null) {
          return invalidated(finalReason);
        }
        return failure(finalReason, { killedCount: 0, maxKills: params.maxKills, ...pick.detail });
      }

      const equipOut = await equipWeaponGuarded(bot, ctx);
      if (equipOut.interruptedReason !== null) {
        return interrupted(equipOut.interruptedReason, {
          killedCount: killedTargets.length,
          maxKills: params.maxKills,
          targets: killedTargets,
          expectedDrops,
        });
      }
      if (equipOut.weaponName !== null) equippedWeaponName = equipOut.weaponName;

      const huntOutcome = await pursueAndKillTarget(bot, pick.animal, params, ctx, deadlineAt, effectiveHooks);
      if (huntOutcome.status === 'interrupted') {
        return interrupted(huntOutcome.reason, {
          killedCount: killedTargets.length,
          maxKills: params.maxKills,
          targets: killedTargets,
          expectedDrops,
        });
      }
      if (huntOutcome.status === 'killed') {
        killedTargets.push({
          handle: pick.animal.handle,
          species: pick.animal.species,
          primaryDrop: pick.animal.primaryDrop,
          position: {
            x: huntOutcome.finalPosition.x,
            y: huntOutcome.finalPosition.y,
            z: huntOutcome.finalPosition.z,
          },
        });
        expectedDrops[pick.animal.primaryDrop] = (expectedDrops[pick.animal.primaryDrop] ?? 0) + 1;
      } else {
        lastFailureReason = huntOutcome.reason;
        skippedHandles.add(pick.animal.handle);
      }

      if (params.explicitHandle) break;
    }

    if (killedTargets.length === 0) {
      return failure(lastFailureReason ?? 'no_huntable_animal', {
        killedCount: 0,
        maxKills: params.maxKills,
      });
    }

    return success({
      killedCount: killedTargets.length,
      maxKills: params.maxKills,
      weaponUsed: equippedWeaponName,
      targets: killedTargets,
      expectedDrops,
      stoppedReason:
        killedTargets.length >= params.maxKills
          ? 'max_kills_reached'
          : lastFailureReason ?? 'area_cleared',
    });
  };
}
