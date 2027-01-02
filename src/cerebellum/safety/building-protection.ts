/**
 * 建筑保护分类器（`BuildingProtectionClassifier`）与总挖矿安全评估器（`DigSafetyEvaluator`）。
 *
 * 核心规则：
 *   1. 绝不因 `#selfPlacedBlocks` 锁死随手垫脚块 / 便桥；
 *   2. 冰策略硬规：
 *        - `ice` / `frosted_ice` 永不纳入建筑保护；常规 `pathing`（`!allowFragileIceBreak`）
 *          返回 `'fragile_ice_path'`，`water_ice_escape` 与 `explicit_dig`（非脚下支撑）直接放行；
 *        - `packed_ice` / `blue_ice` 不进默认人工建材黑名单，仅当处于 `ProtectedZone` 内或紧邻功能锚点时受保护；
 *   3. 保护功能锚点（复用 `isProtectedPlayerStructureName` + 照明/铁轨/书架/梯子/脚手架等）
 *      及其 6 邻接支撑/墙体块（`'functional_anchor'`）；
 *   4. 保护强加工建材（复用 `shelter.ts` `ARTIFICIAL_BUILDING_*`，显式剔除
 *      `cobblestone`/`mossy_cobblestone`/`cobbled_deepslate`/`packed_mud` 单独二义块与任何冰块）；
 *   5. 对 `cobblestone`/`cobbled_deepslate`/`mossy_cobblestone`/`blackstone`/`packed_mud`/`*_log`/`*_wood`
 *      采用 6 邻域上下文消歧：孤立垫脚块/便桥/自然树干放行，紧邻加工建材或功能锚点时上升为 `'artificial_building'`；
 *   6. 有效 `ProtectedZone` 内拦截为 `'protected_zone'`。
 */

import { CHEAP_SCAFFOLD_BLOCKS } from '../../primitives/pit-escape.js';
import {
  ARTIFICIAL_BUILDING_EXACT,
  ARTIFICIAL_BUILDING_SUFFIXES,
} from '../../primitives/shelter.js';
import { isProtectedPlayerStructureName, normalizeMcBlockName } from '../../runtime/supervisor.js';
import { UNBREAKABLE_NAMES as UNBREAKABLE_BLOCK_NAMES } from '../adapter/block-semantics.js';
import type {
  BlockPos,
  BlockSemanticsAdapterLike,
  BuildingProtectionClassifierLike,
  DigProtectionDecision,
  DigSafetyContext,
  DigSafetyEvaluatorLike,
  McBotLike,
  ProtectedZoneRegistryLike,
  Vec3Like,
} from '../types.js';
import {
  FALLBACK_BLOCK_SEMANTICS_ADAPTER,
  FootingGuard,
  toIntBlockPos,
} from './footing-guard.js';
import { FiveNeighborSafety } from './neighbor-safety.js';
import { ProtectedZoneRegistry } from './protected-zones.js';

const SIX_NEIGHBOR_DELTAS: readonly BlockPos[] = [
  { x: 1, y: 0, z: 0 },
  { x: -1, y: 0, z: 0 },
  { x: 0, y: 1, z: 0 },
  { x: 0, y: -1, z: 0 },
  { x: 0, y: 0, z: 1 },
  { x: 0, y: 0, z: -1 },
];

const ICE_BLOCK_NAMES: ReadonlySet<string> = new Set([
  'ice',
  'frosted_ice',
  'packed_ice',
  'blue_ice',
]);

const PURE_LIQUID_NAMES: ReadonlySet<string> = new Set([
  'water',
  'flowing_water',
  'lava',
  'flowing_lava',
  'bubble_column',
]);

const WALL_MOUNTED_FUNCTIONAL_EXACT: ReadonlySet<string> = new Set([
  'redstone_wall_torch',
  'ladder',
  'lever',
  'tripwire_hook',
]);

const WALL_MOUNTED_FUNCTIONAL_SUFFIXES: readonly string[] = [
  '_wall_sign',
  '_wall_hanging_sign',
  '_button',
  '_wall_banner',
  '_wall_head',
  '_wall_skull',
  '_wall_fan',
  '_wall_coral_fan',
];

function readBlockFacingProps(block: { getProperties?: () => Record<string, unknown> } | null): {
  readonly facing: string | null;
  readonly face: string | null;
} {
  if (block === null || typeof block.getProperties !== 'function') {
    return { facing: null, face: null };
  }
  try {
    const props = block.getProperties();
    const rawFacing = Reflect.get(props, 'facing');
    const rawFace = Reflect.get(props, 'face');
    return {
      facing: typeof rawFacing === 'string' ? rawFacing.toLowerCase() : null,
      face: typeof rawFace === 'string' ? rawFace.toLowerCase() : null,
    };
  } catch {
    return { facing: null, face: null };
  }
}

function isWallMountedFunctionalAnchor(name: string): boolean {
  const normalized = normalizeMcBlockName(name);
  if (normalized === '') return false;
  if (WALL_MOUNTED_FUNCTIONAL_EXACT.has(normalized)) return true;
  return WALL_MOUNTED_FUNCTIONAL_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

function isTopSupportedByFragileIce(name: string, props: { readonly face: string | null }): boolean {
  const normalized = normalizeMcBlockName(name);
  if (normalized === 'lever' || normalized.endsWith('_button')) {
    return props.face === null || props.face === 'floor';
  }
  return !isWallMountedFunctionalAnchor(normalized);
}

function isCeilingSupportedByFragileIce(
  name: string,
  block: { getProperties?: () => Record<string, unknown> } | null,
): boolean {
  const normalized = normalizeMcBlockName(name);
  if (block !== null && typeof block.getProperties === 'function') {
    try {
      const props = block.getProperties();
      const rawHanging = Reflect.get(props, 'hanging');
      if (rawHanging === true) return true;
      const rawFace = Reflect.get(props, 'face');
      if (typeof rawFace === 'string' && rawFace.toLowerCase() === 'ceiling') return true;
      const rawAttachment = Reflect.get(props, 'attachment');
      if (typeof rawAttachment === 'string' && rawAttachment.toLowerCase() === 'ceiling') return true;
    } catch {
      /* ignore property read failures */
    }
  }
  return (
    (normalized.endsWith('_hanging_sign') && !normalized.endsWith('_wall_hanging_sign')) ||
    normalized === 'bell'
  );
}

const CLEARABLE_NON_SUPPORT_FOLIAGE: ReadonlySet<string> = new Set([
  'short_grass',
  'tall_grass',
  'fern',
  'large_fern',
  'dead_bush',
  'snow',
  'vine',
  'glow_lichen',
  'seagrass',
  'tall_seagrass',
  'kelp',
  'kelp_plant',
]);

/** 需结合 6 邻域上下文消歧的单独二义建材集合（绝不默认一刀切禁止）。 */
export const AMBIGUOUS_BUILDING_EXACT: ReadonlySet<string> = new Set([
  'cobblestone',
  'cobbled_deepslate',
  'mossy_cobblestone',
  'blackstone',
  'packed_mud',
]);

/** 需结合 6 邻域上下文消歧的原木/木头后缀集合。 */
export const AMBIGUOUS_BUILDING_SUFFIXES: readonly string[] = ['_log', '_wood'];

const NATURAL_WORLDGEN_NOT_ARTIFICIAL_EXACT: ReadonlySet<string> = new Set([
  'hay_block',
]);

/** 普通照明火把不纳入强加工建筑保护（`ProtectedZone` 仍兜底保护）；仅保留灯笼/红石火把等设施。 */
const NON_PROTECTED_ORDINARY_TORCH_EXACT: ReadonlySet<string> = new Set([
  'torch',
  'wall_torch',
  'soul_torch',
  'soul_wall_torch',
]);

/** 从 `shelter.ts` 复用的强加工建材集合（已剔除二义块、自然草捆、普通火把与全部冰块）。 */
export const STRONG_ARTIFICIAL_BUILDING_EXACT: ReadonlySet<string> = new Set(
  [...ARTIFICIAL_BUILDING_EXACT].filter(
    (name) =>
      !AMBIGUOUS_BUILDING_EXACT.has(name) &&
      !ICE_BLOCK_NAMES.has(name) &&
      !NATURAL_WORLDGEN_NOT_ARTIFICIAL_EXACT.has(name) &&
      !NON_PROTECTED_ORDINARY_TORCH_EXACT.has(name),
  ),
);

/** 除 `isProtectedPlayerStructureName` 外追加的功能锚点精确名集合（照明/功能设施）。 */
export const FUNCTIONAL_ANCHOR_EXTRA_EXACT: ReadonlySet<string> = new Set([
  'redstone_torch',
  'redstone_wall_torch',
  'lantern',
  'soul_lantern',
  'campfire',
  'soul_campfire',
  'sea_lantern',
  'glowstone',
  'jack_o_lantern',
  'bookshelf',
  'ladder',
  'scaffolding',
  'end_rod',
  'rail',
  'powered_rail',
  'detector_rail',
  'activator_rail',
  'redstone_wire',
  'repeater',
  'comparator',
  'lever',
  'redstone_lamp',
  'daylight_detector',
  'target',
  'lightning_rod',
  'conduit',
  'item_frame',
  'glow_item_frame',
  'flower_pot',
]);

/** 除 `isProtectedPlayerStructureName` 外追加的功能锚点后缀集合。 */
export const FUNCTIONAL_ANCHOR_EXTRA_SUFFIXES: readonly string[] = [
  '_button',
  '_pressure_plate',
  '_candle',
  '_candle_cake',
];

function isClearableFoliageName(name: string): boolean {
  return (
    CLEARABLE_NON_SUPPORT_FOLIAGE.has(name) ||
    name.endsWith('_leaves') ||
    name.endsWith('_sapling')
  );
}

export interface BuildingProtectionClassifierOptions {
  readonly adapter?: BlockSemanticsAdapterLike;
  readonly zones?: ProtectedZoneRegistryLike;
}

/**
 * 建筑保护与上下文消歧分类器。
 */
export class BuildingProtectionClassifier implements BuildingProtectionClassifierLike {
  readonly #adapter: BlockSemanticsAdapterLike;
  readonly #zones: ProtectedZoneRegistryLike;

  constructor(options: BuildingProtectionClassifierOptions = {}) {
    this.#adapter = options.adapter ?? FALLBACK_BLOCK_SEMANTICS_ADAPTER;
    this.#zones = options.zones ?? new ProtectedZoneRegistry();
  }

  /** 是否属于上下文消歧二义块（孤立垫脚/便桥/自然树干放行，紧邻建造上下文才保护）。 */
  isAmbiguousMaterial(name: string): boolean {
    const normalized = normalizeMcBlockName(name);
    if (normalized === '') return false;
    if (AMBIGUOUS_BUILDING_EXACT.has(normalized)) return true;
    return AMBIGUOUS_BUILDING_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
  }

  /** 是否属于强人工加工建材（已排除二义块、自然陶瓦与任何冰块）。 */
  isArtificialMaterial(name: string): boolean {
    const normalized = normalizeMcBlockName(name);
    if (
      normalized === '' ||
      normalized === 'air' ||
      normalized === 'cave_air' ||
      normalized === 'void_air' ||
      normalized === 'terracotta'
    ) {
      return false;
    }
    if (ICE_BLOCK_NAMES.has(normalized)) return false;
    if (this.isAmbiguousMaterial(normalized)) return false;
    if (STRONG_ARTIFICIAL_BUILDING_EXACT.has(normalized)) return true;
    return ARTIFICIAL_BUILDING_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
  }

  /** 是否属于受保护的功能锚点（容器/工作台/门床/照明/梯子/脚手架等）。 */
  isFunctionalAnchor(name: string): boolean {
    const normalized = normalizeMcBlockName(name);
    if (normalized === '' || ICE_BLOCK_NAMES.has(normalized)) return false;
    if (isProtectedPlayerStructureName(normalized)) return true;
    if (FUNCTIONAL_ANCHOR_EXTRA_EXACT.has(normalized)) return true;
    return FUNCTIONAL_ANCHOR_EXTRA_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
  }

  /** 评估指定方块是否命中建筑保护或脆弱冰路径保护。 */
  evaluate(bot: McBotLike, pos: BlockPos, ctx: DigSafetyContext): DigProtectionDecision {
    if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) {
      return {
        allowed: false,
        reason: 'world_unloaded',
        detail: '目标坐标非有限数值',
      };
    }

    const bpos = toIntBlockPos(pos);
    if (!this.#adapter.isLoaded(bot, bpos)) {
      return {
        allowed: false,
        reason: 'world_unloaded',
        detail: `目标方块 (${bpos.x},${bpos.y},${bpos.z}) 所在区块未加载`,
      };
    }

    const { block, semantics } = this.#adapter.readAt(bot, bpos);
    if (block === null) {
      return {
        allowed: false,
        reason: 'world_unloaded',
        detail: `目标方块 (${bpos.x},${bpos.y},${bpos.z}) 不可读`,
      };
    }
    if (semantics.isAir) {
      return { allowed: true, penaltyMultiplier: 1 };
    }

    const explicitIgnoreDanger = ctx.mode === 'explicit_dig' && ctx.ignoreDanger === true;

    // 1. 有效 ProtectedZone 保护区拦截（非外部玩家基地且显式放行自有蓝图出逃时允许自拆；explicit_dig + ignoreDanger 时放行）
    const activeZone = this.#zones.findZoneContaining(bpos);
    if (activeZone !== null && !explicitIgnoreDanger) {
      const allowOwnBp =
        activeZone.kind !== 'player_base' &&
        ctx.allowOwnBlueprintInProtectedZone === true &&
        ctx.isOwnBlueprint?.(bpos, semantics.name) === true;
      if (!allowOwnBp) {
        return {
          allowed: false,
          reason: 'protected_zone',
          detail: `目标 (${bpos.x},${bpos.y},${bpos.z}) 位于保护区 ${activeZone.id}${activeZone.label ? `(${activeZone.label})` : ''} 内`,
        };
      }
    }

    // 2. 脆弱自然冰硬规：`ice` / `frosted_ice` 永不纳入建筑保护，仅在常规 pathing 下避让破冰入水，
    //    并在正上方、正下方挂接或侧壁附着非自放功能锚点时保护物理支撑
    if (semantics.iceKind === 'fragile_ice') {
      if (explicitIgnoreDanger) {
        return { allowed: true, penaltyMultiplier: 1 };
      }
      if (ctx.mode === 'pathing' && ctx.allowFragileIceBreak !== true) {
        return {
          allowed: false,
          reason: 'fragile_ice_path',
          detail: `常规寻路避让脆弱自然冰 (${bpos.x},${bpos.y},${bpos.z}) [${semantics.name}]，防止破冰落水`,
        };
      }
      const abovePos: BlockPos = { x: bpos.x, y: bpos.y + 1, z: bpos.z };
      const above = this.#adapter.readAt(bot, abovePos);
      if (
        above.block !== null &&
        this.isFunctionalAnchor(above.semantics.name) &&
        ctx.isSelfPlaced?.(abovePos, above.semantics.name) !== true &&
        isTopSupportedByFragileIce(above.semantics.name, readBlockFacingProps(above.block))
      ) {
        return {
          allowed: false,
          reason: 'functional_anchor',
          detail: `脆弱冰 (${bpos.x},${bpos.y},${bpos.z}) 正上方承载功能锚点 ${above.semantics.name}`,
        };
      }
      const belowPos: BlockPos = { x: bpos.x, y: bpos.y - 1, z: bpos.z };
      const below = this.#adapter.readAt(bot, belowPos);
      if (
        below.block !== null &&
        this.isFunctionalAnchor(below.semantics.name) &&
        ctx.isSelfPlaced?.(belowPos, below.semantics.name) !== true &&
        isCeilingSupportedByFragileIce(below.semantics.name, below.block)
      ) {
        return {
          allowed: false,
          reason: 'functional_anchor',
          detail: `脆弱冰 (${bpos.x},${bpos.y},${bpos.z}) 正下方挂接功能锚点 ${below.semantics.name}`,
        };
      }
      for (const [dx, dz, expectedFacing] of [
        [1, 0, 'east'],
        [-1, 0, 'west'],
        [0, 1, 'south'],
        [0, -1, 'north'],
      ] as const) {
        const adjPos: BlockPos = { x: bpos.x + dx, y: bpos.y, z: bpos.z + dz };
        const adj = this.#adapter.readAt(bot, adjPos);
        if (
          adj.block !== null &&
          isWallMountedFunctionalAnchor(adj.semantics.name) &&
          ctx.isSelfPlaced?.(adjPos, adj.semantics.name) !== true
        ) {
          const props = readBlockFacingProps(adj.block);
          const faceOk = props.face === null || props.face === 'wall';
          const facingOk = props.facing === null || props.facing === expectedFacing;
          if (faceOk && facingOk) {
            return {
              allowed: false,
              reason: 'functional_anchor',
              detail: `脆弱冰 (${bpos.x},${bpos.y},${bpos.z}) 侧壁附着功能锚点 ${adj.semantics.name}`,
            };
          }
        }
      }
      return { allowed: true, penaltyMultiplier: 1 };
    }

    // 3. 常规寻路/破冰脱困严禁借 `#selfPlacedBlocks` 拆毁功能锚点（仅 explicit_dig 允许按需回收自放功能方块）
    if (ctx.mode !== 'explicit_dig' && this.isFunctionalAnchor(semantics.name)) {
      return {
        allowed: false,
        reason: 'functional_anchor',
        detail: `目标 (${bpos.x},${bpos.y},${bpos.z}) 本身为功能锚点 (${semantics.name})`,
      };
    }

    // 3b. 常规寻路严禁拆毁围栏（即使自放也不得借寻路开缺口放跑牲畜）
    if (
      ctx.mode === 'pathing' &&
      (semantics.name === 'fence' || semantics.name.endsWith('_fence'))
    ) {
      return {
        allowed: false,
        reason: 'artificial_building',
        detail: `常规寻路禁止拆毁围栏 (${bpos.x},${bpos.y},${bpos.z}) [${semantics.name}]`,
      };
    }

    // 4. 自身放置的临时块绝不因 `#selfPlacedBlocks` 被锁死（未在保护区内的垫脚/便桥允许自拆）；explicit_dig + ignoreDanger 直接放行所有非物理底层建筑/锚点限制
    if (ctx.isSelfPlaced?.(bpos, semantics.name) === true || explicitIgnoreDanger) {
      return { allowed: true, penaltyMultiplier: 1 };
    }

    // 5. 目标自身即为功能锚点
    if (this.isFunctionalAnchor(semantics.name)) {
      return {
        allowed: false,
        reason: 'functional_anchor',
        detail: `目标 (${bpos.x},${bpos.y},${bpos.z}) 属于受保护功能锚点（${semantics.name}）`,
      };
    }

    // 5. 扫描 6 邻接上下文（仅统计真实物理附着/支撑的功能锚点，以及强加工人工建材）
    let supportedAnchorName: string | null = null;
    let adjacentArtificialName: string | null = null;
    for (const delta of SIX_NEIGHBOR_DELTAS) {
      const npos: BlockPos = {
        x: bpos.x + delta.x,
        y: bpos.y + delta.y,
        z: bpos.z + delta.z,
      };
      const neighbor = this.#adapter.readAt(bot, npos);
      if (neighbor.block === null || neighbor.semantics.isAir) {
        continue;
      }
      if (ctx.isSelfPlaced?.(npos, neighbor.semantics.name) === true) {
        continue;
      }
      if (supportedAnchorName === null && this.isFunctionalAnchor(neighbor.semantics.name)) {
        if (delta.y === 1) {
          const props = readBlockFacingProps(neighbor.block);
          let rawHanging = false;
          if (typeof neighbor.block.getProperties === 'function') {
            try {
              rawHanging = Reflect.get(neighbor.block.getProperties(), 'hanging') === true;
            } catch {
              rawHanging = false;
            }
          }
          if (props.face !== 'ceiling' && !rawHanging) {
            supportedAnchorName = neighbor.semantics.name;
          }
        } else if (delta.y === -1) {
          if (isCeilingSupportedByFragileIce(neighbor.semantics.name, neighbor.block)) {
            supportedAnchorName = neighbor.semantics.name;
          }
        } else if (isWallMountedFunctionalAnchor(neighbor.semantics.name)) {
          const props = readBlockFacingProps(neighbor.block);
          const expectedFacing =
            delta.x === 1
              ? 'east'
              : delta.x === -1
                ? 'west'
                : delta.z === 1
                  ? 'south'
                  : 'north';
          const faceOk = props.face === null || props.face === 'wall';
          const facingOk = props.facing === null || props.facing === expectedFacing;
          if (faceOk && facingOk) {
            supportedAnchorName = neighbor.semantics.name;
          }
        }
      }
      if (adjacentArtificialName === null && this.isArtificialMaterial(neighbor.semantics.name)) {
        adjacentArtificialName = neighbor.semantics.name;
      }
      if (supportedAnchorName !== null && adjacentArtificialName !== null) {
        break;
      }
    }

    // 6. 功能锚点存在真实物理附着/支撑关系的邻接块（如正上方放置物、正下方挂件、侧壁指向附着体）
    const isSupportOrWallBlock =
      !semantics.isFluid &&
      !isClearableFoliageName(semantics.name) &&
      (semantics.isSolidFloor ||
        semantics.isStandable ||
        block.boundingBox === 'block' ||
        semantics.iceKind === 'dense_ice');

    if (isSupportOrWallBlock && supportedAnchorName !== null) {
      return {
        allowed: false,
        reason: 'functional_anchor',
        detail: `目标 (${bpos.x},${bpos.y},${bpos.z}) [${semantics.name}] 物理支撑功能锚点 ${supportedAnchorName}，属于支撑/墙体保护块`,
      };
    }

    // 7. 强加工人工建材直接保护
    if (this.isArtificialMaterial(semantics.name)) {
      return {
        allowed: false,
        reason: 'artificial_building',
        detail: `目标 (${bpos.x},${bpos.y},${bpos.z}) 属于强加工人工建材（${semantics.name}）`,
      };
    }

    // 8. 二义建材（圆石/深板岩圆石/苔石/黑石/泥坯/原木/木头）6 邻域上下文消歧
    if (this.isAmbiguousMaterial(semantics.name)) {
      const contextName = adjacentArtificialName ?? supportedAnchorName;
      if (contextName !== null) {
        return {
          allowed: false,
          reason: 'artificial_building',
          detail: `二义建材 (${bpos.x},${bpos.y},${bpos.z}) [${semantics.name}] 紧邻人工/功能结构 ${contextName}，判定为建筑结构`,
        };
      }
    }

    return { allowed: true, penaltyMultiplier: 1 };
  }
}

export interface DigSafetyEvaluatorOptions {
  readonly adapter?: BlockSemanticsAdapterLike;
  readonly zones?: ProtectedZoneRegistryLike;
  readonly footingGuard?: FootingGuard;
  readonly neighborSafety?: FiveNeighborSafety;
  readonly buildingClassifier?: BuildingProtectionClassifierLike;
  readonly allowPathingOverheadColumn?: boolean;
}

/**
 * Layer 2 统一安全挖掘评估入口：串接脚下支撑、建筑保护与五向邻接安全检查。
 */
export class DigSafetyEvaluator implements DigSafetyEvaluatorLike {
  readonly #adapter: BlockSemanticsAdapterLike;
  readonly zones: ProtectedZoneRegistryLike;
  readonly footingGuard: FootingGuard;
  readonly neighborSafety: FiveNeighborSafety;
  readonly buildingClassifier: BuildingProtectionClassifierLike;
  readonly #allowPathingOverheadColumn: boolean;

  constructor(options: DigSafetyEvaluatorOptions = {}) {
    this.#adapter = options.adapter ?? FALLBACK_BLOCK_SEMANTICS_ADAPTER;
    this.zones = options.zones ?? new ProtectedZoneRegistry();
    this.footingGuard =
      options.footingGuard ?? new FootingGuard({ adapter: this.#adapter });
    this.neighborSafety =
      options.neighborSafety ?? new FiveNeighborSafety({ adapter: this.#adapter });
    this.buildingClassifier =
      options.buildingClassifier ??
      new BuildingProtectionClassifier({
        adapter: this.#adapter,
        zones: this.zones,
      });
    this.#allowPathingOverheadColumn = options.allowPathingOverheadColumn ?? true;
  }

  /** 单独评估脚下支撑保护。 */
  checkFootingSupport(
    bot: McBotLike,
    targetPos: BlockPos,
    selfPos: Vec3Like,
    options?: { readonly ignoreDanger?: boolean },
  ): DigProtectionDecision {
    return this.footingGuard.checkFootingSupport(bot, targetPos, selfPos, options);
  }

  /** 完整评估目标格是否可安全挖掘（未加载/不可挖 -> 脚下支撑 -> 建筑/冰策略 -> 五向邻接）。 */
  checkCanDig(bot: McBotLike, pos: BlockPos, ctx: DigSafetyContext): DigProtectionDecision {
    if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) {
      return {
        allowed: false,
        reason: 'world_unloaded',
        detail: '目标坐标非有限数值',
      };
    }

    const bpos = toIntBlockPos(pos);
    if (!this.#adapter.isLoaded(bot, bpos)) {
      return {
        allowed: false,
        reason: 'world_unloaded',
        detail: `目标方块 (${bpos.x},${bpos.y},${bpos.z}) 所在区块未加载`,
      };
    }

    const { block, semantics } = this.#adapter.readAt(bot, bpos);
    if (block === null) {
      return {
        allowed: false,
        reason: 'world_unloaded',
        detail: `目标方块 (${bpos.x},${bpos.y},${bpos.z}) 不可读`,
      };
    }

    if (semantics.isAir) {
      return { allowed: true, penaltyMultiplier: 1 };
    }

    if (
      UNBREAKABLE_BLOCK_NAMES.has(semantics.name) ||
      PURE_LIQUID_NAMES.has(semantics.name)
    ) {
      return {
        allowed: false,
        reason: 'unbreakable',
        detail: `目标方块 (${bpos.x},${bpos.y},${bpos.z}) [${semantics.name}] 不可挖掘`,
      };
    }

    const explicitIgnoreDanger = ctx.mode === 'explicit_dig' && ctx.ignoreDanger === true;

    const selfPos = ctx.selfPosition ?? bot.entity?.position ?? null;
    if (selfPos !== null) {
      const footingDecision = this.footingGuard.checkFootingSupport(bot, bpos, selfPos, {
        ignoreDanger: explicitIgnoreDanger,
      });
      if (!footingDecision.allowed) {
        return footingDecision;
      }
    }

    const otherPlayerFooting = this.footingGuard.checkOtherPlayerFootingSupport(bot, bpos, {
      ignoreDanger: explicitIgnoreDanger,
    });
    if (!otherPlayerFooting.allowed) {
      return otherPlayerFooting;
    }

    const buildingDecision = this.buildingClassifier.evaluate(bot, bpos, ctx);
    if (!buildingDecision.allowed) {
      return buildingDecision;
    }

    if (block.diggable === false) {
      return {
        allowed: false,
        reason: 'unbreakable',
        detail: `目标方块 (${bpos.x},${bpos.y},${bpos.z}) [${semantics.name}] 标记为不可挖掘`,
      };
    }

    const allowOverheadColumn =
      (ctx.mode === 'pathing' || ctx.mode === 'shelter_clear') && this.#allowPathingOverheadColumn;
    const ignoreSideWater = ctx.mode === 'water_ice_escape';

    if (ctx.mode === 'explicit_dig') {
      if (explicitIgnoreDanger) {
        return { allowed: true, penaltyMultiplier: 1 };
      }
      // 显式主动挖掘解除水域与安全落沙保姆硬拦，但默认仍拦截紧邻/正上岩浆，并完整校验整条连续重力块柱及其顶端承压块
      const EXPLICIT_MAX_OVERHEAD_SCAN = 64;
      const isLavaHazard = (name: string): boolean => name === 'lava' || name === 'flowing_lava';
      const aboveOnePos: BlockPos = { x: bpos.x, y: bpos.y + 1, z: bpos.z };
      const aboveOne = this.#adapter.readAt(bot, aboveOnePos);
      if (aboveOne.block !== null && isLavaHazard(aboveOne.semantics.name)) {
        return {
          allowed: false,
          reason: 'adjacent_fluid',
          detail: `正上方 (${aboveOnePos.x},${aboveOnePos.y},${aboveOnePos.z}) 存在岩浆（${aboveOne.semantics.name}）`,
        };
      }
      for (const [dx, dz] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ] as const) {
        const sidePos: BlockPos = { x: bpos.x + dx, y: bpos.y, z: bpos.z + dz };
        const side = this.#adapter.readAt(bot, sidePos);
        if (side.block !== null && isLavaHazard(side.semantics.name)) {
          return {
            allowed: false,
            reason: 'adjacent_fluid',
            detail: `邻格 (${sidePos.x},${sidePos.y},${sidePos.z}) 存在岩浆（${side.semantics.name}）`,
          };
        }
      }

      let topColPos: BlockPos | null = null;
      for (let dy = 1; dy <= EXPLICIT_MAX_OVERHEAD_SCAN + 1; dy += 1) {
        const colPos: BlockPos = { x: bpos.x, y: bpos.y + dy, z: bpos.z };
        const col = this.#adapter.readAt(bot, colPos);
        if (col.block === null) {
          break;
        }
        if (!col.semantics.isFalling) {
          if (topColPos !== null) {
            if (isLavaHazard(col.semantics.name)) {
              return {
                allowed: false,
                reason: 'adjacent_fluid',
                detail: `正上方重力块柱顶部 (${colPos.x},${colPos.y},${colPos.z}) 存在岩浆（${col.semantics.name}）`,
              };
            }
            if (!col.semantics.isAir) {
              const topCheck = this.buildingClassifier.evaluate(bot, colPos, ctx);
              if (!topCheck.allowed) {
                return topCheck;
              }
            }
          }
          break;
        }
        if (dy > EXPLICIT_MAX_OVERHEAD_SCAN) {
          return {
            allowed: false,
            reason: 'overhead_falling',
            detail: `正上方连续重力块柱超过安全扫描上限 ${EXPLICIT_MAX_OVERHEAD_SCAN}`,
          };
        }
        const colCheck = this.buildingClassifier.evaluate(bot, colPos, ctx);
        if (!colCheck.allowed) {
          return colCheck;
        }
        topColPos = colPos;
      }
      return { allowed: true, penaltyMultiplier: 1 };
    }

    const neighborDecision = this.neighborSafety.check(bot, bpos, {
      allowOverheadColumn,
      ignoreSideWater,
    });
    if (!neighborDecision.allowed) {
      return neighborDecision;
    }

    // 若 pathing 放行了上方重力块柱，须同步确保引落的整列重力块不触及保护区/建筑/锚点
    if (neighborDecision.extraBreakColumn !== undefined) {
      for (const colPos of neighborDecision.extraBreakColumn) {
        const colCheck = this.buildingClassifier.evaluate(bot, colPos, ctx);
        if (!colCheck.allowed) {
          return colCheck;
        }
      }
    }

    return neighborDecision;
  }
}

export type NaturalTreeStrategy =
  | 'ground'
  | 'leave_bottom_1'
  | 'scaffold_pillar'
  | 'spiral_2x2';

export interface NaturalTreeLogEntry {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly name: string;
}

export interface NaturalTreeScanOptions {
  readonly position?: BlockPos | null;
  readonly species?: string | null;
  readonly maxDistance?: number;
  readonly maxDy?: number;
  readonly excludePositions?: readonly BlockPos[] | null;
}

export interface NaturalTreeScanResult {
  readonly found: boolean;
  readonly isNatural: boolean;
  readonly rejectedReason?: string;
  readonly logName?: string;
  readonly species?: string;
  readonly basePositions: readonly BlockPos[];
  readonly logs: readonly NaturalTreeLogEntry[];
  readonly trunkWidth: 1 | 2;
  readonly minY: number;
  readonly maxY: number;
  readonly height: number;
  readonly maxYRelativeToSelf?: number;
  readonly partiallyFelled?: boolean;
  readonly strategy?: NaturalTreeStrategy;
  readonly recommendedScaffoldCount?: number;
  readonly recommendedScaffoldBlocks?: readonly string[];
}

export interface NaturalTreeSupervisorLike {
  readonly protectedZones?: ProtectedZoneRegistryLike;
  readonly buildingClassifier?: BuildingProtectionClassifierLike;
  checkDigAllowed?(input: {
    readonly position: Vec3Like;
    readonly blockName?: string | null;
    readonly anchor: Vec3Like | null;
    readonly bot?: McBotLike | null;
    readonly selfPosition?: Vec3Like | null;
    readonly mode?: DigSafetyContext['mode'];
  }): { readonly ok: boolean; readonly reason?: string };
  isSelfPlacedBlock?(pos: Vec3Like, blockName?: string | null): boolean;
  isOwnBlueprintStructureBlock?(pos: Vec3Like, blockName?: string | null): boolean;
}

const NATURAL_TREE_SOIL_NAMES = new Set<string>([
  'grass_block',
  'dirt',
  'podzol',
  'mycelium',
  'rooted_dirt',
  'mud',
  'clay',
  'moss_block',
  'coarse_dirt',
  'sand',
  'red_sand',
  'gravel',
  'snow_block',
  'stone',
  'deepslate',
  'muddy_mangrove_roots',
  'mangrove_roots',
  'crimson_nylium',
  'warped_nylium',
  'netherrack',
]);

function isNaturalWaterGapBlockName(name: string): boolean {
  return (
    name === 'water' ||
    name === 'flowing_water' ||
    name === 'seagrass' ||
    name === 'tall_seagrass' ||
    name === 'kelp' ||
    name === 'kelp_plant'
  );
}

const SIDE_UTILITY_ANCHOR_NAMES = new Set<string>([
  'chest',
  'trapped_chest',
  'ender_chest',
  'barrel',
  'crafting_table',
  'furnace',
  'blast_furnace',
  'smoker',
]);

const EXPLICIT_CABIN_NEIGHBOR_EXACT = new Set<string>([
  ...SIDE_UTILITY_ANCHOR_NAMES,
  'glass',
  'tinted_glass',
  'ladder',
  'bookshelf',
  'chiseled_bookshelf',
  'scaffolding',
  'torch',
  'soul_torch',
  'wall_torch',
  'soul_wall_torch',
  'lantern',
  'soul_lantern',
]);

const EXPLICIT_CABIN_NEIGHBOR_SUFFIXES = [
  '_planks',
  '_door',
  '_bed',
  '_glass',
  '_glass_pane',
  '_stairs',
  '_slab',
  '_fence',
  '_fence_gate',
  '_wall',
] as const;

const MAX_CLUSTER_LOGS = 256;
const DEFAULT_TREE_MAX_DY = 14;
const HARD_TREE_MAX_DY = 16;

function posKey(p: BlockPos): string {
  return `${p.x},${p.y},${p.z}`;
}

function isNaturalTreeLogName(name: string): boolean {
  const normalized = normalizeMcBlockName(name);
  if (normalized === '' || normalized.startsWith('stripped_')) return false;
  return normalized.endsWith('_log') || normalized.endsWith('_stem');
}

function extractTreeSpecies(logName: string): string {
  if (logName.endsWith('_log')) return logName.slice(0, -'_log'.length);
  if (logName.endsWith('_stem')) return logName.slice(0, -'_stem'.length);
  return logName;
}

function matchesRequestedSpecies(logName: string, requested: string | null | undefined): boolean {
  const req = normalizeMcBlockName(requested);
  if (req === '') return true;
  if (logName === req) return true;
  return extractTreeSpecies(logName) === req;
}

function isCabinProtectionBlock(
  classifier: BuildingProtectionClassifierLike,
  blockName: string,
): boolean {
  const normalized = normalizeMcBlockName(blockName);
  if (
    normalized === '' ||
    normalized === 'air' ||
    normalized === 'cave_air' ||
    normalized === 'void_air' ||
    normalized === 'water' ||
    normalized === 'lava' ||
    isClearableFoliageName(normalized) ||
    NATURAL_TREE_SOIL_NAMES.has(normalized) ||
    isNaturalTreeLogName(normalized)
  ) {
    return false;
  }
  if (EXPLICIT_CABIN_NEIGHBOR_EXACT.has(normalized)) return true;
  if (EXPLICIT_CABIN_NEIGHBOR_SUFFIXES.some((suffix) => normalized.endsWith(suffix))) {
    return true;
  }
  if (isProtectedPlayerStructureName(normalized)) return true;
  return classifier.isArtificialMaterial(normalized) || classifier.isFunctionalAnchor(normalized);
}

function isProtectionRejectionReason(reason: string | undefined): boolean {
  return (
    reason === 'protected_zone' ||
    reason === 'protected_player_structure' ||
    reason === 'artificial_building' ||
    reason === 'functional_anchor'
  );
}

function makeEmptyTreeResult(rejectedReason?: string): NaturalTreeScanResult {
  return {
    found: false,
    isNatural: false,
    ...(rejectedReason ? { rejectedReason } : {}),
    basePositions: [],
    logs: [],
    trunkWidth: 1,
    minY: 0,
    maxY: 0,
    height: 0,
  };
}

function detectTrunkWidth2x2(positionsAtLevel: readonly BlockPos[]): boolean {
  if (positionsAtLevel.length < 4) return false;
  const xzSet = new Set<string>(positionsAtLevel.map((p) => `${p.x},${p.z}`));
  for (const p of positionsAtLevel) {
    if (
      xzSet.has(`${p.x + 1},${p.z}`) &&
      xzSet.has(`${p.x},${p.z + 1}`) &&
      xzSet.has(`${p.x + 1},${p.z + 1}`)
    ) {
      return true;
    }
  }
  return false;
}

function evaluateCandidateTreeCluster(
  bot: McBotLike,
  seedPos: BlockPos,
  maxDy: number,
  supervisor: NaturalTreeSupervisorLike | null | undefined,
  classifier: BuildingProtectionClassifierLike,
  zones: ProtectedZoneRegistryLike | undefined,
  visitedOut: Set<string>,
): NaturalTreeScanResult {
  const seedBlock = bot.blockAt(seedPos);
  if (!seedBlock) {
    return makeEmptyTreeResult('world_unloaded');
  }
  const logName = normalizeMcBlockName(seedBlock.name);
  if (!isNaturalTreeLogName(logName)) {
    return isCabinProtectionBlock(classifier, logName)
      ? makeEmptyTreeResult('player_building_protected')
      : makeEmptyTreeResult('not_a_tree');
  }

  const isOwnBlueprintStructure = (p: BlockPos, name?: string | null): boolean =>
    supervisor?.isOwnBlueprintStructureBlock?.(p, name) === true;
  const isSelfPlaced = (p: BlockPos, name?: string | null): boolean =>
    !isOwnBlueprintStructure(p, name) && supervisor?.isSelfPlacedBlock?.(p, name) === true;

  // Trace down to the connected trunk base first so maxDy applies from baseY upwards.
  const downQueue: BlockPos[] = [seedPos];
  const downVisited = new Set<string>([posKey(seedPos)]);
  let trunkMinY = seedPos.y;
  let downSteps = 0;
  while (downQueue.length > 0 && downSteps < MAX_CLUSTER_LOGS) {
    const cur = downQueue.shift();
    if (!cur) break;
    downSteps += 1;
    if (cur.y < trunkMinY) trunkMinY = cur.y;
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 0; dy += 1) {
        for (let dz = -1; dz <= 1; dz += 1) {
          if (dx === 0 && dy === 0 && dz === 0) continue;
          const next: BlockPos = { x: cur.x + dx, y: cur.y + dy, z: cur.z + dz };
          if (seedPos.y - next.y > HARD_TREE_MAX_DY) continue;
          const key = posKey(next);
          if (downVisited.has(key)) continue;
          const blk = bot.blockAt(next);
          if (!blk || normalizeMcBlockName(blk.name) !== logName) continue;
          downVisited.add(key);
          downQueue.push(next);
        }
      }
    }
  }

  // BFS 26-neighbor connected same-species log cluster bounded by trunkMinY + maxDy and MAX_CLUSTER_LOGS.
  const maxAllowedY = trunkMinY + maxDy;
  const clusterLogs: NaturalTreeLogEntry[] = [];
  const clusterVisited = new Set<string>();
  const bfsQueue: BlockPos[] = [];
  for (const key of downVisited) {
    const parts = key.split(',');
    const px = Number(parts[0]);
    const py = Number(parts[1]);
    const pz = Number(parts[2]);
    if (py <= maxAllowedY) {
      clusterVisited.add(key);
      visitedOut.add(key);
      bfsQueue.push({ x: px, y: py, z: pz });
    }
  }

  let head = 0;
  while (head < bfsQueue.length && clusterLogs.length < MAX_CLUSTER_LOGS) {
    const cur = bfsQueue[head];
    head += 1;
    if (!cur) continue;
    clusterLogs.push({ x: cur.x, y: cur.y, z: cur.z, name: logName });

    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dz = -1; dz <= 1; dz += 1) {
          if (dx === 0 && dy === 0 && dz === 0) continue;
          const next: BlockPos = { x: cur.x + dx, y: cur.y + dy, z: cur.z + dz };
          if (next.y < trunkMinY || next.y > maxAllowedY) continue;
          const key = posKey(next);
          if (clusterVisited.has(key)) continue;
          const blk = bot.blockAt(next);
          if (!blk || normalizeMcBlockName(blk.name) !== logName) continue;
          clusterVisited.add(key);
          visitedOut.add(key);
          if (bfsQueue.length < MAX_CLUSTER_LOGS) {
            bfsQueue.push(next);
          }
        }
      }
    }
  }

  if (clusterLogs.length === 0) {
    return makeEmptyTreeResult('not_a_tree');
  }

  const selfRaw = bot.entity?.position;
  const selfPos = selfRaw && Number.isFinite(selfRaw.x) && Number.isFinite(selfRaw.y) && Number.isFinite(selfRaw.z)
    ? toIntBlockPos(selfRaw)
    : null;

  // Validate every log against ProtectedZones, own blueprint structures, BuildingProtectionClassifier, checkDigAllowed, and 26-neighbor cabin checks.
  if (
    clusterLogs.every((entry) =>
      isSelfPlaced({ x: entry.x, y: entry.y, z: entry.z }, logName),
    )
  ) {
    return makeEmptyTreeResult('player_building_protected');
  }
  const sideUtilityAnchorKeys = new Set<string>();
  for (const entry of clusterLogs) {
    const logPos: BlockPos = { x: entry.x, y: entry.y, z: entry.z };
    if (isOwnBlueprintStructure(logPos, logName)) {
      return makeEmptyTreeResult('player_building_protected');
    }
    if (zones?.findZoneContaining(logPos) !== null && zones !== undefined) {
      return makeEmptyTreeResult('player_building_protected');
    }

    if (supervisor?.checkDigAllowed) {
      const digCheck = supervisor.checkDigAllowed({
        position: logPos,
        blockName: logName,
        anchor: null,
        bot,
        ...(selfPos ? { selfPosition: selfPos } : {}),
        mode: 'explicit_dig',
      });
      if (!digCheck.ok && isProtectionRejectionReason(digCheck.reason)) {
        return makeEmptyTreeResult('player_building_protected');
      }
    } else {
      const classDecision = classifier.evaluate(bot, logPos, {
        mode: 'explicit_dig',
        ...(selfPos ? { selfPosition: selfPos } : {}),
        isSelfPlaced,
      });
      if (!classDecision.allowed && isProtectionRejectionReason(classDecision.reason)) {
        let permitLoneSideAnchor = false;
        if (
          classDecision.reason === 'functional_anchor' &&
          !classifier.isFunctionalAnchor(logName) &&
          !classifier.isArtificialMaterial(logName)
        ) {
          let hasStructuralContact = false;
          for (const delta of SIX_NEIGHBOR_DELTAS) {
            const np: BlockPos = {
              x: logPos.x + delta.x,
              y: logPos.y + delta.y,
              z: logPos.z + delta.z,
            };
            const nb = bot.blockAt(np);
            if (!nb) continue;
            const nn = normalizeMcBlockName(nb.name);
            if (isSelfPlaced(np, nn) || !classifier.isFunctionalAnchor(nn)) continue;
            if (delta.y === 1 || (delta.y === 0 && isWallMountedFunctionalAnchor(nn))) {
              hasStructuralContact = true;
              break;
            }
          }
          permitLoneSideAnchor = !hasStructuralContact;
        }
        if (!permitLoneSideAnchor) {
          return makeEmptyTreeResult('player_building_protected');
        }
      }
    }

    // 26-neighbor check catches cabin walls/windows/doors/floors/torches & multi-anchor workshops while allowing a lone ground-side utility anchor.
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dz = -1; dz <= 1; dz += 1) {
          if (dx === 0 && dy === 0 && dz === 0) continue;
          const nPos: BlockPos = { x: logPos.x + dx, y: logPos.y + dy, z: logPos.z + dz };
          const nBlock = bot.blockAt(nPos);
          if (!nBlock) continue;
          const nName = normalizeMcBlockName(nBlock.name);
          if (!isCabinProtectionBlock(classifier, nName)) continue;
          if (nName === 'scaffolding' && isSelfPlaced(nPos, nName)) continue;

          if (SIDE_UTILITY_ANCHOR_NAMES.has(nName)) {
            if (dx === 0 && dz === 0 && (dy === 1 || dy === -1)) {
              return makeEmptyTreeResult('player_building_protected');
            }
            if (dy === 1) {
              return makeEmptyTreeResult('player_building_protected');
            }
            sideUtilityAnchorKeys.add(posKey(nPos));
            if (sideUtilityAnchorKeys.size >= 2) {
              return makeEmptyTreeResult('player_building_protected');
            }
            continue;
          }

          return makeEmptyTreeResult('player_building_protected');
        }
      }
    }
  }

  let minY = clusterLogs[0]!.y;
  let maxY = clusterLogs[0]!.y;
  for (const log of clusterLogs) {
    if (log.y < minY) minY = log.y;
    if (log.y > maxY) maxY = log.y;
  }

  const baseLogs = clusterLogs.filter((l) => l.y === minY);
  const basePositions: BlockPos[] = baseLogs
    .map((l) => ({ x: l.x, y: l.y, z: l.z }))
    .sort((a, b) => a.x - b.x || a.z - b.z);

  // Verify base sits on natural ground/vegetation (or stacked above natural soil if bottom 1 log was already felled).
  let hasNaturalSoilBase = false;
  let hasPartiallyFelledAirGap = false;
  for (const base of basePositions) {
    const belowPos: BlockPos = { x: base.x, y: base.y - 1, z: base.z };
    const belowBlock = bot.blockAt(belowPos);
    if (!belowBlock) continue;
    const belowName = normalizeMcBlockName(belowBlock.name);
    if (NATURAL_TREE_SOIL_NAMES.has(belowName)) {
      hasNaturalSoilBase = true;
      continue;
    }
    if (isNaturalTreeLogName(belowName)) {
      let tracedSoil = false;
      for (let depth = 1; depth <= 6; depth += 1) {
        const tracePos: BlockPos = { x: base.x, y: base.y - depth, z: base.z };
        const traceBlk = bot.blockAt(tracePos);
        if (!traceBlk) break;
        const traceName = normalizeMcBlockName(traceBlk.name);
        if (NATURAL_TREE_SOIL_NAMES.has(traceName)) {
          tracedSoil = true;
          break;
        }
        if (isNaturalTreeLogName(traceName)) {
          continue;
        }
        if (isCabinProtectionBlock(classifier, traceName)) {
          return makeEmptyTreeResult('player_building_protected');
        }
        break;
      }
      if (tracedSoil) {
        hasNaturalSoilBase = true;
        continue;
      }
    }
    if (isCabinProtectionBlock(classifier, belowName)) {
      return makeEmptyTreeResult('player_building_protected');
    }
    if (
      belowName === 'air' ||
      belowName === 'cave_air' ||
      belowName === 'void_air' ||
      isClearableFoliageName(belowName) ||
      isNaturalWaterGapBlockName(belowName)
    ) {
      let leafEvidenceCount = 0;
      const leafSeen = new Set<string>();
      for (const l of clusterLogs) {
        if (leafEvidenceCount >= 2) break;
        for (let dx = -1; dx <= 1 && leafEvidenceCount < 2; dx += 1) {
          for (let dy = -1; dy <= 1 && leafEvidenceCount < 2; dy += 1) {
            for (let dz = -1; dz <= 1 && leafEvidenceCount < 2; dz += 1) {
              if (dx === 0 && dy === 0 && dz === 0) continue;
              const lp: BlockPos = { x: l.x + dx, y: l.y + dy, z: l.z + dz };
              const lk = posKey(lp);
              if (leafSeen.has(lk)) continue;
              leafSeen.add(lk);
              const lb = bot.blockAt(lp);
              const ln = lb ? normalizeMcBlockName(lb.name) : '';
              if (ln.endsWith('_leaves') || ln === 'azalea' || ln === 'flowering_azalea') {
                leafEvidenceCount += 1;
              }
            }
          }
        }
      }
      const maxGapDepth = leafEvidenceCount >= 2 ? 6 : 2;
      for (let depth = 2; depth <= maxGapDepth; depth += 1) {
        const tracePos: BlockPos = { x: base.x, y: base.y - depth, z: base.z };
        const traceBlk = bot.blockAt(tracePos);
        if (!traceBlk) break;
        const traceName = normalizeMcBlockName(traceBlk.name);
        if (NATURAL_TREE_SOIL_NAMES.has(traceName)) {
          hasNaturalSoilBase = true;
          hasPartiallyFelledAirGap = true;
          break;
        }
        if (isCabinProtectionBlock(classifier, traceName)) {
          return makeEmptyTreeResult('player_building_protected');
        }
        if (
          traceName === 'air' ||
          traceName === 'cave_air' ||
          traceName === 'void_air' ||
          isClearableFoliageName(traceName) ||
          isNaturalTreeLogName(traceName) ||
          isNaturalWaterGapBlockName(traceName)
        ) {
          continue;
        }
        break;
      }
    }
  }

  if (!hasNaturalSoilBase) {
    return makeEmptyTreeResult('not_natural_ground');
  }

  const secondTierPositions = clusterLogs
    .filter((l) => l.y === minY + 1)
    .map((l) => ({ x: l.x, y: l.y, z: l.z }));
  const trunkWidth: 1 | 2 =
    detectTrunkWidth2x2(basePositions) || detectTrunkWidth2x2(secondTierPositions) ? 2 : 1;

  const height = maxY - minY;
  let strategy: NaturalTreeStrategy;
  let recommendedScaffoldCount = 0;
  if (height <= 4) {
    strategy = 'ground';
  } else if (trunkWidth === 2 && height >= 5) {
    strategy = 'spiral_2x2';
  } else if (height <= 6) {
    strategy = 'leave_bottom_1';
  } else {
    strategy = 'scaffold_pillar';
    recommendedScaffoldCount = Math.max(1, Math.min(3, height - 5));
  }

  const sortedLogs = [...clusterLogs].sort((a, b) => {
    if (a.y !== b.y) return a.y - b.y;
    if (selfPos) {
      const da = Math.hypot(a.x - selfPos.x, a.z - selfPos.z);
      const db = Math.hypot(b.x - selfPos.x, b.z - selfPos.z);
      if (Math.abs(da - db) > 1e-6) return da - db;
    }
    return a.x - b.x || a.z - b.z;
  });

  const maxYRelativeToSelf = selfPos ? maxY - selfPos.y : undefined;
  const partiallyFelled =
    hasPartiallyFelledAirGap || (selfPos !== null && minY > selfPos.y);

  return {
    found: true,
    isNatural: true,
    logName,
    species: extractTreeSpecies(logName),
    basePositions,
    logs: sortedLogs,
    trunkWidth,
    minY,
    maxY,
    height,
    ...(maxYRelativeToSelf !== undefined ? { maxYRelativeToSelf } : {}),
    partiallyFelled,
    strategy,
    ...(strategy === 'scaffold_pillar'
      ? {
          recommendedScaffoldCount,
          recommendedScaffoldBlocks: [...CHEAP_SCAFFOLD_BLOCKS],
        }
      : {}),
  };
}

/**
 * 扫描并校验自然树木簇：
 *   - 验证 ProtectedZones、BuildingProtectionClassifier、`explicit_dig` 与 26 邻域非人工建材；
 *   - 校验树干根部落在自然地面/植被上（紧邻或底座为玩家木屋建材时返回 `player_building_protected`）；
 *   - 追踪同树种 26 邻接连通树干簇（`maxDy <= 16`，最多 256 块原木），识别 1x1 / 2x2 与砍伐策略。
 */
export function scanNaturalTreeCluster(
  bot: McBotLike | null | undefined,
  supervisor: NaturalTreeSupervisorLike | null | undefined,
  options: NaturalTreeScanOptions = {},
): NaturalTreeScanResult {
  if (!bot?.entity?.position) {
    return makeEmptyTreeResult('bot_unavailable');
  }

  const zones = supervisor?.protectedZones;
  const classifier =
    supervisor?.buildingClassifier ??
    new BuildingProtectionClassifier(zones !== undefined ? { zones } : {});

  const rawMaxDy =
    typeof options.maxDy === 'number' && Number.isFinite(options.maxDy)
      ? Math.trunc(options.maxDy)
      : DEFAULT_TREE_MAX_DY;
  const maxDy = Math.max(1, Math.min(HARD_TREE_MAX_DY, rawMaxDy));

  const visitedGlobal = new Set<string>();
  const excludedKeys = new Set<string>();
  if (Array.isArray(options.excludePositions)) {
    for (const ep of options.excludePositions) {
      if (ep && Number.isFinite(ep.x) && Number.isFinite(ep.y) && Number.isFinite(ep.z)) {
        excludedKeys.add(posKey(toIntBlockPos(ep)));
      }
    }
  }

  if (options.position) {
    const targetPos = toIntBlockPos(options.position);
    if (excludedKeys.has(posKey(targetPos))) {
      return makeEmptyTreeResult('excluded');
    }
    const blk = bot.blockAt(targetPos);
    if (!blk) {
      return makeEmptyTreeResult('world_unloaded');
    }
    const blkName = normalizeMcBlockName(blk.name);
    if (!isNaturalTreeLogName(blkName)) {
      return isCabinProtectionBlock(classifier, blkName)
        ? makeEmptyTreeResult('player_building_protected')
        : makeEmptyTreeResult('not_a_tree');
    }
    if (!matchesRequestedSpecies(blkName, options.species)) {
      return makeEmptyTreeResult('species_mismatch');
    }
    return evaluateCandidateTreeCluster(
      bot,
      targetPos,
      maxDy,
      supervisor,
      classifier,
      zones,
      visitedGlobal,
    );
  }

  const selfInt = toIntBlockPos(bot.entity.position);
  const rawMaxDist =
    typeof options.maxDistance === 'number' && Number.isFinite(options.maxDistance)
      ? Math.trunc(options.maxDistance)
      : 16;
  const maxDistance = Math.max(1, Math.min(24, rawMaxDist));

  interface CandidateSeed {
    readonly pos: BlockPos;
    readonly distSq: number;
  }
  const seeds: CandidateSeed[] = [];
  for (let dx = -maxDistance; dx <= maxDistance; dx += 1) {
    for (let dz = -maxDistance; dz <= maxDistance; dz += 1) {
      const hDistSq = dx * dx + dz * dz;
      if (hDistSq > maxDistance * maxDistance) continue;
      for (let dy = -6; dy <= 8; dy += 1) {
        const pos: BlockPos = { x: selfInt.x + dx, y: selfInt.y + dy, z: selfInt.z + dz };
        const blk = bot.blockAt(pos);
        if (!blk) continue;
        const name = normalizeMcBlockName(blk.name);
        if (!isNaturalTreeLogName(name)) continue;
        if (!matchesRequestedSpecies(name, options.species)) continue;
        seeds.push({ pos, distSq: hDistSq + dy * dy });
      }
    }
  }

  seeds.sort((a, b) => a.distSq - b.distSq);

  let sawProtectedRejection = false;
  let lastRejectedReason: string | undefined;
  for (const seed of seeds) {
    if (excludedKeys.has(posKey(seed.pos)) || visitedGlobal.has(posKey(seed.pos))) continue;
    const candidate = evaluateCandidateTreeCluster(
      bot,
      seed.pos,
      maxDy,
      supervisor,
      classifier,
      zones,
      visitedGlobal,
    );
    if (candidate.found && candidate.isNatural) {
      if (excludedKeys.size > 0 && candidate.logs.some((l) => excludedKeys.has(posKey(l)))) {
        lastRejectedReason = 'excluded';
        continue;
      }
      return candidate;
    }
    if (candidate.rejectedReason === 'player_building_protected') {
      sawProtectedRejection = true;
    } else if (candidate.rejectedReason) {
      lastRejectedReason = candidate.rejectedReason;
    }
  }

  if (sawProtectedRejection) {
    return makeEmptyTreeResult('player_building_protected');
  }
  return makeEmptyTreeResult(lastRejectedReason ?? 'no_natural_tree_found');
}
