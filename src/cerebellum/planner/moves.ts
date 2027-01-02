/**
 * Cerebellum v2 Layer 3 · 3D 跨版本动作生成器（`MoveGenerator`）。
 *
 * 覆盖核心动作与硬约束：
 *   1. 深水上浮与登岸：`y_surf` 定义在表层可游水格（上方非水、可穿且非冰）；水下内部格禁止盲目横游，
 *      统一经 `water_pillar_up` 垂升至水面（当 `options.allowFragileIceBreak === true` 且头顶为
 *      自然 `ice`/`frosted_ice` 时经 `DigSafetyEvaluator` 放行后破 1×1 自然冰洞）；仅在头顶被阻（贴顶）时
 *      允许带 `DEEP_WATER_HORIZ_PENALTY` 侧游寻洞；表层水格 `traverse` 上同高岸边或 `water_exit_ascend`
 *      按严格整数 `+1` 跨上实心干岸/冰边（完全绕开 `water.shapes` 断层）；
 *   2. 4 种水草（`seagrass`/`tall_seagrass`/`kelp`/`kelp_plant`）视作正常可游水体，`bubble_column` 与
 *      `isWaterloggedSolid` 严格避让/阻挡；
 *   3. 门洞与受控开关门：木门/栅栏门正交居中 `0.59375`/`0.40625` 穿过（禁门格斜切）；
 *      `allowOpenDoors` 开启时对关闭的木门/栅栏门生成低代价 `open_door` 步（铁门拒开）；
 *   4. 受控挖通道与廉价搭桥：全部 `break` 必须经过 `DigSafetyEvaluator.checkCanDig` +
 *      `ToolMiningAdapter.profileFor`；`allowPlace` 仅用 `CHEAP_SCAFFOLD_BLOCKS` 在合法
 *      `canPlaceAgainst` 面上 `bridge` / `pillar`，严格遵守 `autonomyChecker` 与 `blacklist`。
 */

import {
  isDoorBlockName,
  isFenceGateBlockName,
  readBlockProperties,
  type BlockPos,
  type McBlockView,
  type McBotLike,
} from '../../primitives/world.js';
import { isFenceOrWallTallName } from '../../primitives/block-meta.js';
import { BlockSemanticsAdapter, ToolMiningAdapter } from '../adapter/index.js';
import { computeAdjacentSignature } from '../recovery/spatial-blacklist.js';
import { DigSafetyEvaluator } from '../safety/index.js';
import type {
  BlockSemantics,
  BlockSemanticsAdapterLike,
  DigSafetyEvaluatorLike,
  HorizontalDir,
  MoveKind,
  PathGoal,
  PlannedBlockOp,
  PlannedMove,
  PlannerOptions,
  ProtectedZoneRegistryLike,
  ToolMiningAdapterLike,
  Vec3Like,
} from '../types.js';
import {
  BREAK_ADDITIONAL_PENALTY,
  BRIDGE_EXTRA_PENALTY,
  CLIFF_RIM_ADJACENT_PENALTY,
  CLIFF_RIM_EXTRA_EDGE_PENALTY,
  DEEP_WATER_HORIZ_PENALTY,
  FARMLAND_STEP_PENALTY,
  FARMLAND_TRAMPLE_RISK_PENALTY,
  FENCE_GATE_TRANSIT_PENALTY,
  JUMP_ONE_BLOCK_COST,
  JUMP_PENALTY,
  LADDER_DOWN_ONE_COST,
  LADDER_OR_WATER_UP_COST,
  OPEN_DOOR_PENALTY,
  PARKOUR_1_GAP_PENALTY,
  PARKOUR_2_GAP_PENALTY,
  PARKOUR_DEEP_GAP_CAUTION_PENALTY,
  PILLAR_EXTRA_PENALTY,
  PIT_TRAP_DROP_PENALTY,
  PLACE_BLOCK_PENALTY,
  SNEAK_ONE_BLOCK_COST,
  SPRINT_ONE_BLOCK_COST,
  UPHILL_ASCEND_EXTRA_PENALTY,
  WALK_OFF_BLOCK_COST,
  WALK_ONE_BLOCK_COST,
  WALK_ONE_IN_WATER_COST,
  WALK_ONE_OVER_SOUL_SAND_COST,
  WATER_PILLAR_UP_COST,
  computeBreakCost,
  getDeepWaterDropPenalty,
  getDryDropPenalty,
  getFallCost,
} from './costs.js';
import {
  VirtualWorldReader,
  floorBlockPos,
  isReplaceableForPlacement,
} from './virtual-world.js';

const CARDINAL_DIRS: readonly HorizontalDir[] = [
  { dx: 1, dz: 0 },
  { dx: -1, dz: 0 },
  { dx: 0, dz: 1 },
  { dx: 0, dz: -1 },
];

const DIAGONAL_DIRS: readonly HorizontalDir[] = [
  { dx: 1, dz: 1 },
  { dx: 1, dz: -1 },
  { dx: -1, dz: 1 },
  { dx: -1, dz: -1 },
];

const HAZARD_NON_PASSABLE_NAMES: ReadonlySet<string> = new Set([
  'cactus',
  'sweet_berry_bush',
  'wither_rose',
  'powder_snow',
  'cobweb',
  'web',
]);

const WATER_DROP_PROBE_MAX_DEPTH = 16;

const NATURAL_HILL_CLIMB_BLOCKS: ReadonlySet<string> = new Set([
  'grass_block',
  'dirt',
  'coarse_dirt',
  'rooted_dirt',
  'podzol',
  'mycelium',
  'sand',
  'red_sand',
  'gravel',
  'clay',
  'mud',
  'snow_block',
  'moss_block',
  'netherrack',
  'terracotta',
]);

function isNaturalHillClimbFloor(semantics: BlockSemantics): boolean {
  return (
    NATURAL_HILL_CLIMB_BLOCKS.has(semantics.name) ||
    semantics.name.endsWith('_terracotta')
  );
}

/** 单步动作展开结果（含该动作执行后的虚拟世界状态）。 */
export interface GeneratedMoveEdge {
  readonly move: PlannedMove;
  readonly nextWorld: VirtualWorldReader;
}

export interface MoveGeneratorOptions {
  readonly semanticsAdapter?: BlockSemanticsAdapterLike;
  readonly toolAdapter?: ToolMiningAdapterLike;
  readonly safetyEvaluator?: DigSafetyEvaluatorLike;
  readonly zones?: ProtectedZoneRegistryLike;
}

interface BreakEvaluation {
  readonly ops: readonly PlannedBlockOp[];
  readonly brokenPositions: readonly BlockPos[];
  readonly cost: number;
  readonly hasSilkTouch: boolean;
}

/** 生成有向移动边唯一键（供单次导航内按失败边临时拉黑）。 */
export function formatDirectedMoveEdgeKey(from: BlockPos, to: BlockPos): string {
  return `${from.x},${from.y},${from.z}->${to.x},${to.y},${to.z}`;
}

function filterBlockedEdges(
  edges: GeneratedMoveEdge[],
  blockedEdges?: ReadonlySet<string>,
): GeneratedMoveEdge[] {
  if (!blockedEdges || blockedEdges.size === 0 || edges.length === 0) return edges;
  return edges.filter((e) => !blockedEdges.has(formatDirectedMoveEdgeKey(e.move.from, e.move.to)));
}

/**
 * 判定同层 `fromPos -> toPos` 从较矮方块面（如箱子 topSurfaceOffset=0.875）踏上更高满格方块（如熔炉 1.0）时，
 * `prismarine-physics` 的 `stepHeight = 0.6` 抬升试探是否会被目标上方/斜侧天花板 (`y+2`) 挡死。
 * 已按真实 `prismarine-physics` AABB 算法验证：当起跳列 `y+2` 为空时抬升吃满 0.6 撞 `dstCeil`，当起跳列 `y+2` 同为实心顶盖时则截断贴齐 2.0 而不阻挡平步。
 */
function blocksLowCeilingStepUp(
  world: VirtualWorldReader,
  fromPos: BlockPos,
  toPos: BlockPos,
  fromBelowSem: BlockSemantics,
  toBelowSem: BlockSemantics,
  extraCeilPositions?: readonly BlockPos[],
): boolean {
  if (toBelowSem.topSurfaceOffset - fromBelowSem.topSurfaceOffset <= 1e-4) {
    return false;
  }
  const landingHeadY = toPos.y - 1 + toBelowSem.topSurfaceOffset + 1.8;
  const srcCeil = world.readAt({ x: fromPos.x, y: fromPos.y + 2, z: fromPos.z });
  const srcCeilSolid = srcCeil.block !== null && !isDryPassableCell(srcCeil.semantics);

  const checkCeiling = (pos: BlockPos): boolean => {
    const c = world.readAt(pos);
    return c.block !== null && !isDryPassableCell(c.semantics);
  };

  if (srcCeilSolid) {
    // 起始头上已有天花板时 `stepHeight` 抬升被截断到 y+2，仅当落点本身净高不够（如 >1.2 高台）才会撞头
    if (landingHeadY <= toPos.y + 2 + 1e-4) return false;
    if (checkCeiling({ x: toPos.x, y: toPos.y + 2, z: toPos.z })) return true;
    return extraCeilPositions ? extraCeilPositions.some(checkCeiling) : false;
  }

  const liftedHeadY = fromPos.y - 1 + fromBelowSem.topSurfaceOffset + 0.6 + 1.8;
  if (liftedHeadY <= toPos.y + 2 + 1e-4) {
    return false;
  }
  if (checkCeiling({ x: toPos.x, y: toPos.y + 2, z: toPos.z })) {
    return true;
  }
  return extraCeilPositions ? extraCeilPositions.some(checkCeiling) : false;
}

function isNonDryStandableFloor(semantics: BlockSemantics): boolean {
  return (
    semantics.isSolidFloor &&
    !semantics.isSwimmableWater &&
    !semantics.isBubbleColumn &&
    !isDryStandableFloor(semantics) &&
    semantics.topSurfaceOffset <= 1.05 &&
    (semantics.isWaterloggedSolid || semantics.isLavaFire)
  );
}

/** 将浮点起始位置规整为脚部所在整数网格节点（兼容半砖/门洞/水体/±0.3碰撞箱悬边）。 */
export function normalizeStartBlockPos(
  world: VirtualWorldReader,
  start: Vec3Like,
): BlockPos {
  const bx = Math.floor(start.x);
  const py = Math.floor(start.y);
  const bz = Math.floor(start.z);
  const frac = start.y - py;

  const canStandOver = (cx: number, y: number, cz: number): boolean => {
    const cf = world.readAt({ x: cx, y, z: cz });
    const ch = world.readAt({ x: cx, y: y + 1, z: cz });
    if (cf.block === null || ch.block === null) return false;
    const feetOk =
      cf.semantics.isPassable || cf.semantics.isClimbable || cf.semantics.isSwimmableWater;
    const headOk = ch.semantics.isPassable;
    return feetOk && headOk;
  };

  if (frac >= 0.18) {
    const atFeet = world.readAt({ x: bx, y: py, z: bz });
    if (
      atFeet.block !== null &&
      !atFeet.semantics.isPassable &&
      !atFeet.semantics.isDoorLike &&
      (atFeet.semantics.isStandable || atFeet.semantics.isSolidFloor)
    ) {
      return { x: bx, y: py + 1, z: bz };
    }
  }

  // ±0.3 水平碰撞箱可能跨在相邻半砖/楼梯/箱子边缘（frac > 0.25 时优先于脚下深层实心地面检测）
  const minCx = Math.floor(start.x - 0.3);
  const maxCx = Math.floor(start.x + 0.3);
  const minCz = Math.floor(start.z - 0.3);
  const maxCz = Math.floor(start.z + 0.3);
  const overhangCells: { readonly x: number; readonly z: number; readonly distSq: number }[] = [];
  for (let cx = minCx; cx <= maxCx; cx += 1) {
    for (let cz = minCz; cz <= maxCz; cz += 1) {
      if (cx === bx && cz === bz) continue;
      const dx = start.x - (cx + 0.5);
      const dz = start.z - (cz + 0.5);
      overhangCells.push({ x: cx, z: cz, distSq: dx * dx + dz * dz });
    }
  }
  overhangCells.sort((a, b) => a.distSq - b.distSq);

  if (frac >= 0.18) {
    for (const c of overhangCells) {
      const atFeet = world.readAt({ x: c.x, y: py, z: c.z });
      if (
        atFeet.block !== null &&
        !atFeet.semantics.isPassable &&
        !atFeet.semantics.isDoorLike &&
        !isTallStandableSurface(atFeet.semantics) &&
        (isDryStandableFloor(atFeet.semantics) || isNonDryStandableFloor(atFeet.semantics)) &&
        Math.abs(start.y - (py + atFeet.semantics.topSurfaceOffset)) <= 0.3 &&
        canStandOver(c.x, py + 1, c.z)
      ) {
        return { x: c.x, y: py + 1, z: c.z };
      }
    }
  }

  const centerFeet = world.readAt({ x: bx, y: py, z: bz });
  const centerBelow = world.readAt({ x: bx, y: py - 1, z: bz });
  const centerSupported =
    centerFeet.semantics.isSwimmableWater ||
    centerFeet.semantics.isClimbable ||
    (centerBelow.block !== null &&
      (centerBelow.semantics.isClimbable ||
        isDryStandableFloor(centerBelow.semantics) ||
        isTallStandableSurface(centerBelow.semantics) ||
        isNonDryStandableFloor(centerBelow.semantics)));
  if (centerSupported) {
    return { x: bx, y: py, z: bz };
  }

  for (const c of overhangCells) {
    const cb = world.readAt({ x: c.x, y: py - 1, z: c.z });
    if (cb.block === null) continue;
    const tallOk = isTallStandableSurface(cb.semantics);
    const dryOk =
      isDryStandableFloor(cb.semantics) &&
      Math.abs(start.y - (py - 1 + cb.semantics.topSurfaceOffset)) <= 0.35;
    if ((dryOk || tallOk) && canStandOver(c.x, py, c.z)) {
      return { x: c.x, y: py, z: c.z };
    }
  }

  for (const c of overhangCells) {
    const cb = world.readAt({ x: c.x, y: py - 1, z: c.z });
    if (
      cb.block !== null &&
      isNonDryStandableFloor(cb.semantics) &&
      Math.abs(start.y - (py - 1 + cb.semantics.topSurfaceOffset)) <= 0.35 &&
      canStandOver(c.x, py, c.z)
    ) {
      return { x: c.x, y: py, z: c.z };
    }
  }

  return { x: bx, y: py, z: bz };
}

/** 折叠同列连续无方块操作的 `water_pillar_up`（每 6 格保留检查点）。 */
export function foldWaterPillarMoves(
  moves: readonly PlannedMove[],
  maxChunkBlocks = 6,
): readonly PlannedMove[] {
  if (moves.length <= 1) return moves;
  const chunkLimit = Math.max(1, Math.floor(maxChunkBlocks));
  const result: PlannedMove[] = [];

  let i = 0;
  while (i < moves.length) {
    const first = moves[i]!;
    const isFoldableStart =
      first.kind === 'water_pillar_up' &&
      first.blockOps.length === 0 &&
      first.from.x === first.to.x &&
      first.from.z === first.to.z &&
      first.to.y === first.from.y + 1;

    if (!isFoldableStart) {
      result.push(first);
      i += 1;
      continue;
    }

    let j = i;
    let totalCost = 0;
    let count = 0;
    while (j < moves.length && count < chunkLimit) {
      const cur = moves[j]!;
      const prev = j === i ? null : moves[j - 1]!;
      const valid =
        cur.kind === 'water_pillar_up' &&
        cur.blockOps.length === 0 &&
        cur.from.x === first.from.x &&
        cur.from.z === first.from.z &&
        cur.to.x === first.from.x &&
        cur.to.z === first.from.z &&
        cur.to.y === cur.from.y + 1 &&
        (prev === null || cur.from.y === prev.to.y);
      if (!valid) break;
      totalCost += cur.cost;
      count += 1;
      j += 1;
    }

    if (count <= 1) {
      result.push(first);
      i += 1;
      continue;
    }

    const last = moves[j - 1]!;
    result.push({
      kind: 'water_pillar_up',
      from: first.from,
      to: last.to,
      waypoint: last.waypoint,
      cost: totalCost,
      inWater: true,
      blockOps: [],
      allowOvershoot: false,
    });
    i = j;
  }

  return result;
}

/** 是否属于可安全游泳通过的纯净水体或 4 种含水植物（不含气泡柱与实心含水块）。 */
export function isSwimmableWaterCell(semantics: BlockSemantics): boolean {
  return (
    semantics.isSwimmableWater &&
    !semantics.isBubbleColumn &&
    !semantics.isWaterloggedSolid &&
    !semantics.isLavaFire
  );
}

/** 是否属于干燥、无水、无气泡柱且无伤害的可通行空气/轻植被空间。 */
export function isDryPassableCell(semantics: BlockSemantics): boolean {
  return (
    semantics.isPassable &&
    !semantics.isWaterLike &&
    !semantics.isSwimmableWater &&
    !semantics.isBubbleColumn &&
    !semantics.isLavaFire &&
    !HAZARD_NON_PASSABLE_NAMES.has(semantics.name)
  );
}

/** 是否属于可安全站立的干燥实体支撑表面（含普通实体块、半砖、楼梯、4 种冰）。 */
export function isDryStandableFloor(semantics: BlockSemantics): boolean {
  return (
    semantics.isStandable &&
    !semantics.isWaterLike &&
    !semantics.isSwimmableWater &&
    !semantics.isBubbleColumn &&
    !semantics.isLavaFire &&
    !HAZARD_NON_PASSABLE_NAMES.has(semantics.name) &&
    semantics.topSurfaceOffset <= 1.05
  );
}

/** 是否为高出常规地面但实体可能已站于其上的 1.5 格高表面（栅栏/石墙/关闭的栅栏门）。仅允许作为离开起点，绝不作为寻路落点。 */
export function isTallStandableSurface(semantics: BlockSemantics): boolean {
  return (
    !semantics.isAir &&
    !semantics.isFluid &&
    !semantics.isWaterLike &&
    !semantics.isSwimmableWater &&
    !semantics.isBubbleColumn &&
    !semantics.isLavaFire &&
    !HAZARD_NON_PASSABLE_NAMES.has(semantics.name) &&
    !(semantics.isDoorLike && semantics.doorOpen) &&
    semantics.topSurfaceOffset > 1.05 &&
    semantics.topSurfaceOffset <= 1.6
  );
}

/** 是否属于表层水格 `y_surf`：脚部为可游水体且头部（`y+1`）为干燥可穿空气/轻植被。 */
export function isSurfaceWaterColumn(
  feetSemantics: BlockSemantics,
  headSemantics: BlockSemantics,
): boolean {
  return isSwimmableWaterCell(feetSemantics) && isDryPassableCell(headSemantics);
}

function isHardNonDiggableDanger(semantics: BlockSemantics): boolean {
  return (
    semantics.isLavaFire ||
    semantics.isBubbleColumn ||
    semantics.isWaterloggedSolid
  );
}

function isDangerousCell(semantics: BlockSemantics): boolean {
  return (
    isHardNonDiggableDanger(semantics) ||
    HAZARD_NON_PASSABLE_NAMES.has(semantics.name)
  );
}

function readDoorProp(block: McBlockView | null, key: string): string {
  if (block === null) return '';
  const props = readBlockProperties(block);
  const raw =
    props !== null && props[key] !== undefined
      ? props[key]
      : Reflect.get(block as object, key);
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

function predictOpenedDoorGeometry(
  block: McBlockView | null,
  semantics: BlockSemantics,
): {
  readonly allowX: boolean;
  readonly allowZ: boolean;
  readonly centerDx: number;
  readonly centerDz: number;
} {
  if (semantics.doorOpen) {
    return {
      allowX: semantics.doorAllowX,
      allowZ: semantics.doorAllowZ,
      centerDx: semantics.doorCenterDx,
      centerDz: semantics.doorCenterDz,
    };
  }

  const isDoor = isDoorBlockName(semantics.name);
  const facing = readDoorProp(block, 'facing');
  const hinge = readDoorProp(block, 'hinge');

  if (facing === 'north' || facing === 'south') {
    let centerDx = 0.5;
    if (isDoor && (hinge === 'left' || hinge === 'right')) {
      const highGap = facing === 'north' ? hinge === 'left' : hinge === 'right';
      centerDx = highGap ? 0.59375 : 0.40625;
    }
    return { allowX: false, allowZ: true, centerDx, centerDz: 0.5 };
  }

  if (facing === 'east' || facing === 'west') {
    let centerDz = 0.5;
    if (isDoor && (hinge === 'left' || hinge === 'right')) {
      const highGap = facing === 'east' ? hinge === 'left' : hinge === 'right';
      centerDz = highGap ? 0.59375 : 0.40625;
    }
    return { allowX: true, allowZ: false, centerDx: 0.5, centerDz };
  }

  if (block !== null && Array.isArray(block.shapes) && block.shapes.length > 0) {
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
      const spanX = maxX - minX;
      const spanZ = maxZ - minZ;
      if (spanX >= 0.8 && spanZ <= 0.35) {
        return { allowX: false, allowZ: true, centerDx: 0.5, centerDz: 0.5 };
      }
      if (spanZ >= 0.8 && spanX <= 0.35) {
        return { allowX: true, allowZ: false, centerDx: 0.5, centerDz: 0.5 };
      }
    }
  }

  return { allowX: true, allowZ: true, centerDx: 0.5, centerDz: 0.5 };
}

interface DoorAxisGeometry {
  readonly allowX: boolean;
  readonly allowZ: boolean;
  readonly centerDx: number;
  readonly centerDz: number;
}

function resolveClosedDoorGeometryFromShapes(
  block: McBlockView | null,
): DoorAxisGeometry | null {
  if (block === null || !Array.isArray(block.shapes)) return null;
  if (block.shapes.length === 0) {
    return { allowX: true, allowZ: true, centerDx: 0.5, centerDz: 0.5 };
  }
  let allowX = true;
  let allowZ = true;
  let hasValidBox = false;
  let centerDx = 0.5;
  let centerDz = 0.5;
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
      if (minX <= 0.05) centerDx = (maxX + 1) * 0.5;
      else if (maxX >= 0.95) centerDx = minX * 0.5;
    }
    if (spanX >= 0.8 && spanZ <= 0.35) {
      if (minZ <= 0.05) centerDz = (maxZ + 1) * 0.5;
      else if (maxZ >= 0.95) centerDz = minZ * 0.5;
    }
  }
  return {
    allowX: hasValidBox ? allowX : false,
    allowZ: hasValidBox ? allowZ : false,
    centerDx,
    centerDz,
  };
}

function resolveDoorGeometryForState(
  block: McBlockView | null,
  semantics: BlockSemantics,
  targetOpen: boolean,
): DoorAxisGeometry {
  if (targetOpen) {
    return predictOpenedDoorGeometry(block, semantics);
  }
  if (isFenceGateBlockName(semantics.name) || !isDoorBlockName(semantics.name)) {
    return { allowX: false, allowZ: false, centerDx: 0.5, centerDz: 0.5 };
  }
  if (!semantics.doorOpen) {
    const shapeGeom = resolveClosedDoorGeometryFromShapes(block);
    if (shapeGeom !== null) return shapeGeom;
  }

  const facing = readDoorProp(block, 'facing');
  if (facing === 'east') {
    return { allowX: false, allowZ: true, centerDx: 0.59375, centerDz: 0.5 };
  }
  if (facing === 'west') {
    return { allowX: false, allowZ: true, centerDx: 0.40625, centerDz: 0.5 };
  }
  if (facing === 'south') {
    return { allowX: true, allowZ: false, centerDx: 0.5, centerDz: 0.59375 };
  }
  if (facing === 'north') {
    return { allowX: true, allowZ: false, centerDx: 0.5, centerDz: 0.40625 };
  }

  if (semantics.doorOpen) {
    if (semantics.doorAllowX && !semantics.doorAllowZ) {
      return { allowX: false, allowZ: true, centerDx: 0.5, centerDz: 0.5 };
    }
    if (semantics.doorAllowZ && !semantics.doorAllowX) {
      return { allowX: true, allowZ: false, centerDx: 0.5, centerDz: 0.5 };
    }
  }
  return { allowX: false, allowZ: false, centerDx: 0.5, centerDz: 0.5 };
}

function canDirectionCrossDoor(
  allowX: boolean,
  allowZ: boolean,
  dx: number,
  dz: number,
): boolean {
  if (dx !== 0 && dz !== 0) return false;
  if (dx !== 0) return allowX;
  if (dz !== 0) return allowZ;
  return true;
}

function resolveDimension(bot: McBotLike, options?: PlannerOptions): string {
  if (typeof options?.dimension === 'string' && options.dimension.trim() !== '') {
    return options.dimension.trim();
  }
  const gameDim = bot.game?.dimension;
  if (typeof gameDim === 'string' && gameDim.trim() !== '') {
    return gameDim.trim();
  }
  return 'overworld';
}

const MOVE_ENDPOINT_ONLY_REASONS: ReadonlySet<string> = new Set([
  'no_path',
  'path_timeout',
  'move_failed',
  'step_timeout',
  'target_not_dry_land',
  'require_dry_land_not_met',
]);

function checkAutonomyAndBlacklist(
  botView: McBotLike,
  pos: BlockPos,
  dimension: string,
  options?: PlannerOptions,
  originPos?: Vec3Like | null,
): boolean {
  if (options?.autonomyChecker !== undefined) {
    const res = options.autonomyChecker({
      x: Math.floor(pos.x) + 0.5,
      y: Math.floor(pos.y),
      z: Math.floor(pos.z) + 0.5,
    });
    if (!res.ok) return false;
  }
  const bl = options?.blacklist;
  if (bl !== undefined) {
    const entry = bl.getEntry(dimension, pos);
    if (entry !== null && !MOVE_ENDPOINT_ONLY_REASONS.has(entry.lastFailureReason)) {
      const adjHash =
        entry.adjacentHash !== ''
          ? computeAdjacentSignature(botView, pos)
          : undefined;
      const currentDistSq =
        originPos !== undefined &&
        originPos !== null &&
        Number.isFinite(originPos.x) &&
        Number.isFinite(originPos.y) &&
        Number.isFinite(originPos.z)
          ? (originPos.x - (pos.x + 0.5)) ** 2 +
            (originPos.y - pos.y) ** 2 +
            (originPos.z - (pos.z + 0.5)) ** 2
          : undefined;
      if (
        bl.isBlacklisted(
          dimension,
          pos,
          adjHash,
          currentDistSq !== undefined ? { currentDistSq } : undefined,
        )
      ) {
        return false;
      }
    }
  }
  return true;
}

function probeColumnDrop(
  world: VirtualWorldReader,
  x: number,
  startY: number,
  z: number,
  maxDepth = 4,
): { readonly drop: number; readonly isHazard: boolean; readonly isWater: boolean } {
  const feet = world.readAt({ x, y: startY, z });
  if (feet.block === null || !isDryPassableCell(feet.semantics)) {
    return { drop: 0, isHazard: false, isWater: false };
  }
  for (let k = 1; k <= maxDepth; k += 1) {
    const probe = world.readAt({ x, y: startY - k, z });
    if (probe.block === null) {
      return { drop: k - 1, isHazard: false, isWater: false };
    }
    if (isDangerousCell(probe.semantics)) {
      return { drop: k - 1, isHazard: true, isWater: false };
    }
    if (isSwimmableWaterCell(probe.semantics)) {
      return { drop: k - 1, isHazard: false, isWater: true };
    }
    if (isDryStandableFloor(probe.semantics)) {
      return { drop: k - 1, isHazard: false, isWater: false };
    }
    if (!isDryPassableCell(probe.semantics)) {
      return { drop: k - 1, isHazard: false, isWater: false };
    }
  }
  return { drop: maxDepth, isHazard: false, isWater: false };
}

function countExposedDeepDropEdges(
  world: VirtualWorldReader,
  pos: BlockPos,
  minDrop = 3,
): number {
  let count = 0;
  const probeDepth = Math.max(minDrop + 1, WATER_DROP_PROBE_MAX_DEPTH);
  for (const dir of CARDINAL_DIRS) {
    const res = probeColumnDrop(world, pos.x + dir.dx, pos.y, pos.z + dir.dz, probeDepth);
    if (res.isHazard || (!res.isWater && res.drop >= minDrop)) {
      count += 1;
    }
  }
  return count;
}

function computeRimAndHazardPenalty(
  world: VirtualWorldReader,
  pos: BlockPos,
  options?: PlannerOptions,
): { readonly penalty: number; readonly exposedEdges: number; readonly hasHazard: boolean } {
  const exposedEdges = countExposedDeepDropEdges(world, pos, 3);
  const rimPenalty =
    exposedEdges > 0
      ? CLIFF_RIM_ADJACENT_PENALTY + (exposedEdges - 1) * CLIFF_RIM_EXTRA_EDGE_PENALTY
      : 0;
  const memPenalty =
    typeof options?.hazardPenaltyAt === 'function' ? Math.max(0, options.hazardPenaltyAt(pos)) : 0;
  return {
    penalty: rimPenalty + memPenalty,
    exposedEdges,
    hasHazard: exposedEdges > 0 || memPenalty > 0,
  };
}

function hasWalkablePocketExit(world: VirtualWorldReader, landPos: BlockPos): boolean {
  for (const dir of CARDINAL_DIRS) {
    const nx = landPos.x + dir.dx;
    const nz = landPos.z + dir.dz;
    // dy = 0 出口（含可穿行门洞/可游浅水/可攀爬梯子脚手架）
    const f0 = world.readAt({ x: nx, y: landPos.y, z: nz });
    const h0 = world.readAt({ x: nx, y: landPos.y + 1, z: nz });
    const b0 = world.readAt({ x: nx, y: landPos.y - 1, z: nz });
    if (f0.block !== null && h0.block !== null && b0.block !== null) {
      const f0PassOrPortal =
        isDryPassableCell(f0.semantics) || f0.semantics.isDoorLike || f0.semantics.isClimbable;
      const h0PassOrPortal =
        isDryPassableCell(h0.semantics) || h0.semantics.isDoorLike || h0.semantics.isClimbable;
      const dryWalk0 = f0PassOrPortal && h0PassOrPortal && isDryStandableFloor(b0.semantics);
      const waterSwim0 =
        isSwimmableWaterCell(f0.semantics) &&
        (isDryPassableCell(h0.semantics) || isSwimmableWaterCell(h0.semantics));
      if (dryWalk0 || waterSwim0) {
        return true;
      }
    }
    // dy = +1 台阶出口
    const ceil = world.readAt({ x: landPos.x, y: landPos.y + 2, z: landPos.z });
    const f1 = world.readAt({ x: nx, y: landPos.y + 1, z: nz });
    const h1 = world.readAt({ x: nx, y: landPos.y + 2, z: nz });
    const b1 = world.readAt({ x: nx, y: landPos.y, z: nz });
    if (
      ceil.block !== null &&
      f1.block !== null &&
      h1.block !== null &&
      b1.block !== null &&
      isDryPassableCell(ceil.semantics) &&
      (isDryPassableCell(f1.semantics) || f1.semantics.isDoorLike || f1.semantics.isClimbable) &&
      (isDryPassableCell(h1.semantics) || h1.semantics.isDoorLike || h1.semantics.isClimbable) &&
      isDryStandableFloor(b1.semantics)
    ) {
      return true;
    }
    // dy = -1 向下台阶出口
    const fm1 = world.readAt({ x: nx, y: landPos.y - 1, z: nz });
    const bm1 = world.readAt({ x: nx, y: landPos.y - 2, z: nz });
    if (
      f0.block !== null &&
      h0.block !== null &&
      fm1.block !== null &&
      bm1.block !== null &&
      isDryPassableCell(f0.semantics) &&
      isDryPassableCell(h0.semantics) &&
      isDryPassableCell(fm1.semantics) &&
      isDryStandableFloor(bm1.semantics)
    ) {
      return true;
    }
  }
  return false;
}

function isNearGoalPocket(landPos: BlockPos, goal: PathGoal): boolean {
  if (goal.kind === 'escape_water') return false;
  return (
    Math.hypot(landPos.x + 0.5 - goal.x, landPos.z + 0.5 - goal.z) <= 3.5 &&
    goal.y <= landPos.y + 1.5
  );
}

function isExactGoalOnPos(goal: PathGoal, pos: BlockPos): boolean {
  return (
    goal.kind === 'exact' &&
    Math.floor(goal.x) === pos.x &&
    Math.floor(goal.y) === pos.y &&
    Math.floor(goal.z) === pos.z
  );
}

function isFenceGateEntryAllowed(
  gatePos: BlockPos,
  gateSem: BlockSemantics,
  goal: PathGoal,
  options?: PlannerOptions,
): boolean {
  if (options?.allowFenceGates === true) return true;
  if (options?.allowedFenceGateKeys?.has(`${gatePos.x},${gatePos.y},${gatePos.z}`) === true) {
    return true;
  }
  if (gateSem.doorOpen && isExactGoalOnPos(goal, gatePos)) {
    return true;
  }
  return false;
}

/**
 * 若起始位置位于闭合（或含栅栏门）围栏圈内，有界 BFS 返回该围栏圈所有栅栏门坐标键集合（"x,y,z"）。
 * 供常规寻路在未开 `allowFenceGates` 时自动允许从自身所处围栏圈走出并随手关门。
 */
export function detectContainingFenceEnclosureGates(
  world: VirtualWorldReader,
  originPos: BlockPos,
): ReadonlySet<string> | null {
  const MAX_TILES = 450;
  const MAX_SPAN = 32;

  const atOrigin = world.readAt(originPos);
  if (atOrigin.block !== null && isFenceGateBlockName(atOrigin.semantics.name)) {
    return null;
  }

  let startY: number | null = null;
  for (const dy of [0, -1, 1] as const) {
    const cy = originPos.y + dy;
    const f = world.readAt({ x: originPos.x, y: cy, z: originPos.z });
    const h = world.readAt({ x: originPos.x, y: cy + 1, z: originPos.z });
    const b = world.readAt({ x: originPos.x, y: cy - 1, z: originPos.z });
    if (f.block === null || h.block === null || b.block === null) continue;
    if (isFenceGateBlockName(f.semantics.name) || isFenceOrWallTallName(f.semantics.name)) {
      return null;
    }
    if (
      isDryPassableCell(f.semantics) &&
      isDryPassableCell(h.semantics) &&
      isDryStandableFloor(b.semantics)
    ) {
      startY = cy;
      break;
    }
  }
  if (startY === null) return null;

  const visited = new Set<string>([`${originPos.x},${originPos.z}`]);
  const queue: BlockPos[] = [{ x: originPos.x, y: startY, z: originPos.z }];
  const fenceCols = new Set<string>();
  const wallCols = new Set<string>();
  const gateKeys = new Set<string>();
  let wallDoorsSeen = 0;

  let minOutX = originPos.x;
  let maxOutX = originPos.x;
  let minOutZ = originPos.z;
  let maxOutZ = originPos.z;
  let minInX = originPos.x;
  let maxInX = originPos.x;
  let minInZ = originPos.z;
  let maxInZ = originPos.z;

  const updateOutBounds = (x: number, z: number): void => {
    if (x < minOutX) minOutX = x;
    if (x > maxOutX) maxOutX = x;
    if (z < minOutZ) minOutZ = z;
    if (z > maxOutZ) maxOutZ = z;
  };

  let head = 0;
  while (head < queue.length) {
    const cur = queue[head]!;
    head += 1;

    for (const dir of CARDINAL_DIRS) {
      const nx = cur.x + dir.dx;
      const nz = cur.z + dir.dz;
      const colKey = `${nx},${nz}`;
      if (visited.has(colKey)) continue;

      const atSame = world.readAt({ x: nx, y: cur.y, z: nz });
      const atAbove = world.readAt({ x: nx, y: cur.y + 1, z: nz });
      const atBelow = world.readAt({ x: nx, y: cur.y - 1, z: nz });
      if (atSame.block === null || atAbove.block === null || atBelow.block === null) {
        return null;
      }

      // 优先检查栅栏门与栅栏/石墙边界（兼容 1 格坡度）
      let matchedGatePos: BlockPos | null = null;
      let matchedFence = false;
      for (const cy of [cur.y, cur.y + 1, cur.y - 1] as const) {
        const cell = cy === cur.y ? atSame : cy === cur.y + 1 ? atAbove : atBelow;
        if (isFenceGateBlockName(cell.semantics.name)) {
          matchedGatePos = { x: nx, y: cy, z: nz };
          break;
        }
        if (isFenceOrWallTallName(cell.semantics.name)) {
          matchedFence = true;
        }
      }
      if (matchedGatePos !== null) {
        gateKeys.add(`${matchedGatePos.x},${matchedGatePos.y},${matchedGatePos.z}`);
        fenceCols.add(colKey);
        updateOutBounds(nx, nz);
        continue;
      }
      if (matchedFence) {
        fenceCols.add(colKey);
        updateOutBounds(nx, nz);
        continue;
      }

      // 农田灌溉水格视为内部不可步行格，不中止围栏圈判定
      if (isSwimmableWaterCell(atBelow.semantics) || isSwimmableWaterCell(atSame.semantics)) {
        wallCols.add(colKey);
        updateOutBounds(nx, nz);
        continue;
      }

      // 尝试按 dy ∈ {0, +1, -1} 扩展可行走地面
      let nextY: number | null = null;
      if (
        isDryPassableCell(atSame.semantics) &&
        isDryPassableCell(atAbove.semantics) &&
        isDryStandableFloor(atBelow.semantics)
      ) {
        nextY = cur.y;
      } else if (
        isDryStandableFloor(atSame.semantics) &&
        isDryPassableCell(atAbove.semantics)
      ) {
        const atAbove2 = world.readAt({ x: nx, y: cur.y + 2, z: nz });
        if (atAbove2.block === null) return null;
        if (isDryPassableCell(atAbove2.semantics)) {
          nextY = cur.y + 1;
        }
      } else if (
        isDryPassableCell(atSame.semantics) &&
        isDryPassableCell(atAbove.semantics) &&
        isDryPassableCell(atBelow.semantics)
      ) {
        const downFloor = world.readAt({ x: nx, y: cur.y - 2, z: nz });
        if (downFloor.block === null) return null;
        if (isFenceGateBlockName(downFloor.semantics.name)) {
          gateKeys.add(`${nx},${cur.y - 2},${nz}`);
          fenceCols.add(colKey);
          updateOutBounds(nx, nz);
          continue;
        }
        if (isFenceOrWallTallName(downFloor.semantics.name)) {
          fenceCols.add(colKey);
          updateOutBounds(nx, nz);
          continue;
        }
        if (isDryStandableFloor(downFloor.semantics)) {
          nextY = cur.y - 1;
        } else if (isSwimmableWaterCell(downFloor.semantics)) {
          wallCols.add(colKey);
          updateOutBounds(nx, nz);
          continue;
        } else {
          // 开放悬空跌落 >= 2 格：避免浮空测试平台被误判为闭合围栏圈
          return null;
        }
      }

      if (nextY !== null) {
        const nextMinInX = Math.min(minInX, nx);
        const nextMaxInX = Math.max(maxInX, nx);
        const nextMinInZ = Math.min(minInZ, nz);
        const nextMaxInZ = Math.max(maxInZ, nz);
        if (
          visited.size + 1 > MAX_TILES ||
          nextMaxInX - nextMinInX + 1 > MAX_SPAN ||
          nextMaxInZ - nextMinInZ + 1 > MAX_SPAN
        ) {
          return null;
        }
        minInX = nextMinInX;
        maxInX = nextMaxInX;
        minInZ = nextMinInZ;
        maxInZ = nextMaxInZ;
        updateOutBounds(nx, nz);
        visited.add(colKey);
        queue.push({ x: nx, y: nextY, z: nz });
        continue;
      }

      // 其余实体墙/门列
      wallCols.add(colKey);
      if (isDoorBlockName(atSame.semantics.name) || isDoorBlockName(atAbove.semantics.name)) {
        wallDoorsSeen += 1;
      }
      updateOutBounds(nx, nz);
    }
  }

  if (gateKeys.size < 1) return null;

  let minXEdge = false;
  let maxXEdge = false;
  let minZEdge = false;
  let maxZEdge = false;
  for (const colKey of fenceCols) {
    const comma = colKey.indexOf(',');
    const fx = Number(colKey.slice(0, comma));
    const fz = Number(colKey.slice(comma + 1));
    if (fx === minOutX) minXEdge = true;
    if (fx === maxOutX) maxXEdge = true;
    if (fz === minOutZ) minZEdge = true;
    if (fz === maxOutZ) maxZEdge = true;
  }
  const outerEdgesWithFence =
    Number(minXEdge) + Number(maxXEdge) + Number(minZEdge) + Number(maxZEdge);

  let gateOnOuterEdge = false;
  for (const gk of gateKeys) {
    const parts = gk.split(',');
    const gx = Number(parts[0]);
    const gz = Number(parts[2]);
    if (gx === minOutX || gx === maxOutX || gz === minOutZ || gz === maxOutZ) {
      gateOnOuterEdge = true;
      break;
    }
  }

  const totalPerimeter = fenceCols.size + wallCols.size;
  if (
    (fenceCols.size >= 4 &&
      totalPerimeter > 0 &&
      fenceCols.size / totalPerimeter >= 0.3 &&
      outerEdgesWithFence >= 2) ||
    (visited.size <= 100 && gateOnOuterEdge && wallDoorsSeen === 0)
  ) {
    return gateKeys;
  }
  return null;
}

/** 3D 跨版本动作生成器。 */
export class MoveGenerator {
  readonly #semantics: BlockSemanticsAdapterLike;
  readonly #toolAdapter: ToolMiningAdapterLike;
  readonly #safety: DigSafetyEvaluatorLike;
  readonly #zones: ProtectedZoneRegistryLike | null;
  #originPos: Vec3Like | null = null;

  constructor(options: MoveGeneratorOptions = {}) {
    this.#semantics = options.semanticsAdapter ?? new BlockSemanticsAdapter();
    this.#toolAdapter =
      options.toolAdapter ??
      new ToolMiningAdapter({
        semanticsAdapter:
          this.#semantics instanceof BlockSemanticsAdapter
            ? this.#semantics
            : new BlockSemanticsAdapter(),
      });
    this.#safety =
      options.safetyEvaluator ??
      new DigSafetyEvaluator({
        adapter: this.#semantics,
        ...(options.zones !== undefined ? { zones: options.zones } : {}),
      });
    const safetyZones =
      this.#safety instanceof DigSafetyEvaluator ? this.#safety.zones : null;
    this.#zones = options.zones ?? safetyZones;
  }

  #checkAutonomyAndBlacklist(
    botView: McBotLike,
    pos: BlockPos,
    dimension: string,
    options?: PlannerOptions,
  ): boolean {
    return checkAutonomyAndBlacklist(botView, pos, dimension, options, this.#originPos);
  }

  /** 为给定网格节点生成所有合法、安全且符合当前配置选项的候选转移边。 */
  generateNeighbors(
    baseBot: McBotLike,
    world: VirtualWorldReader,
    node: BlockPos,
    goal: PathGoal,
    options?: PlannerOptions,
    isStartNode = false,
    onFenceGateBlocked?: (pos: BlockPos) => void,
  ): readonly GeneratedMoveEdge[] {
    const prevOrigin = this.#originPos;
    this.#originPos = baseBot.entity?.position ?? null;
    try {
      return this.#generateNeighborsInner(
        baseBot,
        world,
        node,
        goal,
        options,
        isStartNode,
        onFenceGateBlocked,
      );
    } finally {
      this.#originPos = prevOrigin;
    }
  }

  #findWallBaseMicroLedgeFloor(
    world: VirtualWorldReader,
    node: BlockPos,
  ): BlockSemantics | null {
    const origin = this.#originPos;
    if (
      origin === null ||
      Math.floor(origin.x) !== node.x ||
      Math.floor(origin.y) !== node.y ||
      Math.floor(origin.z) !== node.z
    ) {
      return null;
    }
    const minCx = Math.floor(origin.x - 0.3);
    const maxCx = Math.floor(origin.x + 0.3);
    const minCz = Math.floor(origin.z - 0.3);
    const maxCz = Math.floor(origin.z + 0.3);
    for (let cx = minCx; cx <= maxCx; cx += 1) {
      for (let cz = minCz; cz <= maxCz; cz += 1) {
        if (cx === node.x && cz === node.z) continue;
        const cb = world.readAt({ x: cx, y: node.y - 1, z: cz });
        if (
          cb.block !== null &&
          isDryStandableFloor(cb.semantics) &&
          Math.abs(origin.y - (node.y - 1 + cb.semantics.topSurfaceOffset)) <= 0.35
        ) {
          return cb.semantics;
        }
      }
    }
    return null;
  }

  #generateNeighborsInner(
    baseBot: McBotLike,
    world: VirtualWorldReader,
    node: BlockPos,
    goal: PathGoal,
    options?: PlannerOptions,
    isStartNode = false,
    onFenceGateBlocked?: (pos: BlockPos) => void,
  ): readonly GeneratedMoveEdge[] {
    const dimension = resolveDimension(baseBot, options);
    const selfVec: Vec3Like = { x: node.x + 0.5, y: node.y, z: node.z + 0.5 };
    const botView = world.asBotView(selfVec);

    const feet = world.readAt(node);
    const head = world.readAt({ x: node.x, y: node.y + 1, z: node.z });
    const below = world.readAt({ x: node.x, y: node.y - 1, z: node.z });

    if (feet.block === null || head.block === null || below.block === null) {
      return [];
    }

    const edges: GeneratedMoveEdge[] = [];

    if (isSwimmableWaterCell(feet.semantics) || feet.semantics.isBubbleColumn) {
      const atSurface = isSurfaceWaterColumn(feet.semantics, head.semantics);
      this.#generateWaterMoves(
        botView,
        world,
        node,
        feet.semantics,
        head.semantics,
        atSurface,
        goal,
        dimension,
        options,
        edges,
      );
      return filterBlockedEdges(edges, options?.blockedEdges);
    }

    // 干燥地面节点：必须具有可靠可站支撑面或处于可攀爬状态
    const onLadder = feet.semantics.isClimbable;
    if (!onLadder && !isDryStandableFloor(below.semantics)) {
      if (
        below.semantics.isClimbable &&
        isDryPassableCell(feet.semantics) &&
        isDryPassableCell(head.semantics)
      ) {
        this.#tryClimbDown(
          botView,
          world,
          node,
          feet.semantics,
          below.semantics,
          dimension,
          options,
          edges,
        );
        if (isStartNode) {
          for (const dir of CARDINAL_DIRS) {
            this.#tryCardinalTraverseOrDoorOrBridge(
              botView,
              world,
              node,
              feet.block,
              feet.semantics,
              below.semantics,
              dir,
              goal,
              dimension,
              options,
              edges,
              onFenceGateBlocked,
            );
            this.#tryCardinalDescendOrFall(
              botView,
              world,
              node,
              feet.block,
              feet.semantics,
              dir,
              goal,
              dimension,
              options,
              edges,
              onFenceGateBlocked,
            );
          }
        }
        return filterBlockedEdges(edges, options?.blockedEdges);
      }
      const onTall = isTallStandableSurface(below.semantics);
      const onNonDryFloor = !onTall && isNonDryStandableFloor(below.semantics);
      if (!onTall && !onNonDryFloor) {
        // 仅允许起点节点从悬空/贴墙微沿（如 IEEE-754 ±0.3 碰撞箱挂在实墙底砖边缘、中心脚下为空气）安全落地或侧步脱困
        if (
          !isStartNode ||
          !isDryPassableCell(feet.semantics) ||
          !isDryPassableCell(head.semantics)
        ) {
          return [];
        }
        const maxDrop = Math.max(1, Math.min(8, Math.floor(options?.maxDropDown ?? 3)));
        if (isDryPassableCell(below.semantics) || isSwimmableWaterCell(below.semantics)) {
          for (let drop = 1; drop <= maxDrop; drop += 1) {
            const landPos: BlockPos = { x: node.x, y: node.y - drop, z: node.z };
            const landFeet = world.readAt(landPos);
            if (landFeet.block === null || isDangerousCell(landFeet.semantics)) {
              break;
            }
            if (isSwimmableWaterCell(landFeet.semantics)) {
              if (this.#checkAutonomyAndBlacklist(botView, landPos, dimension, options)) {
                edges.push({
                  move: {
                    kind: 'fall',
                    from: node,
                    to: landPos,
                    waypoint: { x: landPos.x + 0.5, y: landPos.y, z: landPos.z + 0.5 },
                    cost: WALK_OFF_BLOCK_COST + getFallCost(drop) + getDeepWaterDropPenalty(drop),
                    inWater: true,
                    blockOps: [],
                    allowOvershoot: false,
                  },
                  nextWorld: world,
                });
              }
              break;
            }
            if (!isDryPassableCell(landFeet.semantics)) {
              break;
            }
            const landBelow = world.readAt({ x: landPos.x, y: landPos.y - 1, z: landPos.z });
            if (landBelow.block === null) {
              break;
            }
            if (isDangerousCell(landBelow.semantics)) {
              break;
            }
            if (isDryStandableFloor(landBelow.semantics)) {
              if (this.#checkAutonomyAndBlacklist(botView, landPos, dimension, options)) {
                const wpY =
                  landBelow.semantics.topSurfaceOffset < 1
                    ? landPos.y - 1 + landBelow.semantics.topSurfaceOffset
                    : landPos.y;
                edges.push({
                  move: {
                    kind: drop === 1 ? 'descend' : 'fall',
                    from: node,
                    to: landPos,
                    waypoint: { x: landPos.x + 0.5, y: wpY, z: landPos.z + 0.5 },
                    cost: WALK_OFF_BLOCK_COST + getFallCost(drop) + getDryDropPenalty(drop),
                    inWater: false,
                    blockOps: [],
                    allowOvershoot: false,
                  },
                  nextWorld: world,
                });
              }
              break;
            }
          }
        }
        const wallMicroLedgeSem = this.#findWallBaseMicroLedgeFloor(world, node);
        if (wallMicroLedgeSem !== null) {
          for (const dir of CARDINAL_DIRS) {
            this.#tryCardinalTraverseOrDoorOrBridge(
              botView,
              world,
              node,
              feet.block,
              feet.semantics,
              wallMicroLedgeSem,
              dir,
              goal,
              dimension,
              options,
              edges,
              onFenceGateBlocked,
            );
            this.#tryCardinalAscend(
              botView,
              world,
              node,
              feet.block,
              feet.semantics,
              wallMicroLedgeSem,
              dir,
              goal,
              dimension,
              options,
              edges,
              onFenceGateBlocked,
            );
            this.#tryCardinalDescendOrFall(
              botView,
              world,
              node,
              feet.block,
              feet.semantics,
              dir,
              goal,
              dimension,
              options,
              edges,
              onFenceGateBlocked,
            );
          }
        }
        return filterBlockedEdges(edges, options?.blockedEdges);
      }
      // 站在栅栏/石墙顶等 1.5 格高表面或非干实体地面（水浸半砖/营火/岩浆块）上时，允许离开到达干燥地面
      for (const dir of CARDINAL_DIRS) {
        if (onTall) {
          const headPlus = world.readAt({ x: node.x + dir.dx, y: node.y + 2, z: node.z + dir.dz });
          if (
            headPlus.block === null ||
            (!isDryPassableCell(headPlus.semantics) && !isSwimmableWaterCell(headPlus.semantics))
          ) {
            continue;
          }
        }
        this.#tryCardinalTraverseOrDoorOrBridge(
          botView,
          world,
          node,
          feet.block,
          feet.semantics,
          below.semantics,
          dir,
          goal,
          dimension,
          options,
          edges,
          onFenceGateBlocked,
        );
        if (onNonDryFloor || onTall) {
          this.#tryCardinalAscend(
            botView,
            world,
            node,
            feet.block,
            feet.semantics,
            below.semantics,
            dir,
            goal,
            dimension,
            options,
            edges,
            onFenceGateBlocked,
          );
        }
        this.#tryCardinalDescendOrFall(
          botView,
          world,
          node,
          feet.block,
          feet.semantics,
          dir,
          goal,
          dimension,
          options,
          edges,
          onFenceGateBlocked,
        );
      }
      return filterBlockedEdges(edges, options?.blockedEdges);
    }

    for (const dir of CARDINAL_DIRS) {
      this.#tryCardinalTraverseOrDoorOrBridge(
        botView,
        world,
        node,
        feet.block,
        feet.semantics,
        below.semantics,
        dir,
        goal,
        dimension,
        options,
        edges,
        onFenceGateBlocked,
      );
      this.#tryCardinalAscend(
        botView,
        world,
        node,
        feet.block,
        feet.semantics,
        below.semantics,
        dir,
        goal,
        dimension,
        options,
        edges,
        onFenceGateBlocked,
      );
      this.#tryCardinalDescendOrFall(
        botView,
        world,
        node,
        feet.block,
        feet.semantics,
        dir,
        goal,
        dimension,
        options,
        edges,
        onFenceGateBlocked,
      );
      if (options?.allowParkour !== false) {
        this.#tryCardinalParkour(
          botView,
          world,
          node,
          feet.block,
          feet.semantics,
          below.semantics,
          dir,
          dimension,
          options,
          edges,
        );
      }
    }

    for (const dir of DIAGONAL_DIRS) {
      this.#tryDiagonal(
        botView,
        world,
        node,
        below.semantics,
        dir,
        dimension,
        options,
        edges,
      );
    }

    this.#tryPillarOrClimbUp(
      botView,
      world,
      node,
      feet.semantics,
      below.semantics,
      dimension,
      options,
      edges,
    );
    this.#tryClimbDown(
      botView,
      world,
      node,
      feet.semantics,
      below.semantics,
      dimension,
      options,
      edges,
    );

    return filterBlockedEdges(edges, options?.blockedEdges);
  }

  #generateWaterMoves(
    botView: McBotLike,
    world: VirtualWorldReader,
    node: BlockPos,
    _feetSem: BlockSemantics,
    _headSem: BlockSemantics,
    atSurface: boolean,
    goal: PathGoal,
    dimension: string,
    options: PlannerOptions | undefined,
    edges: GeneratedMoveEdge[],
  ): void {
    // 1. 尝试竖直上浮 `water_pillar_up`（包括受控破 1x1 自然冰洞）
    const upEdge = this.#tryWaterPillarUp(
      botView,
      world,
      node,
      dimension,
      options,
    );
    if (upEdge !== null) {
      edges.push(upEdge);
    }

    // 2. 水下内部格允许带较高代价横游以穿过水下洞穴/悬崖（优先上浮，不再死锁）
    if (!atSurface) {
      const extraHorizCost = upEdge === null ? 0 : 24;
      const waterOnly = upEdge !== null;
      for (const dir of CARDINAL_DIRS) {
        this.#trySubmergedCeilingSwim(
          botView,
          world,
          node,
          dir,
          dimension,
          options,
          edges,
          extraHorizCost,
          waterOnly,
        );
      }

      // 允许水下直潜（目标更低直接按正常水游计价；若贴顶受阻且目标同高或更高，最多下潜 3 格钻过水下拱门）
      const goalDeepFloor =
        goal.kind === 'near' || goal.kind === 'exact' ? Math.floor(goal.y) : node.y;
      const divingForTarget = (goal.kind === 'near' || goal.kind === 'exact') && goalDeepFloor < node.y;
      const allowArchDive = !divingForTarget && upEdge === null && node.y > goalDeepFloor - 3;
      if (divingForTarget || allowArchDive) {
        const downPos: BlockPos = { x: node.x, y: node.y - 1, z: node.z };
        const downCell = world.readAt(downPos);
        if (
          downCell.block !== null &&
          isSwimmableWaterCell(downCell.semantics) &&
          this.#checkAutonomyAndBlacklist(botView, downPos, dimension, options)
        ) {
          edges.push({
            move: {
              kind: 'downward',
              from: node,
              to: downPos,
              waypoint: { x: downPos.x + 0.5, y: downPos.y, z: downPos.z + 0.5 },
              cost: divingForTarget ? WALK_ONE_IN_WATER_COST : WALK_ONE_IN_WATER_COST * 3,
              inWater: true,
              blockOps: [],
              allowOvershoot: false,
            },
            nextWorld: world,
          });
        }
      }
      return;
    }

    // 3. 表层水格 `y_surf`：允许横游、同高登岸、严格 +1 登岸（`water_exit_ascend`）与纯水面斜游
    for (const dir of CARDINAL_DIRS) {
      this.#trySurfaceWaterHorizontalAndExit(
        botView,
        world,
        node,
        dir,
        dimension,
        options,
        edges,
      );
    }

    for (const dir of DIAGONAL_DIRS) {
      this.#trySurfaceWaterDiagonal(
        botView,
        world,
        node,
        dir,
        dimension,
        options,
        edges,
      );
    }

    if (
      (goal.kind === 'near' || goal.kind === 'exact') &&
      Math.floor(goal.y) < node.y
    ) {
      const downPos: BlockPos = { x: node.x, y: node.y - 1, z: node.z };
      const downCell = world.readAt(downPos);
      if (
        downCell.block !== null &&
        isSwimmableWaterCell(downCell.semantics) &&
        this.#checkAutonomyAndBlacklist(botView, downPos, dimension, options)
      ) {
        edges.push({
          move: {
            kind: 'downward',
            from: node,
            to: downPos,
            waypoint: { x: downPos.x + 0.5, y: downPos.y, z: downPos.z + 0.5 },
            cost: WALK_ONE_IN_WATER_COST,
            inWater: true,
            blockOps: [],
            allowOvershoot: false,
          },
          nextWorld: world,
        });
      }
    }
  }

  #tryWaterPillarUp(
    botView: McBotLike,
    world: VirtualWorldReader,
    node: BlockPos,
    dimension: string,
    options: PlannerOptions | undefined,
  ): GeneratedMoveEdge | null {
    const upPos: BlockPos = { x: node.x, y: node.y + 1, z: node.z };
    const upHeadPos: BlockPos = { x: node.x, y: node.y + 2, z: node.z };

    if (!this.#checkAutonomyAndBlacklist(botView, upPos, dimension, options)) {
      return null;
    }

    const upFeet = world.readAt(upPos);
    const upHead = world.readAt(upHeadPos);
    if (upFeet.block === null || upHead.block === null) return null;
    if (isDangerousCell(upFeet.semantics) || isDangerousCell(upHead.semantics)) {
      return null;
    }

    let workWorld = world;
    const ops: PlannedBlockOp[] = [];
    let breakCost = 0;

    // 检查新脚部 (x, y+1, z)
    if (!isSwimmableWaterCell(upFeet.semantics)) {
      if (
        upFeet.semantics.iceKind === 'fragile_ice' &&
        options?.allowFragileIceBreak === true
      ) {
        const brk = this.#tryEvaluateDig(
          workWorld,
          node,
          upPos,
          'water_ice_escape',
          true,
          false,
          dimension,
          options,
        );
        if (brk === null) return null;
        workWorld = workWorld.clone();
        for (const p of brk.brokenPositions) {
          workWorld.applyBreak(p, { hasSilkTouch: brk.hasSilkTouch });
        }
        ops.push(...brk.ops);
        breakCost += brk.cost;
      } else {
        return null;
      }
    }

    // 再次确认新脚部是否成为可游水格（破冰融水后或原本即是水）
    const upFeetAfter = workWorld.readAt(upPos);
    if (!isSwimmableWaterCell(upFeetAfter.semantics)) {
      return null;
    }

    // 检查新头部 (x, y+2, z)：允许为水、干燥空气/可穿植被，或受控破自然脆弱冰
    const upHeadAfter = workWorld.readAt(upHeadPos);
    if (upHeadAfter.block === null || isDangerousCell(upHeadAfter.semantics)) {
      return null;
    }

    if (
      !isSwimmableWaterCell(upHeadAfter.semantics) &&
      !isDryPassableCell(upHeadAfter.semantics)
    ) {
      if (
        upHeadAfter.semantics.iceKind === 'fragile_ice' &&
        options?.allowFragileIceBreak === true
      ) {
        const brk = this.#tryEvaluateDig(
          workWorld,
          node,
          upHeadPos,
          'water_ice_escape',
          true,
          false,
          dimension,
          options,
        );
        if (brk === null) return null;
        if (workWorld === world) workWorld = world.clone();
        for (const p of brk.brokenPositions) {
          workWorld.applyBreak(p, { hasSilkTouch: brk.hasSilkTouch });
        }
        ops.push(...brk.ops);
        breakCost += brk.cost;
      } else {
        return null;
      }
    }

    return {
      move: {
        kind: 'water_pillar_up',
        from: node,
        to: upPos,
        waypoint: { x: upPos.x + 0.5, y: upPos.y, z: upPos.z + 0.5 },
        cost: WATER_PILLAR_UP_COST + breakCost,
        inWater: true,
        blockOps: ops,
        allowOvershoot: false,
      },
      nextWorld: workWorld,
    };
  }

  #trySubmergedCeilingSwim(
    botView: McBotLike,
    world: VirtualWorldReader,
    node: BlockPos,
    dir: HorizontalDir,
    dimension: string,
    options: PlannerOptions | undefined,
    edges: GeneratedMoveEdge[],
    extraHorizCost = 0,
    waterOnly = false,
  ): void {
    const nx = node.x + dir.dx;
    const nz = node.z + dir.dz;
    const toPos: BlockPos = { x: nx, y: node.y, z: nz };
    if (!this.#checkAutonomyAndBlacklist(botView, toPos, dimension, options)) return;

    const nFeet = world.readAt(toPos);
    const nHead = world.readAt({ x: nx, y: node.y + 1, z: nz });
    if (nFeet.block === null || nHead.block === null) return;
    if (isDangerousCell(nFeet.semantics) || isDangerousCell(nHead.semantics)) return;

    const nFeetOk =
      isSwimmableWaterCell(nFeet.semantics) ||
      (!waterOnly &&
        isDryPassableCell(nFeet.semantics) &&
        (() => {
          const b = world.readAt({ x: nx, y: node.y - 1, z: nz });
          return b.block !== null && isDryStandableFloor(b.semantics);
        })());
    const nHeadOk =
      isSwimmableWaterCell(nHead.semantics) || isDryPassableCell(nHead.semantics);

    if (!nFeetOk || !nHeadOk) return;

    edges.push({
      move: {
        kind: 'traverse',
        from: node,
        to: toPos,
        waypoint: { x: nx + 0.5, y: node.y, z: nz + 0.5 },
        cost: WALK_ONE_IN_WATER_COST + DEEP_WATER_HORIZ_PENALTY + extraHorizCost,
        inWater: true,
        blockOps: [],
        allowOvershoot: false,
      },
      nextWorld: world,
    });
  }

  #trySurfaceWaterHorizontalAndExit(
    botView: McBotLike,
    world: VirtualWorldReader,
    node: BlockPos,
    dir: HorizontalDir,
    dimension: string,
    options: PlannerOptions | undefined,
    edges: GeneratedMoveEdge[],
  ): void {
    const nx = node.x + dir.dx;
    const nz = node.z + dir.dz;

    // A. 同高水平横游 / 同高踏上干岸
    const sameTo: BlockPos = { x: nx, y: node.y, z: nz };
    if (this.#checkAutonomyAndBlacklist(botView, sameTo, dimension, options)) {
      const nFeet = world.readAt(sameTo);
      const nHead = world.readAt({ x: nx, y: node.y + 1, z: nz });
      const nBelow = world.readAt({ x: nx, y: node.y - 1, z: nz });
      if (
        nFeet.block !== null &&
        nHead.block !== null &&
        nBelow.block !== null &&
        !isDangerousCell(nFeet.semantics) &&
        !isDangerousCell(nHead.semantics) &&
        (!isDangerousCell(nBelow.semantics) || nBelow.semantics.isWaterloggedSolid)
      ) {
        if (
          isSwimmableWaterCell(nFeet.semantics) &&
          isDryPassableCell(nHead.semantics)
        ) {
          edges.push({
            move: {
              kind: 'traverse',
              from: node,
              to: sameTo,
              waypoint: { x: nx + 0.5, y: node.y, z: nz + 0.5 },
              cost: WALK_ONE_IN_WATER_COST,
              inWater: true,
              blockOps: [],
              allowOvershoot: false,
            },
            nextWorld: world,
          });
        } else if (
          isDryPassableCell(nFeet.semantics) &&
          isDryPassableCell(nHead.semantics) &&
          (isDryStandableFloor(nBelow.semantics) || nBelow.semantics.isWaterloggedSolid) &&
          !nFeet.semantics.isDoorLike
        ) {
          edges.push({
            move: {
              kind: 'traverse',
              from: node,
              to: sameTo,
              waypoint: { x: nx + 0.5, y: resolveLandingY(node.y, nBelow.semantics), z: nz + 0.5 },
              cost:
                WALK_ONE_IN_WATER_COST +
                (nBelow.semantics.isWaterloggedSolid ? 45 : 0) +
                (nBelow.semantics.isFarmland ? FARMLAND_STEP_PENALTY : 0),
              inWater: true,
              blockOps: [],
              allowOvershoot: false,
            },
            nextWorld: world,
          });
        }
      }
    }

    // B. 严格整数 +1 跨上实心干岸/冰边（`water_exit_ascend`，完全绕开 water.shapes 断层）
    const exitTo: BlockPos = { x: nx, y: node.y + 1, z: nz };
    if (!this.#checkAutonomyAndBlacklist(botView, exitTo, dimension, options)) return;

    const srcAboveHead = world.readAt({ x: node.x, y: node.y + 2, z: node.z });
    if (srcAboveHead.block === null || !isDryPassableCell(srcAboveHead.semantics)) {
      return;
    }

    const dstFloor = world.readAt({ x: nx, y: node.y, z: nz });
    const dstFeet = world.readAt(exitTo);
    const dstHead = world.readAt({ x: nx, y: node.y + 2, z: nz });
    if (dstFloor.block === null || dstFeet.block === null || dstHead.block === null) {
      return;
    }
    if (!isDryStandableFloor(dstFloor.semantics)) {
      return;
    }
    if (isDangerousCell(dstFeet.semantics) || isDangerousCell(dstHead.semantics)) {
      return;
    }
    if (dstFeet.semantics.isDoorLike || dstHead.semantics.isDoorLike) {
      return;
    }

    if (isDryPassableCell(dstFeet.semantics) && isDryPassableCell(dstHead.semantics)) {
      const farmPenalty = dstFloor.semantics.isFarmland ? FARMLAND_STEP_PENALTY : 0;
      edges.push({
        move: {
          kind: 'water_exit_ascend',
          from: node,
          to: exitTo,
          waypoint: {
            x: nx + 0.5,
            y: resolveLandingY(exitTo.y, dstFloor.semantics),
            z: nz + 0.5,
          },
          cost: WALK_ONE_IN_WATER_COST + JUMP_ONE_BLOCK_COST + JUMP_PENALTY + farmPenalty,
          inWater: true,
          blockOps: [],
          allowOvershoot: false,
        },
        nextWorld: world,
      });
    }
  }

  #trySurfaceWaterDiagonal(
    botView: McBotLike,
    world: VirtualWorldReader,
    node: BlockPos,
    dir: HorizontalDir,
    dimension: string,
    options: PlannerOptions | undefined,
    edges: GeneratedMoveEdge[],
  ): void {
    const nx = node.x + dir.dx;
    const nz = node.z + dir.dz;
    const toPos: BlockPos = { x: nx, y: node.y, z: nz };
    if (!this.#checkAutonomyAndBlacklist(botView, toPos, dimension, options)) return;

    // 仅在四柱均无门/危险块且两侧角及目标均为可游表层水时允许水面斜游
    for (const [cx, cz] of [
      [node.x + dir.dx, node.z],
      [node.x, node.z + dir.dz],
      [nx, nz],
    ] as const) {
      const f = world.readAt({ x: cx, y: node.y, z: cz });
      const h = world.readAt({ x: cx, y: node.y + 1, z: cz });
      if (f.block === null || h.block === null) return;
      if (isDangerousCell(f.semantics) || isDangerousCell(h.semantics)) return;
      if (f.semantics.isDoorLike || h.semantics.isDoorLike) return;
      if (!isSwimmableWaterCell(f.semantics) || !isDryPassableCell(h.semantics)) {
        return;
      }
    }

    edges.push({
      move: {
        kind: 'diagonal',
        from: node,
        to: toPos,
        waypoint: { x: nx + 0.5, y: node.y, z: nz + 0.5 },
        cost: Math.SQRT2 * WALK_ONE_IN_WATER_COST,
        inWater: true,
        blockOps: [],
        allowOvershoot: false,
      },
      nextWorld: world,
    });
  }

  #canLeaveSourceDoorway(
    fromBlock: McBlockView,
    fromSem: BlockSemantics,
    dir: HorizontalDir,
  ): boolean {
    if (!fromSem.isDoorLike) return true;
    const geom = resolveDoorGeometryForState(fromBlock, fromSem, fromSem.doorOpen);
    return canDirectionCrossDoor(geom.allowX, geom.allowZ, dir.dx, dir.dz);
  }

  #tryCardinalTraverseOrDoorOrBridge(
    botView: McBotLike,
    world: VirtualWorldReader,
    node: BlockPos,
    fromBlock: McBlockView,
    fromSem: BlockSemantics,
    fromBelowSem: BlockSemantics,
    dir: HorizontalDir,
    goal: PathGoal,
    dimension: string,
    options: PlannerOptions | undefined,
    edges: GeneratedMoveEdge[],
    onFenceGateBlocked?: (pos: BlockPos) => void,
  ): void {
    if (!this.#canLeaveSourceDoorway(fromBlock, fromSem, dir)) return;

    const nx = node.x + dir.dx;
    const nz = node.z + dir.dz;
    const toPos: BlockPos = { x: nx, y: node.y, z: nz };
    if (!this.#checkAutonomyAndBlacklist(botView, toPos, dimension, options)) return;

    const nFeet = world.readAt(toPos);
    const nHead = world.readAt({ x: nx, y: node.y + 1, z: nz });
    const nBelow = world.readAt({ x: nx, y: node.y - 1, z: nz });
    if (nFeet.block === null || nHead.block === null || nBelow.block === null) return;
    if (isHardNonDiggableDanger(nFeet.semantics) || isHardNonDiggableDanger(nHead.semantics)) return;

    // 1. 若目标为门或栅栏门（已开 或 allowOpenDoors 下可受控开启的非铁门）
    if (nFeet.semantics.isDoorLike || nHead.semantics.isDoorLike) {
      this.#tryEnterPortalHorizontal(
        botView,
        world,
        node,
        toPos,
        nFeet,
        nHead,
        nBelow,
        dir,
        goal,
        dimension,
        options,
        edges,
        onFenceGateBlocked,
      );
      return;
    }

    // 2. 目标同高为表层水（从干岸走进浅水/水表）
    if (
      isSwimmableWaterCell(nFeet.semantics) &&
      isDryPassableCell(nHead.semantics) &&
      !isDangerousCell(nBelow.semantics)
    ) {
      edges.push({
        move: {
          kind: 'traverse',
          from: node,
          to: toPos,
          waypoint: { x: nx + 0.5, y: node.y, z: nz + 0.5 },
          cost: WALK_ONE_IN_WATER_COST,
          inWater: false,
          blockOps: [],
          allowOvershoot: false,
        },
        nextWorld: world,
      });
      return;
    }

    // 3. 常规干燥通道（含可选受控挖通阻挡 + 先挖再搭桥）
    let workWorld = world;
    const ops: PlannedBlockOp[] = [];
    let breakCost = 0;

    // 先清头顶 (nx, y+1, nz)，再清脚部 (nx, y, nz)，防止重力砂先落后再卡脚
    for (const checkPos of [
      { x: nx, y: node.y + 1, z: nz },
      { x: nx, y: node.y, z: nz },
    ] as const) {
      const cell = workWorld.readAt(checkPos);
      if (cell.block === null || isHardNonDiggableDanger(cell.semantics)) return;
      if (HAZARD_NON_PASSABLE_NAMES.has(cell.semantics.name) && options?.allowDig !== true) return;
      if (cell.semantics.isDoorLike) return;
      if (isDryPassableCell(cell.semantics)) continue;
      if (options?.allowDig !== true) return;

      const brk = this.#tryEvaluateDig(
        workWorld,
        node,
        checkPos,
        'pathing',
        false,
        true,
        dimension,
        options,
      );
      if (brk === null) return;
      if (workWorld === world) workWorld = world.clone();
      for (const p of brk.brokenPositions) {
        workWorld.applyBreak(p, { hasSilkTouch: brk.hasSilkTouch });
      }
      ops.push(...brk.ops);
      breakCost += brk.cost;
    }

    const belowAfter = workWorld.readAt({ x: nx, y: node.y - 1, z: nz });
    if (belowAfter.block === null) return;
    const dstFeetAfter = workWorld.readAt(toPos);
    const enteringClimbable =
      dstFeetAfter.block !== null &&
      dstFeetAfter.semantics.isClimbable &&
      !isDangerousCell(belowAfter.semantics);

    if (isDryStandableFloor(belowAfter.semantics) || enteringClimbable) {
      if (
        !fromSem.isClimbable &&
        !enteringClimbable &&
        blocksLowCeilingStepUp(workWorld, node, toPos, fromBelowSem, belowAfter.semantics)
      ) {
        return;
      }
      const soulSand =
        nFeet.semantics.name === 'soul_sand' ||
        belowAfter.semantics.name === 'soul_sand';
      const baseCost = soulSand
        ? WALK_ONE_OVER_SOUL_SAND_COST
        : WALK_ONE_BLOCK_COST;
      const farmPenalty = belowAfter.semantics.isFarmland ? FARMLAND_STEP_PENALTY : 0;
      const moveKind: MoveKind = 'traverse';
      const rim = computeRimAndHazardPenalty(workWorld, toPos, options);
      const allowOvershoot =
        ops.length === 0 &&
        !fromSem.isDoorLike &&
        !fromSem.isClimbable &&
        !enteringClimbable &&
        !belowAfter.semantics.isFarmland &&
        !rim.hasHazard &&
        nFeet.semantics.isAir &&
        nHead.semantics.isAir;

      edges.push({
        move: {
          kind: moveKind,
          from: node,
          to: toPos,
          waypoint: {
            x: nx + 0.5,
            y: enteringClimbable ? node.y : resolveLandingY(node.y, belowAfter.semantics),
            z: nz + 0.5,
          },
          cost: baseCost + farmPenalty + breakCost + rim.penalty,
          inWater: false,
          blockOps: ops,
          allowOvershoot,
        },
        nextWorld: workWorld,
      });
      return;
    }

    // 4. 目标脚下无实心支撑 -> 尝试廉价搭桥（`bridge`）
    if (options?.allowPlace !== true || workWorld.scaffoldBudget <= 0) {
      return;
    }

    const bridgePos: BlockPos = { x: nx, y: node.y - 1, z: nz };
    if (this.#zones?.isProtected(bridgePos) === true) {
      return;
    }
    if (!this.#checkAutonomyAndBlacklist(botView, bridgePos, dimension, options)) {
      return;
    }

    // 若待搭桥格被不可替换非支撑异物阻挡且 allowDig=true，允许先挖后放
    if (!isReplaceableForPlacement(belowAfter.semantics)) {
      if (options.allowDig !== true) return;
      const brk = this.#tryEvaluateDig(
        workWorld,
        node,
        bridgePos,
        'pathing',
        false,
        true,
        dimension,
        options,
      );
      if (brk === null) return;
      if (workWorld === world) workWorld = world.clone();
      for (const p of brk.brokenPositions) {
        workWorld.applyBreak(p, { hasSilkTouch: brk.hasSilkTouch });
      }
      ops.push(...brk.ops);
      breakCost += brk.cost;
    }

    const placeSupport = workWorld.canPlaceAgainst(bridgePos);
    if (!placeSupport.ok) return;

    if (workWorld === world) workWorld = world.clone();
    const placedName = workWorld.applyPlace(bridgePos);
    if (placedName === null) return;

    ops.push({
      kind: 'place',
      pos: bridgePos,
      itemNames: [placedName],
    });

    edges.push({
      move: {
        kind: 'bridge',
        from: node,
        to: toPos,
        waypoint: { x: nx + 0.5, y: node.y, z: nz + 0.5 },
        cost: SNEAK_ONE_BLOCK_COST + PLACE_BLOCK_PENALTY + BRIDGE_EXTRA_PENALTY + breakCost,
        inWater: false,
        blockOps: ops,
        allowOvershoot: false,
      },
      nextWorld: workWorld,
    });
  }

  #tryEnterPortalHorizontal(
    botView: McBotLike,
    world: VirtualWorldReader,
    node: BlockPos,
    toPos: BlockPos,
    nFeet: { readonly block: McBlockView | null; readonly semantics: BlockSemantics },
    nHead: { readonly block: McBlockView | null; readonly semantics: BlockSemantics },
    nBelow: { readonly block: McBlockView | null; readonly semantics: BlockSemantics },
    dir: HorizontalDir,
    goal: PathGoal,
    dimension: string,
    options: PlannerOptions | undefined,
    edges: GeneratedMoveEdge[],
    onFenceGateBlocked?: (pos: BlockPos) => void,
  ): void {
    if (!isDryStandableFloor(nBelow.semantics)) return;

    const portalBlock = nFeet.semantics.isDoorLike ? nFeet.block : nHead.block;
    const portalSem = nFeet.semantics.isDoorLike ? nFeet.semantics : nHead.semantics;
    const portalPos = nFeet.semantics.isDoorLike
      ? toPos
      : { x: toPos.x, y: toPos.y + 1, z: toPos.z };

    // 另一格（例如栅栏门头顶一格）必须允许通过
    if (!nHead.semantics.isDoorLike && !isDryPassableCell(nHead.semantics)) {
      return;
    }
    if (!nFeet.semantics.isDoorLike && !isDryPassableCell(nFeet.semantics)) {
      return;
    }

    let fenceGatePenalty = 0;
    const gateEntryPos =
      nFeet.semantics.isDoorLike && isFenceGateBlockName(nFeet.semantics.name)
        ? toPos
        : nHead.semantics.isDoorLike && isFenceGateBlockName(nHead.semantics.name)
          ? { x: toPos.x, y: toPos.y + 1, z: toPos.z }
          : null;
    if (gateEntryPos !== null) {
      const gateSem = gateEntryPos === toPos ? nFeet.semantics : nHead.semantics;
      if (!isFenceGateEntryAllowed(gateEntryPos, gateSem, goal, options)) {
        onFenceGateBlocked?.(gateEntryPos);
        return;
      }
      if (!isExactGoalOnPos(goal, gateEntryPos)) {
        fenceGatePenalty = FENCE_GATE_TRANSIT_PENALTY;
      }
    }

    const feetCurGeom = nFeet.semantics.isDoorLike
      ? resolveDoorGeometryForState(nFeet.block, nFeet.semantics, nFeet.semantics.doorOpen)
      : null;
    const headCurGeom = nHead.semantics.isDoorLike
      ? resolveDoorGeometryForState(nHead.block, nHead.semantics, nHead.semantics.doorOpen)
      : null;
    const currentlyPassable =
      (feetCurGeom === null || canDirectionCrossDoor(feetCurGeom.allowX, feetCurGeom.allowZ, dir.dx, dir.dz)) &&
      (headCurGeom === null || canDirectionCrossDoor(headCurGeom.allowX, headCurGeom.allowZ, dir.dx, dir.dz));

    const ops: PlannedBlockOp[] = [];
    let workWorld = world;
    let extraCost = fenceGatePenalty;
    let chosenGeom: DoorAxisGeometry;

    if (currentlyPassable) {
      chosenGeom =
        feetCurGeom ??
        headCurGeom ?? { allowX: true, allowZ: true, centerDx: 0.5, centerDz: 0.5 };
    } else {
      // 铁门绝不主动开启/切换，仅当前物理已通时可正交穿过
      if (
        portalSem.doorIsIron ||
        (nFeet.semantics.isDoorLike && nFeet.semantics.doorIsIron) ||
        (nHead.semantics.isDoorLike && nHead.semantics.doorIsIron) ||
        options?.allowOpenDoors !== true
      ) {
        return;
      }

      const targetOpen = !portalSem.doorOpen;
      const toggledGeom = resolveDoorGeometryForState(portalBlock, portalSem, targetOpen);
      if (!canDirectionCrossDoor(toggledGeom.allowX, toggledGeom.allowZ, dir.dx, dir.dz)) {
        return;
      }
      if (!this.#checkAutonomyAndBlacklist(botView, portalPos, dimension, options)) {
        return;
      }
      workWorld = world.clone().applyOpenDoor(portalPos, targetOpen);
      ops.push({
        kind: 'open_door',
        pos: portalPos,
        expectedBlockName: portalSem.name,
        ...(targetOpen === false ? { desiredOpen: false } : {}),
      });
      extraCost += OPEN_DOOR_PENALTY;
      chosenGeom = toggledGeom;
    }

    const doorCenter: Vec3Like = {
      x: toPos.x + chosenGeom.centerDx,
      y: toPos.y,
      z: toPos.z + chosenGeom.centerDz,
    };

    edges.push({
      move: {
        kind: 'doorway',
        from: node,
        to: toPos,
        waypoint: doorCenter,
        doorCenter,
        cost: WALK_ONE_BLOCK_COST + extraCost,
        inWater: false,
        blockOps: ops,
        allowOvershoot: false,
      },
      nextWorld: workWorld,
    });
  }

  #tryCardinalAscend(
    botView: McBotLike,
    world: VirtualWorldReader,
    node: BlockPos,
    fromBlock: McBlockView,
    fromSem: BlockSemantics,
    fromBelowSem: BlockSemantics,
    dir: HorizontalDir,
    goal: PathGoal,
    dimension: string,
    options: PlannerOptions | undefined,
    edges: GeneratedMoveEdge[],
    onFenceGateBlocked?: (pos: BlockPos) => void,
  ): void {
    if (!this.#canLeaveSourceDoorway(fromBlock, fromSem, dir)) return;

    const nx = node.x + dir.dx;
    const nz = node.z + dir.dz;
    const toPos: BlockPos = { x: nx, y: node.y + 1, z: nz };
    if (!this.#checkAutonomyAndBlacklist(botView, toPos, dimension, options)) return;

    const dstFloor = world.readAt({ x: nx, y: node.y, z: nz });
    if (dstFloor.block === null || !isDryStandableFloor(dstFloor.semantics)) return;
    // 禁止从地面/侧面向多格竹脚手架柱体斜跳（应先 traverse 步入底部脚手架再垂直攀升）
    if (dstFloor.semantics.name === 'scaffolding') {
      const toFeetProbe = world.readAt(toPos);
      if (toFeetProbe.block !== null && toFeetProbe.semantics.name === 'scaffolding') {
        return;
      }
    }

    if (fromSem.isClimbable) {
      if (dstFloor.semantics.topSurfaceOffset > 1.25) return;
    } else {
      const heightDiff =
        node.y + dstFloor.semantics.topSurfaceOffset - (node.y - 1 + fromBelowSem.topSurfaceOffset);
      if (heightDiff > 1.25) return;
    }

    let workWorld = world;
    const ops: PlannedBlockOp[] = [];
    let breakCost = 0;
    let doorGeom: DoorAxisGeometry | null = null;
    let openedDoorInCol = false;

    // 检查头顶 (x, y+2, z) 与目标空间 (nx, y+2, nz)、(nx, y+1, nz)
    for (const checkPos of [
      { x: node.x, y: node.y + 2, z: node.z },
      { x: nx, y: node.y + 2, z: nz },
      { x: nx, y: node.y + 1, z: nz },
    ] as const) {
      const cell = workWorld.readAt(checkPos);
      if (cell.block === null || isHardNonDiggableDanger(cell.semantics)) return;
      if (HAZARD_NON_PASSABLE_NAMES.has(cell.semantics.name) && options?.allowDig !== true) return;
      if (cell.semantics.isDoorLike) {
        if (checkPos.x !== nx || checkPos.z !== nz) return;
        const stepDoor = this.#tryPassOrOpenSteppedDoor(
          botView,
          workWorld,
          checkPos,
          cell,
          dir,
          goal,
          dimension,
          options,
          openedDoorInCol,
          onFenceGateBlocked,
        );
        if (stepDoor === null) return;
        workWorld = stepDoor.world;
        doorGeom = stepDoor.geom;
        breakCost += stepDoor.extraCost;
        if (stepDoor.op !== null) {
          ops.push(stepDoor.op);
          breakCost += OPEN_DOOR_PENALTY;
          openedDoorInCol = true;
        }
        continue;
      }
      if (isDryPassableCell(cell.semantics)) continue;
      if (options?.allowDig !== true) return;

      const brk = this.#tryEvaluateDig(
        workWorld,
        node,
        checkPos,
        'pathing',
        false,
        true,
        dimension,
        options,
      );
      if (brk === null) return;
      if (workWorld === world) workWorld = world.clone();
      for (const p of brk.brokenPositions) {
        workWorld.applyBreak(p, { hasSilkTouch: brk.hasSilkTouch });
      }
      ops.push(...brk.ops);
      breakCost += brk.cost;
    }

    const dstFeetAfter = workWorld.readAt(toPos);
    const rim = computeRimAndHazardPenalty(workWorld, toPos, options);
    const farmPenalty = dstFloor.semantics.isFarmland ? FARMLAND_STEP_PENALTY : 0;
    const doorCenter =
      doorGeom !== null
        ? {
            x: nx + doorGeom.centerDx,
            y: resolveLandingY(toPos.y, dstFloor.semantics),
            z: nz + doorGeom.centerDz,
          }
        : dstFeetAfter.semantics.isDoorLike
          ? {
              x: nx + dstFeetAfter.semantics.doorCenterDx,
              y: resolveLandingY(toPos.y, dstFloor.semantics),
              z: nz + dstFeetAfter.semantics.doorCenterDz,
            }
          : undefined;

    edges.push({
      move: {
        kind: 'ascend',
        from: node,
        to: toPos,
        waypoint: doorCenter ?? {
          x: nx + 0.5,
          y: resolveLandingY(toPos.y, dstFloor.semantics),
          z: nz + 0.5,
        },
        ...(doorCenter !== undefined ? { doorCenter } : {}),
        cost:
          (fromSem.isClimbable
            ? LADDER_OR_WATER_UP_COST + WALK_ONE_BLOCK_COST
            : WALK_ONE_BLOCK_COST +
              JUMP_ONE_BLOCK_COST +
              JUMP_PENALTY +
              (isNaturalHillClimbFloor(dstFloor.semantics) ? UPHILL_ASCEND_EXTRA_PENALTY : 0)) +
          breakCost +
          rim.penalty +
          farmPenalty,
        inWater: false,
        blockOps: ops,
        allowOvershoot: false,
      },
      nextWorld: workWorld,
    });
  }

  #tryPassOrOpenSteppedDoor(
    botView: McBotLike,
    world: VirtualWorldReader,
    cellPos: BlockPos,
    cell: { readonly block: McBlockView | null; readonly semantics: BlockSemantics },
    dir: HorizontalDir,
    goal: PathGoal,
    dimension: string,
    options: PlannerOptions | undefined,
    alreadyOpenedInCol: boolean,
    onFenceGateBlocked?: (pos: BlockPos) => void,
  ): {
    readonly world: VirtualWorldReader;
    readonly geom: DoorAxisGeometry;
    readonly op: PlannedBlockOp | null;
    readonly extraCost: number;
  } | null {
    let fenceGatePenalty = 0;
    if (isFenceGateBlockName(cell.semantics.name)) {
      if (!isFenceGateEntryAllowed(cellPos, cell.semantics, goal, options)) {
        onFenceGateBlocked?.(cellPos);
        return null;
      }
      if (!isExactGoalOnPos(goal, cellPos)) {
        fenceGatePenalty = FENCE_GATE_TRANSIT_PENALTY;
      }
    }

    const curGeom = resolveDoorGeometryForState(cell.block, cell.semantics, cell.semantics.doorOpen);
    if (canDirectionCrossDoor(curGeom.allowX, curGeom.allowZ, dir.dx, dir.dz)) {
      return { world, geom: curGeom, op: null, extraCost: fenceGatePenalty };
    }
    if (alreadyOpenedInCol || cell.semantics.doorIsIron || options?.allowOpenDoors !== true) {
      return null;
    }

    // 双格门统一作用于下半扇格，避免对上下半扇重复开关（仅当当前格不是下半扇时才回找下半扇）
    let portalPos = cellPos;
    let portalCell = cell;
    if (
      isDoorBlockName(cell.semantics.name) &&
      !isFenceGateBlockName(cell.semantics.name) &&
      readDoorProp(cell.block, 'half') !== 'lower'
    ) {
      const belowDoor = world.readAt({ x: cellPos.x, y: cellPos.y - 1, z: cellPos.z });
      if (
        belowDoor.block !== null &&
        belowDoor.semantics.isDoorLike &&
        !belowDoor.semantics.doorIsIron &&
        isDoorBlockName(belowDoor.semantics.name) &&
        !isFenceGateBlockName(belowDoor.semantics.name) &&
        readDoorProp(belowDoor.block, 'half') !== 'upper'
      ) {
        portalPos = { x: cellPos.x, y: cellPos.y - 1, z: cellPos.z };
        portalCell = belowDoor;
      }
    }

    const targetOpen = !portalCell.semantics.doorOpen;
    const toggledGeom = resolveDoorGeometryForState(portalCell.block, portalCell.semantics, targetOpen);
    if (!canDirectionCrossDoor(toggledGeom.allowX, toggledGeom.allowZ, dir.dx, dir.dz)) {
      return null;
    }
    if (!this.#checkAutonomyAndBlacklist(botView, portalPos, dimension, options)) {
      return null;
    }

    const nextWorld = world.clone().applyOpenDoor(portalPos, targetOpen);
    return {
      world: nextWorld,
      geom: toggledGeom,
      extraCost: fenceGatePenalty,
      op: {
        kind: 'open_door',
        pos: portalPos,
        expectedBlockName: portalCell.semantics.name,
        ...(targetOpen === false ? { desiredOpen: false } : {}),
      },
    };
  }

  #tryCardinalDescendOrFall(
    botView: McBotLike,
    world: VirtualWorldReader,
    node: BlockPos,
    fromBlock: McBlockView,
    fromSem: BlockSemantics,
    dir: HorizontalDir,
    goal: PathGoal,
    dimension: string,
    options: PlannerOptions | undefined,
    edges: GeneratedMoveEdge[],
    onFenceGateBlocked?: (pos: BlockPos) => void,
  ): void {
    if (!this.#canLeaveSourceDoorway(fromBlock, fromSem, dir)) return;

    const nx = node.x + dir.dx;
    const nz = node.z + dir.dz;

    let workWorld = world;
    const ops: PlannedBlockOp[] = [];
    let breakCost = 0;
    let doorGeom: DoorAxisGeometry | null = null;
    let openedDoorInCol = false;

    // 侧列 y+1 与 y 必须先可穿过
    for (const checkPos of [
      { x: nx, y: node.y + 1, z: nz },
      { x: nx, y: node.y, z: nz },
    ] as const) {
      const cell = workWorld.readAt(checkPos);
      if (cell.block === null || isHardNonDiggableDanger(cell.semantics)) return;
      if (HAZARD_NON_PASSABLE_NAMES.has(cell.semantics.name) && options?.allowDig !== true) return;
      if (cell.semantics.isDoorLike) {
        const stepDoor = this.#tryPassOrOpenSteppedDoor(
          botView,
          workWorld,
          checkPos,
          cell,
          dir,
          goal,
          dimension,
          options,
          openedDoorInCol,
          onFenceGateBlocked,
        );
        if (stepDoor === null) return;
        workWorld = stepDoor.world;
        doorGeom = stepDoor.geom;
        breakCost += stepDoor.extraCost;
        if (stepDoor.op !== null) {
          ops.push(stepDoor.op);
          breakCost += OPEN_DOOR_PENALTY;
          openedDoorInCol = true;
        }
        continue;
      }
      if (isDryPassableCell(cell.semantics)) continue;
      if (options?.allowDig !== true) return;

      const brk = this.#tryEvaluateDig(
        workWorld,
        node,
        checkPos,
        'pathing',
        false,
        true,
        dimension,
        options,
      );
      if (brk === null) return;
      if (workWorld === world) workWorld = world.clone();
      for (const p of brk.brokenPositions) {
        workWorld.applyBreak(p, { hasSilkTouch: brk.hasSilkTouch });
      }
      ops.push(...brk.ops);
      breakCost += brk.cost;
    }

    const maxDropDown = Math.max(1, Math.min(16, Math.floor(options?.maxDropDown ?? 3)));
    const maxWaterDrop = Math.max(maxDropDown, 8);

    // 从 y-1 向下扫描落地格
    for (let k = 1; k <= maxWaterDrop + 1; k += 1) {
      const probePos: BlockPos = { x: nx, y: node.y - k, z: nz };
      const probe = workWorld.readAt(probePos);
      if (probe.block === null || isDangerousCell(probe.semantics)) return;
      if (probe.semantics.isDoorLike) {
        if (k !== 1) return;
        const stepDoor = this.#tryPassOrOpenSteppedDoor(
          botView,
          workWorld,
          probePos,
          probe,
          dir,
          goal,
          dimension,
          options,
          openedDoorInCol,
          onFenceGateBlocked,
        );
        if (stepDoor === null) return;
        workWorld = stepDoor.world;
        doorGeom = stepDoor.geom;
        breakCost += stepDoor.extraCost;
        if (stepDoor.op !== null) {
          ops.push(stepDoor.op);
          breakCost += OPEN_DOOR_PENALTY;
          openedDoorInCol = true;
        }
        continue;
      }

      // 落入可游水池
      if (isSwimmableWaterCell(probe.semantics)) {
        if (!this.#checkAutonomyAndBlacklist(botView, probePos, dimension, options)) {
          return;
        }
        const waterDropPenalty = getDeepWaterDropPenalty(k);
        edges.push({
          move: {
            kind: k === 1 ? 'descend' : 'fall',
            from: node,
            to: probePos,
            waypoint: { x: nx + 0.5, y: probePos.y, z: nz + 0.5 },
            cost: WALK_OFF_BLOCK_COST + getFallCost(k) + breakCost + waterDropPenalty,
            inWater: false,
            blockOps: ops,
            allowOvershoot: false,
          },
          nextWorld: workWorld,
        });
        return;
      }

      // 竹脚手架顶面为实体可站立面（非潜行不会下沉），不可当无底梯子生成 descend 边；下柱走 downward
      if (
        k === 1 &&
        probe.semantics.isClimbable &&
        probe.semantics.name !== 'scaffolding' &&
        isDryPassableCell(probe.semantics)
      ) {
        if (this.#checkAutonomyAndBlacklist(botView, probePos, dimension, options)) {
          edges.push({
            move: {
              kind: 'descend',
              from: node,
              to: probePos,
              waypoint: { x: nx + 0.5, y: probePos.y, z: nz + 0.5 },
              cost: WALK_OFF_BLOCK_COST + LADDER_DOWN_ONE_COST + breakCost,
              inWater: false,
              blockOps: ops,
              allowOvershoot: false,
            },
            nextWorld: workWorld,
          });
        }
        return;
      }

      // 落上干燥实心地面（落点脚部 = node.y - k + 1）
      if (isDryStandableFloor(probe.semantics)) {
        const drop = k - 1;
        if (drop <= 0 || drop > maxDropDown) return;

        const landPos: BlockPos = { x: nx, y: node.y - drop, z: nz };
        if (!this.#checkAutonomyAndBlacklist(botView, landPos, dimension, options)) {
          return;
        }
        let pitTrapPenalty = 0;
        if (
          drop >= 2 &&
          !isNearGoalPocket(landPos, goal) &&
          !hasWalkablePocketExit(workWorld, landPos)
        ) {
          if (drop >= 4) {
            if (options?.allowDig !== true && options?.allowPlace !== true) {
              return;
            }
            pitTrapPenalty = PIT_TRAP_DROP_PENALTY * 2;
          } else {
            pitTrapPenalty = PIT_TRAP_DROP_PENALTY;
          }
        }
        const dropPenalty = getDryDropPenalty(drop);
        const farmPenalty = probe.semantics.isFarmland ? FARMLAND_TRAMPLE_RISK_PENALTY : 0;
        const memPenalty =
          typeof options?.hazardPenaltyAt === 'function'
            ? Math.max(0, options.hazardPenaltyAt(landPos))
            : 0;
        const landDoorCenter =
          doorGeom !== null
            ? {
                x: nx + doorGeom.centerDx,
                y: resolveLandingY(landPos.y, probe.semantics),
                z: nz + doorGeom.centerDz,
              }
            : undefined;
        edges.push({
          move: {
            kind: drop === 1 ? 'descend' : 'fall',
            from: node,
            to: landPos,
            waypoint: landDoorCenter ?? {
              x: nx + 0.5,
              y: resolveLandingY(landPos.y, probe.semantics),
              z: nz + 0.5,
            },
            ...(landDoorCenter !== undefined ? { doorCenter: landDoorCenter } : {}),
            cost:
              WALK_OFF_BLOCK_COST +
              getFallCost(drop) +
              breakCost +
              dropPenalty +
              pitTrapPenalty +
              farmPenalty +
              memPenalty,
            inWater: false,
            blockOps: ops,
            allowOvershoot: false,
          },
          nextWorld: workWorld,
        });
        return;
      }

      if (!isDryPassableCell(probe.semantics)) {
        return;
      }
    }
  }

  #tryCardinalParkour(
    botView: McBotLike,
    world: VirtualWorldReader,
    node: BlockPos,
    fromBlock: McBlockView,
    fromSem: BlockSemantics,
    fromBelowSem: BlockSemantics,
    dir: HorizontalDir,
    dimension: string,
    options: PlannerOptions | undefined,
    edges: GeneratedMoveEdge[],
  ): void {
    if (fromSem.isClimbable || fromSem.isDoorLike) return;
    if (!this.#canLeaveSourceDoorway(fromBlock, fromSem, dir)) return;
    if (!isDryStandableFloor(fromBelowSem)) return;
    if (
      fromBelowSem.name === 'soul_sand' ||
      fromBelowSem.name === 'honey_block' ||
      fromBelowSem.friction > 0.7
    ) {
      return;
    }

    const takeoffCeil = world.readAt({ x: node.x, y: node.y + 2, z: node.z });
    if (
      takeoffCeil.block === null ||
      !isDryPassableCell(takeoffCeil.semantics) ||
      takeoffCeil.semantics.isDoorLike
    ) {
      return;
    }

    const rawFood: unknown = Reflect.get(botView as object, 'food');
    const canSprint = typeof rawFood !== 'number' || !Number.isFinite(rawFood) || rawFood > 6;

    for (const gap of [1, 2] as const) {
      if (gap === 2 && !canSprint) continue;

      let gapValid = true;
      let hasDeepGap = false;
      let needTopPlus3Clearance = false;

      for (let g = 1; g <= gap; g += 1) {
        const gx = node.x + dir.dx * g;
        const gz = node.z + dir.dz * g;
        const gFeet = world.readAt({ x: gx, y: node.y, z: gz });
        const gHead = world.readAt({ x: gx, y: node.y + 1, z: gz });
        const gTop = world.readAt({ x: gx, y: node.y + 2, z: gz });
        if (
          gFeet.block === null ||
          gHead.block === null ||
          gTop.block === null ||
          !isDryPassableCell(gFeet.semantics) ||
          !isDryPassableCell(gHead.semantics) ||
          !isDryPassableCell(gTop.semantics) ||
          gFeet.semantics.isDoorLike ||
          gHead.semantics.isDoorLike ||
          gTop.semantics.isDoorLike
        ) {
          gapValid = false;
          break;
        }

        const gBelow1 = world.readAt({ x: gx, y: node.y - 1, z: gz });
        const gBelow2 = world.readAt({ x: gx, y: node.y - 2, z: gz });
        if (
          gBelow1.block === null ||
          gBelow1.semantics.isLavaFire ||
          gBelow1.semantics.isBubbleColumn
        ) {
          gapValid = false;
          break;
        }
        // 禁止跑酷翻越 1.5 格高栅栏、石墙或栅栏门（含相邻高 1 格坡面）
        if (
          gBelow1.semantics.topSurfaceOffset > 1.05 ||
          isFenceGateBlockName(gBelow1.semantics.name)
        ) {
          gapValid = false;
          break;
        }
        if (
          gBelow2.block !== null &&
          (gBelow2.semantics.isLavaFire || gBelow2.semantics.isBubbleColumn)
        ) {
          gapValid = false;
          break;
        }
        if (isDangerousCell(gBelow1.semantics) || (gBelow2.block !== null && isDangerousCell(gBelow2.semantics))) {
          hasDeepGap = true;
        }
        // 若中间格脚下本来就能干地站立（非耕地），无需跨跳
        if (isDryStandableFloor(gBelow1.semantics) && !gBelow1.semantics.isFarmland) {
          gapValid = false;
          break;
        }

        const gTop3 = world.readAt({ x: gx, y: node.y + 3, z: gz });
        if (
          gTop3.block !== null &&
          isDryPassableCell(gTop3.semantics) &&
          !gTop3.semantics.isDoorLike
        ) {
          needTopPlus3Clearance = true;
        }

        const dropProbe = probeColumnDrop(world, gx, node.y, gz, 3);
        if (!dropProbe.isWater && dropProbe.drop >= 3) {
          hasDeepGap = true;
        }
      }
      if (!gapValid) continue;

      const lx = node.x + dir.dx * (gap + 1);
      const lz = node.z + dir.dz * (gap + 1);
      const landDys: readonly (-1 | 0 | 1)[] = gap === 1 ? [0, -1, 1] : [0, -1];

      for (const landDy of landDys) {
        if (landDy === 1 && !needTopPlus3Clearance) continue;

        const toPos: BlockPos = { x: lx, y: node.y + landDy, z: lz };
        if (!this.#checkAutonomyAndBlacklist(botView, toPos, dimension, options)) continue;

        const landFloor = world.readAt({ x: lx, y: toPos.y - 1, z: lz });
        if (
          landFloor.block === null ||
          !isDryStandableFloor(landFloor.semantics) ||
          landFloor.semantics.name === 'soul_sand' ||
          landFloor.semantics.name === 'honey_block' ||
          landFloor.semantics.friction > 0.7
        ) {
          continue;
        }

        const landFeet = world.readAt(toPos);
        const landHead = world.readAt({ x: lx, y: toPos.y + 1, z: lz });
        if (
          landFeet.block === null ||
          landHead.block === null ||
          !isDryPassableCell(landFeet.semantics) ||
          !isDryPassableCell(landHead.semantics) ||
          landFeet.semantics.isDoorLike ||
          landHead.semantics.isDoorLike
        ) {
          continue;
        }

        if (landDy >= 0) {
          const landTop2 = world.readAt({ x: lx, y: node.y + 2, z: lz });
          if (
            landTop2.block === null ||
            !isDryPassableCell(landTop2.semantics) ||
            landTop2.semantics.isDoorLike
          ) {
            continue;
          }
          if (landDy === 1) {
            const landTop3 = world.readAt({ x: lx, y: node.y + 3, z: lz });
            if (
              landTop3.block === null ||
              !isDryPassableCell(landTop3.semantics) ||
              landTop3.semantics.isDoorLike
            ) {
              continue;
            }
          }
        }

        const rim = computeRimAndHazardPenalty(world, toPos, options);
        const span = gap + 1;
        const basePenalty = gap === 1 ? PARKOUR_1_GAP_PENALTY : PARKOUR_2_GAP_PENALTY;
        const deepPenalty = hasDeepGap ? PARKOUR_DEEP_GAP_CAUTION_PENALTY : 0;
        const uphillExtra = landDy > 0 ? 4 : 0;
        const farmPenalty = landFloor.semantics.isFarmland ? FARMLAND_TRAMPLE_RISK_PENALTY : 0;

        edges.push({
          move: {
            kind: 'parkour',
            from: node,
            to: toPos,
            waypoint: {
              x: lx + 0.5,
              y: resolveLandingY(toPos.y, landFloor.semantics),
              z: lz + 0.5,
            },
            cost:
              span * SPRINT_ONE_BLOCK_COST +
              JUMP_ONE_BLOCK_COST +
              JUMP_PENALTY +
              basePenalty +
              deepPenalty +
              uphillExtra +
              farmPenalty +
              rim.penalty,
            inWater: false,
            blockOps: [],
            allowOvershoot: false,
          },
          nextWorld: world,
        });
        break;
      }
    }
  }

  #tryDiagonal(
    botView: McBotLike,
    world: VirtualWorldReader,
    node: BlockPos,
    fromBelowSem: BlockSemantics,
    dir: HorizontalDir,
    dimension: string,
    options: PlannerOptions | undefined,
    edges: GeneratedMoveEdge[],
  ): void {
    // 禁止任何触及门/栅栏门格子的斜切
    for (const [cx, cz] of [
      [node.x, node.z],
      [node.x + dir.dx, node.z + dir.dz],
      [node.x + dir.dx, node.z],
      [node.x, node.z + dir.dz],
    ] as const) {
      for (const dy of [0, 1] as const) {
        const cell = world.readAt({ x: cx, y: node.y + dy, z: cz });
        if (cell.block !== null && cell.semantics.isDoorLike) {
          return;
        }
      }
    }

    const nx = node.x + dir.dx;
    const nz = node.z + dir.dz;

    // 仅在纯通畅无拆放条件下尝试 dy ∈ {0, 1, -1}
    for (const dy of [0, 1, -1] as const) {
      const toPos: BlockPos = { x: nx, y: node.y + dy, z: nz };
      if (!this.#checkAutonomyAndBlacklist(botView, toPos, dimension, options)) continue;

      const cornerCheckY = dy === 1 ? node.y + 1 : node.y;
      const flank1Feet = world.readAt({ x: node.x + dir.dx, y: cornerCheckY, z: node.z });
      const flank1Head = world.readAt({ x: node.x + dir.dx, y: cornerCheckY + 1, z: node.z });
      const flank2Feet = world.readAt({ x: node.x, y: cornerCheckY, z: node.z + dir.dz });
      const flank2Head = world.readAt({ x: node.x, y: cornerCheckY + 1, z: node.z + dir.dz });

      if (
        flank1Feet.block === null ||
        flank1Head.block === null ||
        flank2Feet.block === null ||
        flank2Head.block === null
      ) {
        continue;
      }
      if (
        !isDryPassableCell(flank1Feet.semantics) ||
        !isDryPassableCell(flank1Head.semantics) ||
        !isDryPassableCell(flank2Feet.semantics) ||
        !isDryPassableCell(flank2Head.semantics)
      ) {
        continue;
      }
      if (dy <= 0) {
        const flank1Below = world.readAt({ x: node.x + dir.dx, y: cornerCheckY - 1, z: node.z });
        const flank2Below = world.readAt({ x: node.x, y: cornerCheckY - 1, z: node.z + dir.dz });
        if (
          (flank1Below.block !== null &&
            (flank1Below.semantics.topSurfaceOffset > 1.05 ||
              isFenceGateBlockName(flank1Below.semantics.name))) ||
          (flank2Below.block !== null &&
            (flank2Below.semantics.topSurfaceOffset > 1.05 ||
              isFenceGateBlockName(flank2Below.semantics.name)))
        ) {
          continue;
        }
      }

      if (dy === 1) {
        const srcCeil = world.readAt({ x: node.x, y: node.y + 2, z: node.z });
        if (srcCeil.block === null || !isDryPassableCell(srcCeil.semantics)) continue;
      }
      if (dy === -1) {
        const dstTopAir = world.readAt({ x: nx, y: node.y + 1, z: nz });
        if (dstTopAir.block === null || !isDryPassableCell(dstTopAir.semantics)) continue;
      }

      const dstFeet = world.readAt(toPos);
      const dstHead = world.readAt({ x: nx, y: toPos.y + 1, z: nz });
      const dstBelow = world.readAt({ x: nx, y: toPos.y - 1, z: nz });
      if (dstFeet.block === null || dstHead.block === null || dstBelow.block === null) {
        continue;
      }
      if (
        !isDryPassableCell(dstFeet.semantics) ||
        !isDryPassableCell(dstHead.semantics) ||
        !isDryStandableFloor(dstBelow.semantics)
      ) {
        continue;
      }

      if (dy === 0) {
        if (
          blocksLowCeilingStepUp(world, node, toPos, fromBelowSem, dstBelow.semantics, [
            { x: node.x + dir.dx, y: node.y + 2, z: node.z },
            { x: node.x, y: node.y + 2, z: node.z + dir.dz },
          ])
        ) {
          continue;
        }
      }
      if (dy === 1) {
        const heightDiff =
          node.y + dstBelow.semantics.topSurfaceOffset - (node.y - 1 + fromBelowSem.topSurfaceOffset);
        if (heightDiff > 1.25) continue;
      }

      const minY = Math.min(node.y, toPos.y);
      const flank1Drop = probeColumnDrop(world, node.x + dir.dx, minY, node.z, WATER_DROP_PROBE_MAX_DEPTH);
      const flank2Drop = probeColumnDrop(world, node.x, minY, node.z + dir.dz, WATER_DROP_PROBE_MAX_DEPTH);
      if (
        flank1Drop.isHazard ||
        flank2Drop.isHazard ||
        (!flank1Drop.isWater && flank1Drop.drop >= 3) ||
        (!flank2Drop.isWater && flank2Drop.drop >= 3)
      ) {
        continue;
      }
      const flankMediumDrop =
        (!flank1Drop.isWater && flank1Drop.drop === 2) ||
        (!flank2Drop.isWater && flank2Drop.drop === 2);

      const rim = computeRimAndHazardPenalty(world, toPos, options);
      const flankPenalty = flankMediumDrop ? CLIFF_RIM_ADJACENT_PENALTY : 0;
      const farmPenalty = dstBelow.semantics.isFarmland
        ? dy === -1
          ? FARMLAND_TRAMPLE_RISK_PENALTY
          : FARMLAND_STEP_PENALTY
        : 0;

      const cost =
        (dy === 0
          ? Math.SQRT2 * WALK_ONE_BLOCK_COST
          : dy === 1
            ? Math.SQRT2 * WALK_ONE_BLOCK_COST +
              JUMP_ONE_BLOCK_COST +
              JUMP_PENALTY +
              (isNaturalHillClimbFloor(dstBelow.semantics) ? UPHILL_ASCEND_EXTRA_PENALTY : 0)
            : Math.SQRT2 * WALK_OFF_BLOCK_COST + getFallCost(1)) +
        rim.penalty +
        flankPenalty +
        farmPenalty;

      edges.push({
        move: {
          kind: 'diagonal',
          from: node,
          to: toPos,
          waypoint: {
            x: nx + 0.5,
            y: resolveLandingY(toPos.y, dstBelow.semantics),
            z: nz + 0.5,
          },
          cost,
          inWater: false,
          blockOps: [],
          allowOvershoot:
            dy === 0 &&
            dstFeet.semantics.isAir &&
            dstHead.semantics.isAir &&
            !rim.hasHazard &&
            !flankMediumDrop,
        },
        nextWorld: world,
      });
      // 同格水平可达时不再额外生成上下斜角
      if (dy === 0) break;
    }
  }

  #tryPillarOrClimbUp(
    botView: McBotLike,
    world: VirtualWorldReader,
    node: BlockPos,
    fromSem: BlockSemantics,
    fromBelowSem: BlockSemantics,
    dimension: string,
    options: PlannerOptions | undefined,
    edges: GeneratedMoveEdge[],
  ): void {
    const upPos: BlockPos = { x: node.x, y: node.y + 1, z: node.z };
    const ceilPos: BlockPos = { x: node.x, y: node.y + 2, z: node.z };
    if (!checkAutonomyAndBlacklist(botView, upPos, dimension, options)) return;

    const upHead = world.readAt(ceilPos);
    if (upHead.block === null || isDangerousCell(upHead.semantics)) return;

    // 1. 若当前格为梯子/藤蔓/脚手架，免费攀爬向上（梯子/藤蔓要求上一格仍为可攀爬柱体，脚手架可攀至顶层脚手架正上方的空气格）
    if (fromSem.isClimbable && isDryPassableCell(upHead.semantics)) {
      const upFeet = world.readAt(upPos);
      if (
        upFeet.block !== null &&
        !isDangerousCell(upFeet.semantics) &&
        (upFeet.semantics.isClimbable || fromSem.name === 'scaffolding') &&
        isDryPassableCell(upFeet.semantics)
      ) {
        edges.push({
          move: {
            kind: 'ascend',
            from: node,
            to: upPos,
            waypoint: { x: upPos.x + 0.5, y: upPos.y, z: upPos.z + 0.5 },
            cost: LADDER_OR_WATER_UP_COST,
            inWater: false,
            blockOps: [],
            allowOvershoot: false,
          },
          nextWorld: world,
        });
        return;
      }
    }

    // 2. 受控 1x1 垫脚（`pillar`，支持先挖头顶阻挡再垫脚）
    if (options?.allowPlace !== true || world.scaffoldBudget <= 0) return;
    if (fromSem.isDoorLike || fromBelowSem.topSurfaceOffset < 0.8) return;
    if (!isReplaceableForPlacement(fromSem)) return;
    if (this.#zones?.isProtected(node) === true) return;
    if (!this.#checkAutonomyAndBlacklist(botView, node, dimension, options)) return;

    let workWorld = world;
    const ops: PlannedBlockOp[] = [];
    let breakCost = 0;

    if (!isDryPassableCell(upHead.semantics)) {
      if (options.allowDig !== true) return;
      const brk = this.#tryEvaluateDig(
        workWorld,
        node,
        ceilPos,
        'pathing',
        false,
        true,
        dimension,
        options,
      );
      if (brk === null) return;
      workWorld = workWorld.clone();
      for (const p of brk.brokenPositions) {
        workWorld.applyBreak(p, { hasSilkTouch: brk.hasSilkTouch });
      }
      ops.push(...brk.ops);
      breakCost += brk.cost;
    }

    const support = workWorld.canPlaceAgainst(node);
    if (!support.ok) return;

    if (workWorld === world) workWorld = world.clone();
    const placedName = workWorld.applyPlace(node);
    if (placedName === null) return;

    ops.push({
      kind: 'place',
      pos: floorBlockPos(node),
      itemNames: [placedName],
    });

    edges.push({
      move: {
        kind: 'pillar',
        from: node,
        to: upPos,
        waypoint: { x: upPos.x + 0.5, y: upPos.y, z: upPos.z + 0.5 },
        cost:
          WALK_ONE_BLOCK_COST +
          JUMP_ONE_BLOCK_COST +
          JUMP_PENALTY +
          PLACE_BLOCK_PENALTY +
          PILLAR_EXTRA_PENALTY +
          breakCost,
        inWater: false,
        blockOps: ops,
        allowOvershoot: false,
      },
      nextWorld: workWorld,
    });
  }

  #tryClimbDown(
    botView: McBotLike,
    world: VirtualWorldReader,
    node: BlockPos,
    fromSem: BlockSemantics,
    fromBelowSem: BlockSemantics,
    dimension: string,
    options: PlannerOptions | undefined,
    edges: GeneratedMoveEdge[],
  ): void {
    const downPos: BlockPos = { x: node.x, y: node.y - 1, z: node.z };
    if (!this.#checkAutonomyAndBlacklist(botView, downPos, dimension, options)) return;

    if (!fromSem.isClimbable && !fromBelowSem.isClimbable) return;
    if (!isDryPassableCell(fromBelowSem)) return;

    const downFloor = world.readAt({ x: node.x, y: node.y - 2, z: node.z });
    if (downFloor.block === null || isDangerousCell(downFloor.semantics)) return;
    if (!isDryStandableFloor(downFloor.semantics) && !downFloor.semantics.isClimbable) {
      return;
    }

    edges.push({
      move: {
        kind: 'downward',
        from: node,
        to: downPos,
        waypoint: { x: downPos.x + 0.5, y: downPos.y, z: downPos.z + 0.5 },
        cost: LADDER_DOWN_ONE_COST,
        inWater: false,
        blockOps: [],
        allowOvershoot: false,
      },
      nextWorld: world,
    });
  }

  #tryEvaluateDig(
    world: VirtualWorldReader,
    selfNode: BlockPos,
    targetPos: BlockPos,
    mode: 'pathing' | 'water_ice_escape',
    inWater: boolean,
    onGround: boolean,
    dimension: string,
    options: PlannerOptions | undefined,
  ): BreakEvaluation | null {
    const selfPos: Vec3Like = {
      x: selfNode.x + 0.5,
      y: selfNode.y,
      z: selfNode.z + 0.5,
    };
    const botView = world.asBotView(selfPos);
    const bpos = floorBlockPos(targetPos);

    if (!this.#checkAutonomyAndBlacklist(botView, bpos, dimension, options)) {
      return null;
    }

    const { block, semantics } = world.readAt(bpos);
    if (block === null) return null;
    if (semantics.isAir) {
      return { ops: [], brokenPositions: [], cost: 0, hasSilkTouch: false };
    }

    // 显式 ProtectedZone 硬保护（非外部玩家基地且显式放行自有蓝图时允许受控破壁）
    const activeZone = this.#zones?.findZoneContaining(bpos) ?? null;
    const allowOwnBpInZone =
      activeZone !== null &&
      activeZone.kind !== 'player_base' &&
      options?.allowOwnBlueprintInProtectedZone === true &&
      options?.isOwnBlueprint?.(bpos, semantics.name) === true;
    if (activeZone !== null && !allowOwnBpInZone) {
      return null;
    }

    const isSelfPlaced = (p: BlockPos, blkName?: string | null): boolean =>
      world.isVirtuallyPlaced(p) || (options?.isSelfPlaced?.(p, blkName) ?? false);

    const decision = this.#safety.checkCanDig(botView, bpos, {
      mode,
      selfPosition: selfPos,
      allowFragileIceBreak: options?.allowFragileIceBreak === true,
      isSelfPlaced,
      ...(options?.isOwnBlueprint !== undefined ? { isOwnBlueprint: options.isOwnBlueprint } : {}),
      ...(options?.allowOwnBlueprintInProtectedZone === true
        ? { allowOwnBlueprintInProtectedZone: true }
        : {}),
    });
    if (!decision.allowed) {
      return null;
    }

    const sortedExtraColumn: BlockPos[] = [];
    if (decision.extraBreakColumn !== undefined) {
      const seenKeys = new Set<string>();
      for (const rawColPos of decision.extraBreakColumn) {
        const colPos = floorBlockPos(rawColPos);
        const colKey = `${colPos.x},${colPos.y},${colPos.z}`;
        if (seenKeys.has(colKey)) continue;
        seenKeys.add(colKey);

        const reachDx = colPos.x + 0.5 - selfPos.x;
        const reachDy = colPos.y + 0.5 - (selfPos.y + 1.62);
        const reachDz = colPos.z + 0.5 - selfPos.z;
        if (reachDx * reachDx + reachDy * reachDy + reachDz * reachDz > 25) {
          return null;
        }
        if (!this.#checkAutonomyAndBlacklist(botView, colPos, dimension, options)) {
          return null;
        }
        if (this.#zones?.isProtected(colPos) === true) {
          return null;
        }
        sortedExtraColumn.push(colPos);
      }
      sortedExtraColumn.sort((a, b) => b.y - a.y);
    }

    const profile = this.#toolAdapter.profileFor(botView, block, {
      inWater,
      onGround,
      ...(options?.ignoreLowDurability === true ? { ignoreLowDurability: true } : {}),
    });
    if (!profile.canBreak || !Number.isFinite(profile.durationTicks)) {
      return null;
    }
    if (profile.durationTicks > 1200) {
      return null;
    }

    const isOwnBp =
      mode === 'pathing' && (options?.isOwnBlueprint?.(bpos, semantics.name) === true);

    const extraColumn = sortedExtraColumn;
    const ops: PlannedBlockOp[] = [];
    const brokenPositions: BlockPos[] = [];
    let hasOwnBpExtra = false;
    for (const colPos of extraColumn) {
      const colRead = world.readAt(colPos);
      const colIsOwnBp =
        mode === 'pathing' && (options?.isOwnBlueprint?.(colPos, colRead.semantics.name) === true);
      if (colIsOwnBp) {
        hasOwnBpExtra = true;
      }
      ops.push({
        kind: 'break',
        pos: colPos,
        ...(colRead.semantics.name !== ''
          ? { expectedBlockName: colRead.semantics.name }
          : {}),
        ...(colIsOwnBp ? { patchBackOwnBlueprint: true } : {}),
      });
      brokenPositions.push(colPos);
    }
    ops.push({
      kind: 'break',
      pos: bpos,
      expectedBlockName: semantics.name,
      ...(isOwnBp ? { patchBackOwnBlueprint: true } : {}),
    });
    brokenPositions.push(bpos);

    const cost = computeBreakCost({
      durationTicks: profile.durationTicks,
      penaltyMultiplier: decision.penaltyMultiplier,
      canHarvest: profile.canHarvest,
      extraBreakCount: extraColumn.length,
      ownBlueprint: isOwnBp || hasOwnBpExtra,
    });

    // 若存在额外落砂柱但 computeBreakCost 已计入，避免重复加算 BREAK_ADDITIONAL_PENALTY
    void BREAK_ADDITIONAL_PENALTY;

    return {
      ops,
      brokenPositions,
      cost,
      hasSilkTouch: profile.hasSilkTouch,
    };
  }
}

function resolveLandingY(nodeY: number, floorSem: BlockSemantics): number {
  if (floorSem.topSurfaceOffset >= 0.25 && floorSem.topSurfaceOffset < 0.99) {
    return nodeY - 1 + floorSem.topSurfaceOffset;
  }
  return nodeY;
}
