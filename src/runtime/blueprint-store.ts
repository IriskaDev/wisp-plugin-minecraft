/**
 * 按实体 + 世界隔离的持久化建筑蓝图（`BlueprintSpec`）、确定性结构质检、ASCII 分层预览与实景完整性体检引擎。
 *
 * 目录布局（当配置了 `dataDir` 时）：
 *   `<dataDir>/entities/<entityId>/mc-blueprints.json`
 *
 * 设计约束：
 *   1. 无内置预设房屋/农田模板：所有蓝图均由建筑小脑根据主脑设计 brief + 实测近场地形生成并经确定性质检后留档；
 *   2. 严格反透视：实景体检仅对 `bot.blockAt(pos)` 返回非空的已加载方块做比对，未加载区块记为 `unloadedBlocks`；
 *   3. 区分「静态真水源 (`metadata===0`)」与「流动水 (`metadata>0`)」，农田水源自检与施工严格拒认流动水；
 *   4. 区分「已规划 (`planned`)」「施工中 (`in_progress`)」「受损 (`damaged`)」「大面积拆除 (`demolished`)」「完好 (`completed`)」，支持断点续建与灾后按蓝图修补。
 */

import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import type {
  BlockPos,
  IndoorEnclosureStatus,
  IndoorStatusDiagnosis,
  McBlockView,
  McBotLike,
} from '../primitives/world.js';
import { formatBlockReadableCn } from '../perception/local-geometry.js';
import {
  classifyBlockOrientation,
  classifyHalfCompareMode,
  isAxisBlockName,
  parseBoolBlockProp,
  readRawBlockProps,
  type BlockAxis,
  type BlockAttachFace,
  type BlockSixFacing,
} from '../primitives/block-meta.js';
import {
  diagnoseIndoorStatus,
  isDoorBlockName,
  isWaterSourceBlock,
  toVec3,
} from '../primitives/world.js';

export { isWaterSourceBlock };
import { BEHAVIOR_IDENTIFIER_RE, type Json } from '../sandbox/types.js';
import { normalizeMcBlockName } from './supervisor.js';

export const MAX_BLUEPRINTS_PER_WORLD = 48;
/** 单张蓝图默认不设硬性方块上限（`0` 表示不限制）；仅在调用方显式传入正整数 `maxBlocks` 时校验。 */
export const MAX_BLUEPRINT_BLOCKS = 0;
/** 单张蓝图 `reservedAir` 默认不设上限（`0` 表示不截断）。 */
export const MAX_BLUEPRINT_RESERVED_AIR = 0;

export type BlueprintBlockRole =
  | 'foundation'
  | 'floor'
  | 'water'
  | 'farmland'
  | 'wall'
  | 'fence'
  | 'roof'
  | 'window'
  | 'torch'
  | 'furnishing'
  | 'door'
  | 'fence_gate';

export type BlueprintAcceptGroup =
  | 'any_solid'
  | 'planks'
  | 'stone_like'
  | 'wood_stairs'
  | 'stone_stairs'
  | 'wood_slab'
  | 'stone_slab'
  | 'log'
  | 'glass'
  | 'door'
  | 'bed'
  | 'torch'
  | 'water'
  | 'farmland'
  | 'fence'
  | 'fence_gate'
  | 'exact';

export type BlueprintStatus = 'planned' | 'in_progress' | 'completed' | 'damaged' | 'demolished';

export type BlueprintCardinalSide = 'north' | 'south' | 'east' | 'west' | 'none';

export type BlueprintDirection = 'north' | 'south' | 'east' | 'west';

export type BlueprintFacing = BlockSixFacing;

export type BlueprintAirReason =
  | 'doorway'
  | 'door_approach'
  | 'interior'
  | 'farmland_above'
  | 'terrain_clear';

export interface BlueprintBlockSpec {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly role: BlueprintBlockRole;
  readonly itemName: string;
  readonly acceptGroup?: BlueprintAcceptGroup;
  readonly facing?: BlueprintFacing;
  readonly half?: 'top' | 'bottom';
  readonly axis?: BlockAxis;
  readonly face?: BlockAttachFace;
}

export interface BlueprintAirSpec {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly reason: BlueprintAirReason;
}

export interface BlueprintNoTouchZone {
  readonly label?: string;
  readonly min: BlockPos;
  readonly max: BlockPos;
}

function parseFiniteIntCoord(raw: unknown): BlockPos | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const x = Number(o['x']);
  const y = Number(o['y']);
  const z = Number(o['z']);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
}

/**
 * 规范化显式禁动区输入（支持 `{ label?, min, max }`、`{ label?, center, radius?, yMin?, yMax? }`
 * 与 `{ label?, x, y, z, radius? }` 三种写法），自动按 `min <= max` 整理整数包围盒。
 */
export function normalizeBlueprintNoTouchZones(raw: unknown, maxZones = 24): BlueprintNoTouchZone[] {
  if (!Array.isArray(raw)) return [];
  const cap = Math.max(0, Math.floor(maxZones));
  const out: BlueprintNoTouchZone[] = [];
  for (const item of raw) {
    if (out.length >= cap) break;
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
    const o = item as Record<string, unknown>;
    const rawLabel = typeof o['label'] === 'string' ? o['label'].trim() : '';
    const label = rawLabel.length > 0 ? rawLabel.slice(0, 80) : undefined;

    let min: BlockPos | null = null;
    let max: BlockPos | null = null;

    const minPt = parseFiniteIntCoord(o['min']);
    const maxPt = parseFiniteIntCoord(o['max']);
    if (minPt !== null && maxPt !== null) {
      min = {
        x: Math.min(minPt.x, maxPt.x),
        y: Math.min(minPt.y, maxPt.y),
        z: Math.min(minPt.z, maxPt.z),
      };
      max = {
        x: Math.max(minPt.x, maxPt.x),
        y: Math.max(minPt.y, maxPt.y),
        z: Math.max(minPt.z, maxPt.z),
      };
    } else {
      const center = parseFiniteIntCoord(o['center']) ?? parseFiniteIntCoord(o);
      if (center !== null) {
        const rawR = o['radius'];
        const r =
          typeof rawR === 'number' && Number.isFinite(rawR)
            ? Math.max(0, Math.min(32, Math.floor(rawR)))
            : 1;
        const rawYMin = Number(o['yMin']);
        const rawYMax = Number(o['yMax']);
        const yMin = Number.isFinite(rawYMin) ? Math.floor(rawYMin) : center.y - r;
        const yMax = Number.isFinite(rawYMax) ? Math.floor(rawYMax) : center.y + r;
        min = {
          x: center.x - r,
          y: Math.min(yMin, yMax),
          z: center.z - r,
        };
        max = {
          x: center.x + r,
          y: Math.max(yMin, yMax),
          z: center.z + r,
        };
      }
    }

    if (min === null || max === null) continue;
    out.push({
      ...(label !== undefined ? { label } : {}),
      min,
      max,
    });
  }
  return out;
}

/** 判断整数方块坐标是否落入任一显式禁动区。 */
export function findMatchingNoTouchZone(
  pos: BlockPos,
  zones: readonly BlueprintNoTouchZone[] | undefined,
): BlueprintNoTouchZone | null {
  if (!zones || zones.length === 0) return null;
  const x = Math.floor(pos.x);
  const y = Math.floor(pos.y);
  const z = Math.floor(pos.z);
  for (const zone of zones) {
    if (
      x >= zone.min.x &&
      x <= zone.max.x &&
      y >= zone.min.y &&
      y <= zone.max.y &&
      z >= zone.min.z &&
      z <= zone.max.z
    ) {
      return zone;
    }
  }
  return null;
}

const HARD_PROTECTED_NEVER_RENOVATE_EXACT = new Set([
  'lava',
  'flowing_lava',
  'cauldron',
  'lava_cauldron',
  'water_cauldron',
  'powder_snow_cauldron',
  'pointed_dripstone',
  'dripstone_block',
  'chest',
  'trapped_chest',
  'barrel',
  'ender_chest',
  'furnace',
  'blast_furnace',
  'smoker',
  'enchanting_table',
  'anvil',
  'chipped_anvil',
  'damaged_anvil',
  'beacon',
  'brewing_stand',
  'respawn_anchor',
  'lodestone',
  'spawner',
  'jukebox',
  'bell',
  'farmland',
  'armor_stand',
  'chiseled_bookshelf',
  'decorated_pot',
  'crafter',
]);

/**
 * 规范化显式原地改造区 `renovateZones`（最多 6 盒，单轴跨度裁剪至 <= 24 格，防止误框整座基地）。
 */
export function normalizeBlueprintRenovateZones(
  raw: unknown,
  maxZones = 6,
  maxSpan = 24,
): BlueprintNoTouchZone[] {
  const capSpan = Math.max(1, Math.floor(maxSpan));
  return normalizeBlueprintNoTouchZones(raw, maxZones).map((z) => {
    const clampAxis = (lo: number, hi: number): readonly [number, number] => {
      if (hi - lo + 1 <= capSpan) return [lo, hi];
      const mid = Math.floor((lo + hi) / 2);
      const halfLo = Math.floor((capSpan - 1) / 2);
      return [mid - halfLo, mid - halfLo + capSpan - 1];
    };
    const [minX, maxX] = clampAxis(z.min.x, z.max.x);
    const [minY, maxY] = clampAxis(z.min.y, z.max.y);
    const [minZ, maxZ] = clampAxis(z.min.z, z.max.z);
    return {
      ...(z.label !== undefined ? { label: z.label } : {}),
      min: { x: minX, y: minY, z: minZ },
      max: { x: maxX, y: maxY, z: maxZ },
    };
  });
}

/**
 * 永久禁止通过 `renovateZones` 或跨重启团队自放豁免拆除的核心方块：
 * 岩浆/炼药锅/滴水石、高价值容器、熔炉、工作站核心、床、告示牌与耕地。
 */
export function isHardProtectedNeverRenovateBlock(rawName: string | null | undefined): boolean {
  const n = normalizeMcBlockName(rawName);
  if (n === '') return false;
  if (HARD_PROTECTED_NEVER_RENOVATE_EXACT.has(n)) return true;
  return (
    n.endsWith('_shulker_box') ||
    n.endsWith('_bed') ||
    n.endsWith('_sign') ||
    n.endsWith('_hanging_sign') ||
    n.endsWith('_wall_sign') ||
    n.endsWith('_wall_hanging_sign')
  );
}

/** 检查目标方块 6-邻域内是否存在岩浆，防止拆穿无限岩浆机或熔岩池围挡墙烧家。 */
export function isAdjacentToLava(bot: McBotLike | null | undefined, pos: BlockPos): boolean {
  if (!bot || typeof bot.blockAt !== 'function') return false;
  const x = Math.floor(pos.x);
  const y = Math.floor(pos.y);
  const z = Math.floor(pos.z);
  for (const [dx, dy, dz] of [
    [1, 0, 0],
    [-1, 0, 0],
    [0, 1, 0],
    [0, -1, 0],
    [0, 0, 1],
    [0, 0, -1],
  ] as const) {
    const n = safeBlockNameAt(bot, { x: x + dx, y: y + dy, z: z + dz });
    if (n === 'lava' || n === 'flowing_lava') return true;
  }
  return false;
}

/** 判断某位置方块是否可被 `renovateZones` 安全豁免拆改（`noTouchZones`、岩浆邻格与核心方块永远优先保护）。 */
export function isExemptByRenovateZones(
  pos: BlockPos,
  blockName: string,
  opts: {
    readonly renovateZones?: readonly BlueprintNoTouchZone[];
    readonly noTouchZones?: readonly BlueprintNoTouchZone[];
    readonly bot?: McBotLike | null;
  },
): boolean {
  if (!opts.renovateZones || opts.renovateZones.length === 0) return false;
  if (findMatchingNoTouchZone(pos, opts.renovateZones) === null) return false;
  if (findMatchingNoTouchZone(pos, opts.noTouchZones) !== null) return false;
  if (isHardProtectedNeverRenovateBlock(blockName)) return false;
  if (isAdjacentToLava(opts.bot, pos)) return false;
  return true;
}

export interface BlueprintDesignBrief {
  readonly prompt: string;
  readonly terrainSummary?: string;
  readonly anchor?: BlockPos;
  readonly footprintHint?: string;
  readonly noTouchZones?: readonly BlueprintNoTouchZone[];
  readonly renovateZones?: readonly BlueprintNoTouchZone[];
  readonly revisionHistory?: readonly string[];
}

export interface BlueprintIntegritySummary {
  readonly checkedAt: string;
  readonly state: 'intact' | 'in_progress' | 'damaged' | 'demolished' | 'unloaded';
  readonly totalBlocks: number;
  readonly checkedBlocks: number;
  readonly unloadedBlocks: number;
  readonly intactCount: number;
  readonly missingCount: number;
  readonly missingAirCount: number;
  readonly wrongCount: number;
  readonly blockedAirCount: number;
  readonly playerModifiedCount?: number;
  readonly missingSupportCount?: number;
  readonly supersededCount?: number;
  readonly supersededByIds?: readonly string[];
  readonly integrityRatio: number;
  readonly enclosureStatus?: IndoorEnclosureStatus;
  readonly openGapCount?: number;
}

export interface BlueprintSpec {
  readonly id: string;
  readonly worldKey: string;
  readonly label: string;
  readonly pattern: string;
  readonly origin: BlockPos;
  readonly bounds: { readonly min: BlockPos; readonly max: BlockPos };
  readonly doorSide?: BlueprintCardinalSide;
  readonly doorPosition?: BlockPos;
  readonly doorOutside?: BlockPos;
  readonly interiorCenter?: BlockPos;
  readonly blocks: readonly BlueprintBlockSpec[];
  readonly reservedAir: readonly BlueprintAirSpec[];
  readonly status: BlueprintStatus;
  readonly everCompleted: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastIntegrity?: BlueprintIntegritySummary;
  readonly designBrief?: BlueprintDesignBrief;
  readonly architectNotes?: string;
  readonly generatorCode?: string;
  readonly asciiPreview?: string;
  readonly allowOpenWater?: boolean;
  readonly allowAnyWoodTone?: boolean;
  readonly authorEntityId?: string;
  readonly authorName?: string;
  readonly revision?: number;
}

export interface BlueprintMissingAirDetail {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly role: BlueprintBlockRole;
  readonly itemName: string;
  readonly labelCn: string;
  readonly acceptGroup: BlueprintAcceptGroup;
  readonly actual: string;
  readonly actualCn: string;
  readonly facing?: BlueprintFacing;
  readonly half?: 'top' | 'bottom';
  readonly axis?: BlockAxis;
  readonly face?: BlockAttachFace;
}

export interface BlueprintMissingSupportDetail {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly reason: 'ground_support' | 'water_basin_floor' | 'water_basin_wall';
  readonly forBlock: BlockPos;
  readonly actual: string;
  readonly actualCn: string;
}

export interface BlueprintMaterialSubstitutionSummary {
  readonly expected: string;
  readonly expectedCn: string;
  readonly actual: string;
  readonly actualCn: string;
  readonly count: number;
}

export interface BlueprintPlayerModifiedDetail {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly kind: 'replaced' | 'added_in_air' | 'removed_by_player';
  readonly role?: BlueprintBlockRole;
  readonly expected?: string;
  readonly expectedCn?: string;
  readonly actual: string;
  readonly actualCn: string;
  readonly byPlayer?: string;
}

export interface BlueprintPlayerTouchRecord {
  readonly action: 'removed' | 'replaced' | 'added';
  readonly blockName?: string | null;
  readonly byPlayer?: string;
  readonly atMs: number;
}

export interface BlueprintVerifyOwnershipOptions {
  readonly isSelfPlaced?: (pos: BlockPos, actualName?: string | null) => boolean;
  readonly isPlayerTouched?: (pos: BlockPos) => BlueprintPlayerTouchRecord | null;
  /** 同世界全部蓝图快照（用于自动计算较新非 demolished 蓝图对旧图重叠格的接管所有权）。 */
  readonly worldBlueprints?: readonly BlueprintSpec[];
}

export interface BlueprintVerifyReport {
  readonly summary: BlueprintIntegritySummary;
  readonly missing: readonly BlueprintBlockSpec[];
  readonly missingByRole: Readonly<Record<string, number>>;
  readonly missingAir: readonly BlueprintBlockSpec[];
  readonly missingAirDetails: readonly BlueprintMissingAirDetail[];
  readonly missingAirByRole: Readonly<Record<string, number>>;
  readonly wrongBlocks: readonly {
    readonly x: number;
    readonly y: number;
    readonly z: number;
    readonly role: BlueprintBlockRole;
    readonly expected: string;
    readonly expectedCn: string;
    readonly acceptGroup: BlueprintAcceptGroup;
    readonly actual: string;
    readonly actualCn: string;
    readonly clearable: boolean;
    readonly mismatchKind?: 'block' | 'orientation';
    readonly expectedOrientation?: string;
    readonly actualOrientation?: string;
  }[];
  readonly blockedAir: readonly {
    readonly x: number;
    readonly y: number;
    readonly z: number;
    readonly reason: BlueprintAirReason;
    readonly actual: string;
    readonly actualCn: string;
    readonly clearable: boolean;
  }[];
  readonly playerModified?: readonly BlueprintPlayerModifiedDetail[];
  readonly missingSupport: readonly BlueprintMissingSupportDetail[];
  readonly supersededCount?: number;
  readonly supersededByIds?: readonly string[];
  readonly unloadedCoords: readonly BlockPos[];
  readonly requiredMaterials: Readonly<Record<string, number>>;
  readonly materialShortfall: Readonly<Record<string, number>>;
  readonly materialSubstitutions?: readonly BlueprintMaterialSubstitutionSummary[];
  readonly enclosure?: IndoorStatusDiagnosis;
  readonly recommendedStatus: BlueprintStatus;
}

export type BlueprintInteriorExtraCategory = 'clutter' | 'natural' | 'furnishing';

export type BlueprintInteriorHeightLayer = 'floor_level' | 'head_level' | 'upper_level';

export interface BlueprintInteriorExtraBlock {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly blockName: string;
  readonly labelCn: string;
  readonly category: BlueprintInteriorExtraCategory;
  readonly clearable: boolean;
  readonly inReservedAir: boolean;
  readonly heightLayer: BlueprintInteriorHeightLayer;
}

export type BlueprintInteriorInspectState = 'clear' | 'cluttered' | 'unloaded' | 'not_applicable';

export interface BlueprintInteriorInspectSummary {
  readonly checkedAt: string;
  readonly state: BlueprintInteriorInspectState;
  readonly method: 'shell_flood_fill' | 'column_roof_projection' | 'none';
  readonly totalInteriorCells: number;
  readonly checkedCells: number;
  readonly unloadedCells: number;
  readonly clearCells: number;
  readonly clutterCount: number;
  readonly naturalCount: number;
  readonly obstructionCount: number;
  readonly extraFurnishingCount: number;
  readonly totalExtraCount: number;
  readonly interiorBounds?: { readonly min: BlockPos; readonly max: BlockPos };
}

export interface BlueprintInteriorInspectReport {
  readonly checkScope: 'enclosed_interior_clearance';
  readonly hasInterior: boolean;
  readonly reason?: 'no_enclosed_interior' | 'volume_too_large' | 'bot_unavailable';
  readonly summary: BlueprintInteriorInspectSummary;
  readonly clutterBlocks: readonly BlueprintInteriorExtraBlock[];
  readonly extraFurnishings: readonly BlueprintInteriorExtraBlock[];
  readonly clutterByBlock: Readonly<
    Record<string, { readonly count: number; readonly labelCn: string; readonly category: 'clutter' | 'natural' }>
  >;
  readonly extraFurnishingsByBlock: Readonly<Record<string, { readonly count: number; readonly labelCn: string }>>;
  readonly unloadedCoords: readonly BlockPos[];
  readonly summaryCn: string;
}

export type BlueprintStructureKind = 'building' | 'pavilion' | 'bridge' | 'organic' | 'utility';

export interface ValidateBlueprintDraftInput {
  readonly id: string;
  readonly worldKey: string;
  readonly label?: string;
  /** 结构类型：非房屋类型（organic/bridge/utility）将屋顶楼梯朝向与并排检查降级为 warning，避免误杀沉船/雕塑/拱桥等。 */
  readonly structureKind?: BlueprintStructureKind;
  readonly origin?: unknown;
  readonly blocks: readonly unknown[];
  readonly reservedAir?: readonly unknown[];
  readonly strictMaterials?: boolean;
  /** 可选单张蓝图方块上限（省略或 `<= 0` 表示不限制，绝不静默截断）。 */
  readonly maxBlocks?: number;
  readonly allowOpenWater?: boolean;
  readonly allowAnyWoodTone?: boolean;
  readonly bot?: McBotLike | null;
  readonly inventoryCounts?: ReadonlyMap<string, number>;
  readonly isProtectedBlock?: (pos: BlockPos, actualName: string) => boolean;
  readonly noTouchZones?: readonly BlueprintNoTouchZone[];
  readonly renovateZones?: readonly BlueprintNoTouchZone[];
  readonly designBrief?: BlueprintDesignBrief;
  readonly architectNotes?: string;
  readonly generatorCode?: string;
  readonly nowIso?: string;
}

export type ValidateBlueprintDraftResult =
  | {
      readonly ok: true;
      readonly spec: BlueprintSpec;
      readonly warnings: readonly string[];
      readonly requiredMaterials: Readonly<Record<string, number>>;
      readonly materialShortfall: Readonly<Record<string, number>>;
      readonly asciiPreview: string;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly errors: readonly string[];
      readonly warnings: readonly string[];
      readonly asciiPreview: string;
    };

export interface BlueprintSummaryItem {
  readonly id: string;
  readonly label: string;
  readonly pattern: string;
  readonly worldKey: string;
  readonly origin: BlockPos;
  readonly bounds: { readonly min: BlockPos; readonly max: BlockPos };
  readonly status: BlueprintStatus;
  readonly totalBlocks: number;
  readonly updatedAt: string;
  readonly lastIntegrity?: BlueprintIntegritySummary;
  readonly hasDesignBrief?: boolean;
  readonly hasGeneratorCode?: boolean;
  readonly authorEntityId?: string;
  readonly authorName?: string;
  readonly revision?: number;
}

export interface BlueprintStoreSnapshot {
  readonly worldKey?: string;
  readonly blueprints: readonly BlueprintSummaryItem[];
}

interface StoredBlueprintDocument {
  version: number;
  worlds: Record<string, Record<string, BlueprintSpec>>;
  migratedEntities?: string[];
}

export interface BlueprintStoreOptions {
  readonly dataDir?: string | null;
  /**
   * 是否启用「同世界共享蓝图库」：
   * - `false`（默认，保持单实体隔离以兼容既有独立单测）：读写 `<dataDir>/entities/<entityId>/mc-blueprints.json`；
   * - `true`（`McGameAdapter` 生产默认）：同一 `worldKey` 下所有伙伴共享 `<dataDir>/mc-world-blueprints.json` 单一份真相，
   *   并自动一次性无损迁入历史 `<dataDir>/entities/<entityId>/mc-blueprints.json`。
   */
  readonly sharedByWorld?: boolean;
}

const ALIAS_MAP: Readonly<Record<string, string>> = {
  '白桦木板': 'birch_planks',
  '橡木木板': 'oak_planks',
  '云杉木板': 'spruce_planks',
  '金合欢木板': 'acacia_planks',
  '深色橡木木板': 'dark_oak_planks',
  '从林木板': 'jungle_planks',
  '丛林木板': 'jungle_planks',
  '圆石': 'cobblestone',
  '石头': 'cobblestone',
  '石砖': 'stone_bricks',
  '泥土': 'dirt',
  '火把': 'torch',
  '白桦门': 'birch_door',
  '橡木门': 'oak_door',
  '云杉门': 'spruce_door',
  '金合欢门': 'acacia_door',
  '工作台': 'crafting_table',
  '熔炉': 'furnace',
  '箱子': 'chest',
  '木桶': 'barrel',
  '床': 'white_bed',
  '白色床': 'white_bed',
  '耕地': 'farmland',
  '水': 'water',
  '水源': 'water',
  '水桶': 'water_bucket',
  '栅栏': 'oak_fence',
  '木栅栏': 'oak_fence',
  '栅栏门': 'oak_fence_gate',
  '玻璃': 'glass',
  '玻璃板': 'glass_pane',
};

const STONE_LIKE_BLOCKS = new Set([
  'cobblestone',
  'cobbled_deepslate',
  'stone_bricks',
  'stone',
  'andesite',
  'diorite',
  'granite',
  'tuff',
  'deepslate',
  'sandstone',
  'red_sandstone',
  'blackstone',
  'netherrack',
  'smooth_stone',
  'mossy_cobblestone',
  'mossy_stone_bricks',
  'cracked_stone_bricks',
  'chiseled_stone_bricks',
]);

const NON_SOLID_OR_LIQUID = new Set([
  'air',
  'cave_air',
  'void_air',
  'water',
  'flowing_water',
  'lava',
  'flowing_lava',
  'fire',
  'soul_fire',
  'bubble_column',
]);

const UNPLACEABLE_OR_FORBIDDEN_ITEMS = new Set([
  'air',
  'cave_air',
  'void_air',
  'bedrock',
  'barrier',
  'light',
  'command_block',
  'chain_command_block',
  'repeating_command_block',
  'structure_block',
  'structure_void',
  'jigsaw',
  'end_portal_frame',
  'end_portal',
  'end_gateway',
  'nether_portal',
  'spawner',
  'flowing_lava',
  'flowing_water',
]);

const CLEARABLE_FOLIAGE = new Set([
  'short_grass',
  'tall_grass',
  'grass',
  'fern',
  'large_fern',
  'dead_bush',
  'snow',
  'dandelion',
  'poppy',
  'azure_bluet',
  'oxeye_daisy',
  'cornflower',
  'lily_of_the_valley',
  'pink_petals',
  'vine',
  'sugar_cane',
  'bush',
  'firefly_bush',
  'leaf_litter',
  'wildflowers',
  'short_dry_grass',
  'tall_dry_grass',
  'moss_carpet',
  'sweet_berry_bush',
  'cobweb',
  'glow_lichen',
  'hanging_roots',
  'bamboo_sapling',
  'red_mushroom',
  'brown_mushroom',
  'sunflower',
  'lilac',
  'rose_bush',
  'peony',
  'pitcher_plant',
  'torchflower',
  'cactus_flower',
  'seagrass',
  'tall_seagrass',
  'lily_pad',
]);

const DIR_VECS: Readonly<Record<BlueprintDirection, readonly [number, number]>> = {
  north: [0, -1],
  south: [0, 1],
  east: [1, 0],
  west: [-1, 0],
};

const ROLE_PRIORITY: Readonly<Record<BlueprintBlockRole, number>> = {
  foundation: 1,
  floor: 2,
  water: 3,
  farmland: 4,
  wall: 5,
  fence: 5,
  window: 6,
  roof: 7,
  furnishing: 8,
  torch: 9,
  door: 10,
  fence_gate: 10,
};

const STRUCTURAL_ROLES = new Set<BlueprintBlockRole>([
  'foundation',
  'floor',
  'water',
  'farmland',
  'wall',
  'fence',
  'roof',
  'door',
  'fence_gate',
]);

const TILLABLE_SOIL_BLOCKS = new Set([
  'dirt',
  'grass_block',
  'dirt_path',
  'coarse_dirt',
  'rooted_dirt',
]);

const CROP_BLOCKS = new Set([
  'wheat',
  'carrots',
  'potatoes',
  'beetroots',
  'melon_stem',
  'pumpkin_stem',
  'attached_melon_stem',
  'attached_pumpkin_stem',
  'torchflower_crop',
  'pitcher_crop',
]);

const VALID_ROLES = new Set<BlueprintBlockRole>([
  'foundation',
  'floor',
  'water',
  'farmland',
  'wall',
  'fence',
  'roof',
  'window',
  'torch',
  'furnishing',
  'door',
  'fence_gate',
]);

const VALID_AIR_REASONS = new Set<BlueprintAirReason>([
  'doorway',
  'door_approach',
  'interior',
  'farmland_above',
  'terrain_clear',
]);

const NON_CLEARABLE_BLUEPRINT_BLOCKS = new Set([
  'bedrock',
  'end_portal_frame',
  'end_portal',
  'end_gateway',
  'nether_portal',
  'command_block',
  'chain_command_block',
  'repeating_command_block',
  'structure_block',
  'structure_void',
  'jigsaw',
  'barrier',
  'light',
  'obsidian',
  'crying_obsidian',
  'respawn_anchor',
  'lodestone',
  'chest',
  'trapped_chest',
  'barrel',
  'ender_chest',
  'spawner',
  'enchanting_table',
  'anvil',
  'chipped_anvil',
  'damaged_anvil',
  'beacon',
]);

export function isBlueprintClearableWrongBlock(blockName: string): boolean {
  const n = normalizeMcBlockName(blockName);
  if (!n) return false;
  if (NON_CLEARABLE_BLUEPRINT_BLOCKS.has(n) || n.endsWith('_shulker_box')) return false;
  return true;
}

function isWaterBlock(name: string): boolean {
  return name === 'water' || name === 'flowing_water';
}

function isFenceBlock(name: string): boolean {
  return name === 'fence' || (name.endsWith('_fence') && !name.endsWith('_fence_gate'));
}

function isFenceGateBlock(name: string): boolean {
  return name === 'fence_gate' || name.endsWith('_fence_gate');
}

function isTillableSoilBlock(name: string): boolean {
  return TILLABLE_SOIL_BLOCKS.has(name);
}

function isCropBlock(name: string): boolean {
  return CROP_BLOCKS.has(name);
}

function isHoeItem(name: string): boolean {
  return name.endsWith('_hoe');
}

function isClearableFoliageName(name: string): boolean {
  return Boolean(name) && (CLEARABLE_FOLIAGE.has(name) || name.endsWith('_leaves') || name.endsWith('_sapling'));
}

function isPureAirBlockName(name: string): boolean {
  return name === '' || name === 'air' || name === 'cave_air' || name === 'void_air';
}

function labelBlockCn(rawName: string): string {
  const n = normalizeMcBlockName(rawName);
  if (isPureAirBlockName(n)) return '空气';
  return formatBlockReadableCn(n);
}

function isNonSolidOrFoliage(name: string): boolean {
  return NON_SOLID_OR_LIQUID.has(name) || isClearableFoliageName(name);
}

function cleanItemName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const t = raw.trim();
  if (!t) return '';
  const alias = ALIAS_MAP[t];
  if (alias !== undefined) return alias;
  return normalizeMcBlockName(t);
}

function parseDirection(raw: unknown): BlueprintFacing | undefined {
  if (typeof raw !== 'string') return undefined;
  const n = raw.trim().toLowerCase();
  if (n === 'north' || n === 'n' || n === '北') return 'north';
  if (n === 'south' || n === 's' || n === '南') return 'south';
  if (n === 'east' || n === 'e' || n === '东') return 'east';
  if (n === 'west' || n === 'w' || n === '西') return 'west';
  if (n === 'up' || n === '上') return 'up';
  if (n === 'down' || n === '下') return 'down';
  return undefined;
}

function parseAxis(raw: unknown): BlockAxis | undefined {
  if (typeof raw !== 'string') return undefined;
  const n = raw.trim().toLowerCase();
  if (n === 'x' || n === 'y' || n === 'z') return n;
  return undefined;
}

function parseFace(raw: unknown): BlockAttachFace | undefined {
  if (typeof raw !== 'string') return undefined;
  const n = raw.trim().toLowerCase();
  if (n === 'floor' || n === 'wall' || n === 'ceiling') return n;
  return undefined;
}

function parseHalf(raw: unknown): 'top' | 'bottom' | undefined {
  if (typeof raw !== 'string') return undefined;
  const n = raw.trim().toLowerCase();
  if (n === 'top' || n === 'upper') return 'top';
  if (n === 'bottom' || n === 'lower') return 'bottom';
  return undefined;
}

function parseBlockCoord(raw: unknown): BlockPos | null {
  if (Array.isArray(raw) && raw.length >= 3) {
    const x = Number(raw[0]);
    const y = Number(raw[1]);
    const z = Number(raw[2]);
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
      return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
    }
    return null;
  }
  if (raw !== null && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    const src =
      obj['position'] && typeof obj['position'] === 'object'
        ? (obj['position'] as Record<string, unknown>)
        : obj;
    if (Array.isArray(src)) return parseBlockCoord(src);
    const x = Number(src['x']);
    const y = Number(src['y']);
    const z = Number(src['z']);
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
      return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
    }
  }
  return null;
}

function posKey(pos: { readonly x: number; readonly y: number; readonly z: number }): string {
  return `${pos.x},${pos.y},${pos.z}`;
}

function isBedBlock(name: string): boolean {
  return name === 'bed' || name.endsWith('_bed');
}

function isTorchBlock(name: string): boolean {
  return name === 'torch' || name === 'wall_torch' || name === 'soul_torch' || name === 'soul_wall_torch';
}

function isGlassLike(name: string): boolean {
  return name === 'glass' || name === 'tinted_glass' || name.endsWith('_stained_glass') || name.endsWith('_glass_pane') || name === 'glass_pane';
}

const WOOD_SPECIES = new Set([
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
  'bamboo_mosaic',
  'crimson',
  'warped',
]);

type WoodToneFamily = 'dark' | 'warm' | 'light' | 'red' | 'cyan';

const WOOD_TONE_BY_SPECIES: Readonly<Record<string, WoodToneFamily>> = {
  dark_oak: 'dark',
  spruce: 'dark',
  oak: 'warm',
  jungle: 'warm',
  acacia: 'warm',
  birch: 'light',
  pale_oak: 'light',
  bamboo: 'light',
  bamboo_mosaic: 'light',
  mangrove: 'red',
  cherry: 'red',
  crimson: 'red',
  warped: 'cyan',
};

function extractWoodSpecies(rawName: string): string | null {
  let base = normalizeMcBlockName(rawName);
  if (base === '') return null;
  if (base.startsWith('stripped_')) base = base.slice('stripped_'.length);
  for (const suffix of ['_planks', '_stairs', '_slab', '_log', '_wood', '_stem', '_hyphae', '_block'] as const) {
    if (base.endsWith(suffix)) {
      const sp = base.slice(0, -suffix.length);
      if (WOOD_SPECIES.has(sp)) return sp;
    }
  }
  return null;
}

function extractStoneFamily(rawName: string): string {
  const n = normalizeMcBlockName(rawName);
  if (n === '') return '';
  if (n.includes('deepslate')) return 'deepslate';
  if (n.includes('blackstone')) return 'blackstone';
  if (n.includes('red_sandstone')) return 'red_sandstone';
  if (n.includes('sandstone')) return 'sandstone';
  if (n.includes('nether_brick')) return 'nether_brick';
  if (n.includes('mud_brick')) return 'mud_brick';
  if (n.includes('prismarine')) return 'prismarine';
  if (n.includes('quartz')) return 'quartz';
  if (n.includes('copper')) return 'copper';
  if (n.includes('purpur')) return 'purpur';
  if (n.includes('tuff')) return 'tuff';
  if (n === 'netherrack') return 'netherrack';
  if (n === 'bricks' || n === 'brick_stairs' || n === 'brick_slab' || n === 'brick_wall') return 'brick';
  if (n.includes('granite')) return 'granite';
  if (n.includes('diorite')) return 'diorite';
  if (n.includes('andesite')) return 'andesite';
  if (
    n === 'cobblestone' ||
    n === 'cobblestone_stairs' ||
    n === 'cobblestone_slab' ||
    n === 'stone' ||
    n === 'stone_stairs' ||
    n === 'stone_slab' ||
    n === 'stone_bricks' ||
    n === 'stone_brick_stairs' ||
    n === 'stone_brick_slab' ||
    n === 'smooth_stone' ||
    n === 'smooth_stone_slab' ||
    n === 'mossy_cobblestone' ||
    n === 'mossy_cobblestone_stairs' ||
    n === 'mossy_cobblestone_slab' ||
    n === 'mossy_stone_bricks' ||
    n === 'mossy_stone_brick_stairs' ||
    n === 'mossy_stone_brick_slab' ||
    n === 'cracked_stone_bricks' ||
    n === 'chiseled_stone_bricks'
  ) {
    return 'cobble_stone';
  }
  return n;
}

function sameStoneFamily(actualRaw: string, expectedRaw: string): boolean {
  const actual = normalizeMcBlockName(actualRaw);
  const expected = normalizeMcBlockName(expectedRaw);
  if (actual === expected) return true;
  if (actual === '' || expected === '') return false;
  return extractStoneFamily(actual) === extractStoneFamily(expected);
}

function glassVariantKey(rawName: string): string {
  const n = normalizeMcBlockName(rawName);
  if (n === 'glass' || n === 'glass_pane') return 'plain';
  if (n === 'tinted_glass') return 'tinted';
  if (n.endsWith('_stained_glass_pane')) {
    return `stained:${n.slice(0, -'_stained_glass_pane'.length)}`;
  }
  if (n.endsWith('_stained_glass')) {
    return `stained:${n.slice(0, -'_stained_glass'.length)}`;
  }
  return n;
}

function sameGlassVariant(actualRaw: string, expectedRaw: string): boolean {
  const actual = normalizeMcBlockName(actualRaw);
  const expected = normalizeMcBlockName(expectedRaw);
  if (actual === expected) return true;
  if (actual === '' || expected === '') return false;
  return glassVariantKey(actual) === glassVariantKey(expected);
}

function sameWoodTone(actualRaw: string, expectedRaw: string): boolean {
  const actual = normalizeMcBlockName(actualRaw);
  const expected = normalizeMcBlockName(expectedRaw);
  if (actual === expected) return true;
  const aSp = extractWoodSpecies(actual);
  const eSp = extractWoodSpecies(expected);
  if (aSp === null || eSp === null) return false;
  const aTone = WOOD_TONE_BY_SPECIES[aSp];
  const eTone = WOOD_TONE_BY_SPECIES[eSp];
  return aTone !== undefined && aTone === eTone;
}

const UTILITY_EXACT_BLOCKS = new Set([
  'crafting_table',
  'furnace',
  'blast_furnace',
  'smoker',
  'chest',
  'trapped_chest',
  'barrel',
  'anvil',
  'enchanting_table',
  'brewing_stand',
  'lectern',
  'loom',
  'smithing_table',
  'stonecutter',
  'grindstone',
  'cartography_table',
  'composter',
  'cauldron',
  'bell',
]);

const DIRT_SUBSTITUTION_BLOCKS = new Set([
  'dirt',
  'grass_block',
  'dirt_path',
  'coarse_dirt',
  'rooted_dirt',
  'podzol',
  'mycelium',
]);

function isWoodStairs(name: string): boolean {
  if (!name.endsWith('_stairs')) return false;
  return WOOD_SPECIES.has(name.slice(0, -'_stairs'.length));
}

function isStoneStairs(name: string): boolean {
  return name.endsWith('_stairs') && !isWoodStairs(name);
}

function isWoodSlab(name: string): boolean {
  if (!name.endsWith('_slab')) return false;
  return WOOD_SPECIES.has(name.slice(0, -'_slab'.length));
}

function isStoneSlab(name: string): boolean {
  return name.endsWith('_slab') && !isWoodSlab(name);
}

function isLogBlock(name: string): boolean {
  return (
    name.endsWith('_log') ||
    name.endsWith('_wood') ||
    name.endsWith('_stem') ||
    name.endsWith('_hyphae') ||
    name === 'bamboo_block' ||
    name === 'stripped_bamboo_block'
  );
}

function isDirtSubstitutionBlock(name: string): boolean {
  return DIRT_SUBSTITUTION_BLOCKS.has(name);
}

function isSlabOrStairsOrNonFullWall(name: string): boolean {
  return (
    name.endsWith('_slab') ||
    name.endsWith('_stairs') ||
    isGlassLike(name) ||
    isFenceBlock(name) ||
    isFenceGateBlock(name) ||
    isDoorBlockName(name) ||
    isBedBlock(name) ||
    isTorchBlock(name) ||
    name.endsWith('_trapdoor')
  );
}

function inferAcceptGroup(itemName: string, role: BlueprintBlockRole, strictMaterials: boolean): BlueprintAcceptGroup {
  if (role === 'water' || isWaterBlock(itemName)) return 'water';
  if (role === 'farmland' || itemName === 'farmland') return 'farmland';
  if (strictMaterials) return 'exact';
  if (role === 'fence_gate' || isFenceGateBlock(itemName)) return 'fence_gate';
  if (role === 'fence' || isFenceBlock(itemName)) return 'fence';
  if (role === 'door' || isDoorBlockName(itemName)) return 'door';
  if (itemName === 'lantern' || itemName === 'soul_lantern') return 'exact';
  if (role === 'torch' || isTorchBlock(itemName)) return 'torch';
  if (isBedBlock(itemName)) return 'bed';
  // 功能方块必须先于 foundation/floor/wall/roof 判定，确保不被宽泛分组吞并
  if (UTILITY_EXACT_BLOCKS.has(itemName)) return 'exact';
  if (isGlassLike(itemName)) return 'glass';
  if (itemName.endsWith('_stairs')) return isWoodStairs(itemName) ? 'wood_stairs' : 'stone_stairs';
  if (itemName.endsWith('_slab')) return isWoodSlab(itemName) ? 'wood_slab' : 'stone_slab';
  if (isLogBlock(itemName)) return 'log';
  if (itemName.endsWith('_planks')) return 'planks';
  if (STONE_LIKE_BLOCKS.has(itemName)) return 'stone_like';
  if ((role === 'foundation' || role === 'floor') && isDirtSubstitutionBlock(itemName)) {
    return 'any_solid';
  }
  return 'exact';
}

/**
 * 动态解析蓝图格生效的材料匹配分组：对历史落盘蓝图中标着 `acceptGroup: 'any_solid'`
 * 的楼梯、台阶、原木、玻璃、功能方块及墙体/屋顶收紧为准确分组。
 */
export function resolveEffectiveAcceptGroup(spec: BlueprintBlockSpec): BlueprintAcceptGroup {
  const expected = normalizeMcBlockName(spec.itemName);
  if (!spec.acceptGroup) {
    return inferAcceptGroup(expected, spec.role, false);
  }
  if (spec.acceptGroup === 'any_solid') {
    const tightened = inferAcceptGroup(expected, spec.role, false);
    if (tightened !== 'any_solid') {
      return tightened;
    }
  }
  return spec.acceptGroup;
}

function safeBlockAt(bot: McBotLike, pos: BlockPos): McBlockView | null {
  try {
    const blk: McBlockView | null = bot.blockAt(toVec3(bot, pos));
    return blk ?? null;
  } catch {
    return null;
  }
}

function safeBlockNameAt(bot: McBotLike, pos: BlockPos): string | null {
  const blk = safeBlockAt(bot, pos);
  if (blk === null) return null;
  return normalizeMcBlockName(blk.name);
}

export interface BlueprintMaterialMatchOptions {
  readonly allowAnyWoodTone?: boolean;
}

export function matchesBlueprintBlock(
  actualRaw: string,
  spec: BlueprintBlockSpec,
  options?: BlueprintMaterialMatchOptions,
): boolean {
  const actual = normalizeMcBlockName(actualRaw);
  const expected = normalizeMcBlockName(spec.itemName);
  const group = resolveEffectiveAcceptGroup(spec);
  const allowAnyWoodTone = options?.allowAnyWoodTone === true;

  if (group === 'water') return actual === 'water';
  if (group === 'farmland') return actual === 'farmland';
  if (isNonSolidOrFoliage(actual)) return false;

  switch (group) {
    case 'exact':
      return (
        actual === expected ||
        (expected === 'torch' && actual === 'wall_torch') ||
        (expected === 'soul_torch' && actual === 'soul_wall_torch')
      );
    case 'door':
      return isDoorBlockName(actual);
    case 'fence_gate':
      return isFenceGateBlock(actual);
    case 'fence':
      return isFenceBlock(actual);
    case 'bed':
      return isBedBlock(actual);
    case 'torch':
      return isTorchBlock(actual);
    case 'planks':
      return (
        actual === expected ||
        (actual.endsWith('_planks') && (allowAnyWoodTone || sameWoodTone(actual, expected)))
      );
    case 'stone_like':
      return actual === expected || (STONE_LIKE_BLOCKS.has(actual) && sameStoneFamily(actual, expected));
    case 'wood_stairs':
      return (
        actual === expected ||
        (isWoodStairs(actual) && (allowAnyWoodTone || sameWoodTone(actual, expected)))
      );
    case 'stone_stairs':
      return actual === expected || (isStoneStairs(actual) && sameStoneFamily(actual, expected));
    case 'wood_slab':
      return (
        actual === expected ||
        (isWoodSlab(actual) && (allowAnyWoodTone || sameWoodTone(actual, expected)))
      );
    case 'stone_slab':
      return actual === expected || (isStoneSlab(actual) && sameStoneFamily(actual, expected));
    case 'log':
      return (
        actual === expected ||
        (isLogBlock(actual) && (allowAnyWoodTone || sameWoodTone(actual, expected)))
      );
    case 'glass':
      return actual === expected || (isGlassLike(actual) && sameGlassVariant(actual, expected));
    case 'any_solid':
      if (
        isDoorBlockName(actual) ||
        isBedBlock(actual) ||
        isTorchBlock(actual) ||
        isNonSolidOrFoliage(actual) ||
        UTILITY_EXACT_BLOCKS.has(actual)
      ) {
        return false;
      }
      if (
        isDirtSubstitutionBlock(actual) &&
        spec.role !== 'foundation' &&
        !isDirtSubstitutionBlock(expected)
      ) {
        return false;
      }
      return true;
    default:
      return actual === expected;
  }
}

function computeMaterialSummary(
  blocks: readonly BlueprintBlockSpec[],
  counts?: ReadonlyMap<string, number>,
  bot?: McBotLike | null,
  options?: BlueprintMaterialMatchOptions,
): {
  readonly requiredMaterials: Readonly<Record<string, number>>;
  readonly materialShortfall: Readonly<Record<string, number>>;
} {
  const allowAnyWoodTone = options?.allowAnyWoodTone === true;
  const avail = new Map<string, number>();
  if (counts) {
    for (const [k, v] of counts.entries()) {
      const ck = cleanItemName(k);
      if (ck && Number.isFinite(v) && v > 0) {
        avail.set(ck, (avail.get(ck) ?? 0) + Math.floor(v));
      }
    }
  }

  const consumeExact = (name: string): boolean => {
    const cur = avail.get(name) ?? 0;
    if (cur <= 0) return false;
    avail.set(name, cur - 1);
    return true;
  };

  const consumePredicate = (pred: (name: string) => boolean): boolean => {
    for (const [k, v] of avail.entries()) {
      if (v > 0 && pred(k)) {
        avail.set(k, v - 1);
        return true;
      }
    }
    return false;
  };

  const req: Record<string, number> = {};
  const shortfall: Record<string, number> = {};
  let needsHoe = false;
  let waterBucketNeeded = false;
  const hasBot = Boolean(bot && typeof bot.blockAt === 'function');

  for (const b of blocks) {
    if (b.role === 'farmland') {
      const actual = hasBot ? safeBlockNameAt(bot!, b) : null;
      if (actual === 'farmland') continue;
      needsHoe = true;
      if (actual !== null && !isTillableSoilBlock(actual)) {
        req['dirt'] = (req['dirt'] ?? 0) + 1;
        if (!consumeExact('dirt')) {
          shortfall['dirt'] = (shortfall['dirt'] ?? 0) + 1;
        }
      }
      continue;
    }

    if (b.role === 'water') {
      const rawBlk = hasBot ? safeBlockAt(bot!, b) : null;
      if (isWaterSourceBlock(rawBlk)) continue;
      waterBucketNeeded = true;
      continue;
    }

    const item = cleanItemName(b.itemName) || 'cobblestone';
    req[item] = (req[item] ?? 0) + 1;
    const grp = resolveEffectiveAcceptGroup(b);
    if (consumeExact(item)) continue;

    let satisfied = false;
    if (grp === 'door') {
      satisfied = consumePredicate((n) => isDoorBlockName(n));
    } else if (grp === 'fence_gate') {
      satisfied = consumePredicate((n) => isFenceGateBlock(n));
    } else if (grp === 'fence') {
      satisfied = consumePredicate((n) => isFenceBlock(n));
    } else if (grp === 'bed') {
      satisfied = consumePredicate((n) => isBedBlock(n));
    } else if (grp === 'torch') {
      satisfied = consumePredicate((n) => isTorchBlock(n));
    } else if (grp === 'planks') {
      satisfied = consumePredicate(
        (n) => n.endsWith('_planks') && (allowAnyWoodTone || sameWoodTone(n, item)),
      );
    } else if (grp === 'stone_like') {
      satisfied = consumePredicate((n) => STONE_LIKE_BLOCKS.has(n) && sameStoneFamily(n, item));
    } else if (grp === 'wood_stairs') {
      satisfied = consumePredicate(
        (n) => isWoodStairs(n) && (allowAnyWoodTone || sameWoodTone(n, item)),
      );
    } else if (grp === 'stone_stairs') {
      satisfied = consumePredicate((n) => isStoneStairs(n) && sameStoneFamily(n, item));
    } else if (grp === 'wood_slab') {
      satisfied = consumePredicate(
        (n) => isWoodSlab(n) && (allowAnyWoodTone || sameWoodTone(n, item)),
      );
    } else if (grp === 'stone_slab') {
      satisfied = consumePredicate((n) => isStoneSlab(n) && sameStoneFamily(n, item));
    } else if (grp === 'log') {
      satisfied = consumePredicate(
        (n) => isLogBlock(n) && (allowAnyWoodTone || sameWoodTone(n, item)),
      );
    } else if (grp === 'glass') {
      satisfied = consumePredicate((n) => isGlassLike(n) && sameGlassVariant(n, item));
    } else if (grp === 'any_solid') {
      const allowDirt = b.role === 'foundation' || isDirtSubstitutionBlock(item);
      satisfied = consumePredicate(
        (n) =>
          n.endsWith('_planks') ||
          STONE_LIKE_BLOCKS.has(n) ||
          isLogBlock(n) ||
          (allowDirt && isDirtSubstitutionBlock(n)),
      );
    }

    if (!satisfied) {
      shortfall[item] = (shortfall[item] ?? 0) + 1;
    }
  }

  if (needsHoe) {
    let foundHoe = '';
    for (const [k, v] of avail.entries()) {
      if (v > 0 && isHoeItem(k)) {
        foundHoe = k;
        break;
      }
    }
    if (foundHoe !== '') {
      req[foundHoe] = 1;
    } else {
      req['wooden_hoe'] = 1;
      shortfall['wooden_hoe'] = 1;
    }
  }

  if (waterBucketNeeded) {
    req['water_bucket'] = 1;
    if ((avail.get('water_bucket') ?? 0) <= 0) {
      shortfall['water_bucket'] = 1;
    }
  }

  return { requiredMaterials: req, materialShortfall: shortfall };
}

function computeBounds(
  blocks: readonly { readonly x: number; readonly y: number; readonly z: number }[],
  fallback: BlockPos,
): { readonly min: BlockPos; readonly max: BlockPos } {
  if (blocks.length === 0) {
    return { min: fallback, max: fallback };
  }
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (const b of blocks) {
    if (b.x < minX) minX = b.x;
    if (b.y < minY) minY = b.y;
    if (b.z < minZ) minZ = b.z;
    if (b.x > maxX) maxX = b.x;
    if (b.y > maxY) maxY = b.y;
    if (b.z > maxZ) maxZ = b.z;
  }
  return {
    min: { x: minX, y: minY, z: minZ },
    max: { x: maxX, y: maxY, z: maxZ },
  };
}

function dedupBlocks(rawBlocks: readonly BlueprintBlockSpec[]): BlueprintBlockSpec[] {
  const bestByKey = new Map<string, { readonly index: number; readonly spec: BlueprintBlockSpec }>();
  const ordered: BlueprintBlockSpec[] = [];
  for (let i = 0; i < rawBlocks.length; i++) {
    const b = rawBlocks[i]!;
    const key = posKey(b);
    const prev = bestByKey.get(key);
    if (!prev) {
      bestByKey.set(key, { index: ordered.length, spec: b });
      ordered.push(b);
    } else if (ROLE_PRIORITY[b.role] >= ROLE_PRIORITY[prev.spec.role]) {
      bestByKey.set(key, { index: prev.index, spec: b });
      ordered[prev.index] = b;
    }
  }
  return ordered;
}

const AIR_REASON_PRIORITY: Readonly<Record<BlueprintAirReason, number>> = {
  doorway: 5,
  farmland_above: 4,
  door_approach: 3,
  interior: 2,
  terrain_clear: 1,
};

function dedupAir(rawAir: readonly BlueprintAirSpec[]): BlueprintAirSpec[] {
  const bestByKey = new Map<string, { readonly index: number; readonly spec: BlueprintAirSpec }>();
  const out: BlueprintAirSpec[] = [];
  for (const a of rawAir) {
    const k = posKey(a);
    const prev = bestByKey.get(k);
    if (!prev) {
      bestByKey.set(k, { index: out.length, spec: a });
      out.push(a);
    } else if (AIR_REASON_PRIORITY[a.reason] > AIR_REASON_PRIORITY[prev.spec.reason]) {
      bestByKey.set(k, { index: prev.index, spec: a });
      out[prev.index] = a;
    }
  }
  return out;
}

function glyphForSpec(b: BlueprintBlockSpec): string {
  const n = normalizeMcBlockName(b.itemName);
  if (b.role === 'water') return '~';
  if (b.role === 'farmland') return '%';
  if (b.role === 'door') return 'D';
  if (b.role === 'fence_gate') return '+';
  if (b.role === 'fence') return 'f';
  if (b.role === 'torch' || isTorchBlock(n)) return 'T';
  if (b.role === 'window' || isGlassLike(n)) return 'G';
  if (n === 'crafting_table') return 'C';
  if (n === 'furnace' || n === 'blast_furnace' || n === 'smoker') return 'F';
  if (n === 'chest' || n === 'barrel' || n === 'trapped_chest') return 'X';
  if (isBedBlock(n)) return 'B';
  if (b.role === 'roof') {
    if (n.endsWith('_stairs')) return '^';
    if (n.endsWith('_slab')) return '-';
    return 'R';
  }
  if (n.endsWith('_log') || n.endsWith('_wood')) return '|';
  if (STONE_LIKE_BLOCKS.has(n)) return '#';
  if (n.endsWith('_planks') || n.endsWith('_slab') || n.endsWith('_stairs')) return '=';
  return 'o';
}

/** 将蓝图按 Y 分层渲染为简洁可读的 ASCII 俯视切片（供建筑小脑自查对称/窗位/门廊及留档）。 */
export function renderBlueprintAsciiPreview(
  blocks: readonly BlueprintBlockSpec[],
  reservedAir: readonly BlueprintAirSpec[] = [],
): string {
  if (blocks.length === 0) return '(空蓝图)';
  const bounds = computeBounds(
    [...blocks, ...reservedAir],
    { x: blocks[0]!.x, y: blocks[0]!.y, z: blocks[0]!.z },
  );
  const w = bounds.max.x - bounds.min.x + 1;
  const d = bounds.max.z - bounds.min.z + 1;
  const truncatedXZ = w > 24 || d > 24;
  const viewMinX = bounds.min.x;
  const viewMaxX = truncatedXZ ? Math.min(bounds.max.x, viewMinX + 23) : bounds.max.x;
  const viewMinZ = bounds.min.z;
  const viewMaxZ = truncatedXZ ? Math.min(bounds.max.z, viewMinZ + 23) : bounds.max.z;

  const byY = new Map<number, Map<string, string>>();
  const ensureLayer = (y: number): Map<string, string> => {
    let m = byY.get(y);
    if (!m) {
      m = new Map<string, string>();
      byY.set(y, m);
    }
    return m;
  };

  for (const a of reservedAir) {
    if (a.reason === 'terrain_clear') {
      ensureLayer(a.y).set(`${a.x},${a.z}`, '*');
    }
  }
  for (const b of blocks) {
    ensureLayer(b.y).set(`${b.x},${b.z}`, glyphForSpec(b));
  }

  const ys = [...byY.keys()].sort((a, b) => a - b);
  const lines: string[] = [
    `图例: .空气 #石砖圆石 =木板 |原木柱 G窗玻璃 D门 f栅栏 +栅栏门 ^楼梯屋顶 -半砖 R实心顶 T火把 C台 F炉 X箱 B床 ~水 %耕地 *削坡清地`,
    `范围: X=[${bounds.min.x}..${bounds.max.x}] Y=[${bounds.min.y}..${bounds.max.y}] Z=[${bounds.min.z}..${bounds.max.z}]${truncatedXZ ? ' (宽>24已截断前24格)' : ''}`,
  ];
  for (const y of ys) {
    const grid = byY.get(y)!;
    lines.push(`Y=${y} (北z=${viewMinZ} -> 南z=${viewMaxZ}, 西x=${viewMinX} -> 东x=${viewMaxX}):`);
    for (let z = viewMinZ; z <= viewMaxZ; z++) {
      let row = '';
      for (let x = viewMinX; x <= viewMaxX; x++) {
        row += grid.get(`${x},${z}`) ?? '.';
      }
      lines.push(`  z=${String(z).padStart(4, ' ')} | ${row}`);
    }
  }
  return lines.join('\n');
}

const CARDINAL_NEIGHBORS: readonly (readonly [number, number, number])[] = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
];

const HORIZ_NEIGHBORS: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

function resolvePortalSide(
  portal: BlueprintBlockSpec,
  bounds: { readonly min: BlockPos; readonly max: BlockPos },
): BlueprintDirection {
  if (
    portal.facing === 'north' ||
    portal.facing === 'south' ||
    portal.facing === 'east' ||
    portal.facing === 'west'
  ) {
    return portal.facing;
  }
  const midX = (bounds.min.x + bounds.max.x) / 2;
  const midZ = (bounds.min.z + bounds.max.z) / 2;
  const dx = portal.x - midX;
  const dz = portal.z - midZ;
  if (Math.abs(dx) > Math.abs(dz)) {
    return dx >= 0 ? 'east' : 'west';
  }
  return dz >= 0 ? 'south' : 'north';
}

function deriveDoorApproachCells(
  blocks: readonly BlueprintBlockSpec[],
  bounds: { readonly min: BlockPos; readonly max: BlockPos },
): BlueprintAirSpec[] {
  const blockKeys = new Set<string>();
  for (const b of blocks) {
    blockKeys.add(posKey(b));
    if (b.role === 'door') {
      blockKeys.add(posKey({ x: b.x, y: b.y + 1, z: b.z }));
    }
  }
  const out: BlueprintAirSpec[] = [];
  for (const b of blocks) {
    if (b.role !== 'door' && b.role !== 'fence_gate') continue;
    const side = resolvePortalSide(b, bounds);
    const [vx, vz] = DIR_VECS[side];
    for (const stepPos of [
      { x: b.x + vx, y: b.y, z: b.z + vz },
      { x: b.x - vx, y: b.y, z: b.z - vz },
    ]) {
      for (const dy of [0, 1]) {
        const cell: BlueprintAirSpec = {
          x: stepPos.x,
          y: stepPos.y + dy,
          z: stepPos.z,
          reason: 'door_approach',
        };
        if (blockKeys.has(posKey(cell))) continue;
        out.push(cell);
      }
    }
  }
  return out;
}

/**
 * 判断蓝图是否具备顶盖闭合几何特征：
 * 优先识别显式 `role: 'roof'`；对历史脚本未填 `role` 全标为 `'wall'` 的封闭小屋，
 * 检查围合边界内侧 `(x, z)` 列是否在 `baseY + 2` 或更高层被建筑顶部方块封盖。
 */
function hasGeometricEnclosureRoof(
  blocks: readonly BlueprintBlockSpec[],
  bounds: { readonly min: BlockPos; readonly max: BlockPos },
): boolean {
  if (blocks.some((b) => b.role === 'roof')) return true;
  if (bounds.max.y - bounds.min.y < 3) return false;
  const hasWalls = blocks.some(
    (b) => b.role === 'wall' || b.role === 'window' || b.role === 'door',
  );
  if (!hasWalls) return false;

  const blockKeys = new Set(blocks.map((b) => posKey(b)));
  let minWallOrDoorY = Infinity;
  for (const b of blocks) {
    if (b.role === 'wall' || b.role === 'window' || b.role === 'door') {
      if (b.y < minWallOrDoorY) minWallOrDoorY = b.y;
    }
  }
  const baseY = Number.isFinite(minWallOrDoorY) ? minWallOrDoorY : bounds.min.y + 1;
  for (const b of blocks) {
    if (b.y < baseY + 2) continue;
    if (
      b.x <= bounds.min.x ||
      b.x >= bounds.max.x ||
      b.z <= bounds.min.z ||
      b.z >= bounds.max.z
    ) {
      continue;
    }
    const belowKey = `${b.x},${b.y - 1},${b.z}`;
    const twoBelowKey = `${b.x},${b.y - 2},${b.z}`;
    if (!blockKeys.has(belowKey) || !blockKeys.has(twoBelowKey)) {
      return true;
    }
  }
  return false;
}

function inferDoorAndInterior(
  blocks: readonly BlueprintBlockSpec[],
  bounds: { readonly min: BlockPos; readonly max: BlockPos },
): {
  readonly doorPosition?: BlockPos;
  readonly doorOutside?: BlockPos;
  readonly doorSide?: BlueprintCardinalSide;
  readonly interiorCenter?: BlockPos;
} {
  const doorBlock = blocks.find((b) => b.role === 'door') ?? blocks.find((b) => b.role === 'fence_gate');
  if (!doorBlock) return {};

  const doorPosition: BlockPos = { x: doorBlock.x, y: doorBlock.y, z: doorBlock.z };
  const hasRoof = hasGeometricEnclosureRoof(blocks, bounds);
  const hasWalls = blocks.some((b) => b.role === 'wall');
  const midX = (bounds.min.x + bounds.max.x) / 2;
  const midZ = (bounds.min.z + bounds.max.z) / 2;
  const doorSide = resolvePortalSide(doorBlock, bounds);

  let doorOutside: BlockPos | undefined;
  let interiorCenter: BlockPos | undefined;
  const [vx, vz] = DIR_VECS[doorSide];
  const candOut: BlockPos = { x: doorBlock.x + vx, y: doorBlock.y, z: doorBlock.z + vz };
  const candIn: BlockPos = { x: doorBlock.x - vx, y: doorBlock.y, z: doorBlock.z - vz };
  const wallSet = new Set(blocks.filter((b) => b.role === 'wall' || b.role === 'fence').map((b) => posKey(b)));
  if (!wallSet.has(posKey(candOut))) {
    doorOutside = candOut;
  } else if (!wallSet.has(posKey(candIn))) {
    doorOutside = candIn;
  }
  if (hasRoof && hasWalls) {
    const boxCenter: BlockPos = {
      x: Math.round(midX),
      y: doorBlock.y,
      z: Math.round(midZ),
    };
    interiorCenter = wallSet.has(posKey(boxCenter)) ? candIn : boxCenter;
  }

  return {
    doorPosition,
    doorSide,
    ...(doorOutside ? { doorOutside } : {}),
    ...(interiorCenter ? { interiorCenter } : {}),
  };
}

/**
 * 确定性蓝图草稿校验 + 拓扑排序 + 预览生成：
 *   - 校验坐标与方块合法性、防撞玩家受保护建筑、防悬空/浮空、火把必须有真实实心墙/地面依附；
 *   - 针对含耕地的蓝图强制检查：4 格内必须有静态真水源（严禁仅靠流水）、耕地上方净空、如有围栏则必须全封闭且含栅栏门；
 *   - 自动按施工拓扑顺序重排方块（地基→地板/水源→耕地→墙/栅栏→窗→屋顶[逐层外到内]→家具→火把→门/栅栏门）。
 */
export function validateBlueprintDraft(input: ValidateBlueprintDraftInput): ValidateBlueprintDraftResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  const id = typeof input.id === 'string' ? input.id.trim() : '';
  if (!BEHAVIOR_IDENTIFIER_RE.test(id)) {
    errors.push(`蓝图 id "${String(input.id ?? '')}" 非法，须匹配 ${BEHAVIOR_IDENTIFIER_RE.source}`);
  }

  const worldKey =
    typeof input.worldKey === 'string' && input.worldKey.trim() !== ''
      ? input.worldKey.trim()
      : 'default:overworld';
  const nowIso = input.nowIso ?? new Date().toISOString();
  const strictMaterials = input.strictMaterials === true;
  const bot = input.bot ?? null;
  const hasBot = Boolean(bot && typeof bot.blockAt === 'function');

  if (!Array.isArray(input.blocks) || input.blocks.length === 0) {
    return {
      ok: false,
      reason: 'empty_blueprint_blocks',
      errors: ['blocks 不能为空，至少包含 1 个有效方块'],
      warnings: [],
      asciiPreview: '(空蓝图)',
    };
  }

  const parsedBlocks: BlueprintBlockSpec[] = [];
  for (let i = 0; i < input.blocks.length; i++) {
    const raw = input.blocks[i];
    if (!raw || typeof raw !== 'object') {
      errors.push(`blocks[${i}] 不是有效对象`);
      continue;
    }
    const coord = parseBlockCoord(raw);
    if (!coord) {
      errors.push(`blocks[${i}] 缺少合法整数坐标 {x,y,z}`);
      continue;
    }
    const obj = raw as Record<string, unknown>;
    const roleRaw = typeof obj['role'] === 'string' ? obj['role'].trim().toLowerCase() : '';
    let rawItem = cleanItemName(
      obj['itemName'] ??
        obj['name'] ??
        obj['block'] ??
        obj['item'] ??
        obj['blockName'] ??
        obj['material'] ??
        obj['type'] ??
        '',
    );
    if (rawItem === 'wall_torch') rawItem = 'torch';
    if (rawItem === 'soul_wall_torch') rawItem = 'soul_torch';
    if (rawItem === 'water_bucket' && (roleRaw === '' || roleRaw === 'water')) rawItem = 'water';

    const role: BlueprintBlockRole = VALID_ROLES.has(roleRaw as BlueprintBlockRole)
      ? (roleRaw as BlueprintBlockRole)
      : rawItem === 'farmland'
        ? 'farmland'
        : isWaterBlock(rawItem)
          ? 'water'
          : isFenceGateBlock(rawItem)
            ? 'fence_gate'
            : isFenceBlock(rawItem)
              ? 'fence'
              : isDoorBlockName(rawItem)
                ? 'door'
                : isTorchBlock(rawItem)
                  ? 'torch'
                  : isGlassLike(rawItem)
                    ? 'window'
                    : isBedBlock(rawItem) || UTILITY_EXACT_BLOCKS.has(rawItem)
                      ? 'furnishing'
                      : 'wall';

    if (role !== 'water' && role !== 'farmland' && rawItem === '') {
      errors.push(
        `blocks[${i}] (${coord.x},${coord.y},${coord.z}) 缺少有效方块材质名 itemName（请显式提供 itemName，系统不再静默回退为 oak_planks）`,
      );
      continue;
    }
    const item = role === 'water' ? 'water' : role === 'farmland' ? 'farmland' : rawItem;
    if (role !== 'water' && UNPLACEABLE_OR_FORBIDDEN_ITEMS.has(item)) {
      errors.push(`blocks[${i}] (${coord.x},${coord.y},${coord.z}) 方块 "${item}" 不可用于蓝图建造`);
      continue;
    }
    const facing = parseDirection(obj['facing']);
    const half = parseHalf(obj['half']);
    const axis = parseAxis(obj['axis']);
    const face = parseFace(obj['face']);
    const acceptGroup = inferAcceptGroup(item, role, strictMaterials);
    parsedBlocks.push({
      ...coord,
      role,
      itemName: item,
      acceptGroup,
      ...(facing ? { facing } : {}),
      ...(half ? { half } : {}),
      ...(axis ? { axis } : {}),
      ...(face ? { face } : {}),
    });
  }

  const dedupedRaw = dedupBlocks(parsedBlocks);
  if (dedupedRaw.length === 0) {
    errors.push('过滤后未包含任何有效方块');
    return { ok: false, reason: 'empty_blueprint_blocks', errors, warnings, asciiPreview: '(空蓝图)' };
  }
  const effectiveMaxBlocks =
    typeof input.maxBlocks === 'number' && Number.isFinite(input.maxBlocks) && input.maxBlocks > 0
      ? Math.floor(input.maxBlocks)
      : MAX_BLUEPRINT_BLOCKS;
  if (effectiveMaxBlocks > 0 && dedupedRaw.length > effectiveMaxBlocks) {
    errors.push(`蓝图方块数 ${dedupedRaw.length} 超过单张上限 ${effectiveMaxBlocks} 格，请精简体积`);
    return { ok: false, reason: 'blueprint_too_large', errors, warnings, asciiPreview: '(超大蓝图)' };
  }

  const parsedAir: BlueprintAirSpec[] = [];
  if (Array.isArray(input.reservedAir)) {
    for (const rawA of input.reservedAir) {
      const coord = parseBlockCoord(rawA);
      if (!coord) continue;
      const reasonRaw =
        rawA !== null && typeof rawA === 'object'
          ? String((rawA as Record<string, unknown>)['reason'] ?? 'terrain_clear').trim()
          : 'terrain_clear';
      const reason: BlueprintAirReason = VALID_AIR_REASONS.has(reasonRaw as BlueprintAirReason)
        ? (reasonRaw as BlueprintAirReason)
        : 'terrain_clear';
      parsedAir.push({ ...coord, reason });
    }
  }

  const blockMap = new Map<string, BlueprintBlockSpec>();
  for (const b of dedupedRaw) {
    blockMap.set(posKey(b), b);
  }
  const initialAirSet = new Set(parsedAir.map((a) => posKey(a)));
  for (const a of parsedAir) {
    const existing = blockMap.get(posKey(a));
    if (existing && !(a.reason === 'doorway' && (existing.role === 'door' || existing.role === 'fence_gate'))) {
      errors.push(`坐标 (${a.x},${a.y},${a.z}) 同时出现在 blocks 与 reservedAir 中，自相矛盾`);
    }
  }

  // 2. Protected player structure collision check (live bot; lava is ALWAYS checked even though it is fluid)
  if (hasBot && input.isProtectedBlock) {
    const isProtectedCheckTarget = (name: string): boolean =>
      !isNonSolidOrFoliage(name) || name === 'lava' || name === 'flowing_lava';
    const protectedHits: string[] = [];
    for (const b of dedupedRaw) {
      const actual = safeBlockNameAt(bot!, b);
      if (
        actual !== null &&
        isProtectedCheckTarget(actual) &&
        input.isProtectedBlock(b, actual) &&
        !isExemptByRenovateZones(b, actual, {
          ...(input.renovateZones ? { renovateZones: input.renovateZones } : {}),
          ...(input.noTouchZones ? { noTouchZones: input.noTouchZones } : {}),
          bot,
        })
      ) {
        protectedHits.push(`(${b.x},${b.y},${b.z}:${actual})`);
      }
    }
    for (const a of parsedAir) {
      const actual = safeBlockNameAt(bot!, a);
      if (
        actual !== null &&
        isProtectedCheckTarget(actual) &&
        input.isProtectedBlock(a, actual) &&
        !isExemptByRenovateZones(a, actual, {
          ...(input.renovateZones ? { renovateZones: input.renovateZones } : {}),
          ...(input.noTouchZones ? { noTouchZones: input.noTouchZones } : {}),
          bot,
        })
      ) {
        protectedHits.push(`(${a.x},${a.y},${a.z}:${actual})`);
      }
    }
    if (protectedHits.length > 0) {
      errors.push(
        `蓝图命中了不可破坏的玩家受保护建筑/容器 (${protectedHits.slice(0, 6).join(', ')})${protectedHits.length > 6 ? ` 等共 ${protectedHits.length} 处` : ''}，请避让这些坐标`,
      );
    }
  }

  // 2b. Explicit noTouchZones hard collision check (independent of live bot/loading state)
  if (input.noTouchZones && input.noTouchZones.length > 0) {
    const noTouchHits: string[] = [];
    const seenHit = new Set<string>();
    const checkNoTouch = (p: BlockPos): void => {
      const hit = findMatchingNoTouchZone(p, input.noTouchZones);
      if (hit === null) return;
      const k = `${p.x},${p.y},${p.z}`;
      if (seenHit.has(k)) return;
      seenHit.add(k);
      noTouchHits.push(`(${p.x},${p.y},${p.z} -> ${hit.label || '禁动区'})`);
    };
    for (const b of dedupedRaw) {
      checkNoTouch(b);
      if (b.role === 'door') {
        checkNoTouch({ x: b.x, y: b.y + 1, z: b.z });
      }
      if (
        isBedBlock(b.itemName) &&
        (b.facing === 'north' || b.facing === 'south' || b.facing === 'east' || b.facing === 'west')
      ) {
        const [dx, dz] = DIR_VECS[b.facing];
        checkNoTouch({ x: b.x + dx, y: b.y, z: b.z + dz });
      }
    }
    for (const a of parsedAir) {
      checkNoTouch(a);
    }
    if (noTouchHits.length > 0) {
      errors.push(
        `蓝图命中了显式禁动区域 (${noTouchHits.slice(0, 6).join(', ')})${noTouchHits.length > 6 ? ` 等共 ${noTouchHits.length} 处` : ''}，请避让这些坐标`,
      );
    }
  }

  const isLiveNonClearedSolidSupport = (pos: BlockPos): { readonly ok: boolean; readonly fullWall: boolean } => {
    if (!hasBot) return { ok: false, fullWall: false };
    if (initialAirSet.has(posKey(pos))) return { ok: false, fullWall: false };
    const name = safeBlockNameAt(bot!, pos);
    if (name === null || isNonSolidOrFoliage(name)) return { ok: false, fullWall: false };
    return { ok: true, fullWall: !isSlabOrStairsOrNonFullWall(name) };
  };

  // 3. Door, bed, torch, farmland geometry checks
  for (const b of dedupedRaw) {
    if (b.role === 'door') {
      const aboveKey = posKey({ x: b.x, y: b.y + 1, z: b.z });
      const aboveBlk = blockMap.get(aboveKey);
      if (aboveBlk) {
        errors.push(`门 (${b.x},${b.y},${b.z}) 上方一格 (${b.x},${b.y + 1},${b.z}) 被 ${aboveBlk.itemName} 堵住，门高 2 格必须留空`);
      }
      const belowPos = { x: b.x, y: b.y - 1, z: b.z };
      const belowPlan = blockMap.get(posKey(belowPos));
      const belowLive = isLiveNonClearedSolidSupport(belowPos).ok;
      if (!belowPlan && !belowLive) {
        errors.push(`门 (${b.x},${b.y},${b.z}) 下方缺乏地面/地基支撑`);
      }
      parsedAir.push(
        { x: b.x, y: b.y, z: b.z, reason: 'doorway' },
        { x: b.x, y: b.y + 1, z: b.z, reason: 'doorway' },
      );
    }

    if (isBedBlock(b.itemName)) {
      const bedDir =
        b.facing === 'north' || b.facing === 'south' || b.facing === 'east' || b.facing === 'west'
          ? b.facing
          : undefined;
      let hasHeadSpace = false;
      let chosenHeadPos: BlockPos | null = null;
      const dirsToCheck = bedDir ? [DIR_VECS[bedDir]] : Object.values(DIR_VECS);
      for (const [dx, dz] of dirsToCheck) {
        const headPos = { x: b.x + dx, y: b.y, z: b.z + dz };
        const headOccupied = blockMap.get(posKey(headPos));
        const headFloorPlan = blockMap.get(posKey({ x: headPos.x, y: b.y - 1, z: headPos.z }));
        const headFloorLive = isLiveNonClearedSolidSupport({ x: headPos.x, y: b.y - 1, z: headPos.z }).ok;
        if (!headOccupied && (headFloorPlan || headFloorLive || !hasBot)) {
          hasHeadSpace = true;
          chosenHeadPos = headPos;
          parsedAir.push({ ...headPos, reason: 'interior' });
          break;
        }
      }
      if (!hasHeadSpace) {
        errors.push(`床 (${b.x},${b.y},${b.z}) 占 2 格且下方须有实心地板，但相邻位置被占用或悬空`);
      } else if (bedDir && chosenHeadPos) {
        // 检查是否把床尾贴在墙上、床头/枕头悬空朝向室内通道（MC 中床坐标为床尾，facing 指向床头/枕头）
        const [dx, dz] = DIR_VECS[bedDir];
        const footBack: BlockPos = { x: b.x - dx, y: b.y, z: b.z - dz };
        const headBack: BlockPos = { x: chosenHeadPos.x + dx, y: b.y, z: chosenHeadPos.z + dz };
        const isWallBlockAt = (p: BlockPos): boolean => {
          const planBlk = blockMap.get(posKey(p));
          if (planBlk) {
            if (planBlk.role === 'wall' || planBlk.role === 'window' || planBlk.role === 'foundation') {
              return true;
            }
            if (planBlk.role === 'furnishing' || planBlk.role === 'door' || planBlk.role === 'torch') {
              return false;
            }
            const pn = normalizeMcBlockName(planBlk.itemName);
            if (!isBedBlock(pn) && !pn.endsWith('_door') && !isTorchBlock(pn) && !isNonSolidOrFoliage(pn) && !isSlabOrStairsOrNonFullWall(pn)) {
              return true;
            }
          }
          const liveSup = isLiveNonClearedSolidSupport(p);
          return liveSup.ok && liveSup.fullWall;
        };
        // 仅在背后是 >=2 格高的真实实体墙面/窗墙时才算靠墙，绝不误拦房间中央摆床或床尾放箱子/矮凳等自由布局
        const isWallBacking = (p: BlockPos): boolean =>
          isWallBlockAt(p) && isWallBlockAt({ x: p.x, y: p.y + 1, z: p.z });
        if (isWallBacking(footBack) && !isWallBacking(headBack)) {
          const oppFacing: Record<'north' | 'south' | 'east' | 'west', 'north' | 'south' | 'east' | 'west'> = {
            north: 'south',
            south: 'north',
            east: 'west',
            west: 'east',
          };
          errors.push(
            `床 (${b.x},${b.y},${b.z}) facing="${bedDir}" 床头装反了：床尾贴在 (${footBack.x},${footBack.y},${footBack.z}) 墙上，床头/枕头落在 (${chosenHeadPos.x},${chosenHeadPos.y},${chosenHeadPos.z}) 朝向室内空地！Minecraft 中床的坐标是床尾、facing 指向床头（枕头）方向，请把床改放到 (${chosenHeadPos.x},${chosenHeadPos.y},${chosenHeadPos.z}) 并设 facing="${oppFacing[bedDir]}"，让枕头贴墙、床尾朝向室内通道`,
          );
        }
      } else if (!bedDir) {
        warnings.push(
          `床 (${b.x},${b.y},${b.z}) 未显式指定 facing（床尾→床头方向），建议显式写明 facing 指向靠墙侧以免床头朝外`,
        );
      }
    }

    if (b.itemName === 'lantern' || b.itemName === 'soul_lantern') {
      const belowPos = { x: b.x, y: b.y - 1, z: b.z };
      const abovePos = { x: b.x, y: b.y + 1, z: b.z };
      const belowOk =
        (blockMap.get(posKey(belowPos)) !== undefined &&
          !isNonSolidOrFoliage(normalizeMcBlockName(blockMap.get(posKey(belowPos))!.itemName))) ||
        isLiveNonClearedSolidSupport(belowPos).ok;
      const aboveOk =
        (blockMap.get(posKey(abovePos)) !== undefined &&
          !isNonSolidOrFoliage(normalizeMcBlockName(blockMap.get(posKey(abovePos))!.itemName))) ||
        isLiveNonClearedSolidSupport(abovePos).ok;
      if (b.half === 'top' && !aboveOk) {
        errors.push(`垂悬灯笼 (${b.x},${b.y},${b.z}) 设 half="top" 但上方缺乏支撑`);
      } else if (b.half === 'bottom' && !belowOk) {
        errors.push(`座地灯笼 (${b.x},${b.y},${b.z}) 设 half="bottom" 但下方缺乏支撑`);
      } else if (!belowOk && !aboveOk) {
        errors.push(`灯笼 (${b.x},${b.y},${b.z}) 上下方均无实心支撑，无法悬空放置`);
      }
    } else if (b.role === 'torch' || isTorchBlock(b.itemName)) {
      const belowPos = { x: b.x, y: b.y - 1, z: b.z };
      const belowPlan = blockMap.get(posKey(belowPos));
      const belowOk =
        (belowPlan !== undefined &&
          belowPlan.role !== 'water' &&
          belowPlan.role !== 'farmland' &&
          belowPlan.role !== 'door' &&
          belowPlan.role !== 'torch' &&
          !isGlassLike(belowPlan.itemName)) ||
        isLiveNonClearedSolidSupport(belowPos).ok;

      let sideWallOk = false;
      for (const [dx, dz] of HORIZ_NEIGHBORS) {
        const sp = { x: b.x + dx, y: b.y, z: b.z + dz };
        const sPlan = blockMap.get(posKey(sp));
        if (
          sPlan &&
          (sPlan.role === 'wall' ||
            sPlan.role === 'foundation' ||
            sPlan.role === 'floor' ||
            sPlan.role === 'roof' ||
            sPlan.role === 'furnishing') &&
          !isSlabOrStairsOrNonFullWall(sPlan.itemName) &&
          !isGlassLike(sPlan.itemName) &&
          !isTorchBlock(sPlan.itemName)
        ) {
          sideWallOk = true;
          break;
        }
        if (isLiveNonClearedSolidSupport(sp).fullWall) {
          sideWallOk = true;
          break;
        }
      }
      if (!belowOk && !sideWallOk) {
        errors.push(
          `火把 (${b.x},${b.y},${b.z}) 无可依附的实心墙面或实心地面（例如背面是窗洞/空气/玻璃），请移到实心墙边或地面`,
        );
      }
    }
  }

  // 3b. 静态朝向合理性巡检（产出 warnings，提示建筑小脑在草图期修正贴墙功能块与孤立横梁）
  const FRONT_FACING_UTILITY_NAMES = new Set([
    'furnace',
    'blast_furnace',
    'smoker',
    'chest',
    'trapped_chest',
    'barrel',
    'ender_chest',
    'stonecutter',
    'lectern',
    'loom',
  ]);
  for (const b of dedupedRaw) {
    const normItem = normalizeMcBlockName(b.itemName);
    if (
      FRONT_FACING_UTILITY_NAMES.has(normItem) &&
      (b.facing === 'north' || b.facing === 'south' || b.facing === 'east' || b.facing === 'west')
    ) {
      const [vx, vz] = DIR_VECS[b.facing];
      const frontPos = { x: b.x + vx, y: b.y, z: b.z + vz };
      const frontPlan = blockMap.get(posKey(frontPos));
      if (
        frontPlan &&
        frontPlan.role !== 'door' &&
        frontPlan.role !== 'fence_gate' &&
        frontPlan.role !== 'torch' &&
        frontPlan.role !== 'water' &&
        !isNonSolidOrFoliage(normalizeMcBlockName(frontPlan.itemName))
      ) {
        warnings.push(
          `功能方块 ${normItem} (${b.x},${b.y},${b.z}) 正面朝向 ${b.facing} (${frontPos.x},${frontPos.y},${frontPos.z}) 被蓝图实心块 ${frontPlan.itemName} 阻挡`,
        );
      }
    }

    const isWallMountable =
      normItem === 'wall_torch' ||
      normItem === 'soul_wall_torch' ||
      normItem === 'redstone_wall_torch' ||
      normItem === 'ladder' ||
      normItem.endsWith('_wall_sign') ||
      ((normItem === 'torch' || normItem === 'soul_torch') &&
        (b.facing === 'north' || b.facing === 'south' || b.facing === 'east' || b.facing === 'west'));
    if (
      isWallMountable &&
      (b.facing === 'north' || b.facing === 'south' || b.facing === 'east' || b.facing === 'west')
    ) {
      const [vx, vz] = DIR_VECS[b.facing];
      const backPos = { x: b.x - vx, y: b.y, z: b.z - vz };
      const backPlan = blockMap.get(posKey(backPos));
      const planWallOk =
        backPlan !== undefined &&
        (backPlan.role === 'wall' ||
          backPlan.role === 'foundation' ||
          backPlan.role === 'floor' ||
          backPlan.role === 'roof' ||
          backPlan.role === 'furnishing') &&
        !isSlabOrStairsOrNonFullWall(normalizeMcBlockName(backPlan.itemName)) &&
        !isGlassLike(normalizeMcBlockName(backPlan.itemName)) &&
        !isTorchBlock(normalizeMcBlockName(backPlan.itemName));
      const liveWallOk = isLiveNonClearedSolidSupport(backPos).fullWall;
      if (!planWallOk && !liveWallOk) {
        warnings.push(
          `壁挂方块 ${normItem} (${b.x},${b.y},${b.z}) 指定朝向 ${b.facing}，但背面 (${backPos.x},${backPos.y},${backPos.z}) 缺少实心依附墙`,
        );
      }
    }

    const effAxis = resolveEffectiveAxis(b, blockMap);
    if (effAxis === 'x' || effAxis === 'z') {
      const dx = effAxis === 'x' ? 1 : 0;
      const dz = effAxis === 'z' ? 1 : 0;
      const hasEndA = blockMap.has(posKey({ x: b.x - dx, y: b.y, z: b.z - dz }));
      const hasEndB = blockMap.has(posKey({ x: b.x + dx, y: b.y, z: b.z + dz }));
      if (!hasEndA && !hasEndB) {
        warnings.push(
          `横向柱体 ${normItem} (${b.x},${b.y},${b.z}, axis=${effAxis}) 两端均无同轴支撑块，施工时将借助临时端头垫块固定轴向`,
        );
      }
    }
  }

  // 3b. Roof stairs orientation check: MC StairBlock `facing` points toward the HIGH BACK / ascending slope.
  // If a pitched/hip roof puts the majority of bottom-half stairs facing OUTWARD (away from roof center),
  // every exterior edge shows a flat vertical wall instead of a sloped roof.
  const roofStairs = dedupedRaw.filter(
    (b) =>
      b.role === 'roof' &&
      normalizeMcBlockName(b.itemName).endsWith('_stairs') &&
      b.half !== 'top' &&
      (b.facing === 'north' || b.facing === 'south' || b.facing === 'east' || b.facing === 'west'),
  );
  const structureKind = input.structureKind ?? 'building';
  const relaxRoofStairChecks =
    structureKind === 'organic' || structureKind === 'bridge' || structureKind === 'utility';
  if (roofStairs.length >= 4) {
    let rMinX = Infinity;
    let rMaxX = -Infinity;
    let rMinZ = Infinity;
    let rMaxZ = -Infinity;
    for (const rs of roofStairs) {
      if (rs.x < rMinX) rMinX = rs.x;
      if (rs.x > rMaxX) rMaxX = rs.x;
      if (rs.z < rMinZ) rMinZ = rs.z;
      if (rs.z > rMaxZ) rMaxZ = rs.z;
    }
    const rMidX = (rMinX + rMaxX) / 2;
    const rMidZ = (rMinZ + rMaxZ) / 2;
    const outwardHits: string[] = [];
    let inwardCount = 0;
    for (const rs of roofStairs) {
      if (rs.facing === 'west' || rs.facing === 'east') {
        if (Math.abs(rs.x - rMidX) <= 0.5) continue;
        const isWestHalf = rs.x < rMidX - 0.5;
        if ((isWestHalf && rs.facing === 'west') || (!isWestHalf && rs.facing === 'east')) {
          outwardHits.push(`(${rs.x},${rs.y},${rs.z} facing=${rs.facing})`);
        } else {
          inwardCount += 1;
        }
      } else if (rs.facing === 'north' || rs.facing === 'south') {
        if (Math.abs(rs.z - rMidZ) <= 0.5) continue;
        const isNorthHalf = rs.z < rMidZ - 0.5;
        if ((isNorthHalf && rs.facing === 'north') || (!isNorthHalf && rs.facing === 'south')) {
          outwardHits.push(`(${rs.x},${rs.y},${rs.z} facing=${rs.facing})`);
        } else {
          inwardCount += 1;
        }
      }
    }
    if (outwardHits.length >= 4 && outwardHits.length >= inwardCount * 2) {
      const msg =
        `屋顶斜坡楼梯朝向装反了（有 ${outwardHits.length} 格楼梯 facing 朝向屋外，如 ${outwardHits.slice(0, 4).join(', ')}）：Minecraft 中楼梯 facing 指向高背/上坡方向！西坡必须 facing="east" 朝向屋脊，东坡必须 facing="west"，北檐必须 facing="south"，南檐必须 facing="north"，否则从屋外看到的是平直背板。请反转屋顶楼梯 facing 后重测`;
      if (relaxRoofStairChecks) {
        warnings.push(`[structureKind=${structureKind}] ${msg}`);
      } else {
        errors.push(msg);
      }
    }

    // 3c. Corrugated / same-Y double-row roof stairs check: two adjacent stairs on the SAME y along the slope axis
    // create ugly sawtooth washboard troughs instead of a rising roof slope (+1 y per 1-block inward step).
    // On upper roof layers (y > minRoofStairY) or 3+ wide same-Y rows, this is a hard error; on the bottom eave
    // (2-wide overhang + wall-top), emit a warning so legitimate overhanging eaves still work.
    const roofStairByCoord = new Map<string, BlueprintBlockSpec>();
    let minRoofStairY = Infinity;
    for (const rs of roofStairs) {
      roofStairByCoord.set(posKey(rs), rs);
      if (rs.y < minRoofStairY) minRoofStairY = rs.y;
    }
    const hardCorrugatedHits: string[] = [];
    const eaveCorrugatedHits: string[] = [];
    for (const rs of roofStairs) {
      const dx = rs.facing === 'east' || rs.facing === 'west' ? 1 : 0;
      const dz = rs.facing === 'north' || rs.facing === 'south' ? 1 : 0;
      const neighbor = roofStairByCoord.get(posKey({ x: rs.x + dx, y: rs.y, z: rs.z + dz }));
      if (neighbor && neighbor.facing === rs.facing) {
        const third = roofStairByCoord.get(posKey({ x: rs.x + dx * 2, y: rs.y, z: rs.z + dz * 2 }));
        const hitStr = `(${rs.x},${rs.y},${rs.z}→${neighbor.x},${neighbor.y},${neighbor.z} facing=${rs.facing})`;
        if (rs.y > minRoofStairY || (third && third.facing === rs.facing)) {
          hardCorrugatedHits.push(hitStr);
        } else {
          eaveCorrugatedHits.push(hitStr);
        }
      }
    }
    if (hardCorrugatedHits.length >= 4) {
      const msg =
        `屋顶坡面同一高度出现并排双列同向楼梯（共 ${hardCorrugatedHits.length} 处，如 ${hardCorrugatedHits.slice(0, 3).join(', ')}），在 3D 下会形成锯齿搓衣板沟槽！真坡屋顶每向屋脊内收 1 格必须同步抬高 1 格（y+1），绝不可在同一层平铺两列楼梯`;
      if (relaxRoofStairChecks) {
        warnings.push(`[structureKind=${structureKind}] ${msg}`);
      } else {
        errors.push(msg);
      }
    } else if (eaveCorrugatedHits.length >= 4) {
      warnings.push(
        `屋檐底层同一高度存在并排两列同向楼梯（共 ${eaveCorrugatedHits.length} 处），建议将挑檐外侧降低 1 格或用倒扣楼梯(half="top")收口以获得更顺滑的斜坡`,
      );
    }
  }

  // 3d. Stepped solid-block cake roof check & suspicious plank-with-facing warning
  const allRoofBlocks = dedupedRaw.filter((b) => b.role === 'roof');
  if (allRoofBlocks.length >= 24) {
    const roofYs = new Set<number>();
    let roofStairOrSlabCount = 0;
    let solidPlainRoofCount = 0;
    let planksWithOrientProps = 0;
    for (const rb of allRoofBlocks) {
      roofYs.add(rb.y);
      const n = normalizeMcBlockName(rb.itemName);
      if (n.endsWith('_stairs') || n.endsWith('_slab')) {
        roofStairOrSlabCount += 1;
      } else if (n.endsWith('_planks') || n === 'cobblestone' || n === 'stone') {
        solidPlainRoofCount += 1;
        if (n.endsWith('_planks') && (rb.facing !== undefined || rb.half !== undefined)) {
          planksWithOrientProps += 1;
        }
      }
    }
    if (roofYs.size >= 2 && roofStairOrSlabCount === 0 && solidPlainRoofCount / allRoofBlocks.length >= 0.8) {
      errors.push(
        `屋顶跨越 ${roofYs.size} 层高度（共 ${allRoofBlocks.length} 格）却全部使用实心木板/石块、未用任何楼梯（*_stairs）或半砖（*_slab），盖出来会像生硬的阶梯蛋糕！请用真实木楼梯做屋檐与斜坡，并用半砖收口屋脊`,
      );
    } else if (planksWithOrientProps >= 4) {
      warnings.push(
        `检测到 ${planksWithOrientProps} 格屋顶木板（*_planks）带有 facing/half 属性，请确认是否原本打算用楼梯（*_stairs）或半砖（*_slab）而非实心木板`,
      );
    }
  }

  // 4. Farm-specific & water basin checks (flowing water vs dry farmland, crop clearance, closed fences, water containment)
  const farmlandBlocks = dedupedRaw.filter((b) => b.role === 'farmland');
  if (farmlandBlocks.length > 0) {
    const planWaterBlocks = dedupedRaw.filter((b) => b.role === 'water');
    const unIrrigated: string[] = [];
    const flowingOnlyHits: string[] = [];
    for (const f of farmlandBlocks) {
      let irrigated = false;
      let sawFlowingWater = false;
      for (const w of planWaterBlocks) {
        if (
          Math.abs(w.x - f.x) <= 4 &&
          Math.abs(w.z - f.z) <= 4 &&
          (w.y === f.y || w.y === f.y + 1)
        ) {
          irrigated = true;
          break;
        }
      }
      if (!irrigated && hasBot) {
        for (let dx = -4; dx <= 4 && !irrigated; dx++) {
          for (let dz = -4; dz <= 4 && !irrigated; dz++) {
            for (const wy of [f.y, f.y + 1]) {
              const wp = { x: f.x + dx, y: wy, z: f.z + dz };
              if (initialAirSet.has(posKey(wp))) continue;
              const rawWaterBlk = safeBlockAt(bot!, wp);
              if (isWaterSourceBlock(rawWaterBlk)) {
                irrigated = true;
                break;
              }
              if (rawWaterBlk !== null && isWaterBlock(normalizeMcBlockName(rawWaterBlk.name))) {
                sawFlowingWater = true;
              }
            }
          }
        }
      }
      if (!irrigated) {
        unIrrigated.push(`(${f.x},${f.y},${f.z})`);
        if (sawFlowingWater) {
          flowingOnlyHits.push(`(${f.x},${f.y},${f.z})`);
        }
      }

      const above = { x: f.x, y: f.y + 1, z: f.z };
      const abovePlan = blockMap.get(posKey(above));
      if (abovePlan) {
        errors.push(`耕地 (${f.x},${f.y},${f.z}) 正上方被 ${abovePlan.itemName} 占用，上方必须保留净空种作物`);
      } else {
        parsedAir.push({ ...above, reason: 'farmland_above' });
      }
    }
    if (flowingOnlyHits.length > 0) {
      warnings.push(
        `有 ${flowingOnlyHits.length} 格耕地周边仅检测到流动水而找不到静态真水源（流动水无法像静态水那样稳定湿润，建议补入 role:"water" 静态水源或按需保留现状；${flowingOnlyHits.slice(0, 4).join(', ')}）`,
      );
    } else if (unIrrigated.length > 0) {
      warnings.push(
        `有 ${unIrrigated.length} 格耕地当前为干耕地（4 格内暂无静态真水源，作物生长较慢，可日后备水桶再补水）`,
      );
    }

    const fenceBlocks = dedupedRaw.filter((b) => b.role === 'fence');
    const gateBlocks = dedupedRaw.filter((b) => b.role === 'fence_gate');
    if (fenceBlocks.length > 0 || gateBlocks.length > 0) {
      if (gateBlocks.length === 0 && !dedupedRaw.some((b) => b.role === 'door')) {
        warnings.push('农田设置了围栏但未规划栅栏门 (role:"fence_gate")，进入收割时需注意通行入口');
      }
      const farmYs = new Set(farmlandBlocks.map((b) => b.y));
      const allRelevant = [...farmlandBlocks, ...fenceBlocks, ...gateBlocks];
      const fBounds = computeBounds(allRelevant, farmlandBlocks[0]!);
      const minX = fBounds.min.x - 1;
      const maxX = fBounds.max.x + 1;
      const minZ = fBounds.min.z - 1;
      const maxZ = fBounds.max.z + 1;
      const barrierXZ = new Set<string>();
      for (const b of dedupedRaw) {
        if (b.role === 'fence' || b.role === 'fence_gate' || b.role === 'wall' || b.role === 'door') {
          barrierXZ.add(`${b.x},${b.z}`);
        }
      }
      if (hasBot) {
        const refY = Math.min(...farmYs);
        for (let x = minX; x <= maxX; x++) {
          for (let z = minZ; z <= maxZ; z++) {
            const p1 = { x, y: refY + 1, z };
            if (initialAirSet.has(posKey(p1))) continue;
            const n = safeBlockNameAt(bot!, p1);
            if (n !== null && !isNonSolidOrFoliage(n) && !isCropBlock(n)) {
              barrierXZ.add(`${x},${z}`);
            }
          }
        }
      }

      const visited = new Set<string>();
      const queue: [number, number][] = [];
      for (const f of farmlandBlocks) {
        const k = `${f.x},${f.z}`;
        if (!barrierXZ.has(k) && !visited.has(k)) {
          visited.add(k);
          queue.push([f.x, f.z]);
        }
      }
      const leaks: string[] = [];
      while (queue.length > 0) {
        const [cx, cz] = queue.shift()!;
        if (cx === minX || cx === maxX || cz === minZ || cz === maxZ) {
          leaks.push(`(${cx},${cz})`);
          if (leaks.length >= 4) break;
          continue;
        }
        for (const [dx, dz] of HORIZ_NEIGHBORS) {
          const nx = cx + dx;
          const nz = cz + dz;
          const nk = `${nx},${nz}`;
          if (visited.has(nk) || barrierXZ.has(nk)) continue;
          visited.add(nk);
          queue.push([nx, nz]);
        }
      }
      if (leaks.length > 0) {
        warnings.push(
          `农田围栏未完全闭合，存在敞口通往外边界 ${leaks.join(', ')}（如刻意留作开放式入口可忽略，否则可补全围栏与栅栏门）`,
        );
      }
    }
  }

  // 4b. Water basin containment check (盆底 y-1 与水平四邻防漏检查)
  const planWaterUnits = dedupedRaw.filter((b) => b.role === 'water');
  if (planWaterUnits.length > 0) {
    const isBasinWallOrFloorOk = (pos: BlockPos): boolean => {
      const k = posKey(pos);
      const planned = blockMap.get(k);
      if (planned) {
        if (planned.role === 'water') return true;
        return !isNonSolidOrFoliage(normalizeMcBlockName(planned.itemName));
      }
      if (initialAirSet.has(k)) return false;
      if (!hasBot) return true;
      const rawBlk = safeBlockAt(bot!, pos);
      if (rawBlk === null) return true;
      const norm = normalizeMcBlockName(rawBlk.name);
      if (!isNonSolidOrFoliage(norm)) return true;
      return isWaterSourceBlock(rawBlk);
    };
    for (const w of planWaterUnits) {
      const missingWalls: string[] = [];
      const floorPos = { x: w.x, y: w.y - 1, z: w.z };
      if (!isBasinWallOrFloorOk(floorPos)) {
        missingWalls.push(`底(${floorPos.x},${floorPos.y},${floorPos.z})`);
      }
      for (const [dx, dz] of HORIZ_NEIGHBORS) {
        const wallPos = { x: w.x + dx, y: w.y, z: w.z + dz };
        if (!isBasinWallOrFloorOk(wallPos)) {
          missingWalls.push(`壁(${wallPos.x},${wallPos.y},${wallPos.z})`);
        }
      }
      if (missingWalls.length > 0) {
        const msg = `水格 (${w.x},${w.y},${w.z}) 缺少实心盆底或四壁围挡 [${missingWalls.join(', ')}]，倒水会外泄流失${input.allowOpenWater === true ? '（allowOpenWater=true：按开放水景/瀑布降级提示）' : '，请补齐实心围壁/盆底'}`;
        if (input.allowOpenWater === true) {
          warnings.push(msg);
        } else {
          errors.push(msg);
        }
      }
    }
  }

  // 5. Greedy wave-based topological ordering + floating-block validation
  const bounds = computeBounds(dedupedRaw, dedupedRaw[0]!);

  // 5a. 自动补充门/栅栏门内外 1 格门道净空 (door_approach)，避免重规划/旧蓝图把门堵死
  for (const appCell of deriveDoorApproachCells(dedupedRaw, bounds)) {
    if (hasBot && input.isProtectedBlock) {
      const actual = safeBlockNameAt(bot!, appCell);
      if (actual !== null && !isNonSolidOrFoliage(actual) && input.isProtectedBlock(appCell, actual)) {
        continue;
      }
    }
    parsedAir.push(appCell);
  }
  const anchorCenterX = (bounds.min.x + bounds.max.x) / 2;
  const anchorCenterZ = (bounds.min.z + bounds.max.z) / 2;
  const roofRingFor = (b: BlueprintBlockSpec): number =>
    Math.min(b.x - bounds.min.x, bounds.max.x - b.x, b.z - bounds.min.z, bounds.max.z - b.z);

  const prioritized = [...dedupedRaw].sort((a, b) => {
    const rp = ROLE_PRIORITY[a.role] - ROLE_PRIORITY[b.role];
    if (rp !== 0) return rp;
    if (a.y !== b.y) return a.y - b.y;
    if (a.role === 'roof') {
      const ra = roofRingFor(a);
      const rb = roofRingFor(b);
      if (ra !== rb) return ra - rb;
    }
    const da = Math.hypot(a.x - anchorCenterX, a.z - anchorCenterZ);
    const db = Math.hypot(b.x - anchorCenterX, b.z - anchorCenterZ);
    if (Math.abs(da - db) > 1e-6) return db - da;
    return a.x - b.x || a.z - b.z;
  });

  const placedSoFar = new Set<string>();
  const minFloorLikeY = Math.min(
    ...prioritized
      .filter((b) => b.role === 'foundation' || b.role === 'floor' || b.role === 'water' || b.role === 'farmland')
      .map((b) => b.y),
    bounds.min.y,
  );
  const isSupported = (b: BlueprintBlockSpec): boolean => {
    for (const [dx, dy, dz] of CARDINAL_NEIGHBORS) {
      if (placedSoFar.has(`${b.x + dx},${b.y + dy},${b.z + dz}`)) {
        return true;
      }
    }
    if (hasBot) {
      for (const [dx, dy, dz] of CARDINAL_NEIGHBORS) {
        if (isLiveNonClearedSolidSupport({ x: b.x + dx, y: b.y + dy, z: b.z + dz }).ok) {
          return true;
        }
      }
    } else if (
      (b.role === 'foundation' || b.role === 'floor' || b.role === 'water' || b.role === 'farmland') &&
      b.y <= minFloorLikeY + 1
    ) {
      return true;
    }
    return false;
  };

  let remaining = prioritized;
  const sortedBlocks: BlueprintBlockSpec[] = [];
  while (remaining.length > 0) {
    const nextRemaining: BlueprintBlockSpec[] = [];
    let progressed = false;
    for (const b of remaining) {
      if (isSupported(b)) {
        sortedBlocks.push(b);
        placedSoFar.add(posKey(b));
        progressed = true;
      } else {
        nextRemaining.push(b);
      }
    }
    if (!progressed) {
      break;
    }
    remaining = nextRemaining;
  }

  if (remaining.length > 0) {
    const floatingHits = remaining.slice(0, 5).map((b) => `(${b.x},${b.y},${b.z}:${b.role}/${b.itemName})`);
    const roofFloatingCount = remaining.filter((b) => b.role === 'roof').length;
    const roofHint =
      roofFloatingCount > 0 && roofFloatingCount >= Math.ceil(remaining.length * 0.5)
        ? '（提示：斜坡/攒尖屋顶每内收抬高 1 格需在下一层内侧补正交托底块，或直接使用 input.kit.gableRoof / input.kit.pyramidRoof 自动生成带托底屋顶）'
        : '';
    errors.push(
      `发现 ${remaining.length} 个悬空孤立块无法在实景依次施工：${floatingHits.join(', ')}${roofHint}`,
    );
    sortedBlocks.push(...remaining);
  }

  const dedupedAirFull = dedupAir(parsedAir);
  let dedupedAir = dedupedAirFull;
  if (MAX_BLUEPRINT_RESERVED_AIR > 0 && dedupedAirFull.length > MAX_BLUEPRINT_RESERVED_AIR) {
    warnings.push(
      `reservedAir 数量 ${dedupedAirFull.length} 超过单张上限 ${MAX_BLUEPRINT_RESERVED_AIR}，已截断超出部分`,
    );
    dedupedAir = dedupedAirFull.slice(0, MAX_BLUEPRINT_RESERVED_AIR);
  }
  const asciiPreview = renderBlueprintAsciiPreview(sortedBlocks, dedupedAir);

  if (errors.length > 0) {
    return {
      ok: false,
      reason: 'blueprint_validation_failed',
      errors,
      warnings,
      asciiPreview,
    };
  }

  const originCoord = parseBlockCoord(input.origin) ?? sortedBlocks[0]!;
  const geo = inferDoorAndInterior(sortedBlocks, bounds);
  const mats = computeMaterialSummary(sortedBlocks, input.inventoryCounts, bot, {
    allowAnyWoodTone: input.allowAnyWoodTone === true,
  });

  if (sortedBlocks.some((b) => b.role === 'wall') && !sortedBlocks.some((b) => b.role === 'torch')) {
    warnings.push('当前建筑包含墙体但未规划任何火把照明');
  }
  if (Object.keys(mats.materialShortfall).length > 0) {
    warnings.push(`材料仍有缺口: ${JSON.stringify(mats.materialShortfall)}`);
  }

  const spec: BlueprintSpec = {
    id,
    worldKey,
    label: typeof input.label === 'string' && input.label.trim() !== '' ? input.label.trim() : id,
    pattern: 'architect',
    origin: originCoord,
    bounds,
    ...(geo.doorSide ? { doorSide: geo.doorSide } : {}),
    ...(geo.doorPosition ? { doorPosition: geo.doorPosition } : {}),
    ...(geo.doorOutside ? { doorOutside: geo.doorOutside } : {}),
    ...(geo.interiorCenter ? { interiorCenter: geo.interiorCenter } : {}),
    blocks: sortedBlocks,
    reservedAir: dedupedAir,
    status: 'planned',
    everCompleted: false,
    createdAt: nowIso,
    updatedAt: nowIso,
    ...(input.designBrief ? { designBrief: input.designBrief } : {}),
    ...(typeof input.architectNotes === 'string' && input.architectNotes.trim() !== ''
      ? { architectNotes: input.architectNotes.trim() }
      : {}),
    ...(typeof input.generatorCode === 'string' && input.generatorCode.trim() !== ''
      ? { generatorCode: input.generatorCode }
      : {}),
    asciiPreview,
    ...(input.allowOpenWater === true ? { allowOpenWater: true } : {}),
    ...(input.allowAnyWoodTone === true ? { allowAnyWoodTone: true } : {}),
  };

  return {
    ok: true,
    spec,
    warnings,
    requiredMaterials: mats.requiredMaterials,
    materialShortfall: mats.materialShortfall,
    asciiPreview,
  };
}

/**
 * 为历史未标注 `axis` 的原木/柱体块执行确定性几何拓扑推断：
 *   - 仅沿垂直方向连续 -> `'y'`；仅沿 X 连续 -> `'x'`；仅沿 Z 连续 -> `'z'`；
 *   - 已显式标注 `spec.axis` 绝对优先；孤立或跨轴交汇角柱返回 `undefined` 避免误判。
 */
export function resolveEffectiveAxis(
  spec: BlueprintBlockSpec,
  blockMap: ReadonlyMap<string, BlueprintBlockSpec>,
): BlockAxis | undefined {
  const norm = normalizeMcBlockName(spec.itemName);
  if (!isAxisBlockName(norm)) return undefined;
  if (spec.axis === 'x' || spec.axis === 'y' || spec.axis === 'z') {
    return spec.axis;
  }
  const sameFamily = (other: BlueprintBlockSpec): boolean => {
    const on = normalizeMcBlockName(other.itemName);
    if (!isAxisBlockName(on)) return false;
    if (on === norm) return true;
    return isLogBlock(norm) && isLogBlock(on);
  };
  const hasNeighbor = (dx: number, dy: number, dz: number): boolean => {
    const nb = blockMap.get(posKey({ x: spec.x + dx, y: spec.y + dy, z: spec.z + dz }));
    return nb !== undefined && sameFamily(nb);
  };
  const hasY = hasNeighbor(0, 1, 0) || hasNeighbor(0, -1, 0);
  const hasX = hasNeighbor(1, 0, 0) || hasNeighbor(-1, 0, 0);
  const hasZ = hasNeighbor(0, 0, 1) || hasNeighbor(0, 0, -1);
  const activeCount = (hasY ? 1 : 0) + (hasX ? 1 : 0) + (hasZ ? 1 : 0);
  if (activeCount !== 1) return undefined;
  if (hasY) return 'y';
  if (hasX) return 'x';
  return 'z';
}

/**
 * 为历史遗留蓝图做一次无损轴向回填（显式已设定的 `axis` 绝不覆盖）。
 */
export function normalizeBlueprintLegacyAxes(spec: BlueprintSpec): {
  readonly spec: BlueprintSpec;
  readonly inferredCount: number;
} {
  const blockMap = new Map<string, BlueprintBlockSpec>();
  for (const b of spec.blocks) {
    blockMap.set(posKey(b), b);
  }
  let inferredCount = 0;
  const nextBlocks = spec.blocks.map((b) => {
    if (b.axis !== undefined) return b;
    const eff = resolveEffectiveAxis(b, blockMap);
    if (eff === undefined) return b;
    inferredCount += 1;
    return { ...b, axis: eff };
  });
  if (inferredCount === 0) {
    return { spec, inferredCount: 0 };
  }
  return {
    spec: {
      ...spec,
      blocks: nextBlocks,
    },
    inferredCount,
  };
}

function compareBlueprintBlockOrientation(
  spec: BlueprintBlockSpec,
  effectiveAxis: BlockAxis | undefined,
  rawBlk: McBlockView,
): { readonly ok: true } | { readonly ok: false; readonly expected: string; readonly actual: string } {
  const actual = normalizeMcBlockName(rawBlk.name);
  const props = readRawBlockProps(rawBlk);
  const hasGetPropsFn = typeof rawBlk.getProperties === 'function';
  const expectedParts: string[] = [];
  const actualParts: string[] = [];

  if (
    spec.facing !== undefined &&
    (spec.facing === 'north' || spec.facing === 'south' || spec.facing === 'east' || spec.facing === 'west') &&
    (actual === 'torch' || actual === 'soul_torch') &&
    hasGetPropsFn
  ) {
    expectedParts.push(`facing=${spec.facing}(wall)`);
    actualParts.push(`floor_${actual}`);
  }

  if (props !== null && Object.keys(props).length > 0) {
    if (effectiveAxis !== undefined && isAxisBlockName(actual)) {
      const actualAxis = typeof props['axis'] === 'string' ? props['axis'].trim().toLowerCase() : '';
      if ((actualAxis === 'x' || actualAxis === 'y' || actualAxis === 'z') && actualAxis !== effectiveAxis) {
        expectedParts.push(`axis=${effectiveAxis}`);
        actualParts.push(`axis=${actualAxis}`);
      }
    }

    if (spec.facing !== undefined) {
      const actualFacing = typeof props['facing'] === 'string' ? props['facing'].trim().toLowerCase() : '';
      if (
        (actualFacing === 'north' ||
          actualFacing === 'south' ||
          actualFacing === 'east' ||
          actualFacing === 'west' ||
          actualFacing === 'up' ||
          actualFacing === 'down') &&
        actualFacing !== spec.facing
      ) {
        expectedParts.push(`facing=${spec.facing}`);
        actualParts.push(`facing=${actualFacing}`);
      }
    }

    if (spec.half !== undefined) {
      const halfMode = classifyHalfCompareMode(actual);
      if (halfMode === 'stairs_trapdoor_half') {
        const actualHalf = typeof props['half'] === 'string' ? props['half'].trim().toLowerCase() : '';
        if ((actualHalf === 'top' || actualHalf === 'bottom') && actualHalf !== spec.half) {
          expectedParts.push(`half=${spec.half}`);
          actualParts.push(`half=${actualHalf}`);
        }
      } else if (halfMode === 'slab_type') {
        const actualType = typeof props['type'] === 'string' ? props['type'].trim().toLowerCase() : '';
        if (actualType !== '' && actualType !== spec.half) {
          expectedParts.push(`half=${spec.half}`);
          actualParts.push(`type=${actualType}`);
        }
      } else if (halfMode === 'lantern_hanging') {
        const hanging = parseBoolBlockProp(props['hanging']);
        const expectHanging = spec.half === 'top';
        if (hanging !== null && hanging !== expectHanging) {
          expectedParts.push(`half=${spec.half}(hanging=${String(expectHanging)})`);
          actualParts.push(`hanging=${String(hanging)}`);
        }
      }
      // door_ignore_half: 严禁用 spec.half('top'|'bottom') 去比对门类的 'upper'|'lower'
    }

    if (spec.face !== undefined && classifyBlockOrientation(actual) === 'face_attached') {
      const actualFace = typeof props['face'] === 'string' ? props['face'].trim().toLowerCase() : '';
      if (
        (actualFace === 'floor' || actualFace === 'wall' || actualFace === 'ceiling') &&
        actualFace !== spec.face
      ) {
        expectedParts.push(`face=${spec.face}`);
        actualParts.push(`face=${actualFace}`);
      }
    }
  }

  if (expectedParts.length > 0) {
    return {
      ok: false,
      expected: expectedParts.join(','),
      actual: actualParts.join(','),
    };
  }
  return { ok: true };
}

export interface BlueprintSupersedingIndex {
  readonly supersededBlockOwners: ReadonlyMap<string, string>;
  readonly supersededAirOwners: ReadonlyMap<string, string>;
  readonly supersededByIds: readonly string[];
}

export function parseBlueprintCreatedMs(spec: Pick<BlueprintSpec, 'createdAt'>): number {
  if (typeof spec.createdAt !== 'string' || spec.createdAt.trim() === '') return 0;
  const ms = Date.parse(spec.createdAt);
  return Number.isFinite(ms) ? ms : 0;
}

export function isBlueprintNewerThan(
  candidate: Pick<BlueprintSpec, 'createdAt' | 'status'>,
  target: Pick<BlueprintSpec, 'createdAt' | 'status'>,
): boolean {
  const cMs = parseBlueprintCreatedMs(candidate);
  const tMs = parseBlueprintCreatedMs(target);
  if (cMs > 0 && tMs > 0 && cMs > tMs) return true;
  if (cMs === tMs && candidate.status === 'completed' && target.status !== 'completed') return true;
  return false;
}

/**
 * 计算同世界较新非 demolished 蓝图对目标旧蓝图体素与保留空气的接管索引（Newer-Wins Voxel Ownership）。
 * 严格按 `createdAt` 排序，绝不使用会被体检刷新的 `updatedAt`。
 */
export function buildBlueprintSupersedingIndex(
  target: BlueprintSpec,
  worldBlueprints: readonly BlueprintSpec[] | undefined,
): BlueprintSupersedingIndex {
  const supersededBlockOwners = new Map<string, string>();
  const supersededAirOwners = new Map<string, string>();
  if (!worldBlueprints || worldBlueprints.length === 0) {
    return { supersededBlockOwners, supersededAirOwners, supersededByIds: [] };
  }

  const tMinX = target.bounds.min.x - 1;
  const tMaxX = target.bounds.max.x + 1;
  const tMinY = target.bounds.min.y - 1;
  const tMaxY = target.bounds.max.y + 1;
  const tMinZ = target.bounds.min.z - 1;
  const tMaxZ = target.bounds.max.z + 1;

  const newerCandidates: BlueprintSpec[] = [];
  for (const other of worldBlueprints) {
    if (!other || other.id === target.id || other.status === 'demolished') continue;
    if (target.worldKey !== '' && other.worldKey !== '' && other.worldKey !== target.worldKey) {
      continue;
    }
    if (!isBlueprintNewerThan(other, target)) continue;
    const oMinX = other.bounds.min.x - 1;
    const oMaxX = other.bounds.max.x + 1;
    const oMinY = other.bounds.min.y - 1;
    const oMaxY = other.bounds.max.y + 1;
    const oMinZ = other.bounds.min.z - 1;
    const oMaxZ = other.bounds.max.z + 1;
    if (
      oMaxX < tMinX || oMinX > tMaxX ||
      oMaxY < tMinY || oMinY > tMaxY ||
      oMaxZ < tMinZ || oMinZ > tMaxZ
    ) {
      continue;
    }
    newerCandidates.push(other);
  }

  if (newerCandidates.length === 0) {
    return { supersededBlockOwners, supersededAirOwners, supersededByIds: [] };
  }

  // 旧 → 新排序，确保重叠时由最新蓝图覆盖归属 ID
  newerCandidates.sort((a, b) => {
    const diff = parseBlueprintCreatedMs(a) - parseBlueprintCreatedMs(b);
    if (diff !== 0) return diff;
    const aDone = a.status === 'completed' ? 1 : 0;
    const bDone = b.status === 'completed' ? 1 : 0;
    if (aDone !== bDone) return aDone - bDone;
    return a.id.localeCompare(b.id);
  });

  const targetBlockKeys = new Set<string>(target.blocks.map((b) => posKey(b)));
  const targetReservedAirKeys = new Set<string>(target.reservedAir.map((a) => posKey(a)));
  for (const appCell of deriveDoorApproachCells(target.blocks, target.bounds)) {
    targetReservedAirKeys.add(posKey(appCell));
  }

  for (const other of newerCandidates) {
    const claimedKeys = new Set<string>();
    for (const b of other.blocks) {
      claimedKeys.add(posKey(b));
      if (b.role === 'door' || isDoorBlockName(normalizeMcBlockName(b.itemName))) {
        claimedKeys.add(posKey({ x: b.x, y: b.y + 1, z: b.z }));
      }
    }
    for (const a of other.reservedAir) {
      claimedKeys.add(posKey(a));
    }
    for (const appCell of deriveDoorApproachCells(other.blocks, other.bounds)) {
      claimedKeys.add(posKey(appCell));
    }

    for (const k of claimedKeys) {
      if (targetBlockKeys.has(k)) {
        supersededBlockOwners.set(k, other.id);
      }
      if (targetReservedAirKeys.has(k)) {
        supersededAirOwners.set(k, other.id);
      }
    }
  }

  const byIds = new Set<string>();
  for (const ownerId of supersededBlockOwners.values()) byIds.add(ownerId);
  for (const ownerId of supersededAirOwners.values()) byIds.add(ownerId);
  return {
    supersededBlockOwners,
    supersededAirOwners,
    supersededByIds: [...byIds].sort((a, b) => a.localeCompare(b)),
  };
}

/**
 * 严格反透视的蓝图完整性实景校验：逐格比对已加载方块并结合 `diagnoseIndoorStatus` 判断是否封闭。
 */
export function verifyBlueprintIntegrity(
  bot: McBotLike | null | undefined,
  blueprint: BlueprintSpec,
  inventoryCounts?: ReadonlyMap<string, number>,
  nowIso: string = new Date().toISOString(),
  options?: BlueprintMaterialMatchOptions & BlueprintVerifyOwnershipOptions,
): BlueprintVerifyReport {
  const allowAnyWoodTone =
    options?.allowAnyWoodTone === true || blueprint.allowAnyWoodTone === true;
  const hasOwnershipContext =
    typeof options?.isSelfPlaced === 'function' || typeof options?.isPlayerTouched === 'function';
  const missing: BlueprintBlockSpec[] = [];
  const missingByRole: Record<string, number> = {};
  const missingAir: BlueprintBlockSpec[] = [];
  const missingAirDetails: BlueprintMissingAirDetail[] = [];
  const missingAirByRole: Record<string, number> = {};
  const playerModified: BlueprintPlayerModifiedDetail[] = [];
  const wrongBlocks: {
    readonly x: number;
    readonly y: number;
    readonly z: number;
    readonly role: BlueprintBlockRole;
    readonly expected: string;
    readonly expectedCn: string;
    readonly acceptGroup: BlueprintAcceptGroup;
    readonly actual: string;
    readonly actualCn: string;
    readonly clearable: boolean;
    readonly mismatchKind?: 'block' | 'orientation';
    readonly expectedOrientation?: string;
    readonly actualOrientation?: string;
  }[] = [];
  const blockedAir: {
    readonly x: number;
    readonly y: number;
    readonly z: number;
    readonly reason: BlueprintAirReason;
    readonly actual: string;
    readonly actualCn: string;
    readonly clearable: boolean;
  }[] = [];
  const missingSupport: BlueprintMissingSupportDetail[] = [];
  const missingSupportKeys = new Set<string>();
  const unloadedCoords: BlockPos[] = [];
  const subAgg = new Map<string, { expected: string; actual: string; count: number }>();

  let checkedBlocks = 0;
  let unloadedBlocks = 0;
  let intactCount = 0;
  let checkedStructural = 0;
  let missingStructural = 0;
  let intactStructural = 0;
  let checkedSuperstructure = 0;
  let missingSuperstructure = 0;

  const hasBedFurnishing = blueprint.blocks.some((b) => isBedBlock(normalizeMcBlockName(b.itemName)));
  const blueprintBlockMap = new Map<string, BlueprintBlockSpec>();
  for (const b of blueprint.blocks) {
    blueprintBlockMap.set(posKey(b), b);
  }
  const blueprintBlockKeys = new Set<string>(blueprintBlockMap.keys());
  const blueprintWaterKeys = new Set<string>(
    blueprint.blocks.filter((b) => b.role === 'water').map((b) => posKey(b)),
  );
  const farmlandAboveKeys = new Set<string>(
    blueprint.blocks.filter((b) => b.role === 'farmland').map((b) => posKey({ x: b.x, y: b.y + 1, z: b.z })),
  );
  const GROUND_SUPPORT_ROLES = new Set<BlueprintBlockRole>([
    'foundation',
    'floor',
    'farmland',
    'wall',
    'door',
    'fence',
    'fence_gate',
  ]);
  const isUnstableLiquid = (name: string): boolean =>
    name === 'water' || name === 'flowing_water' || name === 'lava' || name === 'flowing_lava';

  // 对历史蓝图未包含 door_approach 的门/栅栏门，verify 阶段提前补齐净空与门上半格位置，避免地面支撑检查误穿入 reservedAir / 门洞
  const effectiveReservedAir: BlueprintAirSpec[] = [...blueprint.reservedAir];
  const reservedAirKeySet = new Set<string>(blueprint.reservedAir.map((a) => posKey(a)));
  for (const appCell of deriveDoorApproachCells(blueprint.blocks, blueprint.bounds)) {
    const k = posKey(appCell);
    if (reservedAirKeySet.has(k)) continue;
    reservedAirKeySet.add(k);
    effectiveReservedAir.push(appCell);
  }
  const doorUpperKeys = new Set<string>();
  let blueprintMinY = blueprint.blocks.length > 0 ? blueprint.blocks[0]!.y : 0;
  for (const b of blueprint.blocks) {
    if (b.y < blueprintMinY) blueprintMinY = b.y;
    if (b.role === 'door' || isDoorBlockName(normalizeMcBlockName(b.itemName))) {
      doorUpperKeys.add(posKey({ x: b.x, y: b.y + 1, z: b.z }));
    }
  }

  // 自动计算较新非 demolished 蓝图对旧图重叠体素与保留空气的接管关系
  const { supersededBlockOwners, supersededAirOwners, supersededByIds } =
    buildBlueprintSupersedingIndex(blueprint, options?.worldBlueprints);
  let supersededBlockCount = 0;

  // 计算高层结构水平连通支撑域：y >= blueprintMinY + 2 的楼板/阳台/桥面若经由同层承重块连通到下层立柱或墙体，允许下方保持净空
  const HORIZONTAL_SPAN_ROLES = new Set<BlueprintBlockRole>(['foundation', 'floor', 'wall', 'roof']);
  const elevatedSpanByY = new Map<number, Map<string, BlockPos>>();
  for (const b of blueprint.blocks) {
    if (b.y < blueprintMinY + 2 || !HORIZONTAL_SPAN_ROLES.has(b.role)) continue;
    let layer = elevatedSpanByY.get(b.y);
    if (!layer) {
      layer = new Map<string, BlockPos>();
      elevatedSpanByY.set(b.y, layer);
    }
    layer.set(posKey(b), { x: b.x, y: b.y, z: b.z });
  }
  const elevatedSupportedKeys = new Set<string>();
  for (const [y, layer] of elevatedSpanByY.entries()) {
    const queue: BlockPos[] = [];
    for (const [k, pos] of layer.entries()) {
      const hasDirectBelow = blueprintBlockKeys.has(posKey({ x: pos.x, y: y - 1, z: pos.z }));
      if (hasDirectBelow && !elevatedSupportedKeys.has(k)) {
        elevatedSupportedKeys.add(k);
        queue.push(pos);
      }
    }
    for (let head = 0; head < queue.length; head += 1) {
      const cur = queue[head]!;
      for (const [dx, dz] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ] as const) {
        const nk = posKey({ x: cur.x + dx, y, z: cur.z + dz });
        const nextPos = layer.get(nk);
        if (!nextPos || elevatedSupportedKeys.has(nk)) continue;
        elevatedSupportedKeys.add(nk);
        queue.push(nextPos);
      }
    }
  }

  if (!bot || typeof bot.blockAt !== 'function') {
    const unloadedSummary: BlueprintIntegritySummary = {
      checkedAt: nowIso,
      state: 'unloaded',
      totalBlocks: blueprint.blocks.length,
      checkedBlocks: 0,
      unloadedBlocks: blueprint.blocks.length,
      intactCount: 0,
      missingCount: 0,
      missingAirCount: 0,
      wrongCount: 0,
      blockedAirCount: 0,
      integrityRatio: blueprint.lastIntegrity?.integrityRatio ?? 0,
    };
    return {
      summary: unloadedSummary,
      missing: [],
      missingByRole: {},
      missingAir: [],
      missingAirDetails: [],
      missingAirByRole: {},
      wrongBlocks: [],
      blockedAir: [],
      missingSupport: [],
      unloadedCoords: blueprint.blocks.map((b) => ({ x: b.x, y: b.y, z: b.z })),
      requiredMaterials: {},
      materialShortfall: {},
      recommendedStatus: blueprint.status,
    };
  }

  for (const spec of blueprint.blocks) {
    if (supersededBlockOwners.has(posKey(spec))) {
      supersededBlockCount += 1;
      continue;
    }
    const effectiveAxis = resolveEffectiveAxis(spec, blueprintBlockMap);
    const effectiveSpec: BlueprintBlockSpec =
      effectiveAxis !== undefined && spec.axis === undefined
        ? { ...spec, axis: effectiveAxis }
        : spec;
    const isStruct = STRUCTURAL_ROLES.has(effectiveSpec.role);
    const isSuper =
      effectiveSpec.role === 'wall' ||
      effectiveSpec.role === 'roof' ||
      effectiveSpec.role === 'door';
    const rawBlk = safeBlockAt(bot, effectiveSpec);
    if (rawBlk === null) {
      unloadedBlocks += 1;
      unloadedCoords.push({ x: effectiveSpec.x, y: effectiveSpec.y, z: effectiveSpec.z });
      continue;
    }
    const actual = normalizeMcBlockName(rawBlk.name);
    checkedBlocks += 1;
    if (isStruct) checkedStructural += 1;
    if (isSuper) checkedSuperstructure += 1;

    const matches =
      effectiveSpec.role === 'water'
        ? isWaterSourceBlock(rawBlk)
        : matchesBlueprintBlock(actual, effectiveSpec, { allowAnyWoodTone });
    if (matches) {
      const orient =
        effectiveSpec.role === 'water'
          ? ({ ok: true } as const)
          : compareBlueprintBlockOrientation(effectiveSpec, effectiveAxis, rawBlk);
      if (orient.ok) {
        intactCount += 1;
        if (isStruct) intactStructural += 1;
        const expectedNorm = normalizeMcBlockName(effectiveSpec.itemName);
        if (effectiveSpec.role !== 'water' && actual !== expectedNorm) {
          const sk = `${expectedNorm}->${actual}`;
          const prevSub = subAgg.get(sk);
          if (prevSub) {
            prevSub.count += 1;
          } else {
            subAgg.set(sk, { expected: expectedNorm, actual, count: 1 });
          }
        }
      } else {
        const touchRec = options?.isPlayerTouched?.(effectiveSpec) ?? null;
        const isPlayerRotated =
          hasOwnershipContext &&
          (touchRec !== null ||
            (isInteriorFurnishingBlock(actual) && options?.isSelfPlaced?.(effectiveSpec, actual) === false));
        if (isPlayerRotated) {
          intactCount += 1;
          if (isStruct) intactStructural += 1;
          playerModified.push({
            x: effectiveSpec.x,
            y: effectiveSpec.y,
            z: effectiveSpec.z,
            kind: 'replaced',
            role: effectiveSpec.role,
            expected: effectiveSpec.itemName,
            expectedCn: labelBlockCn(effectiveSpec.itemName),
            actual,
            actualCn: labelBlockCn(actual),
            ...(touchRec?.byPlayer ? { byPlayer: touchRec.byPlayer } : {}),
          });
        } else {
          const grp = resolveEffectiveAcceptGroup(effectiveSpec);
          wrongBlocks.push({
            x: effectiveSpec.x,
            y: effectiveSpec.y,
            z: effectiveSpec.z,
            role: effectiveSpec.role,
            expected: effectiveSpec.itemName,
            expectedCn: labelBlockCn(effectiveSpec.itemName),
            acceptGroup: grp,
            actual,
            actualCn: labelBlockCn(actual),
            clearable: isBlueprintClearableWrongBlock(actual),
            mismatchKind: 'orientation',
            expectedOrientation: orient.expected,
            actualOrientation: orient.actual,
          });
          missing.push(effectiveSpec);
          missingByRole[effectiveSpec.role] = (missingByRole[effectiveSpec.role] ?? 0) + 1;
          if (isStruct) missingStructural += 1;
          if (isSuper) missingSuperstructure += 1;
        }
      }
    } else if (
      isNonSolidOrFoliage(actual) ||
      (effectiveSpec.role === 'farmland' && isTillableSoilBlock(actual))
    ) {
      const touchRec = options?.isPlayerTouched?.(effectiveSpec) ?? null;
      if (touchRec?.action === 'removed') {
        intactCount += 1;
        if (isStruct) intactStructural += 1;
        playerModified.push({
          x: effectiveSpec.x,
          y: effectiveSpec.y,
          z: effectiveSpec.z,
          kind: 'removed_by_player',
          role: effectiveSpec.role,
          expected: effectiveSpec.itemName,
          expectedCn: labelBlockCn(effectiveSpec.itemName),
          actual: actual || 'air',
          actualCn: labelBlockCn(actual),
          ...(touchRec.byPlayer ? { byPlayer: touchRec.byPlayer } : {}),
        });
      } else {
        const grp = resolveEffectiveAcceptGroup(effectiveSpec);
        missing.push(effectiveSpec);
        missingByRole[effectiveSpec.role] = (missingByRole[effectiveSpec.role] ?? 0) + 1;
        missingAir.push(effectiveSpec);
        missingAirDetails.push({
          x: effectiveSpec.x,
          y: effectiveSpec.y,
          z: effectiveSpec.z,
          role: effectiveSpec.role,
          itemName: effectiveSpec.itemName,
          labelCn: labelBlockCn(effectiveSpec.itemName),
          acceptGroup: grp,
          actual: actual || 'air',
          actualCn: labelBlockCn(actual),
          ...(effectiveSpec.facing ? { facing: effectiveSpec.facing } : {}),
          ...(effectiveSpec.half ? { half: effectiveSpec.half } : {}),
          ...(effectiveSpec.axis ? { axis: effectiveSpec.axis } : {}),
          ...(effectiveSpec.face ? { face: effectiveSpec.face } : {}),
        });
        missingAirByRole[effectiveSpec.role] = (missingAirByRole[effectiveSpec.role] ?? 0) + 1;
        if (isStruct) missingStructural += 1;
        if (isSuper) missingSuperstructure += 1;
      }
    } else {
      const touchRec = options?.isPlayerTouched?.(effectiveSpec) ?? null;
      const isPlayerSubstituted =
        hasOwnershipContext &&
        (touchRec?.action === 'replaced' ||
          touchRec?.action === 'added' ||
          (isArtificialPlayerEditBlock(actual) && options?.isSelfPlaced?.(effectiveSpec, actual) === false));
      if (isPlayerSubstituted) {
        intactCount += 1;
        if (isStruct) intactStructural += 1;
        playerModified.push({
          x: effectiveSpec.x,
          y: effectiveSpec.y,
          z: effectiveSpec.z,
          kind: 'replaced',
          role: effectiveSpec.role,
          expected: effectiveSpec.itemName,
          expectedCn: labelBlockCn(effectiveSpec.itemName),
          actual,
          actualCn: labelBlockCn(actual),
          ...(touchRec?.byPlayer ? { byPlayer: touchRec.byPlayer } : {}),
        });
      } else {
        const grp = resolveEffectiveAcceptGroup(effectiveSpec);
        wrongBlocks.push({
          x: effectiveSpec.x,
          y: effectiveSpec.y,
          z: effectiveSpec.z,
          role: effectiveSpec.role,
          expected: effectiveSpec.itemName,
          expectedCn: labelBlockCn(effectiveSpec.itemName),
          acceptGroup: grp,
          actual,
          actualCn: labelBlockCn(actual),
          clearable: isBlueprintClearableWrongBlock(actual),
          mismatchKind: 'block',
        });
        missing.push(effectiveSpec);
        missingByRole[effectiveSpec.role] = (missingByRole[effectiveSpec.role] ?? 0) + 1;
        if (isStruct) missingStructural += 1;
        if (isSuper) missingSuperstructure += 1;
      }
    }
  }

  const recordMissingSupport = (
    pos: BlockPos,
    reason: BlueprintMissingSupportDetail['reason'],
    forBlock: BlockPos,
    actual: string,
  ): void => {
    const k = posKey(pos);
    if (missingSupportKeys.has(k)) return;
    missingSupportKeys.add(k);
    missingSupport.push({
      x: pos.x,
      y: pos.y,
      z: pos.z,
      reason,
      forBlock: { x: forBlock.x, y: forBlock.y, z: forBlock.z },
      actual,
      actualCn: labelBlockCn(actual),
    });
  };

  const recordSupportColumn = (
    topPos: BlockPos,
    reason: BlueprintMissingSupportDetail['reason'],
    forBlock: BlockPos,
    isWaterContext: boolean,
    maxDepth = 3,
  ): void => {
    for (let d = 0; d < maxDepth; d += 1) {
      const pos: BlockPos = { x: topPos.x, y: topPos.y - d, z: topPos.z };
      const k = posKey(pos);
      if (blueprintBlockKeys.has(k) || supersededBlockOwners.has(k) || (isWaterContext && blueprintWaterKeys.has(k))) break;
      if (!isWaterContext && (reservedAirKeySet.has(k) || doorUpperKeys.has(k) || farmlandAboveKeys.has(k))) {
        break;
      }
      const actual = safeBlockNameAt(bot, pos);
      if (actual === null) break;
      if (!isNonSolidOrFoliage(actual) && !isUnstableLiquid(actual)) break;
      recordMissingSupport(pos, reason, forBlock, actual);
    }
  };

  const ALWAYS_GROUNDED_ROLES = new Set<BlueprintBlockRole>(['farmland', 'door']);
  for (const spec of blueprint.blocks) {
    if (supersededBlockOwners.has(posKey(spec))) continue;
    if (GROUND_SUPPORT_ROLES.has(spec.role)) {
      const isElevatedStructuralSpan =
        !ALWAYS_GROUNDED_ROLES.has(spec.role) &&
        spec.y >= blueprintMinY + 2 &&
        elevatedSupportedKeys.has(posKey(spec));
      if (!isElevatedStructuralSpan) {
        const belowPos: BlockPos = { x: spec.x, y: spec.y - 1, z: spec.z };
        recordSupportColumn(belowPos, 'ground_support', spec, false);
      }
    }
    if (spec.role === 'water') {
      const basinFloor: BlockPos = { x: spec.x, y: spec.y - 1, z: spec.z };
      recordSupportColumn(basinFloor, 'water_basin_floor', spec, true);
      for (const [dx, dz] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ] as const) {
        const wallPos: BlockPos = { x: spec.x + dx, y: spec.y, z: spec.z + dz };
        recordSupportColumn(wallPos, 'water_basin_wall', spec, true);
      }
    }
  }

  for (const airSpec of effectiveReservedAir) {
    if (supersededAirOwners.has(posKey(airSpec))) continue;
    const actual = safeBlockNameAt(bot, airSpec);
    if (actual === null) continue;
    if (airSpec.reason === 'farmland_above' || farmlandAboveKeys.has(posKey(airSpec))) {
      if (
        actual === 'air' ||
        actual === 'cave_air' ||
        actual === 'void_air' ||
        isCropBlock(actual)
      ) {
        continue;
      }
      blockedAir.push({
        x: airSpec.x,
        y: airSpec.y,
        z: airSpec.z,
        reason: airSpec.reason,
        actual,
        actualCn: labelBlockCn(actual),
        clearable: isBlueprintClearableWrongBlock(actual),
      });
      continue;
    }
    if (airSpec.reason === 'terrain_clear') {
      // 施工期清坡/削坡仅在首建未完工时强校验；一旦竣工，不再因草长回来或后续放置箱子/火把而误报受损
      if (blueprint.everCompleted === true) continue;
      if (actual === 'air' || actual === 'cave_air' || actual === 'void_air' || isClearableFoliageName(actual)) continue;
      const clearTouch = options?.isPlayerTouched?.(airSpec) ?? null;
      const isPlayerAddedOnClear =
        hasOwnershipContext &&
        (clearTouch?.action === 'added' ||
          clearTouch?.action === 'replaced' ||
          (isArtificialPlayerEditBlock(actual) && options?.isSelfPlaced?.(airSpec, actual) === false));
      if (isPlayerAddedOnClear) {
        playerModified.push({
          x: airSpec.x,
          y: airSpec.y,
          z: airSpec.z,
          kind: 'added_in_air',
          actual,
          actualCn: labelBlockCn(actual),
          ...(clearTouch?.byPlayer ? { byPlayer: clearTouch.byPlayer } : {}),
        });
        continue;
      }
      blockedAir.push({
        x: airSpec.x,
        y: airSpec.y,
        z: airSpec.z,
        reason: airSpec.reason,
        actual,
        actualCn: labelBlockCn(actual),
        clearable: isBlueprintClearableWrongBlock(actual),
      });
      continue;
    }
    if (isNonSolidOrFoliage(actual)) continue;
    if (airSpec.reason === 'doorway' && (isDoorBlockName(actual) || isFenceGateBlock(actual))) continue;
    if (airSpec.reason === 'interior' && hasBedFurnishing && isBedBlock(actual)) continue;
    const airTouch = options?.isPlayerTouched?.(airSpec) ?? null;
    const isPlayerAddedInAir =
      hasOwnershipContext &&
      (airTouch?.action === 'added' ||
        airTouch?.action === 'replaced' ||
        (isArtificialPlayerEditBlock(actual) && options?.isSelfPlaced?.(airSpec, actual) === false));
    if (isPlayerAddedInAir) {
      playerModified.push({
        x: airSpec.x,
        y: airSpec.y,
        z: airSpec.z,
        kind: 'added_in_air',
        actual,
        actualCn: labelBlockCn(actual),
        ...(airTouch?.byPlayer ? { byPlayer: airTouch.byPlayer } : {}),
      });
      continue;
    }
    blockedAir.push({
      x: airSpec.x,
      y: airSpec.y,
      z: airSpec.z,
      reason: airSpec.reason,
      actual,
      actualCn: labelBlockCn(actual),
      clearable: isBlueprintClearableWrongBlock(actual),
    });
  }

  let enclosure: IndoorStatusDiagnosis | undefined;
  if (blueprint.interiorCenter) {
    const diag = diagnoseIndoorStatus(bot, blueprint.interiorCenter);
    if (diag.status !== 'unknown') {
      enclosure = diag;
    }
  }

  const mats = computeMaterialSummary(missing, inventoryCounts, bot, { allowAnyWoodTone });
  const activeTotalBlocks = Math.max(0, blueprint.blocks.length - supersededBlockCount);
  let integrityRatio =
    checkedBlocks > 0 ? Number((intactCount / checkedBlocks).toFixed(3)) : 0;

  let state: BlueprintIntegritySummary['state'];
  let recommendedStatus: BlueprintStatus;

  if (activeTotalBlocks === 0) {
    if (blockedAir.length === 0 && missingSupport.length === 0) {
      state = 'intact';
      recommendedStatus = 'completed';
      integrityRatio = 1;
    } else if (blueprint.everCompleted) {
      state = 'damaged';
      recommendedStatus = 'damaged';
    } else {
      state = 'in_progress';
      recommendedStatus = 'in_progress';
    }
  } else if (checkedBlocks === 0) {
    state = 'unloaded';
    recommendedStatus = blueprint.status;
  } else if (
    missing.length === 0 &&
    wrongBlocks.length === 0 &&
    blockedAir.length === 0 &&
    missingSupport.length === 0
  ) {
    if (unloadedBlocks > 0 || checkedBlocks < activeTotalBlocks) {
      state = 'unloaded';
      recommendedStatus = blueprint.status;
    } else {
      state = 'intact';
      recommendedStatus = 'completed';
    }
  } else if (blueprint.everCompleted) {
    if (
      checkedStructural >= 6 &&
      (missingStructural / checkedStructural >= 0.7 ||
        (checkedSuperstructure >= 6 && missingSuperstructure / checkedSuperstructure >= 0.75))
    ) {
      state = 'demolished';
      recommendedStatus = 'demolished';
    } else {
      state = 'damaged';
      recommendedStatus = 'damaged';
    }
  } else {
    state = 'in_progress';
    recommendedStatus = intactStructural === 0 && missingSupport.length === 0 ? 'planned' : 'in_progress';
  }

  const summary: BlueprintIntegritySummary = {
    checkedAt: nowIso,
    state,
    totalBlocks: blueprint.blocks.length,
    checkedBlocks,
    unloadedBlocks,
    intactCount,
    missingCount: missing.length,
    missingAirCount: missingAir.length,
    wrongCount: wrongBlocks.length,
    blockedAirCount: blockedAir.length,
    ...(playerModified.length > 0 ? { playerModifiedCount: playerModified.length } : {}),
    ...(missingSupport.length > 0 ? { missingSupportCount: missingSupport.length } : {}),
    ...(supersededBlockCount > 0 ? { supersededCount: supersededBlockCount } : {}),
    ...(supersededByIds.length > 0 ? { supersededByIds } : {}),
    integrityRatio,
    ...(enclosure ? { enclosureStatus: enclosure.status, openGapCount: enclosure.openGaps?.length ?? 0 } : {}),
  };

  const materialSubstitutions: BlueprintMaterialSubstitutionSummary[] = [...subAgg.values()]
    .sort((a, b) => b.count - a.count || a.expected.localeCompare(b.expected))
    .map((entry) => ({
      expected: entry.expected,
      expectedCn: labelBlockCn(entry.expected),
      actual: entry.actual,
      actualCn: labelBlockCn(entry.actual),
      count: entry.count,
    }));

  return {
    summary,
    missing,
    missingByRole,
    missingAir,
    missingAirDetails,
    missingAirByRole,
    wrongBlocks,
    blockedAir,
    ...(playerModified.length > 0 ? { playerModified } : {}),
    missingSupport,
    ...(supersededBlockCount > 0 ? { supersededCount: supersededBlockCount } : {}),
    ...(supersededByIds.length > 0 ? { supersededByIds } : {}),
    unloadedCoords,
    requiredMaterials: mats.requiredMaterials,
    materialShortfall: mats.materialShortfall,
    ...(materialSubstitutions.length > 0 ? { materialSubstitutions } : {}),
    ...(enclosure ? { enclosure } : {}),
    recommendedStatus,
  };
}

const MAX_INTERIOR_VOLUME = 32_768;

const INTERIOR_FURNISHING_EXACT_BLOCKS = new Set<string>([
  ...UTILITY_EXACT_BLOCKS,
  'chipped_anvil',
  'damaged_anvil',
  'ender_chest',
  'shulker_box',
  'bookshelf',
  'chiseled_bookshelf',
  'jukebox',
  'note_block',
  'flower_pot',
  'armor_stand',
  'ladder',
  'item_frame',
  'glow_item_frame',
  'painting',
  'beacon',
  'respawn_anchor',
  'lodestone',
  'lantern',
  'soul_lantern',
  'glowstone',
  'shroomlight',
  'sea_lantern',
  'end_rod',
  'campfire',
  'soul_campfire',
  'candle',
  'decorated_pot',
  'lectern',
]);

const INTERIOR_NATURAL_BLOCKS = new Set<string>([
  'water',
  'flowing_water',
  'lava',
  'flowing_lava',
  'fire',
  'soul_fire',
  'cobweb',
  'brown_mushroom',
  'red_mushroom',
]);

function isInteriorFurnishingBlock(name: string): boolean {
  return (
    isBedBlock(name) ||
    isTorchBlock(name) ||
    INTERIOR_FURNISHING_EXACT_BLOCKS.has(name) ||
    name.endsWith('_shulker_box') ||
    name.endsWith('_candle') ||
    name.endsWith('_carpet') ||
    name.endsWith('_banner') ||
    name.endsWith('_wall_banner') ||
    name.endsWith('_sign') ||
    name.endsWith('_wall_sign') ||
    name.endsWith('_hanging_sign') ||
    name.endsWith('_wall_hanging_sign') ||
    name.startsWith('potted_')
  );
}

function classifyInteriorExtraBlock(name: string): BlueprintInteriorExtraCategory {
  if (isInteriorFurnishingBlock(name)) return 'furnishing';
  if (INTERIOR_NATURAL_BLOCKS.has(name) || isClearableFoliageName(name)) return 'natural';
  return 'clutter';
}

function summarizeExtraGroupsText(
  byBlock: Readonly<Record<string, { readonly count: number; readonly labelCn: string }>>,
  items: readonly BlueprintInteriorExtraBlock[],
  maxCoords = 8,
): string {
  const parts = Object.entries(byBlock)
    .sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]))
    .slice(0, 6)
    .map(([, v]) => `${v.labelCn}x${v.count}`);
  const coords = items
    .slice(0, maxCoords)
    .map((b) => `(${b.x},${b.y},${b.z}:${b.labelCn})`);
  const suffix = items.length > maxCoords ? ` 等共${items.length}处` : '';
  return `${parts.join('、')}，坐标：${coords.join('、')}${suffix}`;
}

/**
 * 闭合房屋室内净空与多余物排查（与 `verifyBlueprintIntegrity` 互补分离）：
 * 基于蓝图外壳三维包围盒与屋顶/墙体结构，推导闭合室内全部空间格（扣除蓝图已登记方块与门上格），
 * 扫描出遗留泥土、脚手架、杂石等蓝图外多余物及额外放置的家具，返回方块名称、类别与精确坐标。
 */
export function inspectBlueprintInterior(
  bot: McBotLike | null | undefined,
  blueprint: BlueprintSpec,
  nowIso: string = new Date().toISOString(),
): BlueprintInteriorInspectReport {
  const notApplicable = (
    reason: 'no_enclosed_interior' | 'volume_too_large',
    summaryCn: string,
  ): BlueprintInteriorInspectReport => ({
    checkScope: 'enclosed_interior_clearance',
    hasInterior: false,
    reason,
    summary: {
      checkedAt: nowIso,
      state: 'not_applicable',
      method: 'none',
      totalInteriorCells: 0,
      checkedCells: 0,
      unloadedCells: 0,
      clearCells: 0,
      clutterCount: 0,
      naturalCount: 0,
      obstructionCount: 0,
      extraFurnishingCount: 0,
      totalExtraCount: 0,
    },
    clutterBlocks: [],
    extraFurnishings: [],
    clutterByBlock: {},
    extraFurnishingsByBlock: {},
    unloadedCoords: [],
    summaryCn,
  });

  const hasRoof = hasGeometricEnclosureRoof(blueprint.blocks, blueprint.bounds);
  const hasEnclosureWalls = blueprint.blocks.some(
    (b) => b.role === 'wall' || b.role === 'window' || b.role === 'door',
  );
  if (!hasRoof || !hasEnclosureWalls) {
    return notApplicable(
      'no_enclosed_interior',
      `蓝图「${blueprint.label}」未包含屋顶+墙体闭合结构（如农田、桥梁或露天围栏），无闭合室内净空可扫描；请使用 mc_blueprint({ op: "verify", id: "${blueprint.id}" }) 检查图纸本身方块完整性。`,
    );
  }

  const shellRoles = new Set<BlueprintBlockRole>([
    'foundation',
    'floor',
    'wall',
    'window',
    'door',
    'roof',
  ]);
  const wallRoles = new Set<BlueprintBlockRole>(['wall', 'window', 'door']);

  const shellSet = new Set<string>();
  const wallBarrierSet = new Set<string>();
  const roofMaxYByXZ = new Map<string, number>();
  const colMinFloorY = new Map<string, number>();
  const allBlueprintKeys = new Set<string>();
  const blueprintBedKeys = new Set<string>();

  let minFloorY = Infinity;
  let minDoorY = Infinity;
  let minWallY = Infinity;

  for (const b of blueprint.blocks) {
    const k = posKey(b);
    allBlueprintKeys.add(k);
    if (isBedBlock(normalizeMcBlockName(b.itemName))) {
      blueprintBedKeys.add(k);
    }
    if (shellRoles.has(b.role)) {
      shellSet.add(k);
    }
    if (wallRoles.has(b.role)) {
      wallBarrierSet.add(k);
      if (b.y < minWallY) minWallY = b.y;
    }
    if (b.role === 'door') {
      const upperKey = `${b.x},${b.y + 1},${b.z}`;
      shellSet.add(upperKey);
      wallBarrierSet.add(upperKey);
      allBlueprintKeys.add(upperKey);
      if (b.y < minDoorY) minDoorY = b.y;
    }
    if (b.role === 'floor') {
      const xz = `${b.x},${b.z}`;
      const prev = colMinFloorY.get(xz);
      if (prev === undefined || b.y < prev) {
        colMinFloorY.set(xz, b.y);
      }
      if (b.y < minFloorY) minFloorY = b.y;
    }
    if (b.role === 'roof') {
      const xz = `${b.x},${b.z}`;
      const prev = roofMaxYByXZ.get(xz);
      if (prev === undefined || b.y > prev) {
        roofMaxYByXZ.set(xz, b.y);
      }
    }
  }

  const globalMinInteriorY = Number.isFinite(minFloorY)
    ? minFloorY + 1
    : Number.isFinite(minDoorY)
      ? minDoorY
      : blueprint.interiorCenter
        ? blueprint.interiorCenter.y
        : minWallY;

  if (!Number.isFinite(globalMinInteriorY)) {
    return notApplicable(
      'no_enclosed_interior',
      `蓝图「${blueprint.label}」无法确定室内地面基准高度，无法扫描室内净空；请改用 op="verify" 核对图纸方块。`,
    );
  }

  if (roofMaxYByXZ.size === 0) {
    for (const b of blueprint.blocks) {
      if (b.y < globalMinInteriorY + 2) continue;
      const xz = `${b.x},${b.z}`;
      const prev = roofMaxYByXZ.get(xz);
      if (prev === undefined || b.y > prev) {
        roofMaxYByXZ.set(xz, b.y);
      }
    }
  }

  const colBaseY = (x: number, z: number): number => {
    const floorY = colMinFloorY.get(`${x},${z}`);
    return floorY !== undefined ? floorY + 1 : globalMinInteriorY;
  };

  const pMinX = blueprint.bounds.min.x - 1;
  const pMaxX = blueprint.bounds.max.x + 1;
  const pMinY = globalMinInteriorY;
  const pMaxY = blueprint.bounds.max.y + 1;
  const pMinZ = blueprint.bounds.min.z - 1;
  const pMaxZ = blueprint.bounds.max.z + 1;

  const dx = pMaxX - pMinX + 1;
  const dy = pMaxY - pMinY + 1;
  const dz = pMaxZ - pMinZ + 1;
  if (dx <= 0 || dy <= 0 || dz <= 0 || dx * dy * dz > MAX_INTERIOR_VOLUME) {
    return notApplicable(
      'volume_too_large',
      `蓝图「${blueprint.label}」包围盒体积过大或高度异常，跳过全量三维室内净空扫描。`,
    );
  }

  // Pass 1: 从包围盒外侧 5 面（不含底面 y=pMinY-1，避免无 floor 蓝图从地底渗入）向内泛洪，未被外侧触及的封闭格子即室内空间
  const strideZ = dz;
  const strideYZ = dy * dz;
  const idxOf = (x: number, y: number, z: number): number =>
    (x - pMinX) * strideYZ + (y - pMinY) * strideZ + (z - pMinZ);

  const exteriorVisited = new Uint8Array(dx * dy * dz);
  const qX: number[] = [];
  const qY: number[] = [];
  const qZ: number[] = [];

  const tryEnqueueExterior = (x: number, y: number, z: number): void => {
    if (x < pMinX || x > pMaxX || y < pMinY || y > pMaxY || z < pMinZ || z > pMaxZ) return;
    const idx = idxOf(x, y, z);
    if (exteriorVisited[idx] !== 0) return;
    if (shellSet.has(`${x},${y},${z}`)) return;
    exteriorVisited[idx] = 1;
    qX.push(x);
    qY.push(y);
    qZ.push(z);
  };

  for (let x = pMinX; x <= pMaxX; x += 1) {
    for (let z = pMinZ; z <= pMaxZ; z += 1) {
      tryEnqueueExterior(x, pMaxY, z);
    }
    for (let y = pMinY; y <= pMaxY; y += 1) {
      tryEnqueueExterior(x, y, pMinZ);
      tryEnqueueExterior(x, y, pMaxZ);
    }
  }
  for (let z = pMinZ; z <= pMaxZ; z += 1) {
    for (let y = pMinY; y <= pMaxY; y += 1) {
      tryEnqueueExterior(pMinX, y, z);
      tryEnqueueExterior(pMaxX, y, z);
    }
  }

  for (let head = 0; head < qX.length; head += 1) {
    const cx = qX[head]!;
    const cy = qY[head]!;
    const cz = qZ[head]!;
    tryEnqueueExterior(cx + 1, cy, cz);
    tryEnqueueExterior(cx - 1, cy, cz);
    tryEnqueueExterior(cx, cy + 1, cz);
    tryEnqueueExterior(cx, cy - 1, cz);
    tryEnqueueExterior(cx, cy, cz + 1);
    tryEnqueueExterior(cx, cy, cz - 1);
  }

  let method: 'shell_flood_fill' | 'column_roof_projection' = 'shell_flood_fill';
  let candidateCells: BlockPos[] = [];

  for (let x = blueprint.bounds.min.x; x <= blueprint.bounds.max.x; x += 1) {
    for (let z = blueprint.bounds.min.z; z <= blueprint.bounds.max.z; z += 1) {
      const baseY = colBaseY(x, z);
      for (let y = baseY; y <= blueprint.bounds.max.y; y += 1) {
        if (y < pMinY || y > pMaxY) continue;
        if (shellSet.has(`${x},${y},${z}`)) continue;
        if (exteriorVisited[idxOf(x, y, z)] !== 0) continue;
        candidateCells.push({ x, y, z });
      }
    }
  }

  // Pass 2 兜底：若存在未封玻璃窗洞导致泛洪透风，改按屋顶覆盖列 + 四向墙体围合推导室内柱空间
  if (candidateCells.length === 0) {
    method = 'column_roof_projection';
    const hasWallInRay = (
      startX: number,
      startZ: number,
      stepX: number,
      stepZ: number,
      yMin: number,
      yMax: number,
    ): boolean => {
      let cx = startX + stepX;
      let cz = startZ + stepZ;
      while (
        cx >= blueprint.bounds.min.x &&
        cx <= blueprint.bounds.max.x &&
        cz >= blueprint.bounds.min.z &&
        cz <= blueprint.bounds.max.z
      ) {
        for (let ty = yMin; ty <= yMax; ty += 1) {
          if (wallBarrierSet.has(`${cx},${ty},${cz}`)) return true;
        }
        cx += stepX;
        cz += stepZ;
      }
      return false;
    };

    for (let x = blueprint.bounds.min.x; x <= blueprint.bounds.max.x; x += 1) {
      for (let z = blueprint.bounds.min.z; z <= blueprint.bounds.max.z; z += 1) {
        const roofY = roofMaxYByXZ.get(`${x},${z}`);
        const baseY = colBaseY(x, z);
        if (roofY === undefined || roofY <= baseY) continue;
        if (
          !hasWallInRay(x, z, 1, 0, baseY, roofY) ||
          !hasWallInRay(x, z, -1, 0, baseY, roofY) ||
          !hasWallInRay(x, z, 0, 1, baseY, roofY) ||
          !hasWallInRay(x, z, 0, -1, baseY, roofY)
        ) {
          continue;
        }
        for (let y = baseY; y < roofY; y += 1) {
          if (shellSet.has(`${x},${y},${z}`)) continue;
          candidateCells.push({ x, y, z });
        }
      }
    }
  }

  // 过滤蓝图本身已声明的格位（家具、火把、门上格等），只保留本应为空的室内净空格
  const interiorCells = candidateCells.filter((pos) => !allBlueprintKeys.has(posKey(pos)));
  if (interiorCells.length === 0) {
    return notApplicable(
      'no_enclosed_interior',
      `蓝图「${blueprint.label}」未推导出闭合室内空间，无需进行室内净空扫描；请用 op="verify" 核对图纸结构本身。`,
    );
  }

  const interiorBounds = computeBounds(interiorCells, interiorCells[0]!);
  const reservedAirKeys = new Set(blueprint.reservedAir.map((a) => posKey(a)));

  if (!bot || typeof bot.blockAt !== 'function') {
    return {
      checkScope: 'enclosed_interior_clearance',
      hasInterior: true,
      reason: 'bot_unavailable',
      summary: {
        checkedAt: nowIso,
        state: 'unloaded',
        method,
        totalInteriorCells: interiorCells.length,
        checkedCells: 0,
        unloadedCells: interiorCells.length,
        clearCells: 0,
        clutterCount: 0,
        naturalCount: 0,
        obstructionCount: 0,
        extraFurnishingCount: 0,
        totalExtraCount: 0,
        interiorBounds,
      },
      clutterBlocks: [],
      extraFurnishings: [],
      clutterByBlock: {},
      extraFurnishingsByBlock: {},
      unloadedCoords: interiorCells,
      summaryCn: `无法读取当前世界方块（待检室内格 ${interiorCells.length} 格未加载）。`,
    };
  }

  let checkedCells = 0;
  let unloadedCells = 0;
  let clearCells = 0;
  let clutterCount = 0;
  let naturalCount = 0;

  const clutterBlocks: BlueprintInteriorExtraBlock[] = [];
  const extraFurnishings: BlueprintInteriorExtraBlock[] = [];
  const unloadedCoords: BlockPos[] = [];
  const clutterByBlock: Record<string, { count: number; labelCn: string; category: 'clutter' | 'natural' }> = {};
  const extraFurnishingsByBlock: Record<string, { count: number; labelCn: string }> = {};

  for (const pos of interiorCells) {
    const rawBlk = safeBlockAt(bot, pos);
    if (rawBlk === null) {
      unloadedCells += 1;
      unloadedCoords.push(pos);
      continue;
    }
    checkedCells += 1;
    const actual = normalizeMcBlockName(rawBlk.name);
    if (isPureAirBlockName(actual)) {
      clearCells += 1;
      continue;
    }
    // 蓝图内声明的床占用两格（脚格+头格），若相邻水平格已在蓝图床位集合中，视为计划内床铺另一半
    if (
      isBedBlock(actual) &&
      (blueprintBedKeys.has(`${pos.x + 1},${pos.y},${pos.z}`) ||
        blueprintBedKeys.has(`${pos.x - 1},${pos.y},${pos.z}`) ||
        blueprintBedKeys.has(`${pos.x},${pos.y},${pos.z + 1}`) ||
        blueprintBedKeys.has(`${pos.x},${pos.y},${pos.z - 1}`))
    ) {
      clearCells += 1;
      continue;
    }

    const category = classifyInteriorExtraBlock(actual);
    const dyLayer = pos.y - colBaseY(pos.x, pos.z);
    const heightLayer: BlueprintInteriorHeightLayer =
      dyLayer <= 0 ? 'floor_level' : dyLayer === 1 ? 'head_level' : 'upper_level';
    const labelCn = labelBlockCn(actual);
    const entry: BlueprintInteriorExtraBlock = {
      x: pos.x,
      y: pos.y,
      z: pos.z,
      blockName: actual,
      labelCn,
      category,
      clearable: category === 'furnishing' ? false : isBlueprintClearableWrongBlock(actual),
      inReservedAir: reservedAirKeys.has(posKey(pos)),
      heightLayer,
    };

    if (category === 'furnishing') {
      extraFurnishings.push(entry);
      const bucket = extraFurnishingsByBlock[actual];
      if (bucket) {
        bucket.count += 1;
      } else {
        extraFurnishingsByBlock[actual] = { count: 1, labelCn };
      }
    } else {
      if (category === 'natural') naturalCount += 1;
      else clutterCount += 1;
      clutterBlocks.push(entry);
      const bucket = clutterByBlock[actual];
      if (bucket) {
        bucket.count += 1;
      } else {
        clutterByBlock[actual] = { count: 1, labelCn, category };
      }
    }
  }

  const sortEntries = (arr: BlueprintInteriorExtraBlock[]): void => {
    arr.sort((a, b) => a.y - b.y || a.x - b.x || a.z - b.z);
  };
  sortEntries(clutterBlocks);
  sortEntries(extraFurnishings);

  const obstructionCount = clutterCount + naturalCount;
  const extraFurnishingCount = extraFurnishings.length;
  const totalExtraCount = obstructionCount + extraFurnishingCount;

  let state: BlueprintInteriorInspectState;
  if (checkedCells === 0 || (obstructionCount === 0 && unloadedCells > 0)) {
    state = 'unloaded';
  } else if (obstructionCount > 0) {
    state = 'cluttered';
  } else {
    state = 'clear';
  }

  let summaryCn: string;
  if (state === 'unloaded') {
    const sample = unloadedCoords[0];
    const sampleStr = sample ? `，未加载示例 (${sample.x},${sample.y},${sample.z})` : '';
    summaryCn = `室内共有 ${unloadedCells}/${interiorCells.length} 格尚未加载（已核 ${checkedCells} 格）${sampleStr}，请先靠近房屋后再调用 op="inspect_interior" 复核。`;
  } else if (state === 'cluttered') {
    const clutterDesc = summarizeExtraGroupsText(clutterByBlock, clutterBlocks, 8);
    const furnishDesc =
      extraFurnishingCount > 0
        ? `；另有额外摆设 ${extraFurnishingCount} 处（非杂物，请勿误拆）：${summarizeExtraGroupsText(extraFurnishingsByBlock, extraFurnishings, 4)}`
        : '';
    summaryCn = `闭合室内发现 ${obstructionCount} 处蓝图外多余杂物（${clutterDesc}）${furnishDesc}。可用 dig_blocks({ positions: [...] }) 按坐标定向清理多余杂物。`;
  } else {
    const furnishDesc =
      extraFurnishingCount > 0
        ? `；检测到 ${extraFurnishingCount} 处蓝图外实用摆设/家具：${summarizeExtraGroupsText(extraFurnishingsByBlock, extraFurnishings, 6)}`
        : '';
    summaryCn = `闭合室内空间净空良好（已扫描 ${checkedCells} 格，无遗留泥土、脚手架或多余杂物）${furnishDesc}。`;
  }

  return {
    checkScope: 'enclosed_interior_clearance',
    hasInterior: true,
    summary: {
      checkedAt: nowIso,
      state,
      method,
      totalInteriorCells: interiorCells.length,
      checkedCells,
      unloadedCells,
      clearCells,
      clutterCount,
      naturalCount,
      obstructionCount,
      extraFurnishingCount,
      totalExtraCount,
      interiorBounds,
    },
    clutterBlocks,
    extraFurnishings,
    clutterByBlock,
    extraFurnishingsByBlock,
    unloadedCoords,
    summaryCn,
  };
}

function isSafeWorldKey(worldKey: unknown): worldKey is string {
  return (
    typeof worldKey === 'string' &&
    worldKey.length > 0 &&
    worldKey !== '__proto__' &&
    worldKey !== 'constructor' &&
    worldKey !== 'prototype'
  );
}

function assertValidIdentifier(value: string, label: 'entityId' | 'id'): void {
  if (typeof value !== 'string' || !BEHAVIOR_IDENTIFIER_RE.test(value)) {
    throw new Error(
      `Invalid ${label} "${String(value)}": must match ${BEHAVIOR_IDENTIFIER_RE.source}`,
    );
  }
}

function assertContainedPath(rootDir: string, targetPath: string): string {
  const resolvedRoot = resolve(rootDir);
  const resolvedTarget = resolve(targetPath);
  const prefix = resolvedRoot.endsWith(sep) ? resolvedRoot : `${resolvedRoot}${sep}`;
  if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(prefix)) {
    throw new Error(`Path traversal rejected: "${targetPath}" escapes "${rootDir}"`);
  }
  return resolvedTarget;
}

async function atomicWriteFile(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  try {
    await writeFile(tmpPath, content, 'utf8');
    const retryDelays = [15, 45, 90];
    for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
      try {
        await rename(tmpPath, filePath);
        return;
      } catch (err) {
        const code =
          err !== null && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
        if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && attempt < retryDelays.length) {
          await new Promise<void>((r) => setTimeout(r, retryDelays[attempt]!));
          continue;
        }
        throw err;
      }
    }
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

function toSummaryItem(spec: BlueprintSpec): BlueprintSummaryItem {
  return {
    id: spec.id,
    label: spec.label,
    pattern: spec.pattern,
    worldKey: spec.worldKey,
    origin: spec.origin,
    bounds: spec.bounds,
    status: spec.status,
    totalBlocks: spec.blocks.length,
    updatedAt: spec.updatedAt,
    ...(spec.lastIntegrity ? { lastIntegrity: spec.lastIntegrity } : {}),
    ...(spec.designBrief ? { hasDesignBrief: true } : {}),
    ...(spec.generatorCode ? { hasGeneratorCode: true } : {}),
    ...(spec.authorEntityId ? { authorEntityId: spec.authorEntityId } : {}),
    ...(spec.authorName ? { authorName: spec.authorName } : {}),
    ...(typeof spec.revision === 'number' && Number.isFinite(spec.revision)
      ? { revision: Math.max(1, Math.floor(spec.revision)) }
      : {}),
  };
}

/**
 * 持久化蓝图仓库（原子写盘 + 极简内存回退）。
 * 支持按实体隔离（默认单测模式）与按世界共享（`sharedByWorld: true`，同世界多伙伴单一真相 + 存量实体蓝图自动无损迁移）。
 */
export class BlueprintStore {
  readonly #dataDir: string | null;
  readonly #sharedByWorld: boolean;
  readonly #memoryDocs = new Map<string, StoredBlueprintDocument>();
  readonly #locks = new Map<string, Promise<void>>();

  constructor(options: BlueprintStoreOptions = {}) {
    this.#dataDir =
      typeof options.dataDir === 'string' && options.dataDir.trim() !== ''
        ? resolve(options.dataDir)
        : null;
    this.#sharedByWorld = options.sharedByWorld === true;
  }

  get isSharedByWorld(): boolean {
    return this.#sharedByWorld;
  }

  async list(entityId: string, worldKey?: string): Promise<BlueprintStoreSnapshot> {
    assertValidIdentifier(entityId, 'entityId');
    return await this.#withLock(entityId, async () => {
      const doc = await this.#readDoc(entityId);
      const specs: BlueprintSpec[] = [];
      if (typeof worldKey === 'string' && worldKey.trim() !== '') {
        const bucket = doc.worlds[worldKey] ?? {};
        specs.push(...Object.values(bucket));
      } else {
        for (const bucket of Object.values(doc.worlds)) {
          specs.push(...Object.values(bucket));
        }
      }
      specs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return {
        ...(worldKey ? { worldKey } : {}),
        blueprints: specs.map(toSummaryItem),
      };
    });
  }

  async listSpecs(entityId: string, worldKey: string): Promise<readonly BlueprintSpec[]> {
    assertValidIdentifier(entityId, 'entityId');
    return await this.#withLock(entityId, async () => {
      const doc = await this.#readDoc(entityId);
      const bucket = doc.worlds[worldKey] ?? {};
      return Object.values(bucket).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    });
  }

  async get(entityId: string, id: string, worldKey?: string): Promise<BlueprintSpec | null> {
    assertValidIdentifier(entityId, 'entityId');
    if (typeof id !== 'string' || !BEHAVIOR_IDENTIFIER_RE.test(id)) return null;
    return await this.#withLock(entityId, async () => {
      const doc = await this.#readDoc(entityId);
      if (typeof worldKey === 'string' && worldKey.trim() !== '') {
        return doc.worlds[worldKey]?.[id] ?? null;
      }
      for (const bucket of Object.values(doc.worlds)) {
        if (bucket[id]) return bucket[id]!;
      }
      return null;
    });
  }

  async save(
    entityId: string,
    spec: BlueprintSpec,
  ): Promise<
    | {
        readonly ok: true;
        readonly spec: BlueprintSpec;
        readonly overlappingBlueprints?: readonly {
          readonly id: string;
          readonly label: string;
          readonly status: BlueprintStatus;
        }[];
      }
    | { readonly ok: false; readonly error: string }
  > {
    assertValidIdentifier(entityId, 'entityId');
    assertValidIdentifier(spec.id, 'id');
    if (!isSafeWorldKey(spec.worldKey)) {
      return { ok: false, error: '非法 worldKey' };
    }
    return await this.#withLock(entityId, async () => {
      const doc = await this.#readDoc(entityId, { strict: true });
      const bucket: Readonly<Record<string, BlueprintSpec>> = doc.worlds[spec.worldKey] ?? Object.create(null);
      const existing = bucket[spec.id];
      if (!existing && Object.keys(bucket).length >= MAX_BLUEPRINTS_PER_WORLD) {
        return {
          ok: false,
          error: `当前世界蓝图数已达上限（${MAX_BLUEPRINTS_PER_WORLD} 张），请先 delete 淘汰不再需要的旧蓝图`,
        };
      }
      const overlappingBlueprints: {
        readonly id: string;
        readonly label: string;
        readonly status: BlueprintStatus;
      }[] = [];
      for (const other of Object.values(bucket)) {
        if (other.id === spec.id || other.status === 'demolished') continue;
        const overlaps =
          spec.bounds.min.x <= other.bounds.max.x &&
          spec.bounds.max.x >= other.bounds.min.x &&
          spec.bounds.min.y <= other.bounds.max.y &&
          spec.bounds.max.y >= other.bounds.min.y &&
          spec.bounds.min.z <= other.bounds.max.z &&
          spec.bounds.max.z >= other.bounds.min.z;
        if (overlaps) {
          overlappingBlueprints.push({ id: other.id, label: other.label, status: other.status });
        }
      }
      const existingRev =
        typeof existing?.revision === 'number' && Number.isFinite(existing.revision) && existing.revision >= 1
          ? Math.floor(existing.revision)
          : existing
            ? 1
            : 0;
      const requestedRev =
        typeof spec.revision === 'number' && Number.isFinite(spec.revision) && spec.revision >= 1
          ? Math.floor(spec.revision)
          : 0;
      const nextRevision = Math.max(1, existing ? existingRev + 1 : 1, requestedRev);
      const authorEntityId =
        typeof spec.authorEntityId === 'string' && spec.authorEntityId.trim() !== ''
          ? spec.authorEntityId.trim()
          : existing?.authorEntityId ?? entityId;
      const authorName =
        typeof spec.authorName === 'string' && spec.authorName.trim() !== ''
          ? spec.authorName.trim()
          : existing?.authorName;
      const nextSpec: BlueprintSpec = {
        ...spec,
        createdAt: existing?.createdAt ?? spec.createdAt,
        updatedAt: spec.updatedAt,
        authorEntityId,
        ...(authorName !== undefined ? { authorName } : {}),
        revision: nextRevision,
      };
      doc.worlds[spec.worldKey] = { ...bucket, [spec.id]: nextSpec };
      await this.#writeDoc(entityId, doc);
      return {
        ok: true,
        spec: nextSpec,
        ...(overlappingBlueprints.length > 0 ? { overlappingBlueprints } : {}),
      };
    });
  }

  async updateIntegrity(
    entityId: string,
    id: string,
    worldKey: string,
    summary: BlueprintIntegritySummary,
    status: BlueprintStatus,
    markCompleted = false,
  ): Promise<BlueprintSpec | null> {
    assertValidIdentifier(entityId, 'entityId');
    if (!BEHAVIOR_IDENTIFIER_RE.test(id) || !isSafeWorldKey(worldKey)) return null;
    return await this.#withLock(entityId, async () => {
      const doc = await this.#readDoc(entityId, { strict: true });
      const bucket = doc.worlds[worldKey];
      const existing = bucket?.[id];
      if (!existing) return null;
      const canMarkCompleted = summary.state !== 'unloaded' && (markCompleted || status === 'completed');
      const next: BlueprintSpec = {
        ...existing,
        status,
        everCompleted: existing.everCompleted || canMarkCompleted,
        updatedAt: summary.checkedAt,
        lastIntegrity: summary,
      };
      doc.worlds[worldKey] = { ...bucket, [id]: next };
      await this.#writeDoc(entityId, doc);
      return next;
    });
  }

  async remove(
    entityId: string,
    id: string,
    worldKey?: string,
  ): Promise<{ readonly ok: true; readonly removed: boolean }> {
    assertValidIdentifier(entityId, 'entityId');
    if (typeof id !== 'string' || !BEHAVIOR_IDENTIFIER_RE.test(id)) {
      return { ok: true, removed: false };
    }
    return await this.#withLock(entityId, async () => {
      const doc = await this.#readDoc(entityId, { strict: true });
      let removed = false;
      if (typeof worldKey === 'string' && worldKey.trim() !== '') {
        if (!isSafeWorldKey(worldKey)) {
          return { ok: true, removed: false };
        }
        const bucket = doc.worlds[worldKey];
        if (bucket && bucket[id]) {
          delete bucket[id];
          removed = true;
        }
      } else {
        for (const bucket of Object.values(doc.worlds)) {
          if (bucket[id]) {
            delete bucket[id];
            removed = true;
          }
        }
      }
      if (removed) {
        await this.#writeDoc(entityId, doc);
      }
      return { ok: true, removed };
    });
  }

  #lockKey(entityId: string): string {
    return this.#sharedByWorld ? '__shared_world__' : entityId;
  }

  #filePath(entityId: string): string {
    if (this.#sharedByWorld) {
      return assertContainedPath(this.#dataDir!, join(this.#dataDir!, 'mc-world-blueprints.json'));
    }
    const entitiesDir = join(this.#dataDir!, 'entities');
    return assertContainedPath(entitiesDir, join(entitiesDir, entityId, 'mc-blueprints.json'));
  }

  #legacyEntityFilePath(entityDirName: string): string {
    const entitiesDir = join(this.#dataDir!, 'entities');
    return assertContainedPath(entitiesDir, join(entitiesDir, entityDirName, 'mc-blueprints.json'));
  }

  #parseRawDocument(
    raw: string,
    label: string,
    strict: boolean,
  ): StoredBlueprintDocument | null {
    try {
      const parsed = JSON.parse(raw) as Partial<StoredBlueprintDocument>;
      if (parsed && typeof parsed === 'object' && parsed.worlds && typeof parsed.worlds === 'object') {
        const safeWorlds = Object.create(null) as Record<string, Record<string, BlueprintSpec>>;
        for (const [k, v] of Object.entries(parsed.worlds)) {
          if (!isSafeWorldKey(k) || !v || typeof v !== 'object') continue;
          const safeBucket = Object.create(null) as Record<string, BlueprintSpec>;
          for (const [bpId, bpVal] of Object.entries(v)) {
            if (!BEHAVIOR_IDENTIFIER_RE.test(bpId) || !bpVal || typeof bpVal !== 'object') continue;
            safeBucket[bpId] = bpVal;
          }
          safeWorlds[k] = safeBucket;
        }
        const migratedEntities = Array.isArray(parsed.migratedEntities)
          ? parsed.migratedEntities.filter((e): e is string => typeof e === 'string' && e.trim() !== '')
          : undefined;
        return {
          version: typeof parsed.version === 'number' ? parsed.version : 1,
          worlds: safeWorlds,
          ...(migratedEntities !== undefined ? { migratedEntities } : {}),
        };
      }
      if (strict) {
        throw new Error(`Invalid blueprint manifest structure for ${label}.`);
      }
    } catch (err) {
      if (strict) throw err;
    }
    return null;
  }

  async #mergeLegacyEntityBlueprints(
    doc: StoredBlueprintDocument,
    sharedExisted: boolean,
  ): Promise<{ readonly changed: boolean; readonly hasAnyBlueprint: boolean }> {
    if (this.#dataDir === null) return { changed: false, hasAnyBlueprint: false };
    const entitiesDir = join(this.#dataDir, 'entities');
    let dirEntries;
    try {
      dirEntries = await readdir(entitiesDir, { withFileTypes: true });
    } catch {
      return { changed: false, hasAnyBlueprint: Object.keys(doc.worlds).length > 0 };
    }

    const migratedSet = new Set<string>(doc.migratedEntities ?? []);
    let importedAny = false;
    let addedMigratedMarker = false;

    for (const entry of dirEntries) {
      if (!entry.isDirectory()) continue;
      const legacyId = entry.name;
      if (!BEHAVIOR_IDENTIFIER_RE.test(legacyId) || migratedSet.has(legacyId)) continue;

      let legacyRaw: string;
      try {
        legacyRaw = await readFile(this.#legacyEntityFilePath(legacyId), 'utf8');
      } catch {
        continue;
      }

      const legacyDoc = this.#parseRawDocument(legacyRaw, `legacy entity "${legacyId}"`, false);
      if (legacyDoc === null) continue;

      for (const [wKey, legacyBucket] of Object.entries(legacyDoc.worlds)) {
        if (!isSafeWorldKey(wKey)) continue;
        let targetBucket = doc.worlds[wKey];
        if (!targetBucket) {
          targetBucket = Object.create(null) as Record<string, BlueprintSpec>;
          doc.worlds[wKey] = targetBucket;
        }
        for (const [bpId, legacySpec] of Object.entries(legacyBucket)) {
          if (!BEHAVIOR_IDENTIFIER_RE.test(bpId)) continue;
          const normalizedSpec: BlueprintSpec = {
            ...legacySpec,
            authorEntityId:
              typeof legacySpec.authorEntityId === 'string' && legacySpec.authorEntityId.trim() !== ''
                ? legacySpec.authorEntityId
                : legacyId,
            revision:
              typeof legacySpec.revision === 'number' && Number.isFinite(legacySpec.revision) && legacySpec.revision >= 1
                ? Math.floor(legacySpec.revision)
                : 1,
          };
          const existing = targetBucket[bpId];
          if (!existing) {
            targetBucket[bpId] = normalizedSpec;
            importedAny = true;
          } else if (!sharedExisted && String(normalizedSpec.updatedAt || '') > String(existing.updatedAt || '')) {
            targetBucket[bpId] = normalizedSpec;
            importedAny = true;
          }
        }
      }

      migratedSet.add(legacyId);
      addedMigratedMarker = true;
    }

    const hasAnyBlueprint = Object.values(doc.worlds).some((b) => Object.keys(b).length > 0);
    if (importedAny || addedMigratedMarker) {
      doc.version = Math.max(doc.version, 2);
      doc.migratedEntities = [...migratedSet].sort();
      return { changed: true, hasAnyBlueprint };
    }
    return { changed: false, hasAnyBlueprint };
  }

  async #readDoc(
    entityId: string,
    options?: { readonly strict?: boolean },
  ): Promise<StoredBlueprintDocument> {
    const makeEmptyDoc = (): StoredBlueprintDocument => ({
      version: this.#sharedByWorld ? 2 : 1,
      worlds: Object.create(null) as Record<string, Record<string, BlueprintSpec>>,
    });
    if (this.#dataDir === null) {
      return this.#memoryDocs.get(this.#lockKey(entityId)) ?? makeEmptyDoc();
    }
    let raw: string | null = null;
    try {
      raw = await readFile(this.#filePath(entityId), 'utf8');
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code !== 'ENOENT') {
        if (options?.strict === true) throw err;
        return makeEmptyDoc();
      }
    }

    const sharedExisted = raw !== null;
    const doc =
      raw !== null
        ? (this.#parseRawDocument(
            raw,
            this.#sharedByWorld ? 'shared world blueprints' : `entity "${entityId}"`,
            options?.strict === true,
          ) ?? makeEmptyDoc())
        : makeEmptyDoc();

    if (this.#sharedByWorld) {
      const merged = await this.#mergeLegacyEntityBlueprints(doc, sharedExisted);
      if (merged.changed && (sharedExisted || merged.hasAnyBlueprint)) {
        try {
          await this.#writeDoc(entityId, doc);
        } catch (err) {
          if (options?.strict === true) throw err;
        }
      }
    }

    return doc;
  }

  async #writeDoc(entityId: string, doc: StoredBlueprintDocument): Promise<void> {
    if (this.#dataDir === null) {
      this.#memoryDocs.set(this.#lockKey(entityId), doc);
      return;
    }
    await atomicWriteFile(this.#filePath(entityId), `${JSON.stringify(doc, null, 2)}\n`);
  }

  async #withLock<T>(entityId: string, task: () => Promise<T>): Promise<T> {
    const key = this.#lockKey(entityId);
    const prev = this.#locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((res) => {
      release = res;
    });
    const chained = prev.then(() => next);
    this.#locks.set(key, chained);
    await prev;
    try {
      return await task();
    } finally {
      release();
      if (this.#locks.get(key) === chained) {
        this.#locks.delete(key);
      }
    }
  }
}

export function isArtificialPlayerEditBlock(rawName: string): boolean {
  const n = normalizeMcBlockName(rawName);
  if (!n || isNonSolidOrFoliage(n)) return false;
  if (isInteriorFurnishingBlock(n)) return true;
  if (UTILITY_EXACT_BLOCKS.has(n)) return true;
  if (
    n === 'bricks' ||
    n === 'bookshelf' ||
    n === 'chiseled_bookshelf' ||
    n === 'hay_block' ||
    n === 'tinted_glass' ||
    n === 'glass' ||
    n === 'glass_pane' ||
    n === 'iron_bars' ||
    n === 'chain' ||
    n === 'bell' ||
    n === 'jukebox' ||
    n === 'cauldron' ||
    n === 'water_cauldron' ||
    n === 'composter' ||
    n === 'scaffolding'
  ) {
    return true;
  }
  return (
    n.endsWith('_planks') ||
    n.endsWith('_stairs') ||
    n.endsWith('_slab') ||
    n.endsWith('_door') ||
    n.endsWith('_trapdoor') ||
    n.endsWith('_fence') ||
    n.endsWith('_fence_gate') ||
    n.endsWith('_wall') ||
    n.endsWith('_bricks') ||
    n.endsWith('_glass') ||
    n.endsWith('_glass_pane') ||
    n.endsWith('_wool') ||
    n.endsWith('_concrete') ||
    n.endsWith('_terracotta') ||
    n.endsWith('_glazed_terracotta') ||
    n.startsWith('stripped_') ||
    n.startsWith('polished_') ||
    n.startsWith('smooth_') ||
    n.startsWith('chiseled_') ||
    n.startsWith('cut_') ||
    n.startsWith('waxed_') ||
    n.includes('copper')
  );
}

export interface AdoptLiveBlueprintResult {
  readonly ok: true;
  readonly spec: BlueprintSpec;
  readonly adoptedReplaced: number;
  readonly adoptedAdded: number;
  readonly adoptedRemoved: number;
  readonly unloadedSkipped: number;
  readonly summaryCn: string;
}

export function adoptLiveWorldIntoBlueprint(
  bot: McBotLike | null | undefined,
  blueprint: BlueprintSpec,
  options?: {
    readonly adoptMissingAsRemoved?: boolean;
    readonly isSelfPlaced?: (pos: BlockPos, actualName?: string | null) => boolean;
    readonly isPlayerTouched?: (pos: BlockPos) => BlueprintPlayerTouchRecord | null;
    readonly worldBlueprints?: readonly BlueprintSpec[];
    readonly nowIso?: string;
  },
): AdoptLiveBlueprintResult | { readonly ok: false; readonly reason: string; readonly detail: string } {
  if (!bot || typeof bot.blockAt !== 'function') {
    return { ok: false, reason: 'bot_unavailable', detail: '当前未连接游戏世界，无法从实景同步蓝图' };
  }
  const nowIso = options?.nowIso ?? new Date().toISOString();
  const adoptMissingAsRemoved = options?.adoptMissingAsRemoved === true;
  let adoptedReplaced = 0;
  let adoptedAdded = 0;
  let adoptedRemoved = 0;
  let unloadedSkipped = 0;

  const extractLiveProps = (blk: McBlockView): {
    readonly facing?: BlueprintFacing;
    readonly half?: 'top' | 'bottom';
    readonly axis?: BlockAxis;
    readonly face?: BlockAttachFace;
  } => {
    const props = readRawBlockProps(blk);
    if (!props) return {};
    const facing = parseDirection(props['facing']);
    const half = parseHalf(props['half']);
    const axis = parseAxis(props['axis']);
    const face = parseFace(props['face']);
    return {
      ...(facing ? { facing } : {}),
      ...(half ? { half } : {}),
      ...(axis ? { axis } : {}),
      ...(face ? { face } : {}),
    };
  };

  const inferRoleForAdoptedBlock = (normName: string): BlueprintBlockRole => {
    if (normName === 'farmland') return 'farmland';
    if (isWaterBlock(normName)) return 'water';
    if (isFenceGateBlock(normName)) return 'fence_gate';
    if (isFenceBlock(normName)) return 'fence';
    if (isDoorBlockName(normName)) return 'door';
    if (isTorchBlock(normName)) return 'torch';
    if (isGlassLike(normName)) return 'window';
    if (isInteriorFurnishingBlock(normName) || UTILITY_EXACT_BLOCKS.has(normName)) return 'furnishing';
    if (normName.endsWith('_stairs') || normName.endsWith('_slab')) return 'roof';
    return 'wall';
  };

  const nextBlocks: BlueprintBlockSpec[] = [];
  const nextBlockKeys = new Set<string>();
  const { supersededBlockOwners, supersededAirOwners } = buildBlueprintSupersedingIndex(
    blueprint,
    options?.worldBlueprints,
  );

  for (const spec of blueprint.blocks) {
    if (supersededBlockOwners.has(posKey(spec))) {
      nextBlocks.push(spec);
      nextBlockKeys.add(posKey(spec));
      continue;
    }
    const rawBlk = safeBlockAt(bot, spec);
    if (rawBlk === null) {
      unloadedSkipped += 1;
      nextBlocks.push(spec);
      nextBlockKeys.add(posKey(spec));
      continue;
    }
    const actual = normalizeMcBlockName(rawBlk.name);
    const touch = options?.isPlayerTouched?.(spec) ?? null;

    if (isNonSolidOrFoliage(actual)) {
      if (adoptMissingAsRemoved || touch?.action === 'removed') {
        adoptedRemoved += 1;
        continue;
      }
      nextBlocks.push(spec);
      nextBlockKeys.add(posKey(spec));
      continue;
    }

    const expectedNorm = normalizeMcBlockName(spec.itemName);
    const liveProps = extractLiveProps(rawBlk);
    const sameBlock = actual === expectedNorm;
    const sameOrient =
      (spec.facing ?? '') === (liveProps.facing ?? '') &&
      (spec.half ?? '') === (liveProps.half ?? '') &&
      (spec.axis ?? '') === (liveProps.axis ?? '') &&
      (spec.face ?? '') === (liveProps.face ?? '');

    if (!sameBlock || !sameOrient) {
      const shouldAdopt =
        touch !== null ||
        isArtificialPlayerEditBlock(actual) ||
        options?.isSelfPlaced?.(spec, actual) === false;
      if (shouldAdopt) {
        const adoptedItem = actual === 'wall_torch' ? 'torch' : actual === 'soul_wall_torch' ? 'soul_torch' : actual;
        const adoptedRole = sameBlock ? spec.role : (isInteriorFurnishingBlock(adoptedItem) ? 'furnishing' : spec.role);
        const adoptedSpec: BlueprintBlockSpec = {
          x: spec.x,
          y: spec.y,
          z: spec.z,
          role: adoptedRole,
          itemName: adoptedItem,
          acceptGroup: inferAcceptGroup(adoptedItem, adoptedRole, false),
          ...(liveProps.facing ? { facing: liveProps.facing } : {}),
          ...(liveProps.half ? { half: liveProps.half } : {}),
          ...(liveProps.axis ? { axis: liveProps.axis } : {}),
          ...(liveProps.face ? { face: liveProps.face } : {}),
        };
        nextBlocks.push(adoptedSpec);
        nextBlockKeys.add(posKey(adoptedSpec));
        adoptedReplaced += 1;
        continue;
      }
    }

    nextBlocks.push(spec);
    nextBlockKeys.add(posKey(spec));
  }

  const nextReservedAir: BlueprintAirSpec[] = [];
  for (const air of blueprint.reservedAir) {
    if (supersededAirOwners.has(posKey(air))) {
      nextReservedAir.push(air);
      continue;
    }
    const rawBlk = safeBlockAt(bot, air);
    if (rawBlk === null) {
      nextReservedAir.push(air);
      continue;
    }
    const actual = normalizeMcBlockName(rawBlk.name);
    if (isNonSolidOrFoliage(actual)) {
      nextReservedAir.push(air);
      continue;
    }
    const touch = options?.isPlayerTouched?.(air) ?? null;
    const isAddedDecor =
      touch?.action === 'added' ||
      touch?.action === 'replaced' ||
      (isArtificialPlayerEditBlock(actual) && options?.isSelfPlaced?.(air, actual) === false);
    if (isAddedDecor && !nextBlockKeys.has(posKey(air))) {
      const adoptedItem = actual === 'wall_torch' ? 'torch' : actual === 'soul_wall_torch' ? 'soul_torch' : actual;
      const adoptedRole = inferRoleForAdoptedBlock(adoptedItem);
      const liveProps = extractLiveProps(rawBlk);
      const addedSpec: BlueprintBlockSpec = {
        x: air.x,
        y: air.y,
        z: air.z,
        role: adoptedRole,
        itemName: adoptedItem,
        acceptGroup: inferAcceptGroup(adoptedItem, adoptedRole, false),
        ...(liveProps.facing ? { facing: liveProps.facing } : {}),
        ...(liveProps.half ? { half: liveProps.half } : {}),
        ...(liveProps.axis ? { axis: liveProps.axis } : {}),
        ...(liveProps.face ? { face: liveProps.face } : {}),
      };
      nextBlocks.push(addedSpec);
      nextBlockKeys.add(posKey(addedSpec));
      adoptedAdded += 1;
      continue;
    }
    nextReservedAir.push(air);
  }

  const bounds = computeBounds(nextBlocks.length > 0 ? nextBlocks : blueprint.blocks, blueprint.origin);
  const updatedSpec: BlueprintSpec = {
    ...blueprint,
    blocks: nextBlocks,
    reservedAir: nextReservedAir,
    bounds,
    asciiPreview: renderBlueprintAsciiPreview(nextBlocks, nextReservedAir),
    updatedAt: nowIso,
  };

  const parts: string[] = [];
  if (adoptedReplaced > 0) parts.push(`同步替换/朝向调整 ${adoptedReplaced} 格`);
  if (adoptedAdded > 0) parts.push(`吸收新增家具/装饰 ${adoptedAdded} 格`);
  if (adoptedRemoved > 0) parts.push(`同步拆除留空 ${adoptedRemoved} 格`);
  if (unloadedSkipped > 0) parts.push(`跳过未加载 ${unloadedSkipped} 格`);
  const summaryCn =
    parts.length > 0
      ? `已将实景改动同步至蓝图「${blueprint.label}」(${blueprint.id})：${parts.join('，')}。`
      : `蓝图「${blueprint.label}」(${blueprint.id}) 与当前实景无待吸收的主人改动。`;

  return {
    ok: true,
    spec: updatedSpec,
    adoptedReplaced,
    adoptedAdded,
    adoptedRemoved,
    unloadedSkipped,
    summaryCn,
  };
}

export function serializeJsonSafe<T>(value: T): Json {
  return JSON.parse(JSON.stringify(value)) as Json;
}
