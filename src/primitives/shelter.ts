/**
 * 临时庇护所选址、玩家建筑/人工方块防冲突与山体洞穴/平地 3x3 几何规划原语（只读）。
 *
 * 硬规则：
 *   1. 禁止使用 `as never`；
 *   2. 玩家结构检测同时覆盖 `isProtectedPlayerStructureName` 与常见人造建材（木板、圆石、砖、玻璃、
 *      混凝土、羊毛、楼梯、台阶、告示牌、火把等），排除 `selfPlacedBlocks` 账本已登记坐标，
 *      不受 `observe` 24 格截断与单点自建遮蔽影响；
 *   3. 山体挖洞前完整预检 2×2×3 腔体（12 格）、顶盖 6 格、侧后围墙及脚下地板均为天然实心无危方块；
 *   4. 平地小屋选址预检地基、地表杂草/雪层待清理列表与门外站位，严禁盲选未校验坐标。
 */

import { isProtectedPlayerStructureName, normalizeMcBlockName } from '../runtime/supervisor.js';
import { isBareHandInstantBlock, isProtectedLowDurabilityTool, summarizeInventory } from './tool-strategy.js';
import {
  type BlockPos,
  type McBlockView,
  type McBotLike,
  HAZARDOUS_MOVE_BLOCKS,
  distanceTo,
  hasClearWalkSight,
  toVec3,
} from './world.js';

const SOFT_NATURAL_TERRAIN_BLOCKS: ReadonlySet<string> = new Set([
  'dirt',
  'grass_block',
  'coarse_dirt',
  'podzol',
  'mycelium',
  'rooted_dirt',
  'mud',
  'clay',
  'snow_block',
  'moss_block',
  'pale_moss_block',
]);

const WOOD_PICKAXE_TERRAIN_BLOCKS: ReadonlySet<string> = new Set([
  'stone',
  'andesite',
  'diorite',
  'granite',
  'tuff',
  'deepslate',
  'calcite',
  'dripstone_block',
  'coal_ore',
  'deepslate_coal_ore',
  'sandstone',
  'red_sandstone',
  'terracotta',
  'white_terracotta',
  'orange_terracotta',
  'yellow_terracotta',
  'brown_terracotta',
  'red_terracotta',
  'light_gray_terracotta',
  'netherrack',
  'blackstone',
  'basalt',
  'end_stone',
  'packed_ice',
]);

const STONE_PICKAXE_TERRAIN_BLOCKS: ReadonlySet<string> = new Set([
  'iron_ore',
  'copper_ore',
  'deepslate_iron_ore',
  'deepslate_copper_ore',
]);

const PICKAXE_TIER_BY_NAME: Readonly<Record<string, number>> = {
  wooden_pickaxe: 1,
  golden_pickaxe: 1,
  stone_pickaxe: 2,
  iron_pickaxe: 3,
  diamond_pickaxe: 4,
  netherite_pickaxe: 5,
};

const UNSAFE_CEILING_GRAVITY_BLOCKS: ReadonlySet<string> = new Set([
  'sand',
  'red_sand',
  'gravel',
  'suspicious_sand',
  'suspicious_gravel',
  'anvil',
  'chipped_anvil',
  'damaged_anvil',
]);

export const ARTIFICIAL_BUILDING_EXACT: ReadonlySet<string> = new Set([
  'cobblestone',
  'mossy_cobblestone',
  'cobbled_deepslate',
  'stone_bricks',
  'mossy_stone_bricks',
  'cracked_stone_bricks',
  'chiseled_stone_bricks',
  'bricks',
  'mud_bricks',
  'nether_bricks',
  'red_nether_bricks',
  'polished_andesite',
  'polished_diorite',
  'polished_granite',
  'polished_deepslate',
  'deepslate_bricks',
  'deepslate_tiles',
  'polished_blackstone',
  'polished_blackstone_bricks',
  'chiseled_polished_blackstone',
  'polished_tuff',
  'tuff_bricks',
  'chiseled_tuff',
  'smooth_stone',
  'smooth_sandstone',
  'cut_sandstone',
  'chiseled_sandstone',
  'quartz_block',
  'quartz_bricks',
  'smooth_quartz',
  'chiseled_quartz_block',
  'prismarine_bricks',
  'dark_prismarine',
  'end_stone_bricks',
  'purpur_block',
  'purpur_pillar',
  'packed_mud',
  'copper_block',
  'cut_copper',
  'exposed_copper',
  'weathered_copper',
  'oxidized_copper',
  'glass',
  'tinted_glass',
  'glass_pane',
  'iron_bars',
  'torch',
  'wall_torch',
  'soul_torch',
  'soul_wall_torch',
  'lantern',
  'soul_lantern',
  'campfire',
  'soul_campfire',
  'glowstone',
  'sea_lantern',
  'bookshelf',
  'ladder',
  'scaffolding',
  'rail',
  'powered_rail',
  'detector_rail',
  'activator_rail',
  'hay_block',
  'sponge',
  'wet_sponge',
]);

export const ARTIFICIAL_BUILDING_SUFFIXES: readonly string[] = [
  '_planks',
  '_stairs',
  '_slab',
  '_fence',
  '_wall',
  '_wool',
  '_carpet',
  '_concrete',
  '_concrete_powder',
  '_glazed_terracotta',
  '_stained_glass',
  '_stained_glass_pane',
];

const NON_CLEARABLE_PASSABLE_BLOCKS: ReadonlySet<string> = new Set([
  'air',
  'cave_air',
  'void_air',
]);

export type SelfPlacedChecker = (pos: BlockPos, blockName?: string | null) => boolean;
export type RadiusChecker = (pos: BlockPos) => { readonly ok: boolean; readonly detail?: string };

export interface PlayerStructureAreaCheck {
  readonly blocked: boolean;
  readonly reason: 'clear' | 'player_structure_nearby' | 'unloaded_terrain';
  readonly structureName?: string;
  readonly position?: BlockPos;
}

export interface ShelterZoneBounds {
  readonly min: BlockPos;
  readonly max: BlockPos;
  readonly label: string;
}

export interface BurrowFoundPlan {
  readonly found: true;
  readonly burrowStyle?: 'full' | 'compact';
  readonly outsidePos: BlockPos;
  readonly insidePos: BlockPos;
  readonly doorPos: BlockPos;
  readonly bedOrigin: BlockPos;
  readonly digPositions: readonly BlockPos[];
  readonly clearPositions?: readonly BlockPos[];
  readonly sealPositions: readonly BlockPos[];
  readonly doorSealFallbackPositions: readonly BlockPos[];
  readonly torchPositions: readonly BlockPos[];
  readonly zoneBounds?: ShelterZoneBounds;
  readonly alternatives?: readonly Omit<BurrowFoundPlan, 'alternatives'>[];
}

export interface FlatHutFoundPlan {
  readonly found: true;
  readonly center: BlockPos;
  readonly outsidePos: BlockPos;
  readonly insidePos: BlockPos;
  readonly doorPos: BlockPos;
  readonly interiorTorchPos: BlockPos;
  readonly clearPositions: readonly BlockPos[];
  readonly wallPositions: readonly BlockPos[];
  readonly roofPositions: readonly BlockPos[];
  readonly zoneBounds?: ShelterZoneBounds;
  readonly alternatives?: readonly Omit<FlatHutFoundPlan, 'alternatives'>[];
}

export interface ShelterAreaInspection {
  readonly playerStructureNearby: PlayerStructureAreaCheck;
  readonly burrow: BurrowFoundPlan | {
    readonly found: false;
    readonly blockedByPlayerStructure: boolean;
    readonly blockedReason?: 'player_structure_nearby' | 'unloaded_terrain';
    readonly blockedStructureName?: string;
    readonly blockedStructurePos?: BlockPos;
  };
  readonly flatHut: FlatHutFoundPlan | {
    readonly found: false;
    readonly blockedByPlayerStructure: boolean;
    readonly blockedReason?: 'player_structure_nearby' | 'unloaded_terrain';
    readonly blockedStructureName?: string;
    readonly blockedStructurePos?: BlockPos;
  };
}

function readBlk(bot: McBotLike, x: number, y: number, z: number): McBlockView | null {
  try {
    return bot.blockAt(toVec3(bot, { x, y, z }));
  } catch {
    return null;
  }
}

function isAirName(rawName: string | null | undefined): boolean {
  const n = normalizeMcBlockName(rawName);
  return n === 'air' || n === 'cave_air' || n === 'void_air';
}

function detectBotPickaxeTier(bot: McBotLike, ignoreLowDurability = false): number {
  const summary = summarizeInventory(bot);
  let best = 0;
  for (const t of summary.tools) {
    if (t.category !== 'pickaxe') continue;
    if (!ignoreLowDurability && isProtectedLowDurabilityTool(t)) continue;
    const tier = PICKAXE_TIER_BY_NAME[t.name] ?? 0;
    if (tier > best) best = tier;
  }
  return best;
}

function isNaturalBurrowTerrain(
  rawName: string | null | undefined,
  allowStone: boolean,
  pickaxeTier = 1,
): boolean {
  const n = normalizeMcBlockName(rawName);
  if (!n) return false;
  if (SOFT_NATURAL_TERRAIN_BLOCKS.has(n)) return true;
  if (!allowStone || pickaxeTier < 1) return false;
  if (WOOD_PICKAXE_TERRAIN_BLOCKS.has(n)) return true;
  return pickaxeTier >= 2 && STONE_PICKAXE_TERRAIN_BLOCKS.has(n);
}

function isSolidNonFallingNatural(rawName: string | null | undefined, blk: McBlockView | null): boolean {
  if (!blk || blk.boundingBox !== 'block') return false;
  const n = normalizeMcBlockName(rawName);
  if (!n || UNSAFE_CEILING_GRAVITY_BLOCKS.has(n) || HAZARDOUS_MOVE_BLOCKS.has(n)) return false;
  return (
    SOFT_NATURAL_TERRAIN_BLOCKS.has(n) ||
    WOOD_PICKAXE_TERRAIN_BLOCKS.has(n) ||
    STONE_PICKAXE_TERRAIN_BLOCKS.has(n)
  );
}

function isSolidBurrowWallBlock(blk: McBlockView | null): boolean {
  if (blk === null || blk.boundingBox !== 'block') return false;
  const n = normalizeMcBlockName(blk.name);
  if (!n || n.endsWith('_leaves')) return false;
  return !HAZARDOUS_MOVE_BLOCKS.has(n) && !isArtificialPlayerBlockName(n);
}

/**
 * 判断方块名是否属于非自然玩家人工建筑材料（含容器设施与常见建材）。
 */
export function isArtificialPlayerBlockName(rawName: string | null | undefined): boolean {
  const n = normalizeMcBlockName(rawName);
  if (!n || isAirName(n)) return false;
  if (isProtectedPlayerStructureName(n)) return true;
  if (ARTIFICIAL_BUILDING_EXACT.has(n)) return true;
  if (n === 'terracotta') return false; // Badlands natural terracotta
  return ARTIFICIAL_BUILDING_SUFFIXES.some((s) => n.endsWith(s));
}

function isPassableOrClearableFoliage(blk: McBlockView | null): {
  readonly ok: boolean;
  readonly needsDig: boolean;
} {
  if (blk === null) return { ok: false, needsDig: false };
  const n = normalizeMcBlockName(blk.name);
  if (!n || HAZARDOUS_MOVE_BLOCKS.has(n)) return { ok: false, needsDig: false };
  if (NON_CLEARABLE_PASSABLE_BLOCKS.has(n)) return { ok: true, needsDig: false };
  if (n === 'snow' || n.endsWith('_leaves') || isBareHandInstantBlock(n)) {
    return { ok: true, needsDig: true };
  }
  return { ok: false, needsDig: false };
}

function isSafeFloorBlock(blk: McBlockView | null): boolean {
  if (blk === null || blk.boundingBox !== 'block') return false;
  return !HAZARDOUS_MOVE_BLOCKS.has(normalizeMcBlockName(blk.name));
}

function computeShelterZoneBounds(
  points: readonly BlockPos[],
  label: string,
): ShelterZoneBounds | undefined {
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (const q of points) {
    if (!Number.isFinite(q.x) || !Number.isFinite(q.y) || !Number.isFinite(q.z)) continue;
    const x = Math.floor(q.x);
    const y = Math.floor(q.y);
    const z = Math.floor(q.z);
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  if (!Number.isFinite(minX)) return undefined;
  return {
    min: { x: minX, y: minY, z: minZ },
    max: { x: maxX, y: maxY, z: maxZ },
    label,
  };
}

function isOutsideLedgeUnsafe(
  bot: McBotLike,
  sx: number,
  sy: number,
  sz: number,
  fx: number,
  fz: number,
): { readonly hazardous: boolean; readonly isLedge: boolean } {
  const aheadFloor = readBlk(bot, sx + fx, sy - 1, sz + fz);
  const aheadFeet = readBlk(bot, sx + fx, sy, sz + fz);
  if (
    (aheadFloor !== null && HAZARDOUS_MOVE_BLOCKS.has(normalizeMcBlockName(aheadFloor.name))) ||
    (aheadFeet !== null && HAZARDOUS_MOVE_BLOCKS.has(normalizeMcBlockName(aheadFeet.name)))
  ) {
    return { hazardous: true, isLedge: true };
  }
  if (aheadFloor !== null && aheadFloor.boundingBox === 'block') {
    return { hazardous: false, isLedge: false };
  }
  const oneBelow = readBlk(bot, sx + fx, sy - 2, sz + fz);
  if (oneBelow !== null && HAZARDOUS_MOVE_BLOCKS.has(normalizeMcBlockName(oneBelow.name))) {
    return { hazardous: true, isLedge: true };
  }
  if (oneBelow !== null && oneBelow.boundingBox === 'block') {
    return { hazardous: false, isLedge: false };
  }
  return { hazardous: false, isLedge: true };
}

function selectSpacedAlternatives<T extends { readonly outsidePos: BlockPos }>(
  ranked: readonly { readonly score: number; readonly result: T }[],
  maxCount = 3,
): { readonly primary: T; readonly alternatives: readonly T[] } | null {
  if (ranked.length === 0) return null;
  const sorted = [...ranked].sort((a, b) => a.score - b.score);
  const chosen: T[] = [];
  for (const item of sorted) {
    if (
      chosen.every(
        (prev) =>
          Math.hypot(
            prev.outsidePos.x - item.result.outsidePos.x,
            prev.outsidePos.y - item.result.outsidePos.y,
            prev.outsidePos.z - item.result.outsidePos.z,
          ) >= 2.5,
      )
    ) {
      chosen.push(item.result);
      if (chosen.length >= maxCount) break;
    }
  }
  if (chosen.length === 0) chosen.push(sorted[0]!.result);
  return { primary: chosen[0]!, alternatives: chosen.slice(1) };
}

export interface ShelterStructureCheckOptions {
  readonly allowUnloadedOuterRing?: boolean;
}

export interface ShelterSiteScanOptions {
  readonly playerStructureBuffer?: number;
  readonly ignoreDanger?: boolean;
  readonly allowUnloadedOuterRing?: boolean;
}

/**
 * 检测给定中心周围水平 `radius` 格内是否存在非自放玩家建筑或人工建材。
 */
export function checkPlayerStructureArea(
  bot: McBotLike,
  center: BlockPos,
  radius: number,
  isSelfPlaced?: SelfPlacedChecker,
  options?: ShelterStructureCheckOptions,
): PlayerStructureAreaCheck {
  const cx = Math.floor(center.x);
  const cy = Math.floor(center.y);
  const cz = Math.floor(center.z);

  const centerBlk = readBlk(bot, cx, cy, cz);
  const belowBlk = readBlk(bot, cx, cy - 1, cz);
  if (centerBlk === null || belowBlk === null) {
    return { blocked: true, reason: 'unloaded_terrain', position: { x: cx, y: cy, z: cz } };
  }

  if (radius <= 0) {
    return { blocked: false, reason: 'clear' };
  }
  const r = Math.max(1, Math.min(12, Math.floor(radius)));
  const allowUnloadedOuterRing = options?.allowUnloadedOuterRing === true;

  let firstUnloadedPos: BlockPos | undefined;

  for (let dx = -r; dx <= r; dx += 1) {
    for (let dz = -r; dz <= r; dz += 1) {
      if (dx * dx + dz * dz > r * r) continue;
      // Fail-closed if required loaded ring lacks floor/feet/head/roof-entry
      if (
        firstUnloadedPos === undefined &&
        (!allowUnloadedOuterRing || (Math.abs(dx) <= 3 && Math.abs(dz) <= 3))
      ) {
        for (const reqDy of [-1, 0, 1, 2] as const) {
          if (readBlk(bot, cx + dx, cy + reqDy, cz + dz) === null) {
            firstUnloadedPos = { x: cx + dx, y: cy, z: cz + dz };
            break;
          }
        }
      }
      for (let dy = -2; dy <= 5; dy += 1) {
        const pos: BlockPos = { x: cx + dx, y: cy + dy, z: cz + dz };
        const blk = readBlk(bot, pos.x, pos.y, pos.z);
        if (blk === null) continue;
        const norm = normalizeMcBlockName(blk.name);
        if (!isArtificialPlayerBlockName(norm)) continue;
        if (isSelfPlaced?.(pos, norm) === true) continue;
        return {
          blocked: true,
          reason: 'player_structure_nearby',
          structureName: norm,
          position: pos,
        };
      }
    }
  }

  if (firstUnloadedPos !== undefined) {
    return {
      blocked: true,
      reason: 'unloaded_terrain',
      position: firstUnloadedPos,
    };
  }

  return { blocked: false, reason: 'clear' };
}

/**
 * 在山体中查找完整的 2×2×3 天然挖洞避难位置（预检全腔体、顶盖、后/侧壁、无玩家建筑）。
 */
export function scanHillsideBurrowCandidate(
  bot: McBotLike,
  origin: BlockPos,
  radius: number,
  allowStone: boolean,
  isSelfPlaced?: SelfPlacedChecker,
  checkWithinRadius?: RadiusChecker,
  pickaxeTier = 1,
  isProtectedPos?: (pos: BlockPos) => boolean,
  areaOptions?: ShelterSiteScanOptions,
): ShelterAreaInspection['burrow'] {
  const effectiveBuffer =
    areaOptions?.ignoreDanger === true
      ? 0
      : Math.max(0, Math.min(12, Math.floor(areaOptions?.playerStructureBuffer ?? 8)));
  const ox = Math.floor(origin.x);
  const baseY = Math.floor(origin.y);
  const oz = Math.floor(origin.z);
  const r = Math.max(3, Math.min(24, Math.floor(radius)));

  const yOffsets: readonly number[] = [0, 1, -1, 2, -2, 3, -3];
  const cardinalDirs: readonly [number, number][] = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ];

  const scanOffsets: Array<readonly [number, number, number]> = [];
  for (let dxScan = -r; dxScan <= r; dxScan += 1) {
    for (let dzScan = -r; dzScan <= r; dzScan += 1) {
      const distSq = dxScan * dxScan + dzScan * dzScan;
      if (distSq > r * r) continue;
      scanOffsets.push([ox + dxScan, oz + dzScan, distSq]);
    }
  }
  scanOffsets.sort((a, b) => a[2] - b[2]);

  let sawPlayerStructure = false;
  let sawUnloaded = false;
  let firstBlockedName: string | undefined;
  let firstBlockedPos: BlockPos | undefined;
  const candidates: Array<{
    readonly score: number;
    readonly result: Omit<BurrowFoundPlan, 'alternatives'>;
  }> = [];
  let minScore = Number.POSITIVE_INFINITY;

  for (const [hx, hz, distSq] of scanOffsets) {
    if (candidates.length >= 6 && Math.sqrt(distSq) - 6 > minScore + 4) {
      break;
    }
    for (const dyOff of yOffsets) {
      const fy = baseY + dyOff;
      const headBlk = readBlk(bot, hx, fy + 1, hz);
      if (headBlk === null || !isNaturalBurrowTerrain(headBlk.name, allowStone, pickaxeTier)) continue;

      for (const [dx, dz] of cardinalDirs) {
        const px = -dz;
        const pz = dx;
        const ex = hx - dx;
        const ez = hz - dz;
        const outsideCenter: BlockPos = { x: ex + 0.5, y: fy, z: ez + 0.5 };
        const outsidePos: BlockPos = {
          x: Number((ex + 0.5 - dx * 0.4).toFixed(2)),
          y: fy,
          z: Number((ez + 0.5 - dz * 0.4).toFixed(2)),
        };
        if (checkWithinRadius && (!checkWithinRadius(outsideCenter).ok || !checkWithinRadius(outsidePos).ok)) {
          continue;
        }

        const outFloor = readBlk(bot, ex, fy - 1, ez);
        const outFeet = readBlk(bot, ex, fy, ez);
        const outHead = readBlk(bot, ex, fy + 1, ez);
        const feetChk = isPassableOrClearableFoliage(outFeet);
        const headChk = isPassableOrClearableFoliage(outHead);
        if (!isSafeFloorBlock(outFloor) || !feetChk.ok || !headChk.ok) {
          continue;
        }
        const ledgeCheck = isOutsideLedgeUnsafe(bot, ex, fy, ez, -dx, -dz);
        if (ledgeCheck.hazardous) continue;

        const outClearPositions: BlockPos[] = [];
        if (feetChk.needsDig) outClearPositions.push({ x: ex, y: fy, z: ez });
        if (headChk.needsDig) outClearPositions.push({ x: ex, y: fy + 1, z: ez });

        // 首先探测完整 2×2×3 山体洞穴；失败时尝试紧凑 1×2×2（适于陡坡/窄山脊）
        let matchedStyle: 'full' | 'compact' | null = null;
        let digPositions: BlockPos[] = [];
        let bedOrigin: BlockPos = { x: hx + dx, y: fy, z: hz + dz };
        let sealPositions: BlockPos[] = [];
        let torchPositions: BlockPos[] = [];
        let shellPoints: BlockPos[] = [];

        let validFull = true;
        const fullDigs: BlockPos[] = [];
        const fullShell: BlockPos[] = [];
        for (let d = 0; d < 3 && validFull; d += 1) {
          for (let w = 0; w < 2 && validFull; w += 1) {
            const cx = hx + d * dx + w * px;
            const cz = hz + d * dz + w * pz;
            if (checkWithinRadius && !checkWithinRadius({ x: cx, y: fy, z: cz }).ok) {
              validFull = false;
              break;
            }
            const floorBlk = readBlk(bot, cx, fy - 1, cz);
            const roofBlk = readBlk(bot, cx, fy + 2, cz);
            if (!isSafeFloorBlock(floorBlk) || !isSolidNonFallingNatural(roofBlk?.name, roofBlk)) {
              validFull = false;
              break;
            }
            fullShell.push({ x: cx, y: fy - 1, z: cz }, { x: cx, y: fy + 2, z: cz });
            for (let h = 1; h >= 0; h -= 1) {
              const cPos: BlockPos = { x: cx, y: fy + h, z: cz };
              const cBlk = readBlk(bot, cPos.x, cPos.y, cPos.z);
              if (
                cBlk === null ||
                cBlk.boundingBox !== 'block' ||
                !isNaturalBurrowTerrain(cBlk.name, allowStone, pickaxeTier) ||
                isArtificialPlayerBlockName(cBlk.name)
              ) {
                validFull = false;
                break;
              }
              fullDigs.push(cPos);
            }
          }
        }
        if (validFull && fullDigs.length === 12) {
          for (let d = 0; d < 3 && validFull; d += 1) {
            for (const wEdge of [-1, 2]) {
              for (const h of [0, 1]) {
                const wx = hx + d * dx + wEdge * px;
                const wz = hz + d * dz + wEdge * pz;
                const wb = readBlk(bot, wx, fy + h, wz);
                if (!isSolidBurrowWallBlock(wb)) {
                  validFull = false;
                  break;
                }
                fullShell.push({ x: wx, y: fy + h, z: wz });
              }
            }
          }
          for (let w = 0; w < 2 && validFull; w += 1) {
            for (const h of [0, 1]) {
              const bx = hx + 3 * dx + w * px;
              const bz = hz + 3 * dz + w * pz;
              const bb = readBlk(bot, bx, fy + h, bz);
              if (!isSolidBurrowWallBlock(bb)) {
                validFull = false;
                break;
              }
              fullShell.push({ x: bx, y: fy + h, z: bz });
            }
          }
        } else {
          validFull = false;
        }

        if (validFull) {
          matchedStyle = 'full';
          digPositions = fullDigs;
          bedOrigin = { x: hx + 2 * dx, y: fy, z: hz + 2 * dz };
          sealPositions = [
            { x: hx + px, y: fy, z: hz + pz },
            { x: hx + px, y: fy + 1, z: hz + pz },
          ];
          torchPositions = [
            { x: hx + dx + px, y: fy + 1, z: hz + dz + pz },
            { x: hx + 2 * dx, y: fy + 1, z: hz + 2 * dz },
          ];
          shellPoints = [
            ...fullDigs,
            ...fullShell,
            ...sealPositions,
            { x: hx, y: fy, z: hz },
            { x: hx, y: fy + 1, z: hz },
          ];
        } else {
          let validCompact = true;
          const compactDigs: BlockPos[] = [];
          const compactShell: BlockPos[] = [];
          for (const d of [0, 1]) {
            const cx = hx + d * dx;
            const cz = hz + d * dz;
            if (checkWithinRadius && !checkWithinRadius({ x: cx, y: fy, z: cz }).ok) {
              validCompact = false;
              break;
            }
            const floorBlk = readBlk(bot, cx, fy - 1, cz);
            if (!isSafeFloorBlock(floorBlk)) {
              validCompact = false;
              break;
            }
            compactShell.push({ x: cx, y: fy - 1, z: cz });
            for (const h of [1, 0]) {
              const cPos: BlockPos = { x: cx, y: fy + h, z: cz };
              const cBlk = readBlk(bot, cPos.x, cPos.y, cPos.z);
              if (
                cBlk === null ||
                cBlk.boundingBox !== 'block' ||
                !isNaturalBurrowTerrain(cBlk.name, allowStone, pickaxeTier) ||
                isArtificialPlayerBlockName(cBlk.name)
              ) {
                validCompact = false;
                break;
              }
              compactDigs.push(cPos);
            }
            if (!validCompact) break;
          }
          const compactRoofs: readonly BlockPos[] = [
            { x: hx, y: fy + 2, z: hz },
            { x: hx + dx, y: fy + 2, z: hz + dz },
            { x: hx + 2 * dx, y: fy + 2, z: hz + 2 * dz },
            { x: hx + dx + px, y: fy + 2, z: hz + dz + pz },
            { x: hx + dx - px, y: fy + 2, z: hz + dz - pz },
          ];
          if (validCompact) {
            // d=0 入口顶盖（防砂砾/细雪塌方堵门）及 d=1 正上方/后/左/右 3 向屋顶均须实心天然无危方块
            for (const rp of compactRoofs) {
              const rBlk = readBlk(bot, rp.x, rp.y, rp.z);
              if (!isSolidNonFallingNatural(rBlk?.name, rBlk)) {
                validCompact = false;
                break;
              }
            }
          }
          const compactWalls: readonly BlockPos[] = [
            { x: hx + 2 * dx, y: fy, z: hz + 2 * dz },
            { x: hx + 2 * dx, y: fy + 1, z: hz + 2 * dz },
            { x: hx + dx + px, y: fy, z: hz + dz + pz },
            { x: hx + dx + px, y: fy + 1, z: hz + dz + pz },
            { x: hx + dx - px, y: fy, z: hz + dz - pz },
            { x: hx + dx - px, y: fy + 1, z: hz + dz - pz },
          ];
          if (validCompact) {
            // d=1 后侧及左右双高围壁须实心天然（排除 *_leaves/危险/人工方块），天然拒绝 1 格浅土包
            for (const wp of compactWalls) {
              const wBlk = readBlk(bot, wp.x, wp.y, wp.z);
              if (!isSolidBurrowWallBlock(wBlk)) {
                validCompact = false;
                break;
              }
            }
          }
          if (validCompact && compactDigs.length === 4) {
            matchedStyle = 'compact';
            digPositions = compactDigs;
            bedOrigin = { x: hx + dx, y: fy, z: hz + dz };
            sealPositions = [];
            torchPositions = [{ x: hx + dx, y: fy + 1, z: hz + dz }];
            shellPoints = [
              ...compactDigs,
              ...compactShell,
              ...compactRoofs,
              ...compactWalls,
              { x: hx, y: fy, z: hz },
              { x: hx, y: fy + 1, z: hz },
            ];
          }
        }
        if (matchedStyle === null) continue;

        const chamberCenter: BlockPos = { x: hx + dx, y: fy, z: hz + dz };
        if (
          isProtectedPos &&
          (shellPoints.some(isProtectedPos) || outClearPositions.some(isProtectedPos))
        ) {
          continue;
        }
        const areaCheck = checkPlayerStructureArea(bot, chamberCenter, effectiveBuffer, isSelfPlaced, {
          allowUnloadedOuterRing: areaOptions?.allowUnloadedOuterRing === true,
        });
        if (areaCheck.blocked) {
          if (areaCheck.reason === 'player_structure_nearby') {
            sawPlayerStructure = true;
            firstBlockedName ??= areaCheck.structureName;
            firstBlockedPos ??= areaCheck.position;
          } else {
            sawUnloaded = true;
            firstBlockedPos ??= areaCheck.position;
          }
          continue;
        }

        const walkSightOk = hasClearWalkSight(bot, origin, outsidePos);
        const dist = distanceTo(origin, outsidePos);
        const score =
          dist +
          Math.abs(dyOff) * 1.5 +
          (matchedStyle === 'full' ? -6 : 0) +
          (walkSightOk ? 0 : 4) +
          (ledgeCheck.isLedge ? 100 : 0);

        const burrowZoneBounds = computeShelterZoneBounds(shellPoints, 'temp_shelter_burrow');
        candidates.push({
          score,
          result: {
            found: true,
            burrowStyle: matchedStyle,
            outsidePos,
            insidePos: { x: hx + dx + 0.5, y: fy, z: hz + dz + 0.5 },
            doorPos: { x: hx, y: fy, z: hz },
            bedOrigin,
            digPositions,
            ...(outClearPositions.length > 0 ? { clearPositions: outClearPositions } : {}),
            sealPositions,
            doorSealFallbackPositions: [
              { x: hx, y: fy, z: hz },
              { x: hx, y: fy + 1, z: hz },
            ],
            torchPositions,
            ...(burrowZoneBounds !== undefined ? { zoneBounds: burrowZoneBounds } : {}),
          },
        });
        if (score < minScore) minScore = score;
      }
    }
  }

  const packed = selectSpacedAlternatives(candidates, 3);
  if (packed !== null) {
    return {
      ...packed.primary,
      ...(packed.alternatives.length > 0 ? { alternatives: packed.alternatives } : {}),
    };
  }
  const blockedReason = sawPlayerStructure
    ? 'player_structure_nearby'
    : sawUnloaded
      ? 'unloaded_terrain'
      : undefined;
  return {
    found: false,
    blockedByPlayerStructure: sawPlayerStructure,
    ...(blockedReason ? { blockedReason } : {}),
    ...(firstBlockedName ? { blockedStructureName: firstBlockedName } : {}),
    ...(firstBlockedPos ? { blockedStructurePos: firstBlockedPos } : {}),
  };
}

/**
 * 扫描平地 3×3 封闭带顶小屋选址（预检平地地面、杂草/雪层/树叶清除、多高度层与玩家建筑缓冲区）。
 */
export function scanFlatHutSite(
  bot: McBotLike,
  origin: BlockPos,
  radius: number,
  isSelfPlaced?: SelfPlacedChecker,
  checkWithinRadius?: RadiusChecker,
  isProtectedPos?: (pos: BlockPos) => boolean,
  areaOptions?: ShelterSiteScanOptions,
): ShelterAreaInspection['flatHut'] {
  const effectiveBuffer =
    areaOptions?.ignoreDanger === true
      ? 0
      : Math.max(0, Math.min(12, Math.floor(areaOptions?.playerStructureBuffer ?? 8)));
  const ox = Math.floor(origin.x);
  const baseY = Math.floor(origin.y);
  const oz = Math.floor(origin.z);
  const rMax = Math.max(2, Math.min(24, Math.floor(radius)));

  const yOffsets: readonly number[] = [0, 1, -1, 2, -2, 3, -3];
  const facings: readonly [number, number][] = [
    [0, 1],
    [0, -1],
    [1, 0],
    [-1, 0],
  ];

  const coords: Array<readonly [number, number, number]> = [];
  for (let dx = -rMax; dx <= rMax; dx += 1) {
    for (let dz = -rMax; dz <= rMax; dz += 1) {
      const distSq = dx * dx + dz * dz;
      if (distSq < 4 || distSq > rMax * rMax) continue;
      coords.push([ox + dx, oz + dz, distSq]);
    }
  }
  coords.sort((a, b) => a[2] - b[2]);

  let sawPlayerStructure = false;
  let sawUnloaded = false;
  let firstBlockedName: string | undefined;
  let firstBlockedPos: BlockPos | undefined;
  const ranked: Array<{
    readonly score: number;
    readonly result: Omit<FlatHutFoundPlan, 'alternatives'>;
  }> = [];
  let minScore = Number.POSITIVE_INFINITY;

  for (const [cx, cz, distSq] of coords) {
    if (ranked.length >= 6 && Math.sqrt(distSq) > minScore + 4) {
      break;
    }
    for (const dyOff of yOffsets) {
      const fy = baseY + dyOff;
      const center: BlockPos = { x: cx, y: fy, z: cz };
      if (checkWithinRadius && !checkWithinRadius(center).ok) continue;

      let footprintOk = true;
      const baseClear: BlockPos[] = [];
      for (let kx = -1; kx <= 1 && footprintOk; kx += 1) {
        for (let kz = -1; kz <= 1 && footprintOk; kz += 1) {
          const px = cx + kx;
          const pz = cz + kz;
          if (checkWithinRadius && !checkWithinRadius({ x: px, y: fy, z: pz }).ok) {
            footprintOk = false;
            break;
          }
          const floor = readBlk(bot, px, fy - 1, pz);
          if (!isSafeFloorBlock(floor)) {
            footprintOk = false;
            break;
          }
          for (let ky = 0; ky <= 2; ky += 1) {
            const cellPos: BlockPos = { x: px, y: fy + ky, z: pz };
            const cellBlk = readBlk(bot, cellPos.x, cellPos.y, cellPos.z);
            const chk = isPassableOrClearableFoliage(cellBlk);
            if (!chk.ok) {
              footprintOk = false;
              break;
            }
            if (chk.needsDig) baseClear.push(cellPos);
          }
        }
      }
      if (!footprintOk) continue;

      const areaCheck = checkPlayerStructureArea(bot, center, effectiveBuffer, isSelfPlaced, { allowUnloadedOuterRing: areaOptions?.allowUnloadedOuterRing === true });
      if (areaCheck.blocked) {
        if (areaCheck.reason === 'player_structure_nearby') {
          sawPlayerStructure = true;
          firstBlockedName ??= areaCheck.structureName;
          firstBlockedPos ??= areaCheck.position;
        } else {
          sawUnloaded = true;
          firstBlockedPos ??= areaCheck.position;
        }
        continue;
      }

      let bestForCenter: { readonly score: number; readonly result: FlatHutFoundPlan } | null = null;
      for (const [fx, fz] of facings) {
        const px = -fz;
        const pz = fx;
        const sx = cx + fx * 2;
        const sz = cz + fz * 2;
        const standOutside: BlockPos = {
          x: Number((sx + 0.5 + fx * 0.45).toFixed(2)),
          y: fy,
          z: Number((sz + 0.5 + fz * 0.45).toFixed(2)),
        };
        if (checkWithinRadius && !checkWithinRadius(standOutside).ok) continue;

        const sFloor = readBlk(bot, sx, fy - 1, sz);
        const sFeet = readBlk(bot, sx, fy, sz);
        const sHead = readBlk(bot, sx, fy + 1, sz);
        const sFeetChk = isPassableOrClearableFoliage(sFeet);
        const sHeadChk = isPassableOrClearableFoliage(sHead);
        if (!isSafeFloorBlock(sFloor) || !sFeetChk.ok || !sHeadChk.ok) {
          continue;
        }
        const ledgeCheck = isOutsideLedgeUnsafe(bot, sx, fy, sz, fx, fz);
        if (ledgeCheck.hazardous) continue;

        const clearWithDoorOutside = [...baseClear];
        if (sFeetChk.needsDig) clearWithDoorOutside.push({ x: sx, y: fy, z: sz });
        if (sHeadChk.needsDig) clearWithDoorOutside.push({ x: sx, y: fy + 1, z: sz });

        const localToWorld = (right: number, up: number, forward: number): BlockPos => ({
          x: cx + right * px + forward * fx,
          y: fy + up,
          z: cz + right * pz + forward * fz,
        });

        const wallPositions: BlockPos[] = [
          localToWorld(-1, 0, -1), localToWorld(0, 0, -1), localToWorld(1, 0, -1),
          localToWorld(-1, 1, -1), localToWorld(0, 1, -1), localToWorld(1, 1, -1),
          localToWorld(-1, 0, 0), localToWorld(1, 0, 0),
          localToWorld(-1, 1, 0), localToWorld(1, 1, 0),
          localToWorld(-1, 0, 1), localToWorld(1, 0, 1),
          localToWorld(-1, 1, 1), localToWorld(1, 1, 1),
        ];
        const roofPositions: BlockPos[] = [
          localToWorld(0, 2, -1),
          localToWorld(-1, 2, 0),
          localToWorld(1, 2, 0),
          localToWorld(0, 2, 0),
          localToWorld(0, 2, 1),
          localToWorld(-1, 2, -1),
          localToWorld(1, 2, -1),
          localToWorld(-1, 2, 1),
          localToWorld(1, 2, 1),
        ];

        const walkSightOk = hasClearWalkSight(bot, origin, standOutside);
        const doorPos = localToWorld(0, 0, 1);
        const floorPositions: BlockPos[] = [];
        for (let dx = -1; dx <= 1; dx += 1) {
          for (let dz = -1; dz <= 1; dz += 1) {
            floorPositions.push({ x: cx + dx, y: fy - 1, z: cz + dz });
          }
        }
        if (
          isProtectedPos &&
          (wallPositions.some(isProtectedPos) ||
            roofPositions.some(isProtectedPos) ||
            floorPositions.some(isProtectedPos) ||
            clearWithDoorOutside.some(isProtectedPos) ||
            isProtectedPos(doorPos) ||
            isProtectedPos({ x: doorPos.x, y: doorPos.y + 1, z: doorPos.z }) ||
            isProtectedPos({ x: cx, y: fy + 1, z: cz }))
        ) {
          continue;
        }
        const score =
          distanceTo(origin, standOutside) +
          Math.abs(dyOff) * 1.5 +
          (walkSightOk ? 0 : 4) +
          (ledgeCheck.isLedge ? 100 : 0);

        if (bestForCenter === null || score < bestForCenter.score) {
          const flatZoneBounds = computeShelterZoneBounds(
            [
              ...wallPositions,
              ...roofPositions,
              ...floorPositions,
              doorPos,
              { x: doorPos.x, y: doorPos.y + 1, z: doorPos.z },
              center,
            ],
            'temp_shelter_hut',
          );
          bestForCenter = {
            score,
            result: {
              found: true,
              center,
              outsidePos: standOutside,
              insidePos: { x: cx + 0.5, y: fy, z: cz + 0.5 },
              doorPos,
              interiorTorchPos: { x: cx, y: fy + 1, z: cz },
              clearPositions: clearWithDoorOutside,
              wallPositions,
              roofPositions,
              ...(flatZoneBounds !== undefined ? { zoneBounds: flatZoneBounds } : {}),
            },
          };
        }
      }
      if (bestForCenter !== null) {
        ranked.push(bestForCenter);
        if (bestForCenter.score < minScore) minScore = bestForCenter.score;
      }
    }
  }

  const packed = selectSpacedAlternatives(ranked, 3);
  if (packed !== null) {
    return {
      ...packed.primary,
      ...(packed.alternatives.length > 0 ? { alternatives: packed.alternatives } : {}),
    };
  }

  const blockedReason = sawPlayerStructure
    ? 'player_structure_nearby'
    : sawUnloaded
      ? 'unloaded_terrain'
      : undefined;
  return {
    found: false,
    blockedByPlayerStructure: sawPlayerStructure,
    ...(blockedReason ? { blockedReason } : {}),
    ...(firstBlockedName ? { blockedStructureName: firstBlockedName } : {}),
    ...(firstBlockedPos ? { blockedStructurePos: firstBlockedPos } : {}),
  };
}

/**
 * 一次性只读侦测玩家周边建筑、山体洞穴与平地 3x3 小屋可行方案，供 `build_temp_shelter` 轻量消费。
 */
export function inspectShelterArea(
  bot: McBotLike,
  options: {
    readonly searchRadius?: number;
    readonly allowStoneBurrow?: boolean;
    readonly pickaxeTier?: number;
    readonly playerStructureBuffer?: number;
    readonly ignoreDanger?: boolean;
    readonly allowUnloadedOuterRing?: boolean;
    readonly ignoreLowDurability?: boolean;
    readonly isSelfPlaced?: SelfPlacedChecker;
    readonly checkWithinRadius?: RadiusChecker;
    readonly isProtectedPos?: (pos: BlockPos) => boolean;
  },
): ShelterAreaInspection {
  const selfPos = bot.entity?.position ?? { x: 0, y: 64, z: 0 };
  const radius = Math.max(4, Math.min(24, Math.floor(options.searchRadius ?? 14)));
  const pickaxeTier =
    typeof options.pickaxeTier === 'number' && Number.isFinite(options.pickaxeTier)
      ? options.pickaxeTier
      : detectBotPickaxeTier(bot, options.ignoreLowDurability === true);
  const effectiveBuffer =
    options.ignoreDanger === true
      ? 0
      : Math.max(0, Math.min(12, Math.floor(options.playerStructureBuffer ?? 8)));
  const areaOptions: ShelterSiteScanOptions = {
    playerStructureBuffer: effectiveBuffer,
    ignoreDanger: options.ignoreDanger === true,
    allowUnloadedOuterRing: options.allowUnloadedOuterRing === true,
  };
  const protectedChecker = options.ignoreDanger === true ? undefined : options.isProtectedPos;
  const playerStructureNearby = checkPlayerStructureArea(
    bot,
    selfPos,
    Math.min(effectiveBuffer, radius),
    options.isSelfPlaced,
    { allowUnloadedOuterRing: options.allowUnloadedOuterRing === true },
  );
  const burrow = scanHillsideBurrowCandidate(
    bot,
    selfPos,
    radius,
    options.allowStoneBurrow === true,
    options.isSelfPlaced,
    options.checkWithinRadius,
    pickaxeTier,
    protectedChecker,
    areaOptions,
  );
  const flatHut = scanFlatHutSite(
    bot,
    selfPos,
    radius,
    options.isSelfPlaced,
    options.checkWithinRadius,
    protectedChecker,
    areaOptions,
  );
  return {
    playerStructureNearby,
    burrow,
    flatHut,
  };
}
