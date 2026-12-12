/**
 * Cerebellum v2 Layer 5 · 统一空间 / 实体目标黑名单（`SpatialTargetBlacklist`）。
 *
 * 借鉴 Alto Clef `AbstractObjectBlacklist` 语义并结合 MC 环境反馈扩展：
 *   1. 按维度隔离（`Map<dimension, Map<key, entry>>`），同时支持方块坐标（`block:x,y,z`）
 *      与实体句柄（`entity:<handle>`）；
 *   2. 连续失败超过 `allowedFailures`（默认 `2`，严格 `failures > allowedFailures`）才拉黑；
 *   3. 严禁使用固定短时间 TTL 自动解除拉黑，仅在以下物理/能力条件改善时重置并重试：
 *      - 工具等级严格提升（`toolTier > entry.bestToolTier`）；
 *      - 更靠近目标且超出滞回死区（`currentDistSq < entry.bestDistSq - 1`）；
 *      - 目标 7 格邻域方块发生变化（`adjacentHash` 变更或 `notifyBlockChanged`）。
 */

import type {
  BlockPos,
  McBlockView,
  McBotLike,
  SpatialBlacklistEntry,
  SpatialBlacklistLike,
} from '../types.js';

/** 默认允许失败次数（严格大于该值，即第 3 次失败后拉黑）。 */
export const DEFAULT_ALLOWED_FAILURES = 2;

/** 距离改善重置的滞回死区（平方距离需至少逼近 > 1.0）。 */
export const DIST_SQ_IMPROVEMENT_DEADBAND = 1;

const ADJACENT_OFFSETS: readonly (readonly [number, number, number])[] = [
  [0, 0, 0],
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
];

interface MutableBlacklistEntry {
  readonly key: string;
  readonly dimension: string;
  readonly pos: BlockPos | null;
  readonly entityHandle: string | null;
  failures: number;
  allowedFailures: number;
  bestDistSq: number;
  bestToolTier: number;
  adjacentHash: string;
  lastFailureReason: string;
  updatedAtMs: number;
}

export interface SpatialTargetBlacklistOptions {
  readonly defaultAllowedFailures?: number;
  readonly entryTtlMs?: number;
  readonly now?: () => number;
}

function normalizeDimension(dimension: string): string {
  const trimmed = dimension.trim();
  return trimmed === '' ? 'default' : trimmed;
}

function isValidBlockPos(pos: BlockPos | null | undefined): pos is BlockPos {
  return (
    pos !== null &&
    pos !== undefined &&
    typeof pos.x === 'number' &&
    typeof pos.y === 'number' &&
    typeof pos.z === 'number' &&
    Number.isFinite(pos.x) &&
    Number.isFinite(pos.y) &&
    Number.isFinite(pos.z)
  );
}

function normalizeBlockPos(pos: BlockPos): BlockPos {
  const x = Math.floor(pos.x) || 0;
  const y = Math.floor(pos.y) || 0;
  const z = Math.floor(pos.z) || 0;
  return { x, y, z };
}

function formatBlockKey(x: number, y: number, z: number): string {
  return `block:${x},${y},${z}`;
}

function formatEntityKey(handle: string): string {
  return `entity:${handle}`;
}

function normalizeAllowedFailures(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

function normalizeDistSq(value: number): number {
  if (typeof value !== 'number' || Number.isNaN(value) || value < 0) {
    return Infinity;
  }
  return value;
}

function normalizeToolTier(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 0;
  }
  return value;
}

function normalizeBlockName(rawName: unknown): string {
  if (typeof rawName !== 'string') return '';
  const trimmed = rawName.trim().toLowerCase();
  if (trimmed === '') return '';
  const colonIdx = trimmed.indexOf(':');
  return colonIdx >= 0 ? trimmed.slice(colonIdx + 1) : trimmed;
}

interface BlockQueryVec3 extends BlockPos {
  floored(): BlockQueryVec3;
  offset(dx: number, dy: number, dz: number): BlockQueryVec3;
}

function makeFallbackVec3(x: number, y: number, z: number): BlockQueryVec3 {
  return {
    x,
    y,
    z,
    floored: () => makeFallbackVec3(Math.floor(x) || 0, Math.floor(y) || 0, Math.floor(z) || 0),
    offset: (dx: number, dy: number, dz: number) => makeFallbackVec3(x + dx, y + dy, z + dz),
  };
}

function toBlockQueryPos(bot: McBotLike, pos: BlockPos): BlockPos {
  const origin = bot.entity?.position;
  if (
    origin !== null &&
    origin !== undefined &&
    typeof origin === 'object' &&
    Number.isFinite(origin.x) &&
    Number.isFinite(origin.y) &&
    Number.isFinite(origin.z)
  ) {
    const flooredFn = Reflect.get(origin as object, 'floored');
    const baseVec: unknown =
      typeof flooredFn === 'function' ? Reflect.apply(flooredFn, origin, []) : origin;
    if (baseVec !== null && baseVec !== undefined && typeof baseVec === 'object') {
      const bx = Reflect.get(baseVec, 'x');
      const by = Reflect.get(baseVec, 'y');
      const bz = Reflect.get(baseVec, 'z');
      const offsetFn = Reflect.get(baseVec, 'offset');
      if (
        typeof bx === 'number' &&
        typeof by === 'number' &&
        typeof bz === 'number' &&
        Number.isFinite(bx) &&
        Number.isFinite(by) &&
        Number.isFinite(bz) &&
        typeof offsetFn === 'function'
      ) {
        try {
          const res: unknown = Reflect.apply(offsetFn, baseVec, [pos.x - bx, pos.y - by, pos.z - bz]);
          if (
            res !== null &&
            res !== undefined &&
            typeof res === 'object' &&
            typeof Reflect.get(res, 'x') === 'number' &&
            typeof Reflect.get(res, 'y') === 'number' &&
            typeof Reflect.get(res, 'z') === 'number'
          ) {
            return res as BlockPos;
          }
        } catch {
          // 退化为最小 Vec3 兼容对象
        }
      }
    }
  }
  return makeFallbackVec3(pos.x, pos.y, pos.z);
}

function safeBlockAt(bot: McBotLike, pos: BlockPos): McBlockView | null {
  if (typeof bot.blockAt !== 'function') return null;
  try {
    return bot.blockAt(toBlockQueryPos(bot, pos)) ?? null;
  } catch {
    return null;
  }
}

function encodeBlockProperties(block: McBlockView): string {
  if (typeof block.getProperties === 'function') {
    try {
      const props = block.getProperties();
      if (props !== null && props !== undefined && typeof props === 'object') {
        const keys = Object.keys(props).sort();
        if (keys.length > 0) {
          const pairs: string[] = [];
          for (const key of keys) {
            const val = Reflect.get(props as object, key);
            if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
              pairs.push(`${key}=${String(val)}`);
            }
          }
          if (pairs.length > 0) return pairs.join(',');
        }
      }
    } catch {
      // 忽略测试替身属性读取异常
    }
  }

  const fallbackPairs: string[] = [];
  const openProp = Reflect.get(block as object, 'open');
  if (typeof openProp === 'boolean') {
    fallbackPairs.push(`open=${String(openProp)}`);
  }
  const waterloggedProp = Reflect.get(block as object, 'waterlogged');
  if (typeof waterloggedProp === 'boolean') {
    fallbackPairs.push(`waterlogged=${String(waterloggedProp)}`);
  }
  return fallbackPairs.join(',');
}

function serializeCell(block: McBlockView | null): string {
  if (block === null) return '_';
  const name = normalizeBlockName(Reflect.get(block as object, 'name')) || 'unknown';
  const bbox = typeof block.boundingBox === 'string' ? block.boundingBox : '';
  const statePart =
    typeof block.stateId === 'number' && Number.isFinite(block.stateId) ? `#${block.stateId}` : '';
  const propsPart = encodeBlockProperties(block);
  return `${name}:${bbox}${statePart}${propsPart === '' ? '' : `[${propsPart}]`}`;
}

/**
 * 计算目标格及其 6 邻接方格（共 7 格）的纯只读环境签名。
 *
 * 仅读取 `bot.blockAt`，未加载或无 `blockAt` 时返回空串 `''`。
 */
export function computeAdjacentSignature(
  bot: McBotLike | null | undefined,
  pos: BlockPos | null | undefined,
): string {
  if (bot === null || bot === undefined || typeof bot.blockAt !== 'function') {
    return '';
  }
  if (!isValidBlockPos(pos)) {
    return '';
  }

  const base = normalizeBlockPos(pos);
  const tokens: string[] = [];
  let loadedCount = 0;

  for (const [dx, dy, dz] of ADJACENT_OFFSETS) {
    const blk = safeBlockAt(bot, { x: base.x + dx, y: base.y + dy, z: base.z + dz });
    if (blk !== null) {
      loadedCount += 1;
    }
    tokens.push(serializeCell(blk));
  }

  if (loadedCount === 0) {
    return '';
  }
  return tokens.join('|');
}

function toSnapshot(entry: MutableBlacklistEntry): SpatialBlacklistEntry {
  return {
    key: entry.key,
    dimension: entry.dimension,
    pos: entry.pos === null ? null : { x: entry.pos.x, y: entry.pos.y, z: entry.pos.z },
    entityHandle: entry.entityHandle,
    failures: entry.failures,
    allowedFailures: entry.allowedFailures,
    bestDistSq: entry.bestDistSq,
    bestToolTier: entry.bestToolTier,
    adjacentHash: entry.adjacentHash,
    lastFailureReason: entry.lastFailureReason,
  };
}

/**
 * 统一空间 / 实体目标黑名单（无时间 TTL，条件改善驱动解锁）。
 */
export class SpatialTargetBlacklist implements SpatialBlacklistLike {
  readonly #dimensions = new Map<string, Map<string, MutableBlacklistEntry>>();
  readonly #defaultAllowedFailures: number;
  readonly #entryTtlMs: number | null;
  readonly #now: () => number;

  constructor(options?: SpatialTargetBlacklistOptions) {
    this.#defaultAllowedFailures = normalizeAllowedFailures(
      options?.defaultAllowedFailures,
      DEFAULT_ALLOWED_FAILURES,
    );
    this.#entryTtlMs =
      typeof options?.entryTtlMs === 'number' &&
      Number.isFinite(options.entryTtlMs) &&
      options.entryTtlMs > 0
        ? options.entryTtlMs
        : null;
    this.#now = options?.now ?? (() => Date.now());
  }

  recordFailure(input: {
    readonly dimension: string;
    readonly pos?: BlockPos | null;
    readonly entityHandle?: string | null;
    readonly currentDistSq: number;
    readonly toolTier: number;
    readonly adjacentHash?: string;
    readonly allowedFailures?: number;
    readonly reason?: string;
  }): boolean {
    const dim = normalizeDimension(input.dimension);
    const resolved = this.#resolveRecordTarget(input.pos, input.entityHandle);
    if (resolved === null) {
      return false;
    }

    let dimMap = this.#dimensions.get(dim);
    if (dimMap === undefined) {
      dimMap = new Map<string, MutableBlacklistEntry>();
      this.#dimensions.set(dim, dimMap);
    }

    const distSq = normalizeDistSq(input.currentDistSq);
    const toolTier = normalizeToolTier(input.toolTier);
    const nextAdjHash = typeof input.adjacentHash === 'string' ? input.adjacentHash.trim() : '';
    const reason = typeof input.reason === 'string' ? input.reason : '';

    const existing = dimMap.get(resolved.key);
    if (existing === undefined) {
      const allowedFailures = normalizeAllowedFailures(
        input.allowedFailures,
        this.#defaultAllowedFailures,
      );
      const created: MutableBlacklistEntry = {
        key: resolved.key,
        dimension: dim,
        pos: resolved.pos,
        entityHandle: resolved.entityHandle,
        failures: 1,
        allowedFailures,
        bestDistSq: distSq,
        bestToolTier: toolTier,
        adjacentHash: nextAdjHash,
        lastFailureReason: reason,
        updatedAtMs: this.#now(),
      };
      dimMap.set(resolved.key, created);
      return created.failures > created.allowedFailures;
    }

    if (this.#isEntryExpired(existing)) {
      dimMap.delete(resolved.key);
      const allowedFailures = normalizeAllowedFailures(
        input.allowedFailures,
        this.#defaultAllowedFailures,
      );
      const recreated: MutableBlacklistEntry = {
        key: resolved.key,
        dimension: dim,
        pos: resolved.pos,
        entityHandle: resolved.entityHandle,
        failures: 1,
        allowedFailures,
        bestDistSq: distSq,
        bestToolTier: toolTier,
        adjacentHash: nextAdjHash,
        lastFailureReason: reason,
        updatedAtMs: this.#now(),
      };
      dimMap.set(resolved.key, recreated);
      return recreated.failures > recreated.allowedFailures;
    }

    const toolImproved = toolTier > existing.bestToolTier;
    const distImproved = distSq < existing.bestDistSq - DIST_SQ_IMPROVEMENT_DEADBAND;
    const adjChanged =
      nextAdjHash !== '' && existing.adjacentHash !== '' && nextAdjHash !== existing.adjacentHash;

    if (toolImproved || distImproved || adjChanged) {
      existing.failures = 0;
      if (toolImproved) {
        existing.bestToolTier = toolTier;
      }
      if (distSq < existing.bestDistSq) {
        existing.bestDistSq = distSq;
      }
      if (nextAdjHash !== '') {
        existing.adjacentHash = nextAdjHash;
      }
    } else if (existing.adjacentHash === '' && nextAdjHash !== '') {
      // 首次补齐环境签名基线，不抹除此前已累计的失败计数
      existing.adjacentHash = nextAdjHash;
    }

    existing.failures += 1;
    if (input.allowedFailures !== undefined) {
      existing.allowedFailures = normalizeAllowedFailures(
        input.allowedFailures,
        existing.allowedFailures,
      );
    }
    const nowMs = this.#now();
    if (typeof input.reason === 'string') {
      existing.lastFailureReason = reason;
    }
    existing.updatedAtMs = nowMs;

    return existing.failures > existing.allowedFailures;
  }

  #isEntryExpired(entry: MutableBlacklistEntry): boolean {
    if (this.#entryTtlMs === null) return false;
    return this.#now() - entry.updatedAtMs >= this.#entryTtlMs;
  }

  isBlacklisted(
    dimension: string,
    posOrHandle: BlockPos | string,
    currentAdjacentHash?: string,
    context?: { readonly currentDistSq?: number; readonly toolTier?: number },
  ): boolean {
    const dim = normalizeDimension(dimension);
    const key = this.#resolveLookupKey(posOrHandle);
    if (key === null) return false;

    const dimMap = this.#dimensions.get(dim);
    if (dimMap === undefined) return false;

    const entry = dimMap.get(key);
    if (entry === undefined) return false;

    if (this.#isEntryExpired(entry)) {
      dimMap.delete(key);
      if (dimMap.size === 0) {
        this.#dimensions.delete(dim);
      }
      return false;
    }

    const currentHash = typeof currentAdjacentHash === 'string' ? currentAdjacentHash.trim() : '';
    const adjChanged =
      currentHash !== '' && entry.adjacentHash !== '' && currentHash !== entry.adjacentHash;
    const toolImproved =
      context?.toolTier !== undefined &&
      Number.isFinite(context.toolTier) &&
      normalizeToolTier(context.toolTier) > entry.bestToolTier;
    const distImproved =
      context?.currentDistSq !== undefined &&
      Number.isFinite(context.currentDistSq) &&
      normalizeDistSq(context.currentDistSq) < entry.bestDistSq - DIST_SQ_IMPROVEMENT_DEADBAND;

    if (adjChanged || toolImproved || distImproved) {
      dimMap.delete(key);
      if (dimMap.size === 0) {
        this.#dimensions.delete(dim);
      }
      return false;
    }

    return entry.failures > entry.allowedFailures;
  }

  notifyBlockChanged(dimension: string, pos: BlockPos): void {
    if (!isValidBlockPos(pos)) return;
    const dim = normalizeDimension(dimension);
    const dimMap = this.#dimensions.get(dim);
    if (dimMap === undefined) return;

    const base = normalizeBlockPos(pos);
    for (const [dx, dy, dz] of ADJACENT_OFFSETS) {
      dimMap.delete(formatBlockKey(base.x + dx, base.y + dy, base.z + dz));
    }

    if (dimMap.size === 0) {
      this.#dimensions.delete(dim);
    }
  }

  getEntry(dimension: string, posOrHandle: BlockPos | string): SpatialBlacklistEntry | null {
    const dim = normalizeDimension(dimension);
    const key = this.#resolveLookupKey(posOrHandle);
    if (key === null) return null;

    const dimMap = this.#dimensions.get(dim);
    const entry = dimMap?.get(key);
    if (entry === undefined) return null;
    if (this.#isEntryExpired(entry)) {
      dimMap?.delete(key);
      if (dimMap !== undefined && dimMap.size === 0) {
        this.#dimensions.delete(dim);
      }
      return null;
    }
    return toSnapshot(entry);
  }

  clearTarget(dimension: string, posOrHandle: BlockPos | string): boolean {
    const dim = normalizeDimension(dimension);
    const key = this.#resolveLookupKey(posOrHandle);
    if (key === null) return false;
    const dimMap = this.#dimensions.get(dim);
    if (dimMap === undefined) return false;
    const deleted = dimMap.delete(key);
    if (dimMap.size === 0) {
      this.#dimensions.delete(dim);
    }
    return deleted;
  }

  clearDimension(dimension: string): void {
    const dim = normalizeDimension(dimension);
    this.#dimensions.delete(dim);
  }

  clearAll(): void {
    this.#dimensions.clear();
  }

  #resolveRecordTarget(
    pos: BlockPos | null | undefined,
    entityHandle: string | null | undefined,
  ): {
    readonly key: string;
    readonly pos: BlockPos | null;
    readonly entityHandle: string | null;
  } | null {
    if (typeof entityHandle === 'string') {
      const trimmed = entityHandle.trim();
      if (trimmed !== '') {
        const normPos = isValidBlockPos(pos) ? normalizeBlockPos(pos) : null;
        return {
          key: formatEntityKey(trimmed),
          pos: normPos,
          entityHandle: trimmed,
        };
      }
    }

    if (isValidBlockPos(pos)) {
      const normPos = normalizeBlockPos(pos);
      return {
        key: formatBlockKey(normPos.x, normPos.y, normPos.z),
        pos: normPos,
        entityHandle: null,
      };
    }

    return null;
  }

  #resolveLookupKey(posOrHandle: BlockPos | string): string | null {
    if (typeof posOrHandle === 'string') {
      const trimmed = posOrHandle.trim();
      return trimmed === '' ? null : formatEntityKey(trimmed);
    }
    if (isValidBlockPos(posOrHandle)) {
      const normPos = normalizeBlockPos(posOrHandle);
      return formatBlockKey(normPos.x, normPos.y, normPos.z);
    }
    return null;
  }
}
