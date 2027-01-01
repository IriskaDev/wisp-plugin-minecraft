/**
 * 建筑设计师专属「内存虚拟创造沙盘」（`BlueprintSiteSandbox`）。
 *
 * 核心能力：
 *   1. 大范围场地与邻近旧建筑打包：启动设计/改建时一次性从主服快照锚点周边（动态半径 20~32 格）
 *      的真实地形、水面、河床、树冠、玩家受保护建筑与周边已有蓝图的实景方块（含玩家手改部分）；
 *   2. 虚拟创造叠加层：把设计草稿的 `blocks`、`reservedAir`（含 `terrain_clear`）叠加到实景沙盘上，
 *      自动补全门的上半格、床头格，以及墙/栅栏/玻璃板/楼梯转角的 MC 原版邻接状态；
 *   3. 零损耗平面切割透视（`SlicePlane[]`）：按 X/Y/Z 轴正交平面叠加切割、单条撤回或一键全部还原，
 *      全程只做读时过滤、绝不修改任何蓝图或主服方块；
 *   4. 零拷贝接入 `MinecraftVisionService`：通过 `createVirtualBotView()` 直接喂给同一套 WebGL2 真贴图渲染引擎。
 */

import type { Bot } from 'mineflayer';
import type { BlockPos, McBlockView, McBotLike } from '../primitives/world.js';
import { toVec3 } from '../primitives/world.js';
import type { BlockPropertyMap } from '../vision/mc-model-loader.js';
import type { VisionBlockHighlight } from '../vision/types.js';
import {
  isBuildingSeedBlockName,
  isBuildingSupportBlockName,
} from '../perception/building-blocks.js';
import {
  isExemptByRenovateZones,
  isWaterSourceBlock,
  normalizeBlueprintNoTouchZones,
  normalizeBlueprintRenovateZones,
  type BlueprintBlockSpec,
  type BlueprintNoTouchZone,
  type BlueprintSpec,
} from './blueprint-store.js';
import {
  classifyLiveBlock,
  collectOwnBlueprintBlockKeys,
} from './blueprint-terrain.js';
import { normalizeMcBlockName } from './supervisor.js';

export type SliceAxis = 'x' | 'y' | 'z';
export type SliceOp = '>' | '>=' | '<' | '<=';

export interface SandboxSlicePlane {
  readonly id: string;
  readonly axis: SliceAxis;
  readonly op: SliceOp;
  readonly value: number;
  readonly label?: string;
}

export interface SandboxLiveVoxel {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly name: string;
  readonly properties: BlockPropertyMap;
  readonly waterSource: boolean;
  readonly skyLight: number | null;
  readonly blockLight: number | null;
  readonly category: 'editable_terrain' | 'own_structure' | 'protected_player_block';
}

export interface SandboxNeighborBlueprint {
  readonly id: string;
  readonly label: string;
  readonly status: string;
  readonly bounds: BlueprintSpec['bounds'];
  readonly distanceBlocks: number;
  readonly direction: string;
  readonly blockCount: number;
  readonly liveBlockCountInSandbox: number;
  readonly dominantMaterials: readonly string[];
}

export interface SandboxExternalStructure {
  readonly id: string;
  readonly label: string;
  readonly bounds: { readonly min: BlockPos; readonly max: BlockPos };
  readonly center: BlockPos;
  readonly blockCount: number;
  readonly protectedBlockCount: number;
  readonly distanceBlocks: number;
  readonly direction: string;
  readonly dominantMaterials: readonly string[];
  readonly functionalBlocks: readonly string[];
  readonly isProtected: boolean;
}

export interface BlueprintKnownFacilityRef {
  readonly source:
    | 'protected_zone'
    | 'world_ledger_base'
    | 'world_ledger_shelter'
    | 'world_ledger_container'
    | 'visible_building'
    | 'world_note';
  readonly id?: string;
  readonly label: string;
  readonly kind: string;
  readonly bounds?: { readonly min: BlockPos; readonly max: BlockPos };
  readonly position?: BlockPos;
  readonly distanceBlocks?: number;
  readonly direction?: string;
  readonly detail?: string;
  readonly isProtected: boolean;
}

export interface SandboxBounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
  readonly minZ: number;
  readonly maxZ: number;
}

export interface VirtualBotViewOptions {
  readonly includeTerrain?: boolean;
  readonly showDiff?: boolean;
  readonly applySlices?: boolean;
}

const AIR_NAMES = new Set(['air', 'cave_air', 'void_air']);
const FOLIAGE_IGNORE = new Set([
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

function key3(x: number, y: number, z: number): string {
  return `${x},${y},${z}`;
}

function key2(x: number, z: number): string {
  return `${x},${z}`;
}

function isNaturalCanopy(norm: string): boolean {
  return (
    norm.endsWith('_leaves') ||
    norm.endsWith('_log') ||
    norm.endsWith('_wood') ||
    norm === 'moss_block' ||
    norm === 'azalea' ||
    norm === 'flowering_azalea'
  );
}

function isWaterBlockName(norm: string): boolean {
  return norm === 'water' || norm === 'flowing_water';
}

function readLiveProperties(blk: McBlockView): BlockPropertyMap {
  try {
    const raw =
      typeof blk.getProperties === 'function'
        ? blk.getProperties()
        : (blk as unknown as { readonly properties?: Record<string, unknown> }).properties;
    if (raw === undefined || raw === null || typeof raw !== 'object') return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (v !== undefined && v !== null) out[k] = String(v);
    }
    return out;
  } catch {
    return {};
  }
}

function readOptionalNumberField(obj: unknown, key: string): number | null {
  if (obj === null || obj === undefined || typeof obj !== 'object') return null;
  const v = Reflect.get(obj as object, key);
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** Parse footprint hints like `"28x9"`, `"14×12×8"`, `"长24宽7"` into an estimated half-span. */
export function parseFootprintHalfSpan(hint?: string): number {
  if (typeof hint !== 'string' || hint.trim() === '') return 12;
  const nums = [...hint.matchAll(/\d+/g)]
    .map((m) => Number(m[0]))
    .filter((n) => Number.isFinite(n) && n >= 2 && n <= 128);
  if (nums.length === 0) return 12;
  const maxDim = Math.max(...nums);
  return Math.max(10, Math.min(28, Math.ceil(maxDim * 0.65) + 4));
}

function boxDistance2D(
  a: { readonly minX: number; readonly maxX: number; readonly minZ: number; readonly maxZ: number },
  b: { readonly minX: number; readonly maxX: number; readonly minZ: number; readonly maxZ: number },
): number {
  const dx = a.maxX < b.minX ? b.minX - a.maxX : b.maxX < a.minX ? a.minX - b.maxX : 0;
  const dz = a.maxZ < b.minZ ? b.minZ - a.maxZ : b.maxZ < a.minZ ? a.minZ - b.maxZ : 0;
  return Math.hypot(dx, dz);
}

function describeDirectionFrom(from: BlockPos, to: BlockPos): string {
  const dx = to.x - from.x;
  const dz = to.z - from.z;
  const ns = dz < -2 ? '北' : dz > 2 ? '南' : '';
  const ew = dx > 2 ? '东' : dx < -2 ? '西' : '';
  if (ns === '' && ew === '') return '原地/重叠';
  return `${ew}${ns}侧`;
}

function facingOffset(facing: string): readonly [number, number] {
  switch (facing) {
    case 'north':
      return [0, -1];
    case 'south':
      return [0, 1];
    case 'east':
      return [1, 0];
    case 'west':
      return [-1, 0];
    default:
      return [0, -1];
  }
}

function oppositeFacing(facing: string): string {
  switch (facing) {
    case 'north':
      return 'south';
    case 'south':
      return 'north';
    case 'east':
      return 'west';
    case 'west':
      return 'east';
    default:
      return facing;
  }
}

function leftFacing(facing: string): string {
  switch (facing) {
    case 'north':
      return 'west';
    case 'west':
      return 'south';
    case 'south':
      return 'east';
    case 'east':
      return 'north';
    default:
      return 'west';
  }
}

function rightFacing(facing: string): string {
  switch (facing) {
    case 'north':
      return 'east';
    case 'east':
      return 'south';
    case 'south':
      return 'west';
    case 'west':
      return 'north';
    default:
      return 'east';
  }
}

function matchesSlice(x: number, y: number, z: number, s: SandboxSlicePlane): boolean {
  const coord = s.axis === 'x' ? x : s.axis === 'y' ? y : z;
  switch (s.op) {
    case '>':
      return coord > s.value;
    case '>=':
      return coord >= s.value;
    case '<':
      return coord < s.value;
    case '<=':
      return coord <= s.value;
  }
}

interface RawDraftVoxel {
  readonly name: string;
  readonly baseProps: Record<string, string>;
  readonly spec?: BlueprintBlockSpec;
}

function blueprintBlockToBaseProps(b: BlueprintBlockSpec): Record<string, string> {
  const name = normalizeMcBlockName(b.itemName);
  const props: Record<string, string> = {};
  if (b.facing) props['facing'] = b.facing;
  if (b.axis) props['axis'] = b.axis;
  if (b.face) props['face'] = b.face;
  if (name.endsWith('_slab')) {
    props['type'] = b.half === 'top' ? 'top' : 'bottom';
  } else if (name.endsWith('_door')) {
    props['half'] = 'lower';
    props['hinge'] = 'left';
    props['open'] = 'false';
  } else if (name.endsWith('_bed')) {
    props['part'] = 'foot';
  } else if (name.includes('lantern')) {
    props['hanging'] = b.half === 'top' ? 'true' : 'false';
  } else if (b.half) {
    props['half'] = b.half;
  }
  return props;
}

function isConnectableSolidFor(selfKind: 'wall' | 'fence' | 'pane', neighborName: string): boolean {
  if (AIR_NAMES.has(neighborName) || isWaterBlockName(neighborName) || neighborName === 'lava') {
    return false;
  }
  if (selfKind === 'wall') {
    if (neighborName.endsWith('_wall') || neighborName.endsWith('_fence_gate') || neighborName.endsWith('_pane') || neighborName === 'iron_bars') {
      return true;
    }
  } else if (selfKind === 'fence') {
    if (neighborName.endsWith('_fence') || neighborName.endsWith('_fence_gate')) return true;
  } else if (selfKind === 'pane') {
    if (neighborName.endsWith('_pane') || neighborName === 'iron_bars' || neighborName.endsWith('_wall')) return true;
  }
  // Connect to standard solid full blocks (exclude torches, carpets, doors, trapdoors, plants, slabs, stairs)
  if (
    neighborName.includes('torch') ||
    neighborName.includes('lantern') ||
    neighborName.endsWith('_carpet') ||
    neighborName.endsWith('_slab') ||
    neighborName.endsWith('_stairs') ||
    neighborName.endsWith('_door') ||
    neighborName.endsWith('_trapdoor') ||
    neighborName.endsWith('_bed') ||
    neighborName.endsWith('_button') ||
    neighborName.endsWith('_pressure_plate') ||
    neighborName.endsWith('_sign') ||
    neighborName.endsWith('_fence') ||
    neighborName.endsWith('_wall') ||
    neighborName.endsWith('_pane') ||
    neighborName === 'short_grass' ||
    neighborName === 'tall_grass' ||
    neighborName === 'fern' ||
    neighborName === 'sugar_cane' ||
    neighborName.includes('flower') ||
    neighborName.includes('sapling') ||
    neighborName.includes('leaves')
  ) {
    return false;
  }
  return true;
}

const FUNCTIONAL_STRUCTURE_EXACT = new Set([
  'chest',
  'trapped_chest',
  'barrel',
  'shulker_box',
  'ender_chest',
  'furnace',
  'blast_furnace',
  'smoker',
  'crafting_table',
  'brewing_stand',
  'enchanting_table',
  'anvil',
  'chipped_anvil',
  'damaged_anvil',
  'hopper',
  'dispenser',
  'dropper',
  'lectern',
  'loom',
  'cartography_table',
  'smithing_table',
  'stonecutter',
  'grindstone',
  'fletching_table',
  'beacon',
  'jukebox',
  'composter',
  'cauldron',
  'water_cauldron',
  'lava_cauldron',
  'powder_snow_cauldron',
  'bell',
  'bookshelf',
  'chiseled_bookshelf',
  'farmland',
  'lantern',
  'soul_lantern',
  'campfire',
  'soul_campfire',
]);

function isFunctionalStructureBlock(norm: string): boolean {
  if (FUNCTIONAL_STRUCTURE_EXACT.has(norm)) return true;
  return (
    norm.endsWith('_shulker_box') ||
    norm.endsWith('_bed') ||
    norm.endsWith('_door') ||
    norm.endsWith('_sign') ||
    norm.endsWith('_hanging_sign') ||
    norm.endsWith('_wall_sign') ||
    norm.endsWith('_wall_hanging_sign')
  );
}

function summarizeTopCounts(counts: ReadonlyMap<string, number>, limit: number): string[] {
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([name, cnt]) => `${name}×${cnt}`);
}

function isNearLeafCanopy(
  liveVoxels: ReadonlyMap<string, SandboxLiveVoxel>,
  x: number,
  y: number,
  z: number,
): boolean {
  for (let dy = 1; dy <= 5; dy += 1) {
    const up = liveVoxels.get(key3(x, y + dy, z));
    if (up && up.name.endsWith('_leaves')) return true;
    if (dy <= 4) {
      for (const [dx, dz] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ] as const) {
        const adj = liveVoxels.get(key3(x + dx, y + dy, z + dz));
        if (adj && adj.name.endsWith('_leaves')) return true;
      }
    }
  }
  return false;
}

function classifyExternalStructureLabel(
  matCounts: ReadonlyMap<string, number>,
  funcCounts: ReadonlyMap<string, number>,
): string {
  const hasAny = (pred: (n: string) => boolean): boolean => {
    for (const k of funcCounts.keys()) if (pred(k)) return true;
    return false;
  };
  const hasMat = (pred: (n: string) => boolean): boolean => {
    for (const k of matCounts.keys()) if (pred(k)) return true;
    return false;
  };
  if (hasAny((n) => n === 'cauldron' || n.endsWith('_cauldron'))) return '炼药锅/设施棚';
  if (hasAny((n) => n === 'chest' || n === 'trapped_chest' || n === 'barrel' || n.endsWith('_shulker_box') || n === 'ender_chest')) {
    if (hasAny((n) => n.endsWith('_bed') || n.endsWith('_door'))) return '玩家房屋/基地';
    return '容器/仓储区';
  }
  if (hasAny((n) => n === 'farmland')) return '耕地/农田';
  if (hasAny((n) => n.endsWith('_sign') || n.endsWith('_hanging_sign'))) {
    if (matCounts.size <= 2) return '告示牌/标记';
  }
  if (hasAny((n) => n.endsWith('_bed')) || (hasAny((n) => n.endsWith('_door')) && hasMat((n) => n.endsWith('_planks') || n.endsWith('_bricks') || n === 'glass' || n === 'glass_pane'))) {
    return '玩家房屋/建筑';
  }
  if (hasAny((n) => n === 'crafting_table' || n === 'furnace' || n === 'blast_furnace' || n === 'smoker' || n === 'anvil' || n.endsWith('_anvil') || n === 'enchanting_table' || n === 'brewing_stand')) {
    return '工坊/功能区';
  }
  let fenceCount = 0;
  for (const [k, v] of matCounts.entries()) {
    if (k.endsWith('_fence') || k.endsWith('_fence_gate') || k.endsWith('_wall')) fenceCount += v;
  }
  let totalBlocks = 0;
  for (const v of matCounts.values()) totalBlocks += v;
  if (fenceCount >= 4 && fenceCount >= totalBlocks * 0.5) return '围栏/畜牧圈';
  if (hasMat((n) => n.endsWith('_planks') || n.endsWith('_bricks') || n.endsWith('_stairs') || n.endsWith('_slab') || n === 'glass' || n === 'glass_pane')) {
    return '木石建筑/设施';
  }
  return '人工结构';
}

function posInsideBounds(
  pos: BlockPos,
  bounds: { readonly min: BlockPos; readonly max: BlockPos },
  margin = 0,
): boolean {
  return (
    pos.x >= bounds.min.x - margin &&
    pos.x <= bounds.max.x + margin &&
    pos.y >= bounds.min.y - margin &&
    pos.y <= bounds.max.y + margin &&
    pos.z >= bounds.min.z - margin &&
    pos.z <= bounds.max.z + margin
  );
}

export interface BlueprintSiteSandboxInit {
  readonly bot: McBotLike | null | undefined;
  readonly anchor: BlockPos;
  readonly footprintHint?: string;
  readonly existingSpec?: BlueprintSpec | null;
  readonly ownBlueprints?: readonly BlueprintSpec[];
  readonly currentBlueprintId?: string;
  readonly noTouchZones?: readonly BlueprintNoTouchZone[];
  readonly renovateZones?: readonly BlueprintNoTouchZone[];
  readonly knownFacilities?: readonly BlueprintKnownFacilityRef[];
  readonly isSelfPlaced?: (pos: BlockPos, blockName?: string | null) => boolean;
  readonly isProtectedPlayerBlock?: (pos: BlockPos, blockName: string) => boolean;
  readonly maxRadius?: number;
}

export class BlueprintSiteSandbox {
  readonly anchor: BlockPos;
  readonly bounds: SandboxBounds;
  readonly liveVoxels = new Map<string, SandboxLiveVoxel>();
  readonly surfaceYMap = new Map<string, number>();
  readonly waterSurfaceMap = new Map<string, number>();
  readonly riverbedMap = new Map<string, number>();
  readonly neighborBlueprints: readonly SandboxNeighborBlueprint[];
  readonly externalStructures: readonly SandboxExternalStructure[];
  readonly noTouchZones: readonly BlueprintNoTouchZone[];
  readonly renovateZones: readonly BlueprintNoTouchZone[];
  readonly knownFacilities: readonly BlueprintKnownFacilityRef[];
  readonly existingSpec: BlueprintSpec | null;
  readonly loadedColumnCount: number;
  readonly unloadedColumnCount: number;

  #draftSpec: BlueprintSpec | null = null;
  #draftVoxels = new Map<string, RawDraftVoxel>();
  #draftReservedAirKeys = new Set<string>();
  #existingBlockMap = new Map<string, BlueprintBlockSpec>();
  #slices: SandboxSlicePlane[] = [];
  #sliceSeq = 0;

  constructor(init: BlueprintSiteSandboxInit) {
    this.anchor = {
      x: Math.floor(init.anchor.x),
      y: Math.floor(init.anchor.y),
      z: Math.floor(init.anchor.z),
    };
    this.existingSpec = init.existingSpec ?? null;
    if (this.existingSpec !== null) {
      for (const b of this.existingSpec.blocks) {
        this.#existingBlockMap.set(key3(b.x, b.y, b.z), b);
      }
    }

    const maxRadius = Math.max(12, Math.min(34, Math.floor(init.maxRadius ?? 28)));
    const hintSpan = parseFootprintHalfSpan(init.footprintHint);
    const baseRadius = Math.max(22, Math.min(maxRadius, hintSpan + 6));

    this.noTouchZones = normalizeBlueprintNoTouchZones(init.noTouchZones);
    this.renovateZones = normalizeBlueprintRenovateZones(init.renovateZones);

    let minX = this.anchor.x - baseRadius;
    let maxX = this.anchor.x + baseRadius;
    let minZ = this.anchor.z - baseRadius;
    let maxZ = this.anchor.z + baseRadius;
    let minY = Math.max(-64, this.anchor.y - 10);
    let maxY = Math.min(319, this.anchor.y + 24);

    if (this.existingSpec !== null) {
      minX = Math.min(minX, this.existingSpec.bounds.min.x - 8);
      maxX = Math.max(maxX, this.existingSpec.bounds.max.x + 8);
      minZ = Math.min(minZ, this.existingSpec.bounds.min.z - 8);
      maxZ = Math.max(maxZ, this.existingSpec.bounds.max.z + 8);
      minY = Math.max(-64, Math.min(minY, this.existingSpec.bounds.min.y - 4));
      maxY = Math.min(319, Math.max(maxY, this.existingSpec.bounds.max.y + 10));
    }

    for (const z of [...this.noTouchZones, ...this.renovateZones]) {
      const dist = boxDistance2D(
        { minX, maxX, minZ, maxZ },
        { minX: z.min.x, maxX: z.max.x, minZ: z.min.z, maxZ: z.max.z },
      );
      if (dist <= 8) {
        minX = Math.max(this.anchor.x - maxRadius, Math.min(minX, z.min.x - 1));
        maxX = Math.min(this.anchor.x + maxRadius, Math.max(maxX, z.max.x + 1));
        minZ = Math.max(this.anchor.z - maxRadius, Math.min(minZ, z.min.z - 1));
        maxZ = Math.min(this.anchor.z + maxRadius, Math.max(maxZ, z.max.z + 1));
      }
    }

    // Detect nearby blueprints in the shared world store (within 32 blocks of target footprint)
    const targetBox = { minX, maxX, minZ, maxZ };
    const otherBps = (init.ownBlueprints ?? []).filter(
      (bp) => bp.id !== init.currentBlueprintId && bp.id !== this.existingSpec?.id,
    );
    const nearbyRaw: Array<{
      readonly bp: BlueprintSpec;
      readonly dist: number;
      readonly direction: string;
    }> = [];
    for (const bp of otherBps) {
      const dist = boxDistance2D(targetBox, {
        minX: bp.bounds.min.x,
        maxX: bp.bounds.max.x,
        minZ: bp.bounds.min.z,
        maxZ: bp.bounds.max.z,
      });
      if (dist <= 32) {
        const cx = Math.round((bp.bounds.min.x + bp.bounds.max.x) / 2);
        const cy = Math.round((bp.bounds.min.y + bp.bounds.max.y) / 2);
        const cz = Math.round((bp.bounds.min.z + bp.bounds.max.z) / 2);
        nearbyRaw.push({
          bp,
          dist: Math.round(dist * 10) / 10,
          direction: describeDirectionFrom(this.anchor, { x: cx, y: cy, z: cz }),
        });
        // Expand sandbox gently (capped to anchor ± maxRadius) so adjacent buildings & foundations are included
        minX = Math.max(this.anchor.x - maxRadius, Math.min(minX, bp.bounds.min.x - 2));
        maxX = Math.min(this.anchor.x + maxRadius, Math.max(maxX, bp.bounds.max.x + 2));
        minZ = Math.max(this.anchor.z - maxRadius, Math.min(minZ, bp.bounds.min.z - 2));
        maxZ = Math.min(this.anchor.z + maxRadius, Math.max(maxZ, bp.bounds.max.z + 2));
        minY = Math.max(-64, Math.min(minY, bp.bounds.min.y - 2));
        maxY = Math.min(319, Math.max(maxY, bp.bounds.max.y + 4));
      }
    }
    nearbyRaw.sort((a, b) => a.dist - b.dist);

    // Clamp final box to hard safety cap so initialization stays < ~30ms
    minX = Math.max(this.anchor.x - maxRadius, minX);
    maxX = Math.min(this.anchor.x + maxRadius, maxX);
    minZ = Math.max(this.anchor.z - maxRadius, minZ);
    maxZ = Math.min(this.anchor.z + maxRadius, maxZ);
    if (maxY - minY > 44) {
      maxY = Math.min(319, minY + 44);
    }

    this.bounds = { minX, maxX, minY, maxY, minZ, maxZ };

    // Snapshot live world blocks inside bounds
    const bot = init.bot ?? null;
    const hasBot = Boolean(bot && typeof bot.blockAt === 'function');
    const ownKeys = collectOwnBlueprintBlockKeys(init.ownBlueprints ?? []);
    let loadedCols = 0;
    let unloadedCols = 0;

    if (hasBot) {
      for (let z = minZ; z <= maxZ; z += 1) {
        for (let x = minX; x <= maxX; x += 1) {
          let colLoaded = false;
          let topGroundY: number | null = null;
          let fallbackCanopyY: number | null = null;
          let waterTopY: number | null = null;
          let bedY: number | null = null;

          for (let y = maxY; y >= minY; y -= 1) {
            const p = { x, y, z };
            let blk: McBlockView | null = null;
            try {
              blk = bot!.blockAt(toVec3(bot!, p)) ?? null;
            } catch {
              blk = null;
            }
            if (blk === null) continue;
            colLoaded = true;
            const norm = normalizeMcBlockName(blk.name);
            if (AIR_NAMES.has(norm)) continue;

            let cat = classifyLiveBlock(p, blk, {
              ...(init.isSelfPlaced !== undefined ? { isSelfPlaced: init.isSelfPlaced } : {}),
              ownBlueprintKeys: ownKeys,
              ...(init.isProtectedPlayerBlock !== undefined
                ? { isProtectedPlayerBlock: init.isProtectedPlayerBlock }
                : {}),
            });
            if (
              cat === 'protected_player_block' &&
              isExemptByRenovateZones(p, norm, {
                renovateZones: this.renovateZones,
                noTouchZones: this.noTouchZones,
                bot,
              })
            ) {
              cat = 'own_structure';
            }
            const waterSrc = isWaterSourceBlock(blk);
            this.liveVoxels.set(key3(x, y, z), {
              x,
              y,
              z,
              name: norm,
              properties: readLiveProperties(blk),
              waterSource: waterSrc,
              skyLight: readOptionalNumberField(blk, 'skyLight'),
              blockLight: readOptionalNumberField(blk, 'light'),
              category: cat,
            });

            if (isWaterBlockName(norm)) {
              if (waterTopY === null) waterTopY = y;
              if (topGroundY === null) topGroundY = y;
              continue;
            }

            if (!FOLIAGE_IGNORE.has(norm)) {
              if (cat === 'editable_terrain' && isNaturalCanopy(norm)) {
                if (fallbackCanopyY === null) fallbackCanopyY = y;
              } else {
                if (topGroundY === null) topGroundY = y;
                if (bedY === null) bedY = y;
              }
            }
          }

          if (colLoaded) {
            loadedCols += 1;
            const effSurface = topGroundY ?? fallbackCanopyY;
            if (effSurface !== null) this.surfaceYMap.set(key2(x, z), effSurface);
            if (waterTopY !== null) this.waterSurfaceMap.set(key2(x, z), waterTopY);
            if (bedY !== null) this.riverbedMap.set(key2(x, z), bedY);
          } else {
            unloadedCols += 1;
          }
        }
      }
    }

    this.loadedColumnCount = loadedCols;
    this.unloadedColumnCount = unloadedCols;

    // Count how many live blocks of each nearby blueprint are present in the sandbox
    this.neighborBlueprints = nearbyRaw.map(({ bp, dist, direction }) => {
      let liveCnt = 0;
      const matCounts = new Map<string, number>();
      for (const b of bp.blocks) {
        if (this.liveVoxels.has(key3(b.x, b.y, b.z))) liveCnt += 1;
        const m = normalizeMcBlockName(b.itemName);
        if (m !== '') matCounts.set(m, (matCounts.get(m) ?? 0) + 1);
      }
      return {
        id: bp.id,
        label: bp.label,
        status: bp.status,
        bounds: bp.bounds,
        distanceBlocks: dist,
        direction,
        blockCount: bp.blocks.length,
        liveBlockCountInSandbox: liveCnt,
        dominantMaterials: summarizeTopCounts(matCounts, 4),
      };
    });

    // 3D connected-component clustering of non-blueprint man-made structures / player builds in sandbox
    const candidateKeys = new Set<string>();
    const leafCache = new Map<string, boolean>();
    const isTreeTrunk = (v: SandboxLiveVoxel): boolean => {
      if (!v.name.endsWith('_log') && !v.name.endsWith('_wood')) return false;
      const colKey = key2(v.x, v.z);
      const cached = leafCache.get(colKey);
      if (cached !== undefined) return cached;
      let hasLeaf = false;
      for (let yy = v.y; yy <= this.bounds.maxY; yy += 1) {
        const up = this.liveVoxels.get(key3(v.x, yy, v.z));
        if (up && (up.name.endsWith('_log') || up.name.endsWith('_wood'))) {
          if (isNearLeafCanopy(this.liveVoxels, v.x, yy, v.z)) {
            hasLeaf = true;
            break;
          }
          continue;
        }
        break;
      }
      if (!hasLeaf) hasLeaf = isNearLeafCanopy(this.liveVoxels, v.x, v.y, v.z);
      leafCache.set(colKey, hasLeaf);
      return hasLeaf;
    };

    for (const [k, v] of this.liveVoxels.entries()) {
      if (v.category === 'own_structure') continue;
      if (v.category === 'protected_player_block' || isBuildingSeedBlockName(v.name)) {
        candidateKeys.add(k);
      }
    }

    // Two rounds of 6-neighbor bridging to pull in cobblestone walls and structural log pillars (skipping natural trees)
    for (let round = 0; round < 2; round += 1) {
      const additions: string[] = [];
      for (const ck of candidateKeys) {
        const cv = this.liveVoxels.get(ck);
        if (!cv) continue;
        for (const [dx, dy, dz] of [
          [1, 0, 0],
          [-1, 0, 0],
          [0, 1, 0],
          [0, -1, 0],
          [0, 0, 1],
          [0, 0, -1],
        ] as const) {
          const nk = key3(cv.x + dx, cv.y + dy, cv.z + dz);
          if (candidateKeys.has(nk)) continue;
          const nv = this.liveVoxels.get(nk);
          if (!nv || nv.category === 'own_structure') continue;
          if (!isBuildingSupportBlockName(nv.name)) continue;
          if ((nv.name.endsWith('_log') || nv.name.endsWith('_wood')) && isTreeTrunk(nv)) continue;
          additions.push(nk);
        }
      }
      if (additions.length === 0) break;
      for (const nk of additions) candidateKeys.add(nk);
    }

    const visited = new Set<string>();
    const rawClusters: SandboxExternalStructure[] = [];
    const anchorPt = { minX: this.anchor.x, maxX: this.anchor.x, minZ: this.anchor.z, maxZ: this.anchor.z };

    for (const startKey of candidateKeys) {
      if (visited.has(startKey)) continue;
      const startVoxel = this.liveVoxels.get(startKey);
      if (!startVoxel) continue;
      const queue: SandboxLiveVoxel[] = [startVoxel];
      visited.add(startKey);

      let minCX = startVoxel.x;
      let maxCX = startVoxel.x;
      let minCY = startVoxel.y;
      let maxCY = startVoxel.y;
      let minCZ = startVoxel.z;
      let maxCZ = startVoxel.z;
      let blockCount = 0;
      let protectedBlockCount = 0;
      const matCounts = new Map<string, number>();
      const funcCounts = new Map<string, number>();

      for (let qi = 0; qi < queue.length; qi += 1) {
        const cur = queue[qi]!;
        blockCount += 1;
        if (cur.category === 'protected_player_block') protectedBlockCount += 1;
        matCounts.set(cur.name, (matCounts.get(cur.name) ?? 0) + 1);
        if (isFunctionalStructureBlock(cur.name)) {
          funcCounts.set(cur.name, (funcCounts.get(cur.name) ?? 0) + 1);
        }
        if (cur.x < minCX) minCX = cur.x;
        if (cur.x > maxCX) maxCX = cur.x;
        if (cur.y < minCY) minCY = cur.y;
        if (cur.y > maxCY) maxCY = cur.y;
        if (cur.z < minCZ) minCZ = cur.z;
        if (cur.z > maxCZ) maxCZ = cur.z;

        for (let dx = -1; dx <= 1; dx += 1) {
          for (let dy = -1; dy <= 1; dy += 1) {
            for (let dz = -1; dz <= 1; dz += 1) {
              if (dx === 0 && dy === 0 && dz === 0) continue;
              const nk = key3(cur.x + dx, cur.y + dy, cur.z + dz);
              if (visited.has(nk) || !candidateKeys.has(nk)) continue;
              const nv = this.liveVoxels.get(nk);
              if (!nv) continue;
              visited.add(nk);
              queue.push(nv);
            }
          }
        }
      }

      if (protectedBlockCount < 1 && blockCount < 4) continue;
      const center: BlockPos = {
        x: Math.round((minCX + maxCX) / 2),
        y: Math.round((minCY + maxCY) / 2),
        z: Math.round((minCZ + maxCZ) / 2),
      };
      const dist =
        Math.round(boxDistance2D(anchorPt, { minX: minCX, maxX: maxCX, minZ: minCZ, maxZ: maxCZ }) * 10) / 10;
      rawClusters.push({
        id: `ext_${rawClusters.length + 1}`,
        label: classifyExternalStructureLabel(matCounts, funcCounts),
        bounds: {
          min: { x: minCX, y: minCY, z: minCZ },
          max: { x: maxCX, y: maxCY, z: maxCZ },
        },
        center,
        blockCount,
        protectedBlockCount,
        distanceBlocks: dist,
        direction: describeDirectionFrom(this.anchor, center),
        dominantMaterials: summarizeTopCounts(matCounts, 4),
        functionalBlocks: summarizeTopCounts(funcCounts, 6),
        isProtected: protectedBlockCount > 0,
      });
    }

    rawClusters.sort((a, b) => a.distanceBlocks - b.distanceBlocks || b.blockCount - a.blockCount);
    this.externalStructures = rawClusters.slice(0, 16).map((c, idx) => ({
      ...c,
      id: `ext_${idx + 1}`,
    }));

    // Deduplicate world_ledger_container refs already enclosed inside neighborBlueprints or externalStructures
    const filteredFacilities: BlueprintKnownFacilityRef[] = [];
    for (const f of init.knownFacilities ?? []) {
      if (f.source === 'world_ledger_container' && f.position) {
        const coveredByBp = this.neighborBlueprints.some((bp) => posInsideBounds(f.position!, bp.bounds, 0));
        const coveredByExt = this.externalStructures.some((ext) => posInsideBounds(f.position!, ext.bounds, 0));
        if (coveredByBp || coveredByExt) continue;
      }
      filteredFacilities.push(f);
    }
    this.knownFacilities = filteredFacilities;
  }

  get draftSpec(): BlueprintSpec | null {
    return this.#draftSpec;
  }

  /** Overlay a validated draft blueprint onto the virtual creative sandbox. */
  setDraft(spec: BlueprintSpec | null): void {
    this.#draftSpec = spec;
    this.#draftVoxels.clear();
    this.#draftReservedAirKeys.clear();
    if (spec === null) return;

    for (const air of spec.reservedAir) {
      this.#draftReservedAirKeys.add(key3(air.x, air.y, air.z));
    }

    for (const b of spec.blocks) {
      const name = normalizeMcBlockName(b.itemName);
      const baseProps = blueprintBlockToBaseProps(b);
      this.#draftVoxels.set(key3(b.x, b.y, b.z), { name, baseProps, spec: b });

      // Synthesize door upper half & bed head half so virtual renders match real MC placement 1:1
      if (name.endsWith('_door') && b.role === 'door') {
        const upKey = key3(b.x, b.y + 1, b.z);
        if (!this.#draftVoxels.has(upKey)) {
          this.#draftVoxels.set(upKey, {
            name,
            baseProps: { ...baseProps, half: 'upper' },
          });
        }
      } else if (name.endsWith('_bed') && b.facing) {
        const [ox, oz] = facingOffset(b.facing);
        const headKey = key3(b.x + ox, b.y, b.z + oz);
        if (!this.#draftVoxels.has(headKey)) {
          this.#draftVoxels.set(headKey, {
            name,
            baseProps: { facing: b.facing, part: 'head' },
          });
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Stateful Lossless Plane-Slicing Cutaway (never mutates draft or live world)
  // -------------------------------------------------------------------------

  addSlice(input: {
    readonly axis: SliceAxis;
    readonly op: SliceOp;
    readonly value: number;
    readonly label?: string;
  }): SandboxSlicePlane {
    this.#sliceSeq += 1;
    const plane: SandboxSlicePlane = {
      id: `slice_${this.#sliceSeq}`,
      axis: input.axis,
      op: input.op,
      value: Math.floor(input.value),
      ...(input.label && input.label.trim() !== '' ? { label: input.label.trim() } : {}),
    };
    this.#slices.push(plane);
    return plane;
  }

  removeSlice(id: string): boolean {
    const idx = this.#slices.findIndex((s) => s.id === id);
    if (idx < 0) return false;
    this.#slices.splice(idx, 1);
    return true;
  }

  clearSlices(): number {
    const count = this.#slices.length;
    this.#slices = [];
    return count;
  }

  listSlices(): readonly SandboxSlicePlane[] {
    return [...this.#slices];
  }

  isSlicedOut(x: number, y: number, z: number): boolean {
    for (const s of this.#slices) {
      if (matchesSlice(x, y, z, s)) return true;
    }
    return false;
  }

  /** Lookup raw un-connected block name at `(x,y,z)` respecting draft overlay, terrain toggle, and slices. */
  #lookupRaw(
    x: number,
    y: number,
    z: number,
    includeTerrain: boolean,
    applySlices: boolean,
    showRemovedGhosts: boolean,
  ): {
    readonly name: string;
    readonly props: BlockPropertyMap;
    readonly fromDraft: boolean;
    readonly skyLight: number | null;
    readonly blockLight: number | null;
  } | null {
    if (applySlices && this.isSlicedOut(x, y, z)) return null;
    const k = key3(x, y, z);

    const dv = this.#draftVoxels.get(k);
    if (dv !== undefined) {
      return { name: dv.name, props: dv.baseProps, fromDraft: true, skyLight: 15, blockLight: 0 };
    }

    if (showRemovedGhosts && this.#draftSpec !== null) {
      const old = this.#existingBlockMap.get(k);
      if (old !== undefined) {
        return {
          name: normalizeMcBlockName(old.itemName),
          props: blueprintBlockToBaseProps(old),
          fromDraft: false,
          skyLight: 15,
          blockLight: 0,
        };
      }
    }

    if (this.#draftReservedAirKeys.has(k)) {
      return null;
    }

    if (!includeTerrain) return null;
    const lv = this.liveVoxels.get(k);
    if (lv === undefined) return null;
    return {
      name: lv.name,
      props: lv.properties,
      fromDraft: false,
      skyLight: lv.skyLight,
      blockLight: lv.blockLight,
    };
  }

  /**
   * Resolve neighbor-dependent properties (`wall`, `fence`, `pane`, `stairs` corner shapes)
   * on draft-placed voxels so virtual sandbox models connect seamlessly like real Minecraft.
   */
  #resolveDraftConnectedProps(
    x: number,
    y: number,
    z: number,
    name: string,
    baseProps: BlockPropertyMap,
    includeTerrain: boolean,
    applySlices: boolean,
  ): BlockPropertyMap {
    const neighborName = (nx: number, ny: number, nz: number): string => {
      const hit = this.#lookupRaw(nx, ny, nz, includeTerrain, applySlices, false);
      return hit !== null ? hit.name : 'air';
    };

    if (name.endsWith('_wall')) {
      const n = isConnectableSolidFor('wall', neighborName(x, y, z - 1));
      const s = isConnectableSolidFor('wall', neighborName(x, y, z + 1));
      const e = isConnectableSolidFor('wall', neighborName(x + 1, y, z));
      const w = isConnectableSolidFor('wall', neighborName(x - 1, y, z));
      const straightNS = n && s && !e && !w;
      const straightEW = e && w && !n && !s;
      const above = neighborName(x, y + 1, z);
      const hasPost = (!straightNS && !straightEW) || above !== 'air';
      return {
        ...baseProps,
        up: hasPost ? 'true' : 'false',
        north: n ? 'low' : 'none',
        south: s ? 'low' : 'none',
        east: e ? 'low' : 'none',
        west: w ? 'low' : 'none',
      };
    }

    if (name.endsWith('_fence')) {
      return {
        ...baseProps,
        north: isConnectableSolidFor('fence', neighborName(x, y, z - 1)) ? 'true' : 'false',
        south: isConnectableSolidFor('fence', neighborName(x, y, z + 1)) ? 'true' : 'false',
        east: isConnectableSolidFor('fence', neighborName(x + 1, y, z)) ? 'true' : 'false',
        west: isConnectableSolidFor('fence', neighborName(x - 1, y, z)) ? 'true' : 'false',
      };
    }

    if (name.endsWith('_pane') || name === 'iron_bars') {
      return {
        ...baseProps,
        north: isConnectableSolidFor('pane', neighborName(x, y, z - 1)) ? 'true' : 'false',
        south: isConnectableSolidFor('pane', neighborName(x, y, z + 1)) ? 'true' : 'false',
        east: isConnectableSolidFor('pane', neighborName(x + 1, y, z)) ? 'true' : 'false',
        west: isConnectableSolidFor('pane', neighborName(x - 1, y, z)) ? 'true' : 'false',
      };
    }

    if (name.endsWith('_stairs')) {
      const facing = baseProps['facing'] ?? 'north';
      const half = baseProps['half'] ?? 'bottom';
      const [fx, fz] = facingOffset(facing);
      // Outer corner check (block in front of stairs is stairs on same half facing perpendicular)
      const front = this.#lookupRaw(x + fx, y, z + fz, includeTerrain, applySlices, false);
      if (front !== null && front.name.endsWith('_stairs') && (front.props['half'] ?? 'bottom') === half) {
        const ff = front.props['facing'] ?? 'north';
        if (ff === leftFacing(facing)) return { ...baseProps, shape: 'outer_left' };
        if (ff === rightFacing(facing)) return { ...baseProps, shape: 'outer_right' };
      }
      // Inner corner check (block behind stairs is stairs on same half facing perpendicular)
      const [bx, bz] = facingOffset(oppositeFacing(facing));
      const back = this.#lookupRaw(x + bx, y, z + bz, includeTerrain, applySlices, false);
      if (back !== null && back.name.endsWith('_stairs') && (back.props['half'] ?? 'bottom') === half) {
        const bf = back.props['facing'] ?? 'north';
        if (bf === leftFacing(facing)) return { ...baseProps, shape: 'inner_left' };
        if (bf === rightFacing(facing)) return { ...baseProps, shape: 'inner_right' };
      }
      return { ...baseProps, shape: 'straight' };
    }

    return baseProps;
  }

  /** Compute highlight tint map when `showDiff: true` (added=green, changed=amber, removed=red). */
  computeDiffHighlights(): Map<string, VisionBlockHighlight> {
    const out = new Map<string, VisionBlockHighlight>();
    if (this.#draftSpec === null) return out;
    const hasExisting = this.#existingBlockMap.size > 0;

    for (const b of this.#draftSpec.blocks) {
      const k = key3(b.x, b.y, b.z);
      const prev = this.#existingBlockMap.get(k);
      if (hasExisting) {
        if (prev === undefined) {
          out.set(k, { color: [52, 211, 108], alpha: 0.48 }); // Added
        } else if (
          normalizeMcBlockName(prev.itemName) !== normalizeMcBlockName(b.itemName) ||
          (prev.facing ?? '') !== (b.facing ?? '') ||
          (prev.half ?? '') !== (b.half ?? '')
        ) {
          out.set(k, { color: [245, 184, 46], alpha: 0.48 }); // Modified
        }
      } else {
        // For new designs, softly highlight newly proposed blocks against live terrain
        out.set(k, { color: [56, 189, 248], alpha: 0.25 });
      }
    }

    if (hasExisting) {
      for (const [k] of this.#existingBlockMap.entries()) {
        if (!this.#draftVoxels.has(k)) {
          out.set(k, { color: [239, 68, 68], alpha: 0.58 }); // Removed
        }
      }
    }
    return out;
  }

  /** Compute tight bounding box of the focus subject (draft if present, else existingSpec, else anchor box). */
  getSubjectBounds(): SandboxBounds {
    if (this.#draftSpec !== null) {
      return {
        minX: this.#draftSpec.bounds.min.x,
        maxX: this.#draftSpec.bounds.max.x,
        minY: this.#draftSpec.bounds.min.y,
        maxY: this.#draftSpec.bounds.max.y,
        minZ: this.#draftSpec.bounds.min.z,
        maxZ: this.#draftSpec.bounds.max.z,
      };
    }
    if (this.existingSpec !== null) {
      return {
        minX: this.existingSpec.bounds.min.x,
        maxX: this.existingSpec.bounds.max.x,
        minY: this.existingSpec.bounds.min.y,
        maxY: this.existingSpec.bounds.max.y,
        minZ: this.existingSpec.bounds.min.z,
        maxZ: this.existingSpec.bounds.max.z,
      };
    }
    return {
      minX: this.anchor.x - 8,
      maxX: this.anchor.x + 8,
      minY: this.anchor.y - 2,
      maxY: this.anchor.y + 10,
      minZ: this.anchor.z - 8,
      maxZ: this.anchor.z + 8,
    };
  }

  /**
   * Export worker terrain payload (`surfaceYMap`, `riverbedYMap`, `waterSurfaceYMap`,
   * `voxelMap`, `propsMap`).
   *
   * Skips deeply buried natural underground rock/dirt (`y < floorRef - 2`) solely for
   * serialization speed, with zero artificial truncation caps on protected blocks,
   * own structures, water sources, or near-surface site voxels.
   */
  toWorkerTerrainInput(): {
    readonly anchor: BlockPos;
    readonly bounds: SandboxBounds;
    readonly radius: number;
    readonly minY: number;
    readonly maxY: number;
    readonly surfaceYMap: Readonly<Record<string, number>>;
    readonly riverbedYMap: Readonly<Record<string, number>>;
    readonly waterSurfaceYMap: Readonly<Record<string, number>>;
    readonly voxelMap: Readonly<Record<string, string>>;
    readonly propsMap: Readonly<Record<string, BlockPropertyMap>>;
    readonly protectedKeys: readonly string[];
    readonly waterSourceKeys: readonly string[];
    readonly noTouchZones: readonly BlueprintNoTouchZone[];
    readonly renovateZones: readonly BlueprintNoTouchZone[];
  } {
    const surfaceYMap: Record<string, number> = {};
    for (const [k, v] of this.surfaceYMap.entries()) surfaceYMap[k] = v;
    const riverbedYMap: Record<string, number> = {};
    for (const [k, v] of this.riverbedMap.entries()) riverbedYMap[k] = v;
    const waterSurfaceYMap: Record<string, number> = {};
    for (const [k, v] of this.waterSurfaceMap.entries()) waterSurfaceYMap[k] = v;

    const voxelMap: Record<string, string> = {};
    const propsMap: Record<string, BlockPropertyMap> = {};
    const protectedKeys: string[] = [];
    const waterSourceKeys: string[] = [];

    for (const [k, v] of this.liveVoxels.entries()) {
      if (v.waterSource) waterSourceKeys.push(k);
      if (v.category === 'protected_player_block') {
        protectedKeys.push(k);
        voxelMap[k] = v.name;
        if (Object.keys(v.properties).length > 0) propsMap[k] = v.properties;
        continue;
      }
      if (v.category === 'own_structure') {
        voxelMap[k] = v.name;
        if (Object.keys(v.properties).length > 0) propsMap[k] = v.properties;
        continue;
      }

      // Skip deeply buried natural underground rock/dirt for fast serialization while keeping all surface/river/above-ground blocks
      const surf = this.surfaceYMap.get(key2(v.x, v.z));
      const bed = this.riverbedMap.get(key2(v.x, v.z));
      const floorRef = Math.min(surf ?? this.anchor.y, bed ?? surf ?? this.anchor.y);
      if (v.y < floorRef - 2 && !isWaterBlockName(v.name)) continue;

      voxelMap[k] = v.name;
    }

    const radius = Math.max(
      this.bounds.maxX - this.anchor.x,
      this.anchor.x - this.bounds.minX,
      this.bounds.maxZ - this.anchor.z,
      this.anchor.z - this.bounds.minZ,
    );

    return {
      anchor: this.anchor,
      bounds: this.bounds,
      radius,
      minY: this.bounds.minY,
      maxY: this.bounds.maxY,
      surfaceYMap,
      riverbedYMap,
      waterSurfaceYMap,
      voxelMap,
      propsMap,
      protectedKeys,
      waterSourceKeys,
      noTouchZones: this.noTouchZones,
      renovateZones: this.renovateZones,
    };
  }

  /**
   * Create a lightweight `Bot`-compatible virtual world adapter that plugs directly into
   * `MinecraftVisionService` (`WebGlVisionFrameSource` + `buildWorldScene`).
   */
  createVirtualBotView(options: VirtualBotViewOptions = {}): Bot {
    const includeTerrain = options.includeTerrain !== false;
    const showDiff = options.showDiff === true;
    const applySlices = options.applySlices !== false;

    const virtualBot = {
      entity: {
        id: -1,
        position: { x: this.anchor.x + 0.5, y: this.anchor.y, z: this.anchor.z + 0.5 },
        yaw: 0,
        pitch: 0,
      },
      entities: {},
      time: { timeOfDay: 6000 },
      isRaining: false,
      blockAt: (pt: { readonly x: number; readonly y: number; readonly z: number }) => {
        const x = Math.floor(pt.x);
        const y = Math.floor(pt.y);
        const z = Math.floor(pt.z);
        const raw = this.#lookupRaw(x, y, z, includeTerrain, applySlices, showDiff);
        if (raw === null) return null;
        const props = raw.fromDraft
          ? this.#resolveDraftConnectedProps(x, y, z, raw.name, raw.props, includeTerrain, applySlices)
          : raw.props;
        return {
          name: raw.name,
          boundingBox: AIR_NAMES.has(raw.name) ? 'empty' : 'block',
          skyLight: raw.skyLight ?? 15,
          light: raw.blockLight ?? 0,
          properties: props,
          getProperties: () => props,
        };
      },
    };
    return virtualBot as unknown as Bot;
  }

  /** Format a complete structured environment context (no-touch zones, blueprints, player builds, known facilities). */
  formatEnvironmentContext(): string {
    const sections: string[] = [];

    if (this.noTouchZones.length > 0) {
      const zLines = this.noTouchZones.map(
        (z) =>
          `  - ${z.label || '显式禁动区'}: X=[${z.min.x}..${z.max.x}], Y=[${z.min.y}..${z.max.y}], Z=[${z.min.z}..${z.max.z}]（严禁放置或清除）`,
      );
      sections.push(`① 显式禁动区域（共 ${this.noTouchZones.length} 处，唯一硬性不可触碰边界）：`, ...zLines);
    }

    if (this.renovateZones.length > 0) {
      const rLines = this.renovateZones.map(
        (z) =>
          `  - ${z.label || '允许原地改造区'}: X=[${z.min.x}..${z.max.x}], Y=[${z.min.y}..${z.max.y}], Z=[${z.min.z}..${z.max.z}]（仅普通旧墙/旧顶/旧柱可原地拆改，冗余旧格请加入 reservedAir reason:"terrain_clear"；容器/熔炉/床/告示牌/炼药锅/滴水石/岩浆及紧邻岩浆围挡墙永久受保护不可动）`,
      );
      sections.push(`①b 显式允许原地改造区（共 ${this.renovateZones.length} 处，优先级低于 noTouchZones 与岩浆/容器硬底线）：`, ...rLines);
    }

    if (this.neighborBlueprints.length > 0) {
      const lines = this.neighborBlueprints.slice(0, 12).map((n) => {
        const matSuffix = n.dominantMaterials.length > 0 ? `，主材: ${n.dominantMaterials.join('/')}` : '';
        return `  - ${n.id}「${n.label}」(${n.status}，${n.direction}约 ${n.distanceBlocks} 格): X=[${n.bounds.min.x}..${n.bounds.max.x}], Y=[${n.bounds.min.y}..${n.bounds.max.y}], Z=[${n.bounds.min.z}..${n.bounds.max.z}]（实景载入 ${n.liveBlockCountInSandbox}/${n.blockCount} 格${matSuffix}）`;
      });
      sections.push(
        `② 周边 32 格内已留档蓝图（共 ${this.neighborBlueprints.length} 座，真实方块已重建在沙盘中，设计时请兼顾风格协调与安全间距）：`,
        ...lines,
      );
    }

    if (this.externalStructures.length > 0) {
      const extLines = this.externalStructures.map((e) => {
        const tag = e.isProtected ? '不可动/受保护' : '周边人工物/避让参考';
        const funcPart = e.functionalBlocks.length > 0 ? `，功能件: ${e.functionalBlocks.join('/')}` : '';
        const matPart = e.dominantMaterials.length > 0 ? `，主材: ${e.dominantMaterials.join('/')}` : '';
        return `  - ${e.id}「${e.label}」(${tag}，${e.direction}约 ${e.distanceBlocks} 格，${e.blockCount} 格): X=[${e.bounds.min.x}..${e.bounds.max.x}], Y=[${e.bounds.min.y}..${e.bounds.max.y}], Z=[${e.bounds.min.z}..${e.bounds.max.z}]${funcPart}${matPart}`;
      });
      sections.push(
        `③ 周边实测非蓝图人造物/玩家建筑与设施（共 ${this.externalStructures.length} 处，已按 3D 连通聚类，严禁破坏或重叠）：`,
        ...extLines,
      );
    }

    if (this.knownFacilities.length > 0) {
      const facLines = this.knownFacilities.slice(0, 20).map((f) => {
        const loc = f.bounds
          ? `X=[${f.bounds.min.x}..${f.bounds.max.x}], Y=[${f.bounds.min.y}..${f.bounds.max.y}], Z=[${f.bounds.min.z}..${f.bounds.max.z}]`
          : f.position
            ? `(${f.position.x},${f.position.y},${f.position.z})`
            : '';
        const distPart =
          f.direction || f.distanceBlocks !== undefined
            ? `，${f.direction ?? ''}${f.distanceBlocks !== undefined ? `约 ${f.distanceBlocks} 格` : ''}`
            : '';
        const detailPart = f.detail ? ` — ${f.detail}` : '';
        const protTag = f.isProtected ? '受保护' : '环境参考';
        return `  - [${f.source}/${protTag}] ${f.label}${loc ? ` ${loc}` : ''}${distPart}${detailPart}`;
      });
      sections.push(
        `④ 已知工坊/庇护所/远距建筑与世界备忘（共 ${this.knownFacilities.length} 条，含地下或沙盘外设施）：`,
        ...facLines,
      );
    }

    if (sections.length === 0) {
      return '周边未发现已有建筑、人造设施或禁动区域。';
    }
    return sections.join('\n');
  }

  /** Format a concise prompt summary of neighboring buildings, external structures, facilities & no-touch zones. */
  formatNeighborSummary(): string {
    return this.formatEnvironmentContext();
  }
}
