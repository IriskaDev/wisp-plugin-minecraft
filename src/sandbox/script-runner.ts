/**
 * 行动脚本 Worker 沙箱执行器（主线程侧）。
 *
 * 职责：
 *   - `validateScript(code, timeoutMs)`：先过 `StaticValidator`，再起一次性隔离 Worker 校验导出 `meta` 与 `run`；
 *   - `start(code, params, bridge, options)`：起独立 Worker 运行脚本，通过受控 `MessagePort` 桥接原语调用；
 *   - 每次原语 RPC 执行前强制先查 `bridge.checkAllowed()`（保证急停 / P1 反射立即拦截）；
 *   - `handle.stop({ hard: true })` 置位原子中止标志并直接 `worker.terminate()`，实现 <20ms 硬中断。
 */

import { randomUUID } from 'node:crypto';
import {
  MessageChannel,
  Worker,
  receiveMessageOnPort,
  type MessagePort,
} from 'node:worker_threads';
import type {
  ActionMethodName,
  BehaviorLogEntry,
  BehaviorRunOptions,
  BehaviorRunResult,
  BehaviorStopOptions,
  BridgeNamespace,
  Json,
  MainToWorkerMessage,
  RunningBehaviorHandle,
  SandboxBridgeMethod,
  SandboxPrimitiveBridge,
  ScriptValidationResult,
  SenseMethodName,
  WorkerInitData,
  WorkerToMainMessage,
} from './types.js';
import {
  ACTION_METHODS,
  SENSE_METHODS,
} from './types.js';
import { validateScriptStatic } from './static-validator.js';

const WORKER_BOOTSTRAP_URL = new URL('./worker-bootstrap.js', import.meta.url);

const SENSE_METHOD_SET = new Set<string>(SENSE_METHODS);
const ACTION_METHOD_SET = new Set<string>(ACTION_METHODS);

const DEFAULT_VALIDATE_TIMEOUT_MS = 2_000;
const DEFAULT_RUN_TIMEOUT_MS = 60_000;
const DEFAULT_CALL_TIMEOUT_MS = 15_000;
const DEFAULT_STOP_GRACE_MS = 15;
const MAX_TIMER_MS = 2_147_483_647;

function clampFiniteInt(
  raw: unknown,
  fallback: number,
  min: number,
  max: number = Number.MAX_SAFE_INTEGER,
): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  const floored = Math.floor(raw);
  if (floored < min) return fallback;
  return Math.min(max, floored);
}

/**
 * 归一化脚本体积上限为 `0`（不限制）或正整数。
 *
 * 与 `clampFiniteInt` 的差别在于 `0` 是**合法值**而不是回退信号：
 *   - `undefined` / 非有限数 → 沿用 `fallback`（宿主配置），避免误覆盖；
 *   - `<= 0` → `0`（显式不限）；
 *   - 正数 → 向下取整保留。
 */
function resolveScriptByteLimit(raw: unknown, fallback: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  const floored = Math.floor(raw);
  return floored > 0 ? floored : 0;
}

/**
 * 在 Worker `exit` 事件抢跑于 transferred `MessagePort` 异步队列之前时，
 * 同步排空主端端口中尚存的消息，避免已投递的最终消息被 `mainPort.close()` 丢弃。
 */
function drainPortMessages<T>(
  port: MessagePort,
  isSettled: () => boolean,
  onMessage: (msg: T) => void,
): void {
  while (!isSettled()) {
    let entry: { message: unknown } | undefined;
    try {
      entry = receiveMessageOnPort(port);
    } catch {
      break;
    }
    if (entry === undefined) break;
    onMessage(entry.message as T);
  }
}
const DEFAULT_MAX_LOGS = 200;
const DEFAULT_MAX_IN_FLIGHT_ACTIONS = 1;
const DEFAULT_MAX_IN_FLIGHT_SENSE = 4;

export interface WorkerScriptRunnerOptions {
  readonly maxScriptBytes?: number;
  readonly defaultRunTimeoutMs?: number;
  readonly defaultCallTimeoutMs?: number;
  readonly defaultStopGraceMs?: number;
  readonly maxInFlightActions?: number;
  readonly maxInFlightSense?: number;
}

function resolveBridgeMethod(
  bridge: SandboxPrimitiveBridge,
  namespace: BridgeNamespace,
  method: string,
): SandboxBridgeMethod | null {
  if (namespace === 'sense') {
    if (!SENSE_METHOD_SET.has(method)) return null;
    const fn = bridge.sense[method as SenseMethodName];
    return typeof fn === 'function' ? fn.bind(bridge.sense) : null;
  }
  if (namespace === 'actions') {
    if (!ACTION_METHOD_SET.has(method)) return null;
    const fn = bridge.actions[method as ActionMethodName];
    return typeof fn === 'function' ? fn.bind(bridge.actions) : null;
  }
  return null;
}

function normalizeStopOptions(
  reasonOrOptions?: string | BehaviorStopOptions,
): { readonly reason: string; readonly hard: boolean; readonly graceMs: number | undefined } {
  if (typeof reasonOrOptions === 'string') {
    return { reason: reasonOrOptions, hard: false, graceMs: undefined };
  }
  if (reasonOrOptions !== undefined) {
    return {
      reason: reasonOrOptions.reason ?? 'stopped',
      hard: reasonOrOptions.hard === true,
      graceMs: reasonOrOptions.graceMs,
    };
  }
  return { reason: 'stopped', hard: false, graceMs: undefined };
}

/**
 * 基于 `node:worker_threads` + `vm.Context` 的行动脚本运行器。
 */
export class WorkerScriptRunner {
  readonly #maxScriptBytes: number;
  readonly #defaultRunTimeoutMs: number;
  readonly #defaultCallTimeoutMs: number;
  readonly #defaultStopGraceMs: number;
  readonly #maxInFlightActions: number;
  readonly #maxInFlightSense: number;

  constructor(options?: WorkerScriptRunnerOptions) {
    this.#maxScriptBytes = resolveScriptByteLimit(options?.maxScriptBytes, 0);
    this.#defaultRunTimeoutMs = clampFiniteInt(
      options?.defaultRunTimeoutMs,
      DEFAULT_RUN_TIMEOUT_MS,
      0,
      MAX_TIMER_MS,
    );
    this.#defaultCallTimeoutMs = clampFiniteInt(
      options?.defaultCallTimeoutMs,
      DEFAULT_CALL_TIMEOUT_MS,
      1,
      MAX_TIMER_MS,
    );
    this.#defaultStopGraceMs = clampFiniteInt(
      options?.defaultStopGraceMs,
      DEFAULT_STOP_GRACE_MS,
      0,
      MAX_TIMER_MS,
    );
    this.#maxInFlightActions = clampFiniteInt(
      options?.maxInFlightActions,
      DEFAULT_MAX_IN_FLIGHT_ACTIONS,
      1,
    );
    this.#maxInFlightSense = clampFiniteInt(
      options?.maxInFlightSense,
      DEFAULT_MAX_IN_FLIGHT_SENSE,
      1,
    );
  }

  /**
   * 静态安全检查 + 一次性隔离 Worker 试加载校验。
   */
  async validateScript(
    code: string,
    timeoutMs: number = DEFAULT_VALIDATE_TIMEOUT_MS,
    maxScriptBytes?: number,
  ): Promise<ScriptValidationResult> {
    const effectiveMaxBytes = resolveScriptByteLimit(maxScriptBytes, this.#maxScriptBytes);
    const staticCheck = validateScriptStatic(code, { maxBytes: effectiveMaxBytes });
    if (!staticCheck.ok) {
      return { ok: false, diagnostics: staticCheck.diagnostics };
    }

    const effectiveTimeoutMs = Math.max(
      50,
      clampFiniteInt(timeoutMs, DEFAULT_VALIDATE_TIMEOUT_MS, 1, MAX_TIMER_MS),
    );
    const { port1: mainPort, port2: workerPort } = new MessageChannel();

    const initData: WorkerInitData = {
      __wispSandboxWorker: true,
      mode: 'validate',
      code,
      loadTimeoutMs: Math.max(50, effectiveTimeoutMs - 40),
      port: workerPort,
    };

    const worker = new Worker(WORKER_BOOTSTRAP_URL, {
      workerData: initData,
      transferList: [workerPort],
      env: {},
      execArgv: [],
      resourceLimits: {
        maxOldGenerationSizeMb: 128,
        maxYoungGenerationSizeMb: 32,
        codeRangeSizeMb: 32,
      },
    });

    return await new Promise<ScriptValidationResult>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const settle = (result: ScriptValidationResult): void => {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        try {
          mainPort.close();
        } catch {
          // ignore
        }
        void worker.terminate().finally(() => resolve(result));
      };

      timer = setTimeout(() => {
        settle({
          ok: false,
          diagnostics: [
            {
              code: 'VALIDATION_TIMEOUT',
              message: `Script validation timed out after ${effectiveTimeoutMs}ms.`,
            },
          ],
        });
      }, effectiveTimeoutMs);
      (timer as { unref?: () => void }).unref?.();

      const handleMessage = (msg: WorkerToMainMessage): void => {
        if (msg.type === 'validation-result') {
          if (msg.ok) {
            settle({ ok: true, meta: msg.meta });
          } else {
            settle({ ok: false, diagnostics: msg.diagnostics });
          }
        }
      };

      mainPort.on('message', handleMessage);

      worker.on('error', (err: Error) => {
        settle({
          ok: false,
          diagnostics: [
            {
              code: 'VALIDATION_WORKER_ERROR',
              message: err.message,
            },
          ],
        });
      });

      worker.on('exit', (exitCode: number) => {
        drainPortMessages(mainPort, () => settled, handleMessage);
        if (!settled) {
          settle({
            ok: false,
            diagnostics: [
              {
                code: 'VALIDATION_WORKER_EXIT',
                message: `Validation worker exited unexpectedly with code ${exitCode}.`,
              },
            ],
          });
        }
      });
    });
  }

  /**
   * 在独立 Worker 线程中启动行为脚本，返回可硬中断的执行句柄。
   */
  start(
    code: string,
    params: Readonly<Record<string, Json>> | undefined,
    bridge: SandboxPrimitiveBridge,
    options?: BehaviorRunOptions,
  ): RunningBehaviorHandle {
    const runId = options?.runId ?? randomUUID();
    const startedAt = Date.now();
    const logs: BehaviorLogEntry[] = [];

    const effectiveMaxBytes = resolveScriptByteLimit(options?.maxScriptBytes, this.#maxScriptBytes);
    const staticCheck = validateScriptStatic(code, { maxBytes: effectiveMaxBytes });
    if (!staticCheck.ok) {
      const errorMsg = staticCheck.diagnostics.map((d) => `${d.code}: ${d.message}`).join('; ');
      const failedResult: BehaviorRunResult = {
        runId,
        status: 'validation-failed',
        error: errorMsg,
        logs,
        durationMs: Date.now() - startedAt,
      };
      const done = Promise.resolve(failedResult);
      return {
        runId,
        done,
        stop: async () => await done,
        isRunning: () => false,
      };
    }

    let paramsJson: string;
    try {
      paramsJson = JSON.stringify(params ?? {});
    } catch (err) {
      const failedResult: BehaviorRunResult = {
        runId,
        status: 'validation-failed',
        error: `Behavior params must be JSON-serializable: ${err instanceof Error ? err.message : String(err)}`,
        logs,
        durationMs: Date.now() - startedAt,
      };
      const done = Promise.resolve(failedResult);
      return {
        runId,
        done,
        stop: async () => await done,
        isRunning: () => false,
      };
    }

    const rawRunTimeoutMs = options?.timeoutMs;
    if (
      rawRunTimeoutMs !== undefined &&
      (typeof rawRunTimeoutMs !== 'number' || !Number.isFinite(rawRunTimeoutMs) || rawRunTimeoutMs < 0)
    ) {
      const failedResult: BehaviorRunResult = {
        runId,
        status: 'validation-failed',
        error: `Behavior timeoutMs must be 0 or a positive finite number, got ${String(rawRunTimeoutMs)}`,
        logs,
        durationMs: Date.now() - startedAt,
      };
      const done = Promise.resolve(failedResult);
      return {
        runId,
        done,
        stop: async () => await done,
        isRunning: () => false,
      };
    }

    const runTimeoutMs =
      rawRunTimeoutMs !== undefined
        ? Math.min(MAX_TIMER_MS, Math.floor(rawRunTimeoutMs))
        : this.#defaultRunTimeoutMs;
    const callTimeoutMs = Math.max(
      50,
      clampFiniteInt(options?.callTimeoutMs, this.#defaultCallTimeoutMs, 1, MAX_TIMER_MS),
    );
    const maxLogs = clampFiniteInt(options?.maxLogs, DEFAULT_MAX_LOGS, 0);
    const defaultGraceMs = clampFiniteInt(
      options?.stopGraceMs,
      this.#defaultStopGraceMs,
      0,
      MAX_TIMER_MS,
    );
    const maxInFlightActions = clampFiniteInt(
      options?.maxInFlightActions,
      this.#maxInFlightActions,
      1,
    );
    const maxInFlightSense = clampFiniteInt(
      options?.maxInFlightSense,
      this.#maxInFlightSense,
      1,
    );
    let inFlightActions = 0;
    let inFlightSense = 0;

    const { port1: mainPort, port2: workerPort } = new MessageChannel();
    const abortBuffer = new SharedArrayBuffer(4);
    const abortView = new Int32Array(abortBuffer);

    const senseMethods = SENSE_METHODS.filter(
      (name) => typeof bridge.sense[name] === 'function',
    );
    const actionMethods = ACTION_METHODS.filter(
      (name) => typeof bridge.actions[name] === 'function',
    );

    const initData: WorkerInitData = {
      __wispSandboxWorker: true,
      mode: 'run',
      code,
      paramsJson,
      senseMethods,
      actionMethods,
      loadTimeoutMs:
        runTimeoutMs > 0 && Number.isFinite(runTimeoutMs)
          ? Math.min(2_000, Math.max(100, runTimeoutMs))
          : 2_000,
      port: workerPort,
      abortBuffer,
    };

    const worker = new Worker(WORKER_BOOTSTRAP_URL, {
      workerData: initData,
      transferList: [workerPort],
      env: {},
      execArgv: [],
      resourceLimits: {
        maxOldGenerationSizeMb: 128,
        maxYoungGenerationSizeMb: 32,
        codeRangeSizeMb: 32,
      },
    });

    let settled = false;
    let stopping = false;
    let timedOut = false;
    let stopReason = 'stopped';
    let runTimer: ReturnType<typeof setTimeout> | null = null;
    let terminatePromise: Promise<number> | null = null;
    const activeCallTimers = new Set<ReturnType<typeof setTimeout>>();
    const activeCallControllers = new Set<AbortController>();

    let resolveDone!: (result: BehaviorRunResult) => void;
    const done = new Promise<BehaviorRunResult>((resolve) => {
      resolveDone = resolve;
    });

    const abortActiveCalls = (reason: string): void => {
      const abortErr = new Error(reason);
      for (const ctrl of activeCallControllers) {
        try {
          if (!ctrl.signal.aborted) {
            ctrl.abort(abortErr);
          }
        } catch {
          // ignore
        }
      }
      activeCallControllers.clear();
    };

    const clearAllTimers = (): void => {
      if (runTimer !== null) {
        clearTimeout(runTimer);
        runTimer = null;
      }
      for (const t of activeCallTimers) {
        clearTimeout(t);
      }
      activeCallTimers.clear();
    };

    const closeMainPort = (): void => {
      try {
        mainPort.close();
      } catch {
        // ignore
      }
    };

    const terminateWorkerOnce = (): Promise<number> => {
      if (terminatePromise === null) {
        terminatePromise = worker.terminate().catch(() => 1);
      }
      return terminatePromise;
    };

    const settle = (partial: Omit<BehaviorRunResult, 'runId' | 'logs' | 'durationMs'>): void => {
      if (settled) return;
      settled = true;
      abortActiveCalls('Behavior settled');
      clearAllTimers();
      closeMainPort();
      resolveDone({
        runId,
        ...partial,
        logs: [...logs],
        durationMs: Date.now() - startedAt,
      });
    };

    const replyToWorker = (msg: MainToWorkerMessage): void => {
      if (settled || stopping) return;
      try {
        mainPort.postMessage(msg);
      } catch {
        // 端口可能已关闭
      }
    };

    const handleRpcCall = async (
      callId: number,
      namespace: BridgeNamespace,
      method: string,
      argsJson: string,
    ): Promise<void> => {
      if (settled || stopping) {
        replyToWorker({ type: 'rpc-result', callId, ok: false, error: 'Behavior stopped' });
        return;
      }

      // 每次原语桥接调用前强制先过准入检查（急停 / P1 反射抢占立即拦截）
      if (bridge.checkAllowed !== undefined) {
        let allowed: { readonly ok: boolean; readonly reason?: string };
        try {
          allowed = bridge.checkAllowed();
        } catch (err) {
          allowed = {
            ok: false,
            reason: `checkAllowed threw: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
        if (!allowed.ok) {
          replyToWorker({
            type: 'rpc-result',
            callId,
            ok: false,
            error: allowed.reason ?? 'Primitive execution blocked by host',
          });
          return;
        }
      }

      const fn = resolveBridgeMethod(bridge, namespace, method);
      if (fn === null) {
        replyToWorker({
          type: 'rpc-result',
          callId,
          ok: false,
          error: `Unknown primitive "${namespace}.${method}"`,
        });
        return;
      }

      if (namespace === 'actions' && inFlightActions >= maxInFlightActions) {
        replyToWorker({
          type: 'rpc-result',
          callId,
          ok: false,
          error: `RPC concurrency limit exceeded for actions (max ${maxInFlightActions})`,
        });
        return;
      }
      if (namespace === 'sense' && inFlightSense >= maxInFlightSense) {
        replyToWorker({
          type: 'rpc-result',
          callId,
          ok: false,
          error: `RPC concurrency limit exceeded for sense (max ${maxInFlightSense})`,
        });
        return;
      }

      let parsedArgs: Json | undefined;
      try {
        const raw = JSON.parse(argsJson) as Json;
        parsedArgs = raw === null ? undefined : raw;
      } catch (err) {
        replyToWorker({
          type: 'rpc-result',
          callId,
          ok: false,
          error: `Invalid arguments JSON: ${err instanceof Error ? err.message : String(err)}`,
        });
        return;
      }

      if (namespace === 'actions') {
        inFlightActions += 1;
      } else {
        inFlightSense += 1;
      }

      let callTimer: ReturnType<typeof setTimeout> | null = null;
      const callController = new AbortController();
      activeCallControllers.add(callController);
      const releaseInFlight = (): void => {
        if (namespace === 'actions') {
          inFlightActions = Math.max(0, inFlightActions - 1);
        } else {
          inFlightSense = Math.max(0, inFlightSense - 1);
        }
        activeCallControllers.delete(callController);
      };
      const execPromise = Promise.resolve()
        .then(() => fn(parsedArgs, callController.signal))
        .finally(releaseInFlight);
      // 防止 RPC 超时先于 execPromise 结算时产生未捕获拒绝警告
      execPromise.catch(() => {});
      const effectiveCallTimeoutMs = (() => {
        if (namespace === 'actions' && method === 'castFishing') {
          const argObj =
            parsedArgs !== null && typeof parsedArgs === 'object' && !Array.isArray(parsedArgs)
              ? (parsedArgs as Record<string, unknown>)
              : null;
          const rawBudget = argObj?.['timeoutMs'];
          const castBudgetMs =
            typeof rawBudget === 'number' && Number.isFinite(rawBudget) && rawBudget > 0
              ? Math.floor(rawBudget)
              : 46_000;
          return Math.max(callTimeoutMs, Math.min(68_000, castBudgetMs + 5_000));
        }
        return callTimeoutMs;
      })();
      try {
        const timeoutPromise = new Promise<never>((_resolve, reject) => {
          callTimer = setTimeout(() => {
            const timeoutErr = new Error(
              `Primitive "${namespace}.${method}" timed out after ${effectiveCallTimeoutMs}ms`,
            );
            callController.abort(timeoutErr);
            reject(timeoutErr);
          }, effectiveCallTimeoutMs);
          (callTimer as { unref?: () => void }).unref?.();
          activeCallTimers.add(callTimer);
        });

        const value = await Promise.race([execPromise, timeoutPromise]);
        if (settled || stopping) return;

        let resultJson: string;
        try {
          const serialized = JSON.stringify(value === undefined ? null : value);
          resultJson = serialized === undefined ? 'null' : serialized;
        } catch (err) {
          replyToWorker({
            type: 'rpc-result',
            callId,
            ok: false,
            error: `Primitive "${namespace}.${method}" returned non-JSON value: ${
              err instanceof Error ? err.message : String(err)
            }`,
          });
          return;
        }

        replyToWorker({ type: 'rpc-result', callId, ok: true, resultJson });
      } catch (err) {
        if (settled || stopping) return;
        replyToWorker({
          type: 'rpc-result',
          callId,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        if (callTimer !== null) {
          clearTimeout(callTimer);
          activeCallTimers.delete(callTimer);
        }
      }
    };

    const handleMessage = (msg: WorkerToMainMessage, allowRpc: boolean): void => {
      if (settled) return;

      if (msg.type === 'log') {
        try {
          bridge.onLog?.(msg.message);
        } catch {
          // 实时状态回调异常不得打崩主线程
        }
        if (logs.length < maxLogs) {
          const entry: BehaviorLogEntry = { ts: msg.ts, message: msg.message };
          logs.push(entry);
          try {
            options?.onLog?.(entry);
          } catch {
            // 日志回调异常不得打崩主线程
          }
        }
        return;
      }

      if (msg.type === 'rpc-call') {
        if (allowRpc) {
          void handleRpcCall(msg.callId, msg.namespace, msg.method, msg.argsJson);
        }
        return;
      }

      if (msg.type === 'run-complete') {
        let parsedOutput: Json = null;
        try {
          parsedOutput = JSON.parse(msg.resultJson) as Json;
        } catch {
          parsedOutput = null;
        }
        if (stopping) {
          settle({ status: 'stopped', stopReason, output: parsedOutput });
        } else {
          settle({ status: 'completed', output: parsedOutput });
        }
        void terminateWorkerOnce();
        return;
      }

      if (msg.type === 'run-error') {
        if (stopping) {
          settle({ status: 'stopped', stopReason, error: msg.error });
        } else {
          settle({ status: 'failed', error: msg.error });
        }
        void terminateWorkerOnce();
      }
    };

    mainPort.on('message', (msg: WorkerToMainMessage) => handleMessage(msg, true));

    worker.on('error', (err: Error) => {
      if (settled) return;
      if (stopping) {
        settle({ status: 'stopped', stopReason, error: err.message });
      } else if (timedOut) {
        settle({ status: 'timeout', error: `Behavior timed out after ${runTimeoutMs}ms` });
      } else {
        settle({ status: 'failed', error: err.message });
      }
    });

    worker.on('exit', (exitCode: number) => {
      drainPortMessages(mainPort, () => settled, (msg: WorkerToMainMessage) =>
        handleMessage(msg, false),
      );
      if (settled) return;
      if (stopping) {
        settle({ status: 'stopped', stopReason });
      } else if (timedOut) {
        settle({ status: 'timeout', error: `Behavior timed out after ${runTimeoutMs}ms` });
      } else {
        settle({
          status: 'failed',
          error: `Behavior worker exited unexpectedly with code ${exitCode}`,
        });
      }
    });

    const resetTimeoutOnProgress = options?.resetTimeoutOnProgress === true;
    const maxWallTimeoutMs =
      resetTimeoutOnProgress && runTimeoutMs > 0 && Number.isFinite(runTimeoutMs)
        ? clampFiniteInt(
            options?.maxWallTimeoutMs,
            Math.max(runTimeoutMs, 10 * 60_000),
            runTimeoutMs,
            MAX_TIMER_MS,
          )
        : runTimeoutMs;
    const armRunTimer = (): void => {
      if (settled || stopping || !(runTimeoutMs > 0 && Number.isFinite(runTimeoutMs))) return;
      if (runTimer !== null) {
        clearTimeout(runTimer);
        runTimer = null;
      }
      const elapsed = Date.now() - startedAt;
      const delay = resetTimeoutOnProgress
        ? Math.max(0, Math.min(runTimeoutMs, maxWallTimeoutMs - elapsed))
        : runTimeoutMs;
      const labelMs = resetTimeoutOnProgress && delay < runTimeoutMs ? maxWallTimeoutMs : runTimeoutMs;
      runTimer = setTimeout(() => {
        if (settled || stopping) return;
        timedOut = true;
        Atomics.store(abortView, 0, 1);
        abortActiveCalls(`Behavior timed out after ${labelMs}ms`);
        closeMainPort();
        void terminateWorkerOnce().finally(() => {
          settle({
            status: 'timeout',
            error: `Behavior timed out after ${labelMs}ms`,
          });
        });
      }, delay);
      (runTimer as { unref?: () => void }).unref?.();
    };
    const touchProgress = (): void => {
      if (!resetTimeoutOnProgress || settled || stopping) return;
      armRunTimer();
    };
    if (runTimeoutMs > 0 && Number.isFinite(runTimeoutMs)) {
      armRunTimer();
    }

    const stop = async (
      reasonOrOptions?: string | BehaviorStopOptions,
    ): Promise<BehaviorRunResult> => {
      if (settled) return await done;

      const normalized = normalizeStopOptions(reasonOrOptions);
      if (!stopping) {
        stopping = true;
        stopReason = normalized.reason;
      }

      // 1. 立即通过原子共享内存通知 Worker 内同步检查点，并中止在途宿主 RPC
      Atomics.store(abortView, 0, 1);
      abortActiveCalls(`Behavior stopped (${stopReason})`);

      const graceMs = normalized.hard
        ? 0
        : clampFiniteInt(normalized.graceMs, defaultGraceMs, 0, MAX_TIMER_MS);

      // 2. 硬停模式（graceMs === 0）：直接断开端口并调用 worker.terminate() 实现 <20ms 中断
      if (graceMs <= 0) {
        clearAllTimers();
        closeMainPort();
        await terminateWorkerOnce();
        settle({ status: 'stopped', stopReason });
        return await done;
      }

      // 3. 软停模式：发送 abort 信号唤醒 sleep/RPC，短宽限窗口后仍存活则强制 terminate
      try {
        mainPort.postMessage({ type: 'abort', reason: stopReason } satisfies MainToWorkerMessage);
      } catch {
        // 端口可能已关
      }

      let graceTimer: ReturnType<typeof setTimeout> | null = null;
      const graceElapsed = new Promise<'grace-expired'>((resolve) => {
        graceTimer = setTimeout(() => resolve('grace-expired'), graceMs);
        (graceTimer as { unref?: () => void }).unref?.();
      });

      const outcome = await Promise.race([done.then(() => 'settled' as const), graceElapsed]);
      if (graceTimer !== null) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }

      if (outcome === 'grace-expired' && !settled) {
        clearAllTimers();
        closeMainPort();
        await terminateWorkerOnce();
        settle({ status: 'stopped', stopReason });
      }

      return await done;
    };

    return {
      runId,
      done,
      stop,
      isRunning: () => !settled,
      touchProgress,
    };
  }
}
