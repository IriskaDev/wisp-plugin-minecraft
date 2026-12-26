/**
 * Minecraft P1 环境致命危险探测、脱险原语与自然语言观察格式化器。
 *
 * 覆盖四类高危场景：
 *   1. 岩浆 / 着火 / 岩浆块急救（`escape-lava-fire`）
 *   2. 水下缺氧上浮换气（`surface-water`，支持顶盖绕行）
 *   3. 方块窒息脱困（零破坏优先 `step-out-suffocation` + 落砂窄授权 `clear-suffocating-block`）
 *   4. 苦力怕近身 / 蓄爆扇形快撤（`flee-creeper`，0°/±45°/±90° 避崖避火拉开至 >= 7 格）
 *
 * 硬纪律：
 *   - `src/primitives/` 下零 `as never` 强转，扩展字段一律通过只读类型守卫与 `Reflect.get` 收窄；
 *   - 所有持续控制循环均以 <= 50ms 切片检查 `ctx.checkAlive()`，急停时在 `finally` 释放全部控制态；
 *   - `clear-suffocating-block` 仅允许落砂白名单，且必须通过 `McSupervisor.checkDigAllowed` 门控。
 */

import { BlockSemanticsAdapter } from '../cerebellum/adapter/index.js';
import { WaterEscapeMachine } from '../cerebellum/recovery/water-escape.js';
import type {
  BuildingProtectionClassifierLike,
  DigSafetyEvaluatorLike,
  ProtectedZoneRegistryLike,
} from '../cerebellum/types.js';
import { normalizeMcBlockName, type SupervisorGuardResult } from '../runtime/supervisor.js';
import type { MoveContext } from './movement.js';
import { isValidPosition, type Json, type PrimitiveResult } from './types.js';
import {
  HAZARDOUS_MOVE_BLOCKS,
  digBlock,
  isCreeperIgnited,
  readBlockOpenState,
  scanNearbyHostiles,
  toVec3,
  type BlockPos,
  type McBlockView,
  type McBotLike,
} from './world.js';

export { isCreeperIgnited };

/** 岩浆方块集合。 */
export const LAVA_BLOCKS: ReadonlySet<string> = new Set(['lava', 'flowing_lava']);

/** 火焰与高温方块集合。 */
export const FIRE_HEAT_BLOCKS: ReadonlySet<string> = new Set([
  'fire',
  'soul_fire',
  'campfire',
  'soul_campfire',
  'magma_block',
]);

/** 岩浆与火源并集。 */
export const LAVA_FIRE_BLOCKS: ReadonlySet<string> = new Set([
  ...LAVA_BLOCKS,
  ...FIRE_HEAT_BLOCKS,
]);

/** 水体方块集合（含 4 种 MC 1.13+ 含水植物与气泡柱）。 */
export const WATER_BLOCKS: ReadonlySet<string> = new Set([
  'water',
  'flowing_water',
  'bubble_column',
  'seagrass',
  'tall_seagrass',
  'kelp',
  'kelp_plant',
]);

/** 窒息自挖严格允许的重力落砂方块精确名集合（不含 `*concrete_powder` 前缀匹配）。 */
export const SUFFOCATING_FALLING_BLOCKS: ReadonlySet<string> = new Set([
  'sand',
  'red_sand',
  'gravel',
  'suspicious_sand',
  'suspicious_gravel',
]);

const NON_SUFFOCATING_EXACT: ReadonlySet<string> = new Set([
  'air',
  'cave_air',
  'void_air',
  'water',
  'flowing_water',
  'bubble_column',
  'seagrass',
  'tall_seagrass',
  'kelp',
  'kelp_plant',
  'lava',
  'flowing_lava',
  'glass',
  'tinted_glass',
  'ice',
  'packed_ice',
  'blue_ice',
  'frosted_ice',
  'slime_block',
  'honey_block',
  'barrier',
  'beacon',
  'conduit',
  'torch',
  'wall_torch',
  'soul_torch',
  'soul_wall_torch',
  'redstone_torch',
  'redstone_wall_torch',
  'lantern',
  'soul_lantern',
  'vine',
  'ladder',
  'scaffolding',
  'cobweb',
  'glowstone',
  'sea_lantern',
  'shroomlight',
  'ochre_froglight',
  'verdant_froglight',
  'pearlescent_froglight',
]);

const NON_SUFFOCATING_SUFFIXES: readonly string[] = [
  '_leaves',
  '_glass',
  '_glass_pane',
  '_pane',
  '_slab',
  '_stairs',
  '_door',
  '_trapdoor',
  '_fence',
  '_fence_gate',
  '_wall',
  '_sign',
  '_hanging_sign',
  '_banner',
  '_carpet',
  '_bed',
  '_candle',
  '_rail',
  '_pressure_plate',
  '_button',
];

/** 四条 P1 环境与苦力怕危险通道 ID。 */
export const HAZARD_REFLEX_CHANNEL_IDS: ReadonlySet<string> = new Set([
  'on-lava-fire',
  'on-suffocating',
  'on-drowning',
  'on-creeper-fuse',
]);

/** 苦力怕默认触发距离（格）、蓄爆触发距离（格）与开阔地目标拉开距离（格）。 */
export const CREEPER_NEARBY_RADIUS = 6.5;
export const CREEPER_IGNITED_RADIUS = 8.0;
export const CREEPER_DESIRED_SEPARATION = 11.5;
export const DROWNING_OXYGEN_THRESHOLD = 8;

export interface LavaFireHazard {
  readonly kind: 'lava' | 'magma' | 'fire';
  readonly inLava: boolean;
  readonly onFire: boolean;
  readonly blockName: string;
  readonly selfPos: { readonly x: number; readonly y: number; readonly z: number };
}

export interface SuffocatingHazard {
  readonly headPos: BlockPos;
  readonly blockName: string;
  readonly crushable: boolean;
  readonly selfPos: { readonly x: number; readonly y: number; readonly z: number };
}

export interface DrowningHazard {
  readonly oxygenLevel: number;
  readonly ceilingBlocked: boolean;
  readonly selfPos: { readonly x: number; readonly y: number; readonly z: number };
}

export interface CreeperHazard {
  readonly handle: string;
  readonly distance: number;
  readonly ignited: boolean;
  readonly position: { readonly x: number; readonly y: number; readonly z: number };
}

export interface HazardSnapshot {
  readonly lavaFire: LavaFireHazard | null;
  readonly suffocating: SuffocatingHazard | null;
  readonly drowning: DrowningHazard | null;
  readonly creeper: CreeperHazard | null;
}

export interface HazardReflexHooks {
  readonly checkWithinAutonomyRadius?: (pos: BlockPos) => SupervisorGuardResult;
  readonly checkDigAllowed?: (pos: BlockPos, blockName: string | null) => SupervisorGuardResult;
  readonly breakNaturalIce?: (
    pos: BlockPos,
    block: McBlockView,
  ) => Promise<{ readonly ok: boolean; readonly reason?: string }>;
  readonly digBlock?: (
    pos: BlockPos,
    block: McBlockView,
  ) => Promise<{ readonly ok: boolean; readonly reason?: string }>;
  readonly safetyEvaluator?: DigSafetyEvaluatorLike & {
    readonly zones?: ProtectedZoneRegistryLike;
    readonly buildingClassifier?: BuildingProtectionClassifierLike;
  };
  readonly zones?: ProtectedZoneRegistryLike;
  readonly allowIceBreak?: boolean;
  /** P1 致命危险（岩浆/灼烧/溺水）本半径内无合法逃生点时允许越出自主半径保命（默认 true）。 */
  readonly allowRadiusEscapeOnLethal?: boolean;
  /** 判定头部窒息方块是否属于自身放置（允许在 suffocating 时自挖解困）。 */
  readonly isSelfPlaced?: (pos: BlockPos, blockName: string) => boolean;
  /** 窒息时允许破坏常见天然松软地形（dirt/grass_block/mud/clay/snow_block/*_leaves）。 */
  readonly allowNaturalSoftSuffocation?: boolean;
}

const HAZARD_SEMANTICS_ADAPTER = new BlockSemanticsAdapter();
const DEFAULT_WATER_ESCAPE_HELPER = new WaterEscapeMachine({
  semanticsAdapter: HAZARD_SEMANTICS_ADAPTER,
});

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function readProp(obj: unknown, key: string): unknown {
  if (obj === null || obj === undefined || typeof obj !== 'object') return undefined;
  return Reflect.get(obj, key);
}

function readBooleanProp(obj: unknown, key: string): boolean | null {
  const v = readProp(obj, key);
  return typeof v === 'boolean' ? v : null;
}

function readFiniteNumberProp(obj: unknown, key: string): number | null {
  const v = readProp(obj, key);
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function readMetadataSlot(entity: unknown, index: number): unknown {
  const meta = readProp(entity, 'metadata');
  if (meta === null || meta === undefined || typeof meta !== 'object') return undefined;
  if (Array.isArray(meta)) {
    return index >= 0 && index < meta.length ? meta[index] : undefined;
  }
  return Reflect.get(meta, String(index)) ?? Reflect.get(meta, index);
}

function safeBlockAt(bot: McBotLike, pos: BlockPos): McBlockView | null {
  try {
    return bot.blockAt(toVec3(bot, pos));
  } catch {
    return null;
  }
}

const PASSABLE_NON_SOLID_HAZARD_OK: ReadonlySet<string> = new Set([
  'torch',
  'wall_torch',
  'soul_torch',
  'soul_wall_torch',
  'redstone_torch',
  'redstone_wall_torch',
  'short_grass',
  'tall_grass',
  'fern',
  'large_fern',
  'dead_bush',
  'vine',
  'glow_lichen',
  'rail',
  'powered_rail',
  'detector_rail',
  'activator_rail',
  'lever',
]);

const SOFT_NATURAL_SUFFOCATING_NAMES: ReadonlySet<string> = new Set([
  'dirt',
  'grass_block',
  'coarse_dirt',
  'rooted_dirt',
  'podzol',
  'mud',
  'clay',
  'snow_block',
  'moss_block',
]);

function isSoftNaturalSuffocationBlock(name: string): boolean {
  const n = normalizeMcBlockName(name);
  return SOFT_NATURAL_SUFFOCATING_NAMES.has(n) || n.endsWith('_leaves');
}

function isBlockLitHeatHazard(block: McBlockView | null): boolean {
  if (block === null) return false;
  const norm = normalizeMcBlockName(block.name);
  if (!FIRE_HEAT_BLOCKS.has(norm)) return false;
  if (norm === 'campfire' || norm === 'soul_campfire') {
    if (typeof block.getProperties === 'function') {
      try {
        const lit = Reflect.get(block.getProperties(), 'lit');
        if (lit === false || lit === 'false') return false;
      } catch {
        /* ignore */
      }
    }
    const rawLit = Reflect.get(block as object, 'lit');
    if (rawLit === false || rawLit === 'false') return false;
  }
  return true;
}

function isSolidBlocking(block: McBlockView | null): boolean {
  if (block === null) return false;
  if (readBlockOpenState(block) === true) return false;
  return block.boundingBox === 'block';
}

function isPassableNonHazard(block: McBlockView | null): boolean {
  if (block === null) return false;
  const norm = normalizeMcBlockName(block.name);
  if (LAVA_BLOCKS.has(norm) || isBlockLitHeatHazard(block)) return false;
  if (WATER_BLOCKS.has(norm)) return false;
  if (norm !== 'campfire' && norm !== 'soul_campfire' && HAZARDOUS_MOVE_BLOCKS.has(norm)) {
    return false;
  }
  if (readBlockOpenState(block) === true) return true;
  if (block.boundingBox === 'empty') return true;
  if (norm.endsWith('_carpet') || norm.endsWith('_pressure_plate') || norm.endsWith('_button') || norm.endsWith('_sign') || norm.endsWith('_banner')) {
    return true;
  }
  if (PASSABLE_NON_SOLID_HAZARD_OK.has(norm)) return true;
  if (norm === 'snow') {
    if (typeof block.getProperties === 'function') {
      try {
        const layers = Number(Reflect.get(block.getProperties(), 'layers'));
        if (Number.isFinite(layers) && layers >= 3) return false;
      } catch {
        /* ignore */
      }
    }
    return true;
  }
  return false;
}

function isSolidSafeFloor(block: McBlockView | null): boolean {
  if (block === null) return false;
  const norm = normalizeMcBlockName(block.name);
  if (LAVA_BLOCKS.has(norm) || isBlockLitHeatHazard(block) || WATER_BLOCKS.has(norm)) return false;
  if (norm !== 'campfire' && norm !== 'soul_campfire' && HAZARDOUS_MOVE_BLOCKS.has(norm)) {
    return false;
  }
  if (readBlockOpenState(block) === true) return false;
  if (block.boundingBox === 'block') return true;
  return (
    norm.endsWith('_slab') ||
    norm.endsWith('_stairs') ||
    norm === 'farmland' ||
    norm === 'dirt_path' ||
    norm === 'scaffolding' ||
    norm === 'campfire' ||
    norm === 'soul_campfire'
  );
}

/** 判断通道 ID 是否属于四类 P1 环境/苦力怕致命危险通道。 */
export function isHazardReflexChannel(channelId: string): boolean {
  return HAZARD_REFLEX_CHANNEL_IDS.has(channelId);
}

/** 判断方块是否为可安全自挖清除的重力落砂窒息方块。 */
export function isCrushableFallingBlock(blockName: string | null | undefined): boolean {
  const norm = normalizeMcBlockName(blockName);
  if (norm === '') return false;
  return SUFFOCATING_FALLING_BLOCKS.has(norm) || norm.endsWith('_concrete_powder');
}

/** 判断头部方块是否会导致窒息伤害。 */
export function isSuffocatingBlock(block: McBlockView | null): boolean {
  if (block === null) return false;
  if (block.boundingBox !== 'block') return false;
  if (readBooleanProp(block, 'transparent') === true) return false;
  const norm = normalizeMcBlockName(block.name);
  if (norm === '' || NON_SUFFOCATING_EXACT.has(norm)) return false;
  if (norm.endsWith('_slab')) {
    let slabType: unknown;
    const gp = readProp(block, 'getProperties');
    if (typeof gp === 'function') {
      try {
        const props = (gp as () => unknown).call(block);
        slabType = readProp(props, 'type');
      } catch {
        slabType = undefined;
      }
    }
    if (slabType === undefined) {
      slabType = readProp(readProp(block, 'properties'), 'type');
    }
    if (typeof slabType === 'string' && slabType.trim().toLowerCase() === 'double') {
      return true;
    }
  }
  if (NON_SUFFOCATING_SUFFIXES.some((suffix) => norm.endsWith(suffix))) return false;
  return true;
}

/** 判断实体名称是否为苦力怕（兼容 `minecraft:creeper` 与大小写）。 */
export function isCreeperEntityName(name: string | null | undefined): boolean {
  return normalizeMcBlockName(name) === 'creeper';
}

/** 检测实体是否带有燃火位标记（`onFire === true` 或 `metadata[0] & 0x01`）。 */
export function isEntityOnFireFlag(entity: unknown): boolean {
  if (entity === null || entity === undefined || typeof entity !== 'object') return false;
  if (readBooleanProp(entity, 'onFire') === true) return true;
  const byte0 = readMetadataSlot(entity, 0);
  if (typeof byte0 === 'number' && Number.isFinite(byte0)) {
    return (Math.trunc(byte0) & 0x01) !== 0;
  }
  return false;
}

function readSelfPosition(bot: McBotLike | null): { readonly x: number; readonly y: number; readonly z: number } | null {
  const pos = bot?.entity?.position;
  if (pos === undefined || pos === null) return null;
  if (!isValidPosition(pos)) return null;
  return { x: pos.x, y: pos.y, z: pos.z };
}

/**
 * 判定水柱从 `startY` 向上是否通畅到达开阔空气（严防把头顶冰盖、含水固体或含水植物误判为空气）。
 */
export function isWaterColumnClearToAir(
  bot: McBotLike,
  x: number,
  startY: number,
  z: number,
): boolean {
  return DEFAULT_WATER_ESCAPE_HELPER.isWaterColumnClearToAir(bot, x, startY, z);
}

/** 实体眼部水平窒息碰撞半宽（MC 1.21.1 `Entity.isInWall()` = 0.6 * 0.8 / 2 = 0.24 格，扣 1e-6 防贴切误报）。 */
const PLAYER_EYE_AABB_HALF_WIDTH = 0.24;
const PLAYER_SLEEPING_EYE_AABB_HALF_WIDTH = 0.08;
const PLAYER_EYE_AABB_EPS = 1e-6;

function isBotSleepingPose(
  bot: McBotLike,
  selfPos: { readonly x: number; readonly y: number; readonly z: number },
): boolean {
  if (readBooleanProp(bot, 'isSleeping') === true) return true;
  const pose = readProp(bot.entity, 'pose');
  if (pose === 2 || pose === 'SLEEPING' || pose === 'sleeping') return true;
  const fy = Math.floor(selfPos.y);
  const fracY = selfPos.y - fy;
  if (fracY >= 0.55 && fracY <= 0.85) {
    const feetBlk = safeBlockAt(bot, { x: Math.floor(selfPos.x), y: fy, z: Math.floor(selfPos.z) });
    if (feetBlk !== null && normalizeMcBlockName(feetBlk.name).endsWith('_bed')) {
      return true;
    }
  }
  return false;
}

/** 探测角色眼部水平 AABB（站立眼高 `floor(y+1.62)` / 躺床睡眠眼高 `floor(y+0.2)` 中心格 + 水平角点）命中的首个窒息实心方块。 */
export function findSuffocatingHeadBlock(
  bot: McBotLike,
  selfPos: { readonly x: number; readonly y: number; readonly z: number },
): { readonly headPos: BlockPos; readonly block: McBlockView } | null {
  const fx = Math.floor(selfPos.x);
  const fy = Math.floor(selfPos.y);
  const fz = Math.floor(selfPos.z);
  const sleeping = isBotSleepingPose(bot, selfPos);
  const eyeY = sleeping ? Math.floor(selfPos.y + 0.2) : Math.floor(selfPos.y + 1.62);
  const probeYs = sleeping || eyeY === fy + 1 ? [eyeY] : [eyeY, fy + 1];

  for (const py of probeYs) {
    const primaryPos: BlockPos = { x: fx, y: py, z: fz };
    const primaryBlock = safeBlockAt(bot, primaryPos);
    if (isSuffocatingBlock(primaryBlock) && primaryBlock !== null) {
      return { headPos: primaryPos, block: primaryBlock };
    }
  }

  const effectiveHalf =
    (sleeping ? PLAYER_SLEEPING_EYE_AABB_HALF_WIDTH : PLAYER_EYE_AABB_HALF_WIDTH) - PLAYER_EYE_AABB_EPS;
  const minX = Math.floor(selfPos.x - effectiveHalf);
  const maxX = Math.floor(selfPos.x + effectiveHalf);
  const minZ = Math.floor(selfPos.z - effectiveHalf);
  const maxZ = Math.floor(selfPos.z + effectiveHalf);

  for (const py of probeYs) {
    for (let px = minX; px <= maxX; px += 1) {
      for (let pz = minZ; pz <= maxZ; pz += 1) {
        if (px === fx && pz === fz) continue;
        const pos: BlockPos = { x: px, y: py, z: pz };
        const blk = safeBlockAt(bot, pos);
        if (isSuffocatingBlock(blk) && blk !== null) {
          return { headPos: pos, block: blk };
        }
      }
    }
  }

  return null;
}

/**
 * 探测当前实体的环境致命危险（岩浆/着火、方块窒息、水下缺氧）。
 *
 * 纪律：缺失 `oxygenLevel` 或处于陆地时绝不误报溺水。
 */
export function detectEnvironmentHazards(bot: McBotLike | null): HazardSnapshot {
  const selfPos = readSelfPosition(bot);
  if (bot === null || selfPos === null) {
    return { lavaFire: null, suffocating: null, drowning: null, creeper: null };
  }

  const fx = Math.floor(selfPos.x);
  const fy = Math.floor(selfPos.y);
  const fz = Math.floor(selfPos.z);

  const feetPos: BlockPos = { x: fx, y: fy, z: fz };
  const headPos: BlockPos = { x: fx, y: fy + 1, z: fz };
  const underPos: BlockPos = { x: fx, y: Math.floor(selfPos.y - 0.1), z: fz };

  const feetBlock = safeBlockAt(bot, feetPos);
  const headBlock = safeBlockAt(bot, headPos);
  const underBlock = safeBlockAt(bot, underPos);

  const feetName = normalizeMcBlockName(feetBlock?.name);
  const headName = normalizeMcBlockName(headBlock?.name);
  const underName = normalizeMcBlockName(underBlock?.name);

  const inLavaBlock =
    LAVA_BLOCKS.has(feetName) || LAVA_BLOCKS.has(headName) || LAVA_BLOCKS.has(underName);
  const inFireHeatBlock =
    isBlockLitHeatHazard(feetBlock) ||
    isBlockLitHeatHazard(headBlock) ||
    isBlockLitHeatHazard(underBlock);

  const entityInLava =
    readBooleanProp(bot.entity, 'isInLava') === true || readBooleanProp(bot, 'isInLava') === true;
  const entityOnFire =
    isEntityOnFireFlag(bot.entity) || readBooleanProp(bot, 'onFire') === true;

  const inLava = inLavaBlock || entityInLava;
  const onFire = inFireHeatBlock || entityOnFire;

  let lavaFire: LavaFireHazard | null = null;
  if (inLava || onFire) {
    const matchedName =
      (LAVA_BLOCKS.has(feetName) || isBlockLitHeatHazard(feetBlock) ? feetName : '') ||
      (LAVA_BLOCKS.has(headName) || isBlockLitHeatHazard(headBlock) ? headName : '') ||
      (LAVA_BLOCKS.has(underName) || isBlockLitHeatHazard(underBlock) ? underName : '') ||
      (inLava ? 'lava' : 'fire');
    const kind: LavaFireHazard['kind'] =
      LAVA_BLOCKS.has(matchedName) || (inLava && !inFireHeatBlock)
        ? 'lava'
        : matchedName === 'magma_block'
          ? 'magma'
          : 'fire';
    lavaFire = {
      kind,
      inLava,
      onFire,
      blockName: matchedName,
      selfPos,
    };
  }

  let suffocating: SuffocatingHazard | null = null;
  const hitHead = findSuffocatingHeadBlock(bot, selfPos);
  if (hitHead !== null) {
    const blockName = normalizeMcBlockName(hitHead.block.name);
    suffocating = {
      headPos: hitHead.headPos,
      blockName,
      crushable: isCrushableFallingBlock(blockName),
      selfPos,
    };
  }

  let drowning: DrowningHazard | null = null;
  const oxygenLevel =
    readFiniteNumberProp(bot, 'oxygenLevel') ?? readFiniteNumberProp(bot.entity, 'oxygenLevel');
  const botFlagInWater =
    readBooleanProp(bot, 'isInWater') === true || readBooleanProp(bot.entity, 'isInWater') === true;
  // 与 surfaceWater 的 isHeadOutOfWater 严格互补：头部块已知时必须头部处于水体中；仅头部块缺失时才退回实体 isInWater 标志
  const headInWater =
    headBlock !== null
      ? WATER_BLOCKS.has(headName) || HAZARD_SEMANTICS_ADAPTER.classify(headBlock, headPos).isWaterLike
      : botFlagInWater;
  if (oxygenLevel !== null && oxygenLevel <= DROWNING_OXYGEN_THRESHOLD && headInWater) {
    drowning = {
      oxygenLevel,
      ceilingBlocked: !isWaterColumnClearToAir(bot, fx, fy + 2, fz),
      selfPos,
    };
  }

  return { lavaFire, suffocating, drowning, creeper: null };
}

async function lookTowardPoint(
  bot: McBotLike,
  from: { readonly x: number; readonly y: number; readonly z: number },
  target: { readonly x: number; readonly y: number; readonly z: number },
): Promise<void> {
  const dx = target.x - from.x;
  const dz = target.z - from.z;
  const dy = target.y - from.y;
  if (Math.hypot(dx, dz) <= 1e-6) return;
  const yaw = Math.atan2(-dx, -dz);
  const horiz = Math.sqrt(dx * dx + dz * dz);
  const pitch = Math.atan2(dy, horiz);
  if (typeof bot.look === 'function') {
    await bot.look(yaw, pitch, true).catch(() => {});
  }
}

function posToJson(pos: BlockPos): Json {
  return { x: pos.x, y: pos.y, z: pos.z };
}

function releaseControls(bot: McBotLike, controls: readonly string[]): void {
  if (typeof bot.setControlState !== 'function') return;
  for (const ctrl of controls) {
    try {
      bot.setControlState(ctrl, false);
    } catch {
      /* ignore */
    }
  }
}

function isShallowExtinguishWater(bot: McBotLike, pos: BlockPos): boolean {
  const feet = safeBlockAt(bot, pos);
  const head = safeBlockAt(bot, { x: pos.x, y: pos.y + 1, z: pos.z });
  const floor = safeBlockAt(bot, { x: pos.x, y: pos.y - 1, z: pos.z });
  if (feet === null || head === null || floor === null) return false;
  const feetName = normalizeMcBlockName(feet.name);
  return WATER_BLOCKS.has(feetName) && isPassableNonHazard(head) && isSolidSafeFloor(floor);
}

function isSafeLandSpot(bot: McBotLike, pos: BlockPos): boolean {
  const feet = safeBlockAt(bot, pos);
  const head = safeBlockAt(bot, { x: pos.x, y: pos.y + 1, z: pos.z });
  const floor = safeBlockAt(bot, { x: pos.x, y: pos.y - 1, z: pos.z });
  return isPassableNonHazard(feet) && isPassableNonHazard(head) && isSolidSafeFloor(floor);
}

function isSafeWaterEscapeSpot(bot: McBotLike, pos: BlockPos): boolean {
  const feet = safeBlockAt(bot, pos);
  const head = safeBlockAt(bot, { x: pos.x, y: pos.y + 1, z: pos.z });
  const floor = safeBlockAt(bot, { x: pos.x, y: pos.y - 1, z: pos.z });
  if (feet === null || head === null) return false;
  const feetName = normalizeMcBlockName(feet.name);
  if (!WATER_BLOCKS.has(feetName) || LAVA_FIRE_BLOCKS.has(feetName)) return false;
  if (floor !== null && LAVA_FIRE_BLOCKS.has(normalizeMcBlockName(floor.name))) return false;
  const headName = normalizeMcBlockName(head.name);
  if (isPassableNonHazard(head)) return true;
  if (WATER_BLOCKS.has(headName)) {
    const top = safeBlockAt(bot, { x: pos.x, y: pos.y + 2, z: pos.z });
    return top === null || isPassableNonHazard(top) || WATER_BLOCKS.has(normalizeMcBlockName(top.name));
  }
  return false;
}

function isHazardCell(bot: McBotLike, pos: BlockPos): boolean {
  const feet = safeBlockAt(bot, pos);
  const floor = safeBlockAt(bot, { x: pos.x, y: pos.y - 1, z: pos.z });
  const feetName = normalizeMcBlockName(feet?.name);
  const floorName = normalizeMcBlockName(floor?.name);
  return LAVA_FIRE_BLOCKS.has(feetName) || LAVA_FIRE_BLOCKS.has(floorName);
}

function canTraverseHazardStep(
  bot: McBotLike,
  from: BlockPos,
  to: BlockPos,
  allowHazardContinue: boolean,
): boolean {
  const dy = to.y - from.y;
  if (dy < -1 || dy > 1) return false;

  const feet = safeBlockAt(bot, to);
  const head = safeBlockAt(bot, { x: to.x, y: to.y + 1, z: to.z });
  if (feet === null || head === null) return false;

  if (dy === 1) {
    const prevCeil = safeBlockAt(bot, { x: from.x, y: from.y + 2, z: from.z });
    if (prevCeil !== null && isSolidBlocking(prevCeil)) return false;
  }

  const headName = normalizeMcBlockName(head.name);
  const headOk = isPassableNonHazard(head) || (allowHazardContinue && LAVA_FIRE_BLOCKS.has(headName));
  if (!headOk) return false;

  if (isSafeLandSpot(bot, to) || isShallowExtinguishWater(bot, to)) return true;

  // 若本体当前仍处在岩浆或火焰/岩浆块连续危险区内，允许继续穿过该危险片区以寻找最近安全岸边；一旦脱离危险区后绝不再踏入次生岩浆
  if (allowHazardContinue && isHazardCell(bot, to)) {
    const feetPassable = feet.boundingBox === 'empty' || WATER_BLOCKS.has(normalizeMcBlockName(feet.name));
    return feetPassable;
  }

  return false;
}

function reconstructWaypoints(
  parentMap: ReadonlyMap<string, { readonly pos: BlockPos; readonly prevKey: string | null }>,
  targetKey: string,
): readonly BlockPos[] {
  const path: BlockPos[] = [];
  let curKey: string | null = targetKey;
  while (curKey !== null) {
    const node = parentMap.get(curKey);
    if (node === undefined) break;
    if (node.prevKey !== null) {
      path.push(node.pos);
    }
    curKey = node.prevKey;
  }
  path.reverse();
  return path;
}

function findLavaFireEscapeTarget(
  bot: McBotLike,
  startPos: { readonly x: number; readonly y: number; readonly z: number },
  lavaFire: LavaFireHazard | null,
  hooks: HazardReflexHooks,
): {
  readonly target: BlockPos;
  readonly waypoints: readonly BlockPos[];
  readonly kind: 'shallow_water' | 'safe_land';
} | null {
  const fx = Math.floor(startPos.x);
  const fy = Math.floor(startPos.y);
  const fz = Math.floor(startPos.z);
  const start: BlockPos = { x: fx, y: fy, z: fz };

  const inLava = lavaFire?.inLava === true;
  const preferWater = lavaFire?.onFire === true && !inLava;

  const key = (p: BlockPos): string => `${p.x},${p.y},${p.z}`;
  const startKey = key(start);
  const visited = new Set<string>([startKey]);
  const parentMap = new Map<string, { readonly pos: BlockPos; readonly prevKey: string | null }>([
    [startKey, { pos: start, prevKey: null }],
  ]);
  const queue: { readonly pos: BlockPos; readonly key: string; readonly inHazardChain: boolean; readonly hops: number }[] = [
    { pos: start, key: startKey, inHazardChain: true, hops: 0 },
  ];

  const foundWater: { readonly pos: BlockPos; readonly key: string; readonly dist: number }[] = [];
  const foundLand: { readonly pos: BlockPos; readonly key: string; readonly dist: number }[] = [];

  const cardinals: readonly { readonly dx: number; readonly dz: number }[] = [
    { dx: 1, dz: 0 },
    { dx: -1, dz: 0 },
    { dx: 0, dz: 1 },
    { dx: 0, dz: -1 },
  ];

  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (cur.hops >= 6) continue;

    for (const { dx, dz } of cardinals) {
      const nx = cur.pos.x + dx;
      const nz = cur.pos.z + dz;
      if (Math.abs(nx - fx) > 6 || Math.abs(nz - fz) > 6) continue;
      if (Math.hypot(nx - fx, nz - fz) > 6.5) continue;

      for (const dy of [0, 1, -1] as const) {
        const ny = cur.pos.y + dy;
        if (ny < fy - 1 || ny > fy + 2) continue;

        const nextPos: BlockPos = { x: nx, y: ny, z: nz };
        const k = key(nextPos);
        if (visited.has(k)) continue;

        if (hooks.checkWithinAutonomyRadius !== undefined) {
          const guard = hooks.checkWithinAutonomyRadius({ x: nx + 0.5, y: ny, z: nz + 0.5 });
          if (!guard.ok) continue;
        }

        if (!canTraverseHazardStep(bot, cur.pos, nextPos, cur.inHazardChain)) continue;

        visited.add(k);
        parentMap.set(k, { pos: nextPos, prevKey: cur.key });
        const nextDist = Math.hypot(nx - fx, ny - fy, nz - fz);
        if (isShallowExtinguishWater(bot, nextPos)) {
          foundWater.push({ pos: nextPos, key: k, dist: nextDist });
          continue;
        }
        if (isSafeLandSpot(bot, nextPos)) {
          foundLand.push({ pos: nextPos, key: k, dist: nextDist });
          if (preferWater) {
            queue.push({ pos: nextPos, key: k, inHazardChain: false, hops: cur.hops + 1 });
          }
          continue;
        }

        if (isHazardCell(bot, nextPos)) {
          queue.push({ pos: nextPos, key: k, inHazardChain: true, hops: cur.hops + 1 });
        }
      }
    }
  }

  foundWater.sort((a, b) => a.dist - b.dist);
  foundLand.sort((a, b) => a.dist - b.dist);

  if (preferWater && foundWater[0] !== undefined) {
    return {
      target: foundWater[0].pos,
      waypoints: reconstructWaypoints(parentMap, foundWater[0].key),
      kind: 'shallow_water',
    };
  }
  if (foundLand[0] !== undefined) {
    return {
      target: foundLand[0].pos,
      waypoints: reconstructWaypoints(parentMap, foundLand[0].key),
      kind: 'safe_land',
    };
  }
  if (foundWater[0] !== undefined) {
    return {
      target: foundWater[0].pos,
      waypoints: reconstructWaypoints(parentMap, foundWater[0].key),
      kind: 'shallow_water',
    };
  }
  return null;
}

/**
 * `escape-lava-fire`：从岩浆、火焰、营火或岩浆块中快速脱离至安全岸边或浅水灭火点。
 */
export function escapeLavaFire(bot: McBotLike, hooks: HazardReflexHooks = {}) {
  return async (_args: Json, ctx: MoveContext): Promise<PrimitiveResult> => {
    const alive = ctx.checkAlive();
    if (!alive.ok) {
      return { outcome: 'invalidated', reason: alive.reason ?? '急停中', output: null };
    }

    const startPos = readSelfPosition(bot);
    if (startPos === null) {
      return { outcome: 'failure', reason: '本体位置未知', output: null };
    }

    const snapshot = detectEnvironmentHazards(bot);
    let chosen = findLavaFireEscapeTarget(bot, startPos, snapshot.lavaFire, hooks);
    if (
      chosen === null &&
      hooks.checkWithinAutonomyRadius !== undefined &&
      hooks.allowRadiusEscapeOnLethal !== false
    ) {
      const { checkWithinAutonomyRadius: _ignoredRadius, ...unboundedHooks } = hooks;
      chosen = findLavaFireEscapeTarget(bot, startPos, snapshot.lavaFire, unboundedHooks);
    }
    if (chosen === null) {
      return {
        outcome: 'failure',
        reason: 'no_safe_escape_spot',
        output: { escaped: false, hazard: snapshot.lavaFire?.kind ?? 'unknown' },
      };
    }

    const waypoints = chosen.waypoints.length > 0 ? chosen.waypoints : [chosen.target];
    let wpIdx = 0;
    const waypointCenter = (p: BlockPos) => ({ x: p.x + 0.5, y: p.y, z: p.z + 0.5 });
    const targetCenter = waypointCenter(chosen.target);

    const budgetMs = Number.isFinite(ctx.remainingMs)
      ? Math.max(50, Math.min(ctx.remainingMs, 2500))
      : 2500;
    const started = Date.now();
    let stalledSlices = 0;
    let prevPos = startPos;
    let interruptedReason: string | null = null;

    try {
      const initialWp = waypointCenter(waypoints[wpIdx] ?? chosen.target);
      await lookTowardPoint(bot, startPos, initialWp);
      const postLookAlive = ctx.checkAlive();
      if (!postLookAlive.ok) {
        return { outcome: 'interrupted', reason: postLookAlive.reason ?? '急停', output: null };
      }

      if (snapshot.lavaFire?.inLava === true || initialWp.y > startPos.y + 0.2) {
        bot.setControlState?.('jump', true);
      }
      bot.setControlState?.('sprint', true);
      bot.setControlState?.('forward', true);

      while (Date.now() - started < budgetMs) {
        await sleep(50);
        const still = ctx.checkAlive();
        if (!still.ok) {
          interruptedReason = still.reason ?? '急停';
          break;
        }

        const cur = readSelfPosition(bot);
        if (cur === null) break;

        while (wpIdx < waypoints.length - 1) {
          const wp = waypointCenter(waypoints[wpIdx]!);
          if (Math.hypot(wp.x - cur.x, wp.z - cur.z) <= 0.65) {
            wpIdx += 1;
          } else {
            break;
          }
        }
        const activeWp = waypointCenter(waypoints[wpIdx] ?? chosen.target);

        const curCell: BlockPos = {
          x: Math.floor(cur.x),
          y: Math.floor(cur.y),
          z: Math.floor(cur.z),
        };
        const curHazard = detectEnvironmentHazards(bot).lavaFire;
        const onSafeTarget =
          (chosen.kind === 'shallow_water' && isShallowExtinguishWater(bot, curCell)) ||
          (chosen.kind === 'safe_land' && isSafeLandSpot(bot, curCell) && curHazard?.inLava !== true);
        const remHoriz = Math.hypot(targetCenter.x - cur.x, targetCenter.z - cur.z);
        const moved = Math.hypot(cur.x - startPos.x, cur.z - startPos.z);

        if (
          (onSafeTarget && remHoriz <= 0.45 && (chosen.kind !== 'safe_land' || moved >= 0.45)) ||
          (curHazard === null && moved >= 0.45)
        ) {
          return {
            outcome: 'success',
            output: {
              escaped: true,
              targetKind: chosen.kind,
              target: posToJson(chosen.target),
              moved: Number(moved.toFixed(2)),
            },
          };
        }

        const stillNeedJump = curHazard?.inLava === true || activeWp.y > cur.y + 0.2;
        bot.setControlState?.('jump', stillNeedJump);
        await lookTowardPoint(bot, cur, activeWp);

        const stepDist = Math.hypot(cur.x - prevPos.x, cur.z - prevPos.z);
        prevPos = cur;
        if (stepDist >= 0.03) {
          stalledSlices = 0;
        } else {
          stalledSlices += 1;
          if (stalledSlices >= 6) break;
        }
      }
    } finally {
      releaseControls(bot, ['forward', 'sprint', 'jump']);
    }

    if (interruptedReason !== null) {
      return { outcome: 'interrupted', reason: interruptedReason, output: null };
    }
    const postAlive = ctx.checkAlive();
    if (!postAlive.ok) {
      return { outcome: 'interrupted', reason: postAlive.reason ?? '急停', output: null };
    }

    const endPos = readSelfPosition(bot);
    if (endPos !== null) {
      const endCell: BlockPos = {
        x: Math.floor(endPos.x),
        y: Math.floor(endPos.y),
        z: Math.floor(endPos.z),
      };
      const endHazard = detectEnvironmentHazards(bot).lavaFire;
      const moved = Math.hypot(endPos.x - startPos.x, endPos.z - startPos.z);
      const reachedSafeObjective =
        endHazard === null ||
        (chosen.kind === 'shallow_water' && isShallowExtinguishWater(bot, endCell)) ||
        (chosen.kind === 'safe_land' &&
          isSafeLandSpot(bot, endCell) &&
          endHazard.inLava !== true &&
          moved >= 0.45);
      if (reachedSafeObjective) {
        return {
          outcome: 'success',
          output: {
            escaped: true,
            targetKind: chosen.kind,
            target: posToJson(chosen.target),
            moved: Number(moved.toFixed(2)),
          },
        };
      }
    }

    return {
      outcome: 'failure',
      reason: 'escape_lava_fire_stalled',
      output: { escaped: false, target: posToJson(chosen.target) },
    };
  };
}

/**
 * 8 格横向有界 BFS 查找头顶无冰/实体遮挡的水面出口（兼容含水植物与自主半径护栏）。
 */
export function findWaterSurfaceExit(
  bot: McBotLike,
  startPos: { readonly x: number; readonly y: number; readonly z: number },
  hooks: HazardReflexHooks = {},
): BlockPos | null {
  return DEFAULT_WATER_ESCAPE_HELPER.findSurfaceExit(bot, startPos, {
    ...(hooks.checkWithinAutonomyRadius !== undefined
      ? { checkWithinAutonomyRadius: hooks.checkWithinAutonomyRadius }
      : {}),
  });
}

/**
 * 判定头部是否已真实出水面（头在水中或含水植物/含水方块中且氧为 null 绝不误判出水）。
 */
export function isHeadOutOfWater(
  bot: McBotLike,
  pos: { readonly x: number; readonly y: number; readonly z: number },
): boolean {
  return DEFAULT_WATER_ESCAPE_HELPER.isHeadOutOfWater(bot, pos);
}

/**
 * `surface-water`：接入 `WaterEscapeMachine` 完整退出不变式与可选自然冰破顶自救回调。
 */
export function surfaceWater(bot: McBotLike, hooks: HazardReflexHooks = {}) {
  return async (_args: Json, ctx: MoveContext): Promise<PrimitiveResult> => {
    const machine = new WaterEscapeMachine({
      semanticsAdapter: HAZARD_SEMANTICS_ADAPTER,
      ...(hooks.safetyEvaluator !== undefined ? { safetyEvaluator: hooks.safetyEvaluator } : {}),
      ...(hooks.zones !== undefined ? { zones: hooks.zones } : {}),
      allowIceBreak: hooks.allowIceBreak === true || hooks.breakNaturalIce !== undefined,
      preferOpenSurface: true,
      maxHorizontalSearch: 12,
    });

    const iceDigHook = hooks.breakNaturalIce ?? hooks.digBlock;
    const budgetMs = Number.isFinite(ctx.remainingMs)
      ? Math.max(50, Math.min(ctx.remainingMs, 8000))
      : 3000;

    const runEscape = async (useRadiusGuard: boolean) =>
      await machine.escape(
        bot,
        {
          checkAlive: ctx.checkAlive,
          remainingMs: budgetMs,
          now: ctx.now,
          ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
        },
        {
          ...(useRadiusGuard && hooks.checkWithinAutonomyRadius !== undefined
            ? { checkWithinAutonomyRadius: hooks.checkWithinAutonomyRadius }
            : {}),
          ...(hooks.checkDigAllowed !== undefined
            ? { checkDigAllowed: hooks.checkDigAllowed }
            : {}),
          ...(iceDigHook !== undefined ? { digBlock: iceDigHook } : {}),
        },
      );

    let report = await runEscape(true);
    if (
      report.outcome === 'failure' &&
      hooks.checkWithinAutonomyRadius !== undefined &&
      hooks.allowRadiusEscapeOnLethal !== false &&
      (report.reason === 'surface_stalled' || report.reason === 'no_safe_escape_spot') &&
      ctx.remainingMs > 300 &&
      ctx.checkAlive().ok
    ) {
      report = await runEscape(false);
    }

    if (report.outcome === 'invalidated') {
      return { outcome: 'invalidated', reason: report.reason ?? '急停中', output: null };
    }
    if (report.outcome === 'interrupted') {
      return { outcome: 'interrupted', reason: report.reason ?? '急停', output: null };
    }
    if (report.outcome === 'success') {
      return {
        outcome: 'success',
        output: {
          surfaced: true,
          sidestepped: report.sidestepped,
          ascended: report.ascended,
          landedOnSolidDry: report.landedOnSolidDry,
          iceBrokenCount: report.iceBrokenCount,
          phase: report.phase,
        },
      };
    }

    return {
      outcome: 'failure',
      reason: report.reason ?? 'surface_stalled',
      output: {
        surfaced: false,
        sidestepped: report.sidestepped,
        ascended: report.ascended,
        landedOnSolidDry: report.landedOnSolidDry,
        iceBrokenCount: report.iceBrokenCount,
        phase: report.phase,
      },
    };
  };
}

function findSuffocationExit(
  bot: McBotLike,
  selfPos: { readonly x: number; readonly y: number; readonly z: number },
  hooks: HazardReflexHooks,
  suffocatingPos?: BlockPos | null,
): BlockPos | null {
  const fx = Math.floor(selfPos.x);
  const fy = Math.floor(selfPos.y);
  const fz = Math.floor(selfPos.z);

  const rawCandidates: readonly { readonly dx: number; readonly dz: number }[] = [
    { dx: 1, dz: 0 },
    { dx: -1, dz: 0 },
    { dx: 0, dz: 1 },
    { dx: 0, dz: -1 },
  ];

  // 若贴边卡头格相对自身中心有水平偏移，优先选远离该卡头格的方向走出
  const candidates = [...rawCandidates];
  if (suffocatingPos !== undefined && suffocatingPos !== null) {
    const awayX = fx - suffocatingPos.x;
    const awayZ = fz - suffocatingPos.z;
    if (awayX !== 0 || awayZ !== 0) {
      candidates.sort((a, b) => (b.dx * awayX + b.dz * awayZ) - (a.dx * awayX + a.dz * awayZ));
    }
  }

  const eyeY = Math.floor(selfPos.y + 1.62);
  let fallbackDropExit: BlockPos | null = null;
  for (const { dx, dz } of candidates) {
    const nx = fx + dx;
    const nz = fz + dz;
    const cell: BlockPos = { x: nx, y: fy, z: nz };

    if (hooks.checkWithinAutonomyRadius !== undefined) {
      const guard = hooks.checkWithinAutonomyRadius({ x: nx + 0.5, y: fy, z: nz + 0.5 });
      if (!guard.ok) continue;
    }

    const feet = safeBlockAt(bot, cell);
    const head = safeBlockAt(bot, { x: nx, y: fy + 1, z: nz });
    if (!isPassableNonHazard(feet) || !isPassableNonHazard(head)) continue;
    if (eyeY !== fy + 1 && !isPassableNonHazard(safeBlockAt(bot, { x: nx, y: eyeY, z: nz }))) {
      continue;
    }

    const floor1 = safeBlockAt(bot, { x: nx, y: fy - 1, z: nz });
    if (isSolidSafeFloor(floor1)) {
      return cell;
    }

    if (fallbackDropExit === null && isPassableNonHazard(floor1)) {
      const floor2 = safeBlockAt(bot, { x: nx, y: fy - 2, z: nz });
      if (isSolidSafeFloor(floor2)) {
        fallbackDropExit = { x: nx, y: fy - 1, z: nz };
      }
    }
  }

  if (fallbackDropExit !== null) {
    return fallbackDropExit;
  }

  // 若仅贴边擦墙卡头（当前格中心本身开阔且站立居中后不再贴边），允许先原地居中脱困
  const offCenterDist = Math.hypot(selfPos.x - (fx + 0.5), selfPos.z - (fz + 0.5));
  const mayNeedCentering =
    suffocatingPos !== undefined && suffocatingPos !== null
      ? suffocatingPos.x !== fx || suffocatingPos.z !== fz
      : offCenterDist >= 0.08;
  if (mayNeedCentering) {
    const selfFeet = safeBlockAt(bot, { x: fx, y: fy, z: fz });
    const selfHead = safeBlockAt(bot, { x: fx, y: fy + 1, z: fz });
    const selfEyeOk =
      eyeY === fy + 1 || isPassableNonHazard(safeBlockAt(bot, { x: fx, y: eyeY, z: fz }));
    const selfFloor = safeBlockAt(bot, { x: fx, y: fy - 1, z: fz });
    const centeredHit = findSuffocatingHeadBlock(bot, { x: fx + 0.5, y: selfPos.y, z: fz + 0.5 });
    if (
      centeredHit === null &&
      isPassableNonHazard(selfFeet) &&
      isPassableNonHazard(selfHead) &&
      selfEyeOk &&
      isSolidSafeFloor(selfFloor)
    ) {
      return { x: fx, y: fy, z: fz };
    }
  }

  return null;
}

/**
 * `step-out-suffocation`：窒息零破坏首选原语，向四向 1 格安全空气邻格走出脱困（绝不挖掘）。
 */
export function stepOutSuffocation(bot: McBotLike, hooks: HazardReflexHooks = {}) {
  return async (_args: Json, ctx: MoveContext): Promise<PrimitiveResult> => {
    const alive = ctx.checkAlive();
    if (!alive.ok) {
      return { outcome: 'invalidated', reason: alive.reason ?? '急停中', output: null };
    }

    const startPos = readSelfPosition(bot);
    if (startPos === null) {
      return { outcome: 'failure', reason: '本体位置未知', output: null };
    }

    const argObj =
      _args !== null && _args !== undefined && typeof _args === 'object' && !Array.isArray(_args)
        ? (_args as Record<string, unknown>)
        : null;
    const damageFallback = argObj?.['damageFallback'] === true;
    const rawArgHead = argObj?.['headPos'];
    const rawHeadRec =
      rawArgHead !== null &&
      rawArgHead !== undefined &&
      typeof rawArgHead === 'object' &&
      !Array.isArray(rawArgHead)
        ? (rawArgHead as Record<string, unknown>)
        : null;
    const hx = rawHeadRec?.['x'];
    const hy = rawHeadRec?.['y'];
    const hz = rawHeadRec?.['z'];
    const argHeadPos: BlockPos | null =
      typeof hx === 'number' &&
      Number.isFinite(hx) &&
      typeof hy === 'number' &&
      Number.isFinite(hy) &&
      typeof hz === 'number' &&
      Number.isFinite(hz)
        ? { x: Math.floor(hx), y: Math.floor(hy), z: Math.floor(hz) }
        : null;

    const hitStart = findSuffocatingHeadBlock(bot, startPos);
    if (hitStart === null && !damageFallback) {
      return { outcome: 'success', output: { alreadyClear: true } };
    }

    const exit = findSuffocationExit(bot, startPos, hooks, hitStart?.headPos ?? argHeadPos);
    if (exit === null) {
      return {
        outcome: 'failure',
        reason: 'suffocating_no_open_exit',
        output:
          hitStart !== null
            ? { blockName: normalizeMcBlockName(hitStart.block.name), headPos: posToJson(hitStart.headPos) }
            : { damageFallback: true, ...(argHeadPos !== null ? { headPos: posToJson(argHeadPos) } : {}) },
      };
    }

    const isSameCellCentering =
      exit.x === Math.floor(startPos.x) &&
      exit.y === Math.floor(startPos.y) &&
      exit.z === Math.floor(startPos.z);
    const minClearMove = isSameCellCentering ? 0.12 : 0.35;
    const exitCenter = { x: exit.x + 0.5, y: exit.y, z: exit.z + 0.5 };
    const budgetMs = Number.isFinite(ctx.remainingMs)
      ? Math.max(50, Math.min(ctx.remainingMs, 1500))
      : 1500;
    const started = Date.now();
    let bestMoved = 0;
    let stalledSlices = 0;
    let interruptedReason: string | null = null;

    try {
      await lookTowardPoint(bot, startPos, exitCenter);
      if (!ctx.checkAlive().ok) {
        return { outcome: 'interrupted', reason: '急停', output: null };
      }
      bot.setControlState?.('sprint', !isSameCellCentering);
      bot.setControlState?.('forward', true);

      while (Date.now() - started < budgetMs) {
        await sleep(50);
        const still = ctx.checkAlive();
        if (!still.ok) {
          interruptedReason = still.reason ?? '急停';
          break;
        }
        const cur = readSelfPosition(bot);
        if (cur === null) break;
        const curHit = findSuffocatingHeadBlock(bot, cur);
        const moved = Math.hypot(cur.x - startPos.x, cur.z - startPos.z);
        if (curHit === null && moved >= minClearMove) {
          return {
            outcome: 'success',
            output: {
              escaped: true,
              exit: posToJson(exit),
              moved: Number(moved.toFixed(2)),
            },
          };
        }
        await lookTowardPoint(bot, cur, exitCenter);
        if (moved - bestMoved >= 0.03) {
          bestMoved = moved;
          stalledSlices = 0;
        } else {
          stalledSlices += 1;
          if (stalledSlices >= 6) break;
        }
      }
    } finally {
      releaseControls(bot, ['forward', 'sprint']);
    }

    if (interruptedReason !== null) {
      return { outcome: 'interrupted', reason: interruptedReason, output: null };
    }
    const postAlive = ctx.checkAlive();
    if (!postAlive.ok) {
      return { outcome: 'interrupted', reason: postAlive.reason ?? '急停', output: null };
    }

    const endPos = readSelfPosition(bot);
    const movedEnd = endPos !== null ? Math.hypot(endPos.x - startPos.x, endPos.z - startPos.z) : 0;
    if (
      endPos !== null &&
      findSuffocatingHeadBlock(bot, endPos) === null &&
      (!damageFallback || movedEnd >= minClearMove)
    ) {
      return { outcome: 'success', output: { escaped: true, exit: posToJson(exit) } };
    }

    return {
      outcome: 'failure',
      reason: 'step_out_suffocation_blocked',
      output: { exit: posToJson(exit) },
    };
  };
}

/**
 * `clear-suffocating-block`：仅在四向无出路时由窄授权放行的落砂自挖原语。
 *
 * 双重硬约束：
 *   1. 头部方块必须命中 `isCrushableFallingBlock`（`sand`/`red_sand`/`gravel`/`suspicious_*`/`*_concrete_powder`）；
 *   2. 必须通过 `hooks.checkDigAllowed(headPos, blockName)`（守住 `autonomyRadius` 与玩家设施保护）。
 */
export function clearSuffocatingBlock(bot: McBotLike, hooks: HazardReflexHooks = {}) {
  const dig = digBlock(bot);

  return async (_args: Json, ctx: MoveContext): Promise<PrimitiveResult> => {
    const alive = ctx.checkAlive();
    if (!alive.ok) {
      return { outcome: 'invalidated', reason: alive.reason ?? '急停中', output: null };
    }

    const selfPos = readSelfPosition(bot);
    if (selfPos === null) {
      return { outcome: 'failure', reason: '本体位置未知', output: null };
    }

    const argObj =
      _args !== null && _args !== undefined && typeof _args === 'object' && !Array.isArray(_args)
        ? (_args as Record<string, unknown>)
        : null;
    const damageFallback = argObj?.['damageFallback'] === true;

    const hitHead = findSuffocatingHeadBlock(bot, selfPos);
    if (hitHead === null) {
      if (damageFallback) {
        return {
          outcome: 'failure',
          reason: 'suffocating_block_not_found',
          output: { damageFallback: true },
        };
      }
      const fallbackHead: BlockPos = {
        x: Math.floor(selfPos.x),
        y: Math.floor(selfPos.y) + 1,
        z: Math.floor(selfPos.z),
      };
      return { outcome: 'success', output: { alreadyClear: true, headPos: posToJson(fallbackHead) } };
    }
    const headPos = hitHead.headPos;
    const headBlock = hitHead.block;

    const blockName = normalizeMcBlockName(headBlock.name);
    const canSelfClear =
      isCrushableFallingBlock(blockName) ||
      hooks.isSelfPlaced?.(headPos, blockName) === true ||
      (hooks.allowNaturalSoftSuffocation === true && isSoftNaturalSuffocationBlock(blockName));
    if (!canSelfClear) {
      return {
        outcome: 'failure',
        reason: 'suffocating_non_crushable_block',
        output: { headPos: posToJson(headPos), blockName },
      };
    }

    if (hooks.checkDigAllowed !== undefined) {
      const guard = hooks.checkDigAllowed(headPos, blockName);
      if (!guard.ok) {
        return {
          outcome: 'failure',
          reason: guard.reason,
          output: { headPos: posToJson(headPos), blockName, detail: guard.detail },
        };
      }
    } else {
      if (hooks.checkWithinAutonomyRadius !== undefined) {
        const guard = hooks.checkWithinAutonomyRadius(headPos);
        if (!guard.ok) {
          return {
            outcome: 'failure',
            reason: guard.reason,
            output: { headPos: posToJson(headPos), blockName, detail: guard.detail },
          };
        }
      }
      if (hooks.zones !== undefined) {
        const zone = hooks.zones.findZoneContaining(headPos);
        if (zone !== null) {
          return {
            outcome: 'failure',
            reason: 'protected_zone',
            output: {
              headPos: posToJson(headPos),
              blockName,
              detail: `位于保护区 "${zone.label ?? zone.id}" 内，禁止挖掘`,
            },
          };
        }
      }
    }

    const budgetMs = Number.isFinite(ctx.remainingMs)
      ? Math.max(50, Math.min(ctx.remainingMs, 2500))
      : 2500;
    const started = Date.now();
    let haltTimer: ReturnType<typeof setInterval> | null = null;
    const stopDiggingSafely = (): void => {
      const stopDigging = readProp(bot, 'stopDigging');
      if (typeof stopDigging === 'function') {
        try {
          (stopDigging as () => void).call(bot);
        } catch {
          /* ignore */
        }
      }
    };
    try {
      const digPromise = dig(
        { digPos: { x: headPos.x, y: headPos.y, z: headPos.z } },
        {
          checkAlive: () => {
            const c = ctx.checkAlive();
            return c.ok ? { ok: true } : { ok: false, reason: c.reason ?? '急停' };
          },
          remainingMs: budgetMs,
          now: ctx.now,
        },
      )
        .then((res): PrimitiveResult => {
          if (res.outcome === 'timeout') {
            stopDiggingSafely();
            return {
              outcome: 'timeout',
              reason: 'clear_suffocating_timeout',
              output: { headPos: posToJson(headPos), blockName },
            };
          }
          return res;
        })
        .catch((err: unknown): PrimitiveResult => ({
          outcome: 'failure',
          reason: err instanceof Error ? err.message : String(err),
          output: { headPos: posToJson(headPos), blockName },
        }));
      const haltPromise = new Promise<PrimitiveResult>((resolve) => {
        haltTimer = setInterval(() => {
          const chk = ctx.checkAlive();
          if (!chk.ok) {
            stopDiggingSafely();
            resolve({
              outcome: 'interrupted',
              reason: chk.reason ?? '急停',
              output: { headPos: posToJson(headPos), blockName },
            });
            return;
          }
          if (Date.now() - started >= budgetMs) {
            stopDiggingSafely();
            resolve({
              outcome: 'timeout',
              reason: 'clear_suffocating_timeout',
              output: { headPos: posToJson(headPos), blockName },
            });
          }
        }, 50);
        (haltTimer as { unref?: () => void }).unref?.();
      });

      return await Promise.race([digPromise, haltPromise]);
    } finally {
      if (haltTimer !== null) {
        clearInterval(haltTimer);
        haltTimer = null;
      }
    }
  };
}

interface CreeperSectorChoice {
  readonly sectorDeg: number;
  readonly target: BlockPos;
  readonly targetCenter: { readonly x: number; readonly y: number; readonly z: number };
  readonly distFromCreeper: number;
  readonly moved: number;
  readonly minOtherHostileDist: number;
  readonly gainsOrKeepsElevation: boolean;
  readonly usesWater: boolean;
  readonly ux: number;
  readonly uz: number;
}

export interface EscapeSectorOptions {
  readonly sectorOrder?: readonly number[];
  readonly maxSteps?: number;
  readonly minTargetSeparation?: number;
  readonly desiredTargetSeparation?: number;
  readonly minMoveDistance?: number;
  readonly allowWaterFallback?: boolean;
  readonly hooks?: HazardReflexHooks;
}

function resolveCreeperCenter(
  args: Json,
  ctx: MoveContext,
): { readonly x: number; readonly y: number; readonly z: number } | null {
  const a =
    args !== null && typeof args === 'object' && !Array.isArray(args)
      ? (args as Record<string, Json>)
      : {};

  const handle = typeof a['handle'] === 'string' && a['handle'] !== '' ? a['handle'] : null;
  if (handle !== null && typeof ctx.resolveEntityPosition === 'function') {
    const resolved = ctx.resolveEntityPosition(handle);
    if (resolved !== null && isValidPosition(resolved)) {
      return { x: resolved.x, y: resolved.y, z: resolved.z };
    }
  }

  const rawPos = a['creeperPos'];
  if (rawPos !== null && rawPos !== undefined && typeof rawPos === 'object' && !Array.isArray(rawPos)) {
    const obj = rawPos as Record<string, Json>;
    const x = obj['x'];
    const y = obj['y'];
    const z = obj['z'];
    if (
      typeof x === 'number' &&
      Number.isFinite(x) &&
      typeof y === 'number' &&
      Number.isFinite(y) &&
      typeof z === 'number' &&
      Number.isFinite(z)
    ) {
      return { x, y, z };
    }
  }

  return null;
}

/** 探测沿 `(ux, uz)` 前方 1 格是否存在可自动跨上的 1 格实心台阶（头顶两格均需可穿过）。 */
export function needsStepUpAhead(
  bot: McBotLike,
  curPos: { readonly x: number; readonly y: number; readonly z: number },
  ux: number,
  uz: number,
): boolean {
  const aheadX = Math.floor(curPos.x + ux * 0.9);
  const aheadZ = Math.floor(curPos.z + uz * 0.9);
  const curY = Math.floor(curPos.y);
  const aheadFeet = safeBlockAt(bot, { x: aheadX, y: curY, z: aheadZ });
  const aheadHead = safeBlockAt(bot, { x: aheadX, y: curY + 1, z: aheadZ });
  const aheadTop = safeBlockAt(bot, { x: aheadX, y: curY + 2, z: aheadZ });
  return (
    isSolidBlocking(aheadFeet) &&
    isPassableNonHazard(aheadHead) &&
    isPassableNonHazard(aheadTop)
  );
}

/** 探测沿 `(ux, uz)` 前方 1 格是否为岩浆/火源或 >=2 格悬崖跌落，防止盲冲坠崖。 */
export function isHazardOrDropAhead(
  bot: McBotLike,
  curPos: { readonly x: number; readonly y: number; readonly z: number },
  ux: number,
  uz: number,
): boolean {
  const aheadX = Math.floor(curPos.x + ux * 0.9);
  const aheadZ = Math.floor(curPos.z + uz * 0.9);
  const curY = Math.floor(curPos.y);
  const aheadFeet = safeBlockAt(bot, { x: aheadX, y: curY, z: aheadZ });
  const ground1 = safeBlockAt(bot, { x: aheadX, y: curY - 1, z: aheadZ });
  const ground2 = safeBlockAt(bot, { x: aheadX, y: curY - 2, z: aheadZ });
  if (aheadFeet === null && ground1 === null && ground2 === null) {
    return false;
  }
  const isDanger = (blk: McBlockView | null): boolean =>
    blk !== null && LAVA_FIRE_BLOCKS.has(normalizeMcBlockName(blk.name));
  const isWater = (blk: McBlockView | null): boolean =>
    blk !== null && WATER_BLOCKS.has(normalizeMcBlockName(blk.name));
  if (isDanger(aheadFeet) || isDanger(ground1)) {
    return true;
  }
  const feetOpen = aheadFeet !== null && !isSolidBlocking(aheadFeet);
  const g1Drop = ground1 !== null && !isSolidBlocking(ground1) && !isWater(ground1);
  const g2Drop = ground2 !== null && !isSolidBlocking(ground2) && !isWater(ground2);
  return feetOpen && g1Drop && g2Drop;
}

/**
 * 通用扇形安全撤离方向选择（苦力怕 `flee-creeper` 与战术受击脱困 `retreat-step` 共用）。
 */
export function selectSafeEscapeSector(
  bot: McBotLike,
  selfPos: { readonly x: number; readonly y: number; readonly z: number },
  threatPos: { readonly x: number; readonly y: number; readonly z: number },
  options: EscapeSectorOptions = {},
): CreeperSectorChoice | null {
  const dx0 = selfPos.x - threatPos.x;
  const dz0 = selfPos.z - threatPos.z;
  const initialDist = Math.hypot(dx0, dz0);

  let baseUx: number;
  let baseUz: number;
  if (initialDist > 1e-6) {
    baseUx = dx0 / initialDist;
    baseUz = dz0 / initialDist;
  } else {
    const yaw = readFiniteNumberProp(bot.entity, 'yaw') ?? 0;
    baseUx = -Math.sin(yaw);
    baseUz = -Math.cos(yaw);
  }

  const sectorOrder = options.sectorOrder ?? ([0, 45, -45, 90, -90, 135, -135] as const);
  const maxSteps = Math.max(2, Math.min(14, Math.floor(options.maxSteps ?? 7)));
  const minSep = options.minTargetSeparation ?? 5.5;
  const desiredSep = Math.max(minSep, options.desiredTargetSeparation ?? minSep);
  const minMove = options.minMoveDistance ?? 1.5;
  const hooks = options.hooks ?? {};

  const startCellX = Math.floor(selfPos.x);
  const startCellY = Math.floor(selfPos.y);
  const startCellZ = Math.floor(selfPos.z);
  const otherHostiles = scanNearbyHostiles(bot, {
    maxDistance: 12,
    includeCreepers: true,
  }).filter(
    (h) => Math.hypot(h.position.x - threatPos.x, h.position.z - threatPos.z) >= 1.0,
  );
  const choices: CreeperSectorChoice[] = [];

  const probeSectors = (sectors: readonly number[], allowWater: boolean): void => {
    const isCornerPassable = (blk: McBlockView | null): boolean =>
      isPassableNonHazard(blk) ||
      (allowWater && blk !== null && WATER_BLOCKS.has(normalizeMcBlockName(blk.name)));

    for (const sectorDeg of sectors) {
      const rad = (sectorDeg * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      const ux = baseUx * cos - baseUz * sin;
      const uz = baseUx * sin + baseUz * cos;

      let simY = startCellY;
      let lastCellX = startCellX;
      let lastCellZ = startCellZ;
      let usedWater = false;
      let bestInSector: CreeperSectorChoice | null = null;

      for (let step = 1; step <= maxSteps; step += 1) {
        const cx = Math.floor(selfPos.x + ux * step);
        const cz = Math.floor(selfPos.z + uz * step);
        if (cx === lastCellX && cz === lastCellZ) continue;

        let steppedY: number | null = null;
        let stepUsedWater = false;
        for (const dy of [0, 1, -1] as const) {
          const cy = simY + dy;
          const candidateCenter = { x: cx + 0.5, y: cy, z: cz + 0.5 };
          if (hooks.checkWithinAutonomyRadius !== undefined) {
            const guard = hooks.checkWithinAutonomyRadius(candidateCenter);
            if (!guard.ok) continue;
          }
          if (dy === 1) {
            const prevCeil = safeBlockAt(bot, { x: lastCellX, y: simY + 2, z: lastCellZ });
            if (prevCeil !== null && isSolidBlocking(prevCeil)) continue;
          }
          if (cx !== lastCellX && cz !== lastCellZ) {
            const cornerAOk =
              isCornerPassable(safeBlockAt(bot, { x: cx, y: cy, z: lastCellZ })) &&
              isCornerPassable(safeBlockAt(bot, { x: cx, y: cy + 1, z: lastCellZ }));
            const cornerBOk =
              isCornerPassable(safeBlockAt(bot, { x: lastCellX, y: cy, z: cz })) &&
              isCornerPassable(safeBlockAt(bot, { x: lastCellX, y: cy + 1, z: cz }));
            if (!cornerAOk && !cornerBOk) continue;
          }
          if (isSafeLandSpot(bot, { x: cx, y: cy, z: cz })) {
            steppedY = cy;
            stepUsedWater = false;
            break;
          }
          if (allowWater && isSafeWaterEscapeSpot(bot, { x: cx, y: cy, z: cz })) {
            steppedY = cy;
            stepUsedWater = true;
            break;
          }
        }

        if (steppedY === null) break;

        if (stepUsedWater) usedWater = true;
        simY = steppedY;
        lastCellX = cx;
        lastCellZ = cz;
        const targetCenter = { x: cx + 0.5, y: simY, z: cz + 0.5 };
        const midCenter = {
          x: (selfPos.x + targetCenter.x) * 0.5,
          z: (selfPos.z + targetCenter.z) * 0.5,
        };
        let minOtherHostileDist = Infinity;
        for (const hostile of otherHostiles) {
          const dEnd = Math.hypot(targetCenter.x - hostile.position.x, targetCenter.z - hostile.position.z);
          const dMid = Math.hypot(midCenter.x - hostile.position.x, midCenter.z - hostile.position.z);
          const dMin = Math.min(dEnd, dMid);
          if (dMin < minOtherHostileDist) {
            minOtherHostileDist = dMin;
          }
        }
        const distFromThreat = Math.hypot(targetCenter.x - threatPos.x, targetCenter.z - threatPos.z);
        const moved = Math.hypot(targetCenter.x - selfPos.x, targetCenter.z - selfPos.z);
        bestInSector = {
          sectorDeg,
          target: { x: cx, y: simY, z: cz },
          targetCenter,
          distFromCreeper: distFromThreat,
          moved,
          minOtherHostileDist,
          gainsOrKeepsElevation: simY >= startCellY,
          usesWater: usedWater,
          ux,
          uz,
        };
        if (distFromThreat >= desiredSep + 0.5 && moved >= desiredSep - 1.0) break;
      }

      if (
        bestInSector !== null &&
        bestInSector.moved >= minMove &&
        (bestInSector.distFromCreeper > initialDist + 0.5 || bestInSector.distFromCreeper >= minSep)
      ) {
        choices.push(bestInSector);
      }
    }
  };

  probeSectors(sectorOrder, false);
  if (options.allowWaterFallback === true && !choices.some((c) => c.distFromCreeper >= minSep)) {
    probeSectors(sectorOrder, true);
  }

  if (choices.length === 0) return null;

  choices.sort((a, b) => {
    const aSafe = a.distFromCreeper >= minSep ? 1 : 0;
    const bSafe = b.distFromCreeper >= minSep ? 1 : 0;
    if (bSafe !== aSafe) return bSafe - aSafe;
    const aOtherOk = a.minOtherHostileDist >= 4.5 ? 1 : 0;
    const bOtherOk = b.minOtherHostileDist >= 4.5 ? 1 : 0;
    if (bOtherOk !== aOtherOk) return bOtherOk - aOtherOk;
    const aDry = a.usesWater ? 0 : 1;
    const bDry = b.usesWater ? 0 : 1;
    if (bDry !== aDry) return bDry - aDry;
    const aElev = a.gainsOrKeepsElevation ? 1 : 0;
    const bElev = b.gainsOrKeepsElevation ? 1 : 0;
    if (bElev !== aElev) return bElev - aElev;
    const angleDiff = Math.abs(a.sectorDeg) - Math.abs(b.sectorDeg);
    if (aSafe === 1 && angleDiff !== 0) return angleDiff;
    if (Math.abs(b.distFromCreeper - a.distFromCreeper) > 0.4) {
      return b.distFromCreeper - a.distFromCreeper;
    }
    return angleDiff;
  });

  return choices[0] ?? null;
}

function selectCreeperFleeSector(
  bot: McBotLike,
  selfPos: { readonly x: number; readonly y: number; readonly z: number },
  creeperPos: { readonly x: number; readonly y: number; readonly z: number },
  hooks: HazardReflexHooks,
  desiredSeparation = CREEPER_DESIRED_SEPARATION,
): CreeperSectorChoice | null {
  return selectSafeEscapeSector(bot, selfPos, creeperPos, {
    sectorOrder: [0, 45, -45, 90, -90],
    maxSteps: 12,
    minTargetSeparation: 7.0,
    desiredTargetSeparation: desiredSeparation,
    minMoveDistance: 1.5,
    allowWaterFallback: true,
    hooks,
  });
}

/**
 * `flee-creeper`：按 0° / ±45° / ±90° 扇形探测安全逃生方向，避开悬崖、岩浆与活动半径边界，
 * 优先走干燥地面拉开至安全脱离距离（默认 11.5 格、底线 >= 7 格），地形被河水阻挡时允许下水脱险。
 */
export function fleeCreeper(bot: McBotLike, hooks: HazardReflexHooks = {}) {
  return async (args: Json, ctx: MoveContext): Promise<PrimitiveResult> => {
    const alive = ctx.checkAlive();
    if (!alive.ok) {
      return { outcome: 'invalidated', reason: alive.reason ?? '急停中', output: null };
    }

    const startPos = readSelfPosition(bot);
    if (startPos === null) {
      return { outcome: 'failure', reason: '本体位置未知', output: null };
    }

    const creeperPos = resolveCreeperCenter(args, ctx);
    if (creeperPos === null) {
      return { outcome: 'failure', reason: '无法定位苦力怕位置', output: null };
    }

    const a =
      args !== null && typeof args === 'object' && !Array.isArray(args)
        ? (args as Record<string, Json>)
        : {};
    const rawTargetDistance = a['targetDistance'];
    const desiredSep =
      typeof rawTargetDistance === 'number' && Number.isFinite(rawTargetDistance)
        ? Math.max(7.0, Math.min(14.0, rawTargetDistance))
        : CREEPER_DESIRED_SEPARATION;
    const handle = typeof a['handle'] === 'string' && a['handle'] !== '' ? a['handle'] : null;

    const startDist = Math.hypot(startPos.x - creeperPos.x, startPos.z - creeperPos.z);
    if (startDist >= desiredSep) {
      return {
        outcome: 'success',
        output: { fled: true, distance: Number(startDist.toFixed(2)), sectorDeg: 0 },
      };
    }

    const choice = selectCreeperFleeSector(bot, startPos, creeperPos, hooks, desiredSep);
    if (choice === null) {
      return {
        outcome: 'failure',
        reason: 'flee_creeper_no_safe_sector',
        output: { fled: false, distance: Number(startDist.toFixed(2)) },
      };
    }

    const stopTargetDist = Math.max(7.0, Math.min(desiredSep, choice.distFromCreeper - 0.1));
    const budgetMs = Number.isFinite(ctx.remainingMs)
      ? Math.max(50, Math.min(ctx.remainingMs, 4500))
      : 4500;
    const started = Date.now();
    let bestMoved = 0;
    let stalledSlices = 0;
    let interruptedReason: string | null = null;

    try {
      await lookTowardPoint(bot, startPos, choice.targetCenter);
      if (!ctx.checkAlive().ok) {
        return { outcome: 'interrupted', reason: '急停', output: null };
      }
      bot.setControlState?.('sprint', true);
      bot.setControlState?.('forward', true);

      while (Date.now() - started < budgetMs) {
        await sleep(25);
        const still = ctx.checkAlive();
        if (!still.ok) {
          interruptedReason = still.reason ?? '急停';
          break;
        }

        const cur = readSelfPosition(bot);
        if (cur === null) break;

        const liveCreeper =
          (handle !== null && typeof ctx.resolveEntityPosition === 'function'
            ? ctx.resolveEntityPosition(handle)
            : null) ?? creeperPos;
        const curCreeperDist = Math.hypot(cur.x - liveCreeper.x, cur.z - liveCreeper.z);
        const remTarget = Math.hypot(choice.targetCenter.x - cur.x, choice.targetCenter.z - cur.z);
        const moved = Math.hypot(cur.x - startPos.x, cur.z - startPos.z);

        if (curCreeperDist >= stopTargetDist) {
          return {
            outcome: 'success',
            output: {
              fled: true,
              distance: Number(curCreeperDist.toFixed(2)),
              moved: Number(moved.toFixed(2)),
              sectorDeg: choice.sectorDeg,
              usedWater: choice.usesWater,
              target: posToJson(choice.target),
            },
          };
        }
        const liveTargetDistFromCreeper = Math.hypot(
          choice.targetCenter.x - liveCreeper.x,
          choice.targetCenter.z - liveCreeper.z,
        );
        if (
          moved >= choice.moved + 0.25 ||
          (remTarget <= 0.25 && (liveTargetDistFromCreeper < 7.0 || curCreeperDist >= stopTargetDist))
        ) {
          break;
        }

        if (
          hooks.checkWithinAutonomyRadius !== undefined &&
          !hooks.checkWithinAutonomyRadius({
            x: cur.x + choice.ux * 0.6,
            y: cur.y,
            z: cur.z + choice.uz * 0.6,
          }).ok
        ) {
          break;
        }
        if (isHazardOrDropAhead(bot, cur, choice.ux, choice.uz)) {
          break;
        }
        const feetBlk = choice.usesWater
          ? safeBlockAt(bot, { x: Math.floor(cur.x), y: Math.floor(cur.y), z: Math.floor(cur.z) })
          : null;
        const swimmingNow =
          feetBlk !== null && WATER_BLOCKS.has(normalizeMcBlockName(feetBlk.name));
        bot.setControlState?.(
          'jump',
          swimmingNow || needsStepUpAhead(bot, cur, choice.ux, choice.uz),
        );

        await lookTowardPoint(bot, cur, choice.targetCenter);

        if (moved - bestMoved >= 0.03) {
          bestMoved = moved;
          stalledSlices = 0;
        } else {
          stalledSlices += 1;
          if (stalledSlices >= 10) break;
        }
      }
    } finally {
      releaseControls(bot, ['forward', 'sprint', 'jump']);
    }

    if (interruptedReason !== null) {
      return { outcome: 'interrupted', reason: interruptedReason, output: null };
    }
    const postAlive = ctx.checkAlive();
    if (!postAlive.ok) {
      return { outcome: 'interrupted', reason: postAlive.reason ?? '急停', output: null };
    }

    const endPos = readSelfPosition(bot);
    if (endPos !== null) {
      const liveCreeper =
        (handle !== null && typeof ctx.resolveEntityPosition === 'function'
          ? ctx.resolveEntityPosition(handle)
          : null) ?? creeperPos;
      const endDist = Math.hypot(endPos.x - liveCreeper.x, endPos.z - liveCreeper.z);
      const moved = Math.hypot(endPos.x - startPos.x, endPos.z - startPos.z);
      if (endDist >= 7.0) {
        return {
          outcome: 'success',
          output: {
            fled: true,
            distance: Number(endDist.toFixed(2)),
            moved: Number(moved.toFixed(2)),
            sectorDeg: choice.sectorDeg,
            usedWater: choice.usesWater,
            target: posToJson(choice.target),
          },
        };
      }
      return {
        outcome: 'failure',
        reason: 'flee_creeper_insufficient_separation',
        output: {
          fled: false,
          distance: Number(endDist.toFixed(2)),
          moved: Number(moved.toFixed(2)),
          sectorDeg: choice.sectorDeg,
          usedWater: choice.usesWater,
          target: posToJson(choice.target),
        },
      };
    }

    return {
      outcome: 'failure',
      reason: 'flee_creeper_stalled',
      output: { fled: false, sectorDeg: choice.sectorDeg, target: posToJson(choice.target) },
    };
  };
}

function resolveThreatPosFromStepArgs(
  bot: McBotLike,
  startPos: { readonly x: number; readonly y: number; readonly z: number },
  args: Json,
  ctx: MoveContext,
): { readonly x: number; readonly y: number; readonly z: number } {
  const a =
    args !== null && typeof args === 'object' && !Array.isArray(args)
      ? (args as Record<string, Json>)
      : {};
  const handle = typeof a['handle'] === 'string' && a['handle'] !== '' ? a['handle'] : null;
  if (handle !== null && typeof ctx.resolveEntityPosition === 'function') {
    const resolved = ctx.resolveEntityPosition(handle);
    if (resolved !== null && isValidPosition(resolved)) {
      return { x: resolved.x, y: resolved.y, z: resolved.z };
    }
  }
  const rawDir = a['direction'];
  if (rawDir !== undefined && rawDir !== null && typeof rawDir === 'object' && !Array.isArray(rawDir)) {
    const d = rawDir as Record<string, Json>;
    const tx = Number(d['x']);
    const ty = Number(d['y'] ?? startPos.y);
    const tz = Number(d['z']);
    if (Number.isFinite(tx) && Number.isFinite(tz)) {
      return { x: tx, y: Number.isFinite(ty) ? ty : startPos.y, z: tz };
    }
  }
  if (typeof rawDir === 'number' && Number.isFinite(rawDir)) {
    return {
      x: startPos.x - 4 * Math.sin(rawDir),
      y: startPos.y,
      z: startPos.z - 4 * Math.cos(rawDir),
    };
  }
  const yaw = readFiniteNumberProp(bot.entity, 'yaw') ?? 0;
  return {
    x: startPos.x - 4 * Math.sin(yaw),
    y: startPos.y,
    z: startPos.z - 4 * Math.cos(yaw),
  };
}

/**
 * 扇形战术疾跑脱困原语（`step-back` 反射增强封装）：
 *   - 在真实地面环境（脚下可站立实心方块）用 0°/±45°/±90°/±135° 安全扇区转身疾跑拉开 5–6 格，
 *     避开悬崖/岩浆/其他敌怪并自动跳 1 格台阶；无安全路时诚实快败（绝不盲目倒退跳崖）。
 *   - 对无地形数据的极简测试替身（脚下非实心/air）无缝降级回传统 `fallbackStepBack`。
 */
export function createTacticalStepBack(
  bot: McBotLike,
  fallbackStepBack: (args: Json, ctx: MoveContext) => Promise<PrimitiveResult>,
  hooks: HazardReflexHooks = {},
) {
  return async (args: Json, ctx: MoveContext): Promise<PrimitiveResult> => {
    const alive = ctx.checkAlive();
    if (!alive.ok) {
      return { outcome: 'invalidated', reason: alive.reason ?? '不可执行', output: null };
    }

    const startPos = readSelfPosition(bot);
    const fx = startPos !== null ? Math.floor(startPos.x) : 0;
    const fy = startPos !== null ? Math.floor(startPos.y) : 0;
    const fz = startPos !== null ? Math.floor(startPos.z) : 0;
    const underBlk =
      startPos !== null ? safeBlockAt(bot, { x: fx, y: fy - 1, z: fz }) : null;
    let cardinalLoaded = 0;
    if (startPos !== null) {
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        const g = safeBlockAt(bot, { x: fx + dx, y: fy - 1, z: fz + dz });
        const w = safeBlockAt(bot, { x: fx + dx, y: fy, z: fz + dz });
        if (isSolidBlocking(g) || isSolidBlocking(w)) {
          cardinalLoaded += 1;
        }
      }
    }
    if (startPos === null || underBlk === null || !isSolidBlocking(underBlk) || cardinalLoaded < 1) {
      return await fallbackStepBack(args, ctx);
    }

    const a =
      args !== null && typeof args === 'object' && !Array.isArray(args)
        ? (args as Record<string, Json>)
        : {};
    const targetSep = Math.max(Number(a['tacticalDistance'] ?? a['distance'] ?? 5.5) || 5.5, 5.5);
    const threatPos = resolveThreatPosFromStepArgs(bot, startPos, args, ctx);
    const choice = selectSafeEscapeSector(bot, startPos, threatPos, {
      sectorOrder: [0, 45, -45, 90, -90, 135, -135],
      maxSteps: 7,
      minTargetSeparation: targetSep,
      minMoveDistance: 1.5,
      allowWaterFallback: true,
      hooks,
    });
    if (choice === null) {
      return {
        outcome: 'failure',
        reason: 'no_safe_escape_sector',
        output: { retreatedDistance: 0, mode: 'tactical-sprint' },
      };
    }

    const budgetMs = Number.isFinite(ctx.remainingMs)
      ? Math.max(50, Math.min(ctx.remainingMs, 2000))
      : 2000;
    const started = Date.now();
    let bestMoved = 0;
    let stalledSlices = 0;
    let interruptedReason: string | null = null;

    try {
      await lookTowardPoint(bot, startPos, choice.targetCenter);
      if (!ctx.checkAlive().ok) {
        return { outcome: 'interrupted', reason: '急停', output: null };
      }
      bot.setControlState?.('sprint', true);
      bot.setControlState?.('forward', true);

      while (Date.now() - started < budgetMs) {
        await sleep(50);
        const still = ctx.checkAlive();
        if (!still.ok) {
          interruptedReason = still.reason ?? '急停';
          break;
        }
        const cur = readSelfPosition(bot);
        if (cur === null) break;

        const moved = Math.hypot(cur.x - startPos.x, cur.z - startPos.z);
        const curSep = Math.hypot(cur.x - threatPos.x, cur.z - threatPos.z);
        const remTarget = Math.hypot(choice.targetCenter.x - cur.x, choice.targetCenter.z - cur.z);
        if (curSep >= targetSep || moved >= choice.moved || remTarget <= 0.35) {
          break;
        }
        if (isHazardOrDropAhead(bot, cur, choice.ux, choice.uz)) {
          break;
        }
        bot.setControlState?.('jump', needsStepUpAhead(bot, cur, choice.ux, choice.uz));
        await lookTowardPoint(bot, cur, choice.targetCenter);

        if (moved - bestMoved >= 0.03) {
          bestMoved = moved;
          stalledSlices = 0;
        } else {
          stalledSlices += 1;
          if (stalledSlices >= 4) break;
        }
      }
    } finally {
      releaseControls(bot, ['forward', 'sprint', 'jump']);
    }

    if (interruptedReason !== null) {
      return { outcome: 'interrupted', reason: interruptedReason, output: null };
    }
    const postAlive = ctx.checkAlive();
    if (!postAlive.ok) {
      return { outcome: 'interrupted', reason: postAlive.reason ?? '急停', output: null };
    }

    const endPos = readSelfPosition(bot);
    const moved = endPos !== null ? Number(Math.hypot(endPos.x - startPos.x, endPos.z - startPos.z).toFixed(2)) : 0;
    if (moved < 0.05) {
      // 仅当身后紧邻 1 格经过严格实景安全校验为坚实陆地（非悬崖/岩浆/阻挡）时才退步兜底（兼顾只模拟 back 键的离线测试）
      const awayX = startPos.x - threatPos.x;
      const awayZ = startPos.z - threatPos.z;
      const awayNorm = Math.hypot(awayX, awayZ);
      const backCell =
        awayNorm > 1e-6
          ? { x: Math.floor(startPos.x + awayX / awayNorm), y: fy, z: Math.floor(startPos.z + awayZ / awayNorm) }
          : null;
      if (backCell !== null && isSafeLandSpot(bot, backCell)) {
        const remMs = Math.max(250, (Number.isFinite(ctx.remainingMs) ? ctx.remainingMs : 2000) - (Date.now() - started));
        return await fallbackStepBack(args, { ...ctx, remainingMs: remMs });
      }
    }
    const minOk = Math.min(2.0, choice.moved * 0.6);
    if (moved < Math.max(0.8, minOk)) {
      return {
        outcome: 'failure',
        reason: `战术撤离受阻（仅移动 ${moved} 格）`,
        output: { retreatedDistance: moved, sectorDeg: choice.sectorDeg, mode: 'tactical-sprint' },
      };
    }

    return {
      outcome: 'success',
      output: {
        retreatedDistance: moved,
        sectorDeg: choice.sectorDeg,
        mode: 'tactical-sprint',
      },
    };
  };
}

function isSteppableOneBlockFloor(block: McBlockView | null): boolean {
  if (!isSolidSafeFloor(block) || block === null) return false;
  const norm = normalizeMcBlockName(block.name);
  if (
    norm === 'iron_door' ||
    norm === 'oak_fence' ||
    norm === 'nether_brick_fence' ||
    norm.endsWith('_fence') ||
    norm.endsWith('_wall') ||
    norm.endsWith('_fence_gate') ||
    norm.endsWith('_door')
  ) {
    return false;
  }
  if (Array.isArray(block.shapes) && block.shapes.length > 0) {
    for (const s of block.shapes) {
      if (typeof s[4] === 'number' && s[4] > 1.05) {
        return false;
      }
    }
  }
  return true;
}

function isDiagonalCornerClear(
  bot: McBotLike,
  prevX: number,
  prevZ: number,
  sx: number,
  sz: number,
  y: number,
): boolean {
  if (sx === prevX || sz === prevZ) return true;
  const cornerA =
    isPassableNonHazard(safeBlockAt(bot, { x: sx, y, z: prevZ })) &&
    isPassableNonHazard(safeBlockAt(bot, { x: sx, y: y + 1, z: prevZ }));
  const cornerB =
    isPassableNonHazard(safeBlockAt(bot, { x: prevX, y, z: sz })) &&
    isPassableNonHazard(safeBlockAt(bot, { x: prevX, y: y + 1, z: sz }));
  return cornerA || cornerB;
}

/**
 * 校验苦力怕 `retreat-step` 回退前是否安全（防跳崖、防踏入岩浆/火源、防越出活动半径）。
 */
export function isCreeperRetreatStepSafe(
  bot: McBotLike | null,
  facts: Json,
  checkWithinAutonomyRadius?: (pos: BlockPos) => SupervisorGuardResult,
): boolean {
  const selfPos = readSelfPosition(bot);
  if (bot === null || selfPos === null) return false;
  if (facts === null || typeof facts !== 'object' || Array.isArray(facts)) return false;
  const f = facts as Record<string, Json>;
  const rawTarget = f['retreatTarget'];
  if (rawTarget === undefined || rawTarget === null || typeof rawTarget !== 'object' || Array.isArray(rawTarget)) {
    return false;
  }
  const rt = rawTarget as Record<string, Json>;
  const tx = Number(rt['x']);
  const ty = Number(rt['y']);
  const tz = Number(rt['z']);
  if (!Number.isFinite(tx) || !Number.isFinite(ty) || !Number.isFinite(tz)) return false;

  const dx = tx + 0.5 - selfPos.x;
  const dz = tz + 0.5 - selfPos.z;
  const dist = Math.hypot(dx, dz);
  if (dist <= 1e-6) return false;

  let curY = Math.floor(selfPos.y);
  let prevX = Math.floor(selfPos.x);
  let prevZ = Math.floor(selfPos.z);

  const steps = Math.max(2, Math.ceil(dist * 2));
  for (let i = 1; i <= steps; i += 1) {
    const frac = i / steps;
    const sx = Math.floor(selfPos.x + dx * frac);
    const sz = Math.floor(selfPos.z + dz * frac);
    if (sx === prevX && sz === prevZ) continue;

    const feet = safeBlockAt(bot, { x: sx, y: curY, z: sz });
    const head = safeBlockAt(bot, { x: sx, y: curY + 1, z: sz });

    if (isPassableNonHazard(feet) && isPassableNonHazard(head)) {
      if (!isDiagonalCornerClear(bot, prevX, prevZ, sx, sz, curY)) {
        return false;
      }
      if (checkWithinAutonomyRadius !== undefined) {
        const guard = checkWithinAutonomyRadius({ x: sx + 0.5, y: curY, z: sz + 0.5 });
        if (!guard.ok) return false;
      }
      const floor1 = safeBlockAt(bot, { x: sx, y: curY - 1, z: sz });
      const floor2 = safeBlockAt(bot, { x: sx, y: curY - 2, z: sz });
      if (isSolidSafeFloor(floor1)) {
        prevX = sx;
        prevZ = sz;
        continue;
      }
      if (isPassableNonHazard(floor1) && isSolidSafeFloor(floor2)) {
        curY -= 1;
        prevX = sx;
        prevZ = sz;
        continue;
      }
      return false;
    }

    // 支持沿着矿道/斜坡向上 1 格台阶的安全后退（拦截栅栏/石墙/关门及双侧角柱死角）
    if (isSteppableOneBlockFloor(feet)) {
      const prevCeil = safeBlockAt(bot, { x: prevX, y: curY + 2, z: prevZ });
      const upFeet = safeBlockAt(bot, { x: sx, y: curY + 1, z: sz });
      const upHead = safeBlockAt(bot, { x: sx, y: curY + 2, z: sz });
      if (
        isPassableNonHazard(prevCeil) &&
        isPassableNonHazard(upFeet) &&
        isPassableNonHazard(upHead) &&
        isDiagonalCornerClear(bot, prevX, prevZ, sx, sz, curY + 1)
      ) {
        if (checkWithinAutonomyRadius !== undefined) {
          const guard = checkWithinAutonomyRadius({ x: sx + 0.5, y: curY + 1, z: sz + 0.5 });
          if (!guard.ok) return false;
        }
        curY += 1;
        prevX = sx;
        prevZ = sz;
        continue;
      }
    }

    return false;
  }
  return true;
}

/**
 * 将四类环境/苦力怕危险反射结果转译为纯自然语言观察文本（严禁透出任何内部通道/候选 ID）。
 */
export function formatHazardReflexObservation(input: {
  readonly channelId: string;
  readonly candidateId: string;
  readonly outcome: string | null;
  readonly executed: boolean;
  readonly preemptedBehavior: string | null;
  readonly failureReason?: string | null;
}): string {
  const preemptNote = input.preemptedBehavior ? '（已先停下手头的动作）' : '';
  const ok = input.executed && input.outcome === 'success';

  switch (input.channelId) {
    case 'on-lava-fire':
      return ok
        ? `刚才差点被岩浆或火焰烧到，我立刻躲到了安全位置${preemptNote}。`
        : `刚才脚下着火或碰到岩浆了，但周围没找到安全落脚点，快帮帮我${preemptNote}！`;
    case 'on-suffocating':
      if (ok) {
        return input.candidateId === 'clear-suffocating-block'
          ? `刚才头顶被沙土埋住差点窒息，我赶紧把堵在头上的沙砾清开了${preemptNote}。`
          : `刚才脑袋卡进方块里差点窒息，我马上侧身退到空旷处透气了${preemptNote}。`;
      }
      return `刚才脑袋被方块堵住快窒息了，周围没法直接走脱也不敢乱拆方块，快来拉我一把${preemptNote}！`;
    case 'on-drowning':
      if (ok) {
        return `水下快憋不住气了，我赶紧往水面上浮去换了一口气${preemptNote}。`;
      }
      if (input.failureReason === 'surface_ceiling_blocked') {
        return `水下头顶全被实心岩顶封死了，12 格内也没找到露天或气穴出口，快帮我想想办法${preemptNote}！`;
      }
      return `水下氧气快耗尽了，但头顶好像被挡住没法直接浮出水面，需要帮忙${preemptNote}！`;
    case 'on-creeper-fuse':
      if (ok) {
        return input.candidateId === 'retreat-step'
          ? `附近有苦力怕太近了，地形不太好绕开，我先往后退开几步警戒${preemptNote}！`
          : `附近有苦力怕靠太近要炸了，我赶紧冲刺拉开到了安全距离${preemptNote}！`;
      }
      return `附近有苦力怕非常危险，但周围地形挡住没法顺畅撤离，得赶紧想想办法${preemptNote}！`;
    default:
      return ok
        ? `刚才遇到突发环境危险，我先自保躲开啦${preemptNote}。`
        : `刚才遇到突发环境危险，目前不太好脱身，需要支援${preemptNote}！`;
  }
}
