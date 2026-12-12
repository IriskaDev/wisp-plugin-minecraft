/**
 * Cerebellum v2 Layer 5 · 轻量决策黑匣子（`CerebellumBlackbox`）。
 *
 * 职责与纪律（post-cerebellum-v2 专题 `01 §4` & `08` T1.4）：
 *   1. 常驻内存双环形缓冲（默认 `300 tick` 高频物理/调度帧 + `200` 条离散跃迁事件），
 *      `O(1)` 原地覆写，总内存占用 `< 100KB`，常态运行零磁盘 I/O；
 *   2. 服务端回弹检测（`checkSetback`）：未由本地传送触发且单 tick 欧氏位移 `> 0.5` 格时
 *      递增 `consecutiveSetbacks` 并记录 `'server.setback'` 事件，正常移动归零；
 *   3. 仅在显式调用 `dumpSnapshot` 时异步写入 `<dumpDir>/<ts>-<seq>[-<entity>]-<reason>.json`（默认 `tmp/blackbox/`），
 *      附带 Bot 周边 `9×7×9`（dx `-4..+4`, dy `-2..+4`, dz `-4..+4`）局部方块切片、
 *      生效 `protectedZones` 边界与快捷栏物品名称摘要；
 *   4. 隐私与上下文硬红线：绝不接收、存储或序列化聊天原文、实体记忆、玩家私信或密钥凭证，
 *      所有短标签剥离换行与控制字符且截断至 `<= 64` 字符，绝不提供任何注入 LLM Prompt 的方法。
 */

import { mkdir, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  readBlockOpenState,
  readBlockProperties,
  toVec3,
  type BlockPos,
  type McBlockView,
  type McBotLike,
} from '../../primitives/world.js';
import { normalizeMcBlockName } from '../../runtime/supervisor.js';
import type { ProtectedZoneRegistryLike, Vec3Like } from '../types.js';

export const DEFAULT_BLACKBOX_TICK_CAPACITY = 300;
export const DEFAULT_BLACKBOX_EVENT_CAPACITY = 200;
export const DEFAULT_BLACKBOX_SETBACK_THRESHOLD = 0.5;
export const DEFAULT_BLACKBOX_SETBACK_STREAK_LIMIT = 3;
export const BLACKBOX_SLICE_RADIUS_XZ = 4;
export const BLACKBOX_SLICE_MIN_DY = -2;
export const BLACKBOX_SLICE_MAX_DY = 4;
export const BLACKBOX_SLICE_DIMS = { x: 9, y: 7, z: 9 } as const;
export const BLACKBOX_MAX_TAG_LENGTH = 64;
export const DEFAULT_BLACKBOX_DUMP_DIR = 'tmp/blackbox';
export const DEFAULT_BLACKBOX_MAX_DUMP_FILES = 20;
export const DEFAULT_BLACKBOX_DUMP_COOLDOWN_MS = 0;

const MAX_CONFIGURED_CAPACITY = 2_000;
const MAX_DUMP_REASON_LENGTH = 48;
const MAX_HOTBAR_ITEMS = 16;

const FLAG_ON_GROUND = 1 << 0;
const FLAG_IN_WATER = 1 << 1;
const FLAG_HAS_OXYGEN = 1 << 2;

export const BLACKBOX_CONTROL_BITS = {
  forward: 1 << 0,
  back: 1 << 1,
  left: 1 << 2,
  right: 1 << 3,
  jump: 1 << 4,
  sprint: 1 << 5,
  sneak: 1 << 6,
} as const;

export interface BlackboxControlStates {
  readonly forward?: boolean | undefined;
  readonly back?: boolean | undefined;
  readonly left?: boolean | undefined;
  readonly right?: boolean | undefined;
  readonly jump?: boolean | undefined;
  readonly sprint?: boolean | undefined;
  readonly sneak?: boolean | undefined;
}

/** 将控制按键状态编码为 7-bit 位掩码。 */
export function encodeControlMask(states: BlackboxControlStates | null | undefined): number {
  if (states === null || states === undefined) return 0;
  let mask = 0;
  if (states.forward === true) mask |= BLACKBOX_CONTROL_BITS.forward;
  if (states.back === true) mask |= BLACKBOX_CONTROL_BITS.back;
  if (states.left === true) mask |= BLACKBOX_CONTROL_BITS.left;
  if (states.right === true) mask |= BLACKBOX_CONTROL_BITS.right;
  if (states.jump === true) mask |= BLACKBOX_CONTROL_BITS.jump;
  if (states.sprint === true) mask |= BLACKBOX_CONTROL_BITS.sprint;
  if (states.sneak === true) mask |= BLACKBOX_CONTROL_BITS.sneak;
  return mask;
}

/** 剥离换行与控制字符，并将短标签限制在 `<= 64` 字符内。 */
export function sanitizeShortTag(
  raw: string | null | undefined,
  fallback = '',
  maxLength = BLACKBOX_MAX_TAG_LENGTH,
): string {
  if (typeof raw !== 'string') return fallback;
  const limit = Number.isFinite(maxLength) && maxLength > 0
    ? Math.min(BLACKBOX_MAX_TAG_LENGTH, Math.floor(maxLength))
    : BLACKBOX_MAX_TAG_LENGTH;
  const cleaned = raw
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned === '') return fallback;
  if (cleaned.length <= limit) return cleaned;
  let cut = cleaned.slice(0, limit);
  const lastCode = cut.charCodeAt(cut.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff && cut.length > 1) {
    cut = cut.slice(0, -1);
  }
  return cut;
}

function sanitizeNullableTag(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const cleaned = sanitizeShortTag(raw, '');
  return cleaned === '' ? null : cleaned;
}

function sanitizeFileSlug(raw: string | null | undefined, fallback: string): string {
  const cleaned = sanitizeShortTag(raw, '', MAX_DUMP_REASON_LENGTH)
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '');
  if (cleaned === '') return fallback;
  return cleaned.length <= MAX_DUMP_REASON_LENGTH
    ? cleaned
    : cleaned.slice(0, MAX_DUMP_REASON_LENGTH);
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function clampFiniteInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function finiteOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function isFiniteCoord(pos: Vec3Like | BlockPos | null | undefined): pos is Vec3Like | BlockPos {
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

function toBlockPos(pos: Vec3Like | BlockPos): BlockPos {
  return {
    x: Math.floor(pos.x) || 0,
    y: Math.floor(pos.y) || 0,
    z: Math.floor(pos.z) || 0,
  };
}

/** 固定扁平物理与小脑调度帧（仅含数值、布尔与受限短标签）。 */
export interface BlackboxTickFrame {
  readonly tick: number;
  readonly tsMs: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly vx: number;
  readonly vy: number;
  readonly vz: number;
  readonly onGround: boolean;
  readonly inWater: boolean;
  readonly oxygen: number | null;
  readonly footBlock: string;
  readonly headBlock: string;
  readonly belowBlock: string;
  readonly controlMask: number;
  readonly arbiterMovementOwner: string | null;
  readonly arbiterHandsOwner: string | null;
  readonly arbiterViewOwner: string | null;
  readonly suspendedSlotId: string | null;
  readonly handActionHolder: string | null;
  readonly handActionElapsedMs: number;
  readonly handActionQueueLen: number;
  readonly watchdogStalledMs: number;
  readonly unstuckLevel: number;
}

/** 写入高频 Tick 环的输入结构（兼容完整 `BlackboxTickFrame` 或精简字段集）。 */
export interface BlackboxTickInput {
  readonly tick?: number | undefined;
  readonly tsMs?: number | undefined;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly vx?: number | undefined;
  readonly vy?: number | undefined;
  readonly vz?: number | undefined;
  readonly onGround?: boolean | undefined;
  readonly inWater?: boolean | undefined;
  readonly oxygen?: number | null | undefined;
  readonly footBlock?: string | null | undefined;
  readonly headBlock?: string | null | undefined;
  readonly belowBlock?: string | null | undefined;
  readonly controlMask?: number | undefined;
  readonly arbiterMovementOwner?: string | null | undefined;
  readonly arbiterHandsOwner?: string | null | undefined;
  readonly arbiterViewOwner?: string | null | undefined;
  readonly suspendedSlotId?: string | null | undefined;
  readonly handActionHolder?: string | null | undefined;
  readonly handActionElapsedMs?: number | undefined;
  readonly handActionQueueLen?: number | undefined;
  readonly watchdogStalledMs?: number | undefined;
  readonly unstuckLevel?: number | undefined;
}

export type BlackboxKnownTransitionKind =
  | 'action.enter'
  | 'action.exit'
  | 'action.abort'
  | 'server.setback'
  | 'handlock.break'
  | 'handlock.queue_abort'
  | 'watchdog.mode_stuck'
  | 'watchdog.recover'
  | 'blacklist.add'
  | 'blacklist.clear'
  | 'arbiter.acquire'
  | 'arbiter.preempt'
  | 'arbiter.release'
  | 'water_escape.state'
  | 'death'
  | 'unstuck.fail'
  | 'unstuck.step'
  | 'planner.plan'
  | 'dig.safety';

export type BlackboxTransitionEventKind = BlackboxKnownTransitionKind | (string & {});

/** 离散跃迁事件（仅含短标识符、坐标与数值元数据）。 */
export interface BlackboxTransitionEvent {
  readonly seq: number;
  readonly tsMs: number;
  readonly kind: BlackboxTransitionEventKind;
  readonly label: string;
  readonly pos?: BlockPos;
  readonly durationMs?: number;
  readonly displacement?: number;
  readonly code?: string;
}

export interface BlackboxTransitionEventInput {
  readonly tsMs?: number | undefined;
  readonly kind: BlackboxTransitionEventKind;
  readonly label: string;
  readonly pos?: BlockPos | null | undefined;
  readonly durationMs?: number | null | undefined;
  readonly displacement?: number | null | undefined;
  readonly code?: string | null | undefined;
}

/** 触发时刻采集的 `9×7×9` 局部体素切片（按 `y -> z -> x` 线性展平）。 */
export interface BlackboxVoxelSlice {
  readonly origin: BlockPos;
  readonly dims: { readonly x: 9; readonly y: 7; readonly z: 9 };
  readonly blocks: readonly string[];
}

export interface BlackboxProtectedZoneBound {
  readonly id: string;
  readonly min: BlockPos;
  readonly max: BlockPos;
}

export interface BlackboxDumpContext {
  readonly bot?: McBotLike | undefined;
  readonly pos?: Vec3Like | BlockPos | undefined;
  readonly protectedZones?: readonly BlackboxProtectedZoneBound[] | undefined;
  readonly hotbarItems?: readonly string[] | undefined;
  readonly extraReasonDetail?: string | undefined;
}

export interface BlackboxStats {
  readonly tickCount: number;
  readonly eventCount: number;
  readonly tickCapacity: number;
  readonly eventCapacity: number;
  readonly consecutiveSetbacks: number;
}

export interface BlackboxSnapshot {
  readonly version: 1;
  readonly capturedAtMs: number;
  readonly reason: string;
  readonly extraReasonDetail?: string;
  readonly stats: BlackboxStats;
  readonly ticks: readonly BlackboxTickFrame[];
  readonly events: readonly BlackboxTransitionEvent[];
  readonly voxelSlice: BlackboxVoxelSlice | null;
  readonly protectedZones: readonly BlackboxProtectedZoneBound[];
  readonly hotbarItems: readonly string[];
}

export interface CerebellumBlackboxOptions {
  readonly tickCapacity?: number | undefined;
  readonly eventCapacity?: number | undefined;
  readonly setbackThreshold?: number | undefined;
  readonly dumpDir?: string | undefined;
  readonly entityId?: string | undefined;
  readonly maxDumpFiles?: number | undefined;
  readonly dumpCooldownMs?: number | undefined;
  readonly enabled?: boolean | undefined;
  readonly autoDetectSetbackOnTick?: boolean | undefined;
  readonly zones?: ProtectedZoneRegistryLike | undefined;
  readonly now?: (() => number) | undefined;
  readonly onError?: ((err: unknown, context: string) => void) | undefined;
}

function readShortBlockProp(
  block: McBlockView,
  props: Readonly<Record<string, unknown>> | null,
  key: string,
): unknown {
  if (props !== null) {
    const val = Reflect.get(props, key);
    if (val !== undefined) return val;
  }
  const rawProps = Reflect.get(block as object, 'properties');
  if (rawProps !== null && rawProps !== undefined && typeof rawProps === 'object') {
    const val = Reflect.get(rawProps, key);
    if (val !== undefined) return val;
  }
  return Reflect.get(block as object, key);
}

function formatVoxelBlockEntry(block: McBlockView | null | undefined): string {
  if (block === null || block === undefined) return 'unloaded';
  const baseName = sanitizeShortTag(normalizeMcBlockName(block.name), 'unknown', 40);
  const props = readBlockProperties(block);
  const tags: string[] = [];

  const openState = readBlockOpenState(block);
  if (openState !== null) {
    tags.push(`open=${openState ? 'true' : 'false'}`);
  }

  const waterlogged = readShortBlockProp(block, props, 'waterlogged');
  if (waterlogged === true || waterlogged === 'true') {
    tags.push('waterlogged=true');
  }

  const half = readShortBlockProp(block, props, 'half');
  if (half === 'upper' || half === 'lower' || half === 'top' || half === 'bottom') {
    tags.push(`half=${half}`);
  }

  const slabType = readShortBlockProp(block, props, 'type');
  if (slabType === 'top' || slabType === 'bottom' || slabType === 'double') {
    tags.push(`type=${slabType}`);
  }

  const level = readShortBlockProp(block, props, 'level');
  if (
    (typeof level === 'number' && Number.isFinite(level)) ||
    (typeof level === 'string' && /^\d{1,2}$/.test(level))
  ) {
    tags.push(`level=${String(Math.floor(Number(level)))}`);
  }

  if (tags.length === 0) return baseName;
  return sanitizeShortTag(`${baseName}[${tags.join(',')}]`, baseName);
}

function extractHotbarItems(dumpCtx: BlackboxDumpContext | undefined): string[] {
  if (dumpCtx?.hotbarItems !== undefined) {
    const out: string[] = [];
    for (const raw of dumpCtx.hotbarItems) {
      if (out.length >= MAX_HOTBAR_ITEMS) break;
      const clean = sanitizeShortTag(normalizeMcBlockName(raw), '');
      if (clean !== '') out.push(clean);
    }
    return out;
  }

  const bot = dumpCtx?.bot;
  if (bot === undefined) return [];

  const out: string[] = [];
  const inv = bot.inventory;
  if (inv !== null && inv !== undefined) {
    const slots = inv.slots;
    if (Array.isArray(slots)) {
      const hotbarStart =
        typeof inv.hotbarStart === 'number' && Number.isFinite(inv.hotbarStart) && inv.hotbarStart >= 0
          ? Math.floor(inv.hotbarStart)
          : 36;
      if (slots.length > hotbarStart) {
        for (let slotIdx = hotbarStart; slotIdx < Math.min(slots.length, hotbarStart + 9); slotIdx += 1) {
          const item = slots[slotIdx];
          if (item === null || item === undefined) continue;
          const name = sanitizeShortTag(normalizeMcBlockName(item.name), '');
          if (name !== '') out.push(name);
        }
      }
    }

    if (out.length === 0 && typeof inv.items === 'function') {
      try {
        const items = inv.items();
        const hotbarOnly = items.filter(
          (item) => typeof item.slot === 'number' && item.slot >= 36 && item.slot <= 44,
        );
        const source = hotbarOnly.length > 0 ? hotbarOnly : items;
        for (const item of source) {
          if (out.length >= 9) break;
          const name = sanitizeShortTag(normalizeMcBlockName(item.name), '');
          if (name !== '') out.push(name);
        }
      } catch {
        // 忽略测试替身背包读取异常
      }
    }
  }

  if (out.length === 0 && bot.heldItem !== null && bot.heldItem !== undefined && typeof bot.heldItem.name === 'string') {
    const heldName = sanitizeShortTag(normalizeMcBlockName(bot.heldItem.name), '');
    if (heldName !== '') out.push(heldName);
  }

  return out;
}

function sanitizeProtectedZones(
  dumpCtx: BlackboxDumpContext | undefined,
  registry: ProtectedZoneRegistryLike | undefined,
): BlackboxProtectedZoneBound[] {
  let rawList: readonly { readonly id: string; readonly min: Vec3Like | BlockPos; readonly max: Vec3Like | BlockPos }[] | undefined;
  try {
    rawList = dumpCtx?.protectedZones ?? (registry !== undefined ? registry.listZones() : undefined);
  } catch {
    return [];
  }
  if (rawList === undefined) return [];

  const out: BlackboxProtectedZoneBound[] = [];
  for (const zone of rawList) {
    if (!isFiniteCoord(zone.min) || !isFiniteCoord(zone.max)) continue;
    const min = toBlockPos(zone.min);
    const max = toBlockPos(zone.max);
    out.push({
      id: sanitizeShortTag(zone.id, 'zone'),
      min: {
        x: Math.min(min.x, max.x),
        y: Math.min(min.y, max.y),
        z: Math.min(min.z, max.z),
      },
      max: {
        x: Math.max(min.x, max.x),
        y: Math.max(min.y, max.y),
        z: Math.max(min.z, max.z),
      },
    });
  }
  return out;
}

/**
 * 轻量决策黑匣子：维护固定上界的 Tick/Event 双环形缓冲，并在异常锚点按需静默转储现场快照。
 */
export class CerebellumBlackbox {
  readonly tickCapacity: number;
  readonly eventCapacity: number;
  readonly setbackThreshold: number;
  readonly dumpDir: string;

  readonly #enabled: boolean;
  readonly #autoDetectSetbackOnTick: boolean;
  readonly #zones: ProtectedZoneRegistryLike | undefined;
  readonly #now: () => number;
  readonly #onError: ((err: unknown, context: string) => void) | undefined;
  readonly #entitySlug: string;
  readonly #maxDumpFiles: number;
  readonly #dumpCooldownMs: number;

  // Tick 双环之一：列式定长 TypedArray（常态写入零对象分配，保障 float64 精确回读）
  readonly #tickNums: Float64Array;
  readonly #tsMs: Float64Array;
  readonly #posX: Float64Array;
  readonly #posY: Float64Array;
  readonly #posZ: Float64Array;
  readonly #velX: Float64Array;
  readonly #velY: Float64Array;
  readonly #velZ: Float64Array;
  readonly #oxygen: Float64Array;
  readonly #handActionElapsedMs: Float64Array;
  readonly #watchdogStalledMs: Float64Array;
  readonly #controlMask: Int32Array;
  readonly #handActionQueueLen: Int32Array;
  readonly #flags: Uint8Array;
  readonly #unstuckLevel: Uint8Array;

  readonly #footBlocks: (string | null)[];
  readonly #headBlocks: (string | null)[];
  readonly #belowBlocks: (string | null)[];
  readonly #arbiterMovementOwners: (string | null)[];
  readonly #arbiterHandsOwners: (string | null)[];
  readonly #arbiterViewOwners: (string | null)[];
  readonly #suspendedSlotIds: (string | null)[];
  readonly #handActionHolders: (string | null)[];

  // Event 双环之二：定长循环槽位数组
  readonly #eventRing: (BlackboxTransitionEvent | undefined)[];

  #tickWriteIdx = 0;
  #tickCount = 0;
  #autoTickSeq = 0;

  #eventWriteIdx = 0;
  #eventCount = 0;
  #eventSeq = 0;

  #consecutiveSetbacks = 0;
  #lastTickPos: Vec3Like | null = null;
  #dumpSeq = 0;
  readonly #lastDumpByReason = new Map<string, number>();

  constructor(options: CerebellumBlackboxOptions = {}) {
    this.tickCapacity = clampFiniteInt(
      options.tickCapacity,
      DEFAULT_BLACKBOX_TICK_CAPACITY,
      1,
      MAX_CONFIGURED_CAPACITY,
    );
    this.eventCapacity = clampFiniteInt(
      options.eventCapacity,
      DEFAULT_BLACKBOX_EVENT_CAPACITY,
      1,
      MAX_CONFIGURED_CAPACITY,
    );
    this.setbackThreshold =
      typeof options.setbackThreshold === 'number' &&
      Number.isFinite(options.setbackThreshold) &&
      options.setbackThreshold >= 0
        ? options.setbackThreshold
        : DEFAULT_BLACKBOX_SETBACK_THRESHOLD;

    const rawDumpDir = typeof options.dumpDir === 'string' ? options.dumpDir.trim() : '';
    this.dumpDir = rawDumpDir !== '' ? rawDumpDir : DEFAULT_BLACKBOX_DUMP_DIR;

    this.#enabled = options.enabled ?? true;
    this.#autoDetectSetbackOnTick = options.autoDetectSetbackOnTick ?? false;
    this.#zones = options.zones;
    this.#now = options.now ?? (() => Date.now());
    this.#onError = options.onError;
    // 将 `-` 统一规整为 `_`，确保 `<iso>-<seq>-<entity>-<reason>.json` 中实体段与 reason 段无定界歧义
    this.#entitySlug = sanitizeFileSlug(options.entityId, '').replace(/-/g, '_').replace(/^_+|_+$/g, '');
    this.#maxDumpFiles = clampFiniteInt(
      options.maxDumpFiles,
      DEFAULT_BLACKBOX_MAX_DUMP_FILES,
      1,
      200,
    );
    this.#dumpCooldownMs = clampFiniteInt(
      options.dumpCooldownMs,
      DEFAULT_BLACKBOX_DUMP_COOLDOWN_MS,
      0,
      3_600_000,
    );

    const n = this.tickCapacity;
    this.#tickNums = new Float64Array(n);
    this.#tsMs = new Float64Array(n);
    this.#posX = new Float64Array(n);
    this.#posY = new Float64Array(n);
    this.#posZ = new Float64Array(n);
    this.#velX = new Float64Array(n);
    this.#velY = new Float64Array(n);
    this.#velZ = new Float64Array(n);
    this.#oxygen = new Float64Array(n);
    this.#handActionElapsedMs = new Float64Array(n);
    this.#watchdogStalledMs = new Float64Array(n);
    this.#controlMask = new Int32Array(n);
    this.#handActionQueueLen = new Int32Array(n);
    this.#flags = new Uint8Array(n);
    this.#unstuckLevel = new Uint8Array(n);

    this.#footBlocks = new Array<string | null>(n).fill(null);
    this.#headBlocks = new Array<string | null>(n).fill(null);
    this.#belowBlocks = new Array<string | null>(n).fill(null);
    this.#arbiterMovementOwners = new Array<string | null>(n).fill(null);
    this.#arbiterHandsOwners = new Array<string | null>(n).fill(null);
    this.#arbiterViewOwners = new Array<string | null>(n).fill(null);
    this.#suspendedSlotIds = new Array<string | null>(n).fill(null);
    this.#handActionHolders = new Array<string | null>(n).fill(null);

    this.#eventRing = new Array<BlackboxTransitionEvent | undefined>(this.eventCapacity).fill(
      undefined,
    );
  }

  /** 写入单帧高频物理与调度状态（O(1) 原地覆写，零磁盘 I/O）。 */
  recordTick(input: BlackboxTickInput): BlackboxTickFrame {
    this.#autoTickSeq += 1;
    const idx = this.#tickWriteIdx;
    const tick =
      typeof input.tick === 'number' && Number.isFinite(input.tick)
        ? Math.floor(input.tick)
        : this.#autoTickSeq;
    const tsMs =
      typeof input.tsMs === 'number' && Number.isFinite(input.tsMs) ? input.tsMs : this.#now();
    const x = finiteOr(input.x, 0);
    const y = finiteOr(input.y, 0);
    const z = finiteOr(input.z, 0);
    const vx = finiteOr(input.vx, 0);
    const vy = finiteOr(input.vy, 0);
    const vz = finiteOr(input.vz, 0);
    const onGround = input.onGround === true;
    const inWater = input.inWater === true;
    const rawOxygen = input.oxygen;
    const hasOxygen = typeof rawOxygen === 'number' && Number.isFinite(rawOxygen);
    const oxygenVal = hasOxygen ? rawOxygen : 0;

    const footBlock = sanitizeShortTag(input.footBlock, 'unknown');
    const headBlock = sanitizeShortTag(input.headBlock, 'unknown');
    const belowBlock = sanitizeShortTag(input.belowBlock, 'unknown');
    const controlMask = Math.max(0, Math.floor(finiteOr(input.controlMask, 0))) | 0;
    const arbiterMovementOwner = sanitizeNullableTag(input.arbiterMovementOwner);
    const arbiterHandsOwner = sanitizeNullableTag(input.arbiterHandsOwner);
    const arbiterViewOwner = sanitizeNullableTag(input.arbiterViewOwner);
    const suspendedSlotId = sanitizeNullableTag(input.suspendedSlotId);
    const handActionHolder = sanitizeNullableTag(input.handActionHolder);
    const handActionElapsedMs = Math.max(0, finiteOr(input.handActionElapsedMs, 0));
    const handActionQueueLen = Math.max(0, Math.floor(finiteOr(input.handActionQueueLen, 0))) | 0;
    const watchdogStalledMs = Math.max(0, finiteOr(input.watchdogStalledMs, 0));
    const unstuckLevel = clampFiniteInt(input.unstuckLevel, 0, 0, 255);

    this.#tickNums[idx] = tick;
    this.#tsMs[idx] = tsMs;
    this.#posX[idx] = x;
    this.#posY[idx] = y;
    this.#posZ[idx] = z;
    this.#velX[idx] = vx;
    this.#velY[idx] = vy;
    this.#velZ[idx] = vz;
    this.#oxygen[idx] = oxygenVal;
    this.#handActionElapsedMs[idx] = handActionElapsedMs;
    this.#watchdogStalledMs[idx] = watchdogStalledMs;
    this.#controlMask[idx] = controlMask;
    this.#handActionQueueLen[idx] = handActionQueueLen;
    this.#flags[idx] =
      (onGround ? FLAG_ON_GROUND : 0) |
      (inWater ? FLAG_IN_WATER : 0) |
      (hasOxygen ? FLAG_HAS_OXYGEN : 0);
    this.#unstuckLevel[idx] = unstuckLevel;

    this.#footBlocks[idx] = footBlock;
    this.#headBlocks[idx] = headBlock;
    this.#belowBlocks[idx] = belowBlock;
    this.#arbiterMovementOwners[idx] = arbiterMovementOwner;
    this.#arbiterHandsOwners[idx] = arbiterHandsOwner;
    this.#arbiterViewOwners[idx] = arbiterViewOwner;
    this.#suspendedSlotIds[idx] = suspendedSlotId;
    this.#handActionHolders[idx] = handActionHolder;

    this.#tickWriteIdx = (idx + 1) % this.tickCapacity;
    if (this.#tickCount < this.tickCapacity) {
      this.#tickCount += 1;
    }

    const prevPos = this.#lastTickPos;
    const currPos: Vec3Like = { x, y, z };
    this.#lastTickPos = currPos;

    if (this.#autoDetectSetbackOnTick && prevPos !== null) {
      this.checkSetback(prevPos, currPos, false, tsMs);
    }

    return {
      tick,
      tsMs,
      x,
      y,
      z,
      vx,
      vy,
      vz,
      onGround,
      inWater,
      oxygen: hasOxygen ? oxygenVal : null,
      footBlock,
      headBlock,
      belowBlock,
      controlMask,
      arbiterMovementOwner,
      arbiterHandsOwner,
      arbiterViewOwner,
      suspendedSlotId,
      handActionHolder,
      handActionElapsedMs,
      handActionQueueLen,
      watchdogStalledMs,
      unstuckLevel,
    };
  }

  /** 写入一条离散状态跃迁事件（O(1) 原地覆写，白名单过滤并清洗短标签）。 */
  recordEvent(input: BlackboxTransitionEventInput): BlackboxTransitionEvent {
    this.#eventSeq += 1;
    const seq = this.#eventSeq;
    const tsMs =
      typeof input.tsMs === 'number' && Number.isFinite(input.tsMs) ? input.tsMs : this.#now();
    const kind = sanitizeShortTag(input.kind, 'unknown') as BlackboxTransitionEventKind;
    const label = sanitizeShortTag(input.label, 'event');

    const pos = isFiniteCoord(input.pos) ? toBlockPos(input.pos) : undefined;
    const durationMs =
      typeof input.durationMs === 'number' && Number.isFinite(input.durationMs)
        ? Math.max(0, input.durationMs)
        : undefined;
    const displacement =
      typeof input.displacement === 'number' && Number.isFinite(input.displacement)
        ? Math.max(0, input.displacement)
        : undefined;
    const code = sanitizeNullableTag(input.code) ?? undefined;

    const event: BlackboxTransitionEvent = {
      seq,
      tsMs,
      kind,
      label,
      ...(pos !== undefined ? { pos } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(displacement !== undefined ? { displacement } : {}),
      ...(code !== undefined ? { code } : {}),
    };

    this.#eventRing[this.#eventWriteIdx] = event;
    this.#eventWriteIdx = (this.#eventWriteIdx + 1) % this.eventCapacity;
    if (this.#eventCount < this.eventCapacity) {
      this.#eventCount += 1;
    }

    return event;
  }

  /**
   * 检测单 tick 服务端回弹/拉回跳变：
   * 非本地传送且三维欧氏位移严格大于阈值（默认 `0.5` 格）时递增 `consecutiveSetbacks` 并记事件，
   * 正常 tick 或本地传送则清零连击计数。
   */
  checkSetback(
    prevPos: Vec3Like | BlockPos | null | undefined,
    currPos: Vec3Like | BlockPos | null | undefined,
    wasLocalTeleport: boolean,
    tsMs?: number,
  ): boolean {
    if (!isFiniteCoord(prevPos) || !isFiniteCoord(currPos)) {
      return false;
    }

    if (wasLocalTeleport) {
      this.#consecutiveSetbacks = 0;
      return false;
    }

    const displacement = Math.hypot(
      currPos.x - prevPos.x,
      currPos.y - prevPos.y,
      currPos.z - prevPos.z,
    );
    if (!Number.isFinite(displacement)) {
      return false;
    }

    if (displacement > this.setbackThreshold) {
      this.#consecutiveSetbacks += 1;
      this.recordEvent({
        tsMs,
        kind: 'server.setback',
        label: 'setback',
        pos: toBlockPos(currPos),
        displacement,
        code: `streak_${this.#consecutiveSetbacks}`,
      });
      return true;
    }

    this.#consecutiveSetbacks = 0;
    return false;
  }

  /** 按时间顺序返回保留的 Tick 帧（可选取末尾 `limit` 条）。 */
  getTicks(limit?: number): readonly BlackboxTickFrame[] {
    if (this.#tickCount === 0) return [];
    let take: number;
    if (limit === undefined) {
      take = this.#tickCount;
    } else if (Number.isNaN(limit) || limit <= 0) {
      return [];
    } else if (!Number.isFinite(limit)) {
      take = this.#tickCount;
    } else {
      take = Math.min(this.#tickCount, Math.floor(limit));
    }
    if (take === 0) return [];

    const oldestIdx = (this.#tickWriteIdx - this.#tickCount + this.tickCapacity) % this.tickCapacity;
    const offset = this.#tickCount - take;
    const out: BlackboxTickFrame[] = new Array(take);
    for (let i = 0; i < take; i += 1) {
      const slot = (oldestIdx + offset + i) % this.tickCapacity;
      out[i] = this.#readTickSlot(slot);
    }
    return out;
  }

  /** 返回最新一条 Tick 帧；缓冲区为空返回 `null`。 */
  getLatestTick(): BlackboxTickFrame | null {
    if (this.#tickCount === 0) return null;
    const slot = (this.#tickWriteIdx - 1 + this.tickCapacity) % this.tickCapacity;
    return this.#readTickSlot(slot);
  }

  /** 按时间顺序返回保留的离散跃迁事件（可选取末尾 `limit` 条）。 */
  getEvents(limit?: number): readonly BlackboxTransitionEvent[] {
    if (this.#eventCount === 0) return [];
    let take: number;
    if (limit === undefined) {
      take = this.#eventCount;
    } else if (Number.isNaN(limit) || limit <= 0) {
      return [];
    } else if (!Number.isFinite(limit)) {
      take = this.#eventCount;
    } else {
      take = Math.min(this.#eventCount, Math.floor(limit));
    }
    if (take === 0) return [];

    const oldestIdx =
      (this.#eventWriteIdx - this.#eventCount + this.eventCapacity) % this.eventCapacity;
    const offset = this.#eventCount - take;
    const out: BlackboxTransitionEvent[] = [];
    for (let i = 0; i < take; i += 1) {
      const slot = (oldestIdx + offset + i) % this.eventCapacity;
      const ev = this.#eventRing[slot];
      if (ev !== undefined) out.push(ev);
    }
    return out;
  }

  /** 返回当前双环统计计数与连续回弹次数。 */
  getStats(): BlackboxStats {
    return {
      tickCount: this.#tickCount,
      eventCount: this.#eventCount,
      tickCapacity: this.tickCapacity,
      eventCapacity: this.eventCapacity,
      consecutiveSetbacks: this.#consecutiveSetbacks,
    };
  }

  /**
   * 估算黑匣子当前占用的内存字节数（TypedArray + 引用槽位 + 去重短字符串 + 事件结构）。
   */
  estimateMemoryBytes(): number {
    let bytes =
      this.#tickNums.byteLength +
      this.#tsMs.byteLength +
      this.#posX.byteLength +
      this.#posY.byteLength +
      this.#posZ.byteLength +
      this.#velX.byteLength +
      this.#velY.byteLength +
      this.#velZ.byteLength +
      this.#oxygen.byteLength +
      this.#handActionElapsedMs.byteLength +
      this.#watchdogStalledMs.byteLength +
      this.#controlMask.byteLength +
      this.#handActionQueueLen.byteLength +
      this.#flags.byteLength +
      this.#unstuckLevel.byteLength;

    // 8 个定长字符串引用数组 + 事件槽位引用数组（64-bit V8 压缩指针按 4 bytes/槽位估算）
    bytes += this.tickCapacity * 8 * 4;
    bytes += this.eventCapacity * 4;

    const uniqueStrings = new Set<string>();
    const trackString = (val: string | null | undefined): void => {
      if (typeof val === 'string' && val !== '') {
        uniqueStrings.add(val);
      }
    };

    const tickOldest = (this.#tickWriteIdx - this.#tickCount + this.tickCapacity) % this.tickCapacity;
    for (let i = 0; i < this.#tickCount; i += 1) {
      const slot = (tickOldest + i) % this.tickCapacity;
      trackString(this.#footBlocks[slot]);
      trackString(this.#headBlocks[slot]);
      trackString(this.#belowBlocks[slot]);
      trackString(this.#arbiterMovementOwners[slot]);
      trackString(this.#arbiterHandsOwners[slot]);
      trackString(this.#arbiterViewOwners[slot]);
      trackString(this.#suspendedSlotIds[slot]);
      trackString(this.#handActionHolders[slot]);
    }

    const eventOldest =
      (this.#eventWriteIdx - this.#eventCount + this.eventCapacity) % this.eventCapacity;
    for (let i = 0; i < this.#eventCount; i += 1) {
      const slot = (eventOldest + i) % this.eventCapacity;
      const ev = this.#eventRing[slot];
      if (ev === undefined) continue;
      bytes += 48; // 扁平事件对象头与定长字段槽位
      if (ev.pos !== undefined) {
        bytes += 32; // BlockPos 3 字段对象
      }
      trackString(ev.kind);
      trackString(ev.label);
      trackString(ev.code);
    }

    for (const str of uniqueStrings) {
      bytes += 24 + str.length * 2;
    }

    return bytes;
  }

  /** 抓拍以 `centerPos` 为中心的 `9×7×9`（dx `-4..+4`, dy `-2..+4`, dz `-4..+4`）体素切片。 */
  captureVoxelSlice(
    bot: McBotLike | null | undefined,
    centerPos?: Vec3Like | BlockPos | null,
  ): BlackboxVoxelSlice | null {
    if (bot === null || bot === undefined || typeof bot.blockAt !== 'function') {
      return null;
    }

    const resolvedCenter = isFiniteCoord(centerPos)
      ? centerPos
      : isFiniteCoord(this.#lastTickPos)
        ? this.#lastTickPos
        : isFiniteCoord(bot.entity?.position)
          ? bot.entity.position
          : null;
    if (resolvedCenter === null) {
      return null;
    }

    const center = toBlockPos(resolvedCenter);
    const origin: BlockPos = {
      x: center.x - BLACKBOX_SLICE_RADIUS_XZ,
      y: center.y + BLACKBOX_SLICE_MIN_DY,
      z: center.z - BLACKBOX_SLICE_RADIUS_XZ,
    };

    const blocks: string[] = new Array(
      BLACKBOX_SLICE_DIMS.x * BLACKBOX_SLICE_DIMS.y * BLACKBOX_SLICE_DIMS.z,
    );
    let cursor = 0;
    for (let dy = BLACKBOX_SLICE_MIN_DY; dy <= BLACKBOX_SLICE_MAX_DY; dy += 1) {
      for (let dz = -BLACKBOX_SLICE_RADIUS_XZ; dz <= BLACKBOX_SLICE_RADIUS_XZ; dz += 1) {
        for (let dx = -BLACKBOX_SLICE_RADIUS_XZ; dx <= BLACKBOX_SLICE_RADIUS_XZ; dx += 1) {
          const samplePos: BlockPos = {
            x: center.x + dx,
            y: center.y + dy,
            z: center.z + dz,
          };
          let block: McBlockView | null = null;
          try {
            block = bot.blockAt(toVec3(bot, samplePos)) ?? null;
          } catch {
            block = null;
          }
          blocks[cursor] = formatVoxelBlockEntry(block);
          cursor += 1;
        }
      }
    }

    return {
      origin,
      dims: BLACKBOX_SLICE_DIMS,
      blocks,
    };
  }

  /** 在内存中构造完整隔离快照（零磁盘 I/O，严禁包含任何聊天或密钥字段）。 */
  buildSnapshot(reason: string, dumpCtx: BlackboxDumpContext = {}): BlackboxSnapshot {
    return this.#buildSnapshotWithTimestamp(reason, dumpCtx, this.#now());
  }

  #buildSnapshotWithTimestamp(
    reason: string,
    dumpCtx: BlackboxDumpContext,
    capturedAtMs: number,
  ): BlackboxSnapshot {
    const safeReasonTag = sanitizeShortTag(reason, 'snapshot');
    const detail = sanitizeNullableTag(dumpCtx.extraReasonDetail) ?? undefined;
    const centerPos = isFiniteCoord(dumpCtx.pos)
      ? dumpCtx.pos
      : isFiniteCoord(this.#lastTickPos)
        ? this.#lastTickPos
        : isFiniteCoord(dumpCtx.bot?.entity?.position)
          ? dumpCtx.bot.entity.position
          : null;

    return {
      version: 1,
      capturedAtMs,
      reason: safeReasonTag,
      ...(detail !== undefined ? { extraReasonDetail: detail } : {}),
      stats: this.getStats(),
      ticks: this.getTicks(),
      events: this.getEvents(),
      voxelSlice: this.captureVoxelSlice(dumpCtx.bot, centerPos),
      protectedZones: sanitizeProtectedZones(dumpCtx, this.#zones),
      hotbarItems: extractHotbarItems(dumpCtx),
    };
  }

  /**
   * 异步将当前双环轨迹与 `9×7×9` 现场切片转储为 `<dumpDir>/<ts>-<seq>[-<entity>]-<reason>.json`（自动按 `maxDumpFiles` 滚动淘汰）。
   */
  async dumpSnapshot(reason: string, dumpCtx: BlackboxDumpContext = {}): Promise<string | null> {
    if (!this.#enabled) return null;

    try {
      const safeReason = sanitizeFileSlug(reason, 'snapshot');
      const rawNowTs = this.#now();
      const tsMs =
        Number.isFinite(rawNowTs) && Math.abs(rawNowTs) <= 8_640_000_000_000_000 ? rawNowTs : Date.now();

      if (this.#dumpCooldownMs > 0) {
        const lastReasonTs = this.#lastDumpByReason.get(safeReason);
        if (lastReasonTs !== undefined && tsMs >= lastReasonTs && tsMs - lastReasonTs < this.#dumpCooldownMs) {
          return null;
        }
        this.#lastDumpByReason.set(safeReason, tsMs);
      }

      const snapshot = this.#buildSnapshotWithTimestamp(reason, dumpCtx, tsMs);

      this.#dumpSeq += 1;
      const isoSafe = new Date(tsMs).toISOString().replace(/[:.]/g, '-');
      const paddedSeq = String(this.#dumpSeq).padStart(6, '0');

      const entityPart = this.#entitySlug !== '' ? `-${this.#entitySlug}` : '';
      const filePath = join(this.dumpDir, `${isoSafe}-${paddedSeq}${entityPart}-${safeReason}.json`);
      const tmpPath = `${filePath}.tmp`;

      await mkdir(this.dumpDir, { recursive: true });
      try {
        await writeFile(tmpPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
        await rename(tmpPath, filePath);
      } catch (writeErr) {
        await unlink(tmpPath).catch(() => {});
        throw writeErr;
      }

      // 超过保留上限时按文件名序淘汰最旧快照，防止磁盘无界膨胀
      try {
        const dirents = await readdir(this.dumpDir, { withFileTypes: true });
        const prunePattern =
          this.#entitySlug !== ''
            ? new RegExp(
                `^\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d{3}Z-\\d{6,}-${escapeRegExp(this.#entitySlug)}-[a-zA-Z0-9_-]+\\.json$`,
              )
            : /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-\d{6,}-[a-zA-Z0-9_-]+\.json$/;
        const entries = dirents
          .filter((d) => d.isFile() && prunePattern.test(d.name))
          .map((d) => d.name)
          .sort();
        const overflow = entries.length - this.#maxDumpFiles;
        for (let i = 0; i < overflow; i += 1) {
          const oldName = entries[i];
          if (oldName === undefined) continue;
          await unlink(join(this.dumpDir, oldName)).catch(() => {});
        }
      } catch {
        // 清理旧文件失败不影响当次快照返回
      }

      return filePath;
    } catch (err) {
      this.#onError?.(err, 'dumpSnapshot');
      return null;
    }
  }

  /** 清空所有缓冲帧、事件与连续回弹状态。 */
  clear(): void {
    this.#tickWriteIdx = 0;
    this.#tickCount = 0;
    this.#autoTickSeq = 0;
    this.#eventWriteIdx = 0;
    this.#eventCount = 0;
    this.#eventSeq = 0;
    this.#consecutiveSetbacks = 0;
    this.#lastTickPos = null;

    this.#footBlocks.fill(null);
    this.#headBlocks.fill(null);
    this.#belowBlocks.fill(null);
    this.#arbiterMovementOwners.fill(null);
    this.#arbiterHandsOwners.fill(null);
    this.#arbiterViewOwners.fill(null);
    this.#suspendedSlotIds.fill(null);
    this.#handActionHolders.fill(null);
    this.#eventRing.fill(undefined);
  }

  #readTickSlot(slot: number): BlackboxTickFrame {
    const flags = this.#flags[slot] ?? 0;
    const hasOxygen = (flags & FLAG_HAS_OXYGEN) !== 0;
    return {
      tick: this.#tickNums[slot] ?? 0,
      tsMs: this.#tsMs[slot] ?? 0,
      x: this.#posX[slot] ?? 0,
      y: this.#posY[slot] ?? 0,
      z: this.#posZ[slot] ?? 0,
      vx: this.#velX[slot] ?? 0,
      vy: this.#velY[slot] ?? 0,
      vz: this.#velZ[slot] ?? 0,
      onGround: (flags & FLAG_ON_GROUND) !== 0,
      inWater: (flags & FLAG_IN_WATER) !== 0,
      oxygen: hasOxygen ? (this.#oxygen[slot] ?? 0) : null,
      footBlock: this.#footBlocks[slot] ?? 'unknown',
      headBlock: this.#headBlocks[slot] ?? 'unknown',
      belowBlock: this.#belowBlocks[slot] ?? 'unknown',
      controlMask: this.#controlMask[slot] ?? 0,
      arbiterMovementOwner: this.#arbiterMovementOwners[slot] ?? null,
      arbiterHandsOwner: this.#arbiterHandsOwners[slot] ?? null,
      arbiterViewOwner: this.#arbiterViewOwners[slot] ?? null,
      suspendedSlotId: this.#suspendedSlotIds[slot] ?? null,
      handActionHolder: this.#handActionHolders[slot] ?? null,
      handActionElapsedMs: this.#handActionElapsedMs[slot] ?? 0,
      handActionQueueLen: this.#handActionQueueLen[slot] ?? 0,
      watchdogStalledMs: this.#watchdogStalledMs[slot] ?? 0,
      unstuckLevel: this.#unstuckLevel[slot] ?? 0,
    };
  }
}
