/**
 * 全视距可见房屋与村落聚类感知（Visible Buildings，0–96 格，纯只读零网络调用，严格 3D 反透视）。
 *
 * 设计要点：
 *   - 区块段调色板 O(1) 快筛：利用 Mineflayer / prismarine-chunk 每个 16×16×16 区块段的 `palette`，
 *     野外无人工建筑种子的区块段零方块读取直接跳过；兼容 1.13–1.17 CommonChunkSection 与 1.18+ PaletteChunkSection；
 *   - 归属隔离与抗饿限额：外部建筑与自建建筑使用独立配额与按 Y 层限额，避免大型自建屋或大屋顶饿死邻近村屋；
 *   - 3D 连通聚栋与附属墙桥接：近场 1 格巷道不误并，允许经 `cobblestone`/`sandstone`/`*_log` 墙柱桥接成完整房屋；
 *   - 天光门槛 + 3D DDA 视线裁切：地下矿井、封闭室内、未加载区块、楼梯屋顶及山体后的建筑与背面门绝不透视。
 */

import type { BotLike } from '../connection/bot-session.js';
import { isBuildingLosOccluder, isOpaqueVisualOccluder } from '../primitives/block-meta.js';
import { isDoorBlockName, type BlockPos, type McBotLike } from '../primitives/world.js';
import { normalizeMcBlockName } from '../runtime/supervisor.js';
import { isBedBlockName } from '../primitives/interaction.js';
import {
  isBuildingSeedBlockName,
  isBuildingSupportBlockName,
  isBuildingWindowBlockName,
  isCobblestoneStructureSeedName,
  isVillageClueBlockName,
} from './building-blocks.js';
import {
  createCachedBlockReader,
  formatCompassBearingCn,
  formatCompassShortCn,
  isAirBlockName,
  safeReadBlockAt,
  type RawBlockSample,
} from './local-geometry.js';
import type { BodyPosition } from '../primitives/types.js';
import type { MacroTopographyMode } from './macro-topography.js';

export { isBuildingSeedBlockName, isBuildingSupportBlockName } from './building-blocks.js';

function isVisibleBuildingSeedName(rawName: string | null | undefined): boolean {
  return isBuildingSeedBlockName(rawName) || isCobblestoneStructureSeedName(rawName);
}

export interface VisibleBuilding {
  readonly id: string;
  readonly isSelfBuilt: boolean;
  readonly styleLabelCn: string;
  readonly directionCn: string;
  readonly bearingCn: string;
  readonly distance: number;
  readonly elevationDelta: number;
  readonly anchorPos: BlockPos;
  readonly roofTopPos: BlockPos;
  readonly visibleDoorPos: BlockPos | null;
  readonly bounds: {
    readonly minX: number;
    readonly minY: number;
    readonly minZ: number;
    readonly maxX: number;
    readonly maxY: number;
    readonly maxZ: number;
  };
  readonly footprint: {
    readonly width: number;
    readonly depth: number;
    readonly height: number;
  };
  readonly hasDoor: boolean;
  readonly hasWindow: boolean;
  readonly hasBed: boolean;
  readonly hasRoofStairsOrSlab: boolean;
  readonly seedBlockCount: number;
}

export interface VisibleBuildingsSnapshot {
  readonly known: boolean;
  readonly radius: number;
  readonly standingOnBuildingId: string | null;
  readonly buildings: readonly VisibleBuilding[];
  readonly externalNearCount: number;
  readonly externalFarCount: number;
  readonly hasVillagePathOrFarmNearby: boolean;
}

export interface VisibleBuildingsOptions {
  readonly radius?: number;
  readonly dimension?: string | null;
  readonly enclosedSheltered?: boolean | undefined;
  readonly macroMode?: MacroTopographyMode | undefined;
  readonly isSelfPlacedBlock?: ((pos: BlockPos, blockName: string) => boolean) | undefined;
  readonly hintPositions?: readonly BlockPos[] | undefined;
}

const DEFAULT_BUILDING_SCAN_RADIUS = 96;
const NEAR_BUILDING_DISTANCE = 28;
const MAX_NEAR_EXT_SEEDS_PER_CHUNK = 96;
const MAX_FAR_EXT_SEEDS_PER_CHUNK = 36;
const MAX_NEAR_SELF_SEEDS_PER_CHUNK = 72;
const MAX_FAR_SELF_SEEDS_PER_CHUNK = 24;
const MAX_GLOBAL_EXT_SEEDS = 1500;
const MAX_GLOBAL_SELF_SEEDS = 400;

function normalizeBuildingDimension(dim: string | null | undefined): string | null {
  if (typeof dim !== 'string') return null;
  const trimmed = dim.trim().toLowerCase();
  if (trimmed === '') return null;
  return trimmed.startsWith('minecraft:') ? trimmed.slice('minecraft:'.length) : trimmed;
}

function isFoliageOrSnowPassThrough(rawName: string): boolean {
  const n = normalizeMcBlockName(rawName);
  return (
    n === 'snow' ||
    n === 'vine' ||
    n === 'moss_carpet' ||
    n === 'pale_moss_carpet' ||
    n.endsWith('_leaves')
  );
}

interface RegistrySeedLookup {
  readonly seedStateIds: ReadonlySet<number>;
  readonly clueStateIds: ReadonlySet<number>;
  readonly stateIdToName: ReadonlyMap<number, string>;
}

const REGISTRY_LOOKUP_CACHE = new WeakMap<object, RegistrySeedLookup>();

function getRegistrySeedLookup(bot: BotLike | McBotLike): RegistrySeedLookup | null {
  const regRaw = Reflect.get(bot as object, 'registry');
  if (regRaw === null || regRaw === undefined || typeof regRaw !== 'object') return null;
  const cached = REGISTRY_LOOKUP_CACHE.get(regRaw);
  if (cached !== undefined) return cached;

  const blocksByStateId = Reflect.get(regRaw, 'blocksByStateId');
  const blocksByName = Reflect.get(regRaw, 'blocksByName');
  const seedStateIds = new Set<number>();
  const clueStateIds = new Set<number>();
  const stateIdToName = new Map<number, string>();

  if (blocksByStateId !== null && blocksByStateId !== undefined && typeof blocksByStateId === 'object') {
    for (const [k, entry] of Object.entries(blocksByStateId as Record<string, unknown>)) {
      if (entry === null || entry === undefined || typeof entry !== 'object') continue;
      const rawName = Reflect.get(entry, 'name');
      if (typeof rawName !== 'string') continue;
      const sid = Number(k);
      if (!Number.isSafeInteger(sid)) continue;
      const norm = normalizeMcBlockName(rawName);
      const isSeed = isVisibleBuildingSeedName(norm);
      const isClue = isVillageClueBlockName(norm);
      if (isSeed) seedStateIds.add(sid);
      if (isClue) clueStateIds.add(sid);
      if (isSeed || isClue) stateIdToName.set(sid, norm);
    }
  } else if (blocksByName !== null && blocksByName !== undefined && typeof blocksByName === 'object') {
    for (const entry of Object.values(blocksByName as Record<string, unknown>)) {
      if (entry === null || entry === undefined || typeof entry !== 'object') continue;
      const rawName = Reflect.get(entry, 'name');
      if (typeof rawName !== 'string') continue;
      const norm = normalizeMcBlockName(rawName);
      const isSeed = isVisibleBuildingSeedName(norm);
      const isClue = isVillageClueBlockName(norm);
      if (!isSeed && !isClue) continue;
      const minSid = Reflect.get(entry, 'minStateId');
      const maxSid = Reflect.get(entry, 'maxStateId');
      const defSid = Reflect.get(entry, 'defaultState');
      if (typeof minSid === 'number' && typeof maxSid === 'number' && maxSid >= minSid) {
        for (let sid = minSid; sid <= maxSid; sid += 1) {
          if (isSeed) seedStateIds.add(sid);
          if (isClue) clueStateIds.add(sid);
          stateIdToName.set(sid, norm);
        }
      } else if (typeof defSid === 'number' && Number.isSafeInteger(defSid)) {
        if (isSeed) seedStateIds.add(defSid);
        if (isClue) clueStateIds.add(defSid);
        stateIdToName.set(defSid, norm);
      }
    }
  }

  if (seedStateIds.size === 0) return null;
  const lookup: RegistrySeedLookup = { seedStateIds, clueStateIds, stateIdToName };
  REGISTRY_LOOKUP_CACHE.set(regRaw, lookup);
  return lookup;
}

interface SectionLike {
  readonly palette?: unknown;
  readonly solidBlockCount?: unknown;
  readonly data?: {
    readonly palette?: unknown;
    readonly value?: unknown;
    readonly get?: (idx: number) => number;
  };
  readonly get?: (pos: { x: number; y: number; z: number }) => number;
}

interface ColumnLike {
  readonly minY?: unknown;
  readonly numSections?: unknown;
  readonly sections?: readonly (SectionLike | null | undefined)[];
  readonly skyLightSections?: unknown;
  readonly getSkyLight?: (pos: { x: number; y: number; z: number }) => number;
}

function sectionContainsAnyStateId(
  section: SectionLike | null | undefined,
  seedIds: ReadonlySet<number>,
  clueIds: ReadonlySet<number>,
): { readonly hasSeed: boolean; readonly hasClue: boolean; readonly mustScanDirectly: boolean } {
  if (section === null || section === undefined || typeof section !== 'object') {
    return { hasSeed: false, hasClue: false, mustScanDirectly: false };
  }
  if (section.solidBlockCount === 0) {
    return { hasSeed: false, hasClue: false, mustScanDirectly: false };
  }
  const paletteRaw = Array.isArray(section.palette)
    ? section.palette
    : Array.isArray(section.data?.palette)
      ? section.data.palette
      : null;
  if (paletteRaw !== null) {
    let hasSeed = false;
    let hasClue = false;
    for (const rawSid of paletteRaw) {
      if (typeof rawSid !== 'number') continue;
      if (seedIds.has(rawSid)) hasSeed = true;
      if (clueIds.has(rawSid)) hasClue = true;
      if (hasSeed && hasClue) break;
    }
    return { hasSeed, hasClue, mustScanDirectly: false };
  }
  if (typeof section.data?.value === 'number') {
    const sid = section.data.value;
    return {
      hasSeed: seedIds.has(sid),
      hasClue: clueIds.has(sid),
      mustScanDirectly: false,
    };
  }
  return { hasSeed: true, hasClue: true, mustScanDirectly: true };
}

function readSectionStateId(section: SectionLike, lx: number, ly: number, lz: number): number | null {
  const data = section.data;
  // 1.13–1.17 CommonChunkSection: data.get 返回局部调色板索引，需经 section.palette 映射为全局 stateId
  if (
    Array.isArray(section.palette) &&
    !Array.isArray(data?.palette) &&
    data !== undefined &&
    typeof data.get === 'function'
  ) {
    const rawIdx = data.get((ly << 8) | (lz << 4) | lx);
    const mapped = (section.palette as unknown[])[rawIdx];
    return typeof mapped === 'number' ? mapped : null;
  }
  if (typeof section.get === 'function') {
    return section.get({ x: lx, y: ly, z: lz });
  }
  if (data && typeof data.get === 'function') {
    return data.get((ly << 8) | (lz << 4) | lx);
  }
  if (data && typeof data.value === 'number') {
    return data.value;
  }
  return null;
}

interface SeedPoint {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly name: string;
  readonly isSelfBuilt: boolean;
  readonly distance: number;
}

function hasVerticalSkyClearance(
  readBlock: (x: number, y: number, z: number) => RawBlockSample | null,
  x: number,
  y: number,
  z: number,
): boolean {
  for (let up = 1; up <= 24; up += 1) {
    const s = readBlock(x, y + up, z);
    if (s === null) return false;
    if (isOpaqueVisualOccluder(s)) return false;
  }
  return true;
}

function checkSkyExposed(
  readBlock: (x: number, y: number, z: number) => RawBlockSample | null,
  col: ColumnLike | null,
  wx: number,
  wy: number,
  wz: number,
  minSkyLight: number,
  isEndDim: boolean,
): boolean {
  const adjOffsets: readonly (readonly [number, number, number])[] = [
    [0, 1, 0],
    [1, 0, 0],
    [-1, 0, 0],
    [0, 0, 1],
    [0, 0, -1],
  ];
  const colSkyUnpopulated =
    isEndDim ||
    (col !== null &&
      Array.isArray(col.skyLightSections) &&
      col.skyLightSections.every((s) => s === null || s === undefined));

  const unknownSkyPassableNeighbors: Array<{ readonly x: number; readonly y: number; readonly z: number }> = [];
  for (const [dx, dy, dz] of adjOffsets) {
    const nx = wx + dx;
    const ny = wy + dy;
    const nz = wz + dz;
    if (
      col !== null &&
      !colSkyUnpopulated &&
      typeof col.getSkyLight === 'function' &&
      nx >> 4 === wx >> 4 &&
      nz >> 4 === wz >> 4
    ) {
      let sky: number | null = null;
      try {
        const rawSky = col.getSkyLight({ x: nx & 15, y: ny, z: nz & 15 });
        if (typeof rawSky === 'number' && Number.isFinite(rawSky)) sky = rawSky;
      } catch {
        sky = null;
      }
      if (sky !== null) {
        if (sky >= minSkyLight) {
          if (ny > 319) return true;
          const nb = readBlock(nx, ny, nz);
          if (nb !== null && !isBuildingLosOccluder(nb)) {
            return true;
          }
        }
        // 已读取到真实天光且低于阈值，跳过无效邻居的 Bot 方块分配
        continue;
      }
    }
    const nb = readBlock(nx, ny, nz);
    if (nb === null) continue;
    if (!isBuildingLosOccluder(nb)) {
      if (!colSkyUnpopulated && nb.skyLight !== null) {
        if (nb.skyLight >= minSkyLight) return true;
        continue;
      }
      unknownSkyPassableNeighbors.push({ x: nx, y: ny, z: nz });
    }
  }
  if (unknownSkyPassableNeighbors.length === 0) return false;
  if (hasVerticalSkyClearance(readBlock, wx, wy, wz)) return true;
  for (const np of unknownSkyPassableNeighbors) {
    if (hasVerticalSkyClearance(readBlock, np.x, np.y, np.z)) return true;
  }
  return false;
}

/**
 * 从眼位向目标方块做 3D DDA 视线遮挡裁切；
 * 任何中间遮挡（含实心块/楼梯/单层半砖/关着的木门）或未加载 `null` 体素一律视为不可见。
 */
function hasBuildingRayLos(
  readBlock: (x: number, y: number, z: number) => RawBlockSample | null,
  eyeX: number,
  eyeY: number,
  eyeZ: number,
  tx: number,
  targetY: number,
  tz: number,
  allowTargetDoorColumn = false,
): boolean {
  const txC = tx + 0.5;
  const tzC = tz + 0.5;
  const dx = txC - eyeX;
  const dy = targetY - eyeY;
  const dz = tzC - eyeZ;
  const dist = Math.hypot(dx, dy, dz);
  if (!Number.isFinite(dist) || dist <= 0) return false;

  const endVx = tx;
  const endVy = Math.floor(targetY);
  const endVz = tz;
  const eyeVx = Math.floor(eyeX);
  const eyeVy = Math.floor(eyeY);
  const eyeVz = Math.floor(eyeZ);
  if (eyeVx === endVx && eyeVy === endVy && eyeVz === endVz) {
    return readBlock(endVx, endVy, endVz) !== null;
  }

  const dirX = dx / dist;
  const dirY = dy / dist;
  const dirZ = dz / dist;

  const stepX = dirX > 1e-9 ? 1 : dirX < -1e-9 ? -1 : 0;
  const stepY = dirY > 1e-9 ? 1 : dirY < -1e-9 ? -1 : 0;
  const stepZ = dirZ > 1e-9 ? 1 : dirZ < -1e-9 ? -1 : 0;

  const tDeltaX = stepX !== 0 ? Math.abs(1 / dirX) : Number.POSITIVE_INFINITY;
  const tDeltaY = stepY !== 0 ? Math.abs(1 / dirY) : Number.POSITIVE_INFINITY;
  const tDeltaZ = stepZ !== 0 ? Math.abs(1 / dirZ) : Number.POSITIVE_INFINITY;

  let tMaxX =
    stepX > 0 ? (eyeVx + 1 - eyeX) / dirX : stepX < 0 ? (eyeX - eyeVx) / -dirX : Number.POSITIVE_INFINITY;
  let tMaxY =
    stepY > 0 ? (eyeVy + 1 - eyeY) / dirY : stepY < 0 ? (eyeY - eyeVy) / -dirY : Number.POSITIVE_INFINITY;
  let tMaxZ =
    stepZ > 0 ? (eyeVz + 1 - eyeZ) / dirZ : stepZ < 0 ? (eyeZ - eyeVz) / -dirZ : Number.POSITIVE_INFINITY;

  let vx = eyeVx;
  let vy = eyeVy;
  let vz = eyeVz;
  const maxSteps = Math.ceil(dist * 3) + 12;

  for (let i = 0; i < maxSteps; i += 1) {
    let tCurrent: number;
    if (tMaxX <= tMaxY && tMaxX <= tMaxZ) {
      tCurrent = tMaxX;
      tMaxX += tDeltaX;
      vx += stepX;
    } else if (tMaxY <= tMaxZ) {
      tCurrent = tMaxY;
      tMaxY += tDeltaY;
      vy += stepY;
    } else {
      tCurrent = tMaxZ;
      tMaxZ += tDeltaZ;
      vz += stepZ;
    }

    if (vx === endVx && vy === endVy && vz === endVz) {
      return readBlock(endVx, endVy, endVz) !== null;
    }
    if (vx === eyeVx && vy === eyeVy && vz === eyeVz) {
      if (tCurrent >= dist - 0.12) break;
      continue;
    }
    const sample = readBlock(vx, vy, vz);
    if (sample === null) {
      return false;
    }
    if (isBuildingLosOccluder(sample)) {
      if (
        allowTargetDoorColumn &&
        vx === endVx &&
        vz === endVz &&
        Math.abs(vy - endVy) <= 1 &&
        isDoorBlockName(sample.name)
      ) {
        if (tCurrent >= dist - 0.12) break;
        continue;
      }
      return false;
    }
    if (tCurrent >= dist - 0.12) {
      break;
    }
  }
  return readBlock(endVx, endVy, endVz) !== null;
}

function collectSeedsWithChunkPalette(
  bot: BotLike | McBotLike,
  readBlock: (x: number, y: number, z: number) => RawBlockSample | null,
  origin: BodyPosition,
  radius: number,
  isEndDim: boolean,
  isSelfPlacedBlock?: (pos: BlockPos, blockName: string) => boolean,
): { readonly seeds: SeedPoint[]; readonly cluePositions: BlockPos[] } | null {
  const worldRaw = Reflect.get(bot as object, 'world');
  if (worldRaw === null || worldRaw === undefined || typeof worldRaw !== 'object') return null;
  const getColRaw = Reflect.get(worldRaw, 'getColumn');
  if (typeof getColRaw !== 'function') return null;
  const getColFn = getColRaw as (cx: number, cz: number) => ColumnLike | null | undefined;

  const lookup = getRegistrySeedLookup(bot);
  if (lookup === null) return null;

  const ox = Math.floor(origin.x);
  const oy = Math.floor(origin.y);
  const oz = Math.floor(origin.z);
  const minCx = Math.floor((ox - radius) / 16);
  const maxCx = Math.floor((ox + radius) / 16);
  const minCz = Math.floor((oz - radius) / 16);
  const maxCz = Math.floor((oz + radius) / 16);
  const yLow = isEndDim ? Math.max(0, oy - 24) : Math.max(-64, Math.min(oy - 24, 48));
  const yHigh = Math.min(319, oy + 48);

  const chunkEntries: Array<{ readonly cx: number; readonly cz: number; readonly dist: number }> = [];
  for (let cx = minCx; cx <= maxCx; cx += 1) {
    for (let cz = minCz; cz <= maxCz; cz += 1) {
      const centerDist = Math.hypot(cx * 16 + 8 - origin.x, cz * 16 + 8 - origin.z);
      if (centerDist <= radius + 16) {
        chunkEntries.push({ cx, cz, dist: centerDist });
      }
    }
  }
  chunkEntries.sort((a, b) => a.dist - b.dist);

  const extSeeds: SeedPoint[] = [];
  const selfSeeds: SeedPoint[] = [];
  const cluePositions: BlockPos[] = [];

  for (const ch of chunkEntries) {
    if (extSeeds.length >= MAX_GLOBAL_EXT_SEEDS && selfSeeds.length >= MAX_GLOBAL_SELF_SEEDS) break;
    let col: ColumnLike | null | undefined = null;
    try {
      col = getColFn.call(worldRaw, ch.cx, ch.cz);
    } catch {
      col = null;
    }
    if (col === null || col === undefined || !Array.isArray(col.sections)) continue;

    const colMinY =
      typeof col.minY === 'number' && Number.isFinite(col.minY)
        ? col.minY
        : col.sections.length === 16
          ? 0
          : -64;
    const isNearChunk = ch.dist <= NEAR_BUILDING_DISTANCE + 8;
    const stride = isNearChunk ? 1 : 2;
    const extChunkCap = isNearChunk ? MAX_NEAR_EXT_SEEDS_PER_CHUNK : MAX_FAR_EXT_SEEDS_PER_CHUNK;
    const selfChunkCap = isNearChunk ? MAX_NEAR_SELF_SEEDS_PER_CHUNK : MAX_FAR_SELF_SEEDS_PER_CHUNK;
    const perYExtCap = isNearChunk ? 48 : 16;
    const perYSelfCap = isNearChunk ? 40 : 12;
    const perYThinThreshold = isNearChunk ? 16 : 99;
    let extChunkSeeds = 0;
    let selfChunkSeeds = 0;

    const minSec = Math.max(0, Math.floor((yLow - colMinY) / 16));
    const maxSec = Math.min(col.sections.length - 1, Math.floor((yHigh - colMinY) / 16));

    for (let secIdx = maxSec; secIdx >= minSec; secIdx -= 1) {
      if (
        (extChunkSeeds >= extChunkCap || extSeeds.length >= MAX_GLOBAL_EXT_SEEDS) &&
        (selfChunkSeeds >= selfChunkCap || selfSeeds.length >= MAX_GLOBAL_SELF_SEEDS)
      ) {
        break;
      }
      const section = col.sections[secIdx];
      if (!section) continue;
      const check = sectionContainsAnyStateId(section, lookup.seedStateIds, lookup.clueStateIds);
      if (!check.hasSeed && !check.hasClue) continue;

      const baseY = colMinY + secIdx * 16;
      const lxBase = ch.cx * 16;
      const lzBase = ch.cz * 16;

      for (let ly = 15; ly >= 0; ly -= 1) {
        const wy = baseY + ly;
        if (wy < yLow || wy > yHigh) continue;

        let extLayerCount = 0;
        let selfLayerCount = 0;
        const minSky = wy < oy - 4 ? 12 : 8;

        for (let lx = 0; lx < 16; lx += stride) {
          if (extLayerCount >= perYExtCap && selfLayerCount >= perYSelfCap) break;
          const wx = lxBase + lx;
          for (let lz = 0; lz < 16; lz += stride) {
            if (extLayerCount >= perYExtCap && selfLayerCount >= perYSelfCap) break;
            const wz = lzBase + lz;
            const d = Math.hypot(wx + 0.5 - origin.x, wz + 0.5 - origin.z);
            if (d > radius) continue;

            const sid = readSectionStateId(section, lx, ly, lz);
            if (sid === null) continue;
            const isSeed = lookup.seedStateIds.has(sid);
            const isClue = lookup.clueStateIds.has(sid);
            if (!isSeed && !isClue) continue;

            const name = lookup.stateIdToName.get(sid) ?? '';
            if (name === '') continue;

            if (isClue && cluePositions.length < 160) {
              cluePositions.push({ x: wx, y: wy, z: wz });
            }
            if (!isSeed) continue;

            const pos: BlockPos = { x: wx, y: wy, z: wz };
            const isSelfBuilt = isSelfPlacedBlock !== undefined && isSelfPlacedBlock(pos, name);
            if (isSelfBuilt) {
              if (
                selfLayerCount >= perYSelfCap ||
                selfChunkSeeds >= selfChunkCap ||
                selfSeeds.length >= MAX_GLOBAL_SELF_SEEDS
              ) {
                continue;
              }
              if (selfLayerCount >= perYThinThreshold && ((lx & 1) !== 0 || (lz & 1) !== 0)) {
                continue;
              }
            } else {
              if (
                extLayerCount >= perYExtCap ||
                extChunkSeeds >= extChunkCap ||
                extSeeds.length >= MAX_GLOBAL_EXT_SEEDS
              ) {
                continue;
              }
              if (extLayerCount >= perYThinThreshold && ((lx & 1) !== 0 || (lz & 1) !== 0)) {
                continue;
              }
            }

            if (d > 20 && !checkSkyExposed(readBlock, col, wx, wy, wz, minSky, isEndDim)) {
              continue;
            }

            const sp: SeedPoint = { x: wx, y: wy, z: wz, name, isSelfBuilt, distance: d };
            if (isSelfBuilt) {
              selfSeeds.push(sp);
              selfChunkSeeds += 1;
              selfLayerCount += 1;
            } else {
              extSeeds.push(sp);
              extChunkSeeds += 1;
              extLayerCount += 1;
            }
          }
        }
      }
    }
  }

  return { seeds: [...extSeeds, ...selfSeeds], cluePositions };
}

function collectSeedsWithFallbackScan(
  readBlock: (x: number, y: number, z: number) => RawBlockSample | null,
  origin: BodyPosition,
  radius: number,
  isEndDim: boolean,
  isSelfPlacedBlock?: (pos: BlockPos, blockName: string) => boolean,
  hintPositions?: readonly BlockPos[],
): { readonly seeds: SeedPoint[]; readonly cluePositions: BlockPos[] } {
  const ox = Math.floor(origin.x);
  const oy = Math.floor(origin.y);
  const oz = Math.floor(origin.z);
  const extSeeds: SeedPoint[] = [];
  const selfSeeds: SeedPoint[] = [];
  const cluePositions: BlockPos[] = [];
  const seenPos = new Set<string>();
  const extChunkCounts = new Map<string, number>();
  const selfChunkCounts = new Map<string, number>();

  const recordSample = (wx: number, wy: number, wz: number, sample: RawBlockSample | null, dist: number): boolean => {
    if (sample === null) return false;
    const n = sample.name;
    const isClue = isVillageClueBlockName(n);
    const isSeed = isVisibleBuildingSeedName(n);
    if (!isClue && !isSeed) return false;

    const k = `${wx},${wy},${wz}`;
    if (seenPos.has(k)) return false;

    if (isClue && cluePositions.length < 160) {
      cluePositions.push({ x: wx, y: wy, z: wz });
    }
    if (!isSeed) {
      seenPos.add(k);
      return false;
    }

    const pos: BlockPos = { x: wx, y: wy, z: wz };
    const isSelfBuilt = isSelfPlacedBlock !== undefined && isSelfPlacedBlock(pos, n);
    const ck = `${Math.floor(wx / 16)},${Math.floor(wz / 16)}`;
    const isNearDist = dist <= NEAR_BUILDING_DISTANCE;

    if (isSelfBuilt) {
      const prev = selfChunkCounts.get(ck) ?? 0;
      const cap = isNearDist ? MAX_NEAR_SELF_SEEDS_PER_CHUNK : MAX_FAR_SELF_SEEDS_PER_CHUNK;
      if (prev >= cap || selfSeeds.length >= MAX_GLOBAL_SELF_SEEDS) return false;
      if (dist > 20 && !checkSkyExposed(readBlock, null, wx, wy, wz, wy < oy - 4 ? 12 : 8, isEndDim)) {
        return false;
      }
      seenPos.add(k);
      selfChunkCounts.set(ck, prev + 1);
      selfSeeds.push({ x: wx, y: wy, z: wz, name: n, isSelfBuilt: true, distance: dist });
      return true;
    }

    const prev = extChunkCounts.get(ck) ?? 0;
    const cap = isNearDist ? MAX_NEAR_EXT_SEEDS_PER_CHUNK : MAX_FAR_EXT_SEEDS_PER_CHUNK;
    if (prev >= cap || extSeeds.length >= MAX_GLOBAL_EXT_SEEDS) return false;
    if (dist > 20 && !checkSkyExposed(readBlock, null, wx, wy, wz, wy < oy - 4 ? 12 : 8, isEndDim)) {
      return false;
    }
    seenPos.add(k);
    extChunkCounts.set(ck, prev + 1);
    extSeeds.push({ x: wx, y: wy, z: wz, name: n, isSelfBuilt: false, distance: dist });
    return true;
  };

  // 1. 0–14 格 1 格精度 3D 近场扫描
  const r1 = Math.min(14, radius);
  for (let dx = -r1; dx <= r1 && (extSeeds.length < MAX_GLOBAL_EXT_SEEDS || selfSeeds.length < MAX_GLOBAL_SELF_SEEDS); dx += 1) {
    for (let dz = -r1; dz <= r1; dz += 1) {
      const dist = Math.hypot(dx, dz);
      if (dist > r1) continue;
      for (let dy = 12; dy >= -6; dy -= 1) {
        const s = readBlock(ox + dx, oy + dy, oz + dz);
        recordSample(ox + dx, oy + dy, oz + dz, s, dist);
      }
    }
  }

  // 2. 15–28 格步长 2 中场扫描（若脚下 6 格内全空气则顺延向下探至暴露屋顶/崖底，防高台俯瞰近处山脚建筑漏扫）
  if (radius > 14) {
    const r2 = Math.min(NEAR_BUILDING_DISTANCE, radius);
    const yBotNear = isEndDim ? Math.max(0, oy - 20) : Math.max(-64, Math.min(oy - 20, 48));
    for (let dx = -r2; dx <= r2 && (extSeeds.length < MAX_GLOBAL_EXT_SEEDS || selfSeeds.length < MAX_GLOBAL_SELF_SEEDS); dx += 2) {
      for (let dz = -r2; dz <= r2; dz += 2) {
        const dist = Math.hypot(dx, dz);
        if (dist <= 14 || dist > r2) continue;
        const wx = ox + dx;
        const wz = oz + dz;
        let hitOpaque = false;
        for (let dy = 14; dy >= -6; dy -= 1) {
          const s = readBlock(wx, oy + dy, wz);
          if (s !== null && !isAirBlockName(s.name) && !isFoliageOrSnowPassThrough(s.name)) {
            hitOpaque = true;
          }
          recordSample(wx, oy + dy, wz, s, dist);
        }
        if (!hitOpaque) {
          for (let wy = oy - 7; wy >= yBotNear; wy -= 1) {
            const s = readBlock(wx, wy, wz);
            if (s === null || isAirBlockName(s.name) || isFoliageOrSnowPassThrough(s.name)) continue;
            if (isVisibleBuildingSeedName(s.name) || isVillageClueBlockName(s.name)) {
              recordSample(wx, wy, wz, s, dist);
              for (let sub = 1; sub <= 2 && wy - sub >= yBotNear; sub += 1) {
                recordSample(wx, wy - sub, wz, readBlock(wx, wy - sub, wz), dist);
              }
            }
            break;
          }
        }
      }
    }
  }

  // 3. 29–radius 格仅扫描露天地表顶层（步长 2 以匹配聚栋连通），穿透树叶/雪层并配合 hintPositions 定向展开
  if (radius > NEAR_BUILDING_DISTANCE) {
    const yTop = Math.min(319, oy + 40);
    const yBot = isEndDim ? Math.max(0, oy - 20) : Math.max(-64, Math.min(oy - 20, 48));
    for (let dx = -radius; dx <= radius && (extSeeds.length < MAX_GLOBAL_EXT_SEEDS || selfSeeds.length < MAX_GLOBAL_SELF_SEEDS); dx += 2) {
      for (let dz = -radius; dz <= radius; dz += 2) {
        const dist = Math.hypot(dx, dz);
        if (dist <= NEAR_BUILDING_DISTANCE || dist > radius) continue;
        const wx = ox + dx;
        const wz = oz + dz;
        for (let wy = yTop; wy >= yBot; wy -= 1) {
          const s = readBlock(wx, wy, wz);
          if (s === null || isAirBlockName(s.name) || isFoliageOrSnowPassThrough(s.name)) continue;
          recordSample(wx, wy, wz, s, dist);
          break;
        }
      }
    }
    if (hintPositions) {
      for (const hp of hintPositions) {
        for (let dx = -6; dx <= 6 && extSeeds.length < MAX_GLOBAL_EXT_SEEDS; dx += 2) {
          for (let dz = -6; dz <= 6; dz += 2) {
            for (let dy = -3; dy <= 5; dy += 1) {
              const wx = hp.x + dx;
              const wy = hp.y + dy;
              const wz = hp.z + dz;
              const dist = Math.hypot(wx + 0.5 - origin.x, wz + 0.5 - origin.z);
              if (dist > radius) continue;
              recordSample(wx, wy, wz, readBlock(wx, wy, wz), dist);
            }
          }
        }
      }
    }
  }

  return { seeds: [...extSeeds, ...selfSeeds], cluePositions };
}

function isBuildingMaterialBlock(s: RawBlockSample | null): boolean {
  return s !== null && (isBuildingSeedBlockName(s.name) || isBuildingSupportBlockName(s.name));
}

function areSeedsConnected(
  a: SeedPoint,
  b: SeedPoint,
  readBlock: (x: number, y: number, z: number) => RawBlockSample | null,
): boolean {
  const adx = Math.abs(b.x - a.x);
  const ady = Math.abs(b.y - a.y);
  const adz = Math.abs(b.z - a.z);
  const maxD = Math.max(adx, ady, adz);

  if (maxD <= 1) return true;

  // 竖直承重墙柱桥接（如鹅卵石/砂岩墙隔开上下木构层）
  if (a.x === b.x && a.z === b.z && ady <= 4) {
    const lo = Math.min(a.y, b.y) + 1;
    const hi = Math.max(a.y, b.y) - 1;
    let bridged = true;
    for (let y = lo; y <= hi; y += 1) {
      if (!isBuildingMaterialBlock(readBlock(a.x, y, a.z))) {
        bridged = false;
        break;
      }
    }
    if (bridged) return true;
  }

  if (maxD > 2) return false;

  // 远区（>28 格）采用 2 格调色板/回退步长，相邻体素采样天然间隔 2
  if (a.distance > NEAR_BUILDING_DISTANCE || b.distance > NEAR_BUILDING_DISTANCE) {
    return true;
  }

  // 近场间距 = 2 时，仅当中点存在建材/承重柱（非 1 格露天空巷）才连通
  const mx = Math.round((a.x + b.x) / 2);
  const my = Math.round((a.y + b.y) / 2);
  const mz = Math.round((a.z + b.z) / 2);
  if (isBuildingMaterialBlock(readBlock(mx, my, mz))) return true;
  // 也允许斜对角共有邻接体素存在建材桥接（例如拐角原木柱旁的两扇木板/窗）
  if (adx > 0 && adz > 0) {
    if (
      isBuildingMaterialBlock(readBlock(a.x, my, b.z)) ||
      isBuildingMaterialBlock(readBlock(b.x, my, a.z))
    ) {
      return true;
    }
  }
  return false;
}

function clusterSeedGroup(
  groupSeeds: readonly SeedPoint[],
  readBlock: (x: number, y: number, z: number) => RawBlockSample | null,
): SeedPoint[][] {
  if (groupSeeds.length === 0) return [];
  const bucketMap = new Map<string, number[]>();
  const CELL = 4;
  for (let i = 0; i < groupSeeds.length; i += 1) {
    const p = groupSeeds[i];
    if (p === undefined) continue;
    const key = `${Math.floor(p.x / CELL)},${Math.floor(p.y / CELL)},${Math.floor(p.z / CELL)}`;
    let arr = bucketMap.get(key);
    if (arr === undefined) {
      arr = [];
      bucketMap.set(key, arr);
    }
    arr.push(i);
  }

  const visited = new Uint8Array(groupSeeds.length);
  const clusters: SeedPoint[][] = [];

  for (let start = 0; start < groupSeeds.length; start += 1) {
    if (visited[start] === 1) continue;
    visited[start] = 1;
    const queue = [start];
    const cluster: SeedPoint[] = [];
    let qIdx = 0;

    while (qIdx < queue.length) {
      const curIdx = queue[qIdx];
      qIdx += 1;
      if (curIdx === undefined) continue;
      const cur = groupSeeds[curIdx];
      if (cur === undefined) continue;
      cluster.push(cur);

      const bx = Math.floor(cur.x / CELL);
      const by = Math.floor(cur.y / CELL);
      const bz = Math.floor(cur.z / CELL);
      for (let ox = -1; ox <= 1; ox += 1) {
        for (let oy = -1; oy <= 1; oy += 1) {
          for (let oz = -1; oz <= 1; oz += 1) {
            const list = bucketMap.get(`${bx + ox},${by + oy},${bz + oz}`);
            if (list === undefined) continue;
            for (const candIdx of list) {
              if (visited[candIdx] === 1) continue;
              const cand = groupSeeds[candIdx];
              if (cand === undefined) continue;
              if (areSeedsConnected(cur, cand, readBlock)) {
                visited[candIdx] = 1;
                queue.push(candIdx);
              }
            }
          }
        }
      }
    }

    clusters.push(cluster);
  }

  return clusters;
}

function classifyBuildingStyle(
  seeds: readonly SeedPoint[],
  readBlock: (x: number, y: number, z: number) => RawBlockSample | null,
  isNearCluster: boolean,
): string {
  let hasWood = false;
  let hasCobble = false;
  let hasSandstone = false;
  let hasBricks = false;
  let hasTerracotta = false;

  for (const s of seeds) {
    const n = s.name;
    if (
      n.endsWith('_planks') ||
      n.endsWith('_stairs') ||
      n.endsWith('_slab') ||
      n.startsWith('stripped_') ||
      n.endsWith('_door')
    ) {
      if (n.includes('sandstone') || n.includes('brick') || n.includes('stone') || n.includes('cobble')) {
        if (n.includes('sandstone')) hasSandstone = true;
        else hasBricks = true;
      } else {
        hasWood = true;
      }
    } else if (n.endsWith('_bricks')) {
      hasBricks = true;
    } else if (n.includes('sandstone')) {
      hasSandstone = true;
    } else if (isCobblestoneStructureSeedName(n) || n.includes('cobblestone')) {
      hasCobble = true;
    }

    if (isNearCluster && !hasCobble) {
      for (const [dx, dy, dz] of [
        [1, 0, 0],
        [-1, 0, 0],
        [0, 0, 1],
        [0, 0, -1],
        [0, -1, 0],
      ] as const) {
        const nb = readBlock(s.x + dx, s.y + dy, s.z + dz);
        if (nb === null || !isBuildingSupportBlockName(nb.name)) continue;
        if (nb.name === 'cobblestone' || nb.name === 'mossy_cobblestone') hasCobble = true;
        else if (nb.name.includes('sandstone')) hasSandstone = true;
        else if (nb.name.endsWith('terracotta')) hasTerracotta = true;
        else if (nb.name.endsWith('_log')) hasWood = true;
      }
    }
  }

  if (hasSandstone || hasTerracotta) return '砂岩建筑';
  if (hasWood && hasCobble) return '木石房屋';
  if (hasBricks) return '砖石建筑';
  if (hasWood) return '木屋';
  if (hasCobble) return '圆石建筑';
  return '建筑';
}

/**
 * 在 0–96 格范围内检测可见建筑/房屋（严格零网络调用、天光曝光筛选 + 3D DDA 视线反透视）。
 */
export function detectVisibleBuildings(
  bot: BotLike | McBotLike | null | undefined,
  origin: BodyPosition | null,
  options: VisibleBuildingsOptions = {},
): VisibleBuildingsSnapshot {
  const radius = Math.min(96, Math.max(12, Math.floor(options.radius ?? DEFAULT_BUILDING_SCAN_RADIUS)));
  const emptyResult: VisibleBuildingsSnapshot = {
    known: false,
    radius,
    standingOnBuildingId: null,
    buildings: [],
    externalNearCount: 0,
    externalFarCount: 0,
    hasVillagePathOrFarmNearby: false,
  };

  if (
    bot === null ||
    bot === undefined ||
    origin === null ||
    typeof Reflect.get(bot as object, 'blockAt') !== 'function'
  ) {
    return emptyResult;
  }

  const normDim = normalizeBuildingDimension(options.dimension);
  if (
    options.enclosedSheltered === true ||
    options.macroMode === 'cavity' ||
    normDim === 'the_nether' ||
    normDim === 'nether'
  ) {
    return { ...emptyResult, known: true };
  }
  const isEndDim = normDim === 'the_end';

  const readBlock = createCachedBlockReader(bot, { includeBiome: false });
  const rawCollected =
    collectSeedsWithChunkPalette(bot, readBlock, origin, radius, isEndDim, options.isSelfPlacedBlock) ??
    collectSeedsWithFallbackScan(
      readBlock,
      origin,
      radius,
      isEndDim,
      options.isSelfPlacedBlock,
      options.hintPositions,
    );

  const selfGroup: SeedPoint[] = [];
  const extGroup: SeedPoint[] = [];
  for (const s of rawCollected.seeds) {
    if (s.isSelfBuilt) selfGroup.push(s);
    else extGroup.push(s);
  }

  const eyeX = origin.x;
  const eyeY = origin.y + 1.62;
  const eyeZ = origin.z;
  const footX = Math.floor(origin.x);
  const footBelowY = Math.floor(origin.y) - 1;
  const footZ = Math.floor(origin.z);
  const footBelowBlock = safeReadBlockAt(bot, { x: footX, y: footBelowY, z: footZ }, { includeBiome: false });
  const footBelowIsBuildingMat = isBuildingMaterialBlock(footBelowBlock);
  const footBelowIsSelfBuilt =
    footBelowBlock !== null &&
    options.isSelfPlacedBlock !== undefined &&
    options.isSelfPlacedBlock({ x: footX, y: footBelowY, z: footZ }, footBelowBlock.name) === true;

  const keptBuildings: VisibleBuilding[] = [];
  let standingOnBuildingId: string | null = null;
  let idxSeq = 0;

  const processClusters = (group: readonly SeedPoint[], isSelfBuilt: boolean): void => {
    const clusters = clusterSeedGroup(group, readBlock);
    for (const cluster of clusters) {
      if (cluster.length < 3) continue;

      // 排除仅由栅栏/干草堆组成的小围栏或草垛，避免误报为房屋
      const hasStructuralSeed = cluster.some(
        (s) => !s.name.endsWith('_fence') && !s.name.endsWith('_fence_gate') && s.name !== 'hay_block',
      );
      if (!hasStructuralSeed) continue;
      const hasPrimarySeed = cluster.some((s) => !isCobblestoneStructureSeedName(s.name));

      let minX = Number.POSITIVE_INFINITY;
      let minY = Number.POSITIVE_INFINITY;
      let minZ = Number.POSITIVE_INFINITY;
      let maxX = Number.NEGATIVE_INFINITY;
      let maxY = Number.NEGATIVE_INFINITY;
      let maxZ = Number.NEGATIVE_INFINITY;
      let nearestSeed = cluster[0]!;
      let roofTopSeed = cluster[0]!;
      let hasDoor = false;
      let hasWindow = false;
      let hasBed = false;
      let hasRoofStairsOrSlab = false;
      const doorSeeds: SeedPoint[] = [];

      for (const s of cluster) {
        if (s.x < minX) minX = s.x;
        if (s.y < minY) minY = s.y;
        if (s.z < minZ) minZ = s.z;
        if (s.x > maxX) maxX = s.x;
        if (s.y > maxY) maxY = s.y;
        if (s.z > maxZ) maxZ = s.z;
        if (s.distance < nearestSeed.distance) nearestSeed = s;
        if (s.y > roofTopSeed.y || (s.y === roofTopSeed.y && s.distance < roofTopSeed.distance)) {
          roofTopSeed = s;
        }
        if (isDoorBlockName(s.name)) {
          hasDoor = true;
          doorSeeds.push(s);
        }
        if (isBuildingWindowBlockName(s.name)) hasWindow = true;
        if (isBedBlockName(s.name)) hasBed = true;
        if (s.name.endsWith('_stairs') || s.name.endsWith('_slab')) hasRoofStairsOrSlab = true;
      }

      const width = maxX - minX + 1;
      const depth = maxZ - minZ + 1;
      const height = maxY - minY + 1;
      const isNear = nearestSeed.distance <= NEAR_BUILDING_DISTANCE;

      if (!hasPrimarySeed) {
        if (cluster.length < 12 || width < 3 || depth < 3 || height < 2) continue;
      } else if (isNear) {
        const sizeOk = width >= 2 && depth >= 2 && height >= 2;
        const countOk = cluster.length >= 6 || ((hasDoor || hasWindow || hasBed) && cluster.length >= 4);
        if (!sizeOk || !countOk) continue;
      } else {
        const hasHouseFeature = hasDoor || hasWindow || hasBed || hasRoofStairsOrSlab;
        const farExtentOk = hasHouseFeature
          ? Math.max(width, depth) >= 3 || height >= 2
          : width >= 2 && depth >= 2 && cluster.length >= 6;
        if (!farExtentOk) continue;
      }

      const standingOnThis =
        footBelowIsBuildingMat &&
        isSelfBuilt === footBelowIsSelfBuilt &&
        footX >= minX - 1 &&
        footX <= maxX + 1 &&
        footZ >= minZ - 1 &&
        footZ <= maxZ + 1 &&
        footBelowY >= minY &&
        footBelowY <= maxY + 1;

      const probeTargets: Array<{ readonly x: number; readonly y: number; readonly z: number }> = [
        { x: roofTopSeed.x, y: roofTopSeed.y + 0.5, z: roofTopSeed.z },
        { x: roofTopSeed.x, y: roofTopSeed.y + 0.9, z: roofTopSeed.z },
        { x: nearestSeed.x, y: nearestSeed.y + 0.5, z: nearestSeed.z },
      ];
      // 远区步长 2 采样可能停在房屋背离观测者一侧的偶/奇边界内侧 1 格，补充面向观测者的真实外表面体素
      const appendFacingSurfaceTargets = (base: SeedPoint): void => {
        const towardX = origin.x > base.x + 0.5 ? 1 : origin.x < base.x + 0.5 ? -1 : 0;
        const towardZ = origin.z > base.z + 0.5 ? 1 : origin.z < base.z + 0.5 ? -1 : 0;
        const offsets: Array<readonly [number, number]> = [];
        if (towardX !== 0) offsets.push([towardX, 0]);
        if (towardZ !== 0) offsets.push([0, towardZ]);
        if (towardX !== 0 && towardZ !== 0) offsets.push([towardX, towardZ]);
        for (const [fx, fz] of offsets) {
          const sx = base.x + fx;
          const sz = base.z + fz;
          const blk = readBlock(sx, base.y, sz);
          if (isBuildingMaterialBlock(blk)) {
            probeTargets.push({ x: sx, y: base.y + 0.5, z: sz });
            probeTargets.push({ x: sx, y: base.y + 0.9, z: sz });
          }
        }
      };
      appendFacingSurfaceTargets(roofTopSeed);
      if (nearestSeed.x !== roofTopSeed.x || nearestSeed.y !== roofTopSeed.y || nearestSeed.z !== roofTopSeed.z) {
        appendFacingSurfaceTargets(nearestSeed);
      }
      if (doorSeeds[0] !== undefined) {
        probeTargets.push({ x: doorSeeds[0].x, y: doorSeeds[0].y + 0.5, z: doorSeeds[0].z });
      }
      const ridgeMax = cluster.find(
        (s) => s.y >= maxY - 1 && (s.x === maxX || s.z === maxZ) && s !== roofTopSeed,
      );
      if (ridgeMax !== undefined) {
        probeTargets.push({ x: ridgeMax.x, y: ridgeMax.y + 0.5, z: ridgeMax.z });
      }

      let isVisible = standingOnThis;
      if (!isVisible) {
        for (const pt of probeTargets) {
          if (hasBuildingRayLos(readBlock, eyeX, eyeY, eyeZ, pt.x, pt.y, pt.z)) {
            isVisible = true;
            break;
          }
        }
      }
      if (!isVisible) continue;

      let visibleDoorPos: BlockPos | null = null;
      const sortedDoors = [...doorSeeds].sort((a, b) => a.distance - b.distance);
      for (const ds of sortedDoors) {
        if (
          hasBuildingRayLos(readBlock, eyeX, eyeY, eyeZ, ds.x, ds.y + 0.5, ds.z, true) ||
          hasBuildingRayLos(readBlock, eyeX, eyeY, eyeZ, ds.x, ds.y + 1.4, ds.z, true)
        ) {
          visibleDoorPos = { x: ds.x, y: ds.y, z: ds.z };
          break;
        }
      }

      idxSeq += 1;
      const id = `${isSelfBuilt ? 'self' : 'ext'}-bldg-${idxSeq}`;
      if (standingOnThis && standingOnBuildingId === null) {
        standingOnBuildingId = id;
      }

      const anchorSource = visibleDoorPos ?? { x: nearestSeed.x, y: nearestSeed.y, z: nearestSeed.z };
      const adx = anchorSource.x + 0.5 - origin.x;
      const adz = anchorSource.z + 0.5 - origin.z;
      const distance = Math.max(1, Math.round(Math.hypot(adx, adz)));

      keptBuildings.push({
        id,
        isSelfBuilt,
        styleLabelCn: classifyBuildingStyle(cluster, readBlock, isNear),
        directionCn: formatCompassShortCn(adx, adz),
        bearingCn: formatCompassBearingCn(adx, adz),
        distance,
        elevationDelta: Math.round(roofTopSeed.y - Math.floor(origin.y)),
        anchorPos: anchorSource,
        roofTopPos: { x: roofTopSeed.x, y: roofTopSeed.y, z: roofTopSeed.z },
        visibleDoorPos,
        bounds: { minX, minY, minZ, maxX, maxY, maxZ },
        footprint: { width, depth, height },
        hasDoor,
        hasWindow,
        hasBed,
        hasRoofStairsOrSlab,
        seedBlockCount: cluster.length,
      });
    }
  };

  processClusters(extGroup, false);
  processClusters(selfGroup, true);

  keptBuildings.sort((a, b) => a.distance - b.distance);

  const externalBuildings = keptBuildings.filter((b) => !b.isSelfBuilt);
  const externalNearCount = externalBuildings.filter((b) => b.distance <= NEAR_BUILDING_DISTANCE).length;
  const externalFarCount = externalBuildings.filter((b) => b.distance > NEAR_BUILDING_DISTANCE).length;

  let hasVillagePathOrFarmNearby = false;
  if (externalBuildings.length > 0 && rawCollected.cluePositions.length > 0) {
    for (const cp of rawCollected.cluePositions) {
      if (
        externalBuildings.some(
          (b) => Math.hypot(cp.x - b.anchorPos.x, cp.z - b.anchorPos.z) <= 28,
        )
      ) {
        hasVillagePathOrFarmNearby = true;
        break;
      }
    }
  }

  return {
    known: true,
    radius,
    standingOnBuildingId,
    buildings: keptBuildings,
    externalNearCount,
    externalFarCount,
    hasVillagePathOrFarmNearby,
  };
}

/** 渲染 `mc-world-view` 使用的全视距可见房屋单行摘要（无可见外部房屋且未踩屋顶时返回 `null`）。 */
export function formatVisibleBuildingsViewLine(snap: VisibleBuildingsSnapshot): string | null {
  if (!snap.known) return null;

  let standingRoofPrefix = '';
  if (snap.standingOnBuildingId !== null) {
    const sb = snap.buildings.find((b) => b.id === snap.standingOnBuildingId);
    if (sb !== undefined && sb.elevationDelta <= 0 && sb.footprint.height >= 2) {
      standingRoofPrefix = sb.isSelfBuilt ? '脚下为自家房屋屋顶｜' : '脚下为外部房屋屋顶｜';
    }
  }

  const ext = snap.buildings.filter((b) => !b.isSelfBuilt);
  if (ext.length === 0) {
    return standingRoofPrefix !== '' ? `- 附近建筑：${standingRoofPrefix.slice(0, -1)}` : null;
  }

  const extNear = ext.filter((b) => b.distance <= NEAR_BUILDING_DISTANCE);
  const extFar = ext.filter((b) => b.distance > NEAR_BUILDING_DISTANCE);
  const clueSuffix = snap.hasVillagePathOrFarmNearby ? '，旁有村道/农田' : '';

  if (extNear.length === 1) {
    const b = extNear[0]!;
    const doorPart =
      b.visibleDoorPos !== null
        ? `，见门@(${b.visibleDoorPos.x},${b.visibleDoorPos.y},${b.visibleDoorPos.z})`
        : '';
    const winPart = b.hasWindow ? '，有窗' : '';
    const farTail =
      extFar.length > 0 ? `｜另有${extFar.length}栋远方露顶房屋` : '';
    return `- 附近可见房屋（1 栋）：${standingRoofPrefix}${b.bearingCn}约 ${b.distance} 格 ${b.styleLabelCn}（约 ${b.footprint.width}×${b.footprint.depth}×${b.footprint.height}${doorPart}${winPart}，位置 (${b.anchorPos.x}, ${b.anchorPos.y}, ${b.anchorPos.z})）${farTail}`;
  }

  if (extNear.length >= 2) {
    const topItems = extNear
      .slice(0, 3)
      .map((b) => {
        const doorTag =
          b.visibleDoorPos !== null
            ? `(门@${b.visibleDoorPos.x},${b.visibleDoorPos.y},${b.visibleDoorPos.z})`
            : `(约${b.footprint.width}×${b.footprint.depth}×${b.footprint.height})`;
        return `${b.directionCn}约${b.distance}格${b.styleLabelCn}${doorTag}`;
      })
      .join('、');
    const farTail =
      extFar.length > 0 ? `｜远方另有${extFar.length}栋露顶` : '';
    return `- 附近可见房屋（${extNear.length} 栋，疑似村落${clueSuffix}）：${standingRoofPrefix}${topItems}${farTail}`;
  }

  // 仅在 29–96 格远方发现可见露顶房屋：扫描全锚点找最密聚类
  let bestAnchor = extFar[0]!;
  let bestClusterCount = 0;
  for (const cand of extFar) {
    const cnt = extFar.filter(
      (b) => Math.hypot(b.anchorPos.x - cand.anchorPos.x, b.anchorPos.z - cand.anchorPos.z) <= 60,
    ).length;
    if (cnt > bestClusterCount || (cnt === bestClusterCount && cand.distance < bestAnchor.distance)) {
      bestClusterCount = cnt;
      bestAnchor = cand;
    }
  }
  const elevHint =
    bestAnchor.elevationDelta >= 3
      ? `·高+${bestAnchor.elevationDelta}格`
      : bestAnchor.elevationDelta <= -3
        ? `·低${bestAnchor.elevationDelta}格`
        : '';
  if (bestClusterCount >= 2) {
    return `- 远方可见房屋群/疑似村落（约 ${bestClusterCount} 栋露顶${clueSuffix}，${bestAnchor.bearingCn}约 ${bestAnchor.distance} 格${elevHint}，最近屋顶 (${bestAnchor.roofTopPos.x}, ${bestAnchor.roofTopPos.y}, ${bestAnchor.roofTopPos.z})）`;
  }
  const lead = extFar[0]!;
  const leadElevHint =
    lead.elevationDelta >= 3
      ? `·高+${lead.elevationDelta}格`
      : lead.elevationDelta <= -3
        ? `·低${lead.elevationDelta}格`
        : '';
  return `- 远方可见房屋（1 栋${clueSuffix}，${lead.bearingCn}约 ${lead.distance} 格${leadElevHint}，${lead.styleLabelCn}，位置 (${lead.roofTopPos.x}, ${lead.roofTopPos.y}, ${lead.roofTopPos.z})）`;
}
