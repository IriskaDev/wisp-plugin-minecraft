/**
 * Layer 1 · 跨版本方块语义薄适配器（MC 1.13–1.21+）。
 *
 * 纪律：
 *   1. 仅消费 live `McBlockView` / `McBotLike` 只读属性，严禁在 `src/` 导入 `minecraft-data` 或 `prismarine-physics`；
 *   2. 严格区分广义含水（`isWaterLike`）、可游水体（`isSwimmableWater`，含 4 种水草不含气泡柱与实心含水块）、
 *      气泡柱（`isBubbleColumn`）与含水实心块（`isWaterloggedSolid`，`isPassable = false`）；
 *   3. 严格区分易融自然冰（`ice` / `frosted_ice` -> `'fragile_ice'`）与耐久冰（`packed_ice` / `blue_ice` -> `'dense_ice'`），
 *      并统一读取或回退物理摩擦系数 `friction`；
 *   4. 复用 `world.ts` 门扇属性与碰撞箱解析，给出开放木门 `0.59375` / `0.40625` 居中偏移。
 */

import {
  HAZARDOUS_MOVE_BLOCKS,
  isDoorBlockName,
  isFenceGateBlockName,
  isRedstoneOnlyDoorName,
  readBlockOpenState,
  readBlockProperties,
  toVec3,
  type BlockPos,
  type McBlockView,
  type McBotLike,
} from '../../primitives/world.js';
import {
  isBlockWaterlogged,
  isClimbableBlockName,
  isFallingBlockName,
  isFenceOrWallTallName,
} from '../../primitives/block-meta.js';
import { normalizeMcBlockName } from '../../runtime/supervisor.js';
import type { BlockSemantics, BlockSemanticsAdapterLike, IceKind } from '../types.js';

const DEFAULT_BLOCK_FRICTION = 0.6;
const STANDARD_ICE_FRICTION = 0.98;
const BLUE_ICE_FRICTION = 0.989;

const AIR_NAMES: ReadonlySet<string> = new Set(['air', 'cave_air', 'void_air']);
const PURE_WATER_NAMES: ReadonlySet<string> = new Set(['water', 'flowing_water']);
const SWIMMABLE_WATER_PLANTS: ReadonlySet<string> = new Set([
  'seagrass',
  'tall_seagrass',
  'kelp',
  'kelp_plant',
]);
const LAVA_NAMES: ReadonlySet<string> = new Set(['lava', 'flowing_lava']);
const FIRE_HEAT_NAMES: ReadonlySet<string> = new Set([
  'fire',
  'soul_fire',
  'campfire',
  'soul_campfire',
  'magma_block',
]);

const FRAGILE_ICE_NAMES: ReadonlySet<string> = new Set(['ice', 'frosted_ice']);
const DENSE_ICE_NAMES: ReadonlySet<string> = new Set(['packed_ice', 'blue_ice']);

export const UNBREAKABLE_NAMES: ReadonlySet<string> = new Set([
  'bedrock',
  'barrier',
  'command_block',
  'repeating_command_block',
  'chain_command_block',
  'structure_block',
  'jigsaw',
  'end_portal_frame',
  'end_portal',
  'nether_portal',
  'end_gateway',
  'reinforced_deepslate',
  'light',
]);

const NON_FLOOR_HAZARDS: ReadonlySet<string> = new Set([
  'fire',
  'soul_fire',
  'powder_snow',
  'sweet_berry_bush',
  'wither_rose',
  'cobweb',
  'web',
]);

const WATERLOGGED_SOLID_EXACT: ReadonlySet<string> = new Set([
  'stairs',
  'slab',
  'trapdoor',
  'trap_door',
  'fence',
  'wall',
]);

function parseBoolValue(raw: unknown): boolean | null {
  if (typeof raw === 'boolean') return raw;
  if (raw === 'true' || raw === 1 || raw === '1') return true;
  if (raw === 'false' || raw === 0 || raw === '0') return false;
  return null;
}

function parseIntValue(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.floor(raw);
  if (typeof raw === 'string' && raw.trim() !== '') {
    const n = Number(raw);
    if (Number.isFinite(n)) return Math.floor(n);
  }
  return null;
}

function readBlockProp(block: McBlockView, key: string): unknown {
  const props = readBlockProperties(block);
  if (props !== null) {
    const val = Reflect.get(props, key);
    if (val !== undefined) return val;
  }
  const rawProps = Reflect.get(block as object, 'properties');
  if (rawProps !== null && rawProps !== undefined && typeof rawProps === 'object') {
    const val = Reflect.get(rawProps, key);
    if (val !== undefined) return val;
  }
  return Reflect.get(block as object, key);
}

function isTrapdoorName(name: string): boolean {
  return name === 'trapdoor' || name === 'trap_door' || name.endsWith('_trapdoor');
}

function isWaterloggedSolidName(name: string): boolean {
  return (
    WATERLOGGED_SOLID_EXACT.has(name) ||
    name.endsWith('_stairs') ||
    name.endsWith('_slab') ||
    name.endsWith('_trapdoor') ||
    name.endsWith('_fence') ||
    name.endsWith('_wall')
  );
}

function isCarpetName(name: string): boolean {
  return name === 'moss_carpet' || name === 'pale_moss_carpet' || name.endsWith('_carpet');
}

function resolveSnowLayers(block: McBlockView): number {
  const parsed = parseIntValue(readBlockProp(block, 'layers'));
  if (parsed !== null && parsed >= 1 && parsed <= 8) return parsed;
  if (Array.isArray(block.shapes) && block.shapes.length > 0) {
    let maxY = 0;
    for (const s of block.shapes) {
      const yMax = s[4];
      if (typeof yMax === 'number' && Number.isFinite(yMax) && yMax > maxY) {
        maxY = yMax;
      }
    }
    if (maxY > 0) {
      return Math.min(8, Math.max(2, Math.round(maxY / 0.125) + 1));
    }
  }
  return 1;
}

function computeTopSurfaceOffset(block: McBlockView, name: string): number {
  if (name === 'scaffolding') return 1;
  if (Array.isArray(block.shapes)) {
    if (block.shapes.length === 0) return 0;
    let maxY = 0;
    for (const box of block.shapes) {
      const yMax = box[4];
      if (typeof yMax === 'number' && Number.isFinite(yMax) && yMax > maxY) {
        maxY = yMax;
      }
    }
    return maxY;
  }

  if (isCarpetName(name)) return 0.0625;
  if (name === 'farmland' || name === 'dirt_path') return 0.9375;
  if (name === 'soul_sand') return 0.875;
  if (name.endsWith('_slab') || name === 'slab') {
    const slabType = readBlockProp(block, 'type');
    return slabType === 'top' || slabType === 'double' ? 1 : 0.5;
  }
  if (name === 'snow') {
    const layers = resolveSnowLayers(block);
    return Math.max(0, (layers - 1) * 0.125);
  }
  if (isFenceOrWallTallName(name) || isFenceGateBlockName(name)) {
    if (isFenceGateBlockName(name) && readBlockOpenState(block) === true) return 0;
    return 1.5;
  }
  return block.boundingBox === 'block' ? 1 : 0;
}

function resolveIceKind(name: string): IceKind {
  if (FRAGILE_ICE_NAMES.has(name)) return 'fragile_ice';
  if (DENSE_ICE_NAMES.has(name)) return 'dense_ice';
  return 'none';
}

function resolveFriction(block: McBlockView, name: string): number {
  const raw = Reflect.get(block as object, 'friction');
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw;
  }
  if (name === 'blue_ice') return BLUE_ICE_FRICTION;
  if (name === 'ice' || name === 'packed_ice' || name === 'frosted_ice') {
    return STANDARD_ICE_FRICTION;
  }
  return DEFAULT_BLOCK_FRICTION;
}

function resolveDoorSemantics(
  block: McBlockView,
  name: string,
): {
  readonly isDoorLike: boolean;
  readonly doorOpen: boolean;
  readonly doorIsIron: boolean;
  readonly doorAllowX: boolean;
  readonly doorAllowZ: boolean;
  readonly doorCenterDx: number;
  readonly doorCenterDz: number;
} {
  const isDoor = isDoorBlockName(name);
  const isGate = isFenceGateBlockName(name);
  if (!isDoor && !isGate) {
    return {
      isDoorLike: false,
      doorOpen: false,
      doorIsIron: false,
      doorAllowX: false,
      doorAllowZ: false,
      doorCenterDx: 0.5,
      doorCenterDz: 0.5,
    };
  }

  const doorIsIron = isRedstoneOnlyDoorName(name);
  const openProp = readBlockOpenState(block) ?? parseBoolValue(readBlockProp(block, 'open'));
  const doorOpen = openProp === true;

  if (!doorOpen) {
    return {
      isDoorLike: true,
      doorOpen: false,
      doorIsIron,
      doorAllowX: false,
      doorAllowZ: false,
      doorCenterDx: 0.5,
      doorCenterDz: 0.5,
    };
  }

  let doorCenterDx = 0.5;
  let doorCenterDz = 0.5;

  if (Array.isArray(block.shapes)) {
    if (block.shapes.length === 0) {
      return {
        isDoorLike: true,
        doorOpen: true,
        doorIsIron,
        doorAllowX: true,
        doorAllowZ: true,
        doorCenterDx: 0.5,
        doorCenterDz: 0.5,
      };
    }

    let allowX = true;
    let allowZ = true;
    let hasValidBox = false;
    for (const s of block.shapes) {
      const minX = s[0];
      const minZ = s[2];
      const maxX = s[3];
      const maxZ = s[5];
      if (
        minX === undefined ||
        minZ === undefined ||
        maxX === undefined ||
        maxZ === undefined
      ) {
        continue;
      }
      hasValidBox = true;
      const spanX = maxX - minX;
      const spanZ = maxZ - minZ;

      const blocksZ = spanX > 0.35 || (minX > 0.05 && maxX < 0.95);
      const blocksX = spanZ > 0.35 || (minZ > 0.05 && maxZ < 0.95);
      if (blocksZ) allowZ = false;
      if (blocksX) allowX = false;

      if (spanZ >= 0.8 && spanX <= 0.35) {
        if (minX <= 0.05) doorCenterDx = (maxX + 1) * 0.5;
        else if (maxX >= 0.95) doorCenterDx = minX * 0.5;
      }
      if (spanX >= 0.8 && spanZ <= 0.35) {
        if (minZ <= 0.05) doorCenterDz = (maxZ + 1) * 0.5;
        else if (maxZ >= 0.95) doorCenterDz = minZ * 0.5;
      }
    }

    return {
      isDoorLike: true,
      doorOpen: true,
      doorIsIron,
      doorAllowX: hasValidBox ? allowX : true,
      doorAllowZ: hasValidBox ? allowZ : true,
      doorCenterDx,
      doorCenterDz,
    };
  }

  const rawFacing = readBlockProp(block, 'facing');
  const facing = typeof rawFacing === 'string' ? rawFacing.trim().toLowerCase() : '';
  const rawHinge = readBlockProp(block, 'hinge');
  const hinge = typeof rawHinge === 'string' ? rawHinge.trim().toLowerCase() : '';

  if (facing === 'north' || facing === 'south') {
    if (isDoor && (hinge === 'left' || hinge === 'right')) {
      const highGap = facing === 'north' ? hinge === 'left' : hinge === 'right';
      doorCenterDx = highGap ? 0.59375 : 0.40625;
    }
    return {
      isDoorLike: true,
      doorOpen: true,
      doorIsIron,
      doorAllowX: false,
      doorAllowZ: true,
      doorCenterDx,
      doorCenterDz: 0.5,
    };
  }

  if (facing === 'east' || facing === 'west') {
    if (isDoor && (hinge === 'left' || hinge === 'right')) {
      const highGap = facing === 'east' ? hinge === 'left' : hinge === 'right';
      doorCenterDz = highGap ? 0.59375 : 0.40625;
    }
    return {
      isDoorLike: true,
      doorOpen: true,
      doorIsIron,
      doorAllowX: true,
      doorAllowZ: false,
      doorCenterDx: 0.5,
      doorCenterDz,
    };
  }

  return {
    isDoorLike: true,
    doorOpen: true,
    doorIsIron,
    doorAllowX: true,
    doorAllowZ: true,
    doorCenterDx: 0.5,
    doorCenterDz: 0.5,
  };
}

const UNLOADED_BLOCK_SEMANTICS: BlockSemantics = {
  name: '',
  isAir: false,
  isWaterLike: false,
  isSwimmableWater: false,
  isWaterloggedSolid: false,
  isBubbleColumn: false,
  isLavaFire: false,
  isFluid: false,
  iceKind: 'none',
  isFalling: false,
  isSolidFloor: false,
  isStandable: false,
  isPassable: false,
  isClimbable: false,
  isFarmland: false,
  friction: DEFAULT_BLOCK_FRICTION,
  hardness: null,
  diggable: false,
  topSurfaceOffset: 0,
  isDoorLike: false,
  doorOpen: false,
  doorIsIron: false,
  doorAllowX: false,
  doorAllowZ: false,
  doorCenterDx: 0.5,
  doorCenterDz: 0.5,
};

/** 跨版本方块语义适配器。 */
export class BlockSemanticsAdapter implements BlockSemanticsAdapterLike {
  classify(block: McBlockView | null | undefined, _pos?: BlockPos): BlockSemantics {
    if (block === null || block === undefined) {
      return UNLOADED_BLOCK_SEMANTICS;
    }

    const name = normalizeMcBlockName(block.name);
    if (name === '') {
      return UNLOADED_BLOCK_SEMANTICS;
    }

    const isAir = AIR_NAMES.has(name);
    const isPureWater = PURE_WATER_NAMES.has(name);
    const isWaterPlant = SWIMMABLE_WATER_PLANTS.has(name);
    const isBubbleColumn = name === 'bubble_column';
    const isWaterlogged =
      isBlockWaterlogged(block) ||
      parseBoolValue(Reflect.get(block as object, 'isWaterlogged')) === true;

    const hasShapes = Array.isArray(block.shapes) && block.shapes.length > 0;
    const hasCollision =
      hasShapes || (!Array.isArray(block.shapes) && block.boundingBox === 'block');

    const isWaterloggedSolid =
      isWaterlogged &&
      !isPureWater &&
      !isWaterPlant &&
      !isBubbleColumn &&
      (hasCollision || block.boundingBox === 'block' || isWaterloggedSolidName(name));

    const isSwimmableWater = isPureWater || isWaterPlant;
    const isWaterLike = isSwimmableWater || isBubbleColumn || isWaterlogged;

    const isPureLava = LAVA_NAMES.has(name);
    const rawLit = readBlockProp(block, 'lit');
    const isUnlitCampfire =
      (name === 'campfire' || name === 'soul_campfire') &&
      (rawLit === false || rawLit === 'false');
    const isLavaFire = isPureLava || (FIRE_HEAT_NAMES.has(name) && !isUnlitCampfire);
    const isFluid = isWaterLike || isPureLava;

    const iceKind = resolveIceKind(name);
    const friction = resolveFriction(block, name);
    const isFalling = isFallingBlockName(name) || name.endsWith('_concrete_powder');
    const isClimbable =
      Reflect.get(block as object, 'climbable') === true || isClimbableBlockName(name);
    const isFarmland = name === 'farmland';

    const rawHardness = Reflect.get(block as object, 'hardness');
    const hardness =
      typeof rawHardness === 'number' && Number.isFinite(rawHardness) ? rawHardness : null;

    const nonDiggableLiquidOrAir = isAir || isPureWater || isPureLava || isBubbleColumn;
    const diggable =
      !nonDiggableLiquidOrAir &&
      !UNBREAKABLE_NAMES.has(name) &&
      (hardness === null || hardness >= 0) &&
      (typeof block.diggable !== 'boolean' || block.diggable);

    const topSurfaceOffset = computeTopSurfaceOffset(block, name);
    const door = resolveDoorSemantics(block, name);

    const isOpenTrapdoor =
      isTrapdoorName(name) &&
      (readBlockOpenState(block) ?? parseBoolValue(readBlockProp(block, 'open'))) === true;
    const isCarpet = isCarpetName(name);
    const isSnowPassable = name === 'snow' && resolveSnowLayers(block) < 3;

    const isHazardNonPassable =
      isLavaFire ||
      HAZARDOUS_MOVE_BLOCKS.has(name) ||
      name === 'cobweb' ||
      name === 'web' ||
      name === 'cactus';

    let isPassable: boolean;
    if (isAir) {
      isPassable = true;
    } else if (isWaterloggedSolid) {
      isPassable = false;
    } else if (isSwimmableWater || isBubbleColumn) {
      isPassable = true;
    } else if (isHazardNonPassable) {
      isPassable = false;
    } else if (door.isDoorLike) {
      isPassable = door.doorOpen;
    } else if (isOpenTrapdoor) {
      isPassable = true;
    } else if (isClimbable) {
      isPassable = true;
    } else if (isCarpet || isSnowPassable) {
      isPassable = true;
    } else if (isWaterlogged) {
      isPassable = true;
    } else {
      isPassable = block.boundingBox !== 'block' && !hasShapes;
    }

    const isStandableLowProfile =
      name === 'lily_pad' || (isTrapdoorName(name) && !isOpenTrapdoor);

    const isSolidFloor =
      !isAir &&
      !isSwimmableWater &&
      !isBubbleColumn &&
      !isPureLava &&
      !door.isDoorLike &&
      !isOpenTrapdoor &&
      !isFenceOrWallTallName(name) &&
      !isCarpet &&
      !isSnowPassable &&
      (!isClimbable || name === 'scaffolding') &&
      !NON_FLOOR_HAZARDS.has(name) &&
      (isStandableLowProfile ||
        (!(name === 'snow' && topSurfaceOffset < 0.25) &&
          (block.boundingBox === 'block' || topSurfaceOffset >= 0.25)));

    const isStandable =
      isSolidFloor && !isLavaFire && !HAZARDOUS_MOVE_BLOCKS.has(name);

    return {
      name,
      isAir,
      isWaterLike,
      isSwimmableWater,
      isWaterloggedSolid,
      isBubbleColumn,
      isLavaFire,
      isFluid,
      iceKind,
      isFalling,
      isSolidFloor,
      isStandable,
      isPassable,
      isClimbable,
      isFarmland,
      friction,
      hardness,
      diggable,
      topSurfaceOffset,
      isDoorLike: door.isDoorLike,
      doorOpen: door.doorOpen,
      doorIsIron: door.doorIsIron,
      doorAllowX: door.doorAllowX,
      doorAllowZ: door.doorAllowZ,
      doorCenterDx: door.doorCenterDx,
      doorCenterDz: door.doorCenterDz,
    };
  }

  isLoaded(bot: McBotLike, pos: BlockPos): boolean {
    return this.#safeBlockAt(bot, pos) !== null;
  }

  readAt(
    bot: McBotLike,
    pos: BlockPos,
  ): { readonly block: McBlockView | null; readonly semantics: BlockSemantics } {
    const block = this.#safeBlockAt(bot, pos);
    return {
      block,
      semantics: this.classify(block, pos),
    };
  }

  #safeBlockAt(bot: McBotLike, pos: BlockPos): McBlockView | null {
    if (
      bot === null ||
      bot === undefined ||
      typeof bot.blockAt !== 'function' ||
      !Number.isFinite(pos.x) ||
      !Number.isFinite(pos.y) ||
      !Number.isFinite(pos.z)
    ) {
      return null;
    }
    const floored: BlockPos = {
      x: Math.floor(pos.x),
      y: Math.floor(pos.y),
      z: Math.floor(pos.z),
    };
    try {
      return bot.blockAt(toVec3(bot, floored)) ?? null;
    } catch {
      return null;
    }
  }
}
