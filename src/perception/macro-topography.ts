/**
 * 宏观地貌感知（Macro Topography）：
 *   - 严格双模式、严格反透视（Anti-Xray）：
 *       1. `surface` 模式（主世界露天）：仅在已加载区块中从上往下取“第一块暴露于天空的地表方块”，
 *          绝不扫描地底被实心岩石包裹的矿脉或密闭洞穴；
 *       2. `cavity` 模式（洞穴 / 室内封顶 / 下界）：从自身出发做有界 3D 连通空气 BFS（`maxNodes=320`），
 *          只回报连通可见通道、天光出口与壁面暴露资源，绝不穿墙读取隔墙矿脉；
 *   - 产出：8×45° 宽扇区语义雷达（同质方向自动合并）、Top 可达暴露地标坐标、
 *     以及可直接写入 `WorldLedger`（64×64 网格）的模糊世界区域印象。
 */

import type { BotLike } from '../connection/bot-session.js';
import type { BodyPosition } from '../primitives/types.js';
import type { BlockPos, McBotLike } from '../primitives/world.js';
import { normalizeMcBlockName } from '../runtime/supervisor.js';
import { isDoorBlockName, isFenceGateBlockName } from '../primitives/world.js';
import {
  isClimbableBlockName,
  parseBoolBlockProp,
  parseIntBlockProp,
  readRawBlockProps,
} from '../primitives/block-meta.js';
import {
  createCachedBlockReader,
  formatCompassBearingCn,
  formatCompassShortCn,
  isAirBlockName,
  isFluidBlockName,
  isLavaBlockName,
  isLeafBlockName,
  isLogBlockName,
  isWaterBlockName,
  safeReadBlockAt,
  type RawBlockSample,
} from './local-geometry.js';
import { formatBiomeReadableCn, type BodyMedium, type ProprioceptionSnapshot } from './proprioception.js';
import { REGION_GRID_SIZE, type RegionMemoryFeature } from './world-ledger.js';

export type MacroTopographyMode = 'surface' | 'cavity';
export type MacroTargetKind = 'all' | 'trees' | 'bamboo' | 'dry_land' | 'stone' | 'water' | 'markers' | 'structure';

export type TerrainCategory =
  | 'trees'
  | 'bamboo'
  | 'grassland'
  | 'shore'
  | 'stone'
  | 'hills'
  | 'desert'
  | 'snow'
  | 'water'
  | 'ocean'
  | 'markers'
  | 'structure'
  | 'lava'
  | 'cave'
  | 'void'
  | 'unloaded';

export interface MacroSectorSummary {
  readonly octant: number;
  readonly directionCn: string;
  readonly bearingCn: string;
  readonly dominantLabelCn: string;
  readonly dominantTerrain: TerrainCategory;
  readonly summaryCn: string;
  readonly sampleCount: number;
  readonly loadedCount: number;
  readonly nearestDryLand: { readonly position: BlockPos; readonly distance: number } | null;
  readonly nearestTrees: { readonly position: BlockPos; readonly distance: number } | null;
  readonly nearestBamboo?: { readonly position: BlockPos; readonly distance: number } | null;
  readonly nearestStone: { readonly position: BlockPos; readonly distance: number } | null;
  readonly isAllOcean: boolean;
}

export interface MacroLandmark {
  readonly kind: Exclude<MacroTargetKind, 'all'>;
  readonly label: string;
  readonly directionCn: string;
  readonly bearingCn: string;
  readonly distance: number;
  readonly position: BlockPos;
  readonly elevationDelta?: number;
  readonly biomeLabelCn: string | null;
  readonly isSelfBuilt?: boolean;
  readonly structureClusterCount?: number;
}

export interface MacroRegionImpression {
  readonly rx: number;
  readonly rz: number;
  readonly dominantTerrain: string;
  readonly dominantLabelCn: string;
  readonly biome: string | null;
  readonly biomeLabelCn: string | null;
  readonly features: readonly RegionMemoryFeature[];
  readonly samplePoint: BlockPos | null;
  readonly summary: string;
}

export interface MacroTopographySnapshot {
  readonly known: boolean;
  readonly mode: MacroTopographyMode;
  readonly radius: number;
  readonly biomesSeen: readonly string[];
  readonly sectors: readonly MacroSectorSummary[];
  readonly landmarks: readonly MacroLandmark[];
  readonly regionImpressions: readonly MacroRegionImpression[];
  readonly originY?: number;
  readonly surroundingMedianY?: number | null;
}

interface SurfaceColumnHit {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly distance: number;
  readonly octant: number;
  readonly category: TerrainCategory;
  readonly biome: string | null;
  readonly elevation: number;
  readonly isDryLand: boolean;
  readonly waterDepth: number;
  readonly isSelfBuilt?: boolean;
}

const SECTOR_ORDER: readonly {
  readonly octant: number;
  readonly shortCn: string;
  readonly axisHint: string;
}[] = [
  { octant: -2, shortCn: '北', axisHint: '-Z' },
  { octant: -1, shortCn: '东北', axisHint: '+X,-Z' },
  { octant: 0, shortCn: '东', axisHint: '+X' },
  { octant: 1, shortCn: '东南', axisHint: '+X,+Z' },
  { octant: 2, shortCn: '南', axisHint: '+Z' },
  { octant: 3, shortCn: '西南', axisHint: '-X,+Z' },
  { octant: 4, shortCn: '西', axisHint: '-X' },
  { octant: -3, shortCn: '西北', axisHint: '-X,-Z' },
];

const SAND_BLOCKS = new Set(['sand', 'red_sand', 'sandstone', 'red_sandstone', 'gravel', 'clay', 'mud']);
const GRASS_BLOCKS = new Set(['grass_block', 'podzol', 'mycelium', 'dirt', 'coarse_dirt', 'rooted_dirt', 'moss_block']);
const STONE_BLOCKS = new Set([
  'stone',
  'mossy_cobblestone',
  'deepslate',
  'andesite',
  'diorite',
  'granite',
  'tuff',
  'calcite',
  'terracotta',
  'netherrack',
  'basalt',
  'blackstone',
]);
const SNOW_BLOCKS = new Set(['snow', 'snow_block', 'powder_snow', 'ice', 'packed_ice', 'blue_ice', 'frosted_ice']);
const STRUCTURE_BLOCKS = new Set([
  'cobblestone',
  'cobbled_deepslate',
  'oak_planks',
  'spruce_planks',
  'birch_planks',
  'jungle_planks',
  'acacia_planks',
  'dark_oak_planks',
  'mangrove_planks',
  'cherry_planks',
  'bamboo_planks',
  'crimson_planks',
  'warped_planks',
  'pale_oak_planks',
  'cobblestone_wall',
  'stone_bricks',
  'mossy_stone_bricks',
  'deepslate_bricks',
  'mud_bricks',
  'bricks',
  'polished_andesite',
  'polished_diorite',
  'polished_granite',
  'polished_deepslate',
  'smooth_stone',
  'crafting_table',
  'furnace',
  'blast_furnace',
  'smoker',
  'chest',
  'trapped_chest',
  'barrel',
  'bell',
  'lantern',
  'soul_lantern',
  'glass',
  'glass_pane',
  'hay_block',
  'dirt_path',
  'farmland',
  'wheat',
  'carrots',
  'potatoes',
  'beetroots',
  'composter',
  'lectern',
  'loom',
  'stonecutter',
  'fletching_table',
  'cartography_table',
  'smithing_table',
  'grindstone',
  'cauldron',
  'water_cauldron',
  'brewing_stand',
  'bookshelf',
  'iron_bars',
]);
const MARKER_BLOCKS = new Set([
  'torch',
  'wall_torch',
  'soul_torch',
  'soul_wall_torch',
  'lantern',
  'soul_lantern',
  'campfire',
  'soul_campfire',
]);

function normalizeOctant(dx: number, dz: number): number {
  const oct = Math.round(Math.atan2(dz, dx) / (Math.PI / 4));
  return oct === -4 ? 4 : oct;
}

function terrainLabelCn(cat: TerrainCategory): string {
  switch (cat) {
    case 'trees':
      return '树林';
    case 'bamboo':
      return '竹林';
    case 'grassland':
      return '草原平地';
    case 'shore':
      return '沙滩河岸';
    case 'stone':
      return '裸岩地形';
    case 'hills':
      return '丘陵山地';
    case 'desert':
      return '沙地荒漠';
    case 'snow':
      return '雪原冰地';
    case 'water':
      return '浅水水域';
    case 'ocean':
      return '深海海域';
    case 'markers':
      return '火把路标';
    case 'structure':
      return '人工建筑';
    case 'lava':
      return '岩浆区';
    case 'cave':
      return '地下空腔';
    case 'void':
      return '虚空/深谷';
    case 'unloaded':
      return '未加载区块';
  }
}

function isModernStructureName(blockName: string): boolean {
  if (blockName === 'moss_carpet' || blockName === 'pale_moss_carpet') {
    return false;
  }
  return (
    STRUCTURE_BLOCKS.has(blockName) ||
    blockName.endsWith('_planks') ||
    blockName.endsWith('_bricks') ||
    blockName.endsWith('_concrete') ||
    blockName.endsWith('_glazed_terracotta') ||
    blockName.endsWith('_stained_glass') ||
    blockName.endsWith('_glass_pane') ||
    blockName.endsWith('_stairs') ||
    blockName.endsWith('_slab') ||
    blockName.endsWith('_fence') ||
    blockName.endsWith('_bed') ||
    blockName.endsWith('_door') ||
    (blockName.startsWith('stripped_') && blockName.endsWith('_log')) ||
    blockName.endsWith('_carpet')
  );
}

function classifyExposedSurfaceBlock(
  blockName: string,
  biome: string | null,
  y: number,
  originY: number,
  waterDepth: number,
  hasLogUnderLeaves: boolean,
): { readonly category: TerrainCategory; readonly isDryLand: boolean } {
  if (isWaterBlockName(blockName)) {
    return { category: waterDepth >= 3 ? 'ocean' : 'water', isDryLand: false };
  }
  if (isLavaBlockName(blockName)) {
    return { category: 'lava', isDryLand: false };
  }
  if (MARKER_BLOCKS.has(blockName) || blockName.endsWith('_sign')) {
    return { category: 'markers', isDryLand: true };
  }
  if (isModernStructureName(blockName)) {
    return { category: 'structure', isDryLand: true };
  }
  if (blockName === 'bamboo' || blockName === 'bamboo_sapling') {
    return { category: 'bamboo', isDryLand: true };
  }
  if (isLogBlockName(blockName) || isLeafBlockName(blockName)) {
    return { category: 'trees', isDryLand: true };
  }
  if (SNOW_BLOCKS.has(blockName)) {
    const isIceWater = blockName.endsWith('ice') && waterDepth >= 2;
    return { category: isIceWater ? 'ocean' : 'snow', isDryLand: !isIceWater };
  }
  if (STONE_BLOCKS.has(blockName)) {
    return { category: y - originY >= 8 ? 'hills' : 'stone', isDryLand: true };
  }
  if (SAND_BLOCKS.has(blockName)) {
    if (biome !== null && biome.includes('desert')) {
      return { category: 'desert', isDryLand: true };
    }
    return { category: 'shore', isDryLand: true };
  }
  if (GRASS_BLOCKS.has(blockName) || blockName.endsWith('_grass') || blockName === 'fern') {
    return { category: y - originY >= 10 ? 'hills' : 'grassland', isDryLand: true };
  }
  return { category: 'grassland', isDryLand: true };
}

export function determineMacroMode(
  bot: BotLike | McBotLike,
  origin: BodyPosition,
  dimension: string | null,
  prop?: ProprioceptionSnapshot | null,
  enclosedSheltered?: boolean | null,
): MacroTopographyMode {
  if (enclosedSheltered === true) {
    return 'cavity';
  }
  if (dimension === 'the_nether' || dimension === 'nether') {
    return 'cavity';
  }
  if (dimension === 'the_end' || dimension === 'end') {
    return 'surface';
  }
  const cx = Math.floor(origin.x);
  const cy = Math.floor(origin.y);
  const cz = Math.floor(origin.z);
  const head = safeReadBlockAt(bot, { x: cx, y: cy + 1, z: cz }, { includeBiome: false });
  const hasZeroSky = head?.skyLight === 0;
  const hasReducedSky = head?.skyLight !== null && head?.skyLight !== undefined && head.skyLight <= 8;
  let solidOverheadCount = 0;
  for (let dy = 2; dy <= 64; dy += dy < 32 ? 1 : 2) {
    const blk = safeReadBlockAt(bot, { x: cx, y: cy + dy, z: cz }, { includeBiome: false });
    if (
      blk !== null &&
      !isAirBlockName(blk.name) &&
      !isFluidBlockName(blk.name) &&
      !blk.name.endsWith('_leaves') &&
      blk.name !== 'azalea' &&
      blk.name !== 'flowering_azalea' &&
      blk.name !== 'lantern' &&
      blk.name !== 'soul_lantern' &&
      blk.name !== 'chain'
    ) {
      solidOverheadCount += 1;
      if ((hasZeroSky || hasReducedSky) && solidOverheadCount >= 1) {
        return 'cavity';
      }
      if (solidOverheadCount >= 4 && prop?.light.skyLight !== 15) {
        return 'cavity';
      }
    }
  }
  if ((hasZeroSky || hasReducedSky) && solidOverheadCount >= 1) {
    return 'cavity';
  }
  if (solidOverheadCount >= 4 && prop?.light.skyLight !== 15) {
    return 'cavity';
  }
  return 'surface';
}

function checkColumnPossiblyLoaded(bot: BotLike | McBotLike, x: number, z: number): boolean | null {
  const world = (bot as BotLike).world;
  if (world === null || world === undefined || typeof world !== 'object') return null;
  const getCol = Reflect.get(world, 'getColumn') ?? Reflect.get(world, 'getColumnAt');
  if (typeof getCol !== 'function') return null;
  try {
    const cx = Math.floor(x) >> 4;
    const cz = Math.floor(z) >> 4;
    const col = (getCol as (a: number, b: number) => unknown).call(world, cx, cz);
    return col !== null && col !== undefined;
  } catch {
    return null;
  }
}

function probeTopExposedColumn(
  bot: BotLike | McBotLike,
  sx: number,
  sz: number,
  origin: BodyPosition,
  chunkLoadCache: Map<string, boolean | null>,
  isSelfPlacedBlock?: (pos: BlockPos, blockName: string) => boolean,
  isEndDim = false,
): SurfaceColumnHit {
  const cx = Math.floor(sx) >> 4;
  const cz = Math.floor(sz) >> 4;
  const chunkKey = `${cx},${cz}`;
  let chunkLoaded = chunkLoadCache.get(chunkKey);
  if (chunkLoaded === undefined) {
    chunkLoaded = checkColumnPossiblyLoaded(bot, sx, sz);
    chunkLoadCache.set(chunkKey, chunkLoaded);
  }
  const dx = sx + 0.5 - origin.x;
  const dz = sz + 0.5 - origin.z;
  const distance = Math.round(Math.hypot(dx, dz));
  const octant = normalizeOctant(dx, dz);

  if (chunkLoaded === false) {
    return {
      x: sx,
      y: Math.floor(origin.y),
      z: sz,
      distance,
      octant,
      category: 'unloaded',
      biome: null,
      elevation: Math.floor(origin.y),
      isDryLand: false,
      waterDepth: 0,
    };
  }

  const originY = Math.floor(origin.y);
  const yTop = Math.min(319, originY + 48);
  const yMin = isEndDim ? Math.max(0, originY - 32) : -64;
  let sawAirOrLoaded = false;

  const findColumnHitY = (): { readonly y: number; readonly sample: RawBlockSample } | null => {
    for (let y = yTop; y >= yMin; y -= 1) {
      const sample = safeReadBlockAt(bot, { x: sx, y, z: sz }, { includeBiome: false });
      if (sample === null) continue;
      sawAirOrLoaded = true;
      if (!isAirBlockName(sample.name)) {
        return { y, sample };
      }
    }
    return null;
  };

  const firstSolid = findColumnHitY();
  if (firstSolid !== null) {
    const y = firstSolid.y;
    const sample = firstSolid.sample;

    // 非空气暴露顶面：绝不穿透不透明实心地层，仅在树冠或水面内微探深度
    let hitY = y;
    let hitSample: RawBlockSample = sample;
    let hasLogUnderLeaves = false;
    let waterDepth = 0;

    if (isLeafBlockName(hitSample.name)) {
      for (let d = 1; d <= 5 && y - d >= yMin; d += 1) {
        const below = safeReadBlockAt(bot, { x: sx, y: y - d, z: sz }, { includeBiome: false });
        if (below === null) break;
        if (isLogBlockName(below.name)) {
          hasLogUnderLeaves = true;
          hitY = y - d;
          hitSample = below;
          break;
        }
        if (!isLeafBlockName(below.name) && !isAirBlockName(below.name)) {
          break;
        }
      }
    } else if (isWaterBlockName(hitSample.name)) {
      waterDepth = 1;
      for (let d = 1; d <= 5 && y - d >= yMin; d += 1) {
        const below = safeReadBlockAt(bot, { x: sx, y: y - d, z: sz }, { includeBiome: false });
        if (below !== null && isWaterBlockName(below.name)) {
          waterDepth += 1;
        } else {
          break;
        }
      }
    } else if (hitSample.name === 'ice' || hitSample.name === 'frosted_ice') {
      waterDepth = 0;
      for (let d = 1; d <= 5 && y - d >= yMin; d += 1) {
        const below = safeReadBlockAt(bot, { x: sx, y: y - d, z: sz }, { includeBiome: false });
        if (below !== null && isWaterBlockName(below.name)) {
          waterDepth += 1;
        } else {
          break;
        }
      }
    }

    const hitBiomeSample = safeReadBlockAt(bot, { x: sx, y: hitY, z: sz }, { includeBiome: true });
    const hitBiomeName = hitBiomeSample?.biomeName ?? hitSample.biomeName;

    const classified = classifyExposedSurfaceBlock(
      hitSample.name,
      hitBiomeName,
      hitY,
      originY,
      waterDepth,
      hasLogUnderLeaves,
    );

    const CROPS_ON_SELF_FARMLAND: ReadonlySet<string> = new Set([
      'wheat',
      'carrots',
      'potatoes',
      'beetroots',
    ]);

    const isSelfBuilt =
      classified.category === 'structure' &&
      isSelfPlacedBlock !== undefined &&
      (isSelfPlacedBlock({ x: sx, y: hitY, z: sz }, hitSample.name) ||
        (CROPS_ON_SELF_FARMLAND.has(hitSample.name) &&
          isSelfPlacedBlock({ x: sx, y: hitY - 1, z: sz }, 'farmland')));

    return {
      x: sx,
      y: hitY,
      z: sz,
      distance,
      octant,
      category: classified.category,
      biome: hitBiomeName,
      elevation: hitY,
      isDryLand: classified.isDryLand,
      waterDepth,
      ...(isSelfBuilt ? { isSelfBuilt: true } : {}),
    };
  }

  return {
    x: sx,
    y: sawAirOrLoaded ? yMin : originY,
    z: sz,
    distance,
    octant,
    category: sawAirOrLoaded ? 'void' : 'unloaded',
    biome: null,
    elevation: sawAirOrLoaded ? yMin : originY,
    isDryLand: false,
    waterDepth: 0,
  };
}

function generateSampleRingOffsets(radius: number): readonly { readonly dx: number; readonly dz: number }[] {
  const seen = new Set<string>();
  const coords: Array<{ readonly dx: number; readonly dz: number }> = [];
  const pushRing = (r: number, count: number): void => {
    for (let i = 0; i < count; i += 1) {
      const ang = (i * 2 * Math.PI) / count;
      const dx = Math.round(Math.cos(ang) * r);
      const dz = Math.round(Math.sin(ang) * r);
      if (dx === 0 && dz === 0) continue;
      const k = `${dx},${dz}`;
      if (!seen.has(k)) {
        seen.add(k);
        coords.push({ dx, dz });
      }
    }
  };

  for (let r = 4; r <= Math.min(20, radius); r += 4) {
    pushRing(r, 16);
  }
  for (let r = 24; r <= Math.min(54, radius); r += 5) {
    pushRing(r, 24);
  }
  for (let r = 60; r <= radius; r += 6) {
    pushRing(r, 24);
  }
  if (radius > 24) {
    pushRing(radius, 24);
  }
  return coords;
}

function buildSectorsFromHits(
  hits: readonly SurfaceColumnHit[],
  radius: number,
  mode: MacroTopographyMode,
): readonly MacroSectorSummary[] {
  const byOctant = new Map<number, SurfaceColumnHit[]>();
  for (const s of SECTOR_ORDER) byOctant.set(s.octant, []);
  for (const h of hits) {
    const arr = byOctant.get(h.octant);
    if (arr !== undefined) arr.push(h);
  }

  return SECTOR_ORDER.map((meta) => {
    const items = (byOctant.get(meta.octant) ?? []).sort((a, b) => a.distance - b.distance);
    const loaded = items.filter((i) => i.category !== 'unloaded');
    if (loaded.length === 0) {
      return {
        octant: meta.octant,
        directionCn: meta.shortCn,
        bearingCn: `${meta.shortCn}(${meta.axisHint})`,
        dominantLabelCn: mode === 'cavity' ? '封闭岩壁' : '未加载区域',
        dominantTerrain: mode === 'cavity' ? 'stone' : 'unloaded',
        summaryCn: mode === 'cavity' ? '当前封闭无路' : '尚未加载',
        sampleCount: items.length,
        loadedCount: 0,
        nearestDryLand: null,
        nearestTrees: null,
        nearestStone: null,
        isAllOcean: false,
      };
    }

    const firstLoaded = loaded[0];
    if (firstLoaded === undefined) {
      return {
        octant: meta.octant,
        directionCn: meta.shortCn,
        bearingCn: `${meta.shortCn}(${meta.axisHint})`,
        dominantLabelCn: mode === 'cavity' ? '封闭岩壁' : '未加载区域',
        dominantTerrain: mode === 'cavity' ? 'stone' : 'unloaded',
        summaryCn: mode === 'cavity' ? '当前封闭无路' : '尚未加载',
        sampleCount: items.length,
        loadedCount: 0,
        nearestDryLand: null,
        nearestTrees: null,
        nearestStone: null,
        isAllOcean: false,
      };
    }

    const counts = new Map<TerrainCategory, number>();
    let dryHit: SurfaceColumnHit | null = null;
    let treeHit: SurfaceColumnHit | null = null;
    let bambooHit: SurfaceColumnHit | null = null;
    let stoneHit: SurfaceColumnHit | null = null;
    for (const h of loaded) {
      const effectiveCat: TerrainCategory =
        h.category === 'structure' && h.isSelfBuilt === true ? 'grassland' : h.category;
      counts.set(effectiveCat, (counts.get(effectiveCat) ?? 0) + 1);
      if (dryHit === null && h.isDryLand) dryHit = h;
      if (treeHit === null && h.category === 'trees') treeHit = h;
      if (bambooHit === null && h.category === 'bamboo') bambooHit = h;
      if (stoneHit === null && (h.category === 'stone' || h.category === 'hills')) stoneHit = h;
    }

    let dominantTerrain: TerrainCategory = firstLoaded.category;
    let dominantCount = -1;
    for (const [cat, cnt] of counts.entries()) {
      if (cnt > dominantCount) {
        dominantCount = cnt;
        dominantTerrain = cat;
      }
    }

    const waterCount = (counts.get('water') ?? 0) + (counts.get('ocean') ?? 0);
    const isAllOcean = mode === 'surface' && waterCount === loaded.length && loaded.length >= 2;
    const dominantLabelCn = terrainLabelCn(dominantTerrain);

    let summaryCn: string;
    if (mode === 'cavity') {
      const maxD = loaded[loaded.length - 1]?.distance ?? 0;
      const extras: string[] = [];
      if (counts.has('grassland')) extras.push('见天光出口');
      if (counts.has('markers')) extras.push('见火把');
      if (counts.has('structure')) extras.push('见箱子/设施');
      if (counts.has('stone')) extras.push('见裸岩');
      if (counts.has('water')) extras.push('有水源');
      if (counts.has('lava')) extras.push('有岩浆');
      summaryCn = `通道可延伸约 ${maxD} 格${extras.length > 0 ? `（${extras.join('、')}）` : ''}`;
    } else if (isAllOcean) {
      summaryCn = `${firstLoaded.distance}格起全为水域（${radius}格内无陆地）`;
    } else {
      const near = loaded.find((h) => h.distance <= 20) ?? firstLoaded;
      const far = [...loaded].reverse().find((h) => h.distance >= 28) ?? loaded[loaded.length - 1];
      const parts: string[] = [];
      if (near.category !== dominantTerrain) {
        parts.push(`近处${terrainLabelCn(near.category)}`);
      }
      parts.push(`主地貌${dominantLabelCn}`);
      if (dryHit !== null && !near.isDryLand) {
        parts.push(`${dryHit.distance}格处见干地(${dryHit.x},${dryHit.y + 1},${dryHit.z})`);
      }
      if (bambooHit !== null && dominantTerrain !== 'bamboo') {
        parts.push(`${bambooHit.distance}格处见竹林`);
      }
      if (treeHit !== null && dominantTerrain !== 'trees') {
        parts.push(`${treeHit.distance}格处见树林`);
      } else if (
        !(dryHit !== null && !near.isDryLand) &&
        far !== undefined &&
        far.category !== near.category &&
        far.category !== dominantTerrain
      ) {
        parts.push(`远处转${terrainLabelCn(far.category)}`);
      }
      summaryCn = parts.join(' → ');
    }

    return {
      octant: meta.octant,
      directionCn: meta.shortCn,
      bearingCn: `${meta.shortCn}(${meta.axisHint})`,
      dominantLabelCn,
      dominantTerrain,
      summaryCn,
      sampleCount: items.length,
      loadedCount: loaded.length,
      nearestDryLand: dryHit ? { position: { x: dryHit.x, y: dryHit.y + 1, z: dryHit.z }, distance: dryHit.distance } : null,
      nearestTrees: treeHit ? { position: { x: treeHit.x, y: treeHit.y + 1, z: treeHit.z }, distance: treeHit.distance } : null,
      ...(bambooHit ? { nearestBamboo: { position: { x: bambooHit.x, y: bambooHit.y + 1, z: bambooHit.z }, distance: bambooHit.distance } } : {}),
      nearestStone: stoneHit ? { position: { x: stoneHit.x, y: stoneHit.y + 1, z: stoneHit.z }, distance: stoneHit.distance } : null,
      isAllOcean,
    };
  });
}

function extractMacroLandmarks(
  hits: readonly SurfaceColumnHit[],
  inWaterNow: boolean,
  targetKind: MacroTargetKind,
  mode: MacroTopographyMode = 'surface',
): readonly MacroLandmark[] {
  const loaded = hits.filter((h) => h.category !== 'unloaded').sort((a, b) => a.distance - b.distance);
  const picks: MacroLandmark[] = [];
  const tryPick = (
    kind: Exclude<MacroTargetKind, 'all'>,
    label: string,
    pred: (h: SurfaceColumnHit) => boolean,
    yOffset = 1,
  ): void => {
    if (targetKind !== 'all' && targetKind !== kind) return;
    const hit = loaded.find(pred);
    if (hit === undefined) return;
    picks.push({
      kind,
      label,
      directionCn: formatCompassShortCn(hit.x - 0, 0),
      bearingCn: '',
      distance: hit.distance,
      position: { x: hit.x, y: hit.y + yOffset, z: hit.z },
      biomeLabelCn: formatBiomeReadableCn(hit.biome),
    });
  };

  if (inWaterNow || targetKind === 'dry_land') {
    tryPick('dry_land', '最近干岸/陆地', (h) => h.isDryLand && h.category !== 'ocean' && h.category !== 'water', 1);
  }
  tryPick('bamboo', '竹林/竹子', (h) => h.category === 'bamboo', 0);
  tryPick('trees', '树林/树木', (h) => h.category === 'trees', 0);
  if (targetKind === 'all' || targetKind === 'structure') {
    const extStructHits = loaded.filter((h) => h.category === 'structure' && h.isSelfBuilt !== true);
    const chosenExt = extStructHits[0];
    if (chosenExt !== undefined) {
      const clusterCount = extStructHits.filter(
        (o) => Math.hypot(o.x - chosenExt.x, o.z - chosenExt.z) <= 32,
      ).length;
      picks.push({
        kind: 'structure',
        label: clusterCount >= 3 ? '人工建筑群/疑似村落' : '人工建筑/设施',
        directionCn: formatCompassShortCn(chosenExt.x, 0),
        bearingCn: '',
        distance: chosenExt.distance,
        position: { x: chosenExt.x, y: chosenExt.y, z: chosenExt.z },
        biomeLabelCn: formatBiomeReadableCn(chosenExt.biome),
        isSelfBuilt: false,
        structureClusterCount: clusterCount,
      });
    } else if (targetKind === 'structure') {
      const selfHits = loaded.filter((h) => h.category === 'structure' && h.isSelfBuilt === true);
      const chosenSelf = selfHits[0];
      if (chosenSelf !== undefined) {
        const clusterCount = selfHits.filter(
          (o) => Math.hypot(o.x - chosenSelf.x, o.z - chosenSelf.z) <= 32,
        ).length;
        picks.push({
          kind: 'structure',
          label: '自建建筑',
          directionCn: formatCompassShortCn(chosenSelf.x, 0),
          bearingCn: '',
          distance: chosenSelf.distance,
          position: { x: chosenSelf.x, y: chosenSelf.y, z: chosenSelf.z },
          biomeLabelCn: formatBiomeReadableCn(chosenSelf.biome),
          isSelfBuilt: true,
          structureClusterCount: clusterCount,
        });
      }
    }
  }
  tryPick('markers', '人工火把/路标', (h) => h.category === 'markers', 0);
  tryPick('stone', '裸露岩石/山地', (h) => h.category === 'stone' || h.category === 'hills', 1);
  if (!inWaterNow) {
    tryPick(
      'dry_land',
      mode === 'cavity' ? '天光出口' : '平坦草地/平地',
      (h) => h.category === 'grassland' || h.category === 'shore',
      1,
    );
    tryPick('water', '水域', (h) => h.category === 'water' || h.category === 'ocean', 1);
  }

  return picks;
}

function finalizeLandmarksWithBearing(
  raw: readonly MacroLandmark[],
  origin: BodyPosition,
): readonly MacroLandmark[] {
  const originY = Math.floor(origin.y);
  return raw.map((item) => {
    const dx = item.position.x + 0.5 - origin.x;
    const dz = item.position.z + 0.5 - origin.z;
    return {
      ...item,
      directionCn: formatCompassShortCn(dx, dz),
      bearingCn: formatCompassBearingCn(dx, dz),
      elevationDelta: Math.round(item.position.y - originY),
    };
  });
}

function mapCategoryToRegionFeature(cat: TerrainCategory): RegionMemoryFeature | null {
  switch (cat) {
    case 'trees':
    case 'bamboo':
      return 'trees';
    case 'grassland':
      return 'dry_land';
    case 'shore':
      return 'shore';
    case 'stone':
      return 'stone';
    case 'hills':
      return 'hills';
    case 'desert':
      return 'desert';
    case 'snow':
      return 'snow';
    case 'water':
      return 'water';
    case 'ocean':
      return 'ocean';
    case 'markers':
      return 'markers';
    case 'structure':
      return 'structure';
    case 'cave':
      return 'cave';
    default:
      return null;
  }
}

function buildRegionImpressions(
  hits: readonly SurfaceColumnHit[],
  mode: MacroTopographyMode,
  isEndDim = false,
): readonly MacroRegionImpression[] {
  const buckets = new Map<string, SurfaceColumnHit[]>();
  for (const h of hits) {
    if (h.category === 'unloaded' || (!isEndDim && h.category === 'void')) continue;
    const rx = Math.floor(h.x / REGION_GRID_SIZE);
    const rz = Math.floor(h.z / REGION_GRID_SIZE);
    const key = `${rx},${rz}`;
    let list = buckets.get(key);
    if (list === undefined) {
      list = [];
      buckets.set(key, list);
    }
    list.push(h);
  }

  const impressions: MacroRegionImpression[] = [];
  for (const [key, list] of buckets.entries()) {
    if (list.length < 3) continue;
    const [rxStr, rzStr] = key.split(',');
    const rx = Number(rxStr);
    const rz = Number(rzStr);
    const catCounts = new Map<TerrainCategory, number>();
    const biomeCounts = new Map<string, number>();
    let bestAnchor: SurfaceColumnHit | null = null;
    let externalStructureCount = 0;
    for (const h of list) {
      const effectiveCat: TerrainCategory =
        h.category === 'structure' && h.isSelfBuilt === true ? 'grassland' : h.category;
      catCounts.set(effectiveCat, (catCounts.get(effectiveCat) ?? 0) + 1);
      if (h.category === 'structure' && h.isSelfBuilt !== true) {
        externalStructureCount += 1;
      }
      if (h.biome) biomeCounts.set(h.biome, (biomeCounts.get(h.biome) ?? 0) + 1);
      const isExtStruct = h.category === 'structure' && h.isSelfBuilt !== true;
      const anchorIsExtStruct =
        bestAnchor !== null && bestAnchor.category === 'structure' && bestAnchor.isSelfBuilt !== true;
      if (
        bestAnchor === null ||
        (isExtStruct && !anchorIsExtStruct) ||
        (!anchorIsExtStruct && h.category === 'trees' && bestAnchor.category !== 'trees') ||
        (!anchorIsExtStruct && h.isDryLand && !bestAnchor.isDryLand)
      ) {
        bestAnchor = h;
      }
    }

    const sortedCats = [...catCounts.entries()].sort((a, b) => b[1] - a[1]);
    const dominantTerrain = sortedCats[0]?.[0] ?? 'grassland';
    const sortedBiomes = [...biomeCounts.entries()].sort((a, b) => b[1] - a[1]);
    const topBiome = sortedBiomes[0]?.[0] ?? null;
    const features: RegionMemoryFeature[] = [];
    for (const [cat] of sortedCats) {
      const f = mapCategoryToRegionFeature(cat);
      if (f !== null && !features.includes(f)) {
        features.push(f);
        if (features.length >= 4) break;
      }
    }
    if (externalStructureCount >= 2 && !features.includes('structure')) {
      if (features.length >= 4) features.pop();
      features.push('structure');
    }
    if (list.some((h) => h.isDryLand) && !features.includes('dry_land')) {
      features.push('dry_land');
    }
    if (mode === 'cavity' && !features.includes('cave')) {
      features.unshift('cave');
    }

    const secondaryLabels = sortedCats
      .slice(1, 3)
      .filter(
        ([c, cnt]) =>
          cnt >= 2 &&
          !((dominantTerrain === 'ocean' && c === 'water') || (dominantTerrain === 'water' && c === 'ocean')),
      )
      .map(([c]) =>
        c === 'structure' && externalStructureCount >= 3 ? '建筑群/疑似村落' : terrainLabelCn(c),
      );
    if (externalStructureCount >= 2 && dominantTerrain !== 'structure') {
      const structLabel = externalStructureCount >= 3 ? '建筑群/疑似村落' : '人工建筑';
      if (!secondaryLabels.includes(structLabel) && !secondaryLabels.includes('人工建筑')) {
        if (secondaryLabels.length >= 2) secondaryLabels.pop();
        secondaryLabels.unshift(structLabel);
      }
    }
    const dominantLabelCn = terrainLabelCn(dominantTerrain);
    const biomeLabelCn = formatBiomeReadableCn(topBiome);
    const summary =
      secondaryLabels.length > 0
        ? `${dominantLabelCn}为主(含${secondaryLabels.join('、')})`
        : `${dominantLabelCn}区域`;

    impressions.push({
      rx,
      rz,
      dominantTerrain,
      dominantLabelCn,
      biome: topBiome,
      biomeLabelCn,
      features: features.slice(0, 4),
      samplePoint: bestAnchor ? { x: bestAnchor.x, y: bestAnchor.y + 1, z: bestAnchor.z } : null,
      summary,
    });
  }

  return impressions.slice(0, 9);
}

function isCavityPassableSample(sample: RawBlockSample | null): sample is RawBlockSample {
  if (sample === null) return false;
  const n = sample.name;
  if (
    isAirBlockName(n) ||
    isWaterBlockName(n) ||
    MARKER_BLOCKS.has(n) ||
    isClimbableBlockName(n) ||
    n.endsWith('_carpet') ||
    n === 'rail' ||
    n.endsWith('_rail') ||
    n === 'glow_lichen'
  ) {
    return true;
  }
  if (n === 'snow') {
    const props = readRawBlockProps(sample.raw);
    const layers = props ? parseIntBlockProp(props['layers']) : null;
    return layers === null || layers < 4;
  }
  if (isDoorBlockName(n) || isFenceGateBlockName(n)) {
    const props = readRawBlockProps(sample.raw);
    const openProp = props ? parseBoolBlockProp(props['open']) : null;
    // Closed doors/gates block cavity traversal unless mock omits open state
    return openProp !== false;
  }
  return false;
}

function isCavitySolidFloor(sample: RawBlockSample | null): boolean {
  if (sample === null) return false;
  if (isAirBlockName(sample.name) || isFluidBlockName(sample.name)) return false;
  if (sample.boundingBox === 'empty') return false;
  return true;
}

function sampleCavityMacro(
  bot: BotLike | McBotLike,
  origin: BodyPosition,
  radius: number,
  inWaterNow: boolean,
  targetKind: MacroTargetKind,
  isSelfPlacedBlock?: (pos: BlockPos, blockName: string) => boolean,
): MacroTopographySnapshot {
  const maxR = Math.min(28, Math.max(12, Math.floor(radius)));
  const ox = Math.floor(origin.x);
  const oy = Math.floor(origin.y);
  const oz = Math.floor(origin.z);
  const readCached = createCachedBlockReader(bot, { includeBiome: true });
  const visited = new Set<string>([`${ox},${oy},${oz}`]);
  const queue: BlockPos[] = [{ x: ox, y: oy, z: oz }];
  const hits: SurfaceColumnHit[] = [];
  const biomesSeen = new Set<string>();
  const cardinals: readonly (readonly [number, number])[] = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ];

  const CAVITY_NOTABLE_EXACT: ReadonlySet<string> = new Set([
    'ancient_debris',
    'spawner',
    'chest',
    'trapped_chest',
    'barrel',
    'obsidian',
    'crying_obsidian',
    'amethyst_cluster',
  ]);
  const recordExposedWallIfNotable = (wx: number, wy: number, wz: number, sample: RawBlockSample): void => {
    const d = Math.round(Math.hypot(wx + 0.5 - origin.x, wz + 0.5 - origin.z));
    if (
      d >= 2 &&
      (sample.name.endsWith('_ore') ||
        CAVITY_NOTABLE_EXACT.has(sample.name) ||
        isLavaBlockName(sample.name) ||
        MARKER_BLOCKS.has(sample.name))
    ) {
      const cat: TerrainCategory = isLavaBlockName(sample.name)
        ? 'lava'
        : MARKER_BLOCKS.has(sample.name)
          ? 'markers'
          : sample.name === 'chest' || sample.name === 'trapped_chest' || sample.name === 'barrel'
            ? 'structure'
            : 'stone';
      const isSelfBuilt =
        cat === 'structure' &&
        isSelfPlacedBlock !== undefined &&
        isSelfPlacedBlock({ x: wx, y: wy, z: wz }, sample.name);
      hits.push({
        x: wx,
        y: wy,
        z: wz,
        distance: d,
        octant: normalizeOctant(wx + 0.5 - origin.x, wz + 0.5 - origin.z),
        category: cat,
        biome: sample.biomeName,
        elevation: wy,
        isDryLand: false,
        waterDepth: 0,
        ...(isSelfBuilt ? { isSelfBuilt: true } : {}),
      });
    }
  };

  let idx = 0;
  const MAX_BFS_NODES = 320;
  while (idx < queue.length && visited.size < MAX_BFS_NODES) {
    const cur = queue[idx];
    idx += 1;
    if (cur === undefined) continue;

    const curFeet = readCached(cur.x, cur.y, cur.z);
    const curHead = readCached(cur.x, cur.y + 1, cur.z);
    const curOver = readCached(cur.x, cur.y + 2, cur.z);
    const curInWater = curFeet !== null && isWaterBlockName(curFeet.name);

    // 垂直游泳通道（仅允许水中上下游动，严禁露天平地垂直“飞天”）
    if (curInWater) {
      for (const dy of [1, -1] as const) {
        const ny = cur.y + dy;
        if (Math.abs(ny - oy) > 8) continue;
        const key = `${cur.x},${ny},${cur.z}`;
        if (visited.has(key)) continue;
        const nFeet = readCached(cur.x, ny, cur.z);
        if (
          nFeet !== null &&
          (isWaterBlockName(nFeet.name) || (dy === 1 && isAirBlockName(nFeet.name)))
        ) {
          visited.add(key);
          queue.push({ x: cur.x, y: ny, z: cur.z });
        }
      }
    }

    for (const [dx, dz] of cardinals) {
      const nx = cur.x + dx;
      const nz = cur.z + dz;
      const horiz = Math.hypot(nx - ox, nz - oz);
      if (horiz > maxR) continue;

      // 仅记录与当前可站立/可游空腔直接相邻的暴露壁面（严格反透视，绝不穿透实心岩壁）
      for (const wallDy of [0, 1] as const) {
        const wy = cur.y + wallDy;
        const wallSample = readCached(nx, wy, nz);
        if (wallSample !== null && !isCavityPassableSample(wallSample)) {
          recordExposedWallIfNotable(nx, wy, nz, wallSample);
        }
      }

      // 受重力约束的步行/涉水一步可达扩展（stepDy ∈ {0, 1, -1}）
      for (const stepDy of [0, 1, -1] as const) {
        const ny = cur.y + stepDy;
        if (Math.abs(ny - oy) > 8) continue;
        if (stepDy === 1 && !curInWater && !isCavityPassableSample(curOver)) {
          continue;
        }
        const key = `${nx},${ny},${nz}`;
        if (visited.has(key)) continue;

        const feet = readCached(nx, ny, nz);
        if (!isCavityPassableSample(feet)) continue;

        const head = readCached(nx, ny + 1, nz);
        const below = readCached(nx, ny - 1, nz);
        const targetInWater = isWaterBlockName(feet.name);
        const walkable =
          targetInWater ||
          (isCavityPassableSample(head) &&
            (isCavitySolidFloor(below) || (below !== null && isWaterBlockName(below.name))));
        if (!walkable) continue;

        if (feet.biomeName) {
          const bLabel = formatBiomeReadableCn(feet.biomeName);
          if (bLabel) biomesSeen.add(bLabel);
        }

        visited.add(key);
        queue.push({ x: nx, y: ny, z: nz });

        const over = readCached(nx, ny + 2, nz);
        const hasSkyExit =
          (feet.skyLight !== null && feet.skyLight >= 12) ||
          (head !== null && head.skyLight !== null && head.skyLight >= 12) ||
          (over !== null && over.skyLight !== null && over.skyLight >= 12);
        const isMarker = MARKER_BLOCKS.has(feet.name);
        const d = Math.round(Math.hypot(nx + 0.5 - origin.x, nz + 0.5 - origin.z));
        if (d >= 3 || (d >= 2 && (isMarker || hasSkyExit))) {
          let category: TerrainCategory = 'cave';
          let isDryLand = true;
          if (isMarker) {
            category = 'markers';
          } else if (hasSkyExit) {
            category = 'grassland';
          } else if (targetInWater) {
            category = 'water';
            isDryLand = false;
          }
          hits.push({
            x: nx,
            y: ny - 1,
            z: nz,
            distance: d,
            octant: normalizeOctant(nx + 0.5 - origin.x, nz + 0.5 - origin.z),
            category,
            biome: feet.biomeName,
            elevation: ny,
            isDryLand,
            waterDepth: targetInWater ? 1 : 0,
          });
        }
        break;
      }
    }

    if (curOver !== null && !isCavityPassableSample(curOver)) {
      recordExposedWallIfNotable(cur.x, cur.y + 2, cur.z, curOver);
    } else if (curHead !== null && curHead.skyLight !== null && curHead.skyLight >= 12) {
      const d = Math.round(Math.hypot(cur.x + 0.5 - origin.x, cur.z + 0.5 - origin.z));
      if (d >= 2) {
        hits.push({
          x: cur.x,
          y: cur.y,
          z: cur.z,
          distance: d,
          octant: normalizeOctant(cur.x + 0.5 - origin.x, cur.z + 0.5 - origin.z),
          category: 'grassland',
          biome: curHead.biomeName,
          elevation: cur.y,
          isDryLand: true,
          waterDepth: 0,
        });
      }
    }
    const curFloor = readCached(cur.x, cur.y - 1, cur.z);
    if (curFloor !== null && !isCavityPassableSample(curFloor)) {
      recordExposedWallIfNotable(cur.x, cur.y - 1, cur.z, curFloor);
    }
  }

  const sectors = buildSectorsFromHits(hits, maxR, 'cavity');
  const rawLandmarks = extractMacroLandmarks(hits, inWaterNow, targetKind, 'cavity');
  const landmarks = finalizeLandmarksWithBearing(rawLandmarks, origin);
  const regionImpressions = buildRegionImpressions(hits, 'cavity');

  return {
    known: hits.length > 0,
    mode: 'cavity',
    radius: maxR,
    biomesSeen: [...biomesSeen].slice(0, 6),
    sectors,
    landmarks,
    regionImpressions,
  };
}

export interface MacroTopographyOptions {
  readonly radius?: number;
  readonly dimension?: string | null;
  readonly proprioception?: ProprioceptionSnapshot | null;
  readonly targetKind?: MacroTargetKind;
  readonly isSelfPlacedBlock?: ((pos: BlockPos, blockName: string) => boolean) | undefined;
  readonly enclosedSheltered?: boolean | undefined;
  readonly modeOverride?: MacroTopographyMode | undefined;
}

/**
 * 采样宏观地貌（主世界露天走暴露地表采样，地下/下界走有界空腔 BFS，均严格反透视）。
 */
export function sampleMacroTopography(
  bot: BotLike | McBotLike | null | undefined,
  origin: BodyPosition | null,
  options: MacroTopographyOptions = {},
): MacroTopographySnapshot {
  const radius = Math.min(96, Math.max(16, Math.floor(options.radius ?? 64)));
  const targetKind: MacroTargetKind = options.targetKind ?? 'all';
  if (
    bot === null ||
    bot === undefined ||
    origin === null ||
    typeof Reflect.get(bot as object, 'blockAt') !== 'function'
  ) {
    return {
      known: false,
      mode: 'surface',
      radius,
      biomesSeen: [],
      sectors: [],
      landmarks: [],
      regionImpressions: [],
    };
  }

  const medium = options.proprioception?.medium ?? 'unknown';
  const inWaterNow =
    medium === 'shallow_water' || medium === 'deep_water' || medium === 'underwater';
  const mode =
    options.modeOverride ??
    determineMacroMode(
      bot,
      origin,
      options.dimension ?? null,
      options.proprioception,
      options.enclosedSheltered,
    );
  if (mode === 'cavity') {
    return sampleCavityMacro(
      bot,
      origin,
      radius,
      inWaterNow,
      targetKind,
      options.isSelfPlacedBlock,
    );
  }

  const offsets = generateSampleRingOffsets(radius);
  const ox = Math.floor(origin.x);
  const oz = Math.floor(origin.z);
  const dimClean =
    typeof options.dimension === 'string'
      ? options.dimension.trim().toLowerCase().replace(/^minecraft:/, '')
      : '';
  const isEndDim = dimClean === 'the_end' || dimClean === 'end';
  const chunkLoadCache = new Map<string, boolean | null>();
  const hits: SurfaceColumnHit[] = [];
  const biomesSeen = new Set<string>();

  for (const off of offsets) {
    const hit = probeTopExposedColumn(
      bot,
      ox + off.dx,
      oz + off.dz,
      origin,
      chunkLoadCache,
      options.isSelfPlacedBlock,
      isEndDim,
    );
    hits.push(hit);
    if (hit.biome !== null) {
      const label = formatBiomeReadableCn(hit.biome);
      if (label !== null) biomesSeen.add(label);
    }
  }

  const loadedHits = hits.filter((h) => h.category !== 'unloaded');
  if (loadedHits.length === 0) {
    return {
      known: false,
      mode: 'surface',
      radius,
      biomesSeen: [],
      sectors: [],
      landmarks: [],
      regionImpressions: [],
    };
  }

  const sectors = buildSectorsFromHits(hits, radius, 'surface');
  const rawLandmarks = extractMacroLandmarks(hits, inWaterNow, targetKind);
  const landmarks = finalizeLandmarksWithBearing(rawLandmarks, origin);
  const regionImpressions = buildRegionImpressions(hits, 'surface', isEndDim);
  const originY = Math.floor(origin.y);
  const elevations = loadedHits
    .filter((h) => h.category !== 'void' && h.distance >= 16)
    .map((h) => h.elevation)
    .sort((a, b) => a - b);
  const surroundingMedianY =
    elevations.length >= 6 ? (elevations[Math.floor(elevations.length / 2)] ?? null) : null;

  return {
    known: true,
    mode: 'surface',
    radius,
    biomesSeen: [...biomesSeen].slice(0, 6),
    sectors,
    landmarks,
    regionImpressions,
    originY,
    surroundingMedianY,
  };
}

/** 渲染为紧凑的 `mc-world-view` 多行语义地貌摘要（自动合并全海洋/未加载方向以省 Token）。 */
export function formatMacroTopographyViewLines(snap: MacroTopographySnapshot): readonly string[] {
  if (!snap.known || snap.sectors.length === 0) return [];
  const lines: string[] = [];
  const modeTitle = snap.mode === 'cavity' ? '空腔通道雷达' : '宏观地貌雷达';
  lines.push(`- ${modeTitle}（±${snap.radius}格暴露表面，非透视）：`);

  const oceanDirs = snap.sectors.filter((s) => s.isAllOcean).map((s) => s.directionCn);
  const unloadedDirs = snap.sectors.filter((s) => s.loadedCount === 0).map((s) => s.directionCn);
  const detailed = snap.sectors.filter((s) => !s.isAllOcean && s.loadedCount > 0);

  for (const s of detailed) {
    lines.push(`  · ${s.bearingCn}：${s.summaryCn}`);
  }
  if (oceanDirs.length > 0) {
    lines.push(`  · ${oceanDirs.join('/')}：${snap.radius}格内全为海洋水域（无陆地）`);
  }
  if (unloadedDirs.length > 0 && unloadedDirs.length < 8) {
    lines.push(`  · ${unloadedDirs.join('/')}：边界外尚未加载`);
  }

  if (snap.landmarks.length > 0) {
    const landmarkText = snap.landmarks
      .slice(0, 5)
      .map((l) => {
        const dy = typeof l.elevationDelta === 'number' ? l.elevationDelta : 0;
        const elevHint =
          dy >= 3
            ? `·高+${dy}格${l.distance <= 8 ? '(需攀爬)' : ''}`
            : dy <= -3
              ? `·低${dy}格`
              : '';
        return `${l.label} ${l.bearingCn}约${l.distance}格${elevHint} (${l.position.x}, ${l.position.y}, ${l.position.z})`;
      })
      .join('｜');
    lines.push(`- 可达暴露地标：${landmarkText}`);
  }

  return lines;
}

const CLOCKWISE_DIR_ORDER: readonly string[] = ['北', '东北', '东', '东南', '南', '西南', '西', '西北'];

/**
 * 渲染为常驻 `mc-world-view` 使用的超紧凑单行 8 方向周边地貌轮廓（复用意图已算出的宏观快照，零额外方块扫描）。
 * 注意：标签刻意避开 `宏观地貌（` 字样，仅作轻量方位轮廓提示，精细地图仍按需查 `mc_observe`。
 */
export function formatMacroPanoramaCompactLine(snap: MacroTopographySnapshot | null | undefined): string | null {
  if (snap === null || snap === undefined || !snap.known || snap.sectors.length === 0) return null;

  const byDir = new Map<string, MacroSectorSummary>();
  for (const s of snap.sectors) {
    byDir.set(s.directionCn, s);
  }
  const ordered = CLOCKWISE_DIR_ORDER.map((d) => byDir.get(d)).filter(
    (s): s is MacroSectorSummary => s !== undefined && s.loadedCount > 0,
  );
  if (ordered.length === 0) return null;

  if (snap.mode === 'cavity') {
    const cavityParts = ordered.slice(0, 4).map((s) => `${s.directionCn}:${s.summaryCn}`);
    if (ordered.length < 8) {
      cavityParts.push('其余方向封闭/岩壁');
    }
    return `- 周边空腔通道（±${snap.radius}格）：${cavityParts.join('｜')}`;
  }

  const groups: {
    readonly key: string;
    readonly dirs: string[];
    minDist: number | null;
  }[] = [];
  const groupMap = new Map<string, { readonly key: string; readonly dirs: string[]; minDist: number | null }>();

  for (const s of ordered) {
    let key: string;
    let dist: number | null = null;
    if (s.isAllOcean) {
      key = '全水域';
    } else if (s.dominantTerrain === 'bamboo') {
      key = '竹林';
      dist = s.nearestBamboo?.distance ?? null;
    } else if (
      s.nearestBamboo != null &&
      s.nearestBamboo.distance <= 64 &&
      s.dominantTerrain !== 'water' &&
      s.dominantTerrain !== 'ocean'
    ) {
      key = `${s.dominantLabelCn}/见竹林`;
      dist = s.nearestBamboo.distance;
    } else if (s.dominantTerrain === 'trees') {
      key = '树林';
      dist = s.nearestTrees?.distance ?? null;
    } else if (
      s.nearestTrees !== null &&
      s.nearestTrees.distance <= 40 &&
      s.dominantTerrain !== 'water' &&
      s.dominantTerrain !== 'ocean'
    ) {
      key = `${s.dominantLabelCn}/见林`;
      dist = s.nearestTrees.distance;
    } else if (
      (s.dominantTerrain === 'water' || s.dominantTerrain === 'ocean') &&
      s.nearestDryLand !== null
    ) {
      key = `${s.dominantLabelCn}/见岸`;
      dist = s.nearestDryLand.distance;
    } else if (s.dominantTerrain === 'stone' || s.dominantTerrain === 'hills') {
      key = s.dominantLabelCn;
      dist = s.nearestStone?.distance ?? null;
    } else {
      key = s.dominantLabelCn;
    }

    let grp = groupMap.get(key);
    if (grp === undefined) {
      grp = { key, dirs: [], minDist: dist };
      groupMap.set(key, grp);
      groups.push(grp);
    } else if (dist !== null && (grp.minDist === null || dist < grp.minDist)) {
      grp.minDist = dist;
    }
    grp.dirs.push(s.directionCn);
  }

  const sectorParts = groups.map((g) => {
    const dirLabel = g.dirs.length === 8 ? '四周' : g.dirs.join('/');
    const distTag = g.minDist !== null ? `(约${g.minDist}格)` : '';
    return `${dirLabel}:${g.key}${distTag}`;
  });

  const biomeSuffix =
    snap.biomesSeen.length > 0 ? `；周边群系：${snap.biomesSeen.slice(0, 3).join('/')}` : '';
  let elevSuffix = '';
  if (typeof snap.originY === 'number' && typeof snap.surroundingMedianY === 'number') {
    const elevDiff = Math.round(snap.originY - snap.surroundingMedianY);
    if (elevDiff >= 12) {
      elevSuffix = `；当前高于周边地面约 +${elevDiff} 格（周边平均 Y≈${Math.round(snap.surroundingMedianY)}）`;
    } else if (elevDiff <= -12) {
      elevSuffix = `；当前低于周边地面约 ${Math.abs(elevDiff)} 格（周边平均 Y≈${Math.round(snap.surroundingMedianY)}）`;
    }
  }
  return `- 周边地貌轮廓（±${snap.radius}格）：${sectorParts.join('｜')}${elevSuffix}${biomeSuffix}`;
}
