/**
 * MC 世界指纹（`worldFingerprint`）与 L2 空间账本（基地工坊锚点 + 诚实箱子缓存）。
 *
 * 设计约束（Wave 3 T3.5 / 专题 `02 §2 + §4.2`）：
 *   1. **世界指纹隔离**：基于协议 `hashedSeed` + `spawnPoint` + 出生点区块地标（`sampleChunkLandmarks`）
 *      计算 10 位小写十六进制 sha256 指纹 `fp10`，同端口切换存档不串用旧基地与箱存记忆；
 *   2. **L2 基地工坊锚点（`bases/<fp10>/<slug>`）**：仅接收显式登记，绝不从施工现场自动推断；
 *      主基地默认 `pinned: true`、标签 `['base', 'workshop', fp10]`；
 *      `findNearestBaseUtility` 支持经 `liveBlockAt` 在区块已加载时核验实体方块是否存在，过滤过期锚点；
 *   3. **诚实箱子缓存（`containers/<fp10>/<x>_<y>_<z>`）**：仅记录客观快照
 *      `{ pos, containerType, items, observedAtMs, dimension, fp10 }` 并严格控制在
 *      `PLAY_WORLD_NOTE_VALUE_MAX_CHARS`（240 码点）以内；
 *   4. **绝对红线**：绝不设公有/私有箱锁字段，绝不主动比对旧快照替模型触发少物告警；
 *      零内核内部路径（`../../wisp/src/`）直引。
 */

import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Vec3 } from 'vec3';
import {
  PLAY_WORLD_NOTE_KEY_MAX_CHARS,
  PLAY_WORLD_NOTE_VALUE_MAX_CHARS,
  type PlayWorldNoteEntry,
  type PlayWorldNoteQueryFilter,
} from '@wisp/play-api';
import { readWorldIdentitySeedFromBot, type BotLike } from '../connection/bot-session.js';
import { distanceBetween, isValidPosition, type BodyPosition } from '../primitives/types.js';
import {
  isPositionEnclosedShelter,
  isPositionSheltered,
  toVec3,
  type BlockPos,
  type McBotLike,
  type WalkSightBotLike,
} from '../primitives/world.js';
import { normalizeMcBlockName } from '../runtime/supervisor.js';

const CONTROL_AND_BIDI_RE =
  /[\r\n\u0085\u2028\u2029\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;

const MAX_BASE_UTILITIES_PER_WORKSHOP = 24;
const MAX_CACHED_CONTAINERS = 512;
const DEFAULT_CONTAINER_LIST_LIMIT = 100;
const MAX_CONTAINER_LIST_LIMIT = 500;
export const REGION_GRID_SIZE = 64;
const MAX_CACHED_REGIONS = 96;
const DEFAULT_REGION_LIST_LIMIT = 64;
const MAX_TEMP_SHELTERS_PER_DIM = 2;
const SHELTER_MERGE_RADIUS_BLOCKS = 8;
const SHELTER_VERIFY_RADIUS_BLOCKS = 24;
const CONTAINER_VERIFY_RADIUS_BLOCKS = 16;
const MAX_PASSAGES_PER_DIM = 8;
const PASSAGE_MERGE_ENDPOINT_DIST = 14;
const PASSAGE_EXTEND_LINK_DIST = 10;
const PASSAGE_MAX_WAYPOINTS = 4;

/** 确定性出生点 3D 十字采样偏移表（覆盖地表、空中与邻近地形特征）。 */
const LANDMARK_CROSS_OFFSETS: readonly BlockPos[] = [
  { x: 0, y: 0, z: 0 },
  { x: 0, y: -1, z: 0 },
  { x: 0, y: -2, z: 0 },
  { x: 0, y: -4, z: 0 },
  { x: 0, y: 1, z: 0 },
  { x: 0, y: 2, z: 0 },
  { x: 0, y: 4, z: 0 },
  { x: -1, y: 0, z: 0 },
  { x: 1, y: 0, z: 0 },
  { x: -2, y: 0, z: 0 },
  { x: 2, y: 0, z: 0 },
  { x: -4, y: 0, z: 0 },
  { x: 4, y: 0, z: 0 },
  { x: -8, y: 0, z: 0 },
  { x: 8, y: 0, z: 0 },
  { x: 0, y: 0, z: -1 },
  { x: 0, y: 0, z: 1 },
  { x: 0, y: 0, z: -2 },
  { x: 0, y: 0, z: 2 },
  { x: 0, y: 0, z: -4 },
  { x: 0, y: 0, z: 4 },
  { x: 0, y: 0, z: -8 },
  { x: 0, y: 0, z: 8 },
];

export interface WorldNoteUpsertPayload {
  readonly key: string;
  readonly value: string;
  readonly pinned?: boolean;
  readonly tags?: readonly string[];
}

/** 宿主 `@wisp/play-api` 世界功能笔记异步桥接接口。 */
export interface WorldNotesBridge {
  get(key: string): Promise<PlayWorldNoteEntry | null>;
  upsert(input: WorldNoteUpsertPayload): Promise<PlayWorldNoteEntry>;
  query(filter?: PlayWorldNoteQueryFilter): Promise<readonly PlayWorldNoteEntry[]>;
  remove(key: string): Promise<boolean>;
}

export type WorldFingerprintSource = 'hashedSeed+spawn' | 'spawn+landmark' | 'host+spawn';

export interface WorldFingerprint {
  readonly fp10: string;
  readonly source: WorldFingerprintSource;
  readonly hashedSeed: string | null;
  readonly spawnKey: string;
  readonly landmarkHash: string | null;
}

export interface WorldFingerprintInput {
  readonly hashedSeed?: string | bigint | number | readonly [number, number] | null;
  readonly spawnPoint?: BodyPosition | null;
  readonly dimension?: string | null;
  readonly host?: string | null;
  readonly port?: number | null;
  readonly landmarkHash?: string | null;
  readonly bot?: BotLike | McBotLike | null;
}

export interface BaseUtilityRef {
  readonly kind: string;
  readonly position: BlockPos;
}

export interface RecordBaseWorkshopInput {
  readonly baseName?: string;
  readonly center: BodyPosition;
  readonly utilities: readonly BaseUtilityRef[];
  readonly pinned?: boolean;
  readonly dimension?: string | null;
}

export interface BaseWorkshopRecord {
  readonly key: string;
  readonly baseName: string;
  readonly center: BlockPos;
  readonly utilities: readonly BaseUtilityRef[];
  readonly dimension?: string | null;
  readonly fp10: string;
  readonly pinned: boolean;
  readonly updatedAtMs: number;
}

export interface BaseUtilityMatch {
  readonly key: string;
  readonly baseName: string;
  readonly kind: string;
  readonly position: BlockPos;
  readonly distance: number;
  readonly pinned: boolean;
}

export interface ContainerItemEntry {
  readonly itemName: string;
  readonly count: number;
  readonly remainingDurability?: number | null;
  readonly maxDurability?: number | null;
  readonly enchantments?: readonly string[];
}

export interface RecordContainerSnapshotInput {
  readonly position: BodyPosition;
  readonly containerType: string;
  readonly items: readonly ContainerItemEntry[];
  readonly observedAtMs?: number;
  readonly dimension?: string | null;
  readonly partnerPos?: BodyPosition | null;
  readonly stale?: boolean;
}

export interface ContainerSnapshotRecord {
  readonly key: string;
  readonly pos: BlockPos;
  readonly containerType: string;
  readonly items: readonly ContainerItemEntry[];
  readonly observedAtMs: number;
  readonly dimension: string | null;
  readonly fp10: string;
  readonly totalUniqueItems?: number;
  readonly truncated?: boolean;
  readonly stale?: boolean;
  readonly staleAtMs?: number | null;
  readonly partnerPos?: BlockPos | null;
}

export interface FurnaceSlotSnapshot {
  readonly itemName: string;
  readonly count: number;
}

export interface RecordFurnaceSnapshotInput {
  readonly position: BodyPosition;
  readonly containerType?: string;
  readonly input?: FurnaceSlotSnapshot | null;
  readonly fuel?: FurnaceSlotSnapshot | null;
  readonly output?: FurnaceSlotSnapshot | null;
  readonly burning?: boolean;
  readonly fuelRemainingSeconds?: number | null;
  readonly progressRatio?: number | null;
  readonly observedAtMs?: number;
  readonly dimension?: string | null;
}

export interface FurnaceSnapshotRecord {
  readonly key: string;
  readonly pos: BlockPos;
  readonly containerType: string;
  readonly input: FurnaceSlotSnapshot | null;
  readonly fuel: FurnaceSlotSnapshot | null;
  readonly output: FurnaceSlotSnapshot | null;
  readonly burning: boolean;
  readonly fuelRemainingSeconds: number | null;
  readonly progressRatio: number | null;
  readonly observedAtMs: number;
  readonly dimension: string | null;
  readonly fp10: string;
}

export type RegionMemoryFeature =
  | 'trees'
  | 'dry_land'
  | 'stone'
  | 'shore'
  | 'water'
  | 'ocean'
  | 'hills'
  | 'desert'
  | 'snow'
  | 'structure'
  | 'markers'
  | 'cave';

export interface RecordRegionMemoryInput {
  readonly rx: number;
  readonly rz: number;
  readonly dominantTerrain: string;
  readonly biome?: string | null;
  readonly features?: readonly RegionMemoryFeature[];
  readonly samplePoint?: BodyPosition | null;
  readonly summary: string;
  readonly observedAtMs?: number;
  readonly dimension?: string | null;
}

export interface RegionMemoryRecord {
  readonly key: string;
  readonly rx: number;
  readonly rz: number;
  readonly center: { readonly x: number; readonly z: number };
  readonly dominantTerrain: string;
  readonly biome: string | null;
  readonly features: readonly RegionMemoryFeature[];
  readonly samplePoint: BlockPos | null;
  readonly summary: string;
  readonly observedAtMs: number;
  readonly dimension: string | null;
  readonly fp10: string;
}

export type ShelterKind = 'temp_shelter' | 'home';

export interface ShelterFacilityFlags {
  readonly hasDoor: boolean;
  readonly hasTorch: boolean;
  readonly hasTable: boolean;
  readonly hasFurnace: boolean;
  readonly hasChest: boolean;
  readonly hasBed: boolean;
}

export interface RecordShelterInput {
  readonly pos: BodyPosition;
  readonly kind?: ShelterKind;
  readonly hasDoor?: boolean;
  readonly hasTorch?: boolean;
  readonly hasTable?: boolean;
  readonly hasFurnace?: boolean;
  readonly hasChest?: boolean;
  readonly hasBed?: boolean;
  readonly replaceFacilities?: boolean;
  readonly pinned?: boolean;
  readonly observedAtMs?: number;
  readonly dimension?: string | null;
}

export interface ShelterRecord {
  readonly key: string;
  readonly kind: ShelterKind;
  readonly pos: BlockPos;
  readonly hasDoor: boolean;
  readonly hasTorch: boolean;
  readonly hasTable: boolean;
  readonly hasFurnace: boolean;
  readonly hasChest: boolean;
  readonly hasBed: boolean;
  readonly summary: string;
  readonly dimension: string | null;
  readonly fp10: string;
  readonly pinned: boolean;
  readonly observedAtMs: number;
}

export interface MinePassageRecord {
  readonly key: string;
  readonly label: string;
  readonly entryPos: BlockPos;
  readonly exitPos: BlockPos;
  readonly waypoints: readonly BlockPos[];
  readonly hasTorches: boolean;
  readonly isStairs: boolean;
  readonly dimension: string | null;
  readonly fp10: string;
  readonly updatedAtMs: number;
}

export interface RecordMinePassageInput {
  readonly label?: string;
  readonly entryPos: BodyPosition;
  readonly exitPos: BodyPosition;
  readonly waypoints?: readonly BodyPosition[];
  readonly hasTorches?: boolean;
  readonly isStairs?: boolean;
  readonly observedAtMs?: number;
  readonly dimension?: string | null;
}

export type PassageRoutePlan =
  | {
      readonly found: true;
      readonly passage: MinePassageRecord;
      readonly direction: 'down' | 'up';
      readonly waypoints: readonly BlockPos[];
      readonly totalEstimatedDistance: number;
      readonly verticalCovered: number;
    }
  | {
      readonly found: false;
      readonly reason: string;
    };

export type LiveBlockAtFn = (
  pos: BlockPos,
) => { readonly name?: string | null } | null | undefined;

export interface WorldLedgerOptions {
  readonly bridge?: WorldNotesBridge | null;
  readonly fingerprint: WorldFingerprint | string;
  readonly dimension?: string | null;
  readonly detailFilePath?: string | null;
  readonly sharedPassagesFilePath?: string | null;
  readonly now?: () => number;
}

function stripControlAndBidi(raw: string): string {
  return raw.replace(CONTROL_AND_BIDI_RE, ' ').replace(/\s+/g, ' ').trim();
}

function clampCodepoints(text: string, maxChars: number): string {
  const cps = [...text];
  return cps.length <= maxChars ? text : cps.slice(0, maxChars).join('');
}

function codepointLength(text: string): number {
  return [...text].length;
}

function isFiniteBodyPosition(pos: unknown): pos is BodyPosition {
  if (pos === null || pos === undefined || typeof pos !== 'object' || Array.isArray(pos)) {
    return false;
  }
  const candidate = pos as BodyPosition;
  return isValidPosition(candidate);
}

function toBlockPos(pos: BodyPosition): BlockPos {
  return {
    x: Math.floor(pos.x),
    y: Math.floor(pos.y),
    z: Math.floor(pos.z),
  };
}

function normalizeSeedInput(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'bigint') return raw.toString(10);
  if (typeof raw === 'number') return Number.isFinite(raw) ? String(Math.trunc(raw)) : null;
  if (typeof raw === 'string') {
    const trimmed = stripControlAndBidi(raw);
    return trimmed !== '' ? trimmed : null;
  }
  if (Array.isArray(raw) && raw.length >= 2) {
    const hiRaw = raw[0];
    const loRaw = raw[1];
    const hiOk = typeof hiRaw === 'bigint' || (typeof hiRaw === 'number' && Number.isFinite(hiRaw));
    const loOk = typeof loRaw === 'bigint' || (typeof loRaw === 'number' && Number.isFinite(loRaw));
    if (hiOk && loOk) {
      const hi = typeof hiRaw === 'bigint' ? hiRaw : BigInt(Math.trunc(hiRaw as number));
      const lo = typeof loRaw === 'bigint' ? loRaw : BigInt(Math.trunc(loRaw as number));
      return (BigInt.asIntN(64, hi << 32n) | BigInt.asUintN(32, lo)).toString(10);
    }
  }
  return null;
}

function sanitizeOptionalDimension(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  let cleaned = stripControlAndBidi(raw).toLowerCase();
  if (cleaned.startsWith('minecraft:')) {
    cleaned = cleaned.slice('minecraft:'.length);
  }
  return cleaned !== '' ? clampCodepoints(cleaned, 48) : null;
}

function normalizeFp10(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/[^a-f0-9]/g, '');
  if (cleaned.length >= 10) return cleaned.slice(0, 10);
  return createHash('sha256').update(raw || 'default').digest('hex').slice(0, 10);
}

/**
 * 同步采样出生点周边确定性 3D 十字区块地标摘要（区块未加载返回 `null`）。
 * 仅作 `hashedSeed` 不可用或同端口切档复核的纯内存兜底，零网络调用。
 */
export function sampleChunkLandmarks(
  bot: BotLike | McBotLike | null | undefined,
  spawnPoint: BodyPosition | null | undefined,
): string | null {
  if (bot === null || bot === undefined || typeof bot !== 'object') return null;
  if (!isFiniteBodyPosition(spawnPoint)) {
    return null;
  }

  const blockAtRaw = Reflect.get(bot as object, 'blockAt');
  if (typeof blockAtRaw !== 'function') return null;
  const blockAtFn = blockAtRaw as (pos: Vec3) => { readonly name?: unknown } | null | undefined;

  const bx = Math.floor(spawnPoint.x);
  const by = Math.floor(spawnPoint.y);
  const bz = Math.floor(spawnPoint.z);
  const samples: string[] = [];

  for (const offset of LANDMARK_CROSS_OFFSETS) {
    let blk: { readonly name?: unknown } | null | undefined = null;
    try {
      blk = blockAtFn.call(bot, new Vec3(bx + offset.x, by + offset.y, bz + offset.z));
    } catch {
      blk = null;
    }
    if (blk !== null && blk !== undefined && typeof blk.name === 'string') {
      const name = normalizeMcBlockName(blk.name) || 'air';
      samples.push(`${offset.x},${offset.y},${offset.z}:${name}`);
    }
  }

  if (samples.length === 0) return null;
  return createHash('sha256').update(samples.join('|')).digest('hex').slice(0, 12);
}

/**
 * 计算确定性 10 位小写十六进制世界指纹（`fp10`）。
 *
 * 优先级：
 *   1. `'hashedSeed+spawn'`：协议 `hashedSeed` 可用时拼合整型 `spawnKey`（跨维度/远行稳定）；
 *   2. `'spawn+landmark'`：无 `hashedSeed` 但出生点区块已加载时，以 `spawnKey + landmarkHash` 区分同端口不同存档；
 *   3. `'host+spawn'`：仅当协议种子与区块地标均不可用时回退至 `host:port + spawnKey`。
 */
export function computeWorldFingerprint(input: WorldFingerprintInput = {}): WorldFingerprint {
  const botSeed = input.bot !== undefined && input.bot !== null
    ? readWorldIdentitySeedFromBot(input.bot as BotLike)
    : null;

  const hashedSeed =
    input.hashedSeed !== undefined
      ? normalizeSeedInput(input.hashedSeed)
      : (botSeed?.hashedSeed ?? null);

  const rawSpawn =
    input.spawnPoint !== undefined
      ? input.spawnPoint
      : (botSeed?.spawnPoint ?? null);
  const validSpawn = isFiniteBodyPosition(rawSpawn) ? rawSpawn : null;
  const spawnKey = validSpawn !== null
    ? `${Math.floor(validSpawn.x)},${Math.floor(validSpawn.y)},${Math.floor(validSpawn.z)}`
    : 'unknown';

  const landmarkHash =
    input.landmarkHash !== undefined
      ? (typeof input.landmarkHash === 'string' && input.landmarkHash.trim() !== ''
          ? stripControlAndBidi(input.landmarkHash)
          : null)
      : sampleChunkLandmarks(input.bot, validSpawn);

  let source: WorldFingerprintSource;
  let canonical: string;
  if (hashedSeed !== null) {
    source = 'hashedSeed+spawn';
    canonical = `mc-world-fp:v1|hashedSeed+spawn|${hashedSeed}|${spawnKey}`;
  } else if (landmarkHash !== null) {
    source = 'spawn+landmark';
    canonical = `mc-world-fp:v1|spawn+landmark|${spawnKey}|${landmarkHash}`;
  } else {
    source = 'host+spawn';
    const host =
      typeof input.host === 'string' && input.host.trim() !== ''
        ? input.host.trim().toLowerCase()
        : 'unknown';
    const port =
      typeof input.port === 'number' && Number.isFinite(input.port)
        ? Math.floor(input.port)
        : 25565;
    canonical = `mc-world-fp:v1|host+spawn|${host}:${port}|${spawnKey}`;
  }

  const fp10 = createHash('sha256').update(canonical).digest('hex').slice(0, 10);
  return {
    fp10,
    source,
    hashedSeed,
    spawnKey,
    landmarkHash,
  };
}

function isFurnaceFamily(name: string): boolean {
  return name === 'furnace' || name === 'blast_furnace' || name === 'smoker';
}

function isChestFamily(name: string): boolean {
  return name === 'chest' || name === 'trapped_chest' || name === 'barrel';
}

function isBedFamily(name: string): boolean {
  return name === 'bed' || name.endsWith('_bed');
}

function isFenceGateFamily(name: string): boolean {
  return name === 'fence_gate' || name.endsWith('_fence_gate');
}

function isDoorFamily(name: string): boolean {
  if (name === 'trap_door' || name === 'trapdoor' || name.endsWith('_trapdoor')) {
    return false;
  }
  return (
    name === 'door' ||
    name === 'wooden_door' ||
    name.endsWith('_door') ||
    isFenceGateFamily(name)
  );
}

const RECOGNIZED_EXTRA_WORKSHOP_UTILITY_BLOCKS: ReadonlySet<string> = new Set([
  'crafting_table',
  'anvil',
  'chipped_anvil',
  'damaged_anvil',
  'enchanting_table',
  'smithing_table',
  'grindstone',
  'stonecutter',
  'brewing_stand',
  'loom',
  'cartography_table',
  'composter',
  'campfire',
  'soul_campfire',
  'respawn_anchor',
]);

export function isRecognizedWorkshopUtilityBlock(name: string): boolean {
  const norm = normalizeMcBlockName(name);
  if (norm === '') return false;
  return (
    RECOGNIZED_EXTRA_WORKSHOP_UTILITY_BLOCKS.has(norm) ||
    isFurnaceFamily(norm) ||
    isChestFamily(norm) ||
    isBedFamily(norm) ||
    isDoorFamily(norm)
  );
}

export function utilityMatchesKind(recordedKind: string, requestedKind: string): boolean {
  const rec = normalizeMcBlockName(recordedKind);
  const req = normalizeMcBlockName(requestedKind);
  if (rec === '' || req === '') return false;
  if (rec === req) return true;
  if (
    (req === 'furnace' && isFurnaceFamily(rec)) ||
    (rec === 'furnace' && isFurnaceFamily(req))
  ) {
    return true;
  }
  if (
    (req === 'chest' && isChestFamily(rec)) ||
    (rec === 'chest' && isChestFamily(req))
  ) {
    return true;
  }
  if (
    (req === 'bed' && isBedFamily(rec)) ||
    (rec === 'bed' && isBedFamily(req))
  ) {
    return true;
  }
  if (
    ((req === 'door' || req === 'wooden_door') && isDoorFamily(rec)) ||
    ((rec === 'door' || rec === 'wooden_door') && isDoorFamily(req))
  ) {
    return true;
  }
  if (
    (req === 'fence_gate' && isFenceGateFamily(rec)) ||
    (rec === 'fence_gate' && isFenceGateFamily(req))
  ) {
    return true;
  }
  return false;
}

function buildBaseWorkshopKey(
  fp10: string,
  slug: string,
  dimension: string | null,
): string {
  const dimNorm = dimension !== null ? sanitizeOptionalDimension(dimension) : null;
  if (dimNorm === null || dimNorm === 'overworld') {
    return clampCodepoints(`bases/${fp10}/${slug}`, PLAY_WORLD_NOTE_KEY_MAX_CHARS);
  }
  const dimSlug =
    dimNorm
      .replace(/[^a-z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 14) || 'dim';
  const prefix = `bases/${fp10}/`;
  const combined = `${dimSlug}__${slug}`;
  if (prefix.length + combined.length <= PLAY_WORLD_NOTE_KEY_MAX_CHARS) {
    return `${prefix}${combined}`;
  }
  const hash = createHash('sha256').update(`${dimNorm}:${slug}`).digest('hex').slice(0, 12);
  return clampCodepoints(`${prefix}${dimSlug}_b_${hash}`, PLAY_WORLD_NOTE_KEY_MAX_CHARS);
}

function slugifyBaseName(rawName: string | undefined, center: BlockPos, pinned: boolean | undefined): {
  readonly slug: string;
  readonly displayName: string;
} {
  const cleanName = typeof rawName === 'string' ? stripControlAndBidi(rawName) : '';
  if (cleanName !== '') {
    const ascii = cleanName
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^[-_.]+|[-_.]+$/g, '');
    const slug =
      ascii !== '' && ascii !== '.' && ascii !== '..'
        ? ascii.slice(0, 40)
        : `b_${createHash('sha256').update(cleanName).digest('hex').slice(0, 10)}`;
    return { slug, displayName: clampCodepoints(cleanName, 40) };
  }
  if (pinned === true) {
    return { slug: 'primary', displayName: 'primary' };
  }
  const coordSlug = `base_${center.x}_${center.y}_${center.z}`;
  if (coordSlug.length <= 45) {
    return { slug: coordSlug, displayName: coordSlug };
  }
  const hashed = `b_${createHash('sha256').update(coordSlug).digest('hex').slice(0, 12)}`;
  return { slug: hashed, displayName: hashed };
}

function reorderUtilitiesRoundRobin(utilities: readonly BaseUtilityRef[]): BaseUtilityRef[] {
  const buckets = new Map<string, BaseUtilityRef[]>();
  const kinds: string[] = [];
  for (const u of utilities) {
    let arr = buckets.get(u.kind);
    if (arr === undefined) {
      arr = [];
      buckets.set(u.kind, arr);
      kinds.push(u.kind);
    }
    arr.push(u);
  }
  const out: BaseUtilityRef[] = [];
  let idx = 0;
  for (;;) {
    let added = false;
    for (const k of kinds) {
      const bucket = buckets.get(k)!;
      if (idx < bucket.length) {
        out.push(bucket[idx]!);
        added = true;
      }
    }
    if (!added) break;
    idx += 1;
  }
  return out;
}

function serializeBaseWorkshopPayload(input: {
  readonly baseName: string;
  readonly center: BlockPos;
  readonly utilities: readonly BaseUtilityRef[];
  readonly dimension?: string | null;
  readonly fp10: string;
}): { readonly json: string; readonly storedUtilities: readonly BaseUtilityRef[] } {
  const dim = sanitizeOptionalDimension(input.dimension);
  const verbose = JSON.stringify({
    baseName: input.baseName,
    center: input.center,
    utilities: input.utilities,
    ...(dim !== null ? { d: dim } : {}),
    fp10: input.fp10,
  });
  if (codepointLength(verbose) <= PLAY_WORLD_NOTE_VALUE_MAX_CHARS) {
    return { json: verbose, storedUtilities: input.utilities };
  }

  const prioritized = reorderUtilitiesRoundRobin(input.utilities);
  let baseName = input.baseName;
  for (let pass = 0; pass < 2; pass += 1) {
    for (let keep = prioritized.length; keep >= 0; keep -= 1) {
      const slice = prioritized.slice(0, keep);
      const compact = JSON.stringify({
        baseName,
        center: [input.center.x, input.center.y, input.center.z],
        u: slice.map((u) => [u.kind, u.position.x, u.position.y, u.position.z]),
        ...(dim !== null ? { d: dim } : {}),
        fp10: input.fp10,
      });
      if (codepointLength(compact) <= PLAY_WORLD_NOTE_VALUE_MAX_CHARS) {
        return { json: compact, storedUtilities: slice };
      }
    }
    baseName = clampCodepoints(baseName, 16);
  }

  const fallback = JSON.stringify({
    baseName: 'base',
    center: [input.center.x, input.center.y, input.center.z],
    u: [],
    ...(dim !== null ? { d: dim } : {}),
    fp10: input.fp10,
  });
  return {
    json: clampCodepoints(fallback, PLAY_WORLD_NOTE_VALUE_MAX_CHARS),
    storedUtilities: [],
  };
}

function parsePosAny(raw: unknown): BlockPos | null {
  if (Array.isArray(raw) && raw.length >= 3) {
    const x = Number(raw[0]);
    const y = Number(raw[1]);
    const z = Number(raw[2]);
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
      return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
    }
    return null;
  }
  if (raw !== null && raw !== undefined && typeof raw === 'object') {
    const rec = raw as Record<string, unknown>;
    const x = Number(rec['x']);
    const y = Number(rec['y']);
    const z = Number(rec['z']);
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
      return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
    }
  }
  return null;
}

function parseBaseWorkshopEntry(entry: PlayWorldNoteEntry, fallbackFp10: string): BaseWorkshopRecord | null {
  let raw: unknown;
  try {
    raw = JSON.parse(entry.value);
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const center = parsePosAny(obj['center']);
  if (center === null) return null;

  const utilities: BaseUtilityRef[] = [];
  const rawList = Array.isArray(obj['utilities'])
    ? obj['utilities']
    : Array.isArray(obj['u'])
      ? obj['u']
      : [];
  for (const item of rawList) {
    if (Array.isArray(item) && item.length >= 4) {
      const kind = typeof item[0] === 'string' ? normalizeMcBlockName(item[0]) : '';
      const x = Number(item[1]);
      const y = Number(item[2]);
      const z = Number(item[3]);
      if (kind !== '' && Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
        utilities.push({ kind, position: { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) } });
      }
    } else if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
      const uObj = item as Record<string, unknown>;
      const kind = typeof uObj['kind'] === 'string' ? normalizeMcBlockName(uObj['kind']) : '';
      const pos = parsePosAny(uObj['position']);
      if (kind !== '' && pos !== null) {
        utilities.push({ kind, position: pos });
      }
    }
  }

  const baseName =
    typeof obj['baseName'] === 'string' && obj['baseName'].trim() !== ''
      ? obj['baseName'].trim()
      : entry.key.slice(entry.key.lastIndexOf('/') + 1);
  const fp10 =
    typeof obj['fp10'] === 'string' && obj['fp10'].trim() !== ''
      ? obj['fp10'].trim()
      : fallbackFp10;
  const dimension =
    typeof obj['d'] === 'string'
      ? sanitizeOptionalDimension(obj['d'])
      : typeof obj['dimension'] === 'string'
        ? sanitizeOptionalDimension(obj['dimension'])
        : null;

  return {
    key: entry.key,
    baseName,
    center,
    utilities,
    ...(dimension !== null ? { dimension } : {}),
    fp10,
    pinned: entry.pinned === true,
    updatedAtMs: entry.updatedAtMs,
  };
}

function normalizeContainerItems(items: readonly ContainerItemEntry[]): ContainerItemEntry[] {
  const counts = new Map<string, number>();
  const metaMap = new Map<
    string,
    { remainingDurability?: number | null; maxDurability?: number | null; enchantments?: readonly string[] }
  >();
  const order: string[] = [];
  for (const item of items) {
    if (!item || typeof item.itemName !== 'string') continue;
    const name = clampCodepoints(stripControlAndBidi(normalizeMcBlockName(item.itemName)), 48);
    if (name === '') continue;
    const count = typeof item.count === 'number' && Number.isFinite(item.count) ? Math.floor(item.count) : 0;
    if (count <= 0) continue;
    if (!counts.has(name)) order.push(name);
    counts.set(name, (counts.get(name) ?? 0) + count);
    if (
      item.remainingDurability !== undefined ||
      item.maxDurability !== undefined ||
      (item.enchantments !== undefined && item.enchantments.length > 0)
    ) {
      metaMap.set(name, {
        ...(item.remainingDurability !== undefined ? { remainingDurability: item.remainingDurability } : {}),
        ...(item.maxDurability !== undefined ? { maxDurability: item.maxDurability } : {}),
        ...(item.enchantments !== undefined && item.enchantments.length > 0
          ? { enchantments: item.enchantments.slice(0, 8) }
          : {}),
      });
    }
  }
  return order.map((itemName) => {
    const meta = metaMap.get(itemName);
    return {
      itemName,
      count: counts.get(itemName)!,
      ...(meta ?? {}),
    };
  });
}

function getContainerItemValueTier(item: ContainerItemEntry): number {
  const n = item.itemName;
  if (item.enchantments !== undefined && item.enchantments.length > 0) return 0;
  if (
    n.includes('netherite') ||
    n.includes('diamond') ||
    n.includes('emerald') ||
    n === 'totem_of_undying' ||
    n === 'elytra' ||
    n === 'trident' ||
    n === 'ancient_debris' ||
    n === 'enchanting_table' ||
    n === 'enchanted_book' ||
    n.includes('golden_apple') ||
    n === 'nether_star' ||
    n === 'beacon' ||
    n === 'anvil' ||
    n.endsWith('_shulker_box') ||
    n === 'shulker_box' ||
    n === 'ender_pearl' ||
    n === 'blaze_rod' ||
    n === 'heart_of_the_sea'
  ) {
    return 0;
  }
  if (
    n.includes('iron_') ||
    n === 'iron_ingot' ||
    n === 'raw_iron' ||
    n.includes('gold_') ||
    n === 'gold_ingot' ||
    n === 'raw_gold' ||
    n.includes('copper_') ||
    n === 'copper_ingot' ||
    n === 'raw_copper' ||
    n.endsWith('_pickaxe') ||
    n.endsWith('_sword') ||
    n.endsWith('_axe') ||
    n.endsWith('_shovel') ||
    n.endsWith('_hoe') ||
    n.endsWith('_helmet') ||
    n.endsWith('_chestplate') ||
    n.endsWith('_leggings') ||
    n.endsWith('_boots') ||
    n === 'shield' ||
    n === 'bow' ||
    n === 'crossbow' ||
    n === 'obsidian' ||
    n === 'redstone' ||
    n === 'lapis_lazuli' ||
    n === 'bucket' ||
    n === 'water_bucket' ||
    n === 'lava_bucket' ||
    n === 'shears' ||
    n === 'flint_and_steel'
  ) {
    return 1;
  }
  if (
    n === 'cobblestone' ||
    n === 'cobbled_deepslate' ||
    n === 'stone' ||
    n === 'deepslate' ||
    n === 'dirt' ||
    n === 'coarse_dirt' ||
    n === 'grass_block' ||
    n === 'sand' ||
    n === 'red_sand' ||
    n === 'gravel' ||
    n === 'netherrack' ||
    n === 'rotten_flesh' ||
    n === 'wheat_seeds' ||
    n === 'beetroot_seeds' ||
    n === 'melon_seeds' ||
    n === 'pumpkin_seeds' ||
    n === 'poisonous_potato'
  ) {
    return 3;
  }
  return 2;
}

export function sortContainerItemsByValue(
  items: readonly ContainerItemEntry[],
): ContainerItemEntry[] {
  return [...items].sort((a, b) => {
    const tierDiff = getContainerItemValueTier(a) - getContainerItemValueTier(b);
    if (tierDiff !== 0) return tierDiff;
    if (b.count !== a.count) return b.count - a.count;
    return a.itemName.localeCompare(b.itemName);
  });
}

async function readFileWithWindowsRetry(filePath: string): Promise<string> {
  const retryDelays = [15, 45, 90];
  for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
    try {
      return await readFile(filePath, 'utf8');
    } catch (err) {
      const code =
        err !== null && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
      if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && attempt < retryDelays.length) {
        await new Promise<void>((r) => setTimeout(r, retryDelays[attempt]!));
        continue;
      }
      throw err;
    }
  }
  throw new Error('unreachable');
}

function mergeContainerBridgeWithHydrated(
  parsed: ContainerSnapshotRecord,
  existing: ContainerSnapshotRecord | undefined,
): ContainerSnapshotRecord {
  if (existing === undefined) return parsed;
  if (parsed.observedAtMs > existing.observedAtMs) {
    const dim = parsed.dimension ?? existing.dimension;
    return dim !== parsed.dimension ? { ...parsed, dimension: dim } : parsed;
  }
  if (existing.observedAtMs > parsed.observedAtMs) {
    return existing;
  }
  const keepExistingItems = existing.items.length >= parsed.items.length;
  const mergedPartner = parsed.partnerPos ?? existing.partnerPos;
  const mergedStale = parsed.stale === true || existing.stale === true;
  const mergedStaleAt = parsed.staleAtMs ?? existing.staleAtMs;
  const mergedDim = parsed.dimension ?? existing.dimension;
  return {
    ...parsed,
    dimension: mergedDim,
    items: keepExistingItems ? existing.items : parsed.items,
    truncated: keepExistingItems ? existing.truncated === true : parsed.truncated === true,
    totalUniqueItems: Math.max(
      existing.totalUniqueItems ?? existing.items.length,
      parsed.totalUniqueItems ?? parsed.items.length,
    ),
    ...(mergedStale ? { stale: true } : {}),
    ...(mergedStaleAt !== undefined ? { staleAtMs: mergedStaleAt } : {}),
    ...(mergedPartner !== undefined ? { partnerPos: mergedPartner } : {}),
  };
}

async function renameWithWindowsRetry(tmpPath: string, filePath: string): Promise<void> {
  const retryDelays = [15, 45, 90];
  for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
    try {
      await rename(tmpPath, filePath);
      return;
    } catch (err) {
      const code =
        err !== null && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
      if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && attempt < retryDelays.length) {
        await new Promise<void>((r) => setTimeout(r, retryDelays[attempt]!));
        continue;
      }
      await unlink(tmpPath).catch(() => undefined);
      throw err;
    }
  }
}

function inferContainerDimensionFromKey(key: string): string | null {
  const parts = key.split('/');
  if (parts.length < 3) return null;
  const tail = parts.slice(2).join('/');
  const m = /^([a-z0-9_]+?)_(?:-?\d+_-?\d+_-?\d+|h_[a-f0-9]+)$/i.exec(tail);
  if (!m || !m[1]) return null;
  return sanitizeOptionalDimension(m[1]);
}

function serializeContainerSnapshotPayload(input: {
  readonly pos: BlockPos;
  readonly containerType: string;
  readonly items: readonly ContainerItemEntry[];
  readonly observedAtMs: number;
  readonly dimension: string | null;
  readonly fp10: string;
  readonly stale?: boolean;
  readonly partnerPos?: BlockPos | null;
}): {
  readonly json: string;
  readonly storedItems: readonly ContainerItemEntry[];
  readonly truncated: boolean;
  readonly totalUniqueItems: number;
} {
  const sortedItems = sortContainerItemsByValue(input.items);
  const totalUniqueItems = sortedItems.length;
  const staleFlag = input.stale === true ? true : undefined;
  const pp =
    input.partnerPos !== undefined && input.partnerPos !== null
      ? ([input.partnerPos.x, input.partnerPos.y, input.partnerPos.z] as const)
      : undefined;

  if (sortedItems.length <= 16 && staleFlag === undefined && pp === undefined) {
    const verbose = JSON.stringify({
      pos: input.pos,
      containerType: input.containerType,
      items: sortedItems.map((it) => ({ itemName: it.itemName, count: it.count })),
      observedAtMs: input.observedAtMs,
      dimension: input.dimension,
      fp10: input.fp10,
    });
    if (codepointLength(verbose) <= PLAY_WORLD_NOTE_VALUE_MAX_CHARS) {
      return { json: verbose, storedItems: sortedItems, truncated: false, totalUniqueItems };
    }
  }

  let containerType = input.containerType;
  const compactDim = input.dimension !== null ? input.dimension : null;

  for (let pass = 0; pass < 2; pass += 1) {
    for (let keep = sortedItems.length; keep >= 0; keep -= 1) {
      const slice = sortedItems.slice(0, keep);
      const isTrunc = keep < sortedItems.length;
      const compact = JSON.stringify({
        pos: input.pos,
        containerType,
        items: slice.map((it) => [it.itemName, it.count] as const),
        observedAtMs: input.observedAtMs,
        ...(compactDim !== null ? { d: compactDim } : {}),
        fp10: input.fp10,
        ...(pp !== undefined ? { pp } : {}),
        ...(isTrunc ? { tr: 1, tot: totalUniqueItems } : {}),
        ...(staleFlag ? { st: 1 } : {}),
      });
      if (codepointLength(compact) <= PLAY_WORLD_NOTE_VALUE_MAX_CHARS) {
        return { json: compact, storedItems: slice, truncated: isTrunc, totalUniqueItems };
      }
    }
    containerType = clampCodepoints(containerType, 16) || 'chest';
  }

  const minimal = JSON.stringify({
    pos: input.pos,
    containerType: 'chest',
    items: [],
    observedAtMs: input.observedAtMs,
    ...(compactDim !== null ? { d: compactDim } : {}),
    fp10: input.fp10,
    ...(pp !== undefined ? { pp } : {}),
    ...(totalUniqueItems > 0 ? { tr: 1, tot: totalUniqueItems } : {}),
    ...(staleFlag ? { st: 1 } : {}),
  });
  return {
    json: clampCodepoints(minimal, PLAY_WORLD_NOTE_VALUE_MAX_CHARS),
    storedItems: [],
    truncated: totalUniqueItems > 0,
    totalUniqueItems,
  };
}

function parseContainerSnapshotEntry(
  entry: PlayWorldNoteEntry,
  fallbackFp10: string,
): ContainerSnapshotRecord | null {
  let raw: unknown;
  try {
    raw = JSON.parse(entry.value);
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const pos = parsePosAny(obj['pos']);
  if (pos === null) return null;

  const containerType =
    typeof obj['containerType'] === 'string' && obj['containerType'].trim() !== ''
      ? normalizeMcBlockName(obj['containerType']) || 'chest'
      : 'chest';

  const items: ContainerItemEntry[] = [];
  if (Array.isArray(obj['items'])) {
    for (const rawIt of obj['items']) {
      if (Array.isArray(rawIt) && rawIt.length >= 2) {
        const itemName = typeof rawIt[0] === 'string' ? normalizeMcBlockName(rawIt[0]) : '';
        const count = Number(rawIt[1]);
        if (itemName !== '' && Number.isFinite(count) && count > 0) {
          items.push({ itemName, count: Math.floor(count) });
        }
      } else if (rawIt !== null && typeof rawIt === 'object' && !Array.isArray(rawIt)) {
        const itObj = rawIt as Record<string, unknown>;
        const itemName = typeof itObj['itemName'] === 'string' ? normalizeMcBlockName(itObj['itemName']) : '';
        const count = Number(itObj['count']);
        if (itemName !== '' && Number.isFinite(count) && count > 0) {
          items.push({ itemName, count: Math.floor(count) });
        }
      }
    }
  }

  const rawObserved = obj['observedAtMs'];
  const observedAtMs =
    typeof rawObserved === 'number' && Number.isFinite(rawObserved)
      ? Math.max(0, Math.floor(rawObserved))
      : entry.updatedAtMs;
  const rawDim = obj['d'] ?? obj['dimension'];
  const dimension =
    typeof rawDim === 'string' && rawDim.trim() !== ''
      ? sanitizeOptionalDimension(rawDim)
      : inferContainerDimensionFromKey(entry.key);
  const partnerPos = parsePosAny(obj['pp'] ?? obj['partnerPos']);
  const fp10 =
    typeof obj['fp10'] === 'string' && obj['fp10'].trim() !== ''
      ? obj['fp10'].trim()
      : fallbackFp10;
  const truncated = obj['tr'] === 1 || obj['tr'] === true || obj['truncated'] === true;
  const rawTotal = typeof obj['tot'] === 'number' && Number.isFinite(obj['tot']) ? Math.floor(obj['tot']) : items.length;
  const totalUniqueItems = Math.max(items.length, rawTotal);
  const stale = obj['st'] === 1 || obj['st'] === true || obj['stale'] === true;

  return {
    key: entry.key,
    pos,
    containerType,
    items,
    observedAtMs,
    dimension,
    fp10,
    totalUniqueItems,
    truncated,
    ...(stale ? { stale: true } : {}),
    ...(partnerPos !== null ? { partnerPos } : {}),
  };
}

function formatContainerDimPrefix(dimension: string | null | undefined): string {
  const dim = sanitizeOptionalDimension(dimension);
  if (dim === null || dim === 'overworld') return '';
  const cleaned = dim.replace(/[^a-z0-9_]/g, '').slice(0, 16);
  return cleaned !== '' ? `${cleaned}_` : '';
}

function makeContainerKey(fp10: string, pos: BlockPos, dimension?: string | null): string {
  const dimPrefix = formatContainerDimPrefix(dimension);
  const key = `containers/${fp10}/${dimPrefix}${pos.x}_${pos.y}_${pos.z}`;
  if (key.length <= PLAY_WORLD_NOTE_KEY_MAX_CHARS) return key;
  const hash = createHash('sha256')
    .update(`${dimPrefix}${pos.x}_${pos.y}_${pos.z}`)
    .digest('hex')
    .slice(0, 16);
  return `containers/${fp10}/${dimPrefix}h_${hash}`;
}

function makeFurnaceKey(fp10: string, pos: BlockPos, dimension?: string | null): string {
  const dimPrefix = formatContainerDimPrefix(dimension);
  const key = `furnaces/${fp10}/${dimPrefix}${pos.x}_${pos.y}_${pos.z}`;
  if (key.length <= PLAY_WORLD_NOTE_KEY_MAX_CHARS) return key;
  const hash = createHash('sha256')
    .update(`${dimPrefix}${pos.x}_${pos.y}_${pos.z}`)
    .digest('hex')
    .slice(0, 16);
  return `furnaces/${fp10}/${dimPrefix}h_${hash}`;
}

function parseFurnaceSlotSnapshot(raw: unknown): FurnaceSlotSnapshot | null {
  if (raw === null || raw === undefined) return null;
  if (Array.isArray(raw) && raw.length >= 2) {
    const itemName = typeof raw[0] === 'string' ? normalizeMcBlockName(raw[0]) : '';
    const count = Number(raw[1]);
    return itemName !== '' && Number.isFinite(count) && count > 0
      ? { itemName, count: Math.floor(count) }
      : null;
  }
  if (typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    const rawName = obj['itemName'] ?? obj['name'];
    const itemName = typeof rawName === 'string' ? normalizeMcBlockName(rawName) : '';
    const count = Number(obj['count']);
    return itemName !== '' && Number.isFinite(count) && count > 0
      ? { itemName, count: Math.floor(count) }
      : null;
  }
  return null;
}

function serializeFurnaceSnapshotPayload(input: {
  readonly pos: BlockPos;
  readonly containerType: string;
  readonly input: FurnaceSlotSnapshot | null;
  readonly fuel: FurnaceSlotSnapshot | null;
  readonly output: FurnaceSlotSnapshot | null;
  readonly burning: boolean;
  readonly fuelRemainingSeconds: number | null;
  readonly progressRatio: number | null;
  readonly observedAtMs: number;
  readonly dimension: string | null;
  readonly fp10: string;
}): string {
  const compactSlot = (s: FurnaceSlotSnapshot | null): readonly [string, number] | null =>
    s !== null ? [s.itemName, s.count] : null;
  const full = JSON.stringify({
    pos: [input.pos.x, input.pos.y, input.pos.z],
    ct: input.containerType,
    in: compactSlot(input.input),
    fu: compactSlot(input.fuel),
    out: compactSlot(input.output),
    b: input.burning ? 1 : 0,
    ...(input.fuelRemainingSeconds !== null ? { fr: Math.round(input.fuelRemainingSeconds * 10) / 10 } : {}),
    ...(input.progressRatio !== null ? { pr: Math.round(input.progressRatio * 100) / 100 } : {}),
    ts: input.observedAtMs,
    ...(input.dimension !== null ? { d: input.dimension } : {}),
    fp10: input.fp10,
  });
  if (codepointLength(full) <= PLAY_WORLD_NOTE_VALUE_MAX_CHARS) return full;
  const minimal = JSON.stringify({
    pos: [input.pos.x, input.pos.y, input.pos.z],
    ct: clampCodepoints(input.containerType, 16) || 'furnace',
    out: compactSlot(input.output),
    b: input.burning ? 1 : 0,
    ts: input.observedAtMs,
    ...(input.dimension !== null ? { d: input.dimension } : {}),
    fp10: input.fp10,
  });
  return clampCodepoints(minimal, PLAY_WORLD_NOTE_VALUE_MAX_CHARS);
}

function parseFurnaceSnapshotEntry(
  entry: PlayWorldNoteEntry,
  fallbackFp10: string,
): FurnaceSnapshotRecord | null {
  let raw: unknown;
  try {
    raw = JSON.parse(entry.value);
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const pos = parsePosAny(obj['pos']);
  if (pos === null) return null;
  const rawCt = obj['ct'] ?? obj['containerType'];
  const containerType =
    typeof rawCt === 'string' && rawCt.trim() !== '' ? normalizeMcBlockName(rawCt) || 'furnace' : 'furnace';
  const input = parseFurnaceSlotSnapshot(obj['in'] ?? obj['input']);
  const fuel = parseFurnaceSlotSnapshot(obj['fu'] ?? obj['fuel']);
  const output = parseFurnaceSlotSnapshot(obj['out'] ?? obj['output']);
  const burning = obj['b'] === 1 || obj['b'] === true || obj['burning'] === true;
  const rawFr = obj['fr'] ?? obj['fuelRemainingSeconds'];
  const fuelRemainingSeconds =
    typeof rawFr === 'number' && Number.isFinite(rawFr) ? Math.max(0, rawFr) : null;
  const rawPr = obj['pr'] ?? obj['progressRatio'];
  const progressRatio =
    typeof rawPr === 'number' && Number.isFinite(rawPr) ? Math.max(0, Math.min(1, rawPr)) : null;
  const rawTs = obj['ts'] ?? obj['observedAtMs'];
  const observedAtMs =
    typeof rawTs === 'number' && Number.isFinite(rawTs) ? Math.max(0, Math.floor(rawTs)) : entry.updatedAtMs;
  const rawDim = obj['d'] ?? obj['dimension'];
  const dimension = typeof rawDim === 'string' && rawDim.trim() !== '' ? sanitizeOptionalDimension(rawDim) : null;
  const fp10 =
    typeof obj['fp10'] === 'string' && obj['fp10'].trim() !== '' ? obj['fp10'].trim() : fallbackFp10;

  return {
    key: entry.key,
    pos,
    containerType,
    input,
    fuel,
    output,
    burning,
    fuelRemainingSeconds,
    progressRatio,
    observedAtMs,
    dimension,
    fp10,
  };
}

const VALID_REGION_FEATURES: ReadonlySet<string> = new Set<RegionMemoryFeature>([
  'trees',
  'dry_land',
  'stone',
  'shore',
  'water',
  'ocean',
  'hills',
  'desert',
  'snow',
  'structure',
  'markers',
  'cave',
]);

function encodeRegionDimCode(dimension: string | null): string {
  if (dimension === null || dimension === '' || dimension === 'overworld') return 'o';
  if (dimension === 'the_nether' || dimension === 'nether') return 'n';
  if (dimension === 'the_end' || dimension === 'end') return 'e';
  const cleaned = dimension.replace(/[^a-z0-9_]/gi, '').toLowerCase();
  return clampCodepoints(cleaned || 'd', 8);
}

function makeRegionKey(fp10: string, dimension: string | null, rx: number, rz: number): string {
  const dimCode = encodeRegionDimCode(dimension);
  const key = `regions/${fp10}/${dimCode}_${rx}_${rz}`;
  if (key.length <= PLAY_WORLD_NOTE_KEY_MAX_CHARS) return key;
  const hash = createHash('sha256').update(`${dimCode}_${rx}_${rz}`).digest('hex').slice(0, 16);
  return `regions/${fp10}/r_${hash}`;
}

function normalizeRegionFeatures(raw: readonly RegionMemoryFeature[] | readonly string[] | undefined): RegionMemoryFeature[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<RegionMemoryFeature>();
  for (const item of raw) {
    if (typeof item === 'string' && VALID_REGION_FEATURES.has(item)) {
      seen.add(item as RegionMemoryFeature);
      if (seen.size >= 6) break;
    }
  }
  return [...seen];
}

function serializeRegionMemoryPayload(input: {
  readonly rx: number;
  readonly rz: number;
  readonly dominantTerrain: string;
  readonly biome: string | null;
  readonly features: readonly RegionMemoryFeature[];
  readonly samplePoint: BlockPos | null;
  readonly summary: string;
  readonly observedAtMs: number;
  readonly dimension: string | null;
  readonly fp10: string;
}): {
  readonly json: string;
  readonly dominantTerrain: string;
  readonly biome: string | null;
  readonly features: readonly RegionMemoryFeature[];
  readonly summary: string;
} {
  let dominantTerrain = clampCodepoints(stripControlAndBidi(input.dominantTerrain) || 'unknown', 24);
  let biome = input.biome ? clampCodepoints(stripControlAndBidi(input.biome), 28) || null : null;
  let features = [...input.features];
  let summary = clampCodepoints(stripControlAndBidi(input.summary) || dominantTerrain, 48);
  let dimension = input.dimension ? clampCodepoints(stripControlAndBidi(input.dimension), 24) : null;
  const sampleTuple = input.samplePoint
    ? ([input.samplePoint.x, input.samplePoint.y, input.samplePoint.z] as const)
    : null;

  const buildJson = (useSample: boolean): string =>
    JSON.stringify({
      r: [input.rx, input.rz] as const,
      t: dominantTerrain,
      ...(biome !== null ? { b: biome } : {}),
      ...(features.length > 0 ? { f: features } : {}),
      ...(useSample && sampleTuple !== null ? { p: sampleTuple } : {}),
      s: summary,
      ts: input.observedAtMs,
      ...(dimension !== null ? { d: dimension } : {}),
    });

  let candidate = buildJson(true);
  if (codepointLength(candidate) <= PLAY_WORLD_NOTE_VALUE_MAX_CHARS) {
    return { json: candidate, dominantTerrain, biome, features, summary };
  }

  for (const maxSum of [36, 24, 14, 6]) {
    summary = clampCodepoints(summary, maxSum);
    candidate = buildJson(true);
    if (codepointLength(candidate) <= PLAY_WORLD_NOTE_VALUE_MAX_CHARS) {
      return { json: candidate, dominantTerrain, biome, features, summary };
    }
  }

  while (features.length > 0) {
    features = features.slice(0, features.length - 1);
    candidate = buildJson(true);
    if (codepointLength(candidate) <= PLAY_WORLD_NOTE_VALUE_MAX_CHARS) {
      return { json: candidate, dominantTerrain, biome, features, summary };
    }
  }

  biome = null;
  dimension = null;
  dominantTerrain = clampCodepoints(dominantTerrain, 12) || 'unknown';
  summary = clampCodepoints(summary, 12) || dominantTerrain;
  candidate = buildJson(true);
  if (codepointLength(candidate) <= PLAY_WORLD_NOTE_VALUE_MAX_CHARS) {
    return { json: candidate, dominantTerrain, biome, features, summary };
  }

  candidate = buildJson(false);
  return {
    json: clampCodepoints(candidate, PLAY_WORLD_NOTE_VALUE_MAX_CHARS),
    dominantTerrain,
    biome,
    features,
    summary,
  };
}

function parseRegionMemoryEntry(
  entry: PlayWorldNoteEntry,
  fallbackFp10: string,
): RegionMemoryRecord | null {
  let raw: unknown;
  try {
    raw = JSON.parse(entry.value);
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const rArr = obj['r'];
  if (!Array.isArray(rArr) || rArr.length < 2) return null;
  const rx = Number(rArr[0]);
  const rz = Number(rArr[1]);
  if (!Number.isInteger(rx) || !Number.isInteger(rz)) return null;

  const dominantTerrain =
    typeof obj['t'] === 'string' && obj['t'].trim() !== '' ? obj['t'].trim() : 'unknown';
  const biome =
    typeof obj['b'] === 'string' && obj['b'].trim() !== '' ? obj['b'].trim() : null;
  const features = normalizeRegionFeatures(Array.isArray(obj['f']) ? (obj['f'] as string[]) : undefined);
  let samplePoint: BlockPos | null = null;
  if (Array.isArray(obj['p']) && obj['p'].length >= 3) {
    const px = Number(obj['p'][0]);
    const py = Number(obj['p'][1]);
    const pz = Number(obj['p'][2]);
    if (Number.isFinite(px) && Number.isFinite(py) && Number.isFinite(pz)) {
      samplePoint = { x: Math.trunc(px), y: Math.trunc(py), z: Math.trunc(pz) };
    }
  }
  const summary =
    typeof obj['s'] === 'string' && obj['s'].trim() !== '' ? obj['s'].trim() : dominantTerrain;
  const observedAtMs =
    typeof obj['ts'] === 'number' && Number.isFinite(obj['ts'])
      ? Math.max(0, Math.floor(obj['ts']))
      : entry.updatedAtMs;
  const dimension =
    typeof obj['d'] === 'string' && obj['d'].trim() !== '' ? obj['d'].trim() : null;

  return {
    key: entry.key,
    rx,
    rz,
    center: {
      x: rx * REGION_GRID_SIZE + REGION_GRID_SIZE / 2,
      z: rz * REGION_GRID_SIZE + REGION_GRID_SIZE / 2,
    },
    dominantTerrain,
    biome,
    features,
    samplePoint,
    summary,
    observedAtMs,
    dimension,
    fp10: fallbackFp10,
  };
}

function makeShelterKey(
  fp10: string,
  kind: ShelterKind,
  pos: BlockPos,
  dimension: string | null,
): string {
  const dimSuffix =
    dimension !== null && dimension !== '' && dimension !== 'overworld'
      ? `_${dimension.replace(/[^a-z0-9_]/gi, '').toLowerCase()}`
      : '';
  const raw = `shelters/${fp10}/${kind}_${pos.x}_${pos.y}_${pos.z}${dimSuffix}`;
  if (raw.length <= PLAY_WORLD_NOTE_KEY_MAX_CHARS) return raw;
  const hash = createHash('sha256')
    .update(`${kind}:${pos.x},${pos.y},${pos.z}:${dimension ?? ''}`)
    .digest('hex')
    .slice(0, 16);
  return `shelters/${fp10}/${kind}_h_${hash}`;
}

const SHELTER_TORCH_LIGHT_BLOCKS = new Set<string>([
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
  'jack_o_lantern',
  'shroomlight',
  'redstone_lamp',
]);

const SHELTER_FURNACE_BLOCKS = new Set<string>([
  'furnace',
  'blast_furnace',
  'smoker',
]);

const SHELTER_CHEST_BLOCKS = new Set<string>([
  'chest',
  'trapped_chest',
  'barrel',
  'ender_chest',
]);

function isExtinguishedLightBlock(blk: unknown, normalizedName: string): boolean {
  if (
    normalizedName !== 'campfire' &&
    normalizedName !== 'soul_campfire' &&
    normalizedName !== 'redstone_lamp'
  ) {
    return false;
  }
  if (blk === null || typeof blk !== 'object') return false;
  const rec = blk as Record<string, unknown>;
  const getProps = rec['getProperties'];
  let litVal: unknown;
  if (typeof getProps === 'function') {
    try {
      const props = (getProps as () => Record<string, unknown> | null | undefined).call(blk);
      litVal = props?.['lit'];
    } catch {
      litVal = undefined;
    }
  }
  if (litVal === undefined) {
    const rawProps = rec['_properties'];
    if (rawProps !== null && typeof rawProps === 'object') {
      litVal = (rawProps as Record<string, unknown>)['lit'];
    }
  }
  return litVal === false || litVal === 'false';
}

function isTransparentForShelterFacilityLos(normalizedName: string): boolean {
  if (normalizedName === '' || normalizedName === 'air' || normalizedName === 'cave_air' || normalizedName === 'void_air') {
    return true;
  }
  if (
    normalizedName.endsWith('_door') ||
    normalizedName.endsWith('_trapdoor') ||
    normalizedName.endsWith('_fence_gate') ||
    normalizedName.endsWith('_fence') ||
    normalizedName.endsWith('_wall') ||
    normalizedName.endsWith('_slab') ||
    normalizedName.endsWith('_stairs') ||
    normalizedName.includes('glass') ||
    SHELTER_TORCH_LIGHT_BLOCKS.has(normalizedName)
  ) {
    return true;
  }
  return false;
}

function hasOpaqueWallBetweenShelterCenter(
  bot: McBotLike,
  cx: number,
  cy: number,
  cz: number,
  tx: number,
  ty: number,
  tz: number,
): boolean {
  const dx = tx - cx;
  const dy = ty - (cy + 1);
  const dz = tz - cz;
  const dist = Math.hypot(dx, dy, dz);
  if (dist < 2.2) return false;
  const steps = Math.min(6, Math.max(2, Math.ceil(dist * 1.5)));
  for (let i = 1; i < steps; i += 1) {
    const t = i / steps;
    const mx = Math.round(cx + dx * t);
    const my = Math.round(cy + 1 + dy * t);
    const mz = Math.round(cz + dz * t);
    if (mx === cx && (my === cy || my === cy + 1) && mz === cz) continue;
    if (mx === tx && my === ty && mz === tz) continue;
    const midBlk = bot.blockAt(toVec3(bot, { x: mx, y: my, z: mz }));
    if (midBlk === null || midBlk === undefined) continue;
    const midName = normalizeMcBlockName(midBlk.name);
    if (!isTransparentForShelterFacilityLos(midName)) {
      return true;
    }
  }
  return false;
}

function scanShelterFacilitiesDetailed(
  bot: McBotLike | null | undefined,
  centerPos: BodyPosition | BlockPos,
  radius = 5,
): { readonly flags: ShelterFacilityFlags; readonly hasUnloaded: boolean } {
  let hasDoor = false;
  let hasTorch = false;
  let hasTable = false;
  let hasFurnace = false;
  let hasChest = false;
  let hasBed = false;
  let hasUnloaded = false;

  if (!bot || typeof bot.blockAt !== 'function' || !isFiniteBodyPosition(centerPos)) {
    return {
      flags: { hasDoor, hasTorch, hasTable, hasFurnace, hasChest, hasBed },
      hasUnloaded: true,
    };
  }

  const cx = Math.floor(centerPos.x);
  const cy = Math.floor(centerPos.y);
  const cz = Math.floor(centerPos.z);
  const r = Math.max(1, Math.min(8, Math.trunc(radius)));
  const centerBlk = bot.blockAt(toVec3(bot, { x: cx, y: cy + 1, z: cz }));
  if (centerBlk === null || centerBlk === undefined) {
    hasUnloaded = true;
  }
  const centerAir =
    centerBlk !== null &&
    centerBlk !== undefined &&
    ['', 'air', 'cave_air', 'void_air'].includes(normalizeMcBlockName(centerBlk.name));

  for (let dx = -r; dx <= r; dx += 1) {
    for (let dz = -r; dz <= r; dz += 1) {
      for (let dy = -1; dy <= 8; dy += 1) {
        if (hasDoor && hasTorch && hasTable && hasFurnace && hasChest && hasBed) {
          return {
            flags: { hasDoor, hasTorch, hasTable, hasFurnace, hasChest, hasBed },
            hasUnloaded,
          };
        }
        const tx = cx + dx;
        const ty = cy + dy;
        const tz = cz + dz;
        const blk = bot.blockAt(toVec3(bot, { x: tx, y: ty, z: tz }));
        if (blk === null || blk === undefined) {
          hasUnloaded = true;
          continue;
        }
        const name = normalizeMcBlockName(blk.name);
        if (name === '' || name === 'air' || name === 'cave_air' || name === 'void_air') continue;

        const isFacilityCandidate =
          name.endsWith('_door') ||
          name.endsWith('_trapdoor') ||
          SHELTER_TORCH_LIGHT_BLOCKS.has(name) ||
          name === 'crafting_table' ||
          SHELTER_FURNACE_BLOCKS.has(name) ||
          SHELTER_CHEST_BLOCKS.has(name) ||
          name.endsWith('_shulker_box') ||
          name.endsWith('_bed');
        if (!isFacilityCandidate) continue;

        if (
          centerAir &&
          (Math.abs(dx) > 2 || Math.abs(dz) > 2 || dy > 3) &&
          !(name.endsWith('_door') || name.endsWith('_trapdoor')) &&
          hasOpaqueWallBetweenShelterCenter(bot, cx, cy, cz, tx, ty, tz)
        ) {
          continue;
        }

        if (!hasDoor && (name.endsWith('_door') || name.endsWith('_trapdoor'))) {
          hasDoor = true;
        }
        if (
          !hasTorch &&
          SHELTER_TORCH_LIGHT_BLOCKS.has(name) &&
          !isExtinguishedLightBlock(blk, name)
        ) {
          hasTorch = true;
        }
        if (!hasTable && name === 'crafting_table') {
          hasTable = true;
        }
        if (!hasFurnace && SHELTER_FURNACE_BLOCKS.has(name)) {
          hasFurnace = true;
        }
        if (!hasChest && (SHELTER_CHEST_BLOCKS.has(name) || name.endsWith('_shulker_box'))) {
          hasChest = true;
        }
        if (!hasBed && name.endsWith('_bed')) {
          hasBed = true;
        }
      }
    }
  }

  return {
    flags: { hasDoor, hasTorch, hasTable, hasFurnace, hasChest, hasBed },
    hasUnloaded,
  };
}

/** 扫描庇护所坐标周边真实方块设施（门、光源/火把、工作台、熔炉、箱子、床）。 */
export function scanShelterFacilities(
  bot: McBotLike | null | undefined,
  centerPos: BodyPosition | BlockPos,
  radius = 5,
): ShelterFacilityFlags {
  return scanShelterFacilitiesDetailed(bot, centerPos, radius).flags;
}

function formatShelterValue(input: {
  readonly kind: ShelterKind;
  readonly pos: BlockPos;
  readonly hasDoor: boolean;
  readonly hasTorch: boolean;
  readonly hasTable: boolean;
  readonly hasFurnace: boolean;
  readonly hasChest: boolean;
  readonly hasBed: boolean;
  readonly dimension: string | null;
}): { readonly value: string; readonly summary: string } {
  const title = input.kind === 'home' ? '正式新家' : '临时庇护所';
  const dimTag = input.dimension !== null ? ` [${input.dimension}]` : '';
  const feats: string[] = ['封闭'];
  if (input.hasDoor) feats.push('带门');
  if (input.hasTorch) feats.push('有火把');
  if (input.hasTable) feats.push('有工作台');
  if (input.hasFurnace) feats.push('有熔炉');
  if (input.hasChest) feats.push('有箱子');
  if (input.hasBed) feats.push('有床');
  const tailHint = '（若已拆毁或搬家请用 play_world_notes_delete 清理）';
  const summary = `${title} @(${input.pos.x},${input.pos.y},${input.pos.z})${dimTag}｜${feats.join('·')}`;
  const full = `${summary}${tailHint}`;
  if (codepointLength(full) <= PLAY_WORLD_NOTE_VALUE_MAX_CHARS) {
    return { value: full, summary };
  }
  return {
    value: clampCodepoints(summary, PLAY_WORLD_NOTE_VALUE_MAX_CHARS),
    summary: clampCodepoints(summary, PLAY_WORLD_NOTE_VALUE_MAX_CHARS),
  };
}

function parseShelterEntry(
  entry: PlayWorldNoteEntry,
  fallbackFp10: string,
): ShelterRecord | null {
  const raw = stripControlAndBidi(entry.value);
  if (raw === '') return null;
  const posMatch = /@\((-?\d+),(-?\d+),(-?\d+)\)/.exec(raw);
  if (!posMatch) return null;
  const x = Number(posMatch[1]);
  const y = Number(posMatch[2]);
  const z = Number(posMatch[3]);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  const dimMatch = /\[([a-z0-9_:-]+)\]/i.exec(raw);
  const dimension = dimMatch?.[1] ? dimMatch[1].trim() : null;
  const kind: ShelterKind =
    raw.startsWith('正式新家') || entry.tags?.includes('home') ? 'home' : 'temp_shelter';
  const hasDoor = raw.includes('带门') || raw.includes('有门');
  const hasTorch = raw.includes('有火把');
  const hasTable = raw.includes('有工作台');
  const hasFurnace = raw.includes('有熔炉');
  const hasChest = raw.includes('有箱子');
  const hasBed = raw.includes('有床');
  return {
    key: entry.key,
    kind,
    pos: { x: Math.trunc(x), y: Math.trunc(y), z: Math.trunc(z) },
    hasDoor,
    hasTorch,
    hasTable,
    hasFurnace,
    hasChest,
    hasBed,
    summary: raw.replace(/（若已拆毁或搬家请用.*$/, '').trim(),
    dimension,
    fp10: fallbackFp10,
    pinned: entry.pinned === true,
    observedAtMs: entry.updatedAtMs,
  };
}

function isBaseUtilityStillPresent(blockName: string | null | undefined, utilityKind: string): boolean {
  const n = normalizeMcBlockName(blockName);
  const k = normalizeMcBlockName(utilityKind);
  if (n === '' || n === 'air' || n === 'cave_air' || n === 'void_air') return false;
  if (k === '' || n === k) return true;
  if (k.includes('bed')) return n.endsWith('_bed');
  if (k === 'door' || k.endsWith('_door')) return n.endsWith('_door');
  if (k === 'fence_gate' || k.endsWith('_fence_gate')) return n.endsWith('_fence_gate');
  if (k === 'chest' || k === 'trapped_chest' || k === 'barrel' || k.endsWith('_shulker_box') || k === 'shulker_box') {
    return isContainerBlockStillPresent(n, k);
  }
  if (SHELTER_FURNACE_BLOCKS.has(k)) return SHELTER_FURNACE_BLOCKS.has(n);
  if (k === 'anvil' || k === 'chipped_anvil' || k === 'damaged_anvil') {
    return n.includes('anvil');
  }
  return n === k;
}

function isContainerBlockStillPresent(blockName: string | null | undefined, recordedType: string): boolean {
  const n = normalizeMcBlockName(blockName);
  const rec = normalizeMcBlockName(recordedType);
  if (n === '') return false;
  if (rec.includes('furnace') || rec === 'smoker') {
    return n === 'furnace' || n === 'blast_furnace' || n === 'smoker';
  }
  if (isChestFamily(n) || n === 'shulker_box' || n.endsWith('_shulker_box')) return true;
  return false;
}

/**
 * 实体私有的 L2 世界空间账本（由 `worldFingerprint` 隔离）。
 *
 * - 基地工坊锚点：`bases/<fp10>/<slug>`（严格有界、不自动推断、不设权限锁）
 * - 诚实箱子缓存：`containers/<fp10>/<x>_<y>_<z>`（只存客观物品与观测时间，绝不主动告警）
 */
export class WorldLedger {
  readonly #bridge: WorldNotesBridge | null;
  readonly #now: () => number;
  readonly #detailFilePath: string | null;
  readonly #sharedPassagesFilePath: string | null;
  #fingerprint: WorldFingerprint;
  #fp10: string;
  #fingerprintEpoch = 0;
  #basesHydratedFp10: string | null = null;
  #detailLoadedFp10: string | null = null;
  #detailHydratePromise: Promise<void> | null = null;
  #detailWriteChain: Promise<void> = Promise.resolve();
  #detailWriteSeq = 0;
  #workshopWriteChain: Promise<void> = Promise.resolve();
  #workshopWriteSeq = 0;
  #workshopWritesInFlight = 0;
  #dimension: string | null;
  readonly #bases = new Map<string, BaseWorkshopRecord>();
  readonly #pendingBaseUtilityRemovals = new Map<
    number,
    {
      readonly fp10: string;
      readonly dim: string | null;
      readonly target: BlockPos;
      readonly reqKind: string;
      readonly filteredKeys: Set<string>;
    }
  >();
  #nextBaseRemovalTicket = 0;
  readonly #containers = new Map<string, ContainerSnapshotRecord>();
  readonly #furnaces = new Map<string, FurnaceSnapshotRecord>();
  readonly #regions = new Map<string, RegionMemoryRecord>();
  readonly #shelters = new Map<string, ShelterRecord>();
  #sheltersHydratedFp10: string | null = null;
  #shelterWriteChain: Promise<void> = Promise.resolve();
  #sheltersInFlight = 0;
  readonly #passages = new Map<string, MinePassageRecord>();
  #passagesHydratedFp10: string | null = null;
  #passageWriteChain: Promise<void> = Promise.resolve();
  #passagesInFlight = 0;
  #passageWriteSeq = 0;

  constructor(options: WorldLedgerOptions) {
    this.#bridge = options.bridge ?? null;
    this.#now = options.now ?? (() => Date.now());
    this.#detailFilePath =
      typeof options.detailFilePath === 'string' && options.detailFilePath.trim() !== ''
        ? options.detailFilePath.trim()
        : null;
    this.#sharedPassagesFilePath =
      typeof options.sharedPassagesFilePath === 'string' && options.sharedPassagesFilePath.trim() !== ''
        ? options.sharedPassagesFilePath.trim()
        : null;
    this.#dimension = sanitizeOptionalDimension(options.dimension);
    if (typeof options.fingerprint === 'string') {
      const fp10 = normalizeFp10(options.fingerprint);
      this.#fingerprint = {
        fp10,
        source: 'host+spawn',
        hashedSeed: null,
        spawnKey: 'unknown',
        landmarkHash: null,
      };
      this.#fp10 = fp10;
    } else {
      const fp10 = normalizeFp10(options.fingerprint.fp10);
      this.#fingerprint = { ...options.fingerprint, fp10 };
      this.#fp10 = fp10;
    }
  }

  get fp10(): string {
    return this.#fp10;
  }

  get fingerprint(): WorldFingerprint {
    return this.#fingerprint;
  }

  get dimension(): string | null {
    return this.#dimension;
  }

  setDimension(dimension: string | null): void {
    this.#dimension = sanitizeOptionalDimension(dimension);
  }

  #dimensionMatches(recordDim: string | null | undefined): boolean {
    return this.#dimensionCompatible(recordDim, this.#dimension);
  }

  #dimensionCompatible(recordDim: string | null | undefined, targetDim: string | null): boolean {
    if (targetDim === null || recordDim === null || recordDim === undefined) {
      return true;
    }
    return recordDim === targetDim;
  }

  /** 实景拆毁核验必须按显式归属维度隔离：无维度旧记录默认按 `overworld` 核验，不得在下界/末地被误删。 */
  #dimensionMatchesForVerification(
    recordDim: string | null | undefined,
    targetDim: string | null,
  ): boolean {
    if (targetDim === null) return true;
    const effectiveRecDim = recordDim ?? 'overworld';
    return effectiveRecDim === targetDim;
  }

  setFingerprint(fingerprint: WorldFingerprint | string): void {
    const nextFp10 =
      typeof fingerprint === 'string'
        ? normalizeFp10(fingerprint)
        : normalizeFp10(fingerprint.fp10);
    if (nextFp10 !== this.#fp10) {
      this.#fingerprintEpoch += 1;
      this.#basesHydratedFp10 = null;
      this.#sheltersHydratedFp10 = null;
      this.#passagesHydratedFp10 = null;
      this.#detailLoadedFp10 = null;
      this.#detailHydratePromise = null;
      this.#bases.clear();
      this.#containers.clear();
      this.#furnaces.clear();
      this.#regions.clear();
      this.#shelters.clear();
      this.#passages.clear();
    }
    this.#fp10 = nextFp10;
    this.#fingerprint =
      typeof fingerprint === 'string'
        ? {
            fp10: nextFp10,
            source: 'host+spawn',
            hashedSeed: null,
            spawnKey: 'unknown',
            landmarkHash: null,
          }
        : { ...fingerprint, fp10: nextFp10 };
  }

  async #ensureDetailHydrated(opFp10: string, opEpoch: number): Promise<void> {
    if (this.#detailFilePath === null || this.#detailLoadedFp10 === opFp10) {
      return;
    }
    if (this.#detailHydratePromise !== null) {
      await this.#detailHydratePromise;
      if (this.#detailLoadedFp10 === opFp10 || this.#fp10 !== opFp10 || this.#fingerprintEpoch !== opEpoch) {
        return;
      }
    }
    const run = this.#loadDetailFromDisk(opFp10, opEpoch);
    this.#detailHydratePromise = run;
    try {
      await run;
    } finally {
      if (this.#detailHydratePromise === run) {
        this.#detailHydratePromise = null;
      }
    }
  }

  async #loadDetailFromDisk(opFp10: string, opEpoch: number): Promise<void> {
    if (this.#detailFilePath === null) return;
    await this.#detailWriteChain;
    if (this.#fp10 !== opFp10 || this.#fingerprintEpoch !== opEpoch) {
      return;
    }
    let rawText: string;
    try {
      rawText = await readFileWithWindowsRetry(this.#detailFilePath);
    } catch (err) {
      const code =
        err !== null && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
      if (code === 'ENOENT' && this.#fp10 === opFp10 && this.#fingerprintEpoch === opEpoch) {
        this.#detailLoadedFp10 = opFp10;
      }
      return;
    }
    if (this.#fp10 !== opFp10 || this.#fingerprintEpoch !== opEpoch) {
      return;
    }
    let parsedFile: unknown;
    try {
      parsedFile = JSON.parse(rawText);
    } catch {
      return;
    }
    if (parsedFile === null || typeof parsedFile !== 'object' || Array.isArray(parsedFile)) {
      return;
    }
    const worlds = (parsedFile as Record<string, unknown>)['worlds'];
    if (worlds === null || typeof worlds !== 'object' || Array.isArray(worlds)) {
      return;
    }
    const worldEntry = (worlds as Record<string, unknown>)[opFp10];
    if (worldEntry === null || typeof worldEntry !== 'object' || Array.isArray(worldEntry)) {
      this.#detailLoadedFp10 = opFp10;
      return;
    }
    const wObj = worldEntry as Record<string, unknown>;
    const rawContainers = wObj['containers'];
    if (rawContainers !== null && typeof rawContainers === 'object' && !Array.isArray(rawContainers)) {
      for (const [, rawRec] of Object.entries(rawContainers as Record<string, unknown>)) {
        if (rawRec === null || typeof rawRec !== 'object' || Array.isArray(rawRec)) continue;
        const recObj = rawRec as Record<string, unknown>;
        const pos = parsePosAny(recObj['pos']);
        if (pos === null) continue;
        const containerType =
          typeof recObj['containerType'] === 'string' && recObj['containerType'].trim() !== ''
            ? normalizeMcBlockName(recObj['containerType']) || 'chest'
            : 'chest';
        const dimension =
          typeof recObj['dimension'] === 'string' && recObj['dimension'].trim() !== ''
            ? sanitizeOptionalDimension(recObj['dimension'])
            : null;
        const key =
          typeof recObj['key'] === 'string' && recObj['key'].startsWith(`containers/${opFp10}/`)
            ? recObj['key']
            : makeContainerKey(opFp10, pos, dimension);
        const itemsRaw = Array.isArray(recObj['items']) ? (recObj['items'] as ContainerItemEntry[]) : [];
        const items = sortContainerItemsByValue(normalizeContainerItems(itemsRaw));
        const observedAtMs =
          typeof recObj['observedAtMs'] === 'number' && Number.isFinite(recObj['observedAtMs'])
            ? Math.max(0, Math.floor(recObj['observedAtMs']))
            : 0;
        const partnerPos = parsePosAny(recObj['partnerPos']);
        const stale = recObj['stale'] === true;
        const staleAtMs =
          typeof recObj['staleAtMs'] === 'number' && Number.isFinite(recObj['staleAtMs'])
            ? Math.max(0, Math.floor(recObj['staleAtMs']))
            : null;

        const existing = this.#containers.get(key);
        if (existing !== undefined && existing.observedAtMs > observedAtMs) {
          continue;
        }
        const record: ContainerSnapshotRecord = {
          key,
          pos,
          containerType,
          items: items.length > 0 ? items : (existing?.items ?? []),
          observedAtMs: Math.max(observedAtMs, existing?.observedAtMs ?? 0),
          dimension: dimension ?? existing?.dimension ?? null,
          fp10: opFp10,
          totalUniqueItems: Math.max(items.length, existing?.totalUniqueItems ?? 0),
          truncated: false,
          ...(stale || existing?.stale === true ? { stale: true } : {}),
          ...(staleAtMs !== null ? { staleAtMs } : existing?.staleAtMs !== undefined ? { staleAtMs: existing.staleAtMs } : {}),
          ...(partnerPos !== null ? { partnerPos } : existing?.partnerPos !== undefined ? { partnerPos: existing.partnerPos } : {}),
        };
        this.#containers.set(key, record);
      }
    }

    const rawFurnaces = wObj['furnaces'];
    if (rawFurnaces !== null && typeof rawFurnaces === 'object' && !Array.isArray(rawFurnaces)) {
      for (const [, rawF] of Object.entries(rawFurnaces as Record<string, unknown>)) {
        if (rawF === null || typeof rawF !== 'object' || Array.isArray(rawF)) continue;
        const fObj = rawF as Record<string, unknown>;
        const pos = parsePosAny(fObj['pos']);
        if (pos === null) continue;
        const containerType =
          typeof fObj['containerType'] === 'string' && fObj['containerType'].trim() !== ''
            ? normalizeMcBlockName(fObj['containerType']) || 'furnace'
            : 'furnace';
        const dimension =
          typeof fObj['dimension'] === 'string' && fObj['dimension'].trim() !== ''
            ? sanitizeOptionalDimension(fObj['dimension'])
            : null;
        const key =
          typeof fObj['key'] === 'string' && fObj['key'].startsWith(`furnaces/${opFp10}/`)
            ? fObj['key']
            : makeFurnaceKey(opFp10, pos, dimension);
        const observedAtMs =
          typeof fObj['observedAtMs'] === 'number' && Number.isFinite(fObj['observedAtMs'])
            ? Math.max(0, Math.floor(fObj['observedAtMs']))
            : 0;
        const existingF = this.#furnaces.get(key);
        if (existingF !== undefined && existingF.observedAtMs > observedAtMs) {
          continue;
        }
        const record: FurnaceSnapshotRecord = {
          key,
          pos,
          containerType,
          input: parseFurnaceSlotSnapshot(fObj['input']),
          fuel: parseFurnaceSlotSnapshot(fObj['fuel']),
          output: parseFurnaceSlotSnapshot(fObj['output']),
          burning: fObj['burning'] === true,
          fuelRemainingSeconds:
            typeof fObj['fuelRemainingSeconds'] === 'number' && Number.isFinite(fObj['fuelRemainingSeconds'])
              ? fObj['fuelRemainingSeconds']
              : null,
          progressRatio:
            typeof fObj['progressRatio'] === 'number' && Number.isFinite(fObj['progressRatio'])
              ? fObj['progressRatio']
              : null,
          observedAtMs,
          dimension,
          fp10: opFp10,
        };
        this.#furnaces.set(key, record);
      }
    }
    this.#detailLoadedFp10 = opFp10;
  }

  async #persistDetailForCurrentWorld(
    expectedFp10: string,
    expectedEpoch: number,
    options?: {
      readonly removedContainerKey?: string;
      readonly removedFurnaceKey?: string;
    },
  ): Promise<void> {
    if (this.#detailFilePath === null || this.#fp10 !== expectedFp10 || this.#fingerprintEpoch !== expectedEpoch) {
      return;
    }
    const filePath = this.#detailFilePath;
    const opFp10 = expectedFp10;
    const hydratedForWorld = this.#detailLoadedFp10 === opFp10;
    const containersSnapshot: Record<string, ContainerSnapshotRecord> = {};
    for (const [k, rec] of this.#containers.entries()) {
      containersSnapshot[k] = rec;
    }
    const furnacesSnapshot: Record<string, FurnaceSnapshotRecord> = {};
    for (const [k, rec] of this.#furnaces.entries()) {
      furnacesSnapshot[k] = rec;
    }
    const seq = (this.#detailWriteSeq += 1);
    const run = this.#detailWriteChain.then(async () => {
      let existingWorlds: Record<string, unknown> = {};
      try {
        const raw = await readFileWithWindowsRetry(filePath);
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (
          parsed === null ||
          typeof parsed !== 'object' ||
          Array.isArray(parsed) ||
          parsed['worlds'] === null ||
          typeof parsed['worlds'] !== 'object' ||
          Array.isArray(parsed['worlds'])
        ) {
          throw new Error('world_ledger_detail_corrupt');
        }
        existingWorlds = { ...(parsed['worlds'] as Record<string, unknown>) };
      } catch (err) {
        const code =
          err !== null && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
        if (code !== 'ENOENT') {
          throw err;
        }
      }
      if (!hydratedForWorld && existingWorlds[opFp10] !== null && typeof existingWorlds[opFp10] === 'object' && !Array.isArray(existingWorlds[opFp10])) {
        const diskWorld = existingWorlds[opFp10] as Record<string, unknown>;
        const diskContainers =
          diskWorld['containers'] !== null && typeof diskWorld['containers'] === 'object' && !Array.isArray(diskWorld['containers'])
            ? ({ ...(diskWorld['containers'] as Record<string, unknown>) })
            : {};
        const diskFurnaces =
          diskWorld['furnaces'] !== null && typeof diskWorld['furnaces'] === 'object' && !Array.isArray(diskWorld['furnaces'])
            ? ({ ...(diskWorld['furnaces'] as Record<string, unknown>) })
            : {};
        const mergedContainers: Record<string, unknown> = { ...diskContainers, ...containersSnapshot };
        if (options?.removedContainerKey !== undefined) {
          delete mergedContainers[options.removedContainerKey];
        }
        const mergedFurnaces: Record<string, unknown> = { ...diskFurnaces, ...furnacesSnapshot };
        if (options?.removedFurnaceKey !== undefined) {
          delete mergedFurnaces[options.removedFurnaceKey];
        }
        existingWorlds[opFp10] = {
          containers: mergedContainers,
          furnaces: mergedFurnaces,
        };
      } else {
        existingWorlds[opFp10] = {
          containers: containersSnapshot,
          furnaces: furnacesSnapshot,
        };
      }
      const payload = JSON.stringify({
        version: 1,
        worlds: existingWorlds,
      });
      await mkdir(dirname(filePath), { recursive: true });
      const tmpPath = `${filePath}.tmp-${process.pid}-${seq}`;
      await writeFile(tmpPath, payload, 'utf8');
      await renameWithWindowsRetry(tmpPath, filePath);
    });
    this.#detailWriteChain = run.catch(() => undefined);
    await run;
  }

  /** 从宿主 `worldNotes` 与本地详表文件预加载当前世界基底工坊、庇护所、矿道、箱存、熔炉与模糊区域印象。 */
  async preload(): Promise<void> {
    await this.listBaseWorkshops();
    await this.listShelters();
    await this.listMinePassages();
    await this.listContainerSnapshots();
    await this.listFurnaceSnapshots();
    await this.listRegionMemories();
  }

  /**
   * 登记或更新 L2 基地工坊锚点（`bases/<fp10>/<slug>`）。
   * 仅接受显式工坊信息，绝不从建筑工地推断或扩写。
   */
  async recordBaseWorkshop(input: RecordBaseWorkshopInput): Promise<BaseWorkshopRecord> {
    if (input === null || input === undefined || typeof input !== 'object' || !isFiniteBodyPosition(input.center)) {
      throw new Error('recordBaseWorkshop: center 必须是合法三维坐标');
    }
    const opFp10 = this.#fp10;
    const opEpoch = this.#fingerprintEpoch;
    const explicitDimension = input.dimension !== undefined;
    const opDimension = explicitDimension ? sanitizeOptionalDimension(input.dimension) : this.#dimension;
    this.#workshopWritesInFlight += 1;
    const run = this.#workshopWriteChain
      .then(() =>
        this.#recordBaseWorkshopInternal(input, opFp10, opEpoch, opDimension, explicitDimension),
      )
      .finally(() => {
        this.#workshopWritesInFlight = Math.max(0, this.#workshopWritesInFlight - 1);
      });
    this.#workshopWriteChain = run.then(
      () => undefined,
      () => undefined,
    );
    return await run;
  }

  async #recordBaseWorkshopInternal(
    input: RecordBaseWorkshopInput,
    opFp10: string,
    opEpoch: number,
    targetDimension: string | null,
    explicitDimension: boolean,
  ): Promise<BaseWorkshopRecord> {
    if (
      this.#fp10 !== opFp10 ||
      this.#fingerprintEpoch !== opEpoch ||
      (!explicitDimension && this.#dimension !== targetDimension)
    ) {
      throw new Error('world_fingerprint_changed');
    }
    const center = toBlockPos(input.center);
    const dedup = new Map<string, BaseUtilityRef>();
    for (const rawUtil of input.utilities ?? []) {
      if (!rawUtil || !isFiniteBodyPosition(rawUtil.position)) continue;
      const kind = clampCodepoints(stripControlAndBidi(normalizeMcBlockName(rawUtil.kind)), 32);
      if (kind === '') continue;
      const position = toBlockPos(rawUtil.position);
      const uKey = `${kind}@${position.x},${position.y},${position.z}`;
      if (!dedup.has(uKey)) {
        dedup.set(uKey, { kind, position });
        if (dedup.size >= MAX_BASE_UTILITIES_PER_WORKSHOP) break;
      }
    }

    if (this.#bridge !== null && this.#basesHydratedFp10 !== opFp10) {
      await this.#queryBaseWorkshopsFromBridge(opFp10, opEpoch, true);
      if (
        this.#fp10 !== opFp10 ||
        this.#fingerprintEpoch !== opEpoch ||
        (!explicitDimension && this.#dimension !== targetDimension)
      ) {
        throw new Error('world_fingerprint_changed');
      }
    }

    const matchingDimWorkshops = [...this.#bases.values()].filter((b) =>
      this.#dimensionCompatible(b.dimension, targetDimension),
    );
    const hasExistingPinned = matchingDimWorkshops.some((b) => b.pinned);
    const hasExplicitBaseName = typeof input.baseName === 'string' && input.baseName.trim() !== '';
    const nearbyExistingWorkshop = !hasExplicitBaseName
      ? matchingDimWorkshops.find((b) => distanceBetween(b.center, center) <= 24)
      : undefined;

    const isPrimaryDefault =
      input.pinned === true ||
      (input.pinned === undefined &&
        (!hasExistingPinned ||
          (typeof input.baseName === 'string' &&
            (input.baseName.trim().toLowerCase() === 'primary' ||
              input.baseName.trim().toLowerCase() === 'main'))));

    const { slug, displayName } = slugifyBaseName(
      nearbyExistingWorkshop !== undefined ? nearbyExistingWorkshop.baseName : input.baseName,
      nearbyExistingWorkshop?.center ?? center,
      isPrimaryDefault,
    );
    const candidateKey = buildBaseWorkshopKey(opFp10, slug, targetDimension);
    const keyMatched = this.#bases.get(candidateKey);
    const compatibleKeyMatch =
      keyMatched !== undefined && this.#dimensionCompatible(keyMatched.dimension, targetDimension)
        ? keyMatched
        : undefined;
    const key =
      keyMatched !== undefined && compatibleKeyMatch === undefined
        ? buildBaseWorkshopKey(
            opFp10,
            `${slug}_${createHash('sha256').update(targetDimension ?? 'dim').digest('hex').slice(0, 6)}`,
            targetDimension,
          )
        : candidateKey;
    const fallbackKeyMatched = key !== candidateKey ? this.#bases.get(key) : undefined;
    const compatibleFallbackMatch =
      fallbackKeyMatched !== undefined &&
      this.#dimensionCompatible(fallbackKeyMatched.dimension, targetDimension)
        ? fallbackKeyMatched
        : undefined;
    const existing = nearbyExistingWorkshop ?? compatibleKeyMatch ?? compatibleFallbackMatch;

    const mergedDedup = new Map<string, BaseUtilityRef>();
    for (const u of dedup.values()) {
      mergedDedup.set(`${u.kind}@${u.position.x},${u.position.y},${u.position.z}`, u);
    }
    if (existing !== undefined && this.#dimensionCompatible(existing.dimension, targetDimension)) {
      for (const u of existing.utilities) {
        if (mergedDedup.size >= MAX_BASE_UTILITIES_PER_WORKSHOP) break;
        const uKey = `${u.kind}@${u.position.x},${u.position.y},${u.position.z}`;
        if (!mergedDedup.has(uKey)) {
          mergedDedup.set(uKey, u);
        }
      }
    }
    const cleanUtilities = [...mergedDedup.values()];
    const resolvedCenter = existing?.center ?? center;
    const resolvedBaseName = existing?.baseName ?? displayName;
    const resolvedKey = existing?.key ?? key;
    const pinned = input.pinned !== undefined ? input.pinned : existing?.pinned ?? isPrimaryDefault;

    const serialized = serializeBaseWorkshopPayload({
      baseName: resolvedBaseName,
      center: resolvedCenter,
      utilities: cleanUtilities,
      dimension: targetDimension,
      fp10: opFp10,
    });

    if (
      this.#fp10 !== opFp10 ||
      this.#fingerprintEpoch !== opEpoch ||
      (!explicitDimension && this.#dimension !== targetDimension)
    ) {
      throw new Error('world_fingerprint_changed');
    }

    this.#workshopWriteSeq += 1;
    const tags = ['base', 'workshop', opFp10];
    let updatedAtMs = Math.max(0, Math.floor(this.#now()));
    if (this.#bridge !== null) {
      const entry = await this.#bridge.upsert({
        key: resolvedKey,
        value: serialized.json,
        pinned,
        tags,
      });
      updatedAtMs = entry.updatedAtMs;
    }

    const visibleUtilities = this.#filterPendingBaseUtilityRemovals(
      opFp10,
      targetDimension,
      serialized.storedUtilities,
    );
    const record: BaseWorkshopRecord = {
      key: resolvedKey,
      baseName: resolvedBaseName,
      center: resolvedCenter,
      utilities: visibleUtilities,
      ...(targetDimension !== null ? { dimension: targetDimension } : {}),
      fp10: opFp10,
      pinned,
      updatedAtMs,
    };
    if (this.#fp10 === opFp10 && this.#fingerprintEpoch === opEpoch) {
      this.#bases.set(record.key, record);
      this.#workshopWriteSeq += 1;
    }
    return record;
  }

  async #queryBaseWorkshopsFromBridge(
    opFp10: string,
    opEpoch: number,
    insideWriteChain: boolean,
  ): Promise<boolean> {
    if (this.#bridge === null) return true;
    const startSeq = this.#workshopWriteSeq;
    const entries = await this.#bridge.query({ prefix: `bases/${opFp10}/` });
    if (this.#fp10 !== opFp10 || this.#fingerprintEpoch !== opEpoch) {
      return false;
    }
    const noConcurrentWrite =
      this.#workshopWriteSeq === startSeq &&
      (insideWriteChain || this.#workshopWritesInFlight === 0);
    if (noConcurrentWrite) {
      this.#bases.clear();
      for (const entry of entries) {
        const parsed = parseBaseWorkshopEntry(entry, opFp10);
        if (parsed !== null) {
          this.#bases.set(parsed.key, {
            ...parsed,
            utilities: this.#filterPendingBaseUtilityRemovals(
              opFp10,
              parsed.dimension ?? null,
              parsed.utilities,
              parsed.key,
            ),
          });
        }
      }
      this.#basesHydratedFp10 = opFp10;
    } else {
      for (const entry of entries) {
        const parsed = parseBaseWorkshopEntry(entry, opFp10);
        if (parsed !== null && !this.#bases.has(parsed.key)) {
          this.#bases.set(parsed.key, {
            ...parsed,
            utilities: this.#filterPendingBaseUtilityRemovals(
              opFp10,
              parsed.dimension ?? null,
              parsed.utilities,
              parsed.key,
            ),
          });
        }
      }
    }
    return true;
  }

  /** 列出当前世界指纹与维度下已登记的所有 L2 基地工坊。 */
  async listBaseWorkshops(): Promise<readonly BaseWorkshopRecord[]> {
    while (this.#workshopWritesInFlight > 0) {
      await this.#workshopWriteChain;
    }
    const opFp10 = this.#fp10;
    const opEpoch = this.#fingerprintEpoch;
    if (this.#bridge !== null) {
      const stillValid = await this.#queryBaseWorkshopsFromBridge(opFp10, opEpoch, false);
      if (!stillValid) {
        return [];
      }
    }
    return [...this.#bases.values()]
      .filter((b) => this.#dimensionMatches(b.dimension))
      .sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return b.updatedAtMs - a.updatedAtMs || a.key.localeCompare(b.key);
      });
  }

  /**
   * 按距离查找最近的已登记基地固定设施；传入 `liveBlockAt` 时，若对应区块已加载但方块已不匹配，
   * 自动跳过该过期记录（未加载区块返回 `null` 时保留锚点）。
   */
  async findNearestBaseUtility(
    selfPos: BodyPosition,
    kind: string,
    maxDistance: number,
    liveBlockAt?: LiveBlockAtFn | null,
    excludePositions?: ReadonlySet<string>,
  ): Promise<BaseUtilityMatch | null> {
    if (!isFiniteBodyPosition(selfPos)) return null;
    if (typeof maxDistance !== 'number' || !Number.isFinite(maxDistance) || maxDistance < 0) {
      return null;
    }
    const reqKind = normalizeMcBlockName(kind);
    if (reqKind === '') return null;

    const workshops = await this.listBaseWorkshops();
    const candidates: BaseUtilityMatch[] = [];
    for (const w of workshops) {
      for (const u of w.utilities) {
        if (!utilityMatchesKind(u.kind, reqKind)) continue;
        if (excludePositions?.has(`${u.position.x},${u.position.y},${u.position.z}`)) continue;
        const dist = distanceBetween(selfPos, u.position);
        if (dist <= maxDistance + 1e-6) {
          candidates.push({
            key: w.key,
            baseName: w.baseName,
            kind: u.kind,
            position: u.position,
            distance: dist,
            pinned: w.pinned,
          });
        }
      }
    }

    candidates.sort((a, b) => {
      const diff = a.distance - b.distance;
      if (Math.abs(diff) > 1e-6) return diff;
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return a.key.localeCompare(b.key);
    });

    for (const cand of candidates) {
      if (typeof liveBlockAt === 'function') {
        let blk: { readonly name?: string | null } | null | undefined = null;
        try {
          blk = liveBlockAt(cand.position);
        } catch {
          blk = null;
        }
        if (blk !== null && blk !== undefined) {
          const liveName = typeof blk.name === 'string' ? normalizeMcBlockName(blk.name) : '';
          if (liveName === '' || !utilityMatchesKind(liveName, reqKind)) {
            continue;
          }
        }
      }
      return cand;
    }
    return null;
  }

  /** 同步判断某坐标是否属于已加载 L2 基地工坊中的固定设施（供回收前护栏快速判定）。 */
  isFixedBaseUtility(pos: BodyPosition, kind?: string): boolean {
    if (!isFiniteBodyPosition(pos)) return false;
    const target = toBlockPos(pos);
    const reqKind = typeof kind === 'string' ? normalizeMcBlockName(kind) : '';
    for (const w of this.#bases.values()) {
      if (!this.#dimensionMatches(w.dimension)) continue;
      for (const u of w.utilities) {
        if (
          u.position.x === target.x &&
          u.position.y === target.y &&
          u.position.z === target.z
        ) {
          if (reqKind === '' || utilityMatchesKind(u.kind, reqKind)) {
            return true;
          }
        }
      }
    }
    return false;
  }

  #filterPendingBaseUtilityRemovals(
    fp10: string,
    dim: string | null,
    utilities: readonly BaseUtilityRef[],
    workshopKey?: string,
  ): readonly BaseUtilityRef[] {
    if (this.#pendingBaseUtilityRemovals.size === 0 || utilities.length === 0) {
      return utilities;
    }
    return utilities.filter((u) => {
      for (const pending of this.#pendingBaseUtilityRemovals.values()) {
        if (pending.fp10 !== fp10) continue;
        if (!this.#dimensionCompatible(dim, pending.dim)) continue;
        if (
          u.position.x === pending.target.x &&
          u.position.y === pending.target.y &&
          u.position.z === pending.target.z &&
          (pending.reqKind === '' || utilityMatchesKind(u.kind, pending.reqKind))
        ) {
          if (workshopKey !== undefined) {
            pending.filteredKeys.add(workshopKey);
          }
          return false;
        }
      }
      return true;
    });
  }

  /**
   * 从当前世界 L2 基地工坊中移除已被角色显式拆毁的设施锚点。
   * 同步即时剪除内存索引（使紧随其后的 `isFixedBaseUtility` 立即失效），再经写入链持久化到 `WorldNotesBridge`。
   */
  async removeBaseUtility(pos: BodyPosition, kind?: string): Promise<boolean> {
    if (!isFiniteBodyPosition(pos)) return false;
    const target = toBlockPos(pos);
    const reqKind = typeof kind === 'string' ? normalizeMcBlockName(kind) : '';
    const opFp10 = this.#fp10;
    const opEpoch = this.#fingerprintEpoch;
    const opDim = this.#dimension;

    this.#nextBaseRemovalTicket += 1;
    const removalTicket = this.#nextBaseRemovalTicket;
    this.#pendingBaseUtilityRemovals.set(removalTicket, {
      fp10: opFp10,
      dim: opDim,
      target,
      reqKind,
      filteredKeys: new Set<string>(),
    });

    const matchesUtility = (u: BaseUtilityRef): boolean =>
      u.position.x === target.x &&
      u.position.y === target.y &&
      u.position.z === target.z &&
      (reqKind === '' || utilityMatchesKind(u.kind, reqKind));

    const syncRemovedKeys = new Set<string>();
    for (const w of this.#bases.values()) {
      if (!this.#dimensionMatches(w.dimension)) continue;
      const filtered = w.utilities.filter((u) => !matchesUtility(u));
      if (filtered.length < w.utilities.length) {
        syncRemovedKeys.add(w.key);
        this.#bases.set(w.key, { ...w, utilities: filtered });
        this.#workshopWriteSeq += 1;
      }
    }

    this.#workshopWritesInFlight += 1;
    const run = this.#workshopWriteChain
      .then(() =>
        this.#removeBaseUtilityInternal(
          target,
          reqKind,
          opFp10,
          opEpoch,
          opDim,
          syncRemovedKeys,
          removalTicket,
        ),
      )
      .finally(() => {
        this.#pendingBaseUtilityRemovals.delete(removalTicket);
        this.#workshopWritesInFlight = Math.max(0, this.#workshopWritesInFlight - 1);
      });
    this.#workshopWriteChain = run.then(
      () => undefined,
      () => undefined,
    );
    return await run;
  }

  async #removeBaseUtilityInternal(
    target: BlockPos,
    reqKind: string,
    opFp10: string,
    opEpoch: number,
    opDim: string | null,
    syncRemovedKeys: ReadonlySet<string>,
    removalTicket: number,
  ): Promise<boolean> {
    if (this.#fp10 !== opFp10 || this.#fingerprintEpoch !== opEpoch) {
      return syncRemovedKeys.size > 0;
    }

    if (this.#bridge !== null && this.#basesHydratedFp10 !== opFp10) {
      await this.#queryBaseWorkshopsFromBridge(opFp10, opEpoch, true);
      if (this.#fp10 !== opFp10 || this.#fingerprintEpoch !== opEpoch) {
        return syncRemovedKeys.size > 0;
      }
    }

    const matchesUtility = (u: BaseUtilityRef): boolean =>
      u.position.x === target.x &&
      u.position.y === target.y &&
      u.position.z === target.z &&
      (reqKind === '' || utilityMatchesKind(u.kind, reqKind));

    const hydratedRemovedKeys = this.#pendingBaseUtilityRemovals.get(removalTicket)?.filteredKeys;
    let removedAny = syncRemovedKeys.size > 0;
    for (const w of this.#bases.values()) {
      if (!this.#dimensionCompatible(w.dimension, opDim)) continue;
      const filtered = this.#filterPendingBaseUtilityRemovals(
        opFp10,
        w.dimension ?? null,
        w.utilities.filter((u) => !matchesUtility(u)),
        w.key,
      );
      const changedHere = filtered.length < w.utilities.length;
      if (!changedHere && !syncRemovedKeys.has(w.key) && !hydratedRemovedKeys?.has(w.key)) continue;
      removedAny = true;

      const serialized = serializeBaseWorkshopPayload({
        baseName: w.baseName,
        center: w.center,
        utilities: filtered,
        dimension: w.dimension ?? null,
        fp10: opFp10,
      });

      if (this.#fp10 !== opFp10 || this.#fingerprintEpoch !== opEpoch) {
        return removedAny;
      }

      this.#workshopWriteSeq += 1;
      let updatedAtMs = Math.max(0, Math.floor(this.#now()));
      if (this.#bridge !== null) {
        const entry = await this.#bridge.upsert({
          key: w.key,
          value: serialized.json,
          pinned: w.pinned,
          tags: ['base', 'workshop', opFp10],
        });
        updatedAtMs = entry.updatedAtMs;
      }
      if (this.#fp10 === opFp10 && this.#fingerprintEpoch === opEpoch) {
        const visibleUtilities = this.#filterPendingBaseUtilityRemovals(
          opFp10,
          w.dimension ?? null,
          serialized.storedUtilities,
        );
        this.#bases.set(w.key, {
          ...w,
          utilities: visibleUtilities,
          updatedAtMs,
        });
        this.#workshopWriteSeq += 1;
      }
    }
    this.#pendingBaseUtilityRemovals.delete(removalTicket);
    return removedAny;
  }

  /**
   * 静默记录诚实箱子快照（`containers/<fp10>/[<dim>_]<x>_<y>_<z>`）。
   * 支持双连箱合并、价值分档裁剪写笔记及完整物品/附魔/耐久落地详表；绝不设锁或发少物警报。
   */
  async recordContainerSnapshot(
    input: RecordContainerSnapshotInput,
  ): Promise<ContainerSnapshotRecord> {
    if (input === null || input === undefined || typeof input !== 'object' || !isFiniteBodyPosition(input.position)) {
      throw new Error('recordContainerSnapshot: position 必须是合法三维坐标');
    }
    const opFp10 = this.#fp10;
    const opEpoch = this.#fingerprintEpoch;
    await this.#ensureDetailHydrated(opFp10, opEpoch);
    if (this.#fp10 !== opFp10 || this.#fingerprintEpoch !== opEpoch) {
      throw new Error('world_fingerprint_changed');
    }
    const rawPos = toBlockPos(input.position);
    const containerType =
      clampCodepoints(stripControlAndBidi(normalizeMcBlockName(input.containerType) || 'chest'), 32) ||
      'chest';
    const rawPartnerPos = isFiniteBodyPosition(input.partnerPos) ? toBlockPos(input.partnerPos) : null;
    const isHorizontalPartner =
      rawPartnerPos !== null &&
      rawPartnerPos.y === rawPos.y &&
      Math.abs(rawPartnerPos.x - rawPos.x) + Math.abs(rawPartnerPos.z - rawPos.z) === 1;
    let pos = rawPos;
    let partnerPos: BlockPos | null = null;
    let secondaryPosToClean: BlockPos | null = null;
    if (isHorizontalPartner && rawPartnerPos !== null) {
      const keepRaw =
        rawPos.x < rawPartnerPos.x || (rawPos.x === rawPartnerPos.x && rawPos.z <= rawPartnerPos.z);
      pos = keepRaw ? rawPos : rawPartnerPos;
      partnerPos = keepRaw ? rawPartnerPos : rawPos;
      secondaryPosToClean = partnerPos;
    }

    const dimension =
      input.dimension !== undefined
        ? sanitizeOptionalDimension(input.dimension)
        : this.#dimension;
    const key = makeContainerKey(opFp10, pos, dimension);
    const sortedItems = sortContainerItemsByValue(normalizeContainerItems(input.items ?? []));
    const observedAtMs =
      typeof input.observedAtMs === 'number' && Number.isFinite(input.observedAtMs)
        ? Math.max(0, Math.floor(input.observedAtMs))
        : Math.max(0, Math.floor(this.#now()));
    const stale = input.stale === true ? true : false;

    if (secondaryPosToClean !== null) {
      const partnerKey = makeContainerKey(opFp10, secondaryPosToClean, dimension);
      this.#containers.delete(partnerKey);
      if (this.#bridge !== null) {
        await this.#bridge.remove(partnerKey).catch(() => false);
      }
      if (this.#fp10 !== opFp10 || this.#fingerprintEpoch !== opEpoch) {
        throw new Error('world_fingerprint_changed');
      }
    }

    const serialized = serializeContainerSnapshotPayload({
      pos,
      containerType,
      items: sortedItems,
      observedAtMs,
      dimension,
      fp10: opFp10,
      stale,
      partnerPos,
    });

    const tags = ['container', containerType, opFp10];
    if (this.#bridge !== null) {
      await this.#bridge.upsert({
        key,
        value: serialized.json,
        pinned: false,
        tags,
      });
    }

    const hasDetailStore = this.#detailFilePath !== null;
    const record: ContainerSnapshotRecord = {
      key,
      pos,
      containerType,
      items: hasDetailStore || this.#bridge === null ? sortedItems : serialized.storedItems,
      observedAtMs,
      dimension,
      fp10: opFp10,
      totalUniqueItems: sortedItems.length,
      truncated: hasDetailStore || this.#bridge === null ? false : serialized.truncated,
      stale,
      staleAtMs: stale ? observedAtMs : null,
      ...(partnerPos !== null ? { partnerPos } : {}),
    };
    if (this.#fp10 === opFp10 && this.#fingerprintEpoch === opEpoch) {
      if (this.#containers.has(key)) {
        this.#containers.delete(key);
      }
      this.#containers.set(key, record);
      if (this.#containers.size > MAX_CACHED_CONTAINERS) {
        const oldestKey = this.#containers.keys().next().value;
        if (oldestKey !== undefined) {
          this.#containers.delete(oldestKey);
        }
      }
      await this.#persistDetailForCurrentWorld(opFp10, opEpoch).catch(() => undefined);
    }
    return record;
  }

  #findContainerPartnerKey(intPos: BlockPos, targetDim: string | null): ContainerSnapshotRecord | null {
    for (const c of this.#containers.values()) {
      if (!this.#dimensionCompatible(c.dimension, targetDim)) continue;
      if (
        (c.pos.x === intPos.x && c.pos.y === intPos.y && c.pos.z === intPos.z) ||
        (c.partnerPos !== undefined &&
          c.partnerPos !== null &&
          c.partnerPos.x === intPos.x &&
          c.partnerPos.y === intPos.y &&
          c.partnerPos.z === intPos.z)
      ) {
        return c;
      }
    }
    return null;
  }

  /** 将近期观测到他人开关过的箱子标为陈旧（等待下次实查刷新，不误报少物）。 */
  async markContainerStale(
    pos: BodyPosition,
    observedAtMs = this.#now(),
    dimension?: string | null,
  ): Promise<boolean> {
    if (!isFiniteBodyPosition(pos)) return false;
    const opFp10 = this.#fp10;
    const opEpoch = this.#fingerprintEpoch;
    await this.#ensureDetailHydrated(opFp10, opEpoch);
    if (this.#fp10 !== opFp10 || this.#fingerprintEpoch !== opEpoch) {
      return false;
    }
    const intPos = toBlockPos(pos);
    const targetDim = dimension !== undefined ? sanitizeOptionalDimension(dimension) : this.#dimension;
    const directKey = makeContainerKey(opFp10, intPos, targetDim);
    const target = this.#containers.get(directKey) ?? this.#findContainerPartnerKey(intPos, targetDim);
    if (target === null) return false;
    const staleAt = Math.max(0, Math.floor(observedAtMs));
    const updated: ContainerSnapshotRecord = {
      ...target,
      stale: true,
      staleAtMs: staleAt,
    };
    this.#containers.set(target.key, updated);
    if (this.#bridge !== null) {
      const serialized = serializeContainerSnapshotPayload({
        pos: updated.pos,
        containerType: updated.containerType,
        items: updated.items,
        observedAtMs: updated.observedAtMs,
        dimension: updated.dimension,
        fp10: opFp10,
        stale: true,
        partnerPos: updated.partnerPos ?? null,
      });
      await this.#bridge
        .upsert({
          key: updated.key,
          value: serialized.json,
          pinned: false,
          tags: ['container', updated.containerType, opFp10],
        })
        .catch(() => undefined);
    }
    if (this.#fp10 !== opFp10 || this.#fingerprintEpoch !== opEpoch) {
      return false;
    }
    await this.#persistDetailForCurrentWorld(opFp10, opEpoch).catch(() => undefined);
    return true;
  }

  /** 按坐标精确读取当前世界与维度下该容器的最近一次诚实快照（支持双连箱任一坐标，不存在返回 `null`）。 */
  async getContainerSnapshot(
    pos: BodyPosition,
    dimension?: string | null,
  ): Promise<ContainerSnapshotRecord | null> {
    if (!isFiniteBodyPosition(pos)) return null;
    const opFp10 = this.#fp10;
    const opEpoch = this.#fingerprintEpoch;
    const intPos = toBlockPos(pos);
    const targetDim = dimension !== undefined ? sanitizeOptionalDimension(dimension) : this.#dimension;

    await this.#ensureDetailHydrated(opFp10, opEpoch);
    if (this.#fp10 !== opFp10 || this.#fingerprintEpoch !== opEpoch) {
      return null;
    }

    const directKey = makeContainerKey(opFp10, intPos, targetDim);
    const matchedCached = this.#containers.get(directKey) ?? this.#findContainerPartnerKey(intPos, targetDim);
    const lookupKey = matchedCached?.key ?? directKey;

    if (this.#bridge !== null) {
      const entry = await this.#bridge.get(lookupKey);
      if (this.#fp10 !== opFp10 || this.#fingerprintEpoch !== opEpoch) {
        return null;
      }
      if (entry === null) {
        if (
          this.#detailFilePath !== null &&
          matchedCached !== null &&
          this.#dimensionCompatible(matchedCached.dimension, targetDim)
        ) {
          return matchedCached;
        }
        this.#containers.delete(lookupKey);
        return null;
      }
      const parsed = parseContainerSnapshotEntry(entry, opFp10);
      if (parsed === null) return null;
      const hydrated = this.#containers.get(lookupKey);
      const merged = mergeContainerBridgeWithHydrated(parsed, hydrated);
      if (!this.#dimensionCompatible(merged.dimension, targetDim)) return null;
      this.#containers.set(lookupKey, merged);
      return merged;
    }
    const cached = this.#containers.get(lookupKey) ?? this.#findContainerPartnerKey(intPos, targetDim);
    if (cached !== null && !this.#dimensionCompatible(cached.dimension, targetDim)) {
      return null;
    }
    return cached;
  }

  /** 列出当前世界与维度下已记录的诚实箱子快照（按 `observedAtMs` 倒序）。 */
  async listContainerSnapshots(limit?: number): Promise<readonly ContainerSnapshotRecord[]> {
    const effectiveLimit =
      typeof limit === 'number' && Number.isFinite(limit) && limit >= 1
        ? Math.min(MAX_CONTAINER_LIST_LIMIT, Math.trunc(limit))
        : DEFAULT_CONTAINER_LIST_LIMIT;
    const opFp10 = this.#fp10;
    const opEpoch = this.#fingerprintEpoch;

    if (this.#bridge !== null) {
      const entries = await this.#bridge.query({
        prefix: `containers/${opFp10}/`,
        limit: Math.min(MAX_CONTAINER_LIST_LIMIT, effectiveLimit * 3),
      });
      if (this.#fp10 !== opFp10 || this.#fingerprintEpoch !== opEpoch) {
        return [];
      }
      const bridgeKeys = new Set<string>();
      for (const entry of entries) {
        const parsed = parseContainerSnapshotEntry(entry, opFp10);
        if (parsed !== null) {
          bridgeKeys.add(parsed.key);
          const existing = this.#containers.get(parsed.key);
          this.#containers.set(parsed.key, mergeContainerBridgeWithHydrated(parsed, existing));
        }
      }
      await this.#ensureDetailHydrated(opFp10, opEpoch);
      if (this.#fp10 !== opFp10 || this.#fingerprintEpoch !== opEpoch) {
        return [];
      }
      const records: ContainerSnapshotRecord[] = [];
      for (const c of this.#containers.values()) {
        if ((bridgeKeys.has(c.key) || this.#detailFilePath !== null) && this.#dimensionMatches(c.dimension)) {
          records.push(c);
        }
      }
      records.sort((a, b) => b.observedAtMs - a.observedAtMs || a.key.localeCompare(b.key));
      return records.slice(0, effectiveLimit);
    }

    await this.#ensureDetailHydrated(opFp10, opEpoch);
    if (this.#fp10 !== opFp10 || this.#fingerprintEpoch !== opEpoch) {
      return [];
    }
    return [...this.#containers.values()]
      .filter((r) => this.#dimensionMatches(r.dimension))
      .sort((a, b) => b.observedAtMs - a.observedAtMs || a.key.localeCompare(b.key))
      .slice(0, effectiveLimit);
  }

  /** 记录或更新熔炉/高炉/烟熏炉的最近一次实时槽位与燃烧态快照。 */
  async recordFurnaceSnapshot(
    input: RecordFurnaceSnapshotInput,
  ): Promise<FurnaceSnapshotRecord> {
    if (input === null || input === undefined || typeof input !== 'object' || !isFiniteBodyPosition(input.position)) {
      throw new Error('recordFurnaceSnapshot: position 必须是合法三维坐标');
    }
    const opFp10 = this.#fp10;
    const opEpoch = this.#fingerprintEpoch;
    await this.#ensureDetailHydrated(opFp10, opEpoch);
    if (this.#fp10 !== opFp10 || this.#fingerprintEpoch !== opEpoch) {
      throw new Error('world_fingerprint_changed');
    }
    const pos = toBlockPos(input.position);
    const dimension =
      input.dimension !== undefined
        ? sanitizeOptionalDimension(input.dimension)
        : this.#dimension;
    const key = makeFurnaceKey(opFp10, pos, dimension);
    const containerType =
      clampCodepoints(stripControlAndBidi(normalizeMcBlockName(input.containerType ?? 'furnace') || 'furnace'), 32) ||
      'furnace';
    const cleanSlot = (slot: FurnaceSlotSnapshot | null | undefined): FurnaceSlotSnapshot | null => {
      if (!slot || typeof slot.itemName !== 'string') return null;
      const itemName = clampCodepoints(stripControlAndBidi(normalizeMcBlockName(slot.itemName)), 48);
      const count = typeof slot.count === 'number' && Number.isFinite(slot.count) ? Math.floor(slot.count) : 0;
      return itemName !== '' && count > 0 ? { itemName, count } : null;
    };
    const inputSlot = cleanSlot(input.input);
    const fuelSlot = cleanSlot(input.fuel);
    const outputSlot = cleanSlot(input.output);
    const burning = input.burning === true;
    const fuelRemainingSeconds =
      typeof input.fuelRemainingSeconds === 'number' && Number.isFinite(input.fuelRemainingSeconds)
        ? Math.max(0, input.fuelRemainingSeconds)
        : null;
    const progressRatio =
      typeof input.progressRatio === 'number' && Number.isFinite(input.progressRatio)
        ? Math.max(0, Math.min(1, input.progressRatio))
        : null;
    const observedAtMs =
      typeof input.observedAtMs === 'number' && Number.isFinite(input.observedAtMs)
        ? Math.max(0, Math.floor(input.observedAtMs))
        : Math.max(0, Math.floor(this.#now()));

    if (this.#bridge !== null) {
      const value = serializeFurnaceSnapshotPayload({
        pos,
        containerType,
        input: inputSlot,
        fuel: fuelSlot,
        output: outputSlot,
        burning,
        fuelRemainingSeconds,
        progressRatio,
        observedAtMs,
        dimension,
        fp10: opFp10,
      });
      await this.#bridge
        .upsert({
          key,
          value,
          pinned: false,
          tags: ['furnace', containerType, opFp10],
        })
        .catch(() => undefined);
    }

    const record: FurnaceSnapshotRecord = {
      key,
      pos,
      containerType,
      input: inputSlot,
      fuel: fuelSlot,
      output: outputSlot,
      burning,
      fuelRemainingSeconds,
      progressRatio,
      observedAtMs,
      dimension,
      fp10: opFp10,
    };
    if (this.#fp10 === opFp10 && this.#fingerprintEpoch === opEpoch) {
      this.#furnaces.set(key, record);
      if (this.#furnaces.size > MAX_CACHED_CONTAINERS) {
        const oldestKey = this.#furnaces.keys().next().value;
        if (oldestKey !== undefined) this.#furnaces.delete(oldestKey);
      }
      await this.#persistDetailForCurrentWorld(opFp10, opEpoch).catch(() => undefined);
    }
    return record;
  }

  /** 列出当前世界与维度下的熔炉状态快照（按 `observedAtMs` 倒序）。 */
  async listFurnaceSnapshots(limit?: number): Promise<readonly FurnaceSnapshotRecord[]> {
    const effectiveLimit =
      typeof limit === 'number' && Number.isFinite(limit) && limit >= 1
        ? Math.min(MAX_CONTAINER_LIST_LIMIT, Math.trunc(limit))
        : DEFAULT_CONTAINER_LIST_LIMIT;
    const opFp10 = this.#fp10;
    const opEpoch = this.#fingerprintEpoch;

    if (this.#bridge !== null) {
      const entries = await this.#bridge.query({
        prefix: `furnaces/${opFp10}/`,
        limit: Math.min(MAX_CONTAINER_LIST_LIMIT, effectiveLimit * 3),
      });
      if (this.#fp10 !== opFp10 || this.#fingerprintEpoch !== opEpoch) {
        return [];
      }
      for (const entry of entries) {
        const parsed = parseFurnaceSnapshotEntry(entry, opFp10);
        if (parsed !== null) {
          const existing = this.#furnaces.get(parsed.key);
          if (existing === undefined || parsed.observedAtMs >= existing.observedAtMs) {
            this.#furnaces.set(parsed.key, parsed);
          }
        }
      }
    }

    await this.#ensureDetailHydrated(opFp10, opEpoch);
    if (this.#fp10 !== opFp10 || this.#fingerprintEpoch !== opEpoch) {
      return [];
    }
    return [...this.#furnaces.values()]
      .filter((r) => this.#dimensionMatches(r.dimension))
      .sort((a, b) => b.observedAtMs - a.observedAtMs || a.key.localeCompare(b.key))
      .slice(0, effectiveLimit);
  }

  /** 同步读取当前世界与维度下的内存熔炉快照。 */
  listCachedFurnaceSnapshotsSync(): readonly FurnaceSnapshotRecord[] {
    return [...this.#furnaces.values()]
      .filter((r) => this.#dimensionMatches(r.dimension))
      .sort((a, b) => b.observedAtMs - a.observedAtMs || a.key.localeCompare(b.key));
  }

  /** 当确认熔炉已被拆除时移除其缓存与笔记条目。 */
  async removeFurnaceSnapshot(pos: BodyPosition, dimension?: string | null): Promise<boolean> {
    if (!isFiniteBodyPosition(pos)) return false;
    const opFp10 = this.#fp10;
    const opEpoch = this.#fingerprintEpoch;
    await this.#ensureDetailHydrated(opFp10, opEpoch);
    if (this.#fp10 !== opFp10 || this.#fingerprintEpoch !== opEpoch) {
      return false;
    }
    const intPos = toBlockPos(pos);
    const targetDim = dimension !== undefined ? sanitizeOptionalDimension(dimension) : this.#dimension;
    const key = makeFurnaceKey(opFp10, intPos, targetDim);
    const existed = this.#furnaces.delete(key);
    let bridgeRemoved = false;
    if (this.#bridge !== null) {
      bridgeRemoved = await this.#bridge.remove(key).catch(() => false);
    }
    if (this.#fp10 !== opFp10 || this.#fingerprintEpoch !== opEpoch) {
      return existed || bridgeRemoved;
    }
    await this.#persistDetailForCurrentWorld(opFp10, opEpoch, { removedFurnaceKey: key }).catch(() => undefined);
    return existed || bridgeRemoved;
  }

  /** 同步列出当前世界与维度下内存缓存的基地工坊（零异步抖动，供 `mc-world-view` 读取）。 */
  listCachedBasesSync(): readonly BaseWorkshopRecord[] {
    return [...this.#bases.values()]
      .filter((b) => this.#dimensionMatches(b.dimension))
      .sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return b.updatedAtMs - a.updatedAtMs || a.key.localeCompare(b.key);
      });
  }

  /**
   * 静默记录分世界模糊地貌构成印象（`regions/<fp10>/<dim>_<rx>_<rz>`）。
   * 单条 `<= 240` 码点，`pinned: false`，用于让大模型形成对当前世界拓扑的模糊认知。
   */
  async recordRegionMemory(input: RecordRegionMemoryInput): Promise<RegionMemoryRecord> {
    if (
      input === null ||
      input === undefined ||
      typeof input !== 'object' ||
      !Number.isInteger(input.rx) ||
      !Number.isInteger(input.rz)
    ) {
      throw new Error('recordRegionMemory: rx/rz 必须是整数网格坐标');
    }
    const opFp10 = this.#fp10;
    const opEpoch = this.#fingerprintEpoch;
    const dimension =
      input.dimension !== undefined
        ? sanitizeOptionalDimension(input.dimension)
        : this.#dimension;
    const key = makeRegionKey(opFp10, dimension, input.rx, input.rz);
    const features = normalizeRegionFeatures(input.features);
    const samplePoint = isFiniteBodyPosition(input.samplePoint)
      ? toBlockPos(input.samplePoint)
      : null;
    const observedAtMs =
      typeof input.observedAtMs === 'number' && Number.isFinite(input.observedAtMs)
        ? Math.max(0, Math.floor(input.observedAtMs))
        : Math.max(0, Math.floor(this.#now()));

    const serialized = serializeRegionMemoryPayload({
      rx: input.rx,
      rz: input.rz,
      dominantTerrain: input.dominantTerrain,
      biome: input.biome ?? null,
      features,
      samplePoint,
      summary: input.summary,
      observedAtMs,
      dimension,
      fp10: opFp10,
    });

    if (this.#bridge !== null) {
      await this.#bridge.upsert({
        key,
        value: serialized.json,
        pinned: false,
        tags: ['region', 'world_memory', opFp10],
      });
    }

    const record: RegionMemoryRecord = {
      key,
      rx: input.rx,
      rz: input.rz,
      center: {
        x: input.rx * REGION_GRID_SIZE + REGION_GRID_SIZE / 2,
        z: input.rz * REGION_GRID_SIZE + REGION_GRID_SIZE / 2,
      },
      dominantTerrain: serialized.dominantTerrain,
      biome: serialized.biome,
      features: serialized.features,
      samplePoint,
      summary: serialized.summary,
      observedAtMs,
      dimension,
      fp10: opFp10,
    };

    if (this.#fp10 === opFp10 && this.#fingerprintEpoch === opEpoch) {
      if (this.#regions.has(key)) {
        this.#regions.delete(key);
      }
      this.#regions.set(key, record);
      while (this.#regions.size > MAX_CACHED_REGIONS) {
        const oldestKey = this.#regions.keys().next().value;
        if (oldestKey === undefined) break;
        this.#regions.delete(oldestKey);
      }
    }

    return record;
  }

  /** 列出当前世界与维度下已沉淀的模糊地貌区域记忆（按 `observedAtMs` 倒序）。 */
  async listRegionMemories(limit?: number): Promise<readonly RegionMemoryRecord[]> {
    const effectiveLimit =
      typeof limit === 'number' && Number.isFinite(limit) && limit >= 1
        ? Math.min(MAX_CACHED_REGIONS, Math.trunc(limit))
        : DEFAULT_REGION_LIST_LIMIT;
    const opFp10 = this.#fp10;
    const opEpoch = this.#fingerprintEpoch;

    if (this.#bridge !== null) {
      const entries = await this.#bridge.query({
        prefix: `regions/${opFp10}/`,
        limit: Math.min(MAX_CACHED_REGIONS * 3, effectiveLimit * 3),
      });
      if (this.#fp10 !== opFp10 || this.#fingerprintEpoch !== opEpoch) {
        return [];
      }
      const records: RegionMemoryRecord[] = [];
      for (const entry of entries) {
        const parsed = parseRegionMemoryEntry(entry, opFp10);
        if (parsed !== null) {
          this.#regions.set(parsed.key, parsed);
          if (this.#dimensionMatches(parsed.dimension)) {
            records.push(parsed);
          }
        }
      }
      records.sort((a, b) => b.observedAtMs - a.observedAtMs || a.key.localeCompare(b.key));
      return records.slice(0, effectiveLimit);
    }

    return this.listCachedRegionsSync(effectiveLimit);
  }

  /** 同步读取当前世界与维度下内存缓存的模糊地貌区域记忆（零异步抖动，供 `mc-world-view` 读取）。 */
  listCachedRegionsSync(limit = DEFAULT_REGION_LIST_LIMIT): readonly RegionMemoryRecord[] {
    const effectiveLimit = Math.max(1, Math.min(MAX_CACHED_REGIONS, Math.trunc(limit)));
    return [...this.#regions.values()]
      .filter((r) => this.#dimensionMatches(r.dimension))
      .sort((a, b) => b.observedAtMs - a.observedAtMs || a.key.localeCompare(b.key))
      .slice(0, effectiveLimit);
  }

  /** 当确认容器已被拆除或消失时移除其缓存条目（含双连箱）。 */
  async removeContainerSnapshot(pos: BodyPosition, dimension?: string | null): Promise<boolean> {
    if (!isFiniteBodyPosition(pos)) return false;
    const opFp10 = this.#fp10;
    const opEpoch = this.#fingerprintEpoch;
    await this.#ensureDetailHydrated(opFp10, opEpoch);
    if (this.#fp10 !== opFp10 || this.#fingerprintEpoch !== opEpoch) {
      return false;
    }
    const intPos = toBlockPos(pos);
    const targetDim = dimension !== undefined ? sanitizeOptionalDimension(dimension) : this.#dimension;
    const matched = this.#findContainerPartnerKey(intPos, targetDim);
    const key = matched?.key ?? makeContainerKey(opFp10, intPos, targetDim);
    const existed = this.#containers.delete(key);
    let bridgeRemoved = false;
    if (this.#bridge !== null) {
      bridgeRemoved = await this.#bridge.remove(key).catch(() => false);
    }
    if (this.#fp10 !== opFp10 || this.#fingerprintEpoch !== opEpoch) {
      return existed || bridgeRemoved;
    }
    await this.#persistDetailForCurrentWorld(opFp10, opEpoch, { removedContainerKey: key }).catch(() => undefined);
    return existed || bridgeRemoved;
  }

  /**
   * 登记或升级一处当前世界有效庇护所 / 正式新家（`shelters/<fp10>/...`，默认置顶 `pinned: true`）。
   * - 同维度 8 格内已有记录时就地合并更新（不会把 `home` 降级回 `temp_shelter`）；
   * - 升级为正式新家 `kind: 'home'` 时，自动取消同维度旧临时庇护所置顶；
   * - 同维度置顶临时庇护所最多保留最近 2 条，更旧的自动取消置顶，避免列表膨胀。
   */
  async recordShelter(input: RecordShelterInput): Promise<ShelterRecord> {
    if (!input || !isFiniteBodyPosition(input.pos)) {
      throw new Error('recordShelter: pos 必须是合法三维坐标');
    }
    const opFp10 = this.#fp10;
    const opEpoch = this.#fingerprintEpoch;
    const explicitDimension = input.dimension !== undefined;
    const opDimension = explicitDimension ? sanitizeOptionalDimension(input.dimension) : this.#dimension;
    this.#sheltersInFlight += 1;
    const run = this.#shelterWriteChain
      .then(() => this.#recordShelterInternal(input, opFp10, opEpoch, opDimension, explicitDimension))
      .finally(() => {
        this.#sheltersInFlight = Math.max(0, this.#sheltersInFlight - 1);
      });
    this.#shelterWriteChain = run.then(
      () => undefined,
      () => undefined,
    );
    return await run;
  }

  async #recordShelterInternal(
    input: RecordShelterInput,
    opFp10: string,
    opEpoch: number,
    targetDimension: string | null,
    explicitDimension: boolean,
  ): Promise<ShelterRecord> {
    if (
      this.#fp10 !== opFp10 ||
      this.#fingerprintEpoch !== opEpoch ||
      (!explicitDimension && this.#dimension !== targetDimension)
    ) {
      throw new Error('world_fingerprint_changed');
    }

    if (this.#bridge !== null && this.#sheltersHydratedFp10 !== opFp10) {
      const entries = await this.#bridge.query({ prefix: `shelters/${opFp10}/`, limit: 32 });
      if (this.#fp10 !== opFp10 || this.#fingerprintEpoch !== opEpoch) {
        throw new Error('world_fingerprint_changed');
      }
      this.#shelters.clear();
      for (const entry of entries) {
        const parsed = parseShelterEntry(entry, opFp10);
        if (parsed !== null) {
          this.#shelters.set(parsed.key, parsed);
        }
      }
      this.#sheltersHydratedFp10 = opFp10;
    }

    const intPos = toBlockPos(input.pos);
    const sameDim = [...this.#shelters.values()].filter((s) =>
      this.#dimensionCompatible(s.dimension, targetDimension),
    );
    const nearby = sameDim.find((s) => distanceBetween(s.pos, intPos) <= SHELTER_MERGE_RADIUS_BLOCKS);

    const requestedKind: ShelterKind = input.kind === 'home' ? 'home' : 'temp_shelter';
    const resolvedKind: ShelterKind =
      nearby !== undefined && nearby.kind === 'home' ? 'home' : requestedKind;
    const hasDoor = input.replaceFacilities ? Boolean(input.hasDoor) : Boolean(input.hasDoor || nearby?.hasDoor);
    const hasTorch = input.replaceFacilities ? Boolean(input.hasTorch) : Boolean(input.hasTorch || nearby?.hasTorch);
    const hasTable = input.replaceFacilities ? Boolean(input.hasTable) : Boolean(input.hasTable || nearby?.hasTable);
    const hasFurnace = input.replaceFacilities ? Boolean(input.hasFurnace) : Boolean(input.hasFurnace || nearby?.hasFurnace);
    const hasChest = input.replaceFacilities ? Boolean(input.hasChest) : Boolean(input.hasChest || nearby?.hasChest);
    const hasBed = input.replaceFacilities ? Boolean(input.hasBed) : Boolean(input.hasBed || nearby?.hasBed);
    const pinned = input.pinned !== undefined ? input.pinned : true;
    const observedAtMs =
      typeof input.observedAtMs === 'number' && Number.isFinite(input.observedAtMs)
        ? Math.max(0, Math.floor(input.observedAtMs))
        : Math.max(0, Math.floor(this.#now()));

    let key = makeShelterKey(opFp10, resolvedKind, intPos, targetDimension);
    if (nearby !== undefined && nearby.key !== key) {
      this.#shelters.delete(nearby.key);
      if (this.#bridge !== null) {
        await this.#bridge.remove(nearby.key).catch(() => false);
      }
    } else if (nearby !== undefined) {
      key = nearby.key;
    }

    const formatted = formatShelterValue({
      kind: resolvedKind,
      pos: intPos,
      hasDoor,
      hasTorch,
      hasTable,
      hasFurnace,
      hasChest,
      hasBed,
      dimension: targetDimension,
    });
    const tags = ['shelter', resolvedKind, opFp10];

    let finalUpdatedAtMs = observedAtMs;
    if (this.#bridge !== null) {
      const up = await this.#bridge.upsert({
        key,
        value: formatted.value,
        pinned,
        tags,
      });
      finalUpdatedAtMs = up.updatedAtMs;
    }

    const record: ShelterRecord = {
      key,
      kind: resolvedKind,
      pos: intPos,
      hasDoor,
      hasTorch,
      hasTable,
      hasFurnace,
      hasChest,
      hasBed,
      summary: formatted.summary,
      dimension: targetDimension,
      fp10: opFp10,
      pinned,
      observedAtMs: finalUpdatedAtMs,
    };
    if (this.#fp10 === opFp10 && this.#fingerprintEpoch === opEpoch) {
      this.#shelters.set(record.key, record);
    }

    const tempOthers = [...this.#shelters.values()]
      .filter(
        (s) =>
          s.key !== record.key &&
          s.kind === 'temp_shelter' &&
          s.pinned &&
          this.#dimensionCompatible(s.dimension, targetDimension),
      )
      .sort((a, b) => b.observedAtMs - a.observedAtMs);

    const toUnpin: ShelterRecord[] =
      resolvedKind === 'home'
        ? tempOthers
        : pinned && resolvedKind === 'temp_shelter'
          ? tempOthers.slice(Math.max(0, MAX_TEMP_SHELTERS_PER_DIM - 1))
          : [];

    for (const stale of toUnpin) {
      const refreshed = formatShelterValue(stale);
      const updatedStale: ShelterRecord = { ...stale, pinned: false };
      this.#shelters.set(stale.key, updatedStale);
      if (this.#bridge !== null) {
        await this.#bridge
          .upsert({
            key: stale.key,
            value: refreshed.value,
            pinned: false,
            tags: ['shelter', stale.kind, stale.fp10],
          })
          .catch(() => null);
      }
    }

    return record;
  }

  /** 列出当前世界与维度下已登记的庇护所/新家记录。 */
  async listShelters(): Promise<readonly ShelterRecord[]> {
    while (this.#sheltersInFlight > 0) {
      await this.#shelterWriteChain;
    }
    const opFp10 = this.#fp10;
    const opEpoch = this.#fingerprintEpoch;
    if (this.#bridge !== null) {
      const entries = await this.#bridge.query({ prefix: `shelters/${opFp10}/`, limit: 32 });
      if (this.#fp10 !== opFp10 || this.#fingerprintEpoch !== opEpoch) {
        return [];
      }
      this.#shelters.clear();
      for (const entry of entries) {
        const parsed = parseShelterEntry(entry, opFp10);
        if (parsed !== null) {
          this.#shelters.set(parsed.key, parsed);
        }
      }
      this.#sheltersHydratedFp10 = opFp10;
    }
    return this.listCachedSheltersSync();
  }

  /** 同步读取当前世界与维度下内存缓存的庇护所/新家记录。 */
  listCachedSheltersSync(): readonly ShelterRecord[] {
    return [...this.#shelters.values()]
      .filter((s) => this.#dimensionMatches(s.dimension))
      .sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === 'home' ? -1 : 1;
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return b.observedAtMs - a.observedAtMs || a.key.localeCompare(b.key);
      });
  }

  /** 同步读取当前世界与维度下内存缓存的箱子快照列表（用于节流实景校验前置判断）。 */
  listCachedContainerSnapshotsSync(): readonly ContainerSnapshotRecord[] {
    return [...this.#containers.values()].filter((c) => this.#dimensionMatches(c.dimension));
  }

  /** 移除一条已登记庇护所/新家记录（不存在时幂等返回 false）。 */
  async removeShelter(key: string): Promise<boolean> {
    const cleanKey = typeof key === 'string' ? key.trim() : '';
    if (cleanKey === '') return false;
    const existed = this.#shelters.delete(cleanKey);
    if (this.#bridge !== null) {
      return await this.#bridge.remove(cleanKey);
    }
    return existed;
  }

  /**
   * 实景核验附近（24 格内）已加载区块中的已登记庇护所：
   * 若已被拆毁/开放（封闭检测与基础遮蔽均为严格 `false`），自动遗忘删除该笔记防错记忆；
   * 否则全量复扫 6 项设施并覆盖更新（同步感知新增与拆除的门/灯/台/炉/箱/床）。
   */
  async verifyNearbyShelters(
    bot: WalkSightBotLike | null | undefined,
    selfPos: BodyPosition,
    dimension?: string | null,
  ): Promise<readonly ShelterRecord[]> {
    if (!bot || typeof bot.blockAt !== 'function' || !isFiniteBodyPosition(selfPos)) {
      return [];
    }
    const targetDim = dimension !== undefined ? sanitizeOptionalDimension(dimension) : this.#dimension;
    const candidates = [...this.#shelters.values()].filter(
      (s) =>
        this.#dimensionMatchesForVerification(s.dimension, targetDim) &&
        distanceBetween(s.pos, selfPos) <= SHELTER_VERIFY_RADIUS_BLOCKS,
    );
    const removed: ShelterRecord[] = [];
    for (const s of candidates) {
      const centerBlk = bot.blockAt(toVec3(bot as McBotLike, s.pos));
      if (centerBlk === null || centerBlk === undefined) {
        continue;
      }
      const enclosed = isPositionEnclosedShelter(bot, s.pos);
      const sheltered = isPositionSheltered(bot, s.pos);
      if (enclosed === false && sheltered === false) {
        await this.removeShelter(s.key);
        removed.push(s);
      } else {
        const detailed = scanShelterFacilitiesDetailed(bot as McBotLike, s.pos);
        const scanned = detailed.flags;
        const facilityChanged = detailed.hasUnloaded
          ? (scanned.hasDoor && !s.hasDoor) ||
            (scanned.hasTorch && !s.hasTorch) ||
            (scanned.hasTable && !s.hasTable) ||
            (scanned.hasFurnace && !s.hasFurnace) ||
            (scanned.hasChest && !s.hasChest) ||
            (scanned.hasBed && !s.hasBed)
          : scanned.hasDoor !== s.hasDoor ||
            scanned.hasTorch !== s.hasTorch ||
            scanned.hasTable !== s.hasTable ||
            scanned.hasFurnace !== s.hasFurnace ||
            scanned.hasChest !== s.hasChest ||
            scanned.hasBed !== s.hasBed;
        if (facilityChanged) {
          await this.recordShelter({
            pos: s.pos,
            kind: s.kind,
            ...scanned,
            replaceFacilities: !detailed.hasUnloaded,
            pinned: s.pinned,
            dimension: s.dimension,
          }).catch(() => undefined);
        }
      }
    }
    return removed;
  }

  /**
   * 实景核验附近（24 格内）已加载区块中的基地工坊锚点：
   * 若登记的实用设施方块已被拆除，从基地工坊列表剔除；若所有设施均被拆光则删除整条基地记录。
   */
  async verifyNearbyBaseWorkshops(
    bot: McBotLike | null | undefined,
    selfPos: BodyPosition,
    dimension?: string | null,
  ): Promise<readonly BaseWorkshopRecord[]> {
    if (!bot || typeof bot.blockAt !== 'function' || !isFiniteBodyPosition(selfPos)) {
      return [];
    }
    const opFp10 = this.#fp10;
    const opEpoch = this.#fingerprintEpoch;
    const explicitDim = dimension !== undefined;
    const targetDim = explicitDim ? sanitizeOptionalDimension(dimension) : this.#dimension;
    this.#workshopWritesInFlight += 1;
    const run = this.#workshopWriteChain
      .catch(() => undefined)
      .then(async (): Promise<readonly BaseWorkshopRecord[]> => {
        if (this.#fp10 !== opFp10 || this.#fingerprintEpoch !== opEpoch) {
          return [];
        }
        const candidates = [...this.#bases.values()].filter((b) =>
          this.#dimensionMatchesForVerification(b.dimension, targetDim),
        );
        const updatedOrRemoved: BaseWorkshopRecord[] = [];
        for (const b of candidates) {
          if (this.#fp10 !== opFp10 || this.#fingerprintEpoch !== opEpoch) break;
          let removedAny = false;
          const surviving: BaseUtilityRef[] = [];
          for (const u of b.utilities) {
            if (distanceBetween(u.position, selfPos) <= SHELTER_VERIFY_RADIUS_BLOCKS) {
              const blk = bot.blockAt(toVec3(bot, u.position));
              if (blk !== null && blk !== undefined && !isBaseUtilityStillPresent(blk.name, u.kind)) {
                removedAny = true;
                continue;
              }
            }
            surviving.push(u);
          }
          if (!removedAny) continue;

          if (surviving.length === 0) {
            this.#bases.delete(b.key);
            this.#workshopWriteSeq += 1;
            if (this.#bridge !== null) {
              await this.#bridge.remove(b.key).catch(() => false);
            }
            updatedOrRemoved.push(b);
          } else {
            const bDim = b.dimension ?? null;
            const serialized = serializeBaseWorkshopPayload({
              baseName: b.baseName,
              center: b.center,
              utilities: surviving,
              dimension: bDim,
              fp10: opFp10,
            });
            let updatedAtMs = Math.max(0, Math.floor(this.#now()));
            if (this.#bridge !== null) {
              const entry = await this.#bridge
                .upsert({
                  key: b.key,
                  value: serialized.json,
                  pinned: b.pinned,
                  tags: ['base', 'workshop', opFp10],
                })
                .catch(() => null);
              if (entry !== null) updatedAtMs = entry.updatedAtMs;
            }
            const nextRec: BaseWorkshopRecord = {
              ...b,
              utilities: serialized.storedUtilities,
              updatedAtMs,
            };
            if (this.#fp10 === opFp10 && this.#fingerprintEpoch === opEpoch) {
              this.#bases.set(nextRec.key, nextRec);
              this.#workshopWriteSeq += 1;
            }
            updatedOrRemoved.push(nextRec);
          }
        }
        return updatedOrRemoved;
      })
      .finally(() => {
        this.#workshopWritesInFlight = Math.max(0, this.#workshopWritesInFlight - 1);
      });
    this.#workshopWriteChain = run.then(
      () => undefined,
      () => undefined,
    );
    return await run;
  }

  /**
   * 实景核验附近（16 格内）已加载区块中的容器与熔炉快照：
   * 若原坐标已不再是箱子/木桶/潜影盒/熔炉，自动移除过期快照。
   */
  async verifyNearbyContainers(
    bot: McBotLike | null | undefined,
    selfPos: BodyPosition,
    dimension?: string | null,
  ): Promise<readonly ContainerSnapshotRecord[]> {
    if (!bot || typeof bot.blockAt !== 'function' || !isFiniteBodyPosition(selfPos)) {
      return [];
    }
    const targetDim = dimension !== undefined ? sanitizeOptionalDimension(dimension) : this.#dimension;
    const candidates = [...this.#containers.values()].filter(
      (c) =>
        this.#dimensionMatchesForVerification(c.dimension, targetDim) &&
        distanceBetween(c.pos, selfPos) <= CONTAINER_VERIFY_RADIUS_BLOCKS,
    );
    const removed: ContainerSnapshotRecord[] = [];
    for (const c of candidates) {
      const blk = bot.blockAt(toVec3(bot, c.pos));
      if (blk === null || blk === undefined) {
        continue;
      }
      if (!isContainerBlockStillPresent(blk.name, c.containerType)) {
        await this.removeContainerSnapshot(c.pos, c.dimension);
        removed.push(c);
      }
    }

    const furnaceCandidates = [...this.#furnaces.values()].filter(
      (f) =>
        this.#dimensionMatchesForVerification(f.dimension, targetDim) &&
        distanceBetween(f.pos, selfPos) <= CONTAINER_VERIFY_RADIUS_BLOCKS,
    );
    for (const f of furnaceCandidates) {
      const blk = bot.blockAt(toVec3(bot, f.pos));
      if (blk === null || blk === undefined) {
        continue;
      }
      if (!isContainerBlockStillPresent(blk.name, f.containerType)) {
        await this.removeFurnaceSnapshot(f.pos, f.dimension);
      }
    }
    return removed;
  }

  /**
   * 登记或合并一条地下矿道/垂直通道记录（`passages/<fp10>/...`，并同步写入共享矿道文件供同世界伙伴复用）。
   * 自动将较高一端规范化为 `entryPos`，较低一端为 `exitPos`；高度差不足 4 格时忽略。
   */
  async recordMinePassage(input: RecordMinePassageInput): Promise<MinePassageRecord | null> {
    if (!input || !isFiniteBodyPosition(input.entryPos) || !isFiniteBodyPosition(input.exitPos)) {
      throw new Error('recordMinePassage: entryPos 与 exitPos 必须是合法三维坐标');
    }
    const rawA = toBlockPos(input.entryPos);
    const rawB = toBlockPos(input.exitPos);
    if (Math.abs(rawA.y - rawB.y) < 4) {
      return null;
    }
    const opFp10 = this.#fp10;
    const opEpoch = this.#fingerprintEpoch;
    const explicitDimension = input.dimension !== undefined;
    const opDimension = explicitDimension ? sanitizeOptionalDimension(input.dimension) : this.#dimension;
    this.#passagesInFlight += 1;
    const run = this.#passageWriteChain
      .then(() => this.#recordMinePassageInternal(input, opFp10, opEpoch, opDimension, explicitDimension))
      .finally(() => {
        this.#passagesInFlight = Math.max(0, this.#passagesInFlight - 1);
      });
    this.#passageWriteChain = run.then(
      () => undefined,
      () => undefined,
    );
    return await run;
  }

  async #hydratePassagesFromBridgeAndDisk(opFp10: string, opEpoch: number, forceSharedDisk: boolean): Promise<void> {
    if (this.#bridge !== null && this.#passagesHydratedFp10 !== opFp10) {
      const entries = await this.#bridge.query({ prefix: `passages/${opFp10}/`, limit: 32 });
      if (this.#fp10 !== opFp10 || this.#fingerprintEpoch !== opEpoch) {
        return;
      }
      this.#passages.clear();
      for (const entry of entries) {
        const parsed = parseMinePassageNoteEntry(entry, opFp10);
        if (parsed !== null) {
          this.#passages.set(parsed.key, parsed);
        }
      }
      this.#passagesHydratedFp10 = opFp10;
    }
    if (this.#sharedPassagesFilePath !== null && (forceSharedDisk || this.#passagesHydratedFp10 !== opFp10)) {
      await this.#loadSharedPassagesFromDisk(opFp10, opEpoch);
      if (this.#fp10 === opFp10 && this.#fingerprintEpoch === opEpoch && this.#bridge === null) {
        this.#passagesHydratedFp10 = opFp10;
      }
    }
  }

  async #loadSharedPassagesFromDisk(opFp10: string, opEpoch: number): Promise<void> {
    if (this.#sharedPassagesFilePath === null) return;
    let rawText: string;
    try {
      rawText = await readFileWithWindowsRetry(this.#sharedPassagesFilePath);
    } catch (err) {
      const code =
        err !== null && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
      if (code === 'ENOENT') return;
      throw err;
    }
    if (this.#fp10 !== opFp10 || this.#fingerprintEpoch !== opEpoch) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const worlds = (parsed as Record<string, unknown>)['worlds'];
    if (worlds === null || typeof worlds !== 'object' || Array.isArray(worlds)) return;
    const worldEntry = (worlds as Record<string, unknown>)[opFp10];
    if (worldEntry === null || typeof worldEntry !== 'object' || Array.isArray(worldEntry)) return;
    const rawPassages = (worldEntry as Record<string, unknown>)['passages'];
    if (rawPassages === null || typeof rawPassages !== 'object' || Array.isArray(rawPassages)) return;

    for (const [k, rawRec] of Object.entries(rawPassages as Record<string, unknown>)) {
      const rec = parseMinePassageDiskRecord(rawRec, k, opFp10);
      if (rec === null) continue;
      const existing = this.#passages.get(rec.key);
      if (existing === undefined || rec.updatedAtMs > existing.updatedAtMs) {
        this.#passages.set(rec.key, rec);
      }
    }
  }

  async #persistSharedPassagesForCurrentWorld(
    expectedFp10: string,
    expectedEpoch: number,
    removedKeys: readonly string[],
  ): Promise<void> {
    if (
      this.#sharedPassagesFilePath === null ||
      this.#fp10 !== expectedFp10 ||
      this.#fingerprintEpoch !== expectedEpoch
    ) {
      return;
    }
    const filePath = this.#sharedPassagesFilePath;
    const opFp10 = expectedFp10;
    const seq = (this.#passageWriteSeq += 1);
    const localSnapshot: Record<string, MinePassageRecord> = {};
    for (const [k, rec] of this.#passages.entries()) {
      localSnapshot[k] = rec;
    }
    const removedSet = new Set(removedKeys);

    let existingWorlds: Record<string, unknown> = {};
    try {
      const raw = await readFileWithWindowsRetry(filePath);
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (
        parsed !== null &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        parsed['worlds'] !== null &&
        typeof parsed['worlds'] === 'object' &&
        !Array.isArray(parsed['worlds'])
      ) {
        existingWorlds = { ...(parsed['worlds'] as Record<string, unknown>) };
      }
    } catch (err) {
      const code =
        err !== null && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
      if (code !== 'ENOENT') {
        throw err;
      }
    }

    const mergedPassages: Record<string, MinePassageRecord> = {};
    const diskWorld = existingWorlds[opFp10];
    if (diskWorld !== null && typeof diskWorld === 'object' && !Array.isArray(diskWorld)) {
      const diskPassages = (diskWorld as Record<string, unknown>)['passages'];
      if (diskPassages !== null && typeof diskPassages === 'object' && !Array.isArray(diskPassages)) {
        for (const [k, rawRec] of Object.entries(diskPassages as Record<string, unknown>)) {
          if (removedSet.has(k)) continue;
          const rec = parseMinePassageDiskRecord(rawRec, k, opFp10);
          if (rec !== null) mergedPassages[rec.key] = rec;
        }
      }
    }
    for (const [k, rec] of Object.entries(localSnapshot)) {
      if (removedSet.has(k)) continue;
      const prev = mergedPassages[k];
      if (prev === undefined || rec.updatedAtMs >= prev.updatedAtMs) {
        mergedPassages[k] = rec;
      }
    }
    existingWorlds[opFp10] = { passages: mergedPassages };

    const payload = JSON.stringify({
      version: 1,
      worlds: existingWorlds,
    });
    await mkdir(dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.tmp-${process.pid}-${seq}`;
    await writeFile(tmpPath, payload, 'utf8');
    await renameWithWindowsRetry(tmpPath, filePath);
  }

  async #recordMinePassageInternal(
    input: RecordMinePassageInput,
    opFp10: string,
    opEpoch: number,
    targetDimension: string | null,
    explicitDimension: boolean,
  ): Promise<MinePassageRecord | null> {
    if (
      this.#fp10 !== opFp10 ||
      this.#fingerprintEpoch !== opEpoch ||
      (!explicitDimension && this.#dimension !== targetDimension)
    ) {
      throw new Error('world_fingerprint_changed');
    }

    await this.#hydratePassagesFromBridgeAndDisk(opFp10, opEpoch, true);
    if (this.#fp10 !== opFp10 || this.#fingerprintEpoch !== opEpoch) {
      throw new Error('world_fingerprint_changed');
    }

    const rawA = toBlockPos(input.entryPos);
    const rawB = toBlockPos(input.exitPos);
    const swapped = rawB.y > rawA.y;
    let entryPos = swapped ? rawB : rawA;
    let exitPos = swapped ? rawA : rawB;
    const rawWaypoints = Array.isArray(input.waypoints) ? input.waypoints.filter(isFiniteBodyPosition).map(toBlockPos) : [];
    const orientedInputWaypoints = swapped ? [...rawWaypoints].reverse() : rawWaypoints;

    let label = normalizePassageLabel(input.label);
    let isStairs = input.isStairs === true;
    let hasTorches = input.hasTorches === true;
    let waypoints = downsamplePassageWaypoints(orientedInputWaypoints, entryPos, exitPos);

    const sameDim = [...this.#passages.values()].filter((p) =>
      this.#dimensionCompatible(p.dimension, targetDimension),
    );
    const samePassage = sameDim.find(
      (p) =>
        distanceBetween(p.entryPos, entryPos) <= PASSAGE_MERGE_ENDPOINT_DIST &&
        distanceBetween(p.exitPos, exitPos) <= PASSAGE_MERGE_ENDPOINT_DIST,
    );
    const extendDown =
      samePassage === undefined
        ? sameDim.find(
            (p) =>
              distanceBetween(p.exitPos, entryPos) <= PASSAGE_EXTEND_LINK_DIST &&
              exitPos.y < p.exitPos.y,
          )
        : undefined;
    const extendUp =
      samePassage === undefined && extendDown === undefined
        ? sameDim.find(
            (p) =>
              distanceBetween(p.entryPos, exitPos) <= PASSAGE_EXTEND_LINK_DIST &&
              entryPos.y > p.entryPos.y,
          )
        : undefined;

    const mergedTarget = samePassage ?? extendDown ?? extendUp;
    const removedKeys: string[] = [];

    if (samePassage !== undefined) {
      const mergedEntry = entryPos.y > samePassage.entryPos.y ? entryPos : samePassage.entryPos;
      const mergedExit = exitPos.y < samePassage.exitPos.y ? exitPos : samePassage.exitPos;
      const combinedMid =
        waypoints.length >= samePassage.waypoints.length
          ? waypoints
          : samePassage.waypoints;
      entryPos = mergedEntry;
      exitPos = mergedExit;
      waypoints = downsamplePassageWaypoints(combinedMid, entryPos, exitPos);
      isStairs = isStairs || samePassage.isStairs;
      hasTorches = hasTorches || samePassage.hasTorches;
      if (samePassage.isStairs && !input.isStairs) {
        label = samePassage.label;
      } else if (hasTorches && label === '阶梯矿道') {
        label = '火把阶梯矿道';
      }
    } else if (extendDown !== undefined) {
      const chain = [...extendDown.waypoints, extendDown.exitPos, entryPos, ...waypoints];
      entryPos = extendDown.entryPos;
      waypoints = downsamplePassageWaypoints(chain, entryPos, exitPos);
      isStairs = isStairs || extendDown.isStairs;
      hasTorches = hasTorches || extendDown.hasTorches;
      if (extendDown.isStairs && !input.isStairs) {
        label = extendDown.label;
      } else if (hasTorches && label === '阶梯矿道') {
        label = '火把阶梯矿道';
      }
    } else if (extendUp !== undefined) {
      const chain = [...waypoints, exitPos, extendUp.entryPos, ...extendUp.waypoints];
      exitPos = extendUp.exitPos;
      waypoints = downsamplePassageWaypoints(chain, entryPos, exitPos);
      isStairs = isStairs || extendUp.isStairs;
      hasTorches = hasTorches || extendUp.hasTorches;
      if (extendUp.isStairs && !input.isStairs) {
        label = extendUp.label;
      } else if (hasTorches && label === '阶梯矿道') {
        label = '火把阶梯矿道';
      }
    }

    const observedAtMs =
      typeof input.observedAtMs === 'number' && Number.isFinite(input.observedAtMs)
        ? Math.max(0, Math.floor(input.observedAtMs))
        : Math.max(0, Math.floor(this.#now()));

    let key = makePassageKey(opFp10, entryPos, exitPos, targetDimension);
    if (mergedTarget !== undefined && mergedTarget.key !== key) {
      this.#passages.delete(mergedTarget.key);
      removedKeys.push(mergedTarget.key);
      if (this.#bridge !== null) {
        await this.#bridge.remove(mergedTarget.key).catch(() => false);
      }
    } else if (mergedTarget !== undefined) {
      key = mergedTarget.key;
    }

    const serializedValue = serializePassagePayload({
      label,
      entryPos,
      exitPos,
      waypoints,
      hasTorches,
      isStairs,
      dimension: targetDimension,
    });

    let finalUpdatedAtMs = observedAtMs;
    if (this.#bridge !== null) {
      const up = await this.#bridge.upsert({
        key,
        value: serializedValue,
        pinned: false,
        tags: ['passage', opFp10],
      });
      finalUpdatedAtMs = up.updatedAtMs;
    }

    const record: MinePassageRecord = {
      key,
      label,
      entryPos,
      exitPos,
      waypoints,
      hasTorches,
      isStairs,
      dimension: targetDimension,
      fp10: opFp10,
      updatedAtMs: finalUpdatedAtMs,
    };
    if (this.#fp10 === opFp10 && this.#fingerprintEpoch === opEpoch) {
      this.#passages.set(record.key, record);
    }

    const othersSameDim = [...this.#passages.values()]
      .filter((p) => p.key !== record.key && this.#dimensionCompatible(p.dimension, targetDimension))
      .sort(
        (a, b) =>
          b.updatedAtMs - a.updatedAtMs ||
          (b.entryPos.y - b.exitPos.y) - (a.entryPos.y - a.exitPos.y),
      );
    const evicted = othersSameDim.slice(Math.max(0, MAX_PASSAGES_PER_DIM - 1));
    for (const stale of evicted) {
      this.#passages.delete(stale.key);
      removedKeys.push(stale.key);
      if (this.#bridge !== null) {
        await this.#bridge.remove(stale.key).catch(() => false);
      }
    }

    await this.#persistSharedPassagesForCurrentWorld(opFp10, opEpoch, removedKeys);
    return record;
  }

  /** 列出当前世界与维度下的已知矿道/垂直通道记录（会同步读取共享矿道文件）。 */
  async listMinePassages(): Promise<readonly MinePassageRecord[]> {
    while (this.#passagesInFlight > 0) {
      await this.#passageWriteChain;
    }
    const opFp10 = this.#fp10;
    const opEpoch = this.#fingerprintEpoch;
    await this.#hydratePassagesFromBridgeAndDisk(opFp10, opEpoch, true);
    if (this.#fp10 !== opFp10 || this.#fingerprintEpoch !== opEpoch) {
      return [];
    }
    return this.listCachedMinePassagesSync();
  }

  /** 同步读取当前世界与维度下内存缓存的已知矿道/垂直通道记录。 */
  listCachedMinePassagesSync(): readonly MinePassageRecord[] {
    return [...this.#passages.values()]
      .filter((p) => this.#dimensionMatches(p.dimension))
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  }

  /**
   * 根据起点与跨层目标坐标，在已知矿道账本中规划最佳可复用通道（支持顺向/逆向与中段切入）。
   */
  findPassageRoute(
    fromPos: BodyPosition,
    toPos: BodyPosition,
    options?: {
      readonly minYDelta?: number;
      readonly maxEnterDist?: number;
      readonly maxExitHorizDist?: number;
    },
  ): PassageRoutePlan {
    if (!isFiniteBodyPosition(fromPos) || !isFiniteBodyPosition(toPos)) {
      return { found: false, reason: 'invalid_position' };
    }
    const minYDelta =
      typeof options?.minYDelta === 'number' && Number.isFinite(options.minYDelta)
        ? Math.max(4, options.minYDelta)
        : 12;
    const maxEnterDist =
      typeof options?.maxEnterDist === 'number' && Number.isFinite(options.maxEnterDist)
        ? Math.max(8, options.maxEnterDist)
        : 48;
    const maxExitHorizDist =
      typeof options?.maxExitHorizDist === 'number' && Number.isFinite(options.maxExitHorizDist)
        ? Math.max(12, options.maxExitHorizDist)
        : 96;

    const dy = toPos.y - fromPos.y;
    const absDy = Math.abs(dy);
    if (absDy < minYDelta) {
      return { found: false, reason: 'y_delta_too_small' };
    }

    const candidates = this.listCachedMinePassagesSync();
    if (candidates.length === 0) {
      return { found: false, reason: 'no_passages_recorded' };
    }

    const goingDown = dy < 0;
    const direction: 'down' | 'up' = goingDown ? 'down' : 'up';
    let bestPlan: (PassageRoutePlan & { readonly found: true }) | null = null;
    let bestScore = Number.POSITIVE_INFINITY;
    let sawAlreadyAtExit = false;

    for (const p of candidates) {
      const nodes: BlockPos[] = goingDown
        ? [p.entryPos, ...p.waypoints, p.exitPos]
        : [p.exitPos, ...[...p.waypoints].reverse(), p.entryPos];
      if (nodes.length < 2) continue;

      const exitNode = nodes[nodes.length - 1]!;
      const vertGapAfterExit = Math.abs(toPos.y - exitNode.y);
      if (goingDown) {
        if (exitNode.y >= fromPos.y - 4 || vertGapAfterExit > absDy - 6) continue;
      } else {
        if (exitNode.y <= fromPos.y + 4 || vertGapAfterExit > absDy - 6) continue;
      }

      const exitHoriz = Math.hypot(exitNode.x - toPos.x, exitNode.z - toPos.z);
      if (exitHoriz > maxExitHorizDist) continue;

      let bestEnterIdx = -1;
      let bestEnterDist = Number.POSITIVE_INFINITY;
      for (let i = 0; i < nodes.length - 1; i += 1) {
        const d = distanceBetween(fromPos, nodes[i]!);
        if (d <= maxEnterDist && d < bestEnterDist) {
          bestEnterDist = d;
          bestEnterIdx = i;
        }
      }
      if (bestEnterIdx < 0) continue;

      const enterNode = nodes[bestEnterIdx]!;
      const verticalCovered = Math.abs(exitNode.y - enterNode.y);
      if (verticalCovered < 4) continue;
      if (goingDown ? exitNode.y >= enterNode.y : exitNode.y <= enterNode.y) continue;

      let slice = nodes.slice(bestEnterIdx);
      while (slice.length > 1 && distanceBetween(fromPos, slice[0]!) <= 3) {
        slice = slice.slice(1);
      }
      if (slice.length === 1 && distanceBetween(fromPos, slice[0]!) <= 3) {
        sawAlreadyAtExit = true;
        continue;
      }

      let chainDist = 0;
      let prev: BodyPosition = fromPos;
      for (const wp of slice) {
        chainDist += distanceBetween(prev, wp);
        prev = wp;
      }
      const exitToTargetDist = distanceBetween(exitNode, toPos);
      const totalEstimatedDistance = chainDist + exitToTargetDist;
      const score = totalEstimatedDistance - (p.isStairs ? 10 : 0) - (p.hasTorches ? 4 : 0);

      if (score < bestScore) {
        bestScore = score;
        bestPlan = {
          found: true,
          passage: p,
          direction,
          waypoints: slice,
          totalEstimatedDistance: Number(totalEstimatedDistance.toFixed(1)),
          verticalCovered,
        };
      }
    }

    if (bestPlan !== null) {
      return bestPlan;
    }
    return { found: false, reason: sawAlreadyAtExit ? 'already_at_exit' : 'no_matching_passage' };
  }
}

function normalizePassageLabel(raw: string | undefined): string {
  const cleaned = typeof raw === 'string' ? stripControlAndBidi(raw) : '';
  return cleaned !== '' ? clampCodepoints(cleaned, 24) : '已探索矿道';
}

function downsamplePassageWaypoints(
  points: readonly BlockPos[],
  entryPos: BlockPos,
  exitPos: BlockPos,
): readonly BlockPos[] {
  const filtered: BlockPos[] = [];
  for (const pt of points) {
    if (distanceBetween(pt, entryPos) < 3 || distanceBetween(pt, exitPos) < 3) {
      continue;
    }
    const prev = filtered[filtered.length - 1];
    if (prev !== undefined && distanceBetween(pt, prev) < 3) {
      continue;
    }
    filtered.push(pt);
  }
  if (filtered.length <= PASSAGE_MAX_WAYPOINTS) {
    return filtered;
  }
  const picked: BlockPos[] = [];
  for (let i = 0; i < PASSAGE_MAX_WAYPOINTS; i += 1) {
    const idx = Math.min(filtered.length - 1, Math.floor(((i + 0.5) * filtered.length) / PASSAGE_MAX_WAYPOINTS));
    const item = filtered[idx];
    if (item !== undefined) picked.push(item);
  }
  return picked;
}

function makePassageKey(
  fp10: string,
  entryPos: BlockPos,
  exitPos: BlockPos,
  dimension: string | null,
): string {
  const dimTag = (sanitizeOptionalDimension(dimension) ?? 'overworld').replace(/[^a-z0-9_]/gi, '').toLowerCase() || 'overworld';
  const raw = `passages/${fp10}/${dimTag}_${entryPos.x}_${entryPos.y}_${entryPos.z}__${exitPos.x}_${exitPos.y}_${exitPos.z}`;
  if (raw.length <= PLAY_WORLD_NOTE_KEY_MAX_CHARS) return raw;
  const hash = createHash('sha256')
    .update(`${dimTag}:${entryPos.x},${entryPos.y},${entryPos.z}->${exitPos.x},${exitPos.y},${exitPos.z}`)
    .digest('hex')
    .slice(0, 16);
  return `passages/${fp10}/${dimTag}_h_${hash}`;
}

function serializePassagePayload(input: {
  readonly label: string;
  readonly entryPos: BlockPos;
  readonly exitPos: BlockPos;
  readonly waypoints: readonly BlockPos[];
  readonly hasTorches: boolean;
  readonly isStairs: boolean;
  readonly dimension: string | null;
}): string {
  const buildJson = (label: string, wps: readonly BlockPos[]): string => {
    const obj: Record<string, unknown> = {
      l: label,
      a: [input.entryPos.x, input.entryPos.y, input.entryPos.z],
      b: [input.exitPos.x, input.exitPos.y, input.exitPos.z],
    };
    if (wps.length > 0) {
      obj['w'] = wps.map((p) => [p.x, p.y, p.z]);
    }
    if (input.hasTorches) obj['t'] = 1;
    if (input.isStairs) obj['s'] = 1;
    if (input.dimension !== null) obj['d'] = input.dimension;
    return JSON.stringify(obj);
  };

  let label = input.label;
  let wps = [...input.waypoints];
  let json = buildJson(label, wps);
  while (codepointLength(json) > PLAY_WORLD_NOTE_VALUE_MAX_CHARS && wps.length > 0) {
    wps.pop();
    json = buildJson(label, wps);
  }
  if (codepointLength(json) > PLAY_WORLD_NOTE_VALUE_MAX_CHARS) {
    label = clampCodepoints(label, 8);
    json = buildJson(label, []);
  }
  return clampCodepoints(json, PLAY_WORLD_NOTE_VALUE_MAX_CHARS);
}

function parseMinePassageCommon(
  obj: Record<string, unknown>,
  key: string,
  fallbackFp10: string,
  updatedAtMs: number,
): MinePassageRecord | null {
  const rawA = parsePosAny(obj['a'] ?? obj['entryPos']);
  const rawB = parsePosAny(obj['b'] ?? obj['exitPos']);
  if (rawA === null || rawB === null || Math.abs(rawA.y - rawB.y) < 4) {
    return null;
  }
  const swapped = rawB.y > rawA.y;
  const entryPos = swapped ? rawB : rawA;
  const exitPos = swapped ? rawA : rawB;

  const rawW = Array.isArray(obj['w']) ? obj['w'] : Array.isArray(obj['waypoints']) ? obj['waypoints'] : [];
  const parsedW = rawW.map((pt) => parsePosAny(pt)).filter((pt): pt is BlockPos => pt !== null);
  const orientedW = swapped ? parsedW.reverse() : parsedW;
  const waypoints = downsamplePassageWaypoints(orientedW, entryPos, exitPos);

  const label = normalizePassageLabel(
    typeof obj['l'] === 'string' ? obj['l'] : typeof obj['label'] === 'string' ? obj['label'] : undefined,
  );
  const hasTorches = obj['t'] === 1 || obj['hasTorches'] === true;
  const isStairs = obj['s'] === 1 || obj['isStairs'] === true;
  const rawDim = obj['d'] !== undefined ? obj['d'] : obj['dimension'];
  const dimension = typeof rawDim === 'string' ? sanitizeOptionalDimension(rawDim) : null;
  const fp10 =
    typeof obj['fp10'] === 'string' && /^[0-9a-f]{10}$/i.test(obj['fp10'].trim())
      ? obj['fp10'].trim().toLowerCase()
      : fallbackFp10;

  return {
    key,
    label,
    entryPos,
    exitPos,
    waypoints,
    hasTorches,
    isStairs,
    dimension,
    fp10,
    updatedAtMs,
  };
}

function parseMinePassageNoteEntry(entry: PlayWorldNoteEntry, fallbackFp10: string): MinePassageRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(entry.value);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  return parseMinePassageCommon(parsed as Record<string, unknown>, entry.key, fallbackFp10, entry.updatedAtMs);
}

function parseMinePassageDiskRecord(
  raw: unknown,
  fallbackKey: string,
  fallbackFp10: string,
): MinePassageRecord | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const key =
    typeof obj['key'] === 'string' && obj['key'].startsWith(`passages/${fallbackFp10}/`)
      ? obj['key']
      : fallbackKey;
  const updatedAtMs =
    typeof obj['updatedAtMs'] === 'number' && Number.isFinite(obj['updatedAtMs'])
      ? Math.max(0, Math.floor(obj['updatedAtMs']))
      : 0;
  return parseMinePassageCommon(obj, key, fallbackFp10, updatedAtMs);
}
