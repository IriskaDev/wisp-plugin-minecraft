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
        bot = createBot({
          host: cfg.host,
          port: cfg.port,
          username: cfg.username,
          version: resolveMineflayerVersion(cfg.version),
          auth: cfg.offlineMode ? 'offline' : 'microsoft',
          viewDistance: 'normal',
          // 由 CharacterRuntime 结合 HaltBarrier 与 deathRecovery 统一管控重生时机，防止底层绕过急停屏障
          respawn: false,
        }) as BotLike;
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }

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
    const airborne =
      bot.entity.isInWater === true ||
      bot.entity.isInLava === true ||
      bot.entity.onGround === false ||
      gravityOff;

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

      out.push({
        handle: String(e.id),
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
  'llama', 'goat', 'wolf', 'cat', 'ocelot', 'fox', 'parrot', 'bat',
  'cod', 'salmon', 'tropical_fish', 'pufferfish', 'squid', 'glow_squid',
  'turtle', 'dolphin', 'axolotl', 'bee', 'allay', 'villager', 'wandering_trader',
  'snow_golem', 'iron_golem', 'mooshroom', 'panda', 'polar_bear', 'strider',
]);

/**
 * 保守地将 MC 实体归类。
 *
 * 规则：`mob`、`hostile` 与部分特殊 `object`（如 `end_crystal`）按无条件敌对名字白名单归类；
 * 末影人/猪灵/僵尸猪灵或任何空名/未知实体在无显式授权时仍返回 `null`（绝不误判为可主动先手敌对）。
 */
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
