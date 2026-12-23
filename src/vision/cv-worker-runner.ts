/**
 * Host controller for the persistent isolated OpenCV WASM (`cv-worker.mjs`) worker thread.
 *
 * Manages warm worker reuse, hard wall-clock timeouts (terminating and respawning wedged
 * workers), and optional annotated PNG rendering when `returnAnnotatedImage === true`.
 */

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

import {
  depthToHeatmapRgb,
  encodeRgbaToPng,
  parseColor,
  RgbaCanvas,
} from './png-codec.js';
import type { VisionFrame } from './types.js';
import { validateVisionPatternCode } from './vision-pattern-store.js';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const WORKER_SCRIPT = join(MODULE_DIR, 'cv-worker.mjs');

export type CvDrawCommand =
  | { readonly kind: 'rect'; readonly x: number; readonly y: number; readonly w: number; readonly h: number; readonly color: string; readonly thickness: number }
  | { readonly kind: 'fillRect'; readonly x: number; readonly y: number; readonly w: number; readonly h: number; readonly color: string }
  | { readonly kind: 'line'; readonly x1: number; readonly y1: number; readonly x2: number; readonly y2: number; readonly color: string; readonly thickness: number }
  | { readonly kind: 'circle'; readonly cx: number; readonly cy: number; readonly radius: number; readonly color: string; readonly thickness: number }
  | { readonly kind: 'text'; readonly x: number; readonly y: number; readonly text: string; readonly color: string }
  | { readonly kind: 'depthHeatmap'; readonly alpha: number; readonly maxDist: number };

export interface CvPatternRunRequest {
  readonly patternName: string;
  readonly code: string;
  readonly frame: VisionFrame;
  readonly prevFrame?: VisionFrame | null;
  readonly params?: Readonly<Record<string, unknown>>;
  readonly timeoutMs?: number;
  readonly returnAnnotatedImage?: boolean;
}

export interface CvPatternRunOutcome {
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: string;
  readonly durationMs: number;
  readonly drawCommandCount: number;
  readonly annotatedPngBase64?: string;
}

interface WorkerReply {
  readonly id: number;
  readonly ok: boolean;
  readonly data?: {
    readonly result: unknown;
    readonly drawCommands: readonly CvDrawCommand[];
    readonly durationMs: number;
  };
  readonly error?: string;
}

export function renderAnnotatedOverlayPng(
  frame: VisionFrame,
  commands: readonly CvDrawCommand[],
): Buffer {
  const canvas = new RgbaCanvas(frame.width, frame.height, frame.rgba);
  for (const cmd of commands) {
    if (cmd.kind === 'depthHeatmap') {
      const a = Math.max(0.05, Math.min(1, cmd.alpha));
      const inv = 1 - a;
      for (let i = 0; i < frame.width * frame.height; i += 1) {
        const [r, g, b] = depthToHeatmapRgb(frame.depth[i] ?? Number.POSITIVE_INFINITY, cmd.maxDist);
        const o = i * 4;
        canvas.data[o] = Math.round(r * a + (canvas.data[o] ?? 0) * inv);
        canvas.data[o + 1] = Math.round(g * a + (canvas.data[o + 1] ?? 0) * inv);
        canvas.data[o + 2] = Math.round(b * a + (canvas.data[o + 2] ?? 0) * inv);
      }
      continue;
    }
    if (cmd.kind === 'rect') {
      canvas.drawRect(cmd.x, cmd.y, cmd.w, cmd.h, parseColor(cmd.color, { r: 34, g: 197, b: 94, a: 255 }), cmd.thickness);
    } else if (cmd.kind === 'fillRect') {
      canvas.fillRect(cmd.x, cmd.y, cmd.w, cmd.h, parseColor(cmd.color, { r: 34, g: 197, b: 94, a: 90 }));
    } else if (cmd.kind === 'line') {
      canvas.drawLine(cmd.x1, cmd.y1, cmd.x2, cmd.y2, parseColor(cmd.color, { r: 6, g: 182, b: 212, a: 255 }), cmd.thickness);
    } else if (cmd.kind === 'circle') {
      canvas.drawCircle(cmd.cx, cmd.cy, cmd.radius, parseColor(cmd.color, { r: 250, g: 204, b: 21, a: 255 }), cmd.thickness);
    } else if (cmd.kind === 'text') {
      canvas.drawText(cmd.x, cmd.y, cmd.text, parseColor(cmd.color, { r: 255, g: 255, b: 255, a: 255 }));
    }
  }
  return encodeRgbaToPng(canvas.data, frame.width, frame.height, 4);
}

export class CvWorkerRunner {
  #worker: Worker | null = null;
  #reqSeq = 0;
  #chain: Promise<void> = Promise.resolve();
  #disposed = false;

  #ensureWorker(): Worker {
    if (this.#worker !== null) return this.#worker;
    const worker = new Worker(WORKER_SCRIPT);
    worker.unref();
    worker.once('exit', () => {
      if (this.#worker === worker) {
        this.#worker = null;
      }
    });
    this.#worker = worker;
    return worker;
  }

  async #resetWorker(): Promise<void> {
    const w = this.#worker;
    this.#worker = null;
    if (w !== null) {
      await w.terminate().catch(() => {});
    }
  }

  async run(req: CvPatternRunRequest): Promise<CvPatternRunOutcome> {
    if (this.#disposed) {
      return { ok: false, error: 'CvWorkerRunner 已关闭', durationMs: 0, drawCommandCount: 0 };
    }
    const validationErr = validateVisionPatternCode(req.code);
    if (validationErr !== null) {
      return { ok: false, error: validationErr, durationMs: 0, drawCommandCount: 0 };
    }

    // Serialize runs on the warm OpenCV worker to keep WASM heap deterministic
    let release!: () => void;
    const prev = this.#chain;
    this.#chain = new Promise<void>((r) => {
      release = r;
    });
    await prev;
    try {
      return await this.#runSerialized(req);
    } finally {
      release();
    }
  }

  async #runSerialized(req: CvPatternRunRequest): Promise<CvPatternRunOutcome> {
    const t0 = performance.now();
    const vmTimeoutMs = Math.max(150, Math.min(3500, req.timeoutMs ?? 1500));
    const hardTimeoutMs = vmTimeoutMs + 8000; // allow first-run WASM cold start
    const worker = this.#ensureWorker();
    const id = (this.#reqSeq += 1);

    const canReusePrev =
      req.prevFrame !== undefined &&
      req.prevFrame !== null &&
      req.prevFrame.width === req.frame.width &&
      req.prevFrame.height === req.frame.height;

    const reply = await new Promise<WorkerReply>((resolve) => {
      let settled = false;
      const finish = (rep: WorkerReply) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        worker.off('message', onMsg);
        worker.off('error', onErr);
        worker.off('exit', onExit);
        resolve(rep);
      };

      const onMsg = (msg: WorkerReply) => {
        if (msg && msg.id === id) finish(msg);
      };
      const onErr = (err: Error) => {
        finish({ id, ok: false, error: `OpenCV Worker 错误：${err.message}` });
      };
      const onExit = (code: number) => {
        finish({ id, ok: false, error: `OpenCV Worker 异常退出（code=${code}）` });
      };
      const timer = setTimeout(() => {
        void this.#resetWorker();
        finish({ id, ok: false, error: `OpenCV 模式执行超时（>${vmTimeoutMs}ms）` });
      }, hardTimeoutMs);

      worker.on('message', onMsg);
      worker.once('error', onErr);
      worker.once('exit', onExit);

      worker.postMessage({
        id,
        type: 'run',
        patternName: req.patternName,
        code: req.code,
        params: req.params ?? {},
        timeoutMs: vmTimeoutMs,
        frame: {
          width: req.frame.width,
          height: req.frame.height,
          pose: req.frame.pose,
          rgba: req.frame.rgba,
          depth: req.frame.depth,
          prevRgba: canReusePrev ? req.prevFrame!.rgba : null,
          prevDepth: canReusePrev ? req.prevFrame!.depth : null,
        },
      });
    });

    if (!reply.ok || reply.data === undefined) {
      return {
        ok: false,
        error: reply.error ?? 'OpenCV 模式执行失败',
        durationMs: Math.round(performance.now() - t0),
        drawCommandCount: 0,
      };
    }

    let annotatedPngBase64: string | undefined;
    if (req.returnAnnotatedImage === true) {
      const png = renderAnnotatedOverlayPng(req.frame, reply.data.drawCommands);
      annotatedPngBase64 = png.toString('base64');
    }

    return {
      ok: true,
      result: reply.data.result,
      durationMs: reply.data.durationMs,
      drawCommandCount: reply.data.drawCommands.length,
      ...(annotatedPngBase64 !== undefined ? { annotatedPngBase64 } : {}),
    };
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    await this.#resetWorker();
  }
}
