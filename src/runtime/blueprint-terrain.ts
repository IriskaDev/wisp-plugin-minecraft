/**
 * 建筑小脑专用的实测近场地形快照采样器（`sampleBlueprintTerrain`）。
 *
 * 核心职责：
 *   1. 严格区分三类实景实体：
 *      - `editable_terrain`：自然地表与地形（泥土/草/石/沙/原木/树叶/水）——明确标注完全可因地制宜、也可挖平/填方/削坡/引水修整，绝非禁止破坏区；
 *      - `own_structures`：实体自身已留档蓝图与近场自放方块——可扩建、衔接或重规划；
 *      - `protected_player_blocks`：真正非自建的玩家建筑/箱炉床耕地——唯一严禁破坏与占用的禁区；
 *   2. 严格区分静态真水源 (`water` + `metadata===0`, 符号 `~`) 与流动水 (`flowing_water` / `metadata>0`, 符号 `≈`)，防止小脑误以为流出来的水能直接浇地。
 */

import type { BlockPos, McBlockView, McBotLike } from '../primitives/world.js';
import { toVec3 } from '../primitives/world.js';
import { isWaterSourceBlock, type BlueprintSpec } from './blueprint-store.js';
import { isProtectedPlayerStructureName, normalizeMcBlockName } from './supervisor.js';

export interface TerrainProbeBlock {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly name: string;
  readonly waterSource?: boolean;
  readonly category: 'editable_terrain' | 'own_structure' | 'protected_player_block';
}

export interface BlueprintTerrainSnapshot {
  readonly anchor: BlockPos;
  readonly radius: number;
  readonly minY: number;
  readonly maxY: number;
  readonly waterSources: readonly BlockPos[];
  readonly flowingWaterSamples: readonly BlockPos[];
  readonly ownStructures: readonly {
    readonly id: string;
    readonly label: string;
    readonly status: string;
    readonly min: BlockPos;
    readonly max: BlockPos;
  }[];
  readonly protectedPlayerBlocks: readonly {
    readonly x: number;
    readonly y: number;
    readonly z: number;
    readonly name: string;
  }[];
  readonly totalProtectedCount: number;
  readonly unloadedColumns: number;
  readonly workerTerrain: {
    readonly anchor: BlockPos;
    readonly radius: number;
    readonly minY: number;
    readonly maxY: number;
    readonly surfaceYMap: Readonly<Record<string, number>>;
    readonly voxelMap: Readonly<Record<string, string>>;
    readonly protectedKeys: readonly string[];
    readonly waterSourceKeys: readonly string[];
  };
  readonly renderedPrompt: string;
}

const AIR_OR_NON_TERRAIN = new Set(['air', 'cave_air', 'void_air']);
const FOLIAGE_IGNORE_SURFACE = new Set([
  'air',
  'cave_air',
  'void_air',
  'short_grass',
  'tall_grass',
  'grass',
  'fern',
  'large_fern',
  'dead_bush',
  'dandelion',
  'poppy',
  'azure_bluet',
  'oxeye_daisy',
  'cornflower',
  'lily_of_the_valley',
  'pink_petals',
  'snow',
  'vine',
  'leaf_litter',
  'wildflowers',
]);

const NATURAL_CANOPY_EXACT = new Set([
  'moss_block',
  'azalea',
  'flowering_azalea',
  'brown_mushroom_block',
  'red_mushroom_block',
  'mushroom_stem',
  'mangrove_roots',
  'muddy_mangrove_roots',
]);

function isNaturalCanopyBlock(norm: string): boolean {
  return (
    norm.endsWith('_leaves') ||
    norm.endsWith('_log') ||
    norm.endsWith('_wood') ||
    NATURAL_CANOPY_EXACT.has(norm)
  );
}

function safeBlockAt(bot: McBotLike, pos: BlockPos): McBlockView | null {
  try {
    return bot.blockAt(toVec3(bot, pos)) ?? null;
  } catch {
    return null;
  }
}

function surfaceGlyphFor(
  blk: McBlockView | null,
  category: 'editable' | 'own' | 'protected' | 'unloaded',
): string {
  if (category === 'unloaded' || blk === null) return '?';
  if (category === 'protected') return 'P';
  if (category === 'own') return 'B';
  const n = normalizeMcBlockName(blk.name);
  if (isWaterSourceBlock(blk)) return '~';
  if (n === 'water' || n === 'flowing_water') return '≈';
  if (n === 'lava' || n === 'flowing_lava') return '!';
  if (n.endsWith('_log') || n.endsWith('_leaves')) return 't';
  if (n === 'sand' || n === 'red_sand' || n === 'gravel' || n === 'clay') return 'd';
  if (
    n === 'stone' ||
    n === 'cobblestone' ||
    n === 'andesite' ||
    n === 'diorite' ||
    n === 'granite' ||
    n === 'deepslate' ||
    n.endsWith('_ore')
  ) {
    return 's';
  }
  return 'g';
}

export function classifyLiveBlock(
  pos: BlockPos,
  blk: McBlockView,
  opts: {
    readonly isSelfPlaced?: (pos: BlockPos, name: string) => boolean;
    readonly ownBlueprintKeys?: ReadonlySet<string>;
    readonly isProtectedPlayerBlock?: (pos: BlockPos, name: string) => boolean;
  },
): 'editable_terrain' | 'own_structure' | 'protected_player_block' {
  const name = normalizeMcBlockName(blk.name);
  const k = `${pos.x},${pos.y},${pos.z}`;
  if (opts.ownBlueprintKeys?.has(k) || opts.isSelfPlaced?.(pos, name) === true) {
    return 'own_structure';
  }
  if (opts.isProtectedPlayerBlock) {
    if (opts.isProtectedPlayerBlock(pos, name)) {
      return 'protected_player_block';
    }
    return 'editable_terrain';
  }
  if (isProtectedPlayerStructureName(name)) {
    return 'protected_player_block';
  }
  return 'editable_terrain';
}

export function collectOwnBlueprintBlockKeys(specs: readonly BlueprintSpec[]): Set<string> {
  const keys = new Set<string>();
  for (const bp of specs) {
    for (const b of bp.blocks) {
      keys.add(`${b.x},${b.y},${b.z}`);
      if (b.role === 'door') {
        keys.add(`${b.x},${b.y + 1},${b.z}`);
      }
    }
  }
  return keys;
}

export function sampleBlueprintTerrain(input: {
  readonly bot: McBotLike | null | undefined;
  readonly anchor: BlockPos;
  readonly radius?: number;
  readonly ownBlueprints?: readonly BlueprintSpec[];
  readonly isSelfPlaced?: (pos: BlockPos, blockName?: string | null) => boolean;
  readonly isProtectedPlayerBlock?: (pos: BlockPos, blockName: string) => boolean;
  readonly inventoryCounts?: ReadonlyMap<string, number>;
}): BlueprintTerrainSnapshot {
  const radius = Math.max(4, Math.min(24, Math.floor(input.radius ?? 12)));
  const anchor: BlockPos = {
    x: Math.floor(input.anchor.x),
    y: Math.floor(input.anchor.y),
    z: Math.floor(input.anchor.z),
  };
  const minY = anchor.y - 4;
  const maxY = anchor.y + 8;
  const bot = input.bot ?? null;
  const hasBot = Boolean(bot && typeof bot.blockAt === 'function');

  const ownBlueprintKeys = collectOwnBlueprintBlockKeys(input.ownBlueprints ?? []);
  const ownStructures = (input.ownBlueprints ?? []).map((bp) => ({
    id: bp.id,
    label: bp.label,
    status: bp.status,
    min: bp.bounds.min,
    max: bp.bounds.max,
  }));

  const surfaceYMap: Record<string, number> = {};
  const voxelMap: Record<string, string> = {};
  const protectedKeys: string[] = [];
  const waterSourceKeys: string[] = [];
  const waterSources: BlockPos[] = [];
  const flowingWaterSamples: BlockPos[] = [];
  const protectedPlayerBlocks: { x: number; y: number; z: number; name: string }[] = [];
  let totalProtectedCount = 0;
  let unloadedColumns = 0;

  const heightRows: string[] = [];
  const matRows: string[] = [];

  for (let dz = -radius; dz <= radius; dz++) {
    const z = anchor.z + dz;
    const hCells: string[] = [];
    let mRow = '';

    for (let dx = -radius; dx <= radius; dx++) {
      const x = anchor.x + dx;
      let columnLoaded = false;
      let topSolidY: number | null = null;
      let topBlk: McBlockView | null = null;
      let topCat: 'editable' | 'own' | 'protected' = 'editable';
      let hasCanopyAbove = false;
      let fallbackCanopyY: number | null = null;
      let fallbackCanopyBlk: McBlockView | null = null;

      if (hasBot) {
        for (let y = maxY; y >= minY; y--) {
          const p = { x, y, z };
          const blk = safeBlockAt(bot!, p);
          if (blk === null) continue;
          columnLoaded = true;
          const norm = normalizeMcBlockName(blk.name);
          if (AIR_OR_NON_TERRAIN.has(norm)) continue;

          voxelMap[`${x},${y},${z}`] = norm;
          const cat = classifyLiveBlock(p, blk, {
            ...(input.isSelfPlaced !== undefined ? { isSelfPlaced: input.isSelfPlaced } : {}),
            ownBlueprintKeys,
            ...(input.isProtectedPlayerBlock !== undefined
              ? { isProtectedPlayerBlock: input.isProtectedPlayerBlock }
              : {}),
          });
          if (cat === 'protected_player_block') {
            protectedKeys.push(`${x},${y},${z}`);
            totalProtectedCount += 1;
            if (protectedPlayerBlocks.length < 48) {
              protectedPlayerBlocks.push({ x, y, z, name: norm });
            }
          }
          if (isWaterSourceBlock(blk)) {
            waterSourceKeys.push(`${x},${y},${z}`);
            if (waterSources.length < 32) waterSources.push(p);
          } else if (norm === 'water' || norm === 'flowing_water') {
            if (flowingWaterSamples.length < 24) flowingWaterSamples.push(p);
          }

          if (topSolidY === null && !FOLIAGE_IGNORE_SURFACE.has(norm)) {
            if (cat === 'editable_terrain' && isNaturalCanopyBlock(norm)) {
              hasCanopyAbove = true;
              if (fallbackCanopyY === null) {
                fallbackCanopyY = y;
                fallbackCanopyBlk = blk;
              }
              continue;
            }
            topSolidY = y;
            topBlk = blk;
            topCat = cat === 'protected_player_block' ? 'protected' : cat === 'own_structure' ? 'own' : 'editable';
          }
        }
      }

      const effectiveTopY = topSolidY ?? fallbackCanopyY;
      const effectiveTopBlk = topBlk ?? fallbackCanopyBlk;
      const effectiveTopCat: 'editable' | 'own' | 'protected' = topSolidY !== null ? topCat : 'editable';

      if (!columnLoaded) {
        unloadedColumns += 1;
        hCells.push(' ?');
        mRow += '?';
      } else if (effectiveTopY === null) {
        hCells.push('--');
        mRow += '.';
      } else {
        surfaceYMap[`${x},${z}`] = effectiveTopY;
        const relY = effectiveTopY - anchor.y;
        const relStr = relY >= 0 ? `+${relY}` : `${relY}`;
        hCells.push(relStr.length <= 2 ? relStr.padStart(2, ' ') : relY > 9 ? '+^' : '-v');
        let glyph = surfaceGlyphFor(effectiveTopBlk, effectiveTopCat);
        if (effectiveTopCat === 'editable' && hasCanopyAbove && glyph !== '~' && glyph !== '≈' && glyph !== '!') {
          glyph = 't';
        }
        mRow += glyph;
      }
    }

    heightRows.push(`z=${String(z).padStart(4, ' ')} | ${hCells.join(' ')}`);
    matRows.push(`z=${String(z).padStart(4, ' ')} | ${mRow}`);
  }

  const invEntries: string[] = [];
  if (input.inventoryCounts) {
    for (const [k, v] of [...input.inventoryCounts.entries()].sort((a, b) => b[1] - a[1])) {
      if (v > 0) invEntries.push(`${k}×${v}`);
      if (invEntries.length >= 28) break;
    }
  }

  const ownSummary =
    ownStructures.length > 0
      ? ownStructures
          .slice(0, 8)
          .map(
            (s) =>
              `  - ${s.id}「${s.label}」(${s.status}) [${s.min.x}..${s.max.x}, ${s.min.y}..${s.max.y}, ${s.min.z}..${s.max.z}]`,
          )
          .join('\n')
      : '  - 无';

  const protSummary =
    protectedPlayerBlocks.length > 0
      ? protectedPlayerBlocks
          .slice(0, 16)
          .map((b) => `(${b.x},${b.y},${b.z}:${b.name})`)
          .join(', ') + (totalProtectedCount > 16 ? ` ...共${totalProtectedCount}格` : '')
      : '无（近场未发现受保护的玩家建筑/容器）';

  const renderedPrompt = [
    `[实测近场地形快照（锚点 ${anchor.x},${anchor.y},${anchor.z}，半径 ±${radius} 格，Y=${minY}..${maxY}）]`,
    `★ 重要产权说明：`,
    `  1. editable_terrain（矩阵中的 g/s/d/t/~/≈）全部是自然地形或自然植被/水流，**完全可自由挖平、削坡、填坑、筑台、引水或清除（用 reservedAir reason:"terrain_clear" 指定要铲平的格）**，绝不是禁拆禁挖区！`,
    `  2. own_structures（B）是实体自己已有的蓝图建筑，可衔接或改造。`,
    `  3. protected_player_blocks（P）是唯一不可触碰的玩家受保护建筑/容器坐标，禁止写入 blocks 或 reservedAir。`,
    ``,
    `1) 地表高程相对锚点 Y=${anchor.y} 矩阵（西x=${anchor.x - radius} -> 东x=${anchor.x + radius}；树冠/树干列已自动穿透至实测地面高度）:`,
    ...heightRows,
    ``,
    `2) 地表分类与水源矩阵（图例: g草土 s石 d沙砾 t林冠覆盖[高程已取林下地面] ~真静态水源[meta=0] ≈流动水[不可充当农田水源!] B己方建筑 P玩家禁区 ?未加载）:`,
    ...matRows,
    ``,
    `3) 水源实况：`,
    `  - 静态真水源格数=${waterSources.length}${waterSources.length > 0 ? `，示例: ${waterSources.slice(0, 8).map((p) => `(${p.x},${p.y},${p.z})`).join(', ')}` : '（若要建农田须自备水桶在蓝图内放 role:"water" 静态水源！）'}`,
    `  - 流动水格数=${flowingWaterSamples.length}${flowingWaterSamples.length > 0 ? '（警告：流动水不能直接算有效水源，勿紧挨流水零散开田）' : ''}`,
    ``,
    `4) own_structures（己方已留档建筑）:`,
    ownSummary,
    ``,
    `5) protected_player_blocks（唯一禁碰坐标样本；完整三维聚类与非蓝图人造物清单见上方「周边已知人造物与禁动区」汇总）: ${protSummary}`,
    ``,
    `6) 当前随身已有材料参考（仅作取材便利参考，绝不限制建造规模或配材，缺料伙伴会自动采集/合成）: ${invEntries.length > 0 ? invEntries.join(', ') : '未读取或为空'}`,
  ].join('\n');

  return {
    anchor,
    radius,
    minY,
    maxY,
    waterSources,
    flowingWaterSamples,
    ownStructures,
    protectedPlayerBlocks,
    totalProtectedCount,
    unloadedColumns,
    workerTerrain: {
      anchor,
      radius,
      minY,
      maxY,
      surfaceYMap,
      voxelMap,
      protectedKeys,
      waterSourceKeys,
    },
    renderedPrompt,
  };
}
