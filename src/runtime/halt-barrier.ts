/**
 * 按实体急停屏障（P0 最高优先级：P0 急停 > P1 反射 > P2 脚本 > P3 空闲）。
 *
 * 职责：
 *   - 维护单个实体的急停状态与未停稳在途动作集合；
 *   - `halt(reason)` 立即置位并同步通知全部 `onHalt` 监听器（供 `CharacterRuntime`
 *     立即执行 `worker.terminate()` + `clearControlStates()` + `pathfinder.stop()`），
 *     单个监听器异常隔离不影响其他安全动作；
 *   - `unhalt()` 仅恢复「允许接受新指令」，绝不自动恢复被中断的脚本或活动；
 *     在仍有未停稳动作时默认拒绝解除，除非显式传 `{ force: true }`。
 */

export interface HaltEvent {
  readonly entityId: string;
  readonly reason: string;
  readonly revision: number;
  readonly haltedAt: number;
}

export interface UnhaltEvent {
  readonly entityId: string;
  readonly revision: number;
  readonly unhaltedAt: number;
}

export type HaltListener = (event: HaltEvent) => void | Promise<void>;
export type UnhaltListener = (event: UnhaltEvent) => void | Promise<void>;

export interface HaltStateSnapshot {
  readonly entityId: string;
  readonly isHalted: boolean;
  readonly reason: string | null;
  readonly reasons: readonly string[];
  readonly revision: number;
  readonly stopConfirmed: boolean;
  readonly unresolvedActions: readonly string[];
}

export interface PerEntityHaltBarrierOptions {
  readonly now?: () => number;
  readonly onListenerError?: (err: unknown, phase: 'halt' | 'unhalt') => void;
}

/**
 * 按实体隔离的急停屏障。
 */
export class PerEntityHaltBarrier {
  readonly entityId: string;
  readonly #now: () => number;
  readonly #onListenerError: ((err: unknown, phase: 'halt' | 'unhalt') => void) | undefined;
  readonly #reasons: string[] = [];
  readonly #unresolved = new Set<string>();
  readonly #haltListeners = new Set<HaltListener>();
  readonly #unhaltListeners = new Set<UnhaltListener>();
  #revision = 0;

  constructor(entityId: string, options: PerEntityHaltBarrierOptions = {}) {
    this.entityId = entityId;
    this.#now = options.now ?? (() => Date.now());
    this.#onListenerError = options.onListenerError;
  }

  /** 是否处于急停态。 */
  get isHalted(): boolean {
    return this.#reasons.length > 0;
  }

  /** `isHalted` 别名。 */
  get halted(): boolean {
    return this.isHalted;
  }

  /** 最近一次急停原因（未急停时为 null）。 */
  get reason(): string | null {
    if (this.#reasons.length === 0) return null;
    return this.#reasons[this.#reasons.length - 1] ?? null;
  }

  /** 急停状态单调修订号。 */
  get revision(): number {
    return this.#revision;
  }

  /** 是否已确认全部在途动作停稳。 */
  get stopConfirmed(): boolean {
    return this.#unresolved.size === 0;
  }

  /**
   * 立即触发急停，并同步广播给全部 `onHalt` 监听器。
   */
  halt(reason = 'halted'): HaltEvent {
    const normalized = reason.trim() === '' ? 'halted' : reason.trim();
    const existingIdx = this.#reasons.indexOf(normalized);
    if (existingIdx !== -1) {
      this.#reasons.splice(existingIdx, 1);
    }
    this.#reasons.push(normalized);
    this.#revision += 1;

    const event: HaltEvent = {
      entityId: this.entityId,
      reason: normalized,
      revision: this.#revision,
      haltedAt: this.#now(),
    };

    for (const listener of [...this.#haltListeners]) {
      try {
        const ret = listener(event);
        if (ret !== undefined && ret !== null && typeof (ret as PromiseLike<unknown>).then === 'function') {
          void (ret as Promise<unknown>).catch((err: unknown) => {
            this.#reportListenerError(err, 'halt');
          });
        }
      } catch (err) {
        this.#reportListenerError(err, 'halt');
      }
    }

    return event;
  }

  /**
   * 解除急停（不自动恢复任何已中止脚本或活动）。
   *
   * 仍有未停稳动作时默认拒绝；传 `{ force: true }` 可强制清理。
   */
  unhalt(
    options: { readonly force?: boolean } = {},
  ): { readonly ok: true; readonly revision: number } | { readonly ok: false; readonly reason: string } {
    if (!this.isHalted) {
      return { ok: true, revision: this.#revision };
    }

    if (options.force !== true && !this.stopConfirmed) {
      return {
        ok: false,
        reason: `还有 ${this.#unresolved.size} 个动作未停稳，不能解除急停`,
      };
    }

    if (options.force === true) {
      this.#unresolved.clear();
    }

    this.#reasons.length = 0;
    this.#revision += 1;

    const event: UnhaltEvent = {
      entityId: this.entityId,
      revision: this.#revision,
      unhaltedAt: this.#now(),
    };

    for (const listener of [...this.#unhaltListeners]) {
      try {
        const ret = listener(event);
        if (ret !== undefined && ret !== null && typeof (ret as PromiseLike<unknown>).then === 'function') {
          void (ret as Promise<unknown>).catch((err: unknown) => {
            this.#reportListenerError(err, 'unhalt');
          });
        }
      } catch (err) {
        this.#reportListenerError(err, 'unhalt');
      }
    }

    return { ok: true, revision: this.#revision };
  }

  /**
   * 仅释放指定的单一急停原因；若仍有其他急停原因（如全局内核急停），保持急停态不广播 unhalt。
   */
  releaseReason(
    reason: string,
    options: { readonly force?: boolean } = {},
  ):
    | { readonly ok: true; readonly revision: number; readonly stillHalted: boolean }
    | { readonly ok: false; readonly reason: string } {
    const normalized = reason.trim();
    const idx = this.#reasons.indexOf(normalized);
    if (idx === -1) {
      return { ok: true, revision: this.#revision, stillHalted: this.isHalted };
    }

    if (this.#reasons.length > 1) {
      this.#reasons.splice(idx, 1);
      this.#revision += 1;
      return { ok: true, revision: this.#revision, stillHalted: true };
    }

    const res = this.unhalt(options);
    if (!res.ok) return res;
    return { ok: true, revision: res.revision, stillHalted: false };
  }

  /**
   * 解除除 `keepReason` 之外的其他所有急停原因（如全局 `kernel/resume` 时保留 `entity-paused`）。
   */
  retainOnlyReason(keepReason: string): void {
    const normalized = keepReason.trim();
    if (!this.#reasons.includes(normalized)) {
      this.unhalt({ force: true });
      return;
    }
    this.#reasons.length = 0;
    this.#reasons.push(normalized);
    this.#unresolved.clear();
    this.#revision += 1;
  }

  /** 注册急停监听器（返回退订函数）。 */
  onHalt(listener: HaltListener): () => void {
    this.#haltListeners.add(listener);
    return () => {
      this.#haltListeners.delete(listener);
    };
  }

  /** 注册解除急停监听器（返回退订函数）。 */
  onUnhalt(listener: UnhaltListener): () => void {
    this.#unhaltListeners.add(listener);
    return () => {
      this.#unhaltListeners.delete(listener);
    };
  }

  /** 登记一个尚未停稳的在途动作。 */
  addUnresolvedAction(actionKey: string): void {
    this.#unresolved.add(actionKey);
  }

  /** 标记一个在途动作已停稳。 */
  markActionStopped(actionKey: string): void {
    this.#unresolved.delete(actionKey);
  }

  /** 确认全部在途动作已停稳。 */
  confirmAllStopped(): void {
    this.#unresolved.clear();
  }

  /** 校验当前是否允许某类控制输出。 */
  allows(
    kind: 'action' | 'reflex' | 'speech' | 'behavior',
  ): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
    if (!this.isHalted) return { ok: true };
    return {
      ok: false,
      reason: `急停中（${this.reason ?? 'halted'}），${kind} 被阻止`,
    };
  }

  /** 只读状态快照。 */
  snapshot(): HaltStateSnapshot {
    return {
      entityId: this.entityId,
      isHalted: this.isHalted,
      reason: this.reason,
      reasons: [...this.#reasons],
      revision: this.#revision,
      stopConfirmed: this.stopConfirmed,
      unresolvedActions: [...this.#unresolved],
    };
  }

  /** 重置急停与在途动作状态（保留已注册监听器）。 */
  reset(): void {
    this.#reasons.length = 0;
    this.#unresolved.clear();
    this.#revision = 0;
  }

  /** 彻底销毁屏障状态与全部监听器。 */
  dispose(): void {
    this.reset();
    this.#haltListeners.clear();
    this.#unhaltListeners.clear();
  }

  #reportListenerError(err: unknown, phase: 'halt' | 'unhalt'): void {
    try {
      this.#onListenerError?.(err, phase);
    } catch {
      /* 忽略上报异常 */
    }
  }
}

/**
 * 多实体急停屏障注册表（用于 `kernel/halt` 全局急停联动全部活跃实体）。
 */
export class HaltBarrierRegistry {
  readonly #barriers = new Map<string, PerEntityHaltBarrier>();
  readonly #options: PerEntityHaltBarrierOptions;

  constructor(options: PerEntityHaltBarrierOptions = {}) {
    this.#options = options;
  }

  forEntity(entityId: string): PerEntityHaltBarrier {
    let barrier = this.#barriers.get(entityId);
    if (barrier === undefined) {
      barrier = new PerEntityHaltBarrier(entityId, this.#options);
      this.#barriers.set(entityId, barrier);
    }
    return barrier;
  }

  get(entityId: string): PerEntityHaltBarrier | null {
    return this.#barriers.get(entityId) ?? null;
  }

  haltAll(reason = 'kernel-halt'): readonly HaltEvent[] {
    const events: HaltEvent[] = [];
    for (const barrier of this.#barriers.values()) {
      events.push(barrier.halt(reason));
    }
    return events;
  }

  unhaltAll(options: { readonly force?: boolean } = {}): void {
    for (const barrier of this.#barriers.values()) {
      barrier.unhalt(options);
    }
  }

  delete(entityId: string): void {
    const existing = this.#barriers.get(entityId);
    if (existing !== undefined) {
      existing.dispose();
      this.#barriers.delete(entityId);
    }
  }

  clear(): void {
    for (const barrier of this.#barriers.values()) {
      barrier.dispose();
    }
    this.#barriers.clear();
  }
}
