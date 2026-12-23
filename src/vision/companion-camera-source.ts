/**
 * Backend A2 (Pluggable Adapter): External Companion Camera Mod Frame Source.
 *
 * Connects to a local NeoForge 1.21.1 companion camera mod over HTTP (`POST ${url}/capture`)
 * that captures genuine in-game OpenGL RGB + linear depth buffers (including encrypted `.ysm`
 * character models, resource packs, and shaders) without changing any vision tools or OpenCV code.
 *
 * Expected HTTP response JSON:
 *   {
 *     "width": 640,
 *     "height": 360,
 *     "rgbaBase64": "<base64 Uint8Array(w*h*4)>",
 *     "depthFloat32Base64": "<base64 little-endian Float32Array(w*h) in blocks>",
 *     "pose"?: { origin, yaw, pitch, fov, cameraMode },
 *     "meta"?: { renderMs, entityCount, ysmTaggedEntities }
 *   }
 */

import type { Bot } from 'mineflayer';

import {
  clampVisionDimension,
  type VisionCaptureRequest,
  type VisionFrame,
  type VisionFrameSource,
  type VisionPose,
} from './types.js';
import { resolveVisionPose } from './world-scene-builder.js';

export interface CompanionCameraOptions {
  readonly baseUrl: string;
  readonly timeoutMs?: number;
  readonly defaultWidth?: number;
  readonly defaultHeight?: number;
  readonly fallbackSource?: VisionFrameSource;
}

export class CompanionCameraFrameSource implements VisionFrameSource {
  readonly id = 'companion-camera';
  readonly #baseUrl: string;
  readonly #timeoutMs: number;
  readonly #defaultWidth: number;
  readonly #defaultHeight: number;
  readonly #fallback: VisionFrameSource | null;

  constructor(options: CompanionCameraOptions) {
    this.#baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.#timeoutMs = options.timeoutMs ?? 5_000;
    this.#defaultWidth = options.defaultWidth ?? 640;
    this.#defaultHeight = options.defaultHeight ?? 360;
    this.#fallback = options.fallbackSource ?? null;
  }

  async capture(bot: Bot, req: VisionCaptureRequest, signal?: AbortSignal): Promise<VisionFrame> {
    const pose = resolveVisionPose(bot, req);
    const { width, height } = clampVisionDimension(
      req.width,
      req.height,
      this.#defaultWidth,
      this.#defaultHeight,
    );

    const t0 = performance.now();
    try {
      const combinedSignal =
        signal !== undefined
          ? AbortSignal.any([signal, AbortSignal.timeout(this.#timeoutMs)])
          : AbortSignal.timeout(this.#timeoutMs);

      const res = await fetch(`${this.#baseUrl}/capture`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          username: bot.username,
          width,
          height,
          pose,
          maxDistance: req.maxDistance ?? 40,
        }),
        signal: combinedSignal,
      });
      if (!res.ok) {
        throw new Error(`companion camera HTTP ${res.status}`);
      }

      const payload = (await res.json()) as {
        readonly width?: number;
        readonly height?: number;
        readonly rgbaBase64?: string;
        readonly depthFloat32Base64?: string;
        readonly pose?: VisionPose;
        readonly meta?: {
          readonly renderMs?: number;
          readonly entityCount?: number;
          readonly ysmTaggedEntities?: readonly string[];
        };
      };

      const w = typeof payload.width === 'number' && payload.width > 0 ? payload.width : width;
      const h = typeof payload.height === 'number' && payload.height > 0 ? payload.height : height;
      if (typeof payload.rgbaBase64 !== 'string' || typeof payload.depthFloat32Base64 !== 'string') {
        throw new Error('companion camera missing rgbaBase64 or depthFloat32Base64');
      }

      const rgbaRaw = Buffer.from(payload.rgbaBase64, 'base64');
      const depthRaw = Buffer.from(payload.depthFloat32Base64, 'base64');
      if (rgbaRaw.length !== w * h * 4 || depthRaw.length !== w * h * 4) {
        throw new Error('companion camera buffer dimension mismatch');
      }

      const rgba = new Uint8Array(rgbaRaw.length);
      rgba.set(rgbaRaw);
      const depthBuf = new ArrayBuffer(depthRaw.length);
      new Uint8Array(depthBuf).set(depthRaw);
      const depth = new Float32Array(depthBuf);

      const centerDepth = depth[Math.floor(h / 2) * w + Math.floor(w / 2)] ?? Number.POSITIVE_INFINITY;

      return {
        width: w,
        height: h,
        pose: payload.pose ?? pose,
        capturedAtMs: Date.now(),
        source: 'companion',
        rgba,
        depth,
        meta: {
          renderMs: payload.meta?.renderMs ?? Math.round(performance.now() - t0),
          blockCount: 0,
          quadCount: 0,
          entityCount: payload.meta?.entityCount ?? 0,
          ysmTaggedEntities: payload.meta?.ysmTaggedEntities ?? [],
          centerDepthBlocks: Number.isFinite(centerDepth) ? Number(centerDepth.toFixed(2)) : null,
          timeOfDay: typeof bot.time?.timeOfDay === 'number' ? bot.time.timeOfDay : 6000,
          isRaining: Boolean(bot.isRaining),
        },
      };
    } catch (err) {
      if (this.#fallback !== null) {
        return this.#fallback.capture(bot, req, signal);
      }
      throw err;
    }
  }

  async dispose(): Promise<void> {
    if (this.#fallback !== null) {
      await this.#fallback.dispose();
    }
  }
}
