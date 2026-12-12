/**
 * Layer 5 · 分层资源仲裁与可挂起槽位模块统一出口。
 */

export type {
  ArbiterLayer,
  ArbiterLease,
  ArbiterLeaseRequest,
  ArbiterResource,
  SuspendableSlotHandle,
} from '../types.js';

export {
  ARBITER_LAYER_RANK,
  ARBITER_RESOURCES,
  ResourceArbiter,
  SuspendableSlotRegistry,
  compareArbiterPrecedence,
  isHysteresisBypassLayer,
  slotLeaseCallbacks,
  type ArbiterAcquireResult,
  type ArbiterConflictInfo,
  type ArbiterSuspendedSummary,
  type ManagedSuspendableSlot,
  type ResourceArbiterOptions,
  type ResourceArbiterSnapshot,
  type SuspendableSlotSpec,
  type SuspendableSlotState,
} from './resource-arbiter.js';
