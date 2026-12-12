/**
 * Cerebellum v2 Layer 5 · 长水体脱困状态机（`WaterEscapeMachine`）。
 *
 * 唯一退出门（完整退出不变式）：
 *   ① 站上干燥可站立实体/冰面（`landedOnSolidDry === true`，脚/头非水且下方可站稳定 >= 2 切片）；或
 *   ② 头顶开阔无冰/实体遮挡、头出水面且 `(oxygen === null || oxygen >= 18)`（且非水中未知氧态），
 *      并已完成可达干岸探测与推进尝试。
 *   - 绝不在刚过 `y=62.0` 低氧（`oxygen < 18` 或水中 `oxygenLevel === null`）时松 `jump` 退出；
 *   - 绝不回退按 `sneak` 沉底。
 *
 * 冰盖封顶自救：
 *   - 先用 `8` 格横向 BFS 寻找开放气穴 / 冰洞游出；
 *   - 若 `8` 格全封顶且头顶为自然 `ice` / `frosted_ice`，经 `DigSafetyEvaluator.checkCanDig(..., { mode: 'water_ice_escape', allowFragileIceBreak: true })`
 *     与 `ProtectedZones` / 功能锚点双重校验放行后，稳浮敲开 1×1 自然冰洞并跃上冰面；
 *   - 位于 `ProtectedZones` 或锚点旁严禁破坏，诚实返回 `surface_ceiling_blocked`。
 */

import {
  digBlock,
  HAZARDOUS_MOVE_BLOCKS,
  toVec3,
  type BlockPos,
  type McBlockView,
  type McBotLike,
} from '../../primitives/world.js';
import { isProtectedPlayerStructureName, normalizeMcBlockName } from '../../runtime/supervisor.js';
import { BlockSemanticsAdapter } from '../adapter/index.js';
import { DigSafetyEvaluator } from '../safety/index.js';
import type {
  BlockSemanticsAdapterLike,
  BuildingProtectionClassifierLike,
  DigSafetyEvaluatorLike,
  MovementExecutorLike,
  PathPlannerLike,
  ProtectedZoneRegistryLike,
  Vec3Like,
  WaterEscapePhase,
  WaterEscapeReport,
} from '../types.js';

export const MAX_WATER_ICE_SEARCH_RADIUS = 8;
export const WATER_SAFE_OXYGEN_THRESHOLD = 18;
export const WATER_DRY_STABLE_SLICES_REQUIRED = 2;
export const WATER_ESCAPE_SLICE_MS = 50;

const SIX_NEIGHBOR_DELTAS: readonly (readonly [number, number, number])[] = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
];

const CARDINAL_DIRS: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

const WATER_LIKE_EXACT_NAMES: ReadonlySet<string> = new Set([
  'water',
  'flowing_water',
  'bubble_column',
  'seagrass',
  'tall_seagrass',
  'kelp',
  'kelp_plant',
]);

const SOFT_NATURAL_WATER_CEILING_NAMES: ReadonlySet<string> = new Set([
  'dirt',
  'grass_block',
  'coarse_dirt',
  'rooted_dirt',
  'podzol',
  'mud',
  'clay',
  'snow_block',
  'gravel',
  'sand',
  'red_sand',
]);

const WALL_MOUNTED_ANCHOR_EXACT: ReadonlySet<string> = new Set([
  'wall_torch',
  'soul_wall_torch',
  'redstone_wall_torch',
  'ladder',
  'lever',
  'tripwire_hook',
]);

const WALL_MOUNTED_ANCHOR_SUFFIXES: readonly string[] = [
  '_wall_sign',
  '_wall_hanging_sign',
  '_button',
  '_wall_banner',
  '_wall_head',
  '_wall_skull',
];

function isSoftNaturalWaterCeilingName(name: string): boolean {
  const norm = normalizeMcBlockName(name);
  return SOFT_NATURAL_WATER_CEILING_NAMES.has(norm) || norm.endsWith('_leaves');
}

function isWaterCeilingAnchorDependent(
  dx: number,
  dy: number,
  dz: number,
  name: string,
  block: McBlockView,
): boolean {
  const norm = normalizeMcBlockName(name);
  if (dy === 1 && dx === 0 && dz === 0) {
    return true;
  }
  if (dy === -1 && dx === 0 && dz === 0) {
    if (typeof block.getProperties === 'function') {
      try {
        const props = block.getProperties();
        if (props?.['hanging'] === true) return true;
        const face = props?.['face'];
        if (typeof face === 'string' && face.toLowerCase() === 'ceiling') return true;
      } catch {
        /* ignore */
      }
    }
    return (norm.endsWith('_hanging_sign') && !norm.endsWith('_wall_hanging_sign')) || norm === 'bell';
  }
  return (
    WALL_MOUNTED_ANCHOR_EXACT.has(norm) ||
    WALL_MOUNTED_ANCHOR_SUFFIXES.some((suffix) => norm.endsWith(suffix))
  );
}

const CONTROL_KEYS_TO_CLEAR: readonly string[] = [
  'forward',
  'back',
  'left',
  'right',
  'jump',
  'sprint',
  'sneak',
];

export interface WaterEscapeGuardResult {
  readonly ok: boolean;
  readonly reason?: string;
  readonly detail?: string;
}

export interface WaterEscapeHooks {
  readonly checkWithinAutonomyRadius?: (pos: BlockPos) => WaterEscapeGuardResult;
  readonly checkDigAllowed?: (pos: BlockPos, blockName: string | null) => WaterEscapeGuardResult;
  readonly digBlock?: (
    pos: BlockPos,
    block: McBlockView,
  ) => Promise<{ readonly ok: boolean; readonly reason?: string }>;
  readonly planner?: PathPlannerLike;
  readonly executor?: MovementExecutorLike;
  readonly preferDirection?: { readonly dx: number; readonly dz: number };
  readonly onProgress?: () => void;
}

export interface WaterEscapeContext {
  readonly checkAlive: () => { readonly ok: boolean; readonly reason?: string };
  readonly remainingMs: number;
  readonly signal?: AbortSignal;
  readonly now?: number;
}

export interface WaterEscapeOptions {
  readonly semanticsAdapter?: BlockSemanticsAdapterLike;
  readonly safetyEvaluator?: DigSafetyEvaluatorLike & {
    readonly zones?: ProtectedZoneRegistryLike;
    readonly buildingClassifier?: BuildingProtectionClassifierLike;
  };
  readonly zones?: ProtectedZoneRegistryLike;
  readonly maxHorizontalSearch?: number;
  readonly oxygenSafeThreshold?: number;
  readonly dryStableSlicesRequired?: number;
  readonly sliceMs?: number;
  readonly allowIceBreak?: boolean;
  /** 露天河海及有气隙地下河优先上浮至可呼吸水面直接交权，不强拉回身后的旧岸（破冰仍必须登冰）。 */
  readonly preferOpenSurface?: boolean;
  readonly now?: () => number;
}

export interface WaterExitInvariantSnapshot {
  readonly canExit: boolean;
  readonly gate: 'dry_land' | 'open_surface' | 'none';
  readonly landedOnSolidDry: boolean;
  readonly headOutOfWater: boolean;
  readonly openSkyAbove: boolean;
  readonly oxygen: number | null;
  readonly feetInWater: boolean;
  readonly inWaterNow: boolean;
}

export interface WaterEscapeResult extends WaterEscapeReport {
  readonly sidestepped: boolean;
  readonly ascended: number;
  readonly exitGate: 'dry_land' | 'open_surface' | 'none';
}

interface ShoreTargetResult {
  readonly target: BlockPos;
  readonly waypoints: readonly BlockPos[];
}

function sleepSlice(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      resolve();
    };
    const onAbort = (): void => {
      clearTimeout(timer);
      finish();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function readProp(obj: unknown, key: string): unknown {
  if (obj === null || obj === undefined || typeof obj !== 'object') return undefined;
  return Reflect.get(obj, key);
}

function readBooleanProp(obj: unknown, key: string): boolean | null {
  const v = readProp(obj, key);
  return typeof v === 'boolean' ? v : null;
}

function readFiniteNumberProp(obj: unknown, key: string): number | null {
  const v = readProp(obj, key);
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function readSelfPos(bot: McBotLike): Vec3Like | null {
  const pos = bot.entity?.position;
  if (
    pos === null ||
    pos === undefined ||
    !Number.isFinite(pos.x) ||
    !Number.isFinite(pos.y) ||
    !Number.isFinite(pos.z)
  ) {
    return null;
  }
  return { x: pos.x, y: pos.y, z: pos.z };
}

function readOxygenLevel(bot: McBotLike): number | null {
  return (
    readFiniteNumberProp(bot, 'oxygenLevel') ??
    readFiniteNumberProp(bot.entity, 'oxygenLevel')
  );
}

function readExplicitInWaterFlag(bot: McBotLike): boolean | null {
  const botFlag = readBooleanProp(bot, 'isInWater');
  if (botFlag !== null) return botFlag;
  return readBooleanProp(bot.entity, 'isInWater');
}

function safeBlockAt(bot: McBotLike, pos: BlockPos): McBlockView | null {
  if (typeof bot.blockAt !== 'function') return null;
  try {
    return bot.blockAt(toVec3(bot, pos)) ?? null;
  } catch {
    return null;
  }
}

function releaseAllMovementControls(bot: McBotLike): void {
  if (typeof bot.setControlState === 'function') {
    for (const ctrl of CONTROL_KEYS_TO_CLEAR) {
      if (ctrl === 'sneak') {
        try {
          bot.setControlState('sneak', false);
        } catch {
          /* ignore */
        }
        continue;
      }
      try {
        bot.setControlState(ctrl, false);
      } catch {
        /* ignore */
      }
    }
  }
  if (typeof bot.clearControlStates === 'function') {
    try {
      bot.clearControlStates();
    } catch {
      /* ignore */
    }
  }
}

async function lookTowardPoint(bot: McBotLike, from: Vec3Like, target: Vec3Like): Promise<void> {
  if (typeof bot.look !== 'function') return;
  const dx = target.x - from.x;
  const dz = target.z - from.z;
  const dy = target.y - from.y;
  const horiz = Math.hypot(dx, dz);
  if (horiz <= 1e-6 && Math.abs(dy) <= 1e-6) return;
  const yaw = horiz > 1e-6 ? Math.atan2(-dx, -dz) : (readFiniteNumberProp(bot.entity, 'yaw') ?? 0);
  const pitch = Math.atan2(dy, Math.max(horiz, 1e-6));
  try {
    await bot.look(yaw, pitch, true);
  } catch {
    /* 转向失败不阻断脱困主循环 */
  }
}

function reconstructWaypoints(
  parents: ReadonlyMap<string, { readonly pos: BlockPos; readonly prevKey: string | null }>,
  endKey: string,
): readonly BlockPos[] {
  const path: BlockPos[] = [];
  let cur: string | null = endKey;
  while (cur !== null) {
    const node = parents.get(cur);
    if (node === undefined) break;
    if (node.prevKey !== null) {
      path.push(node.pos);
    }
    cur = node.prevKey;
  }
  path.reverse();
  return path;
}

function stopDiggingSafely(bot: McBotLike): void {
  const fn = readProp(bot, 'stopDigging');
  if (typeof fn === 'function') {
    try {
      Reflect.apply(fn, bot, []);
    } catch {
      /* ignore */
    }
  }
}

/**
 * Layer 5 长水体脱困状态机。
 */
export class WaterEscapeMachine {
  readonly #adapter: BlockSemanticsAdapterLike;
  readonly #safety: DigSafetyEvaluatorLike & {
    readonly zones?: ProtectedZoneRegistryLike;
    readonly buildingClassifier?: BuildingProtectionClassifierLike;
  };
  readonly #zones: ProtectedZoneRegistryLike | null;
  readonly #maxHorizontalSearch: number;
  readonly #oxygenSafeThreshold: number;
  readonly #dryStableSlicesRequired: number;
  readonly #sliceMs: number;
  readonly #allowIceBreak: boolean;
  readonly #preferOpenSurface: boolean;
  readonly #now: () => number;

  #phase: WaterEscapePhase = 'idle';

  constructor(options: WaterEscapeOptions = {}) {
    this.#adapter = options.semanticsAdapter ?? new BlockSemanticsAdapter();
    this.#safety =
      options.safetyEvaluator ??
      new DigSafetyEvaluator({
        adapter: this.#adapter,
        ...(options.zones !== undefined ? { zones: options.zones } : {}),
      });
    this.#zones = options.zones ?? this.#safety.zones ?? null;
    this.#maxHorizontalSearch = Math.max(
      1,
      Math.min(16, Math.floor(options.maxHorizontalSearch ?? MAX_WATER_ICE_SEARCH_RADIUS)),
    );
    this.#oxygenSafeThreshold = Math.max(
      1,
      Math.min(20, options.oxygenSafeThreshold ?? WATER_SAFE_OXYGEN_THRESHOLD),
    );
    this.#dryStableSlicesRequired = Math.max(
      1,
      Math.floor(options.dryStableSlicesRequired ?? WATER_DRY_STABLE_SLICES_REQUIRED),
    );
    this.#sliceMs = Math.max(15, Math.min(50, Math.floor(options.sliceMs ?? WATER_ESCAPE_SLICE_MS)));
    this.#allowIceBreak = options.allowIceBreak ?? true;
    this.#preferOpenSurface = options.preferOpenSurface === true;
    this.#now = options.now ?? (() => Date.now());
  }

  get phase(): WaterEscapePhase {
    return this.#phase;
  }

  /** 判断指定方块是否属于广义水体（含 4 种含水植物、`bubble_column` 与 `waterlogged`）。 */
  isWaterLikeBlock(block: McBlockView | null | undefined): boolean {
    if (block === null || block === undefined) return false;
    const norm = normalizeMcBlockName(block.name);
    if (WATER_LIKE_EXACT_NAMES.has(norm)) return true;
    return this.#adapter.classify(block).isWaterLike;
  }

  /** 判定头部（含头格与眼高）是否已真实离开水体与阻挡方块（头在水中且氧为 null 绝不误判出水）。 */
  isHeadOutOfWater(bot: McBotLike, pos: Vec3Like): boolean {
    const fx = Math.floor(pos.x);
    const fy = Math.floor(pos.y);
    const fz = Math.floor(pos.z);

    const headPos: BlockPos = { x: fx, y: fy + 1, z: fz };
    const eyePos: BlockPos = { x: fx, y: Math.floor(pos.y + 1.62), z: fz };

    const headBlock = safeBlockAt(bot, headPos);
    const eyeBlock = eyePos.y === headPos.y ? headBlock : safeBlockAt(bot, eyePos);

    if (this.isWaterLikeBlock(headBlock) || this.isWaterLikeBlock(eyeBlock)) {
      return false;
    }

    if (headBlock !== null) {
      const headSem = this.#adapter.classify(headBlock, headPos);
      if (
        headSem.iceKind !== 'none' ||
        headSem.isWaterloggedSolid ||
        headSem.isLavaFire ||
        !headSem.isPassable
      ) {
        return false;
      }
      if (eyeBlock !== null) {
        const eyeSem = this.#adapter.classify(eyeBlock, eyePos);
        if (
          eyeSem.iceKind !== 'none' ||
          eyeSem.isWaterloggedSolid ||
          eyeSem.isLavaFire ||
          !eyeSem.isPassable
        ) {
          return false;
        }
      }
      return true;
    }

    // 头部方块未加载时，必须同时校验脚部与实体水中标志，避免水中 oxygen === null 时误判
    const feetBlock = safeBlockAt(bot, { x: fx, y: fy, z: fz });
    const feetInWater = this.isWaterLikeBlock(feetBlock);
    const explicitWaterFlag = readExplicitInWaterFlag(bot) === true;
    return !feetInWater && !explicitWaterFlag;
  }

  /**
   * 判定指定整数水柱从 `startY` 向上是否通畅到达开阔空气。
   * 严格拦截 `ice` / `frosted_ice` / `packed_ice` / `blue_ice` 与含水植物/含水固体，防把冰盖或水草当空气。
   */
  isWaterColumnClearToAir(bot: McBotLike, x: number, startY: number, z: number): boolean {
    const ix = Math.floor(x);
    const iy = Math.floor(startY);
    const iz = Math.floor(z);

    for (let dy = 0; dy <= 16; dy += 1) {
      const probePos: BlockPos = { x: ix, y: iy + dy, z: iz };
      const blk = safeBlockAt(bot, probePos);
      if (blk === null) return true;

      const sem = this.#adapter.classify(blk, probePos);
      if (sem.iceKind !== 'none') return false;
      if (sem.isLavaFire || HAZARDOUS_MOVE_BLOCKS.has(sem.name)) return false;
      if (sem.isWaterloggedSolid) return false;
      if (sem.isSwimmableWater || sem.isBubbleColumn || this.isWaterLikeBlock(blk)) {
        continue;
      }
      if (sem.isAir) return true;
      if (sem.isSolidFloor || sem.isStandable || blk.boundingBox === 'block' || !sem.isPassable) {
        return false;
      }
      if (sem.isPassable) return true;
    }
    return true;
  }

  /** 判断是否稳定站在干燥可站立实体或冰面上（脚/头非水且下方支撑可站）。 */
  isStandingOnSolidDry(bot: McBotLike, pos: Vec3Like): boolean {
    if (typeof bot.blockAt !== 'function') {
      return false;
    }
    const fx = Math.floor(pos.x);
    const fy = Math.floor(pos.y);
    const fz = Math.floor(pos.z);

    const headPos: BlockPos = { x: fx, y: fy + 1, z: fz };
    const eyePos: BlockPos = { x: fx, y: Math.floor(pos.y + 1.62), z: fz };
    const head = this.#adapter.readAt(bot, headPos);
    const eye = eyePos.y === headPos.y ? head : this.#adapter.readAt(bot, eyePos);
    if (
      head.block === null ||
      head.semantics.isWaterLike ||
      head.semantics.isLavaFire ||
      !head.semantics.isPassable
    ) {
      return false;
    }
    if (
      eye.block !== null &&
      (eye.semantics.isWaterLike || eye.semantics.isLavaFire || !eye.semantics.isPassable)
    ) {
      return false;
    }

    const feetPos: BlockPos = { x: fx, y: fy, z: fz };
    const feet = this.#adapter.readAt(bot, feetPos);
    if (feet.block === null || feet.semantics.isWaterLike || feet.semantics.isLavaFire) {
      return false;
    }

    const frac = pos.y - fy;
    if (
      frac > 0.15 &&
      feet.semantics.isStandable &&
      !feet.semantics.isWaterLike &&
      !feet.semantics.isLavaFire
    ) {
      const topY = fy + feet.semantics.topSurfaceOffset;
      return Math.abs(pos.y - topY) <= 0.28;
    }

    if (!feet.semantics.isPassable) {
      return false;
    }

    const supportY = Math.floor(pos.y + 1e-5) - 1;
    const supportPos: BlockPos = { x: fx, y: supportY, z: fz };
    const support = this.#adapter.readAt(bot, supportPos);
    if (
      support.block === null ||
      !support.semantics.isStandable ||
      support.semantics.isWaterLike ||
      support.semantics.isLavaFire
    ) {
      return false;
    }

    const expectedTopY = supportY + support.semantics.topSurfaceOffset;
    return Math.abs(pos.y - expectedTopY) <= 0.28;
  }

  /** 评估当前完整退出不变式（唯一退出门）。 */
  evaluateExitInvariant(
    bot: McBotLike,
    pos: Vec3Like,
    dryStableSlices: number,
    hasAttemptedShore = false,
    hasReachableShore = false,
    physicsClearedWater = false,
    forbidOpenSurface = false,
  ): WaterExitInvariantSnapshot {
    const fx = Math.floor(pos.x);
    const fy = Math.floor(pos.y);
    const fz = Math.floor(pos.z);

    const feetBlk = safeBlockAt(bot, { x: fx, y: fy, z: fz });
    const feetInWater = this.isWaterLikeBlock(feetBlk);
    const explicitInWater = physicsClearedWater ? false : readExplicitInWaterFlag(bot);
    const headOutOfWater = this.isHeadOutOfWater(bot, pos);
    const openSkyAbove =
      headOutOfWater && this.isWaterColumnClearToAir(bot, fx, fy + 2, fz);
    const breathableSurface =
      openSkyAbove ||
      (this.#preferOpenSurface &&
        headOutOfWater &&
        this.isWaterColumnClearToAir(bot, fx, fy + 1, fz));
    const oxygen = readOxygenLevel(bot);
    const onDryNow = this.isStandingOnSolidDry(bot, pos);
    const landedOnSolidDry = onDryNow && dryStableSlices >= this.#dryStableSlicesRequired;

    const inWaterNow =
      !onDryNow && (feetInWater || !headOutOfWater || explicitInWater === true);

    if (landedOnSolidDry) {
      return {
        canExit: true,
        gate: 'dry_land',
        landedOnSolidDry: true,
        headOutOfWater,
        openSkyAbove,
        oxygen,
        feetInWater,
        inWaterNow,
      };
    }

    // 门 ②：头顶存在可呼吸空气层 + 头出水面 + 氧充足（绝不在刚过 y=62.0 低氧或水中 oxygen===null 时早退）
    const oxygenSufficient = physicsClearedWater
      ? true
      : oxygen !== null
        ? oxygen >= this.#oxygenSafeThreshold
        : !inWaterNow ||
          (explicitInWater === false &&
            (this.#preferOpenSurface || !hasReachableShore || hasAttemptedShore));

    const canExitOpenSurface =
      !forbidOpenSurface &&
      breathableSurface &&
      headOutOfWater &&
      oxygenSufficient &&
      (this.#preferOpenSurface || !hasReachableShore || hasAttemptedShore);

    return {
      canExit: canExitOpenSurface,
      gate: canExitOpenSurface ? 'open_surface' : 'none',
      landedOnSolidDry: false,
      headOutOfWater,
      openSkyAbove,
      oxygen,
      feetInWater,
      inWaterNow,
    };
  }

  /**
   * 8 格横向有界 BFS：在冰盖或实心顶盖下搜索最近开放气穴 / 冰洞 / 通顶水柱。
   */
  findSurfaceExit(
    bot: McBotLike,
    startPos: Vec3Like,
    hooks: WaterEscapeHooks = {},
    maxRadius = this.#maxHorizontalSearch,
  ): BlockPos | null {
    const fx = Math.floor(startPos.x);
    const fy = Math.floor(startPos.y);
    const fz = Math.floor(startPos.z);
    const start: BlockPos = { x: fx, y: fy, z: fz };
    const key = (p: BlockPos): string => `${p.x},${p.y},${p.z}`;
    const visited = new Set<string>([key(start)]);
    const queue: { readonly pos: BlockPos; readonly steps: number }[] = [{ pos: start, steps: 0 }];

    let head = 0;
    while (head < queue.length) {
      const cur = queue[head]!;
      head += 1;
      if (cur.steps >= maxRadius) continue;

      for (const [dx, dz] of CARDINAL_DIRS) {
        const nx = cur.pos.x + dx;
        const nz = cur.pos.z + dz;
        if (Math.abs(nx - fx) > maxRadius || Math.abs(nz - fz) > maxRadius) continue;

        for (const dy of [0, 1, -1] as const) {
          const ny = cur.pos.y + dy;
          if (ny < fy - 2 || ny > fy + 4) continue;
          const nextPos: BlockPos = { x: nx, y: ny, z: nz };
          const k = key(nextPos);
          if (visited.has(k)) continue;

          if (hooks.checkWithinAutonomyRadius !== undefined) {
            const guard = hooks.checkWithinAutonomyRadius({ x: nx + 0.5, y: ny, z: nz + 0.5 });
            if (!guard.ok) continue;
          }

          if (dy === 1) {
            const curAbove = this.#adapter.readAt(bot, { x: cur.pos.x, y: cur.pos.y + 2, z: cur.pos.z });
            if (curAbove.block === null || !this.#isTraversableWaterOrAir(curAbove.block, { x: cur.pos.x, y: cur.pos.y + 2, z: cur.pos.z })) {
              continue;
            }
          } else if (dy === -1) {
            const dropHead = this.#adapter.readAt(bot, { x: nx, y: cur.pos.y + 1, z: nz });
            if (dropHead.block === null || !this.#isTraversableWaterOrAir(dropHead.block, { x: nx, y: cur.pos.y + 1, z: nz })) {
              continue;
            }
          }

          const feet = safeBlockAt(bot, nextPos);
          const headBlk = safeBlockAt(bot, { x: nx, y: ny + 1, z: nz });
          if (!this.#isTraversableWaterOrAir(feet, nextPos)) continue;
          if (!this.#isTraversableWaterOrAir(headBlk, { x: nx, y: ny + 1, z: nz })) continue;

          visited.add(k);
          const clearStartY = this.#preferOpenSurface ? ny + 1 : ny + 2;
          if (this.isWaterColumnClearToAir(bot, nx, clearStartY, nz)) {
            return nextPos;
          }
          queue.push({ pos: nextPos, steps: cur.steps + 1 });
        }
      }
    }

    return null;
  }

  /**
   * 搜索附近可达干燥可站立岸边（或冰面边缘），返回路径路点与目标站立坐标。
   */
  findDryShoreTarget(
    bot: McBotLike,
    startPos: Vec3Like,
    hooks: WaterEscapeHooks = {},
    maxRadius = this.#maxHorizontalSearch,
  ): ShoreTargetResult | null {
    const fx = Math.floor(startPos.x);
    const fy = Math.floor(startPos.y);
    const fz = Math.floor(startPos.z);
    const start: BlockPos = { x: fx, y: fy, z: fz };
    const key = (p: BlockPos): string => `${p.x},${p.y},${p.z}`;
    const startKey = key(start);
    const visited = new Set<string>([startKey]);
    const parents = new Map<string, { readonly pos: BlockPos; readonly prevKey: string | null }>([
      [startKey, { pos: start, prevKey: null }],
    ]);
    const queue: { readonly pos: BlockPos; readonly key: string; readonly steps: number }[] = [
      { pos: start, key: startKey, steps: 0 },
    ];

    const preferDir = hooks.preferDirection;
    const hasPreferDir =
      preferDir !== undefined &&
      Number.isFinite(preferDir.dx) &&
      Number.isFinite(preferDir.dz) &&
      Math.hypot(preferDir.dx, preferDir.dz) > 1e-6;
    let bestSteps = Infinity;
    let bestDot = -Infinity;
    let bestChoice: ShoreTargetResult | null = null;
    const considerShore = (cand: BlockPos, k: string, steps: number): ShoreTargetResult | null => {
      if (!hasPreferDir || preferDir === undefined) {
        return { target: cand, waypoints: reconstructWaypoints(parents, k) };
      }
      if (steps > bestSteps) return null;
      const dot = (cand.x - fx) * preferDir.dx + (cand.z - fz) * preferDir.dz;
      if (steps < bestSteps || dot > bestDot) {
        bestSteps = steps;
        bestDot = dot;
        bestChoice = { target: cand, waypoints: reconstructWaypoints(parents, k) };
      }
      return null;
    };

    let head = 0;
    while (head < queue.length) {
      const cur = queue[head]!;
      head += 1;
      if (hasPreferDir && cur.steps >= bestSteps) break;
      if (cur.steps >= maxRadius) continue;

      // 优先向上 1 格浮游（例如通过刚敲开的 1×1 冰洞浮到冰面平齐高度）
      const upPos: BlockPos = { x: cur.pos.x, y: cur.pos.y + 1, z: cur.pos.z };
      const upKey = key(upPos);
      if (upPos.y <= fy + 6 && !visited.has(upKey)) {
        const upFeet = safeBlockAt(bot, upPos);
        const upHead = safeBlockAt(bot, { x: upPos.x, y: upPos.y + 1, z: upPos.z });
        if (
          this.#isTraversableWaterOrAir(upFeet, upPos) &&
          this.#isTraversableWaterOrAir(upHead, { x: upPos.x, y: upPos.y + 1, z: upPos.z })
        ) {
          visited.add(upKey);
          parents.set(upKey, { pos: upPos, prevKey: cur.key });
          queue.push({ pos: upPos, key: upKey, steps: cur.steps + 1 });
        }
      }

      for (const [dx, dz] of CARDINAL_DIRS) {
        const nx = cur.pos.x + dx;
        const nz = cur.pos.z + dz;
        if (Math.abs(nx - fx) > maxRadius || Math.abs(nz - fz) > maxRadius) continue;

        if (hooks.checkWithinAutonomyRadius !== undefined) {
          const guard = hooks.checkWithinAutonomyRadius({ x: nx + 0.5, y: cur.pos.y, z: nz + 0.5 });
          if (!guard.ok) continue;
        }

        // 1. 登高 +1 格干燥岸边/冰面：当前顶格可穿且邻格 cur.y 为可站干实心、cur.y+1/cur.y+2 为干空气
        const climbFloorPos: BlockPos = { x: nx, y: cur.pos.y, z: nz };
        const climbStandPos: BlockPos = { x: nx, y: cur.pos.y + 1, z: nz };
        const curAboveHead = safeBlockAt(bot, { x: cur.pos.x, y: cur.pos.y + 2, z: cur.pos.z });
        if (
          this.#isTraversableWaterOrAir(curAboveHead, { x: cur.pos.x, y: cur.pos.y + 2, z: cur.pos.z }) &&
          this.#isDryStandableCell(bot, climbStandPos, climbFloorPos)
        ) {
          const k = key(climbStandPos);
          if (!visited.has(k)) {
            visited.add(k);
            parents.set(k, { pos: climbStandPos, prevKey: cur.key });
            const immediate = considerShore(climbStandPos, k, cur.steps + 1);
            if (immediate !== null) return immediate;
          }
        }

        // 2. 同高走上干燥岸边/冰面：邻格 (nx, cur.y - 1, nz) 为可站干实心、cur.y/cur.y+1 为干空气
        const sameStandPos: BlockPos = { x: nx, y: cur.pos.y, z: nz };
        const sameFloorPos: BlockPos = { x: nx, y: cur.pos.y - 1, z: nz };
        if (this.#isDryStandableCell(bot, sameStandPos, sameFloorPos)) {
          const k = key(sameStandPos);
          if (!visited.has(k)) {
            visited.add(k);
            parents.set(k, { pos: sameStandPos, prevKey: cur.key });
            const immediate = considerShore(sameStandPos, k, cur.steps + 1);
            if (immediate !== null) return immediate;
          }
        }

        // 3. 继续在水面/水中横向游进
        const k = key(sameStandPos);
        if (!visited.has(k)) {
          const nextFeet = safeBlockAt(bot, sameStandPos);
          const nextHead = safeBlockAt(bot, { x: nx, y: cur.pos.y + 1, z: nz });
          if (
            this.#isTraversableWaterOrAir(nextFeet, sameStandPos) &&
            this.#isTraversableWaterOrAir(nextHead, { x: nx, y: cur.pos.y + 1, z: nz })
          ) {
            visited.add(k);
            parents.set(k, { pos: sameStandPos, prevKey: cur.key });
            queue.push({ pos: sameStandPos, key: k, steps: cur.steps + 1 });
          }
        }
      }
    }

    return bestChoice;
  }

  /** 查找当前位置正上方最近的可阻挡顶盖方块坐标及方块视图。 */
  findOverheadCeilingBlock(
    bot: McBotLike,
    pos: Vec3Like,
  ): { readonly pos: BlockPos; readonly block: McBlockView } | null {
    const fx = Math.floor(pos.x);
    const fy = Math.floor(pos.y);
    const fz = Math.floor(pos.z);
    for (let dy = 1; dy <= 16; dy += 1) {
      const probePos: BlockPos = { x: fx, y: fy + dy, z: fz };
      const blk = safeBlockAt(bot, probePos);
      if (blk === null) return null;
      const sem = this.#adapter.classify(blk, probePos);
      if (sem.isSwimmableWater || sem.isBubbleColumn || this.isWaterLikeBlock(blk)) {
        if (!sem.isWaterloggedSolid) continue;
      }
      if (sem.isAir) return null;
      if (
        sem.iceKind !== 'none' ||
        sem.isWaterloggedSolid ||
        sem.isLavaFire ||
        sem.isSolidFloor ||
        sem.isStandable ||
        blk.boundingBox === 'block' ||
        !sem.isPassable
      ) {
        return { pos: probePos, block: blk };
      }
    }
    return null;
  }

  /**
   * 严格校验自然冰盖（`ice` / `frosted_ice`）是否允许为开 1×1 透气孔而破坏。
   * 位于 `ProtectedZones` 内、紧邻功能锚点或未通过 `DigSafetyEvaluator` 时一律拦截。
   */
  canBreakNaturalIceCap(
    bot: McBotLike,
    icePos: BlockPos,
    selfPos: Vec3Like,
    hooks: WaterEscapeHooks = {},
  ):
    | { readonly allowed: true; readonly block: McBlockView }
    | { readonly allowed: false; readonly reason: string; readonly detail: string } {
    const { block, semantics } = this.#adapter.readAt(bot, icePos);
    if (block === null) {
      return {
        allowed: false,
        reason: 'world_unloaded',
        detail: `头顶方块 (${icePos.x},${icePos.y},${icePos.z}) 未加载`,
      };
    }

    const oxy = readOxygenLevel(bot);
    const isSoftCeiling =
      semantics.iceKind === 'none' &&
      oxy !== null &&
      oxy <= 10 &&
      isSoftNaturalWaterCeilingName(semantics.name);

    if (semantics.iceKind !== 'fragile_ice' && !isSoftCeiling) {
      return {
        allowed: false,
        reason: 'surface_ceiling_blocked',
        detail: `头顶方块 ${semantics.name} 非自然脆弱冰或濒溺可破薄自然层，禁止自动敲破`,
      };
    }

    if (!this.isWaterColumnClearToAir(bot, icePos.x, icePos.y + 1, icePos.z)) {
      return {
        allowed: false,
        reason: 'surface_ceiling_blocked',
        detail: `自然顶盖 (${icePos.x},${icePos.y},${icePos.z}) 上方仍存在遮挡或流体`,
      };
    }

    if (this.#zones !== null && this.#zones.isProtected(icePos)) {
      return {
        allowed: false,
        reason: 'surface_ceiling_blocked',
        detail: `自然顶盖 (${icePos.x},${icePos.y},${icePos.z}) 位于 ProtectedZones 保护区内，严禁破坏`,
      };
    }

    for (const [dx, dy, dz] of SIX_NEIGHBOR_DELTAS) {
      const npos: BlockPos = { x: icePos.x + dx, y: icePos.y + dy, z: icePos.z + dz };
      const neighbor = this.#adapter.readAt(bot, npos);
      if (neighbor.block === null || neighbor.semantics.isAir) continue;
      const isAnchor =
        this.#safety.buildingClassifier !== undefined
          ? this.#safety.buildingClassifier.isFunctionalAnchor(neighbor.semantics.name)
          : isProtectedPlayerStructureName(neighbor.semantics.name);
      if (isAnchor && isWaterCeilingAnchorDependent(dx, dy, dz, neighbor.semantics.name, neighbor.block)) {
        return {
          allowed: false,
          reason: 'surface_ceiling_blocked',
          detail: `自然顶盖 (${icePos.x},${icePos.y},${icePos.z}) 支撑功能锚点 ${neighbor.semantics.name}，严禁破坏`,
        };
      }
    }

    if (hooks.checkWithinAutonomyRadius !== undefined) {
      const radiusGuard = hooks.checkWithinAutonomyRadius(icePos);
      if (!radiusGuard.ok) {
        return {
          allowed: false,
          reason: 'surface_ceiling_blocked',
          detail: radiusGuard.detail ?? '超出自主活动半径',
        };
      }
    }

    if (hooks.checkDigAllowed !== undefined) {
      const digGuard = hooks.checkDigAllowed(icePos, semantics.name);
      if (!digGuard.ok) {
        return {
          allowed: false,
          reason: 'surface_ceiling_blocked',
          detail: digGuard.detail ?? '被监管护栏拒绝破冰',
        };
      }
    }

    const decision = this.#safety.checkCanDig(bot, icePos, {
      mode: 'water_ice_escape',
      allowFragileIceBreak: true,
      selfPosition: selfPos,
    });
    if (!decision.allowed) {
      return {
        allowed: false,
        reason: 'surface_ceiling_blocked',
        detail: decision.detail,
      };
    }

    return { allowed: true, block };
  }

  /**
   * 执行长水体脱困完整状态机。
   */
  async escape(
    bot: McBotLike,
    ctx: WaterEscapeContext,
    hooks: WaterEscapeHooks = {},
  ): Promise<WaterEscapeResult> {
    const startClock = this.#now();
    const alive = ctx.checkAlive();
    if (!alive.ok) {
      this.#phase = 'failed';
      return this.#buildResult('invalidated', alive.reason ?? '急停中', false, null, 0, 0, startClock, false, 0, 'none');
    }

    const startPos = readSelfPos(bot);
    if (startPos === null) {
      this.#phase = 'failed';
      return this.#buildResult('failure', '本体位置未知', false, null, 0, 0, startClock, false, 0, 'none');
    }

    const budgetMs = Number.isFinite(ctx.remainingMs) ? Math.max(50, ctx.remainingMs) : 8000;
    const deadlineMs = startClock + budgetMs;

    let iceBrokenCount = 0;
    let sidestepped = false;
    let ascendedMax = 0;
    let dryStableSlices = this.isStandingOnSolidDry(bot, startPos) ? 1 : 0;
    let hasAttemptedShore = false;
    let shoreFailCount = 0;
    let blocksSwum = 0;
    let lastSwumPos = startPos;
    let interruptedReason: string | null = null;
    let brokenIceHolePos: BlockPos | null = null;
    let targetHoleCenter: BlockPos | null = null;
    let holeCenterTries = 0;

    const initialEntityInWater = readBooleanProp(bot.entity, 'isInWater');
    const initialTopInWater = readBooleanProp(bot, 'isInWater');
    const initialOxygen = readOxygenLevel(bot);
    const oxygenIsStaticDataProp =
      initialOxygen !== null &&
      Object.getOwnPropertyDescriptor(bot, 'oxygenLevel')?.get === undefined &&
      Object.getOwnPropertyDescriptor(bot.entity ?? {}, 'oxygenLevel')?.get === undefined;
    const isPhysicsSurfacedWithFrozenProps = (): boolean =>
      initialEntityInWater === true &&
      readBooleanProp(bot.entity, 'isInWater') === false &&
      initialTopInWater === true &&
      readBooleanProp(bot, 'isInWater') === true &&
      oxygenIsStaticDataProp &&
      readOxygenLevel(bot) === initialOxygen;

    const updateProgress = (cur: Vec3Like): void => {
      ascendedMax = Math.max(ascendedMax, cur.y - startPos.y);
      const stepSwum = Math.hypot(cur.x - lastSwumPos.x, cur.z - lastSwumPos.z);
      if (stepSwum >= 0.25) {
        blocksSwum += stepSwum;
        lastSwumPos = cur;
        hooks.onProgress?.();
      }
    };

    try {
      while (this.#now() < deadlineMs) {
        const tickAlive = ctx.checkAlive();
        if (ctx.signal?.aborted || !tickAlive.ok) {
          interruptedReason = tickAlive.ok ? '被中断' : (tickAlive.reason ?? '急停');
          break;
        }

        const cur = readSelfPos(bot);
        if (cur === null) break;
        updateProgress(cur);

        if (this.isStandingOnSolidDry(bot, cur)) {
          dryStableSlices += 1;
        } else {
          dryStableSlices = 0;
        }

        const shoreInfo = this.findDryShoreTarget(bot, cur, hooks);
        const inv = this.evaluateExitInvariant(
          bot,
          cur,
          dryStableSlices,
          hasAttemptedShore,
          shoreInfo !== null,
          isPhysicsSurfacedWithFrozenProps(),
          brokenIceHolePos !== null,
        );
        if (inv.canExit) {
          this.#phase = 'completed';
          return this.#buildResult(
            'success',
            undefined,
            inv.landedOnSolidDry,
            inv.oxygen,
            iceBrokenCount,
            blocksSwum,
            startClock,
            sidestepped,
            ascendedMax,
            inv.gate,
          );
        }

        const fx = Math.floor(cur.x);
        const fy = Math.floor(cur.y);
        const fz = Math.floor(cur.z);

        // 阶段 1：若头上（水面到空气之间）被遮挡，先找 8 格横向开放气穴/冰洞
        const headClearToAir = this.isWaterColumnClearToAir(bot, fx, fy + 1, fz);
        if (!headClearToAir) {
          this.#phase = 'searching_exit';
          const lateralTarget = this.findSurfaceExit(bot, cur, hooks);

          if (lateralTarget !== null) {
            this.#phase = 'swimming_to_hole';
            const holeRes = await this.#swimToSurfaceExit(
              bot,
              cur,
              lateralTarget,
              ctx,
              deadlineMs,
              hooks,
              updateProgress,
            );
            if (holeRes.interruptedReason !== null) {
              interruptedReason = holeRes.interruptedReason;
              break;
            }
            if (holeRes.moved) sidestepped = true;
            targetHoleCenter = lateralTarget;
            holeCenterTries = 0;
            continue;
          }

          // 8 格全封顶：检查正上方最近的顶盖是否为可破自然冰
          const ceiling = this.findOverheadCeilingBlock(bot, cur);
          if (ceiling === null) {
            this.#phase = 'failed';
            return this.#buildResult(
              'failure',
              'surface_ceiling_blocked',
              false,
              inv.oxygen,
              iceBrokenCount,
              blocksSwum,
              startClock,
              sidestepped,
              ascendedMax,
              'none',
            );
          }

          if (!this.#allowIceBreak) {
            this.#phase = 'failed';
            return this.#buildResult(
              'failure',
              'surface_ceiling_blocked',
              false,
              inv.oxygen,
              iceBrokenCount,
              blocksSwum,
              startClock,
              sidestepped,
              ascendedMax,
              'none',
            );
          }

          const iceCheck = this.canBreakNaturalIceCap(bot, ceiling.pos, cur, hooks);
          if (!iceCheck.allowed) {
            this.#phase = 'failed';
            return this.#buildResult(
              'failure',
              iceCheck.reason,
              false,
              inv.oxygen,
              iceBrokenCount,
              blocksSwum,
              startClock,
              sidestepped,
              ascendedMax,
              'none',
            );
          }

          // 若距离顶盖自然冰还较远（> 2.35 格），先稳浮上升至冰底下方
          if (cur.y < ceiling.pos.y - 2.35) {
            this.#phase = 'ascending';
            const ascRes = await this.#ascendBelowCeiling(
              bot,
              ceiling.pos.y - 2.25,
              ceiling.pos,
              ctx,
              deadlineMs,
              updateProgress,
            );
            if (ascRes.interruptedReason !== null) {
              interruptedReason = ascRes.interruptedReason;
              break;
            }
            continue;
          }

          // 稳浮敲开 1×1 自然冰洞
          this.#phase = 'breaking_ice_cap';
          const breakRes = await this.#breakSingleIceCap(
            bot,
            ceiling.pos,
            iceCheck.block,
            ctx,
            deadlineMs,
            hooks,
          );
          if (breakRes.interruptedReason !== null) {
            interruptedReason = breakRes.interruptedReason;
            break;
          }
          if (!breakRes.ok) {
            this.#phase = 'failed';
            return this.#buildResult(
              'failure',
              breakRes.reason ?? 'surface_ceiling_blocked',
              false,
              readOxygenLevel(bot),
              iceBrokenCount,
              blocksSwum,
              startClock,
              sidestepped,
              ascendedMax,
              'none',
            );
          }
          iceBrokenCount += 1;
          brokenIceHolePos = ceiling.pos;
          hooks.onProgress?.();
          continue;
        }

        // 阶段 2：头顶空气开阔但头尚未出水，或刚破冰需升至冰块同高行再侧爬上冰 -> 保持 jump 稳步上浮
        const needClimbHole =
          brokenIceHolePos !== null &&
          Math.floor(cur.y) < brokenIceHolePos.y &&
          Math.hypot(cur.x - (brokenIceHolePos.x + 0.5), cur.z - (brokenIceHolePos.z + 0.5)) <= 1.1;

        if (!inv.headOutOfWater || needClimbHole) {
          this.#phase = 'ascending';
          const activeHole = brokenIceHolePos ?? targetHoleCenter;
          if (activeHole !== null) {
            const centerX = activeHole.x + 0.5;
            const centerZ = activeHole.z + 0.5;
            const offX = Math.abs(cur.x - centerX);
            const offZ = Math.abs(cur.z - centerZ);
            const tolerance = brokenIceHolePos !== null ? 0.2 : 0.26;
            const maxTries = brokenIceHolePos !== null ? 6 : 2;
            if ((offX > tolerance || offZ > tolerance) && holeCenterTries < maxTries) {
              holeCenterTries += 1;
              await lookTowardPoint(bot, cur, { x: centerX, y: cur.y, z: centerZ });
              bot.setControlState?.('forward', true);
            } else {
              bot.setControlState?.('forward', false);
            }
          } else {
            bot.setControlState?.('forward', false);
          }
          bot.setControlState?.('jump', true);
          await sleepSlice(Math.min(this.#sliceMs, Math.max(1, deadlineMs - this.#now())), ctx.signal);
          continue;
        }

        // 阶段 3：头已出水面但尚未站稳干燥实体；若开启 preferOpenSurface 且未破冰洞、上方有可呼吸气层，
        // 则保持浮面踩水等氧回满直接交权（不强行回头爬岸）
        const holdBreathableSurface =
          this.#preferOpenSurface &&
          brokenIceHolePos === null &&
          inv.headOutOfWater &&
          (inv.openSkyAbove || this.isWaterColumnClearToAir(bot, fx, fy + 1, fz));
        if (shoreInfo !== null && !holdBreathableSurface) {
          this.#phase = 'climbing_shore';
          const climbRes = await this.#advanceToShore(
            bot,
            shoreInfo,
            ctx,
            deadlineMs,
            hooks,
            updateProgress,
          );
          if (climbRes.interruptedReason !== null) {
            interruptedReason = climbRes.interruptedReason;
            break;
          }
          if (climbRes.moved) sidestepped = true;
          if (climbRes.landedOnDry) {
            this.#phase = 'stabilizing_surface';
            const stabRes = await this.#stabilizeDryLanding(bot, ctx, deadlineMs);
            if (stabRes.interruptedReason !== null) {
              interruptedReason = stabRes.interruptedReason;
              break;
            }
            if (stabRes.landedOnSolidDry) {
              this.#phase = 'completed';
              return this.#buildResult(
                'success',
                undefined,
                true,
                readOxygenLevel(bot),
                iceBrokenCount,
                blocksSwum,
                startClock,
                sidestepped,
                ascendedMax,
                'dry_land',
              );
            }
          }
          shoreFailCount += 1;
          if (shoreFailCount >= 2) {
            hasAttemptedShore = true;
          }
          continue;
        }

        // 无可达干岸：若刚站在干地待稳定或低氧/水中未知氧需继续浮水面等待恢复
        hasAttemptedShore = true;
        this.#phase = 'stabilizing_surface';
        if (!this.isStandingOnSolidDry(bot, cur)) {
          bot.setControlState?.('forward', false);
          bot.setControlState?.('jump', true);
        } else {
          bot.setControlState?.('forward', false);
          bot.setControlState?.('jump', false);
        }
        await sleepSlice(Math.min(this.#sliceMs, Math.max(1, deadlineMs - this.#now())), ctx.signal);
      }
    } finally {
      releaseAllMovementControls(bot);
    }

    if (interruptedReason !== null) {
      this.#phase = 'failed';
      return this.#buildResult(
        'interrupted',
        interruptedReason,
        false,
        readOxygenLevel(bot),
        iceBrokenCount,
        blocksSwum,
        startClock,
        sidestepped,
        ascendedMax,
        'none',
      );
    }

    const postAlive = ctx.checkAlive();
    if (ctx.signal?.aborted || !postAlive.ok) {
      this.#phase = 'failed';
      return this.#buildResult(
        'interrupted',
        postAlive.ok ? '被中断' : (postAlive.reason ?? '急停'),
        false,
        readOxygenLevel(bot),
        iceBrokenCount,
        blocksSwum,
        startClock,
        sidestepped,
        ascendedMax,
        'none',
      );
    }

    const endPos = readSelfPos(bot);
    if (endPos !== null) {
      updateProgress(endPos);
      if (this.isStandingOnSolidDry(bot, endPos)) {
        dryStableSlices += 1;
      }
      const endShore = this.findDryShoreTarget(bot, endPos, hooks);
      const endInv = this.evaluateExitInvariant(
        bot,
        endPos,
        dryStableSlices,
        hasAttemptedShore,
        endShore !== null,
        isPhysicsSurfacedWithFrozenProps(),
        brokenIceHolePos !== null,
      );
      if (endInv.canExit) {
        this.#phase = 'completed';
        return this.#buildResult(
          'success',
          undefined,
          endInv.landedOnSolidDry,
          endInv.oxygen,
          iceBrokenCount,
          blocksSwum,
          startClock,
          sidestepped,
          ascendedMax,
          endInv.gate,
        );
      }
    }

    this.#phase = 'failed';
    return this.#buildResult(
      'failure',
      'surface_stalled',
      false,
      readOxygenLevel(bot),
      iceBrokenCount,
      blocksSwum,
      startClock,
      sidestepped,
      ascendedMax,
      'none',
    );
  }

  #isTraversableWaterOrAir(blk: McBlockView | null, pos: BlockPos): boolean {
    if (blk === null) return false;
    const sem = this.#adapter.classify(blk, pos);
    if (sem.iceKind !== 'none' || sem.isWaterloggedSolid || sem.isLavaFire) return false;
    if (HAZARDOUS_MOVE_BLOCKS.has(sem.name)) return false;
    if (sem.isSwimmableWater || sem.isBubbleColumn || this.isWaterLikeBlock(blk)) return true;
    return sem.isPassable && blk.boundingBox !== 'block';
  }

  #isDryStandableCell(bot: McBotLike, standPos: BlockPos, floorPos: BlockPos): boolean {
    const standFeet = this.#adapter.readAt(bot, standPos);
    const standHead = this.#adapter.readAt(bot, { x: standPos.x, y: standPos.y + 1, z: standPos.z });
    const floor = this.#adapter.readAt(bot, floorPos);
    if (standFeet.block === null || standHead.block === null || floor.block === null) {
      return false;
    }
    if (
      standFeet.semantics.isWaterLike ||
      standFeet.semantics.isLavaFire ||
      !standFeet.semantics.isPassable
    ) {
      return false;
    }
    if (
      standHead.semantics.isWaterLike ||
      standHead.semantics.isLavaFire ||
      !standHead.semantics.isPassable
    ) {
      return false;
    }
    return (
      floor.semantics.isStandable &&
      !floor.semantics.isWaterLike &&
      !floor.semantics.isLavaFire
    );
  }

  async #swimToSurfaceExit(
    bot: McBotLike,
    startPos: Vec3Like,
    target: BlockPos,
    ctx: WaterEscapeContext,
    deadlineMs: number,
    _hooks: WaterEscapeHooks,
    onSample: (cur: Vec3Like) => void,
  ): Promise<{ readonly interruptedReason: string | null; readonly moved: boolean }> {
    const exitCenter: Vec3Like = { x: target.x + 0.5, y: startPos.y, z: target.z + 0.5 };
    await lookTowardPoint(bot, startPos, exitCenter);
    const postLookAlive = ctx.checkAlive();
    if (ctx.signal?.aborted || !postLookAlive.ok) {
      return {
        interruptedReason: postLookAlive.ok ? '被中断' : (postLookAlive.reason ?? '急停'),
        moved: false,
      };
    }

    bot.setControlState?.('jump', false);
    bot.setControlState?.('forward', true);

    let bestDist = Math.hypot(exitCenter.x - startPos.x, exitCenter.z - startPos.z);
    let stallSlices = 0;
    let moved = false;

    try {
      while (this.#now() < deadlineMs) {
        await sleepSlice(Math.min(this.#sliceMs, Math.max(1, deadlineMs - this.#now())), ctx.signal);
        const still = ctx.checkAlive();
        if (ctx.signal?.aborted || !still.ok) {
          return {
            interruptedReason: still.ok ? '被中断' : (still.reason ?? '急停'),
            moved,
          };
        }
        const cur = readSelfPos(bot);
        if (cur === null) break;
        onSample(cur);
        if (Math.hypot(cur.x - startPos.x, cur.z - startPos.z) >= 0.2) {
          moved = true;
        }

        const cx = Math.floor(cur.x);
        const cy = Math.floor(cur.y);
        const cz = Math.floor(cur.z);
        const rem = Math.hypot(exitCenter.x - cur.x, exitCenter.z - cur.z);
        if (this.isWaterColumnClearToAir(bot, cx, cy + 1, cz) && rem <= 0.35) {
          break;
        }
        if (rem <= 0.25) break;

        await lookTowardPoint(bot, cur, { x: exitCenter.x, y: cur.y, z: exitCenter.z });
        if (bestDist - rem >= 0.03) {
          bestDist = rem;
          stallSlices = 0;
        } else {
          stallSlices += 1;
          if (stallSlices >= 8) break;
        }
      }
    } finally {
      bot.setControlState?.('forward', false);
    }

    return { interruptedReason: null, moved };
  }

  async #ascendBelowCeiling(
    bot: McBotLike,
    targetY: number,
    ceilingPos: BlockPos,
    ctx: WaterEscapeContext,
    deadlineMs: number,
    onSample: (cur: Vec3Like) => void,
  ): Promise<{ readonly interruptedReason: string | null }> {
    bot.setControlState?.('jump', true);
    let stallSlices = 0;
    let bestY = readSelfPos(bot)?.y ?? -Infinity;

    try {
      while (this.#now() < deadlineMs) {
        const curBefore = readSelfPos(bot);
        if (curBefore !== null) {
          const cx = ceilingPos.x + 0.5;
          const cz = ceilingPos.z + 0.5;
          if (Math.abs(curBefore.x - cx) > 0.25 || Math.abs(curBefore.z - cz) > 0.25) {
            await lookTowardPoint(bot, curBefore, { x: cx, y: curBefore.y, z: cz });
            bot.setControlState?.('forward', true);
          } else {
            bot.setControlState?.('forward', false);
          }
        }

        await sleepSlice(Math.min(this.#sliceMs, Math.max(1, deadlineMs - this.#now())), ctx.signal);
        const still = ctx.checkAlive();
        if (ctx.signal?.aborted || !still.ok) {
          return { interruptedReason: still.ok ? '被中断' : (still.reason ?? '急停') };
        }
        const cur = readSelfPos(bot);
        if (cur === null) break;
        onSample(cur);
        if (cur.y >= targetY) break;
        if (cur.y - bestY >= 0.03) {
          bestY = cur.y;
          stallSlices = 0;
        } else {
          stallSlices += 1;
          if (stallSlices >= 8) break;
        }
      }
    } finally {
      bot.setControlState?.('forward', false);
    }

    return { interruptedReason: null };
  }

  async #breakSingleIceCap(
    bot: McBotLike,
    icePos: BlockPos,
    iceBlock: McBlockView,
    ctx: WaterEscapeContext,
    deadlineMs: number,
    hooks: WaterEscapeHooks,
  ): Promise<{
    readonly ok: boolean;
    readonly interruptedReason: string | null;
    readonly reason?: string;
  }> {
    const cur0 = readSelfPos(bot);
    if (cur0 !== null) {
      await lookTowardPoint(bot, { x: cur0.x, y: cur0.y + 1.62, z: cur0.z }, {
        x: icePos.x + 0.5,
        y: icePos.y + 0.5,
        z: icePos.z + 0.5,
      });
    }
    const postLookAlive = ctx.checkAlive();
    if (ctx.signal?.aborted || !postLookAlive.ok) {
      return {
        ok: false,
        interruptedReason: postLookAlive.ok ? '被中断' : (postLookAlive.reason ?? '急停'),
      };
    }

    // 稳浮：敲冰时禁止下沉，也不松手按 sneak
    bot.setControlState?.('forward', false);
    bot.setControlState?.('jump', true);

    const remaining = Math.max(100, deadlineMs - this.#now());
    const primCtx = {
      checkAlive: () => {
        const c = ctx.checkAlive();
        return c.ok && !ctx.signal?.aborted
          ? { ok: true as const }
          : { ok: false as const, reason: c.ok ? '被中断' : (c.reason ?? '急停') };
      },
      remainingMs: remaining,
      now: this.#now(),
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    };

    let haltTimer: ReturnType<typeof setInterval> | null = null;
    const workPromise: Promise<{ readonly ok: boolean; readonly reason?: string }> =
      hooks.digBlock !== undefined
        ? hooks.digBlock(icePos, iceBlock).catch((err: unknown) => ({
            ok: false,
            reason: err instanceof Error ? err.message : String(err),
          }))
        : digBlock(bot)({ digPos: { x: icePos.x, y: icePos.y, z: icePos.z } }, primCtx)
            .then((res) =>
              res.outcome === 'success'
                ? { ok: true }
                : { ok: false, reason: res.reason },
            )
            .catch((err: unknown) => ({
              ok: false,
              reason: err instanceof Error ? err.message : String(err),
            }));

    const guardPromise = new Promise<{
      readonly ok: false;
      readonly interruptedReason: string | null;
      readonly reason: string;
    }>((resolve) => {
      haltTimer = setInterval(() => {
        const chk = ctx.checkAlive();
        if (ctx.signal?.aborted || !chk.ok) {
          stopDiggingSafely(bot);
          resolve({
            ok: false,
            interruptedReason: chk.ok ? '被中断' : (chk.reason ?? '急停'),
            reason: 'interrupted',
          });
          return;
        }
        if (this.#now() >= deadlineMs) {
          stopDiggingSafely(bot);
          resolve({
            ok: false,
            interruptedReason: null,
            reason: 'surface_ice_break_timeout',
          });
        }
      }, this.#sliceMs);
      if (typeof (haltTimer as { unref?: () => void }).unref === 'function') {
        (haltTimer as { unref: () => void }).unref();
      }
    });

    try {
      const winner = await Promise.race([
        workPromise.then((r) => ({ ...r, interruptedReason: null as string | null })),
        guardPromise,
      ]);
      if (winner.interruptedReason !== null) {
        return { ok: false, interruptedReason: winner.interruptedReason };
      }
      if (!winner.ok) {
        return {
          ok: false,
          interruptedReason: null,
          reason: winner.reason ?? 'surface_ceiling_blocked',
        };
      }
      const afterBlk = safeBlockAt(bot, icePos);
      if (afterBlk !== null && this.#adapter.classify(afterBlk, icePos).iceKind !== 'none') {
        return {
          ok: false,
          interruptedReason: null,
          reason: 'surface_ice_break_unconfirmed',
        };
      }
      return { ok: true, interruptedReason: null };
    } finally {
      if (haltTimer !== null) {
        clearInterval(haltTimer);
        haltTimer = null;
      }
    }
  }

  async #advanceToShore(
    bot: McBotLike,
    shore: ShoreTargetResult,
    ctx: WaterEscapeContext,
    deadlineMs: number,
    _hooks: WaterEscapeHooks,
    onSample: (cur: Vec3Like) => void,
  ): Promise<{
    readonly interruptedReason: string | null;
    readonly moved: boolean;
    readonly landedOnDry: boolean;
  }> {
    const waypoints = shore.waypoints.length > 0 ? shore.waypoints : [shore.target];
    let wpIdx = 0;
    const centerOf = (p: BlockPos): Vec3Like => ({ x: p.x + 0.5, y: p.y, z: p.z + 0.5 });
    const startPos = readSelfPos(bot);
    if (startPos === null) {
      return { interruptedReason: null, moved: false, landedOnDry: false };
    }

    let moved = false;
    let bestDist = Math.hypot(
      shore.target.x + 0.5 - startPos.x,
      shore.target.z + 0.5 - startPos.z,
    );
    let stallSlices = 0;
    let stepSlices = 0;
    const maxShoreSlices = Math.max(12, waypoints.length * 10);

    try {
      while (this.#now() < deadlineMs && stepSlices < maxShoreSlices) {
        stepSlices += 1;
        const cur = readSelfPos(bot);
        if (cur === null) break;
        onSample(cur);
        if (Math.hypot(cur.x - startPos.x, cur.z - startPos.z) >= 0.2) {
          moved = true;
        }
        if (this.isStandingOnSolidDry(bot, cur)) {
          return { interruptedReason: null, moved, landedOnDry: true };
        }

        while (wpIdx < waypoints.length - 1) {
          const wp = centerOf(waypoints[wpIdx]!);
          if (Math.hypot(wp.x - cur.x, wp.z - cur.z) <= 0.55 && cur.y >= wp.y - 0.35) {
            wpIdx += 1;
          } else {
            break;
          }
        }

        const activeWp = centerOf(waypoints[wpIdx] ?? shore.target);
        const horizToActive = Math.hypot(activeWp.x - cur.x, activeWp.z - cur.z);
        const needClimb =
          cur.y < activeWp.y + 0.1 ||
          this.isWaterLikeBlock(
            safeBlockAt(bot, { x: Math.floor(cur.x), y: Math.floor(cur.y), z: Math.floor(cur.z) }),
          );

        if (horizToActive > 0.15) {
          await lookTowardPoint(bot, cur, { x: activeWp.x, y: cur.y, z: activeWp.z });
          bot.setControlState?.('forward', true);
        } else {
          bot.setControlState?.('forward', false);
        }
        bot.setControlState?.('jump', needClimb);

        await sleepSlice(Math.min(this.#sliceMs, Math.max(1, deadlineMs - this.#now())), ctx.signal);
        const still = ctx.checkAlive();
        if (ctx.signal?.aborted || !still.ok) {
          return {
            interruptedReason: still.ok ? '被中断' : (still.reason ?? '急停'),
            moved,
            landedOnDry: false,
          };
        }

        const after = readSelfPos(bot);
        if (after === null) break;
        onSample(after);
        if (this.isStandingOnSolidDry(bot, after)) {
          return { interruptedReason: null, moved: true, landedOnDry: true };
        }

        const remTarget = Math.hypot(shore.target.x + 0.5 - after.x, shore.target.z + 0.5 - after.z);
        if (bestDist - remTarget >= 0.03 || after.y - cur.y >= 0.05) {
          bestDist = Math.min(bestDist, remTarget);
          stallSlices = 0;
        } else {
          stallSlices += 1;
          if (stallSlices >= 12) break;
        }
      }
    } finally {
      bot.setControlState?.('forward', false);
      bot.setControlState?.('jump', false);
    }

    const endPos = readSelfPos(bot);
    return {
      interruptedReason: null,
      moved,
      landedOnDry: endPos !== null && this.isStandingOnSolidDry(bot, endPos),
    };
  }

  async #stabilizeDryLanding(
    bot: McBotLike,
    ctx: WaterEscapeContext,
    deadlineMs: number,
  ): Promise<{ readonly interruptedReason: string | null; readonly landedOnSolidDry: boolean }> {
    bot.setControlState?.('forward', false);
    bot.setControlState?.('jump', false);

    let stable = 0;
    const initPos = readSelfPos(bot);
    if (initPos !== null && this.isStandingOnSolidDry(bot, initPos)) {
      stable = 1;
    }

    while (stable < this.#dryStableSlicesRequired && this.#now() < deadlineMs) {
      await sleepSlice(Math.min(this.#sliceMs, Math.max(1, deadlineMs - this.#now())), ctx.signal);
      const still = ctx.checkAlive();
      if (ctx.signal?.aborted || !still.ok) {
        return {
          interruptedReason: still.ok ? '被中断' : (still.reason ?? '急停'),
          landedOnSolidDry: false,
        };
      }
      const cur = readSelfPos(bot);
      if (cur === null || !this.isStandingOnSolidDry(bot, cur)) {
        return { interruptedReason: null, landedOnSolidDry: false };
      }
      stable += 1;
    }

    return {
      interruptedReason: null,
      landedOnSolidDry: stable >= this.#dryStableSlicesRequired,
    };
  }

  #buildResult(
    outcome: WaterEscapeReport['outcome'],
    reason: string | undefined,
    landedOnSolidDry: boolean,
    oxygenAfter: number | null,
    iceBrokenCount: number,
    blocksSwum: number,
    startClock: number,
    sidestepped: boolean,
    ascended: number,
    exitGate: 'dry_land' | 'open_surface' | 'none',
  ): WaterEscapeResult {
    return {
      outcome,
      ...(reason !== undefined ? { reason } : {}),
      phase: this.#phase,
      landedOnSolidDry,
      oxygenAfter,
      iceBrokenCount,
      blocksSwum: Number(blocksSwum.toFixed(2)),
      elapsedMs: Math.max(0, this.#now() - startClock),
      sidestepped,
      ascended: Number(ascended.toFixed(2)),
      exitGate,
    };
  }
}
