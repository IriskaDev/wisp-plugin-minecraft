/**
 * 脚下支撑保护与轻量方块语义兜底（Cerebellum Layer 2）。
 *
 * 纪律：
 *   1. 按实体水平 `±halfWidth`（默认 `±0.3`）AABB 投影至真实支撑层，
 *      防止因仅取 `Math.floor(selfPos.x)` 而误挖脚缘半身支撑格；
 *   2. 唯一实心/可站支撑格，或多支撑格中正下方存在流体/危险跌落（`>= 3` 格空气或岩浆/火）
 *      时一律拒绝并返回 `reason: 'footing_support'`；
 *   3. 非脚下支撑的侧方或上方方块（如庇护所清场）放行。
 */

import { normalizeMcBlockName } from '../../runtime/supervisor.js';
import { readBlockOpenState, readBlockProperties, toVec3 } from '../../primitives/world.js';
import type {
  BlockPos,
  BlockSemantics,
  BlockSemanticsAdapterLike,
  DigProtectionDecision,
  IceKind,
  McBlockView,
  McBotLike,
  Vec3Like,
} from '../types.js';

const AIR_BLOCK_NAMES: ReadonlySet<string> = new Set(['air', 'cave_air', 'void_air']);

const PURE_WATER_BLOCK_NAMES: ReadonlySet<string> = new Set(['water', 'flowing_water']);

const WATER_PLANT_BLOCK_NAMES: ReadonlySet<string> = new Set([
  'seagrass',
  'tall_seagrass',
  'kelp',
  'kelp_plant',
]);

const LAVA_FLUID_BLOCK_NAMES: ReadonlySet<string> = new Set(['lava', 'flowing_lava']);

const LAVA_FIRE_BLOCK_NAMES: ReadonlySet<string> = new Set([
  'lava',
  'flowing_lava',
  'fire',
  'soul_fire',
  'magma_block',
  'campfire',
  'soul_campfire',
]);

const FALLING_BLOCK_EXACT_NAMES: ReadonlySet<string> = new Set([
  'sand',
  'red_sand',
  'gravel',
  'suspicious_sand',
  'suspicious_gravel',
  'anvil',
  'chipped_anvil',
  'damaged_anvil',
  'dragon_egg',
]);

const CLIMBABLE_BLOCK_NAMES: ReadonlySet<string> = new Set([
  'ladder',
  'vine',
  'scaffolding',
  'twisting_vines',
  'twisting_vines_plant',
  'weeping_vines',
  'weeping_vines_plant',
  'cave_vines',
  'cave_vines_plant',
]);

const THIN_NON_FLOOR_EXACT_NAMES: ReadonlySet<string> = new Set([
  'snow',
  'moss_carpet',
  'pale_moss_carpet',
]);

const UNBREAKABLE_BLOCK_NAMES: ReadonlySet<string> = new Set([
  'bedrock',
  'barrier',
  'end_portal_frame',
  'command_block',
  'repeating_command_block',
  'chain_command_block',
  'structure_block',
  'jigsaw',
  'reinforced_deepslate',
  'light',
]);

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
  friction: 0.6,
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

function parseBooleanProp(raw: unknown): boolean {
  return raw === true || raw === 'true' || raw === 1 || raw === '1';
}

function readWaterloggedFlag(block: McBlockView): boolean {
  const props = readBlockProperties(block);
  if (props !== null && parseBooleanProp(props['waterlogged'])) {
    return true;
  }
  return parseBooleanProp(Reflect.get(block as object, 'waterlogged'));
}

function readFiniteNumberProp(block: McBlockView, key: string): number | null {
  const value = Reflect.get(block as object, key);
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function resolveIceKind(name: string): IceKind {
  if (name === 'ice' || name === 'frosted_ice') return 'fragile_ice';
  if (name === 'packed_ice' || name === 'blue_ice') return 'dense_ice';
  return 'none';
}

function resolveTopSurfaceOffset(block: McBlockView, name: string): number {
  if (Array.isArray(block.shapes) && block.shapes.length > 0) {
    let maxY = 0;
    for (const box of block.shapes) {
      if (!Array.isArray(box) || box.length < 6) continue;
      const top = box[4];
      if (typeof top === 'number' && Number.isFinite(top) && top > maxY) {
        maxY = top;
      }
    }
    if (maxY > 0) return maxY;
  }

  if (name === 'farmland' || name === 'dirt_path') return 0.9375;
  if (name === 'soul_sand') return 0.875;
  if (name.endsWith('_slab')) {
    const props = readBlockProperties(block);
    const slabType = props?.['type'];
    return slabType === 'top' || slabType === 'double' ? 1 : 0.5;
  }
  if (name.endsWith('_carpet') || name === 'moss_carpet' || name === 'pale_moss_carpet') {
    return 0.0625;
  }
  if (name === 'snow') return 0.125;
  if (name.endsWith('_trapdoor') || name === 'trapdoor' || name === 'trap_door') {
    const props = readBlockProperties(block);
    if (props?.['open'] === true || props?.['open'] === 'true') return 1;
    return props?.['half'] === 'top' ? 1 : 0.1875;
  }
  return block.boundingBox === 'block' ? 1 : 0;
}

function safeReadBlock(bot: McBotLike, pos: BlockPos): McBlockView | null {
  if (typeof bot.blockAt !== 'function') return null;
  try {
    return bot.blockAt(toVec3(bot, pos));
  } catch {
    return null;
  }
}

/** 将连续或小数坐标规整为整数方块坐标。 */
export function toIntBlockPos(pos: BlockPos): BlockPos {
  return {
    x: Math.floor(pos.x),
    y: Math.floor(pos.y),
    z: Math.floor(pos.z),
  };
}

/**
 * 创建内置轻量 `BlockSemanticsAdapterLike` 兜底实现，
 * 使安全层在不依赖尚未合入的 `adapter/` 模块时仍具备一致的跨版本语义判断。
 */
export function createFallbackBlockSemanticsAdapter(): BlockSemanticsAdapterLike {
  return {
    classify(block: McBlockView | null | undefined): BlockSemantics {
      if (block === null || block === undefined) {
        return UNLOADED_BLOCK_SEMANTICS;
      }

      const name = normalizeMcBlockName(block.name);
      const isAir = AIR_BLOCK_NAMES.has(name);
      const waterlogged = readWaterloggedFlag(block);
      const isBubbleColumn = name === 'bubble_column';
      const isPureWater = PURE_WATER_BLOCK_NAMES.has(name);
      const isWaterPlant = WATER_PLANT_BLOCK_NAMES.has(name);
      const isWaterLike = isPureWater || isWaterPlant || isBubbleColumn || waterlogged;
      const isSwimmableWater = isPureWater || isWaterPlant;
      const props = readBlockProperties(block);
      const rawLit = props !== null ? props['lit'] : Reflect.get(block as object, 'lit');
      const isUnlitCampfire =
        (name === 'campfire' || name === 'soul_campfire') &&
        (rawLit === false || rawLit === 'false');
      const isLavaFire = LAVA_FIRE_BLOCK_NAMES.has(name) && !isUnlitCampfire;
      const isFluid = isWaterLike || LAVA_FLUID_BLOCK_NAMES.has(name);
      const iceKind = resolveIceKind(name);
      const isFalling = FALLING_BLOCK_EXACT_NAMES.has(name) || name.endsWith('_concrete_powder');
      const isClimbable = CLIMBABLE_BLOCK_NAMES.has(name);
      const isFarmland = name === 'farmland';

      const openState = readBlockOpenState(block);
      const isDoorLike = name === 'door' || name.endsWith('_door');
      const isFenceGate = name === 'fence_gate' || name.endsWith('_fence_gate');
      const isTrapdoor = name === 'trapdoor' || name === 'trap_door' || name.endsWith('_trapdoor');
      const isOpenPortal = (isDoorLike || isFenceGate || isTrapdoor) && openState === true;
      const isThinNonFloor = THIN_NON_FLOOR_EXACT_NAMES.has(name) || name.endsWith('_carpet');

      const topSurfaceOffset = resolveTopSurfaceOffset(block, name);
      const hasSolidShape =
        Array.isArray(block.shapes) && block.shapes.length > 0 && topSurfaceOffset >= 0.15;

      const isSolidFloor =
        !isAir &&
        !isPureWater &&
        !isWaterPlant &&
        !isBubbleColumn &&
        !LAVA_FLUID_BLOCK_NAMES.has(name) &&
        !isThinNonFloor &&
        !isOpenPortal &&
        block.boundingBox === 'block';

      const isStandable =
        isSolidFloor ||
        (!isAir &&
          !isPureWater &&
          !isWaterPlant &&
          !isBubbleColumn &&
          !LAVA_FLUID_BLOCK_NAMES.has(name) &&
          !isThinNonFloor &&
          !isOpenPortal &&
          (hasSolidShape ||
            name.endsWith('_slab') ||
            name.endsWith('_stairs') ||
            isTrapdoor ||
            name === 'scaffolding'));

      const isWaterloggedSolid =
        waterlogged &&
        !isAir &&
        !isPureWater &&
        !isWaterPlant &&
        !isBubbleColumn &&
        (block.boundingBox === 'block' ||
          isStandable ||
          name.endsWith('_stairs') ||
          name.endsWith('_slab') ||
          isTrapdoor ||
          name.endsWith('_fence') ||
          name.endsWith('_wall'));

      const isPassable =
        isAir ||
        (!isSolidFloor &&
          !isStandable &&
          !isFluid &&
          !isLavaFire &&
          (block.boundingBox === 'empty' || isOpenPortal));

      const rawFriction = readFiniteNumberProp(block, 'friction');
      const friction =
        rawFriction ??
        (name === 'blue_ice' ? 0.989 : iceKind !== 'none' ? 0.98 : 0.6);
      const hardness = readFiniteNumberProp(block, 'hardness');
      const diggable =
        block.diggable !== false &&
        !isAir &&
        !isPureWater &&
        !LAVA_FLUID_BLOCK_NAMES.has(name) &&
        !isBubbleColumn &&
        !UNBREAKABLE_BLOCK_NAMES.has(name);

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
        isDoorLike,
        doorOpen: isDoorLike && openState === true,
        doorIsIron: name === 'iron_door',
        doorAllowX: true,
        doorAllowZ: true,
        doorCenterDx: 0.5,
        doorCenterDz: 0.5,
      };
    },

    isLoaded(bot: McBotLike, pos: BlockPos): boolean {
      return safeReadBlock(bot, toIntBlockPos(pos)) !== null;
    },

    readAt(bot: McBotLike, pos: BlockPos): {
      readonly block: McBlockView | null;
      readonly semantics: BlockSemantics;
    } {
      const block = safeReadBlock(bot, toIntBlockPos(pos));
      return {
        block,
        semantics: this.classify(block, pos),
      };
    },
  };
}

/** 默认内置轻量方块语义适配器单例。 */
export const FALLBACK_BLOCK_SEMANTICS_ADAPTER: BlockSemanticsAdapterLike =
  createFallbackBlockSemanticsAdapter();

export interface FootingGuardOptions {
  readonly adapter?: BlockSemanticsAdapterLike;
  readonly halfWidth?: number;
  readonly deepDropAirThreshold?: number;
}

export interface FootprintCell {
  readonly x: number;
  readonly z: number;
}

/**
 * 脚下支撑保护器：计算实体 `±halfWidth`（默认 `±0.3`）水平 AABB
 * 在支撑层覆盖的所有格，避免挖穿唯一支撑或引致跌落流体/深坑。
 */
export class FootingGuard {
  readonly #adapter: BlockSemanticsAdapterLike;
  readonly #halfWidth: number;
  readonly #deepDropAirThreshold: number;

  constructor(options: FootingGuardOptions = {}) {
    this.#adapter = options.adapter ?? FALLBACK_BLOCK_SEMANTICS_ADAPTER;
    const hw = options.halfWidth ?? 0.3;
    this.#halfWidth = Number.isFinite(hw) && hw > 0 ? hw : 0.3;
    const drop = options.deepDropAirThreshold ?? 3;
    this.#deepDropAirThreshold = Number.isFinite(drop) && drop >= 1 ? Math.floor(drop) : 3;
  }

  /** 计算实体水平 `±halfWidth` AABB 实际重叠的方块柱 `(x, z)` 集合。 */
  getFootprintCells(selfPos: Vec3Like): readonly FootprintCell[] {
    if (!Number.isFinite(selfPos.x) || !Number.isFinite(selfPos.z)) {
      return [];
    }
    const eps = 1e-6;
    const minX = selfPos.x - this.#halfWidth;
    const maxX = selfPos.x + this.#halfWidth;
    const minZ = selfPos.z - this.#halfWidth;
    const maxZ = selfPos.z + this.#halfWidth;

    const x0 = Math.floor(minX + eps);
    const x1 = Math.floor(maxX - eps);
    const z0 = Math.floor(minZ + eps);
    const z1 = Math.floor(maxZ - eps);

    const cells: FootprintCell[] = [];
    for (let cx = x0; cx <= x1; cx += 1) {
      for (let cz = z0; cz <= z1; cz += 1) {
        cells.push({ x: cx, z: cz });
      }
    }
    if (cells.length === 0) {
      cells.push({ x: Math.floor(selfPos.x), z: Math.floor(selfPos.z) });
    }
    return cells;
  }

  /** 解析实体当前脚下支撑层整数 Y（兼容整格地板与半砖/农田/活板门等非整高支撑面）。 */
  resolveSupportLayerY(bot: McBotLike, selfPos: Vec3Like): number {
    const feetY = Math.floor(selfPos.y);
    const frac = selfPos.y - feetY;
    if (frac > 0.15) {
      const footprint = this.getFootprintCells(selfPos);
      for (const cell of footprint) {
        const { block, semantics } = this.#adapter.readAt(bot, {
          x: cell.x,
          y: feetY,
          z: cell.z,
        });
        if (block !== null && (semantics.isSolidFloor || semantics.isStandable)) {
          return feetY;
        }
      }
    }
    return Math.floor(selfPos.y + 1e-5) - 1;
  }

  /** 检查挖掘 `targetPos` 是否会破坏实体当前脚下有效支撑或暴露流体/深落陷阱。 */
  checkFootingSupport(
    bot: McBotLike,
    targetPos: BlockPos,
    selfPos: Vec3Like,
    options: { readonly ignoreDanger?: boolean } = {},
  ): DigProtectionDecision {
    if (
      !Number.isFinite(targetPos.x) ||
      !Number.isFinite(targetPos.y) ||
      !Number.isFinite(targetPos.z) ||
      !Number.isFinite(selfPos.x) ||
      !Number.isFinite(selfPos.y) ||
      !Number.isFinite(selfPos.z)
    ) {
      return { allowed: true, penaltyMultiplier: 1 };
    }

    const tx = Math.floor(targetPos.x);
    const ty = Math.floor(targetPos.y);
    const tz = Math.floor(targetPos.z);

    const supportY = this.resolveSupportLayerY(bot, selfPos);
    if (ty !== supportY) {
      return { allowed: true, penaltyMultiplier: 1 };
    }

    const footprint = this.getFootprintCells(selfPos);
    const overlapsTarget = footprint.some((cell) => cell.x === tx && cell.z === tz);
    if (!overlapsTarget) {
      return { allowed: true, penaltyMultiplier: 1 };
    }

    let supportCount = 0;
    let targetIsSupport = false;
    for (const cell of footprint) {
      const { block, semantics } = this.#adapter.readAt(bot, {
        x: cell.x,
        y: supportY,
        z: cell.z,
      });
      const isSupport = block !== null && (semantics.isSolidFloor || semantics.isStandable);
      if (isSupport) {
        supportCount += 1;
        if (cell.x === tx && cell.z === tz) {
          targetIsSupport = true;
        }
      }
    }

    if (!targetIsSupport) {
      return { allowed: true, penaltyMultiplier: 1 };
    }

    if (options.ignoreDanger === true) {
      return { allowed: true, penaltyMultiplier: 1 };
    }

    if (supportCount <= 1) {
      return {
        allowed: false,
        reason: 'footing_support',
        detail: `目标方块 (${tx},${ty},${tz}) 是实体水平 ±${this.#halfWidth} AABB 下方唯一可站支撑格`,
      };
    }

    const belowImmediate = this.#adapter.readAt(bot, { x: tx, y: ty - 1, z: tz });
    if (belowImmediate.block !== null) {
      if (belowImmediate.semantics.isLavaFire) {
        return {
          allowed: false,
          reason: 'footing_support',
          detail: `目标支撑格 (${tx},${ty},${tz}) 正下方为岩浆/灼热方块（${belowImmediate.semantics.name}）`,
        };
      }
      if (belowImmediate.semantics.isFluid || belowImmediate.semantics.isWaterLike) {
        return {
          allowed: false,
          reason: 'footing_support',
          detail: `目标支撑格 (${tx},${ty},${tz}) 正下方为危险流体或含水方块（${belowImmediate.semantics.name}）`,
        };
      }
    }

    let consecutiveAir = 0;
    for (let depth = 1; depth <= this.#deepDropAirThreshold; depth += 1) {
      const probe = this.#adapter.readAt(bot, { x: tx, y: ty - depth, z: tz });
      if (probe.block === null) {
        break;
      }
      if (probe.semantics.isLavaFire) {
        return {
          allowed: false,
          reason: 'footing_support',
          detail: `目标支撑格 (${tx},${ty},${tz}) 下方第 ${depth} 格存在岩浆/火焰跌落危险（${probe.semantics.name}）`,
        };
      }
      if (probe.semantics.isFluid || probe.semantics.isWaterLike) {
        break;
      }
      if (probe.semantics.isSolidFloor || probe.semantics.isStandable) {
        break;
      }
      consecutiveAir += 1;
    }

    if (consecutiveAir >= this.#deepDropAirThreshold) {
      return {
        allowed: false,
        reason: 'footing_support',
        detail: `目标支撑格 (${tx},${ty},${tz}) 下方存在连续 ${consecutiveAir} 格深落空气`,
      };
    }

    return { allowed: true, penaltyMultiplier: 1 };
  }

  /**
   * 禁止拆空其他非旁观在线玩家或同伴正踩着的脚下方块，避免显式挖矿或寻路破障把队友/主人摔进坑洞。
   */
  checkOtherPlayerFootingSupport(
    bot: McBotLike,
    targetPos: BlockPos,
    options: { readonly ignoreDanger?: boolean } = {},
  ): DigProtectionDecision {
    if (options.ignoreDanger === true) {
      return { allowed: true, penaltyMultiplier: 1 };
    }
    if (
      !Number.isFinite(targetPos.x) ||
      !Number.isFinite(targetPos.y) ||
      !Number.isFinite(targetPos.z)
    ) {
      return { allowed: true, penaltyMultiplier: 1 };
    }

    const tx = Math.floor(targetPos.x);
    const ty = Math.floor(targetPos.y);
    const tz = Math.floor(targetPos.z);

    const readVec3 = (raw: unknown): Vec3Like | null => {
      if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) {
        return null;
      }
      const x = Reflect.get(raw, 'x');
      const y = Reflect.get(raw, 'y');
      const z = Reflect.get(raw, 'z');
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
      return null;
    };

    const isStandingOnTarget = (pPos: Vec3Like): boolean => {
      if (Math.abs(pPos.x - (tx + 0.5)) > 0.85 || Math.abs(pPos.z - (tz + 0.5)) > 0.85) {
        return false;
      }
      if (pPos.y >= ty + 0.45 && pPos.y <= ty + 1.65) {
        return true;
      }
      return ty === this.resolveSupportLayerY(bot, pPos);
    };

    const selfNameRaw = Reflect.get(bot as object, 'username');
    const selfName = typeof selfNameRaw === 'string' ? selfNameRaw.trim().toLowerCase() : '';
    const selfEntityRaw = bot.entity as object | null | undefined;
    const selfEntityId =
      selfEntityRaw !== null && selfEntityRaw !== undefined ? Reflect.get(selfEntityRaw, 'id') : undefined;

    const checkedNames = new Set<string>();
    const checkedEntityIds = new Set<unknown>();
    const rawPlayers = Reflect.get(bot as object, 'players');
    if (rawPlayers !== null && rawPlayers !== undefined && typeof rawPlayers === 'object' && !Array.isArray(rawPlayers)) {
      for (const [uname, pInfo] of Object.entries(rawPlayers as Record<string, unknown>)) {
        const lowerName = uname.trim().toLowerCase();
        checkedNames.add(lowerName);
        if (lowerName !== '' && lowerName === selfName) continue;
        if (pInfo === null || pInfo === undefined || typeof pInfo !== 'object') continue;
        const gamemode = Reflect.get(pInfo, 'gamemode');
        const pEnt = Reflect.get(pInfo, 'entity');
        const entGamemode =
          pEnt !== null && pEnt !== undefined && typeof pEnt === 'object'
            ? Reflect.get(pEnt, 'gamemode')
            : undefined;
        if (
          gamemode === 3 ||
          gamemode === 'spectator' ||
          entGamemode === 3 ||
          entGamemode === 'spectator'
        ) {
          continue;
        }
        if (pEnt !== null && pEnt !== undefined && typeof pEnt === 'object') {
          const eid = Reflect.get(pEnt, 'id');
          if (eid !== undefined) {
            checkedEntityIds.add(eid);
            if (selfEntityId !== undefined && eid === selfEntityId) continue;
          }
          const pPos = readVec3(Reflect.get(pEnt, 'position'));
          if (pPos !== null && isStandingOnTarget(pPos)) {
            return {
              allowed: false,
              reason: 'footing_support',
              detail: `玩家 ${uname} 正站在目标方块 (${tx},${ty},${tz}) 上方，禁止拆空其脚下支撑`,
            };
          }
        }
      }
    }

    const rawEntities = bot.entities;
    if (rawEntities !== null && rawEntities !== undefined && typeof rawEntities === 'object') {
      for (const ent of Object.values(rawEntities)) {
        if (ent === null || ent === undefined || typeof ent !== 'object') continue;
        const entType = Reflect.get(ent, 'type');
        if (entType !== 'player') continue;
        const eid = Reflect.get(ent, 'id');
        if (eid !== undefined && (checkedEntityIds.has(eid) || (selfEntityId !== undefined && eid === selfEntityId))) {
          continue;
        }
        const entUsernameRaw = Reflect.get(ent, 'username') ?? Reflect.get(ent, 'name');
        const entUsername = typeof entUsernameRaw === 'string' ? entUsernameRaw.trim() : 'player';
        const entLower = entUsername.toLowerCase();
        if (entLower !== '' && (entLower === selfName || checkedNames.has(entLower))) {
          continue;
        }
        const entGamemode = Reflect.get(ent, 'gamemode');
        if (entGamemode === 3 || entGamemode === 'spectator') {
          continue;
        }
        const pPos = readVec3(Reflect.get(ent, 'position'));
        if (pPos !== null && isStandingOnTarget(pPos)) {
          return {
            allowed: false,
            reason: 'footing_support',
            detail: `玩家 ${entUsername} 正站在目标方块 (${tx},${ty},${tz}) 上方，禁止拆空其脚下支撑`,
          };
        }
      }
    }

    return { allowed: true, penaltyMultiplier: 1 };
  }
}
