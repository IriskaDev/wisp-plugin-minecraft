/**
 * 常驻预热战术执行 Worker 引导器（独立 `node:worker_threads` 线程内运行）。
 *
 * 与通用行为脚本沙箱同级隔离：
 *   - `vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } })`
 *   - 遮蔽 `SharedArrayBuffer` / `Atomics` / `WebAssembly`
 *   - 通过 `sha256(code)` 缓存编译后的 `vm.Script`，实现遇怪反应零冷启动；
 *   - 支持 `export async function react(api, snapshot)`、`export async function engage(api, params)` 或 `run`；
 *   - 不含任何 `eval(` 或 `new Function(`。
 */

import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { parseModuleExports } from '../sandbox/worker-bootstrap.js';
import {
  ACTION_METHODS,
  SENSE_METHODS,
  type BridgeNamespace,
} from '../sandbox/types.js';

export type TacticWorkerEntrypoint = 'react' | 'engage' | 'assist' | 'run';

export type TacticMainToWorkerMessage =
  | {
      readonly type: 'run';
      readonly runId: string;
      readonly code: string;
      readonly codeHash: string;
      readonly entrypoint: TacticWorkerEntrypoint;
      readonly argJson: string;
      readonly timeoutMs: number;
    }
  | {
      readonly type: 'abort';
      readonly runId: string;
      readonly reason: string;
    }
  | {
      readonly type: 'rpc-result';
      readonly runId: string;
      readonly callId: string;
      readonly ok: boolean;
      readonly resultJson?: string;
      readonly error?: string;
    };

export type TacticWorkerToMainMessage =
  | { readonly type: 'ready' }
  | {
      readonly type: 'rpc-call';
      readonly runId: string;
      readonly callId: string;
      readonly namespace: BridgeNamespace;
      readonly method: string;
      readonly argsJson: string;
    }
  | {
      readonly type: 'run-complete';
      readonly runId: string;
      readonly resultJson: string;
      readonly rpcCount: number;
    }
  | {
      readonly type: 'run-error';
      readonly runId: string;
      readonly error: string;
      readonly rpcCount: number;
    };

interface CachedCompiledScript {
  readonly codeHash: string;
  readonly script: vm.Script;
  readonly codeBytes: number;
}

interface InstantiatedTacticRun {
  readonly setActiveContext: (ctx: ActiveRunHarness | null) => void;
  readonly invokeEntry: (entrypoint: TacticWorkerEntrypoint, argJson: string) => Promise<string>;
}

interface ActiveRunHarness {
  readonly runId: string;
  readonly invokeRpc: (ns: BridgeNamespace, method: string, argsJson: string) => Promise<string>;
  readonly isAborted: () => boolean;
}

const HARNESS_CODE = `
'use strict';
(function __wispCreateTacticHarness__(hostBridge, senseMethods, actionMethods) {
  let _active = null;
  function _setActive(next) {
    _active = next;
  }
  function _hasNonFinite(val, depth) {
    if (depth > 10 || val === null || val === undefined) return false;
    if (typeof val === 'number') return !Number.isFinite(val);
    if (typeof val !== 'object') return false;
    if (Array.isArray(val)) {
      for (let i = 0; i < val.length; i += 1) {
        if (_hasNonFinite(val[i], depth + 1)) return true;
      }
      return false;
    }
    const keys = Object.keys(val);
    for (let i = 0; i < keys.length; i += 1) {
      if (_hasNonFinite(val[keys[i]], depth + 1)) return true;
    }
    return false;
  }
  function _wrapMethod(ns, methodName) {
    return async function _rpcMethod(args) {
      if (_active === null) {
        throw new Error('Tactic context is not active.');
      }
      if (_active.isAborted()) {
        throw new Error('Tactic aborted.');
      }
      if (args !== undefined && _hasNonFinite(args, 0)) {
        throw new Error('Non-finite NaN/Infinity argument for api.' + ns + '.' + methodName);
      }
      let serialized = 'undefined';
      if (args !== undefined) {
        try {
          const encoded = JSON.stringify(args);
          if (encoded === undefined) throw new Error('args not serializable');
          serialized = encoded;
        } catch (err) {
          throw new Error('Invalid args for api.' + ns + '.' + methodName);
        }
      }
      let rawJson;
      try {
        rawJson = await _active.invokeRpc(ns, methodName, serialized);
      } catch (err) {
        const msg = err && typeof err.message === 'string' ? String(err.message) : 'RPC failed';
        throw new Error(msg);
      }
      if (rawJson === undefined || rawJson === '' || rawJson === 'undefined') {
        return undefined;
      }
      return JSON.parse(rawJson);
    };
  }
  const senseObj = Object.create(null);
  for (let i = 0; i < senseMethods.length; i += 1) {
    const m = senseMethods[i];
    Object.defineProperty(senseObj, m, { value: _wrapMethod('sense', m), enumerable: true, writable: false, configurable: false });
  }
  Object.freeze(senseObj);
  const actionsObj = Object.create(null);
  for (let i = 0; i < actionMethods.length; i += 1) {
    const m = actionMethods[i];
    Object.defineProperty(actionsObj, m, { value: _wrapMethod('actions', m), enumerable: true, writable: false, configurable: false });
  }
  Object.freeze(actionsObj);
  const apiObj = Object.freeze({
    sense: senseObj,
    actions: actionsObj,
    get aborted() {
      return _active === null ? true : _active.isAborted();
    },
    sleep: function sleep(ms) {
      const n = typeof ms === 'number' && Number.isFinite(ms) ? Math.max(0, Math.min(5000, Math.floor(ms))) : 0;
      return new Promise((resolve) => {
        hostBridge.setTimer(() => resolve(), n);
      });
    },
    log: function log() {},
  });
  async function invokeEntry(exportsObj, entrypoint, argJson) {
    const fn =
      typeof exportsObj[entrypoint] === 'function'
        ? exportsObj[entrypoint]
        : typeof exportsObj.run === 'function'
          ? exportsObj.run
          : typeof exportsObj.assist === 'function'
            ? exportsObj.assist
            : typeof exportsObj.engage === 'function'
              ? exportsObj.engage
              : typeof exportsObj.react === 'function'
                ? exportsObj.react
                : null;
    if (fn === null) {
      throw new Error('Tactic script must export async function ' + entrypoint + ' or run');
    }
    const parsedArg = argJson && argJson !== '' ? JSON.parse(argJson) : {};
    const out = await fn(apiObj, parsedArg);
    return JSON.stringify(out === undefined ? { ok: true } : out);
  }
  return { setActive: _setActive, invokeEntry };
})
`;

const HARNESS_SCRIPT = new vm.Script(HARNESS_CODE, { filename: 'tactic-harness.js' });
const MAX_CACHE_SCRIPTS = 64;
const MAX_CACHE_BYTES = 8 * 1024 * 1024;
const compiledCache = new Map<string, CachedCompiledScript>();
let compiledCacheBytes = 0;

function compileAndCacheScript(code: string, codeHash: string): CachedCompiledScript {
  const existing = compiledCache.get(codeHash);
  if (existing !== undefined) {
    compiledCache.delete(codeHash);
    compiledCache.set(codeHash, existing);
    return existing;
  }

  const parsed = parseModuleExports(code);
  if (!parsed.ok) {
    throw new Error(parsed.diagnostics.map((d) => `${d.code}: ${d.message}`).join('; '));
  }

  const returnPairs: string[] = [];
  for (const [expName, localName] of parsed.exportsMap.entries()) {
    returnPairs.push(`${expName}: ${localName}`);
  }
  const wrapped = `'use strict';\n(function __wispTacticModule__() {\n${parsed.bodyCode}\n;\nreturn { ${returnPairs.join(', ')} };\n})()`;
  const script = new vm.Script(wrapped, { filename: `tactic-${codeHash.slice(0, 8)}.js` });
  const codeBytes = Buffer.byteLength(wrapped, 'utf8');

  const entry: CachedCompiledScript = { codeHash, script, codeBytes };
  if (codeBytes <= MAX_CACHE_BYTES) {
    while (
      compiledCache.size >= MAX_CACHE_SCRIPTS ||
      (compiledCache.size > 0 && compiledCacheBytes + codeBytes > MAX_CACHE_BYTES)
    ) {
      const oldestKey = compiledCache.keys().next().value;
      if (oldestKey === undefined) break;
      const evicted = compiledCache.get(oldestKey);
      compiledCache.delete(oldestKey);
      if (evicted !== undefined) {
        compiledCacheBytes = Math.max(0, compiledCacheBytes - evicted.codeBytes);
      }
    }
    compiledCache.set(codeHash, entry);
    compiledCacheBytes += codeBytes;
  }
  return entry;
}

function instantiateTacticForRun(compiled: CachedCompiledScript): InstantiatedTacticRun {
  const sandboxGlobals = Object.create(null) as Record<string, unknown>;
  sandboxGlobals['SharedArrayBuffer'] = undefined;
  sandboxGlobals['Atomics'] = undefined;
  sandboxGlobals['WebAssembly'] = undefined;

  const vmCtx = vm.createContext(sandboxGlobals, {
    codeGeneration: { strings: false, wasm: false },
  });

  let activeHarness: ActiveRunHarness | null = null;
  const timers = new Set<ReturnType<typeof setTimeout>>();

  const hostBridge = {
    setTimer(cb: () => void, ms: number): void {
      const t = setTimeout(() => {
        timers.delete(t);
        if (activeHarness !== null && !activeHarness.isAborted()) {
          cb();
        }
      }, ms);
      timers.add(t);
    },
  };

  const harnessFactory = HARNESS_SCRIPT.runInContext(vmCtx) as (
    bridge: typeof hostBridge,
    senses: readonly string[],
    actions: readonly string[],
  ) => {
    setActive(h: ActiveRunHarness | null): void;
    invokeEntry(exportsObj: Record<string, unknown>, entrypoint: string, argJson: string): Promise<string>;
  };

  const harness = harnessFactory(hostBridge, SENSE_METHODS, ACTION_METHODS);

  const exportsObj = compiled.script.runInContext(vmCtx, { timeout: 1_000 }) as Record<string, unknown>;

  return {
    setActiveContext(ctx: ActiveRunHarness | null): void {
      activeHarness = ctx;
      if (ctx === null) {
        for (const t of timers) clearTimeout(t);
        timers.clear();
        harness.setActive(null);
      } else {
        harness.setActive(ctx);
      }
    },
    invokeEntry(entrypoint: TacticWorkerEntrypoint, argJson: string): Promise<string> {
      return harness.invokeEntry(exportsObj, entrypoint, argJson);
    },
  };
}

function runTacticWorkerLoop(): void {
  const port = parentPort;
  if (!port) return;

  let currentRunId: string | null = null;
  let currentAborted = false;
  let rpcCount = 0;
  let callSeq = 0;
  const pendingCalls = new Map<
    string,
    { readonly resolve: (json: string) => void; readonly reject: (err: Error) => void }
  >();

  const post = (msg: TacticWorkerToMainMessage): void => {
    port.postMessage(msg);
  };

  const rejectAllPending = (reason: string): void => {
    for (const [id, entry] of pendingCalls.entries()) {
      pendingCalls.delete(id);
      entry.reject(new Error(reason));
    }
  };

  port.on('message', (raw: unknown) => {
    if (!raw || typeof raw !== 'object') return;
    const msg = raw as TacticMainToWorkerMessage;

    if (msg.type === 'abort') {
      if (msg.runId === currentRunId) {
        currentAborted = true;
        rejectAllPending(`Tactic aborted: ${msg.reason}`);
      }
      return;
    }

    if (msg.type === 'rpc-result') {
      if (msg.runId !== currentRunId) return;
      const pending = pendingCalls.get(msg.callId);
      if (!pending) return;
      pendingCalls.delete(msg.callId);
      if (msg.ok) {
        pending.resolve(msg.resultJson ?? '{}');
      } else {
        pending.reject(new Error(msg.error ?? 'RPC failed'));
      }
      return;
    }

    if (msg.type === 'run') {
      currentRunId = msg.runId;
      currentAborted = false;
      rpcCount = 0;
      const runId = msg.runId;

      void (async () => {
        let instance: InstantiatedTacticRun | null = null;
        try {
          const digest = msg.codeHash || createHash('sha256').update(msg.code).digest('hex');
          const compiledScript = compileAndCacheScript(msg.code, digest);
          instance = instantiateTacticForRun(compiledScript);

          const harnessCtx: ActiveRunHarness = {
            runId,
            isAborted: () => currentAborted || currentRunId !== runId,
            invokeRpc: (ns: BridgeNamespace, method: string, argsJson: string): Promise<string> => {
              if (currentAborted || currentRunId !== runId) {
                return Promise.reject(new Error('Tactic aborted'));
              }
              rpcCount += 1;
              if (rpcCount > 300) {
                return Promise.reject(new Error('Tactic RPC quota exceeded (>300)'));
              }
              callSeq += 1;
              const callId = `tc-${callSeq}`;
              return new Promise<string>((resolve, reject) => {
                pendingCalls.set(callId, { resolve, reject });
                post({
                  type: 'rpc-call',
                  runId,
                  callId,
                  namespace: ns,
                  method,
                  argsJson,
                });
              });
            },
          };

          instance.setActiveContext(harnessCtx);
          const resultJson = await instance.invokeEntry(msg.entrypoint, msg.argJson);
          instance.setActiveContext(null);
          rejectAllPending('run completed');
          if (currentRunId === runId) {
            currentRunId = null;
            post({ type: 'run-complete', runId, resultJson, rpcCount });
          }
        } catch (err) {
          instance?.setActiveContext(null);
          rejectAllPending('run error');
          if (currentRunId === runId) {
            currentRunId = null;
            post({
              type: 'run-error',
              runId,
              error: err instanceof Error ? err.message : String(err),
              rpcCount,
            });
          }
        }
      })();
    }
  });

  post({ type: 'ready' });
}

if (
  !isMainThread &&
  workerData !== null &&
  typeof workerData === 'object' &&
  (workerData as Record<string, unknown>)['__wispTacticWorker'] === true
) {
  runTacticWorkerLoop();
}
