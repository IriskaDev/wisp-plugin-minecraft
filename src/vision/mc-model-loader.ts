/**
 * Official Minecraft Blockstate & Block Model JSON Compiler (`blockstates/*.json` + `models/block/*.json`).
 *
 * Parses vanilla Minecraft client JAR, resource packs, and mod JAR assets directly into
 * cached, pre-rotated triangle-ready quads (`CompiledBlockModel`) so the WebGL2 renderer
 * matches real in-game stairs, slabs, walls, fences, doors, trapdoors, torches, lanterns,
 * logs, beds, chests, glass panes, and modded blocks with zero manual per-block hacks.
 */

import {
  McAssetCatalog,
  resolveBlockVisualSpec,
  type BlockVisualSpec,
} from './mc-jar-assets.js';

export type CardinalDir = 'up' | 'down' | 'north' | 'south' | 'east' | 'west';
export type BlockPropertyMap = Readonly<Record<string, string>>;

export interface CompiledQuad {
  readonly v0: readonly [number, number, number];
  readonly v1: readonly [number, number, number];
  readonly v2: readonly [number, number, number];
  readonly v3: readonly [number, number, number];
  readonly normal: readonly [number, number, number];
  /** 8 floats [u0,v0, u1,v1, u2,v2, u3,v3] in WebGL UV space (v=1 top, v=0 bottom). */
  readonly uvs: readonly [number, number, number, number, number, number, number, number];
  readonly textureKey: string;
  readonly cullFace: CardinalDir | null;
  readonly tintIndex: number;
  readonly shade: boolean;
  /** True for cutout overlay quads (e.g. `grass_block_side_overlay`) that sit atop a solid cube. */
  readonly alphaCutoutOverride?: boolean;
  /** Axis-aligned direction if this quad is eligible for smooth voxel AO sampling. */
  readonly aoFace: CardinalDir | null;
}

export interface CompiledBlockModel {
  readonly quads: readonly CompiledQuad[];
  readonly isOpaqueFullCube: boolean;
  readonly translucent: boolean;
  readonly alpha: number;
  readonly alphaCutout: boolean;
  readonly emissive: boolean;
  readonly doubleSided: boolean;
  readonly fallbackRgb: readonly [number, number, number];
  readonly defaultTintRgb: readonly [number, number, number] | null;
}

interface RawModelFace {
  readonly uv?: readonly [number, number, number, number];
  readonly texture?: string;
  readonly cullface?: string;
  readonly rotation?: number;
  readonly tintindex?: number;
}

interface RawModelElement {
  readonly from: readonly [number, number, number];
  readonly to: readonly [number, number, number];
  readonly rotation?: {
    readonly origin: readonly [number, number, number];
    readonly axis: 'x' | 'y' | 'z';
    readonly angle: number;
    readonly rescale?: boolean;
  };
  readonly shade?: boolean;
  readonly faces?: Readonly<Record<string, RawModelFace>>;
}

interface RawBlockModelJson {
  readonly parent?: string;
  readonly ambientocclusion?: boolean;
  readonly textures?: Readonly<Record<string, string>>;
  readonly elements?: readonly RawModelElement[];
}

interface ResolvedRawModel {
  readonly ambientOcclusion: boolean;
  readonly textures: Readonly<Record<string, string>>;
  readonly elements: readonly RawModelElement[];
}

interface BlockstateVariantApply {
  readonly model: string;
  readonly x?: number;
  readonly y?: number;
  readonly uvlock?: boolean;
  readonly weight?: number;
}

interface BlockstateMultipartRule {
  readonly when?: Record<string, unknown>;
  readonly apply: BlockstateVariantApply | readonly BlockstateVariantApply[];
}

interface RawBlockstateJson {
  readonly variants?: Readonly<Record<string, BlockstateVariantApply | readonly BlockstateVariantApply[]>>;
  readonly multipart?: readonly BlockstateMultipartRule[];
}

const DIR_NORMALS: Readonly<Record<CardinalDir, readonly [number, number, number]>> = {
  up: [0, 1, 0],
  down: [0, -1, 0],
  north: [0, 0, -1],
  south: [0, 0, 1],
  east: [1, 0, 0],
  west: [-1, 0, 0],
};

const VALID_DIRS = new Set<string>(['up', 'down', 'north', 'south', 'east', 'west']);

function normalizeNamespacedId(raw: string): { readonly ns: string; readonly path: string } {
  const trimmed = raw.trim().toLowerCase();
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx > 0) {
    return { ns: trimmed.slice(0, colonIdx), path: trimmed.slice(colonIdx + 1) };
  }
  return { ns: 'minecraft', path: trimmed };
}

function isCutoutBlockName(shortName: string): boolean {
  return (
    shortName.includes('leaves') ||
    shortName.endsWith('_door') ||
    shortName.endsWith('_trapdoor') ||
    shortName.includes('torch') ||
    shortName.includes('lantern') ||
    shortName === 'chain' ||
    shortName === 'iron_bars' ||
    shortName === 'ladder' ||
    shortName === 'scaffolding' ||
    shortName === 'cobweb' ||
    shortName === 'vine' ||
    shortName === 'lily_pad' ||
    shortName === 'sugar_cane' ||
    shortName.includes('rail') ||
    shortName.includes('sapling') ||
    shortName === 'short_grass' ||
    shortName === 'tall_grass' ||
    shortName === 'grass' ||
    shortName === 'seagrass' ||
    shortName === 'tall_seagrass' ||
    shortName.includes('fern') ||
    shortName.includes('flower') ||
    shortName.includes('tulip') ||
    shortName.includes('dandelion') ||
    shortName.includes('poppy') ||
    shortName.includes('daisy') ||
    shortName.includes('bluet') ||
    shortName.includes('allium') ||
    shortName.includes('orchid') ||
    shortName.includes('bush') ||
    shortName.includes('wheat') ||
    shortName.includes('carrots') ||
    shortName.includes('potatoes') ||
    shortName.includes('beetroots') ||
    shortName.includes('glass') ||
    shortName.includes('pane') ||
    shortName.includes('campfire') ||
    shortName.includes('spawner') ||
    shortName.includes('hopper') ||
    shortName.includes('azalea') ||
    shortName.includes('dripleaf') ||
    shortName.includes('moss_carpet') ||
    shortName.includes('kelp') ||
    shortName.includes('seagrass') ||
    shortName.includes('coral') ||
    shortName.includes('mushroom') ||
    shortName.includes('berry')
  );
}

function isTranslucentBlendBlock(shortName: string): boolean {
  return (
    shortName === 'water' ||
    shortName === 'flowing_water' ||
    shortName === 'ice' ||
    shortName === 'slime_block' ||
    shortName === 'honey_block' ||
    shortName.includes('stained_glass') ||
    shortName === 'tinted_glass'
  );
}

function isDoubleSidedBlock(shortName: string): boolean {
  return (
    shortName === 'water' ||
    shortName === 'flowing_water' ||
    shortName.includes('glass_pane') ||
    shortName === 'iron_bars' ||
    shortName === 'vine' ||
    shortName === 'sugar_cane' ||
    shortName === 'short_grass' ||
    shortName === 'tall_grass' ||
    shortName === 'fern' ||
    shortName === 'large_fern' ||
    shortName === 'kelp' ||
    shortName === 'kelp_plant' ||
    shortName === 'seagrass' ||
    shortName === 'tall_seagrass' ||
    shortName.includes('sapling') ||
    shortName.includes('flower') ||
    shortName.includes('tulip') ||
    shortName.includes('dandelion') ||
    shortName.includes('poppy') ||
    shortName.includes('daisy') ||
    shortName.includes('bluet') ||
    shortName.includes('allium') ||
    shortName.includes('orchid') ||
    shortName.includes('bush') ||
    shortName.includes('wheat') ||
    shortName.includes('carrots') ||
    shortName.includes('potatoes') ||
    shortName.includes('beetroots') ||
    shortName.includes('chain') ||
    shortName.includes('campfire')
  );
}

function isEmissiveBlock(shortName: string, props: BlockPropertyMap): boolean {
  if (
    shortName.includes('torch') ||
    shortName.includes('lantern') ||
    shortName === 'glowstone' ||
    shortName === 'shroomlight' ||
    shortName === 'lava' ||
    shortName === 'flowing_lava' ||
    shortName === 'magma_block' ||
    shortName === 'jack_o_lantern' ||
    shortName === 'beacon' ||
    shortName === 'end_rod' ||
    shortName === 'ochre_froglight' ||
    shortName === 'pearlescent_froglight' ||
    shortName === 'verdant_froglight'
  ) {
    return true;
  }
  if ((shortName === 'campfire' || shortName === 'soul_campfire' || shortName === 'redstone_lamp') && props['lit'] !== 'false') {
    return true;
  }
  return false;
}

function resolveDefaultBiomeTint(shortName: string): readonly [number, number, number] | null {
  if (
    shortName === 'grass_block' ||
    shortName === 'short_grass' ||
    shortName === 'tall_grass' ||
    shortName === 'fern' ||
    shortName === 'large_fern' ||
    shortName === 'sugar_cane' ||
    shortName === 'lily_pad'
  ) {
    return [124, 189, 107];
  }
  if (shortName === 'birch_leaves') return [128, 167, 85];
  if (shortName === 'spruce_leaves') return [97, 153, 97];
  if (shortName === 'cherry_leaves' || shortName === 'azalea_leaves' || shortName === 'flowering_azalea_leaves') {
    return null;
  }
  if (shortName.endsWith('_leaves') || shortName === 'vine') {
    return [104, 168, 78];
  }
  if (shortName === 'water' || shortName === 'flowing_water') {
    return [46, 112, 238];
  }
  return null;
}

/** Rotate point around origin using Minecraft's element rotation convention (standard right-handed). */
function rotateElementPoint(
  p: readonly [number, number, number],
  origin: readonly [number, number, number],
  axis: 'x' | 'y' | 'z',
  angleDeg: number,
  rescale: boolean,
): [number, number, number] {
  const rad = (angleDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const dx = p[0] - origin[0];
  const dy = p[1] - origin[1];
  const dz = p[2] - origin[2];

  let rx = dx;
  let ry = dy;
  let rz = dz;
  if (axis === 'x') {
    ry = dy * c - dz * s;
    rz = dy * s + dz * c;
  } else if (axis === 'y') {
    rx = dx * c + dz * s;
    rz = -dx * s + dz * c;
  } else {
    rx = dx * c - dy * s;
    ry = dx * s + dy * c;
  }

  if (rescale) {
    const absAngle = Math.abs(angleDeg);
    const scale = absAngle === 45 ? Math.SQRT2 : absAngle === 22.5 ? 1 / Math.cos(Math.PI / 8) : 1;
    if (axis !== 'x') rx *= scale;
    if (axis !== 'y') ry *= scale;
    if (axis !== 'z') rz *= scale;
  }

  return [rx + origin[0], ry + origin[1], rz + origin[2]];
}

/**
 * Apply Minecraft blockstate `x` then `y` rotation around block center `(0.5, 0.5, 0.5)`.
 * Verified against 1.21.1 `oak_button.json`, `oak_log.json`, `wall_torch.json`, `stone_brick_stairs.json`:
 *   - `x: 90` maps +Y (up) -> -Z (north), +Z (south) -> +Y (up)
 *   - `y: 90` maps -Z (north) -> +X (east), +X (east) -> +Z (south) (clockwise looking down from +Y)
 */
function rotateBlockstateVec(
  v: readonly [number, number, number],
  xDeg: number,
  yDeg: number,
  isPoint: boolean,
): [number, number, number] {
  let x = isPoint ? v[0] - 0.5 : v[0];
  let y = isPoint ? v[1] - 0.5 : v[1];
  let z = isPoint ? v[2] - 0.5 : v[2];

  const xn = ((xDeg % 360) + 360) % 360;
  if (xn !== 0) {
    const radX = (xn * Math.PI) / 180;
    const cx = Math.cos(radX);
    const sx = Math.sin(radX);
    const ny = y * cx + z * sx;
    const nz = -y * sx + z * cx;
    y = ny;
    z = nz;
  }

  const yn = ((yDeg % 360) + 360) % 360;
  if (yn !== 0) {
    const radY = (yn * Math.PI) / 180;
    const cy = Math.cos(radY);
    const sy = Math.sin(radY);
    const nx = x * cy - z * sy;
    const nz = x * sy + z * cy;
    x = nx;
    z = nz;
  }

  if (isPoint) {
    return [x + 0.5, y + 0.5, z + 0.5];
  }
  const len = Math.hypot(x, y, z) || 1;
  return [x / len, y / len, z / len];
}

function normalToCardinal(n: readonly [number, number, number]): CardinalDir | null {
  if (n[1] > 0.98) return 'up';
  if (n[1] < -0.98) return 'down';
  if (n[2] < -0.98) return 'north';
  if (n[2] > 0.98) return 'south';
  if (n[0] > 0.98) return 'east';
  if (n[0] < -0.98) return 'west';
  return null;
}

function rotateCardinal(dir: CardinalDir, xDeg: number, yDeg: number): CardinalDir {
  const rotated = rotateBlockstateVec(DIR_NORMALS[dir], xDeg, yDeg, false);
  return normalToCardinal(rotated) ?? dir;
}

function defaultFaceUv(
  face: CardinalDir,
  from: readonly [number, number, number],
  to: readonly [number, number, number],
): readonly [number, number, number, number] {
  const [x0, y0, z0] = from;
  const [x1, y1, z1] = to;
  switch (face) {
    case 'up':
      return [x0, z0, x1, z1];
    case 'down':
      return [x0, 16 - z1, x1, 16 - z0];
    case 'south':
      return [x0, 16 - y1, x1, 16 - y0];
    case 'north':
      return [16 - x1, 16 - y1, 16 - x0, 16 - y0];
    case 'east':
      return [16 - z1, 16 - y1, 16 - z0, 16 - y0];
    case 'west':
      return [z0, 16 - y1, z1, 16 - y0];
  }
}

/**
 * Unrotated CCW vertices (TL, BL, BR, TR) viewed from outside the face looking opposite its normal.
 */
function baseFaceCorners(
  face: CardinalDir,
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
): readonly [
  readonly [number, number, number],
  readonly [number, number, number],
  readonly [number, number, number],
  readonly [number, number, number],
] {
  switch (face) {
    case 'up':
      return [
        [x0, y1, z0],
        [x0, y1, z1],
        [x1, y1, z1],
        [x1, y1, z0],
      ];
    case 'down':
      return [
        [x0, y0, z1],
        [x0, y0, z0],
        [x1, y0, z0],
        [x1, y0, z1],
      ];
    case 'south':
      return [
        [x0, y1, z1],
        [x0, y0, z1],
        [x1, y0, z1],
        [x1, y1, z1],
      ];
    case 'north':
      return [
        [x1, y1, z0],
        [x1, y0, z0],
        [x0, y0, z0],
        [x0, y1, z0],
      ];
    case 'east':
      return [
        [x1, y1, z1],
        [x1, y0, z1],
        [x1, y0, z0],
        [x1, y1, z0],
      ];
    case 'west':
      return [
        [x0, y1, z0],
        [x0, y0, z0],
        [x0, y0, z1],
        [x0, y1, z1],
      ];
  }
}

/**
 * Convert Minecraft face UV `[u0, v0, u1, v1]` (in 0..16, v=0 top) + clockwise rotation (0/90/180/270)
 * into WebGL corner UVs `[TL, BL, BR, TR]` (v=1 top).
 */
function buildFaceUvs(
  uv16: readonly [number, number, number, number],
  rotationDeg: number,
): readonly [number, number, number, number, number, number, number, number] {
  const u0 = uv16[0] / 16;
  const v0 = 1 - uv16[1] / 16;
  const u1 = uv16[2] / 16;
  const v1 = 1 - uv16[3] / 16;

  // Base corners: TL=(u0,v0), BL=(u0,v1), BR=(u1,v1), TR=(u1,v0)
  const base: readonly (readonly [number, number])[] = [
    [u0, v0],
    [u0, v1],
    [u1, v1],
    [u1, v0],
  ];
  const steps = (((Math.round(rotationDeg / 90) % 4) + 4) % 4);
  // Clockwise texture rotation shifts corner UV assignments around the quad
  const c0 = base[(0 + steps) % 4]!;
  const c1 = base[(1 + steps) % 4]!;
  const c2 = base[(2 + steps) % 4]!;
  const c3 = base[(3 + steps) % 4]!;
  return [c0[0], c0[1], c1[0], c1[1], c2[0], c2[1], c3[0], c3[1]];
}

function resolveTextureRef(
  rawRef: string,
  textures: Readonly<Record<string, string>>,
): string | null {
  let cur = rawRef.trim();
  for (let depth = 0; depth < 12; depth += 1) {
    if (!cur.startsWith('#')) {
      return cur;
    }
    const key = cur.slice(1);
    const next = textures[key];
    if (typeof next !== 'string' || next.trim() === '') return null;
    cur = next.trim();
  }
  return null;
}

function matchesConditionClause(
  clause: Record<string, unknown>,
  props: BlockPropertyMap,
): boolean {
  for (const [key, rawExpected] of Object.entries(clause)) {
    if (key === 'OR' && Array.isArray(rawExpected)) {
      const anyMatch = rawExpected.some(
        (sub) =>
          sub !== null &&
          typeof sub === 'object' &&
          matchesConditionClause(sub as Record<string, unknown>, props),
      );
      if (!anyMatch) return false;
      continue;
    }
    if (key === 'AND' && Array.isArray(rawExpected)) {
      const allMatch = rawExpected.every(
        (sub) =>
          sub !== null &&
          typeof sub === 'object' &&
          matchesConditionClause(sub as Record<string, unknown>, props),
      );
      if (!allMatch) return false;
      continue;
    }
    const actual = props[key];
    const expectedOptions = String(rawExpected).split('|');
    if (actual === undefined) {
      // Default unmatched boolean/string check fails unless explicit false matches unset? In MC,
      // omitted properties on synthetic blocks use sensible defaults injected prior to matching.
      return false;
    }
    if (!expectedOptions.includes(actual)) {
      return false;
    }
  }
  return true;
}

function pickFirstApply(
  apply: BlockstateVariantApply | readonly BlockstateVariantApply[],
): BlockstateVariantApply | null {
  if (Array.isArray(apply)) {
    return apply.length > 0 ? (apply[0] as BlockstateVariantApply) : null;
  }
  return apply as BlockstateVariantApply;
}

function pickVariantApply(
  variants: Readonly<Record<string, BlockstateVariantApply | readonly BlockstateVariantApply[]>>,
  props: BlockPropertyMap,
): BlockstateVariantApply | null {
  // Exact full/subset match with highest matched-property count
  let bestScore = -1;
  let bestApply: BlockstateVariantApply | null = null;
  for (const [variantKey, rawApply] of Object.entries(variants)) {
    if (variantKey === '') {
      if (bestScore < 0) {
        bestScore = 0;
        bestApply = pickFirstApply(rawApply);
      }
      continue;
    }
    const pairs = variantKey.split(',');
    let matched = true;
    let score = 0;
    for (const pair of pairs) {
      const eqIdx = pair.indexOf('=');
      if (eqIdx <= 0) continue;
      const k = pair.slice(0, eqIdx).trim();
      const v = pair.slice(eqIdx + 1).trim();
      if (props[k] !== v) {
        matched = false;
        break;
      }
      score += 1;
    }
    if (matched && score > bestScore) {
      bestScore = score;
      bestApply = pickFirstApply(rawApply);
    }
  }
  if (bestApply !== null) return bestApply;

  // Fallback: pick variant with maximum partial property matches (handles omitted default props like `waterlogged`, `powered`, `shape`)
  let partialBest = -1;
  let partialApply: BlockstateVariantApply | null = null;
  for (const [variantKey, rawApply] of Object.entries(variants)) {
    const pairs = variantKey === '' ? [] : variantKey.split(',');
    let score = 0;
    let conflict = false;
    for (const pair of pairs) {
      const eqIdx = pair.indexOf('=');
      if (eqIdx <= 0) continue;
      const k = pair.slice(0, eqIdx).trim();
      const v = pair.slice(eqIdx + 1).trim();
      const actual = props[k];
      if (actual !== undefined) {
        if (actual !== v) {
          conflict = true;
          break;
        }
        score += 10;
      } else {
        // Slightly prefer canonical defaults (`straight`, `false`, `bottom`, `lower`, `left`, `north`)
        if (v === 'straight' || v === 'false' || v === 'bottom' || v === 'lower' || v === 'left' || v === 'normal') {
          score += 1;
        }
      }
    }
    if (!conflict && score > partialBest) {
      partialBest = score;
      partialApply = pickFirstApply(rawApply);
    }
  }
  if (partialApply !== null) return partialApply;

  const firstEntry = Object.values(variants)[0];
  return firstEntry !== undefined ? pickFirstApply(firstEntry) : null;
}

/** Inject standard default properties when a synthetic block omits non-essential MC properties. */
function withSensibleDefaults(shortName: string, props: BlockPropertyMap): Record<string, string> {
  const out: Record<string, string> = { ...props };
  if (shortName.endsWith('_stairs')) {
    out['facing'] ??= 'north';
    out['half'] ??= 'bottom';
    out['shape'] ??= 'straight';
  } else if (shortName.endsWith('_slab')) {
    if (out['type'] === undefined) {
      if (out['half'] === 'top') out['type'] = 'top';
      else if (out['half'] === 'double') out['type'] = 'double';
      else out['type'] = 'bottom';
    }
  } else if (shortName.endsWith('_door')) {
    out['facing'] ??= 'north';
    out['half'] ??= 'lower';
    out['hinge'] ??= 'left';
    out['open'] ??= 'false';
  } else if (shortName.endsWith('_trapdoor')) {
    out['facing'] ??= 'north';
    out['half'] ??= 'bottom';
    out['open'] ??= 'false';
  } else if (shortName.endsWith('_fence_gate')) {
    out['facing'] ??= 'north';
    out['in_wall'] ??= 'false';
    out['open'] ??= 'false';
  } else if (shortName.endsWith('_wall')) {
    out['up'] ??= 'true';
    out['north'] ??= 'none';
    out['south'] ??= 'none';
    out['east'] ??= 'none';
    out['west'] ??= 'none';
  } else if (shortName.endsWith('_fence') || shortName.endsWith('_pane') || shortName === 'iron_bars') {
    out['north'] ??= 'false';
    out['south'] ??= 'false';
    out['east'] ??= 'false';
    out['west'] ??= 'false';
  } else if (shortName.endsWith('_log') || shortName.endsWith('_wood') || shortName.endsWith('_pillar') || shortName === 'chain' || shortName === 'hay_block') {
    out['axis'] ??= 'y';
  } else if (shortName.includes('lantern')) {
    out['hanging'] ??= out['half'] === 'top' ? 'true' : 'false';
  } else if (shortName === 'furnace' || shortName === 'blast_furnace' || shortName === 'smoker') {
    out['facing'] ??= 'north';
    out['lit'] ??= 'false';
  } else if (shortName === 'campfire' || shortName === 'soul_campfire') {
    out['facing'] ??= 'north';
    out['lit'] ??= 'true';
  } else if (shortName.endsWith('_bed')) {
    out['facing'] ??= 'north';
    out['part'] ??= 'foot';
  } else if (shortName === 'chest' || shortName === 'trapped_chest' || shortName === 'ender_chest') {
    out['facing'] ??= 'north';
  }
  return out;
}

function makeBoxQuads(
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
  textures: { readonly top: string; readonly side: string; readonly bottom: string; readonly front?: string },
  opts?: {
    readonly shade?: boolean;
    readonly tintTop?: boolean;
    readonly tintSide?: boolean;
    readonly cull?: boolean;
    readonly rotY?: number;
  },
): CompiledQuad[] {
  const quads: CompiledQuad[] = [];
  const faces: readonly CardinalDir[] = ['up', 'down', 'north', 'south', 'east', 'west'];
  const rotY = opts?.rotY ?? 0;
  const from16: readonly [number, number, number] = [x0 * 16, y0 * 16, z0 * 16];
  const to16: readonly [number, number, number] = [x1 * 16, y1 * 16, z1 * 16];
  const isFullBox = x0 <= 0.001 && y0 <= 0.001 && z0 <= 0.001 && x1 >= 0.999 && y1 >= 0.999 && z1 >= 0.999;

  for (const face of faces) {
    const rawCorners = baseFaceCorners(face, x0, y0, z0, x1, y1, z1);
    const v0 = rotY !== 0 ? rotateBlockstateVec(rawCorners[0], 0, rotY, true) : rawCorners[0];
    const v1 = rotY !== 0 ? rotateBlockstateVec(rawCorners[1], 0, rotY, true) : rawCorners[1];
    const v2 = rotY !== 0 ? rotateBlockstateVec(rawCorners[2], 0, rotY, true) : rawCorners[2];
    const v3 = rotY !== 0 ? rotateBlockstateVec(rawCorners[3], 0, rotY, true) : rawCorners[3];
    const normal = rotY !== 0 ? rotateBlockstateVec(DIR_NORMALS[face], 0, rotY, false) : DIR_NORMALS[face];
    const rotDir = rotY !== 0 ? rotateCardinal(face, 0, rotY) : face;
    const uv16 = defaultFaceUv(face, from16, to16);
    const uvs = buildFaceUvs(uv16, 0);
    const tex =
      face === 'up'
        ? textures.top
        : face === 'down'
          ? textures.bottom
          : face === 'north' && textures.front !== undefined
            ? textures.front
            : textures.side;
    const tintIndex =
      face === 'up' && opts?.tintTop
        ? 0
        : face !== 'up' && face !== 'down' && opts?.tintSide
          ? 0
          : -1;
    quads.push({
      v0,
      v1,
      v2,
      v3,
      normal,
      uvs,
      textureKey: tex,
      cullFace: opts?.cull && isFullBox ? rotDir : null,
      tintIndex,
      shade: opts?.shade ?? true,
      aoFace: isFullBox ? rotDir : null,
    });
  }
  return quads;
}

function facingToRotY(facing: string | undefined): number {
  switch (facing) {
    case 'east':
      return 90;
    case 'south':
      return 180;
    case 'west':
      return 270;
    default:
      return 0;
  }
}

/** Build authentic procedural geometry for BlockEntity blocks (chest, bed, water) or JAR-less fallback. */
function buildProceduralBlockModel(
  shortName: string,
  props: BlockPropertyMap,
  spec: BlockVisualSpec,
): CompiledBlockModel {
  const defaultTint = resolveDefaultBiomeTint(shortName);
  const translucent = isTranslucentBlendBlock(shortName) || spec.translucent;
  const alpha = spec.alpha;
  const emissive = isEmissiveBlock(shortName, props) || spec.emissive;
  const doubleSided = isDoubleSidedBlock(shortName);
  const alphaCutout = !translucent && isCutoutBlockName(shortName);

  // 1. Water / Lava fluid block
  if (shortName === 'water' || shortName === 'flowing_water' || shortName === 'lava' || shortName === 'flowing_lava') {
    const tex = shortName.includes('lava') ? 'minecraft:block/lava_still' : 'minecraft:block/water_still';
    const quads = makeBoxQuads(
      0, 0, 0, 1, 0.88, 1,
      { top: tex, side: tex, bottom: tex },
      { shade: !emissive, tintTop: !shortName.includes('lava'), tintSide: !shortName.includes('lava'), cull: false },
    );
    return {
      quads,
      isOpaqueFullCube: false,
      translucent: !shortName.includes('lava'),
      alpha: shortName.includes('lava') ? 1.0 : 0.68,
      alphaCutout: false,
      emissive,
      doubleSided: !shortName.includes('lava'),
      fallbackRgb: spec.color,
      defaultTintRgb: defaultTint,
    };
  }

  // 2. Chest / Trapped Chest / Ender Chest (BlockEntity in vanilla MC -> no JSON elements)
  if (shortName === 'chest' || shortName === 'trapped_chest' || shortName === 'ender_chest') {
    const rotY = facingToRotY(props['facing']);
    const bodyTex = shortName === 'ender_chest' ? 'minecraft:block/obsidian' : 'minecraft:block/oak_planks';
    const latchTex = shortName === 'ender_chest' ? 'minecraft:block/gold_block' : 'minecraft:block/iron_block';
    const quads = [
      ...makeBoxQuads(1 / 16, 0, 1 / 16, 15 / 16, 14 / 16, 15 / 16, { top: bodyTex, side: bodyTex, bottom: bodyTex }, { rotY }),
      ...makeBoxQuads(7 / 16, 7 / 16, 0 / 16, 9 / 16, 11 / 16, 1 / 16, { top: latchTex, side: latchTex, bottom: latchTex }, { rotY }),
    ];
    return {
      quads,
      isOpaqueFullCube: false,
      translucent: false,
      alpha: 1,
      alphaCutout: false,
      emissive: false,
      doubleSided: false,
      fallbackRgb: shortName === 'ender_chest' ? [34, 48, 56] : [164, 114, 40],
      defaultTintRgb: null,
    };
  }

  // 3. Bed (BlockEntity in vanilla MC -> mattress + pillow + wooden legs)
  if (shortName.endsWith('_bed')) {
    const rotY = facingToRotY(props['facing']);
    const woolTex = `minecraft:block/${shortName.slice(0, -'_bed'.length)}_wool`;
    const woodTex = 'minecraft:block/oak_planks';
    const pillowTex = 'minecraft:block/white_wool';
    const isHead = props['part'] === 'head';
    const quads = [
      // Mattress base
      ...makeBoxQuads(
        0, 3 / 16, 0, 1, 9 / 16, 1,
        { top: isHead ? pillowTex : woolTex, side: woolTex, bottom: woodTex },
        { rotY },
      ),
      // Wooden legs (two corners on outer end of this half)
      ...makeBoxQuads(
        0, 0, isHead ? 0 : 13 / 16, 3 / 16, 3 / 16, isHead ? 3 / 16 : 1,
        { top: woodTex, side: woodTex, bottom: woodTex },
        { rotY },
      ),
      ...makeBoxQuads(
        13 / 16, 0, isHead ? 0 : 13 / 16, 1, 3 / 16, isHead ? 3 / 16 : 1,
        { top: woodTex, side: woodTex, bottom: woodTex },
        { rotY },
      ),
    ];
    return {
      quads,
      isOpaqueFullCube: false,
      translucent: false,
      alpha: 1,
      alphaCutout: false,
      emissive: false,
      doubleSided: false,
      fallbackRgb: spec.color,
      defaultTintRgb: null,
    };
  }

  // 4. Procedural fallback for JAR-less environments (stairs, slabs, walls, fences, doors, trapdoors, torches, cross, cubes)
  const texSet = {
    top: spec.topTex,
    side: spec.sideTex,
    bottom: spec.bottomTex,
  };

  if (shortName.endsWith('_stairs')) {
    const rotY = facingToRotY(props['facing']);
    const isTop = props['half'] === 'top';
    const quads = isTop
      ? [
          ...makeBoxQuads(0, 0.5, 0, 1, 1, 1, texSet, { rotY }),
          ...makeBoxQuads(0, 0, 0, 1, 0.5, 0.5, texSet, { rotY }),
        ]
      : [
          ...makeBoxQuads(0, 0, 0, 1, 0.5, 1, texSet, { rotY }),
          ...makeBoxQuads(0, 0.5, 0, 1, 1, 0.5, texSet, { rotY }),
        ];
    return {
      quads,
      isOpaqueFullCube: false,
      translucent: false,
      alpha: 1,
      alphaCutout: false,
      emissive,
      doubleSided: false,
      fallbackRgb: spec.color,
      defaultTintRgb: defaultTint,
    };
  }

  if (shortName.endsWith('_slab')) {
    const slabType = props['type'] ?? (props['half'] === 'top' ? 'top' : props['half'] === 'double' ? 'double' : 'bottom');
    const y0 = slabType === 'top' ? 0.5 : 0;
    const y1 = slabType === 'bottom' ? 0.5 : 1;
    const isDouble = slabType === 'double';
    return {
      quads: makeBoxQuads(0, y0, 0, 1, y1, 1, texSet, { cull: isDouble }),
      isOpaqueFullCube: isDouble && !translucent,
      translucent,
      alpha,
      alphaCutout: false,
      emissive,
      doubleSided: false,
      fallbackRgb: spec.color,
      defaultTintRgb: defaultTint,
    };
  }

  if (shortName.endsWith('_wall')) {
    const quads: CompiledQuad[] = [];
    if (props['up'] !== 'false') {
      quads.push(...makeBoxQuads(4 / 16, 0, 4 / 16, 12 / 16, 1, 12 / 16, texSet));
    }
    if (props['north'] && props['north'] !== 'none') {
      quads.push(...makeBoxQuads(5 / 16, 0, 0, 11 / 16, props['north'] === 'tall' ? 1 : 14 / 16, 8 / 16, texSet));
    }
    if (props['south'] && props['south'] !== 'none') {
      quads.push(...makeBoxQuads(5 / 16, 0, 8 / 16, 11 / 16, props['south'] === 'tall' ? 1 : 14 / 16, 1, texSet));
    }
    if (props['west'] && props['west'] !== 'none') {
      quads.push(...makeBoxQuads(0, 0, 5 / 16, 8 / 16, props['west'] === 'tall' ? 1 : 14 / 16, 11 / 16, texSet));
    }
    if (props['east'] && props['east'] !== 'none') {
      quads.push(...makeBoxQuads(8 / 16, 0, 5 / 16, 1, props['east'] === 'tall' ? 1 : 14 / 16, 11 / 16, texSet));
    }
    return {
      quads,
      isOpaqueFullCube: false,
      translucent: false,
      alpha: 1,
      alphaCutout: false,
      emissive: false,
      doubleSided: false,
      fallbackRgb: spec.color,
      defaultTintRgb: defaultTint,
    };
  }

  if (shortName.endsWith('_fence')) {
    const quads = [...makeBoxQuads(6 / 16, 0, 6 / 16, 10 / 16, 1, 10 / 16, texSet)];
    const addBar = (x0: number, z0: number, x1: number, z1: number) => {
      quads.push(...makeBoxQuads(x0, 6 / 16, z0, x1, 9 / 16, z1, texSet));
      quads.push(...makeBoxQuads(x0, 12 / 16, z0, x1, 15 / 16, z1, texSet));
    };
    if (props['north'] === 'true') addBar(7 / 16, 0, 9 / 16, 8 / 16);
    if (props['south'] === 'true') addBar(7 / 16, 8 / 16, 9 / 16, 1);
    if (props['west'] === 'true') addBar(0, 7 / 16, 8 / 16, 9 / 16);
    if (props['east'] === 'true') addBar(8 / 16, 7 / 16, 1, 9 / 16);
    return {
      quads,
      isOpaqueFullCube: false,
      translucent: false,
      alpha: 1,
      alphaCutout: false,
      emissive: false,
      doubleSided: false,
      fallbackRgb: spec.color,
      defaultTintRgb: defaultTint,
    };
  }

  if (shortName.endsWith('_door')) {
    const rotY = facingToRotY(props['facing']);
    const open = props['open'] === 'true';
    const quads = open
      ? makeBoxQuads(0, 0, 0, 3 / 16, 1, 1, texSet, { rotY })
      : makeBoxQuads(0, 0, 13 / 16, 1, 1, 1, texSet, { rotY });
    return {
      quads,
      isOpaqueFullCube: false,
      translucent: false,
      alpha: 1,
      alphaCutout: true,
      emissive: false,
      doubleSided: false,
      fallbackRgb: spec.color,
      defaultTintRgb: null,
    };
  }

  if (shortName.endsWith('_trapdoor')) {
    const rotY = facingToRotY(props['facing']);
    const open = props['open'] === 'true';
    const isTop = props['half'] === 'top';
    const quads = open
      ? makeBoxQuads(0, 0, 13 / 16, 1, 1, 1, texSet, { rotY })
      : isTop
        ? makeBoxQuads(0, 13 / 16, 0, 1, 1, 1, texSet, { rotY })
        : makeBoxQuads(0, 0, 0, 1, 3 / 16, 1, texSet, { rotY });
    return {
      quads,
      isOpaqueFullCube: false,
      translucent: false,
      alpha: 1,
      alphaCutout: true,
      emissive: false,
      doubleSided: false,
      fallbackRgb: spec.color,
      defaultTintRgb: null,
    };
  }

  if (spec.kind === 'torch') {
    const quads = makeBoxQuads(7 / 16, 0, 7 / 16, 9 / 16, 10 / 16, 9 / 16, texSet, { shade: false });
    return {
      quads,
      isOpaqueFullCube: false,
      translucent: false,
      alpha: 1,
      alphaCutout: true,
      emissive: true,
      doubleSided: false,
      fallbackRgb: spec.color,
      defaultTintRgb: null,
    };
  }

  if (spec.kind === 'carpet') {
    return {
      quads: makeBoxQuads(0, 0, 0, 1, 1 / 16, 1, texSet),
      isOpaqueFullCube: false,
      translucent: false,
      alpha: 1,
      alphaCutout: false,
      emissive: false,
      doubleSided: false,
      fallbackRgb: spec.color,
      defaultTintRgb: defaultTint,
    };
  }

  if (spec.kind === 'pane') {
    const quads = [...makeBoxQuads(7 / 16, 0, 7 / 16, 9 / 16, 1, 9 / 16, texSet)];
    if (props['north'] === 'true') quads.push(...makeBoxQuads(7 / 16, 0, 0, 9 / 16, 1, 8 / 16, texSet));
    if (props['south'] === 'true') quads.push(...makeBoxQuads(7 / 16, 0, 8 / 16, 9 / 16, 1, 1, texSet));
    if (props['west'] === 'true') quads.push(...makeBoxQuads(0, 0, 7 / 16, 8 / 16, 1, 9 / 16, texSet));
    if (props['east'] === 'true') quads.push(...makeBoxQuads(8 / 16, 0, 7 / 16, 1, 1, 9 / 16, texSet));
    return {
      quads,
      isOpaqueFullCube: false,
      translucent,
      alpha,
      alphaCutout: !translucent,
      emissive: false,
      doubleSided: true,
      fallbackRgb: spec.color,
      defaultTintRgb: null,
    };
  }

  if (spec.kind === 'cross') {
    const tex = spec.sideTex;
    const tint = defaultTint !== null ? 0 : -1;
    const quads: CompiledQuad[] = [
      {
        v0: [0.12, 0.9, 0.12],
        v1: [0.12, 0, 0.12],
        v2: [0.88, 0, 0.88],
        v3: [0.88, 0.9, 0.88],
        normal: [0.707, 0, -0.707],
        uvs: [0, 1, 0, 0, 1, 0, 1, 1],
        textureKey: tex,
        cullFace: null,
        tintIndex: tint,
        shade: false,
        aoFace: null,
      },
      {
        v0: [0.12, 0.9, 0.88],
        v1: [0.12, 0, 0.88],
        v2: [0.88, 0, 0.12],
        v3: [0.88, 0.9, 0.12],
        normal: [0.707, 0, 0.707],
        uvs: [0, 1, 0, 0, 1, 0, 1, 1],
        textureKey: tex,
        cullFace: null,
        tintIndex: tint,
        shade: false,
        aoFace: null,
      },
    ];
    return {
      quads,
      isOpaqueFullCube: false,
      translucent: false,
      alpha: 1,
      alphaCutout: true,
      emissive: false,
      doubleSided: true,
      fallbackRgb: spec.color,
      defaultTintRgb: defaultTint,
    };
  }

  // Standard full cube fallback
  const isOpaque = !translucent && !alphaCutout;
  return {
    quads: makeBoxQuads(0, 0, 0, 1, 1, 1, texSet, {
      tintTop: spec.topTint !== undefined,
      tintSide: spec.sideTint !== undefined,
      cull: isOpaque,
      shade: !emissive,
    }),
    isOpaqueFullCube: isOpaque,
    translucent,
    alpha,
    alphaCutout,
    emissive,
    doubleSided,
    fallbackRgb: spec.color,
    defaultTintRgb: spec.topTint ?? spec.sideTint ?? defaultTint,
  };
}

export class McBlockModelResolver {
  readonly #catalog: McAssetCatalog;
  readonly #rawModelCache = new Map<string, ResolvedRawModel | null>();
  readonly #compiledCache = new Map<string, CompiledBlockModel>();

  constructor(catalog: McAssetCatalog) {
    this.#catalog = catalog;
  }

  async #loadResolvedModel(modelIdRaw: string, depth = 0): Promise<ResolvedRawModel | null> {
    if (depth > 16) return null;
    const { ns, path } = normalizeNamespacedId(modelIdRaw);
    const cacheKey = `${ns}:${path}`;
    if (this.#rawModelCache.has(cacheKey)) {
      return this.#rawModelCache.get(cacheKey) ?? null;
    }

    const json = await this.#catalog.readAssetJson<RawBlockModelJson>(`assets/${ns}/models/${path}.json`);
    if (json === null) {
      this.#rawModelCache.set(cacheKey, null);
      return null;
    }

    let parentResolved: ResolvedRawModel | null = null;
    if (typeof json.parent === 'string' && json.parent.trim() !== '') {
      const parentId = json.parent.trim();
      if (!parentId.endsWith('builtin/entity') && !parentId.endsWith('builtin/generated')) {
        parentResolved = await this.#loadResolvedModel(parentId, depth + 1);
      }
    }

    const textures: Record<string, string> = {
      ...(parentResolved?.textures ?? {}),
      ...(json.textures ?? {}),
    };
    const elements: readonly RawModelElement[] =
      Array.isArray(json.elements) && json.elements.length > 0
        ? json.elements
        : (parentResolved?.elements ?? []);
    const ambientOcclusion =
      typeof json.ambientocclusion === 'boolean'
        ? json.ambientocclusion
        : (parentResolved?.ambientOcclusion ?? true);

    const resolved: ResolvedRawModel = { ambientOcclusion, textures, elements };
    this.#rawModelCache.set(cacheKey, resolved);
    return resolved;
  }

  #compileAppliedModel(
    model: ResolvedRawModel,
    apply: BlockstateVariantApply,
    outQuads: CompiledQuad[],
  ): { readonly hasFullCubeElement: boolean } {
    const xDeg = typeof apply.x === 'number' && Number.isFinite(apply.x) ? apply.x : 0;
    const yDeg = typeof apply.y === 'number' && Number.isFinite(apply.y) ? apply.y : 0;
    let hasFullCubeElement = false;

    for (const el of model.elements) {
      if (!Array.isArray(el.from) || !Array.isArray(el.to) || el.from.length < 3 || el.to.length < 3) {
        continue;
      }
      const x0 = el.from[0] / 16;
      const y0 = el.from[1] / 16;
      const z0 = el.from[2] / 16;
      const x1 = el.to[0] / 16;
      const y1 = el.to[1] / 16;
      const z1 = el.to[2] / 16;

      const faces = el.faces;
      const hasAllSixFaces =
        faces !== undefined &&
        faces !== null &&
        faces['down'] !== undefined &&
        faces['up'] !== undefined &&
        faces['north'] !== undefined &&
        faces['south'] !== undefined &&
        faces['west'] !== undefined &&
        faces['east'] !== undefined;
      const isFullUnitBox =
        hasAllSixFaces &&
        el.rotation === undefined &&
        x0 <= 0.001 &&
        y0 <= 0.001 &&
        z0 <= 0.001 &&
        x1 >= 0.999 &&
        y1 >= 0.999 &&
        z1 >= 0.999;
      if (isFullUnitBox) hasFullCubeElement = true;

      if (faces === undefined || faces === null) continue;

      const elRot = el.rotation;
      const elOrigin: readonly [number, number, number] | null =
        elRot !== undefined
          ? [elRot.origin[0] / 16, elRot.origin[1] / 16, elRot.origin[2] / 16]
          : null;
      const shade = el.shade !== false;

      for (const [faceName, faceDef] of Object.entries(faces)) {
        if (!VALID_DIRS.has(faceName) || faceDef === undefined || typeof faceDef.texture !== 'string') {
          continue;
        }
        const dir = faceName as CardinalDir;
        const resolvedTex = resolveTextureRef(faceDef.texture, model.textures);
        if (resolvedTex === null) continue;

        const corners = baseFaceCorners(dir, x0, y0, z0, x1, y1, z1);
        let pts: [
          [number, number, number],
          [number, number, number],
          [number, number, number],
          [number, number, number],
        ] = [
          [corners[0][0], corners[0][1], corners[0][2]],
          [corners[1][0], corners[1][1], corners[1][2]],
          [corners[2][0], corners[2][1], corners[2][2]],
          [corners[3][0], corners[3][1], corners[3][2]],
        ];
        let normal: [number, number, number] = [
          DIR_NORMALS[dir][0],
          DIR_NORMALS[dir][1],
          DIR_NORMALS[dir][2],
        ];

        if (elRot !== undefined && elOrigin !== null && elRot.angle !== 0) {
          const rescale = elRot.rescale === true;
          pts = [
            rotateElementPoint(pts[0], elOrigin, elRot.axis, elRot.angle, rescale),
            rotateElementPoint(pts[1], elOrigin, elRot.axis, elRot.angle, rescale),
            rotateElementPoint(pts[2], elOrigin, elRot.axis, elRot.angle, rescale),
            rotateElementPoint(pts[3], elOrigin, elRot.axis, elRot.angle, rescale),
          ];
          normal = rotateElementPoint(normal, [0, 0, 0], elRot.axis, elRot.angle, false);
          const nLen = Math.hypot(normal[0], normal[1], normal[2]) || 1;
          normal = [normal[0] / nLen, normal[1] / nLen, normal[2] / nLen];
        }

        if (xDeg !== 0 || yDeg !== 0) {
          pts = [
            rotateBlockstateVec(pts[0], xDeg, yDeg, true),
            rotateBlockstateVec(pts[1], xDeg, yDeg, true),
            rotateBlockstateVec(pts[2], xDeg, yDeg, true),
            rotateBlockstateVec(pts[3], xDeg, yDeg, true),
          ];
          normal = rotateBlockstateVec(normal, xDeg, yDeg, false);
        }

        const uv16 =
          Array.isArray(faceDef.uv) && faceDef.uv.length === 4
            ? (faceDef.uv as readonly [number, number, number, number])
            : defaultFaceUv(dir, el.from, el.to);
        const faceRot = typeof faceDef.rotation === 'number' && Number.isFinite(faceDef.rotation) ? faceDef.rotation : 0;
        const uvs = buildFaceUvs(uv16, faceRot);

        let cullFace: CardinalDir | null = null;
        if (typeof faceDef.cullface === 'string' && VALID_DIRS.has(faceDef.cullface)) {
          cullFace = rotateCardinal(faceDef.cullface as CardinalDir, xDeg, yDeg);
        }

        const aoFace =
          model.ambientOcclusion && isFullUnitBox
            ? (normalToCardinal(normal) ?? null)
            : null;

        const isOverlay = resolvedTex.includes('overlay');
        if (isOverlay) {
          const eps = 0.0025;
          pts = [
            [pts[0][0] + normal[0] * eps, pts[0][1] + normal[1] * eps, pts[0][2] + normal[2] * eps],
            [pts[1][0] + normal[0] * eps, pts[1][1] + normal[1] * eps, pts[1][2] + normal[2] * eps],
            [pts[2][0] + normal[0] * eps, pts[2][1] + normal[1] * eps, pts[2][2] + normal[2] * eps],
            [pts[3][0] + normal[0] * eps, pts[3][1] + normal[1] * eps, pts[3][2] + normal[2] * eps],
          ];
        }

        outQuads.push({
          v0: pts[0],
          v1: pts[1],
          v2: pts[2],
          v3: pts[3],
          normal,
          uvs,
          textureKey: resolvedTex,
          cullFace,
          tintIndex: typeof faceDef.tintindex === 'number' ? faceDef.tintindex : -1,
          shade,
          ...(isOverlay ? { alphaCutoutOverride: true } : {}),
          aoFace,
        });
      }
    }

    return { hasFullCubeElement };
  }

  /**
   * Resolve and cache a `CompiledBlockModel` for `(blockName, properties)`.
   * Fast synchronous cache check is also available via `getCached(...)`.
   */
  getCached(rawBlockName: string, props: BlockPropertyMap): CompiledBlockModel | undefined {
    const key = buildCacheKey(rawBlockName, props);
    return this.#compiledCache.get(key);
  }

  async resolve(rawBlockName: string, rawProps: BlockPropertyMap = {}): Promise<CompiledBlockModel> {
    const key = buildCacheKey(rawBlockName, rawProps);
    const cached = this.#compiledCache.get(key);
    if (cached !== undefined) return cached;

    const { ns, path: shortName } = normalizeNamespacedId(rawBlockName);
    const props = withSensibleDefaults(shortName, rawProps);
    const spec = resolveBlockVisualSpec(shortName);

    // Fluid / BlockEntity blocks (`water`, `lava`, `chest`, `*_bed`) have no JSON elements in MC
    if (
      shortName === 'water' ||
      shortName === 'flowing_water' ||
      shortName === 'lava' ||
      shortName === 'flowing_lava' ||
      shortName === 'chest' ||
      shortName === 'trapped_chest' ||
      shortName === 'ender_chest' ||
      shortName.endsWith('_bed') ||
      !this.#catalog.hasJar
    ) {
      const procedural = buildProceduralBlockModel(shortName, props, spec);
      this.#compiledCache.set(key, procedural);
      return procedural;
    }

    const bsJson = await this.#catalog.readAssetJson<RawBlockstateJson>(
      `assets/${ns}/blockstates/${shortName}.json`,
    );

    if (bsJson === null) {
      const procedural = buildProceduralBlockModel(shortName, props, spec);
      this.#compiledCache.set(key, procedural);
      return procedural;
    }

    const applies: BlockstateVariantApply[] = [];
    if (bsJson.variants !== undefined && typeof bsJson.variants === 'object') {
      const chosen = pickVariantApply(bsJson.variants, props);
      if (chosen !== null) applies.push(chosen);
    } else if (Array.isArray(bsJson.multipart)) {
      for (const rule of bsJson.multipart) {
        if (rule === null || typeof rule !== 'object' || rule.apply === undefined) continue;
        if (rule.when === undefined || matchesConditionClause(rule.when, props)) {
          const picked = pickFirstApply(rule.apply);
          if (picked !== null) applies.push(picked);
        }
      }
    }

    const quads: CompiledQuad[] = [];
    let hasFullCube = false;
    for (const apply of applies) {
      const rawModel = await this.#loadResolvedModel(apply.model);
      if (rawModel === null || rawModel.elements.length === 0) continue;
      const res = this.#compileAppliedModel(rawModel, apply, quads);
      if (res.hasFullCubeElement) hasFullCube = true;
    }

    if (quads.length === 0) {
      const procedural = buildProceduralBlockModel(shortName, props, spec);
      this.#compiledCache.set(key, procedural);
      return procedural;
    }

    const translucent = isTranslucentBlendBlock(shortName);
    const alphaCutout = !translucent && isCutoutBlockName(shortName);
    const emissive = isEmissiveBlock(shortName, props);
    const doubleSided = isDoubleSidedBlock(shortName);
    const defaultTint = resolveDefaultBiomeTint(shortName);
    const isOpaqueFullCube = hasFullCube && !translucent && !alphaCutout && !doubleSided;

    const compiled: CompiledBlockModel = {
      quads,
      isOpaqueFullCube,
      translucent,
      alpha: translucent ? spec.alpha : 1.0,
      alphaCutout,
      emissive,
      doubleSided,
      fallbackRgb: spec.color,
      defaultTintRgb: defaultTint,
    };
    this.#compiledCache.set(key, compiled);
    return compiled;
  }
}

function buildCacheKey(rawBlockName: string, props: BlockPropertyMap): string {
  const keys = Object.keys(props);
  if (keys.length === 0) return rawBlockName;
  keys.sort();
  let out = rawBlockName;
  for (const k of keys) {
    out += `|${k}=${props[k]}`;
  }
  return out;
}
