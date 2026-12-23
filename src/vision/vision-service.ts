/**
 * Unified Minecraft RGB-D Vision Service.
 *
 * Orchestrates:
 *   - Pluggable `VisionFrameSource` (Companion Camera Mod A2 -> WebGL2 Three.js A1 -> Software RGB-D)
 *   - Per-entity `VisionPatternStore` (built-in + model-authored OpenCV + depth patterns)
 *   - Shared warm `CvWorkerRunner` (isolated `worker_threads` + `vm` + `@techstark/opencv-js` WASM)
 *   - Previous-frame buffer per entity for `scene_change_diff`
 */

import type { Bot } from 'mineflayer';

import { CompanionCameraFrameSource } from './companion-camera-source.js';
import { CvWorkerRunner, type CvPatternRunOutcome } from './cv-worker-runner.js';
import {
  encodeRgbaToPng,
  renderDepthGridOverlay,
  renderSideBySideDepthView,
} from './png-codec.js';
import {
  computeDepthRegionStats,
  type VisionCaptureRequest,
  type VisionConfig,
  type VisionDepthOverlayMode,
  type VisionFrame,
  type VisionFrameSource,
} from './types.js';
import { VisionPatternStore } from './vision-pattern-store.js';
import { WebGlVisionFrameSource } from './webgl-renderer-host.js';

export interface VisionLookResult {
  readonly frame: VisionFrame;
  readonly pngBase64: string;
  readonly imageWidth: number;
  readonly imageHeight: number;
  readonly depthOverlay: VisionDepthOverlayMode;
  readonly altText: string;
  readonly depthSummary: {
    readonly centerBlocks: number | null;
    readonly leftBlocks: number | null;
    readonly rightBlocks: number | null;
    readonly nearBlocks: number | null;
  };
}

export interface VisionCvRunInput {
  readonly pattern: string;
  readonly params?: Readonly<Record<string, unknown>>;
  readonly capture?: VisionCaptureRequest;
  readonly returnAnnotatedImage?: boolean;
  readonly timeoutMs?: number;
}

export interface VisionCvRunResult {
  readonly ok: boolean;
  readonly pattern: string;
  readonly result?: unknown;
  readonly error?: string;
  readonly cvDurationMs: number;
  readonly renderMs: number;
  readonly source: VisionFrame['source'];
  readonly centerDepthBlocks: number | null;
  readonly drawCommandCount: number;
  readonly annotatedPngBase64?: string;
  readonly altText?: string;
  readonly width: number;
  readonly height: number;
}

export interface MinecraftVisionServiceOptions {
  readonly config: VisionConfig;
  readonly dataDir?: string;
  readonly frameSource?: VisionFrameSource;
  readonly forceSoftware?: boolean;
}

export class MinecraftVisionService {
  readonly #config: VisionConfig;
  readonly #dataDir: string | undefined;
  readonly #source: VisionFrameSource;
  readonly #cvRunner: CvWorkerRunner;
  readonly #stores = new Map<string, VisionPatternStore>();
  readonly #lastFrames = new Map<string, VisionFrame>();

  constructor(options: MinecraftVisionServiceOptions) {
    this.#config = options.config;
    this.#dataDir = options.dataDir;
    this.#cvRunner = new CvWorkerRunner();

    if (options.frameSource !== undefined) {
      this.#source = options.frameSource;
    } else {
      const webglSource = new WebGlVisionFrameSource({
        config: options.config,
        ...(options.forceSoftware === true ? { forceSoftware: true } : {}),
      });
      if (
        typeof options.config.companionCameraUrl === 'string' &&
        options.config.companionCameraUrl.trim() !== ''
      ) {
        this.#source = new CompanionCameraFrameSource({
          baseUrl: options.config.companionCameraUrl.trim(),
          ...(options.config.defaultWidth !== undefined
            ? { defaultWidth: options.config.defaultWidth }
            : {}),
          ...(options.config.defaultHeight !== undefined
            ? { defaultHeight: options.config.defaultHeight }
            : {}),
          fallbackSource: webglSource,
        });
      } else {
        this.#source = webglSource;
      }
    }
  }

  get config(): VisionConfig {
    return this.#config;
  }

  getPatternStore(entityId: string): VisionPatternStore {
    let store = this.#stores.get(entityId);
    if (store === undefined) {
      store = new VisionPatternStore({
        entityId,
        ...(this.#dataDir !== undefined ? { dataDir: this.#dataDir } : {}),
      });
      this.#stores.set(entityId, store);
    }
    return store;
  }

  /** Capture a raw RGB-D frame (`rgba` + exact `Float32Array` depth in blocks). */
  async captureFrame(
    bot: Bot,
    entityId: string,
    req: VisionCaptureRequest = {},
    signal?: AbortSignal,
  ): Promise<{ readonly frame: VisionFrame; readonly prevFrame: VisionFrame | null }> {
    const prevFrame = this.#lastFrames.get(entityId) ?? null;
    const frame = await this.#source.capture(bot, req, signal);
    this.#lastFrames.set(entityId, frame);
    return { frame, prevFrame };
  }

  /**
   * True Image Vision (slow / on-demand): renders RGB (+ optional depth grid or side-by-side
   * depth heatmap) and encodes PNG for native multimodal model inspection.
   */
  async look(
    bot: Bot,
    entityId: string,
    req: VisionCaptureRequest = {},
    signal?: AbortSignal,
  ): Promise<VisionLookResult> {
    const { frame } = await this.captureFrame(bot, entityId, req, signal);
    const depthOverlay: VisionDepthOverlayMode = req.depthOverlay ?? 'grid';

    let outRgba = frame.rgba;
    let outW = frame.width;
    let outH = frame.height;
    if (depthOverlay === 'grid') {
      outRgba = renderDepthGridOverlay(frame.rgba, frame.depth, frame.width, frame.height);
    } else if (depthOverlay === 'side_by_side') {
      const composed = renderSideBySideDepthView(
        frame.rgba,
        frame.depth,
        frame.width,
        frame.height,
        req.maxDistance ?? this.#config.maxViewDistance ?? 96,
      );
      outRgba = composed.rgba;
      outW = composed.width;
      outH = composed.height;
    }

    const pngBuf = encodeRgbaToPng(outRgba, outW, outH, 4);
    const leftStats = computeDepthRegionStats(frame.depth, frame.width, frame.height, 0, frame.height * 0.25, frame.width * 0.33, frame.height * 0.5);
    const centerStats = computeDepthRegionStats(frame.depth, frame.width, frame.height, frame.width * 0.33, frame.height * 0.25, frame.width * 0.34, frame.height * 0.5);
    const rightStats = computeDepthRegionStats(frame.depth, frame.width, frame.height, frame.width * 0.67, frame.height * 0.25, frame.width * 0.33, frame.height * 0.5);
    const fullStats = computeDepthRegionStats(frame.depth, frame.width, frame.height, 0, 0, frame.width, frame.height);

    const altText = `MC ${frame.pose.cameraMode} ${outW}x${outH} (${frame.source}, center=${frame.meta.centerDepthBlocks ?? 'sky'}B)`;
    return {
      frame,
      pngBase64: pngBuf.toString('base64'),
      imageWidth: outW,
      imageHeight: outH,
      depthOverlay,
      altText,
      depthSummary: {
        centerBlocks: centerStats.median,
        leftBlocks: leftStats.median,
        rightBlocks: rightStats.median,
        nearBlocks: fullStats.min,
      },
    };
  }

  /**
   * Fast Image Vision (OpenCV WASM + exact depth): runs a built-in or model-authored pattern.
   * Defaults to JSON/text-only output (fast); optionally renders annotated PNG overlay when
   * `returnAnnotatedImage: true` (same speed/cost as direct image inspection).
   */
  async runCvPattern(
    bot: Bot,
    entityId: string,
    input: VisionCvRunInput,
    signal?: AbortSignal,
  ): Promise<VisionCvRunResult> {
    const store = this.getPatternStore(entityId);
    const patternRec = await store.get(input.pattern);
    if (patternRec === null) {
      return {
        ok: false,
        pattern: input.pattern,
        error: `未找到视觉模式 "${input.pattern}"，可先用 mc_vision_pattern(action="list") 查看可用模式`,
        cvDurationMs: 0,
        renderMs: 0,
        source: 'software',
        centerDepthBlocks: null,
        drawCommandCount: 0,
        width: 0,
        height: 0,
      };
    }

    const { frame, prevFrame } = await this.captureFrame(bot, entityId, input.capture ?? {}, signal);
    const mergedParams = {
      ...patternRec.defaultParams,
      ...(input.params ?? {}),
    };
    const outcome: CvPatternRunOutcome = await this.#cvRunner.run({
      patternName: patternRec.name,
      code: patternRec.code,
      frame,
      prevFrame,
      params: mergedParams,
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      returnAnnotatedImage: input.returnAnnotatedImage === true,
    });

    return {
      ok: outcome.ok,
      pattern: patternRec.name,
      ...(outcome.result !== undefined ? { result: outcome.result } : {}),
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
      cvDurationMs: outcome.durationMs,
      renderMs: frame.meta.renderMs,
      source: frame.source,
      centerDepthBlocks: frame.meta.centerDepthBlocks,
      drawCommandCount: outcome.drawCommandCount,
      width: frame.width,
      height: frame.height,
      ...(outcome.annotatedPngBase64 !== undefined
        ? {
            annotatedPngBase64: outcome.annotatedPngBase64,
            altText: `OpenCV annotated [${patternRec.name}] ${frame.width}x${frame.height}`,
          }
        : {}),
    };
  }

  /** Dry-run inline pattern code on a live captured frame (used by `mc_vision_pattern(action="test")`). */
  async testInlinePattern(
    bot: Bot,
    entityId: string,
    code: string,
    params?: Readonly<Record<string, unknown>>,
    returnAnnotatedImage?: boolean,
    signal?: AbortSignal,
  ): Promise<VisionCvRunResult> {
    const { frame, prevFrame } = await this.captureFrame(bot, entityId, {}, signal);
    const outcome = await this.#cvRunner.run({
      patternName: 'inline_test',
      code,
      frame,
      prevFrame,
      ...(params !== undefined ? { params } : {}),
      returnAnnotatedImage: returnAnnotatedImage === true,
    });
    return {
      ok: outcome.ok,
      pattern: 'inline_test',
      ...(outcome.result !== undefined ? { result: outcome.result } : {}),
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
      cvDurationMs: outcome.durationMs,
      renderMs: frame.meta.renderMs,
      source: frame.source,
      centerDepthBlocks: frame.meta.centerDepthBlocks,
      drawCommandCount: outcome.drawCommandCount,
      width: frame.width,
      height: frame.height,
      ...(outcome.annotatedPngBase64 !== undefined
        ? {
            annotatedPngBase64: outcome.annotatedPngBase64,
            altText: `OpenCV test annotated ${frame.width}x${frame.height}`,
          }
        : {}),
    };
  }

  async dispose(): Promise<void> {
    this.#lastFrames.clear();
    await Promise.all([this.#source.dispose(), this.#cvRunner.dispose()]);
  }
}
