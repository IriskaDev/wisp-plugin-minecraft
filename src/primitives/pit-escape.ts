/**
 * 受控廉价方块脱坑原语（`escape-pit`）。
 *
 * 纪律：
 *   1. 绝不在正常寻路期间运行；仅当 `no_path` 且在指定目标范围内通过有界 BFS
 *      确认实体确实陷入 >= 2 格深的封闭坑洞时才触发；
 *   2. 严格白名单 `CHEAP_SCAFFOLD_BLOCKS`（泥土/圆石/深板岩圆石/下界岩/凝灰岩/安山岩等非重力廉价块），
 *      严禁消耗矿石、贵重装饰块、功能容器、木材及沙/砾石重力块；
 *   3. 若背包缺乏廉价垫脚块，可在严格遵守 `checkDigAllowed`、不破坏玩家建筑、
 *      不采脚下正下方方块、不邻接岩浆/水源及匹配工具有效性前提下就近采集 1–2 个天然廉价块；
 *   4. 每垫 1 格立刻重检是否已脱离坑洞，脱离即停且不超最大垫高上限。
 */

import { normalizeMcBlockName } from '../runtime/supervisor.js';
import type { MoveContext } from './movement.js';
import { lookAtWithTimeoutGuard, runWithTimeoutAndAbort } from './timeout-guard.js';
import type { Json, PrimitiveContext, PrimitiveResult } from './types.js';
import { failure, interrupted, invalidated, success, timedOut } from './types.js';
import type { BlockPos, McBlockView, McBotLike } from './world.js';
import {
  HAZARDOUS_MOVE_BLOCKS,
  digBlock,
  distanceTo,
  equipItem,
  readBlockProperties,
  toVec3,
} from './world.js';

/** 允许用于脱坑垫脚的廉价非重力实体方块白名单（按使用优先级排序）。 */
export const CHEAP_SCAFFOLD_BLOCKS: readonly string[] = [
  'dirt',
  'coarse_dirt',
  'rooted_dirt',
  'cobblestone',
  'cobbled_deepslate',
  'netherrack',
  'tuff',
  'andesite',
  'diorite',
  'granite',
  'mud',
  'packed_mud',
  'sandstone',
  'red_sandstone',
  'deepslate',
  'stone',
  'end_stone',
  'blackstone',
  'basalt',
  'soul_soil',
  'terracotta',
  'calcite',
  'dripstone_block',
  'moss_block',
  'clay',
  'snow_block',
];

const CHEAP_SCAFFOLD_SET: ReadonlySet<string> = new Set(CHEAP_SCAFFOLD_BLOCKS);

/** 徒手即可掉落可用廉价块的天然方块。 */
export const BARE_HAND_HARVEST_BLOCKS: ReadonlySet<string> = new Set([
  'dirt',
  'grass_block',
  'coarse_dirt',
  'rooted_dirt',
  'podzol',
  'mycelium',
  'mud',
]);

/** 必须装备镐子才能正常掉落的廉价石类方块。 */
export const PICKAXE_HARVEST_BLOCKS: ReadonlySet<string> = new Set([
  'stone',
  'cobblestone',
  'deepslate',
  'cobbled_deepslate',
  'andesite',
  'diorite',
  'granite',
  'tuff',
  'netherrack',
  'sandstone',
  'red_sandstone',
]);

const WATER_LIKE_BLOCKS: ReadonlySet<string> = new Set([
  'water',
  'flowing_water',
  'bubble_column',
  'seagrass',
  'tall_seagrass',
  'kelp',
  'kelp_plant',
]);

const FLUID_OR_HAZARD_NEIGHBORS: ReadonlySet<string> = new Set([
  ...HAZARDOUS_MOVE_BLOCKS,
  ...WATER_LIKE_BLOCKS,
  'sand',
  'red_sand',
  'gravel',
]);

const REPLACEABLE_PIT_CELLS: ReadonlySet<string> = new Set([
  'air',
  'cave_air',
  'void_air',
  'short_grass',
  'tall_grass',
  'fern',
  'large_fern',
  'dead_bush',
  'snow',
  'vine',
  'glow_lichen',
  'crimson_roots',
  'warped_roots',
  'nether_sprouts',
  'hanging_roots',
  'seagrass',
]);

const SOFT_CEILING_CLEAR_BLOCKS: ReadonlySet<string> = new Set([
  'snow',
  'vine',
  'cobweb',
  'short_grass',
  'tall_grass',
  'fern',
  'large_fern',
  'dead_bush',
]);

function isSoftClearableCeilingName(name: string): boolean {
  const norm = normalizeMcBlockName(name);
  return SOFT_CEILING_CLEAR_BLOCKS.has(norm) || norm.endsWith('_leaves');
}

export interface PitEscapeGuardResult {
  readonly ok: true;
}

export interface PitEscapeGuardDenied {
  readonly ok: false;
  readonly reason: string;
  readonly detail: string;
}

export interface PitEscapeHooks {
  readonly checkDigAllowed: (
    pos: BlockPos,
    blockName: string | null,
  ) => PitEscapeGuardResult | PitEscapeGuardDenied;
  readonly checkPlaceAllowed: (pos: BlockPos) => PitEscapeGuardResult | PitEscapeGuardDenied;
  readonly isBlockVisible?: (pos: BlockPos, blockName: string) => boolean;
  readonly onProgress?: () => void;
  readonly onSelfPlaced?: (pos: BlockPos, blockName: string) => void;
  readonly onBlockDug?: (pos: BlockPos, blockName: string) => void;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function isWaterloggedBlock(blk: McBlockView): boolean {
  const props = readBlockProperties(blk);
  const propVal = props !== null ? props['waterlogged'] : undefined;
  const directVal = Reflect.get(blk as object, 'waterlogged');
  const raw = propVal !== undefined ? propVal : directVal;
  return raw === true || raw === 'true' || raw === 1 || raw === '1';
}

function isWaterLikeBlock(blk: McBlockView | null | undefined): boolean {
  if (blk === null || blk === undefined) return false;
  const norm = normalizeMcBlockName(blk.name);
  return WATER_LIKE_BLOCKS.has(norm) || isWaterloggedBlock(blk);
}

function isInWaterBody(bot: McBotLike, feetPos: BlockPos): boolean {
  const feetBlk = bot.blockAt(toVec3(bot, feetPos));
  const headBlk = bot.blockAt(toVec3(bot, { x: feetPos.x, y: feetPos.y + 1, z: feetPos.z }));
  if (isWaterLikeBlock(feetBlk) || isWaterLikeBlock(headBlk)) {
    return true;
  }
  const underBlk = bot.blockAt(toVec3(bot, { x: feetPos.x, y: feetPos.y - 1, z: feetPos.z }));
  const botWater =
    Reflect.get(bot as object, 'isInWater') === true ||
    (bot.entity !== null &&
      bot.entity !== undefined &&
      Reflect.get(bot.entity as object, 'isInWater') === true);
  return botWater && (feetBlk === null || headBlk === null || isWaterLikeBlock(underBlk));
}

function isPassable(bot: McBotLike, pos: BlockPos): boolean | null {
  const blk = bot.blockAt(toVec3(bot, pos));
  if (blk === null) return null;
  const norm = normalizeMcBlockName(blk.name);
  if (HAZARDOUS_MOVE_BLOCKS.has(norm) || isWaterLikeBlock(blk)) {
    return false;
  }
  return blk.boundingBox === 'empty';
}

function isSolidFloor(bot: McBotLike, pos: BlockPos): boolean | null {
  const blk = bot.blockAt(toVec3(bot, pos));
  if (blk === null) return null;
  const norm = normalizeMcBlockName(blk.name);
  if (HAZARDOUS_MOVE_BLOCKS.has(norm) || WATER_LIKE_BLOCKS.has(norm)) return false;
  return blk.boundingBox === 'block';
}

function keyOf(pos: BlockPos): string {
  return `${pos.x},${pos.y},${pos.z}`;
}

function canStandAtPitCell(bot: McBotLike, cx: number, cy: number, cz: number): boolean {
  return (
    isPassable(bot, { x: cx, y: cy, z: cz }) === true &&
    isPassable(bot, { x: cx, y: cy + 1, z: cz }) === true &&
    isSolidFloor(bot, { x: cx, y: cy - 1, z: cz }) === true
  );
}

/** 解析实体当前真实承重格（中心悬空时按 ±0.3 碰撞箱吸附到距离最近的实心干地支撑格）。 */
export function resolvePitSupportCell(bot: McBotLike, pos: BlockPos): BlockPos | null {
  const fx = Math.floor(pos.x);
  const fy = Math.floor(pos.y);
  const fz = Math.floor(pos.z);
  const center: BlockPos = { x: fx, y: fy, z: fz };
  if (isInWaterBody(bot, center)) {
    return null;
  }
  if (canStandAtPitCell(bot, fx, fy, fz)) {
    return center;
  }
  const minCx = Math.floor(pos.x - 0.3);
  const maxCx = Math.floor(pos.x + 0.3);
  const minCz = Math.floor(pos.z - 0.3);
  const maxCz = Math.floor(pos.z + 0.3);
  let best: BlockPos | null = null;
  let bestDistSq = Infinity;
  for (let cx = minCx; cx <= maxCx; cx += 1) {
    for (let cz = minCz; cz <= maxCz; cz += 1) {
      if (cx === fx && cz === fz) continue;
      if (!canStandAtPitCell(bot, cx, fy, cz) || isInWaterBody(bot, { x: cx, y: fy, z: cz })) continue;
      const dx = pos.x - (cx + 0.5);
      const dz = pos.z - (cz + 0.5);
      const dSq = dx * dx + dz * dz;
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        best = { x: cx, y: fy, z: cz };
      }
    }
  }
  if (best !== null) {
    return best;
  }
  // 贴墙底微沿悬空（如 ±0.3 碰撞箱挂在邻格实墙底砖边缘，中心脚下 1 格为空气、再下 1 格为坑底实心地面）
  let hasWallBaseOverhang = false;
  for (let cx = minCx; cx <= maxCx && !hasWallBaseOverhang; cx += 1) {
    for (let cz = minCz; cz <= maxCz; cz += 1) {
      if (cx === fx && cz === fz) continue;
      if (isSolidFloor(bot, { x: cx, y: fy - 1, z: cz }) === true) {
        hasWallBaseOverhang = true;
        break;
      }
    }
  }
  if (
    hasWallBaseOverhang &&
    isPassable(bot, { x: fx, y: fy, z: fz }) === true &&
    isPassable(bot, { x: fx, y: fy + 1, z: fz }) === true &&
    canStandAtPitCell(bot, fx, fy - 1, fz) &&
    !isInWaterBody(bot, { x: fx, y: fy - 1, z: fz })
  ) {
    return { x: fx, y: fy - 1, z: fz };
  }
  return null;
}

/**
 * 有界局部 BFS 判定实体是否确实被困在四周 >= 2 格高壁的封闭坑底。
 * 若处于水体、可通达超过 `maxPitFloorTiles` 格开阔地面、可向上走/跳出 >= 2 格台阶，或周边区块未加载，一律返回 `false`。
 */
export function isTrappedInPit(
  bot: McBotLike,
  selfFeet?: BlockPos | null,
  maxPitFloorTiles = 32,
): boolean {
  const feet = selfFeet ?? bot.entity?.position ?? null;
  if (
    feet === null ||
    !Number.isFinite(feet.x) ||
    !Number.isFinite(feet.y) ||
    !Number.isFinite(feet.z)
  ) {
    return false;
  }
  const start = resolvePitSupportCell(bot, feet);
  if (start === null) {
    return false;
  }
  const fy = start.y;

  const visited = new Set<string>([keyOf(start)]);
  const queue: BlockPos[] = [start];
  let maxY = fy;
  let blockingWallEdges = 0;
  let openCliffEdges = 0;

  const tryEnqueue = (nx: number, ny: number, nz: number): 'escaped' | 'unloaded' | 'queued' => {
    if (ny >= fy + 2) return 'escaped';
    if (ny < fy - 4) return 'queued';
    const k = `${nx},${ny},${nz}`;
    if (visited.has(k)) return 'queued';
    visited.add(k);
    if (visited.size > maxPitFloorTiles) return 'escaped';
    if (ny > maxY) maxY = ny;
    queue.push({ x: nx, y: ny, z: nz });
    return 'queued';
  };

  while (queue.length > 0) {
    const u = queue.shift()!;
    const dirs = [
      { dx: 1, dz: 0 },
      { dx: -1, dz: 0 },
      { dx: 0, dz: 1 },
      { dx: 0, dz: -1 },
    ];

    for (const { dx, dz } of dirs) {
      const nx = u.x + dx;
      const nz = u.z + dz;

      // 1. 同高步行
      const sameFeet = isPassable(bot, { x: nx, y: u.y, z: nz });
      const sameHead = isPassable(bot, { x: nx, y: u.y + 1, z: nz });
      const sameFloor = isSolidFloor(bot, { x: nx, y: u.y - 1, z: nz });
      if (sameFeet === null || sameHead === null || sameFloor === null) return false;
      if (sameFeet && sameHead && sameFloor) {
        const res = tryEnqueue(nx, u.y, nz);
        if (res === 'escaped') return false;
        if (res === 'unloaded') return false;
        continue;
      }

      // 2. 跳高 1 格
      const jumpSelfCeil = isPassable(bot, { x: u.x, y: u.y + 2, z: u.z });
      const jumpStepFloor = isSolidFloor(bot, { x: nx, y: u.y, z: nz });
      const jumpFeet = isPassable(bot, { x: nx, y: u.y + 1, z: nz });
      const jumpHead = isPassable(bot, { x: nx, y: u.y + 2, z: nz });
      if (jumpSelfCeil === null || jumpStepFloor === null || jumpFeet === null || jumpHead === null) {
        return false;
      }
      if (jumpSelfCeil && jumpStepFloor && jumpFeet && jumpHead) {
        const res = tryEnqueue(nx, u.y + 1, nz);
        if (res === 'escaped') return false;
        if (res === 'unloaded') return false;
        continue;
      }

      // 3. 下落 1–2 格探测（允许坑内崎岖台阶与向下矿道出口）vs 开放 >=3 格悬崖/水岸边缘
      if (sameFeet && sameHead && !sameFloor) {
        const down1Feet = isPassable(bot, { x: nx, y: u.y - 1, z: nz });
        const downFloor = isSolidFloor(bot, { x: nx, y: u.y - 2, z: nz });
        if (down1Feet === null || downFloor === null) return false;
        if (down1Feet && downFloor) {
          const res = tryEnqueue(nx, u.y - 1, nz);
          if (res === 'escaped') return false;
          if (res === 'unloaded') return false;
          continue;
        }
        if (down1Feet && !downFloor) {
          const down2Feet = isPassable(bot, { x: nx, y: u.y - 2, z: nz });
          const down2Floor = isSolidFloor(bot, { x: nx, y: u.y - 3, z: nz });
          if (down2Feet === null || down2Floor === null) return false;
          if (down2Feet && down2Floor) {
            const res2 = tryEnqueue(nx, u.y - 2, nz);
            if (res2 === 'escaped') return false;
            if (res2 === 'unloaded') return false;
            continue;
          }
          openCliffEdges += 1;
          continue;
        }
        // 水面 / 岩浆 / 危险流体旁开放边缘不按封闭坑洞向上搭柱
        openCliffEdges += 1;
        continue;
      }

      // 存在阻挡水平走/跳的实体壁面
      if (!sameFeet || !sameHead || !jumpFeet || !jumpHead) {
        blockingWallEdges += 1;
      }
    }
  }

  return (
    maxY < fy + 2 &&
    visited.size <= maxPitFloorTiles &&
    blockingWallEdges >= 3 &&
    openCliffEdges === 0
  );
}

function findCheapScaffoldInInventory(bot: McBotLike): { readonly name: string; readonly item: unknown } | null {
  const items = typeof bot.inventory?.items === 'function' ? bot.inventory.items() : undefined;
  if (items && items.length > 0) {
    for (const blockName of CHEAP_SCAFFOLD_BLOCKS) {
      const found = items.find((it) => it && it.name === blockName && (it.count ?? 1) > 0);
      if (found) {
        const itemObj = bot.itemByName(blockName) ?? found;
        return { name: blockName, item: itemObj };
      }
    }
  }
  for (const blockName of CHEAP_SCAFFOLD_BLOCKS) {
    const resolved = bot.itemByName(blockName);
    if (resolved !== null) {
      return { name: blockName, item: resolved };
    }
  }
  return null;
}

function findPickaxeInInventory(bot: McBotLike): string | null {
  const PICKAXES = [
    'netherite_pickaxe',
    'diamond_pickaxe',
    'iron_pickaxe',
    'stone_pickaxe',
    'golden_pickaxe',
    'wooden_pickaxe',
  ];
  const items = typeof bot.inventory?.items === 'function' ? bot.inventory.items() : undefined;
  if (items && items.length > 0) {
    for (const name of PICKAXES) {
      if (items.some((it) => it && it.name === name && (it.count ?? 1) > 0)) {
        return name;
      }
    }
  }
  for (const name of PICKAXES) {
    if (bot.itemByName(name) !== null) return name;
  }
  return null;
}

function hasUnsafeNeighborForDig(bot: McBotLike, pos: BlockPos): boolean {
  const offsets: readonly BlockPos[] = [
    { x: 0, y: 1, z: 0 },
    { x: 0, y: -1, z: 0 },
    { x: 1, y: 0, z: 0 },
    { x: -1, y: 0, z: 0 },
    { x: 0, y: 0, z: 1 },
    { x: 0, y: 0, z: -1 },
  ];
  for (const d of offsets) {
    const nb = bot.blockAt(toVec3(bot, { x: pos.x + d.x, y: pos.y + d.y, z: pos.z + d.z }));
    if (nb === null) return true;
    const norm = normalizeMcBlockName(nb.name);
    if (HAZARDOUS_MOVE_BLOCKS.has(norm)) return true;
    if (d.y >= 0 && (WATER_LIKE_BLOCKS.has(norm) || isWaterLikeBlock(nb))) return true;
    if (d.y === 1 && (norm === 'sand' || norm === 'red_sand' || norm === 'gravel')) return true;
  }
  return false;
}

function findSafeHarvestCandidate(
  bot: McBotLike,
  selfFeet: BlockPos,
  pickaxeName: string | null,
  hooks: PitEscapeHooks,
  excludedKeys: ReadonlySet<string>,
): { readonly pos: BlockPos; readonly name: string; readonly needsPickaxe: boolean } | null {
  const candidates: {
    readonly pos: BlockPos;
    readonly name: string;
    readonly needsPickaxe: boolean;
    readonly score: number;
  }[] = [];

  for (let dy = 0; dy <= 1; dy += 1) {
    for (let dx = -3; dx <= 3; dx += 1) {
      for (let dz = -3; dz <= 3; dz += 1) {
        if (dx === 0 && dz === 0) continue;
        const pos: BlockPos = { x: selfFeet.x + dx, y: selfFeet.y + dy, z: selfFeet.z + dz };
        if (excludedKeys.has(keyOf(pos))) continue;
        const dist = distanceTo(selfFeet, pos);
        if (dist > 3.6) continue;

        const blk = bot.blockAt(toVec3(bot, pos));
        if (blk === null || !blk.diggable || blk.boundingBox !== 'block') continue;

        const bareHand = BARE_HAND_HARVEST_BLOCKS.has(blk.name);
        const pickaxeOnly = PICKAXE_HARVEST_BLOCKS.has(blk.name);
        if (!bareHand && !(pickaxeOnly && pickaxeName !== null)) continue;

        const guard = hooks.checkDigAllowed(pos, blk.name);
        if (!guard.ok) continue;
        if (hooks.isBlockVisible && !hooks.isBlockVisible(pos, blk.name)) continue;
        if (hasUnsafeNeighborForDig(bot, pos)) continue;

        // 优先采同一水平面 (dy === 0) 且徒手可落块的土/草方块，便于掉落物落入坑底直接拾取
        const score = (bareHand ? 10 : 4) + (dy === 0 ? 1.5 : 0) - dist;
        candidates.push({ pos, name: blk.name, needsPickaxe: !bareHand, score });
      }
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  const top = candidates[0];
  return top ? { pos: top.pos, name: top.name, needsPickaxe: top.needsPickaxe } : null;
}

/**
 * 创建受控廉价方块脱坑原语执行器。
 */
export function escapePit(bot: McBotLike, hooks: PitEscapeHooks) {
  return async (args: Json, ctx: MoveContext): Promise<PrimitiveResult> => {
    const alive = ctx.checkAlive();
    if (!alive.ok) return invalidated(alive.reason ?? '不可执行');

    const a =
      args !== null && typeof args === 'object' && !Array.isArray(args)
        ? (args as Record<string, Json>)
        : {};
    const maxPillarsRaw = Number(a['maxPillars'] ?? 3);
    const maxPillars = Number.isFinite(maxPillarsRaw)
      ? Math.max(1, Math.min(8, Math.floor(maxPillarsRaw)))
      : 3;
    const allowHarvest = a['allowHarvest'] !== false;

    const rawPos = bot.entity?.position;
    if (rawPos === undefined || rawPos === null) {
      return failure('本体位置未知');
    }

    const startFeet: BlockPos = {
      x: Math.floor(rawPos.x),
      y: Math.floor(rawPos.y),
      z: Math.floor(rawPos.z),
    };
    if (isInWaterBody(bot, startFeet)) {
      return {
        outcome: 'failure',
        reason: 'in_water_not_pit',
        output: {
          action: 'in_water_not_pit',
          pillarsPlaced: 0,
          harvestedBlocks: 0,
          escaped: false,
        },
      };
    }
    if (!isTrappedInPit(bot, rawPos)) {
      return {
        outcome: 'failure',
        reason: 'not_trapped',
        output: {
          action: 'not_trapped',
          pillarsPlaced: 0,
          harvestedBlocks: 0,
          escaped: false,
        },
      };
    }

    const startedAt = Date.now();
    const budgetMs = Number.isFinite(ctx.remainingMs) ? Math.max(0, ctx.remainingMs) : 12_000;
    const remMs = (): number => Math.max(0, budgetMs - (Date.now() - startedAt));
    if (remMs() <= 0) {
      return timedOut('脱坑执行预算已耗尽');
    }

    const primCtx: PrimitiveContext = {
      get remainingMs() {
        return remMs();
      },
      now: ctx.now,
      checkAlive: () => {
        const c = ctx.checkAlive();
        return c.ok ? { ok: true as const } : { ok: false as const, reason: c.reason ?? 'interrupted' };
      },
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    };
    const equip = equipItem(bot);
    const dig = digBlock(bot);

    let pillarsPlaced = 0;
    let harvestedBlocks = 0;
    let harvestAttempts = 0;
    const triedHarvestKeys = new Set<string>();
    const placedItems: string[] = [];

    for (let step = 0; step < maxPillars; step += 1) {
      const stepAlive = ctx.checkAlive();
      if (!stepAlive.ok) {
        return interrupted(stepAlive.reason ?? '急停', {
          action: 'interrupted',
          pillarsPlaced,
          harvestedBlocks,
        });
      }

      const curRaw = bot.entity?.position;
      if (curRaw === undefined || curRaw === null) {
        return failure('本体位置丢失', { pillarsPlaced, harvestedBlocks });
      }
      const curFeet: BlockPos = resolvePitSupportCell(bot, curRaw) ?? {
        x: Math.floor(curRaw.x),
        y: Math.floor(curRaw.y),
        z: Math.floor(curRaw.z),
      };

      if (!isTrappedInPit(bot, curRaw)) {
        return success({
          action: 'escaped',
          escaped: true,
          pillarsPlaced,
          harvestedBlocks,
          placedItems,
        });
      }

      if (remMs() <= 0) {
        return timedOut(`脱坑超时（已垫高 ${pillarsPlaced} 格）`);
      }

      const ceilPos: BlockPos = { x: curFeet.x, y: curFeet.y + 2, z: curFeet.z };
      let ceilPassable = isPassable(bot, ceilPos);
      if (ceilPassable !== true) {
        const ceilBlk = bot.blockAt(toVec3(bot, ceilPos));
        if (
          ceilBlk !== null &&
          ceilBlk.diggable &&
          isSoftClearableCeilingName(ceilBlk.name) &&
          hooks.checkDigAllowed(ceilPos, ceilBlk.name).ok &&
          !hasUnsafeNeighborForDig(bot, ceilPos)
        ) {
          const ceilDigRes = await dig(
            { digPos: { x: ceilPos.x, y: ceilPos.y, z: ceilPos.z } },
            primCtx,
          );
          const ceilAlive = ctx.checkAlive();
          if (!ceilAlive.ok || ceilDigRes.outcome === 'interrupted' || ceilDigRes.outcome === 'invalidated') {
            return interrupted('清理头顶软障被中断', { pillarsPlaced, harvestedBlocks });
          }
          if (ceilDigRes.outcome === 'timeout') {
            return timedOut('清理头顶软障超时');
          }
          if (ceilDigRes.outcome === 'success') {
            harvestedBlocks += 1;
            hooks.onBlockDug?.(ceilPos, ceilBlk.name);
            ceilPassable = isPassable(bot, ceilPos);
          }
        }
      }
      if (ceilPassable !== true) {
        return failure('ceiling_blocked', {
          action: 'ceiling_blocked',
          pillarsPlaced,
          harvestedBlocks,
          escaped: false,
        });
      }

      const placeGuard = hooks.checkPlaceAllowed(curFeet);
      if (!placeGuard.ok) {
        return failure(placeGuard.reason, {
          action: 'blocked',
          detail: placeGuard.detail,
          pillarsPlaced,
          harvestedBlocks,
          escaped: false,
        });
      }

      // 先确认当前站立格可替换且正下方为实心支点，再决定是否现采（防止无法放置时误破坏地形）
      const cellBefore = bot.blockAt(toVec3(bot, curFeet));
      const refPos: BlockPos = { x: curFeet.x, y: curFeet.y - 1, z: curFeet.z };
      const refBlock = bot.blockAt(toVec3(bot, refPos));
      if (
        cellBefore === null ||
        !REPLACEABLE_PIT_CELLS.has(cellBefore.name) ||
        refBlock === null ||
        refBlock.boundingBox !== 'block'
      ) {
        return failure('pit_place_blocked', {
          action: 'blocked',
          pillarsPlaced,
          harvestedBlocks,
          escaped: false,
        });
      }

      let material = findCheapScaffoldInInventory(bot);
      while (material === null && allowHarvest && harvestAttempts < 2 && remMs() > 0) {
        harvestAttempts += 1;
        const pickaxeName = findPickaxeInInventory(bot);
        const harvestTarget = findSafeHarvestCandidate(
          bot,
          curFeet,
          pickaxeName,
          hooks,
          triedHarvestKeys,
        );
        if (harvestTarget === null) break;
        triedHarvestKeys.add(keyOf(harvestTarget.pos));

        if (harvestTarget.needsPickaxe && pickaxeName !== null) {
          const equipPickRes = await equip(
            { itemName: pickaxeName, destination: 'hand' },
            primCtx,
          );
          const pickAlive = ctx.checkAlive();
          if (!pickAlive.ok || equipPickRes.outcome === 'interrupted' || equipPickRes.outcome === 'invalidated') {
            return interrupted('装备采掘工具被中断', { pillarsPlaced, harvestedBlocks });
          }
          if (equipPickRes.outcome === 'timeout') {
            return timedOut('装备采掘工具超时');
          }
          if (equipPickRes.outcome !== 'success') {
            continue;
          }
        }
        const digRes = await dig(
          { digPos: { x: harvestTarget.pos.x, y: harvestTarget.pos.y, z: harvestTarget.pos.z } },
          primCtx,
        );
        const digAlive = ctx.checkAlive();
        if (!digAlive.ok || digRes.outcome === 'interrupted' || digRes.outcome === 'invalidated') {
          return interrupted('挖掘廉价脱坑材料被中断', { pillarsPlaced, harvestedBlocks });
        }
        if (digRes.outcome === 'timeout') {
          return timedOut('现采廉价脱坑材料超时');
        }
        if (digRes.outcome === 'success') {
          harvestedBlocks += 1;
          hooks.onProgress?.();
          hooks.onBlockDug?.(harvestTarget.pos, harvestTarget.name);
          // 等待实体自动吸取掉落物（最多 600ms，受剩余预算上限约束）
          const pickupLimitMs = Math.min(600, remMs());
          for (let waitElapsed = 0; waitElapsed < pickupLimitMs; waitElapsed += 100) {
            const aliveWait = ctx.checkAlive();
            if (!aliveWait.ok) {
              return interrupted(aliveWait.reason ?? '急停', { pillarsPlaced, harvestedBlocks });
            }
            material = findCheapScaffoldInInventory(bot);
            if (material !== null) break;
            await sleep(Math.min(100, pickupLimitMs - waitElapsed));
          }
          if (material === null) {
            material = findCheapScaffoldInInventory(bot);
          }
          // 挖开侧壁后有可能已经直接走出坑洞
          if (!isTrappedInPit(bot, curRaw)) {
            return success({
              action: 'escaped',
              escaped: true,
              pillarsPlaced,
              harvestedBlocks,
              placedItems,
            });
          }
        }
      }

      if (remMs() <= 0) {
        return timedOut('脱坑现采后预算耗尽');
      }

      if (material === null || !CHEAP_SCAFFOLD_SET.has(material.name)) {
        return failure('no_cheap_materials', {
          action: 'no_materials',
          pillarsPlaced,
          harvestedBlocks,
          escaped: false,
        });
      }

      const equipRes = await equip({ itemName: material.name, destination: 'hand' }, primCtx);
      const equipAlive = ctx.checkAlive();
      if (!equipAlive.ok || equipRes.outcome === 'interrupted' || equipRes.outcome === 'invalidated') {
        return interrupted('装备垫脚方块被中断', { pillarsPlaced, harvestedBlocks });
      }
      if (equipRes.outcome === 'timeout') {
        return timedOut('装备垫脚方块超时');
      }
      if (equipRes.outcome !== 'success') {
        return failure('no_cheap_materials', {
          action: 'no_materials',
          pillarsPlaced,
          harvestedBlocks,
          escaped: false,
        });
      }

      if (typeof bot.lookAt === 'function') {
        const lookRes = await lookAtWithTimeoutGuard(
          bot,
          toVec3(bot, { x: curFeet.x + 0.5, y: curFeet.y - 0.5, z: curFeet.z + 0.5 }),
          primCtx,
          1_000,
        );
        if (lookRes.interruptedReason !== null) {
          return interrupted(lookRes.interruptedReason || '急停', {
            pillarsPlaced,
            harvestedBlocks,
          });
        }
      }

      let placedSuccess = false;
      bot.setControlState?.('jump', true);
      try {
        // 等待起跳并升至目标方格上方再放置，避开本体 AABB 重叠
        const maxJumpWaitMs = Math.min(600, remMs());
        let waitElapsed = 0;
        while (waitElapsed < maxJumpWaitMs) {
          const slice = Math.min(40, maxJumpWaitMs - waitElapsed);
          if (slice <= 0) break;
          await sleep(slice);
          waitElapsed += slice;
          const jumpAlive = ctx.checkAlive();
          if (!jumpAlive.ok) {
            return interrupted(jumpAlive.reason ?? '急停', { pillarsPlaced, harvestedBlocks });
          }
          const yNow = bot.entity?.position?.y ?? curFeet.y;
          if (yNow >= curFeet.y + 1.02) break;
        }

        if (remMs() <= 0) {
          return timedOut('脱坑起跳时预算耗尽');
        }

        const yAtPlace = bot.entity?.position?.y ?? curFeet.y;
        if (yAtPlace < curFeet.y + 1.0) {
          return failure('pit_jump_failed', {
            action: 'jump_failed',
            pillarsPlaced,
            harvestedBlocks,
            escaped: false,
          });
        }

        const placeRes = await runWithTimeoutAndAbort(
          () => bot.placeBlock(refBlock, toVec3(bot, { x: 0, y: 1, z: 0 })),
          Math.max(100, Math.min(remMs(), 3_000)),
          primCtx,
        );
        if (placeRes.ok) {
          const cellAfter = bot.blockAt(toVec3(bot, curFeet));
          if (cellAfter !== null && cellAfter.boundingBox === 'block') {
            placedSuccess = true;
            pillarsPlaced += 1;
            placedItems.push(material.name);
            hooks.onProgress?.();
            hooks.onSelfPlaced?.(curFeet, cellAfter.name || material.name);
          }
        } else {
          const cellAfterErr = bot.blockAt(toVec3(bot, curFeet));
          if (cellAfterErr !== null && cellAfterErr.boundingBox === 'block') {
            placedSuccess = true;
            pillarsPlaced += 1;
            placedItems.push(material.name);
            hooks.onProgress?.();
            hooks.onSelfPlaced?.(curFeet, cellAfterErr.name || material.name);
          } else if (placeRes.kind === 'interrupted') {
            return interrupted(placeRes.reason || '急停', { pillarsPlaced, harvestedBlocks });
          } else if (placeRes.kind === 'timeout') {
            return timedOut(`脱坑垫脚放置超时（已垫高 ${pillarsPlaced} 格）`);
          } else {
            return failure(placeRes.reason, {
              action: 'place_failed',
              pillarsPlaced,
              harvestedBlocks,
              escaped: false,
            });
          }
        }
      } finally {
        bot.setControlState?.('jump', false);
      }

      if (!placedSuccess) {
        return failure('pit_place_unconfirmed', {
          action: 'place_unconfirmed',
          pillarsPlaced,
          harvestedBlocks,
          escaped: false,
        });
      }

      // 落地稳住后再复检是否仍被困
      const settleMsTarget = Math.min(150, remMs());
      for (let settleMs = 0; settleMs < settleMsTarget; settleMs += 50) {
        await sleep(Math.min(50, settleMsTarget - settleMs));
        const sAlive = ctx.checkAlive();
        if (!sAlive.ok) {
          return interrupted(sAlive.reason ?? '急停', { pillarsPlaced, harvestedBlocks });
        }
      }
    }

    const endRaw = bot.entity?.position;
    if (endRaw !== undefined && endRaw !== null) {
      if (!isTrappedInPit(bot, endRaw)) {
        return success({
          action: 'escaped',
          escaped: true,
          pillarsPlaced,
          harvestedBlocks,
          placedItems,
        });
      }
    }

    return failure('pit_escape_incomplete', {
      action: 'incomplete',
      pillarsPlaced,
      harvestedBlocks,
      placedItems,
      escaped: false,
    });
  };
}
