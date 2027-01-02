/**
 * Cerebellum v2 五层跨版本小脑共享类型与只读契约（Wave 0 冻结）。
 *
 * 纪律：
 *   1. 纯类型与常量定义，不引入任何游戏协议实现或运行时副作用；
 *   2. 严格遵守 `strict` + `exactOptionalPropertyTypes` + `verbatimModuleSyntax`，零 `any` 零 `as never`；
 *   3. 跨 Wave 并行 Worker 一律面向本契约编程，禁止擅自破坏既有签名。
 */

import type {
  BlockPos,
  McBlockView,
  McBotLike,
  McInventoryItemView,
} from '../primitives/world.js';

export type { BlockPos, McBlockView, McBotLike, McInventoryItemView };

/** 三维连续坐标点。 */
export interface Vec3Like {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

/** 水平方向步进向量（正交或对角）。 */
export interface HorizontalDir {
  readonly dx: -1 | 0 | 1;
  readonly dz: -1 | 0 | 1;
}

// ============================================================================
// Layer 1 · 跨版本薄适配层（adapter/）
// ============================================================================

/** 冰块分类：`fragile_ice` 为自然水冻冰（不纳入建筑保护）；`dense_ice` 为浮冰/蓝冰。 */
export type IceKind = 'none' | 'fragile_ice' | 'dense_ice';

/** 版本无关方块语义视图（屏蔽 MC 1.13–1.21+ 名称/含水/摩擦/形状差异）。 */
export interface BlockSemantics {
  readonly name: string;
  readonly isAir: boolean;
  /** 广义含水（含水方块、流动水、气泡柱、4 种含水植物与 `waterlogged=true`）。 */
  readonly isWaterLike: boolean;
  /** 是否为静止满格水源或无固体碰撞的可游水生植物。 */
  readonly isSwimmableWater: boolean;
  /** `waterlogged=true` 但仍具实心碰撞箱的建筑/装饰块（如含水楼梯、半砖、活板门）。 */
  readonly isWaterloggedSolid: boolean;
  readonly isBubbleColumn: boolean;
  readonly isLavaFire: boolean;
  /** 是否属于流体或含水危险块（5 向防灌水检查用）。 */
  readonly isFluid: boolean;
  readonly iceKind: IceKind;
  readonly isFalling: boolean;
  readonly isSolidFloor: boolean;
  readonly isStandable: boolean;
  readonly isPassable: boolean;
  readonly isClimbable: boolean;
  readonly isFarmland: boolean;
  /** 物理摩擦系数（普通方块 0.6；`ice`/`packed_ice`/`frosted_ice` 0.98；`blue_ice` 0.989）。 */
  readonly friction: number;
  readonly hardness: number | null;
  readonly diggable: boolean;
  /** 方块顶面相对整数 `y` 的偏移高度（常规实心为 1，半砖为 0.5，地毯为 0.0625）。 */
  readonly topSurfaceOffset: number;
  readonly isDoorLike: boolean;
  readonly doorOpen: boolean;
  readonly doorIsIron: boolean;
  readonly doorAllowX: boolean;
  readonly doorAllowZ: boolean;
  readonly doorCenterDx: number;
  readonly doorCenterDz: number;
}

/** 版本无关附魔摘要（兼容 1.20.4 NBT 与 1.20.5+/1.21+ Data Components）。 */
export interface EnchantLevels {
  readonly efficiency: number;
  readonly silkTouch: boolean;
  readonly aquaAffinity: boolean;
  readonly depthStrider: number;
  readonly frostWalker: number;
}

/** 单方块最优工具挖掘评估。 */
export interface MiningProfile {
  readonly canBreak: boolean;
  readonly bestSlot: number | null;
  readonly bestItemName: string | null;
  readonly durationTicks: number;
  readonly requiresCorrectTool: boolean;
  readonly canHarvest: boolean;
  readonly hasSilkTouch: boolean;
  readonly blockedReason?: string;
}

export interface BlockSemanticsAdapterLike {
  classify(block: McBlockView | null | undefined, pos?: BlockPos): BlockSemantics;
  isLoaded(bot: McBotLike, pos: BlockPos): boolean;
  readAt(
    bot: McBotLike,
    pos: BlockPos,
  ): { readonly block: McBlockView | null; readonly semantics: BlockSemantics };
}

export interface ToolMiningAdapterLike {
  readEnchantments(item: McInventoryItemView | null | undefined): EnchantLevels;
  profileFor(
    bot: McBotLike,
    block: McBlockView | null | undefined,
    options?: {
      readonly inWater?: boolean;
      readonly onGround?: boolean;
      readonly preferSilkTouch?: boolean;
      readonly ignoreLowDurability?: boolean;
    },
  ): MiningProfile;
}

// ============================================================================
// Layer 2 · 安全挖掘与建筑保护引擎（safety/）
// ============================================================================

export type DigProtectionReason =
  | 'footing_support'
  | 'adjacent_fluid'
  | 'adjacent_falling'
  | 'overhead_falling'
  | 'protected_zone'
  | 'functional_anchor'
  | 'artificial_building'
  | 'fragile_ice_path'
  | 'world_unloaded'
  | 'unbreakable';

export type DigProtectionDecision =
  | {
      readonly allowed: true;
      readonly penaltyMultiplier: number;
      readonly extraBreakColumn?: readonly BlockPos[];
    }
  | {
      readonly allowed: false;
      readonly reason: DigProtectionReason;
      readonly detail: string;
    };

export interface DigSafetyContext {
  readonly mode: 'pathing' | 'explicit_dig' | 'water_ice_escape' | 'shelter_clear';
  readonly selfPosition?: Vec3Like | null;
  readonly isSelfPlaced?: (pos: BlockPos, blockName?: string | null) => boolean;
  readonly allowFragileIceBreak?: boolean;
  readonly isOwnBlueprint?: (pos: BlockPos, blockName?: string | null) => boolean;
  readonly allowOwnBlueprintInProtectedZone?: boolean;
  /** 仅在 `mode === 'explicit_dig'` 下生效：显式忽略脚下支撑、附近流体/落块及建筑/保护区危险拦截（隐式寻路/脱困永远忽略此项）。 */
  readonly ignoreDanger?: boolean;
}

export type ProtectedZoneKind = 'shelter' | 'player_base' | 'custom_build' | 'no_touch';

export interface ProtectedZone {
  readonly id: string;
  readonly kind: ProtectedZoneKind;
  readonly label?: string;
  readonly min: BlockPos;
  readonly max: BlockPos;
  readonly createdAtMs: number;
}

export interface ProtectedZoneRegistryLike {
  registerZone(
    zone: Omit<ProtectedZone, 'createdAtMs'> & { readonly createdAtMs?: number },
  ): ProtectedZone;
  removeZone(id: string): boolean;
  listZones(): readonly ProtectedZone[];
  findZoneContaining(pos: BlockPos): ProtectedZone | null;
  isProtected(pos: BlockPos): boolean;
  clear(): void;
}

export interface BuildingProtectionClassifierLike {
  isArtificialMaterial(name: string): boolean;
  isFunctionalAnchor(name: string): boolean;
  evaluate(bot: McBotLike, pos: BlockPos, ctx: DigSafetyContext): DigProtectionDecision;
}

export interface DigSafetyEvaluatorLike {
  checkFootingSupport(
    bot: McBotLike,
    targetPos: BlockPos,
    selfPos: Vec3Like,
    options?: { readonly ignoreDanger?: boolean },
  ): DigProtectionDecision;
  checkCanDig(bot: McBotLike, pos: BlockPos, ctx: DigSafetyContext): DigProtectionDecision;
}

// ============================================================================
// Layer 3 · 3D 跨版本 A* 寻路与成本模型（planner/）
// ============================================================================

export type MoveKind =
  | 'traverse'
  | 'diagonal'
  | 'ascend'
  | 'descend'
  | 'fall'
  | 'downward'
  | 'pillar'
  | 'water_pillar_up'
  | 'water_exit_ascend'
  | 'doorway'
  | 'bridge'
  | 'parkour';

export interface PlannedBlockOp {
  readonly kind: 'break' | 'place' | 'open_door';
  readonly pos: BlockPos;
  readonly itemNames?: readonly string[];
  readonly expectedBlockName?: string;
  readonly desiredOpen?: boolean;
  readonly patchBackOwnBlueprint?: boolean;
}

export interface PlannedMove {
  readonly kind: MoveKind;
  readonly from: BlockPos;
  readonly to: BlockPos;
  readonly waypoint: Vec3Like;
  readonly cost: number;
  readonly inWater: boolean;
  readonly blockOps: readonly PlannedBlockOp[];
  readonly allowOvershoot: boolean;
  readonly doorCenter?: Vec3Like;
}

export type PathGoal =
  | {
      readonly kind: 'near';
      readonly x: number;
      readonly y: number;
      readonly z: number;
      readonly tolerance: number;
      readonly verticalTolerance: number;
      readonly requireDryLand?: boolean;
      readonly requireLineOfSight?: boolean;
    }
  | {
      readonly kind: 'exact';
      readonly x: number;
      readonly y: number;
      readonly z: number;
    }
  | {
      readonly kind: 'escape_water';
      readonly minDryMargin?: number;
    };

export interface PlannerOptions {
  readonly allowDig?: boolean;
  readonly allowPlace?: boolean;
  /** 当 `allowPlace === true` 时单次寻路最多允许放置的搭桥/垫脚方块数（默认 `DEFAULT_MAX_PATH_SCAFFOLD_BLOCKS = 4`）。 */
  readonly maxScaffoldBlocks?: number;
  readonly allowOpenDoors?: boolean;
  readonly allowFenceGates?: boolean;
  readonly allowedFenceGateKeys?: ReadonlySet<string>;
  readonly maxIterations?: number;
  readonly timeoutMs?: number;
  readonly maxDropDown?: number;
  readonly allowParkour?: boolean;
  readonly allowFragileIceBreak?: boolean;
  readonly autonomyChecker?: (pos: BlockPos) => { readonly ok: boolean; readonly detail?: string };
  readonly blacklist?: SpatialBlacklistLike;
  readonly dimension?: string;
  readonly isSelfPlaced?: (pos: BlockPos, blockName?: string | null) => boolean;
  readonly isOwnBlueprint?: (pos: BlockPos, blockName?: string | null) => boolean;
  readonly allowOwnBlueprintInProtectedZone?: boolean;
  readonly ignoreLowDurability?: boolean;
  readonly onSelfPlaced?: (pos: BlockPos, blockName: string) => void;
  readonly hazardPenaltyAt?: (pos: BlockPos) => number;
  readonly blockedEdges?: ReadonlySet<string>;
  /** Weighted A* 启发权重倍率（`[1.0, 2.5]`，默认 `1.0` 为严格最优 A*）。 */
  readonly heuristicWeight?: number;
}

export interface MovePlan {
  readonly status: 'success' | 'partial' | 'no_path' | 'timeout';
  readonly moves: readonly PlannedMove[];
  readonly totalCost: number;
  readonly nodesVisited: number;
  readonly elapsedMs: number;
  readonly failureReason?: string;
}

export interface PathPlannerLike {
  plan(bot: McBotLike, start: Vec3Like, goal: PathGoal, options?: PlannerOptions): MovePlan;
}

// ============================================================================
// Layer 4 · 自研运动执行器（executor/）
// ============================================================================

export type ExecutionOutcome =
  | 'success'
  | 'blocked'
  | 'stuck'
  | 'timeout'
  | 'interrupted'
  | 'invalidated'
  | 'failure';

export interface ExecutionReport {
  readonly outcome: ExecutionOutcome;
  readonly reason?: string;
  readonly finalPlanStatus?: MovePlan['status'];
  readonly finalPosition: Vec3Like | null;
  readonly completedMoves: number;
  readonly totalMoves: number;
  readonly blocksDug: number;
  readonly blocksPlaced: number;
  readonly doorsOpened: number;
  readonly blockedAt?: BlockPos;
  readonly elapsedMs: number;
}

export interface ExecutorActions {
  readonly digBlock: (
    pos: BlockPos,
    options?: { readonly mode?: 'pathing' | 'water_ice_escape' },
  ) => Promise<{ readonly ok: boolean; readonly reason?: string }>;
  readonly placeBlock: (
    pos: BlockPos,
    itemNames: readonly string[],
  ) => Promise<{ readonly ok: boolean; readonly reason?: string }>;
  readonly openDoor: (
    pos: BlockPos,
    options?: { readonly desiredOpen?: boolean },
  ) => Promise<{ readonly ok: boolean; readonly reason?: string }>;
  readonly isSelfOpenedGate?: (pos: BlockPos) => boolean;
  readonly checkAlive: () => { readonly ok: boolean; readonly reason?: string };
  readonly canPause?: () => boolean;
}

export interface ReplanContext {
  readonly reason: string;
  readonly blockedPos: BlockPos;
  readonly failedStep?: PlannedMove;
}

export interface MovementExecutorLike {
  execute(
    bot: McBotLike,
    plan: MovePlan,
    goal: PathGoal,
    actions: ExecutorActions,
    options?: {
      readonly timeoutMs?: number;
      readonly replan?: (curPos: Vec3Like, context?: ReplanContext) => MovePlan | null;
      readonly checkTargetShiftReplan?: (
        curPos: Vec3Like,
      ) => { readonly plan: MovePlan; readonly goal?: PathGoal } | null;
      readonly maxReplans?: number;
      readonly signal?: AbortSignal;
      readonly onStepProgress?: (pos: Vec3Like, moveIndex: number) => void;
    },
  ): Promise<ExecutionReport>;
}

// ============================================================================
// Layer 5 · 仲裁、长水体脱困、统一黑名单与看门狗（arbiter/ & recovery/）
// ============================================================================

export interface SpatialBlacklistEntry {
  readonly key: string;
  readonly dimension: string;
  readonly pos: BlockPos | null;
  readonly entityHandle: string | null;
  readonly failures: number;
  readonly allowedFailures: number;
  readonly bestDistSq: number;
  readonly bestToolTier: number;
  readonly adjacentHash: string;
  readonly lastFailureReason: string;
}

export interface SpatialBlacklistLike {
  recordFailure(input: {
    readonly dimension: string;
    readonly pos?: BlockPos | null;
    readonly entityHandle?: string | null;
    readonly currentDistSq: number;
    readonly toolTier: number;
    readonly adjacentHash?: string;
    readonly allowedFailures?: number;
    readonly reason?: string;
  }): boolean;
  isBlacklisted(
    dimension: string,
    posOrHandle: BlockPos | string,
    currentAdjacentHash?: string,
    context?: { readonly currentDistSq?: number; readonly toolTier?: number },
  ): boolean;
  notifyBlockChanged(dimension: string, pos: BlockPos): void;
  getEntry(dimension: string, posOrHandle: BlockPos | string): SpatialBlacklistEntry | null;
  clearTarget(dimension: string, posOrHandle: BlockPos | string): boolean;
  clearDimension(dimension: string): void;
  clearAll(): void;
}

export type ArbiterResource = 'movement' | 'hands' | 'view';

export type ArbiterLayer = 'overlay' | 'reflex' | 'escape' | 'combat' | 'task' | 'mode';

export interface ArbiterLeaseRequest {
  readonly ownerId: string;
  readonly layer: ArbiterLayer;
  readonly priority: number;
  readonly resources: readonly ArbiterResource[];
  readonly preemptive: boolean;
  readonly minDwellMs?: number;
  readonly reason: string;
  readonly onSuspend?: (byOwnerId: string, byLayer: ArbiterLayer) => Promise<void> | void;
  readonly onResume?: () => Promise<void> | void;
}

export interface ArbiterLease {
  readonly leaseId: string;
  readonly ownerId: string;
  readonly layer: ArbiterLayer;
  readonly priority: number;
  readonly resources: readonly ArbiterResource[];
  readonly acquiredAtMs: number;
  isActive(): boolean;
  release(): Promise<void>;
}

export interface SuspendableSlotHandle {
  readonly slotId: string;
  readonly state: 'active' | 'suspended' | 'stopped';
  suspend(reason: string): Promise<void>;
  resume(): Promise<void>;
}

export type WaterEscapePhase =
  | 'idle'
  | 'searching_exit'
  | 'swimming_to_hole'
  | 'breaking_ice_cap'
  | 'ascending'
  | 'climbing_shore'
  | 'stabilizing_surface'
  | 'completed'
  | 'failed';

export interface WaterEscapeReport {
  readonly outcome: 'success' | 'failure' | 'interrupted' | 'invalidated';
  readonly reason?: string;
  readonly phase: WaterEscapePhase;
  readonly landedOnSolidDry: boolean;
  readonly oxygenAfter: number | null;
  readonly iceBrokenCount: number;
  readonly blocksSwum: number;
  readonly elapsedMs: number;
}

export interface WatchdogActivityState {
  readonly activeModeRunning: boolean;
  readonly suspended: boolean;
  readonly isEating: boolean;
  readonly isBreakingBlock: boolean;
  readonly breakProgressDelta?: number;
  readonly breakingTargetChanged?: boolean;
  readonly inHighPriorityEscape: boolean;
  readonly position: Vec3Like | null;
}

export type WatchdogDecision =
  | { readonly state: 'ok' }
  | { readonly state: 'recover'; readonly stalledMs: number }
  | { readonly state: 'stuck'; readonly stalledMs: number };

export type UnstuckTier =
  | 'micro_turn'
  | 'door_or_blacklist_retry'
  | 'shimmy_foliage'
  | 'escape_pit_or_wander';
