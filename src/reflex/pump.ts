/**
 * 反射泵：将实体的生命采样、受伤标记与周围观察转换为反射信号，并同步 P0 急停与政策到 `ReflexEngine`。
 *
 * 关键不变量：
 *   1. 容器身份校验：同一宿主两次调用之间 `lastHealth` / `lastThreats` / `damageMarkers` 必须保持同一引用；
 *   2. 保守归因：使用 `classifyMcEntity` 对真实攻击者归类，认不出或环境伤害一律归为 `unknown`，绝不猜 `hostileMob`；
 *   3. 真实威胁方位与退避落点：`direction`（`{ x, z }`）与 `retreatTarget`（背离 2 格对齐方块格网），
 *      水平重合（<= 1e-6）时置 `null` 不伪造方向；
 *   4. 无威胁时主动发送 `clearsFor` 解除持续 episode；受伤信号由 `oneShot: true` 自动复位；
 *   5. 每次泵前同步 `PerEntityHaltBarrier.isHalted` 与当前生效政策到 `ReflexEngine`（P0 绝对压制 P1）。
 */

import type { BodyVitals, ObservedEntity, ResolvedEntityPosition } from '../primitives/types.js';
import {
  CREEPER_IGNITED_RADIUS,
  CREEPER_NEARBY_RADIUS,
  isCreeperEntityName,
  isCreeperIgnited,
  type CreeperHazard,
  type HazardSnapshot,
} from '../primitives/hazard-reflex.js';
import { classifyMcEntity } from '../connection/bot-session.js';
import type { PerEntityHaltBarrier } from '../runtime/halt-barrier.js';
import type { McReflexChannels, ThreatSignalInput } from './channels.js';
import type { ReflexEngine } from './engine.js';
import type { ReflexDecision, ReflexSignal } from './types.js';

/** 触发型反射决策（附带原始信号供执行器解析探针绑定）。 */
export type FiredReflex = Extract<ReflexDecision, { kind: 'fire' }> & {
  readonly signal: ReflexSignal;
};

/** 受伤事件记录的真实施害者快照（null 表示摔伤/灼烧等无实体环境伤害）。 */
export interface DamageMarker {
  readonly sourceHandle: string | null;
  readonly sourceName: string | null;
  readonly rawEntity: unknown;
  readonly damageType?: string | null;
  readonly directSourceName?: string | null;
  readonly sourcePosition?: { readonly x: number; readonly y: number; readonly z: number } | null;
}

/** 反射泵所需的最小连接读取视图（`McConnection` 直接满足）。 */
export interface ReflexPumpConnection {
  vitals(): BodyVitals;
  observe(): Promise<readonly ObservedEntity[]>;
}

/** 反射泵依赖集合。 */
export interface ReflexPumpDeps {
  /** 可选宿主对象，用于校验多次调用之间三个可变容器引用未分裂。 */
  readonly owner?: object;
  readonly connectionOf: (entityId: string) => ReflexPumpConnection | null;
  readonly reflex: Pick<McReflexChannels, 'clearsFor' | 'policyOf' | 'signalsFrom' | 'clearSignal'>;
  readonly engineFor: (entityId: string) => ReflexEngine;
  readonly haltBarrierFor: (entityId: string) => PerEntityHaltBarrier;
  readonly resolveEntityPosition: (entityId: string, handle: string) => ResolvedEntityPosition | null;
  readonly now: () => number;
  /** 可选环境致命危险读取器（岩浆/着火、窒息、溺水）。 */
  readonly readHazardSnapshot?: (entityId: string) => Partial<HazardSnapshot> | null;
  /** 可选原始实体读取器（用于解析苦力怕实体名与 `metadata[16]`/`isIgnited` 蓄爆态）。 */
  readonly resolveRawEntity?: (entityId: string, handle: string) => unknown | null;
  /** 近距敌对生物反射阈值（格，默认 8；超出此距离的敌怪仅在真实造成伤害时进入方向解析）。 */
  readonly hostileNearbyRadius?: number;
  /** 近距玩家触发 `on-player-approach` 阈值（格，默认 5.5）。 */
  readonly playerApproachRadius?: number;
  /** 可选视线检查（用于屏蔽隔墙未引爆苦力怕与隔墙泛化近敌反射；缺省 fail-open）。 */
  readonly hasLineOfSight?: (
    entityId: string,
    selfPos: { readonly x: number; readonly y: number; readonly z: number },
    targetPos: { readonly x: number; readonly y: number; readonly z: number },
  ) => boolean;
  /** 处于 P2 自卫/协同作战期间为 true：跳过 `on-threat-nearby` 写入，避免误锁存 episode 并消耗重触发令牌。 */
  readonly suppressThreatNearby?: boolean;
  /** 处于主动战斗期间为 true：同时跳过 `on-damaged` 反射，避免连招被打断。 */
  readonly suppressCombatDamaged?: boolean;
  readonly lastHealth: Map<string, number>;
  readonly lastThreats: Map<
    string,
    readonly {
      readonly handle: string;
      readonly category: string | null;
      readonly trigger?: 'entity-nearby' | 'damaged';
    }[]
  >;
  readonly damageMarkers: Map<string, DamageMarker | null>;
}

const seenContainers = new WeakMap<
  object,
  {
    readonly lastHealth: unknown;
    readonly lastThreats: unknown;
    readonly damageMarkers: unknown;
  }
>();

const activeHazardChannelsByStore = new WeakMap<object, Map<string, Set<string>>>();

function hazardChannelsMapFor(store: object): Map<string, Set<string>> {
  let map = activeHazardChannelsByStore.get(store);
  if (map === undefined) {
    map = new Map<string, Set<string>>();
    activeHazardChannelsByStore.set(store, map);
  }
  return map;
}

const EPS = 1e-6;
const DEFAULT_HOSTILE_NEARBY_RADIUS = 8;
const DEFAULT_PLAYER_APPROACH_RADIUS = 5.5;
const NON_ATTACK_STATUS_DAMAGE_TYPES: ReadonlySet<string> = new Set([
  'starve',
  'poison',
  'wither',
  'freeze',
  'drown',
  'in_wall',
  'on_fire',
  'in_fire',
  'lava',
  'hot_floor',
]);
const VERTICAL_GROUND_MELEE_HOSTILES: ReadonlySet<string> = new Set([
  'creeper',
  'zombie',
  'husk',
  'zombie_villager',
  'piglin',
  'zombified_piglin',
  'vindicator',
  'slime',
  'magma_cube',
]);

function normalizeMobName(name: string | null | undefined): string {
  if (typeof name !== 'string') return '';
  return name.trim().toLowerCase().replace(/^minecraft:/, '').replace(/\s+/g, '_');
}

function asStr(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null;
}

/**
 * 为指定实体泵一次反射判定，返回按通道优先级降序排列的触发决策列表。
 */
export async function pumpReflex(
  entityId: string,
  deps: ReflexPumpDeps,
): Promise<readonly FiredReflex[]> {
  if (deps.lastHealth === (deps.lastThreats as unknown)) {
    throw new Error('reflex-pump: lastHealth 与 lastThreats 是同一个容器，状态会互相覆盖');
  }
  if (deps.lastHealth === (deps.damageMarkers as unknown)) {
    throw new Error('reflex-pump: lastHealth 与 damageMarkers 是同一个容器，状态会互相覆盖');
  }
  if (deps.lastThreats === (deps.damageMarkers as unknown)) {
    throw new Error('reflex-pump: lastThreats 与 damageMarkers 是同一个容器，状态会互相覆盖');
  }

  if (deps.owner !== undefined) {
    const seen = seenContainers.get(deps.owner);
    if (seen === undefined) {
      seenContainers.set(deps.owner, {
        lastHealth: deps.lastHealth,
        lastThreats: deps.lastThreats,
        damageMarkers: deps.damageMarkers,
      });
    } else if (
      seen.lastHealth !== deps.lastHealth ||
      seen.lastThreats !== deps.lastThreats ||
      seen.damageMarkers !== deps.damageMarkers
    ) {
      throw new Error(
        'reflex-pump: 状态容器在两次调用之间换了实例（可能传入了副本而非引用）。',
      );
    }
  }

  const connection = deps.connectionOf(entityId);
  if (connection === null) return [];

  const v = connection.vitals();
  const prevHealth = deps.lastHealth.get(entityId);
  const health = typeof v.health === 'number' && Number.isFinite(v.health) ? v.health : null;

  const threats: ThreatSignalInput[] = [];
  const allThreatsForDamage: ThreatSignalInput[] = [];
  let creeperHazard: CreeperHazard | null = null;
  const hostileNearbyRadius =
    typeof deps.hostileNearbyRadius === 'number' && Number.isFinite(deps.hostileNearbyRadius)
      ? Math.max(1, deps.hostileNearbyRadius)
      : DEFAULT_HOSTILE_NEARBY_RADIUS;
  const playerApproachRadius =
    typeof deps.playerApproachRadius === 'number' && Number.isFinite(deps.playerApproachRadius)
      ? Math.max(1, deps.playerApproachRadius)
      : DEFAULT_PLAYER_APPROACH_RADIUS;

  try {
    const observed = await connection.observe();
    const selfPos = connection.vitals().position;

    for (const e of observed) {
      // 仅 hostileMob 与 player 进入威胁追踪；unknown / passive / object / item / knownAlly 不触发近距反射
      if (e.category !== 'hostileMob' && e.category !== 'player') continue;

      const handle = String(e.handle ?? e.displayName ?? 'unknown');
      const position = deps.resolveEntityPosition(entityId, handle) ?? e.position;

      const horizontalGap =
        selfPos !== null && position !== null
          ? Math.hypot(position.x - selfPos.x, position.z - selfPos.z)
          : 0;
      const dist =
        typeof e.distance === 'number' && Number.isFinite(e.distance)
          ? e.distance
          : selfPos !== null && position !== null
            ? Math.hypot(position.x - selfPos.x, position.y - selfPos.y, position.z - selfPos.z)
            : null;
      const direction =
        position !== null && horizontalGap > EPS ? { x: position.x, z: position.z } : null;
      const retreatTarget =
        selfPos !== null && position !== null && horizontalGap > EPS
          ? {
              x: Math.floor(selfPos.x + ((selfPos.x - position.x) / horizontalGap) * 2),
              y: Math.floor(selfPos.y),
              z: Math.floor(selfPos.z + ((selfPos.z - position.z) / horizontalGap) * 2),
            }
          : null;

      const verticalAboveMob =
        selfPos !== null && position !== null ? selfPos.y - position.y : 0;
      const rawEnt = e.category === 'hostileMob' ? (deps.resolveRawEntity?.(entityId, handle) ?? null) : null;
      const rawName =
        rawEnt !== null && typeof rawEnt === 'object'
          ? (asStr(Reflect.get(rawEnt, 'name')) ?? asStr(Reflect.get(rawEnt, 'displayName')))
          : null;
      const mobNorm = normalizeMobName(rawName ?? e.displayName);
      const hasLos =
        selfPos === null ||
        position === null ||
        deps.hasLineOfSight === undefined ||
        deps.hasLineOfSight(entityId, selfPos, position);

      if (e.category === 'hostileMob' && position !== null) {
        if (isCreeperEntityName(e.displayName) || isCreeperEntityName(rawName)) {
          const ignited = isCreeperIgnited(rawEnt) || isCreeperIgnited(e);
          const triggerRadius = ignited ? CREEPER_IGNITED_RADIUS : CREEPER_NEARBY_RADIUS;
          if (
            dist !== null &&
            dist <= triggerRadius &&
            (ignited || (verticalAboveMob < 4.0 && hasLos))
          ) {
            if (
              creeperHazard === null ||
              (ignited && !creeperHazard.ignited) ||
              (ignited === creeperHazard.ignited && dist < creeperHazard.distance)
            ) {
              creeperHazard = {
                handle,
                distance: dist,
                ignited,
                position: { x: position.x, y: position.y, z: position.z },
              };
            }
          }
        }
      }

      const entry: ThreatSignalInput = {
        handle,
        category: e.category,
        distance: dist,
        direction,
        retreatTarget,
      };
      allThreatsForDamage.push(entry);

      if (e.category === 'player') {
        if (dist !== null && dist > playerApproachRadius) {
          continue;
        }
      }

      // 敌对生物仅在近距阈值且有视线时进入 entity-nearby，且自身安全高出非攀爬近战怪 >= 4.5 格时不误刷原地避险
      if (e.category === 'hostileMob') {
        if (dist !== null && dist > hostileNearbyRadius) {
          continue;
        }
        if (verticalAboveMob >= 4.5 && VERTICAL_GROUND_MELEE_HOSTILES.has(mobNorm)) {
          continue;
        }
        if (!hasLos) {
          continue;
        }
      }

      threats.push(entry);
    }
  } catch {
    // 观察失败不阻断受伤与环境反射判定
  }

  const damageMarker = deps.damageMarkers.get(entityId);
  const damagedByEvent = deps.damageMarkers.delete(entityId);
  const attacker = damagedByEvent ? damageMarker : undefined;

  if (damagedByEvent || (health !== null && prevHealth !== undefined && health < prevHealth)) {
    const rawAttacker = attacker?.rawEntity as
      | { readonly name?: unknown; readonly type?: unknown }
      | null
      | undefined;

    const classified =
      rawAttacker !== null && rawAttacker !== undefined
        ? classifyMcEntity({
            name: asStr(rawAttacker.name),
            type: asStr(rawAttacker.type),
          })
        : null;

    // 认得出 hostileMob / player 就用真实归类；其余（含 null / passive / object / 环境伤害）一律诚实标 unknown
    let damageCategory = 'unknown';
    if (classified === 'hostileMob' || classified === 'player') {
      damageCategory = classified;
    }

    const normalizedDamageType = normalizeMobName(attacker?.damageType ?? null);
    const isNonAttackStatusDamage =
      damageCategory === 'unknown' &&
      normalizedDamageType !== '' &&
      NON_ATTACK_STATUS_DAMAGE_TYPES.has(normalizedDamageType);

    if (!isNonAttackStatusDamage) {
      const attackerThreat =
        attacker !== undefined && attacker !== null
          ? allThreatsForDamage.find(
              (t) =>
                t.direction !== null &&
                ((attacker.sourceHandle !== null && t.handle === attacker.sourceHandle) ||
                  (attacker.sourceName !== null && t.handle === attacker.sourceName)),
            )
          : undefined;
      const categoryThreat =
        classified === 'hostileMob' || classified === 'player'
          ? allThreatsForDamage.find((t) => t.category === classified && t.direction !== null)
          : undefined;
      const fallbackHostile = allThreatsForDamage.find(
        (t) =>
          t.category === 'hostileMob' &&
          t.direction !== null &&
          (t.distance === null || t.distance <= 8),
      );
      const sp = attacker?.sourcePosition ?? null;
      const curPos = v.position;
      let resolvedDir = attackerThreat?.direction ?? null;
      let resolvedRetreat = attackerThreat?.retreatTarget ?? null;

      if (attackerThreat === undefined) {
        if (sp !== null) {
          resolvedDir = { x: sp.x, z: sp.z };
          if (curPos !== null) {
            const gap = Math.hypot(sp.x - curPos.x, sp.z - curPos.z);
            if (gap > EPS) {
              resolvedRetreat = {
                x: Math.floor(curPos.x + ((curPos.x - sp.x) / gap) * 2),
                y: Math.floor(curPos.y),
                z: Math.floor(curPos.z + ((curPos.z - sp.z) / gap) * 2),
              };
            }
          }
        } else {
          const threatWithDir = categoryThreat ?? fallbackHostile;
          resolvedDir = threatWithDir?.direction ?? null;
          resolvedRetreat = threatWithDir?.retreatTarget ?? null;
        }
      }

      threats.push({
        handle: 'damage-source',
        category: damageCategory,
        distance: null,
        direction: resolvedDir,
        retreatTarget: resolvedRetreat,
        trigger: 'damaged',
        ...(attacker?.damageType ? { damageType: attacker.damageType } : {}),
        ...(attacker?.sourceName ? { sourceName: attacker.sourceName } : {}),
        ...(attacker?.directSourceName ? { directSourceName: attacker.directSourceName } : {}),
        ...(sp !== null ? { sourcePosition: sp } : {}),
      });
    }
  }

  if (health !== null) {
    deps.lastHealth.set(entityId, health);
  }

  const nowMs = deps.now();
  const observedAtIso = new Date(nowMs).toISOString();
  const rawHazard = deps.readHazardSnapshot?.(entityId) ?? null;
  const hazardSignals: ReflexSignal[] = [];
  const activeHazardSet = new Set<string>();

  if (rawHazard?.lavaFire !== undefined && rawHazard.lavaFire !== null) {
    activeHazardSet.add('on-lava-fire');
    hazardSignals.push({
      eventId: `reflex-${entityId}-${nowMs}:hazard-lava-fire`,
      observedAt: observedAtIso,
      sourceClass: 'unknown',
      sourceHandle: null,
      channelId: 'on-lava-fire',
      triggerEvent: 'hazard-lava-fire',
      threatActive: true,
      oneShot: true,
      facts: {
        kind: rawHazard.lavaFire.kind,
        inLava: rawHazard.lavaFire.inLava,
        onFire: rawHazard.lavaFire.onFire,
        blockName: rawHazard.lavaFire.blockName,
      },
    });
  }

  if (rawHazard?.suffocating !== undefined && rawHazard.suffocating !== null) {
    activeHazardSet.add('on-suffocating');
    hazardSignals.push({
      eventId: `reflex-${entityId}-${nowMs}:hazard-suffocating`,
      observedAt: observedAtIso,
      sourceClass: 'unknown',
      sourceHandle: null,
      channelId: 'on-suffocating',
      triggerEvent: 'hazard-suffocating',
      threatActive: true,
      oneShot: true,
      facts: {
        headPos: {
          x: rawHazard.suffocating.headPos.x,
          y: rawHazard.suffocating.headPos.y,
          z: rawHazard.suffocating.headPos.z,
        },
        blockName: rawHazard.suffocating.blockName,
        crushable: rawHazard.suffocating.crushable,
      },
    });
  } else if (
    damagedByEvent &&
    v.position !== null &&
    (normalizeMobName(attacker?.damageType ?? null) === 'in_wall' ||
      normalizeMobName(attacker?.damageType ?? null) === 'suffocation')
  ) {
    activeHazardSet.add('on-suffocating');
    hazardSignals.push({
      eventId: `reflex-${entityId}-${nowMs}:hazard-suffocating`,
      observedAt: observedAtIso,
      sourceClass: 'unknown',
      sourceHandle: null,
      channelId: 'on-suffocating',
      triggerEvent: 'hazard-suffocating',
      threatActive: true,
      oneShot: true,
      facts: {
        headPos: {
          x: Math.floor(v.position.x),
          y: Math.floor(v.position.y) + 1,
          z: Math.floor(v.position.z),
        },
        blockName: 'unknown',
        crushable: true,
        damageFallback: true,
      },
    });
  }

  if (rawHazard?.drowning !== undefined && rawHazard.drowning !== null) {
    activeHazardSet.add('on-drowning');
    hazardSignals.push({
      eventId: `reflex-${entityId}-${nowMs}:hazard-drowning`,
      observedAt: observedAtIso,
      sourceClass: 'unknown',
      sourceHandle: null,
      channelId: 'on-drowning',
      triggerEvent: 'hazard-drowning',
      threatActive: true,
      oneShot: true,
      facts: {
        oxygenLevel: rawHazard.drowning.oxygenLevel,
        ceilingBlocked: rawHazard.drowning.ceilingBlocked,
      },
    });
  }

  const effectiveCreeper = creeperHazard ?? rawHazard?.creeper ?? null;
  if (effectiveCreeper !== null) {
    const selfPosNow = v.position;
    const hGap =
      selfPosNow !== null
        ? Math.hypot(effectiveCreeper.position.x - selfPosNow.x, effectiveCreeper.position.z - selfPosNow.z)
        : 0;
    const creeperRetreat =
      selfPosNow !== null && hGap > EPS
        ? {
            x: Math.floor(selfPosNow.x + ((selfPosNow.x - effectiveCreeper.position.x) / hGap) * 2),
            y: Math.floor(selfPosNow.y),
            z: Math.floor(selfPosNow.z + ((selfPosNow.z - effectiveCreeper.position.z) / hGap) * 2),
          }
        : null;
    activeHazardSet.add('on-creeper-fuse');
    hazardSignals.push({
      eventId: `reflex-${entityId}-${nowMs}:hazard-creeper-fuse:${effectiveCreeper.handle}`,
      observedAt: observedAtIso,
      sourceClass: 'hostileMob',
      sourceHandle: effectiveCreeper.handle,
      channelId: 'on-creeper-fuse',
      triggerEvent: 'hazard-creeper-fuse',
      threatActive: true,
      oneShot: true,
      facts: {
        creeperPos: {
          x: effectiveCreeper.position.x,
          y: effectiveCreeper.position.y,
          z: effectiveCreeper.position.z,
        },
        distance: effectiveCreeper.distance,
        ignited: effectiveCreeper.ignited,
        threatDirection: {
          x: effectiveCreeper.position.x,
          z: effectiveCreeper.position.z,
        },
        ...(creeperRetreat !== null ? { retreatTarget: creeperRetreat } : {}),
      },
    });
  }

  const hazardStore = hazardChannelsMapFor(deps.lastThreats);
  const prevHazards = hazardStore.get(entityId) ?? new Set<string>();
  const departedHazards = [...prevHazards].filter((ch) => !activeHazardSet.has(ch));
  if (activeHazardSet.size === 0) {
    hazardStore.delete(entityId);
  } else {
    hazardStore.set(entityId, activeHazardSet);
  }

  const prevThreats = deps.lastThreats.get(entityId) ?? [];

  if (threats.length === 0 && hazardSignals.length === 0) {
    const clears = deps.reflex.clearsFor({
      activeHandles: prevThreats,
      now: nowMs,
      eventIdPrefix: `reflex-clear-${entityId}-${nowMs}`,
    });

    const hazardClears = departedHazards.map((channelId) =>
      deps.reflex.clearSignal({
        channelId,
        sourceClass: channelId === 'on-creeper-fuse' ? 'hostileMob' : 'unknown',
        handle: null,
        now: nowMs,
        eventIdPrefix: `reflex-clear-${entityId}-${nowMs}`,
      }),
    );

    if (clears.length > 0 || hazardClears.length > 0) {
      const eng = deps.engineFor(entityId);
      for (const c of clears) {
        eng.observe(c, nowMs);
      }
      for (const c of hazardClears) {
        eng.observe(c, nowMs);
      }
    }

    deps.lastThreats.delete(entityId);
    return [];
  }

  if (threats.length === 0) {
    deps.lastThreats.delete(entityId);
  } else {
    deps.lastThreats.set(
      entityId,
      threats.map((t) => ({
        handle: t.handle,
        category: t.category,
        ...(t.trigger === undefined ? {} : { trigger: t.trigger }),
      })),
    );
  }

  const engine = deps.engineFor(entityId);

  // 同步 P0 急停与当前生效政策到引擎
  const haltNow = deps.haltBarrierFor(entityId);
  engine.setHalted(haltNow.isHalted);

  const policyNow = deps.reflex.policyOf(entityId);
  engine.setPolicy(policyNow.policy);

  // 若上一轮存在的非受击威胁类别（如 hostileMob）本轮全部退出近距阈值，即使其他威胁或环境危险仍在场也必须清零其 episode
  const activeNonDamagedCategories = new Set(
    threats.filter((t) => t.trigger !== 'damaged').map((t) => t.category ?? ''),
  );
  const departedByCategory = new Map<
    string,
    {
      readonly handle: string;
      readonly category: string | null;
      readonly trigger?: 'entity-nearby' | 'damaged';
    }
  >();
  for (const prev of prevThreats) {
    if (prev.trigger === 'damaged') continue;
    const catKey = prev.category ?? '';
    if (!activeNonDamagedCategories.has(catKey) && !departedByCategory.has(catKey)) {
      departedByCategory.set(catKey, prev);
    }
  }
  if (departedByCategory.size > 0) {
    const partialClears = deps.reflex.clearsFor({
      activeHandles: [...departedByCategory.values()],
      now: nowMs,
      eventIdPrefix: `reflex-clear-${entityId}-${nowMs}`,
    });
    for (const c of partialClears) {
      engine.observe(c, nowMs);
    }
  }

  for (const channelId of departedHazards) {
    engine.observe(
      deps.reflex.clearSignal({
        channelId,
        sourceClass: channelId === 'on-creeper-fuse' ? 'hostileMob' : 'unknown',
        handle: null,
        now: nowMs,
        eventIdPrefix: `reflex-clear-${entityId}-${nowMs}`,
      }),
      nowMs,
    );
  }

  const rawEntitySignals =
    threats.length > 0
      ? deps.reflex.signalsFrom({
          threats,
          now: nowMs,
          eventIdPrefix: `reflex-${entityId}-${nowMs}`,
        })
      : [];
  const entitySignals = rawEntitySignals.filter((s) => {
    if (deps.suppressThreatNearby === true && s.channelId === 'on-threat-nearby') return false;
    if (deps.suppressCombatDamaged === true && s.channelId === 'on-damaged') return false;
    return true;
  });
  const signals: readonly ReflexSignal[] = [...entitySignals, ...hazardSignals];

  const fired: FiredReflex[] = [];
  for (const signal of signals) {
    const decision = engine.observe(signal, nowMs);
    if (decision.kind === 'fire') {
      fired.push({ ...decision, signal });
    }
  }

  // 按通道优先级降序排列；同优先级时 damaged oneShot 信号优先于持续威胁信号
  fired.sort(
    (a, b) =>
      b.channel.priority - a.channel.priority ||
      Number(b.signal.oneShot === true) - Number(a.signal.oneShot === true),
  );
  return fired;
}
