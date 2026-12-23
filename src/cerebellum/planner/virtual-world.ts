/**
 * Cerebellum v2 Layer 3 · 虚拟世界叠加视图（`VirtualWorldReader`）。
 *
 * 职责：
 *   1. 在 `McBotLike` + `BlockSemanticsAdapterLike` 上叠加 A* 单条搜索分支的虚拟方块变更
 *      （`Map<posKey, 'air' | { readonly placed: string }>`），保证并行/分叉搜索互不污染；
 *   2. 基于 `CHEAP_SCAFFOLD_BLOCKS` 统计背包廉价垫脚/搭桥建材余量（`scaffoldBudget`），
 *      严格排除矿石、木材、贵重块与重力块；
 *   3. 支持「先挖阻挡再垫脚/搭桥」、破自然冰融水（`fragile_ice` 覆于水体之上）、
 *      虚拟开启木门/栅栏门，以及合法 `canPlaceAgainst` 依附面检测。
 */

import { CHEAP_SCAFFOLD_BLOCKS } from '../../primitives/pit-escape.js';
import {
  isDoorBlockName,
  isFenceGateBlockName,
  readBlockProperties,
  readDoorHalfState,
  toVec3,
  type BlockPos,
  type McBlockView,
  type McBotLike,
  type Vec3Like as WorldVec3Like,
} from '../../primitives/world.js';
import { normalizeMcBlockName } from '../../runtime/supervisor.js';
import { BlockSemanticsAdapter } from '../adapter/index.js';
import type {
  BlockSemantics,
  BlockSemanticsAdapterLike,
  Vec3Like,
} from '../types.js';

/** 单个方块坐标键（整数网格 `"x,y,z"`）。 */
export function posKeyOf(pos: BlockPos): string {
  return `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
}

/** 将浮点或整数坐标规范化为整数方块坐标。 */
export function floorBlockPos(pos: BlockPos): BlockPos {
  return {
    x: Math.floor(pos.x),
    y: Math.floor(pos.y),
    z: Math.floor(pos.z),
  };
}

/** 分支路径对世界方块的虚拟修改记录。 */
export type VirtualBlockPatch = 'air' | { readonly placed: string };

/** 廉价搭建白名单快速查找集合。 */
export const CHEAP_SCAFFOLD_SET: ReadonlySet<string> = new Set(CHEAP_SCAFFOLD_BLOCKS);

const REPLACEABLE_FOLIAGE_NAMES: ReadonlySet<string> = new Set([
  'short_grass',
  'tall_grass',
  'grass',
  'fern',
  'large_fern',
  'dead_bush',
  'vine',
  'glow_lichen',
  'seagrass',
  'tall_seagrass',
  'kelp',
  'kelp_plant',
  'snow',
]);

const SIX_CARDINAL_DELTAS: readonly BlockPos[] = [
  { x: 0, y: -1, z: 0 },
  { x: 1, y: 0, z: 0 },
  { x: -1, y: 0, z: 0 },
  { x: 0, y: 0, z: 1 },
  { x: 0, y: 0, z: -1 },
  { x: 0, y: 1, z: 0 },
];

/** 判断物品/方块名是否属于允许用于搭桥或垫脚的廉价非重力方块。 */
export function isCheapScaffoldBlockName(rawName: string | null | undefined): boolean {
  const norm = normalizeMcBlockName(rawName);
  return norm !== '' && CHEAP_SCAFFOLD_SET.has(norm);
}

/** 统计背包内全部 `CHEAP_SCAFFOLD_BLOCKS` 可用数量（按优先级有序返回）。 */
export function countCheapScaffoldInventory(bot: McBotLike | null | undefined): {
  readonly total: number;
  readonly counts: ReadonlyMap<string, number>;
} {
  const rawCounts = new Map<string, number>();
  const items =
    typeof bot?.inventory?.items === 'function' ? (bot.inventory.items() ?? []) : [];

  for (const item of items) {
    if (item === null || item === undefined || typeof item.name !== 'string') continue;
    const norm = normalizeMcBlockName(item.name);
    if (!CHEAP_SCAFFOLD_SET.has(norm)) continue;
    const cnt =
      typeof item.count === 'number' && Number.isFinite(item.count) && item.count > 0
        ? Math.floor(item.count)
        : 1;
    rawCounts.set(norm, (rawCounts.get(norm) ?? 0) + cnt);
  }

  // 若极简测试替身未提供 inventory.items() 但有 heldItem，回退读取手持廉价块
  if (items.length === 0 && bot?.heldItem?.name) {
    const norm = normalizeMcBlockName(bot.heldItem.name);
    if (CHEAP_SCAFFOLD_SET.has(norm)) {
      const cnt =
        typeof bot.heldItem.count === 'number' &&
        Number.isFinite(bot.heldItem.count) &&
        bot.heldItem.count > 0
          ? Math.floor(bot.heldItem.count)
          : 1;
      rawCounts.set(norm, (rawCounts.get(norm) ?? 0) + cnt);
    }
  }

  const orderedCounts = new Map<string, number>();
  let total = 0;
  for (const blockName of CHEAP_SCAFFOLD_BLOCKS) {
    const cnt = rawCounts.get(blockName) ?? 0;
    if (cnt > 0) {
      orderedCounts.set(blockName, cnt);
      total += cnt;
    }
  }
  return { total, counts: orderedCounts };
}

/** 判断目标方块当前是否允许被放置的新方块直接替换覆盖。 */
export function isReplaceableForPlacement(semantics: BlockSemantics): boolean {
  if (semantics.isAir) return true;
  if (semantics.isSwimmableWater || semantics.isBubbleColumn) return true;
  if (semantics.name === 'lava' || semantics.name === 'flowing_lava') return true;
  if (REPLACEABLE_FOLIAGE_NAMES.has(semantics.name)) {
    return semantics.name !== 'snow' || semantics.topSurfaceOffset < 0.25;
  }
  return false;
}

function makeVirtualAirBlock(pos: BlockPos): McBlockView {
  return {
    name: 'air',
    diggable: false,
    boundingBox: 'empty',
    position: { x: pos.x, y: pos.y, z: pos.z },
    shapes: [],
  };
}

function makeVirtualWaterBlock(pos: BlockPos): McBlockView {
  return {
    name: 'water',
    diggable: false,
    boundingBox: 'empty',
    position: { x: pos.x, y: pos.y, z: pos.z },
    shapes: [],
    getProperties: () => ({ level: 0 }),
  };
}

function makeVirtualPlacedBlock(name: string, pos: BlockPos): McBlockView {
  return {
    name,
    diggable: true,
    boundingBox: 'block',
    position: { x: pos.x, y: pos.y, z: pos.z },
    shapes: [[0, 0, 0, 1, 1, 1]],
  };
}

function makeVirtualDoorBlock(
  orig: McBlockView,
  pos: BlockPos,
  desiredOpen: boolean,
): McBlockView {
  const origProps = readBlockProperties(orig) ?? {};
  const nextProps: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(origProps)) {
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      nextProps[k] = v;
    }
  }
  for (const fallbackKey of ['facing', 'hinge', 'half'] as const) {
    if (nextProps[fallbackKey] === undefined) {
      const rawTop = Reflect.get(orig as object, fallbackKey);
      if (typeof rawTop === 'string' || typeof rawTop === 'number' || typeof rawTop === 'boolean') {
        nextProps[fallbackKey] = rawTop;
      }
    }
  }
  nextProps['open'] = desiredOpen;
  // 故意省略 shapes，使 BlockSemanticsAdapter / moves 按更新后的 open + facing/hinge 推算精确缝隙中心
  return {
    name: orig.name,
    diggable: orig.diggable,
    boundingBox: desiredOpen ? 'empty' : 'block',
    position: { x: pos.x, y: pos.y, z: pos.z },
    getProperties: () => nextProps,
  };
}

function safeReadBaseBlock(bot: McBotLike, pos: BlockPos): McBlockView | null {
  if (typeof bot.blockAt !== 'function') return null;
  if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) {
    return null;
  }
  const bpos = floorBlockPos(pos);
  try {
    return bot.blockAt(toVec3(bot, bpos)) ?? null;
  } catch {
    return null;
  }
}

/** 跨分支复用的只读底层世界缓存（单次 `plan()` 期间底图不变）。 */
export class BaseWorldBlockCache {
  readonly #bot: McBotLike;
  readonly #adapter: BlockSemanticsAdapterLike;
  readonly #cache = new Map<string, { readonly block: McBlockView | null; readonly semantics: BlockSemantics }>();

  constructor(bot: McBotLike, adapter: BlockSemanticsAdapterLike) {
    this.#bot = bot;
    this.#adapter = adapter;
  }

  readAt(pos: BlockPos): { readonly block: McBlockView | null; readonly semantics: BlockSemantics } {
    const bpos = floorBlockPos(pos);
    const key = `${bpos.x},${bpos.y},${bpos.z}`;
    const hit = this.#cache.get(key);
    if (hit !== undefined) {
      return hit;
    }
    const block = safeReadBaseBlock(this.#bot, bpos);
    const semantics = this.#adapter.classify(block, bpos);
    const entry = { block, semantics };
    this.#cache.set(key, entry);
    return entry;
  }
}

export interface VirtualWorldReaderOptions {
  readonly adapter?: BlockSemanticsAdapterLike;
  readonly baseCache?: BaseWorldBlockCache;
  readonly patches?: ReadonlyMap<string, VirtualBlockPatch>;
  readonly meltedWaterKeys?: ReadonlySet<string>;
  readonly openedDoorKeys?: ReadonlySet<string>;
  readonly doorStateOverrides?: ReadonlyMap<string, boolean>;
  readonly scaffoldBudget?: number;
  readonly scaffoldCounts?: ReadonlyMap<string, number>;
}

/**
 * 虚拟世界叠加视图（支持不可变克隆分叉与就地变更，用于 A* 搜索分支状态隔离）。
 */
export class VirtualWorldReader {
  readonly #bot: McBotLike;
  readonly #adapter: BlockSemanticsAdapterLike;
  readonly #baseCache: BaseWorldBlockCache;
  readonly #patches: Map<string, VirtualBlockPatch>;
  readonly #meltedWaterKeys: Set<string>;
  readonly #openedDoorKeys: Set<string>;
  readonly #doorStateOverrides: Map<string, boolean>;
  readonly #scaffoldCounts: Map<string, number>;
  #scaffoldBudget: number;

  constructor(bot: McBotLike, options: VirtualWorldReaderOptions = {}) {
    this.#bot = bot;
    this.#adapter = options.adapter ?? new BlockSemanticsAdapter();
    this.#baseCache =
      options.baseCache ?? new BaseWorldBlockCache(bot, this.#adapter);
    this.#patches = new Map(options.patches ?? []);
    this.#meltedWaterKeys = new Set(options.meltedWaterKeys ?? []);
    this.#doorStateOverrides = new Map<string, boolean>();
    for (const k of options.openedDoorKeys ?? []) {
      this.#doorStateOverrides.set(k, true);
    }
    if (options.doorStateOverrides !== undefined) {
      for (const [k, v] of options.doorStateOverrides.entries()) {
        this.#doorStateOverrides.set(k, v);
      }
    }
    this.#openedDoorKeys = new Set<string>();
    for (const [k, v] of this.#doorStateOverrides.entries()) {
      if (v) this.#openedDoorKeys.add(k);
    }

    if (options.scaffoldCounts !== undefined) {
      this.#scaffoldCounts = new Map(options.scaffoldCounts);
      let sum = 0;
      for (const cnt of this.#scaffoldCounts.values()) {
        if (cnt > 0) sum += cnt;
      }
      this.#scaffoldBudget =
        options.scaffoldBudget !== undefined
          ? Math.max(0, Math.floor(options.scaffoldBudget))
          : sum;
    } else if (options.scaffoldBudget !== undefined) {
      this.#scaffoldCounts = new Map();
      const budget = Math.max(0, Math.floor(options.scaffoldBudget));
      this.#scaffoldBudget = budget;
      if (budget > 0) {
        this.#scaffoldCounts.set('cobblestone', budget);
      }
    } else {
      const inv = countCheapScaffoldInventory(bot);
      this.#scaffoldCounts = new Map(inv.counts);
      this.#scaffoldBudget = inv.total;
    }
  }

  /** 当前分支剩余可用于搭桥/垫脚的廉价方块总数。 */
  get scaffoldBudget(): number {
    return this.#scaffoldBudget;
  }

  /** 当前分支是否存在任意虚拟块变更。 */
  get hasMutations(): boolean {
    return (
      this.#patches.size > 0 ||
      this.#meltedWaterKeys.size > 0 ||
      this.#doorStateOverrides.size > 0
    );
  }

  /** 返回当前分支补丁表的只读快照（`Map<posKey, 'air' | { placed: string }>`）。 */
  get patches(): ReadonlyMap<string, VirtualBlockPatch> {
    return this.#patches;
  }

  /** 返回融冰成水坐标集合快照。 */
  get meltedWaterKeys(): ReadonlySet<string> {
    return this.#meltedWaterKeys;
  }

  /** 返回虚拟已开门坐标集合快照。 */
  get openedDoorKeys(): ReadonlySet<string> {
    return this.#openedDoorKeys;
  }

  /** 返回各类廉价垫脚方块余量快照。 */
  get scaffoldCounts(): ReadonlyMap<string, number> {
    return this.#scaffoldCounts;
  }

  /** 创建当前虚拟世界状态的独立副本，供新 A* 分支使用。 */
  clone(): VirtualWorldReader {
    return new VirtualWorldReader(this.#bot, {
      adapter: this.#adapter,
      baseCache: this.#baseCache,
      patches: this.#patches,
      meltedWaterKeys: this.#meltedWaterKeys,
      openedDoorKeys: this.#openedDoorKeys,
      doorStateOverrides: this.#doorStateOverrides,
      scaffoldBudget: this.#scaffoldBudget,
      scaffoldCounts: this.#scaffoldCounts,
    });
  }

  /** 判断指定格是否在本分支中被虚拟放置过（`isSelfPlaced` 联动用）。 */
  isVirtuallyPlaced(pos: BlockPos): boolean {
    const patch = this.#patches.get(posKeyOf(pos));
    return patch !== undefined && patch !== 'air';
  }

  /** 读取叠加虚拟补丁后的方块对象（未加载返回 `null`）。 */
  getBlock(pos: BlockPos): McBlockView | null {
    if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) {
      return null;
    }
    const bpos = floorBlockPos(pos);
    const key = `${bpos.x},${bpos.y},${bpos.z}`;

    if (this.#meltedWaterKeys.has(key)) {
      return makeVirtualWaterBlock(bpos);
    }

    const patch = this.#patches.get(key);
    if (patch === 'air') {
      return makeVirtualAirBlock(bpos);
    }
    if (patch !== undefined) {
      return makeVirtualPlacedBlock(patch.placed, bpos);
    }

    const base = this.#baseCache.readAt(bpos);
    const doorOverride = this.#doorStateOverrides.get(key);
    if (base.block !== null && doorOverride !== undefined) {
      return makeVirtualDoorBlock(base.block, bpos, doorOverride);
    }
    return base.block;
  }

  /** 读取叠加虚拟补丁后的方块对象与跨版本语义视图。 */
  readAt(pos: BlockPos): { readonly block: McBlockView | null; readonly semantics: BlockSemantics } {
    if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) {
      return { block: null, semantics: this.#adapter.classify(null) };
    }
    const bpos = floorBlockPos(pos);
    const key = `${bpos.x},${bpos.y},${bpos.z}`;

    if (this.#meltedWaterKeys.has(key)) {
      const wblk = makeVirtualWaterBlock(bpos);
      return { block: wblk, semantics: this.#adapter.classify(wblk, bpos) };
    }

    const patch = this.#patches.get(key);
    if (patch === 'air') {
      const ablk = makeVirtualAirBlock(bpos);
      return { block: ablk, semantics: this.#adapter.classify(ablk, bpos) };
    }
    if (patch !== undefined) {
      const pblk = makeVirtualPlacedBlock(patch.placed, bpos);
      return { block: pblk, semantics: this.#adapter.classify(pblk, bpos) };
    }

    const base = this.#baseCache.readAt(bpos);
    const doorOverride = this.#doorStateOverrides.get(key);
    if (base.block !== null && doorOverride !== undefined) {
      const dblk = makeVirtualDoorBlock(base.block, bpos, doorOverride);
      return { block: dblk, semantics: this.#adapter.classify(dblk, bpos) };
    }
    return base;
  }

  /** 按 `CHEAP_SCAFFOLD_BLOCKS` 优先级挑出下一块可用建材名；无库存返回 `null`。 */
  nextScaffoldItem(): string | null {
    if (this.#scaffoldBudget <= 0) return null;
    for (const blockName of CHEAP_SCAFFOLD_BLOCKS) {
      const cnt = this.#scaffoldCounts.get(blockName) ?? 0;
      if (cnt > 0) return blockName;
    }
    return null;
  }

  /** 返回当前剩余可用廉价建材名列表（按优先级去重）。 */
  availableScaffoldItems(): readonly string[] {
    if (this.#scaffoldBudget <= 0) return [];
    const list: string[] = [];
    for (const blockName of CHEAP_SCAFFOLD_BLOCKS) {
      const cnt = this.#scaffoldCounts.get(blockName) ?? 0;
      if (cnt > 0) list.push(blockName);
    }
    return list;
  }

  /** 检查目标位置是否存在至少一个合法的实心依附面（`canPlaceAgainst`）且目标格自身可替换。 */
  canPlaceAgainst(pos: BlockPos): { readonly ok: true; readonly referencePos: BlockPos } | { readonly ok: false } {
    const bpos = floorBlockPos(pos);
    const cur = this.readAt(bpos);
    if (cur.block === null || !isReplaceableForPlacement(cur.semantics)) {
      return { ok: false };
    }

    for (const delta of SIX_CARDINAL_DELTAS) {
      const refPos: BlockPos = {
        x: bpos.x + delta.x,
        y: bpos.y + delta.y,
        z: bpos.z + delta.z,
      };
      const ref = this.readAt(refPos);
      if (ref.block === null) continue;
      if (
        ref.semantics.isAir ||
        ref.semantics.isFluid ||
        ref.semantics.isSwimmableWater ||
        ref.semantics.isLavaFire ||
        ref.semantics.isBubbleColumn
      ) {
        continue;
      }
      if (ref.semantics.isSolidFloor || ref.semantics.isStandable) {
        return { ok: true, referencePos: refPos };
      }
    }
    return { ok: false };
  }

  /**
   * 在当前虚拟世界实例上应用挖掘变更（返回新视图时请先 `clone()`）。
   * 若破坏的方块是覆于可游水体正上方的自然脆弱冰（`fragile_ice`），按 MC 机制转为水面源块。
   */
  applyBreak(pos: BlockPos, options?: { readonly hasSilkTouch?: boolean }): this {
    const bpos = floorBlockPos(pos);
    const key = `${bpos.x},${bpos.y},${bpos.z}`;
    const cur = this.readAt(bpos);

    this.#openedDoorKeys.delete(key);
    this.#doorStateOverrides.delete(key);
    this.#patches.set(key, 'air');

    if (
      cur.block !== null &&
      cur.semantics.iceKind === 'fragile_ice' &&
      options?.hasSilkTouch !== true
    ) {
      const below = this.readAt({ x: bpos.x, y: bpos.y - 1, z: bpos.z });
      if (below.block !== null && below.semantics.isSwimmableWater) {
        this.#meltedWaterKeys.add(key);
        return this;
      }
    }
    this.#meltedWaterKeys.delete(key);
    return this;
  }

  /** 在当前虚拟世界实例上应用一次廉价方块放置并扣减 `scaffoldBudget`。 */
  applyPlace(pos: BlockPos, preferredBlockName?: string): string | null {
    if (this.#scaffoldBudget <= 0) return null;
    let chosen: string | null = null;
    if (preferredBlockName !== undefined && isCheapScaffoldBlockName(preferredBlockName)) {
      const norm = normalizeMcBlockName(preferredBlockName);
      if ((this.#scaffoldCounts.get(norm) ?? 0) > 0) {
        chosen = norm;
      }
    }
    if (chosen === null) {
      chosen = this.nextScaffoldItem();
    }
    if (chosen === null) return null;

    const bpos = floorBlockPos(pos);
    const key = `${bpos.x},${bpos.y},${bpos.z}`;
    this.#meltedWaterKeys.delete(key);
    this.#openedDoorKeys.delete(key);
    this.#doorStateOverrides.delete(key);
    this.#patches.set(key, { placed: chosen });

    const prev = this.#scaffoldCounts.get(chosen) ?? 0;
    if (prev <= 1) {
      this.#scaffoldCounts.delete(chosen);
    } else {
      this.#scaffoldCounts.set(chosen, prev - 1);
    }
    this.#scaffoldBudget = Math.max(0, this.#scaffoldBudget - 1);
    return chosen;
  }

  /** 在当前虚拟世界实例上应用受控开关门（同步更新双格木门上下半扇）。 */
  applyOpenDoor(pos: BlockPos, desiredOpen = true): this {
    const bpos = floorBlockPos(pos);
    const cur = this.readAt(bpos);
    if (cur.block === null || !cur.semantics.isDoorLike || cur.semantics.doorIsIron) {
      return this;
    }

    const setOverride = (k: string): void => {
      this.#doorStateOverrides.set(k, desiredOpen);
      if (desiredOpen) {
        this.#openedDoorKeys.add(k);
      } else {
        this.#openedDoorKeys.delete(k);
      }
    };

    const key = `${bpos.x},${bpos.y},${bpos.z}`;
    setOverride(key);

    if (isDoorBlockName(cur.semantics.name) && !isFenceGateBlockName(cur.semantics.name)) {
      const curHalf = readDoorHalfState(cur.block);
      const dyList: readonly number[] =
        curHalf === 'lower' ? [1] : curHalf === 'upper' ? [-1] : [-1, 1];
      for (const dy of dyList) {
        const pairPos: BlockPos = { x: bpos.x, y: bpos.y + dy, z: bpos.z };
        const pair = this.readAt(pairPos);
        if (
          pair.block !== null &&
          isDoorBlockName(pair.semantics.name) &&
          !isFenceGateBlockName(pair.semantics.name) &&
          !pair.semantics.doorIsIron
        ) {
          const pairHalf = readDoorHalfState(pair.block);
          if (
            curHalf === null ||
            pairHalf === null ||
            (curHalf === 'lower' && pairHalf === 'upper') ||
            (curHalf === 'upper' && pairHalf === 'lower')
          ) {
            setOverride(`${pairPos.x},${pairPos.y},${pairPos.z}`);
          }
        }
      }
    }
    return this;
  }

  /**
   * 构造供 `DigSafetyEvaluator` / `ToolMiningAdapter` / `hasClearWalkSight` 消费的 `McBotLike` 代理。
   */
  asBotView(selfPosition?: Vec3Like | null): McBotLike {
    const baseBot = this.#bot;
    const reader = this;
    const fallbackOrigin = selfPosition ?? baseBot.entity?.position ?? null;
    const toLocalVec3 = (x: number, y: number, z: number): WorldVec3Like => ({
      x,
      y,
      z,
      floored: () => toLocalVec3(Math.floor(x), Math.floor(y), Math.floor(z)),
      offset: (dx: number, dy: number, dz: number) => toLocalVec3(x + dx, y + dy, z + dz),
    });

    const entityView =
      fallbackOrigin !== null
        ? {
            position: toLocalVec3(
              fallbackOrigin.x,
              fallbackOrigin.y,
              fallbackOrigin.z,
            ),
          }
        : null;

    const basePlayers = Reflect.get(baseBot as object, 'players');
    const baseUsername = Reflect.get(baseBot as object, 'username');

    return {
      entity: entityView,
      heldItem: baseBot.heldItem ?? null,
      ...(baseBot.entities !== undefined ? { entities: baseBot.entities } : {}),
      ...(basePlayers !== undefined ? { players: basePlayers } : {}),
      ...(typeof baseUsername === 'string' ? { username: baseUsername } : {}),
      ...(baseBot.health !== undefined ? { health: baseBot.health } : {}),
      ...(baseBot.food !== undefined ? { food: baseBot.food } : {}),
      ...(baseBot.time !== undefined ? { time: baseBot.time } : {}),
      ...(baseBot.inventory !== undefined ? { inventory: baseBot.inventory } : {}),
      ...(baseBot.registry !== undefined ? { registry: baseBot.registry } : {}),
      ...(baseBot.game !== undefined ? { game: baseBot.game } : {}),
      blockAt(pos: BlockPos): McBlockView | null {
        return reader.getBlock(pos);
      },
      dig: async (block, forceLook, digFace) => {
        if (typeof baseBot.dig === 'function') {
          return baseBot.dig(block, forceLook, digFace);
        }
      },
      placeBlock: async (referenceBlock, faceVector) => {
        if (typeof baseBot.placeBlock === 'function') {
          return baseBot.placeBlock(referenceBlock, faceVector);
        }
      },
      attack: async (entity) => {
        if (typeof baseBot.attack === 'function') {
          return baseBot.attack(entity);
        }
      },
      equip: async (item, destination) => {
        if (typeof baseBot.equip === 'function') {
          return baseBot.equip(item, destination);
        }
      },
      entityById: (id) =>
        typeof baseBot.entityById === 'function' ? baseBot.entityById(id) : null,
      itemByName: (name) =>
        typeof baseBot.itemByName === 'function' ? baseBot.itemByName(name) : null,
      waitForTicks: async (n) => {
        if (typeof baseBot.waitForTicks === 'function') {
          return baseBot.waitForTicks(n);
        }
      },
      chat: (message) => {
        if (typeof baseBot.chat === 'function') {
          baseBot.chat(message);
        }
      },
    };
  }
}
