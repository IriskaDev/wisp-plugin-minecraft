/**
 * Cerebellum v2 Layer 4 · 自研运动执行器与冰面刹车统一导出入口。
 */

export {
  DEFAULT_ICE_STOP_WINDOW,
  HIGH_SLIP_FRICTION_THRESHOLD,
  computeIceBrakeState,
  type IceBrakeInput,
  type IceBrakeState,
} from './ice-braking.js';

export {
  MovementExecutor,
  createMovementExecutor,
  type ControlStateName,
  type MovementExecutorOptions,
} from './movement-executor.js';
