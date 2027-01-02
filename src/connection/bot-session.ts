/**
 * MC 身体连接会话（mineflayer 适配实现）。
 *
 * 硬纪律：
 *   1. **断线不静默重连**：由上层 `@wisp/play` 与 `McGameAdapter` 明确管理重连与归档状态。
 *   2. **版本自动协商**：省略 / 空串 / `'auto'` 一律映射为 mineflayer 的 `version: false`。
 *   3. **断开只摘自有监听器**：先 `bot.quit()` 让 mineflayer 执行自身 `end` 清理（停止 physicsTick、
 *      释放 socket），再用 `removeListener` 逐条摘除自有监听器，严禁调用 `removeAllListeners()`。
 *   4. **Bot 级异步异常全隔离**：所有 bot 事件回调均包在 `try/catch`（含异步 Promise rejection 捕获）内，
 *      且常驻 `'error'` 监听器拦截连接/协议错误，使单实体故障仅清理本实体会话，绝不打崩同进程宿主 Node。
 *   5. **实体分类保守**：未知 `mob` 绝不推断为 `hostileMob`。
 */

import { createRequire } from 'node:module';
import { Vec3 } from 'vec3';
import type {
  BodyConnection,
  BodyPosition,
  BodyVitals,
  ConnectionState,
  Json,
  ObservedEntity,
  PlayerGameMode,
} from '../primitives/types.js';
import { emptyVitals, isValidPosition } from '../primitives/types.js';
import { extractDamageTypesFromRegistryPacket } from '../perception/dynamic-events.js';
import {
  installDoorAwarePathfinding,
  type PathfinderBotLike,
  type PathfinderModuleLike,
} from './door-movements.js';

/** MC 连接配置。 */
export interface McConnectionConfig {
  readonly host: string;
  readonly port: number;
  readonly username: string;
  /** 可选服务器版本；省略 / 空串 / `'auto'` 表示自动协商。 */
  readonly version?: string;
  /** 离线模式（一期仅支持离线模式）。 */
  readonly offlineMode: boolean;
  /** 最大视野距离。 */
  readonly viewDistance: number;
}

/** 只读环境补充信息（手持工具耐久、昼夜时刻、天气、睡眠与维度）。 */
export interface McEnvironmentExtras {
  readonly heldItem: {
    readonly name: string;
    readonly count: number;
    readonly durabilityUsed: number | null;
    readonly maxDurability: number | null;
  } | null;
  readonly timeOfDay: number | null;
  readonly day: number | null;
  readonly isRaining?: boolean;
  readonly thunderState?: number;
  readonly isSleeping?: boolean;
  readonly dimension?: string | null;
}

/** 实体最小可读形状。 */
export interface BotEntityLike {
  readonly id: number;
  readonly name: string | null;
  readonly username?: string | null;
  readonly displayName?: string | null;
  readonly type: string | null;
  readonly kind: string | null;
  readonly position: { x: number; y: number; z: number };
  readonly yaw?: number;
  readonly headYaw?: number;
  readonly pitch?: number;
  readonly crouching?: boolean;
  readonly onGround?: boolean;
  readonly isInWater?: boolean;
  readonly isInLava?: boolean;
  readonly isInWeb?: boolean;
  readonly equipment?: readonly unknown[];
  readonly heldItem?: { readonly name?: string | null; readonly count?: number | null } | null;
  readonly health?: number;
  readonly maxHealth?: number;
  readonly oxygenLevel?: number;
  /** MC 实体元数据数组/字典（1.21.1 掉落物载荷位于索引 8）。 */
  readonly metadata?: readonly unknown[] | Record<number, unknown> | null;
  /** prismarine-entity 掉落物解码方法；仅在 metadata[8] 非空时调用。 */
  readonly getDroppedItem?: () => { readonly name?: string | null; readonly count?: number | null } | null;
  /** 离线测试替身可直接提供的掉落物名。 */
  readonly itemName?: string | null;
  /** 离线测试替身可直接提供的掉落物数量。 */
  readonly itemCount?: number | null;
  /** 可选玩家实时游戏模式（0/1/2/3 或字符串）。 */
  readonly gamemode?: number | string | null;
}

/** 归一化 Minecraft 玩家游戏模式（0=生存 / 1=创造 / 2=冒险 / 3=旁观）。 */
export function normalizePlayerGamemode(raw: unknown): PlayerGameMode | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const code = Math.floor(raw);
    if (code === 0) return 'survival';
    if (code === 1) return 'creative';
    if (code === 2) return 'adventure';
    if (code === 3) return 'spectator';
    return null;
  }
  if (typeof raw === 'string') {
    const t = raw.trim().toLowerCase();
    if (t === '0' || t === 'survival') return 'survival';
    if (t === '1' || t === 'creative') return 'creative';
    if (t === '2' || t === 'adventure') return 'adventure';
    if (t === '3' || t === 'spectator') return 'spectator';
  }
  return null;
}

/** mineflayer 的最小可测抽象接口（便于单测注入替身）。 */
export interface BotLike {
  readonly entity: {
    readonly id?: number;
    readonly position: { x: number; y: number; z: number };
    readonly velocity?: { readonly x?: number; readonly y?: number; readonly z?: number } | null;
    readonly yaw: number;
    readonly pitch: number;
    readonly onGround?: boolean;
    readonly isInWater?: boolean;
    readonly isInLava?: boolean;
    readonly isInWeb?: boolean;
    readonly equipment?: readonly unknown[];
    readonly oxygenLevel?: number;
  } | null;
  readonly health: number | null;
  readonly food: number | null;
  readonly physics: { gravity: boolean } | null;
  readonly oxygenLevel?: number | null;
  readonly experience?: { readonly level?: number; readonly points?: number; readonly progress?: number } | null;
  readonly effects?: Readonly<Record<string, unknown>> | null;
  readonly inventory?: {
    readonly slots?: readonly unknown[];
    readonly items?: () => readonly unknown[];
  } | null;
  readonly world?: unknown;
  readonly entities: Record<string, BotEntityLike | null>;
  readonly players: Record<
    string,
    {
      readonly username: string;
      readonly gamemode?: number | string | null;
      readonly entity?: BotEntityLike | null;
    } | null
  >;
  readonly heldItem?: {
    readonly name?: string | null;
    readonly count?: number;
    readonly durabilityUsed?: number;
    readonly maxDurability?: number;
  } | null;
  readonly time?: {
    readonly timeOfDay?: number;
    readonly day?: number;
  } | null;
  readonly isRaining?: boolean;
  readonly thunderState?: number;
  readonly isSleeping?: boolean;
  readonly spawnPoint?: { readonly x: number; readonly y: number; readonly z: number } | null;
  readonly game?: {
    readonly dimension?: string | null;
  } | null;
  once(event: string, cb: (...args: unknown[]) => void): void;
  on(event: string, cb: (...args: unknown[]) => void): void;
  removeAllListeners?(): void;
  removeListener(event: string, cb: (...args: unknown[]) => void): void;
  end?(reason?: string): void;
  quit(reason?: string): void;
}

/** 创建 bot 的工厂函数（生产由 mineflayer 实现，测试可注入替身）。 */
export type BotFactory = (config: McConnectionConfig) => Promise<BotLike>;

/** 连接会话附加选项（异常隔离回调等）。 */
export interface McConnectionOptions {
  /** 单实体 bot 错误或事件回调异常的隔离通知钩子（抛错同样被捕获）。 */
  readonly onIsolatedError?: (err: unknown, context: string) => void;
}

/** 世界身份指纹采集输入（来自协议包 hashedSeed、出生点与维度）。 */
export interface WorldIdentitySeed {
  readonly hashedSeed: string | null;
  readonly spawnPoint: BodyPosition | null;
  readonly dimension: string | null;
}

interface OwnEventTarget {
  on(event: string, cb: (...args: unknown[]) => void): void;
  removeListener?(event: string, cb: (...args: unknown[]) => void): void;
  off?(event: string, cb: (...args: unknown[]) => void): void;
}

interface RegisteredBotListener {
  readonly target: OwnEventTarget;
  readonly event: string;
  readonly wrapped: (...args: unknown[]) => void;
}

const protocolCompatBots = new WeakSet<object>();
const botCapturedHashedSeeds = new WeakMap<object, string>();
const botCapturedDamageTypes = new WeakMap<object, ReadonlyMap<number, string>>();

/** 记录 MC 1.20.5+/1.21.1 `registry_data` 下发的 `minecraft:damage_type` 动态映射。 */
export function recordCapturedDamageTypePacket(bot: object | null | undefined, packet: unknown): boolean {
  if (bot === null || bot === undefined || typeof bot !== 'object') return false;
  const parsed = extractDamageTypesFromRegistryPacket(packet);
  if (parsed === null) return false;
  botCapturedDamageTypes.set(bot, parsed);
  return true;
}

/** 读取当前会话在登录/切换维期间捕获到的 `damage_type` 动态 ID 表。 */
export function getCapturedDamageTypes(
  bot: object | null | undefined,
): ReadonlyMap<number, string> | null {
  if (bot === null || bot === undefined || typeof bot !== 'object') return null;
  return botCapturedDamageTypes.get(bot) ?? null;
}

interface ProtocolClientLike {
  readonly state?: unknown;
  readonly protocolVersion?: unknown;
  write?: (name: string, params: Record<string, unknown>) => unknown;
  on?: (ev: string, cb: (...args: unknown[]) => void) => void;
  removeListener?: (ev: string, cb: (...args: unknown[]) => void) => void;
  off?: (ev: string, cb: (...args: unknown[]) => void) => void;
}

function readClientFromBot(bot: BotLike | null | undefined): ProtocolClientLike | null {
  if (bot === null || bot === undefined || typeof bot !== 'object') return null;
  const client = Reflect.get(bot as object, '_client');
  if (client === null || client === undefined || typeof client !== 'object') return null;
  return client as ProtocolClientLike;
}

function normalizeHashedSeed(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'bigint') {
    return raw.toString(10);
  }
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? String(Math.trunc(raw)) : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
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
    return null;
  }
  if (typeof raw === 'object') {
    const valueOfFn = (raw as { valueOf?: () => unknown }).valueOf;
    if (typeof valueOfFn === 'function') {
      try {
        const val = valueOfFn.call(raw);
        if (typeof val === 'bigint') {
          return val.toString(10);
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

/** 从 MC 协议 `login` / `respawn` 包中安全提取 `hashedSeed`（兼容 1.20.5+ `worldState` 与旧版直出字段）。 */
export function extractHashedSeedFromPacket(packet: unknown): string | null {
  if (packet === null || packet === undefined || typeof packet !== 'object' || Array.isArray(packet)) {
    return null;
  }
  const rec = packet as Record<string, unknown>;
  const direct = normalizeHashedSeed(rec['hashedSeed']);
  if (direct !== null) return direct;
  const worldState = rec['worldState'];
  if (worldState !== null && worldState !== undefined && typeof worldState === 'object' && !Array.isArray(worldState)) {
    return normalizeHashedSeed((worldState as Record<string, unknown>)['hashedSeed']);
  }
  return null;
}

function readSpawnPointFromBot(bot: BotLike | null | undefined): BodyPosition | null {
  if (bot === null || bot === undefined || typeof bot !== 'object') return null;
  const sp = bot.spawnPoint;
  if (sp === null || sp === undefined || typeof sp !== 'object') return null;
  const candidate: BodyPosition = { x: sp.x, y: sp.y, z: sp.z };
  return isValidPosition(candidate) ? candidate : null;
}

function readDimensionFromBot(bot: BotLike | null | undefined): string | null {
  if (bot === null || bot === undefined || typeof bot !== 'object') return null;
  const rawDim = bot.game?.dimension;
  return typeof rawDim === 'string' && rawDim.trim() !== '' ? rawDim.trim() : null;
}

/** 纯函数：从 bot 当前内存状态与建连期捕获记录中读取世界指纹种子输入。 */
export function readWorldIdentitySeedFromBot(bot: BotLike | null | undefined): WorldIdentitySeed {
  if (bot === null || bot === undefined || typeof bot !== 'object') {
    return { hashedSeed: null, spawnPoint: null, dimension: null };
  }
  const client = readClientFromBot(bot);
  const gameObj = bot.game !== null && bot.game !== undefined && typeof bot.game === 'object' ? (bot.game as object) : null;
  const hashedSeed =
    normalizeHashedSeed(Reflect.get(bot as object, 'hashedSeed')) ??
    (gameObj !== null ? normalizeHashedSeed(Reflect.get(gameObj, 'hashedSeed')) : null) ??
    (client !== null ? normalizeHashedSeed(Reflect.get(client as object, 'hashedSeed')) : null) ??
    botCapturedHashedSeeds.get(bot as object) ??
    null;
  return {
    hashedSeed,
    spawnPoint: readSpawnPointFromBot(bot),
    dimension: readDimensionFromBot(bot),
  };
}

/** 读取 bot 当前协商到的 MC 协议号（未知返回 null）。 */
export function resolveBotProtocolVersion(bot: BotLike | null | undefined): number | null {
  if (bot === null || bot === undefined || typeof bot !== 'object') return null;
  const direct = Reflect.get(bot as object, 'protocolVersion');
  if (typeof direct === 'number' && Number.isFinite(direct)) {
    return Math.floor(direct);
  }
  const client = readClientFromBot(bot);
  const fromClient = client !== null ? client.protocolVersion : undefined;
  if (typeof fromClient === 'number' && Number.isFinite(fromClient)) {
    return Math.floor(fromClient);
  }
  return null;
}

function isTickEndVersionString(rawVersion: unknown): boolean {
  if (typeof rawVersion !== 'string') return false;
  const m = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(rawVersion.trim());
  if (m === null) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = m[3] !== undefined ? Number(m[3]) : 0;
  if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) return false;
  if (major >= 26 && major < 100) return true;
  if (major > 1) return true;
  if (major === 1 && minor > 21) return true;
  return major === 1 && minor === 21 && patch >= 2;
}

/**
 * 判定连接会话是否处于 MC 1.21.2+ / 协议 >= 768 需要补发 `tick_end` 的版本范围。
 * 缺省协议信息的测试替身一律返回 `false`，保证零副作用。
 */
export function requiresClientTickEndPacket(bot: BotLike | null | undefined): boolean {
  if (bot === null || bot === undefined || typeof bot !== 'object') return false;
  const supportFeature = Reflect.get(bot as object, 'supportFeature');
  if (typeof supportFeature === 'function') {
    try {
      if ((supportFeature as (feature: string) => unknown).call(bot, 'sendsClientTickEndPacket') === true) {
        return true;
      }
    } catch {
      /* 忽略异常，继续检查协议号与版本号 */
    }
  }
  const pv = resolveBotProtocolVersion(bot);
  if (pv !== null && pv >= 768) return true;
  const versionStr = Reflect.get(bot as object, 'version');
  return isTickEndVersionString(versionStr);
}

/**
 * 若当前 bot 属于 >= 1.21.2 / 协议 >= 768 且底层 `_client` 处于 `play` 态并支持 `write`，
 * 安全发送一次 `tick_end` 心跳结束包；对不支持或 mock bot 零副作用。
 */
export function emitClientTickEndIfNeeded(
  bot: BotLike | null | undefined,
  onIsolatedError?: (err: unknown, context: string) => void,
): boolean {
  if (!requiresClientTickEndPacket(bot)) return false;
  const client = readClientFromBot(bot);
  if (client === null || typeof client.write !== 'function') return false;
  if (typeof client.state === 'string' && client.state !== 'play') return false;
  try {
    client.write('tick_end', {});
    return true;
  } catch (err) {
    try {
      onIsolatedError?.(err, 'protocol:tick_end');
    } catch {
      /* 忽略上报异常 */
    }
    return false;
  }
}

/**
 * 在连接层挂载跨版本发包兼容钩子（幂等；当前覆盖 >= 1.21.2 / 协议 >= 768 的 `tick_end` 安全发送）。
 * 对不具备协议特征或缺少 `_client.write` 的 mock bot 完全零副作用。
 */
export function installProtocolPacketCompat(
  bot: BotLike | null | undefined,
  onIsolatedError?: (err: unknown, context: string) => void,
): { readonly installed: boolean; readonly uninstall: () => void } {
  const noop = { installed: false, uninstall: (): void => {} } as const;
  if (bot === null || bot === undefined || typeof bot !== 'object') return noop;
  if (protocolCompatBots.has(bot as object)) return noop;
  if (!requiresClientTickEndPacket(bot)) return noop;
  const client = readClientFromBot(bot);
  if (client === null || typeof client.write !== 'function') return noop;
  if (typeof bot.on !== 'function' || typeof bot.removeListener !== 'function') return noop;

  protocolCompatBots.add(bot as object);

  const onPhysicsTick = (): void => {
    emitClientTickEndIfNeeded(bot, onIsolatedError);
  };
  const uninstall = (): void => {
    protocolCompatBots.delete(bot as object);
    try {
      bot.removeListener('physicsTick', onPhysicsTick);
    } catch {
      /* 忽略摘除异常 */
    }
    try {
      bot.removeListener('end', uninstall);
    } catch {
      /* 忽略摘除异常 */
    }
  };

  bot.on('physicsTick', onPhysicsTick);
  bot.once?.('end', uninstall);
  return { installed: true, uninstall };
}

/**
 * 将配置中的 `version` 映射为 mineflayer 识别的参数。
 * 省略 / 空串 / `'auto'` 一律返回 `false` 触发自动版本协商。
 */
export function resolveMineflayerVersion(version: string | undefined | null): string | false {
  if (version === undefined || version === null) return false;
  const trimmed = String(version).trim();
  if (trimmed === '' || trimmed.toLowerCase() === 'auto') return false;
  return trimmed;
}

const VEHICLE_SYNC_PATCHED = new WeakSet<object>();

/**
 * 修补 Mineflayer 1.21.1 的两个载具同步上游 Bug：
 *   1. `set_passengers` 仅在 `passengers.includes(bot.entity.id)` 时更新，下船时服务端发的是“不含自己 ID 的剩余乘客列表”，
 *      导致 `bot.vehicle` 永不清空、旧乘客滞留 `vehicle.passengers`、`'dismount'` 永不触发；
 *   2. `entities.js` 误把 `entityGone` 监听绑在 `bot._client` 上（实际只有 `bot` 触发 `entityGone`），船被破坏/卸载时也清不掉 `bot.vehicle`。
 */
export function installVehiclePassengerSyncPatch(bot: unknown): void {
  if (bot === null || bot === undefined || typeof bot !== 'object') return;
  const botObj = bot as Record<string, unknown>;
  if (VEHICLE_SYNC_PATCHED.has(botObj)) return;
  VEHICLE_SYNC_PATCHED.add(botObj);

  const emitOnBot = (event: string, ...args: unknown[]): void => {
    const fn = botObj['emit'];
    if (typeof fn === 'function') {
      try {
        (fn as (...a: unknown[]) => unknown).call(botObj, event, ...args);
      } catch {
        /* 忽略监听器异常 */
      }
    }
  };

  const readEntityId = (ent: unknown): number | null => {
    if (ent === null || ent === undefined || typeof ent !== 'object') return null;
    const id = Reflect.get(ent as object, 'id');
    return typeof id === 'number' && Number.isFinite(id) ? Math.trunc(id) : null;
  };

  const syncBotPosToVehicle = (vehicle: unknown): void => {
    if (vehicle === null || vehicle === undefined || typeof vehicle !== 'object') return;
    const vehPos = Reflect.get(vehicle as object, 'position');
    if (vehPos === null || vehPos === undefined || typeof vehPos !== 'object') return;
    const vx = Reflect.get(vehPos as object, 'x');
    const vy = Reflect.get(vehPos as object, 'y');
    const vz = Reflect.get(vehPos as object, 'z');
    if (
      typeof vx !== 'number' || !Number.isFinite(vx) ||
      typeof vy !== 'number' || !Number.isFinite(vy) ||
      typeof vz !== 'number' || !Number.isFinite(vz)
    ) {
      return;
    }
    const selfEnt = botObj['entity'];
    if (selfEnt === null || selfEnt === undefined || typeof selfEnt !== 'object') return;
    const selfPos = Reflect.get(selfEnt as object, 'position');
    const targetY = vy + 0.3;
    try {
      if (selfPos !== null && selfPos !== undefined && typeof selfPos === 'object') {
        const setFn = Reflect.get(selfPos as object, 'set');
        if (typeof setFn === 'function') {
          (setFn as (x: number, y: number, z: number) => void).call(selfPos, vx, targetY, vz);
          return;
        }
        (selfPos as Record<string, unknown>)['x'] = vx;
        (selfPos as Record<string, unknown>)['y'] = targetY;
        (selfPos as Record<string, unknown>)['z'] = vz;
      } else {
        (selfEnt as Record<string, unknown>)['position'] = { x: vx, y: targetY, z: vz };
      }
    } catch {
      /* ignore readonly proxy */
    }
  };

  const fromNotchianYawRad = (deg: number): number => {
    const TWO_PI = Math.PI * 2;
    return (((Math.PI - (deg * Math.PI) / 180) % TWO_PI) + TWO_PI) % TWO_PI;
  };

  const detachBotVehicle = (expectedVehicleId?: number | null): void => {
    const curVeh = botObj['vehicle'];
    if (curVeh === null || curVeh === undefined || typeof curVeh !== 'object') return;
    const curVehId = readEntityId(curVeh);
    if (expectedVehicleId !== undefined && expectedVehicleId !== null && curVehId !== null && curVehId !== expectedVehicleId) {
      return;
    }
    const selfEnt = botObj['entity'];
    const selfId = readEntityId(selfEnt);
    const pax = Reflect.get(curVeh as object, 'passengers');
    if (Array.isArray(pax) && selfId !== null) {
      for (let i = pax.length - 1; i >= 0; i -= 1) {
        if (readEntityId(pax[i]) === selfId) pax.splice(i, 1);
      }
    }
    botObj['vehicle'] = null;
    if (selfEnt !== null && selfEnt !== undefined && typeof selfEnt === 'object') {
      try {
        (selfEnt as Record<string, unknown>)['vehicle'] = null;
      } catch {
        /* ignore */
      }
    }
    emitOnBot('dismount', curVeh);
  };

  const client = readClientFromBot(botObj as unknown as BotLike);
  if (client !== null && typeof client.on === 'function') {
    client.on('set_passengers', (packet: unknown) => {
      if (packet === null || packet === undefined || typeof packet !== 'object') return;
      const rawEntityId = Reflect.get(packet as object, 'entityId');
      const rawPassengers = Reflect.get(packet as object, 'passengers');
      if (typeof rawEntityId !== 'number' || !Number.isFinite(rawEntityId)) return;
      const vehId = Math.trunc(rawEntityId);
      const passengerIds = Array.isArray(rawPassengers)
        ? rawPassengers.filter((id): id is number => typeof id === 'number' && Number.isFinite(id)).map((id) => Math.trunc(id))
        : [];
      const passengerIdSet = new Set<number>(passengerIds);
      const entities = botObj['entities'] as Record<string, unknown> | undefined;
      const vehicle = vehId !== -1 && entities ? entities[String(vehId)] : null;

      // 清理已下船的旧乘客、去重并严格按服务端 seat 顺序重建（passengers[0] 为主驾）
      if (vehicle !== null && vehicle !== undefined && typeof vehicle === 'object') {
        const curPax = Reflect.get(vehicle as object, 'passengers');
        if (Array.isArray(curPax)) {
          const existingById = new Map<number, unknown>();
          for (const p of curPax) {
            const pid = readEntityId(p);
            if (pid === null) continue;
            if (!passengerIdSet.has(pid)) {
              if (p !== null && p !== undefined && typeof p === 'object') {
                const pVeh = Reflect.get(p as object, 'vehicle');
                if (pVeh === vehicle || readEntityId(pVeh) === vehId) {
                  try {
                    (p as Record<string, unknown>)['vehicle'] = null;
                  } catch {
                    /* ignore */
                  }
                }
              }
            } else if (!existingById.has(pid)) {
              existingById.set(pid, p);
            }
          }
          const ordered: unknown[] = [];
          const added = new Set<number>();
          for (const pid of passengerIds) {
            if (added.has(pid)) continue;
            added.add(pid);
            const entObj =
              (entities && Object.hasOwn(entities, String(pid)) ? entities[String(pid)] : undefined) ??
              existingById.get(pid);
            if (entObj !== undefined && entObj !== null && typeof entObj === 'object') {
              try {
                (entObj as Record<string, unknown>)['vehicle'] = vehicle;
              } catch {
                /* ignore */
              }
              ordered.push(entObj);
            } else {
              ordered.push({ id: pid, vehicle });
            }
          }
          curPax.length = 0;
          for (const item of ordered) curPax.push(item);
        }
      }

      // 若 bot 之前在这辆载具上，而新的乘客名单里已经没有 bot，立刻清空 bot.vehicle 并补发 dismount
      const selfId = readEntityId(botObj['entity']);
      const curBotVeh = botObj['vehicle'];
      const curBotVehId = readEntityId(curBotVeh);
      if (
        selfId !== null &&
        curBotVeh !== null &&
        curBotVeh !== undefined &&
        (curBotVeh === vehicle || (curBotVehId !== null && curBotVehId === vehId)) &&
        !passengerIdSet.has(selfId)
      ) {
        detachBotVehicle(vehId);
      } else if (selfId !== null && passengerIdSet.has(selfId) && vehicle !== null && vehicle !== undefined) {
        syncBotPosToVehicle(vehicle);
      }
    });

    client.on('vehicle_move', (packet: unknown) => {
      if (packet === null || packet === undefined || typeof packet !== 'object') return;
      const curVeh = botObj['vehicle'];
      if (curVeh === null || curVeh === undefined || typeof curVeh !== 'object') return;
      const px = Reflect.get(packet as object, 'x');
      const py = Reflect.get(packet as object, 'y');
      const pz = Reflect.get(packet as object, 'z');
      const pyaw = Reflect.get(packet as object, 'yaw');
      if (
        typeof px !== 'number' || !Number.isFinite(px) ||
        typeof py !== 'number' || !Number.isFinite(py) ||
        typeof pz !== 'number' || !Number.isFinite(pz)
      ) {
        return;
      }
      try {
        const vehPos = Reflect.get(curVeh as object, 'position');
        if (vehPos !== null && vehPos !== undefined && typeof vehPos === 'object') {
          const setFn = Reflect.get(vehPos as object, 'set');
          if (typeof setFn === 'function') {
            (setFn as (x: number, y: number, z: number) => void).call(vehPos, px, py, pz);
          } else {
            (vehPos as Record<string, unknown>)['x'] = px;
            (vehPos as Record<string, unknown>)['y'] = py;
            (vehPos as Record<string, unknown>)['z'] = pz;
          }
        } else {
          (curVeh as Record<string, unknown>)['position'] = { x: px, y: py, z: pz };
        }
        if (typeof pyaw === 'number' && Number.isFinite(pyaw)) {
          (curVeh as Record<string, unknown>)['yaw'] = fromNotchianYawRad(pyaw);
        }
      } catch {
        /* ignore readonly proxy */
      }
      syncBotPosToVehicle(curVeh);
    });
  }

  const onBot = botObj['on'];
  if (typeof onBot === 'function') {
    const register = onBot as (ev: string, fn: (...args: unknown[]) => void) => void;
    register.call(botObj, 'entityMoved', (entity: unknown) => {
      if (entity === null || entity === undefined || typeof entity !== 'object') return;
      const curBotVeh = botObj['vehicle'];
      if (curBotVeh === null || curBotVeh === undefined || typeof curBotVeh !== 'object') return;
      const movedId = readEntityId(entity);
      const curVehId = readEntityId(curBotVeh);
      if (entity === curBotVeh || (movedId !== null && curVehId !== null && movedId === curVehId)) {
        syncBotPosToVehicle(entity);
      }
    });
    register.call(botObj, 'entityGone', (entity: unknown) => {
      if (entity === null || entity === undefined || typeof entity !== 'object') return;
      const goneId = readEntityId(entity);
      const curBotVeh = botObj['vehicle'];
      if (curBotVeh === entity || (goneId !== null && readEntityId(curBotVeh) === goneId)) {
        detachBotVehicle(goneId);
      }
      const pax = Reflect.get(entity as object, 'passengers');
      if (Array.isArray(pax)) {
        for (const p of pax) {
          if (p !== null && p !== undefined && typeof p === 'object') {
            try {
              (p as Record<string, unknown>)['vehicle'] = null;
            } catch {
              /* ignore */
            }
          }
        }
        pax.length = 0;
      }
      const parentVeh = Reflect.get(entity as object, 'vehicle');
      if (parentVeh !== null && parentVeh !== undefined && typeof parentVeh === 'object') {
        const pPax = Reflect.get(parentVeh as object, 'passengers');
        if (Array.isArray(pPax)) {
          for (let i = pPax.length - 1; i >= 0; i -= 1) {
            if (pPax[i] === entity || (goneId !== null && readEntityId(pPax[i]) === goneId)) {
              pPax.splice(i, 1);
            }
          }
        }
      }
    });
    if (client !== null) {
      register.call(botObj, 'death', () => detachBotVehicle());
    }
    register.call(botObj, 'respawn', () => detachBotVehicle());
  }
}

const HOTBAR_RESPAWN_SYNC_PATCHED = new WeakSet<object>();

/**
 * 强制把本地快捷栏选中槽位同步给服务端（绕过 Mineflayer `setQuickBarSlot` 的同槽位短路）。
 *
 * MC 1.21.1 非 `keepInventory` 重生时服务端把新玩家实体重置为 0 号格且不补发 `held_item_slot`，
 * 而 Mineflayer `inventory.js` 在 `respawn` 上只清了窗口缓冲却保留了死亡前的 `bot.quickBarSlot`，
 * 导致客户端以为手持 2 号格（如床）跳过切格包、服务端实际放置 0 号格物品（如原木）。
 */
export function syncBotQuickBarSlotToServer(bot: unknown, preferredSlot?: number): number | null {
  if (bot === null || bot === undefined || typeof bot !== 'object') return null;
  const botObj = bot as Record<string, unknown>;
  const rawPreferred =
    typeof preferredSlot === 'number' && Number.isInteger(preferredSlot) && preferredSlot >= 0 && preferredSlot < 9
      ? preferredSlot
      : null;
  const rawCurrent = Reflect.get(botObj, 'quickBarSlot');
  const curValid =
    typeof rawCurrent === 'number' && Number.isInteger(rawCurrent) && rawCurrent >= 0 && rawCurrent < 9
      ? rawCurrent
      : null;
  const slot = rawPreferred ?? curValid ?? 0;

  try {
    botObj['quickBarSlot'] = slot;
  } catch {
    /* 只读代理忽略 */
  }

  const client = readClientFromBot(botObj as unknown as BotLike);
  if (client !== null && typeof client.write === 'function') {
    try {
      client.write('held_item_slot', { slotId: slot });
    } catch {
      /* 忽略断连瞬间写包失败 */
    }
  }

  const updateHeld = botObj['updateHeldItem'];
  if (typeof updateHeld === 'function') {
    try {
      (updateHeld as () => void).call(botObj);
    } catch {
      /* 忽略更新回调异常 */
    }
  }
  return slot;
}

/**
 * 修补 Mineflayer 在 `respawn`（死亡重生 / 跨维重生）后未重置 `bot.quickBarSlot` 导致与服务端失步的上游缺陷。
 */
export function installHotbarRespawnSyncPatch(bot: unknown): void {
  if (bot === null || bot === undefined || typeof bot !== 'object') return;
  const botObj = bot as Record<string, unknown>;
  if (HOTBAR_RESPAWN_SYNC_PATCHED.has(botObj)) return;
  HOTBAR_RESPAWN_SYNC_PATCHED.add(botObj);

  const client = readClientFromBot(botObj as unknown as BotLike);
  if (client !== null && typeof client.on === 'function') {
    client.on('respawn', () => {
      syncBotQuickBarSlotToServer(botObj, 0);
    });
  }

  const onBot = botObj['on'];
  if (typeof onBot === 'function') {
    const register = onBot as (ev: string, fn: (...args: unknown[]) => void) => void;
    register.call(botObj, 'respawn', () => {
      syncBotQuickBarSlotToServer(botObj, 0);
    });
  }
}

const DIGTIME_REGISTRY_PATCHED = new WeakSet<object>();
const DIGTIME_FN_PATCHED = new WeakSet<object>();
const DIGTIME_HOOKS_INSTALLED = new WeakSet<object>();

function normalizeEnchantArray(
  raw: unknown,
): readonly { readonly name: string; readonly lvl: number }[] {
  let list: readonly unknown[] = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (raw !== null && raw !== undefined && typeof raw === 'object') {
    const inner = Reflect.get(raw as object, 'enchantments');
    if (Array.isArray(inner)) {
      list = inner;
    }
  }
  const out: { readonly name: string; readonly lvl: number }[] = [];
  for (const entry of list) {
    if (entry === null || entry === undefined || typeof entry !== 'object') continue;
    const rawName = Reflect.get(entry as object, 'name');
    const rawLvl = Reflect.get(entry as object, 'lvl') ?? Reflect.get(entry as object, 'level');
    if (typeof rawName === 'string' && rawName !== '' && typeof rawLvl === 'number' && Number.isFinite(rawLvl)) {
      out.push({ name: rawName, lvl: rawLvl });
    }
  }
  return out;
}

function patchRegistryMaterials(botObj: Record<string, unknown>): void {
  const registry = botObj['registry'];
  if (registry === null || registry === undefined || typeof registry !== 'object') return;
  const regObj = registry as Record<string, unknown>;
  if (DIGTIME_REGISTRY_PATCHED.has(regObj)) return;
  const materials = regObj['materials'];
  if (materials === null || materials === undefined || typeof materials !== 'object') return;
  const matRecord = materials as Record<string, unknown>;
  const pickaxeMap = matRecord['mineable/pickaxe'];
  if (pickaxeMap === null || pickaxeMap === undefined || typeof pickaxeMap !== 'object') return;

  // Shallow-clone registry.materials instead of mutating shared minecraft-data.materials in place.
  const clonedMaterials: Record<string, unknown> = { ...matRecord };
  for (const key of Object.keys(matRecord)) {
    if (/^incorrect_for_.+_tool$/.test(key)) {
      clonedMaterials[key] = { ...(pickaxeMap as Record<string, unknown>) };
    }
  }
  regObj['materials'] = clonedMaterials;
  DIGTIME_REGISTRY_PATCHED.add(regObj);
}

function computeFallbackDigTime(botObj: Record<string, unknown>, block: unknown): number {
  if (block === null || block === undefined || typeof block !== 'object') {
    throw new Error('digTime requires a block object');
  }
  const blockDigTime = Reflect.get(block, 'digTime');
  if (typeof blockDigTime !== 'function') {
    return 0;
  }
  const heldItem = botObj['heldItem'];
  const heldType =
    heldItem !== null && heldItem !== undefined && typeof heldItem === 'object'
      ? (Reflect.get(heldItem, 'type') as number | null | undefined) ?? null
      : null;
  let enchantments =
    heldItem !== null && heldItem !== undefined && typeof heldItem === 'object'
      ? [...normalizeEnchantArray(Reflect.get(heldItem, 'enchants'))]
      : [];

  const getEquipSlot = botObj['getEquipmentDestSlot'];
  const headSlot = typeof getEquipSlot === 'function' ? (getEquipSlot as (s: string) => unknown).call(botObj, 'head') : 5;
  const inventory = botObj['inventory'];
  const slots =
    inventory !== null && inventory !== undefined && typeof inventory === 'object'
      ? Reflect.get(inventory, 'slots')
      : undefined;
  if (typeof headSlot === 'number' && Array.isArray(slots)) {
    const headItem = slots[headSlot];
    if (headItem !== null && headItem !== undefined && typeof headItem === 'object') {
      enchantments = enchantments.concat(normalizeEnchantArray(Reflect.get(headItem, 'enchants')));
    }
  }

  const game = botObj['game'];
  const creative =
    game !== null && game !== undefined && typeof game === 'object' && Reflect.get(game, 'gameMode') === 'creative';
  const getEyeBlock = botObj['_getBlockAtEyeLevel'];
  const eyeBlock = typeof getEyeBlock === 'function' ? (getEyeBlock as () => unknown).call(botObj) : null;
  const eyeName =
    eyeBlock !== null && eyeBlock !== undefined && typeof eyeBlock === 'object'
      ? String(Reflect.get(eyeBlock, 'name') ?? '')
      : '';
  const inWater = eyeName === 'water' || eyeName === 'flowing_water';
  const entity = botObj['entity'];
  const notOnGround =
    entity !== null && entity !== undefined && typeof entity === 'object'
      ? Reflect.get(entity, 'onGround') === false
      : false;
  const rawEffects =
    entity !== null && entity !== undefined && typeof entity === 'object'
      ? Reflect.get(entity, 'effects')
      : undefined;
  const effects =
    rawEffects !== null && rawEffects !== undefined && typeof rawEffects === 'object' ? rawEffects : {};

  return (
    blockDigTime as (
      t: number | null,
      c: boolean,
      w: boolean,
      a: boolean,
      e: readonly unknown[],
      eff: unknown,
    ) => number
  ).call(block, heldType, creative, inWater, notOnGround, enchantments, effects);
}

function wrapBotDigTime(botObj: Record<string, unknown>): void {
  const rawDigTime = botObj['digTime'];
  if (typeof rawDigTime !== 'function' || DIGTIME_FN_PATCHED.has(botObj)) return;
  DIGTIME_FN_PATCHED.add(botObj);
  const origDigTime = rawDigTime as (block: unknown) => number;
  botObj['digTime'] = function patchedBotDigTime(this: unknown, block: unknown): number {
    patchRegistryMaterials(botObj);
    const heldItem = botObj['heldItem'];
    const heldEnchants =
      heldItem !== null && heldItem !== undefined && typeof heldItem === 'object'
        ? Reflect.get(heldItem, 'enchants')
        : undefined;
    const getEquipSlot = botObj['getEquipmentDestSlot'];
    const headSlot = typeof getEquipSlot === 'function' ? (getEquipSlot as (s: string) => unknown).call(botObj, 'head') : 5;
    const inventory = botObj['inventory'];
    const slots =
      inventory !== null && inventory !== undefined && typeof inventory === 'object'
        ? Reflect.get(inventory, 'slots')
        : undefined;
    const headItem = typeof headSlot === 'number' && Array.isArray(slots) ? slots[headSlot] : undefined;
    const headEnchants =
      headItem !== null && headItem !== undefined && typeof headItem === 'object'
        ? Reflect.get(headItem, 'enchants')
        : undefined;
    const hasNonArrayEnchants =
      (heldEnchants !== undefined && !Array.isArray(heldEnchants)) ||
      (headEnchants !== undefined && !Array.isArray(headEnchants));
    if (!hasNonArrayEnchants) {
      try {
        return origDigTime.call(this ?? botObj, block);
      } catch (err) {
        if (!(err instanceof TypeError)) throw err;
      }
    }
    return computeFallbackDigTime(botObj, block);
  };
}

/**
 * 修补 MC 1.21.1 `minecraft-data` 将 101 种矿石/金属块误标为 `incorrect_for_*_tool`
 * 导致 `bot.digTime` 丧失镐掘加速（如铁矿 1.15s 变成 4.55s、滞空 22.5s 超时）以及 1.21.1 非数组 `enchants` 抛 TypeError 的上游缺陷。
 */
export function installDigTimeMaterialPatch(bot: unknown): void {
  if (bot === null || bot === undefined || typeof bot !== 'object') return;
  const botObj = bot as Record<string, unknown>;
  patchRegistryMaterials(botObj);
  wrapBotDigTime(botObj);

  if (!DIGTIME_HOOKS_INSTALLED.has(botObj)) {
    DIGTIME_HOOKS_INSTALLED.add(botObj);
    const onceFn = botObj['once'];
    if (typeof onceFn === 'function') {
      const registerOnce = onceFn as (ev: string, fn: (...args: unknown[]) => void) => void;
      const apply = (): void => {
        patchRegistryMaterials(botObj);
        wrapBotDigTime(botObj);
      };
      registerOnce.call(botObj, 'inject_allowed', apply);
      registerOnce.call(botObj, 'login', apply);
      registerOnce.call(botObj, 'spawn', apply);
    }
  }
}

const SCAFFOLDING_PHYSICS_HOOKS_INSTALLED = new WeakSet<object>();
const SCAFFOLDING_PHYSICS_WRAPPED = new WeakSet<object>();
const EMPTY_SHAPES: readonly (readonly number[])[] = [];
const SCAFFOLDING_TOP_COLLISION_SHAPES: readonly (readonly number[])[] = [[0, 0.875, 0, 1, 1, 1]];
const SCAFFOLDING_BOTTOM_COLLISION_SHAPES: readonly (readonly number[])[] = [[0, 0, 0, 1, 0.125, 1]];

function isScaffoldingBlockObj(block: unknown): block is Record<string, unknown> {
  if (block === null || block === undefined || typeof block !== 'object') return false;
  const rawName = Reflect.get(block as object, 'name');
  return typeof rawName === 'string' && rawName.toLowerCase() === 'scaffolding';
}

function readBlockPropsObj(block: Record<string, unknown>): Record<string, unknown> | null {
  const getProps = block['getProperties'];
  if (typeof getProps === 'function') {
    try {
      const res = (getProps as () => unknown).call(block);
      if (res !== null && res !== undefined && typeof res === 'object') {
        return res as Record<string, unknown>;
      }
    } catch {
      /* ignore getter error */
    }
  }
  const direct = block['_properties'];
  if (direct !== null && direct !== undefined && typeof direct === 'object') {
    return direct as Record<string, unknown>;
  }
  return null;
}

function isFloatingBottomScaffolding(block: Record<string, unknown>): boolean {
  const props = readBlockPropsObj(block);
  if (props === null) return false;
  const bottom = props['bottom'];
  if (bottom !== true && bottom !== 'true') return false;
  const dist = Number(props['distance'] ?? 0);
  return Number.isFinite(dist) && dist > 0;
}

function readBlockYCoord(block: Record<string, unknown>, queryPos: unknown): number | null {
  const bPos = block['position'];
  if (bPos !== null && bPos !== undefined && typeof bPos === 'object') {
    const by = Reflect.get(bPos as object, 'y');
    if (typeof by === 'number' && Number.isFinite(by)) return by;
  }
  if (queryPos !== null && queryPos !== undefined && typeof queryPos === 'object') {
    const qy = Reflect.get(queryPos as object, 'y');
    if (typeof qy === 'number' && Number.isFinite(qy)) return Math.floor(qy);
  }
  return null;
}

function makeFloorQueryPos(pos: Record<string, unknown>, dy: number): unknown {
  const flooredFn = pos['floored'];
  if (typeof flooredFn === 'function') {
    const floored = (flooredFn as () => Record<string, unknown>).call(pos);
    if (dy !== 0 && floored !== null && typeof floored === 'object' && typeof floored['offset'] === 'function') {
      return (floored['offset'] as (x: number, y: number, z: number) => unknown).call(floored, 0, dy, 0);
    }
    return floored;
  }
  const px = Number(pos['x'] ?? 0);
  const py = Number(pos['y'] ?? 0);
  const pz = Number(pos['z'] ?? 0);
  return { x: Math.floor(px), y: Math.floor(py) + dy, z: Math.floor(pz) };
}

function wrapBotScaffoldingPhysics(botObj: Record<string, unknown>): void {
  const physicsObj = botObj['physics'];
  if (physicsObj === null || physicsObj === undefined || typeof physicsObj !== 'object') return;
  if (SCAFFOLDING_PHYSICS_WRAPPED.has(physicsObj as object)) return;

  const origSimulate = Reflect.get(physicsObj as object, 'simulatePlayer');
  if (typeof origSimulate !== 'function') return;

  SCAFFOLDING_PHYSICS_WRAPPED.add(physicsObj as object);
  const simFn = origSimulate as (entity: unknown, world: unknown) => unknown;

  (physicsObj as Record<string, unknown>)['simulatePlayer'] = function patchedSimulatePlayer(
    entity: unknown,
    world: unknown,
  ): unknown {
    if (
      entity === null ||
      entity === undefined ||
      typeof entity !== 'object' ||
      world === null ||
      world === undefined ||
      typeof world !== 'object'
    ) {
      return simFn.call(this, entity, world);
    }

    const origGetBlock = Reflect.get(world as object, 'getBlock');
    if (typeof origGetBlock !== 'function') {
      return simFn.call(this, entity, world);
    }
    const getBlockFn = origGetBlock as (pos: unknown) => unknown;

    const entObj = entity as Record<string, unknown>;
    const posObj = entObj['pos'] as Record<string, unknown> | undefined;
    const startPosY =
      posObj !== null && posObj !== undefined && typeof posObj['y'] === 'number' && Number.isFinite(posObj['y'])
        ? posObj['y']
        : null;
    if (startPosY === null) {
      return simFn.call(this, entity, world);
    }

    const ctrlObj = entObj['control'] as Record<string, unknown> | undefined;
    const isSneaking = ctrlObj?.['sneak'] === true;
    const isJumping = ctrlObj?.['jump'] === true;

    const wrappedWorld = {
      getBlock(queryPos: unknown): unknown {
        const blk = getBlockFn.call(world, queryPos);
        if (!isScaffoldingBlockObj(blk)) return blk;
        const blockY = readBlockYCoord(blk, queryPos);
        if (blockY === null) return blk;
        let shapes: readonly (readonly number[])[];
        if (startPosY >= blockY + 1 - 1e-5 && !isSneaking) {
          shapes = SCAFFOLDING_TOP_COLLISION_SHAPES;
        } else if (!isSneaking && isFloatingBottomScaffolding(blk) && startPosY >= blockY - 1e-5) {
          shapes = SCAFFOLDING_BOTTOM_COLLISION_SHAPES;
        } else {
          shapes = EMPTY_SHAPES;
        }
        return Object.create(blk, {
          shapes: { value: shapes, enumerable: true, configurable: true },
        });
      },
    };

    const feetBlock = getBlockFn.call(world, makeFloorQueryPos(posObj!, 0));
    const belowBlock = getBlockFn.call(world, makeFloorQueryPos(posObj!, -1));
    const descendingInsideScaffolding =
      isSneaking &&
      !isJumping &&
      isScaffoldingBlockObj(feetBlock) &&
      (entObj['onGround'] !== true || isScaffoldingBlockObj(belowBlock));

    if (descendingInsideScaffolding && ctrlObj !== undefined && ctrlObj !== null) {
      entObj['control'] = { ...ctrlObj, sneak: false };
      try {
        return simFn.call(this, entity, wrappedWorld);
      } finally {
        entObj['control'] = ctrlObj;
      }
    }

    return simFn.call(this, entity, wrappedWorld);
  };
}

/**
 * 修补 Mineflayer / `prismarine-physics` 对 1.21.1 竹脚手架（`scaffolding`）的两个物理模拟缺陷：
 *   1. `minecraft-data` 只导出静态 7 盒外形，`prismarine-physics` 不支持 MC 原版 `ScaffoldingBlock.getCollisionShape` 的上下文碰撞，导致 bot 从地面侧面撞柱进不去；
 *   2. `prismarine-physics` 攀爬分支在 `sneak=true` 时把竖直速度钳制到 `>= 0`，与 MC 原版「潜行沿着脚手架下降」完全相反。
 */
export function installScaffoldingPhysicsPatch(bot: unknown): void {
  if (bot === null || bot === undefined || typeof bot !== 'object') return;
  const botObj = bot as Record<string, unknown>;
  wrapBotScaffoldingPhysics(botObj);

  if (!SCAFFOLDING_PHYSICS_HOOKS_INSTALLED.has(botObj)) {
    SCAFFOLDING_PHYSICS_HOOKS_INSTALLED.add(botObj);
    const onceFn = botObj['once'];
    if (typeof onceFn === 'function') {
      const registerOnce = onceFn as (ev: string, fn: (...args: unknown[]) => void) => void;
      const apply = (): void => {
        wrapBotScaffoldingPhysics(botObj);
      };
      registerOnce.call(botObj, 'inject_allowed', apply);
      registerOnce.call(botObj, 'login', apply);
      registerOnce.call(botObj, 'spawn', apply);
    }
  }
}

const SLOT_COMPONENT_PROTOCOL_PATCHED = new Set<string>();

/**
 * 修补 `minecraft-data` 1.20.5–1.21.1 `SlotComponent` 线协议定义中的两处上游字段错误（纯函数，幂等）：
 *   1. MC 1.20.5–1.21.1 的 `PotionContents.STREAM_CODEC` 仅有 `potionId` / `customColor` / `customEffects` 三字段，
 *      上游误加了 1.21.2 才引入的 `customName`，导致钓到水瓶等药水时 `set_slot` / `window_items` 解析 `PartialReadError` 整包丢弃；
 *   2. MC 1.21 / 1.21.1 的 `FoodProperties.DIRECT_STREAM_CODEC` 中 `usingConvertsTo` 为 `Optional<ItemStack>`（`['option', 'Slot']`）
 *      且 `effects[].effect` 为完整 `MobEffectInstance`（`'ItemPotionEffect'`）而非单个 `'varint'`。
 */
export function patchProtocolSlotComponentsForVersion(
  protocol: unknown,
  version: string,
): { readonly patchedPotionContents: boolean; readonly patchedFood: boolean } {
  let patchedPotionContents = false;
  let patchedFood = false;
  if (protocol === null || protocol === undefined || typeof protocol !== 'object') {
    return { patchedPotionContents, patchedFood };
  }
  const ver = version.trim();
  const stripPotionCustomName =
    ver === '1.20.5' || ver === '1.20.6' || ver === '1.21' || ver === '1.21.1';
  const fixFood121 = ver === '1.21' || ver === '1.21.1';
  if (!stripPotionCustomName && !fixFood121) {
    return { patchedPotionContents, patchedFood };
  }

  const typesObj = Reflect.get(protocol as object, 'types');
  if (typesObj === null || typesObj === undefined || typeof typesObj !== 'object') {
    return { patchedPotionContents, patchedFood };
  }
  const slotComponent = Reflect.get(typesObj as object, 'SlotComponent');
  if (!Array.isArray(slotComponent) || slotComponent[0] !== 'container' || !Array.isArray(slotComponent[1])) {
    return { patchedPotionContents, patchedFood };
  }
  const dataEntry = (slotComponent[1] as unknown[]).find(
    (entry) => entry !== null && typeof entry === 'object' && (entry as Record<string, unknown>)['name'] === 'data',
  ) as Record<string, unknown> | undefined;
  const dataType = dataEntry?.['type'];
  if (!Array.isArray(dataType) || dataType[0] !== 'switch' || dataType[1] === null || typeof dataType[1] !== 'object') {
    return { patchedPotionContents, patchedFood };
  }
  const fieldsObj = (dataType[1] as Record<string, unknown>)['fields'];
  if (fieldsObj === null || fieldsObj === undefined || typeof fieldsObj !== 'object' || Array.isArray(fieldsObj)) {
    return { patchedPotionContents, patchedFood };
  }
  const fields = fieldsObj as Record<string, unknown>;

  if (stripPotionCustomName) {
    const potionDef = fields['potion_contents'];
    if (Array.isArray(potionDef) && potionDef[0] === 'container' && Array.isArray(potionDef[1])) {
      const origList = potionDef[1] as unknown[];
      const filtered = origList.filter(
        (el) => !(el !== null && typeof el === 'object' && (el as Record<string, unknown>)['name'] === 'customName'),
      );
      if (filtered.length < origList.length) {
        fields['potion_contents'] = ['container', filtered];
        patchedPotionContents = true;
      }
    }
  }

  if (fixFood121) {
    const foodDef = fields['food'];
    if (Array.isArray(foodDef) && foodDef[0] === 'container' && Array.isArray(foodDef[1])) {
      const origList = foodDef[1] as unknown[];
      let changedFood = false;
      const nextList = origList.map((rawEl) => {
        if (rawEl === null || typeof rawEl !== 'object' || Array.isArray(rawEl)) return rawEl;
        const entry = rawEl as Record<string, unknown>;
        if (entry['name'] === 'usingConvertsTo' && entry['type'] === 'Slot') {
          changedFood = true;
          return { ...entry, type: ['option', 'Slot'] };
        }
        if (entry['name'] === 'effects' && Array.isArray(entry['type']) && entry['type'][0] === 'array') {
          const arraySpec = entry['type'][1];
          if (arraySpec !== null && typeof arraySpec === 'object' && !Array.isArray(arraySpec)) {
            const arraySpecRec = arraySpec as Record<string, unknown>;
            const innerType = arraySpecRec['type'];
            if (Array.isArray(innerType) && innerType[0] === 'container' && Array.isArray(innerType[1])) {
              let changedInner = false;
              const nextInnerFields = (innerType[1] as unknown[]).map((rawInner) => {
                if (rawInner === null || typeof rawInner !== 'object' || Array.isArray(rawInner)) return rawInner;
                const inner = rawInner as Record<string, unknown>;
                if (inner['name'] === 'effect' && inner['type'] === 'varint') {
                  changedInner = true;
                  return { ...inner, type: 'ItemPotionEffect' };
                }
                return rawInner;
              });
              if (changedInner) {
                changedFood = true;
                return {
                  ...entry,
                  type: ['array', { ...arraySpecRec, type: ['container', nextInnerFields] }],
                };
              }
            }
          }
        }
        return rawEl;
      });
      if (changedFood) {
        fields['food'] = ['container', nextList];
        patchedFood = true;
      }
    }
  }

  return { patchedPotionContents, patchedFood };
}

/**
 * 在编译 `minecraft-protocol` 序列化/反序列化缓存前，幂等修补指定 MC 版本的 `SlotComponent` 线协议错误。
 * 必须在首次 `createBot` / `createDeserializer` 之前调用。
 */
export function installSlotComponentProtocolPatch(
  versions: readonly string[] = ['1.20.5', '1.20.6', '1.21', '1.21.1'],
): readonly string[] {
  let mcDataLoader: ((version: string) => unknown) | null = null;
  try {
    const loaded = createRequire(import.meta.url)('minecraft-data');
    if (typeof loaded === 'function') {
      mcDataLoader = loaded as (version: string) => unknown;
    }
  } catch {
    return [];
  }
  if (mcDataLoader === null) return [];

  const patchedVersions: string[] = [];
  for (const rawVer of versions) {
    const ver = rawVer.trim();
    if (ver === '' || SLOT_COMPONENT_PROTOCOL_PATCHED.has(ver)) continue;
    let data: unknown;
    try {
      data = mcDataLoader(ver);
    } catch {
      continue;
    }
    if (data !== null && typeof data === 'object') {
      const protocol = Reflect.get(data as object, 'protocol');
      if (protocol !== null && typeof protocol === 'object') {
        const res = patchProtocolSlotComponentsForVersion(protocol, ver);
        if (res.patchedPotionContents || res.patchedFood) {
          patchedVersions.push(ver);
        }
      }
    }
    SLOT_COMPONENT_PROTOCOL_PATCHED.add(ver);
  }
  return patchedVersions;
}

const WINDOW_SAFETY_HOOKS_INSTALLED = new WeakSet<object>();
const WINDOW_SAFETY_LISTENERS_ATTACHED = new WeakSet<object>();
const WINDOW_CLOSE_WRAPPED = new WeakSet<object>();
const WINDOW_SAFETY_STATE = new WeakMap<
  object,
  { readonly hydrated: WeakSet<object>; readonly unhydrated: WeakSet<object> }
>();

function getWindowSafetyState(botObj: object): {
  readonly hydrated: WeakSet<object>;
  readonly unhydrated: WeakSet<object>;
} {
  let state = WINDOW_SAFETY_STATE.get(botObj);
  if (state === undefined) {
    state = { hydrated: new WeakSet<object>(), unhydrated: new WeakSet<object>() };
    WINDOW_SAFETY_STATE.set(botObj, state);
  }
  return state;
}

function isUninitializedEmptyWindowCopyRisk(
  winObj: Record<string, unknown>,
  invObj: Record<string, unknown> | null | undefined,
): boolean {
  const winSlots = winObj['slots'];
  const invSlots = invObj?.['slots'];
  if (!Array.isArray(winSlots) || !Array.isArray(invSlots)) return false;
  const winStart =
    typeof winObj['inventoryStart'] === 'number' && Number.isFinite(winObj['inventoryStart'])
      ? winObj['inventoryStart']
      : -1;
  const winEnd =
    typeof winObj['inventoryEnd'] === 'number' && Number.isFinite(winObj['inventoryEnd'])
      ? winObj['inventoryEnd']
      : -1;
  if (winStart < 0 || winEnd <= winStart) return false;
  const botStart =
    typeof invObj?.['inventoryStart'] === 'number' && Number.isFinite(invObj['inventoryStart'])
      ? invObj['inventoryStart']
      : 9;
  const slotOffset = winStart - botStart;
  const upper = Math.min(winEnd, winSlots.length);
  let hasAnyInvItem = false;
  for (let i = winStart; i < upper; i += 1) {
    if (winSlots[i] !== null && winSlots[i] !== undefined) {
      return false;
    }
    const invSlot = i - slotOffset;
    if (invSlot >= 0 && invSlot < invSlots.length && invSlots[invSlot] !== null && invSlots[invSlot] !== undefined) {
      hasAnyInvItem = true;
    }
  }
  return hasAnyInvItem;
}

function applyWindowInventorySafetyPatch(botObj: Record<string, unknown>): void {
  if (typeof botObj['closeWindow'] !== 'function') return;
  const state = getWindowSafetyState(botObj);

  if (!WINDOW_SAFETY_LISTENERS_ATTACHED.has(botObj)) {
    WINDOW_SAFETY_LISTENERS_ATTACHED.add(botObj);
    const onBot = botObj['on'];
    if (typeof onBot === 'function') {
      (onBot as (ev: string, fn: (...args: unknown[]) => void) => void).call(
        botObj,
        'windowOpen',
        (win: unknown) => {
          if (win !== null && typeof win === 'object') {
            state.hydrated.add(win as object);
            state.unhydrated.delete(win as object);
          }
        },
      );
    }

    const client = readClientFromBot(botObj as unknown as BotLike);
    if (client !== null && typeof client.on === 'function') {
      client.on('window_items', (packet: unknown) => {
        if (packet === null || packet === undefined || typeof packet !== 'object') return;
        const winId = Reflect.get(packet as object, 'windowId');
        if (typeof winId !== 'number' || winId === 0) return;
        const cur = botObj['currentWindow'];
        if (cur !== null && cur !== undefined && typeof cur === 'object') {
          if (Reflect.get(cur as object, 'id') === winId) {
            state.hydrated.add(cur as object);
            state.unhydrated.delete(cur as object);
          }
        }
      });

      const markUnhydrated = (): void => {
        const cur = botObj['currentWindow'];
        if (
          cur !== null &&
          cur !== undefined &&
          typeof cur === 'object' &&
          cur !== botObj['inventory'] &&
          !state.hydrated.has(cur as object)
        ) {
          state.unhydrated.add(cur as object);
        }
      };
      client.on('open_window', markUnhydrated);
      client.on('open_horse_window', markUnhydrated);
    }
  }

  if (!WINDOW_CLOSE_WRAPPED.has(botObj)) {
    WINDOW_CLOSE_WRAPPED.add(botObj);
    const origClose = botObj['closeWindow'] as (window: unknown) => unknown;
    botObj['closeWindow'] = function patchedCloseWindow(this: unknown, window: unknown): unknown {
      if (
        window !== null &&
        window !== undefined &&
        typeof window === 'object' &&
        window !== botObj['inventory'] &&
        !state.hydrated.has(window as object)
      ) {
        const winRec = window as Record<string, unknown>;
        const invObj =
          botObj['inventory'] !== null && botObj['inventory'] !== undefined && typeof botObj['inventory'] === 'object'
            ? (botObj['inventory'] as Record<string, unknown>)
            : null;
        const shouldShield =
          state.unhydrated.has(window as object) || isUninitializedEmptyWindowCopyRisk(winRec, invObj);
        if (shouldShield) {
          const winSlots = winRec['slots'];
          const invSlots = invObj?.['slots'];
          const winStart =
            typeof winRec['inventoryStart'] === 'number' && Number.isFinite(winRec['inventoryStart'])
              ? winRec['inventoryStart']
              : -1;
          const winEnd =
            typeof winRec['inventoryEnd'] === 'number' && Number.isFinite(winRec['inventoryEnd'])
              ? winRec['inventoryEnd']
              : -1;
          if (Array.isArray(winSlots) && Array.isArray(invSlots) && winStart >= 0 && winEnd > winStart) {
            const restores: Array<readonly [number, unknown]> = [];
            const botStart =
              typeof invObj?.['inventoryStart'] === 'number' && Number.isFinite(invObj['inventoryStart'])
                ? invObj['inventoryStart']
                : 9;
            const slotOffset = winStart - botStart;
            const upper = Math.min(winEnd, winSlots.length);
            for (let i = winStart; i < upper; i += 1) {
              if (winSlots[i] === null || winSlots[i] === undefined) {
                const invSlot = i - slotOffset;
                if (
                  invSlot >= 0 &&
                  invSlot < invSlots.length &&
                  invSlots[invSlot] !== null &&
                  invSlots[invSlot] !== undefined
                ) {
                  restores.push([i, winSlots[i]]);
                  winSlots[i] = invSlots[invSlot];
                }
              }
            }
            try {
              return origClose.call(this ?? botObj, window);
            } finally {
              for (const [idx, prev] of restores) {
                winSlots[idx] = prev;
              }
              state.unhydrated.delete(window as object);
            }
          }
        }
      }
      if (window !== null && typeof window === 'object') {
        state.unhydrated.delete(window as object);
      }
      return origClose.call(this ?? botObj, window);
    };
  }
}

/**
 * 修补 Mineflayer `closeWindow -> copyInventory` 在未收到 `window_items` 填充数据前关闭窗口时，
 * 用全空槽位覆盖清空 `bot.inventory.slots[9..44]` 的上游缺陷。
 */
export function installWindowInventorySafetyPatch(bot: unknown): void {
  if (bot === null || bot === undefined || typeof bot !== 'object') return;
  const botObj = bot as Record<string, unknown>;
  applyWindowInventorySafetyPatch(botObj);

  if (!WINDOW_SAFETY_HOOKS_INSTALLED.has(botObj)) {
    WINDOW_SAFETY_HOOKS_INSTALLED.add(botObj);
    const onceFn = botObj['once'];
    if (typeof onceFn === 'function') {
      const registerOnce = onceFn as (ev: string, fn: (...args: unknown[]) => void) => void;
      const apply = (): void => {
        applyWindowInventorySafetyPatch(botObj);
      };
      registerOnce.call(botObj, 'inject_allowed', apply);
      registerOnce.call(botObj, 'login', apply);
      registerOnce.call(botObj, 'spawn', apply);
    }
  }
}

/**
 * 创建带版本自动协商、保守 `Movements` 注入与超时/异常自清理的 mineflayer 工厂。
 */
export function makeMineflayerFactory(
  createBot: (opts: Record<string, unknown>) => unknown,
  options: { readonly spawnTimeoutMs?: number; readonly onIsolatedError?: (err: unknown, context: string) => void } = {},
): BotFactory {
  const spawnTimeoutMs = options.spawnTimeoutMs ?? 30_000;

  return (cfg) =>
    new Promise((resolve, reject) => {
      let bot: BotLike;
      try {
        installSlotComponentProtocolPatch();
        bot = createBot({
          host: cfg.host,
          port: cfg.port,
          username: cfg.username,
          version: resolveMineflayerVersion(cfg.version),
          auth: cfg.offlineMode ? 'offline' : 'microsoft',
          viewDistance: 'far',
          // 由 CharacterRuntime 结合 HaltBarrier 与 deathRecovery 统一管控重生时机，防止底层绕过急停屏障
          respawn: false,
          // Mineflayer 默认 PHYSICS_CATCHUP_TICKS=4 且 break 后不截断 timeAccumulator，同步 A* 等短暂停顿后会导致连续 80 TPS 突发位移（"光速移动"及脚手架盲目冲过头）
          maxCatchupTicks: 1,
        }) as BotLike;
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }

      // 修补 Mineflayer 1.21.1 在 set_passengers 下船包与 entityGone 上不清理 bot.vehicle / passengers 的上游缺陷
      installVehiclePassengerSyncPatch(bot);
      // 修补 Mineflayer 在 respawn 后不重置 bot.quickBarSlot 导致与服务端快捷栏失步的上游缺陷
      installHotbarRespawnSyncPatch(bot);
      // 修补 MC 1.21.1 incorrect_for_*_tool 材料加速映射与非数组附魔崩溃缺陷
      installDigTimeMaterialPatch(bot);
      // 修补 Mineflayer / prismarine-physics 对竹脚手架的上下文碰撞与潜行下降物理缺陷
      installScaffoldingPhysicsPatch(bot);
      // 修补 Mineflayer closeWindow -> copyInventory 在未收到 window_items 前关窗误清空背包的上游缺陷
      installWindowInventorySafetyPatch(bot);

      // 注入 mineflayer-pathfinder 并在 inject_allowed 后配置保守 DoorAwareMovements 与门洞路径清理
      const loadable = bot as unknown as PathfinderBotLike & {
        loadPlugin?: (p: unknown) => void;
      };
      if (typeof loadable.loadPlugin === 'function') {
        try {
          const pf = createRequire(import.meta.url)('mineflayer-pathfinder') as PathfinderModuleLike;
          loadable.loadPlugin(pf.pathfinder);

          const applyMovements = (): void => {
            try {
              installDoorAwarePathfinding(loadable, pf);
            } catch (err) {
              try {
                options.onIsolatedError?.(err, 'pathfinder:applyMovements');
              } catch {
                /* 忽略上报异常 */
              }
            }
          };

          if (typeof loadable.once === 'function') {
            loadable.once('inject_allowed', applyMovements);
          }
          if (loadable.pathfinder !== undefined && loadable.pathfinder !== null) {
            applyMovements();
          }
        } catch (err) {
          try {
            options.onIsolatedError?.(err, 'pathfinder:loadPlugin');
          } catch {
            /* 忽略上报异常 */
          }
        }
      }

      let settled = false;
      const preSpawnClient = readClientFromBot(bot);
      const onPreSpawnWorldPacket = (packet: unknown): void => {
        const seed = extractHashedSeedFromPacket(packet);
        if (seed !== null) {
          botCapturedHashedSeeds.set(bot as object, seed);
        }
      };
      const onPreSpawnRegistryPacket = (packet: unknown): void => {
        try {
          recordCapturedDamageTypePacket(bot as object, packet);
        } catch {
          /* 忽略畸形 registry_data 包 */
        }
      };
      if (preSpawnClient !== null && typeof preSpawnClient.on === 'function') {
        try {
          preSpawnClient.on('login', onPreSpawnWorldPacket);
          preSpawnClient.on('respawn', onPreSpawnWorldPacket);
          preSpawnClient.on('registry_data', onPreSpawnRegistryPacket);
        } catch {
          /* 忽略预捕获挂接失败 */
        }
      }

      const swallowTrailingError = (): void => {
        // 建连失败退场后吸收底层 socket 残余 error 事件，防止 Node 抛出未捕获异常
      };

      const settle = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (preSpawnClient !== null) {
          try {
            if (typeof preSpawnClient.removeListener === 'function') {
              preSpawnClient.removeListener('login', onPreSpawnWorldPacket);
              preSpawnClient.removeListener('respawn', onPreSpawnWorldPacket);
              preSpawnClient.removeListener('registry_data', onPreSpawnRegistryPacket);
            } else if (typeof preSpawnClient.off === 'function') {
              preSpawnClient.off('login', onPreSpawnWorldPacket);
              preSpawnClient.off('respawn', onPreSpawnWorldPacket);
              preSpawnClient.off('registry_data', onPreSpawnRegistryPacket);
            }
          } catch {
            /* 忽略预捕获摘除异常 */
          }
        }
        try {
          bot.removeListener('spawn', onSpawn);
          bot.removeListener('death', onDeath);
          bot.removeListener('error', onError);
          bot.removeListener('kicked', onKicked);
          bot.removeListener('end', onEnd);
        } catch {
          /* 忽略清理异常 */
        }
      };

      const quitQuietly = (): void => {
        try {
          bot.on('error', swallowTrailingError);
        } catch {
          /* 忽略 */
        }
        try {
          const client = (bot as unknown as { _client?: { on?: (ev: string, cb: (...args: unknown[]) => void) => void } })._client;
          client?.on?.('error', swallowTrailingError);
        } catch {
          /* 忽略 */
        }
        try {
          bot.quit('建连中止');
        } catch {
          try {
            bot.end?.('建连中止');
          } catch {
            /* 已断 */
          }
        }
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settle();
        quitQuietly();
        reject(new Error(`${Math.round(spawnTimeoutMs / 1000)} 秒内没有 spawn`));
      }, spawnTimeoutMs);
      (timer as { unref?: () => void }).unref?.();

      const onSpawn = (): void => {
        if (settled) return;
        settle();
        installDigTimeMaterialPatch(bot);
        installScaffoldingPhysicsPatch(bot);
        installWindowInventorySafetyPatch(bot);
        installProtocolPacketCompat(bot, options.onIsolatedError);
        resolve(bot);
      };
      const onDeath = (): void => {
        if (settled) return;
        // 死态重连登录不会自动发重生包（respawn: false），在建连阶段主动补发一次 respawn() 避免干等 spawn 超时
        try {
          (bot as { respawn?: () => void }).respawn?.();
        } catch {
          /* 忽略建连期补发重生失败 */
        }
      };
      const onError = (err: unknown): void => {
        if (settled) return;
        settle();
        quitQuietly();
        reject(err instanceof Error ? err : new Error(String(err)));
      };
      const onKicked = (reason: unknown): void => {
        if (settled) return;
        settle();
        quitQuietly();
        reject(new Error(`被踢出：${String(reason)}`));
      };
      const onEnd = (): void => {
        if (settled) return;
        settle();
        reject(new Error('spawn 之前连接已断开'));
      };

      bot.once('spawn', onSpawn);
      bot.on('death', onDeath);
      bot.once('error', onError);
      bot.once('kicked', onKicked);
      bot.once('end', onEnd);
    });
}

/**
 * MC 单实体连接会话。
 *
 * 维护单具身体与服务器的连接状态，并承担 bot 级事件异常隔离。
 */
export class McConnection implements BodyConnection {
  readonly #config: McConnectionConfig;
  readonly #factory: BotFactory;
  readonly #onIsolatedError: ((err: unknown, context: string) => void) | undefined;
  readonly #stateListeners: ((state: ConnectionState, reason: string) => void)[] = [];

  /** 自己注册的全部 bot 监听器（断开时仅摘除这些，绝不碰 mineflayer 自身监听器）。 */
  readonly #ownListeners: RegisteredBotListener[] = [];
  #errorSink: { readonly bot: BotLike; readonly fn: (...args: unknown[]) => void } | null = null;
  #bot: BotLike | null = null;
  #attachedTickEndCompat = false;
  #state: ConnectionState = 'disconnected';
  #lastHashedSeed: string | null = null;
  #lastSpawnPoint: BodyPosition | null = null;
  #initialSpawnPoint: BodyPosition | null = null;
  #initialSpawnHashedSeed: string | null = null;
  #deferInitialSpawnLatch = false;
  #staleSpawnPointBeforeSeedChange: BodyPosition | null = null;
  #lastDimension: string | null = null;

  constructor(
    config: McConnectionConfig,
    factory: BotFactory,
    options: McConnectionOptions = {},
  ) {
    this.#config = config;
    this.#factory = factory;
    this.#onIsolatedError = options.onIsolatedError;
  }

  get state(): ConnectionState {
    return this.#state;
  }

  /** 只读底层 bot 句柄（供适配层与上层运行时消费）。 */
  get bot(): BotLike | null {
    return this.#bot;
  }

  async connect(): Promise<void> {
    this.#setState('connecting', '开始连接');

    try {
      const bot = await this.#factory(this.#config);
      this.#bot = bot;

      const initialSeed = readWorldIdentitySeedFromBot(bot);
      this.#lastHashedSeed = initialSeed.hashedSeed;
      this.#lastSpawnPoint = initialSeed.spawnPoint;
      this.#initialSpawnHashedSeed = initialSeed.hashedSeed;
      this.#initialSpawnPoint = initialSeed.spawnPoint ? { ...initialSeed.spawnPoint } : null;
      this.#deferInitialSpawnLatch = false;
      this.#staleSpawnPointBeforeSeedChange = null;
      this.#lastDimension = initialSeed.dimension;

      // 挂接自有核心生命周期监听器（均包裹 try/catch 隔离异常）
      this.#attachOwnListener(bot, 'end', (reason: unknown) => {
        if (this.#bot !== bot) return;
        this.#refreshWorldIdentitySeed(bot);
        // 在摘除自有监听器之前挂载常驻被动 error 吸收器（覆盖 bot 与底层 _client），
        // 防止服务端主动断开后残余 socket ECONNRESET/EPIPE 触发 Unhandled 'error' event。
        this.#attachPassiveErrorAbsorber(bot, 'post-end-error');
        this.#detachOwnListenersFrom(bot);
        this.#bot = null;
        this.#setState('lost', `连接结束：${String(reason)}`);
      });

      this.#attachOwnListener(bot, 'game', () => {
        if (this.#bot !== bot) return;
        this.#refreshWorldIdentitySeed(bot);
      });

      this.#attachOwnListener(bot, 'spawn', () => {
        if (this.#bot !== bot) return;
        const currentSeed = readWorldIdentitySeedFromBot(bot);
        const stale = this.#staleSpawnPointBeforeSeedChange;
        const spawnMovedFromStale =
          stale === null ||
          (currentSeed.spawnPoint !== null &&
            (Math.floor(currentSeed.spawnPoint.x) !== Math.floor(stale.x) ||
              Math.floor(currentSeed.spawnPoint.y) !== Math.floor(stale.y) ||
              Math.floor(currentSeed.spawnPoint.z) !== Math.floor(stale.z)));
        if (spawnMovedFromStale) {
          this.#deferInitialSpawnLatch = false;
          this.#staleSpawnPointBeforeSeedChange = null;
        }
        this.#refreshWorldIdentitySeed(bot);
      });

      this.#attachOwnListener(bot, 'login', () => {
        if (this.#bot !== bot) return;
        this.#refreshWorldIdentitySeed(bot);
      });

      const protocolClient = readClientFromBot(bot);
      if (protocolClient !== null && typeof protocolClient.on === 'function') {
        const onProtocolWorldPacket = (packet: unknown): void => {
          if (this.#bot !== bot) return;
          const seed = extractHashedSeedFromPacket(packet);
          if (seed !== null) {
            if (this.#initialSpawnHashedSeed !== null && seed !== this.#initialSpawnHashedSeed) {
              const staleNow =
                readWorldIdentitySeedFromBot(bot).spawnPoint ??
                this.#lastSpawnPoint ??
                this.#initialSpawnPoint;
              this.#staleSpawnPointBeforeSeedChange = staleNow !== null ? { ...staleNow } : null;
              this.#initialSpawnPoint = null;
              this.#deferInitialSpawnLatch = true;
            }
            this.#initialSpawnHashedSeed = seed;
            this.#lastHashedSeed = seed;
            botCapturedHashedSeeds.set(bot as object, seed);
          }
          this.#refreshWorldIdentitySeed(bot);
        };
        const onSpawnPositionPacket = (packet?: unknown): void => {
          if (this.#bot !== bot) return;
          let pktLoc: BodyPosition | null = null;
          if (packet !== null && packet !== undefined && typeof packet === 'object' && !Array.isArray(packet)) {
            const rec = packet as Record<string, unknown>;
            const globalLoc =
              rec['globalPos'] !== null &&
              rec['globalPos'] !== undefined &&
              typeof rec['globalPos'] === 'object' &&
              !Array.isArray(rec['globalPos'])
                ? (rec['globalPos'] as Record<string, unknown>)['location']
                : undefined;
            const loc = rec['location'] ?? globalLoc;
            if (loc !== null && loc !== undefined && typeof loc === 'object' && !Array.isArray(loc)) {
              const lr = loc as Record<string, unknown>;
              if (
                typeof lr['x'] === 'number' &&
                typeof lr['y'] === 'number' &&
                typeof lr['z'] === 'number'
              ) {
                const candidate: BodyPosition = { x: lr['x'], y: lr['y'], z: lr['z'] };
                if (isValidPosition(candidate)) {
                  pktLoc = candidate;
                }
              }
            }
          }
          if (pktLoc !== null) {
            if (this.#deferInitialSpawnLatch) {
              this.#deferInitialSpawnLatch = false;
              this.#staleSpawnPointBeforeSeedChange = null;
              this.#lastSpawnPoint = { ...pktLoc };
              this.#initialSpawnPoint = { ...pktLoc };
            } else {
              this.#lastSpawnPoint = { ...pktLoc };
            }
          }
          this.#refreshWorldIdentitySeed(bot);
        };
        const clientTarget = protocolClient as OwnEventTarget;
        this.#attachOwnListener(clientTarget, 'login', onProtocolWorldPacket, 'client');
        this.#attachOwnListener(clientTarget, 'respawn', onProtocolWorldPacket, 'client');
        this.#attachOwnListener(clientTarget, 'spawn_position', onSpawnPositionPacket, 'client');
      }

      this.#attachOwnListener(bot, 'kicked', (reason: unknown) => {
        if (this.#bot !== bot) return;
        this.#isolateBotFailure(bot, `被踢出：${String(reason)}`, null);
      });

      this.#attachOwnListener(bot, 'error', (err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        this.#reportIsolatedError(err, 'bot:error');
        if (this.#bot !== bot) return;
        this.#isolateBotFailure(bot, `连接错误：${message}`, err);
      });

      if (!protocolCompatBots.has(bot as object) && requiresClientTickEndPacket(bot)) {
        const client = readClientFromBot(bot);
        if (client !== null && typeof client.write === 'function') {
          protocolCompatBots.add(bot as object);
          this.#attachedTickEndCompat = true;
          this.#attachOwnListener(bot, 'physicsTick', () => {
            emitClientTickEndIfNeeded(bot, (err, ctx) => {
              this.#reportIsolatedError(err, ctx);
            });
          });
        }
      }

      this.#setState('connected', '连接成功');
    } catch (err) {
      this.#setState('lost', `连接失败：${err instanceof Error ? err.message : String(err)}`);
      throw err;
    }
  }

  /**
   * 以异常隔离方式订阅底层 bot 事件，返回退订函数。
   * 同步抛错与异步 Promise rejection 均会被安全拦截，绝不崩溃宿主进程。
   */
  subscribeBotEvent(
    event: string,
    handler: (...args: unknown[]) => void | Promise<void>,
  ): () => void {
    const bot = this.#bot;
    if (bot === null) {
      return () => {};
    }
    return this.#attachOwnListener(bot, event, handler);
  }

  async disconnect(): Promise<void> {
    const bot = this.#bot;
    this.#bot = null;

    if (bot !== null) {
      this.#refreshWorldIdentitySeed(bot);
      if (this.#attachedTickEndCompat) {
        protocolCompatBots.delete(bot as object);
        this.#attachedTickEndCompat = false;
      }
      // 在 quit 与摘除自有监听器之前，先挂载常驻被动 error 吸收器（覆盖 bot 与底层 _client），
      // 防止 TCP socket 异步关闭期间残余 ECONNRESET/EPIPE 触发 Unhandled 'error' event 打崩同进程宿主。
      this.#attachPassiveErrorAbsorber(bot, 'post-disconnect-error');

      // 顺序至关重要：先 quit 让 mineflayer 自身 end 监听器执行清理（停止 physicsTick）
      try {
        bot.quit('主动断开');
      } catch {
        // 已断
      }

      // 仅摘除本会话注册的监听器，不动库自身的清理监听器，也不摘除上述常驻被动 error 吸收器
      this.#detachOwnListenersFrom(bot);

      // 给库一拍时间执行 end cleanup
      await new Promise((r) => setTimeout(r, 0));
    }

    this.#setState('disconnected', '主动断开');
  }

  vitals(): BodyVitals {
    const bot = this.#bot;
    if (bot === null || bot.entity === null) return emptyVitals();

    const p = bot.entity.position;
    const position: BodyPosition = { x: p.x, y: p.y, z: p.z };
    const gravityOff = bot.physics !== null && bot.physics.gravity === false;
    const inFluid = bot.entity.isInWater === true || bot.entity.isInLava === true;
    let trulyAirborne = false;
    if (bot.entity.onGround === false && !inFluid && !gravityOff) {
      trulyAirborne = true;
      const rawVy = bot.entity.velocity?.y;
      const vy = typeof rawVy === 'number' && Number.isFinite(rawVy) ? rawVy : 0;
      const fracY = p.y - Math.floor(p.y);
      const blockAtFn = Reflect.get(bot as object, 'blockAt');
      if (vy > -0.45 && fracY >= 0 && fracY < 0.35 && typeof blockAtFn === 'function') {
        try {
          const below = (blockAtFn as (v: unknown) => { name?: unknown; boundingBox?: unknown } | null).call(
            bot,
            new Vec3(Math.floor(p.x), Math.floor(p.y) - 1, Math.floor(p.z)),
          );
          const bName = typeof below?.name === 'string' ? below.name.toLowerCase() : '';
          const bBox = below?.boundingBox;
          if (
            bName !== '' &&
            bName !== 'air' &&
            bName !== 'cave_air' &&
            bName !== 'void_air' &&
            bName !== 'water' &&
            bName !== 'flowing_water' &&
            bName !== 'lava' &&
            bName !== 'flowing_lava' &&
            bBox !== 'empty'
          ) {
            trulyAirborne = false;
          }
        } catch {
          /* fallback to trulyAirborne = true */
        }
      }
    }
    const airborne = inFluid || gravityOff || trulyAirborne;

    return {
      health: bot.health,
      food: bot.food,
      airborne,
      position: isValidPosition(position) ? position : null,
    };
  }

  /** 只读环境补充信息（手持工具耐久、昼夜时刻、天气、睡眠与维度）。 */
  readEnvironmentExtras(): McEnvironmentExtras {
    const bot = this.#bot;
    if (bot === null || bot.entity === null) {
      return {
        heldItem: null,
        timeOfDay: null,
        day: null,
        isRaining: false,
        thunderState: 0,
        isSleeping: false,
        dimension: null,
      };
    }

    const rawHeld = bot.heldItem ?? null;
    const heldItem =
      rawHeld !== null && typeof rawHeld.name === 'string' && rawHeld.name !== ''
        ? {
            name: rawHeld.name,
            count: typeof rawHeld.count === 'number' && Number.isFinite(rawHeld.count) ? rawHeld.count : 1,
            durabilityUsed:
              typeof rawHeld.durabilityUsed === 'number' && Number.isFinite(rawHeld.durabilityUsed)
                ? rawHeld.durabilityUsed
                : null,
            maxDurability:
              typeof rawHeld.maxDurability === 'number' &&
              Number.isFinite(rawHeld.maxDurability) &&
              rawHeld.maxDurability > 0
                ? rawHeld.maxDurability
                : null,
          }
        : null;

    const rawTime = bot.time ?? null;
    const timeOfDay =
      rawTime !== null && typeof rawTime.timeOfDay === 'number' && Number.isFinite(rawTime.timeOfDay)
        ? rawTime.timeOfDay
        : null;
    const day =
      rawTime !== null && typeof rawTime.day === 'number' && Number.isFinite(rawTime.day)
        ? rawTime.day
        : null;

    const isRaining = bot.isRaining === true;
    const thunderState =
      typeof bot.thunderState === 'number' && Number.isFinite(bot.thunderState)
        ? bot.thunderState
        : 0;
    const isSleeping = bot.isSleeping === true;
    const rawDim = bot.game?.dimension;
    const dimension =
      typeof rawDim === 'string' && rawDim.trim() !== '' ? rawDim.trim() : null;

    return {
      heldItem,
      timeOfDay,
      day,
      isRaining,
      thunderState,
      isSleeping,
      dimension,
    };
  }

  async observe(options?: { readonly maxDistance?: number }): Promise<readonly ObservedEntity[]> {
    const bot = this.#bot;
    if (bot === null || bot.entity === null) return [];

    const self = bot.entity.position;
    const selfEntityId = typeof bot.entity.id === 'number' ? bot.entity.id : null;
    const selfName = this.#config.username;
    const defaultDist =
      typeof this.#config.viewDistance === 'number' && Number.isFinite(this.#config.viewDistance)
        ? this.#config.viewDistance
        : 32;
    const maxViewDist =
      typeof options?.maxDistance === 'number' && Number.isFinite(options.maxDistance)
        ? Math.min(128, Math.max(1, Math.floor(options.maxDistance)))
        : defaultDist;

    const out: ObservedEntity[] = [];

    for (const e of Object.values(bot.entities)) {
      if (e === null) continue;

      if (selfEntityId !== null && e.id === selfEntityId) continue;

      const isPlayer = e.type === 'player';
      const playerName = isPlayer
        ? typeof e.username === 'string' && e.username.length > 0
          ? e.username
          : typeof e.name === 'string' && e.name.length > 0
            ? e.name
            : null
        : null;

      if (isPlayer && playerName !== null && playerName === selfName) continue;

      const p = e.position;
      const position: BodyPosition = { x: p.x, y: p.y, z: p.z };
      if (!isValidPosition(position)) continue;

      const dx = p.x - self.x;
      const dy = p.y - self.y;
      const dz = p.z - self.z;
      const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);

      if (distance > maxViewDist) continue;

      const category = classifyMcEntity(e);
      let itemName: string | null = null;
      let itemCount: number | null = null;
      if (category === 'item') {
        // MC 1.21.1 中 spawn_entity 与 entity_metadata 分包到达，metadata[8] 到位前直调 getDroppedItem() 会抛 TypeError
        const meta = e.metadata as Record<number, unknown> | readonly unknown[] | null | undefined;
        const slot8 = meta !== null && meta !== undefined ? (meta as Record<number, unknown>)[8] : undefined;
        if (slot8 !== undefined && slot8 !== null && typeof e.getDroppedItem === 'function') {
          try {
            const dropped = e.getDroppedItem();
            if (dropped && typeof dropped.name === 'string' && dropped.name.trim() !== '') {
              itemName = dropped.name.trim();
              itemCount =
                typeof dropped.count === 'number' && Number.isFinite(dropped.count) && dropped.count > 0
                  ? Math.floor(dropped.count)
                  : 1;
            }
          } catch {
            // metadata[8] 未就绪或解码异常时安全降级，绝不中断感知采样
          }
        }
        if (itemName === null && typeof e.itemName === 'string' && e.itemName.trim() !== '') {
          itemName = e.itemName.trim();
          itemCount =
            typeof e.itemCount === 'number' && Number.isFinite(e.itemCount) && e.itemCount > 0
              ? Math.floor(e.itemCount)
              : 1;
        }
      }

      let player: {
        readonly username?: string;
        readonly gamemode?: number | string | null;
      } | null = null;
      if (isPlayer && playerName !== null && bot.players) {
        player = Object.hasOwn(bot.players, playerName) ? (bot.players[playerName] ?? null) : null;
        if (player === null) {
          const lowerTarget = playerName.toLowerCase();
          for (const [k, entry] of Object.entries(bot.players)) {
            if (!entry) continue;
            const entryName = typeof entry.username === 'string' && entry.username !== '' ? entry.username : k;
            if (entryName.toLowerCase() === lowerTarget) {
              player = entry;
              break;
            }
          }
        }
      }
      const nonEmptyDisplayName =
        typeof e.displayName === 'string' && e.displayName.length > 0 ? e.displayName : null;
      const displayName = isPlayer
        ? ((typeof player?.username === 'string' && player.username.length > 0 ? player.username : null) ??
          (typeof e.username === 'string' && e.username.length > 0 ? e.username : null) ??
          nonEmptyDisplayName ??
          e.name ??
          'unknown')
        : category === 'item' && itemName !== null
          ? itemName
          : (nonEmptyDisplayName ?? e.name ?? 'unknown');
      const gamemode = isPlayer ? normalizePlayerGamemode(player?.gamemode ?? e.gamemode) : null;
      const rawName = normalizeEntityName(e.name);

      out.push({
        handle: String(e.id),
        ...(rawName !== null ? { rawName } : {}),
        displayName,
        category,
        position,
        distance,
        ...(category === 'item' ? { itemName, itemCount } : {}),
        ...(gamemode !== null ? { gamemode } : {}),
        ...(gamemode === 'spectator' ? { isSpectator: true } : {}),
      });
    }

    return out;
  }

  async sendControl(intent: string, params: Json): Promise<void> {
    const bot = this.#bot;
    if (bot === null) throw new Error('未连接');

    switch (intent) {
      case 'look-at':
      case 'stop':
        return;
      default:
        throw new Error(`未知控制指令：${intent}（params=${JSON.stringify(params)}）`);
    }
  }

  async sendWorldMutation(intent: string, _params: Json, actionExecutionId: string): Promise<Json> {
    const bot = this.#bot;
    if (bot === null) {
      return { outcome: 'outcomeUnknown', reason: '未连接' };
    }

    if (actionExecutionId.length === 0) {
      throw new Error('sendWorldMutation 必须带 actionExecutionId');
    }

    return {
      outcome: 'failure',
      reason: `请通过世界变更原语执行：${intent}`,
      actionExecutionId,
    };
  }

  /** 获取当前或最近一次采集到的世界身份种子输入（用于 worldFingerprint 计算）。 */
  getWorldIdentitySeed(): WorldIdentitySeed {
    if (this.#bot !== null) {
      this.#refreshWorldIdentitySeed(this.#bot);
    }
    const stableSpawn =
      this.#initialSpawnPoint ?? (this.#deferInitialSpawnLatch ? null : this.#lastSpawnPoint);
    return {
      hashedSeed: this.#lastHashedSeed,
      spawnPoint: stableSpawn !== null ? { ...stableSpawn } : null,
      dimension: this.#lastDimension,
    };
  }

  /** 订阅连接状态变更，返回退订函数。 */
  onStateChange(cb: (state: ConnectionState, reason: string) => void): () => void {
    this.#stateListeners.push(cb);
    return () => {
      const i = this.#stateListeners.indexOf(cb);
      if (i >= 0) this.#stateListeners.splice(i, 1);
    };
  }

  #refreshWorldIdentitySeed(bot: BotLike): void {
    const seed = readWorldIdentitySeedFromBot(bot);
    if (seed.hashedSeed !== null) {
      if (this.#initialSpawnHashedSeed === null) {
        this.#initialSpawnHashedSeed = seed.hashedSeed;
      } else if (seed.hashedSeed !== this.#initialSpawnHashedSeed) {
        const staleNow = this.#lastSpawnPoint ?? this.#initialSpawnPoint;
        this.#staleSpawnPointBeforeSeedChange = staleNow !== null ? { ...staleNow } : null;
        this.#initialSpawnHashedSeed = seed.hashedSeed;
        this.#initialSpawnPoint = null;
        this.#deferInitialSpawnLatch = true;
      }
      this.#lastHashedSeed = seed.hashedSeed;
    }
    if (seed.spawnPoint !== null) {
      this.#lastSpawnPoint = seed.spawnPoint;
      const stale = this.#staleSpawnPointBeforeSeedChange;
      const isUnchangedStaleSpawn =
        this.#deferInitialSpawnLatch &&
        stale !== null &&
        Math.floor(seed.spawnPoint.x) === Math.floor(stale.x) &&
        Math.floor(seed.spawnPoint.y) === Math.floor(stale.y) &&
        Math.floor(seed.spawnPoint.z) === Math.floor(stale.z);
      if (
        this.#initialSpawnPoint === null &&
        (!this.#deferInitialSpawnLatch || !isUnchangedStaleSpawn)
      ) {
        this.#initialSpawnPoint = { ...seed.spawnPoint };
        this.#deferInitialSpawnLatch = false;
        this.#staleSpawnPointBeforeSeedChange = null;
      }
    }
    if (seed.dimension !== null) this.#lastDimension = seed.dimension;
  }

  #attachOwnListener(
    target: OwnEventTarget,
    event: string,
    handler: (...args: unknown[]) => void | Promise<void>,
    sourceTag = 'bot',
  ): () => void {
    const wrapped = (...args: unknown[]): void => {
      try {
        const ret = handler(...args);
        if (ret !== undefined && ret !== null && typeof (ret as PromiseLike<unknown>).then === 'function') {
          void (ret as Promise<unknown>).catch((err: unknown) => {
            this.#reportIsolatedError(err, `${sourceTag}:${event}:async`);
          });
        }
      } catch (err) {
        this.#reportIsolatedError(err, `${sourceTag}:${event}`);
      }
    };

    const entry: RegisteredBotListener = { target, event, wrapped };
    this.#ownListeners.push(entry);
    target.on(event, wrapped);

    return () => {
      const idx = this.#ownListeners.indexOf(entry);
      if (idx >= 0) this.#ownListeners.splice(idx, 1);
      try {
        if (typeof target.removeListener === 'function') {
          target.removeListener(event, wrapped);
        } else if (typeof target.off === 'function') {
          target.off(event, wrapped);
        }
      } catch {
        /* 忽略 */
      }
    };
  }

  #detachOwnListenersFrom(_bot: BotLike): void {
    const snapshot = this.#ownListeners.splice(0, this.#ownListeners.length);
    for (const item of snapshot) {
      try {
        if (typeof item.target.removeListener === 'function') {
          item.target.removeListener(item.event, item.wrapped);
        } else if (typeof item.target.off === 'function') {
          item.target.off(item.event, item.wrapped);
        }
      } catch {
        /* 忽略已销毁或已摘除 */
      }
    }
  }

  /**
   * 挂载常驻轻量被动 error 吸收器（同时覆盖 bot 与底层 _client），绝不在断开时摘除，
   * 以吸收异步关闭期间的残余 socket 错误并隔离上报，避免击穿同进程宿主。
   */
  #attachPassiveErrorAbsorber(bot: BotLike, context: string): void {
    const passiveSink = (trailingErr: unknown): void => {
      this.#reportIsolatedError(trailingErr, context);
    };
    try {
      bot.on('error', passiveSink);
      this.#errorSink = { bot, fn: passiveSink };
    } catch {
      /* 忽略 */
    }
    try {
      const client = (
        bot as unknown as {
          _client?: { on?: (ev: string, cb: (...args: unknown[]) => void) => void };
        }
      )._client;
      if (client !== undefined && client !== null && typeof client.on === 'function') {
        client.on('error', passiveSink);
      }
    } catch {
      /* 忽略 */
    }
  }

  /**
   * 隔离单实体 bot 故障：仅清理本会话 bot 并转为 `lost`，
   * 同时在故障 bot 上挂载被动 error 吸收器以防退场期间残余 socket error 击穿宿主 Node 进程。
   */
  #isolateBotFailure(bot: BotLike, reason: string, _err: unknown): void {
    this.#bot = null;
    if (this.#attachedTickEndCompat) {
      protocolCompatBots.delete(bot as object);
      this.#attachedTickEndCompat = false;
    }

    // 先挂被动 error 吸收器，再摘自有监听器并 quit，避免 quit 期间二次 error 变未捕获异常
    this.#attachPassiveErrorAbsorber(bot, 'bot:error:trailing');

    this.#detachOwnListenersFrom(bot);

    try {
      bot.quit(reason);
    } catch {
      try {
        bot.end?.(reason);
      } catch {
        /* 已断 */
      }
    }

    this.#setState('lost', reason);
  }

  #reportIsolatedError(err: unknown, context: string): void {
    try {
      this.#onIsolatedError?.(err, context);
    } catch {
      // 上报回调本身异常也不允许逃逸
    }
  }

  #setState(state: ConnectionState, reason: string): void {
    this.#state = state;
    for (const cb of [...this.#stateListeners]) {
      try {
        cb(state, reason);
      } catch (err) {
        this.#reportIsolatedError(err, 'state-listener');
      }
    }
  }
}

/** 别名，对应架构设计中的 `MineflayerSession`。 */
export const MineflayerSession = McConnection;

/** MC 协议中已知的无条件敌对生物名白名单（含 Boss 末影龙/凋灵/末地水晶；默认排除末影人/猪灵/僵尸猪灵等条件中立生物）。 */
export const HOSTILE_MOB_NAMES = new Set([
  'zombie', 'husk', 'drowned', 'zombie_villager',
  'skeleton', 'stray', 'bogged', 'wither_skeleton',
  'creeper', 'spider', 'cave_spider',
  'witch', 'slime', 'magma_cube',
  'blaze', 'ghast', 'phantom', 'vex', 'vindicator', 'evoker', 'pillager', 'ravager',
  'guardian', 'elder_guardian', 'shulker', 'silverfish', 'endermite',
  'hoglin', 'zoglin', 'piglin_brute', 'warden', 'breeze', 'creaking', 'illusioner',
  'ender_dragon', 'wither', 'end_crystal',
]);

/** MC 条件中立 / 激怒敌对生物名白名单（常规不主动先手，仅在激怒或显式允许/指定目标时放行）。 */
export const CONDITIONAL_HOSTILE_MOB_NAMES = new Set([
  'enderman',
  'piglin',
  'zombified_piglin',
  'wolf',
  'iron_golem',
  'bee',
  'polar_bear',
  'panda',
  'llama',
  'trader_llama',
  'goat',
  'dolphin',
  'pufferfish',
]);

/** 己方盟友/城镇 NPC 白名单：默认安全拦截保护村民、商人、傀儡与悦灵，需显式 `ignoreDanger: true` 才放行。 */
export const KNOWN_ALLY_MOB_NAMES = new Set([
  'villager',
  'wandering_trader',
  'iron_golem',
  'snow_golem',
  'allay',
]);

/** 判断非玩家实体是否为村民/傀儡/悦灵或驯服/拴绳/有主宠物，防止默认误杀，需 `ignoreDanger: true` 才放行。 */
export function isProtectedAllyOrPetEntity(
  entity: unknown,
  normalizedName: string,
): boolean {
  if (KNOWN_ALLY_MOB_NAMES.has(normalizedName)) return true;
  if (entity === null || entity === undefined || typeof entity !== 'object') return false;
  const rec = entity as Readonly<Record<string, unknown>>;
  if (
    rec['isLeashed'] === true ||
    rec['leashed'] === true ||
    rec['tamed'] === true ||
    rec['isTamed'] === true ||
    rec['leashHolder'] != null ||
    rec['leashHolderId'] != null ||
    rec['leash'] != null
  ) {
    return true;
  }
  const owner = rec['owner'] ?? rec['ownerUUID'];
  if (typeof owner === 'string' && owner.trim() !== '') return true;
  const customName = rec['customName'];
  if (typeof customName === 'string' && customName.trim() !== '') return true;
  return false;
}

/** MC 协议中已知的被动生物名白名单。 */
const PASSIVE_MOB_NAMES = new Set([
  'cow', 'pig', 'sheep', 'chicken', 'rabbit', 'horse', 'donkey', 'mule',
  'llama', 'trader_llama', 'goat', 'wolf', 'cat', 'ocelot', 'fox', 'parrot', 'bat',
  'cod', 'salmon', 'tropical_fish', 'pufferfish', 'squid', 'glow_squid',
  'turtle', 'dolphin', 'axolotl', 'bee', 'allay', 'villager', 'wandering_trader',
  'snow_golem', 'iron_golem', 'mooshroom', 'panda', 'polar_bear', 'strider',
  'armadillo', 'camel', 'sniffer', 'frog', 'tadpole', 'skeleton_horse', 'zombie_horse',
]);

/**
 * 保守地将 MC 实体归类。
 *
 * 规则：`mob`、`hostile` 与部分特殊 `object`（如 `end_crystal`）按无条件敌对名字白名单归类；
 * 末影人/猪灵/僵尸猪灵或任何空名/未知实体在无显式授权时仍返回 `null`（绝不误判为可主动先手敌对）。
 */
const KNOWN_MC_OBJECT_ENTITY_NAMES: ReadonlySet<string> = new Set([
  'boat',
  'chest_boat',
  'minecart',
  'chest_minecart',
  'furnace_minecart',
  'hopper_minecart',
  'tnt_minecart',
  'spawner_minecart',
  'command_block_minecart',
  'tnt',
  'primed_tnt',
  'end_crystal',
  'item_frame',
  'glow_item_frame',
  'painting',
  'armor_stand',
  'leash_knot',
  'falling_block',
  'experience_orb',
  'xp_orb',
  'eye_of_ender',
  'ender_pearl',
  'arrow',
  'spectral_arrow',
  'trident',
  'fireball',
  'small_fireball',
  'dragon_fireball',
  'wither_skull',
  'wind_charge',
  'breeze_wind_charge',
  'snowball',
  'egg',
  'potion',
  'experience_bottle',
  'firework_rocket',
  'fishing_bobber',
  'lightning_bolt',
  'area_effect_cloud',
]);

export function classifyMcEntity(e: Pick<BotEntityLike, 'type' | 'name'>): string | null {
  if (e.type === 'player') return 'player';
  if (e.type === 'animal' || e.type === 'passive') return 'passive';

  const name = normalizeEntityName(e.name);
  if (name === 'item' || name === 'item_stack') return 'item';
  if (name !== null && HOSTILE_MOB_NAMES.has(name)) return 'hostileMob';

  if (e.type === 'hostile') {
    return null;
  }

  if (e.type === 'mob') {
    if (name !== null && PASSIVE_MOB_NAMES.has(name)) return 'passive';
    return null;
  }

  if (e.type === 'object' || e.type === 'projectile') return 'object';
  if (
    (e.type === 'other' || e.type === 'orb') &&
    name !== null &&
    (KNOWN_MC_OBJECT_ENTITY_NAMES.has(name) ||
      name.endsWith('_boat') ||
      name.endsWith('_chest_boat') ||
      name.endsWith('_minecart'))
  ) {
    return 'object';
  }
  return null;
}

function normalizeEntityName(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  const withoutNs = raw.includes(':') ? raw.slice(raw.indexOf(':') + 1) : raw;
  return withoutNs.toLowerCase();
}

/** 连接配置里用户名的协议安全字符集（比面向用户的 MC 标准规则宽一档：允许 `-`）。 */
const MC_USERNAME_PROTOCOL_RE = /^[A-Za-z0-9_-]+$/;

/** 校验 MC 连接配置。 */
export function validateMcConfig(
  config: McConnectionConfig,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (typeof config.host !== 'string' || config.host.length === 0) {
    return { ok: false, reason: 'host 不能为空' };
  }
  if (!Number.isSafeInteger(config.port) || config.port <= 0 || config.port > 65535) {
    return { ok: false, reason: 'port 必须是 1-65535 的整数' };
  }
  if (typeof config.username !== 'string' || config.username.length === 0) {
    return { ok: false, reason: 'username 不能为空' };
  }
  // 协议安全边界：用户名会原样进入握手包，超长、含空白/控制字符或
  // 字符集外的内容都不该走到网络层。这里比用户/模型起名的标准规则宽一档——
  // 允许 `-`，因为既有集成测试夹具就用 `wisp-dig-61955`、`test-bot` 这类名字，
  // 收紧到 `[A-Za-z0-9_]` 会误伤它们。面向自助起名的精确规则在
  // `McGameAdapter.validateUsername` 里。
  if (config.username.length > 16) {
    return { ok: false, reason: 'username 不能超过 16 个字符（Minecraft 协议上限）' };
  }
  if (!MC_USERNAME_PROTOCOL_RE.test(config.username)) {
    return {
      ok: false,
      reason: 'username 只能包含英文字母、数字、下划线或连字符，且不能含空白或控制字符',
    };
  }
  if (!config.offlineMode) {
    return { ok: false, reason: '一期只支持离线模式（offlineMode=true）' };
  }
  if (!Number.isSafeInteger(config.viewDistance) || config.viewDistance <= 0) {
    return { ok: false, reason: 'viewDistance 必须是正整数' };
  }
  if (config.viewDistance > 128) {
    return { ok: false, reason: 'viewDistance 超过 128（MC 服务器最大视距），无意义' };
  }
  return { ok: true };
}
