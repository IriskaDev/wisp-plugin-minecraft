/**
 * 纯内存玩家视线 Raycast（3D DDA 体素步进 + 实体 AABB 相交检测）。
 *
 * 纪律：
 *   - 零网络请求、零异步等待，纯同步内存计算（单次 < 0.1ms）；
 *   - 仅在入站玩家聊天观测（`character-runtime.ts`）中按需调用，严禁注入 `mc-world-view` 持久上下文；
 *   - 视线向量约定与 `character-runtime.ts` `findPlayer` 保持完全一致：
 *     `yaw = finite(headYaw) ? headYaw : yaw`, `pitch = finite(pitch) ? pitch : 0`,
 *     `dx = -sin(yaw) * cos(pitch)`, `dy = sin(pitch)`, `dz = -cos(yaw) * cos(pitch)`；
 *   - 潜行/蹲下眼高取 `1.27`，站立取 `1.62`；忽略 `air` / `cave_air` / `void_air` 等气态方块并排除说话者自身。
 */

import { Vec3 } from 'vec3';
import {
  classifyMcEntity,
  type BotEntityLike,
  type BotLike,
} from '../connection/bot-session.js';
import {
  formatMcReadableName,
  sanitizeMcSingleLineText,
} from './narrative.js';
import {
  parseBoolBlockProp,
  parseIntBlockProp,
  readRawBlockProps,
  readSignBlockText,
} from '../primitives/block-meta.js';
import { formatCompassShortCn } from './local-geometry.js';
import { normalizeMcBlockName } from '../runtime/supervisor.js';

export const DEFAULT_PLAYER_GAZE_MAX_DISTANCE = 40;
export const PLAYER_EYE_HEIGHT_STANDING = 1.62;
export const PLAYER_EYE_HEIGHT_SNEAKING = 1.27;
export const PLAYER_EYE_HEIGHT_SWIMMING = 0.40;
export const PLAYER_EYE_HEIGHT_SLEEPING = 0.20;

const AIR_BLOCK_NAMES: ReadonlySet<string> = new Set([
  'air',
  'cave_air',
  'void_air',
  '',
]);

const FLUID_PASS_THROUGH_BLOCKS: ReadonlySet<string> = new Set([
  'water',
  'flowing_water',
]);

const ALWAYS_PASS_THROUGH_BLOCKS: ReadonlySet<string> = new Set([
  'short_grass',
  'tall_grass',
  'grass',
  'fern',
  'large_fern',
  'dead_bush',
  'dandelion',
  'poppy',
  'blue_orchid',
  'allium',
  'azure_bluet',
  'red_tulip',
  'orange_tulip',
  'white_tulip',
  'pink_tulip',
  'oxeye_daisy',
  'cornflower',
  'lily_of_the_valley',
  'wither_rose',
  'sunflower',
  'lilac',
  'rose_bush',
  'peony',
  'pink_petals',
  'torchflower',
  'torch',
  'wall_torch',
  'soul_torch',
  'soul_wall_torch',
  'redstone_torch',
  'redstone_wall_torch',
  'vine',
  'glow_lichen',
  'light',
  'structure_void',
  'seagrass',
  'tall_seagrass',
  'kelp',
  'kelp_plant',
  'sugar_cane',
  'cobweb',
  'web',
  'rail',
  'powered_rail',
  'detector_rail',
  'activator_rail',
  'bubble_column',
]);

const SKIP_GAZE_ENTITY_NAMES: ReadonlySet<string> = new Set([
  'experience_orb',
  'area_effect_cloud',
  'marker',
  'text_display',
  'item_display',
  'block_display',
]);

export interface PlayerGazePoint {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export type PlayerGazeHit =
  | {
      readonly kind: 'block';
      readonly blockName: string;
      readonly displayName: string;
      readonly position: PlayerGazePoint;
      readonly distance: number;
      readonly signText?: string;
      readonly signTextUntrusted?: true;
      readonly summary: string;
      readonly text: string;
    }
  | {
      readonly kind: 'entity';
      readonly entityId: string | null;
      readonly entityName: string;
      readonly displayName: string;
      readonly position: PlayerGazePoint;
      readonly distance: number;
      readonly summary: string;
      readonly text: string;
    }
  | {
      readonly kind: 'miss';
      readonly distance: number;
      readonly missReason?: 'sky' | 'out_of_range' | 'unloaded';
      readonly summary: string;
      readonly text: string;
    };

export interface PlayerGazeRaycastOptions {
  readonly maxDistance?: number;
  readonly excludeEntity?: BotEntityLike | null;
  readonly excludeEntityId?: number | string | null;
  readonly excludeSpeakerName?: string | null;
  readonly preferBodyYaw?: boolean;
}

interface BlockReadResult {
  readonly name?: unknown;
  readonly boundingBox?: unknown;
}

type BlockReaderFn = (pos: Vec3) => BlockReadResult | null | undefined;

interface BotWithOptionalBlockAt extends BotLike {
  readonly blockAt?: BlockReaderFn;
}

function readFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed !== '' ? trimmed : null;
}

function readMetaSlot(meta: unknown, idx: number): unknown {
  if (meta === null || meta === undefined || typeof meta !== 'object') return undefined;
  if (Array.isArray(meta)) return meta[idx];
  return (meta as Record<string, unknown>)[String(idx)];
}

function extractChatMessageText(value: unknown): string | null {
  if (typeof value === 'string') {
    const s = sanitizeMcSingleLineText(value);
    return s !== '' ? s : null;
  }
  if (value !== null && typeof value === 'object') {
    const toStr = Reflect.get(value, 'toString');
    if (typeof toStr === 'function') {
      try {
        const rendered = (toStr as () => unknown).call(value);
        if (typeof rendered === 'string' && rendered !== '[object Object]') {
          const s = sanitizeMcSingleLineText(rendered);
          if (s !== '') return s;
        }
      } catch {
        /* ignore */
      }
    }
    const json = Reflect.get(value, 'json');
    if (json !== null && json !== undefined && typeof json === 'object') {
      const text = Reflect.get(json, 'text');
      if (typeof text === 'string') {
        const s = sanitizeMcSingleLineText(text);
        if (s !== '') return s;
      }
    }
  }
  return null;
}

function resolveRegistryItemName(bot: BotLike | null | undefined, itemId: number): string | null {
  if (bot === null || bot === undefined || typeof bot !== 'object') return null;
  const registry = Reflect.get(bot as object, 'registry');
  if (registry === null || registry === undefined || typeof registry !== 'object') return null;
  const items = Reflect.get(registry, 'items');
  if (items === null || items === undefined || typeof items !== 'object') return null;
  const entry = (items as Record<string, unknown>)[String(itemId)];
  if (entry === null || entry === undefined || typeof entry !== 'object') return null;
  const name = Reflect.get(entry, 'name');
  return typeof name === 'string' && name.trim() !== '' ? name.trim() : null;
}

function isDroppedItemEntity(ent: BotEntityLike, safeEntityName?: string): boolean {
  const nameNorm = normalizeMcBlockName(safeEntityName ?? ent.name ?? '');
  if (nameNorm === 'item' || ent.kind === 'Drops') return true;
  return false;
}

function isInteractiveEmptyBlock(normName: string): boolean {
  if (
    normName === 'lever' ||
    normName === 'tripwire_hook' ||
    normName === 'snow' ||
    normName === 'wheat' ||
    normName === 'carrots' ||
    normName === 'potatoes' ||
    normName === 'beetroots' ||
    normName === 'nether_wart' ||
    normName === 'sweet_berry_bush' ||
    normName === 'torchflower_crop' ||
    normName === 'pitcher_crop'
  ) {
    return true;
  }
  return normName.endsWith('_button') || normName.endsWith('_pressure_plate');
}

function isTransparentGazeBlock(normName: string, blk: BlockReadResult): boolean {
  if (
    normName === 'glass' ||
    normName === 'glass_pane' ||
    normName === 'tinted_glass' ||
    normName.endsWith('_glass') ||
    normName.endsWith('_glass_pane')
  ) {
    return true;
  }
  if (normName.endsWith('_door') || normName.endsWith('_trapdoor') || normName.endsWith('_fence_gate')) {
    const props = readRawBlockProps(blk);
    const openVal = props ? parseBoolBlockProp(props['open']) : null;
    if (openVal === true) return true;
  }
  return false;
}

function isEntitySneaking(ent: BotEntityLike): boolean {
  if (ent.crouching === true) return true;
  const rec = ent as unknown as Record<string, unknown>;
  if (rec['sneaking'] === true || rec['isSneaking'] === true) return true;
  if (readMetaSlot(rec['metadata'], 6) === 5) return true;
  return false;
}

function readPlayerEyeHeight(ent: BotEntityLike): number {
  const rec = ent as unknown as Record<string, unknown>;
  const pose = readMetaSlot(rec['metadata'], 6);
  if (rec['isSleeping'] === true || pose === 2) {
    return PLAYER_EYE_HEIGHT_SLEEPING;
  }
  if (
    rec['swimming'] === true ||
    rec['elytraFlying'] === true ||
    rec['isGliding'] === true ||
    pose === 1 ||
    pose === 3 ||
    pose === 4
  ) {
    return PLAYER_EYE_HEIGHT_SWIMMING;
  }
  if (isEntitySneaking(ent)) {
    return PLAYER_EYE_HEIGHT_SNEAKING;
  }
  return PLAYER_EYE_HEIGHT_STANDING;
}

function resolveSubBlockMaxHeight(normName: string, blk: BlockReadResult): number | null {
  const props = readRawBlockProps(blk);
  if (normName === 'snow') {
    const layers = parseIntBlockProp(props?.['layers']);
    if (layers === null || layers <= 1) return 0;
    return Math.min(1, layers * 0.125);
  }
  if (normName.endsWith('_carpet') || normName === 'moss_carpet' || normName === 'pale_moss_carpet') {
    return 0.0625;
  }
  if (normName === 'slab' || normName.endsWith('_slab')) {
    const t = props?.['type'];
    if (t === 'bottom' || t === undefined) return 0.5;
    return null;
  }
  if (normName === 'bed' || normName.endsWith('_bed')) {
    return 0.5625;
  }
  if (normName === 'chest' || normName === 'trapped_chest' || normName === 'ender_chest') {
    return 0.875;
  }
  return null;
}

interface SignLocalBox {
  readonly minX: number;
  readonly minY: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly maxZ: number;
}

function resolveSignSubBox(normName: string, blk: BlockReadResult): SignLocalBox {
  const props = readRawBlockProps(blk);
  const facing = typeof props?.['facing'] === 'string' ? props['facing'].toLowerCase() : null;
  if (normName.endsWith('_wall_hanging_sign')) {
    if (facing === 'east' || facing === 'west') {
      return { minX: 0.375, minY: 0, minZ: 0.0625, maxX: 0.625, maxY: 1, maxZ: 0.9375 };
    }
    if (facing === 'north' || facing === 'south') {
      return { minX: 0.0625, minY: 0, minZ: 0.375, maxX: 0.9375, maxY: 1, maxZ: 0.625 };
    }
    return { minX: 0.125, minY: 0, minZ: 0.125, maxX: 0.875, maxY: 1, maxZ: 0.875 };
  }
  if (normName === 'wall_sign' || normName.endsWith('_wall_sign')) {
    if (facing === 'south') return { minX: 0, minY: 0.25, minZ: 0, maxX: 1, maxY: 0.78125, maxZ: 0.125 };
    if (facing === 'north') return { minX: 0, minY: 0.25, minZ: 0.875, maxX: 1, maxY: 0.78125, maxZ: 1 };
    if (facing === 'east') return { minX: 0, minY: 0.25, minZ: 0, maxX: 0.125, maxY: 0.78125, maxZ: 1 };
    if (facing === 'west') return { minX: 0.875, minY: 0.25, minZ: 0, maxX: 1, maxY: 0.78125, maxZ: 1 };
    return { minX: 0.125, minY: 0.25, minZ: 0.125, maxX: 0.875, maxY: 0.78125, maxZ: 0.875 };
  }
  if (normName.endsWith('_hanging_sign')) {
    const rot = parseIntBlockProp(props?.['rotation']);
    if (rot === 0 || rot === 8) {
      return { minX: 0.0625, minY: 0, minZ: 0.4375, maxX: 0.9375, maxY: 1, maxZ: 0.5625 };
    }
    if (rot === 4 || rot === 12) {
      return { minX: 0.4375, minY: 0, minZ: 0.0625, maxX: 0.5625, maxY: 1, maxZ: 0.9375 };
    }
    return { minX: 0.125, minY: 0, minZ: 0.125, maxX: 0.875, maxY: 1, maxZ: 0.875 };
  }
  return { minX: 0.25, minY: 0, minZ: 0.25, maxX: 0.75, maxY: 1, maxZ: 0.75 };
}

function isEntityGazeSkipped(ent: BotEntityLike): boolean {
  const norm = normalizeMcBlockName(ent.name ?? ent.displayName ?? '');
  if (norm !== '' && SKIP_GAZE_ENTITY_NAMES.has(norm)) return true;
  if (ent.type === 'player' || classifyMcEntity(ent) === 'player') {
    const gm = (ent as unknown as Record<string, unknown>)['gamemode'];
    if (gm === 'spectator' || gm === 3) return true;
  }
  return false;
}

function resolveEntityGazeLabel(
  bot: BotLike,
  ent: BotEntityLike,
  isPlayer: boolean,
  safeEntityName: string,
): string {
  if (isPlayer) return safeEntityName;
  const rec = ent as unknown as Record<string, unknown>;
  const getDroppedItem = rec['getDroppedItem'];
  if (isDroppedItemEntity(ent, safeEntityName)) {
    if (typeof getDroppedItem === 'function') {
      try {
        const dropped = (getDroppedItem as () => unknown).call(ent);
        if (dropped && typeof dropped === 'object') {
          const itemName = (dropped as Record<string, unknown>)['name'];
          const count = (dropped as Record<string, unknown>)['count'];
          if (typeof itemName === 'string' && itemName.trim() !== '') {
            const cn = sanitizeMcSingleLineText(formatMcReadableName(itemName, 'item'));
            const cntSuffix = typeof count === 'number' && count > 1 ? `×${Math.floor(count)}` : '';
            return `掉落物 ${cn}${cntSuffix}`;
          }
        }
      } catch {
        /* ignore */
      }
    }
    const itemSlot = readMetaSlot(rec['metadata'], 8);
    if (itemSlot && typeof itemSlot === 'object') {
      const slotRec = itemSlot as Record<string, unknown>;
      const itemId = slotRec['itemId'];
      const n = slotRec['name'];
      const rawCount = slotRec['itemCount'] ?? slotRec['count'];
      const cntSuffix =
        typeof rawCount === 'number' && Number.isFinite(rawCount) && rawCount > 1
          ? `×${Math.floor(rawCount)}`
          : '';
      if (typeof n === 'string' && n.trim() !== '') {
        return `掉落物 ${sanitizeMcSingleLineText(formatMcReadableName(n, 'item'))}${cntSuffix}`;
      }
      if (typeof itemId === 'number' && Number.isFinite(itemId)) {
        const regName = resolveRegistryItemName(bot, itemId);
        if (regName !== null) {
          return `掉落物 ${sanitizeMcSingleLineText(formatMcReadableName(regName, 'item'))}${cntSuffix}`;
        }
        return '掉落物';
      }
    }
  }
  if (safeEntityName === 'item_frame' || safeEntityName === 'glow_item_frame') {
    const held = readMetaSlot(rec['metadata'], 8);
    if (held && typeof held === 'object') {
      const heldRec = held as Record<string, unknown>;
      const directName = heldRec['name'];
      const itemId = heldRec['itemId'];
      const resolvedName =
        typeof directName === 'string' && directName.trim() !== ''
          ? directName.trim()
          : typeof itemId === 'number' && Number.isFinite(itemId)
            ? resolveRegistryItemName(bot, itemId)
            : null;
      if (resolvedName !== null) {
        return `${sanitizeMcSingleLineText(formatMcReadableName(safeEntityName, 'entity'))}(${sanitizeMcSingleLineText(formatMcReadableName(resolvedName, 'item'))})`;
      }
    }
  }
  let customName: string | null = null;
  const getCustomName = rec['getCustomName'];
  if (typeof getCustomName === 'function') {
    try {
      const res = (getCustomName as () => unknown).call(ent);
      customName = extractChatMessageText(res);
    } catch {
      /* ignore */
    }
  }
  if (!customName) {
    customName = extractChatMessageText(rec['customName']);
  }
  const base = sanitizeMcSingleLineText(formatMcReadableName(safeEntityName, 'entity')) || safeEntityName;
  return customName ? `${base}「${customName}」` : base;
}

function readEntityDimensions(ent: BotEntityLike): { readonly halfWidth: number; readonly height: number } {
  const rec = ent as unknown as Record<string, unknown>;
  const rawWidth = readFiniteNumber(rec['width']);
  const rawHeight = readFiniteNumber(rec['height']);
  const isItem = isDroppedItemEntity(ent);
  const width = rawWidth !== null && rawWidth > 0 ? rawWidth : isItem ? 0.5 : 0.6;
  const defaultHeight = isItem ? 0.5 : isEntitySneaking(ent) ? 1.5 : 1.8;
  const height = rawHeight !== null && rawHeight > 0 ? rawHeight : defaultHeight;
  return { halfWidth: width * 0.5, height };
}

function intersectRayAabb(
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
  maxDist: number,
): number | null {
  let tMin = 0;
  let tMax = maxDist;

  if (Math.abs(dx) < 1e-12) {
    if (ox < minX || ox > maxX) return null;
  } else {
    const inv = 1 / dx;
    let t1 = (minX - ox) * inv;
    let t2 = (maxX - ox) * inv;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
    }
    if (t1 > tMin) tMin = t1;
    if (t2 < tMax) tMax = t2;
    if (tMin > tMax) return null;
  }

  if (Math.abs(dy) < 1e-12) {
    if (oy < minY || oy > maxY) return null;
  } else {
    const inv = 1 / dy;
    let t1 = (minY - oy) * inv;
    let t2 = (maxY - oy) * inv;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
    }
    if (t1 > tMin) tMin = t1;
    if (t2 < tMax) tMax = t2;
    if (tMin > tMax) return null;
  }

  if (Math.abs(dz) < 1e-12) {
    if (oz < minZ || oz > maxZ) return null;
  } else {
    const inv = 1 / dz;
    let t1 = (minZ - oz) * inv;
    let t2 = (maxZ - oz) * inv;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
    }
    if (t1 > tMin) tMin = t1;
    if (t2 < tMax) tMax = t2;
    if (tMin > tMax) return null;
  }

  if (tMax < 0 || tMin > maxDist) return null;
  return tMin >= 0 ? tMin : tMax;
}

function matchesSpeakerEntity(
  ent: BotEntityLike,
  speakerEntity: BotEntityLike | null | undefined,
  speakerId: string | null,
  speakerLower: string,
): boolean {
  if (speakerEntity !== null && speakerEntity !== undefined && ent === speakerEntity) {
    return true;
  }
  if (
    speakerId !== null &&
    ent.id !== undefined &&
    ent.id !== null &&
    String(ent.id) === speakerId
  ) {
    return true;
  }
  if (speakerLower !== '' && (ent.type === 'player' || classifyMcEntity(ent) === 'player')) {
    const candidates = [ent.username, ent.name, ent.displayName];
    for (const c of candidates) {
      if (typeof c === 'string' && c.trim().toLowerCase() === speakerLower) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 从当前 `bot.players` / `bot.entities` 定位指定说话者实体（纯内存、不排除非自身实体）。
 */
export function resolveSpeakerEntity(
  bot: BotLike | null | undefined,
  speakerName: string,
): BotEntityLike | null {
  if (bot === null || bot === undefined) return null;
  const trimmed = speakerName.trim();
  if (trimmed === '') return null;
  const lower = trimmed.toLowerCase();

  try {
    const rawSelfId = bot.entity?.id;
    const selfId = rawSelfId !== undefined && rawSelfId !== null ? rawSelfId : undefined;
    const selfEntity = bot.entity;
    const players = bot.players;
    if (players !== null && players !== undefined && typeof players === 'object') {
      const direct = Object.hasOwn(players, trimmed)
        ? (players[trimmed] as { readonly username?: unknown; readonly entity?: unknown } | null | undefined)
        : undefined;
      if (
        direct !== null &&
        direct !== undefined &&
        direct.entity !== null &&
        typeof direct.entity === 'object' &&
        direct.entity !== selfEntity &&
        (selfId === undefined || (direct.entity as BotEntityLike).id !== selfId)
      ) {
        return direct.entity as BotEntityLike;
      }
      for (const p of Object.values(players)) {
        if (p === null || p === undefined) continue;
        const pRec = p as { readonly username?: unknown; readonly entity?: unknown };
        if (
          typeof pRec.username === 'string' &&
          pRec.username.trim().toLowerCase() === lower &&
          pRec.entity !== null &&
          typeof pRec.entity === 'object' &&
          pRec.entity !== selfEntity &&
          (selfId === undefined || (pRec.entity as BotEntityLike).id !== selfId)
        ) {
          return pRec.entity as BotEntityLike;
        }
      }
    }

    const entities = bot.entities;
    if (entities !== null && entities !== undefined && typeof entities === 'object') {
      for (const ent of Object.values(entities)) {
        if (ent === null || ent === undefined) continue;
        if (ent === selfEntity) continue;
        if (selfId !== undefined && ent.id === selfId) continue;
        if (ent.type !== 'player' && classifyMcEntity(ent) !== 'player') continue;
        const candidates = [ent.username, ent.name, ent.displayName];
        for (const c of candidates) {
          if (typeof c === 'string' && c.trim().toLowerCase() === lower) {
            return ent;
          }
        }
      }
    }
  } catch {
    return null;
  }

  return null;
}

/**
 * 基于当前内存方块与实体快照执行单次 3D DDA + AABB 视线 Raycast。
 * 若玩家或世界几何信息不可用则安全返回 `null`。
 */
export function raycastPlayerGaze(
  bot: BotLike | null | undefined,
  playerEntity: BotEntityLike | null | undefined,
  options: PlayerGazeRaycastOptions = {},
): PlayerGazeHit | null {
  if (bot === null || bot === undefined || playerEntity === null || playerEntity === undefined) {
    return null;
  }

  const pos = playerEntity.position;
  if (pos === null || pos === undefined) return null;
  const px = readFiniteNumber(pos.x);
  const py = readFiniteNumber(pos.y);
  const pz = readFiniteNumber(pos.z);
  if (px === null || py === null || pz === null) return null;

  const yaw = options.preferBodyYaw === true
    ? (readFiniteNumber(playerEntity.yaw) ?? readFiniteNumber(playerEntity.headYaw))
    : (readFiniteNumber(playerEntity.headYaw) ?? readFiniteNumber(playerEntity.yaw));
  if (yaw === null) return null;
  const pitch = readFiniteNumber(playerEntity.pitch) ?? 0;

  const cosPitch = Math.cos(pitch);
  const rawDx = -Math.sin(yaw) * cosPitch;
  const rawDy = Math.sin(pitch);
  const rawDz = -Math.cos(yaw) * cosPitch;
  const dirLen = Math.hypot(rawDx, rawDy, rawDz);
  if (!Number.isFinite(dirLen) || dirLen <= 1e-9) return null;

  const dx = rawDx / dirLen;
  const dy = rawDy / dirLen;
  const dz = rawDz / dirLen;

  const rawMax = readFiniteNumber(options.maxDistance);
  const maxDistance =
    rawMax !== null && rawMax > 0
      ? Math.min(128, rawMax)
      : DEFAULT_PLAYER_GAZE_MAX_DISTANCE;

  const rawBot = bot as BotWithOptionalBlockAt;
  const blockAtFn = typeof rawBot.blockAt === 'function' ? rawBot.blockAt.bind(rawBot) : null;
  const entitiesMap =
    bot.entities !== null && bot.entities !== undefined && typeof bot.entities === 'object'
      ? bot.entities
      : null;

  const excludeEnt = options.excludeEntity === undefined ? playerEntity : options.excludeEntity;
  const excludeId =
    options.excludeEntityId !== undefined && options.excludeEntityId !== null
      ? String(options.excludeEntityId)
      : excludeEnt !== null && excludeEnt.id !== undefined && excludeEnt.id !== null
        ? String(excludeEnt.id)
        : null;
  const excludeName = options.excludeSpeakerName ?? playerEntity.username ?? playerEntity.name ?? '';
  const speakerLower = excludeName.trim().toLowerCase();

  let hasCandidateEntity = false;
  if (entitiesMap !== null) {
    for (const ent of Object.values(entitiesMap)) {
      if (ent === null || ent === undefined) continue;
      if (matchesSpeakerEntity(ent, excludeEnt, excludeId, speakerLower)) continue;
      const epos = ent.position;
      if (
        epos !== null &&
        epos !== undefined &&
        readFiniteNumber(epos.x) !== null &&
        readFiniteNumber(epos.y) !== null &&
        readFiniteNumber(epos.z) !== null
      ) {
        hasCandidateEntity = true;
        break;
      }
    }
  }

  if (blockAtFn === null && !hasCandidateEntity) {
    return null;
  }

  const eyeHeight = readPlayerEyeHeight(playerEntity);
  const ox = px;
  const oy = py + eyeHeight;
  const oz = pz;

  // 1. 纯内存 3D DDA 体素遍历
  let blockHit: Extract<PlayerGazeHit, { readonly kind: 'block' }> | null = null;
  let waterFallbackHit: Extract<PlayerGazeHit, { readonly kind: 'block' }> | null = null;
  let sawNullChunk = false;
  if (blockAtFn !== null) {
    let vx = Math.floor(ox);
    let vy = Math.floor(oy);
    let vz = Math.floor(oz);

    // 与 intersectRayAabb 保持一致的方向死区，避免正交朝向的三方舍入微噪声触发负向整格偏移
    const DIR_EPS = 1e-12;
    const stepX = dx > DIR_EPS ? 1 : dx < -DIR_EPS ? -1 : 0;
    const stepY = dy > DIR_EPS ? 1 : dy < -DIR_EPS ? -1 : 0;
    const stepZ = dz > DIR_EPS ? 1 : dz < -DIR_EPS ? -1 : 0;

    // 当射线起点恰好落在负向体素整数边界上时，射线立即进入相邻低一格体素
    let shiftedNegBoundary = false;
    if (stepX < 0 && ox === vx) {
      vx -= 1;
      shiftedNegBoundary = true;
    }
    if (stepY < 0 && oy === vy) {
      vy -= 1;
      shiftedNegBoundary = true;
    }
    if (stepZ < 0 && oz === vz) {
      vz -= 1;
      shiftedNegBoundary = true;
    }

    const tDeltaX = stepX !== 0 ? Math.abs(1 / dx) : Number.POSITIVE_INFINITY;
    const tDeltaY = stepY !== 0 ? Math.abs(1 / dy) : Number.POSITIVE_INFINITY;
    const tDeltaZ = stepZ !== 0 ? Math.abs(1 / dz) : Number.POSITIVE_INFINITY;

    let tMaxX =
      stepX > 0
        ? (vx + 1 - ox) / dx
        : stepX < 0
          ? (ox - vx) / -dx
          : Number.POSITIVE_INFINITY;
    let tMaxY =
      stepY > 0
        ? (vy + 1 - oy) / dy
        : stepY < 0
          ? (oy - vy) / -dy
          : Number.POSITIVE_INFINITY;
    let tMaxZ =
      stepZ > 0
        ? (vz + 1 - oz) / dz
        : stepZ < 0
          ? (oz - vz) / -dz
          : Number.POSITIVE_INFINITY;

    let t = 0;
    const maxSteps = Math.ceil(maxDistance * 3) + 8;

    for (let iter = 0; iter < maxSteps; iter += 1) {
      let blk: BlockReadResult | null | undefined;
      try {
        blk = blockAtFn(new Vec3(vx, vy, vz));
      } catch {
        blk = null;
      }
      const nextT = Math.min(tMaxX, tMaxY, tMaxZ);
      const tVoxelExit = Math.min(maxDistance, nextT);

      if (blk === null || blk === undefined) {
        sawNullChunk = true;
      } else if (typeof blk.name === 'string') {
        const rawName = blk.name;
        if (!AIR_BLOCK_NAMES.has(rawName)) {
          const normName = normalizeMcBlockName(rawName);
          const isSignBlock =
            normName === 'sign' ||
            normName === 'wall_sign' ||
            normName.endsWith('_sign') ||
            normName.endsWith('_hanging_sign');
          const isAlwaysTransparent =
            ALWAYS_PASS_THROUGH_BLOCKS.has(normName) ||
            isTransparentGazeBlock(normName, blk) ||
            (blk.boundingBox === 'empty' &&
              !FLUID_PASS_THROUGH_BLOCKS.has(normName) &&
              !isSignBlock &&
              !isInteractiveEmptyBlock(normName));
          const isFluid = FLUID_PASS_THROUGH_BLOCKS.has(normName);

          if (!AIR_BLOCK_NAMES.has(normName) && !isAlwaysTransparent) {
            if (isFluid) {
              const skipSelfWater = iter === 0 && !shiftedNegBoundary;
              if (!skipSelfWater && waterFallbackHit === null) {
                const readable = sanitizeMcSingleLineText(formatMcReadableName(normName, 'block'));
                const displayName = readable !== '' ? readable : normName;
                const summary = `${displayName} @(${vx}, ${vy}, ${vz})`;
                waterFallbackHit = {
                  kind: 'block',
                  blockName: normName,
                  displayName,
                  position: { x: vx, y: vy, z: vz },
                  distance: t,
                  summary,
                  text: `玩家此刻视线看向：${summary}`,
                };
              }
            } else {
              const subMaxH = resolveSubBlockMaxHeight(normName, blk);
              let hitSubBlock = true;
              let hitDistance = t;
              if (subMaxH !== null) {
                if (subMaxH <= 0) {
                  hitSubBlock = false;
                } else {
                  const y0 = oy + t * dy - vy;
                  const y1 = oy + tVoxelExit * dy - vy;
                  if (Math.min(y0, y1) > subMaxH) {
                    hitSubBlock = false;
                  }
                }
              } else if (isSignBlock) {
                const sb = resolveSignSubBox(normName, blk);
                const subHitT = intersectRayAabb(
                  ox,
                  oy,
                  oz,
                  dx,
                  dy,
                  dz,
                  vx + sb.minX,
                  vy + sb.minY,
                  vz + sb.minZ,
                  vx + sb.maxX,
                  vy + sb.maxY,
                  vz + sb.maxZ,
                  maxDistance,
                );
                if (subHitT === null || (iter === 0 && !shiftedNegBoundary && subHitT === 0)) {
                  hitSubBlock = false;
                } else {
                  hitDistance = Math.max(t, subHitT);
                }
              }
              if (hitSubBlock) {
                const readable = sanitizeMcSingleLineText(formatMcReadableName(normName, 'block'));
                const displayName = readable !== '' ? readable : normName;
                const signText = readSignBlockText(blk);
                const signSuffix = signText ? `[不可信外部牌面文本:「${sanitizeMcSingleLineText(signText)}」]` : '';
                const summary = `${displayName} @(${vx}, ${vy}, ${vz})${signSuffix}`;
                blockHit = {
                  kind: 'block',
                  blockName: normName,
                  displayName,
                  position: { x: vx, y: vy, z: vz },
                  distance: hitDistance,
                  ...(signText !== null ? { signText, signTextUntrusted: true } : {}),
                  summary,
                  text: `玩家此刻视线看向：${summary}`,
                };
                break;
              }
            }
          }
        }
      }

      if (tMaxX <= tMaxY && tMaxX <= tMaxZ) {
        vx += stepX;
        tMaxX += tDeltaX;
      } else if (tMaxY <= tMaxZ) {
        vy += stepY;
        tMaxY += tDeltaY;
      } else {
        vz += stepZ;
        tMaxZ += tDeltaZ;
      }

      if (nextT > maxDistance) break;
      t = nextT;
    }
  }

  // 2. Ray-AABB 实体相交检测（若命中非水方块则以其距离为上界，允许穿透水体命中水中/水后实体）
  let bestEntityHit: Extract<PlayerGazeHit, { readonly kind: 'entity' }> | null = null;
  if (entitiesMap !== null) {
    let bestEntityDist = blockHit !== null ? blockHit.distance : maxDistance;

    for (const ent of Object.values(entitiesMap)) {
      if (ent === null || ent === undefined) continue;
      if (matchesSpeakerEntity(ent, excludeEnt, excludeId, speakerLower)) continue;
      if (isEntityGazeSkipped(ent)) continue;
      const epos = ent.position;
      if (epos === null || epos === undefined) continue;
      const ex = readFiniteNumber(epos.x);
      const ey = readFiniteNumber(epos.y);
      const ez = readFiniteNumber(epos.z);
      if (ex === null || ey === null || ez === null) continue;

      const { halfWidth, height } = readEntityDimensions(ent);
      const ddx = ex - ox;
      const ddy = ey + height * 0.5 - oy;
      const ddz = ez - oz;
      const maxCenterDist = bestEntityDist + Math.hypot(halfWidth, height * 0.5, halfWidth) + 0.5;
      if (ddx * ddx + ddy * ddy + ddz * ddz > maxCenterDist * maxCenterDist) continue;

      const hitDist = intersectRayAabb(
        ox,
        oy,
        oz,
        dx,
        dy,
        dz,
        ex - halfWidth,
        ey,
        ez - halfWidth,
        ex + halfWidth,
        ey + height,
        ez + halfWidth,
        bestEntityDist,
      );
      if (hitDist === null) continue;
      if (hitDist < bestEntityDist || (blockHit === null && bestEntityHit === null && hitDist <= bestEntityDist)) {
        bestEntityDist = hitDist;
        const isPlayer = ent.type === 'player' || classifyMcEntity(ent) === 'player';
        const rawEntityName = isPlayer
          ? (readNonEmptyString(ent.username) ??
            readNonEmptyString(ent.displayName) ??
            readNonEmptyString(ent.name) ??
            '玩家')
          : (readNonEmptyString(ent.name) ?? readNonEmptyString(ent.displayName) ?? 'entity');
        const safeEntityName =
          sanitizeMcSingleLineText(rawEntityName) || (isPlayer ? '玩家' : 'entity');
        const displayName = resolveEntityGazeLabel(bot, ent, isPlayer, safeEntityName);
        const bx = Math.floor(ex);
        const by = Math.floor(ey);
        const bz = Math.floor(ez);
        const summary = `实体 ${displayName} @(${bx}, ${by}, ${bz})`;
        bestEntityHit = {
          kind: 'entity',
          entityId: ent.id !== undefined && ent.id !== null ? String(ent.id) : null,
          entityName: safeEntityName,
          displayName,
          position: { x: bx, y: by, z: bz },
          distance: hitDist,
          summary,
          text: `玩家此刻视线看向：${summary}`,
        };
      }
    }
  }

  if (bestEntityHit !== null) return bestEntityHit;
  if (blockHit !== null) return blockHit;
  if (waterFallbackHit !== null) return waterFallbackHit;

  const missReason: 'sky' | 'out_of_range' | 'unloaded' = sawNullChunk
    ? 'unloaded'
    : dy > 0.25
      ? 'sky'
      : 'out_of_range';

  return {
    kind: 'miss',
    distance: maxDistance,
    missReason,
    summary: missReason === 'sky' ? '看向天空/远方' : '未命中方块',
    text: missReason === 'sky' ? '玩家此刻视线看向：看向天空/远方' : '玩家此刻视线看向：未命中方块',
  };
}

/**
 * 便捷入口：从 `bot` 中查找说话者玩家并执行纯内存视线 Raycast。
 */
export function raycastSpeakerGazeFromBot(
  bot: BotLike | null | undefined,
  speakerName: string,
  options: Omit<PlayerGazeRaycastOptions, 'excludeEntity' | 'excludeSpeakerName'> = {},
): PlayerGazeHit | null {
  try {
    const playerEntity = resolveSpeakerEntity(bot, speakerName);
    if (playerEntity === null) return null;
    return raycastPlayerGaze(bot, playerEntity, {
      ...options,
      excludeEntity: playerEntity,
      excludeSpeakerName: speakerName,
    });
  } catch {
    return null;
  }
}

/**
 * 机器人自身正前方单条低成本视线探测（纯内存 3D DDA + AABB，默认 ≤20 格），供 `mc-world-view` 展示当前正前方目标。
 * 严禁包含 `playerGaze` 或 `视线看向` 字样（仅表示自身朝向所见）。
 */
export function formatBotForwardSightlineLine(
  bot: BotLike | null | undefined,
  options?: { readonly maxDistance?: number },
): string | null {
  if (bot === null || bot === undefined || bot.entity === null || bot.entity === undefined) {
    return null;
  }
  const rawBot = bot as BotWithOptionalBlockAt;
  if (typeof rawBot.blockAt !== 'function') return null;

  const selfEnt = bot.entity;
  const yaw =
    readFiniteNumber(selfEnt.yaw) ?? readFiniteNumber(Reflect.get(selfEnt as object, 'headYaw'));
  if (yaw === null) return null;

  const botUsernameRaw = Reflect.get(bot as object, 'username');
  const botUsername = typeof botUsernameRaw === 'string' ? botUsernameRaw : '';
  const selfAsEntity = selfEnt as unknown as BotEntityLike;
  const hit = raycastPlayerGaze(bot, selfAsEntity, {
    maxDistance: options?.maxDistance ?? 20,
    excludeEntity: selfAsEntity,
    excludeSpeakerName: botUsername,
    preferBodyYaw: true,
  });
  if (hit === null || hit.kind === 'miss') return null;

  const dirCn = formatCompassShortCn(-Math.sin(yaw), -Math.cos(yaw));
  const dist = Math.max(1, Math.round(hit.distance));
  if (hit.kind === 'block') {
    const signSuffix = hit.signText
      ? `[不可信外部牌面文本:「${sanitizeMcSingleLineText(hit.signText)}」]`
      : '';
    return `- 正前方所见（面朝${dirCn}）：${hit.displayName}${signSuffix}（约${dist}格 @${hit.position.x},${hit.position.y},${hit.position.z}）`;
  }
  return `- 正前方所见（面朝${dirCn}）：${hit.displayName}（约${dist}格 @${hit.position.x},${hit.position.y},${hit.position.z}）`;
}

export interface GazeHotspotResult {
  readonly speakerName: string;
  readonly targetKey: string;
  readonly hit: Exclude<PlayerGazeHit, { readonly kind: 'miss' }>;
  readonly consecutiveHits: number;
}

/**
 * 轻量持久化注视热点追踪器：识别玩家连续凝视同一方块/实体的意图信号。
 */
export class GazeHotspotTracker {
  readonly #bySpeaker = new Map<
    string,
    {
      targetKey: string;
      firstAtMs: number;
      lastAtMs: number;
      count: number;
      reportedAtMs: number | null;
    }
  >();

  record(
    speakerName: string,
    hit: PlayerGazeHit | null,
    nowMs: number,
    options?: { readonly windowMs?: number; readonly cooldownMs?: number; readonly minCount?: number },
  ): GazeHotspotResult | null {
    const windowMs = options?.windowMs ?? 4_000;
    const cooldownMs = options?.cooldownMs ?? 12_000;
    const minCount = options?.minCount ?? 2;
    const speaker = sanitizeMcSingleLineText(speakerName);
    if (speaker === '' || hit === null || hit.kind === 'miss') {
      if (speaker !== '') this.#bySpeaker.delete(speaker);
      return null;
    }
    const targetKey =
      hit.kind === 'block'
        ? `b:${hit.blockName}:${hit.position.x},${hit.position.y},${hit.position.z}`
        : `e:${hit.entityId ?? hit.entityName}`;
    const prev = this.#bySpeaker.get(speaker);
    if (!prev || prev.targetKey !== targetKey || nowMs - prev.lastAtMs > windowMs) {
      this.#bySpeaker.set(speaker, {
        targetKey,
        firstAtMs: nowMs,
        lastAtMs: nowMs,
        count: 1,
        reportedAtMs: null,
      });
      return null;
    }
    prev.lastAtMs = nowMs;
    prev.count += 1;
    if (
      prev.count >= minCount &&
      (prev.reportedAtMs === null || nowMs - prev.reportedAtMs >= cooldownMs)
    ) {
      prev.reportedAtMs = nowMs;
      return {
        speakerName: speaker,
        targetKey,
        hit,
        consecutiveHits: prev.count,
      };
    }
    return null;
  }

  clear(speakerName?: string): void {
    if (typeof speakerName === 'string') {
      this.#bySpeaker.delete(sanitizeMcSingleLineText(speakerName));
      return;
    }
    this.#bySpeaker.clear();
  }
}
