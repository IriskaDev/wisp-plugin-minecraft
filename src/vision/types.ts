/**
 * RGB-D Vision core types, camera geometry math, and pluggable frame-source contract.
 *
 * Supports two interchangeable backends through `VisionFrameSource`:
 *   - Backend A1 (default): Offscreen Three.js WebGL2 renderer using MC 1.21.1 client JAR textures
 *     (+ software RGB-D fallback for headless/CI environments without Electron).
 *   - Backend A2 (pluggable): External NeoForge 1.21.1 companion camera mod HTTP endpoint
 *     (`config.vision.companionCameraUrl`) capable of streaming live in-game frames including
 *     encrypted `.ysm` models and shaders.
 */

import type { Bot } from 'mineflayer';

export type VisionCameraMode = 'first_person' | 'third_person_back' | 'third_person_front';
export type VisionDepthOverlayMode = 'none' | 'grid' | 'side_by_side';
export type VisionFrameSourceKind = 'webgl' | 'companion' | 'software';

export interface Vec3Like {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface VisionConfig {
  readonly enabled?: boolean;
  /** Path to MC 1.21.1 client JAR containing `assets/minecraft/textures/block/*.png` & models. */
  readonly clientJarPath?: string;
  /** Optional list of resource pack ZIPs or directories (highest priority first). */
  readonly resourcePackPaths?: readonly string[];
  /** Optional mods directory containing NeoForge/Fabric mod JARs for extra block models/textures. */
  readonly modsDir?: string;
  /** Path to Electron executable used for offscreen WebGL2 rendering. */
  readonly electronPath?: string;
  /** Optional HTTP endpoint for Backend A2 companion camera mod (e.g. `http://127.0.0.1:25580`). */
  readonly companionCameraUrl?: string;
  /** Optional directory containing unencrypted YSM Bedrock `.geo.json` + `.png` packs. */
  readonly ysmPacksDir?: string;
  readonly defaultWidth?: number;
  readonly defaultHeight?: number;
  readonly maxViewDistance?: number;
  readonly idleShutdownMs?: number;
}

export type VisionProjectionMode = 'perspective' | 'orthographic';

export interface VisionBlockHighlight {
  readonly color: readonly [number, number, number];
  readonly alpha?: number;
}

export interface VisionPose {
  readonly origin: Vec3Like;
  /** Mineflayer yaw in radians (`0` = North/-Z, `+PI/2` = West/-X). */
  readonly yaw: number;
  /** Mineflayer pitch in radians (`+PI/2` = up, `-PI/2` = down). */
  readonly pitch: number;
  /** Vertical field of view in degrees (default 75). */
  readonly fov: number;
  readonly cameraMode: VisionCameraMode;
  /** Optional explicit camera up vector (prevents gimbal lock on straight-down top views). */
  readonly up?: Vec3Like;
  /** Projection mode (default `'perspective'`). */
  readonly projection?: VisionProjectionMode;
  /** Half-height in world blocks when `projection === 'orthographic'`. */
  readonly orthoHalfHeight?: number;
}

export interface VisionCaptureRequest {
  readonly cameraMode?: VisionCameraMode;
  /** Explicit camera world position override (used by Architect Studio free-cam & multi-view). */
  readonly cameraOrigin?: Vec3Like;
  /** Explicit camera up vector override (e.g. `{x:0,y:0,z:-1}` for straight-down North-up plan view). */
  readonly cameraUp?: Vec3Like;
  readonly projection?: VisionProjectionMode;
  readonly orthoHalfHeight?: number;
  readonly lookAt?: Vec3Like | { readonly entityName: string };
  readonly yaw?: number;
  readonly pitch?: number;
  readonly yawOffsetDeg?: number;
  readonly pitchOffsetDeg?: number;
  readonly fov?: number;
  readonly width?: number;
  readonly height?: number;
  readonly maxDistance?: number;
  readonly depthOverlay?: VisionDepthOverlayMode;
  /** Optional override for Minecraft `timeOfDay` (e.g. `6000` for crisp noon daylight in Studio). */
  readonly timeOfDayOverride?: number;
  /** Optional override for rain state. */
  readonly isRainingOverride?: boolean;
  /** Even bright architectural studio lighting (ignores night/cave darkness, preserves smooth AO). */
  readonly studioLighting?: boolean;
  /** Disable distance fog (useful for crisp orthographic architectural views). */
  readonly disableFog?: boolean;
  /** Skip live entities/players when rendering pure architectural models. */
  readonly skipEntities?: boolean;
  /** Optional bounding box constraint for studio renders (speeds up scanning & isolates target). */
  readonly scanBounds?: {
    readonly minX: number;
    readonly maxX: number;
    readonly minY: number;
    readonly maxY: number;
    readonly minZ: number;
    readonly maxZ: number;
  };
  /** Optional per-voxel highlight tint map keyed by `"x,y,z"` (used for revise diff visualization). */
  readonly highlightBlocks?: ReadonlyMap<string, VisionBlockHighlight>;
  /** Optional YSM model ID currently worn by the bot (used for self avatar tag/pack lookup). */
  readonly selfYsmModelId?: string | null;
  /** Optional map of player username -> YSM model ID for entity tags/unencrypted pack lookup. */
  readonly entityYsmModels?: Readonly<Record<string, string>>;
}

export interface VisionFrameMeta {
  readonly renderMs: number;
  readonly blockCount: number;
  readonly quadCount: number;
  readonly entityCount: number;
  readonly ysmTaggedEntities: readonly string[];
  readonly centerDepthBlocks: number | null;
  readonly timeOfDay: number;
  readonly isRaining: boolean;
}

export interface VisionFrame {
  readonly width: number;
  readonly height: number;
  readonly pose: VisionPose;
  readonly capturedAtMs: number;
  readonly source: VisionFrameSourceKind;
  /** Row-major top-to-bottom RGBA8 pixels (`width * height * 4`). */
  readonly rgba: Uint8Array;
  /** Row-major top-to-bottom Euclidean distance in blocks (`width * height`); `Infinity` for sky. */
  readonly depth: Float32Array;
  readonly meta: VisionFrameMeta;
}

export interface VisionFrameSource {
  readonly id: string;
  capture(bot: Bot, req: VisionCaptureRequest, signal?: AbortSignal): Promise<VisionFrame>;
  dispose(): Promise<void>;
}

export interface CameraBasis {
  readonly forward: Vec3Like;
  readonly right: Vec3Like;
  readonly up: Vec3Like;
}

export interface ProjectedWorldPoint {
  readonly hit: boolean;
  readonly distance: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface DepthRegionStats {
  readonly min: number | null;
  readonly median: number | null;
  readonly mean: number | null;
  readonly max: number | null;
  readonly hitCount: number;
  readonly totalCount: number;
  readonly validRatio: number;
}

export function clampVisionDimension(
  widthRaw: number | undefined,
  heightRaw: number | undefined,
  defaultWidth = 640,
  defaultHeight = 360,
): { readonly width: number; readonly height: number } {
  const w =
    typeof widthRaw === 'number' && Number.isFinite(widthRaw)
      ? Math.max(160, Math.min(960, Math.round(widthRaw)))
      : Math.max(160, Math.min(960, Math.round(defaultWidth)));
  const h =
    typeof heightRaw === 'number' && Number.isFinite(heightRaw)
      ? Math.max(120, Math.min(540, Math.round(heightRaw)))
      : Math.max(120, Math.min(540, Math.round(defaultHeight)));
  // Keep even dimensions for clean image/CV stride alignment
  return {
    width: w - (w % 2),
    height: h - (h % 2),
  };
}

/**
 * Compute orthonormal world-space camera basis matching Mineflayer's exact look convention:
 *   forward = (-sin(yaw) * cos(pitch), sin(pitch), -cos(yaw) * cos(pitch))
 *   right   = normalize(forward x (0, 1, 0))
 *   up      = right x forward
 */
export function computeCameraBasis(yaw: number, pitch: number, customUp?: Vec3Like): CameraBasis {
  const clampedPitch =
    customUp !== undefined
      ? Math.max(-Math.PI * 0.5, Math.min(Math.PI * 0.5, pitch))
      : Math.max(-Math.PI * 0.495, Math.min(Math.PI * 0.495, pitch));
  const cosP = Math.cos(clampedPitch);
  const fx = -Math.sin(yaw) * cosP;
  const fy = Math.sin(clampedPitch);
  const fz = -Math.cos(yaw) * cosP;
  const fLen = Math.hypot(fx, fy, fz) || 1;
  const forward: Vec3Like = { x: fx / fLen, y: fy / fLen, z: fz / fLen };

  const worldUp: Vec3Like = customUp ?? { x: 0, y: 1, z: 0 };
  // right = normalize(forward x worldUp)
  const rxRaw = forward.y * worldUp.z - forward.z * worldUp.y;
  const ryRaw = forward.z * worldUp.x - forward.x * worldUp.z;
  const rzRaw = forward.x * worldUp.y - forward.y * worldUp.x;
  const rLen = Math.hypot(rxRaw, ryRaw, rzRaw);
  const right: Vec3Like =
    rLen > 1e-6 ? { x: rxRaw / rLen, y: ryRaw / rLen, z: rzRaw / rLen } : { x: 1, y: 0, z: 0 };

  // up = right x forward
  const ux = right.y * forward.z - right.z * forward.y;
  const uy = right.z * forward.x - right.x * forward.z;
  const uz = right.x * forward.y - right.y * forward.x;
  const uLen = Math.hypot(ux, uy, uz) || 1;
  const up: Vec3Like = { x: ux / uLen, y: uy / uLen, z: uz / uLen };

  return { forward, right, up };
}

/** Compute normalized world ray direction for pixel `(px, py)` (top-left origin). */
export function computePixelRayDir(
  pose: VisionPose,
  width: number,
  height: number,
  px: number,
  py: number,
  basis?: CameraBasis,
): Vec3Like {
  const b = basis ?? computeCameraBasis(pose.yaw, pose.pitch, pose.up);
  const aspect = width / Math.max(1, height);
  const tanHalfY = Math.tan((pose.fov * Math.PI) / 360);
  const tanHalfX = tanHalfY * aspect;
  const ndcX = ((px + 0.5) / Math.max(1, width)) * 2 - 1;
  const ndcY = 1 - ((py + 0.5) / Math.max(1, height)) * 2;

  const dx = b.forward.x + ndcX * tanHalfX * b.right.x + ndcY * tanHalfY * b.up.x;
  const dy = b.forward.y + ndcX * tanHalfX * b.right.y + ndcY * tanHalfY * b.up.y;
  const dz = b.forward.z + ndcX * tanHalfX * b.right.z + ndcY * tanHalfY * b.up.z;
  const len = Math.hypot(dx, dy, dz) || 1;
  return { x: dx / len, y: dy / len, z: dz / len };
}

/** Back-project pixel `(px, py)` using its exact Euclidean depth (in blocks) to 3D world coords. */
export function projectPixelToWorld(
  frame: Pick<VisionFrame, 'width' | 'height' | 'pose' | 'depth'>,
  px: number,
  py: number,
): ProjectedWorldPoint {
  const ix = Math.max(0, Math.min(frame.width - 1, Math.round(px)));
  const iy = Math.max(0, Math.min(frame.height - 1, Math.round(py)));
  const d = frame.depth[iy * frame.width + ix] ?? Number.POSITIVE_INFINITY;
  if (!Number.isFinite(d) || d <= 0) {
    return {
      hit: false,
      distance: Number.POSITIVE_INFINITY,
      x: Number.NaN,
      y: Number.NaN,
      z: Number.NaN,
    };
  }
  const dir = computePixelRayDir(frame.pose, frame.width, frame.height, ix, iy);
  return {
    hit: true,
    distance: d,
    x: frame.pose.origin.x + dir.x * d,
    y: frame.pose.origin.y + dir.y * d,
    z: frame.pose.origin.z + dir.z * d,
  };
}

/** Read single-pixel depth (in blocks) safely, returning `Infinity` for sky/out-of-bounds. */
export function depthAtPixel(
  depth: Float32Array,
  width: number,
  height: number,
  x: number,
  y: number,
): number {
  const ix = Math.max(0, Math.min(width - 1, Math.round(x)));
  const iy = Math.max(0, Math.min(height - 1, Math.round(y)));
  return depth[iy * width + ix] ?? Number.POSITIVE_INFINITY;
}

/** Compute robust depth statistics over rectangular ROI `(x, y, w, h)` in pixels. */
export function computeDepthRegionStats(
  depth: Float32Array,
  width: number,
  height: number,
  x: number,
  y: number,
  w: number,
  h: number,
): DepthRegionStats {
  const x0 = Math.max(0, Math.min(width - 1, Math.floor(x)));
  const y0 = Math.max(0, Math.min(height - 1, Math.floor(y)));
  const x1 = Math.max(x0 + 1, Math.min(width, Math.ceil(x + w)));
  const y1 = Math.max(y0 + 1, Math.min(height, Math.ceil(y + h)));

  const samples: number[] = [];
  let totalCount = 0;
  let sum = 0;
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;

  for (let py = y0; py < y1; py += 1) {
    const rowOffset = py * width;
    for (let px = x0; px < x1; px += 1) {
      totalCount += 1;
      const d = depth[rowOffset + px] ?? Number.POSITIVE_INFINITY;
      if (Number.isFinite(d) && d > 0) {
        samples.push(d);
        sum += d;
        if (d < min) min = d;
        if (d > max) max = d;
      }
    }
  }

  if (samples.length === 0) {
    return {
      min: null,
      median: null,
      mean: null,
      max: null,
      hitCount: 0,
      totalCount,
      validRatio: 0,
    };
  }

  samples.sort((a, b) => a - b);
  const mid = samples.length >> 1;
  const median =
    samples.length % 2 === 1
      ? samples[mid]!
      : ((samples[mid - 1]! + samples[mid]!) * 0.5);

  return {
    min: Number(min.toFixed(2)),
    median: Number(median.toFixed(2)),
    mean: Number((sum / samples.length).toFixed(2)),
    max: Number(max.toFixed(2)),
    hitCount: samples.length,
    totalCount,
    validRatio: Number((samples.length / Math.max(1, totalCount)).toFixed(3)),
  };
}

/** Convert yaw/pitch pointing from `from` to `target` in Mineflayer's coordinate convention. */
export function computeYawPitchToward(
  from: Vec3Like,
  target: Vec3Like,
): { readonly yaw: number; readonly pitch: number } {
  const dx = target.x - from.x;
  const dy = target.y - from.y;
  const dz = target.z - from.z;
  const horiz = Math.hypot(dx, dz);
  const yaw = Math.atan2(-dx, -dz);
  const pitch = Math.atan2(dy, Math.max(1e-6, horiz));
  return { yaw, pitch };
}
