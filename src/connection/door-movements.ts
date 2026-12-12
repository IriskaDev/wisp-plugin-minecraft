/**
 * 门前穿行与深水表面逃逸寻路扩展（基于 mineflayer-pathfinder `Movements`）。
 *
 * 设计要点：
 *   1. 严格保留所有保守移动限制（`canDig=false`、`canOpenDoors=false`、`scafoldingBlocks=[]`、`maxDropDown=2` 等）；
 *   2. 仅对「已打开（`open=true`）」且门扇允许当前行进方向的门 / 栅栏门放行（`safe=true`, `physical=false`, `height=pos.y+dy`），
 *      关闭的木门/铁门/栅栏门与侧向阻挡门扇仍保持 `safe=false, physical=true`；
 *   3. 在 `getMoveDiagonal` 禁止任何触及门/栅栏门格子的斜切，强制正交对齐门洞居中穿过；
 *   4. 增强深水与 4 种含水植物（`seagrass`/`tall_seagrass`/`kelp`/`kelp_plant`）处理：
 *      - 深水 `getMoveUp` 代价 `0.5` 垂升至水面；
 *      - 未贴顶水下水平横游追加 `+4` 惩罚；
 *      - 表层水格 `getMoveJumpUp` 绕开 `water.shapes` 断层直接上岸；
 *      - `bubble_column` 与含水实心块（`waterlogged`）严格避让/阻挡；
 *   5. `sanitizeDoorWaypoints` 同时修正门顶 `y+1` 错位、保护水草航点不被压低，
 *      并折叠同列连续水升航点（每 6 格保留检查点），保持幂等。
 */

import { createRequire } from 'node:module';
import { Vec3 } from 'vec3';
import {
  isDoorBlockName,
  isFenceGateBlockName,
  readBlockOpenState,
  readBlockProperties,
  type McBlockView,
} from '../primitives/world.js';
import { normalizeMcBlockName } from '../runtime/supervisor.js';

export interface PathfinderPosLike {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly offset?: (dx: number, dy: number, dz: number) => unknown;
}

export interface PathfinderNodeLike {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly remainingBlocks?: number;
}

export interface PathfinderDirLike {
  readonly x: number;
  readonly z: number;
}

export interface PathfinderBlockLike {
  name?: string;
  type?: number;
  boundingBox?: string;
  shapes?: readonly (readonly number[])[];
  position?: PathfinderPosLike;
  getProperties?: () => Readonly<Record<string, string | number | boolean>>;
  open?: boolean;
  half?: string;
  waterlogged?: boolean;
  climbable?: boolean;
  safe?: boolean;
  physical?: boolean;
  replaceable?: boolean;
  liquid?: boolean;
  height?: number;
  canFall?: boolean;
  openable?: boolean;
}

export interface PathfinderWaypointLike {
  x: number;
  y: number;
  z: number;
  toBreak?: readonly unknown[];
  toPlace?: readonly unknown[];
}

export interface PathfinderMovementsLike {
  canDig: boolean;
  allow1by1towers: boolean;
  allowParkour: boolean;
  scafoldingBlocks: number[];
  canOpenDoors: boolean;
  maxDropDown: number;
  infiniteLiquidDropdownDistance: boolean;
  blocksToAvoid: { has(id: number): boolean };
  getNumEntitiesAt?(pos: PathfinderNodeLike | undefined, dx: number, dy: number, dz: number): number;
  getBlock(pos: PathfinderNodeLike | undefined, dx: number, dy: number, dz: number): PathfinderBlockLike;
  getLandingBlock(node: PathfinderNodeLike, dir: PathfinderDirLike): PathfinderBlockLike | null;
  getMoveForward(node: PathfinderNodeLike, dir: PathfinderDirLike, neighbors: unknown[]): void;
  getMoveJumpUp(node: PathfinderNodeLike, dir: PathfinderDirLike, neighbors: unknown[]): void;
  getMoveDropDown(node: PathfinderNodeLike, dir: PathfinderDirLike, neighbors: unknown[]): void;
  getMoveDiagonal(node: PathfinderNodeLike, dir: PathfinderDirLike, neighbors: unknown[]): void;
  getMoveUp?(node: PathfinderNodeLike, neighbors: unknown[]): void;
}

export type PathfinderMovementsConstructor = new (bot: unknown) => PathfinderMovementsLike;

export interface PathfinderModuleLike {
  readonly pathfinder: unknown;
  readonly Movements: PathfinderMovementsConstructor;
}

export interface PathfinderStateLike {
  movements?: unknown;
  setMovements?: (m: unknown) => void;
  LOSWhenPlacingBlocks?: boolean;
  getPathFromTo?: (
    movements: unknown,
    startPos: unknown,
    goal: unknown,
    options?: Record<string, unknown>,
  ) => Generator<{ result?: { path?: PathfinderWaypointLike[] }; astarContext?: unknown }, void, unknown>;
}

export interface PathfinderBotLike {
  readonly entity?: { readonly position?: PathfinderPosLike | null } | null;
  blockAt?: (pos: unknown, extraInfos?: boolean) => PathfinderBlockLike | null;
  on?: (event: string, cb: (...args: unknown[]) => void) => void;
  once?: (event: string, cb: (...args: unknown[]) => void) => void;
  removeListener?: (event: string, cb: (...args: unknown[]) => void) => void;
  pathfinder?: PathfinderStateLike | null;
}

const WATER_UP_MOVE_COST = 0.5;
const DEEP_WATER_HORIZ_EXTRA_COST = 4;
const WATER_EXIT_ASCEND_COST = 2.5;
const WATER_PILLAR_FOLD_CHUNK = 6;

const PURE_WATER_NAMES: ReadonlySet<string> = new Set(['water', 'flowing_water']);
const SWIMMABLE_WATER_PLANTS: ReadonlySet<string> = new Set([
  'seagrass',
  'tall_seagrass',
  'kelp',
  'kelp_plant',
]);
const NON_SWIMMABLE_LIQUID_NAMES: ReadonlySet<string> = new Set([
  'lava',
  'flowing_lava',
  'bubble_column',
]);
const WATERLOGGED_SOLID_EXACT: ReadonlySet<string> = new Set([
  'stairs',
  'slab',
  'trapdoor',
  'trap_door',
  'fence',
  'wall',
]);

type MoveConstructor = new (
  x: number,
  y: number,
  z: number,
  remainingBlocks: number,
  cost: number,
  toBreak?: unknown[],
  toPlace?: unknown[],
  parkour?: boolean,
) => unknown;

const requireFromHere = createRequire(import.meta.url);
const derivedClassCache = new WeakMap<PathfinderMovementsConstructor, PathfinderMovementsConstructor>();
const wrappedPathGenerators = new WeakSet<Function>();
const installedBots = new WeakSet<object>();

let cachedMoveCtor: MoveConstructor | null | undefined;

function getMoveConstructor(): MoveConstructor | null {
  if (cachedMoveCtor !== undefined) return cachedMoveCtor;
  try {
    const mod = requireFromHere('mineflayer-pathfinder/lib/move') as unknown;
    cachedMoveCtor = typeof mod === 'function' ? (mod as MoveConstructor) : null;
  } catch {
    cachedMoveCtor = null;
  }
  return cachedMoveCtor;
}

function createPfMove(
  x: number,
  y: number,
  z: number,
  remainingBlocks: number,
  cost: number,
): unknown {
  const Ctor = getMoveConstructor();
  if (Ctor !== null) {
    return new Ctor(x, y, z, remainingBlocks, cost, [], [], false);
  }
  const fx = Math.floor(x);
  const fy = Math.floor(y);
  const fz = Math.floor(z);
  const vec = new Vec3(fx, fy, fz) as Vec3 & {
    remainingBlocks: number;
    cost: number;
    toBreak: unknown[];
    toPlace: unknown[];
    parkour: boolean;
    hash: string;
  };
  vec.remainingBlocks = remainingBlocks;
  vec.cost = cost;
  vec.toBreak = [];
  vec.toPlace = [];
  vec.parkour = false;
  vec.hash = `${fx},${fy},${fz}`;
  return vec;
}

function isPortalBlock(blk: PathfinderBlockLike | null | undefined): blk is PathfinderBlockLike {
  if (blk === null || blk === undefined || typeof blk.name !== 'string') return false;
  return isDoorBlockName(blk.name) || isFenceGateBlockName(blk.name);
}

function isOpenPortalBlock(blk: PathfinderBlockLike | null | undefined): boolean {
  if (!isPortalBlock(blk)) return false;
  return readBlockOpenState(blk as unknown as McBlockView) === true;
}

function isSolidForDiagonal(b: PathfinderBlockLike | null | undefined): boolean {
  return b?.physical === true || (b?.physical === undefined && b?.boundingBox === 'block');
}

function isSwimmableWaterName(name: string): boolean {
  return PURE_WATER_NAMES.has(name) || SWIMMABLE_WATER_PLANTS.has(name);
}

function isWaterloggedSolidPfBlock(blk: PathfinderBlockLike | null | undefined): boolean {
  if (blk === null || blk === undefined) return false;
  const name = normalizeMcBlockName(blk.name);
  if (name === '' || isSwimmableWaterName(name) || name === 'bubble_column') {
    return false;
  }
  const props = readBlockProperties(blk as unknown as McBlockView);
  const rawWl =
    props !== null && props['waterlogged'] !== undefined
      ? props['waterlogged']
      : Reflect.get(blk as object, 'waterlogged');
  const wl = rawWl === true || rawWl === 'true' || rawWl === 1 || rawWl === '1';
  if (!wl) return false;

  const hasShapes = Array.isArray(blk.shapes) && blk.shapes.length > 0;
  const solidByName =
    WATERLOGGED_SOLID_EXACT.has(name) ||
    name.endsWith('_stairs') ||
    name.endsWith('_slab') ||
    name.endsWith('_trapdoor') ||
    name.endsWith('_fence') ||
    name.endsWith('_wall');
  return hasShapes || blk.boundingBox === 'block' || blk.physical === true || solidByName;
}

function isSwimmableLiquidPfBlock(blk: PathfinderBlockLike | null | undefined): boolean {
  if (blk === null || blk === undefined) return false;
  const name = normalizeMcBlockName(blk.name);
  if (NON_SWIMMABLE_LIQUID_NAMES.has(name)) return false;
  if (isSwimmableWaterName(name)) return true;
  if (isWaterloggedSolidPfBlock(blk)) return false;
  return blk.liquid === true && name === '';
}

function isWaterPlantPfBlock(blk: PathfinderBlockLike | null | undefined): boolean {
  if (blk === null || blk === undefined || typeof blk.name !== 'string') return false;
  return SWIMMABLE_WATER_PLANTS.has(normalizeMcBlockName(blk.name));
}

function isDryPassableForSanitize(blk: PathfinderBlockLike | null | undefined): boolean {
  if (blk === null || blk === undefined) return false;
  const name = normalizeMcBlockName(blk.name);
  if (isSwimmableWaterName(name) || NON_SWIMMABLE_LIQUID_NAMES.has(name)) return false;
  if (isOpenPortalBlock(blk)) return true;
  return blk.boundingBox === 'empty';
}

function readCostOfMove(m: unknown): number | null {
  if (m === null || m === undefined || typeof m !== 'object') return null;
  const c = Reflect.get(m, 'cost');
  return typeof c === 'number' && Number.isFinite(c) ? c : null;
}

function addCostToNewMoves(neighbors: unknown[], startIdx: number, delta: number): void {
  for (let i = startIdx; i < neighbors.length; i += 1) {
    const m = neighbors[i];
    const c = readCostOfMove(m);
    if (c !== null && m !== null && typeof m === 'object') {
      Reflect.set(m, 'cost', c + delta);
    }
  }
}

function safeBlockAtCoords(
  bot: PathfinderBotLike,
  x: number,
  y: number,
  z: number,
): PathfinderBlockLike | null {
  if (typeof bot.blockAt !== 'function') return null;
  try {
    return bot.blockAt(new Vec3(x, y, z), false) ?? null;
  } catch {
    return null;
  }
}

function canShapeAllowTravel(blk: PathfinderBlockLike | null | undefined, dir: PathfinderDirLike): boolean {
  if (!isPortalBlock(blk)) return true;
  if (!isOpenPortalBlock(blk)) return false;
  if (dir.x !== 0 && dir.z !== 0) return false;
  if (dir.x === 0 && dir.z === 0) return true;

  if (Array.isArray(blk.shapes)) {
    if (blk.shapes.length === 0) return true;
    for (const s of blk.shapes) {
      const minX = s[0];
      const minZ = s[2];
      const maxX = s[3];
      const maxZ = s[5];
      if (minX === undefined || minZ === undefined || maxX === undefined || maxZ === undefined) {
        continue;
      }
      if (Math.abs(dir.z) > 0) {
        const spanX = maxX - minX;
        const atEdgeX = minX <= 0.05 || maxX >= 0.95;
        if (spanX > 0.35 || !atEdgeX) return false;
      } else if (Math.abs(dir.x) > 0) {
        const spanZ = maxZ - minZ;
        const atEdgeZ = minZ <= 0.05 || maxZ >= 0.95;
        if (spanZ > 0.35 || !atEdgeZ) return false;
      }
    }
    return true;
  }

  // 简化单测未提供 shapes 时，依据朝向属性判定可通行轴向
  const props = readBlockProperties(blk as unknown as McBlockView);
  const rawFacing = props !== null ? Reflect.get(props, 'facing') : Reflect.get(blk, 'facing');
  const facing = typeof rawFacing === 'string' ? rawFacing.toLowerCase() : '';
  if (facing === 'north' || facing === 'south') {
    return Math.abs(dir.z) > 0 && dir.x === 0;
  }
  if (facing === 'east' || facing === 'west') {
    return Math.abs(dir.x) > 0 && dir.z === 0;
  }
  return true;
}

function canPassDoorwayTransition(
  movements: PathfinderMovementsLike,
  node: PathfinderNodeLike,
  dir: PathfinderDirLike,
  srcDys: readonly number[],
  dstDys: readonly number[],
): boolean {
  for (const dy of srcDys) {
    const srcBlk = movements.getBlock(node, 0, dy, 0);
    if (isPortalBlock(srcBlk) && !canShapeAllowTravel(srcBlk, dir)) {
      return false;
    }
  }
  for (const dy of dstDys) {
    const dstBlk = movements.getBlock(node, dir.x, dy, dir.z);
    if (isPortalBlock(dstBlk) && !canShapeAllowTravel(dstBlk, dir)) {
      return false;
    }
  }
  return true;
}

function touchesPortalBlockForDiagonal(
  movements: PathfinderMovementsLike,
  node: PathfinderNodeLike,
  dir: PathfinderDirLike,
): boolean {
  const columns: readonly (readonly [number, number])[] = [
    [0, 0],
    [dir.x, dir.z],
    [0, dir.z],
    [dir.x, 0],
  ];
  for (const [cx, cz] of columns) {
    for (const dy of [-1, 0, 1, 2]) {
      const blk = movements.getBlock(node, cx, dy, cz);
      if (isPortalBlock(blk)) {
        return true;
      }
    }
  }
  return false;
}

function isUnceilingedSubmergedNode(
  movements: PathfinderMovementsLike,
  node: PathfinderNodeLike,
): boolean {
  const curFeet = movements.getBlock(node, 0, 0, 0);
  if (!isSwimmableLiquidPfBlock(curFeet)) return false;
  const curHead = movements.getBlock(node, 0, 1, 0);
  if (!isSwimmableLiquidPfBlock(curHead)) return false;
  const curAbove = movements.getBlock(node, 0, 2, 0);
  const ceilingBlocked = curAbove.physical === true || curAbove.safe === false;
  return !ceilingBlocked;
}

function getDoorAwareMovementsClass(
  BaseMovements: PathfinderMovementsConstructor,
): PathfinderMovementsConstructor {
  const cached = derivedClassCache.get(BaseMovements);
  if (cached !== undefined) return cached;

  class DoorAwareMovements extends BaseMovements {
    override getBlock(
      pos: PathfinderNodeLike | undefined,
      dx: number,
      dy: number,
      dz: number,
    ): PathfinderBlockLike {
      const b = super.getBlock(pos, dx, dy, dz);
      if (!b) return b;

      const blockType = typeof b.type === 'number' ? b.type : -1;
      const avoided = blockType >= 0 && this.blocksToAvoid?.has(blockType) === true;

      if (isOpenPortalBlock(b)) {
        b.safe = !avoided;
        b.physical = false;
        b.height = (pos?.y ?? 0) + dy;
        return b;
      }

      const name = normalizeMcBlockName(b.name);
      if (isSwimmableWaterName(name)) {
        b.liquid = true;
        b.safe = !avoided;
        b.physical = false;
        return b;
      }

      if (name === 'bubble_column') {
        b.liquid = true;
        b.safe = false;
        b.physical = false;
        return b;
      }

      if (isWaterloggedSolidPfBlock(b)) {
        b.safe = false;
        b.physical = true;
        return b;
      }

      return b;
    }

    override getMoveUp(
      node: PathfinderNodeLike,
      neighbors: unknown[],
    ): void {
      const curFeet = this.getBlock(node, 0, 0, 0);
      if (isSwimmableLiquidPfBlock(curFeet)) {
        const upFeet = this.getBlock(node, 0, 1, 0);
        const upHead = this.getBlock(node, 0, 2, 0);
        if (
          isSwimmableLiquidPfBlock(upFeet) &&
          upHead.safe === true &&
          !isWaterloggedSolidPfBlock(upHead)
        ) {
          neighbors.push(
            createPfMove(
              node.x,
              node.y + 1,
              node.z,
              node.remainingBlocks ?? 0,
              WATER_UP_MOVE_COST,
            ),
          );
        }
        return;
      }

      if (typeof super.getMoveUp === 'function') {
        super.getMoveUp(node, neighbors);
      }
    }

    override getMoveForward(
      node: PathfinderNodeLike,
      dir: PathfinderDirLike,
      neighbors: unknown[],
    ): void {
      if (!canPassDoorwayTransition(this, node, dir, [0, 1], [0, 1])) return;
      const unceilingedSubmerged = isUnceilingedSubmergedNode(this, node);
      const startLen = neighbors.length;
      super.getMoveForward(node, dir, neighbors);
      if (unceilingedSubmerged) {
        addCostToNewMoves(neighbors, startLen, DEEP_WATER_HORIZ_EXTRA_COST);
      }
    }

    override getMoveJumpUp(
      node: PathfinderNodeLike,
      dir: PathfinderDirLike,
      neighbors: unknown[],
    ): void {
      if (!canPassDoorwayTransition(this, node, dir, [0, 1], [1, 2])) return;
      const landFloor = this.getBlock(node, dir.x, 0, dir.z);

      const curFeet = this.getBlock(node, 0, 0, 0);
      if (isSwimmableLiquidPfBlock(curFeet)) {
        const curHead = this.getBlock(node, 0, 1, 0);
        if (isSwimmableLiquidPfBlock(curHead) || curHead.safe !== true) return;

        const blockA = this.getBlock(node, 0, 2, 0);
        const blockB = this.getBlock(node, dir.x, 1, dir.z);
        const blockH = this.getBlock(node, dir.x, 2, dir.z);
        const floorHeight = landFloor.height ?? node.y + 1;
        if (
          blockA.safe !== true ||
          landFloor.physical !== true ||
          floorHeight > node.y + 1.2 ||
          blockB.safe !== true ||
          blockH.safe !== true ||
          isWaterloggedSolidPfBlock(blockB) ||
          isWaterloggedSolidPfBlock(blockH)
        ) {
          return;
        }
        neighbors.push(
          createPfMove(
            node.x + dir.x,
            node.y + 1,
            node.z + dir.z,
            node.remainingBlocks ?? 0,
            WATER_EXIT_ASCEND_COST,
          ),
        );
        return;
      }

      super.getMoveJumpUp(node, dir, neighbors);
    }

    override getMoveDropDown(
      node: PathfinderNodeLike,
      dir: PathfinderDirLike,
      neighbors: unknown[],
    ): void {
      if (!canPassDoorwayTransition(this, node, dir, [0, 1], [0, 1])) return;
      const landing = super.getLandingBlock(node, dir);
      if (landing?.position) {
        const dropFeet = this.getBlock(landing.position, 0, 0, 0);
        const dropHead = this.getBlock(landing.position, 0, 1, 0);
        if (
          (isPortalBlock(dropFeet) && !canShapeAllowTravel(dropFeet, dir)) ||
          (isPortalBlock(dropHead) && !canShapeAllowTravel(dropHead, dir))
        ) {
          return;
        }
      }
      super.getMoveDropDown(node, dir, neighbors);
    }

    override getMoveDiagonal(
      node: PathfinderNodeLike,
      dir: PathfinderDirLike,
      neighbors: unknown[],
    ): void {
      if (touchesPortalBlockForDiagonal(this, node, dir)) return;
      const unceilingedSubmerged = isUnceilingedSubmergedNode(this, node);
      const startLen = neighbors.length;
      super.getMoveDiagonal(node, dir, neighbors);
      if (unceilingedSubmerged) {
        addCostToNewMoves(neighbors, startLen, DEEP_WATER_HORIZ_EXTRA_COST);
      }
    }
  }

  derivedClassCache.set(BaseMovements, DoorAwareMovements);
  return DoorAwareMovements;
}

function loadDefaultPfModule(): PathfinderModuleLike {
  return requireFromHere('mineflayer-pathfinder') as PathfinderModuleLike;
}

/**
 * 构建带开着门识别、深水上浮/登岸与保守约束预置的 `DoorAwareMovements` 实例。
 */
export function createDoorAwareMovements(
  bot: unknown,
  pfModule?: PathfinderModuleLike,
): PathfinderMovementsLike {
  const pf = pfModule ?? loadDefaultPfModule();
  const Ctor = getDoorAwareMovementsClass(pf.Movements);
  const movements = new Ctor(bot);
  movements.canDig = false;
  movements.allow1by1towers = false;
  movements.allowParkour = false;
  movements.scafoldingBlocks = [];
  movements.canOpenDoors = false;
  // movements.js:467 compares (node.y - blockLand.position.y) <= maxDropDown where blockLand
  // is the solid floor block below feet. maxDropDown = 2 allows 1-block steps and blocks >=2-block pits.
  movements.maxDropDown = 2;
  movements.infiniteLiquidDropdownDistance = false;
  return movements;
}

function computePortalCenterOffsets(blk: PathfinderBlockLike): { readonly dx: number; readonly dz: number } {
  let dx = 0.5;
  let dz = 0.5;
  if (!Array.isArray(blk.shapes) || blk.shapes.length === 0) {
    return { dx, dz };
  }
  for (const s of blk.shapes) {
    const minX = s[0];
    const minZ = s[2];
    const maxX = s[3];
    const maxZ = s[5];
    if (minX === undefined || minZ === undefined || maxX === undefined || maxZ === undefined) {
      continue;
    }
    const spanX = maxX - minX;
    const spanZ = maxZ - minZ;
    if (spanZ >= 0.8 && spanX <= 0.35) {
      if (minX <= 0.05) dx = (maxX + 1) * 0.5;
      else if (maxX >= 0.95) dx = minX * 0.5;
    }
    if (spanX >= 0.8 && spanZ <= 0.35) {
      if (minZ <= 0.05) dz = (maxZ + 1) * 0.5;
      else if (maxZ >= 0.95) dz = minZ * 0.5;
    }
  }
  return { dx, dz };
}

function resolveFloorSurfaceY(
  bot: PathfinderBotLike,
  bx: number,
  floorBy: number,
  bz: number,
  fallbackY: number,
): number {
  const floorBlk = safeBlockAtCoords(bot, bx, floorBy, bz);
  if (floorBlk && Array.isArray(floorBlk.shapes) && floorBlk.shapes.length > 0) {
    let maxH = -Infinity;
    for (const s of floorBlk.shapes) {
      const h = s[4];
      if (typeof h === 'number' && Number.isFinite(h) && h > maxH) {
        maxH = h;
      }
    }
    if (Number.isFinite(maxH) && maxH > 0) {
      return floorBy + maxH;
    }
  }
  return fallbackY;
}

function hasPendingBlockOps(pt: PathfinderWaypointLike): boolean {
  return (
    (Array.isArray(pt.toBreak) && pt.toBreak.length > 0) ||
    (Array.isArray(pt.toPlace) && pt.toPlace.length > 0)
  );
}

/**
 * 修正 `mineflayer-pathfinder` `postProcessPath` / `getPositionOnTopOf` 对门格坐标的误抬高（`y+1` 门顶），
 * 把经过门格的落脚点精确居中到 `0.8125` 宽门缝中线；同时修复其对 4 种水草误降 1 格的缺陷，
 * 并折叠同列连续深水垂直上浮航点（每 6 格保留检查点）。函数严格幂等。
 */
export function sanitizeDoorWaypoints<T extends PathfinderWaypointLike>(
  bot: PathfinderBotLike | null | undefined,
  path: T[] | null | undefined,
): T[] {
  if (!Array.isArray(path) || path.length === 0 || !bot || typeof bot.blockAt !== 'function') {
    return Array.isArray(path) ? path : [];
  }

  // Pass 1：逐点修正门洞坐标与水草航点误压低
  for (let i = 0; i < path.length; i += 1) {
    const pt = path[i];
    if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y) || !Number.isFinite(pt.z)) {
      continue;
    }
    const bx = Math.floor(pt.x);
    const by = Math.floor(pt.y);
    const bz = Math.floor(pt.z);

    const atPt = safeBlockAtCoords(bot, bx, by, bz);
    const belowPt = safeBlockAtCoords(bot, bx, by - 1, bz);

    const belowIsOpenPortal = belowPt !== null && isOpenPortalBlock(belowPt);
    const standingOnSolidNonPortal =
      atPt !== null && atPt.boundingBox === 'block' && !isPortalBlock(atPt);

    if (belowIsOpenPortal && !standingOnSolidNonPortal) {
      const floorY = resolveFloorSurfaceY(bot, bx, by - 2, bz, by - 1);
      const { dx, dz } = computePortalCenterOffsets(belowPt);
      pt.x = bx + dx;
      pt.y = floorY;
      pt.z = bz + dz;
      continue;
    }

    if (atPt !== null && isOpenPortalBlock(atPt)) {
      const { dx, dz } = computePortalCenterOffsets(atPt);
      pt.x = bx + dx;
      pt.z = bz + dz;
      continue;
    }

    if (isSwimmableLiquidPfBlock(atPt)) {
      const abovePt = safeBlockAtCoords(bot, bx, by + 1, bz);
      const above2Pt = safeBlockAtCoords(bot, bx, by + 2, bz);
      const prev = i > 0 ? path[i - 1] : undefined;
      const next = i + 1 < path.length ? path[i + 1] : undefined;

      const nextIsSameColAbove =
        next !== undefined &&
        Math.floor(next.x) === bx &&
        Math.floor(next.z) === bz &&
        Math.floor(next.y) === by + 1;
      const prevWasSquashedHere =
        prev !== undefined &&
        Math.floor(prev.x) === bx &&
        Math.floor(prev.z) === bz &&
        Math.floor(prev.y) >= by;
      const nextIsShoreRise =
        next !== undefined &&
        (Math.floor(next.x) !== bx || Math.floor(next.z) !== bz) &&
        Math.floor(next.y) >= by + 1;

      if (
        isWaterPlantPfBlock(abovePt) &&
        isDryPassableForSanitize(above2Pt) &&
        !nextIsSameColAbove &&
        (prevWasSquashedHere || nextIsShoreRise)
      ) {
        pt.x = bx + 0.5;
        pt.y = by + 1;
        pt.z = bz + 0.5;
      } else {
        pt.x = bx + 0.5;
        pt.y = by;
        pt.z = bz + 0.5;
      }
    }
  }

  // Pass 2：折叠同列连续水升航点（每 6 格保留检查点，且保留顶层水位航点；幂等）
  const folded: T[] = [];
  let i = 0;
  while (i < path.length) {
    const startPt = path[i];
    if (
      !startPt ||
      !Number.isFinite(startPt.x) ||
      !Number.isFinite(startPt.y) ||
      !Number.isFinite(startPt.z) ||
      hasPendingBlockOps(startPt)
    ) {
      if (startPt !== undefined) folded.push(startPt);
      i += 1;
      continue;
    }

    const colX = Math.floor(startPt.x);
    const colZ = Math.floor(startPt.z);
    const startAt = safeBlockAtCoords(bot, colX, Math.floor(startPt.y), colZ);
    if (!isSwimmableLiquidPfBlock(startAt)) {
      folded.push(startPt);
      i += 1;
      continue;
    }

    let j = i;
    while (j + 1 < path.length) {
      const prevPt = path[j]!;
      const nextPt = path[j + 1]!;
      if (
        !Number.isFinite(nextPt.x) ||
        !Number.isFinite(nextPt.y) ||
        !Number.isFinite(nextPt.z) ||
        hasPendingBlockOps(nextPt)
      ) {
        break;
      }
      if (Math.floor(nextPt.x) !== colX || Math.floor(nextPt.z) !== colZ) {
        break;
      }
      if (Math.floor(nextPt.y) < Math.floor(prevPt.y)) {
        break;
      }
      const nextAt = safeBlockAtCoords(bot, colX, Math.floor(nextPt.y), colZ);
      if (!isSwimmableLiquidPfBlock(nextAt)) {
        break;
      }
      j += 1;
    }

    if (j === i) {
      folded.push(startPt);
      i += 1;
      continue;
    }

    let baseY = Math.floor(startPt.y) - 1;
    for (let k = i; k <= j; k += 1) {
      const curPt = path[k]!;
      if (k === j) {
        folded.push(curPt);
        break;
      }
      const nextY = Math.floor(path[k + 1]!.y);
      if (nextY - baseY > WATER_PILLAR_FOLD_CHUNK) {
        folded.push(curPt);
        baseY = Math.floor(curPt.y);
      }
    }
    i = j + 1;
  }

  path.splice(0, path.length, ...folded);
  return path;
}

function normalizeStartPosForDoor(
  bot: PathfinderBotLike,
  startPos: unknown,
  options?: Record<string, unknown>,
): unknown {
  if (options?.['startMove'] !== undefined || !startPos || typeof startPos !== 'object') {
    return startPos;
  }
  const p = startPos as PathfinderPosLike;
  if (
    typeof p.x !== 'number' ||
    typeof p.y !== 'number' ||
    typeof p.z !== 'number' ||
    typeof p.offset !== 'function'
  ) {
    return startPos;
  }
  const bx = Math.floor(p.x);
  const by = Math.floor(p.y);
  const bz = Math.floor(p.z);
  const dy = p.y - by;
  if (dy <= 0.001 || dy >= 0.25) return startPos;
  const blk = safeBlockAtCoords(bot, bx, by, bz);
  if (blk !== null && isOpenPortalBlock(blk)) {
    return p.offset(0, -dy, 0);
  }
  return startPos;
}

/**
 * 在真实/离线 `mineflayer` `bot.pathfinder` 上安装门感知 `Movements` 与路径坐标清理钩子（幂等）。
 */
export function installDoorAwarePathfinding(
  bot: PathfinderBotLike,
  pfModule?: PathfinderModuleLike,
): PathfinderMovementsLike | null {
  const pfState = bot.pathfinder;
  if (pfState === undefined || pfState === null) return null;

  const movements = createDoorAwareMovements(bot, pfModule);
  pfState.LOSWhenPlacingBlocks = false;
  if (typeof pfState.setMovements === 'function') {
    pfState.setMovements(movements);
  } else {
    pfState.movements = movements;
  }

  const origGetPathFromTo = pfState.getPathFromTo;
  if (typeof origGetPathFromTo === 'function' && !wrappedPathGenerators.has(origGetPathFromTo)) {
    const wrapped = function* (
      this: unknown,
      mov: unknown,
      startPos: unknown,
      goal: unknown,
      options?: Record<string, unknown>,
    ): Generator<{ result?: { path?: PathfinderWaypointLike[] }; astarContext?: unknown }, void, unknown> {
      const normalizedStart = normalizeStartPosForDoor(bot, startPos, options);
      const gen = origGetPathFromTo.call(pfState, mov, normalizedStart, goal, options);
      for (const yielded of gen) {
        if (yielded?.result?.path && Array.isArray(yielded.result.path)) {
          sanitizeDoorWaypoints(bot, yielded.result.path);
        }
        yield yielded;
      }
    };
    wrappedPathGenerators.add(wrapped);
    pfState.getPathFromTo = wrapped;
  }

  if (
    typeof bot.on === 'function' &&
    typeof bot.removeListener === 'function' &&
    !installedBots.has(bot as object)
  ) {
    installedBots.add(bot as object);
    const onPathUpdate = (raw: unknown): void => {
      if (raw === null || typeof raw !== 'object') return;
      const path = Reflect.get(raw, 'path');
      if (Array.isArray(path)) {
        sanitizeDoorWaypoints(bot, path as PathfinderWaypointLike[]);
      }
    };
    bot.on('path_update', onPathUpdate);
    bot.once?.('end', () => {
      try {
        bot.removeListener?.('path_update', onPathUpdate);
      } catch {
        /* 忽略清理异常 */
      }
    });
  }

  return movements;
}
