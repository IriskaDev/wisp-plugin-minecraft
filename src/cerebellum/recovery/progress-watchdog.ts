/**
 * Cerebellum v2 Layer 5 · 任务语义感知进度看门狗（`ProgressWatchdog`）。
 *
 * 借鉴 Alto Clef `MovementProgressChecker` 并结合双锚点防乒乓恢复机制：
 *   1. 当 `isEating || inHighPriorityEscape` 时暂停位移卡死累积（不误杀进食或高优自救）；
 *   2. 当 `isBreakingBlock` 时不累加位移超时，仅监控 `breakProgressDelta`（有推进则清零停滞计时）
 *      并在 `breakingTargetChanged === true` 时复位锚点与挖矿计时；
 *   3. 常规移动停滞达 `stuckTimeoutMs` 后进入 `'recover'` 并落下恢复前锚点 B，
 *      脱困完成调用 `markRecoveryCompleted` 落下恢复后锚点 A；宽限窗内必须同时远离 A 与 B
 *      才判定真正脱困，否则升级为 `'stuck'`。
 */

import type { Vec3Like, WatchdogActivityState, WatchdogDecision } from '../types.js';

export const DEFAULT_WATCHDOG_STUCK_TIMEOUT_MS = 12_000;
export const DEFAULT_WATCHDOG_MIN_DISPLACEMENT = 0.35;
export const DEFAULT_WATCHDOG_RECOVERY_ESCAPE_MIN_DISPLACEMENT = 1.0;
export const DEFAULT_WATCHDOG_MAX_CONSECUTIVE_DISP_RESETS = 4;

export type ProgressWatchdogEventKind = 'watchdog.recover' | 'watchdog.mode_stuck';

export interface ProgressWatchdogEvent {
  readonly kind: ProgressWatchdogEventKind;
  readonly tsMs: number;
  readonly stalledMs: number;
  readonly pos: Vec3Like;
  readonly isBreakingBlock: boolean;
}

export interface ProgressWatchdogOptions {
  readonly stuckTimeoutMs?: number;
  readonly breakStallTimeoutMs?: number;
  readonly minDisplacementBlocks?: number;
  readonly recoveryEscapeMinDisplacement?: number;
  readonly recoveryGraceMs?: number;
  readonly maxConsecutiveDispResets?: number;
  readonly now?: () => number;
  readonly onEvent?: (event: ProgressWatchdogEvent) => void;
}

export interface ProgressWatchdogSnapshot {
  readonly stalledMs: number;
  readonly breakStalledMs: number;
  readonly recoveryGraceElapsedMs: number;
  readonly isRecovering: boolean;
  readonly anchorPos: Vec3Like | null;
  readonly preRecoveryAnchor: Vec3Like | null;
  readonly postRecoveryAnchor: Vec3Like | null;
  readonly consecutiveDispResets: number;
}

function clampFiniteInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function clampFiniteFloat(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

function horizontalDist(a: Vec3Like, b: Vec3Like): number {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

function cloneVec(p: Vec3Like): Vec3Like {
  return { x: p.x, y: p.y, z: p.z };
}

/**
 * 进度看门狗：支持进食/脱困暂停、挖矿进展监控、目标切换锚点复位与双锚点恢复校验。
 */
export class ProgressWatchdog {
  readonly #stuckTimeoutMs: number;
  readonly #breakStallTimeoutMs: number;
  readonly #minDisplacementBlocks: number;
  readonly #recoveryEscapeMinDisplacement: number;
  readonly #recoveryGraceMs: number;
  readonly #maxConsecutiveDispResets: number;
  readonly #now: () => number;
  readonly #onEvent: ((event: ProgressWatchdogEvent) => void) | undefined;

  #anchorPos: Vec3Like | null = null;
  #lastEvalAtMs: number | null = null;
  #stalledMs = 0;
  #breakStalledMs = 0;

  #recovering = false;
  #recoverElapsedMs = 0;
  #recoverSeq: number | null = null;
  #preRecoveryAnchor: Vec3Like | null = null;
  #postRecoveryAnchor: Vec3Like | null = null;
  #recoveryGraceElapsedMs = 0;

  #consecutiveDispResets = 0;
  #progressSeq = 0;
  #lastObservedSeq = 0;

  constructor(options: ProgressWatchdogOptions = {}) {
    this.#stuckTimeoutMs = clampFiniteInt(
      options.stuckTimeoutMs,
      DEFAULT_WATCHDOG_STUCK_TIMEOUT_MS,
      200,
      120_000,
    );
    this.#breakStallTimeoutMs = clampFiniteInt(
      options.breakStallTimeoutMs,
      this.#stuckTimeoutMs,
      200,
      120_000,
    );
    this.#minDisplacementBlocks = clampFiniteFloat(
      options.minDisplacementBlocks,
      DEFAULT_WATCHDOG_MIN_DISPLACEMENT,
      0.05,
      5.0,
    );
    this.#recoveryEscapeMinDisplacement = clampFiniteFloat(
      options.recoveryEscapeMinDisplacement,
      DEFAULT_WATCHDOG_RECOVERY_ESCAPE_MIN_DISPLACEMENT,
      0.1,
      8.0,
    );
    const defaultGrace = Math.max(
      150,
      Math.min(3_000, Math.floor(this.#stuckTimeoutMs * 0.25)),
    );
    this.#recoveryGraceMs = clampFiniteInt(options.recoveryGraceMs, defaultGrace, 50, 30_000);
    this.#maxConsecutiveDispResets = clampFiniteInt(
      options.maxConsecutiveDispResets,
      DEFAULT_WATCHDOG_MAX_CONSECUTIVE_DISP_RESETS,
      0,
      10,
    );
    this.#now = options.now ?? (() => Date.now());
    this.#onEvent = options.onEvent;
  }

  get stuckTimeoutMs(): number {
    return this.#stuckTimeoutMs;
  }

  get breakStallTimeoutMs(): number {
    return this.#breakStallTimeoutMs;
  }

  get progressSeq(): number {
    return this.#progressSeq;
  }

  getSnapshot(): ProgressWatchdogSnapshot {
    return {
      stalledMs: this.#stalledMs,
      breakStalledMs: this.#breakStalledMs,
      recoveryGraceElapsedMs: this.#recoveryGraceElapsedMs,
      isRecovering: this.#recovering,
      anchorPos: this.#anchorPos === null ? null : cloneVec(this.#anchorPos),
      preRecoveryAnchor:
        this.#preRecoveryAnchor === null ? null : cloneVec(this.#preRecoveryAnchor),
      postRecoveryAnchor:
        this.#postRecoveryAnchor === null ? null : cloneVec(this.#postRecoveryAnchor),
      consecutiveDispResets: this.#consecutiveDispResets,
    };
  }

  /** 标记任务推进（原语成功 / 显著动作推进），清零停滞与恢复状态并刷新锚点。 */
  noteProgress(position: Vec3Like | null): void {
    this.#progressSeq += 1;
    this.#lastObservedSeq = this.#progressSeq;
    this.#lastEvalAtMs = this.#now();
    this.#stalledMs = 0;
    this.#breakStalledMs = 0;
    this.#recovering = false;
    this.#recoverElapsedMs = 0;
    this.#recoverSeq = null;
    this.#preRecoveryAnchor = null;
    this.#postRecoveryAnchor = null;
    this.#recoveryGraceElapsedMs = 0;
    this.#consecutiveDispResets = 0;
    if (position !== null) {
      this.#anchorPos = cloneVec(position);
    }
  }

  /** 在单次脱困动作完成后记录恢复后锚点 A，开启宽限期验证是否真实脱困。 */
  markRecoveryCompleted(positionAfter: Vec3Like | null): void {
    const valid =
      this.#recovering &&
      this.#preRecoveryAnchor !== null &&
      this.#recoverSeq === this.#progressSeq;

    this.#recovering = false;
    this.#recoverElapsedMs = 0;
    this.#recoverSeq = null;

    if (!valid || this.#preRecoveryAnchor === null) {
      return;
    }

    this.#postRecoveryAnchor =
      positionAfter !== null ? cloneVec(positionAfter) : cloneVec(this.#preRecoveryAnchor);
    this.#recoveryGraceElapsedMs = 0;
    this.#lastEvalAtMs = this.#now();
  }

  /** 取消正在进行的恢复动作，不伪造位移进展。 */
  cancelRecovery(): void {
    this.#recovering = false;
    this.#recoverElapsedMs = 0;
    this.#recoverSeq = null;
    this.#preRecoveryAnchor = null;
  }

  /** 完全重置看门狗内部状态。 */
  reset(position?: Vec3Like | null): void {
    this.#progressSeq += 1;
    this.#lastObservedSeq = this.#progressSeq;
    this.#lastEvalAtMs = this.#now();
    this.#stalledMs = 0;
    this.#breakStalledMs = 0;
    this.#recovering = false;
    this.#recoverElapsedMs = 0;
    this.#recoverSeq = null;
    this.#preRecoveryAnchor = null;
    this.#postRecoveryAnchor = null;
    this.#recoveryGraceElapsedMs = 0;
    this.#consecutiveDispResets = 0;
    this.#anchorPos = position !== undefined && position !== null ? cloneVec(position) : null;
  }

  /**
   * 评估当前任务活动状态是否陷入卡死。
   */
  evaluate(state: WatchdogActivityState): WatchdogDecision {
    const now = this.#now();

    if (!state.activeModeRunning || state.suspended || state.position === null) {
      if (this.#recovering || this.#recoverSeq !== null) {
        this.#progressSeq += 1;
      }
      this.#anchorPos = state.position !== null ? cloneVec(state.position) : null;
      this.#lastEvalAtMs = now;
      this.#stalledMs = 0;
      this.#breakStalledMs = 0;
      this.#recovering = false;
      this.#recoverElapsedMs = 0;
      this.#recoverSeq = null;
      this.#preRecoveryAnchor = null;
      this.#postRecoveryAnchor = null;
      this.#recoveryGraceElapsedMs = 0;
      this.#consecutiveDispResets = 0;
      this.#lastObservedSeq = this.#progressSeq;
      return { state: 'ok' };
    }

    const pos = state.position;

    if (
      this.#anchorPos === null ||
      this.#lastEvalAtMs === null ||
      this.#progressSeq !== this.#lastObservedSeq
    ) {
      this.#anchorPos = cloneVec(pos);
      this.#lastEvalAtMs = now;
      this.#stalledMs = 0;
      this.#breakStalledMs = 0;
      this.#recovering = false;
      this.#recoverElapsedMs = 0;
      this.#recoverSeq = null;
      this.#preRecoveryAnchor = null;
      this.#postRecoveryAnchor = null;
      this.#recoveryGraceElapsedMs = 0;
      this.#consecutiveDispResets = 0;
      this.#lastObservedSeq = this.#progressSeq;
      return { state: 'ok' };
    }

    const dt = Math.max(0, now - this.#lastEvalAtMs);
    this.#lastEvalAtMs = now;

    // 1. 自动进食或高优先级脱困期间：暂停位移与恢复计时累积，不误杀
    if (state.isEating || state.inHighPriorityEscape) {
      if (horizontalDist(pos, this.#anchorPos) >= this.#minDisplacementBlocks) {
        this.#anchorPos = cloneVec(pos);
        this.#stalledMs = 0;
        this.#breakStalledMs = 0;
      }
      return { state: 'ok' };
    }

    // 2. 正在进行恢复动作时暂停宽限倒计时（兜底超时自动落锚）
    if (this.#recovering) {
      this.#recoverElapsedMs += dt;
      const recoveryMaxWaitMs = Math.max(2_000, this.#stuckTimeoutMs);
      if (this.#recoverElapsedMs < recoveryMaxWaitMs) {
        return { state: 'ok' };
      }
      this.markRecoveryCompleted(pos);
    }

    // 3. 正在挖掘方块时：不累加位移超时，仅监控 breakProgressDelta 与 breakingTargetChanged
    if (state.isBreakingBlock) {
      if (state.breakingTargetChanged === true) {
        this.#anchorPos = cloneVec(pos);
        this.#stalledMs = 0;
        this.#breakStalledMs = 0;
        this.#preRecoveryAnchor = null;
        this.#postRecoveryAnchor = null;
        this.#recoveryGraceElapsedMs = 0;
        this.#consecutiveDispResets = 0;
        return { state: 'ok' };
      }

      const delta = state.breakProgressDelta;
      if (typeof delta === 'number' && Number.isFinite(delta) && delta > 0) {
        this.#anchorPos = cloneVec(pos);
        this.#stalledMs = 0;
        this.#breakStalledMs = 0;
        this.#preRecoveryAnchor = null;
        this.#postRecoveryAnchor = null;
        this.#recoveryGraceElapsedMs = 0;
        this.#consecutiveDispResets = 0;
        return { state: 'ok' };
      }

      if (this.#postRecoveryAnchor !== null) {
        this.#recoveryGraceElapsedMs += dt;
        this.#breakStalledMs += dt;
        if (this.#recoveryGraceElapsedMs >= this.#recoveryGraceMs) {
          const total = Math.max(this.#stalledMs, this.#breakStalledMs);
          this.#preRecoveryAnchor = null;
          this.#postRecoveryAnchor = null;
          this.#recoveryGraceElapsedMs = 0;
          this.#breakStalledMs = 0;
          this.#emitEvent('watchdog.mode_stuck', now, total, pos, true);
          return { state: 'stuck', stalledMs: total };
        }
        return { state: 'ok' };
      }

      this.#breakStalledMs += dt;
      if (this.#breakStalledMs >= this.#breakStallTimeoutMs) {
        this.#preRecoveryAnchor = cloneVec(pos);
        this.#postRecoveryAnchor = null;
        this.#recovering = true;
        this.#recoverElapsedMs = 0;
        this.#recoverSeq = this.#progressSeq;
        this.#emitEvent('watchdog.recover', now, this.#breakStalledMs, pos, true);
        return { state: 'recover', stalledMs: this.#breakStalledMs };
      }
      return { state: 'ok' };
    }

    // 非挖矿阶段清零单独的挖矿停滞累计（避免下次切挖矿继承陈旧滞留）
    this.#breakStalledMs = 0;

    // 4. 尚未进入 recover 阶段：常规位移检测重置锚点
    if (this.#postRecoveryAnchor === null) {
      if (horizontalDist(pos, this.#anchorPos) >= this.#minDisplacementBlocks) {
        this.#anchorPos = cloneVec(pos);
        this.#stalledMs = 0;
        return { state: 'ok' };
      }

      this.#stalledMs += dt;
      if (this.#stalledMs >= this.#stuckTimeoutMs) {
        this.#preRecoveryAnchor = cloneVec(pos);
        this.#postRecoveryAnchor = null;
        this.#recovering = true;
        this.#recoverElapsedMs = 0;
        this.#recoverSeq = this.#progressSeq;
        this.#emitEvent('watchdog.recover', now, this.#stalledMs, pos, false);
        return { state: 'recover', stalledMs: this.#stalledMs };
      }
      return { state: 'ok' };
    }

    // 5. 处于恢复后宽限窗：必须同时远离恢复前 B 与恢复后 A 锚点才算真正脱困
    if (
      this.#consecutiveDispResets < this.#maxConsecutiveDispResets &&
      this.#preRecoveryAnchor !== null &&
      horizontalDist(pos, this.#postRecoveryAnchor) >= this.#recoveryEscapeMinDisplacement &&
      horizontalDist(pos, this.#preRecoveryAnchor) >= this.#recoveryEscapeMinDisplacement
    ) {
      this.#consecutiveDispResets += 1;
      this.#anchorPos = cloneVec(pos);
      this.#stalledMs = 0;
      this.#preRecoveryAnchor = null;
      this.#postRecoveryAnchor = null;
      this.#recoveryGraceElapsedMs = 0;
      return { state: 'ok' };
    }

    this.#recoveryGraceElapsedMs += dt;
    this.#stalledMs += dt;
    if (this.#recoveryGraceElapsedMs >= this.#recoveryGraceMs) {
      const totalStalled = this.#stalledMs;
      this.#preRecoveryAnchor = null;
      this.#postRecoveryAnchor = null;
      this.#recoveryGraceElapsedMs = 0;
      this.#stalledMs = 0;
      this.#emitEvent('watchdog.mode_stuck', now, totalStalled, pos, false);
      return { state: 'stuck', stalledMs: totalStalled };
    }

    return { state: 'ok' };
  }

  #emitEvent(
    kind: ProgressWatchdogEventKind,
    tsMs: number,
    stalledMs: number,
    pos: Vec3Like,
    isBreakingBlock: boolean,
  ): void {
    if (this.#onEvent === undefined) return;
    try {
      this.#onEvent({
        kind,
        tsMs,
        stalledMs,
        pos: cloneVec(pos),
        isBreakingBlock,
      });
    } catch {
      // 遥测回调异常不得干扰看门狗决策
    }
  }
}
