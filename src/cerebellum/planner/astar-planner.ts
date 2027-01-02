/**
 * Cerebellum v2 Layer 3 · 3D 跨版本 A* 路径规划器（`AStarPlanner`）。
 *
 * 实现要点：
 *   1. 数组实现的 0-索引二叉最小堆（`BinaryMinHeap`），支持 `O(log N)` 原地降键（`update`）；
 *   2. 可采纳且一致的 3D 启发式（八向水平 `COST_HEURISTIC = 3.563` + 垂直 `WATER_PILLAR_UP_COST` / `FALL_N_BLOCKS_COST`）；
 *   3. 支持 `near`（与 `makeNearGoal` 零死区半径严格同构 + `requireDryLand` + `requireLineOfSight`）、
 *      `exact` 与 `escape_water`（含 `minDryMargin`）；
 *   4. 按 `(pos, scaffoldRemaining)` 帕累托支配记录避免耗尽建材分支误剪有余量绕路；
 *   5. 折叠同列连续无操作 `water_pillar_up`（每 6 格保留检查点），并支持有界迭代与超时保护。
 */

import {
  hasClearWalkSight,
  isFenceGateBlockName,
  type BlockPos,
  type McBotLike,
} from '../../primitives/world.js';
import { BlockSemanticsAdapter, ToolMiningAdapter } from '../adapter/index.js';
import { DigSafetyEvaluator } from '../safety/index.js';
import type {
  BlockSemanticsAdapterLike,
  DigSafetyEvaluatorLike,
  MovePlan,
  PathGoal,
  PathPlannerLike,
  PlannedMove,
  PlannerOptions,
  ProtectedZoneRegistryLike,
  ToolMiningAdapterLike,
  Vec3Like,
} from '../types.js';
import {
  COST_HEURISTIC,
  WATER_PILLAR_UP_COST,
  getFallCost,
} from './costs.js';
import {
  MoveGenerator,
  detectContainingFenceEnclosureGates,
  foldWaterPillarMoves,
  isDryPassableCell,
  isDryStandableFloor,
  normalizeStartBlockPos,
} from './moves.js';
import { BaseWorldBlockCache, VirtualWorldReader, countCheapScaffoldInventory } from './virtual-world.js';

const GRID_CENTER_HALF_DIAG = 0.72;
const DEFAULT_MAX_ITERATIONS = 4000;
const DEFAULT_TIMEOUT_MS = 300;
const DEFAULT_WATER_PILLAR_FOLD_CHUNK = 6;
export const DEFAULT_MAX_PATH_SCAFFOLD_BLOCKS = 4;

/** 二叉堆节点索引追踪接口。 */
export interface HeapIndexedItem {
  heapIndex: number;
}

/** 通用数组二叉最小堆（`O(log N)` 入堆、弹最小与原地降键更新）。 */
export class BinaryMinHeap<T extends HeapIndexedItem> {
  readonly #items: T[] = [];
  readonly #compare: (a: T, b: T) => number;

  constructor(compare: (a: T, b: T) => number) {
    this.#compare = compare;
  }

  get size(): number {
    return this.#items.length;
  }

  isEmpty(): boolean {
    return this.#items.length === 0;
  }

  peek(): T | undefined {
    return this.#items[0];
  }

  push(item: T): void {
    const idx = this.#items.length;
    item.heapIndex = idx;
    this.#items.push(item);
    this.#siftUp(idx);
  }

  pop(): T | undefined {
    const len = this.#items.length;
    if (len === 0) return undefined;
    const top = this.#items[0]!;
    const last = this.#items.pop()!;
    if (len > 1) {
      this.#items[0] = last;
      last.heapIndex = 0;
      this.#siftDown(0);
    }
    top.heapIndex = -1;
    return top;
  }

  update(item: T): void {
    const idx = item.heapIndex;
    if (idx < 0 || idx >= this.#items.length || this.#items[idx] !== item) {
      return;
    }
    this.#siftUp(idx);
    this.#siftDown(item.heapIndex);
  }

  #siftUp(startIdx: number): void {
    let idx = startIdx;
    const target = this.#items[idx]!;
    while (idx > 0) {
      const parentIdx = (idx - 1) >> 1;
      const parent = this.#items[parentIdx]!;
      if (this.#compare(target, parent) >= 0) break;
      this.#items[idx] = parent;
      parent.heapIndex = idx;
      idx = parentIdx;
    }
    this.#items[idx] = target;
    target.heapIndex = idx;
  }

  #siftDown(startIdx: number): void {
    let idx = startIdx;
    const len = this.#items.length;
    const target = this.#items[idx]!;
    while (true) {
      const left = idx * 2 + 1;
      if (left >= len) break;
      const right = left + 1;
      let smallestIdx = left;
      let smallest = this.#items[left]!;
      if (right < len) {
        const rightItem = this.#items[right]!;
        if (this.#compare(rightItem, smallest) < 0) {
          smallestIdx = right;
          smallest = rightItem;
        }
      }
      if (this.#compare(target, smallest) <= 0) break;
      this.#items[idx] = smallest;
      smallest.heapIndex = idx;
      idx = smallestIdx;
    }
    this.#items[idx] = target;
    target.heapIndex = idx;
  }
}

interface AStarNode extends HeapIndexedItem {
  readonly pos: BlockPos;
  readonly key: string;
  readonly seq: number;
  g: number;
  readonly h: number;
  f: number;
  parent: AStarNode | null;
  incomingMove: PlannedMove | null;
  world: VirtualWorldReader;
  scaffoldRemaining: number;
  closed: boolean;
}

export interface AStarPlannerOptions {
  readonly semanticsAdapter?: BlockSemanticsAdapterLike;
  readonly toolAdapter?: ToolMiningAdapterLike;
  readonly safetyEvaluator?: DigSafetyEvaluatorLike;
  readonly zones?: ProtectedZoneRegistryLike;
  readonly moveGenerator?: MoveGenerator;
  readonly defaultMaxIterations?: number;
  readonly defaultTimeoutMs?: number;
  readonly waterPillarFoldChunk?: number;
}

function computeHeuristic(pos: BlockPos, goal: PathGoal): number {
  if (goal.kind === 'escape_water') {
    return 0;
  }

  if (goal.kind === 'exact') {
    const tx = Math.floor(goal.x);
    const ty = Math.floor(goal.y);
    const tz = Math.floor(goal.z);
    const dx = Math.abs(pos.x - tx);
    const dz = Math.abs(pos.z - tz);
    const diag = Math.min(dx, dz);
    const straight = Math.max(dx, dz) - diag;
    const horiz = (straight + Math.SQRT2 * diag) * COST_HEURISTIC;
    const dy = ty - pos.y;
    const vert =
      dy > 0 ? dy * WATER_PILLAR_UP_COST : dy < 0 ? getFallCost(-dy) : 0;
    return horiz + vert;
  }

  const safeTol = Number.isFinite(goal.tolerance) ? Math.max(0.5, goal.tolerance) : 1.5;
  const safeVertTol = Number.isFinite(goal.verticalTolerance)
    ? Math.max(0.5, goal.verticalTolerance)
    : 2;

  const dx = Math.abs(goal.x - (pos.x + 0.5));
  const dz = Math.abs(goal.z - (pos.z + 0.5));
  const horiz = Math.max(0, Math.hypot(dx, dz) - safeTol) * COST_HEURISTIC;

  const dy = goal.y - pos.y;
  let vert = 0;
  if (dy > safeVertTol) {
    vert = (dy - safeVertTol) * WATER_PILLAR_UP_COST;
  } else if (dy < -safeVertTol) {
    vert = getFallCost(Math.floor(-dy - safeVertTol));
  }
  return horiz + vert;
}

function isGoalSatisfied(
  world: VirtualWorldReader,
  pos: BlockPos,
  goal: PathGoal,
): boolean {
  if (goal.kind === 'exact') {
    return (
      pos.x === Math.floor(goal.x) &&
      pos.y === Math.floor(goal.y) &&
      pos.z === Math.floor(goal.z)
    );
  }

  if (goal.kind === 'escape_water') {
    const feet = world.readAt(pos);
    const head = world.readAt({ x: pos.x, y: pos.y + 1, z: pos.z });
    const below = world.readAt({ x: pos.x, y: pos.y - 1, z: pos.z });
    if (
      feet.block === null ||
      head.block === null ||
      below.block === null ||
      !isDryPassableCell(feet.semantics) ||
      !isDryPassableCell(head.semantics) ||
      !isDryStandableFloor(below.semantics)
    ) {
      return false;
    }

    const margin = goal.minDryMargin;
    if (margin !== undefined && Number.isFinite(margin) && margin > 0) {
      const r = Math.max(1, Math.min(3, Math.ceil(margin)));
      for (let dx = -r; dx <= r; dx += 1) {
        for (let dz = -r; dz <= r; dz += 1) {
          if (dx === 0 && dz === 0) continue;
          if (Math.hypot(dx, dz) > margin + 1e-6) continue;
          const adjFeet = world.readAt({ x: pos.x + dx, y: pos.y, z: pos.z + dz });
          const adjFloor = world.readAt({ x: pos.x + dx, y: pos.y - 1, z: pos.z + dz });
          if (
            adjFeet.block === null ||
            adjFloor.block === null ||
            adjFeet.semantics.isFluid ||
            adjFeet.semantics.isWaterLike ||
            adjFloor.semantics.isFluid ||
            adjFloor.semantics.isWaterLike
          ) {
            return false;
          }
        }
      }
    }
    return true;
  }

  const safeTol = Number.isFinite(goal.tolerance) ? Math.max(0.5, goal.tolerance) : 1.5;
  const safeVertTol = Number.isFinite(goal.verticalTolerance)
    ? Math.max(0.5, goal.verticalTolerance)
    : 2;
  if (Math.abs(goal.y - pos.y) > safeVertTol) {
    return false;
  }

  const innerRange =
    safeTol >= GRID_CENTER_HALF_DIAG * 2 ? safeTol - GRID_CENTER_HALF_DIAG : null;
  const withinHoriz =
    innerRange !== null
      ? Math.hypot(goal.x - (pos.x + 0.5), goal.z - (pos.z + 0.5)) <= innerRange
      : pos.x === Math.floor(goal.x) && pos.z === Math.floor(goal.z);
  if (!withinHoriz) {
    return false;
  }

  // near 终点不驻留在敞开的栅栏门口格上（至少多迈一格进出，便于随后自动关门并避免挡门/放跑牲畜）
  if (
    !(pos.x === Math.floor(goal.x) && pos.y === Math.floor(goal.y) && pos.z === Math.floor(goal.z))
  ) {
    const gateCheck = world.readAt(pos);
    if (gateCheck.block !== null && isFenceGateBlockName(gateCheck.semantics.name)) {
      return false;
    }
  }

  if (goal.requireDryLand === true) {
    const feet = world.readAt(pos);
    const head = world.readAt({ x: pos.x, y: pos.y + 1, z: pos.z });
    const below = world.readAt({ x: pos.x, y: pos.y - 1, z: pos.z });
    if (
      feet.block === null ||
      head.block === null ||
      below.block === null ||
      !isDryPassableCell(feet.semantics) ||
      !isDryPassableCell(head.semantics) ||
      !isDryStandableFloor(below.semantics)
    ) {
      return false;
    }
  }

  if (goal.requireLineOfSight === true) {
    const fromCenter: Vec3Like = { x: pos.x + 0.5, y: pos.y, z: pos.z + 0.5 };
    const botView = world.asBotView(fromCenter);
    if (
      !hasClearWalkSight(botView, fromCenter, {
        x: goal.x,
        y: goal.y,
        z: goal.z,
      })
    ) {
      return false;
    }
  }

  return true;
}

function reconstructRawMoves(node: AStarNode): PlannedMove[] {
  const reversed: PlannedMove[] = [];
  let cur: AStarNode | null = node;
  while (cur !== null && cur.incomingMove !== null) {
    reversed.push(cur.incomingMove);
    cur = cur.parent;
  }
  reversed.reverse();
  return reversed;
}

function compareNodes(a: AStarNode, b: AStarNode): number {
  const df = a.f - b.f;
  if (Math.abs(df) > 1e-9) return df;
  const dh = a.h - b.h;
  if (Math.abs(dh) > 1e-9) return dh;
  return a.seq - b.seq;
}

/** 3D 跨版本 A* 寻路器实现（`PathPlannerLike`）。 */
export class AStarPlanner implements PathPlannerLike {
  readonly semanticsAdapter: BlockSemanticsAdapterLike;
  readonly toolAdapter: ToolMiningAdapterLike;
  readonly safetyEvaluator: DigSafetyEvaluatorLike;
  readonly #moveGenerator: MoveGenerator;
  readonly #defaultMaxIterations: number;
  readonly #defaultTimeoutMs: number;
  readonly #waterPillarFoldChunk: number;

  constructor(options: AStarPlannerOptions = {}) {
    this.semanticsAdapter =
      options.semanticsAdapter ?? new BlockSemanticsAdapter();
    this.toolAdapter =
      options.toolAdapter ??
      new ToolMiningAdapter({
        semanticsAdapter:
          this.semanticsAdapter instanceof BlockSemanticsAdapter
            ? this.semanticsAdapter
            : new BlockSemanticsAdapter(),
      });
    this.safetyEvaluator =
      options.safetyEvaluator ??
      new DigSafetyEvaluator({
        adapter: this.semanticsAdapter,
        ...(options.zones !== undefined ? { zones: options.zones } : {}),
      });
    this.#moveGenerator =
      options.moveGenerator ??
      new MoveGenerator({
        semanticsAdapter: this.semanticsAdapter,
        toolAdapter: this.toolAdapter,
        safetyEvaluator: this.safetyEvaluator,
        ...(options.zones !== undefined ? { zones: options.zones } : {}),
      });
    this.#defaultMaxIterations = Math.max(
      1,
      Math.floor(options.defaultMaxIterations ?? DEFAULT_MAX_ITERATIONS),
    );
    this.#defaultTimeoutMs = Math.max(
      1,
      options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS,
    );
    this.#waterPillarFoldChunk = Math.max(
      1,
      Math.floor(options.waterPillarFoldChunk ?? DEFAULT_WATER_PILLAR_FOLD_CHUNK),
    );
  }

  plan(
    bot: McBotLike,
    start: Vec3Like,
    goal: PathGoal,
    options?: PlannerOptions,
  ): MovePlan {
    const t0 = Date.now();
    if (
      bot === null ||
      bot === undefined ||
      typeof bot.blockAt !== 'function' ||
      !Number.isFinite(start.x) ||
      !Number.isFinite(start.y) ||
      !Number.isFinite(start.z)
    ) {
      return {
        status: 'no_path',
        moves: [],
        totalCost: 0,
        nodesVisited: 0,
        elapsedMs: Date.now() - t0,
        failureReason: 'invalid_start_or_world',
      };
    }

    const baseCache = new BaseWorldBlockCache(bot, this.semanticsAdapter);
    const scaffoldInv = countCheapScaffoldInventory(bot);
    const scaffoldCap =
      options?.maxScaffoldBlocks !== undefined && Number.isFinite(options.maxScaffoldBlocks)
        ? Math.max(0, Math.floor(options.maxScaffoldBlocks))
        : DEFAULT_MAX_PATH_SCAFFOLD_BLOCKS;
    const startWorld = new VirtualWorldReader(bot, {
      adapter: this.semanticsAdapter,
      baseCache,
      scaffoldCounts: scaffoldInv.counts,
      scaffoldBudget: Math.min(scaffoldInv.total, scaffoldCap),
    });
    const floorBx = Math.floor(start.x);
    const floorBz = Math.floor(start.z);
    const startPos = normalizeStartBlockPos(startWorld, start);
    const snappedHoriz = startPos.x !== floorBx || startPos.z !== floorBz;

    if (isGoalSatisfied(startWorld, startPos, goal)) {
      if (snappedHoriz && goal.kind !== 'escape_water') {
        const dx = startPos.x - floorBx;
        const dz = startPos.z - floorBz;
        const isCardinal = Math.abs(dx) + Math.abs(dz) === 1;
        const isDiagonal = Math.abs(dx) === 1 && Math.abs(dz) === 1;
        const canCenterDiag =
          isDiagonal &&
          isDryPassableCell(startWorld.readAt({ x: startPos.x, y: startPos.y, z: floorBz }).semantics) &&
          isDryPassableCell(startWorld.readAt({ x: startPos.x, y: startPos.y + 1, z: floorBz }).semantics) &&
          isDryPassableCell(startWorld.readAt({ x: floorBx, y: startPos.y, z: startPos.z }).semantics) &&
          isDryPassableCell(startWorld.readAt({ x: floorBx, y: startPos.y + 1, z: startPos.z }).semantics);
        if (isCardinal || canCenterDiag) {
          const sup = startWorld.readAt({ x: startPos.x, y: startPos.y - 1, z: startPos.z });
          const wpY =
            sup.block !== null && sup.semantics.topSurfaceOffset < 1
              ? startPos.y - 1 + sup.semantics.topSurfaceOffset
              : startPos.y;
          return {
            status: 'success',
            moves: [
              {
                kind: isCardinal ? 'traverse' : 'diagonal',
                from: { x: floorBx, y: startPos.y, z: floorBz },
                to: startPos,
                waypoint: { x: startPos.x + 0.5, y: wpY, z: startPos.z + 0.5 },
                cost: isCardinal ? 1 : 1.4,
                inWater: false,
                blockOps: [],
                allowOvershoot: false,
              },
            ],
            totalCost: isCardinal ? 1 : 1.4,
            nodesVisited: 1,
            elapsedMs: Date.now() - t0,
          };
        }
      }
      return {
        status: 'success',
        moves: [],
        totalCost: 0,
        nodesVisited: 1,
        elapsedMs: Date.now() - t0,
      };
    }

    const maxIterations = Math.max(
      1,
      Math.floor(options?.maxIterations ?? this.#defaultMaxIterations),
    );
    const timeoutMs = Math.max(
      1,
      options?.timeoutMs ?? this.#defaultTimeoutMs,
    );

    const pass1 = this.#runAStarSearch(
      bot,
      startWorld,
      startPos,
      goal,
      options,
      maxIterations,
      timeoutMs,
      t0,
    );

    if (options?.allowFenceGates !== true && pass1.blockedFenceGates.size > 0) {
      const checkGoalFenceBlocked = (res: {
        readonly plan: MovePlan;
        readonly blockedFenceGates: Set<string>;
      }): MovePlan | null => {
        if (
          res.blockedFenceGates.size > 0 &&
          (res.plan.status === 'timeout' || res.plan.status === 'partial') &&
          (goal.kind === 'near' || goal.kind === 'exact')
        ) {
          const goalGates = detectContainingFenceEnclosureGates(startWorld, {
            x: Math.floor(goal.x),
            y: Math.floor(goal.y),
            z: Math.floor(goal.z),
          });
          if (goalGates !== null) {
            for (const gk of goalGates) {
              if (res.blockedFenceGates.has(gk)) {
                return {
                  status: 'no_path',
                  moves: [],
                  totalCost: 0,
                  nodesVisited: res.plan.nodesVisited,
                  elapsedMs: Date.now() - t0,
                  failureReason: 'fence_gate_blocked',
                };
              }
            }
          }
        }
        return null;
      };

      if (pass1.plan.status === 'no_path') {
        const startGates = detectContainingFenceEnclosureGates(startWorld, startPos);
        if (startGates !== null) {
          const mergedKeys = new Set<string>();
          if (options?.allowedFenceGateKeys !== undefined) {
            for (const k of options.allowedFenceGateKeys) mergedKeys.add(k);
          }
          for (const k of startGates) mergedKeys.add(k);
          const retry = this.#runAStarSearch(
            bot,
            startWorld,
            startPos,
            goal,
            { ...(options ?? {}), allowedFenceGateKeys: mergedKeys },
            maxIterations,
            timeoutMs,
            t0,
          );
          if (retry.plan.status === 'no_path' && retry.blockedFenceGates.size > 0) {
            return {
              ...retry.plan,
              failureReason: 'fence_gate_blocked',
            };
          }
          const retryGoalBlocked = checkGoalFenceBlocked(retry);
          if (retryGoalBlocked !== null) {
            return retryGoalBlocked;
          }
          return retry.plan;
        }
        return {
          ...pass1.plan,
          failureReason: 'fence_gate_blocked',
        };
      }
      const goalBlocked = checkGoalFenceBlocked(pass1);
      if (goalBlocked !== null) {
        return goalBlocked;
      }
    }

    return pass1.plan;
  }

  #runAStarSearch(
    bot: McBotLike,
    startWorld: VirtualWorldReader,
    startPos: BlockPos,
    goal: PathGoal,
    options: PlannerOptions | undefined,
    maxIterations: number,
    timeoutMs: number,
    t0: number,
  ): {
    readonly plan: MovePlan;
    readonly blockedFenceGates: Set<string>;
    readonly bestIsStart: boolean;
  } {
    const blockedFenceGates = new Set<string>();
    const openHeap = new BinaryMinHeap<AStarNode>(compareNodes);
    const statesByPos = new Map<string, AStarNode[]>();
    const heuristicWeight =
      options?.heuristicWeight !== undefined && Number.isFinite(options.heuristicWeight)
        ? Math.max(1.0, Math.min(2.5, options.heuristicWeight))
        : 1.0;

    let seqCounter = 0;
    const startH = computeHeuristic(startPos, goal);
    const startKey = `${startPos.x},${startPos.y},${startPos.z}`;
    const startNode: AStarNode = {
      pos: startPos,
      key: startKey,
      seq: (seqCounter += 1),
      g: 0,
      h: startH,
      f: startH * heuristicWeight,
      parent: null,
      incomingMove: null,
      world: startWorld,
      scaffoldRemaining: startWorld.scaffoldBudget,
      closed: false,
      heapIndex: -1,
    };

    openHeap.push(startNode);
    statesByPos.set(startKey, [startNode]);

    let bestNode: AStarNode = startNode;
    let nodesVisited = 0;

    while (!openHeap.isEmpty()) {
      if (nodesVisited >= maxIterations) {
        const elapsedMs = Date.now() - t0;
        const moves = foldWaterPillarMoves(
          reconstructRawMoves(bestNode),
          this.#waterPillarFoldChunk,
        );
        return {
          plan: {
            status: bestNode === startNode ? 'timeout' : 'partial',
            moves,
            totalCost: bestNode.g,
            nodesVisited,
            elapsedMs,
            failureReason: 'max_iterations_exceeded',
          },
          blockedFenceGates,
          bestIsStart: bestNode === startNode,
        };
      }

      if ((nodesVisited & 31) === 0 && Date.now() - t0 >= timeoutMs) {
        const elapsedMs = Date.now() - t0;
        const moves = foldWaterPillarMoves(
          reconstructRawMoves(bestNode),
          this.#waterPillarFoldChunk,
        );
        return {
          plan: {
            status: 'timeout',
            moves,
            totalCost: bestNode.g,
            nodesVisited,
            elapsedMs,
            failureReason: 'planner_timeout',
          },
          blockedFenceGates,
          bestIsStart: bestNode === startNode,
        };
      }

      const cur = openHeap.pop()!;
      if (cur.closed) continue;

      const listAtCur = statesByPos.get(cur.key);
      if (listAtCur !== undefined) {
        let dominatedByClosed = false;
        for (const other of listAtCur) {
          if (
            other !== cur &&
            other.closed &&
            other.scaffoldRemaining >= cur.scaffoldRemaining &&
            other.g <= cur.g + 1e-9
          ) {
            dominatedByClosed = true;
            break;
          }
        }
        if (dominatedByClosed) {
          cur.closed = true;
          continue;
        }
      }

      cur.closed = true;
      nodesVisited += 1;

      if (isGoalSatisfied(cur.world, cur.pos, goal)) {
        const moves = foldWaterPillarMoves(
          reconstructRawMoves(cur),
          this.#waterPillarFoldChunk,
        );
        return {
          plan: {
            status: 'success',
            moves,
            totalCost: cur.g,
            nodesVisited,
            elapsedMs: Date.now() - t0,
          },
          blockedFenceGates,
          bestIsStart: cur === startNode,
        };
      }

      if (
        cur !== startNode &&
        (cur.h < bestNode.h - 1e-9 ||
          (Math.abs(cur.h - bestNode.h) <= 1e-9 && cur.g < bestNode.g))
      ) {
        bestNode = cur;
      }

      const edges = this.#moveGenerator.generateNeighbors(
        bot,
        cur.world,
        cur.pos,
        goal,
        options,
        cur === startNode,
        (gatePos) => {
          blockedFenceGates.add(`${gatePos.x},${gatePos.y},${gatePos.z}`);
        },
      );

      for (const edge of edges) {
        const to = edge.move.to;
        const toKey = `${to.x},${to.y},${to.z}`;
        const gNew = cur.g + edge.move.cost;
        const remNew = edge.nextWorld.scaffoldBudget;

        let bucket = statesByPos.get(toKey);
        if (bucket === undefined) {
          bucket = [];
          statesByPos.set(toKey, bucket);
        }

        let dominated = false;
        let matchingOpen: AStarNode | null = null;
        for (const existing of bucket) {
          if (existing.scaffoldRemaining >= remNew && existing.g <= gNew + 1e-9) {
            dominated = true;
            break;
          }
          if (!existing.closed && existing.scaffoldRemaining === remNew) {
            matchingOpen = existing;
          }
        }
        if (dominated) continue;

        if (matchingOpen !== null) {
          matchingOpen.g = gNew;
          matchingOpen.f = gNew + matchingOpen.h * heuristicWeight;
          matchingOpen.parent = cur;
          matchingOpen.incomingMove = edge.move;
          matchingOpen.world = edge.nextWorld;
          openHeap.update(matchingOpen);
          continue;
        }

        const h = computeHeuristic(to, goal);
        const child: AStarNode = {
          pos: to,
          key: toKey,
          seq: (seqCounter += 1),
          g: gNew,
          h,
          f: gNew + h * heuristicWeight,
          parent: cur,
          incomingMove: edge.move,
          world: edge.nextWorld,
          scaffoldRemaining: remNew,
          closed: false,
          heapIndex: -1,
        };
        bucket.push(child);
        openHeap.push(child);
      }
    }

    return {
      plan: {
        status: 'no_path',
        moves: [],
        totalCost: 0,
        nodesVisited,
        elapsedMs: Date.now() - t0,
        failureReason: 'no_path',
      },
      blockedFenceGates,
      bestIsStart: bestNode === startNode,
    };
  }
}
