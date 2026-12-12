/**
 * 原语异步调用统一超时、急停与 AbortSignal 守卫。
 *
 * 纪律：
 *   1. 调用 `work()` 前先校验 `ctx.checkAlive()` 与 `ctx.signal?.aborted`；
 *   2. 对原始 `work()` Promise 挂 `.catch(() => {})` 仅用于抑制竞态落败后的
 *      UnhandledPromiseRejection，绝不影响先 reject 时返回 `{ ok: false, kind: 'error', reason }`；
 *   3. 监听 `ctx.signal` 的 `abort` 事件、每 50ms 轮询 `ctx.checkAlive()` 并设 `budget` 定时器，
 *      退出时彻底清理定时器与监听器；
 *   4. 发生超时或中断时，在返回结果前先安全执行 `onCancel?.()` 清理底层副作用（如 `stopDigging()`）。
 */

/** `runWithTimeoutAndAbort` 与 `lookAtWithTimeoutGuard` 所需的最小上下文契约（兼容 `PrimitiveContext` / `MoveContext` / `UnstuckContext`）。 */
export interface TimeoutGuardContext {
  readonly remainingMs: number;
  readonly signal?: AbortSignal | undefined;
  checkAlive(): { readonly ok: boolean; readonly reason?: string | undefined };
}

/** 手部互斥锁调用选项。 */
export interface HandActionOptions {
  readonly timeoutMs?: number;
  readonly maxHoldMs?: number;
  readonly signal?: AbortSignal;
  readonly label?: string;
}

/** 手部互斥锁队列取消、排队超时或持有超时看门狗强破错误。 */
export class HandActionLockError extends Error {
  readonly kind: 'timeout' | 'interrupted';
  readonly reason: string;

  constructor(kind: 'timeout' | 'interrupted', reason: string, message?: string) {
    super(
      message ??
        (kind === 'interrupted'
          ? `手部动作互斥锁已中断（${reason}）`
          : `手部动作互斥锁超时（${reason}）`),
    );
    this.name = 'HandActionLockError';
    this.kind = kind;
    this.reason = reason;
  }
}

/** `runWithTimeoutAndAbort` 的结构化结果。 */
export type TimeoutGuardResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly kind: 'interrupted' | 'timeout' | 'error'; readonly reason: string };

type GuardRaceOutcome<T> =
  | { readonly tag: 'done'; readonly value: T }
  | { readonly tag: 'error'; readonly reason: string }
  | { readonly tag: 'timeout'; readonly reason: string }
  | { readonly tag: 'interrupted'; readonly reason: string };

function readSignalAbortReason(signal: AbortSignal | undefined): string {
  if (signal !== undefined && typeof signal.reason === 'string' && signal.reason.trim() !== '') {
    return signal.reason;
  }
  return 'interrupted';
}

function invokeCancelSafely(onCancel?: () => void): void {
  if (onCancel === undefined) return;
  try {
    onCancel();
  } catch {
    // 清理回调不得二次抛错覆盖原语结构化返回
  }
}

export interface LinkedAbortSignals {
  readonly signal: AbortSignal | undefined;
  dispose(): void;
}

/**
 * 将多个可选 `AbortSignal` 合成为单一联动信号，退出时调用 `dispose()` 释放事件监听。
 */
export function linkAbortSignals(
  ...signals: readonly (AbortSignal | undefined)[]
): LinkedAbortSignals {
  const active: AbortSignal[] = [];
  for (const s of signals) {
    if (s !== undefined && !active.includes(s)) active.push(s);
  }
  if (active.length === 0) {
    return { signal: undefined, dispose: () => {} };
  }
  if (active.length === 1) {
    return { signal: active[0], dispose: () => {} };
  }

  const controller = new AbortController();
  const cleanups: (() => void)[] = [];
  const dispose = (): void => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  };

  for (const sig of active) {
    if (sig.aborted) {
      dispose();
      controller.abort(sig.reason);
      return { signal: controller.signal, dispose: () => {} };
    }
    const onAbort = (): void => {
      dispose();
      controller.abort(sig.reason);
    };
    sig.addEventListener('abort', onAbort, { once: true });
    cleanups.push(() => sig.removeEventListener('abort', onAbort));
  }

  return { signal: controller.signal, dispose };
}

/**
 * 为 `bot.lookAt` 提供统一超时/中止守卫：中断立即透传理由；超时或抛错保持既有 best-effort 不阻断后续步骤。
 */
export async function lookAtWithTimeoutGuard(
  bot: { readonly lookAt?: ((target: never, force?: boolean) => Promise<void>) | undefined },
  target: unknown,
  ctx: TimeoutGuardContext,
  timeoutMs = 1_000,
  options?: { readonly force?: boolean },
): Promise<{ readonly interruptedReason: string | null }> {
  const lookAtFn = bot.lookAt as ((pos: unknown, force?: boolean) => Promise<void>) | undefined;
  if (typeof lookAtFn !== 'function') {
    return { interruptedReason: null };
  }
  const budgetMs = Number.isFinite(ctx.remainingMs) ? Math.min(timeoutMs, ctx.remainingMs) : timeoutMs;
  if (budgetMs <= 0) {
    const alive = ctx.checkAlive();
    if (!alive.ok) return { interruptedReason: alive.reason || 'interrupted' };
    if (ctx.signal?.aborted) return { interruptedReason: readSignalAbortReason(ctx.signal) };
    return { interruptedReason: null };
  }
  const force = options?.force !== false;
  const res = await runWithTimeoutAndAbort(
    () => lookAtFn.call(bot, target, force),
    budgetMs,
    ctx,
    undefined,
    { skipInitialCheckAlive: true },
  );
  if (!res.ok && res.kind === 'interrupted') {
    return { interruptedReason: res.reason };
  }
  return { interruptedReason: null };
}

export interface RunWithTimeoutOptions {
  /** 调用方已在紧邻前置步骤验过 `ctx.checkAlive()` 时可跳过重复同步检查（仍检查 `ctx.signal?.aborted` 并保持 50ms 轮询）。 */
  readonly skipInitialCheckAlive?: boolean;
}

/**
 * 为底层异步原语（如 `bot.dig` / `bot.placeBlock` / `bot.attack` / `bot.equip`）
 * 统一挂载预算超时、50ms 存活轮询与 `AbortSignal` 竞态退出。
 */
export async function runWithTimeoutAndAbort<T>(
  work: () => Promise<T>,
  timeoutMs: number,
  ctx: TimeoutGuardContext,
  onCancel?: () => void,
  options?: RunWithTimeoutOptions,
): Promise<TimeoutGuardResult<T>> {
  if (options?.skipInitialCheckAlive !== true) {
    const initialAlive = ctx.checkAlive();
    if (!initialAlive.ok) {
      return {
        ok: false,
        kind: 'interrupted',
        reason: initialAlive.reason || 'interrupted',
      };
    }
  }
  if (ctx.signal?.aborted) {
    return {
      ok: false,
      kind: 'interrupted',
      reason: readSignalAbortReason(ctx.signal),
    };
  }

  const effectiveRemaining = Number.isFinite(ctx.remainingMs) ? ctx.remainingMs : timeoutMs;
  const rawBounded = Math.min(timeoutMs, effectiveRemaining);
  if (!Number.isFinite(rawBounded) || rawBounded <= 0) {
    return {
      ok: false,
      kind: 'timeout',
      reason: '操作超时',
    };
  }
  const budget = Math.max(50, rawBounded);

  let rawWorkPromise: Promise<T>;
  try {
    rawWorkPromise = Promise.resolve(work());
  } catch (err) {
    const aliveAfterThrow = ctx.checkAlive();
    if (!aliveAfterThrow.ok) {
      invokeCancelSafely(onCancel);
      return {
        ok: false,
        kind: 'interrupted',
        reason: aliveAfterThrow.reason || 'interrupted',
      };
    }
    if (ctx.signal?.aborted) {
      invokeCancelSafely(onCancel);
      return {
        ok: false,
        kind: 'interrupted',
        reason: readSignalAbortReason(ctx.signal),
      };
    }
    return {
      ok: false,
      kind: 'error',
      reason: err instanceof Error ? err.message : String(err),
    };
  }

  // 仅抑制竞态落败分支延迟 reject 时的 UnhandledPromiseRejection；
  // 下方 workBranch 仍会在先 reject 时捕获错误并走 kind='error'。
  rawWorkPromise.catch(() => {});

  const workBranch: Promise<GuardRaceOutcome<T>> = rawWorkPromise.then(
    (value) => ({ tag: 'done', value }),
    (err: unknown) => ({
      tag: 'error',
      reason: err instanceof Error ? err.message : String(err),
    }),
  );

  let timer: ReturnType<typeof setTimeout> | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let abortListener: (() => void) | null = null;

  const cleanupGuard = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (abortListener !== null) {
      ctx.signal?.removeEventListener('abort', abortListener);
      abortListener = null;
    }
  };

  const guardBranch = new Promise<GuardRaceOutcome<T>>((resolve) => {
    let settled = false;

    const finish = (outcome: GuardRaceOutcome<T>): void => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };

    abortListener = (): void => {
      finish({ tag: 'interrupted', reason: readSignalAbortReason(ctx.signal) });
    };

    // work() 同步触发 signal.abort 时立即退出，避免空等 50ms 轮询
    if (ctx.signal?.aborted) {
      finish({ tag: 'interrupted', reason: readSignalAbortReason(ctx.signal) });
      return;
    }

    ctx.signal?.addEventListener('abort', abortListener, { once: true });
    timer = setTimeout(() => {
      finish({ tag: 'timeout', reason: '操作超时' });
    }, budget);
    pollTimer = setInterval(() => {
      const still = ctx.checkAlive();
      if (!still.ok) {
        finish({ tag: 'interrupted', reason: still.reason || 'interrupted' });
        return;
      }
      if (ctx.signal?.aborted) {
        finish({ tag: 'interrupted', reason: readSignalAbortReason(ctx.signal) });
      }
    }, 50);
  });

  let winner: GuardRaceOutcome<T>;
  try {
    winner = await Promise.race([workBranch, guardBranch]);
  } finally {
    cleanupGuard();
  }

  if (winner.tag === 'done') {
    return { ok: true, value: winner.value };
  }

  if (winner.tag === 'timeout' || winner.tag === 'interrupted') {
    invokeCancelSafely(onCancel);
    return { ok: false, kind: winner.tag, reason: winner.reason };
  }

  const postErrAlive = ctx.checkAlive();
  if (!postErrAlive.ok) {
    invokeCancelSafely(onCancel);
    return {
      ok: false,
      kind: 'interrupted',
      reason: postErrAlive.reason || 'interrupted',
    };
  }
  if (ctx.signal?.aborted) {
    invokeCancelSafely(onCancel);
    return {
      ok: false,
      kind: 'interrupted',
      reason: readSignalAbortReason(ctx.signal),
    };
  }

  return { ok: false, kind: 'error', reason: winner.reason };
}
