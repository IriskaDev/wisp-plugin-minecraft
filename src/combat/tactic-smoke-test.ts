/**
 * 3 场景动态冒烟测试脚手架（`runTacticSmokeTest`）。
 *
 * 在真正写入候选战术槽位并进入至少 10 场实战试跑之前，先用常驻预热沙箱离线跑通 3 个动态 mock 场景：
 *   1. `matched_standard`：严格按目标 `matcher` 构造敌情，校验脚本正常完成且零崩溃/零 NaN 参数；
 *   2. `edge_abort_null_safety`：密闭空间、无盾、空掩体与空逃生方向 + ~60ms 中止信号，校验 null 安全与 <300ms 快速中止；
 *   3. `dynamic_escalation`：弓箭蓄力 `handActiveMs: 950` + 来袭箭矢 `etaMs: 220` + 战中第二名敌怪加入，校验动态感知响应与 RPC 次数 <= 120。
 */

import { validateScriptStatic } from '../sandbox/static-validator.js';
import type { Json, SandboxPrimitiveBridge } from '../sandbox/types.js';
import { TacticSandboxPool } from './tactic-sandbox.js';
import type {
  CombatEnemyView,
  CombatSnapshot,
  CombatTacticSlot,
  SmokeScenarioResult,
  SmokeTestReport,
  TacticMatcher,
} from './types.js';

function hasInvalidNumber(value: unknown, depth = 0): boolean {
  if (depth > 12 || value === null || value === undefined) return false;
  if (typeof value === 'number') return !Number.isFinite(value);
  if (typeof value !== 'object') return false;
  if (Array.isArray(value)) {
    return value.some((v) => hasInvalidNumber(v, depth + 1));
  }
  for (const v of Object.values(value)) {
    if (hasInvalidNumber(v, depth + 1)) return true;
  }
  return false;
}

function makeMockEnemy(
  handle: string,
  name: string,
  dist: number,
  overrides: Partial<CombatEnemyView> = {},
): CombatEnemyView {
  const role: CombatEnemyView['role'] =
    name === 'creeper'
      ? 'explosive'
      : name === 'skeleton' || name === 'stray' || name === 'bogged'
        ? 'ranged'
        : 'melee';
  return {
    handle,
    name,
    role,
    position: { x: dist, y: 64, z: 0 },
    distance: dist,
    horizontalDistance: dist,
    dy: 0,
    bearingRad: -Math.PI / 2,
    relativeAngleRad: 0,
    velocity: { x: -0.08, y: 0, z: 0 },
    speed: 0.08,
    closingSpeed: 0.08,
    yaw: Math.PI / 2,
    pitch: 0,
    facingSelfDot: 0.96,
    facingSelf: true,
    hasLineOfSight: true,
    heldItem: role === 'ranged' ? 'bow' : null,
    isDrawingBow: role === 'ranged',
    handActiveMs: role === 'ranged' ? 750 : 0,
    isIgnited: name === 'creeper',
    fuseElapsedMs: name === 'creeper' ? 400 : 0,
    fuseRemainingEstMs: name === 'creeper' ? 1100 : null,
    lastSwingMsAgo: 500,
    lastHurtMsAgo: null,
    onGround: true,
    inWater: false,
    health: 20,
    ...overrides,
  };
}

function makeScenarioSnapshot(opts: {
  readonly matcher: TacticMatcher;
  readonly enclosed?: boolean;
  readonly hasShield?: boolean;
  readonly emptyTerrain?: boolean;
  readonly dynamicTick?: number;
}): CombatSnapshot {
  const types =
    Array.isArray(opts.matcher.entityTypes) && opts.matcher.entityTypes.length > 0
      ? opts.matcher.entityTypes.map((s) => s.trim().toLowerCase()).filter(Boolean)
      : opts.matcher.hasExplosive
        ? ['creeper']
        : opts.matcher.hasRanged
          ? ['skeleton']
          : ['zombie'];

  const targetCount =
    opts.matcher.countTier === 'pack' ? 3 : opts.matcher.countTier === 'pair' ? 2 : 1;

  const enemies: CombatEnemyView[] = [];
  if (opts.dynamicTick === undefined || opts.dynamicTick >= 0) {
    for (let i = 0; i < targetCount; i += 1) {
      const nm = types[i % types.length] ?? 'zombie';
      enemies.push(makeMockEnemy(String(100 + i), nm, 4.5 + i * 1.5));
    }
    if ((opts.dynamicTick ?? 0) >= 1) {
      enemies.push(
        makeMockEnemy('205', 'skeleton', 7.0, {
          isDrawingBow: true,
          handActiveMs: 950,
          facingSelfDot: 0.99,
        }),
      );
    }
  }

  const allTypes = [...new Set(enemies.map((e) => e.name))].sort();
  const hasRanged = enemies.some((e) => e.role === 'ranged');
  const hasExplosive = enemies.some((e) => e.role === 'explosive');
  const hasShield = opts.hasShield ?? opts.matcher.hasShield ?? true;
  const weaponTier = opts.matcher.weaponTier ?? 'melee';
  const isEnclosed = opts.enclosed ?? opts.matcher.isEnclosed ?? false;

  return {
    observedAtMs: 1_700_000_000_000 + (opts.dynamicTick ?? 0) * 150,
    self: {
      position: { x: 0, y: 64, z: 0 },
      velocity: { x: 0, y: 0, z: 0 },
      yaw: 0,
      pitch: 0,
      health: 16,
      maxHealth: 20,
      food: (opts.dynamicTick ?? 0) >= 1 ? 6 : 18,
      onGround: true,
      inWater: false,
      sprinting: false,
      sneaking: false,
      heldItem: weaponTier === 'melee' ? 'iron_sword' : weaponTier === 'ranged' ? 'bow' : null,
      offHandItem: hasShield ? 'shield' : null,
      hasShield,
      shieldRaised: false,
      attackCooldownRemainingMs: 0,
      hasBow: weaponTier === 'ranged',
      arrowCount: weaponTier === 'ranged' ? 16 : 0,
      weaponTier,
      armorScore: 4,
    },
    enemies,
    composition: {
      foeKey: allTypes.join('+') || 'none',
      types: allTypes,
      count: enemies.length,
      countTier: enemies.length <= 1 ? 'single' : enemies.length === 2 ? 'pair' : 'pack',
      hasRanged,
      hasExplosive,
      hasMelee: enemies.some((e) => e.role === 'melee'),
    },
    projectiles:
      (opts.dynamicTick ?? 0) >= 1 || hasRanged
        ? [
            {
              id: 'proj-1',
              kind: 'arrow',
              position: { x: 3.5, y: 65.5, z: 0 },
              velocity: { x: -16, y: 0, z: 0 },
              speed: 16,
              distance: 3.5,
              headingToSelfDot: 0.99,
              etaMs: 220,
              lateralDodgeDir: { x: 0, z: 1 },
            },
          ]
        : [],
    terrain: {
      isEnclosed,
      overheadClearance: isEnclosed ? 2 : 4,
      flankBearings: opts.emptyTerrain
        ? { leftClear: false, rightClear: false, leftPos: null, rightPos: null }
        : {
            leftClear: true,
            rightClear: true,
            leftPos: { x: 0, y: 64, z: -2.5 },
            rightPos: { x: 0, y: 64, z: 2.5 },
          },
      openEscapeBearings: opts.emptyTerrain
        ? []
        : [
            {
              angleRad: Math.PI,
              angleDeg: 180,
              dirX: -1,
              dirZ: 0,
              targetPos: { x: -4, y: 64, z: 0 },
              score: 52,
              dropDepth: 0,
              hasHazard: false,
            },
          ],
      nearestCover:
        !opts.emptyTerrain && hasRanged
          ? {
              blockPos: { x: 2, y: 64, z: 2 },
              standPos: { x: 1, y: 64, z: 2.8 },
              distance: 2.97,
              coverFromHandle: enemies[0]?.handle ?? '100',
            }
          : null,
    },
    recentEvents: [],
  };
}

function makeSmokeBridge(
  matcher: TacticMatcher,
  opts: {
    readonly slot: CombatTacticSlot;
    readonly enclosed?: boolean;
    readonly hasShield?: boolean;
    readonly emptyTerrain?: boolean;
    readonly dynamicEscalation?: boolean;
    readonly nanErrorRef: { hit: boolean; detail: string };
  },
): SandboxPrimitiveBridge {
  let stepCounter = 0;

  const inspectArgs = (method: string, args: unknown): void => {
    if (hasInvalidNumber(args)) {
      opts.nanErrorRef.hit = true;
      opts.nanErrorRef.detail = `Non-finite NaN/Infinity argument passed to ${method}`;
    }
  };

  const okStub = (method: string) => async (args?: Json) => {
    inspectArgs(method, args);
    return { ok: true, outcome: 'success' } as Json;
  };

  return {
    sense: {
      observe: async (args) => {
        inspectArgs('observe', args);
        const snap = makeScenarioSnapshot({
          matcher,
          ...(opts.enclosed !== undefined ? { enclosed: opts.enclosed } : {}),
          ...(opts.hasShield !== undefined ? { hasShield: opts.hasShield } : {}),
          ...(opts.emptyTerrain !== undefined ? { emptyTerrain: opts.emptyTerrain } : {}),
        });
        return {
          self: { position: snap.self.position, health: snap.self.health, food: snap.self.food },
          entities: snap.enemies.map((e) => ({
            handle: e.handle,
            name: e.name,
            category: 'hostileMob',
            position: e.position,
            distance: e.distance,
          })),
        } as unknown as Json;
      },
      findPlayer: async () => ({ found: false }),
      findEntity: async () => ({ found: false }),
      findBlock: async () => ({ found: false }),
      findSafeSpot: async () => ({ found: true, position: { x: -3, y: 64, z: 0 } }),
      vitals: async () => ({
        health: 16,
        food: opts.dynamicEscalation && stepCounter >= 2 ? 6 : 18,
        position: { x: 0, y: 64, z: 0 },
        inWater: false,
      }),
      inventory: async () => ({
        readable: true,
        heldItemName: 'iron_sword',
        offHandItemName: opts.hasShield === false ? '' : 'shield',
        items: [
          { name: 'iron_sword', count: 1 },
          { name: 'cooked_beef', count: 4 },
          ...(opts.hasShield === false ? [] : [{ name: 'shield', count: 1 }]),
        ],
      }),
      nearbyHostiles: async () => {
        const tick = opts.dynamicEscalation ? Math.min(2, stepCounter) : 0;
        const snap = makeScenarioSnapshot({
          matcher,
          ...(opts.enclosed !== undefined ? { enclosed: opts.enclosed } : {}),
          ...(opts.hasShield !== undefined ? { hasShield: opts.hasShield } : {}),
          ...(opts.emptyTerrain !== undefined ? { emptyTerrain: opts.emptyTerrain } : {}),
          dynamicTick: tick,
        });
        return {
          hostiles: snap.enemies.map((e) => ({
            handle: e.handle,
            name: e.name,
            position: e.position,
            distance: e.distance,
            isCreeper: e.role === 'explosive',
            ignited: e.isIgnited,
          })),
        } as unknown as Json;
      },
      combatSnapshot: async (args) => {
        inspectArgs('combatSnapshot', args);
        stepCounter += 1;
        // 在第二轮之后（第 4 次采样）清空残敌，保证正常接敌循环自然收敛退出
        if (stepCounter >= 5) {
          const empty = makeScenarioSnapshot({
            matcher,
            ...(opts.enclosed !== undefined ? { enclosed: opts.enclosed } : {}),
            ...(opts.hasShield !== undefined ? { hasShield: opts.hasShield } : {}),
            ...(opts.emptyTerrain !== undefined ? { emptyTerrain: opts.emptyTerrain } : {}),
          });
          return {
            ...empty,
            enemies: [],
            composition: { foeKey: 'none', types: [], count: 0, countTier: 'single', hasRanged: false, hasExplosive: false, hasMelee: false },
          } as unknown as Json;
        }
        const tick = opts.dynamicEscalation ? (stepCounter >= 2 ? 1 : 0) : 0;
        return makeScenarioSnapshot({
          matcher,
          ...(opts.enclosed !== undefined ? { enclosed: opts.enclosed } : {}),
          ...(opts.hasShield !== undefined ? { hasShield: opts.hasShield } : {}),
          ...(opts.emptyTerrain !== undefined ? { emptyTerrain: opts.emptyTerrain } : {}),
          dynamicTick: tick,
        }) as unknown as Json;
      },
    },
    actions: {
      moveNear: okStub('moveNear'),
      follow: okStub('follow'),
      lookAt: okStub('lookAt'),
      stepBack: okStub('stepBack'),
      fleeCreeper: okStub('fleeCreeper'),
      dig: okStub('dig'),
      place: okStub('place'),
      equip: okStub('equip'),
      eat: async (args) => {
        inspectArgs('eat', args);
        const a = args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, Json>) : {};
        const itemName =
          typeof a['itemName'] === 'string' && a['itemName'].trim() !== '' ? a['itemName'].trim() : 'cooked_beef';
        return { ok: true, outcome: 'success', itemName, foodBefore: 14, foodAfter: 20 } as Json;
      },
      stopMove: okStub('stopMove'),
      attackHostile: async (args) => {
        inspectArgs('attackHostile', args);
        stepCounter += 1;
        return { ok: true, outcome: 'success', handle: (args as Record<string, Json>)?.['handle'] ?? '100' } as Json;
      },
      defendWithShield: okStub('defendWithShield'),
      combatAssist:
        opts.slot === 'combat_assist' || opts.slot === 'encounter_reaction'
          ? async () => {
              throw new Error(`nested_combat_assist_forbidden in ${opts.slot}`);
            }
          : okStub('combatAssist'),
      runCombatTactic: async () => {
        throw new Error(`nested_tactic_forbidden in ${opts.slot}`);
      },
      aimAt: okStub('aimAt'),
      moveControl: okStub('moveControl'),
      strafeAround: okStub('strafeAround'),
      sprintJumpBack: okStub('sprintJumpBack'),
      meleeAttack: async (args) => {
        inspectArgs('meleeAttack', args);
        stepCounter += 1;
        return { ok: true, outcome: 'success', handle: (args as Record<string, Json>)?.['handle'] ?? '100' } as Json;
      },
      shieldControl: okStub('shieldControl'),
      shootBow: okStub('shootBow'),
    },
  };
}

export async function runTacticSmokeTest(input: {
  readonly slot: CombatTacticSlot;
  readonly code: string;
  readonly matcher: TacticMatcher;
  readonly pool?: TacticSandboxPool;
  /** 可选脚本体积上限（UTF-8 字节）；省略 / `0` / 负数表示不限制。 */
  readonly maxScriptBytes?: number;
}): Promise<SmokeTestReport> {
  const maxScriptBytes =
    typeof input.maxScriptBytes === 'number' && Number.isFinite(input.maxScriptBytes)
      ? Math.floor(input.maxScriptBytes)
      : 0;
  const staticCheck = validateScriptStatic(
    input.code,
    maxScriptBytes > 0 ? { maxBytes: maxScriptBytes } : {},
  );
  if (!staticCheck.ok) {
    return {
      ok: false,
      diagnostics: staticCheck.diagnostics,
      scenarios: [],
    };
  }

  const ownsPool = input.pool === undefined;
  const pool = input.pool ?? new TacticSandboxPool();
  const entrypoint =
    input.slot === 'encounter_reaction'
      ? 'react'
      : input.slot === 'combat_assist'
        ? 'assist'
        : 'engage';
  const scenarios: SmokeScenarioResult[] = [];
  const diagnostics: { code: string; message: string }[] = [];

  try {
    await pool.warmup();

    // 场景 1：标准匹配敌情
    {
      const nanRef = { hit: false, detail: '' };
      const bridge = makeSmokeBridge(input.matcher, { slot: input.slot, nanErrorRef: nanRef });
      const snap = makeScenarioSnapshot({ matcher: input.matcher });
      const arg =
        entrypoint === 'react'
          ? snap
          : entrypoint === 'assist'
            ? {
                maxDurationMs: 2500,
                ownerName: 'Steve',
                triggeredByOwner: false,
                initialTargetHandle: snap.enemies[0]?.handle ?? null,
                snapshot: snap,
              }
            : { maxDistance: 24, collectDrops: false };
      const res = await pool.run(input.code, bridge, {
        entrypoint,
        arg,
        timeoutMs: entrypoint === 'react' ? 900 : 2_000,
        maxRpcCount: 120,
      });
      const ok = res.ok && !nanRef.hit && res.rpcCount <= 120;
      if (!ok) {
        const isNanErr = nanRef.hit || Boolean(res.error && res.error.includes('Non-finite NaN/Infinity'));
        diagnostics.push({
          code: isNanErr ? 'SMOKE_NAN_PARAM' : 'SMOKE_STANDARD_FAILED',
          message: nanRef.hit ? nanRef.detail : (res.error ?? `status=${res.status}`),
        });
      }
      scenarios.push({
        scenario: 'matched_standard',
        ok,
        status: res.status,
        durationMs: res.durationMs,
        rpcCount: res.rpcCount,
        ...(res.error || nanRef.hit ? { error: nanRef.hit ? nanRef.detail : res.error } : {}),
      });
    }

    // 场景 2：边界/密闭/无盾/空地形 + 60ms 中止快速响应（验证 null 防御与 <300ms 停机）
    {
      const nanRef = { hit: false, detail: '' };
      const bridge = makeSmokeBridge(input.matcher, {
        slot: input.slot,
        enclosed: true,
        hasShield: false,
        emptyTerrain: true,
        nanErrorRef: nanRef,
      });
      const snap = makeScenarioSnapshot({
        matcher: input.matcher,
        enclosed: true,
        hasShield: false,
        emptyTerrain: true,
      });
      const arg =
        entrypoint === 'react'
          ? snap
          : entrypoint === 'assist'
            ? {
                maxDurationMs: 2000,
                ownerName: null,
                triggeredByOwner: false,
                initialTargetHandle: snap.enemies[0]?.handle ?? null,
                snapshot: snap,
              }
            : { maxDistance: 24, collectDrops: false };
      const ac = new AbortController();
      const abortDelayMs = 60;
      const t = setTimeout(() => ac.abort('smoke-abort'), abortDelayMs);
      const tStart = Date.now();
      const res = await pool.run(input.code, bridge, {
        entrypoint,
        arg,
        timeoutMs: 1_500,
        signal: ac.signal,
        maxRpcCount: 120,
      });
      clearTimeout(t);
      const totalMs = Date.now() - tStart;
      // 既允许在 60ms 前正常收敛完成，也允许收到 abort 后在 <300ms 内迅速退出；绝不允许崩溃或 NaN 或超时卡死
      const promptAbortOk = res.status !== 'aborted' || totalMs - abortDelayMs <= 300;
      const noCrash = res.status === 'completed' || res.status === 'aborted';
      const ok = noCrash && promptAbortOk && !nanRef.hit && res.rpcCount <= 120;
      if (!ok) {
        const isNanErr = nanRef.hit || Boolean(res.error && res.error.includes('Non-finite NaN/Infinity'));
        diagnostics.push({
          code: isNanErr ? 'SMOKE_NAN_PARAM' : 'SMOKE_EDGE_ABORT_FAILED',
          message: nanRef.hit
            ? nanRef.detail
            : `status=${res.status}, elapsed=${totalMs}ms, err=${res.error ?? 'none'}`,
        });
      }
      scenarios.push({
        scenario: 'edge_abort_null_safety',
        ok,
        status: res.status,
        durationMs: totalMs,
        rpcCount: res.rpcCount,
        ...(res.error || nanRef.hit ? { error: nanRef.hit ? nanRef.detail : res.error } : {}),
      });
    }

    // 场景 3：动态升级（蓄力拉弓 handActiveMs=950 + 来袭箭矢 etaMs=220 + 半路加怪）
    {
      const nanRef = { hit: false, detail: '' };
      const bridge = makeSmokeBridge(input.matcher, {
        slot: input.slot,
        dynamicEscalation: true,
        nanErrorRef: nanRef,
      });
      const snap = makeScenarioSnapshot({ matcher: input.matcher, dynamicTick: 1 });
      const arg =
        entrypoint === 'react'
          ? snap
          : entrypoint === 'assist'
            ? {
                maxDurationMs: 2500,
                ownerName: 'Steve',
                triggeredByOwner: true,
                initialTargetHandle: snap.enemies[0]?.handle ?? null,
                snapshot: snap,
              }
            : { maxDistance: 24, collectDrops: false };
      const res = await pool.run(input.code, bridge, {
        entrypoint,
        arg,
        timeoutMs: entrypoint === 'react' ? 900 : 2_500,
        maxRpcCount: 120,
      });
      const ok = res.ok && !nanRef.hit && res.rpcCount <= 120;
      if (!ok) {
        const isNanErr = nanRef.hit || Boolean(res.error && res.error.includes('Non-finite NaN/Infinity'));
        diagnostics.push({
          code: isNanErr ? 'SMOKE_NAN_PARAM' : 'SMOKE_DYNAMIC_ESCALATION_FAILED',
          message: nanRef.hit ? nanRef.detail : (res.error ?? `status=${res.status}`),
        });
      }
      scenarios.push({
        scenario: 'dynamic_escalation',
        ok,
        status: res.status,
        durationMs: res.durationMs,
        rpcCount: res.rpcCount,
        ...(res.error || nanRef.hit ? { error: nanRef.hit ? nanRef.detail : res.error } : {}),
      });
    }

    return {
      ok: diagnostics.length === 0 && scenarios.every((s) => s.ok),
      diagnostics,
      scenarios,
    };
  } finally {
    if (ownsPool) {
      await pool.dispose();
    }
  }
}
