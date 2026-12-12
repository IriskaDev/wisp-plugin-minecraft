/**
 * Cerebellum v2 Layer 5 · 脱困状态机、进度看门狗、渐进式 Unstuck 与空间黑名单导出入口。
 */

export {
  DEFAULT_ALLOWED_FAILURES,
  DIST_SQ_IMPROVEMENT_DEADBAND,
  SpatialTargetBlacklist,
  computeAdjacentSignature,
  type SpatialTargetBlacklistOptions,
} from './spatial-blacklist.js';

export {
  MAX_WATER_ICE_SEARCH_RADIUS,
  WATER_DRY_STABLE_SLICES_REQUIRED,
  WATER_ESCAPE_SLICE_MS,
  WATER_SAFE_OXYGEN_THRESHOLD,
  WaterEscapeMachine,
  type WaterEscapeContext,
  type WaterEscapeGuardResult,
  type WaterEscapeHooks,
  type WaterEscapeOptions,
  type WaterEscapeResult,
  type WaterExitInvariantSnapshot,
} from './water-escape.js';

export {
  DEFAULT_WATCHDOG_MAX_CONSECUTIVE_DISP_RESETS,
  DEFAULT_WATCHDOG_MIN_DISPLACEMENT,
  DEFAULT_WATCHDOG_RECOVERY_ESCAPE_MIN_DISPLACEMENT,
  DEFAULT_WATCHDOG_STUCK_TIMEOUT_MS,
  ProgressWatchdog,
  type ProgressWatchdogEvent,
  type ProgressWatchdogEventKind,
  type ProgressWatchdogOptions,
  type ProgressWatchdogSnapshot,
} from './progress-watchdog.js';

export {
  BLACKBOX_CONTROL_BITS,
  BLACKBOX_MAX_TAG_LENGTH,
  BLACKBOX_SLICE_DIMS,
  BLACKBOX_SLICE_MAX_DY,
  BLACKBOX_SLICE_MIN_DY,
  BLACKBOX_SLICE_RADIUS_XZ,
  CerebellumBlackbox,
  DEFAULT_BLACKBOX_DUMP_COOLDOWN_MS,
  DEFAULT_BLACKBOX_DUMP_DIR,
  DEFAULT_BLACKBOX_EVENT_CAPACITY,
  DEFAULT_BLACKBOX_MAX_DUMP_FILES,
  DEFAULT_BLACKBOX_SETBACK_STREAK_LIMIT,
  DEFAULT_BLACKBOX_SETBACK_THRESHOLD,
  DEFAULT_BLACKBOX_TICK_CAPACITY,
  encodeControlMask,
  sanitizeShortTag,
  type BlackboxControlStates,
  type BlackboxDumpContext,
  type BlackboxKnownTransitionKind,
  type BlackboxProtectedZoneBound,
  type BlackboxSnapshot,
  type BlackboxStats,
  type BlackboxTickFrame,
  type BlackboxTickInput,
  type BlackboxTransitionEvent,
  type BlackboxTransitionEventInput,
  type BlackboxTransitionEventKind,
  type BlackboxVoxelSlice,
  type CerebellumBlackboxOptions,
} from './blackbox.js';

export {
  ProgressiveUnstuck,
  UNSTUCK_TIER_ORDER,
  type ProgressiveUnstuckOptions,
  type UnstuckContext,
  type UnstuckGuardResult,
  type UnstuckHooks,
  type UnstuckStepInput,
  type UnstuckStepReport,
} from './unstuck-ladder.js';
