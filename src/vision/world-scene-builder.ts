/**
 * Frustum-culled Minecraft world mesh & entity scene builder + software RGB-D fallback renderer.
 *
 * Converts Mineflayer's live chunk blocks and nearby entities into compact batched WebGL
 * geometry descriptors (grouped by texture key + tint + translucency), plus a deterministic
 * pure-TS software RGB-D raycaster for headless environments / offline tests.
 */

import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';

import {
  McAssetCatalog,
  resolveBlockVisualSpec,
  type BedrockCubeDescriptor,
  type BlockVisualSpec,
} from './mc-jar-assets.js';
import {
  McBlockModelResolver,
  type BlockPropertyMap,
  type CardinalDir,
  type CompiledBlockModel,
} from './mc-model-loader.js';
import {
  computeCameraBasis,
  computePixelRayDir,
  computeYawPitchToward,
  type Vec3Like,
  type VisionBlockHighlight,
  type VisionCameraMode,
  type VisionCaptureRequest,
  type VisionFrame,
  type VisionPose,
} from './types.js';

export interface SceneMeshBatch {
  readonly textureKey: string;
  readonly fallbackRgb: readonly [number, number, number];
  readonly tintRgb: readonly [number, number, number] | null;
  readonly translucent: boolean;
  readonly alpha: number;
  readonly alphaCutout?: boolean;
  readonly emissive: boolean;
  readonly doubleSided: boolean;
  /** Interleaved triangles: 3 floats per vertex (9 floats per tri, 18 per quad). */
  readonly positions: number[];
  readonly normals: number[];
  readonly uvs: number[];
  /** Per-vertex shade multiplier (legacy/fallback scalar brightness). */
  readonly shades: number[];
  /** Optional per-vertex RGB light×AO×highlight multiplier (3 floats per vertex, 0..1). */
  readonly vertexColors?: number[];
}

const modelResolversByCatalog = new WeakMap<McAssetCatalog, McBlockModelResolver>();

export function getModelResolverForCatalog(catalog: McAssetCatalog): McBlockModelResolver {
  let resolver = modelResolversByCatalog.get(catalog);
  if (resolver === undefined) {
    resolver = new McBlockModelResolver(catalog);
    modelResolversByCatalog.set(catalog, resolver);
  }
  return resolver;
}

export interface SceneEntityDescriptor {
  readonly id: number;
  readonly name: string;
  readonly kind: 'player' | 'hostile' | 'animal' | 'item' | 'other';
  readonly position: Vec3Like;
  readonly yaw: number;
  readonly width: number;
  readonly height: number;
  readonly bodyRgb: readonly [number, number, number];
  readonly headRgb: readonly [number, number, number];
  readonly accentRgb: readonly [number, number, number];
  readonly isSelf: boolean;
  readonly ysmModelId: string | null;
  readonly bedrockCubes?: readonly BedrockCubeDescriptor[];
  readonly ysmTextureBase64?: string;
}

export interface BuiltVisionScene {
  readonly pose: VisionPose;
  readonly maxDistance: number;
  readonly timeOfDay: number;
  readonly isRaining: boolean;
  readonly studioLighting?: boolean;
  readonly disableFog?: boolean;
  readonly batches: readonly SceneMeshBatch[];
  readonly entities: readonly SceneEntityDescriptor[];
  readonly requiredTextures: readonly string[];
  readonly blockCount: number;
  readonly quadCount: number;
  readonly ysmTaggedEntities: readonly string[];
}

const AIR_NAMES = new Set(['air', 'cave_air', 'void_air']);

function isAirName(name: string | undefined): boolean {
  if (name === undefined || name === '') return true;
  return AIR_NAMES.has(name.replace(/^minecraft:/, ''));
}

function getEyeHeight(bot: Bot): number {
  const pose = (bot.entity as unknown as { readonly pose?: number } | undefined)?.pose;
  if (pose === 5) return 1.27; // sneaking
  return 1.62;
}

/** Resolve final camera pose from bot state + request overrides (1st/3rd person, lookAt, offsets, studio free-cam). */
export function resolveVisionPose(bot: Bot, req: VisionCaptureRequest): VisionPose {
  const ent = bot.entity;
  const eyePos: Vec3Like =
    req.cameraOrigin !== undefined
      ? { x: req.cameraOrigin.x, y: req.cameraOrigin.y, z: req.cameraOrigin.z }
      : {
          x: ent?.position?.x ?? 0,
          y: (ent?.position?.y ?? 64) + getEyeHeight(bot),
          z: ent?.position?.z ?? 0,
        };

  const cameraMode: VisionCameraMode =
    req.cameraOrigin !== undefined ? 'first_person' : (req.cameraMode ?? 'first_person');
  const fov =
    typeof req.fov === 'number' && Number.isFinite(req.fov)
      ? Math.max(20, Math.min(110, req.fov))
      : 75;

  let yaw = typeof req.yaw === 'number' && Number.isFinite(req.yaw) ? req.yaw : (ent?.yaw ?? 0);
  let pitch =
    typeof req.pitch === 'number' && Number.isFinite(req.pitch) ? req.pitch : (ent?.pitch ?? 0);

  if (req.lookAt !== undefined) {
    if ('entityName' in req.lookAt) {
      const needle = req.lookAt.entityName.trim().toLowerCase();
      const entities = Object.values(bot.entities ?? {});
      const matched = entities.find((e) => {
        if (e === undefined || e === null || e.id === ent?.id) return false;
        const n = String(e.username ?? e.name ?? e.displayName ?? '').toLowerCase();
        return n === needle || n.includes(needle);
      });
      if (matched?.position !== undefined) {
        const target: Vec3Like = {
          x: matched.position.x,
          y: matched.position.y + Math.max(0.5, (matched.height ?? 1.6) * 0.65),
          z: matched.position.z,
        };
        const aimed = computeYawPitchToward(eyePos, target);
        yaw = aimed.yaw;
        pitch = aimed.pitch;
      }
    } else {
      const aimed = computeYawPitchToward(eyePos, req.lookAt);
      yaw = aimed.yaw;
      pitch = aimed.pitch;
    }
  }

  if (typeof req.yawOffsetDeg === 'number' && Number.isFinite(req.yawOffsetDeg)) {
    // Positive yawOffsetDeg = turn right (clockwise from above -> subtract from Mineflayer CCW yaw)
    yaw -= (req.yawOffsetDeg * Math.PI) / 180;
  }
  if (typeof req.pitchOffsetDeg === 'number' && Number.isFinite(req.pitchOffsetDeg)) {
    pitch += (req.pitchOffsetDeg * Math.PI) / 180;
  }
  const pitchLimit = req.cameraUp !== undefined ? Math.PI * 0.5 : Math.PI * 0.48;
  pitch = Math.max(-pitchLimit, Math.min(pitchLimit, pitch));

  const projectionExtras = {
    ...(req.cameraUp !== undefined ? { up: req.cameraUp } : {}),
    ...(req.projection !== undefined ? { projection: req.projection } : {}),
    ...(typeof req.orthoHalfHeight === 'number' && Number.isFinite(req.orthoHalfHeight)
      ? { orthoHalfHeight: Math.max(1, req.orthoHalfHeight) }
      : {}),
  };

  if (cameraMode === 'first_person') {
    return { origin: eyePos, yaw, pitch, fov, cameraMode, ...projectionExtras };
  }

  // Third-person camera pullback with solid-terrain collision clamping (passes through foliage/leaves)
  const basis = computeCameraBasis(yaw, pitch);
  const backDir: Vec3Like =
    cameraMode === 'third_person_back'
      ? { x: -basis.forward.x, y: -basis.forward.y + 0.24, z: -basis.forward.z }
      : { x: basis.forward.x, y: -basis.forward.y + 0.16, z: basis.forward.z };
  const bLen = Math.hypot(backDir.x, backDir.y, backDir.z) || 1;
  const dx = backDir.x / bLen;
  const dy = backDir.y / bLen;
  const dz = backDir.z / bLen;

  const desiredDist = 3.6;
  let safeDist = desiredDist;
  const probe = new Vec3(0, 0, 0);
  for (let t = 0.7; t <= desiredDist; t += 0.25) {
    probe.set(Math.floor(eyePos.x + dx * t), Math.floor(eyePos.y + dy * t), Math.floor(eyePos.z + dz * t));
    const blk = safeBlockAt(bot, probe);
    if (
      blk !== null &&
      !isAirName(blk.name) &&
      blk.boundingBox === 'block' &&
      !blk.name.includes('leaves')
    ) {
      safeDist = Math.max(1.6, t - 0.35);
      break;
    }
  }

  const origin: Vec3Like = {
    x: eyePos.x + dx * safeDist,
    y: eyePos.y + dy * safeDist,
    z: eyePos.z + dz * safeDist,
  };
  const lookTarget: Vec3Like =
    cameraMode === 'third_person_back'
      ? { x: eyePos.x + basis.forward.x * 6, y: eyePos.y - 0.15 + basis.forward.y * 6, z: eyePos.z + basis.forward.z * 6 }
      : { x: eyePos.x, y: eyePos.y - 0.2, z: eyePos.z };
  const finalAim = computeYawPitchToward(origin, lookTarget);
  return {
    origin,
    yaw: finalAim.yaw,
    pitch: finalAim.pitch,
    fov,
    cameraMode,
  };
}

interface MinimalBlock {
  readonly name: string;
  readonly boundingBox?: string;
  readonly light?: number;
  readonly skyLight?: number;
  readonly properties?: Readonly<Record<string, unknown>>;
  getProperties?: () => Readonly<Record<string, unknown>>;
}

const EMPTY_PROPS: BlockPropertyMap = {};

function readBlockProperties(blk: MinimalBlock): BlockPropertyMap {
  let raw: Readonly<Record<string, unknown>> | undefined;
  try {
    if (typeof blk.getProperties === 'function') {
      raw = blk.getProperties();
    } else if (blk.properties !== undefined) {
      raw = blk.properties;
    }
  } catch {
    return EMPTY_PROPS;
  }
  if (raw === undefined || raw === null || typeof raw !== 'object') return EMPTY_PROPS;
  let out: Record<string, string> | null = null;
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined || v === null) continue;
    if (out === null) out = {};
    out[k] = String(v);
  }
  return out ?? EMPTY_PROPS;
}

function safeBlockAt(bot: Bot, pt: Vec3): MinimalBlock | null {
  try {
    const blk = bot.blockAt(pt) as MinimalBlock | null | undefined;
    return blk ?? null;
  } catch {
    return null;
  }
}

function pushLitQuad(
  batch: SceneMeshBatch,
  v0: readonly [number, number, number],
  v1: readonly [number, number, number],
  v2: readonly [number, number, number],
  v3: readonly [number, number, number],
  normal: readonly [number, number, number],
  c0: readonly [number, number, number],
  c1: readonly [number, number, number],
  c2: readonly [number, number, number],
  c3: readonly [number, number, number],
  uvs: readonly [number, number, number, number, number, number, number, number],
): void {
  // Flip quad diagonal when diagonal AO interpolation prefers v1-v3 over v0-v2 (eliminates MC AO anisotropy)
  const ao0 = c0[0] + c0[1] + c0[2];
  const ao1 = c1[0] + c1[1] + c1[2];
  const ao2 = c2[0] + c2[1] + c2[2];
  const ao3 = c3[0] + c3[1] + c3[2];
  const flipDiag = ao0 + ao2 < ao1 + ao3;

  const vc = batch.vertexColors!;
  if (!flipDiag) {
    batch.positions.push(
      v0[0], v0[1], v0[2], v1[0], v1[1], v1[2], v2[0], v2[1], v2[2],
      v0[0], v0[1], v0[2], v2[0], v2[1], v2[2], v3[0], v3[1], v3[2],
    );
    vc.push(
      c0[0], c0[1], c0[2], c1[0], c1[1], c1[2], c2[0], c2[1], c2[2],
      c0[0], c0[1], c0[2], c2[0], c2[1], c2[2], c3[0], c3[1], c3[2],
    );
    batch.uvs.push(
      uvs[0], uvs[1], uvs[2], uvs[3], uvs[4], uvs[5],
      uvs[0], uvs[1], uvs[4], uvs[5], uvs[6], uvs[7],
    );
  } else {
    batch.positions.push(
      v1[0], v1[1], v1[2], v2[0], v2[1], v2[2], v3[0], v3[1], v3[2],
      v1[0], v1[1], v1[2], v3[0], v3[1], v3[2], v0[0], v0[1], v0[2],
    );
    vc.push(
      c1[0], c1[1], c1[2], c2[0], c2[1], c2[2], c3[0], c3[1], c3[2],
      c1[0], c1[1], c1[2], c3[0], c3[1], c3[2], c0[0], c0[1], c0[2],
    );
    batch.uvs.push(
      uvs[2], uvs[3], uvs[4], uvs[5], uvs[6], uvs[7],
      uvs[2], uvs[3], uvs[6], uvs[7], uvs[0], uvs[1],
    );
  }
  for (let i = 0; i < 6; i += 1) {
    batch.normals.push(normal[0], normal[1], normal[2]);
    batch.shades.push(1.0);
  }
}

const CARDINAL_OFFSETS: Readonly<Record<CardinalDir, readonly [number, number, number]>> = {
  up: [0, 1, 0],
  down: [0, -1, 0],
  north: [0, 0, -1],
  south: [0, 0, 1],
  east: [1, 0, 0],
  west: [-1, 0, 0],
};

function computeDirectionalFaceShade(normal: readonly [number, number, number], shade: boolean): number {
  if (!shade) return 1.0;
  if (normal[1] > 0.7) return 1.0;
  if (normal[1] < -0.7) return 0.58;
  if (Math.abs(normal[2]) > Math.abs(normal[0])) return 0.86;
  return 0.76;
}

/**
 * Compute Minecraft-style vertex light RGB [0..1] combining sky light, warm block light
 * (torches/lanterns/lava), time-of-day sky factor, and smooth AO.
 */
function computeMinecraftLightRgb(
  skyLight: number | null,
  blockLight: number | null,
  timeOfDay: number,
  studioLighting: boolean,
  emissive: boolean,
): readonly [number, number, number] {
  if (emissive) return [1.0, 1.0, 1.0];
  if (studioLighting || (skyLight === null && blockLight === null)) {
    return [1.0, 1.0, 1.0];
  }
  const t = ((timeOfDay % 24000) + 24000) % 24000;
  const isNight = t >= 13000 && t <= 22800;
  const isDusk = !isNight && ((t >= 11800 && t < 13000) || t > 22800 || t < 800);
  const skyScale = isNight ? 0.36 : isDusk ? 0.78 : 1.0;

  const sLevel = Math.max(0, Math.min(15, skyLight ?? 15)) / 15;
  const bLevel = Math.max(0, Math.min(15, blockLight ?? 0)) / 15;

  // Non-linear MC gamma curve keeps dark caves readable while letting torchlight glow warmly
  const sCurve = Math.pow(sLevel, 1.35) * skyScale;
  const bCurve = Math.pow(bLevel, 1.45);
  const ambientFloor = 0.24;

  const r = Math.min(1.0, Math.max(ambientFloor, sCurve * (isDusk ? 1.04 : 0.98) + bCurve * 1.08));
  const g = Math.min(1.0, Math.max(ambientFloor, sCurve * 0.99 + bCurve * 0.92));
  const b = Math.min(1.0, Math.max(ambientFloor, sCurve * (isNight ? 1.08 : 1.0) + bCurve * 0.72));
  return [r, g, b];
}

function applyHighlightTint(
  rgb: readonly [number, number, number],
  hl: VisionBlockHighlight | undefined,
): readonly [number, number, number] {
  if (hl === undefined) return rgb;
  const a = Math.max(0.15, Math.min(0.85, hl.alpha ?? 0.45));
  return [
    Math.min(1, rgb[0] * (1 - a) + (hl.color[0] / 255) * a),
    Math.min(1, rgb[1] * (1 - a) + (hl.color[1] / 255) * a),
    Math.min(1, rgb[2] * (1 - a) + (hl.color[2] / 255) * a),
  ];
}

function classifyEntityVisual(
  nameRaw: string,
  typeRaw: string,
): {
  readonly kind: SceneEntityDescriptor['kind'];
  readonly bodyRgb: readonly [number, number, number];
  readonly headRgb: readonly [number, number, number];
  readonly accentRgb: readonly [number, number, number];
  readonly defaultWidth: number;
  readonly defaultHeight: number;
} {
  const n = nameRaw.toLowerCase();
  if (typeRaw === 'player') {
    return {
      kind: 'player',
      bodyRgb: [56, 146, 206],
      headRgb: [232, 190, 152],
      accentRgb: [46, 72, 134],
      defaultWidth: 0.6,
      defaultHeight: 1.8,
    };
  }
  if (typeRaw === 'object' || n === 'item') {
    return {
      kind: 'item',
      bodyRgb: [250, 204, 21],
      headRgb: [254, 240, 138],
      accentRgb: [234, 179, 8],
      defaultWidth: 0.35,
      defaultHeight: 0.35,
    };
  }
  if (n.includes('zombie') || n.includes('drowned') || n.includes('husk')) {
    return { kind: 'hostile', bodyRgb: [56, 132, 134], headRgb: [94, 144, 72], accentRgb: [64, 58, 124], defaultWidth: 0.6, defaultHeight: 1.9 };
  }
  if (n.includes('skeleton') || n.includes('stray')) {
    return { kind: 'hostile', bodyRgb: [204, 204, 204], headRgb: [222, 222, 222], accentRgb: [120, 120, 120], defaultWidth: 0.6, defaultHeight: 1.95 };
  }
  if (n.includes('creeper')) {
    return { kind: 'hostile', bodyRgb: [64, 178, 56], headRgb: [78, 198, 66], accentRgb: [24, 24, 24], defaultWidth: 0.6, defaultHeight: 1.7 };
  }
  if (n.includes('spider')) {
    return { kind: 'hostile', bodyRgb: [48, 42, 46], headRgb: [186, 28, 28], accentRgb: [30, 26, 28], defaultWidth: 1.2, defaultHeight: 0.85 };
  }
  if (n.includes('enderman')) {
    return { kind: 'hostile', bodyRgb: [24, 22, 28], headRgb: [204, 62, 224], accentRgb: [18, 16, 22], defaultWidth: 0.6, defaultHeight: 2.9 };
  }
  if (n.includes('pig')) {
    return { kind: 'animal', bodyRgb: [240, 162, 164], headRgb: [246, 176, 178], accentRgb: [198, 118, 120], defaultWidth: 0.9, defaultHeight: 0.9 };
  }
  if (n.includes('cow')) {
    return { kind: 'animal', bodyRgb: [86, 62, 46], headRgb: [104, 78, 60], accentRgb: [216, 212, 206], defaultWidth: 0.9, defaultHeight: 1.35 };
  }
  if (n.includes('sheep')) {
    return { kind: 'animal', bodyRgb: [236, 236, 234], headRgb: [212, 184, 162], accentRgb: [164, 146, 134], defaultWidth: 0.9, defaultHeight: 1.25 };
  }
  if (n.includes('chicken')) {
    return { kind: 'animal', bodyRgb: [242, 242, 242], headRgb: [226, 52, 42], accentRgb: [236, 178, 48], defaultWidth: 0.45, defaultHeight: 0.65 };
  }
  if (n.includes('bee')) {
    return { kind: 'animal', bodyRgb: [246, 198, 38], headRgb: [40, 34, 26], accentRgb: [212, 238, 250], defaultWidth: 0.65, defaultHeight: 0.55 };
  }
  if (n.includes('wolf') || n.includes('fox') || n.includes('cat')) {
    return { kind: 'animal', bodyRgb: [206, 198, 190], headRgb: [188, 178, 168], accentRgb: [88, 78, 72], defaultWidth: 0.65, defaultHeight: 0.85 };
  }
  if (n.includes('villager') || n.includes('iron_golem')) {
    return { kind: 'other', bodyRgb: [148, 102, 74], headRgb: [198, 152, 120], accentRgb: [94, 62, 42], defaultWidth: 0.65, defaultHeight: 1.9 };
  }
  return {
    kind: typeRaw === 'hostile' ? 'hostile' : 'other',
    bodyRgb: [152, 166, 184],
    headRgb: [198, 208, 222],
    accentRgb: [94, 108, 128],
    defaultWidth: 0.7,
    defaultHeight: 1.4,
  };
}

/**
 * Build frustum-culled mesh batches & nearby entity descriptors directly from a Mineflayer bot.
 */
export async function buildWorldScene(
  bot: Bot,
  req: VisionCaptureRequest,
  catalog: McAssetCatalog,
  defaultMaxDistance = 96,
): Promise<BuiltVisionScene> {
  await catalog.init();
  const modelResolver = getModelResolverForCatalog(catalog);
  const pose = resolveVisionPose(bot, req);
  const maxDistance =
    typeof req.maxDistance === 'number' && Number.isFinite(req.maxDistance)
      ? Math.max(12, Math.min(160, Math.round(req.maxDistance)))
      : Math.max(12, Math.min(160, Math.round(defaultMaxDistance)));

  const basis = computeCameraBasis(pose.yaw, pose.pitch, pose.up);
  const width = req.width ?? 640;
  const height = req.height ?? 360;
  const aspect = width / Math.max(1, height);
  const isOrtho = pose.projection === 'orthographic';
  const orthoHalfH = pose.orthoHalfHeight ?? 14;
  const orthoHalfW = orthoHalfH * aspect;
  const tanHalfY = Math.tan((pose.fov * Math.PI) / 360);
  const tanHalfX = tanHalfY * aspect;
  // Slightly widen frustum margin so blocks near screen edges never clip prematurely
  const cullSlopeX = tanHalfX * 1.18;
  const cullSlopeY = tanHalfY * 1.18;

  const ox = pose.origin.x;
  const oy = pose.origin.y;
  const oz = pose.origin.z;

  const timeOfDay =
    typeof req.timeOfDayOverride === 'number' && Number.isFinite(req.timeOfDayOverride)
      ? req.timeOfDayOverride
      : typeof bot.time?.timeOfDay === 'number' && Number.isFinite(bot.time.timeOfDay)
        ? bot.time.timeOfDay
        : 6000;
  const isRaining =
    typeof req.isRainingOverride === 'boolean' ? req.isRainingOverride : Boolean(bot.isRaining);
  const studioLighting = req.studioLighting === true;
  const highlightMap = req.highlightBlocks;

  let bxMin: number;
  let bxMax: number;
  let byMin: number;
  let byMax: number;
  let bzMin: number;
  let bzMax: number;

  if (req.scanBounds !== undefined) {
    bxMin = Math.floor(req.scanBounds.minX);
    bxMax = Math.ceil(req.scanBounds.maxX);
    byMin = Math.max(-64, Math.floor(req.scanBounds.minY));
    byMax = Math.min(319, Math.ceil(req.scanBounds.maxY));
    bzMin = Math.floor(req.scanBounds.minZ);
    bzMax = Math.ceil(req.scanBounds.maxZ);
  } else {
    let minX = ox - 2;
    let maxX = ox + 2;
    let minY = oy - 2;
    let maxY = oy + 2;
    let minZ = oz - 2;
    let maxZ = oz + 2;

    if (isOrtho) {
      for (const sx of [-1, 1]) {
        for (const sy of [-1, 1]) {
          for (const sz of [0, maxDistance]) {
            const cx = ox + basis.forward.x * sz + sx * (orthoHalfW + 2) * basis.right.x + sy * (orthoHalfH + 2) * basis.up.x;
            const cy = oy + basis.forward.y * sz + sx * (orthoHalfW + 2) * basis.right.y + sy * (orthoHalfH + 2) * basis.up.y;
            const cz = oz + basis.forward.z * sz + sx * (orthoHalfW + 2) * basis.right.z + sy * (orthoHalfH + 2) * basis.up.z;
            if (cx < minX) minX = cx;
            if (cx > maxX) maxX = cx;
            if (cy < minY) minY = cy;
            if (cy > maxY) maxY = cy;
            if (cz < minZ) minZ = cz;
            if (cz > maxZ) maxZ = cz;
          }
        }
      }
    } else {
      for (const sx of [-1, 1]) {
        for (const sy of [-1, 1]) {
          const cx =
            ox +
            (basis.forward.x + sx * cullSlopeX * basis.right.x + sy * cullSlopeY * basis.up.x) *
              maxDistance;
          const cy =
            oy +
            (basis.forward.y + sx * cullSlopeX * basis.right.y + sy * cullSlopeY * basis.up.y) *
              maxDistance;
          const cz =
            oz +
            (basis.forward.z + sx * cullSlopeX * basis.right.z + sy * cullSlopeY * basis.up.z) *
              maxDistance;
          if (cx < minX) minX = cx;
          if (cx > maxX) maxX = cx;
          if (cy < minY) minY = cy;
          if (cy > maxY) maxY = cy;
          if (cz < minZ) minZ = cz;
          if (cz > maxZ) maxZ = cz;
        }
      }
    }

    bxMin = Math.floor(minX) - 1;
    bxMax = Math.ceil(maxX) + 1;
    byMin = Math.max(-64, Math.floor(minY) - 1);
    byMax = Math.min(319, Math.ceil(maxY) + 1);
    bzMin = Math.floor(minZ) - 1;
    bzMax = Math.ceil(maxZ) + 1;
  }

  const batchMap = new Map<string, SceneMeshBatch>();
  const requiredTextures = new Set<string>();
  const specCache = new Map<string, BlockVisualSpec>();

  const getSpec = (name: string): BlockVisualSpec => {
    let s = specCache.get(name);
    if (s === undefined) {
      s = resolveBlockVisualSpec(name);
      specCache.set(name, s);
    }
    return s;
  };

  const getOrCreateModelBatch = (
    texKey: string,
    model: CompiledBlockModel,
    tint: readonly [number, number, number] | null,
    alphaCutoutOverride?: boolean,
  ): SceneMeshBatch => {
    const cutout = alphaCutoutOverride === true || model.alphaCutout;
    const tintKey = tint === null ? 'none' : `${tint[0]},${tint[1]},${tint[2]}`;
    const key = `${texKey}|${tintKey}|${model.translucent ? 'T' : 'O'}|${model.alpha}|${cutout ? 'C' : 'N'}|${model.emissive ? 'E' : 'L'}|${model.doubleSided ? 'D' : 'S'}`;
    let b = batchMap.get(key);
    if (b === undefined) {
      requiredTextures.add(texKey);
      b = {
        textureKey: texKey,
        fallbackRgb: model.fallbackRgb,
        tintRgb: tint,
        translucent: model.translucent,
        alpha: model.alpha,
        alphaCutout: cutout,
        emissive: model.emissive,
        doubleSided: model.doubleSided,
        positions: [],
        normals: [],
        uvs: [],
        shades: [],
        vertexColors: [],
      };
      batchMap.set(key, b);
    }
    return b;
  };

  const probe = new Vec3(0, 0, 0);
  const neighborProbe = new Vec3(0, 0, 0);

  /** Fast check whether neighbor voxel is a solid full opaque block that culls adjacent faces & casts AO. */
  const isOpaqueOccluder = (nx: number, ny: number, nz: number): boolean => {
    if (
      req.scanBounds !== undefined &&
      (nx < bxMin || nx > bxMax || ny < byMin || ny > byMax || nz < bzMin || nz > bzMax)
    ) {
      return false;
    }
    neighborProbe.set(nx, ny, nz);
    const nb = safeBlockAt(bot, neighborProbe);
    if (nb === null || isAirName(nb.name)) return false;
    const nShort = nb.name.replace(/^minecraft:/, '').toLowerCase();
    if (nShort.endsWith('_slab')) {
      const p = readBlockProperties(nb);
      return p['type'] === 'double' || p['half'] === 'double';
    }
    if (
      nShort.endsWith('_stairs') ||
      nShort.endsWith('_wall') ||
      nShort.endsWith('_fence') ||
      nShort.endsWith('_fence_gate') ||
      nShort.endsWith('_door') ||
      nShort.endsWith('_trapdoor') ||
      nShort.endsWith('_bed') ||
      nShort.endsWith('_carpet') ||
      nShort.endsWith('_pane') ||
      nShort.endsWith('_button') ||
      nShort.endsWith('_pressure_plate') ||
      nShort.endsWith('_sign') ||
      nShort.endsWith('_banner') ||
      nShort.includes('torch') ||
      nShort.includes('lantern') ||
      nShort.includes('glass') ||
      nShort.includes('leaves') ||
      nShort === 'chest' ||
      nShort === 'trapped_chest' ||
      nShort === 'ender_chest' ||
      nShort === 'water' ||
      nShort === 'flowing_water' ||
      nShort === 'lava' ||
      nShort === 'flowing_lava' ||
      nShort === 'iron_bars' ||
      nShort === 'chain' ||
      nShort === 'ladder' ||
      nShort === 'campfire' ||
      nShort === 'soul_campfire' ||
      nShort === 'hopper' ||
      nShort === 'anvil'
    ) {
      return false;
    }
    const ns = getSpec(nb.name);
    return !ns.translucent && ns.kind === 'cube';
  };

  const isCulledByNeighbor = (
    x: number,
    y: number,
    z: number,
    dir: CardinalDir,
    selfIsWater: boolean,
  ): boolean => {
    const off = CARDINAL_OFFSETS[dir];
    const nx = x + off[0];
    const ny = y + off[1];
    const nz = z + off[2];
    if (selfIsWater) {
      neighborProbe.set(nx, ny, nz);
      const nb = safeBlockAt(bot, neighborProbe);
      if (nb !== null && (nb.name === 'water' || nb.name === 'flowing_water' || nb.name === 'minecraft:water')) {
        return true;
      }
    }
    return isOpaqueOccluder(nx, ny, nz);
  };

  const AO_CURVE = [0.56, 0.72, 0.86, 1.0] as const;

  const computeVertexAo = (
    x: number,
    y: number,
    z: number,
    face: CardinalDir,
    v: readonly [number, number, number],
  ): number => {
    let s1 = false;
    let s2 = false;
    let corner = false;
    if (face === 'up' || face === 'down') {
      const ny = face === 'up' ? y + 1 : y - 1;
      const dx = v[0] > 0.5 ? 1 : -1;
      const dz = v[2] > 0.5 ? 1 : -1;
      s1 = isOpaqueOccluder(x + dx, ny, z);
      s2 = isOpaqueOccluder(x, ny, z + dz);
      corner = s1 && s2 ? true : isOpaqueOccluder(x + dx, ny, z + dz);
    } else if (face === 'north' || face === 'south') {
      const nz = face === 'south' ? z + 1 : z - 1;
      const dx = v[0] > 0.5 ? 1 : -1;
      const dy = v[1] > 0.5 ? 1 : -1;
      s1 = isOpaqueOccluder(x + dx, y, nz);
      s2 = isOpaqueOccluder(x, y + dy, nz);
      corner = s1 && s2 ? true : isOpaqueOccluder(x + dx, y + dy, nz);
    } else {
      const nx = face === 'east' ? x + 1 : x - 1;
      const dy = v[1] > 0.5 ? 1 : -1;
      const dz = v[2] > 0.5 ? 1 : -1;
      s1 = isOpaqueOccluder(nx, y + dy, z);
      s2 = isOpaqueOccluder(nx, y, z + dz);
      corner = s1 && s2 ? true : isOpaqueOccluder(nx, y + dy, z + dz);
    }
    const level = s1 && s2 ? 0 : 3 - ((s1 ? 1 : 0) + (s2 ? 1 : 0) + (corner ? 1 : 0));
    return AO_CURVE[level]!;
  };

  const sampleNeighborLight = (
    x: number,
    y: number,
    z: number,
    normal: readonly [number, number, number],
    emissive: boolean,
  ): readonly [number, number, number] => {
    if (emissive || studioLighting) return [1.0, 1.0, 1.0];
    const nx = x + Math.round(normal[0]);
    const ny = y + Math.round(normal[1]);
    const nz = z + Math.round(normal[2]);
    neighborProbe.set(nx, ny, nz);
    const nb = safeBlockAt(bot, neighborProbe);
    const sky = typeof nb?.skyLight === 'number' && Number.isFinite(nb.skyLight) ? nb.skyLight : null;
    const blkL = typeof nb?.light === 'number' && Number.isFinite(nb.light) ? nb.light : null;
    return computeMinecraftLightRgb(sky, blkL, timeOfDay, false, false);
  };

  let blockCount = 0;
  let quadCount = 0;
  const maxDistSq = (maxDistance + 1.5) * (maxDistance + 1.5);
  const MAX_QUADS = 160_000;
  const NEAR_FULL_3D_DIST = req.scanBounds !== undefined ? 160 : 56;

  // Enumerate intersecting 16x16 chunk columns sorted near-to-far so close & horizon silhouettes are both preserved
  const worldObj = (bot as unknown as {
    readonly world?: {
      readonly getColumn?: (cx: number, cz: number) => unknown;
    };
  }).world;
  const hasGetColumn = worldObj !== undefined && typeof worldObj.getColumn === 'function';

  const cxMin = Math.floor(bxMin / 16);
  const cxMax = Math.floor(bxMax / 16);
  const czMin = Math.floor(bzMin / 16);
  const czMax = Math.floor(bzMax / 16);

  const chunks: Array<{
    readonly cx: number;
    readonly cz: number;
    readonly minDist: number;
    readonly col: unknown;
  }> = [];

  for (let cx = cxMin; cx <= cxMax; cx += 1) {
    const x0c = cx * 16;
    const x1c = x0c + 15;
    const nearX = Math.max(x0c, Math.min(ox, x1c + 1));
    for (let cz = czMin; cz <= czMax; cz += 1) {
      const z0c = cz * 16;
      const z1c = z0c + 15;
      const nearZ = Math.max(z0c, Math.min(oz, z1c + 1));
      const dHoriz = Math.hypot(nearX - ox, nearZ - oz);
      if (req.scanBounds === undefined && dHoriz > maxDistance + 2) continue;

      if (req.scanBounds === undefined && !isOrtho) {
        // Coarse horizontal frustum check on chunk center (skip chunks completely behind camera)
        const chCenterX = x0c + 8 - ox;
        const chCenterZ = z0c + 8 - oz;
        const chDepth = chCenterX * basis.forward.x + chCenterZ * basis.forward.z;
        if (dHoriz > 18 && chDepth < -14) continue;
      }

      let col: unknown = null;
      if (hasGetColumn) {
        try {
          col = worldObj!.getColumn!(cx, cz);
        } catch {
          col = null;
        }
        if (col === null || col === undefined) continue;
      }
      chunks.push({ cx, cz, minDist: dHoriz, col });
    }
  }
  chunks.sort((a, b) => a.minDist - b.minDist);

  const readChunkHighestBlockY = (col: unknown, fallbackTop: number): number => {
    if (col === null || col === undefined || typeof col !== 'object') return fallbackTop;
    const sections = Reflect.get(col as object, 'sections');
    const minYCol = Reflect.get(col as object, 'minY');
    const baseMinY = typeof minYCol === 'number' && Number.isFinite(minYCol) ? Math.floor(minYCol) : -64;
    if (!Array.isArray(sections) || sections.length === 0) return fallbackTop;
    for (let si = sections.length - 1; si >= 0; si -= 1) {
      const sec = sections[si];
      if (sec === null || sec === undefined) continue;
      const solidCnt = typeof sec === 'object' ? Reflect.get(sec as object, 'solidBlockCount') : undefined;
      if (typeof solidCnt === 'number' && solidCnt <= 0) continue;
      const secTopY = baseMinY + (si + 1) * 16 - 1;
      return Math.min(fallbackTop, secTopY);
    }
    return fallbackTop;
  };

  const emitVoxelAt = async (
    x: number,
    y: number,
    z: number,
    blk: MinimalBlock,
    isFar: boolean,
  ): Promise<boolean> => {
    const blkName = blk.name;
    const spec = getSpec(blkName);
    if (isFar && (spec.kind === 'cross' || spec.kind === 'torch' || spec.kind === 'carpet')) {
      return false;
    }

    const props = readBlockProperties(blk);
    let model = modelResolver.getCached(blkName, props);
    if (model === undefined) {
      model = await modelResolver.resolve(blkName, props);
    }

    const selfIsWater = spec.kind === 'water';

    // Quick buried-cube early-out for opaque full blocks (major speedup on solid hills/foundations)
    if (model.isOpaqueFullCube) {
      const cUp = isOpaqueOccluder(x, y + 1, z);
      const cDown = isFar ? true : isOpaqueOccluder(x, y - 1, z);
      const cNorth = isOpaqueOccluder(x, y, z - 1);
      const cSouth = isOpaqueOccluder(x, y, z + 1);
      const cEast = isOpaqueOccluder(x + 1, y, z);
      const cWest = isOpaqueOccluder(x - 1, y, z);
      if (cUp && cDown && cNorth && cSouth && cEast && cWest) {
        return true;
      }
    }

    const hl = highlightMap !== undefined ? highlightMap.get(`${x},${y},${z}`) : undefined;
    let emitted = 0;

    for (const q of model.quads) {
      if (q.cullFace !== null) {
        if (isFar && q.cullFace === 'down') continue;
        if (isCulledByNeighbor(x, y, z, q.cullFace, selfIsWater)) continue;
      } else if (selfIsWater) {
        // Water still hides internal faces between adjacent water cells
        const dir =
          q.normal[1] > 0.9 ? 'up' : q.normal[1] < -0.9 ? 'down' : q.normal[2] < -0.9 ? 'north' : q.normal[2] > 0.9 ? 'south' : q.normal[0] > 0.9 ? 'east' : 'west';
        if (isCulledByNeighbor(x, y, z, dir, true)) continue;
      }

      const tint = q.tintIndex >= 0 ? model.defaultTintRgb : null;
      const batch = getOrCreateModelBatch(q.textureKey, model, tint, q.alphaCutoutOverride);
      const dirShade = computeDirectionalFaceShade(q.normal, q.shade && !model.emissive);
      const lightRgb = sampleNeighborLight(x, y, z, q.normal, model.emissive);
      const baseRgb = applyHighlightTint(
        [lightRgb[0] * dirShade, lightRgb[1] * dirShade, lightRgb[2] * dirShade],
        hl,
      );

      let c0: readonly [number, number, number] = baseRgb;
      let c1: readonly [number, number, number] = baseRgb;
      let c2: readonly [number, number, number] = baseRgb;
      let c3: readonly [number, number, number] = baseRgb;

      if (!isFar && q.aoFace !== null && q.shade && !model.emissive) {
        const ao0 = computeVertexAo(x, y, z, q.aoFace, q.v0);
        const ao1 = computeVertexAo(x, y, z, q.aoFace, q.v1);
        const ao2 = computeVertexAo(x, y, z, q.aoFace, q.v2);
        const ao3 = computeVertexAo(x, y, z, q.aoFace, q.v3);
        c0 = [baseRgb[0] * ao0, baseRgb[1] * ao0, baseRgb[2] * ao0];
        c1 = [baseRgb[0] * ao1, baseRgb[1] * ao1, baseRgb[2] * ao1];
        c2 = [baseRgb[0] * ao2, baseRgb[1] * ao2, baseRgb[2] * ao2];
        c3 = [baseRgb[0] * ao3, baseRgb[1] * ao3, baseRgb[2] * ao3];
      }

      pushLitQuad(
        batch,
        [x + q.v0[0], y + q.v0[1], z + q.v0[2]],
        [x + q.v1[0], y + q.v1[1], z + q.v1[2]],
        [x + q.v2[0], y + q.v2[1], z + q.v2[2]],
        [x + q.v3[0], y + q.v3[1], z + q.v3[2]],
        q.normal,
        c0,
        c1,
        c2,
        c3,
        q.uvs,
      );
      emitted += 1;
    }

    if (emitted > 0) {
      blockCount += 1;
      quadCount += emitted;
    }
    return false;
  };

  for (const ch of chunks) {
    if (quadCount >= MAX_QUADS) break;
    const isFarChunk = ch.minDist > NEAR_FULL_3D_DIST;
    const xStart = Math.max(bxMin, ch.cx * 16);
    const xEnd = Math.min(bxMax, ch.cx * 16 + 15);
    const zStart = Math.max(bzMin, ch.cz * 16);
    const zEnd = Math.min(bzMax, ch.cz * 16 + 15);

    if (!isFarChunk) {
      // Near/Mid range (<= 56 blocks, or bounded studio scan): exact full-3D voxel mesh
      for (let x = xStart; x <= xEnd && quadCount < MAX_QUADS; x += 1) {
        const cx = x + 0.5 - ox;
        for (let z = zStart; z <= zEnd && quadCount < MAX_QUADS; z += 1) {
          const cz = z + 0.5 - oz;
          const horizDistSq = cx * cx + cz * cz;
          if (req.scanBounds === undefined && horizDistSq > maxDistSq) continue;

          for (let y = byMin; y <= byMax && quadCount < MAX_QUADS; y += 1) {
            if (req.scanBounds === undefined) {
              const cy = y + 0.5 - oy;
              const distSq = horizDistSq + cy * cy;
              if (distSq > maxDistSq) continue;

              if (isOrtho) {
                const depthCam = cx * basis.forward.x + cy * basis.forward.y + cz * basis.forward.z;
                if (depthCam < -1.0) continue;
                const rightCam = cx * basis.right.x + cy * basis.right.y + cz * basis.right.z;
                const upCam = cx * basis.up.x + cy * basis.up.y + cz * basis.up.z;
                if (Math.abs(rightCam) > orthoHalfW + 1.5 || Math.abs(upCam) > orthoHalfH + 1.5) continue;
              } else if (distSq > 4.84) {
                const depthCam = cx * basis.forward.x + cy * basis.forward.y + cz * basis.forward.z;
                if (depthCam < -1.0) continue;
                const rightCam = cx * basis.right.x + cy * basis.right.y + cz * basis.right.z;
                const upCam = cx * basis.up.x + cy * basis.up.y + cz * basis.up.z;
                const boundX = Math.max(1.5, depthCam * cullSlopeX + 1.4);
                const boundY = Math.max(1.5, depthCam * cullSlopeY + 1.4);
                if (Math.abs(rightCam) > boundX || Math.abs(upCam) > boundY) continue;
              }
            }

            probe.set(x, y, z);
            const blk = safeBlockAt(bot, probe);
            if (blk === null || isAirName(blk.name)) continue;
            await emitVoxelAt(x, y, z, blk, false);
          }
        }
      }
    } else {
      // Far range (56..160 blocks): top-down surface & tall-structure scan (skips buried underground stone!)
      const farTopCap = readChunkHighestBlockY(ch.col, Math.min(byMax, Math.max(Math.ceil(oy) + 76, 176)));
      const farBotCap = Math.max(byMin, Math.floor(oy) - 44);
      if (farTopCap < farBotCap) continue;

      for (let x = xStart; x <= xEnd && quadCount < MAX_QUADS; x += 1) {
        const cx = x + 0.5 - ox;
        for (let z = zStart; z <= zEnd && quadCount < MAX_QUADS; z += 1) {
          const cz = z + 0.5 - oz;
          const horizDistSq = cx * cx + cz * cz;
          if (horizDistSq > maxDistSq) continue;

          // Horizontal column frustum rejection (eliminates ~75% of far columns before touching Y!)
          const hDepth = cx * basis.forward.x + cz * basis.forward.z;
          if (hDepth < -2) continue;
          const hRight = cx * basis.right.x + cz * basis.right.z;
          if (Math.abs(hRight) > Math.max(3, hDepth * cullSlopeX + 3.0)) continue;

          let consecutiveBuried = 0;
          for (let y = farTopCap; y >= farBotCap && quadCount < MAX_QUADS; y -= 1) {
            const cy = y + 0.5 - oy;
            const depthCam = hDepth + cy * basis.forward.y;
            if (depthCam < 0) continue;
            const upCam = cx * basis.up.x + cy * basis.up.y + cz * basis.up.z;
            if (Math.abs(upCam) > Math.max(2, depthCam * cullSlopeY + 2.5)) {
              if (upCam < 0) break; // Below bottom frustum edge as y decreases
              continue;
            }

            probe.set(x, y, z);
            const blk = safeBlockAt(bot, probe);
            if (blk === null || isAirName(blk.name)) {
              consecutiveBuried = 0;
              continue;
            }

            const isBuried = await emitVoxelAt(x, y, z, blk, true);
            if (isBuried) {
              consecutiveBuried += 1;
              if (consecutiveBuried >= 3) break;
            } else {
              consecutiveBuried = 0;
            }
          }
        }
      }
    }
  }

  // Collect nearby entities + optional self avatar in third-person modes (skipped in pure architectural renders)
  const entities: SceneEntityDescriptor[] = [];
  const ysmTaggedEntities: string[] = [];
  if (req.skipEntities !== true) {
    const rawEntities = Object.values(bot.entities ?? {});
    for (const e of rawEntities) {
      if (e === undefined || e === null || e.position === undefined) continue;
      const isSelf = bot.entity !== undefined && e.id === bot.entity.id;
      if (isSelf && pose.cameraMode === 'first_person') continue;

      const dx = e.position.x - ox;
      const dy = e.position.y - oy;
      const dz = e.position.z - oz;
      if (dx * dx + dy * dy + dz * dz > maxDistSq) continue;

      const displayName = String(e.username ?? e.name ?? e.displayName ?? `entity_${e.id}`);
      const typeStr = String(e.type ?? 'other');
      const vis = classifyEntityVisual(displayName, typeStr);
      const ysmModelId = isSelf
        ? (req.selfYsmModelId ?? null)
        : (req.entityYsmModels?.[displayName] ?? null);

      let bedrockCubes: readonly BedrockCubeDescriptor[] | undefined;
      let ysmTextureBase64: string | undefined;
      if (ysmModelId !== null && ysmModelId !== '') {
        ysmTaggedEntities.push(`${displayName}[YSM:${ysmModelId}]`);
        const unencrypted = await catalog.getUnencryptedYsmModel(ysmModelId);
        if (unencrypted !== null) {
          bedrockCubes = unencrypted.cubes;
          ysmTextureBase64 = unencrypted.texturePngBase64;
        }
      }

      entities.push({
        id: e.id,
        name: displayName,
        kind: vis.kind,
        position: { x: e.position.x, y: e.position.y, z: e.position.z },
        yaw: typeof e.yaw === 'number' && Number.isFinite(e.yaw) ? e.yaw : 0,
        width: typeof e.width === 'number' && e.width > 0 ? e.width : vis.defaultWidth,
        height: typeof e.height === 'number' && e.height > 0 ? e.height : vis.defaultHeight,
        bodyRgb: vis.bodyRgb,
        headRgb: vis.headRgb,
        accentRgb: vis.accentRgb,
        isSelf,
        ysmModelId,
        ...(bedrockCubes !== undefined ? { bedrockCubes } : {}),
        ...(ysmTextureBase64 !== undefined ? { ysmTextureBase64 } : {}),
      });
    }
  }

  return {
    pose,
    maxDistance,
    timeOfDay,
    isRaining,
    ...(studioLighting ? { studioLighting: true } : {}),
    ...(req.disableFog === true ? { disableFog: true } : {}),
    batches: [...batchMap.values()],
    entities,
    requiredTextures: [...requiredTextures],
    blockCount,
    quadCount,
    ysmTaggedEntities,
  };
}

// ---------------------------------------------------------------------------
// Pure-TS Software RGB-D Raycaster Fallback (fast, deterministic, zero Electron)
// ---------------------------------------------------------------------------

function computeSkyRgb(timeOfDay: number, isRaining: boolean, rayY: number): readonly [number, number, number] {
  const t = ((timeOfDay % 24000) + 24000) % 24000;
  let zenith: readonly [number, number, number];
  let horizon: readonly [number, number, number];
  if (t >= 13000 && t <= 22800) {
    // Night
    zenith = [12, 18, 38];
    horizon = [26, 36, 62];
  } else if ((t >= 11800 && t < 13000) || (t > 22800 || t < 800)) {
    // Sunset / Sunrise
    zenith = [68, 92, 152];
    horizon = [232, 146, 88];
  } else {
    // Day
    zenith = [110, 168, 250];
    horizon = [194, 224, 255];
  }
  if (isRaining) {
    zenith = [Math.round(zenith[0] * 0.6), Math.round(zenith[1] * 0.65), Math.round(zenith[2] * 0.72)];
    horizon = [Math.round(horizon[0] * 0.65), Math.round(horizon[1] * 0.7), Math.round(horizon[2] * 0.76)];
  }
  const k = Math.max(0, Math.min(1, rayY * 1.4));
  return [
    Math.round(horizon[0] + (zenith[0] - horizon[0]) * k),
    Math.round(horizon[1] + (zenith[1] - horizon[1]) * k),
    Math.round(horizon[2] + (zenith[2] - horizon[2]) * k),
  ];
}

/**
 * Pure-TS software DDA voxel + entity AABB RGB-D raycaster.
 * Produces exact Euclidean depth in blocks (`Float32Array`) and clean shaded RGB pixels
 * even when Electron/WebGL is unavailable (e.g. headless CI offline tests).
 */
export function renderBotSoftwareRgbd(
  bot: Bot,
  req: VisionCaptureRequest,
  width: number,
  height: number,
  maxDistance: number,
): VisionFrame {
  const t0 = performance.now();
  const pose = resolveVisionPose(bot, req);
  const basis = computeCameraBasis(pose.yaw, pose.pitch, pose.up);
  const rgba = new Uint8Array(width * height * 4);
  const depth = new Float32Array(width * height);
  depth.fill(Number.POSITIVE_INFINITY);

  const timeOfDay =
    typeof req.timeOfDayOverride === 'number' && Number.isFinite(req.timeOfDayOverride)
      ? req.timeOfDayOverride
      : typeof bot.time?.timeOfDay === 'number' && Number.isFinite(bot.time.timeOfDay)
        ? bot.time.timeOfDay
        : 6000;
  const isRaining =
    typeof req.isRainingOverride === 'boolean' ? req.isRainingOverride : Boolean(bot.isRaining);
  const isOrtho = pose.projection === 'orthographic';
  const orthoHalfH = pose.orthoHalfHeight ?? 14;
  const orthoHalfW = orthoHalfH * (width / Math.max(1, height));
  const highlightMap = req.highlightBlocks;

  // Pre-collect entity AABBs for ray-box intersection
  const entityBoxes: Array<{
    readonly minX: number;
    readonly maxX: number;
    readonly minY: number;
    readonly maxY: number;
    readonly minZ: number;
    readonly maxZ: number;
    readonly rgb: readonly [number, number, number];
  }> = [];
  const ysmTaggedEntities: string[] = [];
  if (req.skipEntities !== true) {
    for (const e of Object.values(bot.entities ?? {})) {
      if (e === undefined || e === null || e.position === undefined) continue;
      const isSelf = bot.entity !== undefined && e.id === bot.entity.id;
      if (isSelf && pose.cameraMode === 'first_person') continue;
      const name = String(e.username ?? e.name ?? e.displayName ?? '');
      const vis = classifyEntityVisual(name, String(e.type ?? 'other'));
      const halfW = (typeof e.width === 'number' && e.width > 0 ? e.width : vis.defaultWidth) * 0.5;
      const h = typeof e.height === 'number' && e.height > 0 ? e.height : vis.defaultHeight;
      entityBoxes.push({
        minX: e.position.x - halfW,
        maxX: e.position.x + halfW,
        minY: e.position.y,
        maxY: e.position.y + h,
        minZ: e.position.z - halfW,
        maxZ: e.position.z + halfW,
        rgb: vis.bodyRgb,
      });
      const ysmId = isSelf ? (req.selfYsmModelId ?? null) : (req.entityYsmModels?.[name] ?? null);
      if (ysmId !== null && ysmId !== '') {
        ysmTaggedEntities.push(`${name}[YSM:${ysmId}]`);
      }
    }
  }

  const specCache = new Map<string, BlockVisualSpec>();
  const getSpec = (name: string): BlockVisualSpec => {
    let s = specCache.get(name);
    if (s === undefined) {
      s = resolveBlockVisualSpec(name);
      specCache.set(name, s);
    }
    return s;
  };

  const probe = new Vec3(0, 0, 0);
  const baseOx = pose.origin.x;
  const baseOy = pose.origin.y;
  const baseOz = pose.origin.z;

  for (let py = 0; py < height; py += 1) {
    const ndcY = 1 - ((py + 0.5) / Math.max(1, height)) * 2;
    for (let px = 0; px < width; px += 1) {
      let ox = baseOx;
      let oy = baseOy;
      let oz = baseOz;
      let dx: number;
      let dy: number;
      let dz: number;
      if (isOrtho) {
        const ndcX = ((px + 0.5) / Math.max(1, width)) * 2 - 1;
        ox = baseOx + ndcX * orthoHalfW * basis.right.x + ndcY * orthoHalfH * basis.up.x;
        oy = baseOy + ndcX * orthoHalfW * basis.right.y + ndcY * orthoHalfH * basis.up.y;
        oz = baseOz + ndcX * orthoHalfW * basis.right.z + ndcY * orthoHalfH * basis.up.z;
        dx = basis.forward.x;
        dy = basis.forward.y;
        dz = basis.forward.z;
      } else {
        const dir = computePixelRayDir(pose, width, height, px, py, basis);
        dx = dir.x;
        dy = dir.y;
        dz = dir.z;
      }

      // Amanatides-Woo 3D voxel DDA
      let ix = Math.floor(ox);
      let iy = Math.floor(oy);
      let iz = Math.floor(oz);

      const stepX = dx >= 0 ? 1 : -1;
      const stepY = dy >= 0 ? 1 : -1;
      const stepZ = dz >= 0 ? 1 : -1;

      const tDeltaX = dx !== 0 ? Math.abs(1 / dx) : Number.POSITIVE_INFINITY;
      const tDeltaY = dy !== 0 ? Math.abs(1 / dy) : Number.POSITIVE_INFINITY;
      const tDeltaZ = dz !== 0 ? Math.abs(1 / dz) : Number.POSITIVE_INFINITY;

      let tMaxX =
        dx !== 0 ? ((dx > 0 ? ix + 1 - ox : ox - ix) * tDeltaX) : Number.POSITIVE_INFINITY;
      let tMaxY =
        dy !== 0 ? ((dy > 0 ? iy + 1 - oy : oy - iy) * tDeltaY) : Number.POSITIVE_INFINITY;
      let tMaxZ =
        dz !== 0 ? ((dz > 0 ? iz + 1 - oz : oz - iz) * tDeltaZ) : Number.POSITIVE_INFINITY;

      let hitDist = Number.POSITIVE_INFINITY;
      let hitRgb: readonly [number, number, number] = computeSkyRgb(timeOfDay, isRaining, dy);
      let lastAxis: 'x' | 'y' | 'z' = 'y';

      let t = 0;
      for (let iter = 0; iter < maxDistance * 3; iter += 1) {
        if (tMaxX < tMaxY && tMaxX < tMaxZ) {
          t = tMaxX;
          tMaxX += tDeltaX;
          ix += stepX;
          lastAxis = 'x';
        } else if (tMaxY < tMaxZ) {
          t = tMaxY;
          tMaxY += tDeltaY;
          iy += stepY;
          lastAxis = 'y';
        } else {
          t = tMaxZ;
          tMaxZ += tDeltaZ;
          iz += stepZ;
          lastAxis = 'z';
        }
        if (t > maxDistance) break;
        if (iy < -64 || iy > 319) break;

        probe.set(ix, iy, iz);
        const blk = safeBlockAt(bot, probe);
        if (blk === null || isAirName(blk.name)) continue;

        const spec = getSpec(blk.name);
        const shade =
          lastAxis === 'y' ? (stepY < 0 ? 1.0 : 0.58) : lastAxis === 'z' ? 0.85 : 0.72;
        const fogStart = maxDistance * 0.78;
        const fog =
          req.disableFog === true
            ? 0
            : t > fogStart
              ? Math.max(0, Math.min(0.45, ((t - fogStart) / Math.max(1, maxDistance - fogStart)) * 0.45))
              : 0;
        const sky = computeSkyRgb(timeOfDay, isRaining, 0.1);
        const hl = highlightMap !== undefined ? highlightMap.get(`${ix},${iy},${iz}`) : undefined;
        let r = spec.color[0] * shade;
        let g = spec.color[1] * shade;
        let b = spec.color[2] * shade;
        if (hl !== undefined) {
          const a = Math.max(0.15, Math.min(0.85, hl.alpha ?? 0.45));
          r = r * (1 - a) + hl.color[0] * a;
          g = g * (1 - a) + hl.color[1] * a;
          b = b * (1 - a) + hl.color[2] * a;
        }
        hitDist = t;
        hitRgb = [
          Math.round(r * (1 - fog) + sky[0] * fog),
          Math.round(g * (1 - fog) + sky[1] * fog),
          Math.round(b * (1 - fog) + sky[2] * fog),
        ];
        break;
      }

      // Intersect against entity AABBs if nearer than voxel hit
      for (const box of entityBoxes) {
        const hitE = rayIntersectsAabb(ox, oy, oz, dx, dy, dz, box);
        if (hitE !== null && hitE > 0.1 && hitE < hitDist && hitE <= maxDistance) {
          hitDist = hitE;
          hitRgb = box.rgb;
        }
      }

      const idx = py * width + px;
      depth[idx] = hitDist;
      const o = idx * 4;
      rgba[o] = hitRgb[0];
      rgba[o + 1] = hitRgb[1];
      rgba[o + 2] = hitRgb[2];
      rgba[o + 3] = 255;
    }
  }

  const centerDepth = depth[Math.floor(height / 2) * width + Math.floor(width / 2)] ?? Number.POSITIVE_INFINITY;

  return {
    width,
    height,
    pose,
    capturedAtMs: Date.now(),
    source: 'software',
    rgba,
    depth,
    meta: {
      renderMs: Math.round(performance.now() - t0),
      blockCount: 0,
      quadCount: 0,
      entityCount: entityBoxes.length,
      ysmTaggedEntities,
      centerDepthBlocks: Number.isFinite(centerDepth) ? Number(centerDepth.toFixed(2)) : null,
      timeOfDay,
      isRaining,
    },
  };
}

function rayIntersectsAabb(
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  b: { minX: number; maxX: number; minY: number; maxY: number; minZ: number; maxZ: number },
): number | null {
  let tMin = 0;
  let tMax = Number.POSITIVE_INFINITY;

  const axes: readonly [number, number, number, number][] = [
    [ox, dx, b.minX, b.maxX],
    [oy, dy, b.minY, b.maxY],
    [oz, dz, b.minZ, b.maxZ],
  ];
  for (const [o, d, mn, mx] of axes) {
    if (Math.abs(d) < 1e-8) {
      if (o < mn || o > mx) return null;
      continue;
    }
    let t1 = (mn - o) / d;
    let t2 = (mx - o) / d;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
    }
    if (t1 > tMin) tMin = t1;
    if (t2 < tMax) tMax = t2;
    if (tMin > tMax) return null;
  }
  return tMin > 0 ? tMin : null;
}
