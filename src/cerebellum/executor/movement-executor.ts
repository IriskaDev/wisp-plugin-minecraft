/**
 * Cerebellum v2 Layer 4 · 自研跨版本运动执行器（彻底替代 `mineflayer-pathfinder` `monitorMovement`）。
 *
 * 核心机制：
 *   1. `20–50ms` 切片闭环控制：每片复查 `actions.checkAlive()`、`options.signal?.aborted`
 *      与 `actions.canPause?.()`；`finally` 与急停瞬间清零全部 7 个控制按键；
 *   2. 前置方块操作（`blockOps`）：按序执行 `open_door` / `break` / `place`
 *      （`pillar` 支持原地起跳腾空放脚下，其余放块潜行朝向目标），操作间隙复查存活；
 *   3. Baritone 液面控跳：通过 `BlockSemanticsAdapter` 判定流体（含 4 种水草/含水块）；
 *      仅当在流体中且 `pos.y < step.waypoint.y + 0.6`（且平游无头顶阻挡）或陆地 `ascend`/`pillar`
 *      尚未着陆于目标高度（`pos.y < step.to.y + 0.05`）时按 `jump`，超高度或平走即刻松跳，
 *      根治冰底 `y=60.20` 顶死；
 *   4. 1×1 冰洞居中：`water_pillar_up` / `pillar` 仅在 `|pos.x - centerX| > 0.2 || |pos.z - centerZ| > 0.2`
 *      时按前推微调，避免角位贴边卡洞沿；
 *   5. 离散 `playerFeet`（`Math.floor(pos.y + 0.1251)`）& 同 tick 切步 & 非放置步前瞻跳步；
 *      陆地 `descend`/`fall` 要求 `pos.y - to.y < 0.5`（降落 `< 0.094` 或着陆半砖），
 *      水中跳过小数落稳要求（`vy >= -0.05`）；末节点对接 `computeIceBrakeState` 刹停；
 *   6. 超时与遇阻重算：对比步实际 activeTicks 与 `step.cost + graceTicks`（`canPause` 暂停计时），
 *      遇新障碍或超时触发 `options.replan?.(curPos)`（上限 `maxReplans`），否则诚实返 `blocked`/`stuck`/`timeout`。
 */

import { waitAbortable } from '../../primitives/types.js';
import {
  clearControlsPreservingLadderHold,
  isDoorBlockName,
  isFenceGateBlockName,
  readBlockProperties,
  type McBlockView,
} from '../../primitives/world.js';
import { BlockSemanticsAdapter } from '../adapter/index.js';
import type {
  BlockPos,
  BlockSemantics,
  BlockSemanticsAdapterLike,
  ExecutionOutcome,
  ExecutionReport,
  ExecutorActions,
  McBotLike,
  MovePlan,
  MovementExecutorLike,
  PathGoal,
  PlannedBlockOp,
  PlannedMove,
  ReplanContext,
  Vec3Like,
} from '../types.js';
import {
  DEFAULT_ICE_STOP_WINDOW,
  HIGH_SLIP_FRICTION_THRESHOLD,
  computeIceBrakeState,
} from './ice-braking.js';

export type ControlStateName =
  | 'forward'
  | 'back'
  | 'left'
  | 'right'
  | 'jump'
  | 'sprint'
  | 'sneak';

const ALL_CONTROLS: readonly ControlStateName[] = [
  'forward',
  'back',
  'left',
  'right',
  'jump',
  'sprint',
  'sneak',
];

const DEFAULT_SLICE_MS = 25;
const MIN_SLICE_MS = 20;
const MAX_SLICE_MS = 50;
const DEFAULT_GRACE_TICKS = 40;
const DEFAULT_MAX_REPLANS = 3;
const MAX_LOOKAHEAD_STEPS = 4;
const PLAYER_HALF_WIDTH = 0.3;

export interface MovementExecutorOptions {
  readonly adapter?: BlockSemanticsAdapterLike;
  /** 切片间隔（毫秒），限制在 `20–50ms`，默认 `25ms`。 */
  readonly sliceMs?: number;
  /** 每步允许超出 `step.cost` 的宽限 ticks，默认 `40`。 */
  readonly graceTicks?: number;
  /** 高滑移冰面末节点停稳容差窗口，默认 `0.2`。 */
  readonly stopWindow?: number;
  /** 末节点高滑移摩擦阈值，默认 `0.9`。 */
  readonly highSlipThreshold?: number;
}

interface ControlSnapshot {
  forward: boolean;
  back: boolean;
  left: boolean;
  right: boolean;
  jump: boolean;
  sprint: boolean;
  sneak: boolean;
}

function emptyControls(): ControlSnapshot {
  return {
    forward: false,
    back: false,
    left: false,
    right: false,
    jump: false,
    sprint: false,
    sneak: false,
  };
}

function clearAllControls(bot: McBotLike): void {
  if (typeof bot.setControlState === 'function') {
    for (const ctrl of ALL_CONTROLS) {
      try {
        bot.setControlState(ctrl, false);
      } catch {
        /* 忽略底层断线异常 */
      }
    }
  }
  if (typeof bot.clearControlStates === 'function') {
    try {
      bot.clearControlStates();
    } catch {
      /* 忽略底层断线异常 */
    }
  }
}

function applyControls(bot: McBotLike, next: ControlSnapshot): void {
  if (typeof bot.setControlState !== 'function') return;
  for (const ctrl of ALL_CONTROLS) {
    try {
      bot.setControlState(ctrl, next[ctrl]);
    } catch {
      /* 忽略底层控制异常 */
    }
  }
}

function readPosition(bot: McBotLike): Vec3Like | null {
  const pos = bot.entity?.position;
  if (pos === null || pos === undefined) return null;
  if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) {
    return null;
  }
  return { x: pos.x, y: pos.y, z: pos.z };
}

function readEntityBool(entity: unknown, key: string): boolean | undefined {
  if (entity === null || entity === undefined || typeof entity !== 'object') {
    return undefined;
  }
  const val = Reflect.get(entity, key);
  return typeof val === 'boolean' ? val : undefined;
}

function readEntityNumber(entity: unknown, key: string): number | undefined {
  if (entity === null || entity === undefined || typeof entity !== 'object') {
    return undefined;
  }
  const val = Reflect.get(entity, key);
  return typeof val === 'number' && Number.isFinite(val) ? val : undefined;
}

function readExplicitVelocity(bot: McBotLike): Vec3Like | null {
  const entity = bot.entity;
  if (entity === null || entity === undefined || typeof entity !== 'object') {
    return null;
  }
  const rawVel = Reflect.get(entity, 'velocity');
  if (rawVel === null || rawVel === undefined || typeof rawVel !== 'object') {
    return null;
  }
  const vx = Reflect.get(rawVel, 'x');
  const vy = Reflect.get(rawVel, 'y');
  const vz = Reflect.get(rawVel, 'z');
  if (
    typeof vx === 'number' &&
    Number.isFinite(vx) &&
    typeof vy === 'number' &&
    Number.isFinite(vy) &&
    typeof vz === 'number' &&
    Number.isFinite(vz)
  ) {
    return { x: vx, y: vy, z: vz };
  }
  return null;
}

function resolveVelocity(
  bot: McBotLike,
  curPos: Vec3Like,
  prevPos: Vec3Like | null,
  dtTicks: number,
): Vec3Like {
  const explicit = readExplicitVelocity(bot);
  if (explicit !== null) return explicit;
  if (prevPos === null) return { x: 0, y: 0, z: 0 };
  const dt = Math.max(0.25, dtTicks);
  return {
    x: (curPos.x - prevPos.x) / dt,
    y: (curPos.y - prevPos.y) / dt,
    z: (curPos.z - prevPos.z) / dt,
  };
}

function normalizeAngleRad(rad: number): number {
  let a = rad;
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

async function lookAtCoords(
  bot: McBotLike,
  from: Vec3Like,
  target: Vec3Like,
  signal?: AbortSignal,
): Promise<void> {
  const dx = target.x - from.x;
  const dz = target.z - from.z;
  const dy = target.y - (from.y + 1.62);
  const horiz = Math.hypot(dx, dz);
  if (horiz < 1e-6 && Math.abs(dy) < 1e-6) return;

  const yaw = horiz >= 1e-6 ? Math.atan2(-dx, -dz) : (readEntityNumber(bot.entity, 'yaw') ?? 0);
  const pitch = Math.atan2(dy, Math.max(1e-6, horiz));

  if (typeof bot.look === 'function') {
    const curYaw = readEntityNumber(bot.entity, 'yaw');
    const curPitch = readEntityNumber(bot.entity, 'pitch');
    if (
      curYaw !== undefined &&
      curPitch !== undefined &&
      Math.abs(normalizeAngleRad(yaw - curYaw)) < 0.025 &&
      Math.abs(pitch - curPitch) < 0.05
    ) {
      return;
    }
    await Promise.race([
      Promise.resolve(bot.look(yaw, pitch, true)).catch(() => {}),
      waitAbortable(100, signal),
    ]);
    return;
  }

  if (bot.entity !== null && bot.entity !== undefined && typeof bot.entity === 'object') {
    if ('yaw' in bot.entity) {
      try {
        Reflect.set(bot.entity, 'yaw', yaw);
      } catch {
        /* 只读实体忽略 */
      }
    }
    if ('pitch' in bot.entity) {
      try {
        Reflect.set(bot.entity, 'pitch', pitch);
      } catch {
        /* 只读实体忽略 */
      }
    }
  }
}

function resolveYaw(bot: McBotLike, fallbackDx: number, fallbackDz: number): number {
  const yaw = readEntityNumber(bot.entity, 'yaw');
  if (yaw !== undefined) return yaw;
  if (Math.hypot(fallbackDx, fallbackDz) > 1e-6) {
    return Math.atan2(-fallbackDx, -fallbackDz);
  }
  return 0;
}

function playerFeetYOf(pos: Vec3Like): number {
  return Math.floor(pos.y + 0.1251);
}

function isBodyInFluid(
  bot: McBotLike,
  pos: Vec3Like,
  adapter: BlockSemanticsAdapterLike,
): boolean {
  if (typeof bot.blockAt === 'function') {
    const eps = 1e-3;
    const x0 = Math.floor(pos.x - PLAYER_HALF_WIDTH + eps);
    const x1 = Math.floor(pos.x + PLAYER_HALF_WIDTH - eps);
    const z0 = Math.floor(pos.z - PLAYER_HALF_WIDTH + eps);
    const z1 = Math.floor(pos.z + PLAYER_HALF_WIDTH - eps);
    const y0 = Math.floor(pos.y + 0.401);
    const y1 = Math.floor(pos.y + 1.399);

    for (let py = y0; py <= y1; py += 1) {
      for (let px = x0; px <= x1; px += 1) {
        for (let pz = z0; pz <= z1; pz += 1) {
          const read = adapter.readAt(bot, { x: px, y: py, z: pz });
          if (read.block !== null && read.semantics.isFluid) {
            return true;
          }
        }
      }
    }
    return false;
  }

  return (
    readEntityBool(bot.entity, 'isInWater') === true ||
    readEntityBool(bot.entity, 'isInLava') === true
  );
}

function isEntityOnGround(
  bot: McBotLike,
  pos: Vec3Like,
  adapter: BlockSemanticsAdapterLike,
): boolean {
  const explicit = readEntityBool(bot.entity, 'onGround');
  if (explicit !== undefined) return explicit;
  if (typeof bot.blockAt !== 'function') return true;

  const cx = Math.floor(pos.x);
  const cz = Math.floor(pos.z);
  for (const py of [Math.floor(pos.y - 0.05), Math.floor(pos.y - 1 + 1e-5)]) {
    const read = adapter.readAt(bot, { x: cx, y: py, z: cz });
    if (read.block !== null && (read.semantics.isSolidFloor || read.semantics.isStandable)) {
      if (Math.abs(pos.y - (py + read.semantics.topSurfaceOffset)) <= 0.12) {
        return true;
      }
    }
  }
  return false;
}

function resolveStepExpectedSurfaceY(
  bot: McBotLike,
  step: PlannedMove,
  adapter: BlockSemanticsAdapterLike,
): number {
  if (typeof bot.blockAt === 'function') {
    const belowRead = adapter.readAt(bot, {
      x: step.to.x,
      y: step.to.y - 1,
      z: step.to.z,
    });
    if (
      belowRead.block !== null &&
      belowRead.semantics.isStandable &&
      belowRead.semantics.topSurfaceOffset >= 0.25 &&
      belowRead.semantics.topSurfaceOffset < 0.99
    ) {
      return step.to.y - 1 + belowRead.semantics.topSurfaceOffset;
    }

    const atRead = adapter.readAt(bot, step.to);
    if (
      atRead.block !== null &&
      atRead.semantics.isStandable &&
      atRead.semantics.topSurfaceOffset > 0.25 &&
      atRead.semantics.topSurfaceOffset < 0.99
    ) {
      return step.to.y + atRead.semantics.topSurfaceOffset;
    }
    if (
      atRead.block !== null &&
      !atRead.semantics.isAir &&
      atRead.semantics.topSurfaceOffset > 0 &&
      atRead.semantics.topSurfaceOffset <= 0.25
    ) {
      return step.to.y + atRead.semantics.topSurfaceOffset;
    }
  }
  return step.to.y;
}

function isHeadCeilingBlocked(
  bot: McBotLike,
  pos: Vec3Like,
  adapter: BlockSemanticsAdapterLike,
): boolean {
  if (typeof bot.blockAt !== 'function') return false;
  const eps = 1e-3;
  const x0 = Math.floor(pos.x - PLAYER_HALF_WIDTH + eps);
  const x1 = Math.floor(pos.x + PLAYER_HALF_WIDTH - eps);
  const z0 = Math.floor(pos.z - PLAYER_HALF_WIDTH + eps);
  const z1 = Math.floor(pos.z + PLAYER_HALF_WIDTH - eps);
  const ceilY = Math.floor(pos.y + 1.85);
  if (ceilY - (pos.y + 1.8) > 0.25) return false;

  for (let px = x0; px <= x1; px += 1) {
    for (let pz = z0; pz <= z1; pz += 1) {
      const read = adapter.readAt(bot, { x: px, y: ceilY, z: pz });
      if (read.block !== null && !read.semantics.isPassable) {
        return true;
      }
    }
  }
  return false;
}

function stepTargetXZ(
  step: PlannedMove,
  goal: PathGoal,
  isFinalStep: boolean,
  isHighSlipFinal: boolean,
): { readonly x: number; readonly z: number } {
  if (step.doorCenter !== undefined) {
    return { x: step.doorCenter.x, z: step.doorCenter.z };
  }
  if (
    isFinalStep &&
    !isHighSlipFinal &&
    (goal.kind === 'exact' || (goal.kind === 'near' && goal.tolerance < 0.72)) &&
    Math.floor(goal.x) === step.to.x &&
    Math.floor(goal.z) === step.to.z
  ) {
    return { x: goal.x, z: goal.z };
  }
  if (Number.isFinite(step.waypoint.x) && Number.isFinite(step.waypoint.z)) {
    return { x: step.waypoint.x, z: step.waypoint.z };
  }
  return { x: step.to.x + 0.5, z: step.to.z + 0.5 };
}

function isUphillStep(step: PlannedMove): boolean {
  return step.kind === 'ascend' || (step.kind === 'diagonal' && step.to.y > step.from.y);
}

function isVerticalClimbUpStep(step: PlannedMove): boolean {
  return (
    step.kind === 'ascend' &&
    step.from.x === step.to.x &&
    step.from.z === step.to.z &&
    step.to.y > step.from.y
  );
}

function isVerticalClimbDownStep(step: PlannedMove): boolean {
  return (
    step.kind === 'downward' &&
    step.from.x === step.to.x &&
    step.from.z === step.to.z &&
    step.to.y < step.from.y
  );
}

function isBotOnClimbable(
  bot: McBotLike,
  pos: Vec3Like,
  adapter: BlockSemanticsAdapterLike,
): boolean {
  if (typeof bot.blockAt !== 'function') return false;
  const bx = Math.floor(pos.x);
  const by = Math.floor(pos.y);
  const bz = Math.floor(pos.z);
  const atFeet = adapter.readAt(bot, { x: bx, y: by, z: bz });
  if (atFeet.block !== null && atFeet.semantics.isClimbable) {
    return true;
  }
  if (pos.y - by < 0.12) {
    const below = adapter.readAt(bot, { x: bx, y: by - 1, z: bz });
    if (below.block !== null && below.semantics.isClimbable) {
      return true;
    }
  }
  return false;
}

function resolveLadderSafeCenterXZ(
  bot: McBotLike,
  pos: BlockPos,
  adapter: BlockSemanticsAdapterLike,
): { readonly x: number; readonly z: number } {
  const defaultXZ = { x: pos.x + 0.5, z: pos.z + 0.5 };
  if (typeof bot.blockAt !== 'function') return defaultXZ;
  const cell = adapter.readAt(bot, pos);
  if (cell.block === null || cell.semantics.name !== 'ladder') return defaultXZ;
  const props = readBlockProperties(cell.block);
  const facing = String(props?.['facing'] ?? '').trim().toLowerCase();
  if (facing === 'east') return { x: pos.x + 0.6, z: pos.z + 0.5 };
  if (facing === 'west') return { x: pos.x + 0.4, z: pos.z + 0.5 };
  if (facing === 'south') return { x: pos.x + 0.5, z: pos.z + 0.6 };
  if (facing === 'north') return { x: pos.x + 0.5, z: pos.z + 0.4 };
  return defaultXZ;
}

function isScaffoldingBlockAt(
  bot: McBotLike,
  pos: BlockPos,
  adapter: BlockSemanticsAdapterLike,
): boolean {
  if (typeof bot.blockAt !== 'function') return false;
  const cell = adapter.readAt(bot, pos);
  return cell.block !== null && cell.semantics.name === 'scaffolding';
}

function isStandingOnOrInScaffolding(
  bot: McBotLike,
  pos: Vec3Like,
  adapter: BlockSemanticsAdapterLike,
): boolean {
  const by = Math.floor(pos.y);
  const eps = 1e-3;
  const fx0 = Math.floor(pos.x - PLAYER_HALF_WIDTH + eps);
  const fx1 = Math.floor(pos.x + PLAYER_HALF_WIDTH - eps);
  const fz0 = Math.floor(pos.z - PLAYER_HALF_WIDTH + eps);
  const fz1 = Math.floor(pos.z + PLAYER_HALF_WIDTH - eps);
  for (let fx = fx0; fx <= fx1; fx += 1) {
    for (let fz = fz0; fz <= fz1; fz += 1) {
      if (
        isScaffoldingBlockAt(bot, { x: fx, y: by, z: fz }, adapter) ||
        isScaffoldingBlockAt(bot, { x: fx, y: by - 1, z: fz }, adapter)
      ) {
        return true;
      }
    }
  }
  return false;
}

function isStandingOnTopOfScaffolding(
  bot: McBotLike,
  pos: Vec3Like,
  adapter: BlockSemanticsAdapterLike,
): boolean {
  if (typeof bot.blockAt !== 'function') return false;
  const bx = Math.floor(pos.x);
  const by = Math.floor(pos.y);
  const bz = Math.floor(pos.z);
  if (pos.y - by >= 0.12) return false;
  const atFeet = adapter.readAt(bot, { x: bx, y: by, z: bz });
  if (atFeet.block !== null && atFeet.semantics.isClimbable) return false;
  return isScaffoldingBlockAt(bot, { x: bx, y: by - 1, z: bz }, adapter);
}

function horizontalTolForStep(
  step: PlannedMove,
  goal: PathGoal,
  isFinalStep: boolean,
  stopWindow: number,
  nextStep?: PlannedMove,
): number {
  if (step.kind === 'water_pillar_up' || step.kind === 'pillar') {
    return 0.25;
  }
  if (step.kind === 'doorway' || step.doorCenter !== undefined) {
    return 0.22;
  }
  if (isVerticalClimbUpStep(step) || isVerticalClimbDownStep(step)) {
    return 0.38;
  }
  if (
    nextStep !== undefined &&
    (isVerticalClimbUpStep(nextStep) || isVerticalClimbDownStep(nextStep))
  ) {
    return 0.26;
  }
  if (isFinalStep) {
    if (goal.kind === 'near' && goal.tolerance < 0.72) {
      return Math.min(0.22, stopWindow + 0.02, Math.max(0.1, goal.tolerance * 0.8));
    }
    if (goal.kind === 'exact' || !step.allowOvershoot) {
      return Math.min(0.22, stopWindow + 0.02);
    }
    return 0.3;
  }
  if (
    isUphillStep(step) &&
    nextStep !== undefined &&
    nextStep.kind !== 'pillar' &&
    nextStep.kind !== 'doorway' &&
    nextStep.doorCenter === undefined &&
    nextStep.kind !== 'bridge'
  ) {
    return 0.35;
  }
  if (
    step.kind === 'descend' &&
    step.to.y === step.from.y - 1 &&
    (step.to.x !== step.from.x || step.to.z !== step.from.z) &&
    !step.inWater &&
    step.blockOps.length === 0 &&
    nextStep !== undefined &&
    nextStep.blockOps.length === 0 &&
    nextStep.kind !== 'pillar' &&
    nextStep.kind !== 'doorway' &&
    nextStep.doorCenter === undefined &&
    nextStep.kind !== 'bridge' &&
    stepTurnCosine(step, nextStep) >= 0.45
  ) {
    return 0.48;
  }
  return step.allowOvershoot ? 0.35 : 0.25;
}

function isStepSatisfied(input: {
  readonly bot: McBotLike;
  readonly pos: Vec3Like;
  readonly vel: Vec3Like;
  readonly step: PlannedMove;
  readonly nextStep?: PlannedMove | undefined;
  readonly goal: PathGoal;
  readonly isFinalStep: boolean;
  readonly inFluid: boolean;
  readonly onGround: boolean;
  readonly adapter: BlockSemanticsAdapterLike;
  readonly stopWindow: number;
  readonly highSlipThreshold: number;
}): boolean {
  const { bot, pos, vel, step, nextStep, goal, isFinalStep, inFluid, onGround, adapter, stopWindow, highSlipThreshold } =
    input;

  const iceState = isFinalStep
    ? computeIceBrakeState({
        bot,
        pos,
        vel,
        target: step.to,
        isFinalStep: true,
        onGround,
        inWater: inFluid,
        adapter,
        stopWindow,
        highSlipThreshold,
      })
    : null;

  if (iceState !== null && iceState.isHighSlip) {
    if (!iceState.withinStopWindow) return false;
  } else {
    const targetXZ = stepTargetXZ(step, goal, isFinalStep, false);
    const tol = horizontalTolForStep(step, goal, isFinalStep, stopWindow, nextStep);
    const matchesTargetBox =
      Math.abs(pos.x - targetXZ.x) <= tol && Math.abs(pos.z - targetXZ.z) <= tol;
    const matchesForwardDescendLanding =
      !isFinalStep &&
      step.kind === 'descend' &&
      step.to.y === step.from.y - 1 &&
      !step.inWater &&
      nextStep !== undefined &&
      nextStep.blockOps.length === 0 &&
      stepTurnCosine(step, nextStep) >= 0.45 &&
      Math.floor(pos.x) === nextStep.to.x &&
      Math.floor(pos.z) === nextStep.to.z;
    const matchesNearRadiusInCell =
      isFinalStep &&
      goal.kind === 'near' &&
      goal.tolerance < 0.72 &&
      Math.floor(goal.x) === step.to.x &&
      Math.floor(goal.z) === step.to.z &&
      Math.hypot(pos.x - goal.x, pos.z - goal.z) <= goal.tolerance;
    if (!matchesTargetBox && !matchesForwardDescendLanding && !matchesNearRadiusInCell) {
      return false;
    }
  }

  const feetY = playerFeetYOf(pos);
  const surfaceY = resolveStepExpectedSurfaceY(bot, step, adapter);
  const isNonFullSurface = Math.abs(surfaceY - step.to.y) >= 0.02;

  switch (step.kind) {
    case 'water_pillar_up': {
      return feetY >= step.to.y && (inFluid || onGround) && vel.y >= -0.05;
    }
    case 'water_exit_ascend': {
      if (inFluid) {
        if (isNonFullSurface) {
          return pos.y >= surfaceY - 0.12 && pos.y <= surfaceY + 0.22 && vel.y >= -0.05;
        }
        return feetY >= step.to.y && vel.y >= -0.05;
      }
      if (isNonFullSurface) {
        return (
          (onGround || Math.abs(pos.y - surfaceY) < 0.094) &&
          Math.abs(pos.y - surfaceY) <= 0.2
        );
      }
      if (feetY < step.to.y) return false;
      return (onGround || Math.abs(pos.y - step.to.y) < 0.094) && pos.y - step.to.y < 0.5;
    }
    case 'ascend':
    case 'pillar':
    case 'downward': {
      if (inFluid) {
        if (isNonFullSurface) {
          return pos.y >= surfaceY - 0.12 && pos.y <= surfaceY + 0.22 && vel.y >= -0.05;
        }
        return feetY === step.to.y && vel.y >= -0.05;
      }
      if (isVerticalClimbUpStep(step)) {
        const exitingScaffoldingTop =
          isScaffoldingBlockAt(bot, step.from, adapter) && !isScaffoldingBlockAt(bot, step.to, adapter);
        const minY = exitingScaffoldingTop
          ? step.to.y - 1e-5
          : isFinalStep
            ? step.to.y - 1e-3
            : step.to.y - 0.08;
        if (exitingScaffoldingTop && isFinalStep) {
          return pos.y >= minY && pos.y <= step.to.y + 0.85 && (onGround || vel.y <= 0.05);
        }
        return pos.y >= minY && pos.y <= step.to.y + 0.85;
      }
      if (isVerticalClimbDownStep(step)) {
        const floorBelow = adapter.readAt(bot, {
          x: step.to.x,
          y: step.to.y - 1,
          z: step.to.z,
        });
        if (isFinalStep && floorBelow.semantics.isStandable) {
          return onGround && feetY === step.to.y;
        }
        return (
          (onGround && feetY === step.to.y) ||
          (pos.y <= step.to.y + 0.16 && pos.y >= step.to.y - 0.35)
        );
      }
      if (isNonFullSurface) {
        return (
          (onGround && Math.abs(pos.y - surfaceY) <= 0.16) ||
          Math.abs(pos.y - surfaceY) < 0.094
        );
      }
      if (feetY !== step.to.y) return false;
      const dy = pos.y - step.to.y;
      if (step.kind === 'ascend' || step.kind === 'pillar') {
        return onGround || Math.abs(dy) < 0.094;
      }
      return dy < 0.094 || onGround;
    }
    case 'descend':
    case 'fall': {
      if (inFluid) {
        if (isNonFullSurface) {
          return pos.y >= surfaceY - 0.12 && pos.y <= surfaceY + 0.22 && vel.y >= -0.05;
        }
        const destIsFluid = step.inWater || adapter.readAt(bot, step.to).semantics.isFluid;
        if (destIsFluid) {
          return feetY <= step.to.y && feetY >= step.to.y - 2;
        }
        return feetY === step.to.y && vel.y >= -0.05;
      }
      if (isNonFullSurface) {
        return (
          (onGround && Math.abs(pos.y - surfaceY) <= 0.16) ||
          Math.abs(pos.y - surfaceY) < 0.094
        );
      }
      if (feetY !== step.to.y) return false;
      return pos.y - step.to.y < 0.094 || onGround;
    }
    case 'traverse':
    case 'diagonal':
    case 'doorway':
    case 'bridge':
    case 'parkour': {
      if (inFluid) {
        if (isNonFullSurface) {
          return pos.y >= surfaceY - 0.12 && pos.y <= surfaceY + 0.22 && vel.y >= -0.05;
        }
        return (feetY === step.to.y || Math.abs(pos.y - step.to.y) <= 0.95) && vel.y >= -0.05;
      }
      if (isNonFullSurface) {
        return (
          (onGround && Math.abs(pos.y - surfaceY) <= 0.2) ||
          Math.abs(pos.y - surfaceY) <= 0.14
        );
      }
      if (step.kind === 'parkour') {
        return feetY === step.to.y && (onGround || Math.abs(pos.y - step.to.y) < 0.094);
      }
      if (isUphillStep(step)) {
        return feetY === step.to.y && (onGround || Math.abs(pos.y - step.to.y) < 0.094);
      }
      return feetY === step.to.y && pos.y - step.to.y < 0.55;
    }
  }
}

function canLookaheadSkip(step: PlannedMove): boolean {
  return (
    step.blockOps.length === 0 &&
    step.kind !== 'pillar' &&
    step.kind !== 'bridge' &&
    step.kind !== 'doorway' &&
    step.doorCenter === undefined &&
    step.kind !== 'parkour' &&
    !isVerticalClimbUpStep(step) &&
    !isVerticalClimbDownStep(step)
  );
}

function isDoorCellBlockedForStep(
  block: McBlockView | null,
  semantics: BlockSemantics,
  dx: number,
  dz: number,
): boolean {
  if (dx !== 0 && dz !== 0) return true;
  if (dx === 0 && dz === 0) return !semantics.doorOpen;
  if (semantics.doorOpen) {
    return dx !== 0 ? !semantics.doorAllowX : !semantics.doorAllowZ;
  }
  if (isFenceGateBlockName(semantics.name) || !isDoorBlockName(semantics.name)) {
    return true;
  }
  if (block !== null && Array.isArray(block.shapes) && block.shapes.length > 0) {
    let allowX = true;
    let allowZ = true;
    let hasValidBox = false;
    for (const s of block.shapes) {
      const minX = s[0];
      const minZ = s[2];
      const maxX = s[3];
      const maxZ = s[5];
      if (minX === undefined || minZ === undefined || maxX === undefined || maxZ === undefined) {
        continue;
      }
      hasValidBox = true;
      const spanX = maxX - minX;
      const spanZ = maxZ - minZ;
      if (spanX > 0.35 || (minX > 0.05 && maxX < 0.95)) allowZ = false;
      if (spanZ > 0.35 || (minZ > 0.05 && maxZ < 0.95)) allowX = false;
    }
    if (hasValidBox) {
      return dx !== 0 ? !allowX : !allowZ;
    }
  }
  if (block !== null) {
    const props = readBlockProperties(block);
    const rawFacing =
      props !== null && props['facing'] !== undefined
        ? props['facing']
        : Reflect.get(block as object, 'facing');
    const facing = typeof rawFacing === 'string' ? rawFacing.trim().toLowerCase() : '';
    if (facing === 'east' || facing === 'west') {
      return dx !== 0;
    }
    if (facing === 'north' || facing === 'south') {
      return dz !== 0;
    }
  }
  return true;
}

function detectBlockedObstacle(
  bot: McBotLike,
  step: PlannedMove,
  pos: Vec3Like,
  adapter: BlockSemanticsAdapterLike,
): BlockPos | null {
  if (typeof bot.blockAt !== 'function') return null;

  if (step.kind === 'water_pillar_up' || step.kind === 'pillar') {
    const startY = Math.max(step.from.y, Math.floor(pos.y));
    const endY = step.to.y + 1;
    for (let py = startY; py <= endY; py += 1) {
      const checkPos: BlockPos = { x: step.to.x, y: py, z: step.to.z };
      const read = adapter.readAt(bot, checkPos);
      if (read.block !== null && !read.semantics.isPassable) {
        return checkPos;
      }
    }
    return null;
  }

  const stepDx = Math.sign(step.to.x - step.from.x);
  const stepDz = Math.sign(step.to.z - step.from.z);

  const feetPos: BlockPos = { x: step.to.x, y: step.to.y, z: step.to.z };
  const feetRead = adapter.readAt(bot, feetPos);
  if (feetRead.block !== null) {
    if (feetRead.semantics.isDoorLike) {
      if (isDoorCellBlockedForStep(feetRead.block, feetRead.semantics, stepDx, stepDz)) {
        return feetPos;
      }
    } else if (!feetRead.semantics.isPassable) {
      const walkableLowStep =
        feetRead.semantics.isStandable &&
        feetRead.semantics.topSurfaceOffset <= 0.6 &&
        !feetRead.semantics.isWaterloggedSolid;
      if (!walkableLowStep) {
        return feetPos;
      }
    }
  }

  const headPos: BlockPos = { x: step.to.x, y: step.to.y + 1, z: step.to.z };
  const headRead = adapter.readAt(bot, headPos);
  if (headRead.block !== null) {
    if (headRead.semantics.isDoorLike) {
      if (isDoorCellBlockedForStep(headRead.block, headRead.semantics, stepDx, stepDz)) {
        return headPos;
      }
    } else if (!headRead.semantics.isPassable) {
      return headPos;
    }
  }

  if (isUphillStep(step) || step.kind === 'water_exit_ascend') {
    const jumpCeilPos: BlockPos = { x: step.from.x, y: step.from.y + 2, z: step.from.z };
    const jumpCeilRead = adapter.readAt(bot, jumpCeilPos);
    if (jumpCeilRead.block !== null && !jumpCeilRead.semantics.isPassable) {
      return jumpCeilPos;
    }
  }

  if (step.kind === 'parkour') {
    const jumpCeilPos: BlockPos = { x: step.from.x, y: step.from.y + 2, z: step.from.z };
    const jumpCeilRead = adapter.readAt(bot, jumpCeilPos);
    if (jumpCeilRead.block !== null && !jumpCeilRead.semantics.isPassable) {
      return jumpCeilPos;
    }
    const gdx = Math.sign(step.to.x - step.from.x);
    const gdz = Math.sign(step.to.z - step.from.z);
    const span = Math.max(Math.abs(step.to.x - step.from.x), Math.abs(step.to.z - step.from.z));
    const maxY = Math.max(step.from.y, step.to.y);
    for (let g = 1; g < span; g += 1) {
      const gx = step.from.x + gdx * g;
      const gz = step.from.z + gdz * g;
      for (let py = maxY; py <= maxY + 2; py += 1) {
        const gPos: BlockPos = { x: gx, y: py, z: gz };
        const gRead = adapter.readAt(bot, gPos);
        if (gRead.block !== null && !gRead.semantics.isPassable) {
          return gPos;
        }
      }
    }
  }

  if (step.kind === 'traverse' || step.kind === 'diagonal' || step.kind === 'bridge') {
    const floorPos: BlockPos = { x: step.to.x, y: step.to.y - 1, z: step.to.z };
    const floorRead = adapter.readAt(bot, floorPos);
    if (floorRead.block !== null && floorRead.semantics.isLavaFire) {
      return floorPos;
    }
  }

  return null;
}

function projectWorldVectorToControls(
  thrustX: number,
  thrustZ: number,
  yaw: number,
  releaseForward: boolean,
  axisThreshold = 0.35,
): { readonly forward: boolean; readonly back: boolean; readonly left: boolean; readonly right: boolean } {
  const mag = Math.hypot(thrustX, thrustZ);
  if (mag < 1e-6) {
    return { forward: false, back: false, left: false, right: false };
  }
  const ux = thrustX / mag;
  const uz = thrustZ / mag;

  const sinYaw = Math.sin(yaw);
  const cosYaw = Math.cos(yaw);
  // 与 prismarine-physics applyHeading 严格共轭互逆
  let localForward = -ux * sinYaw - uz * cosYaw;
  const localStrafe = ux * cosYaw - uz * sinYaw;
  if (releaseForward && localForward > 0) {
    localForward = 0;
  }

  return {
    forward: localForward > axisThreshold,
    back: localForward < -axisThreshold,
    right: localStrafe > axisThreshold,
    left: localStrafe < -axisThreshold,
  };
}

const CARDINAL_DROP_OFFSETS: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

function isCellExposedDeepDrop(
  bot: McBotLike,
  nx: number,
  fy: number,
  nz: number,
  adapter: BlockSemanticsAdapterLike,
): boolean {
  const feetRead = adapter.readAt(bot, { x: nx, y: fy, z: nz });
  if (feetRead.block === null || !feetRead.semantics.isPassable || feetRead.semantics.isFluid) {
    return false;
  }
  for (let k = 1; k <= 3; k += 1) {
    const r = adapter.readAt(bot, { x: nx, y: fy - k, z: nz });
    if (r.block === null) return false;
    if (r.semantics.isLavaFire) return true;
    if (r.semantics.isFluid || r.semantics.isStandable || !r.semantics.isPassable) {
      return false;
    }
  }
  return true;
}

function checkAdjacentDeepDropRim(
  bot: McBotLike,
  pos: Vec3Like,
  step: PlannedMove,
  adapter: BlockSemanticsAdapterLike,
): { readonly nearDrop: boolean; readonly closeToDropEdge: boolean } {
  if (
    typeof bot.blockAt !== 'function' ||
    (step.kind !== 'traverse' && !(step.kind === 'diagonal' && step.to.y === step.from.y))
  ) {
    return { nearDrop: false, closeToDropEdge: false };
  }
  const fx = Math.floor(pos.x);
  const fy = playerFeetYOf(pos);
  const fz = Math.floor(pos.z);
  const fracX = pos.x - fx;
  const fracZ = pos.z - fz;
  let nearDrop = false;
  let closeToDropEdge = false;

  for (const [dx, dz] of CARDINAL_DROP_OFFSETS) {
    if (isCellExposedDeepDrop(bot, fx + dx, fy, fz + dz, adapter)) {
      nearDrop = true;
      if (
        (dx === 1 && fracX > 0.7) ||
        (dx === -1 && fracX < 0.3) ||
        (dz === 1 && fracZ > 0.7) ||
        (dz === -1 && fracZ < 0.3)
      ) {
        closeToDropEdge = true;
      }
    }
    if (step.to.x !== fx || step.to.z !== fz) {
      if (isCellExposedDeepDrop(bot, step.to.x + dx, step.to.y, step.to.z + dz, adapter)) {
        nearDrop = true;
      }
    }
  }
  return { nearDrop, closeToDropEdge };
}

function hasAdjacentDeepDropAtCell(
  bot: McBotLike,
  cell: BlockPos,
  adapter: BlockSemanticsAdapterLike,
): boolean {
  if (typeof bot.blockAt !== 'function') return false;
  for (const [dx, dz] of CARDINAL_DROP_OFFSETS) {
    if (isCellExposedDeepDrop(bot, cell.x + dx, cell.y, cell.z + dz, adapter)) {
      return true;
    }
  }
  return false;
}

function hasTightSideWallOnAscend(
  bot: McBotLike,
  step: PlannedMove,
  adapter: BlockSemanticsAdapterLike,
): boolean {
  if (typeof bot.blockAt !== 'function') return false;
  const stepDx = step.to.x - step.from.x;
  const stepDz = step.to.z - step.from.z;
  const px = stepDx !== 0 ? 0 : 1;
  const pz = stepDz !== 0 ? 0 : 1;
  for (const sign of [1, -1] as const) {
    const rFrom = adapter.readAt(bot, {
      x: step.from.x + px * sign,
      y: step.from.y + 1,
      z: step.from.z + pz * sign,
    });
    if (rFrom.block !== null && !rFrom.semantics.isPassable) return true;
    const rTo = adapter.readAt(bot, {
      x: step.to.x + px * sign,
      y: step.to.y + 1,
      z: step.to.z + pz * sign,
    });
    if (rTo.block !== null && !rTo.semantics.isPassable) return true;
  }
  return false;
}

function isPlaceOpOverlappingSelf(pos: Vec3Like, target: BlockPos): boolean {
  const minY = Math.floor(pos.y);
  const maxY = Math.floor(pos.y + 1.79);
  if (target.y < minY || target.y > maxY) return false;
  const eps = 1e-4;
  const px0 = pos.x - PLAYER_HALF_WIDTH + eps;
  const px1 = pos.x + PLAYER_HALF_WIDTH - eps;
  const pz0 = pos.z - PLAYER_HALF_WIDTH + eps;
  const pz1 = pos.z + PLAYER_HALF_WIDTH - eps;
  return px1 > target.x && px0 < target.x + 1 && pz1 > target.z && pz0 < target.z + 1;
}

function isSelfClearOfFenceGateCoreXZ(pos: Vec3Like, gatePos: BlockPos): boolean {
  const px0 = pos.x - PLAYER_HALF_WIDTH;
  const px1 = pos.x + PLAYER_HALF_WIDTH;
  const pz0 = pos.z - PLAYER_HALF_WIDTH;
  const pz1 = pos.z + PLAYER_HALF_WIDTH;
  const clearX = px1 <= gatePos.x + 0.1 || px0 >= gatePos.x + 0.9;
  const clearZ = pz1 <= gatePos.z + 0.1 || pz0 >= gatePos.z + 0.9;
  return clearX || clearZ;
}

function shouldHoldGateOpenForOtherPlayer(
  bot: McBotLike,
  gatePos: BlockPos,
  openedFromPos: Vec3Like,
): boolean {
  const rawEntities = Reflect.get(bot as object, 'entities');
  if (rawEntities === null || rawEntities === undefined || typeof rawEntities !== 'object') {
    return false;
  }
  const selfEntityId =
    bot.entity !== null && bot.entity !== undefined
      ? Reflect.get(bot.entity as object, 'id')
      : undefined;
  const rawSelfUsername =
    Reflect.get(bot as object, 'username') ??
    (bot.entity !== null && bot.entity !== undefined
      ? Reflect.get(bot.entity as object, 'username')
      : undefined);
  const selfUsername =
    typeof rawSelfUsername === 'string' ? rawSelfUsername.trim() : '';

  const gateCenterX = gatePos.x + 0.5;
  const gateCenterZ = gatePos.z + 0.5;
  const originDx = openedFromPos.x - gateCenterX;
  const originDz = openedFromPos.z - gateCenterZ;
  for (const rawEnt of Object.values(rawEntities as Record<string, unknown>)) {
    if (rawEnt === null || rawEnt === undefined || typeof rawEnt !== 'object') continue;
    if (bot.entity !== null && rawEnt === bot.entity) continue;
    if (selfEntityId !== undefined && Reflect.get(rawEnt, 'id') === selfEntityId) continue;
    if (Reflect.get(rawEnt, 'type') !== 'player') continue;
    const entUsername = Reflect.get(rawEnt, 'username');
    if (
      selfUsername !== '' &&
      typeof entUsername === 'string' &&
      entUsername.trim() === selfUsername
    ) {
      continue;
    }
    const entPos = Reflect.get(rawEnt, 'position');
    if (entPos === null || entPos === undefined || typeof entPos !== 'object') continue;
    const px = Reflect.get(entPos, 'x');
    const py = Reflect.get(entPos, 'y');
    const pz = Reflect.get(entPos, 'z');
    if (
      typeof px !== 'number' ||
      !Number.isFinite(px) ||
      typeof py !== 'number' ||
      !Number.isFinite(py) ||
      typeof pz !== 'number' ||
      !Number.isFinite(pz)
    ) {
      continue;
    }
    if (Math.abs(py - gatePos.y) > 1.8) continue;
    const hDist = Math.hypot(px - gateCenterX, pz - gateCenterZ);
    // 1. 他人正跨在门口核心区域
    if (hDist <= 0.9) {
      return true;
    }
    // 2. 他人仍在出发侧或紧贴门框侧边且距门口较近（即将穿过或刚在门边停留）；已走到目标侧且离开门框核心的人不拦关门
    if (hDist <= 2.0 && (px - gateCenterX) * originDx + (pz - gateCenterZ) * originDz >= -0.05) {
      return true;
    }
  }
  return false;
}

function stepTurnCosine(step: PlannedMove, nextStep: PlannedMove): number {
  const sDx = step.to.x - step.from.x;
  const sDz = step.to.z - step.from.z;
  const sLen = Math.hypot(sDx, sDz);
  const nDx = nextStep.to.x - nextStep.from.x;
  const nDz = nextStep.to.z - nextStep.from.z;
  const nLen = Math.hypot(nDx, nDz);
  if (sLen < 1e-6 || nLen < 1e-6) return -1;
  return (sDx * nDx + sDz * nDz) / (sLen * nLen);
}

function isGentleSprintableStep(
  bot: McBotLike,
  step: PlannedMove,
  adapter: BlockSemanticsAdapterLike,
  onClimbable: boolean,
): boolean {
  if (step.inWater || step.blockOps.length > 0 || step.doorCenter !== undefined || onClimbable) {
    return false;
  }
  if ((step.kind === 'traverse' || step.kind === 'diagonal') && step.to.y === step.from.y) {
    return step.allowOvershoot;
  }
  if (
    step.kind === 'descend' &&
    step.to.y === step.from.y - 1 &&
    (step.to.x !== step.from.x || step.to.z !== step.from.z)
  ) {
    return (
      !hasAdjacentDeepDropAtCell(bot, step.from, adapter) &&
      !hasAdjacentDeepDropAtCell(bot, step.to, adapter)
    );
  }
  if (step.kind === 'ascend' && step.to.y === step.from.y + 1 && !isVerticalClimbUpStep(step)) {
    return (
      !hasTightSideWallOnAscend(bot, step, adapter) &&
      !hasAdjacentDeepDropAtCell(bot, step.from, adapter) &&
      !hasAdjacentDeepDropAtCell(bot, step.to, adapter)
    );
  }
  return false;
}

function computeStepControls(input: {
  readonly bot: McBotLike;
  readonly pos: Vec3Like;
  readonly vel: Vec3Like;
  readonly step: PlannedMove;
  readonly nextStep: PlannedMove | undefined;
  readonly remainingMoves: number;
  readonly stepActiveTicks: number;
  readonly goal: PathGoal;
  readonly inFluid: boolean;
  readonly onGround: boolean;
  readonly adapter: BlockSemanticsAdapterLike;
  readonly stopWindow: number;
  readonly highSlipThreshold: number;
}): { readonly controls: ControlSnapshot; readonly lookTarget: Vec3Like | null } {
  const {
    bot,
    pos,
    vel,
    step,
    nextStep,
    remainingMoves,
    stepActiveTicks,
    goal,
    inFluid,
    onGround,
    adapter,
    stopWindow,
    highSlipThreshold,
  } = input;

  const isFinalStep = remainingMoves <= 1;
  const controls = emptyControls();

  // 1. 1×1 冰洞 / 垂直搭柱居中微调
  if (step.kind === 'water_pillar_up' || step.kind === 'pillar') {
    const centerX = step.to.x + 0.5;
    const centerZ = step.to.z + 0.5;
    const dx = centerX - pos.x;
    const dz = centerZ - pos.z;
    const needsCentering = Math.abs(dx) > 0.2 || Math.abs(dz) > 0.2;
    controls.forward = needsCentering;
    if (inFluid) {
      controls.jump = pos.y < step.waypoint.y + 0.6;
    } else if (step.kind === 'pillar') {
      controls.jump = pos.y < step.to.y + 0.05 && !(onGround && pos.y >= step.to.y - 0.15);
    }
    return {
      controls,
      lookTarget: needsCentering ? { x: centerX, y: pos.y + 1.62, z: centerZ } : null,
    };
  }

  // 1.5 梯子/藤蔓/脚手架垂直上下攀爬
  if (!inFluid && isVerticalClimbUpStep(step)) {
    const isScaffoldingClimb =
      isScaffoldingBlockAt(bot, step.from, adapter) ||
      isScaffoldingBlockAt(bot, step.to, adapter);
    const ladderFromCell = !isScaffoldingClimb ? adapter.readAt(bot, step.from) : null;
    const ladderTargetPos =
      ladderFromCell !== null && ladderFromCell.block !== null && ladderFromCell.semantics.name === 'ladder'
        ? step.from
        : step.to;
    const centerXZ = isScaffoldingClimb
      ? { x: step.to.x + 0.5, z: step.to.z + 0.5 }
      : resolveLadderSafeCenterXZ(bot, ladderTargetPos, adapter);
    const dx = centerXZ.x - pos.x;
    const dz = centerXZ.z - pos.z;
    const centerTol = isScaffoldingClimb ? 0.2 : 0.24;
    const colTol = isScaffoldingClimb ? 0.44 : 0.42;
    const dampCentered =
      isScaffoldingClimb &&
      Math.abs(dx) <= 0.28 &&
      Math.abs(dz) <= 0.28 &&
      dx * vel.x + dz * vel.z > 0.015;
    const needsCentering =
      !dampCentered && (Math.abs(dx) > centerTol || Math.abs(dz) > centerTol);
    const insideColumn = Math.abs(dx) <= colTol && Math.abs(dz) <= colTol;
    const exitingScaffoldingTop =
      isScaffoldingBlockAt(bot, step.from, adapter) &&
      !isScaffoldingBlockAt(bot, step.to, adapter);
    const curYaw = isScaffoldingClimb ? readEntityNumber(bot.entity, 'yaw') : undefined;
    const horizErr = Math.hypot(dx, dz);
    if (isScaffoldingClimb && needsCentering && curYaw !== undefined && horizErr <= 0.45) {
      const mapped = projectWorldVectorToControls(dx, dz, curYaw, false, 0.25);
      controls.forward = mapped.forward;
      controls.back = mapped.back;
      controls.left = mapped.left;
      controls.right = mapped.right;
      controls.jump = insideColumn && pos.y < step.to.y + (exitingScaffoldingTop ? 0.02 : 0.05);
      controls.sneak = false;
      controls.sprint = false;
      return { controls, lookTarget: null };
    }
    controls.forward = needsCentering;
    controls.jump = insideColumn && pos.y < step.to.y + (exitingScaffoldingTop ? 0.02 : 0.05);
    controls.sneak = false;
    controls.sprint = false;
    return {
      controls,
      lookTarget: needsCentering ? { x: centerXZ.x, y: pos.y + 1.62, z: centerXZ.z } : null,
    };
  }

  if (!inFluid && isVerticalClimbDownStep(step)) {
    const isScaffoldingDescent =
      isScaffoldingBlockAt(bot, step.to, adapter) || isScaffoldingBlockAt(bot, step.from, adapter);
    if (!isScaffoldingDescent) {
      const fromCell = adapter.readAt(bot, step.from);
      const toCell = adapter.readAt(bot, step.to);
      const fromIsLadder = fromCell.block !== null && fromCell.semantics.name === 'ladder';
      const toIsLadder = toCell.block !== null && toCell.semantics.name === 'ladder';
      const onLadderTopLip =
        toIsLadder &&
        pos.y >= step.from.y - 0.05 &&
        (!fromIsLadder || onGround || Math.abs(vel.y) < 0.005);
      const ladderTargetPos = onLadderTopLip
        ? step.to
        : fromIsLadder
          ? step.from
          : step.to;
      const safeXZ = resolveLadderSafeCenterXZ(bot, ladderTargetPos, adapter);
      if (onLadderTopLip) {
        const dx = safeXZ.x - pos.x;
        const dz = safeXZ.z - pos.z;
        const horizErr = Math.hypot(dx, dz);
        const needLipClear = Math.abs(dx) > 0.08 || Math.abs(dz) > 0.08;
        const curYaw = readEntityNumber(bot.entity, 'yaw');
        if (needLipClear && curYaw !== undefined && horizErr <= 0.45) {
          const mapped = projectWorldVectorToControls(dx, dz, curYaw, false, 0.2);
          controls.forward = mapped.forward;
          controls.back = mapped.back;
          controls.left = mapped.left;
          controls.right = mapped.right;
          controls.jump = false;
          controls.sneak = false;
          controls.sprint = false;
          return { controls, lookTarget: null };
        }
        controls.forward = needLipClear;
        controls.back = false;
        controls.left = false;
        controls.right = false;
        controls.jump = false;
        controls.sneak = false;
        controls.sprint = false;
        return {
          controls,
          lookTarget: needLipClear ? { x: safeXZ.x, y: pos.y + 1.62, z: safeXZ.z } : null,
        };
      }
      const inShaftColumn =
        Math.abs(pos.x - (step.to.x + 0.5)) <= 0.38 &&
        Math.abs(pos.z - (step.to.z + 0.5)) <= 0.38;
      // 梯子/藤蔓竖井内严禁顶墙按 forward/jump/sneak，靠重力自由下滑避免 isCollidedHorizontally 触发反向上飘
      controls.forward = !inShaftColumn;
      controls.back = false;
      controls.left = false;
      controls.right = false;
      controls.jump = false;
      controls.sneak = false;
      controls.sprint = false;
      return {
        controls,
        lookTarget: inShaftColumn ? null : { x: safeXZ.x, y: pos.y + 1.62, z: safeXZ.z },
      };
    }
    const centerX = step.to.x + 0.5;
    const centerZ = step.to.z + 0.5;
    const dx = centerX - pos.x;
    const dz = centerZ - pos.z;
    const dampCentered =
      Math.abs(dx) <= 0.28 &&
      Math.abs(dz) <= 0.28 &&
      dx * vel.x + dz * vel.z > 0.015;
    const needsCentering = !dampCentered && (Math.abs(dx) > 0.2 || Math.abs(dz) > 0.2);
    const insideColumn = Math.abs(dx) <= 0.44 && Math.abs(dz) <= 0.44;
    const enteringTopFromAbove =
      !isScaffoldingBlockAt(bot, step.from, adapter) &&
      isScaffoldingBlockAt(bot, step.to, adapter) &&
      pos.y >= step.from.y - 0.02;
    const readyToSneak = enteringTopFromAbove
      ? Math.abs(dx) <= 0.26 && Math.abs(dz) <= 0.26
      : insideColumn;
    const nextIsVerticalClimbDown = nextStep !== undefined && isVerticalClimbDownStep(nextStep);
    const floorBelowIsScaffolding = isScaffoldingBlockAt(
      bot,
      { x: step.to.x, y: step.to.y - 1, z: step.to.z },
      adapter,
    );
    const curYaw = readEntityNumber(bot.entity, 'yaw');
    const horizErr = Math.hypot(dx, dz);
    const wantSneak = readyToSneak
      ? nextIsVerticalClimbDown
        ? true
        : pos.y > step.to.y + (floorBelowIsScaffolding ? 0.08 : 0.05)
      : false;
    if (needsCentering && curYaw !== undefined && horizErr <= 0.45) {
      const mapped = projectWorldVectorToControls(dx, dz, curYaw, false, 0.25);
      controls.forward = mapped.forward;
      controls.back = mapped.back;
      controls.left = mapped.left;
      controls.right = mapped.right;
      controls.jump = false;
      controls.sneak = wantSneak;
      controls.sprint = false;
      return { controls, lookTarget: null };
    }
    controls.forward = needsCentering;
    controls.jump = false;
    controls.sneak = wantSneak;
    controls.sprint = false;
    return {
      controls,
      lookTarget: needsCentering ? { x: centerX, y: pos.y + 1.62, z: centerZ } : null,
    };
  }

  const avoidScaffoldingSneak =
    !inFluid &&
    (isStandingOnOrInScaffolding(bot, pos, adapter) ||
      isScaffoldingBlockAt(bot, { x: step.to.x, y: step.to.y - 1, z: step.to.z }, adapter));

  // 2. 末节点高滑移冰面刹车判定
  const iceState = isFinalStep
    ? computeIceBrakeState({
        bot,
        pos,
        vel,
        target: step.to,
        isFinalStep: true,
        onGround,
        inWater: inFluid,
        adapter,
        stopWindow,
        highSlipThreshold,
      })
    : computeIceBrakeState({
        bot,
        pos,
        vel,
        target: step.to,
        isFinalStep: false,
        onGround,
        inWater: inFluid,
        adapter,
        stopWindow,
        highSlipThreshold,
      });

  const targetXZ = stepTargetXZ(step, goal, isFinalStep, iceState.isHighSlip);
  const dx = targetXZ.x - pos.x;
  const dz = targetXZ.z - pos.z;
  const horizDist = Math.hypot(dx, dz);

  const stepDx = step.to.x - step.from.x;
  const stepDz = step.to.z - step.from.z;
  const isCardinalAscend =
    step.kind === 'ascend' && !inFluid && (stepDx !== 0) !== (stepDz !== 0);
  const alreadyOverTargetCell =
    Math.floor(pos.x) === step.to.x && Math.floor(pos.z) === step.to.z;
  const perpErr =
    stepDx !== 0 ? Math.abs(pos.z - targetXZ.z) : Math.abs(pos.x - targetXZ.x);

  const onClimbable = !inFluid && isBotOnClimbable(bot, pos, adapter);

  // 2.5 空中过线急停落稳：仅终步/深崖台/贴壁阶梯/急拐弯/不可连跑下一步才在空中刹车，开阔 1 格草坡顺势连贯过渡
  const needsAirborneUphillBrake =
    isFinalStep ||
    hasAdjacentDeepDropAtCell(bot, step.to, adapter) ||
    hasTightSideWallOnAscend(bot, step, adapter) ||
    nextStep === undefined ||
    !isGentleSprintableStep(bot, nextStep, adapter, false) ||
    stepTurnCosine(step, nextStep) < 0.45;
  if (
    needsAirborneUphillBrake &&
    isUphillStep(step) &&
    !inFluid &&
    !onClimbable &&
    !onGround &&
    pos.y >= step.to.y - 0.05 &&
    Math.abs(dx) <= 0.28 &&
    Math.abs(dz) <= 0.28
  ) {
    controls.forward = false;
    controls.jump = false;
    controls.sprint = false;
    controls.sneak =
      !avoidScaffoldingSneak && (isFinalStep || hasAdjacentDeepDropAtCell(bot, step.to, adapter));
    return { controls, lookTarget: null };
  }

  // 2.6 正交 climb 起跳前侧向居中对齐：仅在紧贴侧壁可能蹭肩卡跳时微调居中，避免空旷斜坡每步蹲一下
  if (
    isCardinalAscend &&
    pos.y < step.to.y - 0.05 &&
    !alreadyOverTargetCell &&
    perpErr > 0.2 &&
    stepActiveTicks < 14 &&
    hasTightSideWallOnAscend(bot, step, adapter)
  ) {
    const stepYaw = Math.atan2(-stepDx, -stepDz);
    const curYaw = readEntityNumber(bot.entity, 'yaw');
    const needAlignSneak =
      !avoidScaffoldingSneak && (perpErr < 0.35 || hasAdjacentDeepDropAtCell(bot, step.from, adapter));
    if (curYaw !== undefined && Math.abs(normalizeAngleRad(stepYaw - curYaw)) <= 0.65) {
      const latX = (stepDx !== 0 ? stepDx * 0.08 : targetXZ.x - pos.x);
      const latZ = (stepDz !== 0 ? stepDz * 0.08 : targetXZ.z - pos.z);
      const mapped = projectWorldVectorToControls(latX, latZ, curYaw, false, 0.25);
      controls.forward = mapped.forward;
      controls.back = mapped.back;
      controls.left = mapped.left;
      controls.right = mapped.right;
      controls.jump = false;
      controls.sprint = false;
      controls.sneak = needAlignSneak;
      return { controls, lookTarget: null };
    }
    controls.forward = false;
    controls.jump = false;
    controls.sprint = false;
    controls.sneak = needAlignSneak;
    return {
      controls,
      lookTarget: { x: targetXZ.x, y: pos.y + 1.62, z: targetXZ.z },
    };
  }

  // 2.8 跨沟起跳（parkour）：对中助跑、边缘窗起跳、空中越过目标格急停落稳
  if (step.kind === 'parkour' && !inFluid) {
    const span = Math.max(1, Math.hypot(stepDx, stepDz));
    const ux = stepDx / span;
    const uz = stepDz / span;
    const relX = pos.x - (step.from.x + 0.5);
    const relZ = pos.z - (step.from.z + 0.5);
    const alongFrom = relX * ux + relZ * uz;
    const parkourPerpErr = Math.abs(relX * -uz + relZ * ux);

    if (
      !onGround &&
      alreadyOverTargetCell &&
      pos.y >= step.to.y - 0.1 &&
      Math.abs(dx) <= 0.3 &&
      Math.abs(dz) <= 0.3
    ) {
      controls.forward = false;
      controls.jump = false;
      controls.sprint = false;
      controls.sneak =
        !avoidScaffoldingSneak && (isFinalStep || hasAdjacentDeepDropAtCell(bot, step.to, adapter));
      return { controls, lookTarget: null };
    }

    if (onGround && alongFrom < 0.25 && parkourPerpErr > 0.22 && stepActiveTicks < 12) {
      const curYaw = readEntityNumber(bot.entity, 'yaw');
      if (curYaw !== undefined) {
        const latX = (stepDx !== 0 ? stepDx * 0.08 : step.from.x + 0.5 - pos.x);
        const latZ = (stepDz !== 0 ? stepDz * 0.08 : step.from.z + 0.5 - pos.z);
        const mapped = projectWorldVectorToControls(latX, latZ, curYaw, false, 0.25);
        controls.forward = mapped.forward;
        controls.back = mapped.back;
        controls.left = mapped.left;
        controls.right = mapped.right;
      }
      controls.jump = false;
      controls.sprint = false;
      controls.sneak = false;
      return {
        controls,
        lookTarget: { x: targetXZ.x, y: pos.y + 1.62, z: targetXZ.z },
      };
    }

    controls.forward = true;
    controls.sneak = false;
    controls.sprint = span >= 2.5 || step.to.y > step.from.y || alongFrom >= -0.15;
    const jumpWindowMin = span >= 2.5 ? 0.2 : 0.1;
    controls.jump =
      onGround &&
      !alreadyOverTargetCell &&
      alongFrom >= jumpWindowMin &&
      alongFrom <= 0.88;
    return {
      controls,
      lookTarget: { x: targetXZ.x, y: pos.y + 1.62, z: targetXZ.z },
    };
  }

  // 3. Baritone 液面控跳（超高度/平走立即松跳，ascend/斜上坡 仅在贴近台阶跳距窗内起跳）
  if (inFluid) {
    const ceilingBlocked =
      (step.kind === 'traverse' || step.kind === 'diagonal') &&
      isHeadCeilingBlocked(bot, pos, adapter);
    controls.jump =
      step.kind !== 'downward' &&
      !ceilingBlocked &&
      pos.y < step.waypoint.y + 0.6;
  } else if (onClimbable && (step.kind === 'ascend' || step.kind === 'traverse')) {
    const groundedAtStepLevel = onGround && pos.y >= step.to.y - 0.05;
    controls.jump =
      step.kind === 'traverse' &&
      (groundedAtStepLevel || (onGround && isStandingOnTopOfScaffolding(bot, pos, adapter)))
        ? false
        : step.kind === 'ascend'
          ? pos.y < step.to.y + 0.1
          : pos.y < step.to.y + 0.08;
  } else if (isUphillStep(step)) {
    controls.jump =
      !alreadyOverTargetCell &&
      horizDist <= (step.kind === 'diagonal' ? 1.38 : 1.05) &&
      pos.y < step.to.y + 0.05 &&
      !(onGround && pos.y >= step.to.y - 0.15);
  } else if (step.kind === 'water_exit_ascend') {
    controls.jump = onGround && pos.y < step.to.y - 0.05;
  } else {
    controls.jump = false;
  }

  // 4. 末节点高滑移冰面刹车分支
  if (isFinalStep && iceState.isHighSlip) {
    if (iceState.withinStopWindow) {
      controls.sneak = !avoidScaffoldingSneak;
      return { controls, lookTarget: null };
    }
    if (iceState.shouldBrake) {
      const yaw = resolveYaw(bot, dx, dz);
      const mapped = projectWorldVectorToControls(
        iceState.desiredThrustX,
        iceState.desiredThrustZ,
        yaw,
        iceState.releaseForward,
      );
      controls.forward = mapped.forward;
      controls.back = mapped.back;
      controls.left = mapped.left;
      controls.right = mapped.right;
      controls.sneak = !avoidScaffoldingSneak && iceState.holdSneak;
      controls.sprint = false;
      return {
        controls,
        lookTarget: horizDist > 0.25 ? { x: targetXZ.x, y: pos.y + 1.62, z: targetXZ.z } : null,
      };
    }
    controls.forward = horizDist > 0.04;
    controls.sneak = !avoidScaffoldingSneak && iceState.holdSneak;
    controls.sprint = false;
    return {
      controls,
      lookTarget: horizDist > 0.08 ? { x: targetXZ.x, y: pos.y + 1.62, z: targetXZ.z } : null,
    };
  }

  // 5. 常规步行/斜走/搭桥/过门控制（仅在终步精细/门洞/搭柱时锁视角四向微调防甩头；连贯中间步绝不滥用 sneak）
  const isSameColumnDrop =
    (step.kind === 'descend' || step.kind === 'fall') &&
    step.from.x === step.to.x &&
    step.from.z === step.to.z &&
    step.to.y < step.from.y;

  if (isSameColumnDrop) {
    // 贴墙微沿同列落脚：绝不按 sneak（潜行会锁在 2.22e-16 墙沿上），径直朝格心走离墙沿落回地面
    controls.forward = horizDist > 0.02;
    controls.sneak = false;
    controls.sprint = false;
    return {
      controls,
      lookTarget: horizDist > 0.02 ? { x: targetXZ.x, y: pos.y + 1.62, z: targetXZ.z } : null,
    };
  }

  const rimGuard = !inFluid && onGround
    ? checkAdjacentDeepDropRim(bot, pos, step, adapter)
    : { nearDrop: false, closeToDropEdge: false };

  const requiresTightFinalCenter =
    isFinalStep &&
    (goal.kind === 'exact' || (goal.kind === 'near' && goal.tolerance < 0.72));

  const needsFineCenter =
    !inFluid &&
    onGround &&
    !controls.jump &&
    (requiresTightFinalCenter || step.kind === 'doorway') &&
    horizDist > 0.03 &&
    horizDist <= 0.42;

  if (needsFineCenter) {
    const needCenterSneak =
      !avoidScaffoldingSneak &&
      (horizDist <= 0.3 ||
        rimGuard.nearDrop ||
        step.kind === 'doorway');
    const curYaw = readEntityNumber(bot.entity, 'yaw');
    if (curYaw !== undefined) {
      const mapped = projectWorldVectorToControls(dx, dz, curYaw, false, 0.25);
      controls.forward = mapped.forward;
      controls.back = mapped.back;
      controls.left = mapped.left;
      controls.right = mapped.right;
      controls.sneak = needCenterSneak;
      controls.sprint = false;
      return { controls, lookTarget: null };
    }
    controls.forward = horizDist > 0.05;
    controls.sneak = needCenterSneak;
    controls.sprint = false;
    return {
      controls,
      lookTarget: horizDist > 0.12 ? { x: targetXZ.x, y: pos.y + 1.62, z: targetXZ.z } : null,
    };
  }

  const climbExitNoSneak = onClimbable && (step.kind === 'ascend' || step.kind === 'traverse');
  controls.sneak =
    climbExitNoSneak || avoidScaffoldingSneak
      ? false
      : (step.kind === 'bridge' && horizDist < 0.8) || rimGuard.closeToDropEdge;

  const nextIsSprintable =
    nextStep !== undefined &&
    isGentleSprintableStep(bot, nextStep, adapter, false) &&
    stepTurnCosine(step, nextStep) >= 0.45;

  const continuousSprintReady =
    !inFluid &&
    !controls.sneak &&
    !rimGuard.nearDrop &&
    !isFinalStep &&
    !avoidScaffoldingSneak &&
    !(iceState.isHighSlip && remainingMoves <= 3) &&
    remainingMoves >= 3 &&
    isGentleSprintableStep(bot, step, adapter, onClimbable) &&
    nextIsSprintable;

  const stepLen = Math.hypot(stepDx, stepDz);
  const pastStepCenter =
    stepLen > 1e-6 &&
    (pos.x - targetXZ.x) * stepDx + (pos.z - targetXZ.z) * stepDz > -0.15 * stepLen;
  const aimXZ =
    continuousSprintReady && pastStepCenter && nextStep !== undefined
      ? { x: nextStep.to.x + 0.5, z: nextStep.to.z + 0.5 }
      : targetXZ;
  const aimHorizDist = Math.hypot(aimXZ.x - pos.x, aimXZ.z - pos.z);

  controls.forward = aimHorizDist > 0.05;
  controls.sprint = continuousSprintReady && controls.forward;

  const suppressMicroSpinLook =
    aimHorizDist <= 0.12 &&
    onGround &&
    (isUphillStep(step) || !step.allowOvershoot);

  return {
    controls,
    lookTarget:
      aimHorizDist > 0.05 && !suppressMicroSpinLook
        ? { x: aimXZ.x, y: pos.y + 1.62, z: aimXZ.z }
        : null,
  };
}

/**
 * 自研运动执行器：严格遵守切片安全检查、Baritone 控跳与 Azalea 冰面刹车模型。
 */
export class MovementExecutor implements MovementExecutorLike {
  readonly #adapter: BlockSemanticsAdapterLike;
  readonly #sliceMs: number;
  readonly #graceTicks: number;
  readonly #stopWindow: number;
  readonly #highSlipThreshold: number;

  constructor(options: MovementExecutorOptions = {}) {
    this.#adapter = options.adapter ?? new BlockSemanticsAdapter();
    const rawSlice = options.sliceMs ?? DEFAULT_SLICE_MS;
    this.#sliceMs = Number.isFinite(rawSlice)
      ? Math.max(MIN_SLICE_MS, Math.min(MAX_SLICE_MS, Math.floor(rawSlice)))
      : DEFAULT_SLICE_MS;
    const rawGrace = options.graceTicks ?? DEFAULT_GRACE_TICKS;
    this.#graceTicks = Number.isFinite(rawGrace) && rawGrace >= 0 ? rawGrace : DEFAULT_GRACE_TICKS;
    const rawWin = options.stopWindow ?? DEFAULT_ICE_STOP_WINDOW;
    this.#stopWindow = Number.isFinite(rawWin) && rawWin > 0 ? rawWin : DEFAULT_ICE_STOP_WINDOW;
    const rawSlip = options.highSlipThreshold ?? HIGH_SLIP_FRICTION_THRESHOLD;
    this.#highSlipThreshold =
      Number.isFinite(rawSlip) && rawSlip > 0 && rawSlip < 1 ? rawSlip : HIGH_SLIP_FRICTION_THRESHOLD;
  }

  async execute(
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
  ): Promise<ExecutionReport> {
    const startedMs = Date.now();
    const signal = options?.signal;
    const maxReplans =
      options?.maxReplans !== undefined && Number.isFinite(options.maxReplans)
        ? Math.max(0, Math.floor(options.maxReplans))
        : DEFAULT_MAX_REPLANS;
    const timeoutMs =
      options?.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? options.timeoutMs
        : Infinity;

    let activePlanStatus: MovePlan['status'] = plan.status;
    let completedMoves = 0;
    let totalMoves = plan.moves.length;
    let blocksDug = 0;
    let blocksPlaced = 0;
    let doorsOpened = 0;

    const buildReport = (
      outcome: ExecutionOutcome,
      extra?: { readonly reason?: string; readonly blockedAt?: BlockPos },
    ): ExecutionReport => ({
      outcome,
      ...(extra?.reason !== undefined ? { reason: extra.reason } : {}),
      finalPlanStatus: activePlanStatus,
      finalPosition: readPosition(bot),
      completedMoves,
      totalMoves,
      blocksDug,
      blocksPlaced,
      doorsOpened,
      ...(extra?.blockedAt !== undefined ? { blockedAt: extra.blockedAt } : {}),
      elapsedMs: Date.now() - startedMs,
    });

    if (signal?.aborted) {
      clearAllControls(bot);
      return buildReport('interrupted', { reason: 'aborted' });
    }

    const initialAlive = actions.checkAlive();
    if (!initialAlive.ok) {
      clearAllControls(bot);
      return buildReport(initialAlive.reason === 'recovering' ? 'interrupted' : 'invalidated', {
        reason: initialAlive.reason ?? 'not_alive',
      });
    }

    if (readPosition(bot) === null) {
      clearAllControls(bot);
      return buildReport('failure', { reason: 'position_unavailable' });
    }

    if (plan.status === 'no_path' || (plan.status === 'timeout' && plan.moves.length === 0)) {
      clearAllControls(bot);
      return buildReport(plan.status === 'timeout' ? 'timeout' : 'failure', {
        reason: plan.failureReason ?? plan.status,
      });
    }

    if (plan.moves.length === 0) {
      clearAllControls(bot);
      if (plan.status === 'success') {
        return buildReport('success');
      }
      return buildReport('failure', { reason: plan.failureReason ?? 'empty_plan' });
    }

    let pendingWaitTicks: Promise<void> | null = null;
    const waitOneSlice = async (capMs?: number): Promise<{ readonly elapsedMs: number; readonly tickResolved: boolean }> => {
      const t0 = Date.now();
      const targetSliceMs =
        capMs !== undefined && Number.isFinite(capMs)
          ? Math.max(1, Math.min(this.#sliceMs, capMs))
          : this.#sliceMs;

      if (typeof bot.waitForTicks === 'function') {
        if (pendingWaitTicks === null) {
          pendingWaitTicks = Promise.resolve(bot.waitForTicks(1)).then(
            () => {
              pendingWaitTicks = null;
            },
            () => {
              pendingWaitTicks = null;
            },
          );
        }
        const waitCap = capMs !== undefined && Number.isFinite(capMs) ? Math.max(1, Math.min(MAX_SLICE_MS, capMs)) : MAX_SLICE_MS;
        await Promise.race([pendingWaitTicks, waitAbortable(waitCap, signal)]);
        const tickResolved = pendingWaitTicks === null;
        const elapsed = Date.now() - t0;
        if (tickResolved && !signal?.aborted && actions.checkAlive().ok && elapsed < MIN_SLICE_MS) {
          const remainWait = targetSliceMs - elapsed;
          if (remainWait > 0) {
            await waitAbortable(remainWait, signal);
          }
        }
        return { elapsedMs: Math.max(1, Date.now() - t0), tickResolved };
      }

      await waitAbortable(targetSliceMs, signal);
      return { elapsedMs: Math.max(1, Date.now() - t0), tickResolved: false };
    };

    const checkHalt = (): { readonly outcome: ExecutionOutcome; readonly reason: string } | null => {
      if (signal?.aborted) {
        return { outcome: 'interrupted', reason: 'aborted' };
      }
      const alive = actions.checkAlive();
      if (!alive.ok) {
        return {
          outcome: alive.reason === 'recovering' ? 'interrupted' : 'invalidated',
          reason: alive.reason ?? 'halted',
        };
      }
      return null;
    };

    let activeGoal: PathGoal = goal;
    let activeMoves: readonly PlannedMove[] = plan.moves;
    let stepIdx = 0;
    let blockOpsDone = false;
    let stepActiveTicks = 0;
    let activeElapsedMs = 0;
    let replansUsed = 0;
    let prevPos: Vec3Like | null = readPosition(bot);
    let lastSampleTicks = 1;
    const pendingPatchBacks: Array<{ pos: BlockPos; itemName: string }> = [];
    const pendingGateCloses: Array<{
      pos: BlockPos;
      openedBySelf: boolean;
      openedFromPos: Vec3Like;
      passedThrough: boolean;
    }> = [];

    const trackFenceGateForClose = (
      rawPos: BlockPos,
      openedBySelf: boolean,
      fromPos: Vec3Like,
      passedThrough: boolean,
    ): void => {
      const pos: BlockPos = {
        x: Math.floor(rawPos.x),
        y: Math.floor(rawPos.y),
        z: Math.floor(rawPos.z),
      };
      const existing = pendingGateCloses.find(
        (entry) => entry.pos.x === pos.x && entry.pos.y === pos.y && entry.pos.z === pos.z,
      );
      if (existing !== undefined) {
        if (openedBySelf) {
          existing.openedBySelf = true;
        }
        if (passedThrough) {
          existing.passedThrough = true;
        }
        return;
      }
      pendingGateCloses.push({
        pos,
        openedBySelf,
        openedFromPos: { x: fromPos.x, y: fromPos.y, z: fromPos.z },
        passedThrough,
      });
    };

    const observeNearbySelfOpenedGates = (center: BlockPos, fromPos: Vec3Like): void => {
      if (typeof bot.blockAt !== 'function' || typeof actions.isSelfOpenedGate !== 'function') return;
      const bx = Math.floor(center.x);
      const by = Math.floor(center.y);
      const bz = Math.floor(center.z);
      const offsets: readonly (readonly [number, number])[] = [
        [0, 0],
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ];
      for (const [ox, oz] of offsets) {
        for (const oy of [-1, 0, 1] as const) {
          const cell: BlockPos = { x: bx + ox, y: by + oy, z: bz + oz };
          if (actions.isSelfOpenedGate(cell) !== true) continue;
          const read = this.#adapter.readAt(bot, cell);
          if (
            read.block !== null &&
            isFenceGateBlockName(read.semantics.name) &&
            read.semantics.doorOpen === true
          ) {
            trackFenceGateForClose(cell, true, fromPos, ox === 0 && oz === 0);
          }
        }
      }
    };

    const observeTraversedFenceGate = (step: PlannedMove): void => {
      if (typeof bot.blockAt !== 'function') return;
      const fromCenter: Vec3Like = {
        x: step.from.x + 0.5,
        y: step.from.y,
        z: step.from.z + 0.5,
      };
      for (const cell of [step.from, step.to] as const) {
        const read = this.#adapter.readAt(bot, cell);
        if (
          read.block !== null &&
          isFenceGateBlockName(read.semantics.name) &&
          read.semantics.doorOpen === true
        ) {
          const selfOpened = actions.isSelfOpenedGate?.(cell) === true;
          trackFenceGateForClose(cell, selfOpened, fromCenter, true);
        }
      }
      observeNearbySelfOpenedGates(step.from, fromCenter);
    };

    if (prevPos !== null) {
      observeNearbySelfOpenedGates(
        { x: Math.floor(prevPos.x), y: Math.floor(prevPos.y), z: Math.floor(prevPos.z) },
        prevPos,
      );
    }

    const flushPendingGateCloses = async (opts: {
      readonly isFinalFlush: boolean;
    }): Promise<void> => {
      if (pendingGateCloses.length === 0) return;
      if (actions.canPause?.() === true) return;
      if (checkHalt() !== null) return;
      const curPos = readPosition(bot);
      if (curPos === null) return;

      let clearedControls = false;
      for (let i = 0; i < pendingGateCloses.length; ) {
        if (checkHalt() !== null) return;
        const entry = pendingGateCloses[i]!;
        const cx = entry.pos.x + 0.5;
        const cy = entry.pos.y + 0.5;
        const cz = entry.pos.z + 0.5;
        const dist3d = Math.hypot(curPos.x - cx, curPos.y - entry.pos.y, curPos.z - cz);

        if (dist3d > 5.0) {
          pendingGateCloses.splice(i, 1);
          continue;
        }

        const selfClear = isSelfClearOfFenceGateCoreXZ(curPos, entry.pos);
        if (
          !selfClear ||
          (curPos.x - cx) * (entry.openedFromPos.x - cx) +
            (curPos.z - cz) * (entry.openedFromPos.z - cz) <
            -0.05
        ) {
          entry.passedThrough = true;
        }

        const readyToClose =
          dist3d <= 4.5 &&
          Math.abs(curPos.y - entry.pos.y) <= 2.5 &&
          selfClear &&
          (entry.passedThrough || (opts.isFinalFlush && entry.openedBySelf));

        if (!readyToClose) {
          i += 1;
          continue;
        }

        const liveRead = this.#adapter.readAt(bot, entry.pos);
        if (
          liveRead.block === null ||
          !isFenceGateBlockName(liveRead.semantics.name) ||
          liveRead.semantics.doorOpen !== true
        ) {
          pendingGateCloses.splice(i, 1);
          continue;
        }

        if (shouldHoldGateOpenForOtherPlayer(bot, entry.pos, entry.openedFromPos)) {
          if (opts.isFinalFlush) {
            pendingGateCloses.splice(i, 1);
          } else {
            i += 1;
          }
          continue;
        }

        pendingGateCloses.splice(i, 1);

        if (!clearedControls) {
          clearAllControls(bot);
          clearedControls = true;
        }
        try {
          await lookAtCoords(bot, curPos, { x: cx, y: cy, z: cz }, signal);
          if (checkHalt() !== null) return;
          await actions.openDoor(entry.pos, { desiredOpen: false });
        } catch {
          /* best-effort：自动关栅栏门失败静默忽略，绝不导致主导航失败 */
        }
      }
    };

    const flushPendingPatchBacks = async (): Promise<void> => {
      if (pendingPatchBacks.length === 0) return;
      if (actions.canPause?.() === true) return;
      const curPos = readPosition(bot);
      if (curPos === null) return;

      // 自底向上排序，保证双层墙体先补下格再补上格
      pendingPatchBacks.sort((a, b) => a.pos.y - b.pos.y);

      let clearedControls = false;
      for (let i = 0; i < pendingPatchBacks.length; ) {
        if (checkHalt() !== null) return;
        const entry = pendingPatchBacks[i]!;
        const cx = entry.pos.x + 0.5;
        const cy = entry.pos.y + 0.5;
        const cz = entry.pos.z + 0.5;
        const horizDist = Math.hypot(curPos.x - cx, curPos.z - cz);
        const dist3d = Math.hypot(curPos.x - cx, curPos.y - cy, curPos.z - cz);

        if (dist3d > 5.5) {
          pendingPatchBacks.splice(i, 1);
          continue;
        }

        if (horizDist >= 1.35 && dist3d <= 4.2 && Math.abs(curPos.y - entry.pos.y) <= 2.5) {
          pendingPatchBacks.splice(i, 1);
          const read = this.#adapter.readAt(bot, entry.pos);
          if (read.block !== null && !read.semantics.isAir && !read.semantics.isPassable) {
            continue;
          }
          if (!clearedControls) {
            clearAllControls(bot);
            clearedControls = true;
          }
          try {
            const placeRes = await actions.placeBlock(entry.pos, [entry.itemName]);
            if (placeRes.ok) {
              blocksPlaced += 1;
            }
          } catch {
            /* best-effort：回填失败静默忽略，绝不导致主导航失败 */
          }
          continue;
        }

        i += 1;
      }
    };

    const tryReplan = async (
      failureOutcome: 'blocked' | 'stuck',
      reason: string,
      blockedPos: BlockPos,
      failedStep?: PlannedMove,
    ): Promise<ExecutionReport | 'replanned'> => {
      clearAllControls(bot);
      const curPos = readPosition(bot);
      if (curPos === null) {
        return buildReport('failure', { reason: 'position_unavailable', blockedAt: blockedPos });
      }
      if (typeof options?.replan === 'function' && replansUsed < maxReplans) {
        replansUsed += 1;
        const nextPlan = options.replan(curPos, {
          reason,
          blockedPos,
          ...(failedStep !== undefined ? { failedStep } : {}),
        });
        const haltedAfterReplan = checkHalt();
        if (haltedAfterReplan !== null) {
          return buildReport(haltedAfterReplan.outcome, { reason: haltedAfterReplan.reason });
        }
        if (
          nextPlan !== null &&
          (nextPlan.status === 'success' ||
            ((nextPlan.status === 'partial' || nextPlan.status === 'timeout') && nextPlan.moves.length > 0))
        ) {
          activePlanStatus = nextPlan.status;
          if (nextPlan.moves.length === 0) {
            totalMoves = completedMoves;
            await flushPendingPatchBacks();
            await flushPendingGateCloses({ isFinalFlush: true });
            return buildReport('success');
          }
          activeMoves = nextPlan.moves;
          stepIdx = 0;
          totalMoves = completedMoves + activeMoves.length;
          blockOpsDone = false;
          stepActiveTicks = 0;
          prevPos = readPosition(bot);
          return 'replanned';
        }
      }
      await flushPendingGateCloses({ isFinalFlush: true });
      return buildReport(failureOutcome, { reason, blockedAt: blockedPos });
    };

    const runBlockOp = async (
      step: PlannedMove,
      op: PlannedBlockOp,
    ): Promise<{ readonly ok: true } | { readonly ok: false; readonly halted?: ExecutionOutcome; readonly reason: string }> => {
      const preHalt = checkHalt();
      if (preHalt !== null) {
        return { ok: false, halted: preHalt.outcome, reason: preHalt.reason };
      }

      while (actions.canPause?.() === true) {
        clearAllControls(bot);
        await waitOneSlice();
        const pauseHalt = checkHalt();
        if (pauseHalt !== null) {
          return { ok: false, halted: pauseHalt.outcome, reason: pauseHalt.reason };
        }
      }

      const posNow = readPosition(bot);
      if (posNow === null) {
        return { ok: false, reason: 'position_unavailable' };
      }

      if (op.kind === 'open_door') {
        const wantOpen = op.desiredOpen !== false;
        const read = this.#adapter.readAt(bot, op.pos);
        if (read.block !== null && read.semantics.isDoorLike && read.semantics.doorOpen === wantOpen) {
          return { ok: true };
        }
        await lookAtCoords(bot, posNow, { x: op.pos.x + 0.5, y: op.pos.y + 0.5, z: op.pos.z + 0.5 }, signal);
        const postLookHalt = checkHalt();
        if (postLookHalt !== null) {
          return { ok: false, halted: postLookHalt.outcome, reason: postLookHalt.reason };
        }
        const res = wantOpen
          ? await actions.openDoor(op.pos)
          : await actions.openDoor(op.pos, { desiredOpen: false });
        const postOpHalt = checkHalt();
        if (postOpHalt !== null) {
          return { ok: false, halted: postOpHalt.outcome, reason: postOpHalt.reason };
        }
        if (!res.ok) {
          return { ok: false, reason: res.reason ?? 'open_door_failed' };
        }
        doorsOpened += 1;
        if (wantOpen && isFenceGateBlockName(read.semantics.name || op.expectedBlockName || '')) {
          trackFenceGateForClose(op.pos, true, posNow, false);
        }
        return { ok: true };
      }

      if (op.kind === 'break') {
        const read = this.#adapter.readAt(bot, op.pos);
        if (
          read.block !== null &&
          (read.semantics.isAir || read.semantics.isSwimmableWater || read.semantics.isBubbleColumn)
        ) {
          return { ok: true };
        }
        await lookAtCoords(bot, posNow, { x: op.pos.x + 0.5, y: op.pos.y + 0.5, z: op.pos.z + 0.5 }, signal);
        const postLookHalt = checkHalt();
        if (postLookHalt !== null) {
          return { ok: false, halted: postLookHalt.outcome, reason: postLookHalt.reason };
        }
        const digMode = step.kind === 'water_pillar_up' ? 'water_ice_escape' : 'pathing';
        const res = await actions.digBlock(op.pos, { mode: digMode });
        const postOpHalt = checkHalt();
        if (postOpHalt !== null) {
          return { ok: false, halted: postOpHalt.outcome, reason: postOpHalt.reason };
        }
        if (!res.ok) {
          return { ok: false, reason: res.reason ?? 'dig_block_failed' };
        }
        blocksDug += 1;
        if (op.patchBackOwnBlueprint === true) {
          const itemName =
            typeof op.expectedBlockName === 'string' ? op.expectedBlockName.trim() : '';
          if (
            itemName !== '' &&
            itemName !== 'air' &&
            itemName !== 'cave_air' &&
            itemName !== 'void_air'
          ) {
            const bpos: BlockPos = {
              x: Math.floor(op.pos.x),
              y: Math.floor(op.pos.y),
              z: Math.floor(op.pos.z),
            };
            const exists = pendingPatchBacks.some(
              (entry) =>
                entry.pos.x === bpos.x && entry.pos.y === bpos.y && entry.pos.z === bpos.z,
            );
            if (!exists) {
              pendingPatchBacks.push({ pos: bpos, itemName });
            }
          }
        }
        return { ok: true };
      }

      // op.kind === 'place'
      const read = this.#adapter.readAt(bot, op.pos);
      if (read.block !== null && (read.semantics.isSolidFloor || read.semantics.isStandable)) {
        return { ok: true };
      }

      const items = op.itemNames ?? [];
      const pillarJumpPlace =
        step.kind === 'pillar' && isPlaceOpOverlappingSelf(posNow, op.pos);

      if (pillarJumpPlace) {
        let curP = posNow;
        for (let ci = 0; ci < 6; ci += 1) {
          const cdx = op.pos.x + 0.5 - curP.x;
          const cdz = op.pos.z + 0.5 - curP.z;
          if (Math.abs(cdx) <= 0.22 && Math.abs(cdz) <= 0.22) break;
          await lookAtCoords(bot, curP, { x: op.pos.x + 0.5, y: curP.y + 1.62, z: op.pos.z + 0.5 }, signal);
          const cHalt = checkHalt();
          if (cHalt !== null) {
            clearAllControls(bot);
            return { ok: false, halted: cHalt.outcome, reason: cHalt.reason };
          }
          bot.setControlState?.('forward', true);
          bot.setControlState?.('sneak', true);
          await waitOneSlice();
          const postCHalt = checkHalt();
          if (postCHalt !== null) {
            clearAllControls(bot);
            return { ok: false, halted: postCHalt.outcome, reason: postCHalt.reason };
          }
          const nextP = readPosition(bot);
          if (nextP === null) break;
          curP = nextP;
        }
        clearAllControls(bot);
        const readyPos = readPosition(bot) ?? curP;
        await lookAtCoords(bot, readyPos, { x: op.pos.x + 0.5, y: op.pos.y, z: op.pos.z + 0.5 }, signal);
        const postLookHalt = checkHalt();
        if (postLookHalt !== null) {
          return { ok: false, halted: postLookHalt.outcome, reason: postLookHalt.reason };
        }
        bot.setControlState?.('jump', true);
        let prevJumpY = posNow.y;
        let unchangedSlices = 0;
        for (let i = 0; i < 10; i += 1) {
          await waitOneSlice();
          const jumpHalt = checkHalt();
          if (jumpHalt !== null) {
            return { ok: false, halted: jumpHalt.outcome, reason: jumpHalt.reason };
          }
          const p = readPosition(bot);
          if (p === null) break;
          if (p.y >= op.pos.y + 1.0) break;
          if (Math.abs(p.y - prevJumpY) < 1e-4) {
            unchangedSlices += 1;
            if (unchangedSlices >= 4) break;
          } else {
            unchangedSlices = 0;
          }
          prevJumpY = p.y;
        }
        const res = await actions.placeBlock(op.pos, items);
        bot.setControlState?.('jump', false);
        const postOpHalt = checkHalt();
        if (postOpHalt !== null) {
          return { ok: false, halted: postOpHalt.outcome, reason: postOpHalt.reason };
        }
        if (!res.ok) {
          return { ok: false, reason: res.reason ?? 'place_block_failed' };
        }
        blocksPlaced += 1;
        return { ok: true };
      }

      bot.setControlState?.('sneak', true);
      await lookAtCoords(bot, posNow, { x: op.pos.x + 0.5, y: op.pos.y + 0.5, z: op.pos.z + 0.5 }, signal);
      const postLookHalt = checkHalt();
      if (postLookHalt !== null) {
        return { ok: false, halted: postLookHalt.outcome, reason: postLookHalt.reason };
      }
      const res = await actions.placeBlock(op.pos, items);
      bot.setControlState?.('sneak', false);
      const postOpHalt = checkHalt();
      if (postOpHalt !== null) {
        return { ok: false, halted: postOpHalt.outcome, reason: postOpHalt.reason };
      }
      if (!res.ok) {
        return { ok: false, reason: res.reason ?? 'place_block_failed' };
      }
      blocksPlaced += 1;
      return { ok: true };
    };

    let preserveLadderOnExit = false;
    try {
      while (true) {
        while (stepIdx < activeMoves.length) {
          const halted = checkHalt();
          if (halted !== null) {
            clearAllControls(bot);
            return buildReport(halted.outcome, { reason: halted.reason });
          }

          if (actions.canPause?.() === true) {
            clearControlsPreservingLadderHold(bot);
            await waitOneSlice();
            prevPos = readPosition(bot);
            continue;
          }

          if (activeElapsedMs >= timeoutMs) {
            preserveLadderOnExit = true;
            clearControlsPreservingLadderHold(bot);
            await flushPendingGateCloses({ isFinalFlush: true });
            const curStep = activeMoves[stepIdx];
            return buildReport('timeout', {
              reason: 'execution_timeout',
              ...(curStep !== undefined ? { blockedAt: curStep.to } : {}),
            });
          }

          const step = activeMoves[stepIdx];
          if (step === undefined) break;

          // 1. 前置方块操作（开门 / 挖掘 / 放块）
          if (!blockOpsDone) {
            let replannedInOp = false;
            if (step.blockOps.length > 0) {
              clearControlsPreservingLadderHold(bot);
              for (const op of step.blockOps) {
                const opRes = await runBlockOp(step, op);
                if (!opRes.ok) {
                  clearAllControls(bot);
                  if (opRes.halted !== undefined) {
                    return buildReport(opRes.halted, { reason: opRes.reason });
                  }
                  const replanRes = await tryReplan('blocked', opRes.reason, op.pos, step);
                  if (replanRes === 'replanned') {
                    replannedInOp = true;
                    break;
                  }
                  return replanRes;
                }
              }
            }
            if (replannedInOp) {
              continue;
            }
            blockOpsDone = true;
          }

          const curPos = readPosition(bot);
          if (curPos === null) {
            clearAllControls(bot);
            return buildReport('failure', { reason: 'position_unavailable', blockedAt: step.to });
          }

          // 1.5 动态目标位移时无刹车平滑切换新路径（绝不 clearAllControls，亦不消耗 replansUsed）
          if (
            typeof options?.checkTargetShiftReplan === 'function' &&
            step.blockOps.length === 0 &&
            step.kind !== 'parkour' &&
            step.kind !== 'pillar' &&
            step.kind !== 'water_pillar_up'
          ) {
            const shifted = options.checkTargetShiftReplan(curPos);
            const postShiftHalt = checkHalt();
            if (postShiftHalt !== null) {
              clearAllControls(bot);
              return buildReport(postShiftHalt.outcome, { reason: postShiftHalt.reason });
            }
            if (
              shifted !== null &&
              (shifted.plan.status === 'success' ||
                ((shifted.plan.status === 'partial' || shifted.plan.status === 'timeout') &&
                  shifted.plan.moves.length > 0))
            ) {
              activePlanStatus = shifted.plan.status;
              if (shifted.goal !== undefined) {
                activeGoal = shifted.goal;
              }
              if (shifted.plan.moves.length === 0) {
                totalMoves = completedMoves;
                await flushPendingPatchBacks();
                await flushPendingGateCloses({ isFinalFlush: true });
                preserveLadderOnExit = true;
                clearControlsPreservingLadderHold(bot);
                return buildReport('success');
              }
              activeMoves = shifted.plan.moves;
              stepIdx = 0;
              totalMoves = completedMoves + activeMoves.length;
              blockOpsDone = false;
              stepActiveTicks = 0;
              prevPos = curPos;
              continue;
            }
          }

          const vel = resolveVelocity(bot, curPos, prevPos, lastSampleTicks);
          const inFluid = isBodyInFluid(bot, curPos, this.#adapter);
          const onGround = isEntityOnGround(bot, curPos, this.#adapter);

          // 2. 未来非放置步前瞻跳步（避免滑行/水流跳过当前格后回拐）
          let advancedByStepOrLookahead = false;
          if (canLookaheadSkip(step)) {
            const maxLook = Math.min(activeMoves.length - 1, stepIdx + MAX_LOOKAHEAD_STEPS);
            for (let j = maxLook; j > stepIdx; j -= 1) {
              let pathClear = true;
              for (let k = stepIdx; k <= j; k += 1) {
                const cand = activeMoves[k];
                if (cand === undefined || !canLookaheadSkip(cand)) {
                  pathClear = false;
                  break;
                }
              }
              if (!pathClear) continue;
              const futureStep = activeMoves[j];
              if (futureStep === undefined) continue;
              const futureIsFinal = j === activeMoves.length - 1;
              if (
                isStepSatisfied({
                  bot,
                  pos: curPos,
                  vel,
                  step: futureStep,
                  nextStep: activeMoves[j + 1],
                  goal: activeGoal,
                  isFinalStep: futureIsFinal,
                  inFluid,
                  onGround,
                  adapter: this.#adapter,
                  stopWindow: this.#stopWindow,
                  highSlipThreshold: this.#highSlipThreshold,
                })
              ) {
                for (let tIdx = stepIdx; tIdx <= j; tIdx += 1) {
                  const traversedStep = activeMoves[tIdx];
                  if (traversedStep !== undefined) {
                    observeTraversedFenceGate(traversedStep);
                  }
                }
                const skippedCount = j - stepIdx + 1;
                completedMoves += skippedCount;
                stepIdx = j + 1;
                blockOpsDone = false;
                stepActiveTicks = 0;
                options?.onStepProgress?.(curPos, Math.max(0, completedMoves - 1));
                advancedByStepOrLookahead = true;
                break;
              }
              // 若命中了终步位置但尚需末节点刹车，切入终步本身但不跳过终步
              if (futureIsFinal) {
                const targetXZ = stepTargetXZ(futureStep, activeGoal, true, true);
                if (
                  Math.abs(curPos.x - targetXZ.x) < 0.35 &&
                  Math.abs(curPos.z - targetXZ.z) < 0.35 &&
                  playerFeetYOf(curPos) === futureStep.to.y
                ) {
                  for (let tIdx = stepIdx; tIdx < j; tIdx += 1) {
                    const traversedStep = activeMoves[tIdx];
                    if (traversedStep !== undefined) {
                      observeTraversedFenceGate(traversedStep);
                    }
                  }
                  completedMoves += j - stepIdx;
                  stepIdx = j;
                  blockOpsDone = false;
                  stepActiveTicks = 0;
                  options?.onStepProgress?.(curPos, Math.max(0, completedMoves));
                  advancedByStepOrLookahead = true;
                  break;
                }
              }
            }
          }
          if (advancedByStepOrLookahead) {
            await flushPendingPatchBacks();
            await flushPendingGateCloses({ isFinalFlush: false });
            continue;
          }

          // 3. 当前步完成判定 -> 完成当拍立刻切入下一步（无冗余睡眠）
          const isFinalStep = stepIdx === activeMoves.length - 1;
          if (
            isStepSatisfied({
              bot,
              pos: curPos,
              vel,
              step,
              nextStep: activeMoves[stepIdx + 1],
              goal: activeGoal,
              isFinalStep,
              inFluid,
              onGround,
              adapter: this.#adapter,
              stopWindow: this.#stopWindow,
              highSlipThreshold: this.#highSlipThreshold,
            })
          ) {
            observeTraversedFenceGate(step);
            completedMoves += 1;
            options?.onStepProgress?.(curPos, stepIdx);
            stepIdx += 1;
            blockOpsDone = false;
            stepActiveTicks = 0;
            await flushPendingPatchBacks();
            await flushPendingGateCloses({ isFinalFlush: false });
            continue;
          }

          // 4. 新障碍检测（动态出现不可穿阻挡时触发 replan 或诚实报 blocked）
          const obstaclePos = detectBlockedObstacle(bot, step, curPos, this.#adapter);
          if (obstaclePos !== null) {
            const replanRes = await tryReplan('blocked', 'obstacle_in_path', obstaclePos, step);
            if (replanRes === 'replanned') {
              continue;
            }
            return replanRes;
          }

          if (step.kind === 'parkour' && curPos.y < Math.min(step.from.y, step.to.y) - 1.5) {
            const replanRes = await tryReplan('stuck', 'parkour_fell', step.to, step);
            if (replanRes === 'replanned') {
              continue;
            }
            return replanRes;
          }

          // 5. 单步超时检测（step.cost + graceTicks，canPause 期间已暂停）
          const stepBudgetTicks = Math.max(10, step.cost + this.#graceTicks);
          if (stepActiveTicks > stepBudgetTicks) {
            const replanRes = await tryReplan('stuck', 'step_timeout', step.to, step);
            if (replanRes === 'replanned') {
              continue;
            }
            return replanRes;
          }

          // 6. 计算本切片控制量与视角
          const nextStep = activeMoves[stepIdx + 1];
          const { controls, lookTarget } = computeStepControls({
            bot,
            pos: curPos,
            vel,
            step,
            nextStep,
            remainingMoves: activeMoves.length - stepIdx,
            stepActiveTicks,
            goal: activeGoal,
            inFluid,
            onGround,
            adapter: this.#adapter,
            stopWindow: this.#stopWindow,
            highSlipThreshold: this.#highSlipThreshold,
          });

          if (lookTarget !== null) {
            const curYaw = readEntityNumber(bot.entity, 'yaw');
            const ldx = lookTarget.x - curPos.x;
            const ldz = lookTarget.z - curPos.z;
            if (curYaw !== undefined && Math.hypot(ldx, ldz) > 1e-6) {
              const targetYaw = Math.atan2(-ldx, -ldz);
              if (Math.abs(normalizeAngleRad(targetYaw - curYaw)) > 1.05) {
                bot.setControlState?.('forward', false);
                bot.setControlState?.('sprint', false);
              }
            }
            await lookAtCoords(bot, curPos, lookTarget, signal);
            const postLookHalt = checkHalt();
            if (postLookHalt !== null) {
              clearAllControls(bot);
              return buildReport(postLookHalt.outcome, { reason: postLookHalt.reason });
            }
          }

          applyControls(bot, controls);

          // 7. 切片等待（20–50ms）
          const remainBudgetMs = Number.isFinite(timeoutMs) ? Math.max(1, timeoutMs - activeElapsedMs) : undefined;
          const { elapsedMs: sliceElapsedMs, tickResolved } = await waitOneSlice(remainBudgetMs);

          if (actions.canPause?.() !== true) {
            const tickDelta = tickResolved ? 1 : Math.max(0.4, sliceElapsedMs / 50);
            stepActiveTicks += tickDelta;
            activeElapsedMs += sliceElapsedMs;
            lastSampleTicks = tickDelta;
          }
          prevPos = curPos;
        }

        // 8. 终态干地校验（near + requireDryLand，兼容 ±0.3 碰撞箱踏上干岸边缘）
        if (activeGoal.kind === 'near' && activeGoal.requireDryLand === true && typeof bot.blockAt === 'function') {
          const endPos = readPosition(bot);
          if (endPos !== null) {
            const endInFluid = isBodyInFluid(bot, endPos, this.#adapter);
            let hasDryFootprint = false;
            if (!endInFluid) {
              const eps = 1e-3;
              const fx0 = Math.floor(endPos.x - PLAYER_HALF_WIDTH + eps);
              const fx1 = Math.floor(endPos.x + PLAYER_HALF_WIDTH - eps);
              const fz0 = Math.floor(endPos.z - PLAYER_HALF_WIDTH + eps);
              const fz1 = Math.floor(endPos.z + PLAYER_HALF_WIDTH - eps);
              const fy = Math.floor(endPos.y - 0.1);
              outer: for (let fx = fx0; fx <= fx1; fx += 1) {
                for (let fz = fz0; fz <= fz1; fz += 1) {
                  const r = this.#adapter.readAt(bot, { x: fx, y: fy, z: fz });
                  if (r.block !== null && !r.semantics.isFluid && r.semantics.isStandable) {
                    hasDryFootprint = true;
                    break outer;
                  }
                }
              }
            }
            if (endInFluid || !hasDryFootprint) {
              const failPos: BlockPos = {
                x: Math.floor(endPos.x),
                y: Math.floor(endPos.y),
                z: Math.floor(endPos.z),
              };
              const replanRes = await tryReplan('blocked', 'require_dry_land_not_met', failPos);
              if (replanRes === 'replanned') {
                continue;
              }
              return replanRes;
            }
          }
        }
        break;
      }

      await flushPendingPatchBacks();
      await flushPendingGateCloses({ isFinalFlush: true });
      preserveLadderOnExit = true;
      clearControlsPreservingLadderHold(bot);
      return buildReport('success');
    } finally {
      if (preserveLadderOnExit) {
        clearControlsPreservingLadderHold(bot);
      } else {
        clearAllControls(bot);
      }
    }
  }
}

/** 创建默认配置的自研运动执行器。 */
export function createMovementExecutor(options?: MovementExecutorOptions): MovementExecutor {
  return new MovementExecutor(options);
}
