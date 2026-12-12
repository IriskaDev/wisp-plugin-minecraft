/**
 * 常驻预热战术沙箱池（`TacticSandboxPool`）。
 *
 * 特性：
 *   - 实体挂接/首次初始化即预热常驻 Worker，避免遇怪反射（`encounter_reaction`）发生线程冷启动延迟；
 *   - 执行前必过 `validateScriptStatic` 安全检查；
 *   - 通过受控 `MessagePort`/RPC 桥转发 `api.sense.*` 与 `api.actions.*`（含 `checkAllowed()` 门控）；
 *   - 超时、外部 `AbortSignal` 或同步死循环立即 `worker.terminate()`（<50ms 硬杀）并在后台无缝拉起下一枚预热 Worker。
 */

import { createHash, randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { validateScriptStatic } from '../sandbox/static-validator.js';
import type { BridgeNamespace, Json, SandboxPrimitiveBridge } from '../sandbox/types.js';
import { ACTION_METHODS, SENSE_METHODS } from '../sandbox/types.js';
import type {
  TacticMainToWorkerMessage,
  TacticWorkerEntrypoint,
  TacticWorkerToMainMessage,
} from './tactic-worker.js';

const TACTIC_WORKER_URL = new URL('./tactic-worker.js', import.meta.url);
const SENSE_SET = new Set<string>(SENSE_METHODS);
const ACTION_SET = new Set<string>(ACTION_METHODS);

export interface TacticRunOptions {
  readonly entrypoint: TacticWorkerEntrypoint;
  readonly arg: unknown;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly maxRpcCount?: number;
  /**
   * 可选脚本体积上限（UTF-8 字节）。省略 / `0` / 负数表示不限制；
   * 仅显式有限正数时拦截。
   */
  readonly maxScriptBytes?: number;
}

export interface TacticRunOutcome {
  readonly ok: boolean;
  readonly status: 'completed' | 'crashed' | 'timeout' | 'aborted' | 'validation-failed';
  readonly output?: Json;
  readonly error?: string;
  readonly durationMs: number;
  readonly rpcCount: number;
}

interface ActiveRunTracker {
  readonly runId: string;
  readonly settle: (outcome: TacticRunOutcome) => void;
  readonly handleRpc: (msg: Extract<TacticWorkerToMainMessage, { readonly type: 'rpc-call' }>) => Promise<void>;
  readonly getRpcCount: () => number;
}

export class TacticSandboxPool {
  #worker: Worker | null = null;
  #readyPromise: Promise<void> | null = null;
  #activeRun: ActiveRunTracker | null = null;
  #disposed = false;
  #queueTail: Promise<void> = Promise.resolve();

  warmup(): Promise<void> {
    if (this.#disposed) return Promise.resolve();
    if (this.#worker !== null && this.#readyPromise !== null) {
      return this.#readyPromise;
    }
    return this.#spawnWorker();
  }

  #spawnWorker(): Promise<void> {
    if (this.#disposed) return Promise.resolve();
    const w = new Worker(TACTIC_WORKER_URL, {
      workerData: { __wispTacticWorker: true },
      env: {},
      execArgv: [],
      resourceLimits: {
        maxOldGenerationSizeMb: 128,
        maxYoungGenerationSizeMb: 32,
        codeRangeSizeMb: 32,
      },
    });
    this.#worker = w;

    const readyPromise = new Promise<void>((resolveReady) => {
      let resolved = false;
      const finishReady = (): void => {
        if (resolved) return;
        resolved = true;
        resolveReady();
      };

      w.on('message', (raw: unknown) => {
        if (!raw || typeof raw !== 'object') return;
        const msg = raw as TacticWorkerToMainMessage;
        if (msg.type === 'ready') {
          finishReady();
          return;
        }
        const active = this.#activeRun;
        if (!active || msg.runId !== active.runId) return;

        if (msg.type === 'rpc-call') {
          void active.handleRpc(msg);
          return;
        }
        if (msg.type === 'run-complete') {
          let parsed: Json = { ok: true };
          try {
            parsed = JSON.parse(msg.resultJson) as Json;
          } catch {
            /* fallback */
          }
          active.settle({
            ok: true,
            status: 'completed',
            output: parsed,
            durationMs: 0,
            rpcCount: msg.rpcCount,
          });
          return;
        }
        if (msg.type === 'run-error') {
          active.settle({
            ok: false,
            status: 'crashed',
            error: msg.error,
            durationMs: 0,
            rpcCount: msg.rpcCount,
          });
        }
      });

      w.on('error', (err) => {
        finishReady();
        const wasCurrent = this.#worker === w;
        if (!wasCurrent) return;
        this.#worker = null;
        this.#readyPromise = null;
        const active = this.#activeRun;
        if (active) {
          active.settle({
            ok: false,
            status: 'crashed',
            error: err instanceof Error ? err.message : String(err),
            durationMs: 0,
            rpcCount: active.getRpcCount(),
          });
        }
        if (!this.#disposed && this.#worker === null) {
          void this.#spawnWorker();
        }
      });

      w.on('exit', (code) => {
        finishReady();
        const wasCurrent = this.#worker === w;
        if (!wasCurrent) return;
        this.#worker = null;
        this.#readyPromise = null;
        const active = this.#activeRun;
        if (active) {
          active.settle({
            ok: false,
            status: 'crashed',
            error: `Tactic worker exited unexpectedly (${code})`,
            durationMs: 0,
            rpcCount: active.getRpcCount(),
          });
        }
        if (!this.#disposed && this.#worker === null) {
          void this.#spawnWorker();
        }
      });
    });

    this.#readyPromise = readyPromise;
    return readyPromise;
  }

  async run(
    code: string,
    bridge: SandboxPrimitiveBridge,
    options: TacticRunOptions,
  ): Promise<TacticRunOutcome> {
    if (this.#disposed) {
      return {
        ok: false,
        status: 'aborted',
        error: 'TacticSandboxPool disposed',
        durationMs: 0,
        rpcCount: 0,
      };
    }

    const maxScriptBytes =
      typeof options.maxScriptBytes === 'number' && Number.isFinite(options.maxScriptBytes)
        ? Math.floor(options.maxScriptBytes)
        : 0;
    const staticCheck = validateScriptStatic(code, maxScriptBytes > 0 ? { maxBytes: maxScriptBytes } : {});
    if (!staticCheck.ok) {
      return {
        ok: false,
        status: 'validation-failed',
        error: staticCheck.diagnostics.map((d) => `${d.code}: ${d.message}`).join('; '),
        durationMs: 0,
        rpcCount: 0,
      };
    }

    const runPrev = this.#queueTail;
    let releaseQueue!: () => void;
    this.#queueTail = new Promise<void>((res) => {
      releaseQueue = res;
    });

    await runPrev.catch(() => undefined);
    try {
      return await this.#runExclusive(code, bridge, options);
    } finally {
      releaseQueue();
    }
  }

  async #runExclusive(
    code: string,
    bridge: SandboxPrimitiveBridge,
    options: TacticRunOptions,
  ): Promise<TacticRunOutcome> {
    if (this.#disposed || options.signal?.aborted) {
      return {
        ok: false,
        status: 'aborted',
        error: 'Aborted before execution',
        durationMs: 0,
        rpcCount: 0,
      };
    }

    await this.warmup();
    const worker = this.#worker;
    if (worker === null) {
      return {
        ok: false,
        status: 'crashed',
        error: 'Tactic worker unavailable',
        durationMs: 0,
        rpcCount: 0,
      };
    }

    const startedAt = Date.now();
    const runId = randomUUID();
    const codeHash = createHash('sha256').update(code).digest('hex');
    const timeoutMs = Math.max(50, Math.min(30_000, Math.floor(options.timeoutMs)));
    const maxRpc = Math.max(10, Math.min(300, Math.floor(options.maxRpcCount ?? 180)));
    let rpcCount = 0;

    let argJson = '{}';
    try {
      argJson = JSON.stringify(options.arg ?? {});
    } catch {
      return {
        ok: false,
        status: 'validation-failed',
        error: 'Tactic argument must be JSON-serializable',
        durationMs: Date.now() - startedAt,
        rpcCount: 0,
      };
    }

    return await new Promise<TacticRunOutcome>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const rpcCallAbortController = new AbortController();

      const cleanupListeners = (): void => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        options.signal?.removeEventListener('abort', onAbortSignal);
      };

      const terminateAndRespawn = (): void => {
        if (this.#worker === worker) {
          this.#worker = null;
          this.#readyPromise = null;
        }
        void worker.terminate().catch(() => undefined);
        if (!this.#disposed && this.#worker === null) {
          void this.#spawnWorker();
        }
      };

      const settle = (outcome: TacticRunOutcome, killWorker = false): void => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        try {
          rpcCallAbortController.abort();
        } catch {
          /* ignore */
        }
        if (this.#activeRun?.runId === runId) {
          this.#activeRun = null;
        }
        if (killWorker) {
          terminateAndRespawn();
        }
        resolve({
          ...outcome,
          durationMs: Date.now() - startedAt,
          rpcCount: Math.max(rpcCount, outcome.rpcCount),
        });
      };

      const sendToWorker = (msg: TacticMainToWorkerMessage): void => {
        try {
          worker.postMessage(msg);
        } catch {
          /* worker already closing */
        }
      };

      const onAbortSignal = (): void => {
        sendToWorker({ type: 'abort', runId, reason: 'signal-aborted' });
        settle(
          {
            ok: false,
            status: 'aborted',
            error: 'Aborted by caller signal',
            durationMs: Date.now() - startedAt,
            rpcCount,
          },
          true,
        );
      };

      options.signal?.addEventListener('abort', onAbortSignal, { once: true });

      timer = setTimeout(() => {
        sendToWorker({ type: 'abort', runId, reason: 'timeout' });
        settle(
          {
            ok: false,
            status: 'timeout',
            error: `Tactic execution timed out after ${timeoutMs}ms`,
            durationMs: Date.now() - startedAt,
            rpcCount,
          },
          true,
        );
      }, timeoutMs);
      (timer as { unref?: () => void }).unref?.();

      const resolveMethod = (ns: BridgeNamespace, method: string) => {
        if (ns === 'sense' && SENSE_SET.has(method)) {
          const fn = Reflect.get(bridge.sense, method);
          return typeof fn === 'function' ? fn.bind(bridge.sense) : null;
        }
        if (ns === 'actions' && ACTION_SET.has(method)) {
          const fn = Reflect.get(bridge.actions, method);
          return typeof fn === 'function' ? fn.bind(bridge.actions) : null;
        }
        return null;
      };

      this.#activeRun = {
        runId,
        getRpcCount: () => rpcCount,
        settle: (o) => settle(o, false),
        handleRpc: async (rpcMsg) => {
          if (settled) return;
          rpcCount += 1;
          if (rpcCount > maxRpc) {
            sendToWorker({
              type: 'rpc-result',
              runId,
              callId: rpcMsg.callId,
              ok: false,
              error: `Tactic RPC limit exceeded (${maxRpc})`,
            });
            settle(
              {
                ok: false,
                status: 'crashed',
                error: `Tactic RPC limit exceeded (${maxRpc})`,
                durationMs: Date.now() - startedAt,
                rpcCount,
              },
              true,
            );
            return;
          }

          if (bridge.checkAllowed) {
            const allow = bridge.checkAllowed();
            if (!allow.ok) {
              sendToWorker({
                type: 'rpc-result',
                runId,
                callId: rpcMsg.callId,
                ok: false,
                error: allow.reason ?? 'Interrupted by runtime guard',
              });
              return;
            }
          }

          const fn = resolveMethod(rpcMsg.namespace, rpcMsg.method);
          if (fn === null) {
            sendToWorker({
              type: 'rpc-result',
              runId,
              callId: rpcMsg.callId,
              ok: false,
              error: `Unknown method api.${rpcMsg.namespace}.${rpcMsg.method}`,
            });
            return;
          }

          let args: Json | undefined = undefined;
          if (rpcMsg.argsJson !== '' && rpcMsg.argsJson !== 'undefined') {
            try {
              args = JSON.parse(rpcMsg.argsJson) as Json;
            } catch {
              sendToWorker({
                type: 'rpc-result',
                runId,
                callId: rpcMsg.callId,
                ok: false,
                error: 'Invalid JSON args',
              });
              return;
            }
          }

          try {
            const res = await (fn as (a?: Json, s?: AbortSignal) => Json | Promise<Json>)(
              args,
              rpcCallAbortController.signal,
            );
            if (settled) return;
            sendToWorker({
              type: 'rpc-result',
              runId,
              callId: rpcMsg.callId,
              ok: true,
              resultJson: JSON.stringify(res ?? null),
            });
          } catch (err) {
            if (settled) return;
            sendToWorker({
              type: 'rpc-result',
              runId,
              callId: rpcMsg.callId,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        },
      };

      sendToWorker({
        type: 'run',
        runId,
        code,
        codeHash,
        entrypoint: options.entrypoint,
        argJson,
        timeoutMs,
      });
    });
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    if (this.#activeRun) {
      this.#activeRun.settle({
        ok: false,
        status: 'aborted',
        error: 'Sandbox pool disposed',
        durationMs: 0,
        rpcCount: this.#activeRun.getRpcCount(),
      });
      this.#activeRun = null;
    }
    const w = this.#worker;
    this.#worker = null;
    this.#readyPromise = null;
    if (w !== null) {
      await w.terminate().catch(() => undefined);
    }
  }
}
