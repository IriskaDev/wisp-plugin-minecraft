/**
 * 人工建筑方块与村落线索判定纯叶子模块（无感知环依赖）。
 */

import { normalizeMcBlockName } from '../runtime/supervisor.js';

export const BUILDING_SEED_EXACT: ReadonlySet<string> = new Set([
  'glass',
  'glass_pane',
  'cut_sandstone',
  'smooth_sandstone',
  'chiseled_sandstone',
  'cut_red_sandstone',
  'smooth_red_sandstone',
  'cobblestone_wall',
  'mossy_cobblestone_wall',
  'stone_brick_wall',
  'crafting_table',
  'furnace',
  'blast_furnace',
  'smoker',
  'chest',
  'trapped_chest',
  'barrel',
  'bell',
  'composter',
  'lectern',
  'loom',
  'stonecutter',
  'fletching_table',
  'cartography_table',
  'smithing_table',
  'grindstone',
  'brewing_stand',
  'bookshelf',
  'cauldron',
  'water_cauldron',
  'iron_bars',
  'hay_block',
]);

export const BUILDING_SUPPORT_EXACT: ReadonlySet<string> = new Set([
  'cobblestone',
  'mossy_cobblestone',
  'sandstone',
  'red_sandstone',
  'smooth_stone',
  'terracotta',
  'white_terracotta',
  'yellow_terracotta',
  'orange_terracotta',
  'light_gray_terracotta',
]);

export const VILLAGE_CLUE_EXACT: ReadonlySet<string> = new Set([
  'dirt_path',
  'farmland',
  'wheat',
  'carrots',
  'potatoes',
  'beetroots',
  'bell',
  'hay_block',
]);

/** 判定方块名是否为明确的人工建筑种子（排除自然地表、树干树叶、村道农田与苔藓地毯）。 */
export function isBuildingSeedBlockName(rawName: string | null | undefined): boolean {
  const n = normalizeMcBlockName(rawName);
  if (n === '' || n === 'moss_carpet' || n === 'pale_moss_carpet') return false;
  if (BUILDING_SEED_EXACT.has(n)) return true;
  if (
    n.endsWith('_planks') ||
    n.endsWith('_stairs') ||
    n.endsWith('_slab') ||
    n.endsWith('_door') ||
    n.endsWith('_bed') ||
    n.endsWith('_stained_glass') ||
    n.endsWith('_stained_glass_pane') ||
    n.endsWith('_bricks') ||
    n.endsWith('_fence') ||
    n.endsWith('_fence_gate') ||
    n.endsWith('_carpet')
  ) {
    return true;
  }
  if (n.startsWith('stripped_') && (n.endsWith('_log') || n.endsWith('_wood'))) {
    return true;
  }
  return false;
}

/** 判定方块名是否为纯粹圆石建筑种子（需在聚栋阶段满足人工体量门槛才成栋，避免零散碎石误判）。 */
export function isCobblestoneStructureSeedName(rawName: string | null | undefined): boolean {
  const n = normalizeMcBlockName(rawName);
  return n === 'cobblestone' || n === 'cobbled_deepslate';
}

/** 判定方块名是否为常用于房屋承重墙体/柱子的附属建材（仅配合邻近种子识别，不单独成屋）。 */
export function isBuildingSupportBlockName(rawName: string | null | undefined): boolean {
  const n = normalizeMcBlockName(rawName);
  if (n === '') return false;
  if (BUILDING_SUPPORT_EXACT.has(n)) return true;
  return n.endsWith('_log') && !n.startsWith('stripped_');
}

/** 判定方块名是否为窗户透光方块（玻璃 / 玻璃板 / 染色玻璃）。 */
export function isBuildingWindowBlockName(rawName: string | null | undefined): boolean {
  const n = normalizeMcBlockName(rawName);
  return (
    n === 'glass' ||
    n === 'glass_pane' ||
    n.endsWith('_stained_glass') ||
    n.endsWith('_stained_glass_pane')
  );
}

/** 判定方块名是否为村落农田/村道/广场线索（`bell`/`hay_block` 同时作为建筑种子与村落线索）。 */
export function isVillageClueBlockName(rawName: string | null | undefined): boolean {
  const n = normalizeMcBlockName(rawName);
  return VILLAGE_CLUE_EXACT.has(n);
}
