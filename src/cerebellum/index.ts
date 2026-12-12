/**
 * Cerebellum v2 五层跨版本小脑统一入口与默认后端装配套件。
 *
 * 汇聚：
 *   - Layer 1 (`adapter/`): `BlockSemanticsAdapter`、`ToolMiningAdapter`
 *   - Layer 2 (`safety/`): `FootingGuard`、`FiveNeighborSafety`、`ProtectedZoneRegistry`、`BuildingProtectionClassifier`、`DigSafetyEvaluator`
 *   - Layer 3 (`planner/`): `AStarPlanner`、`MoveGenerator`、`VirtualWorldReader` 等
 *   - Layer 4 (`executor/`): `MovementExecutor`、`computeIceBrakeState` 等
 *   - Layer 5 (`arbiter/` & `recovery/`): `ResourceArbiter`、`SuspendableSlotRegistry`、`SpatialTargetBlacklist`、`WaterEscapeMachine`、`ProgressWatchdog`、`ProgressiveUnstuck`
 */

import {
  adaptMovableToMcBot,
  buildDefaultExecutorActions,
  getDefaultCerebellumBackend,
  registerDefaultCerebellumBackend,
  type CerebellumMovementBackend,
  type MovableBot,
  type MoveContext,
} from '../primitives/movement.js';
import { registerSupervisorSafetyFactory } from '../runtime/supervisor.js';
import { BlockSemanticsAdapter, ToolMiningAdapter } from './adapter/index.js';
import { ResourceArbiter, SuspendableSlotRegistry } from './arbiter/index.js';
import { createMovementExecutor, MovementExecutor } from './executor/index.js';
import { AStarPlanner, MoveGenerator } from './planner/index.js';
import {
  CerebellumBlackbox,
  ProgressWatchdog,
  ProgressiveUnstuck,
  SpatialTargetBlacklist,
  WaterEscapeMachine,
  type CerebellumBlackboxOptions,
} from './recovery/index.js';
import {
  BuildingProtectionClassifier,
  DigSafetyEvaluator,
  FiveNeighborSafety,
  FootingGuard,
  ProtectedZoneRegistry,
} from './safety/index.js';
import type {
  BlockSemanticsAdapterLike,
  ExecutorActions,
  MovementExecutorLike,
  PathPlannerLike,
  PlannerOptions,
  ProtectedZoneRegistryLike,
  SpatialBlacklistLike,
  ToolMiningAdapterLike,
} from './types.js';

export * from './types.js';
export * from './adapter/index.js';
export * from './safety/index.js';
export * from './planner/index.js';
export * from './executor/index.js';
export * from './arbiter/index.js';
export * from './recovery/index.js';
export {
  getDefaultCerebellumBackend,
  registerDefaultCerebellumBackend,
  type CerebellumMovementBackend,
};

/** `createCerebellumStack` 构造选项（支持任意组件单测替换与时钟注入）。 */
export interface CerebellumStackOptions {
  readonly now?: () => number;
  readonly realtimeNow?: () => number;
  readonly stuckTimeoutMs?: number;
  readonly breakStallTimeoutMs?: number;
  readonly allowIceBreak?: boolean;
  readonly semanticsAdapter?: BlockSemanticsAdapterLike;
  readonly toolAdapter?: ToolMiningAdapterLike;
  readonly zones?: ProtectedZoneRegistryLike;
  readonly footingGuard?: FootingGuard;
  readonly neighborSafety?: FiveNeighborSafety;
  readonly buildingClassifier?: BuildingProtectionClassifier;
  readonly safetyEvaluator?: DigSafetyEvaluator;
  readonly blacklist?: SpatialTargetBlacklist;
  readonly arbiter?: ResourceArbiter;
  readonly slots?: SuspendableSlotRegistry;
  readonly waterEscape?: WaterEscapeMachine;
  readonly unstuck?: ProgressiveUnstuck;
  readonly planner?: AStarPlanner;
  readonly executor?: MovementExecutor;
  readonly watchdog?: ProgressWatchdog;
  readonly blackbox?: CerebellumBlackbox;
  readonly blackboxOptions?: CerebellumBlackboxOptions;
  readonly onArbiterError?: (err: unknown, context: string) => void;
}

/** 实体级五层小脑完整装配实例集合。 */
export interface CerebellumStack {
  readonly semanticsAdapter: BlockSemanticsAdapterLike;
  readonly toolAdapter: ToolMiningAdapterLike;
  readonly zones: ProtectedZoneRegistryLike;
  readonly footingGuard: FootingGuard;
  readonly neighborSafety: FiveNeighborSafety;
  readonly buildingClassifier: BuildingProtectionClassifier;
  readonly safetyEvaluator: DigSafetyEvaluator;
  readonly blacklist: SpatialTargetBlacklist;
  readonly arbiter: ResourceArbiter;
  readonly slots: SuspendableSlotRegistry;
  readonly waterEscape: WaterEscapeMachine;
  readonly unstuck: ProgressiveUnstuck;
  readonly planner: AStarPlanner;
  readonly executor: MovementExecutor;
  readonly watchdog: ProgressWatchdog;
  readonly blackbox?: CerebellumBlackbox;
}

/** `createDefaultCerebellumMovementBackend` 构造选项。 */
export interface DefaultCerebellumBackendOptions {
  readonly stack?: CerebellumStack;
  readonly createPlanner?: () => PathPlannerLike;
  readonly createExecutor?: () => MovementExecutorLike;
  readonly defaultPlannerOptions?: PlannerOptions;
  readonly createActions?: (bot: MovableBot, ctx: MoveContext) => ExecutorActions;
  readonly blacklist?: SpatialBlacklistLike;
  readonly zones?: ProtectedZoneRegistryLike;
  readonly safetyEvaluator?: DigSafetyEvaluator;
  readonly semanticsAdapter?: BlockSemanticsAdapterLike;
  readonly toolAdapter?: ToolMiningAdapterLike;
  readonly now?: () => number;
}

/**
 * 装配五层小脑栈（共享同一 `zones`、`safetyEvaluator`、`blacklist`、`arbiter` 与 `slots` 真相源）。
 */
export function createCerebellumStack(options: CerebellumStackOptions = {}): CerebellumStack {
  const now = options.now ?? (() => Date.now());
  const realtimeNow = options.realtimeNow ?? (() => Date.now());
  const semanticsAdapter = options.semanticsAdapter ?? new BlockSemanticsAdapter();
  const concreteSemantics =
    semanticsAdapter instanceof BlockSemanticsAdapter
      ? semanticsAdapter
      : new BlockSemanticsAdapter();
  const toolAdapter =
    options.toolAdapter ?? new ToolMiningAdapter({ semanticsAdapter: concreteSemantics });

  const zones =
    options.zones ??
    options.safetyEvaluator?.zones ??
    new ProtectedZoneRegistry({ now });

  const footingGuard =
    options.footingGuard ??
    options.safetyEvaluator?.footingGuard ??
    new FootingGuard({ adapter: semanticsAdapter });

  const neighborSafety =
    options.neighborSafety ??
    options.safetyEvaluator?.neighborSafety ??
    new FiveNeighborSafety({ adapter: semanticsAdapter });

  const existingClassifier = options.safetyEvaluator?.buildingClassifier;
  const buildingClassifier =
    options.buildingClassifier ??
    (existingClassifier instanceof BuildingProtectionClassifier
      ? existingClassifier
      : new BuildingProtectionClassifier({
          adapter: semanticsAdapter,
          zones,
        }));

  const safetyEvaluator =
    options.safetyEvaluator ??
    new DigSafetyEvaluator({
      adapter: semanticsAdapter,
      zones,
      footingGuard,
      neighborSafety,
      buildingClassifier,
    });

  const blackbox =
    options.blackbox ??
    (options.blackboxOptions !== undefined
      ? new CerebellumBlackbox({
          now: realtimeNow,
          zones,
          ...options.blackboxOptions,
        })
      : undefined);

  const blacklist = options.blacklist ?? new SpatialTargetBlacklist();
  const arbiter =
    options.arbiter ??
    new ResourceArbiter({
      now,
      ...(options.onArbiterError !== undefined ? { onError: options.onArbiterError } : {}),
      ...(blackbox !== undefined
        ? {
            onEvent: (ev) => {
              const label =
                ev.kind === 'arbiter.preempt' &&
                ev.preemptedOwnerIds !== undefined &&
                ev.preemptedOwnerIds.length > 0
                  ? `${ev.ownerId}>${ev.preemptedOwnerIds.join(',')}`
                  : ev.ownerId;
              blackbox.recordEvent({
                tsMs: ev.tsMs,
                kind: ev.kind,
                label,
                code: `${ev.layer}:${ev.resources.join('+')}`,
              });
            },
          }
        : {}),
    });
  const slots = options.slots ?? new SuspendableSlotRegistry();

  const waterEscape =
    options.waterEscape ??
    new WaterEscapeMachine({
      semanticsAdapter,
      safetyEvaluator,
      zones,
      allowIceBreak: options.allowIceBreak ?? true,
      now: realtimeNow,
    });

  const unstuck =
    options.unstuck ??
    new ProgressiveUnstuck({
      semanticsAdapter,
      safetyEvaluator,
      zones,
      blacklist,
      waterEscape,
      now: realtimeNow,
    });

  const moveGenerator = new MoveGenerator({
    semanticsAdapter,
    toolAdapter,
    safetyEvaluator,
    zones,
  });

  const planner =
    options.planner ??
    new AStarPlanner({
      semanticsAdapter,
      toolAdapter,
      safetyEvaluator,
      zones,
      moveGenerator,
    });

  const executor =
    options.executor ??
    createMovementExecutor({
      adapter: semanticsAdapter,
    });

  const watchdog =
    options.watchdog ??
    new ProgressWatchdog({
      ...(options.stuckTimeoutMs !== undefined ? { stuckTimeoutMs: options.stuckTimeoutMs } : {}),
      ...(options.breakStallTimeoutMs !== undefined
        ? { breakStallTimeoutMs: options.breakStallTimeoutMs }
        : {}),
      now,
      ...(blackbox !== undefined
        ? {
            onEvent: (ev) => {
              blackbox.recordEvent({
                tsMs: ev.tsMs,
                kind: ev.kind,
                label: ev.isBreakingBlock ? 'break_stall' : 'move_stall',
                pos: {
                  x: Math.floor(ev.pos.x),
                  y: Math.floor(ev.pos.y),
                  z: Math.floor(ev.pos.z),
                },
                durationMs: ev.stalledMs,
                code: ev.kind === 'watchdog.mode_stuck' ? 'mode_stuck' : 'recover',
              });
            },
          }
        : {}),
    });

  return {
    semanticsAdapter,
    toolAdapter,
    zones,
    footingGuard,
    neighborSafety,
    buildingClassifier,
    safetyEvaluator,
    blacklist,
    arbiter,
    slots,
    waterEscape,
    unstuck,
    planner,
    executor,
    watchdog,
    ...(blackbox !== undefined ? { blackbox } : {}),
  };
}

/**
 * 构建默认 Cerebellum v2 移动后端（绑定 `AStarPlanner`、`MovementExecutor` 与 `SpatialTargetBlacklist`）。
 */
export function createDefaultCerebellumMovementBackend(
  options: DefaultCerebellumBackendOptions = {},
): CerebellumMovementBackend {
  const stack =
    options.stack ??
    createCerebellumStack({
      ...(options.semanticsAdapter !== undefined ? { semanticsAdapter: options.semanticsAdapter } : {}),
      ...(options.toolAdapter !== undefined ? { toolAdapter: options.toolAdapter } : {}),
      ...(options.zones !== undefined ? { zones: options.zones } : {}),
      ...(options.safetyEvaluator !== undefined ? { safetyEvaluator: options.safetyEvaluator } : {}),
      ...(options.blacklist instanceof SpatialTargetBlacklist
        ? { blacklist: options.blacklist }
        : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
    });

  const blacklist: SpatialBlacklistLike = options.blacklist ?? stack.blacklist;
  const defaultPlannerOptions: PlannerOptions = {
    ...(options.defaultPlannerOptions ?? {}),
    ...(options.defaultPlannerOptions?.blacklist === undefined ? { blacklist } : {}),
  };

  const defaultCreateActions: CerebellumMovementBackend['createActions'] =
    options.createActions ??
    ((bot, ctx) =>
      buildDefaultExecutorActions(
        bot,
        adaptMovableToMcBot(bot),
        ctx,
        Date.now() + (Number.isFinite(ctx.remainingMs) ? Math.max(50, ctx.remainingMs) : 10_000),
        {
          safetyEvaluator: stack.safetyEvaluator,
          zones: stack.zones,
        },
      ));

  return {
    createPlanner: options.createPlanner ?? (() => stack.planner),
    createExecutor: options.createExecutor ?? (() => stack.executor),
    defaultPlannerOptions,
    createActions: defaultCreateActions,
    blacklist,
  };
}

/**
 * 构建并激活全局默认 Cerebellum 移动后端（通过 `registerDefaultCerebellumBackend` 注入 `movement.ts`）。
 */
export function activateDefaultCerebellumBackend(
  options: DefaultCerebellumBackendOptions = {},
): CerebellumMovementBackend {
  const backend = createDefaultCerebellumMovementBackend(options);
  registerDefaultCerebellumBackend(backend);
  return backend;
}

registerSupervisorSafetyFactory((input) => {
  const semanticsAdapter = input.semanticsAdapter ?? new BlockSemanticsAdapter();
  const footingGuard =
    input.footingGuard ??
    input.safetyEvaluator?.footingGuard ??
    new FootingGuard({ adapter: semanticsAdapter });
  const neighborSafety =
    input.neighborSafety ??
    input.safetyEvaluator?.neighborSafety ??
    new FiveNeighborSafety({ adapter: semanticsAdapter });
  const existingClassifier = input.safetyEvaluator?.buildingClassifier;
  const buildingClassifier =
    input.buildingClassifier ??
    (existingClassifier instanceof BuildingProtectionClassifier
      ? existingClassifier
      : new BuildingProtectionClassifier({
          adapter: semanticsAdapter,
          zones: input.protectedZones,
        }));
  const safetyEvaluator =
    input.safetyEvaluator ??
    new DigSafetyEvaluator({
      adapter: semanticsAdapter,
      zones: input.protectedZones,
      footingGuard,
      neighborSafety,
      buildingClassifier,
    });
  return {
    semanticsAdapter,
    footingGuard,
    neighborSafety,
    buildingClassifier,
    safetyEvaluator,
  };
});
