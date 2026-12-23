/**
 * 运行时行动队列（`ActionQueue`）与关注事件监控器（`WatchEvents`）：
 *   - 支持 LLM 预先规划多步行动队列，运行时在隔离 Worker 间零思考停顿连续调度（<5ms 切换）；
 *   - 支持注册关注事件（敌对/动物/玩家靠近、聊天、受伤、低血量、低饱食、黄昏/夜晚/黎明/白天/下雨、满包/获物、本能触发、附近方块、到达位置）；
 *   - 任一关注事件触发时立即中止当前步与后续队列，记录准确进度与未完剩余步骤，并在高显著唤醒观察中拉起 LLM 介入。
 */

import type { Json as ApiJson } from '@wisp/plugin-api';
import type { McEnvironmentExtras } from '../connection/bot-session.js';
import { isEntityVisuallyPerceivable } from '../perception/entity-awareness.js';
import { createCachedBlockReader } from '../perception/local-geometry.js';
import type { InventorySummary } from '../primitives/tool-strategy.js';
import type { BodyPosition, BodyVitals, ObservedEntity } from '../primitives/types.js';
import { toVec3, type McBotLike } from '../primitives/world.js';
import { BEHAVIOR_IDENTIFIER_RE } from '../sandbox/types.js';
import { normalizeMcBlockName } from './supervisor.js';

export const MAX_ACTION_QUEUE_STEPS = 16;
export const MAX_ACTION_WATCH_EVENTS = 12;

export type ActionWatchEventKind =
  | 'hostile_nearby'
  | 'animal_nearby'
  | 'player_nearby'
  | 'player_chat'
  | 'damaged'
  | 'health_below'
  | 'food_below'
  | 'dusk'
  | 'night'
  | 'dawn'
  | 'day'
  | 'rain'
  | 'inventory_full'
  | 'item_acquired'
  | 'reflex_triggered'
  | 'block_nearby'
  | 'near_position';

export interface ActionQueueStep {
  readonly name: string;
  readonly params?: Readonly<Record<string, ApiJson>>;
  readonly label?: string;
  readonly ignoreDanger?: boolean;
}

export interface ActionWatchEventSpec {
  readonly kind: ActionWatchEventKind;
  readonly distance?: number;
  readonly threshold?: number;
  readonly species?: string;
  readonly playerName?: string;
  readonly blockName?: string;
  readonly itemName?: string;
  readonly position?: BodyPosition;
  readonly label?: string;
}

export interface ActionWatchBaseline {
  readonly timeOfDay: number | null;
  readonly isRaining: boolean;
  readonly itemCounts: ReadonlyMap<string, number>;
  readonly registeredAtMs: number;
  /** 启动队列时已在附近（<=16 格）的敌对生物初始距离，防逃跑/迎战 0 步秒自断。 */
  readonly initialHostileDistances?: ReadonlyMap<string, number>;
  /** 启动队列时已在观测范围内的玩家初始距离（key 为小写显示名），防玩家本就在旁或正在远离时 0 秒自断。 */
  readonly initialPlayerDistances?: ReadonlyMap<string, number>;
  readonly initialHealth?: number | null;
  readonly initialFood?: number | null;
}

export interface ActionWatchTriggerResult {
  readonly kind: ActionWatchEventKind;
  readonly spec: ActionWatchEventSpec;
  readonly summary: string;
  readonly detail: string;
  readonly occurredAtMs: number;
}

export interface ActionQueueStatusSnapshot {
  readonly queueId: string;
  readonly currentStepIndex: number;
  readonly totalSteps: number;
  readonly currentStep: string | null;
  readonly remainingSteps: readonly string[];
  readonly completedCount: number;
  readonly watchEvents: readonly string[];
}

const VALID_WATCH_KINDS: ReadonlySet<ActionWatchEventKind> = new Set([
  'hostile_nearby',
  'animal_nearby',
  'player_nearby',
  'player_chat',
  'damaged',
  'health_below',
  'food_below',
  'dusk',
  'night',
  'dawn',
  'day',
  'rain',
  'inventory_full',
  'item_acquired',
  'reflex_triggered',
  'block_nearby',
  'near_position',
]);

const WATCH_KIND_ALIASES: Readonly<
  Record<
    string,
    {
      readonly kind: ActionWatchEventKind;
      readonly species?: string;
      readonly distance?: number;
    }
  >
> = {
  hostile: { kind: 'hostile_nearby' },
  hostiles: { kind: 'hostile_nearby' },
  hostile_near: { kind: 'hostile_nearby' },
  hostile_close: { kind: 'hostile_nearby' },
  mob_nearby: { kind: 'hostile_nearby' },
  monster_nearby: { kind: 'hostile_nearby' },
  enemy_nearby: { kind: 'hostile_nearby' },
  danger: { kind: 'hostile_nearby' },
  creeper_nearby: { kind: 'hostile_nearby', species: 'creeper' },
  creeper_fuse: { kind: 'hostile_nearby', species: 'creeper', distance: 8 },
  creeper_close: { kind: 'hostile_nearby', species: 'creeper', distance: 8 },
  creeper: { kind: 'hostile_nearby', species: 'creeper' },
  zombie_nearby: { kind: 'hostile_nearby', species: 'zombie' },
  skeleton_nearby: { kind: 'hostile_nearby', species: 'skeleton' },
  animal: { kind: 'animal_nearby' },
  animal_near: { kind: 'animal_nearby' },
  animals_nearby: { kind: 'animal_nearby' },
  sheep_nearby: { kind: 'animal_nearby', species: 'sheep' },
  cow_nearby: { kind: 'animal_nearby', species: 'cow' },
  pig_nearby: { kind: 'animal_nearby', species: 'pig' },
  chicken_nearby: { kind: 'animal_nearby', species: 'chicken' },
  rabbit_nearby: { kind: 'animal_nearby', species: 'rabbit' },
  player: { kind: 'player_nearby' },
  player_near: { kind: 'player_nearby' },
  chat: { kind: 'player_chat' },
  chat_message: { kind: 'player_chat' },
  player_speak: { kind: 'player_chat' },
  hurt: { kind: 'damaged' },
  damage: { kind: 'damaged' },
  take_damage: { kind: 'damaged' },
  injured: { kind: 'damaged' },
  attacked: { kind: 'damaged' },
  low_hp: { kind: 'health_below' },
  hp_low: { kind: 'health_below' },
  low_health: { kind: 'health_below' },
  low_food: { kind: 'food_below' },
  food_low: { kind: 'food_below' },
  hungry: { kind: 'food_below' },
  sunset: { kind: 'dusk' },
  evening: { kind: 'dusk' },
  is_night: { kind: 'night' },
  sunrise: { kind: 'dawn' },
  morning: { kind: 'dawn' },
  is_day: { kind: 'day' },
  daytime: { kind: 'day' },
  raining: { kind: 'rain' },
  thunderstorm: { kind: 'rain' },
  bag_full: { kind: 'inventory_full' },
  full_inventory: { kind: 'inventory_full' },
  got_item: { kind: 'item_acquired' },
  item_collected: { kind: 'item_acquired' },
  reflex: { kind: 'reflex_triggered' },
  ore_nearby: { kind: 'block_nearby' },
  arrived: { kind: 'near_position' },
  reached: { kind: 'near_position' },
};

const PASSIVE_FOOD_SPECIES: ReadonlySet<string> = new Set([
  'pig',
  'cow',
  'sheep',
  'chicken',
  'rabbit',
  'mooshroom',
  'salmon',
  'cod',
]);

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function finiteOrUndefined(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
}

function trimmedOrUndefined(raw: unknown): string | undefined {
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined;
}

function parseFinitePosition(raw: unknown): BodyPosition | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const x = finiteOrUndefined(raw['x']);
  const y = finiteOrUndefined(raw['y']);
  const z = finiteOrUndefined(raw['z']);
  if (x === undefined || y === undefined || z === undefined) return undefined;
  return { x, y, z };
}

function normalizeTimeMod(timeOfDay: number | null | undefined): number | null {
  if (typeof timeOfDay !== 'number' || !Number.isFinite(timeOfDay)) return null;
  return ((timeOfDay % 24_000) + 24_000) % 24_000;
}

function normalizeItemName(raw: string): string {
  return normalizeMcBlockName(raw).toLowerCase();
}

export function normalizeActionQueueSteps(
  raw: unknown,
): { readonly ok: true; readonly steps: readonly ActionQueueStep[] } | { readonly ok: false; readonly reason: string; readonly detail: string } {
  if (!Array.isArray(raw) || raw.length === 0) {
    return {
      ok: false,
      reason: 'invalid-queue',
      detail: 'queue 须为非空数组（1–16 个步骤），每项格式为 { name, params?, label? }',
    };
  }
  if (raw.length > MAX_ACTION_QUEUE_STEPS) {
    return {
      ok: false,
      reason: 'queue-too-long',
      detail: `queue 最多支持 ${MAX_ACTION_QUEUE_STEPS} 步，当前传入 ${raw.length} 步`,
    };
  }

  const steps: ActionQueueStep[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    let rawName = '';
    let params: Readonly<Record<string, ApiJson>> | undefined;
    let label: string | undefined;
    let stepIgnoreDanger: boolean | undefined;

    if (typeof item === 'string') {
      rawName = item.trim();
    } else if (isPlainRecord(item)) {
      rawName = String(item['name'] ?? item['action'] ?? item['behavior'] ?? item['type'] ?? '').trim();
      label = trimmedOrUndefined(item['label'])?.slice(0, 60);
      if (item['ignoreDanger'] !== undefined) {
        if (typeof item['ignoreDanger'] !== 'boolean') {
          return {
            ok: false,
            reason: 'invalid-queue-step',
            detail: `queue[${i}].ignoreDanger 必须是布尔值`,
          };
        }
        stepIgnoreDanger = item['ignoreDanger'];
      }
      if (item['params'] !== undefined) {
        if (!isPlainRecord(item['params'])) {
          return {
            ok: false,
            reason: 'invalid-queue-step',
            detail: `queue[${i}].params 必须是对象`,
          };
        }
        params = JSON.parse(JSON.stringify(item['params'])) as Readonly<Record<string, ApiJson>>;
      } else {
        const flat: Record<string, ApiJson> = {};
        let hasFlat = false;
        for (const [k, v] of Object.entries(item)) {
          if (
            k === 'name' ||
            k === 'action' ||
            k === 'behavior' ||
            k === 'type' ||
            k === 'label' ||
            k === 'params' ||
            k === 'ignoreDanger'
          ) {
            continue;
          }
          if (v !== undefined) {
            flat[k] = JSON.parse(JSON.stringify(v)) as ApiJson;
            hasFlat = true;
          }
        }
        if (hasFlat) params = flat;
      }
    } else {
      return {
        ok: false,
        reason: 'invalid-queue-step',
        detail: `queue[${i}] 必须是对象或脚本名字符串`,
      };
    }

    if (!BEHAVIOR_IDENTIFIER_RE.test(rawName)) {
      return {
        ok: false,
        reason: 'invalid-behavior-name',
        detail: `queue[${i}] 行动名称 "${rawName}" 非法，须匹配 ${BEHAVIOR_IDENTIFIER_RE.source}`,
      };
    }

    steps.push({
      name: rawName,
      ...(params !== undefined ? { params } : {}),
      ...(label !== undefined ? { label } : {}),
      ...(stepIgnoreDanger !== undefined ? { ignoreDanger: stepIgnoreDanger } : {}),
    });
  }

  return { ok: true, steps };
}

export function normalizeWatchEvents(
  raw: unknown,
): { readonly ok: true; readonly watchEvents: readonly ActionWatchEventSpec[] } | { readonly ok: false; readonly reason: string; readonly detail: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, watchEvents: [] };
  }
  if (!Array.isArray(raw)) {
    return {
      ok: false,
      reason: 'invalid-watch-events',
      detail: 'watchEvents 须为事件字符串或对象数组（最多 12 项）',
    };
  }
  if (raw.length > MAX_ACTION_WATCH_EVENTS) {
    return {
      ok: false,
      reason: 'too-many-watch-events',
      detail: `watchEvents 最多注册 ${MAX_ACTION_WATCH_EVENTS} 项`,
    };
  }

  const out: ActionWatchEventSpec[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (typeof entry === 'string') {
      const m = /^([a-z0-9_]+)\s*(?:\(([^)]*)\))?$/i.exec(entry.trim());
      if (!m?.[1]) {
        return {
          ok: false,
          reason: 'invalid-watch-event',
          detail: `watchEvents[${i}] "${entry}" 格式无效`,
        };
      }
      const token = m[1].trim().toLowerCase();
      const alias = WATCH_KIND_ALIASES[token];
      const kind = alias?.kind ?? (token as ActionWatchEventKind);
      if (!VALID_WATCH_KINDS.has(kind)) {
        return {
          ok: false,
          reason: 'unsupported-watch-event',
          detail: `watchEvents[${i}] 不支持事件 "${token}"`,
        };
      }
      const arg = m[2]?.trim();
      const argNum = arg !== undefined && arg !== '' && Number.isFinite(Number(arg)) ? Number(arg) : undefined;
      out.push({
        kind,
        ...(alias?.species !== undefined ? { species: alias.species } : {}),
        ...(argNum === undefined && alias?.distance !== undefined ? { distance: alias.distance } : {}),
        ...(argNum !== undefined
          ? kind === 'health_below' || kind === 'food_below' || kind === 'inventory_full'
            ? { threshold: argNum }
            : { distance: argNum }
          : arg !== undefined && arg !== ''
            ? kind === 'block_nearby'
              ? { blockName: normalizeItemName(arg) }
              : kind === 'item_acquired'
                ? { itemName: normalizeItemName(arg) }
                : kind === 'player_chat' || kind === 'player_nearby'
                  ? { playerName: arg }
                  : { species: arg.toLowerCase() }
            : {}),
      });
      continue;
    }

    if (!isPlainRecord(entry)) {
      return {
        ok: false,
        reason: 'invalid-watch-event',
        detail: `watchEvents[${i}] 须为字符串或对象`,
      };
    }
    const rawKind = String(entry['kind'] ?? entry['event'] ?? entry['type'] ?? '').trim().toLowerCase();
    const alias = WATCH_KIND_ALIASES[rawKind];
    const kind = alias?.kind ?? (rawKind as ActionWatchEventKind);
    if (!VALID_WATCH_KINDS.has(kind)) {
      return {
        ok: false,
        reason: 'unsupported-watch-event',
        detail: `watchEvents[${i}] 不支持事件类型 "${rawKind}"`,
      };
    }

    const distance = finiteOrUndefined(entry['distance'] ?? entry['radius']);
    const threshold = finiteOrUndefined(entry['threshold'] ?? entry['below'] ?? entry['count']);
    const species = (trimmedOrUndefined(entry['species']) ?? alias?.species)?.toLowerCase();
    const playerName = trimmedOrUndefined(entry['playerName'] ?? entry['player']);
    const blockNameRaw = trimmedOrUndefined(entry['blockName'] ?? entry['block']);
    const blockName = blockNameRaw !== undefined ? normalizeItemName(blockNameRaw) : undefined;
    const itemNameRaw = trimmedOrUndefined(entry['itemName'] ?? entry['item']);
    const itemName = itemNameRaw !== undefined ? normalizeItemName(itemNameRaw) : undefined;
    const position = parseFinitePosition(entry['position']);
    const label = trimmedOrUndefined(entry['label'])?.slice(0, 60);

    const effectiveDist = distance ?? alias?.distance;
    out.push({
      kind,
      ...(effectiveDist !== undefined ? { distance: Math.max(1, Math.min(64, effectiveDist)) } : {}),
      ...(threshold !== undefined ? { threshold } : {}),
      ...(species !== undefined ? { species } : {}),
      ...(playerName !== undefined ? { playerName } : {}),
      ...(blockName !== undefined ? { blockName } : {}),
      ...(itemName !== undefined ? { itemName } : {}),
      ...(position !== undefined ? { position } : {}),
      ...(label !== undefined ? { label } : {}),
    });
  }

  return { ok: true, watchEvents: out };
}

export function formatWatchEventLabel(spec: ActionWatchEventSpec): string {
  if (spec.label) return spec.label;
  if (spec.kind === 'hostile_nearby') {
    const target = spec.species ?? '敌对生物';
    return `${target}靠近(≤${Math.round(spec.distance ?? 12)}格)`;
  }
  if (spec.kind === 'animal_nearby') {
    const target = spec.species ?? '可食动物';
    return `${target}出现(≤${Math.round(spec.distance ?? 16)}格)`;
  }
  if (spec.kind === 'player_nearby') {
    return `${spec.playerName ?? '玩家'}靠近(≤${Math.round(spec.distance ?? 16)}格)`;
  }
  if (spec.kind === 'player_chat') return spec.playerName ? `玩家${spec.playerName}说话` : '玩家发言';
  if (spec.kind === 'damaged') return '受到伤害';
  if (spec.kind === 'health_below') return `生命≤${Math.round(spec.threshold ?? 12)}`;
  if (spec.kind === 'food_below') return `饱食≤${Math.round(spec.threshold ?? 10)}`;
  if (spec.kind === 'dusk') return '黄昏降临';
  if (spec.kind === 'night') return '入夜';
  if (spec.kind === 'dawn') return '黎明破晓';
  if (spec.kind === 'day') return '天亮';
  if (spec.kind === 'rain') return '下雨/雷暴';
  if (spec.kind === 'inventory_full') return `背包快满(空位≤${Math.round(spec.threshold ?? 1)})`;
  if (spec.kind === 'item_acquired') return `获得${spec.itemName ?? '目标物品'}`;
  if (spec.kind === 'reflex_triggered') return '触发本能避险';
  if (spec.kind === 'block_nearby') return `发现${spec.blockName ?? '目标方块'}`;
  if (spec.kind === 'near_position') return '到达目标坐标';
  return spec.kind;
}

export function mergeWatchEvents(
  existing: readonly ActionWatchEventSpec[],
  incoming: readonly ActionWatchEventSpec[],
): readonly ActionWatchEventSpec[] {
  if (incoming.length === 0) return existing;
  const merged = [...existing];
  const seen = new Set(merged.map((w) => JSON.stringify(w)));
  for (const w of incoming) {
    if (merged.length >= MAX_ACTION_WATCH_EVENTS) break;
    const key = JSON.stringify(w);
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(w);
    }
  }
  return merged;
}

function watchEntityKey(e: ObservedEntity): string {
  if (typeof e.handle === 'string' && e.handle !== '') {
    return `h:${e.handle}`;
  }
  const px = e.position ? Math.round(e.position.x) : 0;
  const pz = e.position ? Math.round(e.position.z) : 0;
  return `${e.displayName.toLowerCase()}@${px},${pz}`;
}

export function captureWatchBaseline(
  extras: McEnvironmentExtras,
  inventory: InventorySummary | null,
  nowMs: number,
  snapshot?: {
    readonly observed?: readonly ObservedEntity[];
    readonly vitals?: BodyVitals | null;
  },
): ActionWatchBaseline {
  const itemCounts = new Map<string, number>();
  if (inventory !== null) {
    for (const it of inventory.items) {
      const norm = normalizeItemName(it.name);
      if (norm !== '') {
        itemCounts.set(norm, (itemCounts.get(norm) ?? 0) + it.count);
      }
    }
  }
  const initialHostileDistances = new Map<string, number>();
  const initialPlayerDistances = new Map<string, number>();
  if (Array.isArray(snapshot?.observed)) {
    for (const e of snapshot.observed) {
      if (
        e.category === 'hostileMob' &&
        typeof e.distance === 'number' &&
        Number.isFinite(e.distance) &&
        e.distance <= 16
      ) {
        initialHostileDistances.set(watchEntityKey(e), e.distance);
      } else if (
        e.category === 'player' &&
        typeof e.distance === 'number' &&
        Number.isFinite(e.distance)
      ) {
        const key = e.displayName.trim().toLowerCase();
        if (key !== '') {
          const prev = initialPlayerDistances.get(key);
          initialPlayerDistances.set(key, prev !== undefined ? Math.min(prev, e.distance) : e.distance);
        }
      }
    }
  }
  return {
    timeOfDay: normalizeTimeMod(extras.timeOfDay),
    isRaining: extras.isRaining === true,
    itemCounts,
    registeredAtMs: nowMs,
    initialHostileDistances,
    initialPlayerDistances,
    initialHealth: snapshot?.vitals?.health ?? null,
    initialFood: snapshot?.vitals?.food ?? null,
  };
}

function getInventoryItemCount(inventory: InventorySummary | null, targetName: string): number {
  if (inventory === null || targetName === '') return 0;
  let total = 0;
  for (const it of inventory.items) {
    const norm = normalizeItemName(it.name);
    if (norm === targetName || norm.includes(targetName)) {
      total += it.count;
    }
  }
  return total;
}

function findNearbyNamedBlock(
  bot: McBotLike,
  origin: BodyPosition,
  targetBlockName: string,
  maxDistance: number,
): BodyPosition | null {
  const r = Math.min(8, Math.max(2, Math.floor(maxDistance)));
  const ox = Math.floor(origin.x);
  const oy = Math.floor(origin.y);
  const oz = Math.floor(origin.z);
  for (let dist = 0; dist <= r; dist += 1) {
    for (let dy = -2; dy <= 3; dy += 1) {
      for (let dx = -dist; dx <= dist; dx += 1) {
        for (let dz = -dist; dz <= dist; dz += 1) {
          if (Math.max(Math.abs(dx), Math.abs(dz)) !== dist) continue;
          const pos = { x: ox + dx, y: oy + dy, z: oz + dz };
          let blk: ReturnType<McBotLike['blockAt']>;
          try {
            blk = bot.blockAt(toVec3(bot, pos));
          } catch {
            blk = null;
          }
          if (blk === null) continue;
          const bName = normalizeItemName(blk.name);
          if (bName === targetBlockName || (targetBlockName !== '' && bName.includes(targetBlockName))) {
            return pos;
          }
        }
      }
    }
  }
  return null;
}

export function evaluateTickWatchEvents(
  watchEvents: readonly ActionWatchEventSpec[],
  baseline: ActionWatchBaseline,
  ctx: {
    readonly vitals: BodyVitals;
    readonly extras: McEnvironmentExtras;
    readonly observed: readonly ObservedEntity[];
    readonly inventory: InventorySummary | null;
    readonly bot: McBotLike | null;
    readonly companionNames?: ReadonlySet<string>;
    readonly nowMs: number;
  },
): ActionWatchTriggerResult | null {
  if (watchEvents.length === 0) return null;

  const modTod = normalizeTimeMod(ctx.extras.timeOfDay);
  const baseTod = baseline.timeOfDay;

  for (const spec of watchEvents) {
    switch (spec.kind) {
      case 'hostile_nearby': {
        const maxDist = spec.distance ?? 12;
        const speciesFilter = spec.species?.toLowerCase();
        const selfPos = ctx.vitals.position;
        const watchReadBlock =
          ctx.bot !== null && selfPos !== null ? createCachedBlockReader(ctx.bot) : undefined;
        const hit = ctx.observed.find((e) => {
          if (e.category !== 'hostileMob') return false;
          if (e.distance !== null && e.distance > maxDist) return false;
          if (
            ctx.bot !== null &&
            selfPos !== null &&
            e.position !== null &&
            !isEntityVisuallyPerceivable(ctx.bot, selfPos, e.position, {
              bucket: 'hostile',
              dimension: ctx.extras.dimension,
              readBlock: watchReadBlock,
            })
          ) {
            return false;
          }
          if (speciesFilter !== undefined) {
            if (!e.displayName.toLowerCase().includes(speciesFilter)) return false;
          } else if (selfPos !== null && e.position !== null) {
            const verticalAbove = selfPos.y - e.position.y;
            const dLower = e.displayName.toLowerCase();
            const isGroundMelee =
              dLower.includes('creeper') ||
              dLower.includes('苦力怕') ||
              dLower.includes('zombie') ||
              dLower.includes('僵尸') ||
              dLower.includes('husk') ||
              dLower.includes('尸壳') ||
              dLower.includes('piglin') ||
              dLower.includes('猪灵');
            if (isGroundMelee && verticalAbove >= 4.5) {
              return false;
            }
          }
          // 防同怪秒自断：启动队列时已在 maxDist 内的既有敌怪，仅在 4s 后显著迫近（>=2.5格）或苦力怕骤贴脸（<=4.5格）时中断；新出现的敌怪仍立即中断
          const initDist = baseline.initialHostileDistances?.get(watchEntityKey(e));
          if (initDist !== undefined && initDist <= maxDist) {
            const dLower = e.displayName.toLowerCase();
            const isCreeper = dLower.includes('creeper') || dLower.includes('苦力怕');
            const creeperClosedIn = isCreeper && initDist > 6 && e.distance !== null && e.distance <= 4.5;
            const laterApproached =
              ctx.nowMs - baseline.registeredAtMs >= 4_000 &&
              e.distance !== null &&
              e.distance <= initDist - 2.5;
            if (!creeperClosedIn && !laterApproached) {
              return false;
            }
          }
          return true;
        });
        if (hit !== undefined) {
          const dStr = hit.distance !== null ? `（约 ${Math.round(hit.distance)} 格）` : '';
          return {
            kind: 'hostile_nearby',
            spec,
            summary: `发现敌对生物 ${hit.displayName}${dStr}`,
            detail: `关注的危险条件「${formatWatchEventLabel(spec)}」已触发：${hit.displayName}${dStr}`,
            occurredAtMs: ctx.nowMs,
          };
        }
        break;
      }
      case 'animal_nearby': {
        const maxDist = spec.distance ?? 16;
        const speciesFilter = spec.species?.toLowerCase();
        const hit = ctx.observed.find((e) => {
          const isAnimalCat = e.category === 'passive' || e.category === 'animal';
          const nameLower = e.displayName.toLowerCase();
          if (!isAnimalCat && !PASSIVE_FOOD_SPECIES.has(nameLower)) return false;
          if (e.distance !== null && e.distance > maxDist) return false;
          if (speciesFilter !== undefined) {
            return nameLower.includes(speciesFilter);
          }
          return true;
        });
        if (hit !== undefined) {
          const dStr = hit.distance !== null ? `（约 ${Math.round(hit.distance)} 格）` : '';
          return {
            kind: 'animal_nearby',
            spec,
            summary: `附近出现动物 ${hit.displayName}${dStr}`,
            detail: `关注的「${formatWatchEventLabel(spec)}」已触发：附近出现 ${hit.displayName}${dStr}`,
            occurredAtMs: ctx.nowMs,
          };
        }
        break;
      }
      case 'player_nearby': {
        const maxDist = spec.distance ?? 16;
        const nameFilter = spec.playerName?.toLowerCase();
        const hit = ctx.observed.find((e) => {
          if (e.category !== 'player') return false;
          if (e.distance !== null && e.distance > maxDist) return false;
          const pKey = e.displayName.trim().toLowerCase();
          if (nameFilter !== undefined) {
            if (!(e.displayName.toLowerCase() === nameFilter || e.displayName.toLowerCase().includes(nameFilter))) {
              return false;
            }
          } else {
            if (e.isSpectator === true || e.gamemode === 'spectator') return false;
            if (ctx.companionNames?.has(pKey) === true) return false;
          }
          const initDist = baseline.initialPlayerDistances?.get(pKey);
          if (initDist !== undefined && initDist <= maxDist) {
            const approachedCloseLater =
              initDist > 5 &&
              ctx.nowMs - baseline.registeredAtMs >= 4_000 &&
              e.distance !== null &&
              e.distance <= Math.min(5, initDist - 3.5);
            if (!approachedCloseLater) {
              return false;
            }
          }
          return true;
        });
        if (hit !== undefined) {
          const dStr = hit.distance !== null ? `（约 ${Math.round(hit.distance)} 格）` : '';
          return {
            kind: 'player_nearby',
            spec,
            summary: `玩家 ${hit.displayName} 靠近${dStr}`,
            detail: `关注的「${formatWatchEventLabel(spec)}」已触发：玩家 ${hit.displayName} 进入范围内${dStr}`,
            occurredAtMs: ctx.nowMs,
          };
        }
        break;
      }
      case 'health_below': {
        const limit = spec.threshold ?? 12;
        if (typeof ctx.vitals.health === 'number' && ctx.vitals.health <= limit) {
          if (
            baseline.initialHealth !== undefined &&
            baseline.initialHealth !== null &&
            baseline.initialHealth <= limit &&
            ctx.vitals.health >= baseline.initialHealth - 0.5
          ) {
            break;
          }
          return {
            kind: 'health_below',
            spec,
            summary: `生命值降至 ${ctx.vitals.health.toFixed(1)}/20`,
            detail: `生命值降至 ${ctx.vitals.health.toFixed(1)}（阈值 ≤${limit}）`,
            occurredAtMs: ctx.nowMs,
          };
        }
        break;
      }
      case 'food_below': {
        const limit = spec.threshold ?? 10;
        if (typeof ctx.vitals.food === 'number' && ctx.vitals.food <= limit) {
          if (
            baseline.initialFood !== undefined &&
            baseline.initialFood !== null &&
            baseline.initialFood <= limit &&
            ctx.vitals.food >= baseline.initialFood - 0.5
          ) {
            break;
          }
          return {
            kind: 'food_below',
            spec,
            summary: `饱食度降至 ${ctx.vitals.food}/20`,
            detail: `饱食度降至 ${ctx.vitals.food}（阈值 ≤${limit}）`,
            occurredAtMs: ctx.nowMs,
          };
        }
        break;
      }
      case 'dusk': {
        if (modTod !== null && modTod >= 12_500 && modTod < 13_500) {
          const wasAlreadyDuskOrNight = baseTod !== null && baseTod >= 12_500 && baseTod < 23_000;
          if (!wasAlreadyDuskOrNight) {
            return {
              kind: 'dusk',
              spec,
              summary: '太阳落山天色转暗',
              detail: '太阳快沉下去了，天色明显暗下来',
              occurredAtMs: ctx.nowMs,
            };
          }
        }
        break;
      }
      case 'night': {
        if (modTod !== null && modTod >= 13_000 && modTod < 23_000) {
          const wasAlreadyNight = baseTod !== null && baseTod >= 13_000 && baseTod < 23_000;
          if (!wasAlreadyNight) {
            return {
              kind: 'night',
              spec,
              summary: '夜幕降临',
              detail: '天色已黑进入夜晚',
              occurredAtMs: ctx.nowMs,
            };
          }
        }
        break;
      }
      case 'dawn': {
        const isDawnNow = modTod !== null && (modTod >= 23_000 || modTod < 1_500);
        const wasNightAtStart = baseTod === null || (baseTod >= 13_000 && baseTod < 23_000);
        if (isDawnNow && wasNightAtStart) {
          return {
            kind: 'dawn',
            spec,
            summary: '黎明破晓',
            detail: '天快亮了，已进入黎明时段',
            occurredAtMs: ctx.nowMs,
          };
        }
        break;
      }
      case 'day': {
        const isDayNow = modTod !== null && modTod >= 0 && modTod < 12_000;
        const wasNonDayAtStart = baseTod === null || baseTod >= 12_000;
        if (isDayNow && wasNonDayAtStart) {
          return {
            kind: 'day',
            spec,
            summary: '白天来临',
            detail: '天亮进入白天',
            occurredAtMs: ctx.nowMs,
          };
        }
        break;
      }
      case 'rain': {
        const rainingNow = ctx.extras.isRaining === true;
        if (rainingNow && !baseline.isRaining) {
          return {
            kind: 'rain',
            spec,
            summary: rainingNow && (ctx.extras.thunderState ?? 0) > 0 ? '开始打雷下雨' : '开始下雨',
            detail: '天气转为下雨/雷暴',
            occurredAtMs: ctx.nowMs,
          };
        }
        break;
      }
      case 'inventory_full': {
        const minFree = spec.threshold ?? 1;
        if (ctx.inventory !== null && ctx.inventory.emptySlots <= minFree) {
          return {
            kind: 'inventory_full',
            spec,
            summary: `背包空位仅剩 ${ctx.inventory.emptySlots} 格`,
            detail: `背包空位仅剩 ${ctx.inventory.emptySlots} 格（阈值 ≤${minFree}）`,
            occurredAtMs: ctx.nowMs,
          };
        }
        break;
      }
      case 'item_acquired': {
        if (spec.itemName && ctx.inventory !== null) {
          const cur = getInventoryItemCount(ctx.inventory, spec.itemName);
          const base = baseline.itemCounts.get(spec.itemName) ?? 0;
          if (spec.threshold !== undefined) {
            if (cur >= spec.threshold && (base < spec.threshold || cur > base)) {
              return {
                kind: 'item_acquired',
                spec,
                summary: `已获得 ${spec.itemName}×${cur}`,
                detail: `物品 ${spec.itemName} 已达到 ${cur}（目标 ${spec.threshold}）`,
                occurredAtMs: ctx.nowMs,
              };
            }
          } else if (cur > base) {
            return {
              kind: 'item_acquired',
              spec,
              summary: `获得了新的 ${spec.itemName}（现有 ${cur}）`,
              detail: `背包新增 ${spec.itemName}（${base} → ${cur}）`,
              occurredAtMs: ctx.nowMs,
            };
          }
        }
        break;
      }
      case 'block_nearby': {
        if (spec.blockName && ctx.bot !== null && ctx.vitals.position !== null) {
          const hitPos = findNearbyNamedBlock(ctx.bot, ctx.vitals.position, spec.blockName, spec.distance ?? 8);
          if (hitPos !== null) {
            return {
              kind: 'block_nearby',
              spec,
              summary: `在 (${hitPos.x},${hitPos.y},${hitPos.z}) 附近发现 ${spec.blockName}`,
              detail: `附近发现关注方块 ${spec.blockName} (${hitPos.x},${hitPos.y},${hitPos.z})`,
              occurredAtMs: ctx.nowMs,
            };
          }
        }
        break;
      }
      case 'near_position': {
        if (spec.position !== undefined && ctx.vitals.position !== null) {
          const dist = Math.hypot(
            ctx.vitals.position.x - spec.position.x,
            ctx.vitals.position.y - spec.position.y,
            ctx.vitals.position.z - spec.position.z,
          );
          if (dist <= (spec.distance ?? 4)) {
            return {
              kind: 'near_position',
              spec,
              summary: `已接近 (${Math.round(spec.position.x)},${Math.round(spec.position.y)},${Math.round(spec.position.z)})`,
              detail: `已抵达关注坐标附近（距离 ${dist.toFixed(1)} 格）`,
              occurredAtMs: ctx.nowMs,
            };
          }
        }
        break;
      }
      default:
        break;
    }
  }

  return null;
}

export function evaluateRealtimeWatchEvent(
  watchEvents: readonly ActionWatchEventSpec[],
  event:
    | {
        readonly kind: 'player_chat';
        readonly speaker: string;
        readonly text: string;
        readonly isCompanion?: boolean;
        readonly isSpectator?: boolean;
        readonly nowMs: number;
      }
    | {
        readonly kind: 'damaged';
        readonly sourceName: string | null;
        readonly nowMs: number;
      }
    | {
        readonly kind: 'reflex_triggered';
        readonly channelId: string;
        readonly sourceClass: string;
        readonly nowMs: number;
      },
): ActionWatchTriggerResult | null {
  if (watchEvents.length === 0) return null;

  for (const spec of watchEvents) {
    if (event.kind === 'player_chat' && spec.kind === 'player_chat') {
      if (spec.playerName !== undefined) {
        const spLower = event.speaker.toLowerCase();
        const wantLower = spec.playerName.toLowerCase();
        if (spLower !== wantLower && !spLower.includes(wantLower)) continue;
      } else if (event.isCompanion === true || event.isSpectator === true) {
        continue;
      }
      const preview = event.text.length > 60 ? `${event.text.slice(0, 60)}…` : event.text;
      return {
        kind: 'player_chat',
        spec,
        summary: `${event.speaker} 在公屏说：${preview}`,
        detail: `玩家 ${event.speaker} 发言：「${preview}」`,
        occurredAtMs: event.nowMs,
      };
    }

    if (event.kind === 'damaged' && spec.kind === 'damaged') {
      const srcNote = event.sourceName ? `（来源：${event.sourceName}）` : '';
      return {
        kind: 'damaged',
        spec,
        summary: `行动期间受到伤害${srcNote}`,
        detail: `行动期间受到伤害${srcNote}`,
        occurredAtMs: event.nowMs,
      };
    }

    if (event.kind === 'reflex_triggered' && spec.kind === 'reflex_triggered') {
      return {
        kind: 'reflex_triggered',
        spec,
        summary: `触发本能避险（${event.channelId}）`,
        detail: `触发本能避险通道 ${event.channelId}`,
        occurredAtMs: event.nowMs,
      };
    }
  }

  return null;
}
