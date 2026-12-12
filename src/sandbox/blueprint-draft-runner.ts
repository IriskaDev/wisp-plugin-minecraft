/**
 * 隔离的蓝图参数化生成脚本异步执行器（调度 `blueprint-draft-worker.ts`）。
 */

import { Worker } from 'node:worker_threads';
import type { BlueprintDraftWorkerOutput } from './blueprint-draft-worker.js';

const MAX_INPUT_JSON_BYTES = 524_288;
const DEFAULT_TIMEOUT_MS = 2_000;
const MIN_TIMEOUT_MS = 50;
const MAX_TIMEOUT_MS = 4_000;
const MAX_CONCURRENT_DRAFT_WORKERS = 4;

let activeWorkers = 0;

export interface RunBlueprintDraftJsInput {
  readonly code: string;
  readonly input?: Record<string, unknown>;
  readonly timeoutMs?: number;
  /**
   * 可选脚本字符数上限。省略 / `0` / 负数表示不限制；
   * 仅显式有限正数时拦截。
   */
  readonly maxCodeChars?: number;
}

export interface RunBlueprintDraftJsResult {
  readonly ok: boolean;
  readonly blocks: readonly unknown[];
  readonly reservedAir: readonly unknown[];
  readonly label?: string;
  readonly logs: readonly string[];
  readonly logsTruncated: boolean;
  readonly elapsedMs: number;
  readonly error?: string;
}

function clampTimeoutMs(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_TIMEOUT_MS;
  }
  return Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Math.floor(raw)));
}

function errorResult(error: string, elapsedMs = 0): RunBlueprintDraftJsResult {
  return {
    ok: false,
    blocks: [],
    reservedAir: [],
    logs: [],
    logsTruncated: false,
    elapsedMs,
    error,
  };
}

export async function runBlueprintDraftJs(
  args: RunBlueprintDraftJsInput,
): Promise<RunBlueprintDraftJsResult> {
  const startMs = Date.now();
  const code = typeof args.code === 'string' ? args.code : '';
  if (code.trim().length === 0) {
    return errorResult('code 不能为空');
  }
  if (
    typeof args.maxCodeChars === 'number' &&
    Number.isFinite(args.maxCodeChars) &&
    args.maxCodeChars > 0 &&
    code.length > args.maxCodeChars
  ) {
    return errorResult(`code 长度超过 ${String(args.maxCodeChars)} 字符上限`);
  }

  let inputJson = '{}';
  if (args.input !== undefined) {
    try {
      inputJson = JSON.stringify(args.input) ?? '{}';
    } catch (err) {
      return errorResult(
        `input 无法序列化为 JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (Buffer.byteLength(inputJson, 'utf8') > MAX_INPUT_JSON_BYTES) {
      return errorResult(`input 序列化体积超过 ${String(MAX_INPUT_JSON_BYTES)} 字节上限`);
    }
  }

  if (activeWorkers >= MAX_CONCURRENT_DRAFT_WORKERS) {
    return errorResult('当前蓝图计算并发已达上限，请稍后重试');
  }

  const timeoutMs = clampTimeoutMs(args.timeoutMs);
  const workerUrl = new URL('./blueprint-draft-worker.js', import.meta.url);

  activeWorkers += 1;
  return await new Promise<RunBlueprintDraftJsResult>((resolve) => {
    let settled = false;
    let worker: Worker;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (out: RunBlueprintDraftJsResult): void => {
      if (settled) return;
      settled = true;
      activeWorkers = Math.max(0, activeWorkers - 1);
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
      resolve(out);
    };

    try {
      worker = new Worker(workerUrl, {
        workerData: { code, inputJson, timeoutMs },
        env: {},
        execArgv: [],
        resourceLimits: {
          maxOldGenerationSizeMb: 64,
          maxYoungGenerationSizeMb: 16,
          codeRangeSizeMb: 16,
        },
      });
    } catch (err) {
      finish(
        errorResult(
          `蓝图沙箱启动失败: ${err instanceof Error ? err.message : String(err)}`,
          Date.now() - startMs,
        ),
      );
      return;
    }

    killTimer = setTimeout(() => {
      void worker.terminate().catch(() => {});
      finish(
        errorResult(
          `蓝图计算超时（超过 ${String(timeoutMs)}ms），请检查是否存在死循环`,
          Date.now() - startMs,
        ),
      );
    }, timeoutMs + 250);
    killTimer.unref();

    worker.once('message', (rawMsg: unknown) => {
      const elapsedMs = Date.now() - startMs;
      void worker.terminate().catch(() => {});
      if (rawMsg === null || typeof rawMsg !== 'object') {
        finish(errorResult('蓝图沙箱返回格式无效', elapsedMs));
        return;
      }
      const msg = rawMsg as BlueprintDraftWorkerOutput;
      const logs = Array.isArray(msg.logs) ? msg.logs : [];
      if (msg.ok !== true) {
        finish({
          ok: false,
          blocks: [],
          reservedAir: [],
          logs,
          logsTruncated: msg.logsTruncated === true,
          elapsedMs,
          error: typeof msg.error === 'string' && msg.error.length > 0 ? msg.error : '蓝图脚本执行失败',
        });
        return;
      }

      const rawRes = msg.result;
      if (rawRes === null || typeof rawRes !== 'object' || Array.isArray(rawRes)) {
        finish({
          ok: false,
          blocks: [],
          reservedAir: [],
          logs,
          logsTruncated: msg.logsTruncated === true,
          elapsedMs,
          error: '蓝图生成函数必须返回对象 { blocks: [...], reservedAir?: [...] }',
        });
        return;
      }
      const resObj = rawRes as Record<string, unknown>;
      const blocks = Array.isArray(resObj['blocks']) ? resObj['blocks'] : [];
      const reservedAir = Array.isArray(resObj['reservedAir']) ? resObj['reservedAir'] : [];
      const label =
        typeof resObj['label'] === 'string' && resObj['label'].trim() !== ''
          ? resObj['label'].trim()
          : undefined;
      finish({
        ok: true,
        blocks,
        reservedAir,
        ...(label !== undefined ? { label } : {}),
        logs,
        logsTruncated: msg.logsTruncated === true,
        elapsedMs,
      });
    });

    worker.once('error', (err) => {
      const elapsedMs = Date.now() - startMs;
      void worker.terminate().catch(() => {});
      const errMsg = err instanceof Error ? err.message : String(err);
      finish(errorResult(`蓝图沙箱异常终止: ${errMsg}`, elapsedMs));
    });

    worker.once('exit', (exitCode) => {
      if (settled) return;
      const elapsedMs = Date.now() - startMs;
      finish(
        errorResult(
          exitCode === 0 ? '蓝图沙箱提前退出未返回结果' : `蓝图沙箱异常退出 (exit=${String(exitCode)})`,
          elapsedMs,
        ),
      );
    });
  });
}
