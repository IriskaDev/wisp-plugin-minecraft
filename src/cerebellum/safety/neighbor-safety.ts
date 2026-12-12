/**
 * 五向邻接安全检查（移植 Baritone `avoidAdjacentBreaking` 语义）。
 *
 * 检查目标 `(x, y, z)` 的正上 `(0,+1,0)` 与四邻 `(±1,0,0), (0,0,±1)`：
 *   1. 正上流体（`water` / `lava` / `waterlogged` / 4 种水生植物 / `bubble_column`）-> `'adjacent_fluid'`；
 *   2. 四邻水源 / 岩浆 / 非瀑布流动水 / `waterlogged` / 水生植物 / 气泡柱 -> `'adjacent_fluid'`；
 *   3. 四邻下方无支撑的重力方块 -> `'adjacent_falling'`；
 *   4. 正上未预清理的连续重力方块柱 -> `'overhead_falling'`（在允许累加柱体代价的模式下
 *      返回 `extraBreakColumn` 供上层累加代价，若柱顶压水/岩浆仍拦截为 `'adjacent_fluid'`）。
 */

import { readBlockProperties } from '../../primitives/world.js';
import type {
  BlockPos,
  BlockSemantics,
  BlockSemanticsAdapterLike,
  DigProtectionDecision,
  McBlockView,
  McBotLike,
} from '../types.js';
import { FALLBACK_BLOCK_SEMANTICS_ADAPTER, toIntBlockPos } from './footing-guard.js';

const CARDINAL_OFFSETS: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

const LAVA_FLUID_NAMES: ReadonlySet<string> = new Set(['lava', 'flowing_lava']);

const NON_FLUID_HEAT_NAMES: ReadonlySet<string> = new Set([
  'fire',
  'soul_fire',
  'magma_block',
  'campfire',
  'soul_campfire',
]);

const WATER_PLANT_NAMES: ReadonlySet<string> = new Set([
  'seagrass',
  'tall_seagrass',
  'kelp',
  'kelp_plant',
]);

const DAMAGING_FALLING_NAMES: ReadonlySet<string> = new Set([
  'anvil',
  'chipped_anvil',
  'damaged_anvil',
]);

function blockPosKey(pos: BlockPos): string {
  return `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
}

function isFluidHazard(semantics: BlockSemantics): boolean {
  if (LAVA_FLUID_NAMES.has(semantics.name)) return true;
  if (
    semantics.isWaterLike ||
    semantics.isBubbleColumn ||
    semantics.isWaterloggedSolid ||
    WATER_PLANT_NAMES.has(semantics.name)
  ) {
    return true;
  }
  return semantics.isFluid && !NON_FLUID_HEAT_NAMES.has(semantics.name);
}

function parseNumericProp(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function parseBoolProp(raw: unknown): boolean {
  return raw === true || raw === 'true' || raw === 1 || raw === '1';
}

/**
 * 判定四邻水体是否为不会侧溢的纯垂直瀑布流：
 *   - 岩浆、含水固体块、气泡柱、4 种含水植物、水方块源头（`level === 0` 或缺省 `water`）均不可豁免；
 *   - `level >= 8` 或 `falling === true` 且正下方非实心承托块时视为瀑布；
 *   - 无属性 `flowing_water` 仅当正上方为水且正下方为非实心水/空气柱时视为瀑布，否则按横向流动水拦截。
 */
function isSafeVerticalWaterfall(
  bot: McBotLike,
  adapter: BlockSemanticsAdapterLike,
  block: McBlockView,
  semantics: BlockSemantics,
  pos: BlockPos,
): boolean {
  if (LAVA_FLUID_NAMES.has(semantics.name)) return false;
  if (
    semantics.isBubbleColumn ||
    semantics.isWaterloggedSolid ||
    WATER_PLANT_NAMES.has(semantics.name)
  ) {
    return false;
  }

  const props = readBlockProperties(block);
  const rawLevel =
    props !== null && props['level'] !== undefined
      ? props['level']
      : Reflect.get(block as object, 'level');
  const rawFalling =
    props !== null && props['falling'] !== undefined
      ? props['falling']
      : Reflect.get(block as object, 'falling');

  const level = parseNumericProp(rawLevel);
  const falling = parseBoolProp(rawFalling);

  // 水源块（level === 0）必侧流
  if (level === 0) return false;

  // 若正下方为实心/可站方块，即使是垂直水流也会在当前高度向四周溅开扩散
  const below = adapter.readAt(bot, { x: pos.x, y: pos.y - 1, z: pos.z });
  if (
    below.block !== null &&
    (below.semantics.isSolidFloor || below.semantics.isStandable)
  ) {
    return false;
  }

  // MC 1.13+ 垂直下落流（level 8..15）或显式 falling=true
  if ((level !== null && level >= 8) || falling) {
    return true;
  }

  // 横向流动水（level 1..7）一律视为非瀑布流动水
  if (level !== null && level >= 1 && level <= 7) {
    return false;
  }

  // 既无 level 又无 falling 的 `water` 视为静止水源
  if (semantics.name !== 'flowing_water') {
    return false;
  }

  // 无属性 `flowing_water` 仅在上下明确构成垂直落水柱（上水下非实心且已加载）时放行
  const above = adapter.readAt(bot, { x: pos.x, y: pos.y + 1, z: pos.z });
  return (
    above.block !== null &&
    above.semantics.isWaterLike &&
    below.block !== null &&
    !below.semantics.isSolidFloor &&
    !below.semantics.isStandable
  );
}

export interface NeighborSafetyOptions {
  /** 已经预先纳入清理队列、不会意外引落的方块坐标列表。 */
  readonly preclearedPositions?: readonly BlockPos[];
  /** 是否允许在安全条件下放行正上重力块柱并返回 `extraBreakColumn` 供上层累加代价。 */
  readonly allowOverheadColumn?: boolean;
  /** 正上连续重力块柱探测上限（默认 16）。 */
  readonly maxOverheadColumn?: number;
  /** 仅用于 `water_ice_escape` 破冰顶盖时忽略四邻水体（仍严格拦岩浆与正上流体）。 */
  readonly ignoreSideWater?: boolean;
}

export interface NeighborSafetyInspection {
  readonly decision: DigProtectionDecision;
  readonly extraBreakColumn: readonly BlockPos[];
}

export interface FiveNeighborSafetyOptions {
  readonly adapter?: BlockSemanticsAdapterLike;
  readonly defaultMaxOverheadColumn?: number;
  readonly extraColumnPenaltyStep?: number;
}

/**
 * 五向邻接安全校验器（正上 + 四向水平邻格）。
 */
export class FiveNeighborSafety {
  readonly #adapter: BlockSemanticsAdapterLike;
  readonly #defaultMaxOverheadColumn: number;
  readonly #extraColumnPenaltyStep: number;

  constructor(options: FiveNeighborSafetyOptions = {}) {
    this.#adapter = options.adapter ?? FALLBACK_BLOCK_SEMANTICS_ADAPTER;
    const maxCol = options.defaultMaxOverheadColumn ?? 16;
    this.#defaultMaxOverheadColumn =
      Number.isFinite(maxCol) && maxCol >= 1 ? Math.floor(maxCol) : 16;
    const step = options.extraColumnPenaltyStep ?? 0.5;
    this.#extraColumnPenaltyStep = Number.isFinite(step) && step >= 0 ? step : 0.5;
  }

  /** 执行完整五向安全检查，同时返回探测到的正上连续重力块柱供上层分析或累加代价。 */
  inspect(
    bot: McBotLike,
    pos: BlockPos,
    options: NeighborSafetyOptions = {},
  ): NeighborSafetyInspection {
    if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) {
      return {
        decision: { allowed: false, reason: 'world_unloaded', detail: '目标坐标非有限数值' },
        extraBreakColumn: [],
      };
    }

    const bpos = toIntBlockPos(pos);
    const preclearedSet = new Set<string>();
    if (options.preclearedPositions !== undefined) {
      for (const p of options.preclearedPositions) {
        preclearedSet.add(blockPosKey(p));
      }
    }

    // 1. 检查正上方 (0, +1, 0) 流体 / 含水块
    const abovePos: BlockPos = { x: bpos.x, y: bpos.y + 1, z: bpos.z };
    const above = this.#adapter.readAt(bot, abovePos);
    if (above.block !== null && isFluidHazard(above.semantics)) {
      return {
        decision: {
          allowed: false,
          reason: 'adjacent_fluid',
          detail: `正上方 (${abovePos.x},${abovePos.y},${abovePos.z}) 存在流体或含水危险块（${above.semantics.name}）`,
        },
        extraBreakColumn: [],
      };
    }

    // 2. 检查四邻 (±1,0,0), (0,0,±1) 流体 / 水源 / 岩浆 / 非瀑布流动水
    for (const [dx, dz] of CARDINAL_OFFSETS) {
      const sidePos: BlockPos = { x: bpos.x + dx, y: bpos.y, z: bpos.z + dz };
      const side = this.#adapter.readAt(bot, sidePos);
      if (side.block === null || !isFluidHazard(side.semantics)) {
        continue;
      }

      if (LAVA_FLUID_NAMES.has(side.semantics.name)) {
        return {
          decision: {
            allowed: false,
            reason: 'adjacent_fluid',
            detail: `邻格 (${sidePos.x},${sidePos.y},${sidePos.z}) 存在岩浆（${side.semantics.name}）`,
          },
          extraBreakColumn: [],
        };
      }

      if (options.ignoreSideWater === true) {
        continue;
      }

      if (!isSafeVerticalWaterfall(bot, this.#adapter, side.block, side.semantics, sidePos)) {
        return {
          decision: {
            allowed: false,
            reason: 'adjacent_fluid',
            detail: `邻格 (${sidePos.x},${sidePos.y},${sidePos.z}) 存在水源或非瀑布流动水/含水块（${side.semantics.name}）`,
          },
          extraBreakColumn: [],
        };
      }
    }

    // 3. 检查四邻下方无支撑的重力方块
    for (const [dx, dz] of CARDINAL_OFFSETS) {
      const sidePos: BlockPos = { x: bpos.x + dx, y: bpos.y, z: bpos.z + dz };
      const side = this.#adapter.readAt(bot, sidePos);
      if (side.block === null || !side.semantics.isFalling) {
        continue;
      }
      const sideBelow = this.#adapter.readAt(bot, { x: sidePos.x, y: sidePos.y - 1, z: sidePos.z });
      if (
        sideBelow.block !== null &&
        !sideBelow.semantics.isSolidFloor &&
        !sideBelow.semantics.isStandable
      ) {
        return {
          decision: {
            allowed: false,
            reason: 'adjacent_falling',
            detail: `邻格 (${sidePos.x},${sidePos.y},${sidePos.z}) 重力方块 ${side.semantics.name} 下方无支撑（${sideBelow.semantics.name}）`,
          },
          extraBreakColumn: [],
        };
      }
    }

    // 4. 收集正上方连续重力方块柱（跳过或过滤已预清理坐标）
    const maxColumn = Math.max(
      1,
      Math.floor(options.maxOverheadColumn ?? this.#defaultMaxOverheadColumn),
    );
    const rawColumn: BlockPos[] = [];
    let hasDamagingAnvil = false;
    let fluidAboveColumn: string | null = null;
    let columnExceededLimit = false;

    for (let dy = 1; dy <= maxColumn + 1; dy += 1) {
      const probePos: BlockPos = { x: bpos.x, y: bpos.y + dy, z: bpos.z };
      const probe = this.#adapter.readAt(bot, probePos);
      if (probe.block === null) {
        break;
      }
      if (!probe.semantics.isFalling) {
        if (rawColumn.length > 0 && isFluidHazard(probe.semantics)) {
          fluidAboveColumn = probe.semantics.name;
        }
        break;
      }
      if (dy > maxColumn) {
        columnExceededLimit = true;
        break;
      }
      rawColumn.push(probePos);
      if (DAMAGING_FALLING_NAMES.has(probe.semantics.name)) {
        hasDamagingAnvil = true;
      }
    }

    const unpreclearedColumn = rawColumn.filter((p) => !preclearedSet.has(blockPosKey(p)));
    if (unpreclearedColumn.length === 0) {
      return {
        decision: { allowed: true, penaltyMultiplier: 1 },
        extraBreakColumn: [],
      };
    }

    if (fluidAboveColumn !== null) {
      return {
        decision: {
          allowed: false,
          reason: 'adjacent_fluid',
          detail: `正上方重力块柱顶部存在流体（${fluidAboveColumn}），引落会导致灌水/岩浆`,
        },
        extraBreakColumn: unpreclearedColumn,
      };
    }

    if (hasDamagingAnvil || columnExceededLimit) {
      return {
        decision: {
          allowed: false,
          reason: 'overhead_falling',
          detail: hasDamagingAnvil
            ? '正上方存在会造成砸伤的铁砧重力块'
            : `正上方重力块柱高度超过上限 ${maxColumn}`,
        },
        extraBreakColumn: unpreclearedColumn,
      };
    }

    if (options.allowOverheadColumn === true) {
      const penaltyMultiplier = 1 + unpreclearedColumn.length * this.#extraColumnPenaltyStep;
      return {
        decision: {
          allowed: true,
          penaltyMultiplier,
          extraBreakColumn: unpreclearedColumn,
        },
        extraBreakColumn: unpreclearedColumn,
      };
    }

    return {
      decision: {
        allowed: false,
        reason: 'overhead_falling',
        detail: `正上方存在 ${unpreclearedColumn.length} 格未预清理重力方块`,
      },
      extraBreakColumn: unpreclearedColumn,
    };
  }

  /** 执行五向邻接安全检查并返回标准 `DigProtectionDecision`。 */
  check(
    bot: McBotLike,
    pos: BlockPos,
    options: NeighborSafetyOptions = {},
  ): DigProtectionDecision {
    return this.inspect(bot, pos, options).decision;
  }
}
