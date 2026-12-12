/**
 * Cerebellum v2 Layer 4 · 冰面末节点滑行抑制与刹车状态计算（移植 Azalea 末节点刹车模型）。
 *
 * 原理：
 *   1. 通过 `BlockSemanticsAdapter` 读取脚下支撑方块摩擦系数 `μ`
 *      （普通方块 `0.6`、冰/浮冰/霜冰 `0.98`、蓝冰 `0.989`），
 *      计算滑行预测系数 `scale = 0.4 / Math.max(0.01, 1 - μ)`
 *      （普通 `1x`、普通冰 `20x`、蓝冰 `36.36x`）；
 *   2. 计算预测偏差：
 *      `predictedOffsetX = Math.abs(pos.x - (target.x + 0.5) + vel.x * scale)`（Z 同理）；
 *   3. 在高滑移冰面末节点（`μ >= 0.9` 且偏移超 `0.2`）指令收起前推，
 *      按住 `sneak`（利用 MC 潜行边缘保护防滑落悬崖）并结合实际惯性滑行距离施加反向微刹，
 *      直到进入 `withinStopWindow`（当前偏移与预测偏移均 `< 0.2` 且在地面或水中）才放行完成。
 */

import { BlockSemanticsAdapter } from '../adapter/index.js';
import type {
  BlockPos,
  BlockSemanticsAdapterLike,
  McBotLike,
  Vec3Like,
} from '../types.js';

/** 默认高滑移冰面摩擦阈值（普通为 0.6，冰为 0.98，蓝冰为 0.989）。 */
export const HIGH_SLIP_FRICTION_THRESHOLD = 0.9;

/** 默认末节点停稳容差窗口（方块中心 ±0.2 格）。 */
export const DEFAULT_ICE_STOP_WINDOW = 0.2;

const DEFAULT_FRICTION = 0.6;
const PLAYER_HALF_WIDTH = 0.3;
const DEFAULT_ADAPTER = new BlockSemanticsAdapter();

export interface IceBrakeInput {
  readonly bot: McBotLike;
  readonly pos: Vec3Like;
  readonly vel: Vec3Like;
  readonly target: BlockPos;
  readonly isFinalStep?: boolean;
  readonly onGround?: boolean;
  readonly inWater?: boolean;
  readonly adapter?: BlockSemanticsAdapterLike;
  readonly stopWindow?: number;
  readonly highSlipThreshold?: number;
}

export interface IceBrakeState {
  readonly friction: number;
  readonly scale: number;
  readonly isHighSlip: boolean;
  readonly currentOffsetX: number;
  readonly currentOffsetZ: number;
  readonly predictedOffsetX: number;
  readonly predictedOffsetZ: number;
  readonly signedPredictedX: number;
  readonly signedPredictedZ: number;
  readonly withinStopWindow: boolean;
  readonly shouldBrake: boolean;
  readonly releaseForward: boolean;
  readonly holdSneak: boolean;
  readonly reverseBrake: boolean;
  /** 世界坐标系 XZ 期望微调/反向刹车矢量，供执行器投影到自身朝向键位。 */
  readonly desiredThrustX: number;
  readonly desiredThrustZ: number;
}

interface AxisBrakeDecision {
  readonly releaseForward: boolean;
  readonly holdSneak: boolean;
  readonly reverseBrake: boolean;
  readonly thrust: number;
  readonly needsBrake: boolean;
}

function readEntityBool(entity: unknown, key: string): boolean | undefined {
  if (entity === null || entity === undefined || typeof entity !== 'object') {
    return undefined;
  }
  const val = Reflect.get(entity, key);
  return typeof val === 'boolean' ? val : undefined;
}

function resolveSupportFriction(
  bot: McBotLike,
  pos: Vec3Like,
  adapter: BlockSemanticsAdapterLike,
): number {
  if (typeof bot.blockAt !== 'function') {
    return DEFAULT_FRICTION;
  }

  const cx = Math.floor(pos.x);
  const cz = Math.floor(pos.z);

  const probeYNear = Math.floor(pos.y - 0.05);
  const near = adapter.readAt(bot, { x: cx, y: probeYNear, z: cz });
  if (near.block !== null && (near.semantics.isSolidFloor || near.semantics.isStandable)) {
    return near.semantics.friction;
  }

  const probeYBelow = Math.floor(pos.y - 1 + 1e-5);
  const below = adapter.readAt(bot, { x: cx, y: probeYBelow, z: cz });
  if (below.block !== null && (below.semantics.isSolidFloor || below.semantics.isStandable)) {
    return below.semantics.friction;
  }

  // 若中心点刚好跨出格缘，扫描 ±0.3 足部包络覆盖格的最大摩擦系数
  const eps = 1e-6;
  const x0 = Math.floor(pos.x - PLAYER_HALF_WIDTH + eps);
  const x1 = Math.floor(pos.x + PLAYER_HALF_WIDTH - eps);
  const z0 = Math.floor(pos.z - PLAYER_HALF_WIDTH + eps);
  const z1 = Math.floor(pos.z + PLAYER_HALF_WIDTH - eps);

  let maxFriction: number | null = null;
  for (const probeY of [probeYNear, probeYBelow]) {
    for (let px = x0; px <= x1; px += 1) {
      for (let pz = z0; pz <= z1; pz += 1) {
        const read = adapter.readAt(bot, { x: px, y: probeY, z: pz });
        if (read.block !== null && (read.semantics.isSolidFloor || read.semantics.isStandable)) {
          maxFriction =
            maxFriction === null ? read.semantics.friction : Math.max(maxFriction, read.semantics.friction);
        }
      }
    }
    if (maxFriction !== null) {
      return maxFriction;
    }
  }

  return DEFAULT_FRICTION;
}

function inferOnGround(
  bot: McBotLike,
  pos: Vec3Like,
  adapter: BlockSemanticsAdapterLike,
): boolean {
  const explicit = readEntityBool(bot.entity, 'onGround');
  if (explicit !== undefined) return explicit;
  if (typeof bot.blockAt !== 'function') return true;

  const cx = Math.floor(pos.x);
  const cz = Math.floor(pos.z);
  for (const probeY of [Math.floor(pos.y - 0.05), Math.floor(pos.y - 1 + 1e-5)]) {
    const read = adapter.readAt(bot, { x: cx, y: probeY, z: cz });
    if (read.block !== null && (read.semantics.isSolidFloor || read.semantics.isStandable)) {
      const topY = probeY + read.semantics.topSurfaceOffset;
      if (Math.abs(pos.y - topY) <= 0.12) {
        return true;
      }
    }
  }
  return false;
}

function inferInWater(
  bot: McBotLike,
  pos: Vec3Like,
  adapter: BlockSemanticsAdapterLike,
): boolean {
  if (typeof bot.blockAt === 'function') {
    const cx = Math.floor(pos.x);
    const cz = Math.floor(pos.z);
    const lowY = Math.floor(pos.y + 0.401);
    const highY = Math.floor(pos.y + 1.399);
    for (let py = lowY; py <= highY; py += 1) {
      const read = adapter.readAt(bot, { x: cx, y: py, z: cz });
      if (read.block !== null && read.semantics.isFluid) {
        return true;
      }
    }
    return false;
  }
  return (
    readEntityBool(bot.entity, 'isInWater') === true ||
    readEntityBool(bot.entity, 'isInLava') === true
  );
}

function evaluateAxisBraking(
  signedErr: number,
  velComp: number,
  scale: number,
  friction: number,
  stopWindow: number,
): AxisBrakeDecision {
  const inertia = Math.min(0.99, Math.max(0.1, friction * 0.91));
  const coastScale = 1 / Math.max(0.01, 1 - inertia);
  const coastErr = signedErr + velComp * coastScale;
  const predErr = signedErr + velComp * scale;
  const predAbs = Math.abs(predErr);

  // 已处于目标中心 ±stopWindow 水平包络内：严禁再向前冲刺，只对超速滑移施加反推微刹
  if (Math.abs(signedErr) < stopWindow) {
    if (predAbs >= stopWindow && Math.abs(velComp) > 0.002) {
      return {
        releaseForward: true,
        holdSneak: true,
        reverseBrake: true,
        thrust: -Math.sign(velComp),
        needsBrake: true,
      };
    }
    return {
      releaseForward: true,
      holdSneak: true,
      reverseBrake: false,
      thrust: 0,
      needsBrake: predAbs >= stopWindow,
    };
  }

  // 尚在目标中心负向侧（target 在 +方向，需要向 + 靠近）
  if (signedErr <= -stopWindow) {
    if (coastErr > 0.1 || predErr > 0.25) {
      const needReverse = velComp > 0.004;
      return {
        releaseForward: true,
        holdSneak: true,
        reverseBrake: needReverse,
        thrust: needReverse ? -1 : 0,
        needsBrake: predAbs >= stopWindow,
      };
    }
    if (velComp < -0.004) {
      return {
        releaseForward: true,
        holdSneak: true,
        reverseBrake: true,
        thrust: 1,
        needsBrake: predAbs >= stopWindow,
      };
    }
    return {
      releaseForward: false,
      holdSneak: Math.abs(signedErr) < 0.65,
      reverseBrake: false,
      thrust: 1,
      needsBrake: false,
    };
  }

  // 已越过目标中心到正向侧（target 在 -方向，需要向 - 回拉）
  if (coastErr < -0.1 || predErr < -0.25) {
    const needReverse = velComp < -0.004;
    return {
      releaseForward: true,
      holdSneak: true,
      reverseBrake: needReverse,
      thrust: needReverse ? 1 : 0,
      needsBrake: predAbs >= stopWindow,
    };
  }
  if (velComp > 0.004) {
    return {
      releaseForward: true,
      holdSneak: true,
      reverseBrake: true,
      thrust: -1,
      needsBrake: predAbs >= stopWindow,
    };
  }
  return {
    releaseForward: false,
    holdSneak: true,
    reverseBrake: false,
    thrust: -1,
    needsBrake: false,
  };
}

/**
 * 计算冰面末节点滑行抑制与刹车控制状态。
 */
export function computeIceBrakeState(input: IceBrakeInput): IceBrakeState {
  const adapter = input.adapter ?? DEFAULT_ADAPTER;
  const friction = resolveSupportFriction(input.bot, input.pos, adapter);
  const scale = 0.4 / Math.max(0.01, 1 - friction);

  const highSlipThreshold = input.highSlipThreshold ?? HIGH_SLIP_FRICTION_THRESHOLD;
  const stopWindow = input.stopWindow ?? DEFAULT_ICE_STOP_WINDOW;
  const isHighSlip = friction >= highSlipThreshold;

  const targetCenterX = input.target.x + 0.5;
  const targetCenterZ = input.target.z + 0.5;

  const signedCurrentX = input.pos.x - targetCenterX;
  const signedCurrentZ = input.pos.z - targetCenterZ;
  const currentOffsetX = Math.abs(signedCurrentX);
  const currentOffsetZ = Math.abs(signedCurrentZ);

  const signedPredictedX = signedCurrentX + input.vel.x * scale;
  const signedPredictedZ = signedCurrentZ + input.vel.z * scale;
  const predictedOffsetX = Math.abs(signedPredictedX);
  const predictedOffsetZ = Math.abs(signedPredictedZ);

  const onGround = input.onGround ?? inferOnGround(input.bot, input.pos, adapter);
  const inWater = input.inWater ?? inferInWater(input.bot, input.pos, adapter);
  const withinStopWindow =
    currentOffsetX < stopWindow &&
    currentOffsetZ < stopWindow &&
    predictedOffsetX < stopWindow &&
    predictedOffsetZ < stopWindow &&
    (onGround || inWater);

  const isFinalStep = input.isFinalStep ?? true;
  if (!isFinalStep || !isHighSlip) {
    return {
      friction,
      scale,
      isHighSlip,
      currentOffsetX,
      currentOffsetZ,
      predictedOffsetX,
      predictedOffsetZ,
      signedPredictedX,
      signedPredictedZ,
      withinStopWindow,
      shouldBrake: false,
      releaseForward: false,
      holdSneak: false,
      reverseBrake: false,
      desiredThrustX: 0,
      desiredThrustZ: 0,
    };
  }

  if (withinStopWindow) {
    return {
      friction,
      scale,
      isHighSlip,
      currentOffsetX,
      currentOffsetZ,
      predictedOffsetX,
      predictedOffsetZ,
      signedPredictedX,
      signedPredictedZ,
      withinStopWindow: true,
      shouldBrake: false,
      releaseForward: true,
      holdSneak: true,
      reverseBrake: false,
      desiredThrustX: 0,
      desiredThrustZ: 0,
    };
  }

  const axisX = evaluateAxisBraking(signedCurrentX, input.vel.x, scale, friction, stopWindow);
  const axisZ = evaluateAxisBraking(signedCurrentZ, input.vel.z, scale, friction, stopWindow);

  const shouldBrake = axisX.needsBrake || axisZ.needsBrake;
  const reverseBrake = axisX.reverseBrake || axisZ.reverseBrake;
  const releaseForward = shouldBrake && (axisX.releaseForward || axisZ.releaseForward);
  const holdSneak = axisX.holdSneak || axisZ.holdSneak;

  return {
    friction,
    scale,
    isHighSlip,
    currentOffsetX,
    currentOffsetZ,
    predictedOffsetX,
    predictedOffsetZ,
    signedPredictedX,
    signedPredictedZ,
    withinStopWindow: false,
    shouldBrake,
    releaseForward,
    holdSneak,
    reverseBrake,
    desiredThrustX: axisX.thrust,
    desiredThrustZ: axisZ.thrust,
  };
}
