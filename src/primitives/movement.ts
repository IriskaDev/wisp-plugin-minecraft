/**
 * MC 移动与姿态控制原语。
 *
 * 保留全部实服排雷修正：
 *   1. 每步复查 `checkAlive`，急停时立即中止并清理控制状态；
 *   2. `look-at` 兼容 `{ position }` 与 `{ handle }`，俯仰角 `atan2(dy, horiz)` 无负号；
 *   3. `navigate-to` 优先使用 `mineflayer-pathfinder` + 同构未取整 `Goal`（含 4 个契约方法），
 *      停止时 `setGoal(null)` -> `stop()` -> `setGoal(null)` 复位 `stopPathing` 锁存，
 *      并在 `finally` 释放定时器与轮询；
 *   4. `follow-entity` 在具备 `pathfinder.setGoal` 时动态追踪，区分约定时长与外层预算，
 *      期限检查置于所有分支之前防止死循环；
 *   5. `step-back` 消费 `distance` 与威胁 `direction`，50ms 切片停滞检测，
 *      严禁假成功（原地未动或未退足要求距离诚实报 `failure`）；
 *   6. `hold-guard` 50ms 切片蹲守，急停即时松开 `sneak` 并返回 `interrupted`。
 */

import { BlockSemanticsAdapter, ToolMiningAdapter } from '../cerebellum/adapter/index.js';
import { formatDirectedMoveEdgeKey } from '../cerebellum/planner/moves.js';
import { CHEAP_SCAFFOLD_BLOCKS } from './pit-escape.js';
import type {
  DigSafetyEvaluatorLike,
  ExecutionReport,
  ExecutorActions,
  McBotLike,
  MovePlan,
  MovementExecutorLike,
  PathGoal,
  PathPlannerLike,
  PlannerOptions,
  ProtectedZoneRegistryLike,
  SpatialBlacklistLike,
} from '../cerebellum/types.js';
import { runWithTimeoutAndAbort } from './timeout-guard.js';
import { waitAbortable, type Json, type PrimitiveContext, type PrimitiveResult, type ResolvedEntityPosition } from './types.js';
import {
  clearControlsPreservingLadderHold,
  digBlock,
  equipItem,
  extractMisplacedPlacement,
  hasClearWalkSight,
  isBotSuspendedOnLadder,
  isDoorBlockName,
  isFenceGateBlockName,
  isRedstoneOnlyDoorName,
  placeBlock,
  readBlockOpenState,
  toVec3,
  type BlockPos,
  type McBlockView,
  type Vec3Like,
  type WalkSightBotLike,
} from './world.js';

/** 移动原语所需的最小 Bot 接口（避免直接 import mineflayer）。 */
export interface MovableBot {
  readonly entity?: {
    position?: { x: number; y: number; z: number };
    yaw?: number;
    pitch?: number;
  } | null;
  blockAt?: (pos: BlockPos) => McBlockView | null;
  on?: (event: string, cb: (...args: unknown[]) => void) => void;
  removeListener?: (event: string, cb: (...args: unknown[]) => void) => void;
  setControlState?: (control: string, state: boolean) => void;
  clearControlStates?: () => void;
  look?: (yaw: number, pitch: number, force?: boolean) => Promise<void>;
  lookAt?: (pos: BlockPos, force?: boolean) => Promise<void>;
  activateBlock?: (block: unknown, direction?: Vec3Like, cursorPos?: Vec3Like) => Promise<void>;
  dig?: (block: unknown, forceLook?: boolean | 'ignore', digFace?: unknown) => Promise<void>;
  placeBlock?: (referenceBlock: unknown, faceVector: BlockPos) => Promise<void>;
  equip?: (item: unknown, destination: string) => Promise<void>;
  itemByName?: (name: string) => unknown | null;
  entityById?: (id: number) => unknown | null;
  waitForTicks?: (n: number) => Promise<void>;
  chat?: (message: string) => void;
  attack?: (entity: unknown) => Promise<void>;
  activateItem?: (offHand?: boolean) => void;
  deactivateItem?: () => void;
  readonly heldItem?: McBotLike['heldItem'];
  readonly inventory?: McBotLike['inventory'];
  readonly registry?: McBotLike['registry'];
  readonly entities?: McBotLike['entities'];
  readonly game?: McBotLike['game'];
  pathfinder?: {
    readonly goal?: unknown;
    searchRadius?: number;
    thinkTimeout?: number;
    isMoving?: () => boolean;
    setGoal?: (goal: unknown, dynamic?: boolean) => void;
    setMovements?: (movements: unknown) => void;
    stop?: () => void;
    goto?: (goal: unknown) => Promise<void>;
  };
}

/** 可注入的 Cerebellum v2 版本无关规划器与执行器后端工厂契约。 */
export interface CerebellumMovementBackend {
  readonly createPlanner: () => PathPlannerLike;
  readonly createExecutor: () => MovementExecutorLike;
  readonly defaultPlannerOptions?: PlannerOptions;
  readonly createActions?: (bot: MovableBot, ctx: MoveContext) => ExecutorActions;
  readonly blacklist?: SpatialBlacklistLike;
}

/** 移动原语执行上下文（与 `PrimitiveContext` 兼容）。 */
export interface MoveContext {
  readonly checkAlive: () => { readonly ok: boolean; readonly reason?: string };
  readonly remainingMs: number;
  readonly now: number;
  readonly resolveEntityPosition?: (handle: string) => ResolvedEntityPosition | null;
  readonly isRecovering?: () => boolean;
  readonly getRecoveryEpoch?: () => number;
  readonly signal?: AbortSignal;
  readonly cerebellumBackend?: CerebellumMovementBackend | null;
  readonly executorActions?: ExecutorActions;
  readonly plannerOptions?: PlannerOptions;
  readonly onProgress?: (pos: Vec3Like) => void;
}

/** 移动原语执行结果。 */
export type MoveResult = PrimitiveResult;

const MOVEMENT_SEMANTICS_ADAPTER = new BlockSemanticsAdapter();
const MOVEMENT_TOOL_ADAPTER = new ToolMiningAdapter({
  semanticsAdapter: MOVEMENT_SEMANTICS_ADAPTER,
});
let registeredDefaultCerebellumBackend: CerebellumMovementBackend | null = null;

/**
 * 注册默认 Cerebellum v2 规划+执行后端（供 `cerebellum/index.ts` 与 `CharacterRuntime` 注入）。
 * 传入 `null` 可恢复为经典 pathfinder / 直线兼容路径。
 */
export function registerDefaultCerebellumBackend(
  backend: CerebellumMovementBackend | null,
): void {
  registeredDefaultCerebellumBackend = backend;
}

/** 查询当前已注册的默认 Cerebellum 运动后端。 */
export function getDefaultCerebellumBackend(): CerebellumMovementBackend | null {
  return registeredDefaultCerebellumBackend;
}

function readBooleanFlag(obj: unknown, key: string): boolean {
  if (obj === null || obj === undefined || typeof obj !== 'object') return false;
  return Reflect.get(obj, key) === true;
}

/**
 * 严格目标干地校验：确认指定坐标处脚部/头部非水非火且正下方存在干燥可站立实体。
 */
export function isPositionDryLand(
  bot: MovableBot,
  pos: { readonly x: number; readonly y: number; readonly z: number },
): boolean {
  if (typeof bot.blockAt !== 'function') {
    return (
      !readBooleanFlag(bot, 'isInWater') &&
      !readBooleanFlag(bot.entity, 'isInWater') &&
      !readBooleanFlag(bot, 'isInLava') &&
      !readBooleanFlag(bot.entity, 'isInLava')
    );
  }

  const mcBot = adaptMovableToMcBot(bot);
  const fx = Math.floor(pos.x);
  const fy = Math.floor(pos.y);
  const fz = Math.floor(pos.z);

  const feet = MOVEMENT_SEMANTICS_ADAPTER.readAt(mcBot, { x: fx, y: fy, z: fz });
  const head = MOVEMENT_SEMANTICS_ADAPTER.readAt(mcBot, { x: fx, y: fy + 1, z: fz });
  if (
    feet.block !== null &&
    (feet.semantics.isWaterLike || feet.semantics.isLavaFire)
  ) {
    return false;
  }
  if (
    head.block !== null &&
    (head.semantics.isWaterLike || head.semantics.isLavaFire || !head.semantics.isPassable)
  ) {
    return false;
  }

  const frac = pos.y - fy;
  const supportY = Math.floor(pos.y + 1e-5) - 1;
  const isCellDrySupport = (cx: number, cz: number): boolean => {
    const cf = cx === fx && cz === fz ? feet : MOVEMENT_SEMANTICS_ADAPTER.readAt(mcBot, { x: cx, y: fy, z: cz });
    const ch = cx === fx && cz === fz ? head : MOVEMENT_SEMANTICS_ADAPTER.readAt(mcBot, { x: cx, y: fy + 1, z: cz });
    if (cf.block !== null && (cf.semantics.isWaterLike || cf.semantics.isLavaFire)) {
      return false;
    }
    if (ch.block !== null && (ch.semantics.isWaterLike || ch.semantics.isLavaFire || !ch.semantics.isPassable)) {
      return false;
    }
    if (
      frac > 0.15 &&
      cf.block !== null &&
      cf.semantics.isStandable &&
      !cf.semantics.isWaterLike &&
      !cf.semantics.isLavaFire
    ) {
      return Math.abs(pos.y - (fy + cf.semantics.topSurfaceOffset)) <= 0.3;
    }
    if (cf.block !== null && !cf.semantics.isPassable) {
      return false;
    }
    const under = MOVEMENT_SEMANTICS_ADAPTER.readAt(mcBot, { x: cx, y: supportY, z: cz });
    if (
      under.block === null ||
      !under.semantics.isStandable ||
      under.semantics.isWaterLike ||
      under.semantics.isLavaFire
    ) {
      return false;
    }
    return Math.abs(pos.y - (supportY + under.semantics.topSurfaceOffset)) <= 0.3;
  };

  if (isCellDrySupport(fx, fz)) return true;

  // ±0.3 碰撞箱跨格悬边时，只要脚底覆盖的任一相邻格有实心干地支撑即算干地站立
  const minCx = Math.floor(pos.x - 0.3);
  const maxCx = Math.floor(pos.x + 0.3);
  const minCz = Math.floor(pos.z - 0.3);
  const maxCz = Math.floor(pos.z + 0.3);
  for (let cx = minCx; cx <= maxCx; cx += 1) {
    for (let cz = minCz; cz <= maxCz; cz += 1) {
      if (cx === fx && cz === fz) continue;
      if (isCellDrySupport(cx, cz)) return true;
    }
  }
  return false;
}

function hasAnyDryLandInGoal(
  bot: MovableBot,
  tx: number,
  ty: number,
  tz: number,
  tolerance: number,
  verticalTolerance: number,
): boolean {
  if (typeof bot.blockAt !== 'function') return true;
  const r = Math.min(8, Math.ceil(Math.max(1, tolerance)));
  const vr = Math.min(4, Math.ceil(Math.max(1, verticalTolerance)));
  const cx = Math.floor(tx);
  const cy = Math.floor(ty);
  const cz = Math.floor(tz);

  for (let dy = -vr; dy <= vr; dy += 1) {
    for (let dx = -r; dx <= r; dx += 1) {
      for (let dz = -r; dz <= r; dz += 1) {
        const px = cx + dx + 0.5;
        const py = cy + dy;
        const pz = cz + dz + 0.5;
        if (Math.hypot(px - tx, pz - tz) > tolerance + 0.72) continue;
        if (isPositionDryLand(bot, { x: px, y: py, z: pz })) {
          return true;
        }
      }
    }
  }
  return false;
}

export function adaptMovableToMcBot(bot: MovableBot): McBotLike {
  return {
    get entity(): McBotLike['entity'] {
      const e = bot.entity;
      if (e === null || e === undefined || e.position === undefined) return null;
      return e as { position: { x: number; y: number; z: number } };
    },
    get entities(): Record<string, unknown> {
      return bot.entities ?? {};
    },
    get heldItem(): Exclude<McBotLike['heldItem'], undefined> {
      return bot.heldItem ?? null;
    },
    get inventory(): Exclude<McBotLike['inventory'], undefined> {
      return bot.inventory ?? null;
    },
    ...(bot.registry !== undefined
      ? {
          get registry(): NonNullable<McBotLike['registry']> {
            return bot.registry as NonNullable<McBotLike['registry']>;
          },
        }
      : {}),
    get game(): Exclude<McBotLike['game'], undefined> {
      return bot.game ?? null;
    },
    ...(bot.pathfinder !== undefined
      ? {
          get pathfinder(): NonNullable<McBotLike['pathfinder']> {
            return bot.pathfinder as NonNullable<McBotLike['pathfinder']>;
          },
        }
      : {}),
    blockAt(pos: BlockPos): McBlockView | null {
      return typeof bot.blockAt === 'function' ? bot.blockAt(pos) : null;
    },
    lookAt(pos: BlockPos, force?: boolean): Promise<void> {
      return typeof bot.lookAt === 'function' ? bot.lookAt(pos, force) : Promise.resolve();
    },
    look(yaw: number, pitch: number, force?: boolean): Promise<void> {
      return typeof bot.look === 'function' ? bot.look(yaw, pitch, force) : Promise.resolve();
    },
    activateBlock(block: unknown, direction?: Vec3Like, cursorPos?: Vec3Like): Promise<void> {
      return typeof bot.activateBlock === 'function'
        ? bot.activateBlock(block, direction, cursorPos)
        : Promise.resolve();
    },
    dig(block: unknown, forceLook?: boolean | 'ignore', digFace?: unknown): Promise<void> {
      return typeof bot.dig === 'function'
        ? bot.dig(block, forceLook, digFace)
        : Promise.reject(new Error('dig_unavailable'));
    },
    placeBlock(referenceBlock: unknown, faceVector: BlockPos): Promise<void> {
      return typeof bot.placeBlock === 'function'
        ? bot.placeBlock(referenceBlock, faceVector)
        : Promise.reject(new Error('placeBlock_unavailable'));
    },
    attack(entity: unknown): Promise<void> {
      return typeof bot.attack === 'function'
        ? bot.attack(entity)
        : Promise.reject(new Error('attack_unavailable'));
    },
    equip(item: unknown, destination: string): Promise<void> {
      return typeof bot.equip === 'function'
        ? bot.equip(item, destination)
        : Promise.reject(new Error('equip_unavailable'));
    },
    entityById(id: number): unknown | null {
      return typeof bot.entityById === 'function' ? bot.entityById(id) : null;
    },
    itemByName(name: string): unknown | null {
      if (typeof bot.itemByName === 'function') return bot.itemByName(name);
      const items = bot.inventory?.items?.();
      if (items !== undefined) {
        return items.find((it) => it.name === name) ?? null;
      }
      return null;
    },
    waitForTicks(n: number): Promise<void> {
      return typeof bot.waitForTicks === 'function'
        ? bot.waitForTicks(n)
        : waitAbortable(Math.max(1, n) * 50);
    },
    chat(message: string): void {
      bot.chat?.(message);
    },
    setControlState(name: string, state: boolean): void {
      bot.setControlState?.(name, state);
    },
    clearControlStates(): void {
      bot.clearControlStates?.();
    },
  };
}

export function buildDefaultExecutorActions(
  bot: MovableBot,
  mcBot: McBotLike,
  ctx: MoveContext,
  deadlineAtMs: number,
  safety?: {
    readonly safetyEvaluator?: DigSafetyEvaluatorLike;
    readonly zones?: ProtectedZoneRegistryLike;
  },
): ExecutorActions {
  const makePrimCtx = (): PrimitiveContext => ({
    checkAlive: () => {
      const c = ctx.checkAlive();
      return c.ok ? { ok: true } : { ok: false, reason: c.reason ?? '急停' };
    },
    remainingMs: Math.max(50, deadlineAtMs - Date.now()),
    now: Date.now(),
    ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
  });

  const digFn = digBlock(mcBot);
  const equipFn = equipItem(mcBot);
  const placeFn = placeBlock(mcBot);

  return {
    checkAlive: () => ctx.checkAlive(),
    canPause: () => ctx.isRecovering?.() === true,
    digBlock: async (
      pos: BlockPos,
      digOptions?: { readonly mode?: 'pathing' | 'water_ice_escape' },
    ) => {
      if (ctx.plannerOptions?.autonomyChecker !== undefined) {
        const autonomy = ctx.plannerOptions.autonomyChecker(pos);
        if (!autonomy.ok) {
          return { ok: false, reason: 'out_of_autonomy_radius' };
        }
      }
      if (safety?.safetyEvaluator !== undefined) {
        const selfNow = positionOf(bot);
        const safetyDec = safety.safetyEvaluator.checkCanDig(mcBot, pos, {
          mode: digOptions?.mode ?? 'pathing',
          ...(selfNow !== null ? { selfPosition: selfNow } : {}),
          ...(ctx.plannerOptions?.allowFragileIceBreak !== undefined
            ? { allowFragileIceBreak: ctx.plannerOptions.allowFragileIceBreak }
            : {}),
          ...(ctx.plannerOptions?.isSelfPlaced !== undefined
            ? { isSelfPlaced: ctx.plannerOptions.isSelfPlaced }
            : {}),
          ...(ctx.plannerOptions?.isOwnBlueprint !== undefined
            ? { isOwnBlueprint: ctx.plannerOptions.isOwnBlueprint }
            : {}),
          ...(ctx.plannerOptions?.allowOwnBlueprintInProtectedZone === true
            ? { allowOwnBlueprintInProtectedZone: true }
            : {}),
        });
        if (!safetyDec.allowed) {
          return { ok: false, reason: safetyDec.reason ?? 'protected_zone' };
        }
      } else if (safety?.zones !== undefined) {
        const zone = safety.zones.findZoneContaining(pos);
        const allowOwnBp =
          zone !== null &&
          zone.kind !== 'player_base' &&
          ctx.plannerOptions?.allowOwnBlueprintInProtectedZone === true &&
          ctx.plannerOptions?.isOwnBlueprint?.(pos, null) === true;
        if (zone !== null && !allowOwnBp) {
          return { ok: false, reason: 'protected_zone' };
        }
      }
      const blk = mcBot.blockAt(toVec3(mcBot, pos));
      if (blk !== null) {
        const profile = MOVEMENT_TOOL_ADAPTER.profileFor(mcBot, blk, {
          inWater: readBooleanFlag(bot, 'isInWater') || readBooleanFlag(bot.entity, 'isInWater'),
          onGround:
            bot.entity !== undefined && bot.entity !== null
              ? Reflect.get(bot.entity, 'onGround') !== false
              : true,
          ...(ctx.plannerOptions?.ignoreLowDurability === true
            ? { ignoreLowDurability: true }
            : {}),
        });
        if (!profile.canBreak) {
          return { ok: false, reason: profile.blockedReason ?? 'cannot_break' };
        }
        if (profile.bestItemName !== null && mcBot.heldItem?.name !== profile.bestItemName) {
          const eqRes = await equipFn(
            { itemName: profile.bestItemName, destination: 'hand' },
            makePrimCtx(),
          );
          if (
            eqRes.outcome !== 'success' &&
            profile.requiresCorrectTool &&
            ctx.plannerOptions?.ignoreLowDurability !== true
          ) {
            return { ok: false, reason: eqRes.reason };
          }
        }
      }
      const res = await digFn({ digPos: { x: pos.x, y: pos.y, z: pos.z } }, makePrimCtx());
      if (res.outcome === 'success') return { ok: true };
      return { ok: false, reason: res.reason };
    },
    placeBlock: async (pos: BlockPos, itemNames: readonly string[]) => {
      if (ctx.plannerOptions?.autonomyChecker !== undefined) {
        const autonomy = ctx.plannerOptions.autonomyChecker(pos);
        if (!autonomy.ok) {
          return { ok: false, reason: 'out_of_autonomy_radius' };
        }
      }
      if (safety?.zones !== undefined) {
        const zone = safety.zones.findZoneContaining(pos);
        const allowOwnBp =
          zone !== null &&
          zone.kind !== 'player_base' &&
          ctx.plannerOptions?.allowOwnBlueprintInProtectedZone === true &&
          ctx.plannerOptions?.isOwnBlueprint?.(pos, itemNames[0] ?? null) === true;
        if (zone !== null && !allowOwnBp) {
          return { ok: false, reason: 'protected_zone' };
        }
      }
      let chosenName: string | null = null;
      for (const name of itemNames) {
        if (mcBot.itemByName(name) !== null) {
          chosenName = name;
          break;
        }
      }
      if (chosenName === null) {
        for (const fallbackName of CHEAP_SCAFFOLD_BLOCKS) {
          if (mcBot.itemByName(fallbackName) !== null) {
            chosenName = fallbackName;
            break;
          }
        }
      }
      if (chosenName === null) {
        return { ok: false, reason: 'no_scaffold_material' };
      }
      if (mcBot.heldItem?.name !== chosenName) {
        const eqRes = await equipFn({ itemName: chosenName, destination: 'hand' }, makePrimCtx());
        if (eqRes.outcome !== 'success') {
          return { ok: false, reason: eqRes.reason };
        }
      }
      const pRes = await placeFn({ placePos: { x: pos.x, y: pos.y, z: pos.z } }, makePrimCtx());
      if (pRes.outcome === 'success') {
        ctx.plannerOptions?.onSelfPlaced?.(pos, chosenName);
        return { ok: true };
      }
      if (pRes.outcome === 'outcomeUnknown') {
        const misplaced = extractMisplacedPlacement(pRes.output);
        if (misplaced !== null) {
          ctx.plannerOptions?.onSelfPlaced?.(misplaced.position, misplaced.blockName);
        }
      }
      return { ok: false, reason: pRes.reason };
    },
    openDoor: async (pos: BlockPos, openOpts?: { readonly desiredOpen?: boolean }) => {
      const wantOpen = openOpts?.desiredOpen !== false;
      const blk = mcBot.blockAt(toVec3(mcBot, pos));
      if (blk === null) return { ok: false, reason: 'block_unloaded' };
      if (!isDoorBlockName(blk.name) && !isFenceGateBlockName(blk.name)) {
        return { ok: false, reason: 'not_a_door' };
      }
      if (isRedstoneOnlyDoorName(blk.name)) {
        return { ok: false, reason: 'redstone_only_door' };
      }
      const beforeOpen = readBlockOpenState(blk);
      if (beforeOpen === wantOpen) {
        return { ok: true };
      }
      if (typeof mcBot.activateBlock !== 'function') {
        return { ok: false, reason: 'activateBlock_unavailable' };
      }
      const self = positionOf(bot);
      if (self !== null && typeof mcBot.look === 'function') {
        const dx = pos.x + 0.5 - self.x;
        const dy = pos.y + 0.5 - (self.y + 1.62);
        const dz = pos.z + 0.5 - self.z;
        const horiz = Math.hypot(dx, dz);
        if (horiz > 1e-4) {
          const lookFn = mcBot.look;
          const lookRes = await runWithTimeoutAndAbort(
            () => lookFn.call(mcBot, Math.atan2(-dx, -dz), Math.atan2(dy, horiz), true),
            800,
            ctx,
          );
          if (!lookRes.ok && lookRes.kind === 'interrupted') {
            return { ok: false, reason: lookRes.reason };
          }
        }
      }
      if (!ctx.checkAlive().ok || ctx.signal?.aborted) {
        return { ok: false, reason: ctx.checkAlive().reason ?? 'interrupted' };
      }
      const activateFn = mcBot.activateBlock;
      const actRes = await runWithTimeoutAndAbort(
        () => activateFn.call(mcBot, blk),
        2_000,
        ctx,
      );
      if (actRes.ok) {
        if (beforeOpen !== null && beforeOpen !== wantOpen) {
          for (let i = 0; i < 7; i += 1) {
            if (readBlockOpenState(mcBot.blockAt(toVec3(mcBot, pos))) === wantOpen) break;
            if (!ctx.checkAlive().ok || ctx.signal?.aborted) {
              return { ok: false, reason: ctx.checkAlive().reason ?? 'interrupted' };
            }
            await waitAbortable(50, ctx.signal);
          }
        }
        return { ok: true };
      }
      if (actRes.kind === 'timeout') {
        return { ok: false, reason: 'open_door_timeout' };
      }
      return { ok: false, reason: actRes.reason };
    },
  };
}

function resolveCerebellumBackend(
  bot: MovableBot,
  ctx: MoveContext,
): CerebellumMovementBackend | null {
  if (ctx.cerebellumBackend === null) return null;
  if (typeof bot.blockAt !== 'function') return null;
  return ctx.cerebellumBackend ?? registeredDefaultCerebellumBackend;
}

function positionOf(bot: MovableBot): { x: number; y: number; z: number } | null {
  const p = bot.entity?.position;
  if (p === undefined || p === null) return null;
  return { x: p.x, y: p.y, z: p.z };
}

function horizontalDistance(
  a: { x: number; z: number },
  b: { x: number; z: number },
): number {
  const dx = a.x - b.x;
  const dz = a.z - b.z;
  return Math.sqrt(dx * dx + dz * dz);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return waitAbortable(ms, signal);
}

/**
 * `look-at`：转视角看向坐标 `{ position }` 或实体 `{ handle }`。
 */
export function lookAt(bot: MovableBot) {
  return async (args: Json, ctx: MoveContext): Promise<MoveResult> => {
    const alive = ctx.checkAlive();
    if (!alive.ok) {
      return { outcome: 'invalidated', reason: alive.reason ?? '不可执行', output: null };
    }

    const a =
      args !== null && typeof args === 'object' && !Array.isArray(args)
        ? (args as Record<string, Json>)
        : {};
    const target = a['position'];

    let tx: number;
    let ty: number;
    let tz: number;

    if (target !== undefined && target !== null && typeof target === 'object' && !Array.isArray(target)) {
      const t = target as Record<string, Json>;
      tx = Number(t['x']);
      ty = Number(t['y']);
      tz = Number(t['z']);
      if (!Number.isFinite(tx) || !Number.isFinite(ty) || !Number.isFinite(tz)) {
        return { outcome: 'failure', reason: '目标坐标不合法', output: null };
      }
    } else if (typeof a['handle'] === 'number' || typeof a['handle'] === 'string') {
      const handle = String(a['handle']);
      const resolve = ctx.resolveEntityPosition;
      const found = typeof resolve === 'function' ? resolve(handle) : null;
      if (found === null) {
        return { outcome: 'failure', reason: `找不到实体 ${handle} 的位置`, output: null };
      }
      tx = found.x;
      ty = found.y + (found.eyeHeight ?? 1.62);
      tz = found.z;
      if (!Number.isFinite(tx) || !Number.isFinite(ty) || !Number.isFinite(tz)) {
        return { outcome: 'failure', reason: '实体坐标不合法', output: null };
      }
    } else {
      return { outcome: 'failure', reason: 'look-at 需要 position 或 handle', output: null };
    }

    const self = positionOf(bot);
    if (self === null) {
      return { outcome: 'failure', reason: '本体位置未知', output: null };
    }

    const eyeY = self.y + 1.62;
    const dx = tx - self.x;
    const dz = tz - self.z;
    const dy = ty - eyeY;

    const yaw = Math.atan2(-dx, -dz);
    const horiz = Math.sqrt(dx * dx + dz * dz);
    // 与 mineflayer physics.js 一致：抬头为正、低头为负，不带负号
    const pitch = Math.atan2(dy, horiz);

    if (typeof bot.look !== 'function') {
      return { outcome: 'failure', reason: 'bot 不支持 look', output: null };
    }

    try {
      await bot.look(yaw, pitch, true);
    } catch (err) {
      return {
        outcome: 'failure',
        reason: err instanceof Error ? err.message : String(err),
        output: null,
      };
    }

    const after = ctx.checkAlive();
    if (!after.ok) {
      return { outcome: 'interrupted', reason: after.reason ?? '急停', output: null };
    }

    return {
      outcome: 'success',
      output: { yaw, pitch, lookedAt: { x: tx, y: ty, z: tz } },
    };
  };
}

const GRID_CENTER_HALF_DIAG = 0.72; // > sqrt(0.5^2 + 0.5^2) ≈ 0.7071，保证方块中心离散化零死区且目标格可达

export interface NearGoalContract {
  x: number;
  y: number;
  z: number;
  readonly rangeSq: number;
  heuristic(node: { x: number; y: number; z: number }): number;
  isEnd(node: { x: number; y: number; z: number }): boolean;
  hasChanged(): boolean;
  isValid(): boolean;
}

export interface DynamicNearGoal extends NearGoalContract {
  updateTarget(nx: number, ny: number, nz: number): void;
  wasHasChangedPolled(): boolean;
}

/**
 * 与 `navigateTo` / `followEntity` 结算口径严格同构的可变动态 `GoalNear` 实现。
 * 完整实现 `mineflayer-pathfinder` `Goal` 契约的四个方法：`heuristic` / `isEnd` / `hasChanged` / `isValid`。
 *
 * 几何不变量：
 *   - `node` 为整数方块角点，站立中心为 `(node.x + 0.5, node.y, node.z + 0.5)`；
 *   - 当 `tolerance >= 2 * 0.72 (1.44)` 时，`isEnd` 使用内缩半径 `tolerance - 0.72`：
 *     1) 目标所在格中心到目标距离 <= sqrt(2)/2 < 0.72 <= tolerance - 0.72，保证至少目标格可达；
 *     2) 任意满足 `isEnd(p.floored())` 的位置，真实水平距 <= (tolerance - 0.72) + sqrt(2)/2 < tolerance，彻底消除死区；
 *   - 当 `tolerance < 1.44` 时锁定目标所在格 `floor(x), floor(z)`，避免半径小于格网半对角线时 A* 无解。
 */
export interface NearGoalSightOptions {
  readonly requireLineOfSight?: boolean;
  readonly bot?: WalkSightBotLike | null;
}

export function makeDynamicNearGoal(
  x: number,
  y: number,
  z: number,
  tolerance: number,
  verticalTolerance: number,
  options?: NearGoalSightOptions,
): DynamicNearGoal {
  const safeTol = Number.isFinite(tolerance) ? Math.max(0.5, tolerance) : 1.5;
  const safeVertTol = Number.isFinite(verticalTolerance) ? Math.max(0.5, verticalTolerance) : 2;
  const requireLineOfSight = options?.requireLineOfSight === true;
  const sightBot = options?.bot ?? null;
  const rangeSq = safeTol * safeTol;
  const innerRange = safeTol >= GRID_CENTER_HALF_DIAG * 2 ? safeTol - GRID_CENTER_HALF_DIAG : null;

  let curX = x;
  let curY = y;
  let curZ = z;
  let dirty = false;
  let hasChangedPolled = false;

  return {
    get x() {
      return curX;
    },
    set x(v: number) {
      curX = v;
    },
    get y() {
      return curY;
    },
    set y(v: number) {
      curY = v;
    },
    get z() {
      return curZ;
    },
    set z(v: number) {
      curZ = v;
    },
    rangeSq,
    heuristic(node) {
      const dx = curX - (node.x + 0.5);
      const dy = curY - node.y;
      const dz = curZ - (node.z + 0.5);
      return Math.sqrt(dx * dx + dz * dz) + Math.abs(dy);
    },
    isEnd(node) {
      const vertical = Math.abs(curY - node.y);
      if (vertical > safeVertTol) return false;
      let withinHoriz: boolean;
      if (innerRange !== null) {
        const hx = curX - (node.x + 0.5);
        const hz = curZ - (node.z + 0.5);
        withinHoriz = Math.hypot(hx, hz) <= innerRange;
      } else {
        withinHoriz = node.x === Math.floor(curX) && node.z === Math.floor(curZ);
      }
      if (!withinHoriz) return false;
      if (requireLineOfSight && sightBot !== null) {
        return hasClearWalkSight(
          sightBot,
          { x: node.x + 0.5, y: node.y, z: node.z + 0.5 },
          { x: curX, y: curY, z: curZ },
        );
      }
      return true;
    },
    hasChanged() {
      hasChangedPolled = true;
      if (!dirty) return false;
      dirty = false;
      return true;
    },
    isValid() {
      return true;
    },
    updateTarget(nx: number, ny: number, nz: number) {
      curX = nx;
      curY = ny;
      curZ = nz;
      dirty = true;
    },
    wasHasChangedPolled() {
      return hasChangedPolled;
    },
  };
}

/**
 * 与 `navigateTo` 结算口径严格同构的静态 `GoalNear` 实现。
 */
export function makeNearGoal(
  x: number,
  y: number,
  z: number,
  tolerance: number,
  verticalTolerance: number,
  options?: NearGoalSightOptions,
): NearGoalContract {
  return makeDynamicNearGoal(x, y, z, tolerance, verticalTolerance, options);
}

/**
 * 极近容差 (< 1.44) 时目标已处于同格 (`isEnd=true`) 但水平仍略超距的短程直线微调。
 */
async function nudgeTowardTarget(
  bot: MovableBot,
  self: { readonly x: number; readonly y: number; readonly z: number },
  target: { readonly x: number; readonly y: number; readonly z: number },
  checkAlive: MoveContext['checkAlive'],
  durationMs = 100,
  signal?: AbortSignal,
): Promise<boolean> {
  if (typeof bot.setControlState !== 'function' || durationMs <= 0 || signal?.aborted) return false;
  const dx = target.x - self.x;
  const dz = target.z - self.z;
  const yaw = Math.atan2(-dx, -dz);
  if (typeof bot.look === 'function') {
    await bot.look(yaw, 0, true).catch(() => {});
  }
  if (!checkAlive().ok || signal?.aborted) return false;
  const smallNudge = Math.hypot(dx, dz) <= 0.45;
  bot.setControlState('forward', true);
  if (smallNudge) {
    bot.setControlState('sneak', true);
  }
  try {
    await sleep(durationMs, signal);
  } finally {
    bot.setControlState('forward', false);
    if (smallNudge) {
      bot.setControlState('sneak', false);
    }
  }
  return true;
}

function applyBoundedPathfinderLimits(
  pf: MovableBot['pathfinder'],
  approxDistance: number,
  budgetMs?: number,
): () => void {
  if (!pf || typeof pf !== 'object') return () => {};
  const hadRadius = typeof pf.searchRadius === 'number';
  const prevRadius = pf.searchRadius;
  const hadThink = typeof pf.thinkTimeout === 'number';
  const prevThink = pf.thinkTimeout;

  if (hadRadius && prevRadius !== undefined && prevRadius < 0) {
    const safeDist = Number.isFinite(approxDistance) ? Math.max(0, approxDistance) : 16;
    pf.searchRadius = Math.max(16, Math.min(56, Math.ceil(safeDist * 1.25) + 12));
  }
  if (hadThink && prevThink !== undefined) {
    const rawLimit =
      budgetMs !== undefined && Number.isFinite(budgetMs)
        ? Math.min(2500, Math.max(1200, Math.floor(budgetMs * 0.6)))
        : 2500;
    const maxThink =
      budgetMs !== undefined && Number.isFinite(budgetMs)
        ? Math.min(rawLimit, Math.max(300, Math.floor(budgetMs * 0.8)))
        : rawLimit;
    if (prevThink > maxThink) {
      pf.thinkTimeout = maxThink;
    }
  }

  return () => {
    try {
      if (hadRadius && prevRadius !== undefined && pf.searchRadius !== prevRadius) {
        pf.searchRadius = prevRadius;
      }
      if (hadThink && prevThink !== undefined && pf.thinkTimeout !== prevThink) {
        pf.thinkTimeout = prevThink;
      }
    } catch {
      /* ignore restore error */
    }
  };
}

interface PrecisionTier {
  readonly isExact: boolean;
  readonly bx?: number;
  readonly bz?: number;
  readonly goal: PathGoal;
  readonly checkTolerance: number;
  readonly checkVertTol: number;
}

function isExactCellPotentiallyStandable(
  mcBot: McBotLike,
  bx: number,
  by: number,
  bz: number,
  opts: {
    readonly allowOpenDoors: boolean;
    readonly allowFenceGates: boolean;
    readonly allowDig: boolean;
    readonly allowPlace: boolean;
    readonly requireDryLand: boolean;
  },
): boolean {
  const feet = MOVEMENT_SEMANTICS_ADAPTER.readAt(mcBot, { x: bx, y: by, z: bz });
  const head = MOVEMENT_SEMANTICS_ADAPTER.readAt(mcBot, { x: bx, y: by + 1, z: bz });
  const below = MOVEMENT_SEMANTICS_ADAPTER.readAt(mcBot, { x: bx, y: by - 1, z: bz });
  if (feet.block === null || head.block === null || below.block === null) {
    return false;
  }

  const canOccupy = (sem: ReturnType<BlockSemanticsAdapter['readAt']>['semantics']): boolean => {
    if (sem.isLavaFire || sem.isBubbleColumn || sem.isWaterloggedSolid) return false;
    if (opts.requireDryLand && (sem.isWaterLike || sem.isFluid)) return false;
    if (sem.isPassable) return true;
    if (
      sem.isDoorLike &&
      !sem.doorIsIron &&
      opts.allowOpenDoors &&
      (!isFenceGateBlockName(sem.name) || opts.allowFenceGates)
    ) {
      return true;
    }
    if (opts.allowDig && sem.diggable) return true;
    return false;
  };

  if (!canOccupy(feet.semantics) || !canOccupy(head.semantics)) {
    return false;
  }
  return (
    below.semantics.isStandable ||
    (!opts.requireDryLand && (below.semantics.isSwimmableWater || feet.semantics.isClimbable)) ||
    opts.allowPlace
  );
}

function buildPrecisionTiers(
  tx: number,
  ty: number,
  tz: number,
  maxTolerance: number,
  verticalTolerance: number,
  requireDryLand: boolean,
  requireLineOfSight: boolean,
  precisionFirst: boolean,
): readonly PrecisionTier[] {
  const makeGoal = (
    gx: number,
    gy: number,
    gz: number,
    tol: number,
    vertTol: number,
  ): PathGoal => ({
    kind: 'near',
    x: gx,
    y: gy,
    z: gz,
    tolerance: tol,
    verticalTolerance: vertTol,
    ...(requireDryLand ? { requireDryLand: true } : {}),
    ...(requireLineOfSight ? { requireLineOfSight: true } : {}),
  });

  if (!precisionFirst) {
    return [
      {
        isExact: false,
        goal: makeGoal(tx, ty, tz, maxTolerance, verticalTolerance),
        checkTolerance: maxTolerance,
        checkVertTol: verticalTolerance,
      },
    ];
  }

  const bx = Math.floor(tx);
  const bz = Math.floor(tz);
  const strictTol = Math.min(maxTolerance, 0.85);
  const strictVertTol = Math.min(verticalTolerance, 0.75);
  const exactGoalX = maxTolerance < GRID_CENTER_HALF_DIAG ? tx : bx + 0.5;
  const exactGoalZ = maxTolerance < GRID_CENTER_HALF_DIAG ? tz : bz + 0.5;

  const tiers: PrecisionTier[] = [
    {
      isExact: true,
      bx,
      bz,
      goal: makeGoal(exactGoalX, ty, exactGoalZ, strictTol, strictVertTol),
      checkTolerance:
        maxTolerance < GRID_CENTER_HALF_DIAG ? maxTolerance : GRID_CENTER_HALF_DIAG + 0.13,
      checkVertTol: strictVertTol,
    },
  ];

  if (maxTolerance >= GRID_CENTER_HALF_DIAG * 2) {
    if (maxTolerance > 1.85) {
      const midVertTol = Math.min(verticalTolerance, 1.0);
      tiers.push({
        isExact: false,
        goal: makeGoal(tx, ty, tz, 1.75, midVertTol),
        checkTolerance: 1.75,
        checkVertTol: midVertTol,
      });
    }
    tiers.push({
      isExact: false,
      goal: makeGoal(tx, ty, tz, maxTolerance, verticalTolerance),
      checkTolerance: maxTolerance,
      checkVertTol: verticalTolerance,
    });
  } else if (verticalTolerance > strictVertTol + 1e-6) {
    tiers.push({
      isExact: false,
      goal: makeGoal(tx, ty, tz, maxTolerance, verticalTolerance),
      checkTolerance: maxTolerance,
      checkVertTol: verticalTolerance,
    });
  }

  return tiers;
}

async function navigateByCerebellum(
  bot: MovableBot,
  backend: CerebellumMovementBackend,
  args: {
    readonly tx: number;
    readonly ty: number;
    readonly tz: number;
    readonly tolerance: number;
    readonly verticalTolerance: number;
    readonly requireLineOfSight: boolean;
    readonly requireDryLand: boolean;
    readonly precisionFirst: boolean;
    readonly deadlineMs: number;
    readonly started: number;
    readonly start: { x: number; y: number; z: number };
    readonly ctx: MoveContext;
  },
): Promise<MoveResult> {
  const {
    tx,
    ty,
    tz,
    tolerance,
    verticalTolerance,
    requireLineOfSight,
    requireDryLand,
    precisionFirst,
    deadlineMs,
    started,
    start,
    ctx,
  } = args;

  const mcBot = adaptMovableToMcBot(bot);
  const planner = backend.createPlanner();
  const executor = backend.createExecutor();
  const deadlineAt = started + deadlineMs;
  const actions =
    ctx.executorActions ??
    backend.createActions?.(bot, ctx) ??
    buildDefaultExecutorActions(bot, mcBot, ctx, deadlineAt);

  const basePlannerOpts: PlannerOptions = {
    ...(backend.defaultPlannerOptions ?? {}),
    ...(ctx.plannerOptions ?? {}),
    ...(backend.blacklist !== undefined && ctx.plannerOptions?.blacklist === undefined
      ? { blacklist: backend.blacklist }
      : {}),
  };

  const tiers = buildPrecisionTiers(
    tx,
    ty,
    tz,
    tolerance,
    verticalTolerance,
    requireDryLand,
    requireLineOfSight,
    precisionFirst,
  );
  let tierIdx = 0;
  if (
    tiers[0]!.isExact &&
    tiers.length > 1 &&
    !isExactCellPotentiallyStandable(mcBot, Math.floor(tx), Math.floor(ty), Math.floor(tz), {
      allowOpenDoors: basePlannerOpts.allowOpenDoors === true,
      allowFenceGates: basePlannerOpts.allowFenceGates === true,
      allowDig: basePlannerOpts.allowDig === true,
      allowPlace: basePlannerOpts.allowPlace === true,
      requireDryLand,
    })
  ) {
    tierIdx = 1;
  }

  const isTierSatisfiedAt = (
    pos: { x: number; y: number; z: number },
    tier: PrecisionTier,
  ): boolean => {
    const dy = Math.abs(pos.y - ty);
    const vertMargin = isBotSuspendedOnLadder(mcBot) ? 0.12 : 1e-3;
    if (dy > tier.checkVertTol + vertMargin) return false;
    if (tier.isExact) {
      if (Math.floor(pos.x) !== tier.bx || Math.floor(pos.z) !== tier.bz) {
        return false;
      }
      if (tolerance < GRID_CENTER_HALF_DIAG) {
        if (horizontalDistance(pos, { x: tx, z: tz }) > tolerance) return false;
      }
    } else {
      const dist = horizontalDistance(pos, { x: tx, z: tz });
      if (dist > tier.checkTolerance) return false;
    }
    if (requireLineOfSight && !hasClearWalkSight(bot, pos, { x: tx, y: ty, z: tz })) {
      return false;
    }
    if (requireDryLand && !isPositionDryLand(bot, pos)) {
      return false;
    }
    return true;
  };

  const buildSuccessOutput = (
    pos: { x: number; y: number; z: number },
    tier: PrecisionTier,
  ): MoveResult => {
    const dist = horizontalDistance(pos, { x: tx, z: tz });
    const dy = Math.abs(pos.y - ty);
    return {
      outcome: 'success',
      output: {
        reached: true,
        finalDistance: Number(dist.toFixed(2)),
        verticalDelta: Number(dy.toFixed(2)),
        position: pos,
        cerebellum: true,
        ...(precisionFirst ? { precisionTier: tier.isExact ? 'exact' : 'relaxed' } : {}),
      },
    };
  };

  const failNoPath = (nowPos: { x: number; y: number; z: number }, reasonOverride?: string): MoveResult => {
    const moved = horizontalDistance(start, nowPos);
    const rem = horizontalDistance(nowPos, { x: tx, z: tz });
    const dryMissing =
      requireDryLand && !hasAnyDryLandInGoal(bot, tx, ty, tz, tolerance, verticalTolerance);
    const reason = dryMissing ? 'target_not_dry_land' : (reasonOverride ?? 'no_path');
    return {
      outcome: 'failure',
      reason,
      output: {
        reached: false,
        noPath: true,
        ...(dryMissing ? { dryLandRequired: true } : {}),
        moved: Number(moved.toFixed(2)),
        remaining: Number(rem.toFixed(2)),
        cerebellum: true,
      },
    };
  };

  let preserveLadderOnExit = false;
  try {
    let partialAttempts = 0;
    let lastAttemptPos = start;
    let bestDist3 = Math.hypot(start.x - tx, start.y - ty, start.z - tz);
    let stalledPartialCount = 0;
    const visitedPartialCells = new Set<string>();
    let activeHeuristicWeight = basePlannerOpts.heuristicWeight ?? 1.0;
    const navBlockedEdges = new Set<string>();
    const navEdgeTimeouts = new Map<string, number>();

    const tryAdvanceTier = (fromPos: { x: number; y: number; z: number }): boolean => {
      if (tierIdx + 1 >= tiers.length) return false;
      tierIdx += 1;
      partialAttempts = 0;
      lastAttemptPos = fromPos;
      bestDist3 = Math.hypot(fromPos.x - tx, fromPos.y - ty, fromPos.z - tz);
      stalledPartialCount = 0;
      visitedPartialCells.clear();
      activeHeuristicWeight = basePlannerOpts.heuristicWeight ?? 1.0;
      navBlockedEdges.clear();
      navEdgeTimeouts.clear();
      return true;
    };

    while (true) {
      const activeTier = tiers[tierIdx]!;
      const goal = activeTier.goal;
      const activeGoalTx = goal.kind === 'near' ? goal.x : tx;
      const activeGoalTy = goal.kind === 'near' ? goal.y : ty;
      const activeGoalTz = goal.kind === 'near' ? goal.z : tz;

      const alive = ctx.checkAlive();
      if (ctx.signal?.aborted || !alive.ok) {
        bot.clearControlStates?.();
        if (!alive.ok && alive.reason === 'recovering') {
          return { outcome: 'interrupted', reason: 'recovering', output: null };
        }
        return {
          outcome: ctx.signal?.aborted ? 'interrupted' : 'invalidated',
          reason: alive.ok ? '被中断' : (alive.reason ?? '急停'),
          output: null,
        };
      }

      const curPos = positionOf(bot);
      if (curPos === null) {
        bot.clearControlStates?.();
        return { outcome: 'failure', reason: '位置丢失', output: null };
      }

      if (isTierSatisfiedAt(curPos, activeTier)) {
        preserveLadderOnExit = true;
        clearControlsPreservingLadderHold(mcBot);
        return buildSuccessOutput(curPos, activeTier);
      }

      const remBudget = Math.min(ctx.remainingMs, deadlineMs - (Date.now() - started));
      if (remBudget < 50) {
        const moved = horizontalDistance(start, curPos);
        const rem = horizontalDistance(curPos, { x: tx, z: tz });
        preserveLadderOnExit = true;
        clearControlsPreservingLadderHold(mcBot);
        return {
          outcome: 'failure',
          reason: 'path_timeout',
          output: {
            reached: false,
            pathTimeout: true,
            moved: Number(moved.toFixed(2)),
            remaining: Number(rem.toFixed(2)),
            cerebellum: true,
          },
        };
      }

      const planCapMs = activeTier.isExact && tierIdx + 1 < tiers.length ? 500 : 1500;
      const planScale = activeTier.isExact && tierIdx + 1 < tiers.length ? 0.35 : 0.4;
      const planTimeoutMs = Math.min(planCapMs, Math.max(150, Math.floor(remBudget * planScale)));
      const minVertIterFloor = Math.abs(ty - curPos.y) >= 3 ? 8_000 : 4_000;
      const dynamicMaxIterations =
        basePlannerOpts.maxIterations ??
        Math.min(14_000, Math.max(minVertIterFloor, Math.round(horizontalDistance(curPos, { x: tx, z: tz }) * 180)));
      // 同步 A* 规划前清零控制状态（悬空挂梯时保留 sneak 防规划间隙下滑）
      clearControlsPreservingLadderHold(mcBot);
      let plan: MovePlan = planner.plan(mcBot, curPos, goal, {
        ...basePlannerOpts,
        maxIterations: dynamicMaxIterations,
        ...(activeHeuristicWeight > 1 ? { heuristicWeight: activeHeuristicWeight } : {}),
        ...(navBlockedEdges.size > 0 ? { blockedEdges: navBlockedEdges } : {}),
        timeoutMs: basePlannerOpts.timeoutMs ?? planTimeoutMs,
      });

      if (
        activeTier.isExact &&
        tierIdx + 1 < tiers.length &&
        (plan.status === 'partial' || plan.status === 'timeout')
      ) {
        clearControlsPreservingLadderHold(mcBot);
        if (tryAdvanceTier(curPos)) {
          continue;
        }
      }

      if (
        (!activeTier.isExact || tierIdx + 1 >= tiers.length) &&
        (plan.status === 'partial' || plan.status === 'timeout') &&
        activeHeuristicWeight <= 1.01 &&
        basePlannerOpts.heuristicWeight === undefined
      ) {
        const remAfterPass1 = Math.min(ctx.remainingMs, deadlineMs - (Date.now() - started));
        if (remAfterPass1 >= 250) {
          const weightedPlan = planner.plan(mcBot, curPos, goal, {
            ...basePlannerOpts,
            heuristicWeight: 1.5,
            maxIterations: Math.max(dynamicMaxIterations, 10_000),
            ...(navBlockedEdges.size > 0 ? { blockedEdges: navBlockedEdges } : {}),
            timeoutMs:
              basePlannerOpts.timeoutMs ??
              Math.min(1200, Math.max(180, Math.floor(remAfterPass1 * 0.45))),
          });
          const endDistOf = (mp: MovePlan): number => {
            if (mp.moves.length === 0) return Number.POSITIVE_INFINITY;
            const last = mp.moves[mp.moves.length - 1]!.to;
            return Math.hypot(last.x + 0.5 - tx, last.y - ty, last.z + 0.5 - tz);
          };
          if (
            weightedPlan.status === 'success' ||
            (weightedPlan.moves.length > 0 &&
              (plan.moves.length === 0 || endDistOf(weightedPlan) + 0.25 < endDistOf(plan)))
          ) {
            plan = weightedPlan;
          }
          activeHeuristicWeight = 1.5;
        }
      }

      if (plan.status === 'no_path' || (plan.moves.length === 0 && plan.status !== 'success')) {
        preserveLadderOnExit = true;
        clearControlsPreservingLadderHold(mcBot);
        const remAfterPlan = Math.min(ctx.remainingMs, deadlineMs - (Date.now() - started));
        if (
          (plan.status === 'no_path' ||
            (plan.status === 'timeout' && plan.moves.length === 0 && remAfterPlan >= 200)) &&
          tryAdvanceTier(curPos)
        ) {
          continue;
        }
        if (plan.status === 'timeout') {
          const moved = horizontalDistance(start, curPos);
          const rem = horizontalDistance(curPos, { x: tx, z: tz });
          return {
            outcome: 'failure',
            reason: 'path_timeout',
            output: {
              reached: false,
              pathTimeout: true,
              moved: Number(moved.toFixed(2)),
              remaining: Number(rem.toFixed(2)),
              cerebellum: true,
            },
          };
        }
        return failNoPath(curPos, plan.failureReason);
      }

      const execBudget = Math.min(ctx.remainingMs, deadlineMs - (Date.now() - started));
      if (execBudget < 50) {
        const moved = horizontalDistance(start, curPos);
        const rem = horizontalDistance(curPos, { x: tx, z: tz });
        preserveLadderOnExit = true;
        clearControlsPreservingLadderHold(mcBot);
        return {
          outcome: 'failure',
          reason: 'path_timeout',
          output: {
            reached: false,
            pathTimeout: true,
            moved: Number(moved.toFixed(2)),
            remaining: Number(rem.toFixed(2)),
            cerebellum: true,
          },
        };
      }

      const report = await executor.execute(mcBot, plan, goal, actions, {
        timeoutMs: execBudget,
        maxReplans: activeTier.isExact && tierIdx + 1 < tiers.length ? 1 : 3,
        ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
        replan: (replanPos, replanCtx) => {
          if (replanCtx?.reason === 'step_timeout' && replanCtx.failedStep !== undefined) {
            const edgeKey = formatDirectedMoveEdgeKey(replanCtx.failedStep.from, replanCtx.failedStep.to);
            const hits = (navEdgeTimeouts.get(edgeKey) ?? 0) + 1;
            navEdgeTimeouts.set(edgeKey, hits);
            if (hits >= 2) {
              navBlockedEdges.add(edgeKey);
            }
          }
          const c = ctx.checkAlive();
          if (!c.ok || ctx.signal?.aborted) return null;
          const left = Math.min(ctx.remainingMs, deadlineMs - (Date.now() - started));
          if (left < 100) return null;
          const nextPlan = planner.plan(mcBot, replanPos, goal, {
            ...basePlannerOpts,
            maxIterations: dynamicMaxIterations,
            ...(activeHeuristicWeight > 1 ? { heuristicWeight: activeHeuristicWeight } : {}),
            ...(navBlockedEdges.size > 0 ? { blockedEdges: navBlockedEdges } : {}),
            timeoutMs: Math.min(1000, Math.max(120, Math.floor(left * 0.35))),
          });
          return nextPlan.moves.length > 0 || nextPlan.status === 'success' ? nextPlan : null;
        },
        ...(ctx.onProgress !== undefined
          ? {
              onStepProgress: (p) => {
                const v = toVec3(mcBot, p);
                ctx.onProgress!({
                  x: p.x,
                  y: p.y,
                  z: p.z,
                  floored: () => v.floored(),
                  offset: (dx: number, dy: number, dz: number) => v.offset(dx, dy, dz),
                });
              },
            }
          : {}),
      });

      const endPos = positionOf(bot) ?? (report.finalPosition !== null ? { ...report.finalPosition } : curPos);
      const postAlive = ctx.checkAlive();
      if (report.outcome === 'interrupted' || ctx.signal?.aborted || (!postAlive.ok && postAlive.reason === 'recovering')) {
        bot.clearControlStates?.();
        return {
          outcome: 'interrupted',
          reason:
            report.reason === 'recovering' || postAlive.reason === 'recovering'
              ? 'recovering'
              : (report.reason ?? (postAlive.ok ? '被中断' : (postAlive.reason ?? '被中断'))),
          output: null,
        };
      }
      if (report.outcome === 'invalidated' || !postAlive.ok) {
        bot.clearControlStates?.();
        return {
          outcome: 'invalidated',
          reason: report.reason ?? (postAlive.ok ? '寻路途中被急停' : (postAlive.reason ?? '寻路途中被急停')),
          output: { reached: isTierSatisfiedAt(endPos, activeTier), position: endPos },
        };
      }

      let settledPos = endPos;
      const effectivePlanStatus = report.finalPlanStatus ?? plan.status;
      if (report.outcome === 'success') {
        const tierRawTol = goal.kind === 'near' ? goal.tolerance : activeTier.checkTolerance;
        if (
          effectivePlanStatus === 'success' &&
          !isTierSatisfiedAt(settledPos, activeTier) &&
          tierRawTol < GRID_CENTER_HALF_DIAG * 2 &&
          Math.abs(settledPos.y - activeGoalTy) <= activeTier.checkVertTol &&
          horizontalDistance(settledPos, { x: activeGoalTx, z: activeGoalTz }) <= 0.85 &&
          hasClearWalkSight(bot, settledPos, { x: activeGoalTx, y: activeGoalTy, z: activeGoalTz }) &&
          isPositionDryLand(bot, settledPos) &&
          isPositionDryLand(bot, { x: activeGoalTx, y: activeGoalTy, z: activeGoalTz })
        ) {
          const effectiveTol = Math.max(0.02, tierRawTol);
          const maxSteps = effectiveTol < 0.45 ? 8 : 4;
          for (let step = 0; step < maxSteps; step += 1) {
            const curDist = horizontalDistance(settledPos, { x: activeGoalTx, z: activeGoalTz });
            if (curDist <= effectiveTol || curDist > 0.85) break;
            const nudgeBudget = Math.max(
              0,
              Math.min(ctx.remainingMs, deadlineMs - (Date.now() - started)),
            );
            if (nudgeBudget <= 0 || !ctx.checkAlive().ok || ctx.signal?.aborted) break;
            const stepMs = Math.min(
              55,
              Math.max(20, Math.round((curDist / 5.5) * 1000)),
              nudgeBudget,
            );
            await nudgeTowardTarget(
              bot,
              settledPos,
              { x: activeGoalTx, y: activeGoalTy, z: activeGoalTz },
              ctx.checkAlive,
              stepMs,
              ctx.signal,
            );
            const nextPos = positionOf(bot);
            if (nextPos === null) break;
            settledPos = nextPos;
            if (!isPositionDryLand(bot, settledPos)) break;
          }
          const postSettledAlive = ctx.checkAlive();
          if (
            ctx.signal?.aborted ||
            (!postSettledAlive.ok && postSettledAlive.reason === 'recovering')
          ) {
            bot.clearControlStates?.();
            return {
              outcome: 'interrupted',
              reason:
                postSettledAlive.reason === 'recovering'
                  ? 'recovering'
                  : (postSettledAlive.ok ? '被中断' : (postSettledAlive.reason ?? '被中断')),
              output: null,
            };
          }
          if (!postSettledAlive.ok) {
            bot.clearControlStates?.();
            return {
              outcome: 'invalidated',
              reason: postSettledAlive.reason ?? '寻路途中被急停',
              output: { reached: isTierSatisfiedAt(settledPos, activeTier), position: settledPos },
            };
          }
        }

        if (isTierSatisfiedAt(settledPos, activeTier)) {
          preserveLadderOnExit = true;
          clearControlsPreservingLadderHold(mcBot);
          return buildSuccessOutput(settledPos, activeTier);
        }

        const distNow = horizontalDistance(settledPos, { x: tx, z: tz });
        const dyNow = Math.abs(settledPos.y - ty);
        const sightNow = !requireLineOfSight || hasClearWalkSight(bot, settledPos, { x: tx, y: ty, z: tz });
        if (requireDryLand && distNow <= activeTier.checkTolerance && dyNow <= activeTier.checkVertTol && sightNow && !isPositionDryLand(bot, settledPos)) {
          if (tryAdvanceTier(settledPos)) {
            continue;
          }
          preserveLadderOnExit = true;
          clearControlsPreservingLadderHold(mcBot);
          return {
            outcome: 'failure',
            reason: 'target_not_dry_land',
            output: {
              reached: false,
              dryLandRequired: true,
              moved: Number(horizontalDistance(start, settledPos).toFixed(2)),
              remaining: Number(distNow.toFixed(2)),
              cerebellum: true,
            },
          };
        }

        const stepMoved = horizontalDistance(lastAttemptPos, settledPos);
        const endDist3 = Math.hypot(settledPos.x - tx, settledPos.y - ty, settledPos.z - tz);
        const endCellKey = `${Math.floor(settledPos.x)},${Math.floor(settledPos.y)},${Math.floor(settledPos.z)}`;
        const madeReal3dProgress = endDist3 <= bestDist3 - 0.6;
        if (madeReal3dProgress) {
          bestDist3 = endDist3;
          stalledPartialCount = 0;
        } else {
          stalledPartialCount += 1;
        }
        const revisitedDeadEnd = visitedPartialCells.has(endCellKey);
        visitedPartialCells.add(endCellKey);
        partialAttempts += 1;
        if (
          (effectivePlanStatus === 'partial' || effectivePlanStatus === 'timeout') &&
          partialAttempts < 6 &&
          stepMoved >= 0.25 &&
          stalledPartialCount < 2 &&
          !revisitedDeadEnd
        ) {
          lastAttemptPos = settledPos;
          continue;
        }
        if (tryAdvanceTier(settledPos)) {
          continue;
        }
        preserveLadderOnExit = true;
        clearControlsPreservingLadderHold(mcBot);
        if (effectivePlanStatus === 'timeout') {
          const moved = horizontalDistance(start, settledPos);
          return {
            outcome: 'failure',
            reason: 'path_timeout',
            output: {
              reached: false,
              pathTimeout: true,
              moved: Number(moved.toFixed(2)),
              remaining: Number(distNow.toFixed(2)),
              cerebellum: true,
            },
          };
        }
        return failNoPath(settledPos, plan.failureReason);
      }

      if (report.outcome === 'timeout') {
        preserveLadderOnExit = true;
        clearControlsPreservingLadderHold(mcBot);
        const moved = horizontalDistance(start, endPos);
        const rem = horizontalDistance(endPos, { x: tx, z: tz });
        return {
          outcome: 'failure',
          reason: 'path_timeout',
          output: {
            reached: false,
            pathTimeout: true,
            moved: Number(moved.toFixed(2)),
            remaining: Number(rem.toFixed(2)),
            cerebellum: true,
          },
        };
      }

      const blockedReason = report.reason ?? 'no_path';
      if (
        blockedReason !== 'out_of_autonomy_radius' &&
        tryAdvanceTier(endPos)
      ) {
        continue;
      }

      preserveLadderOnExit = true;
      clearControlsPreservingLadderHold(mcBot);
      const moved = horizontalDistance(start, endPos);
      const rem = horizontalDistance(endPos, { x: tx, z: tz });
      const isTimeoutReason =
        blockedReason === 'path_timeout' ||
        blockedReason === 'timeout' ||
        blockedReason === 'step_timeout';
      return {
        outcome: 'failure',
        reason: blockedReason,
        output: {
          reached: false,
          ...(isTimeoutReason ? { pathTimeout: true } : { noPath: true }),
          moved: Number(moved.toFixed(2)),
          remaining: Number(rem.toFixed(2)),
          ...(report.blockedAt !== undefined
            ? {
                blockedAt: {
                  x: report.blockedAt.x,
                  y: report.blockedAt.y,
                  z: report.blockedAt.z,
                },
              }
            : {}),
          cerebellum: true,
        },
      };
    }
  } finally {
    if (preserveLadderOnExit && !ctx.signal?.aborted && ctx.checkAlive().ok) {
      clearControlsPreservingLadderHold(mcBot);
    } else {
      bot.clearControlStates?.();
    }
  }
}

async function navigateByPathfinder(
  bot: MovableBot,
  args: {
    readonly tx: number;
    readonly ty: number;
    readonly tz: number;
    readonly tolerance: number;
    readonly verticalTolerance: number;
    readonly requireLineOfSight: boolean;
    readonly requireDryLand: boolean;
    readonly deadlineMs: number;
    readonly started: number;
    readonly start: { x: number; y: number; z: number };
    readonly ctx: MoveContext;
  },
): Promise<MoveResult> {
  const {
    tx,
    ty,
    tz,
    tolerance,
    verticalTolerance,
    requireLineOfSight,
    requireDryLand,
    deadlineMs,
    started,
    start,
    ctx,
  } = args;
  const pf = bot.pathfinder;
  if (pf?.goto === undefined) {
    return { outcome: 'failure', reason: 'pathfinder 不可用', output: null };
  }

  const goal = makeNearGoal(tx, ty, tz, tolerance, verticalTolerance, {
    requireLineOfSight,
    bot,
  });

  let stopped = false;
  const stopPath = (): void => {
    if (stopped) return;
    stopped = true;
    // 先 setGoal(null) 立即停步 -> stop() -> 再 setGoal(null) 复位内部 stopPathing 锁存位
    try {
      pf.setGoal?.(null);
    } catch {
      /* 已停 */
    }
    try {
      pf.stop?.();
    } catch {
      /* 已停 */
    }
    try {
      pf.setGoal?.(null);
    } catch {
      /* 已停 */
    }
    try {
      bot.clearControlStates?.();
    } catch {
      /* 已停 */
    }
  };

  let timerHandle: ReturnType<typeof setTimeout> | null = null;
  let gaveUp = false;
  const restoreLimits = applyBoundedPathfinderLimits(
    pf,
    horizontalDistance(start, { x: tx, z: tz }),
    deadlineMs,
  );

  try {
    const timer = new Promise<'timeout'>((resolve) => {
      timerHandle = setTimeout(() => {
        gaveUp = true;
        resolve('timeout');
      }, deadlineMs);
      (timerHandle as { unref?: () => void }).unref?.();
    });

    const walk = Promise.resolve(pf.goto(goal)).then(
      () => 'done' as const,
      (err: unknown) => ({ kind: 'error' as const, err }),
    );

    const poll = (async (): Promise<'halted'> => {
      while (!gaveUp && !stopped) {
        if (ctx.signal?.aborted) return 'halted';
        await sleep(80, ctx.signal);
        if (gaveUp || stopped || ctx.signal?.aborted) return 'halted';
        const c = ctx.checkAlive();
        if (!c.ok) return 'halted';
      }
      return 'halted';
    })();

    const winner = await Promise.race([walk, timer, poll]);

    if (winner === 'halted' || winner === 'timeout') {
      stopPath();
    }

    if (winner === 'done') {
      stopPath();
      let curPos = positionOf(bot);
      if (
        curPos !== null &&
        tolerance < GRID_CENTER_HALF_DIAG * 2 &&
        Math.abs(curPos.y - ty) <= verticalTolerance &&
        (!requireLineOfSight || hasClearWalkSight(bot, curPos, { x: tx, y: ty, z: tz }))
      ) {
        const effectiveTol = Math.max(0.1, tolerance);
        const maxSteps = effectiveTol < 0.45 ? 6 : 4;
        for (let step = 0; step < maxSteps; step += 1) {
          const curDist = horizontalDistance(curPos, { x: tx, z: tz });
          if (curDist <= effectiveTol || curDist > 2.2) break;
          const nudgeBudget = Math.max(0, deadlineMs - (Date.now() - started));
          if (nudgeBudget <= 0 || !ctx.checkAlive().ok || ctx.signal?.aborted) break;
          const stepMs = Math.min(
            100,
            Math.max(25, Math.round((curDist / 4.3) * 1000)),
            nudgeBudget,
          );
          await nudgeTowardTarget(
            bot,
            curPos,
            { x: tx, y: ty, z: tz },
            ctx.checkAlive,
            stepMs,
            ctx.signal,
          );
          const nextPos = positionOf(bot);
          if (nextPos === null) break;
          curPos = nextPos;
        }
      }
    }

    const now = positionOf(bot);
    if (now === null) {
      stopPath();
      return { outcome: 'failure', reason: '位置丢失', output: null };
    }

    const dist = horizontalDistance(now, { x: tx, z: tz });
    const dy = Math.abs(now.y - ty);
    const sightOk = !requireLineOfSight || hasClearWalkSight(bot, now, { x: tx, y: ty, z: tz });
    const dryOk = !requireDryLand || isPositionDryLand(bot, now);

    const postNudgeAlive = ctx.checkAlive();
    if (winner === 'halted' || ctx.signal?.aborted || !postNudgeAlive.ok) {
      stopPath();
      if (!postNudgeAlive.ok && postNudgeAlive.reason === 'recovering') {
        return { outcome: 'interrupted', reason: 'recovering', output: null };
      }
      if (ctx.signal?.aborted) {
        return {
          outcome: 'interrupted',
          reason: postNudgeAlive.ok ? '被中断' : (postNudgeAlive.reason ?? '被中断'),
          output: null,
        };
      }
      return {
        outcome: 'invalidated',
        reason: postNudgeAlive.ok ? '寻路途中被急停' : postNudgeAlive.reason ?? '寻路途中被急停',
        output: { reached: dist <= tolerance && dy <= verticalTolerance && sightOk && dryOk, position: now },
      };
    }

    if (dist <= tolerance && dy <= verticalTolerance && sightOk && dryOk) {
      stopPath();
      return {
        outcome: 'success',
        output: {
          reached: true,
          finalDistance: Number(dist.toFixed(2)),
          verticalDelta: Number(dy.toFixed(2)),
          position: now,
          pathfinder: true,
        },
      };
    }

    if (requireDryLand && !dryOk && dist <= tolerance && dy <= verticalTolerance && sightOk) {
      stopPath();
      const movedDry = horizontalDistance(start, now);
      return {
        outcome: 'failure',
        reason: 'target_not_dry_land',
        output: {
          reached: false,
          dryLandRequired: true,
          moved: Number(movedDry.toFixed(2)),
          remaining: Number(dist.toFixed(2)),
          pathfinder: true,
        },
      };
    }

    if (winner === 'timeout') {
      stopPath();
      const moved = horizontalDistance(start, now);
      return {
        outcome: 'failure',
        reason: `超时未到达：已走 ${moved.toFixed(1)} 格，还差 ${dist.toFixed(1)} 格`,
        output: {
          reached: false,
          pathTimeout: true,
          moved: Number(moved.toFixed(2)),
          remaining: Number(dist.toFixed(2)),
          pathfinder: true,
        },
      };
    }

    stopPath();
    const moved = horizontalDistance(start, now);
    const errName =
      typeof winner === 'object' && winner !== null && 'err' in winner && winner.err instanceof Error
        ? winner.err.name
        : '';
    const errMsg =
      typeof winner === 'object' && winner !== null && 'err' in winner
        ? winner.err instanceof Error
          ? winner.err.message
          : String(winner.err)
        : '';
    if (errMsg === 'recovering') {
      return { outcome: 'interrupted', reason: 'recovering', output: null };
    }
    const why = errMsg !== '' ? `：${errMsg}` : '';
    const isPathTimeout = errName === 'Timeout';
    const isNoPath =
      !isPathTimeout &&
      (winner === 'done' || errName === 'NoPath' || /no\s*path/i.test(errMsg));
    const detail = `寻路结束但未到达（已走 ${moved.toFixed(1)} 格，还差 ${dist.toFixed(1)} 格）${why}`;
    return {
      outcome: 'failure',
      reason: isPathTimeout ? 'path_timeout' : isNoPath ? 'no_path' : detail,
      output: {
        reached: false,
        ...(isPathTimeout ? { pathTimeout: true } : isNoPath ? { noPath: true } : {}),
        moved: Number(moved.toFixed(2)),
        remaining: Number(dist.toFixed(2)),
        detail,
        pathfinder: true,
      },
    };
  } finally {
    gaveUp = true;
    if (timerHandle !== null) {
      clearTimeout(timerHandle);
      timerHandle = null;
    }
    restoreLimits();
    stopPath();
  }
}

/**
 * `navigate-to`：走到指定坐标附近。
 *
 * 具备 `bot.pathfinder.goto` 时走真实寻路；否则回退为逐拍直线控制。
 */
export function navigateTo(bot: MovableBot) {
  return async (args: Json, ctx: MoveContext): Promise<MoveResult> => {
    const alive = ctx.checkAlive();
    if (!alive.ok) {
      return { outcome: 'invalidated', reason: alive.reason ?? '不可执行', output: null };
    }

    const a =
      args !== null && typeof args === 'object' && !Array.isArray(args)
        ? (args as Record<string, Json>)
        : {};
    const target = a['position'];

    if (target === undefined || target === null || typeof target !== 'object' || Array.isArray(target)) {
      return { outcome: 'failure', reason: 'navigate-to 需要 position', output: null };
    }

    const t = target as Record<string, Json>;
    const tx = Number(t['x']);
    const ty = Number(t['y']);
    const tz = Number(t['z']);

    if (!Number.isFinite(tx) || !Number.isFinite(ty) || !Number.isFinite(tz)) {
      return { outcome: 'failure', reason: '目标坐标不合法', output: null };
    }

    const start = positionOf(bot);
    if (start === null) {
      return { outcome: 'failure', reason: '本体位置未知', output: null };
    }

    const tolerance = Number(a['tolerance'] ?? 1.5);
    const verticalTolerance = Number(a['verticalTolerance'] ?? 2);
    const requireLineOfSight = a['requireLineOfSight'] === true;
    const requireDryLand = a['requireDryLand'] === true;
    const precisionFirst = a['precisionFirst'] === true;
    const deadlineMs = Math.min(Number(a['timeoutMs'] ?? 10_000), ctx.remainingMs);
    const started = Date.now();

    if (typeof bot.setControlState !== 'function') {
      return { outcome: 'failure', reason: 'bot 不支持 setControlState', output: null };
    }

    const cerebellumBackend = resolveCerebellumBackend(bot, ctx);
    if (cerebellumBackend !== null) {
      return await navigateByCerebellum(bot, cerebellumBackend, {
        tx,
        ty,
        tz,
        tolerance,
        verticalTolerance,
        requireLineOfSight,
        requireDryLand,
        precisionFirst,
        deadlineMs,
        started,
        start,
        ctx,
      });
    }

    if (typeof bot.pathfinder?.goto === 'function') {
      return await navigateByPathfinder(bot, {
        tx,
        ty,
        tz,
        tolerance,
        verticalTolerance,
        requireLineOfSight,
        requireDryLand,
        deadlineMs,
        started,
        start,
        ctx,
      });
    }

    try {
      while (true) {
        const check = ctx.checkAlive();
        if (ctx.signal?.aborted || !check.ok) {
          bot.clearControlStates?.();
          return {
            outcome: ctx.signal?.aborted ? 'interrupted' : 'invalidated',
            reason: check.ok ? '被中断' : (check.reason ?? '急停'),
            output: null,
          };
        }

        const now = positionOf(bot);
        if (now === null) {
          bot.clearControlStates?.();
          return { outcome: 'failure', reason: '位置丢失', output: null };
        }

        const dist = horizontalDistance(now, { x: tx, z: tz });
        const dy = Math.abs(now.y - ty);
        const sightOk = !requireLineOfSight || hasClearWalkSight(bot, now, { x: tx, y: ty, z: tz });
        const dryOk = !requireDryLand || isPositionDryLand(bot, now);

        if (dist <= tolerance && dy <= verticalTolerance && sightOk && dryOk) {
          bot.clearControlStates?.();
          return {
            outcome: 'success',
            output: {
              reached: true,
              finalDistance: Number(dist.toFixed(2)),
              verticalDelta: Number(dy.toFixed(2)),
              position: now,
            },
          };
        }

        if (requireDryLand && !dryOk && dist <= tolerance && dy <= verticalTolerance && sightOk) {
          bot.clearControlStates?.();
          const movedDry = horizontalDistance(start, now);
          return {
            outcome: 'failure',
            reason: 'target_not_dry_land',
            output: {
              reached: false,
              dryLandRequired: true,
              moved: Number(movedDry.toFixed(2)),
              remaining: Number(dist.toFixed(2)),
            },
          };
        }

        const budgetLeft = Math.min(ctx.remainingMs, deadlineMs - (Date.now() - started));
        if (budgetLeft < 50) {
          break;
        }

        const dx = tx - now.x;
        const dz = tz - now.z;
        const yaw = Math.atan2(-dx, -dz);

        if (typeof bot.look === 'function') {
          await bot.look(yaw, 0, true).catch(() => {});
        }

        const postLookAlive = ctx.checkAlive();
        if (ctx.signal?.aborted || !postLookAlive.ok) {
          bot.clearControlStates?.();
          return {
            outcome:
              ctx.signal?.aborted || postLookAlive.reason === 'recovering'
                ? 'interrupted'
                : 'invalidated',
            reason: postLookAlive.ok ? '被中断' : (postLookAlive.reason ?? '急停'),
            output: null,
          };
        }

        const postLookPos = positionOf(bot);
        if (postLookPos !== null) {
          const postDist = horizontalDistance(postLookPos, { x: tx, z: tz });
          const postDy = Math.abs(postLookPos.y - ty);
          const postSightOk =
            !requireLineOfSight || hasClearWalkSight(bot, postLookPos, { x: tx, y: ty, z: tz });
          const postDryOk = !requireDryLand || isPositionDryLand(bot, postLookPos);
          if (postDist <= tolerance && postDy <= verticalTolerance && postSightOk && postDryOk) {
            bot.clearControlStates?.();
            return {
              outcome: 'success',
              output: {
                reached: true,
                finalDistance: Number(postDist.toFixed(2)),
                verticalDelta: Number(postDy.toFixed(2)),
                position: postLookPos,
              },
            };
          }
        }

        const postLookBudget = Math.min(ctx.remainingMs, deadlineMs - (Date.now() - started));
        if (ctx.signal?.aborted) {
          bot.clearControlStates?.();
          return {
            outcome: 'interrupted',
            reason: '被中断',
            output: null,
          };
        }
        if (postLookBudget < 50) {
          break;
        }
        bot.setControlState('forward', true);
        await sleep(Math.min(100, postLookBudget), ctx.signal);
      }
      const endPos = positionOf(bot) ?? start;
      const moved = horizontalDistance(start, endPos);
      const rem = horizontalDistance(endPos, { x: tx, z: tz });
      bot.clearControlStates?.();
      return {
        outcome: 'failure',
        reason: `超时未到达：已走 ${moved.toFixed(1)} 格，还差 ${rem.toFixed(1)} 格`,
        output: {
          reached: false,
          pathTimeout: true,
          moved: Number(moved.toFixed(2)),
          remaining: Number(rem.toFixed(2)),
        },
      };
    } finally {
      bot.clearControlStates?.();
    }
  };
}

async function followEntityByCerebellum(
  bot: MovableBot,
  resolveEntity: (handleOrName: string) => { position: { x: number; y: number; z: number } } | null,
  backend: CerebellumMovementBackend,
  args: {
    readonly targetRef: string;
    readonly distance: number;
    readonly continuous: boolean;
    readonly verticalTolerance: number;
    readonly requireLineOfSight: boolean;
    readonly requireDryLand: boolean;
    readonly durationMs: number;
    readonly budgetMs: number;
    readonly deadlineMs: number;
    readonly started: number;
    readonly start: { x: number; y: number; z: number } | null;
    readonly ctx: MoveContext;
  },
): Promise<MoveResult> {
  const {
    targetRef,
    distance,
    continuous,
    verticalTolerance,
    requireLineOfSight,
    requireDryLand,
    durationMs,
    budgetMs,
    deadlineMs,
    started,
    start,
    ctx,
  } = args;

  const mcBot = adaptMovableToMcBot(bot);
  const planner = backend.createPlanner();
  const executor = backend.createExecutor();
  const deadlineAt = started + deadlineMs;
  const actions =
    ctx.executorActions ??
    backend.createActions?.(bot, ctx) ??
    buildDefaultExecutorActions(bot, mcBot, ctx, deadlineAt);

  const basePlannerOpts: PlannerOptions = {
    ...(backend.defaultPlannerOptions ?? {}),
    ...(ctx.plannerOptions ?? {}),
    ...(backend.blacklist !== undefined && ctx.plannerOptions?.blacklist === undefined
      ? { blacklist: backend.blacklist }
      : {}),
  };

  const buildGoal = (pos: { x: number; y: number; z: number }): PathGoal => ({
    kind: 'near',
    x: pos.x,
    y: pos.y,
    z: pos.z,
    tolerance: distance,
    verticalTolerance,
    ...(requireDryLand ? { requireDryLand: true } : {}),
    ...(requireLineOfSight ? { requireLineOfSight: true } : {}),
  });

  const isTargetInRange = (
    self: { x: number; y: number; z: number },
    targetPos: { x: number; y: number; z: number },
  ): boolean => {
    const dist = horizontalDistance(self, targetPos);
    const dy = Math.abs(self.y - targetPos.y);
    if (dist > distance || dy > verticalTolerance) return false;
    if (requireLineOfSight && !hasClearWalkSight(bot, self, targetPos)) return false;
    if (requireDryLand && !isPositionDryLand(bot, self)) return false;
    return true;
  };

  const vertShiftThreshold = Math.max(1.6, verticalTolerance);
  let iterations = 0;
  let partialAttempts = 0;
  let lastAttemptPos: { x: number; y: number; z: number } | null = start;
  const navBlockedEdges = new Set<string>();
  const navEdgeTimeouts = new Map<string, number>();

  try {
    while (true) {
      const check = ctx.checkAlive();
      if (ctx.signal?.aborted || !check.ok) {
        bot.clearControlStates?.();
        if (!check.ok && check.reason === 'recovering') {
          return { outcome: 'interrupted', reason: 'recovering', output: null };
        }
        return {
          outcome: 'interrupted',
          reason: check.ok ? '被中断' : (check.reason ?? '急停'),
          output: null,
        };
      }

      const target = resolveEntity(targetRef);
      if (target === null) {
        bot.clearControlStates?.();
        return {
          outcome: 'invalidated',
          reason: `目标不存在：${targetRef}`,
          output: null,
        };
      }

      const self = positionOf(bot);
      if (self === null) {
        bot.clearControlStates?.();
        return { outcome: 'failure', reason: '本体位置未知', output: null };
      }

      const dist = horizontalDistance(self, target.position);
      const verticalDelta = Math.abs(self.y - target.position.y);
      const sightOk = !requireLineOfSight || hasClearWalkSight(bot, self, target.position);
      const dryOk = !requireDryLand || isPositionDryLand(bot, self);
      const inRange = dist <= distance && verticalDelta <= verticalTolerance && sightOk && dryOk;
      const elapsedMs = Date.now() - started;

      if (elapsedMs >= deadlineMs) {
        bot.clearControlStates?.();
        const hitDuration = durationMs <= budgetMs;
        const hitBudget = !hitDuration;

        if (continuous && !hitBudget) {
          return {
            outcome: 'success',
            output: {
              completionReason: 'duration-completed',
              elapsedMs,
              inRange,
              finalDistance: Number(dist.toFixed(2)),
              verticalDelta: Number(verticalDelta.toFixed(2)),
              iterations,
              cerebellum: true,
            },
          };
        }
        if (continuous && hitBudget) {
          return {
            outcome: 'timeout',
            reason: `执行预算先耗尽：约定 ${durationMs}ms，只剩 ${budgetMs}ms`,
            output: {
              completionReason: 'budget-exhausted',
              durationMs,
              budgetMs,
              elapsedMs,
              inRange,
              finalDistance: Number(dist.toFixed(2)),
              verticalDelta: Number(verticalDelta.toFixed(2)),
              iterations,
              cerebellum: true,
            },
          };
        }

        const moved = start === null ? 0 : horizontalDistance(start, self);
        return {
          outcome: 'failure',
          reason: `跟随超时：相距 ${dist.toFixed(1)} 格，已走 ${moved.toFixed(1)} 格`,
          output: {
            inRange: false,
            pathTimeout: true,
            distance: Number(dist.toFixed(2)),
            moved: Number(moved.toFixed(2)),
            cerebellum: true,
          },
        };
      }

      if (ctx.isRecovering?.() === true) {
        bot.clearControlStates?.();
        await sleep(Math.max(0, Math.min(100, deadlineMs - elapsedMs)), ctx.signal);
        iterations += 1;
        continue;
      }

      if (inRange) {
        bot.clearControlStates?.();
        if (!continuous) {
          return {
            outcome: 'success',
            output: {
              inRange: true,
              distance: Number(dist.toFixed(2)),
              iterations,
              cerebellum: true,
            },
          };
        }
        await sleep(Math.max(0, Math.min(150, deadlineMs - (Date.now() - started))), ctx.signal);
        iterations += 1;
        continue;
      }

      const remBudget = Math.min(ctx.remainingMs, deadlineMs - (Date.now() - started));
      if (remBudget < 50) {
        await sleep(Math.max(0, remBudget), ctx.signal);
        iterations += 1;
        continue;
      }

      const goalPos = {
        x: target.position.x,
        y: target.position.y,
        z: target.position.z,
      };
      const goal = buildGoal(goalPos);
      const planTimeoutMs = Math.min(1200, Math.max(120, Math.floor(remBudget * 0.35)));
      const plan: MovePlan = planner.plan(mcBot, self, goal, {
        ...basePlannerOpts,
        ...(navBlockedEdges.size > 0 ? { blockedEdges: navBlockedEdges } : {}),
        timeoutMs: basePlannerOpts.timeoutMs ?? planTimeoutMs,
      });

      const dryMissingAtGoal =
        requireDryLand &&
        !hasAnyDryLandInGoal(bot, goalPos.x, goalPos.y, goalPos.z, distance, verticalTolerance);

      if (plan.status === 'no_path' || plan.moves.length === 0) {
        bot.clearControlStates?.();
        if (continuous) {
          await sleep(Math.max(0, Math.min(150, deadlineMs - (Date.now() - started))), ctx.signal);
          iterations += 1;
          continue;
        }
        const moved = start === null ? 0 : horizontalDistance(start, self);
        if (plan.status === 'timeout') {
          return {
            outcome: 'failure',
            reason: 'path_timeout',
            output: {
              inRange: false,
              pathTimeout: true,
              distance: Number(dist.toFixed(2)),
              moved: Number(moved.toFixed(2)),
              cerebellum: true,
            },
          };
        }
        if (dryMissingAtGoal || (requireDryLand && !dryOk && dist <= distance && verticalDelta <= verticalTolerance && sightOk)) {
          return {
            outcome: 'failure',
            reason: 'target_not_dry_land',
            output: {
              inRange: false,
              noPath: true,
              dryLandRequired: true,
              distance: Number(dist.toFixed(2)),
              moved: Number(moved.toFixed(2)),
              cerebellum: true,
            },
          };
        }
        return {
          outcome: 'failure',
          reason: plan.failureReason ?? 'no_path',
          output: {
            inRange: false,
            noPath: true,
            distance: Number(dist.toFixed(2)),
            moved: Number(moved.toFixed(2)),
            cerebellum: true,
          },
        };
      }

      const execBudget = Math.min(ctx.remainingMs, deadlineMs - (Date.now() - started));
      if (execBudget < 50) {
        await sleep(Math.max(0, execBudget), ctx.signal);
        iterations += 1;
        continue;
      }

      const segmentAbort = new AbortController();
      const abortState: {
        reason:
          | 'none'
          | 'external_abort'
          | 'invalidated'
          | 'recovering'
          | 'target_lost'
          | 'target_shifted'
          | 'reached_early';
      } = { reason: 'none' };
      const onExternalAbort = (): void => {
        if (abortState.reason === 'none') {
          abortState.reason = 'external_abort';
        }
        segmentAbort.abort();
      };
      if (ctx.signal !== undefined) {
        if (ctx.signal.aborted) {
          onExternalAbort();
        } else {
          ctx.signal.addEventListener('abort', onExternalAbort, { once: true });
        }
      }

      let activeGoalPos = { ...goalPos };
      let lastTargetShiftPlanAtMs = Date.now();
      const hasTargetShifted = (
        curSelf: { readonly x: number; readonly y: number; readonly z: number },
        curTargetPos: { readonly x: number; readonly y: number; readonly z: number },
      ): boolean => {
        const distToTarget = horizontalDistance(curSelf, curTargetPos);
        const effectiveHorizShift = Math.max(2.5, distance * 0.75, Math.min(8.0, distToTarget * 0.35));
        const movedH = horizontalDistance(curTargetPos, activeGoalPos);
        const movedV = Math.abs(curTargetPos.y - activeGoalPos.y);
        const sinceLastMs = Date.now() - lastTargetShiftPlanAtMs;
        if (sinceLastMs < 650 && movedH < Math.max(6.0, effectiveHorizShift * 1.6)) {
          return false;
        }
        return movedH >= effectiveHorizShift || movedV >= vertShiftThreshold;
      };

      const watchHandle = setInterval(() => {
        if (segmentAbort.signal.aborted) return;
        const aliveNow = ctx.checkAlive();
        if (!aliveNow.ok) {
          abortState.reason = aliveNow.reason === 'recovering' ? 'recovering' : 'invalidated';
          segmentAbort.abort();
          return;
        }
        if (ctx.isRecovering?.() === true) {
          abortState.reason = 'recovering';
          segmentAbort.abort();
          return;
        }
        const curTarget = resolveEntity(targetRef);
        if (curTarget === null) {
          abortState.reason = 'target_lost';
          segmentAbort.abort();
          return;
        }
        const curSelf = positionOf(bot);
        if (!continuous && curSelf !== null && isTargetInRange(curSelf, curTarget.position)) {
          abortState.reason = 'reached_early';
          segmentAbort.abort();
        }
      }, 80);
      (watchHandle as { unref?: () => void }).unref?.();

      let report: ExecutionReport;
      try {
        report = await executor.execute(mcBot, plan, goal, actions, {
          timeoutMs: execBudget,
          maxReplans: 2,
          signal: segmentAbort.signal,
          checkTargetShiftReplan: (curPos) => {
            if (segmentAbort.signal.aborted || ctx.signal?.aborted) return null;
            const c = ctx.checkAlive();
            if (!c.ok || ctx.isRecovering?.() === true) return null;
            const curTarget = resolveEntity(targetRef);
            if (curTarget === null) return null;
            if (!hasTargetShifted(curPos, curTarget.position)) return null;
            const left = Math.min(ctx.remainingMs, deadlineMs - (Date.now() - started));
            if (left < 120) return null;
            lastTargetShiftPlanAtMs = Date.now();
            const nextGoal = buildGoal({
              x: curTarget.position.x,
              y: curTarget.position.y,
              z: curTarget.position.z,
            });
            const nextPlan = planner.plan(mcBot, curPos, nextGoal, {
              ...basePlannerOpts,
              ...(navBlockedEdges.size > 0 ? { blockedEdges: navBlockedEdges } : {}),
              timeoutMs: Math.min(250, Math.max(100, Math.floor(left * 0.25))),
            });
            if (nextPlan.moves.length > 0 || nextPlan.status === 'success') {
              activeGoalPos = { ...curTarget.position };
              return { plan: nextPlan, goal: nextGoal };
            }
            return null;
          },
          replan: (replanPos, replanCtx) => {
            if (replanCtx?.reason === 'step_timeout' && replanCtx.failedStep !== undefined) {
              const edgeKey = formatDirectedMoveEdgeKey(replanCtx.failedStep.from, replanCtx.failedStep.to);
              const hits = (navEdgeTimeouts.get(edgeKey) ?? 0) + 1;
              navEdgeTimeouts.set(edgeKey, hits);
              if (hits >= 2) {
                navBlockedEdges.add(edgeKey);
              }
            }
            if (segmentAbort.signal.aborted || ctx.signal?.aborted) return null;
            const c = ctx.checkAlive();
            if (!c.ok || ctx.isRecovering?.() === true) return null;
            const curTarget = resolveEntity(targetRef);
            if (curTarget === null) return null;
            const left = Math.min(ctx.remainingMs, deadlineMs - (Date.now() - started));
            if (left < 100) return null;
            const curGoal = buildGoal({
              x: curTarget.position.x,
              y: curTarget.position.y,
              z: curTarget.position.z,
            });
            const nextPlan = planner.plan(mcBot, replanPos, curGoal, {
              ...basePlannerOpts,
              ...(navBlockedEdges.size > 0 ? { blockedEdges: navBlockedEdges } : {}),
              timeoutMs: Math.min(900, Math.max(120, Math.floor(left * 0.35))),
            });
            return nextPlan.moves.length > 0 || nextPlan.status === 'success' ? nextPlan : null;
          },
          ...(ctx.onProgress !== undefined
            ? {
                onStepProgress: (p) => {
                  const v = toVec3(mcBot, p);
                  ctx.onProgress!({
                    x: p.x,
                    y: p.y,
                    z: p.z,
                    floored: () => v.floored(),
                    offset: (dx: number, dy: number, dz: number) => v.offset(dx, dy, dz),
                  });
                },
              }
            : {}),
        });
      } finally {
        clearInterval(watchHandle);
        if (ctx.signal !== undefined) {
          ctx.signal.removeEventListener('abort', onExternalAbort);
        }
      }

      iterations += 1;
      const postCheck = ctx.checkAlive();
      if (ctx.signal?.aborted || abortState.reason === 'external_abort') {
        bot.clearControlStates?.();
        return {
          outcome: 'interrupted',
          reason: postCheck.ok ? '被中断' : (postCheck.reason ?? '被中断'),
          output: null,
        };
      }
      if (!postCheck.ok) {
        bot.clearControlStates?.();
        if (postCheck.reason === 'recovering') {
          return { outcome: 'interrupted', reason: 'recovering', output: null };
        }
        return {
          outcome: 'interrupted',
          reason: postCheck.reason ?? '急停',
          output: null,
        };
      }
      if (abortState.reason === 'recovering' || report.reason === 'recovering') {
        bot.clearControlStates?.();
        await sleep(Math.max(0, Math.min(100, deadlineMs - (Date.now() - started))), ctx.signal);
        continue;
      }
      if (abortState.reason === 'target_lost') {
        bot.clearControlStates?.();
        return {
          outcome: 'invalidated',
          reason: `目标不存在：${targetRef}`,
          output: null,
        };
      }
      if (report.outcome === 'invalidated' || abortState.reason === 'invalidated') {
        bot.clearControlStates?.();
        return {
          outcome: 'invalidated',
          reason: report.reason ?? '跟随途中被急停',
          output: null,
        };
      }
      if (abortState.reason === 'target_shifted' || abortState.reason === 'reached_early') {
        continue;
      }

      const afterSelf =
        positionOf(bot) ?? (report.finalPosition !== null ? { ...report.finalPosition } : self);
      const afterTarget = resolveEntity(targetRef);
      if (afterTarget === null) {
        bot.clearControlStates?.();
        return {
          outcome: 'invalidated',
          reason: `目标不存在：${targetRef}`,
          output: null,
        };
      }

      if (isTargetInRange(afterSelf, afterTarget.position)) {
        if (!continuous) {
          bot.clearControlStates?.();
          const finalDist = horizontalDistance(afterSelf, afterTarget.position);
          return {
            outcome: 'success',
            output: {
              inRange: true,
              distance: Number(finalDist.toFixed(2)),
              iterations,
              cerebellum: true,
            },
          };
        }
        continue;
      }

      const stepMoved = lastAttemptPos === null ? 0 : horizontalDistance(lastAttemptPos, afterSelf);
      const effectiveFollowPlanStatus = report.finalPlanStatus ?? plan.status;
      if (
        report.outcome === 'success' &&
        (effectiveFollowPlanStatus === 'partial' || effectiveFollowPlanStatus === 'timeout')
      ) {
        partialAttempts += 1;
        if (partialAttempts < 4 && stepMoved >= 0.25) {
          lastAttemptPos = afterSelf;
          continue;
        }
      } else if (report.outcome === 'success') {
        // 目标移动导致执行完当前段但尚未入圈，继续外层重规划
        lastAttemptPos = afterSelf;
        continue;
      }

      if (continuous) {
        bot.clearControlStates?.();
        await sleep(Math.max(0, Math.min(150, deadlineMs - (Date.now() - started))), ctx.signal);
        continue;
      }

      if (report.outcome === 'timeout') {
        bot.clearControlStates?.();
        const nowDist = horizontalDistance(afterSelf, afterTarget.position);
        const moved = start === null ? 0 : horizontalDistance(start, afterSelf);
        return {
          outcome: 'failure',
          reason: `跟随超时：相距 ${nowDist.toFixed(1)} 格，已走 ${moved.toFixed(1)} 格`,
          output: {
            inRange: false,
            pathTimeout: true,
            distance: Number(nowDist.toFixed(2)),
            moved: Number(moved.toFixed(2)),
            cerebellum: true,
          },
        };
      }

      bot.clearControlStates?.();
      const nowDist = horizontalDistance(afterSelf, afterTarget.position);
      const moved = start === null ? 0 : horizontalDistance(start, afterSelf);
      const nowSightOk =
        !requireLineOfSight || hasClearWalkSight(bot, afterSelf, afterTarget.position);
      const nowDryMissing =
        requireDryLand &&
        (!hasAnyDryLandInGoal(
          bot,
          afterTarget.position.x,
          afterTarget.position.y,
          afterTarget.position.z,
          distance,
          verticalTolerance,
        ) ||
          (nowDist <= distance &&
            Math.abs(afterSelf.y - afterTarget.position.y) <= verticalTolerance &&
            nowSightOk &&
            !isPositionDryLand(bot, afterSelf)));
      const blockedReason = nowDryMissing
        ? 'target_not_dry_land'
        : (report.reason ?? 'no_path');
      const isTimeoutReason =
        blockedReason === 'path_timeout' ||
        blockedReason === 'timeout' ||
        blockedReason === 'step_timeout';
      return {
        outcome: 'failure',
        reason: blockedReason,
        output: {
          inRange: false,
          ...(isTimeoutReason ? { pathTimeout: true } : { noPath: true }),
          ...(nowDryMissing ? { dryLandRequired: true } : {}),
          distance: Number(nowDist.toFixed(2)),
          moved: Number(moved.toFixed(2)),
          ...(report.blockedAt !== undefined
            ? {
                blockedAt: {
                  x: report.blockedAt.x,
                  y: report.blockedAt.y,
                  z: report.blockedAt.z,
                },
              }
            : {}),
          cerebellum: true,
        },
      };
    }
  } finally {
    bot.clearControlStates?.();
  }
}

/**
 * `follow-entity`：靠近或持续跟随指定实体。
 */
export function followEntity(
  bot: MovableBot,
  resolveEntity: (handleOrName: string) => { position: { x: number; y: number; z: number } } | null,
) {
  const navigate = navigateTo(bot);

  return async (args: Json, ctx: MoveContext): Promise<MoveResult> => {
    const alive = ctx.checkAlive();
    if (!alive.ok) {
      return { outcome: 'invalidated', reason: alive.reason ?? '不可执行', output: null };
    }

    const a =
      args !== null && typeof args === 'object' && !Array.isArray(args)
        ? (args as Record<string, Json>)
        : {};
    const targetRef = String(a['target'] ?? a['handle'] ?? '');
    if (targetRef === '') {
      return { outcome: 'failure', reason: 'follow-entity 需要 target', output: null };
    }

    const distance = Number(a['distance'] ?? 3);
    const continuous = a['continuous'] === true;
    const verticalTolerance = Number(a['verticalTolerance'] ?? 2);
    const requireLineOfSight = a['requireLineOfSight'] === true;
    const requireDryLand = a['requireDryLand'] === true;
    const durationMs = Number(a['timeoutMs'] ?? 20_000);
    const budgetMs = ctx.remainingMs;
    const deadlineMs = Math.min(durationMs, budgetMs);
    const started = Date.now();

    const start = positionOf(bot);
    let iterations = 0;

    const cerebellumBackend = resolveCerebellumBackend(bot, ctx);
    if (cerebellumBackend !== null) {
      return await followEntityByCerebellum(bot, resolveEntity, cerebellumBackend, {
        targetRef,
        distance,
        continuous,
        verticalTolerance,
        requireLineOfSight,
        requireDryLand,
        durationMs,
        budgetMs,
        deadlineMs,
        started,
        start,
        ctx,
      });
    }

    const pf = bot.pathfinder;
    const rawSetGoal = pf?.setGoal;
    if (pf !== undefined && typeof rawSetGoal === 'function') {
      const setGoal = rawSetGoal.bind(pf);
      const initialTarget = resolveEntity(targetRef);
      const initialHoriz =
        start !== null && initialTarget !== null
          ? horizontalDistance(start, initialTarget.position)
          : 16;
      const restoreLimits = applyBoundedPathfinderLimits(pf, initialHoriz, deadlineMs);
      let lastGoalPos: { x: number; y: number; z: number } | null = null;
      let activeGoal: DynamicNearGoal | null = null;
      let goalActive = false;
      let seenRecoveryEpoch = ctx.getRecoveryEpoch?.() ?? 0;

      let noPathPending = false;
      let noPathImmediate = false;
      let lastBlockKind: 'noPath' | 'timeout' | null = null;
      let noPathFirstSeenAt: number | null = null;
      let noPathStallStartedAt: number | null = null;
      let noPathLastPos: { x: number; y: number; z: number } | null = null;

      const clearPerGoalNoPathState = (): void => {
        noPathPending = false;
        noPathImmediate = false;
        lastBlockKind = null;
        noPathStallStartedAt = null;
        noPathLastPos = null;
      };

      const clearNoPathState = (): void => {
        clearPerGoalNoPathState();
        noPathFirstSeenAt = null;
      };

      const onPathUpdate = (raw: unknown): void => {
        if (!goalActive || ctx.isRecovering?.() === true) return;
        const r =
          raw !== null && typeof raw === 'object' && !Array.isArray(raw)
            ? (raw as { readonly status?: unknown; readonly path?: unknown })
            : null;
        if (r === null) return;
        const status = r.status;
        if (status === 'noPath' || status === 'timeout') {
          const pathLen = Array.isArray(r.path) ? r.path.length : 0;
          noPathPending = true;
          lastBlockKind = status;
          if (status === 'noPath' && pathLen === 0) {
            noPathImmediate = true;
          } else {
            noPathImmediate = false;
            const nowMs = Date.now();
            if (noPathFirstSeenAt === null) {
              noPathFirstSeenAt = nowMs;
            }
            if (noPathStallStartedAt === null) {
              noPathStallStartedAt = nowMs;
              noPathLastPos = positionOf(bot);
            }
          }
        } else if (status === 'success') {
          clearNoPathState();
        } else if (status === 'partial') {
          clearPerGoalNoPathState();
        }
      };

      const hasEventSubscription =
        typeof bot.on === 'function' && typeof bot.removeListener === 'function';
      if (hasEventSubscription) {
        bot.on?.('path_update', onPathUpdate);
      }

      const clearDynamicGoal = (): void => {
        if (!goalActive) return;
        goalActive = false;
        activeGoal = null;
        lastGoalPos = null;
        clearNoPathState();
        // 先 setGoal(null) 立即停步 -> stop() -> 再 setGoal(null) 复位内部 stopPathing 锁存位
        try {
          setGoal(null);
        } catch {
          /* 已停止 */
        }
        try {
          pf.stop?.();
        } catch {
          /* 已停止 */
        }
        try {
          setGoal(null);
        } catch {
          /* 已停止 */
        }
        try {
          bot.clearControlStates?.();
        } catch {
          /* 已停止 */
        }
      };

      const horizShiftThreshold = Math.max(1.5, distance * 0.5);
      const vertShiftThreshold = 1.0;

      try {
        while (true) {
          const check = ctx.checkAlive();
          if (ctx.signal?.aborted || !check.ok) {
            clearDynamicGoal();
            return {
              outcome: 'interrupted',
              reason: check.ok ? '被中断' : (check.reason ?? '急停'),
              output: null,
            };
          }

          const target = resolveEntity(targetRef);
          if (target === null) {
            clearDynamicGoal();
            return {
              outcome: 'invalidated',
              reason: `目标不存在：${targetRef}`,
              output: null,
            };
          }

          const self = positionOf(bot);
          if (self === null) {
            clearDynamicGoal();
            return { outcome: 'failure', reason: '本体位置未知', output: null };
          }

          const dist = horizontalDistance(self, target.position);
          const verticalDelta = Math.abs(self.y - target.position.y);
          const sightOk = !requireLineOfSight || hasClearWalkSight(bot, self, target.position);
          const dryOk = !requireDryLand || isPositionDryLand(bot, self);
          const inRange = dist <= distance && verticalDelta <= verticalTolerance && sightOk && dryOk;
          const elapsedMs = Date.now() - started;

          if (elapsedMs >= deadlineMs) {
            clearDynamicGoal();
            const hitDuration = durationMs <= budgetMs;
            const hitBudget = !hitDuration;

            if (continuous && !hitBudget) {
              return {
                outcome: 'success',
                output: {
                  completionReason: 'duration-completed',
                  elapsedMs,
                  inRange,
                  finalDistance: Number(dist.toFixed(2)),
                  verticalDelta: Number(verticalDelta.toFixed(2)),
                  iterations,
                },
              };
            }
            if (continuous && hitBudget) {
              return {
                outcome: 'timeout',
                reason: `执行预算先耗尽：约定 ${durationMs}ms，只剩 ${budgetMs}ms`,
                output: {
                  completionReason: 'budget-exhausted',
                  durationMs,
                  budgetMs,
                  elapsedMs,
                  inRange,
                  finalDistance: Number(dist.toFixed(2)),
                  verticalDelta: Number(verticalDelta.toFixed(2)),
                  iterations,
                },
              };
            }

            const moved = start === null ? 0 : horizontalDistance(start, self);
            return {
              outcome: 'failure',
              reason: `跟随超时：相距 ${dist.toFixed(1)} 格，已走 ${moved.toFixed(1)} 格`,
              output: {
                inRange: false,
                distance: Number(dist.toFixed(2)),
                moved: Number(moved.toFixed(2)),
              },
            };
          }

          // 若看门狗正在执行恢复动作，让出控制权并不下发冲突目标
          if (ctx.isRecovering?.() === true) {
            await sleep(Math.max(0, Math.min(100, deadlineMs - elapsedMs)), ctx.signal);
            iterations += 1;
            continue;
          }

          // 看门狗恢复结束后强制重挂目标，消除停步清 goal 造成的遗孤态
          const curEpoch = ctx.getRecoveryEpoch?.() ?? 0;
          if (curEpoch !== seenRecoveryEpoch) {
            seenRecoveryEpoch = curEpoch;
            goalActive = false;
            activeGoal = null;
            lastGoalPos = null;
            clearNoPathState();
          } else if (goalActive && activeGoal !== null && 'goal' in pf && pf.goal !== activeGoal) {
            goalActive = false;
            activeGoal = null;
            lastGoalPos = null;
            clearNoPathState();
          }

          if (inRange) {
            clearDynamicGoal();
            if (!continuous) {
              return {
                outcome: 'success',
                output: {
                  inRange: true,
                  distance: Number(dist.toFixed(2)),
                  iterations,
                },
              };
            }
            await sleep(Math.max(0, Math.min(150, deadlineMs - (Date.now() - started))), ctx.signal);
            iterations += 1;
            continue;
          }

          if (!continuous && noPathPending) {
            let shouldExitNoPath = noPathImmediate;
            if (!shouldExitNoPath) {
              const nowMs = Date.now();
              const walkedNoPathTooLong =
                noPathFirstSeenAt !== null && nowMs - noPathFirstSeenAt >= 1200;
              if (noPathLastPos !== null && horizontalDistance(noPathLastPos, self) >= 0.15) {
                noPathLastPos = self;
                noPathStallStartedAt = nowMs;
              }
              const stalledTooLong =
                noPathStallStartedAt !== null &&
                (nowMs - noPathStallStartedAt >= 450 || pf.isMoving?.() === false);
              if (walkedNoPathTooLong || stalledTooLong) {
                shouldExitNoPath = true;
              }
            }
            if (shouldExitNoPath) {
              const isPathTimeout = lastBlockKind === 'timeout';
              clearDynamicGoal();
              const moved = start === null ? 0 : horizontalDistance(start, self);
              return {
                outcome: 'failure',
                reason: isPathTimeout ? 'path_timeout' : 'no_path',
                output: {
                  inRange: false,
                  ...(isPathTimeout ? { pathTimeout: true } : { noPath: true }),
                  distance: Number(dist.toFixed(2)),
                  moved: Number(moved.toFixed(2)),
                  targetPosition: {
                    x: target.position.x,
                    y: target.position.y,
                    z: target.position.z,
                  },
                },
              };
            }
          }

          const targetCellChanged =
            distance < GRID_CENTER_HALF_DIAG * 2 &&
            lastGoalPos !== null &&
            (Math.floor(lastGoalPos.x) !== Math.floor(target.position.x) ||
              Math.floor(lastGoalPos.z) !== Math.floor(target.position.z));
          const targetShifted =
            lastGoalPos === null ||
            targetCellChanged ||
            horizontalDistance(lastGoalPos, target.position) >= horizShiftThreshold ||
            Math.abs(lastGoalPos.y - target.position.y) > vertShiftThreshold;

          if (!goalActive || activeGoal === null) {
            activeGoal = makeDynamicNearGoal(
              target.position.x,
              target.position.y,
              target.position.z,
              distance,
              verticalTolerance,
              { requireLineOfSight, bot },
            );
            setGoal(activeGoal, true);
            lastGoalPos = {
              x: target.position.x,
              y: target.position.y,
              z: target.position.z,
            };
            goalActive = true;
            clearNoPathState();
          } else if (targetShifted) {
            activeGoal.updateTarget(target.position.x, target.position.y, target.position.z);
            lastGoalPos = {
              x: target.position.x,
              y: target.position.y,
              z: target.position.z,
            };
            clearPerGoalNoPathState();
            // 若底层为不驱动 hasChanged() 的离线 Mock（例如仅在 setGoal 时快照坐标），兜底重调 setGoal
            if (!activeGoal.wasHasChangedPolled()) {
              setGoal(activeGoal, true);
            }
          }

          if (
            typeof bot.setControlState === 'function' &&
            distance < GRID_CENTER_HALF_DIAG * 2 &&
            activeGoal !== null &&
            activeGoal.isEnd({ x: Math.floor(self.x), y: Math.floor(self.y), z: Math.floor(self.z) }) &&
            pf.isMoving?.() === false &&
            dist <= 2.2 &&
            verticalDelta <= 1
          ) {
            const didNudge = await nudgeTowardTarget(
              bot,
              self,
              target.position,
              ctx.checkAlive,
              Math.max(0, Math.min(100, deadlineMs - (Date.now() - started))),
              ctx.signal,
            );
            if (didNudge) {
              iterations += 1;
              continue;
            }
          }

          if (!ctx.checkAlive().ok || ctx.signal?.aborted) continue;

          await sleep(Math.max(0, Math.min(150, deadlineMs - (Date.now() - started))), ctx.signal);
          iterations += 1;
        }
      } finally {
        if (hasEventSubscription) {
          try {
            bot.removeListener?.('path_update', onPathUpdate);
          } catch {
            /* 忽略 */
          }
        }
        restoreLimits();
        clearDynamicGoal();
      }
    }

    let stuckRounds = 0;
    let posAtRoundStart = positionOf(bot);

    while (true) {
      const check = ctx.checkAlive();
      if (ctx.signal?.aborted || !check.ok) {
        bot.clearControlStates?.();
        return {
          outcome: ctx.signal?.aborted ? 'interrupted' : 'invalidated',
          reason: check.ok ? '被中断' : (check.reason ?? '急停'),
          output: null,
        };
      }

      const target = resolveEntity(targetRef);
      if (target === null) {
        return {
          outcome: 'invalidated',
          reason: `目标不存在：${targetRef}`,
          output: null,
        };
      }

      const self = positionOf(bot);
      if (self === null) {
        return { outcome: 'failure', reason: '本体位置未知', output: null };
      }

      const dist = horizontalDistance(self, target.position);
      const verticalDelta = Math.abs(self.y - target.position.y);
      const sightOk = !requireLineOfSight || hasClearWalkSight(bot, self, target.position);
      const dryOk = !requireDryLand || isPositionDryLand(bot, self);
      const inRange = dist <= distance && verticalDelta <= verticalTolerance && sightOk && dryOk;
      const elapsedMs = Date.now() - started;

      if (elapsedMs >= deadlineMs) {
        bot.clearControlStates?.();
        const hitDuration = durationMs <= budgetMs;
        const hitBudget = !hitDuration;

        if (continuous && !hitBudget) {
          return {
            outcome: 'success',
            output: {
              completionReason: 'duration-completed',
              elapsedMs,
              inRange,
              finalDistance: Number(dist.toFixed(2)),
              verticalDelta: Number(verticalDelta.toFixed(2)),
              iterations,
            },
          };
        }
        if (continuous && hitBudget) {
          return {
            outcome: 'timeout',
            reason: `执行预算先耗尽：约定 ${durationMs}ms，只剩 ${budgetMs}ms`,
            output: {
              completionReason: 'budget-exhausted',
              durationMs,
              budgetMs,
              elapsedMs,
              inRange,
              finalDistance: Number(dist.toFixed(2)),
              verticalDelta: Number(verticalDelta.toFixed(2)),
              iterations,
            },
          };
        }

        const moved = start === null ? 0 : horizontalDistance(start, self);
        return {
          outcome: 'failure',
          reason: `跟随超时：相距 ${dist.toFixed(1)} 格，已走 ${moved.toFixed(1)} 格`,
          output: {
            inRange: false,
            distance: Number(dist.toFixed(2)),
            moved: Number(moved.toFixed(2)),
          },
        };
      }

      const tickCheck = ctx.checkAlive();
      if (ctx.signal?.aborted || !tickCheck.ok) {
        bot.clearControlStates?.();
        return {
          outcome: 'interrupted',
          reason: tickCheck.ok ? '被中断' : (tickCheck.reason ?? '被中断'),
          output: null,
        };
      }

      if (inRange) {
        bot.clearControlStates?.();
        if (!continuous) {
          return {
            outcome: 'success',
            output: {
              inRange: true,
              distance: Number(dist.toFixed(2)),
              iterations,
            },
          };
        }
        await sleep(Math.max(0, Math.min(200, ctx.remainingMs, deadlineMs - (Date.now() - started))), ctx.signal);
        iterations += 1;
        posAtRoundStart = self;
        continue;
      }

      const movedThisRound =
        posAtRoundStart === null ? 0 : horizontalDistance(posAtRoundStart, self);
      if (iterations > 0 && movedThisRound < 0.2) {
        stuckRounds += 1;
        bot.setControlState?.('jump', true);
        try {
          await sleep(Math.max(0, Math.min(150, deadlineMs - (Date.now() - started))), ctx.signal);
        } finally {
          bot.setControlState?.('jump', false);
        }
        const postJumpCheck = ctx.checkAlive();
        if (!postJumpCheck.ok || ctx.signal?.aborted) {
          bot.clearControlStates?.();
          return {
            outcome: 'interrupted',
            reason: postJumpCheck.ok ? '被中断' : (postJumpCheck.reason ?? '被中断'),
            output: null,
          };
        }
        if (stuckRounds >= 3) {
          bot.setControlState?.('left', true);
          try {
            await sleep(Math.max(0, Math.min(250, deadlineMs - (Date.now() - started))), ctx.signal);
          } finally {
            bot.setControlState?.('left', false);
          }
          const postStrafeCheck = ctx.checkAlive();
          if (!postStrafeCheck.ok || ctx.signal?.aborted) {
            bot.clearControlStates?.();
            return {
              outcome: 'interrupted',
              reason: postStrafeCheck.ok ? '被中断' : (postStrafeCheck.reason ?? '被中断'),
              output: null,
            };
          }
          stuckRounds = 0;
        }
      } else {
        stuckRounds = 0;
      }
      posAtRoundStart = self;

      const step = await navigate(
        {
          position: target.position,
          tolerance: distance,
          verticalTolerance,
          ...(requireLineOfSight ? { requireLineOfSight: true } : {}),
          ...(requireDryLand ? { requireDryLand: true } : {}),
          timeoutMs: 1500,
        },
        { ...ctx, remainingMs: Math.max(0, deadlineMs - (Date.now() - started)) },
      );

      iterations += 1;

      if (step.outcome === 'invalidated' || step.outcome === 'interrupted') {
        return step;
      }
      if (step.outcome === 'success') {
        continue;
      }
    }
  };
}

/** 将方位名称映射为 mineflayer yaw 弧度（面向该方位）。 */
function cardinalYaw(dir: string): number | null {
  switch (dir.toLowerCase()) {
    case 'north':
      return 0;
    case 'south':
      return Math.PI;
    case 'west':
      return Math.PI / 2;
    case 'east':
      return -Math.PI / 2;
    default:
      return null;
  }
}

/**
 * `step-back`：背离威胁后退一小段（反射自保动作）。
 *
 * 诚实校验：原地未动（< 0.1 格）或未达到要求 `distance`（容差 0.05 格）一律报 `failure`。
 */
export function stepBack(bot: MovableBot) {
  return async (args: Json, ctx: MoveContext): Promise<MoveResult> => {
    const alive = ctx.checkAlive();
    if (!alive.ok) {
      return { outcome: 'invalidated', reason: alive.reason ?? '不可执行', output: null };
    }

    const a =
      args !== null && typeof args === 'object' && !Array.isArray(args)
        ? (args as Record<string, Json>)
        : {};
    const ticks = Math.min(Number(a['ticks'] ?? 6), 20);

    const wantedDistance = a['distance'];
    const hasDistance =
      typeof wantedDistance === 'number' && Number.isFinite(wantedDistance) && wantedDistance > 0;

    if (typeof bot.setControlState !== 'function') {
      return { outcome: 'failure', reason: 'bot 不支持 setControlState', output: null };
    }

    const rawDir = a['direction'];
    let threatYaw: number | null = null;
    if (typeof rawDir === 'number' && Number.isFinite(rawDir)) {
      threatYaw = rawDir;
    } else if (typeof rawDir === 'string') {
      threatYaw = cardinalYaw(rawDir);
    } else if (rawDir !== undefined && rawDir !== null && typeof rawDir === 'object' && !Array.isArray(rawDir)) {
      const d = rawDir as Record<string, Json>;
      const dx = Number(d['x']);
      const dz = Number(d['z']);
      const self0 = positionOf(bot);
      if (Number.isFinite(dx) && Number.isFinite(dz) && self0 !== null) {
        threatYaw = Math.atan2(-(dx - self0.x), -(dz - self0.z));
      }
    }

    const before = positionOf(bot);

    try {
      if (threatYaw !== null && typeof bot.look === 'function') {
        await bot.look(threatYaw, 0, true).catch(() => {
          /* 转头失败不阻断后退，但不伪装成功 */
        });
      }

      const postLookAlive = ctx.checkAlive();
      if (!postLookAlive.ok) {
        return { outcome: 'interrupted', reason: postLookAlive.reason ?? '急停', output: null };
      }

      bot.setControlState('back', true);
      let lastProgress: number | null = null;
      let stalledSlices = 0;

      const rawBudget = Number(ctx.remainingMs);
      const budgetSlices =
        Number.isFinite(rawBudget) && rawBudget > 0
          ? Math.max(1, Math.floor(rawBudget / 50))
          : Number.POSITIVE_INFINITY;
      const wantedSlices = Math.ceil(Number(wantedDistance ?? 0) / 0.1) + 4;
      const slices = hasDistance
        ? Math.max(1, Math.min(wantedSlices, budgetSlices))
        : Math.max(1, Math.min(ticks, budgetSlices));

      for (let i = 0; i < slices; i += 1) {
        await sleep(50, ctx.signal);
        const still = ctx.checkAlive();
        if (!still.ok) break;

        if (hasDistance && before !== null) {
          const cur = positionOf(bot);
          if (cur !== null) {
            const progressed = horizontalDistance(before, cur);
            if (progressed >= wantedDistance) break;

            if (lastProgress === null) {
              lastProgress = progressed;
            } else if (progressed - lastProgress < 0.02) {
              stalledSlices += 1;
              if (stalledSlices >= 3) break;
            } else {
              stalledSlices = 0;
              lastProgress = progressed;
            }
          }
        }
      }
    } finally {
      bot.setControlState('back', false);
    }

    const after = ctx.checkAlive();
    const now = positionOf(bot);
    const moved = before === null || now === null ? null : horizontalDistance(before, now);

    if (!after.ok) {
      return { outcome: 'interrupted', reason: after.reason ?? '急停', output: null };
    }

    const dist = moved === null ? null : Number(moved.toFixed(2));

    if (dist === null) {
      return { outcome: 'failure', reason: '拿不到身体位置，无法确认是否后退', output: null };
    }
    if (dist < 0.1) {
      return {
        outcome: 'failure',
        reason: `尝试后退但几乎没动（${dist} 格）：可能被方块挡住或控制未生效`,
        output: { retreatedDistance: dist },
      };
    }

    if (hasDistance && dist < wantedDistance - 0.05) {
      return {
        outcome: 'failure',
        reason: `只退了 ${dist} 格，未达到要求的 ${wantedDistance} 格`,
        output: { retreatedDistance: dist, wantedDistance },
      };
    }

    return {
      outcome: 'success',
      output: { retreatedDistance: dist },
    };
  };
}

function detectHeldShield(bot: MovableBot): { readonly hasShield: boolean; readonly offHand: boolean } {
  const mainName = typeof bot.heldItem?.name === 'string' ? bot.heldItem.name.toLowerCase() : '';
  if (mainName === 'shield' || mainName === 'minecraft:shield') {
    return { hasShield: true, offHand: false };
  }
  const offSlot = bot.inventory?.slots?.[45];
  const offName =
    offSlot !== null &&
    offSlot !== undefined &&
    typeof offSlot === 'object' &&
    typeof Reflect.get(offSlot, 'name') === 'string'
      ? String(Reflect.get(offSlot, 'name')).toLowerCase()
      : '';
  if (offName === 'shield' || offName === 'minecraft:shield') {
    return { hasShield: true, offHand: true };
  }
  return { hasShield: false, offHand: false };
}

/**
 * `hold-guard`：反射回退防卫（无持盾不原地干蹲罚站 1.5 秒；持盾时举盾短防 400ms 后尽快交还控制权）。
 *
 * 按 50ms 切片检查急停，急停或退出时立即释放举盾与 `sneak` 并返回。
 */
export function holdGuard(bot: MovableBot) {
  return async (args: Json, ctx: MoveContext): Promise<MoveResult> => {
    const alive = ctx.checkAlive();
    if (!alive.ok) {
      return { outcome: 'invalidated', reason: alive.reason ?? '不可执行', output: null };
    }

    const a =
      args !== null && typeof args === 'object' && !Array.isArray(args)
        ? (args as Record<string, Json>)
        : {};
    const parsedDuration = Number(a['durationMs']);
    const explicitDuration = Number.isFinite(parsedDuration) && parsedDuration > 0;
    const shieldInfo = detectHeldShield(bot);

    if (!explicitDuration && !shieldInfo.hasShield) {
      bot.clearControlStates?.();
      return {
        outcome: 'failure',
        reason: 'no_escape_and_no_shield',
        output: { heldMs: 0, shielded: false },
      };
    }

    const requestedMs = explicitDuration
      ? Math.max(1, Math.min(parsedDuration, 5000))
      : 400;
    const budgetMs = Number.isFinite(ctx.remainingMs) && ctx.remainingMs > 0 ? ctx.remainingMs : requestedMs;
    const durationMs = Math.max(1, Math.min(requestedMs, budgetMs));

    bot.clearControlStates?.();
    bot.setControlState?.('sneak', true);
    if (shieldInfo.hasShield && typeof bot.activateItem === 'function') {
      try {
        bot.activateItem(shieldInfo.offHand);
      } catch {
        // 举盾激活失败时不阻断切片结束
      }
    }

    const SLICE_MS = 50;
    let heldMs = 0;
    try {
      while (heldMs < durationMs) {
        const remain = durationMs - heldMs;
        const stepMs = Math.min(SLICE_MS, remain);
        await sleep(stepMs);
        heldMs += stepMs;

        const still = ctx.checkAlive();
        if (!still.ok) {
          return {
            outcome: 'interrupted',
            reason: still.reason ?? '被中断',
            output: { heldMs, shielded: shieldInfo.hasShield },
          };
        }
      }
    } finally {
      if (shieldInfo.hasShield && typeof bot.deactivateItem === 'function') {
        try {
          bot.deactivateItem();
        } catch {
          // 忽略释放异常
        }
      }
      bot.setControlState?.('sneak', false);
    }

    return { outcome: 'success', output: { heldMs: durationMs, shielded: shieldInfo.hasShield } };
  };
}

/**
 * `emote`：陪伴社交微动作原语（面向目标后轻蹲/点头致意，按 50ms 切片支持即时急停与 `sneak` 必释放）。
 */
export function emote(bot: MovableBot) {
  const faceTarget = lookAt(bot);

  return async (args: Json, ctx: MoveContext): Promise<MoveResult> => {
    const alive = ctx.checkAlive();
    if (!alive.ok) {
      return { outcome: 'invalidated', reason: alive.reason ?? '不可执行', output: null };
    }

    const a =
      args !== null && typeof args === 'object' && !Array.isArray(args)
        ? (args as Record<string, Json>)
        : {};
    const rawKind = typeof a['kind'] === 'string' ? a['kind'].trim() : 'crouch_nod';
    const kind: 'crouch_nod' | 'crouch' | 'nod' | 'jump_cheer' | 'snuggle' =
      rawKind === 'crouch' || rawKind === 'nod' || rawKind === 'jump_cheer' || rawKind === 'snuggle'
        ? rawKind
        : 'crouch_nod';
    const rawDurationMs =
      typeof a['durationMs'] === 'number' && Number.isFinite(a['durationMs'])
        ? a['durationMs']
        : undefined;
    const crouchDurationMs = Math.min(8000, Math.max(120, Math.floor(rawDurationMs ?? 280)));
    const snuggleDurationMs = Math.min(8000, Math.max(400, Math.floor(rawDurationMs ?? 3500)));

    const staticTargetPos: { readonly x: number; readonly y: number; readonly z: number } | null = (() => {
      const p = a['position'];
      if (p === null || p === undefined || typeof p !== 'object' || Array.isArray(p)) return null;
      const rec = p as Record<string, Json>;
      const x = Number(rec['x']);
      const y = Number(rec['y']);
      const z = Number(rec['z']);
      return Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z) ? { x, y, z } : null;
    })();
    const targetHandle =
      typeof a['handle'] === 'number' || typeof a['handle'] === 'string' ? String(a['handle']) : null;
    const readLiveTargetPos = (): { readonly x: number; readonly y: number; readonly z: number } | null => {
      if (targetHandle !== null && typeof ctx.resolveEntityPosition === 'function') {
        const resolved = ctx.resolveEntityPosition(targetHandle);
        if (
          resolved !== null &&
          Number.isFinite(resolved.x) &&
          Number.isFinite(resolved.y) &&
          Number.isFinite(resolved.z)
        ) {
          return { x: resolved.x, y: resolved.y, z: resolved.z };
        }
      }
      return staticTargetPos;
    };

    let baseYaw = typeof bot.entity?.yaw === 'number' && Number.isFinite(bot.entity.yaw) ? bot.entity.yaw : 0;
    let basePitch =
      typeof bot.entity?.pitch === 'number' && Number.isFinite(bot.entity.pitch) ? bot.entity.pitch : 0;

    if (kind !== 'snuggle' && (a['position'] !== undefined || a['handle'] !== undefined)) {
      const lookRes = await faceTarget(
        {
          ...(a['position'] !== undefined ? { position: a['position'] } : {}),
          ...(a['handle'] !== undefined ? { handle: a['handle'] } : {}),
        },
        ctx,
      );
      if (
        lookRes.outcome === 'invalidated' ||
        lookRes.outcome === 'interrupted' ||
        lookRes.outcome === 'failure'
      ) {
        return lookRes;
      }
      if (lookRes.outcome === 'success' && lookRes.output && typeof lookRes.output === 'object') {
        const out = lookRes.output as Record<string, Json>;
        if (typeof out['yaw'] === 'number' && Number.isFinite(out['yaw'])) baseYaw = out['yaw'];
        if (typeof out['pitch'] === 'number' && Number.isFinite(out['pitch'])) basePitch = out['pitch'];
      }
    }

    const sleepSliced = async (totalMs: number): Promise<MoveResult | null> => {
      let elapsed = 0;
      while (elapsed < totalMs) {
        const step = Math.min(50, totalMs - elapsed);
        await sleep(step);
        elapsed += step;
        const still = ctx.checkAlive();
        if (!still.ok) {
          return { outcome: 'interrupted', reason: still.reason ?? '被中断', output: { kind } };
        }
      }
      return null;
    };

    let snuggleHeldMs = 0;
    let snuggledClose = false;

    try {
      if (kind === 'crouch' || kind === 'crouch_nod') {
        bot.setControlState?.('sneak', true);
      }

      const safeLook = async (yaw: number, pitch: number): Promise<MoveResult | null> => {
        if (typeof bot.look !== 'function') return null;
        try {
          await bot.look(yaw, pitch, true);
          return null;
        } catch (err) {
          const still = ctx.checkAlive();
          if (!still.ok) {
            return { outcome: 'interrupted', reason: still.reason ?? '急停', output: { kind } };
          }
          const msg = err instanceof Error ? err.message : String(err);
          if (msg === 'interrupted') {
            return { outcome: 'interrupted', reason: msg, output: { kind } };
          }
          return { outcome: 'failure', reason: msg, output: { kind } };
        }
      };

      if (kind === 'snuggle') {
        let sliceIdx = 0;
        let movingForward = false;
        while (snuggleHeldMs < snuggleDurationMs) {
          const self = positionOf(bot);
          const targetPos = readLiveTargetPos();
          if (self !== null && targetPos !== null) {
            const dx = targetPos.x - self.x;
            const dz = targetPos.z - self.z;
            const horiz = Math.hypot(dx, dz);
            const dy = Math.abs(targetPos.y - self.y);
            if (sliceIdx % 3 === 0) {
              const nodRatio = snuggleHeldMs / snuggleDurationMs;
              // 低头贴近并伴随轻柔蹭蹭起伏（mineflayer 中负 pitch 为低头，约 -26° ~ -36°）
              const nuzzleWave = Math.sin(nodRatio * Math.PI * 2) * 0.08;
              const aimYaw = Math.atan2(-dx, -dz);
              const aimPitch = Math.max(-Math.PI / 2 + 0.1, Math.min(-0.35, -0.54 - nuzzleWave));
              const lookErr = await safeLook(aimYaw, aimPitch);
              if (lookErr !== null) return lookErr;
            }

            const shouldShuffleCloser = horiz > 0.95 && horiz <= 3.5 && dy <= 1.25;
            if (shouldShuffleCloser && !movingForward) {
              bot.setControlState?.('forward', true);
              movingForward = true;
            } else if (!shouldShuffleCloser && movingForward) {
              bot.setControlState?.('forward', false);
              movingForward = false;
            }
            if (horiz <= 1.5 && dy <= 1.25) {
              snuggledClose = true;
            }
          } else if (movingForward) {
            bot.setControlState?.('forward', false);
            movingForward = false;
          }

          const step = Math.min(50, snuggleDurationMs - snuggleHeldMs);
          await sleep(step);
          snuggleHeldMs += step;
          sliceIdx += 1;
          const still = ctx.checkAlive();
          if (!still.ok) {
            return { outcome: 'interrupted', reason: still.reason ?? '被中断', output: { kind } };
          }
        }
      } else if (kind === 'nod' || kind === 'crouch_nod') {
        // mineflayer physics.js: 负 pitch 为低头点头，不超过 -pi/2 + 0.1
        const nodPitch = Math.max(-Math.PI / 2 + 0.1, basePitch - 0.35);
        const lookErr1 = await safeLook(baseYaw, nodPitch);
        if (lookErr1 !== null) return lookErr1;
        const int1 = await sleepSliced(180);
        if (int1 !== null) return int1;

        const lookErr2 = await safeLook(baseYaw, basePitch);
        if (lookErr2 !== null) return lookErr2;
        if (kind === 'crouch_nod') {
          const int2 = await sleepSliced(120);
          if (int2 !== null) return int2;
        }
      } else if (kind === 'jump_cheer') {
        bot.setControlState?.('jump', true);
        const intJump = await sleepSliced(220);
        if (intJump !== null) return intJump;
        bot.setControlState?.('jump', false);
        const intSettle = await sleepSliced(180);
        if (intSettle !== null) return intSettle;
      } else {
        const intCrouch = await sleepSliced(crouchDurationMs);
        if (intCrouch !== null) return intCrouch;
      }
    } finally {
      if (kind === 'snuggle') {
        bot.setControlState?.('forward', false);
      }
      if (kind === 'crouch' || kind === 'crouch_nod') {
        bot.setControlState?.('sneak', false);
      }
      if (kind === 'jump_cheer') {
        bot.setControlState?.('jump', false);
      }
    }

    const after = ctx.checkAlive();
    if (!after.ok) {
      return { outcome: 'interrupted', reason: after.reason ?? '被中断', output: null };
    }
    if (kind === 'snuggle') {
      return { outcome: 'success', output: { kind, heldMs: snuggleHeldMs, snuggledClose } };
    }
    return { outcome: 'success', output: { kind } };
  };
}
